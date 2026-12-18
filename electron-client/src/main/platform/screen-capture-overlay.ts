import { BrowserWindow, desktopCapturer, ipcMain, nativeImage, screen, systemPreferences } from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import {
  SCREEN_CAPTURE_ANNOTATION_TOOL_IDS,
  type AnnotationToolId
} from '../../contracts/method-params.js'
import { getResolvedLocale, t } from '../i18n/index.js'
import type { ScreenRectangle } from '../services/screen-service.js'
import {
  captureDesktopSourcesWithBlackFrameRetry,
  inspectCaptureImage,
  type DesktopCaptureDisplayLike,
  type DesktopCaptureSourceLike
} from './common/capture-diagnostics.js'
import { captureWindowsDisplaySnapshots, type WindowsDisplaySnapshot } from './windows/native-screen-capture.js'

export const SCREEN_CAPTURE_OVERLAY_URL = 'ztools://web/platform/screen-capture-overlay.html'
export const SCREEN_CAPTURE_READY_CHANNEL = 'ztools:screen-capture-ready'
export const SCREEN_CAPTURE_INIT_CHANNEL = 'ztools:screen-capture-init'
export const SCREEN_CAPTURE_ACTIVE_DISPLAY_CHANNEL = 'ztools:screen-capture-active-display'
export const SCREEN_CAPTURE_CLEAR_SELECTION_CHANNEL = 'ztools:screen-capture-clear-selection'
export const SCREEN_CAPTURE_SUBMIT_CHANNEL = 'ztools:screen-capture-submit'
export const SCREEN_CAPTURE_CANCEL_CHANNEL = 'ztools:screen-capture-cancel'
export const SCREEN_CAPTURE_DIAG_CHANNEL = 'ztools:screen-capture-diag'

/** 合法的截图标注工具 ID 列表（与 method-params 共享单一信源） */
export const ANNOTATION_TOOL_IDS = SCREEN_CAPTURE_ANNOTATION_TOOL_IDS
export type { AnnotationToolId }

export type InteractiveCaptureAction = 'confirm' | 'copy' | 'save-as' | 'pin' | 'ocr'

export interface InteractiveCaptureOptions {
  mode: 'capture' | 'select-only'
  showToolbar: boolean
  autoFinishOnSelect: boolean
  allowResize: boolean
  allowAnnotate: boolean
  tools?: readonly AnnotationToolId[]
  copyToClipboard: boolean
  allowSaveAs: boolean
  allowPin?: boolean
  allowOcr?: boolean
}

export interface InteractiveCaptureOutcome {
  rect: ScreenRectangle
  displayId: number
  scaleFactor: number
  pngBuffer?: Buffer
  pixelWidth?: number
  pixelHeight?: number
  action: InteractiveCaptureAction
  annotated: boolean
}

export interface InteractiveCaptureBackend {
  capture(options: InteractiveCaptureOptions, signal?: AbortSignal): Promise<InteractiveCaptureOutcome | undefined>
  stop(): Promise<void>
}

export interface CaptureImageLike {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  crop(rect: ScreenRectangle): CaptureImageLike
  toPNG(): Buffer
}

export interface CaptureDisplaySnapshot {
  displayId: number
  bounds: ScreenRectangle
  scaleFactor: number
  pixelWidth: number
  pixelHeight: number
  image: CaptureImageLike
  pngBytes: Uint8Array
}

export interface ScreenCaptureOverlayWindow {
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

export interface ScreenCaptureOverlayEvent {
  sender: unknown
  senderFrame: unknown
}

export interface ScreenCaptureSubmitReply {
  ok: boolean
  error?: string
}

type ScreenEventSource = Pick<typeof screen, 'on' | 'removeListener'>

/** 允许回传的标注 PNG 最大字节数与最大像素总量（32 MiB / 32M px） */
const MAX_ANNOTATED_PNG_BYTES = 32 * 1024 * 1024
const MAX_ANNOTATED_PIXELS = 32 * 1024 * 1024
const PNG_MAGIC = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] as const
const ALLOWED_ACTIONS = new Set<string>(['confirm', 'copy', 'save-as', 'pin', 'ocr'])
const ALLOWED_TOOL_SET = new Set<string>(ANNOTATION_TOOL_IDS)

