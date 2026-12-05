/**
 * ZTools Screen Awareness Service (M1.5-20)
 * 
 * 本地化工程改造：
 * - 结合 UIAccess 特权穿透 Worker 获取当前焦点窗口（跨越管理员权限高危窗口）与全局选中文本；
 * - 屏幕视觉捕捉（全屏截屏、区域选区、活动窗口截取）并生成标准化 Base64 多模态上下文；
 * - 标准化 AI 上下文结构输出（Payload 包含 windowTitle, processName, selectedText, imageBase64, timestamp）；
 * - UIAccess 异常宕机或降级环境下自动回退至标准系统剪贴板与模拟按键。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { clipboard, desktopCapturer, nativeImage, screen, type Data as ElectronClipboardData } from 'electron'
import type { SidecarManager, ActiveWindowInfo, SelectedTextInfo } from './sidecar-manager.js'

const execFileAsync = promisify(execFile)

const DEFAULT_CLIPBOARD_POLL_INTERVAL_MS = 20
const DEFAULT_CLIPBOARD_POLL_TIMEOUT_MS = 450

export type ScreenAwarenessPayloadType = 'selected_text' | 'screen' | 'screen_area' | 'focused_window'

export type SelectionSource = 'uia' | 'clipboard_copy_fallback' | 'none'

export interface ScreenRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ClipboardSnapshot {
  text?: string | undefined
  html?: string | undefined
  rtf?: string | undefined
  imagePngBase64?: string | undefined
  availableFormats?: readonly string[] | undefined
}

export interface ClipboardSelectionFallback {
  readSnapshot: () => ClipboardSnapshot
  writeSnapshot: (snap: ClipboardSnapshot) => void
  clearText: () => void
  readText: () => string
  sendCopyShortcut: () => Promise<boolean>
  delay?: ((ms: number) => Promise<void>) | undefined
}

export interface ScreenAwarenessContextPayload {
  type: ScreenAwarenessPayloadType
  timestamp: number
  activeWindow: ActiveWindowInfo
  text?: string
  imageBase64?: string
  rect?: ScreenRect
  metadata?: Record<string, unknown> | undefined
}

export interface ScreenAwarenessServiceOptions {
  sidecarManager?: SidecarManager | null | undefined
  clipboardFallback?: ClipboardSelectionFallback | null | undefined
  sendCopyShortcut?: (() => Promise<boolean>) | undefined
  pollIntervalMs?: number | undefined
  pollTimeoutMs?: number | undefined
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/**
 * 默认跨平台复制快捷键发送实现：
 * - macOS 使用 System Events 发送 Cmd+C；
 * - Windows 由宿主注入 NativeHost32 的 simulateKeyCombo(['ctrl', 'c'])，未注入时安全返回 false。
 */
async function defaultSendCopyShortcut(): Promise<boolean> {
  if (process.platform === 'darwin') {
    try {
      await execFileAsync(
        '/usr/bin/osascript',
        ['-e', 'tell application "System Events" to keystroke "c" using command down'],
        { timeout: 1500, encoding: 'utf8' }
      )
      return true
    } catch (err) {
      console.warn('[ScreenAwareness] macOS Cmd+C fallback failed:', err)
      return false
    }
  }
  return false
}

/**
 * 基于 Electron clipboard 与 nativeImage 构建默认的剪贴板快照兜底器。
 * 仅在真实 Electron 主进程运行时可用；纯 Node 单元测试环境下安全返回 null。
 */
export function createElectronClipboardFallback(
  sendCopyShortcut?: () => Promise<boolean>
): ClipboardSelectionFallback | null {
  if (
    !clipboard ||
    typeof clipboard.readText !== 'function' ||
    typeof clipboard.write !== 'function' ||
    typeof clipboard.clear !== 'function'
  ) {
    return null
  }

  return {
    readSnapshot: (): ClipboardSnapshot => {
      const availableFormats = typeof clipboard.availableFormats === 'function' ? clipboard.availableFormats() : []
      const text = clipboard.readText()
      const html = typeof clipboard.readHTML === 'function' ? clipboard.readHTML() : ''
      const rtf = typeof clipboard.readRTF === 'function' ? clipboard.readRTF() : ''
      let imagePngBase64: string | undefined
      if (typeof clipboard.readImage === 'function') {
        const img = clipboard.readImage()
        if (img && !img.isEmpty()) {
          imagePngBase64 = img.toPNG().toString('base64')
        }
      }
      return {
        text: text || undefined,
        html: html || undefined,
        rtf: rtf || undefined,
        imagePngBase64,
        availableFormats
      }
    },
    writeSnapshot: (snap: ClipboardSnapshot): void => {
      const data: ElectronClipboardData = {}
      let hasData = false
      if (typeof snap.text === 'string' && snap.text.length > 0) {
        data.text = snap.text
        hasData = true
      }
      if (typeof snap.html === 'string' && snap.html.length > 0) {
        data.html = snap.html
        hasData = true
      }
      if (typeof snap.rtf === 'string' && snap.rtf.length > 0) {
        data.rtf = snap.rtf
        hasData = true
      }
      if (
        typeof snap.imagePngBase64 === 'string' &&
        snap.imagePngBase64.length > 0 &&
        nativeImage &&
        typeof nativeImage.createFromBuffer === 'function'
      ) {
        const img = nativeImage.createFromBuffer(Buffer.from(snap.imagePngBase64, 'base64'))
        if (!img.isEmpty()) {
          data.image = img
          hasData = true
        }
      }
      if (!hasData) {
        clipboard.clear()
        return
      }
      clipboard.write(data)
    },
    clearText: (): void => {
      clipboard.clear()
    },
    readText: (): string => {
      return clipboard.readText()
    },
    sendCopyShortcut: sendCopyShortcut ?? defaultSendCopyShortcut,
    delay: defaultDelay
  }
}

