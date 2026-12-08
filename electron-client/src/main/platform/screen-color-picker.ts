import { BrowserWindow, desktopCapturer, ipcMain, screen } from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { getResolvedLocale, t } from '../i18n/index.js'
import type { ScreenRectangle } from '../services/screen-service.js'
import { captureWindowsDisplaySnapshots } from './windows/native-screen-capture.js'

export const COLOR_PICKER_OVERLAY_URL = 'ztools://web/platform/color-picker-overlay.html'
export const COLOR_PICKER_RESULT_CHANNEL = 'ztools:color-picker'
export const COLOR_PICKER_READY_CHANNEL = 'ztools:color-picker-ready'
export const COLOR_PICKER_INIT_CHANNEL = 'ztools:color-picker-init'

export interface PickedScreenColor {
  hex: string
  rgb: { r: number; g: number; b: number }
  hsl: { h: number; s: number; l: number }
  x: number
  y: number
  displayId?: number
}

export interface ScreenColorPickerBackend {
  pick(signal?: AbortSignal): Promise<PickedScreenColor | undefined>
  stop(): Promise<void>
}

interface ColorPickerOverlayWindow {
  webContents: {
    id: number
    mainFrame: unknown
    getURL(): string
    setZoomFactor(value: number): void
    send(channel: string, ...args: unknown[]): void
  }
  loadURL(url: string): Promise<unknown>
  show(): void
  focus(): void
  destroy(): void
  isDestroyed(): boolean
  getBounds?: () => ScreenRectangle
  once(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
}

interface OverlayEvent {
  sender: unknown
  senderFrame: unknown
}

export interface DisplaySnapshot {
  displayId: number
  bounds: ScreenRectangle
  scaleFactor: number
  dataUrl: string
  pixelWidth: number
  pixelHeight: number
}

type ScreenEventSource = Pick<typeof screen, 'on' | 'removeListener'>

export function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  let h = 0
  let s = 0
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0)
        break
      case gn:
        h = (bn - rn) / d + 2
        break
      default:
        h = (rn - gn) / d + 4
        break
    }
    h *= 60
  }
  return {
    h: Math.round(h),
    s: Math.round(s * 100),
    l: Math.round(l * 100)
  }
}

function failed(message?: string): ZToolsError {
  return new ZToolsError(errorCodes.screenError, message || t('regionSelection.error.failed'), {
    i18nKey: 'regionSelection.error.failed'
  })
}

function cancelled(): ZToolsError {
  return new ZToolsError(errorCodes.callerDestroyed, t('regionSelection.error.cancelled'), {
    i18nKey: 'regionSelection.error.cancelled'
  })
}

function observeDisplayChanges(source: ScreenEventSource, listener: () => void): () => void {
  const removers: Array<() => void> = []
  let detached = false
  const detach = () => {
    if (detached) return
    detached = true
    for (const remove of removers.splice(0).reverse()) {
      try {
        remove()
      } catch {
        // 清理阶段忽略移除监听失败，确保所有监听都尝试解绑
      }
    }
  }
  removers.push(() => source.removeListener('display-added', listener))
  source.on('display-added', listener)
  removers.push(() => source.removeListener('display-removed', listener))
  source.on('display-removed', listener)
  removers.push(() => source.removeListener('display-metrics-changed', listener))
  source.on('display-metrics-changed', listener)
  return detach
}

/**
 * 抓取全部显示器的原始物理分辨率冻结快照（跨 Windows Per-Monitor DPI 与 macOS Retina）。
 * Windows 平台优先走原生色彩感知抓屏（兼容 HDR / Win11 ACM / 广色域 ICC），异常时回退 desktopCapturer。
 */