function failed(message?: string, i18nKey = 'screenCapture.error.failed'): ZToolsError {
  return new ZToolsError(errorCodes.screenError, message || t(i18nKey), { i18nKey })
}

function cancelled(): ZToolsError {
  return new ZToolsError(errorCodes.callerDestroyed, t('screenCapture.error.cancelled'), {
    i18nKey: 'screenCapture.error.cancelled'
  })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

function resolveTools(tools?: readonly AnnotationToolId[]): AnnotationToolId[] {
  if (!Array.isArray(tools) || tools.length === 0) {
    return [...ANNOTATION_TOOL_IDS]
  }
  const unique: AnnotationToolId[] = []
  for (const item of tools) {
    if (ALLOWED_TOOL_SET.has(item) && !unique.includes(item)) {
      unique.push(item)
    }
  }
  return unique.length > 0 ? unique : [...ANNOTATION_TOOL_IDS]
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
      } catch (err) {
        console.warn('[ScreenCaptureOverlay] 移除显示器变更监听失败:', err)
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

export interface CaptureAllDisplaySnapshotsDependencies {
  readonly platform?: NodeJS.Platform
  readonly captureNative?: (signal?: AbortSignal) => Promise<WindowsDisplaySnapshot[] | undefined>
  readonly getAllDisplays?: () => readonly DesktopCaptureDisplayLike[]
  readonly getDesktopSources?: (
    thumbnailSize: { width: number; height: number }
  ) => Promise<readonly DesktopCaptureSourceLike[]>
  readonly retryDelayMs?: number
}

/**
 * 抓取全部显示器的原始物理分辨率冻结快照（跨 Windows Per-Monitor DPI 与 macOS Retina）。
 * Windows 平台优先走原生侧车（兼容 HDR / Win11 ACM / 广色域 ICC），异常时平滑回退至 desktopCapturer；
 * 若原生侧车返回全黑样本，自动经 desktopCapturer 交叉验证；desktopCapturer 首次黑帧自动短暂重试。
 * 主进程保留 NativeImage 供无标注直裁，同时编码 pngBytes 下发给覆盖窗显示。
 */
export async function captureAllDisplaySnapshots(
  signal?: AbortSignal,
  deps: CaptureAllDisplaySnapshotsDependencies = {}
): Promise<CaptureDisplaySnapshot[]> {
  const platform = deps.platform ?? process.platform
  const startedAt = Date.now()
  let nativeSnapshots: WindowsDisplaySnapshot[] | undefined

  if (platform === 'win32') {
    try {
      nativeSnapshots = await (deps.captureNative ?? (sig => captureWindowsDisplaySnapshots({ signal: sig })))(signal)
      if (nativeSnapshots && nativeSnapshots.length > 0) {
        const hasSuspectedBlack = nativeSnapshots.some(snap => snap.allBlack === true)
        if (!hasSuspectedBlack) {
          return nativeSnapshots.map(snap => ({
            displayId: snap.displayId,
            bounds: snap.bounds,
            scaleFactor: snap.scaleFactor,
            pixelWidth: snap.pixelWidth,
            pixelHeight: snap.pixelHeight,
            image: snap.image,
            pngBytes: snap.pngBytes
          }))
        }
        console.warn('[ScreenCaptureOverlay] 原生抓屏包含疑似全黑显示器，尝试使用 desktopCapturer 交叉验证')
      }
    } catch (err) {
      if ((err instanceof Error && err.name === 'AbortError') || signal?.aborted) {
        throw cancelled()
      }
      console.warn('[ScreenCaptureOverlay] Windows 原生色彩抓屏失败，回退至 desktopCapturer:', err instanceof Error ? err.message : String(err))
    }
  }

  const displays = (deps.getAllDisplays ?? (() => screen.getAllDisplays()))()
  if (!displays.length) {
    throw failed(t('screenCapture.error.noDisplay'), 'screenCapture.error.noDisplay')
  }
  const maxWidth = Math.max(...displays.map(d => Math.ceil(d.bounds.width * (d.scaleFactor || 1))))
  const maxHeight = Math.max(...displays.map(d => Math.ceil(d.bounds.height * (d.scaleFactor || 1))))
  const thumbnailSize = { width: Math.max(1, maxWidth), height: Math.max(1, maxHeight) }

  let retryRes
  try {
    retryRes = await captureDesktopSourcesWithBlackFrameRetry({
      scopeLabel: 'ScreenCaptureOverlay',
      displays,
      thumbnailSize,
      getSources: deps.getDesktopSources ?? (size => desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size })),
      signal,
      ...(deps.retryDelayMs !== undefined ? { retryDelayMs: deps.retryDelayMs } : {})
    })
  } catch (err) {
    if ((err instanceof Error && err.name === 'AbortError') || signal?.aborted) {
      throw cancelled()
    }
    if (nativeSnapshots && nativeSnapshots.length > 0) {
      console.warn('[ScreenCaptureOverlay] desktopCapturer 交叉验证异常，保留原生抓屏结果:', err instanceof Error ? err.message : String(err))
      return nativeSnapshots.map(snap => ({
        displayId: snap.displayId,
        bounds: snap.bounds,
        scaleFactor: snap.scaleFactor,
        pixelWidth: snap.pixelWidth,
        pixelHeight: snap.pixelHeight,
        image: snap.image,
        pngBytes: snap.pngBytes
      }))
    }
    throw err
  }

  const nativeById = new Map<number, WindowsDisplaySnapshot>(
    (nativeSnapshots ?? []).map(snap => [snap.displayId, snap])
  )
  const snapshots: CaptureDisplaySnapshot[] = []
  const diagParts: string[] = []

  for (const display of displays) {
    const matched = retryRes.matchedByDisplayId.get(display.id)
    const nativeSnap = nativeById.get(display.id)

    // 如果是在对原生全黑结果做交叉验证，仅当 desktopCapturer 拿到非黑帧时才替换；否则保留原生快照（含颜色信息）
    if (nativeSnap) {
      if (nativeSnap.allBlack && matched && !matched.inspection.allBlack) {
        const thumb = matched.source.thumbnail as unknown as CaptureImageLike
        const pngBuffer = thumb.toPNG()
        if (pngBuffer.length > 0) {
          diagParts.push(`display=${display.id}:cross_verified_desktop_replaced(${matched.inspection.width}x${matched.inspection.height},maxChan=${matched.inspection.maxChannel})`)
          snapshots.push({
            displayId: display.id,
            bounds: { ...display.bounds },
            scaleFactor: display.scaleFactor || 1,
            pixelWidth: matched.inspection.width,
            pixelHeight: matched.inspection.height,
            image: thumb,
            pngBytes: new Uint8Array(pngBuffer)
          })
          continue
        }
      }
      diagParts.push(`display=${display.id}:kept_native(allBlack=${Boolean(nativeSnap.allBlack)})`)
      snapshots.push({
        displayId: nativeSnap.displayId,
        bounds: nativeSnap.bounds,
        scaleFactor: nativeSnap.scaleFactor,
        pixelWidth: nativeSnap.pixelWidth,
        pixelHeight: nativeSnap.pixelHeight,
        image: nativeSnap.image,
        pngBytes: nativeSnap.pngBytes
      })
      continue
    }

    if (!matched) {
      throw failed(t('screenCapture.error.captureFailed'), 'screenCapture.error.captureFailed')
    }
    const thumb = matched.source.thumbnail as unknown as CaptureImageLike
    const size = thumb.getSize()
    const pngBuffer = thumb.toPNG()
    if (pngBuffer.length === 0) {
      throw failed(t('screenCapture.error.captureFailed'), 'screenCapture.error.captureFailed')
    }
    const insp = inspectCaptureImage(matched.source.thumbnail)
    diagParts.push(`display=${display.id}:${size.width}x${size.height},png=${pngBuffer.length},allBlack=${insp.allBlack},maxChan=${insp.maxChannel}`)
    snapshots.push({
      displayId: display.id,
      bounds: { ...display.bounds },
      scaleFactor: display.scaleFactor || 1,
      pixelWidth: size.width,
      pixelHeight: size.height,
      image: thumb,
      pngBytes: new Uint8Array(pngBuffer)
    })
  }

  console.info(
    `[ScreenCaptureOverlay] desktopCapturer 快照就绪 (${Date.now() - startedAt}ms, attempts=${retryRes.attempts}, hadBlack=${retryRes.hadBlackFrame}): ${diagParts.join(' | ')}`
  )
  return snapshots
}