export class ScreenAwarenessService {
  private readonly sidecars: SidecarManager | null
  private readonly clipboardFallback: ClipboardSelectionFallback | null
  private readonly pollIntervalMs: number
  private readonly pollTimeoutMs: number
  private clipboardFallbackQueue: Promise<void> = Promise.resolve()

  constructor(options: ScreenAwarenessServiceOptions = {}) {
    this.sidecars = options.sidecarManager ?? null
    this.clipboardFallback =
      options.clipboardFallback !== undefined
        ? options.clipboardFallback
        : createElectronClipboardFallback(options.sendCopyShortcut)
    this.pollIntervalMs =
      typeof options.pollIntervalMs === 'number' && options.pollIntervalMs > 0
        ? options.pollIntervalMs
        : DEFAULT_CLIPBOARD_POLL_INTERVAL_MS
    this.pollTimeoutMs =
      typeof options.pollTimeoutMs === 'number' && options.pollTimeoutMs >= 0
        ? options.pollTimeoutMs
        : DEFAULT_CLIPBOARD_POLL_TIMEOUT_MS
  }

  /**
   * M1.5-20.1: 抓取当前活动窗口选中文本并封装为 AI 上下文 (sendSelectedText)
   * 双级可靠链路：
   * 1) 优先通过 UIAccess TextPattern 获取真实选区；
   * 2) 若为空或失败，备份完整剪贴板快照 → 触发 Ctrl/Cmd+C → 轮询变化 → finally 无条件无损恢复快照。
   */
  public async captureSelectedText(): Promise<ScreenAwarenessContextPayload> {
    const activeWindow = await this.getActiveWindowInfo()

    // 第一级：UIAccess 真实选区
    if (this.sidecars) {
      try {
        const textInfo: SelectedTextInfo = await this.sidecars.getSelectedText()
        if (typeof textInfo?.text === 'string' && textInfo.text.trim().length > 0) {
          return {
            type: 'selected_text',
            timestamp: Date.now(),
            activeWindow,
            text: textInfo.text,
            metadata: {
              selectionSource: 'uia' satisfies SelectionSource,
              uiaSource: textInfo.source
            }
          }
        }
      } catch (err) {
        console.warn('[ScreenAwareness] UIAccess getSelectedText failed:', err)
      }
    }

    // 第二级：剪贴板快照 + 模拟复制 + 无损恢复兜底
    if (this.clipboardFallback) {
      const capturedText = await this.captureViaClipboardFallback(this.clipboardFallback)
      if (capturedText.trim().length > 0) {
        return {
          type: 'selected_text',
          timestamp: Date.now(),
          activeWindow,
          text: capturedText,
          metadata: {
            selectionSource: 'clipboard_copy_fallback' satisfies SelectionSource
          }
        }
      }
    }

    return {
      type: 'selected_text',
      timestamp: Date.now(),
      activeWindow,
      text: '',
      metadata: {
        selectionSource: 'none' satisfies SelectionSource
      }
    }
  }