async function captureAllDisplaySnapshots(signal?: AbortSignal): Promise<DisplaySnapshot[]> {
  if (process.platform === 'win32') {
    try {
      const nativeSnapshots = await captureWindowsDisplaySnapshots({ signal })
      if (nativeSnapshots && nativeSnapshots.length > 0) {
        return nativeSnapshots.map(snap => ({
          displayId: snap.displayId,
          bounds: snap.bounds,
          scaleFactor: snap.scaleFactor,
          dataUrl: `data:image/png;base64,${Buffer.from(snap.pngBytes).toString('base64')}`,
          pixelWidth: snap.pixelWidth,
          pixelHeight: snap.pixelHeight
        }))
      }
    } catch (err) {
      if ((err instanceof Error && err.name === 'AbortError') || signal?.aborted) {
        throw cancelled()
      }
      console.warn('[ScreenColorPicker] Windows 原生色彩抓屏失败，回退至 desktopCapturer:', err instanceof Error ? err.message : String(err))
    }
  }

  const displays = screen.getAllDisplays()
  if (!displays.length) {
    throw failed(t('colorPicker.error.noDisplay'))
  }
  const maxWidth = Math.max(...displays.map(d => Math.ceil(d.bounds.width * (d.scaleFactor || 1))))
  const maxHeight = Math.max(...displays.map(d => Math.ceil(d.bounds.height * (d.scaleFactor || 1))))
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.max(1, maxWidth), height: Math.max(1, maxHeight) }
  })

  const snapshots: DisplaySnapshot[] = []
  for (const display of displays) {
    const matches = sources.filter(src => src.display_id === String(display.id))
    const source = matches.length === 1
      ? matches[0]
      : sources.length === 1 && displays.length === 1
        ? sources[0]
        : undefined
    if (!source || source.thumbnail.isEmpty()) {
      throw failed(t('colorPicker.error.captureFailed'))
    }
    const size = source.thumbnail.getSize()
    snapshots.push({
      displayId: display.id,
      bounds: { ...display.bounds },
      scaleFactor: display.scaleFactor || 1,
      dataUrl: source.thumbnail.toDataURL(),
      pixelWidth: size.width,
      pixelHeight: size.height
    })
  }
  return snapshots
}

/**
 * 跨平台（Windows + macOS）全屏冻结快照 + 20×20 像素级放大镜吸管取色器。
 * 架构复用 MacRegionSelection 的多屏安全置顶遮罩状态机：
 * idle -> capturing -> selecting -> closing -> idle
 */
export class CrossPlatformScreenColorPicker implements ScreenColorPickerBackend {
  readonly #windows = new Set<ColorPickerOverlayWindow>()
  #stopped = false
  #active: { controller: AbortController; drained: Promise<void> } | undefined

  constructor(
    private readonly preload: string,
    private readonly dependencies: {
      platform?: NodeJS.Platform
      timeoutMs?: number
      closeTimeoutMs?: number
      captureSnapshots?: () => Promise<DisplaySnapshot[]>
      createWindow?: (bounds: ScreenRectangle, nonce: string) => ColorPickerOverlayWindow
      listenResult?: (callback: (event: OverlayEvent, value: unknown) => void) => () => void
      listenReady?: (callback: (event: OverlayEvent, value: unknown) => void) => () => void
      screenEvents?: ScreenEventSource
      getCursorPoint?: () => { x: number; y: number }
    } = {}
  ) {
    if (!path.isAbsolute(preload)) {
      throw failed('Invalid preload path for color picker overlay')
    }
  }