export interface InteractiveScreenCaptureDependencies {
  platform?: NodeJS.Platform
  timeoutMs?: number
  closeTimeoutMs?: number
  captureSnapshots?: () => Promise<CaptureDisplaySnapshot[]>
  createWindow?: (bounds: ScreenRectangle, nonce: string) => ScreenCaptureOverlayWindow
  listenReady?: (callback: (event: ScreenCaptureOverlayEvent, value: unknown) => void) => () => void
  listenActiveDisplay?: (callback: (event: ScreenCaptureOverlayEvent, value: unknown) => void) => () => void
  listenCancel?: (callback: (event: ScreenCaptureOverlayEvent, value: unknown) => void) => () => void
  listenDiag?: (callback: (event: ScreenCaptureOverlayEvent, value: unknown) => void) => () => void
  handleSubmit?: (
    callback: (event: ScreenCaptureOverlayEvent, value: unknown) => Promise<ScreenCaptureSubmitReply> | ScreenCaptureSubmitReply
  ) => () => void
  screenEvents?: ScreenEventSource
  getCursorPoint?: () => { x: number; y: number }
  getScreenPermission?: () => string
  createNativeImage?: (buffer: Buffer) => Pick<CaptureImageLike, 'isEmpty' | 'getSize'>
}

/**
 * 跨平台（Windows + macOS）全屏冻结快照交互式截图引擎。
 * 状态机：idle -> capturing -> selecting -> closing -> idle
 * - 每个显示器一个安全隔离全屏覆盖窗，共享单次会话 UUID nonce；
 * - 多屏仅允许单个活动选区，任一屏开始框选即通知其余屏清空选区；
 * - 无标注直接用主进程内存中的物理高分快照精确裁剪，有标注严格校验回传 PNG 魔数与像素尺寸。
 */