  /**
   * 串行执行剪贴板快照回退，避免并发划词请求相互踩踏系统剪贴板
   */
  private captureViaClipboardFallback(fallback: ClipboardSelectionFallback): Promise<string> {
    const run = async (): Promise<string> => {
      const delayFn = fallback.delay ?? defaultDelay
      const snapshot = fallback.readSnapshot()
      let capturedText = ''

      try {
        fallback.clearText()
        const baselineText = fallback.readText()
        const sent = await fallback.sendCopyShortcut()

        if (sent) {
          const checkChanged = (): string | null => {
            const current = fallback.readText()
            if (typeof current === 'string' && current !== baselineText && current.trim().length > 0) {
              return current
            }
            return null
          }

          const immediate = checkChanged()
          if (immediate !== null) {
            capturedText = immediate
          } else {
            let elapsed = 0
            while (elapsed < this.pollTimeoutMs) {
              const step = Math.min(this.pollIntervalMs, this.pollTimeoutMs - elapsed)
              await delayFn(step)
              elapsed += step
              const next = checkChanged()
              if (next !== null) {
                capturedText = next
                break
              }
            }
          }
        }
      } catch (err) {
        console.warn('[ScreenAwareness] Clipboard fallback selection failed:', err)
      } finally {
        try {
          fallback.writeSnapshot(snapshot)
        } catch (restoreErr) {
          console.warn('[ScreenAwareness] Failed to restore clipboard snapshot:', restoreErr)
        }
      }

      return capturedText
    }

    const resultPromise = this.clipboardFallbackQueue.then(run, run)
    this.clipboardFallbackQueue = resultPromise.then(
      () => undefined,
      () => undefined
    )
    return resultPromise
  }

  /**
   * M1.5-20.2: 捕获全屏截屏并打包上下文 (sendScreen)
   */
  public async captureScreen(): Promise<ScreenAwarenessContextPayload> {
    const activeWindow = await this.getActiveWindowInfo()
    let imageBase64 = ''

    try {
      const primaryDisplay = screen.getPrimaryDisplay()
      const { width, height } = primaryDisplay.size

      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width, height }
      })

      const first = sources[0]
      if (first && first.thumbnail) {
        imageBase64 = first.thumbnail.toJPEG(85).toString('base64')
      }
    } catch (err) {
      console.warn('[ScreenAwareness] captureScreen via desktopCapturer failed:', err)
    }

    return {
      type: 'screen',
      timestamp: Date.now(),
      activeWindow,
      imageBase64
    }
  }

  /**
   * M1.5-20.3: 捕获特定区域截屏 (sendScreenArea)
   */
  public async captureScreenArea(rect: ScreenRect): Promise<ScreenAwarenessContextPayload> {
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      throw new Error('Invalid screen region rectangle')
    }

    const activeWindow = await this.getActiveWindowInfo()
    let imageBase64 = ''

    try {
      const primaryDisplay = screen.getPrimaryDisplay()
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: primaryDisplay.size
      })

      const first = sources[0]
      if (first && first.thumbnail) {
        const fullImage = first.thumbnail
        const cropped = fullImage.crop({
          x: Math.max(0, Math.floor(rect.x)),
          y: Math.max(0, Math.floor(rect.y)),
          width: Math.floor(rect.width),
          height: Math.floor(rect.height)
        })
        imageBase64 = cropped.toJPEG(85).toString('base64')
      }
    } catch (err) {
      console.warn('[ScreenAwareness] captureScreenArea failed:', err)
    }

    return {
      type: 'screen_area',
      timestamp: Date.now(),
      activeWindow,
      rect,
      imageBase64
    }
  }

  /**
   * M1.5-20.4: 捕获当前聚焦窗口上下文与图像 (sendFocusedWindow)
   */
  public async captureFocusedWindow(): Promise<ScreenAwarenessContextPayload> {
    const activeWindow = await this.getActiveWindowInfo()
    let imageBase64 = ''

    try {
      const sources = await desktopCapturer.getSources({
        types: ['window'],
        thumbnailSize: { width: 1920, height: 1080 }
      })

      const matchedSource = sources.find(s => (activeWindow.title && s.name.includes(activeWindow.title)) || (activeWindow.hwnd && s.id.includes(String(activeWindow.hwnd))))
      const targetSource = matchedSource ?? (!activeWindow.title ? sources[0] : undefined)
      if (!targetSource && activeWindow.title) {
        console.warn('[ScreenAwareness] No matching window source found for title:', activeWindow.title)
      }
      if (targetSource && targetSource.thumbnail) {
        imageBase64 = targetSource.thumbnail.toJPEG(85).toString('base64')
      }
    } catch (err) {
      console.warn('[ScreenAwareness] captureFocusedWindow failed:', err)
    }

    return {
      type: 'focused_window',
      timestamp: Date.now(),
      activeWindow,
      imageBase64
    }
  }

  private async getActiveWindowInfo(): Promise<ActiveWindowInfo> {
    if (this.sidecars) {
      try {
        return await this.sidecars.getActiveWindow()
      } catch (err) {
        console.warn('[ScreenAwareness] getActiveWindow failed:', err)
      }
    }
    return {
      active: false,
      hwnd: 0,
      title: 'Current Window',
      pid: 0,
      process_name: 'unknown',
      process_path: ''
    }
  }

  public async stop(): Promise<void> {
    // 资源释放
  }
}