  async pick(signal?: AbortSignal): Promise<PickedScreenColor | undefined> {
    const platform = this.dependencies.platform ?? process.platform
    if (platform !== 'darwin' && platform !== 'win32') {
      throw new ZToolsError(errorCodes.notSupported, 'Screen color picker is not supported on this platform')
    }
    if (this.#stopped || signal?.aborted) {
      throw cancelled()
    }
    if (this.#active || this.#windows.size > 0) {
      throw new ZToolsError(errorCodes.pluginBusy, t('colorPicker.error.busy'))
    }

    const controller = new AbortController()
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    const nonce = randomUUID()
    let drain!: () => void
    this.#active = { controller, drained: new Promise<void>(resolve => { drain = resolve }) }

    const owned = new Map<ColorPickerOverlayWindow, DisplaySnapshot>()
    let detachResult = () => {}
    let detachReady = () => {}
    let detachDisplayChanges = () => {}
    let timer: NodeJS.Timeout | undefined
    let onAbort = () => {}
    let closing = false

    try {
      const snapshots = await (this.dependencies.captureSnapshots ?? (() => captureAllDisplaySnapshots(combined)))()
      if (combined.aborted) {
        throw cancelled()
      }

      const initialCursor = (this.dependencies.getCursorPoint ?? (() => screen.getCursorScreenPoint()))()

      return await new Promise<PickedScreenColor | undefined>((resolve, reject) => {
        let finished = false
        const finish = (picked?: PickedScreenColor, error?: ZToolsError) => {
          if (finished) return
          finished = true
          if (error) reject(error)
          else resolve(picked)
        }

        onAbort = () => finish(undefined, cancelled())
        timer = setTimeout(
          () => finish(undefined, new ZToolsError(errorCodes.requestTimeout, t('colorPicker.error.timeout'))),
          this.dependencies.timeoutMs ?? 180_000
        )
        combined.addEventListener('abort', onAbort, { once: true })

        try {
          detachDisplayChanges = observeDisplayChanges(
            this.dependencies.screenEvents ?? screen,
            () => finish(undefined, failed(t('colorPicker.error.displayChanged')))
          )
        } catch {
          finish(undefined, failed())
          return
        }

        const findEntry = (event: OverlayEvent) =>
          [...owned].find(
            ([win]) =>
              event.sender === win.webContents &&
              event.senderFrame === win.webContents.mainFrame &&
              win.webContents.getURL() === COLOR_PICKER_OVERLAY_URL
          )

        detachReady = (this.dependencies.listenReady ?? (cb => {
          const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
          ipcMain.on(COLOR_PICKER_READY_CHANNEL, listener)
          return () => ipcMain.removeListener(COLOR_PICKER_READY_CHANNEL, listener)
        }))((event, value) => {
          if (!value || typeof value !== 'object' || (value as Record<string, unknown>).nonce !== nonce) return
          const entry = findEntry(event)
          if (!entry) return
          const [win, snap] = entry
          const actualBounds = typeof win.getBounds === 'function' ? win.getBounds() : snap.bounds
          win.webContents.send(COLOR_PICKER_INIT_CHANNEL, {
            nonce,
            displayId: snap.displayId,
            bounds: snap.bounds,
            windowBounds: actualBounds,
            scaleFactor: snap.scaleFactor,
            pixelWidth: snap.pixelWidth,
            pixelHeight: snap.pixelHeight,
            dataUrl: snap.dataUrl,
            initialCursor: {
              x: initialCursor.x - actualBounds.x,
              y: initialCursor.y - actualBounds.y
            }
          })
        })

        detachResult = (this.dependencies.listenResult ?? (cb => {
          const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
          ipcMain.on(COLOR_PICKER_RESULT_CHANNEL, listener)
          return () => ipcMain.removeListener(COLOR_PICKER_RESULT_CHANNEL, listener)
        }))((event, value) => {
          const entry = findEntry(event)
          if (!entry || !value || typeof value !== 'object' || Array.isArray(value)) return
          const input = value as Record<string, unknown>
          if (input.nonce !== nonce) return
          if (input.cancel === true) {
            finish(undefined)
            return
          }
          const picked = input.picked as Record<string, unknown> | undefined
          if (!picked || typeof picked !== 'object') return
          const hex = typeof picked.hex === 'string' ? picked.hex.toUpperCase() : ''
          const r = Number(picked.r)
          const g = Number(picked.g)
          const b = Number(picked.b)
          const localX = Number(picked.x)
          const localY = Number(picked.y)
          if (!/^#[0-9A-F]{6}$/.test(hex)) return
          if (![r, g, b].every(c => Number.isSafeInteger(c) && c >= 0 && c <= 255)) return
          if (!Number.isSafeInteger(localX) || !Number.isSafeInteger(localY)) return
          const snap = entry[1]
          finish({
            hex,
            rgb: { r, g, b },
            hsl: rgbToHsl(r, g, b),
            x: snap.bounds.x + localX,
            y: snap.bounds.y + localY,
            displayId: snap.displayId
          })
        })

        let primaryOverlay: ColorPickerOverlayWindow | undefined
        for (const snap of snapshots) {
          if (finished || combined.aborted) break
          const win = (this.dependencies.createWindow ?? ((rect, token) => {
            const overlay = new BrowserWindow({
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
              ...(platform === 'darwin' ? { type: 'panel' } : { thickFrame: false }),
              frame: false,
              transparent: false,
              backgroundColor: '#000000',
              resizable: false,
              movable: false,
              hasShadow: false,
              show: false,
              alwaysOnTop: true,
              skipTaskbar: true,
              enableLargerThanScreen: true,
              fullscreenable: true,
              acceptFirstMouse: true,
              webPreferences: {
                preload: this.preload,
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: true,
                webSecurity: true,
                additionalArguments: [
                  `--ztools-color-picker=${token}`,
                  `--ztools-locale=${getResolvedLocale()}`
                ]
              }
            })
            return overlay
          }))(snap.bounds, nonce)

          this.#windows.add(win)
          owned.set(win, snap)

          const cursorInDisplay =
            initialCursor.x >= snap.bounds.x &&
            initialCursor.x < snap.bounds.x + snap.bounds.width &&
            initialCursor.y >= snap.bounds.y &&
            initialCursor.y < snap.bounds.y + snap.bounds.height
          if (cursorInDisplay || !primaryOverlay) {
            primaryOverlay = win
          }

          win.once('closed', () => {
            this.#windows.delete(win)
            if (!closing) finish(undefined)
          })
          win.webContents.setZoomFactor(1)
          if (!this.dependencies.createWindow) {
            const overlay = win as BrowserWindow
            overlay.setMenu(null)
            overlay.setAlwaysOnTop(true, 'screen-saver', 1)
            overlay.setBounds(snap.bounds, false)
            overlay.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
            overlay.webContents.on('will-navigate', (event, url) => {
              if (url !== COLOR_PICKER_OVERLAY_URL) event.preventDefault()
            })
            overlay.webContents.on('will-attach-webview', event => event.preventDefault())
          }

          void win.loadURL(COLOR_PICKER_OVERLAY_URL).then(() => {
            if (!finished && !win.isDestroyed()) {
              if (!this.dependencies.createWindow) {
                const overlay = win as BrowserWindow
                overlay.setBounds(snap.bounds, false)
                overlay.setAlwaysOnTop(true, 'screen-saver', 1)
              }
              win.show()
              if (!this.dependencies.createWindow) {
                const overlay = win as BrowserWindow
                // Windows DWM 可能在首次 show 时把无框窗裁切到 workArea（扣掉任务栏）；再次强制覆盖整块显示器 bounds
                overlay.setBounds(snap.bounds, false)
                const after = overlay.getBounds()
                if (after.height < snap.bounds.height || after.width < snap.bounds.width) {
                  overlay.setFullScreen(true)
                }
                overlay.setAlwaysOnTop(true, 'screen-saver', 1)
              }
              if (win === primaryOverlay) {
                win.focus()
              }
            }
          }).catch(() => {
            if (!finished) finish(undefined, failed(t('colorPicker.error.overlayLoadFailed')))
          })
        }

        if (combined.aborted) onAbort()
      })
    } finally {
      closing = true
      if (timer) clearTimeout(timer)
      detachDisplayChanges()
      detachResult()
      detachReady()
      combined.removeEventListener('abort', onAbort)
      try {
        await this.#closeAll()
      } finally {
        this.#active = undefined
        drain()
      }
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true
    const active = this.#active
    active?.controller.abort()
    await active?.drained
    await this.#closeAll()
  }

  async #closeAll(): Promise<void> {
    await Promise.allSettled(
      [...this.#windows].map(win => new Promise<void>(resolve => {
        if (win.isDestroyed()) {
          this.#windows.delete(win)
          resolve()
          return
        }
        const done = () => {
          clearTimeout(timer)
          this.#windows.delete(win)
          resolve()
        }
        const timer = setTimeout(() => {
          win.removeListener('closed', done)
          this.#windows.delete(win)
          resolve()
        }, this.dependencies.closeTimeoutMs ?? 1500)
        win.once('closed', done)
        try {
          win.destroy()
        } catch {
          done()
        }
      }))
    )
  }
}