export class InteractiveScreenCapture implements InteractiveCaptureBackend {
  readonly #windows = new Set<ScreenCaptureOverlayWindow>()
  #stopped = false
  #active: { controller: AbortController; drained: Promise<void> } | undefined

  constructor(
    private readonly preload: string,
    private readonly dependencies: InteractiveScreenCaptureDependencies = {}
  ) {
    if (!path.isAbsolute(preload)) {
      throw failed('Invalid preload path for screen capture overlay')
    }
  }

  async capture(
    options: InteractiveCaptureOptions,
    signal?: AbortSignal
  ): Promise<InteractiveCaptureOutcome | undefined> {
    const platform = this.dependencies.platform ?? process.platform
    if (platform !== 'darwin' && platform !== 'win32') {
      throw new ZToolsError(errorCodes.notSupported, t('screenCapture.error.unsupported'), {
        i18nKey: 'screenCapture.error.unsupported'
      })
    }
    if (this.#stopped || signal?.aborted) {
      throw cancelled()
    }
    if (this.#active || this.#windows.size > 0) {
      throw new ZToolsError(errorCodes.pluginBusy, t('screenCapture.error.busy'), {
        i18nKey: 'screenCapture.error.busy'
      })
    }

    // macOS 屏幕录制权限 Fail-Fast 校验，未授权时直接抛出明确权限错误
    if (platform === 'darwin') {
      const status = (this.dependencies.getScreenPermission ?? (() => systemPreferences.getMediaAccessStatus('screen')))()
      if (status === 'denied' || status === 'restricted' || status === 'not-determined') {
        throw new ZToolsError(errorCodes.permissionDenied, t('screenCapture.error.permissionDenied'), {
          i18nKey: 'screenCapture.error.permissionDenied'
        })
      }
    }

    const controller = new AbortController()
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    const nonce = randomUUID()
    let drain!: () => void
    this.#active = { controller, drained: new Promise<void>(resolve => { drain = resolve }) }

    const owned = new Map<ScreenCaptureOverlayWindow, CaptureDisplaySnapshot>()
    let snapshots: CaptureDisplaySnapshot[] = []
    let detachReady = () => {}
    let detachActiveDisplay = () => {}
    let detachCancel = () => {}
    let detachDiag = () => {}
    let detachSubmit = () => {}
    let detachDisplayChanges = () => {}
    let timer: NodeJS.Timeout | undefined
    let onAbort = () => {}
    let closing = false

    const resolvedTools = resolveTools(options.tools)

    try {
      const snapStart = Date.now()
      snapshots = await (this.dependencies.captureSnapshots ?? (() => captureAllDisplaySnapshots(combined)))()
      const snapCostMs = Date.now() - snapStart
      if (combined.aborted) {
        throw cancelled()
      }
      if (!Array.isArray(snapshots) || snapshots.length === 0) {
        throw failed(t('screenCapture.error.noDisplay'), 'screenCapture.error.noDisplay')
      }
      console.info(
        `[ScreenCaptureOverlay] 会话 ${nonce.slice(0, 8)} 冻屏采集完成 (${snapCostMs}ms, displays=${snapshots.length}): ${snapshots.map(s => `${s.displayId}:${s.pixelWidth}x${s.pixelHeight}@${s.scaleFactor}x(png=${s.pngBytes.byteLength})`).join(', ')}`
      )

      const initialCursor = (this.dependencies.getCursorPoint ?? (() => screen.getCursorScreenPoint()))()

      return await new Promise<InteractiveCaptureOutcome | undefined>((resolve, reject) => {
        let finished = false
        const finish = (outcome?: InteractiveCaptureOutcome, error?: ZToolsError) => {
          if (finished) return
          finished = true
          if (error) reject(error)
          else resolve(outcome)
        }

        onAbort = () => finish(undefined, cancelled())
        timer = setTimeout(
          () => finish(undefined, new ZToolsError(errorCodes.requestTimeout, t('screenCapture.error.timeout'), {
            i18nKey: 'screenCapture.error.timeout'
          })),
          this.dependencies.timeoutMs ?? 180_000
        )
        combined.addEventListener('abort', onAbort, { once: true })

        try {
          detachDisplayChanges = observeDisplayChanges(
            this.dependencies.screenEvents ?? screen,
            () => finish(undefined, failed(t('screenCapture.error.displayChanged'), 'screenCapture.error.displayChanged'))
          )
        } catch (err) {
          console.warn('[ScreenCaptureOverlay] 监听显示器变更失败:', err)
          finish(undefined, failed())
          return
        }

        const findEntry = (event: ScreenCaptureOverlayEvent) =>
          [...owned].find(
            ([win]) =>
              event.sender === win.webContents &&
              event.senderFrame === win.webContents.mainFrame &&
              win.webContents.getURL() === SCREEN_CAPTURE_OVERLAY_URL
          )

        detachReady = (this.dependencies.listenReady ?? (cb => {
          const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
          ipcMain.on(SCREEN_CAPTURE_READY_CHANNEL, listener)
          return () => ipcMain.removeListener(SCREEN_CAPTURE_READY_CHANNEL, listener)
        }))((event, value) => {
          if (!isPlainRecord(value) || value.nonce !== nonce) return
          const entry = findEntry(event)
          if (!entry) return
          const [win, snap] = entry
          const actualBounds = typeof win.getBounds === 'function' ? win.getBounds() : snap.bounds
          console.info(
            `[ScreenCaptureOverlay] 会话 ${nonce.slice(0, 8)} 覆盖窗就绪，下发冻屏 init: display=${snap.displayId}, bounds=${JSON.stringify(snap.bounds)}, actualBounds=${JSON.stringify(actualBounds)}, png=${snap.pngBytes.byteLength}`
          )
          win.webContents.send(SCREEN_CAPTURE_INIT_CHANNEL, {
            nonce,
            displayId: snap.displayId,
            bounds: snap.bounds,
            windowBounds: actualBounds,
            scaleFactor: snap.scaleFactor,
            pixelWidth: snap.pixelWidth,
            pixelHeight: snap.pixelHeight,
            pngBytes: snap.pngBytes,
            initialCursor: {
              x: initialCursor.x - actualBounds.x,
              y: initialCursor.y - actualBounds.y
            },
            options: {
              ...options,
              tools: resolvedTools
            }
          })
        })

        detachActiveDisplay = (this.dependencies.listenActiveDisplay ?? (cb => {
          const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
          ipcMain.on(SCREEN_CAPTURE_ACTIVE_DISPLAY_CHANNEL, listener)
          return () => ipcMain.removeListener(SCREEN_CAPTURE_ACTIVE_DISPLAY_CHANNEL, listener)
        }))((event, value) => {
          if (!isPlainRecord(value) || value.nonce !== nonce) return
          const entry = findEntry(event)
          if (!entry) return
          const [activeWin] = entry
          for (const otherWin of owned.keys()) {
            if (otherWin !== activeWin && !otherWin.isDestroyed()) {
              otherWin.webContents.send(SCREEN_CAPTURE_CLEAR_SELECTION_CHANNEL, { nonce })
            }
          }
        })

        detachCancel = (this.dependencies.listenCancel ?? (cb => {
          const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
          ipcMain.on(SCREEN_CAPTURE_CANCEL_CHANNEL, listener)
          return () => ipcMain.removeListener(SCREEN_CAPTURE_CANCEL_CHANNEL, listener)
        }))((event, value) => {
          if (!isPlainRecord(value) || value.nonce !== nonce) return
          const entry = findEntry(event)
          if (!entry) return
          console.info(`[ScreenCaptureOverlay] 会话 ${nonce.slice(0, 8)} 用户取消截图 (display=${entry[1].displayId})`)
          finish(undefined)
        })

        detachDiag = (this.dependencies.listenDiag ?? (cb => {
          if (!ipcMain || typeof ipcMain.on !== 'function') {
            return () => {}
          }
          const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
          ipcMain.on(SCREEN_CAPTURE_DIAG_CHANNEL, listener)
          return () => ipcMain.removeListener(SCREEN_CAPTURE_DIAG_CHANNEL, listener)
        }))((event, value) => {
          if (!isPlainRecord(value) || value.nonce !== nonce) return
          const entry = findEntry(event)
          if (!entry) return
          const stage = typeof value.stage === 'string' ? value.stage.slice(0, 64) : 'unknown'
          const detail = isPlainRecord(value.detail) ? JSON.stringify(value.detail).slice(0, 512) : ''
          const sessionTag = nonce.slice(0, 8)
          if (value.level === 'warn') {
            console.warn(`[ScreenCaptureOverlay:Renderer] session=${sessionTag} display=${entry[1].displayId} stage=${stage} ${detail}`)
          } else {
            console.info(`[ScreenCaptureOverlay:Renderer] session=${sessionTag} display=${entry[1].displayId} stage=${stage} ${detail}`)
          }
        })

        detachSubmit = (this.dependencies.handleSubmit ?? (cb => {
          const handler = (event: Electron.IpcMainInvokeEvent, value: unknown) => cb(event, value)
          ipcMain.handle(SCREEN_CAPTURE_SUBMIT_CHANNEL, handler)
          return () => ipcMain.removeHandler(SCREEN_CAPTURE_SUBMIT_CHANNEL)
        }))((event, value): ScreenCaptureSubmitReply => {
          if (finished) {
            return { ok: false, error: t('screenCapture.error.alreadyFinished') }
          }
          const entry = findEntry(event)
          if (!entry) {
            return { ok: false, error: t('screenCapture.error.invalidSender') }
          }
          if (!isPlainRecord(value) || value.nonce !== nonce) {
            return { ok: false, error: t('screenCapture.error.invalidNonce') }
          }
          const rawAction = value.action
          if (typeof rawAction !== 'string' || !ALLOWED_ACTIONS.has(rawAction)) {
            return { ok: false, error: t('screenCapture.error.invalidAction') }
          }
          const action = rawAction as InteractiveCaptureAction

          const rawRect = value.rect
          const snap = entry[1]
          if (!isPlainRecord(rawRect)) {
            return { ok: false, error: t('screenCapture.error.invalidRect') }
          }
          const rx = rawRect.x
          const ry = rawRect.y
          const rw = rawRect.width
          const rh = rawRect.height
          if (
            !Number.isSafeInteger(rx) ||
            !Number.isSafeInteger(ry) ||
            !Number.isSafeInteger(rw) ||
            !Number.isSafeInteger(rh)
          ) {
            return { ok: false, error: t('screenCapture.error.invalidRect') }
          }
          const localRect: ScreenRectangle = {
            x: rx as number,
            y: ry as number,
            width: rw as number,
            height: rh as number
          }
          if (
            localRect.x < 0 ||
            localRect.y < 0 ||
            localRect.width < 1 ||
            localRect.height < 1 ||
            localRect.x + localRect.width > snap.bounds.width ||
            localRect.y + localRect.height > snap.bounds.height
          ) {
            return { ok: false, error: t('screenCapture.error.invalidRect') }
          }

          const globalRect: ScreenRectangle = {
            x: snap.bounds.x + localRect.x,
            y: snap.bounds.y + localRect.y,
            width: localRect.width,
            height: localRect.height
          }

          // 仅框选模式：不裁剪图片，直接返回全局坐标与显示器信息
          if (options.mode === 'select-only') {
            finish({
              rect: globalRect,
              displayId: snap.displayId,
              scaleFactor: snap.scaleFactor,
              action: 'confirm',
              annotated: false
            })
            return { ok: true }
          }

          const annotated = value.annotated === true
          if (!annotated) {
            const scaleX = snap.pixelWidth / snap.bounds.width
            const scaleY = snap.pixelHeight / snap.bounds.height
            const left = Math.max(0, Math.floor(localRect.x * scaleX))
            const top = Math.max(0, Math.floor(localRect.y * scaleY))
            const cropWidth = Math.min(snap.pixelWidth - left, Math.max(1, Math.ceil(localRect.width * scaleX)))
            const cropHeight = Math.min(snap.pixelHeight - top, Math.max(1, Math.ceil(localRect.height * scaleY)))
            if (cropWidth < 1 || cropHeight < 1) {
              return { ok: false, error: t('screenCapture.error.cropFailed') }
            }
            const cropped = snap.image.crop({ x: left, y: top, width: cropWidth, height: cropHeight })
            if (cropped.isEmpty()) {
              return { ok: false, error: t('screenCapture.error.cropFailed') }
            }
            const pngBuffer = cropped.toPNG()
            if (pngBuffer.length === 0) {
              return { ok: false, error: t('screenCapture.error.cropFailed') }
            }
            const croppedSize = cropped.getSize()
            finish({
              rect: globalRect,
              displayId: snap.displayId,
              scaleFactor: snap.scaleFactor,
              pngBuffer,
              pixelWidth: croppedSize.width > 0 ? croppedSize.width : cropWidth,
              pixelHeight: croppedSize.height > 0 ? croppedSize.height : cropHeight,
              action,
              annotated: false
            })
            return { ok: true }
          }

          // 有标注模式：严格校验覆盖窗回传的 PNG 魔数、字节大小与解码后像素尺寸
          const rawBytes = value.pngBytes
          if (!(rawBytes instanceof Uint8Array)) {
            return { ok: false, error: t('screenCapture.error.invalidAnnotatedPng') }
          }
          if (
            rawBytes.byteLength < 1 ||
            rawBytes.byteLength > MAX_ANNOTATED_PNG_BYTES ||
            !hasPngMagic(rawBytes)
          ) {
            return { ok: false, error: t('screenCapture.error.invalidAnnotatedPng') }
          }
          const pngBuffer = Buffer.from(rawBytes)
          const decodeImage = this.dependencies.createNativeImage ?? (buf => nativeImage.createFromBuffer(buf))
          let decoded: Pick<CaptureImageLike, 'isEmpty' | 'getSize'>
          try {
            decoded = decodeImage(pngBuffer)
          } catch (err) {
            console.warn('[ScreenCaptureOverlay] 解码标注 PNG 失败:', err)
            return { ok: false, error: t('screenCapture.error.invalidAnnotatedPng') }
          }
          if (!decoded || decoded.isEmpty()) {
            return { ok: false, error: t('screenCapture.error.invalidAnnotatedPng') }
          }
          const size = decoded.getSize()
          if (
            !Number.isSafeInteger(size.width) ||
            !Number.isSafeInteger(size.height) ||
            size.width < 1 ||
            size.height < 1 ||
            size.width * size.height > MAX_ANNOTATED_PIXELS
          ) {
            return { ok: false, error: t('screenCapture.error.invalidAnnotatedPng') }
          }

          finish({
            rect: globalRect,
            displayId: snap.displayId,
            scaleFactor: snap.scaleFactor,
            pngBuffer,
            pixelWidth: size.width,
            pixelHeight: size.height,
            action,
            annotated: true
          })
          return { ok: true }
        })

        let primaryOverlay: ScreenCaptureOverlayWindow | undefined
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
                  `--ztools-screen-capture=${token}`,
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
              if (url !== SCREEN_CAPTURE_OVERLAY_URL) event.preventDefault()
            })
            overlay.webContents.on('will-attach-webview', event => event.preventDefault())
          }

          void win.loadURL(SCREEN_CAPTURE_OVERLAY_URL).then(() => {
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
            if (!finished) {
              finish(undefined, failed(t('screenCapture.error.overlayLoadFailed'), 'screenCapture.error.overlayLoadFailed'))
            }
          })
        }

        if (combined.aborted) onAbort()
      })
    } finally {
      closing = true
      if (timer) clearTimeout(timer)
      const cleanupActions = [
        detachDisplayChanges,
        detachSubmit,
        detachCancel,
        detachDiag,
        detachActiveDisplay,
        detachReady
      ]
      for (const action of cleanupActions) {
        try {
          action()
        } catch (err) {
          console.warn('[ScreenCaptureOverlay] 释放会话监听失败:', err)
        }
      }
      combined.removeEventListener('abort', onAbort)
      // 清空全部覆盖窗映射与大内存屏幕快照引用，防止高分位图滞留内存
      owned.clear()
      snapshots.length = 0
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
        } catch (err) {
          console.warn('[ScreenCaptureOverlay] 销毁截图覆盖窗失败:', err)
          done()
        }
      }))
    )
  }
}
