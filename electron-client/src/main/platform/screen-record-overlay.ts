import { BrowserWindow, ipcMain, screen, systemPreferences } from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { getResolvedLocale, t } from '../i18n/index.js'
import type { ScreenRectangle } from '../services/screen-service.js'
import {
  captureAllDisplaySnapshots,
  SCREEN_CAPTURE_OVERLAY_URL,
  type CaptureDisplaySnapshot
} from './screen-capture-overlay.js'
import type {
  RecordDisplayRegion,
  RecordOverlayHandlers,
  RecordOverlayOpenOptions,
  RecordOverlayPhase,
  RecordOverlaySession,
  RecordOverlayStateUpdate,
  RecordPixelRect
} from './screen-record-overlay-types.js'

export type {
  RecordDisplayRegion,
  RecordOverlayHandlers,
  RecordOverlayOpenOptions,
  RecordOverlayPhase,
  RecordOverlaySession,
  RecordOverlayStateUpdate,
  RecordPixelRect
}

export const SCREEN_RECORD_OVERLAY_READY_CHANNEL = 'ztools:screen-record-overlay-ready'
export const SCREEN_RECORD_OVERLAY_INIT_CHANNEL = 'ztools:screen-record-overlay-init'
export const SCREEN_RECORD_OVERLAY_STATE_CHANNEL = 'ztools:screen-record-overlay-state'
export const SCREEN_RECORD_OVERLAY_CLEAR_SELECTION_CHANNEL = 'ztools:screen-record-overlay-clear-selection'
export const SCREEN_RECORD_OVERLAY_ACTIVE_DISPLAY_CHANNEL = 'ztools:screen-record-overlay-active-display'
export const SCREEN_RECORD_OVERLAY_PASSTHROUGH_CHANNEL = 'ztools:screen-record-overlay-passthrough'
export const SCREEN_RECORD_OVERLAY_MOVE_CHANNEL = 'ztools:screen-record-overlay-move'
export const SCREEN_RECORD_OVERLAY_ACTION_CHANNEL = 'ztools:screen-record-overlay-action'

export type RecordOverlayWindowRole = 'overlay' | 'toolbar'

export interface RecordOverlayDisplayLike {
  readonly id: number
  readonly bounds: ScreenRectangle
  readonly workArea: ScreenRectangle
  readonly scaleFactor: number
}

export interface RecordOverlayCreateWindowOptions {
  readonly role: RecordOverlayWindowRole
  readonly bounds: ScreenRectangle
  readonly nonce: string
  readonly focusable: boolean
  readonly locale: string
}

export interface ScreenRecordOverlayWindow {
  webContents: {
    id: number
    mainFrame: unknown
    getURL(): string
    setZoomFactor(value: number): void
    send(channel: string, ...args: unknown[]): void
  }
  loadURL(url: string): Promise<unknown>
  show(): void
  showInactive?: () => void
  focus(): void
  blur(): void
  isFocused?: () => boolean
  setFocusable(focusable: boolean): void
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void
  setContentProtection(enable: boolean): void
  setAlwaysOnTop(flag: boolean, level?: 'screen-saver' | 'floating' | 'normal', relativeLevel?: number): void
  setBounds(bounds: ScreenRectangle, animate?: boolean): void
  getBounds(): ScreenRectangle
  setMenu?: (menu: null) => void
  destroy(): void
  isDestroyed(): boolean
  once(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface ScreenRecordOverlayEvent {
  sender: unknown
  senderFrame: unknown
}

type ScreenEventSource = Pick<typeof screen, 'on' | 'removeListener'>

export interface InteractiveScreenRecordOverlayDependencies {
  platform?: NodeJS.Platform
  selectTimeoutMs?: number
  closeTimeoutMs?: number
  captureSnapshots?: () => Promise<CaptureDisplaySnapshot[]>
  getAllDisplays?: () => RecordOverlayDisplayLike[]
  getPrimaryDisplay?: () => RecordOverlayDisplayLike
  getCursorPoint?: () => { x: number; y: number }
  getScreenPermission?: () => string
  screenEvents?: ScreenEventSource
  createWindow?: (options: RecordOverlayCreateWindowOptions) => ScreenRecordOverlayWindow
  listenReady?: (callback: (event: ScreenRecordOverlayEvent, value: unknown) => void) => () => void
  listenActiveDisplay?: (callback: (event: ScreenRecordOverlayEvent, value: unknown) => void) => () => void
  listenPassthrough?: (callback: (event: ScreenRecordOverlayEvent, value: unknown) => void) => () => void
  listenMove?: (callback: (event: ScreenRecordOverlayEvent, value: unknown) => void) => () => void
  listenAction?: (callback: (event: ScreenRecordOverlayEvent, value: unknown) => void) => () => void
}

interface OverlayWindowEntry {
  readonly win: ScreenRecordOverlayWindow
  display: RecordOverlayDisplayLike
  pixelWidth: number
  pixelHeight: number
  pngBytes: Uint8Array | undefined
  ready: boolean
  readonly passthroughOnly: boolean
  focusable: boolean
  recordingPassthroughApplied: boolean
}

const DEFAULT_SELECT_TIMEOUT_MS = 180_000
const DEFAULT_CLOSE_TIMEOUT_MS = 1500
const TOOLBAR_DEFAULT_WIDTH = 440
const TOOLBAR_DEFAULT_HEIGHT = 56
const TOOLBAR_MIN_WIDTH = 340
const TOOLBAR_MAX_WIDTH = 560
const TOOLBAR_MIN_HEIGHT = 48
const TOOLBAR_MAX_HEIGHT = 76
const TOOLBAR_MARGIN = 12
const TOOLBAR_BOTTOM_OFFSET = 24
const MAX_MOVE_DELTA = 8192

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

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  if (max < min) return min
  return Math.min(max, Math.max(min, value))
}

function clampScaleFactor(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  return clamp(value, 0.5, 4)
}

function isRecordingStagePhase(phase: RecordOverlayPhase): boolean {
  return phase === 'countdown' || phase === 'recording' || phase === 'paused' || phase === 'finalizing'
}

function resolveLocaleOption(locale?: string): 'zh-CN' | 'en-US' {
  const raw = locale || getResolvedLocale()
  const normalized = String(raw).trim().split(/[.@]/)[0]?.replace(/_/g, '-').toLowerCase() ?? ''
  return normalized === 'zh' || normalized.startsWith('zh-') ? 'zh-CN' : 'en-US'
}

function toDisplayLike(display: Electron.Display): RecordOverlayDisplayLike {
  return {
    id: display.id,
    bounds: { ...display.bounds },
    workArea: { ...display.workArea },
    scaleFactor: clampScaleFactor(display.scaleFactor)
  }
}

function resolveTargetDisplay(
  displays: readonly RecordOverlayDisplayLike[],
  primaryDisplay: RecordOverlayDisplayLike | undefined,
  cursorPoint: { x: number; y: number },
  targetDisplayId?: string
): RecordOverlayDisplayLike {
  if (targetDisplayId && targetDisplayId.trim()) {
    const targetId = targetDisplayId.trim()
    const matched = displays.find(item => String(item.id) === targetId)
    if (matched) return matched
  }

  const cursorDisplay = displays.find(
    item =>
      cursorPoint.x >= item.bounds.x &&
      cursorPoint.x < item.bounds.x + item.bounds.width &&
      cursorPoint.y >= item.bounds.y &&
      cursorPoint.y < item.bounds.y + item.bounds.height
  )
  if (cursorDisplay) return cursorDisplay

  if (primaryDisplay) {
    const primaryMatch = displays.find(item => item.id === primaryDisplay.id)
    if (primaryMatch) return primaryMatch
    return primaryDisplay
  }

  const first = displays[0]
  if (!first) {
    throw failed(t('screenCapture.error.noDisplay'), 'screenCapture.error.noDisplay')
  }
  return first
}

function buildFullDisplayRegion(display: RecordOverlayDisplayLike): RecordDisplayRegion {
  const width = Math.max(1, Math.round(display.bounds.width))
  const height = Math.max(1, Math.round(display.bounds.height))
  return {
    displayId: String(display.id),
    scaleFactor: clampScaleFactor(display.scaleFactor),
    localRect: { x: 0, y: 0, width, height },
    globalRect: {
      x: Math.round(display.bounds.x),
      y: Math.round(display.bounds.y),
      width,
      height
    }
  }
}

/**
 * 校验并规范化渲染层上报的局部选区：
 * - 拒绝非整数、负坐标、零尺寸或起点完全越界；
 * - 对宽高因 DPI 舍入略超出右/下边的情况执行安全 clamp；
 * - 全局坐标严格由主进程以 display.bounds + localRect 合成，防止前端伪造。
 */
export function normalizeAndClampRecordRegion(
  rawLocalRect: unknown,
  display: RecordOverlayDisplayLike,
  rawScaleFactor?: unknown
): RecordDisplayRegion | null {
  if (!isPlainRecord(rawLocalRect)) return null
  const rx = rawLocalRect.x
  const ry = rawLocalRect.y
  const rw = rawLocalRect.width
  const rh = rawLocalRect.height
  if (
    !Number.isSafeInteger(rx) ||
    !Number.isSafeInteger(ry) ||
    !Number.isSafeInteger(rw) ||
    !Number.isSafeInteger(rh)
  ) {
    return null
  }
  const x = rx as number
  const y = ry as number
  const width = rw as number
  const height = rh as number
  const maxWidth = Math.max(1, Math.round(display.bounds.width))
  const maxHeight = Math.max(1, Math.round(display.bounds.height))

  if (x < 0 || y < 0 || width < 1 || height < 1 || x >= maxWidth || y >= maxHeight) {
    return null
  }

  const clampedWidth = Math.min(width, maxWidth - x)
  const clampedHeight = Math.min(height, maxHeight - y)
  if (clampedWidth < 1 || clampedHeight < 1) {
    return null
  }

  const localRect: RecordPixelRect = {
    x,
    y,
    width: clampedWidth,
    height: clampedHeight
  }
  const globalRect: RecordPixelRect = {
    x: Math.round(display.bounds.x) + localRect.x,
    y: Math.round(display.bounds.y) + localRect.y,
    width: localRect.width,
    height: localRect.height
  }

  return {
    displayId: String(display.id),
    scaleFactor: clampScaleFactor(rawScaleFactor ?? display.scaleFactor),
    localRect,
    globalRect
  }
}

function parseToolbarAnchor(raw: unknown): RecordPixelRect | undefined {
  if (!isPlainRecord(raw)) return undefined
  const x = raw.x
  const y = raw.y
  const width = raw.width
  const height = raw.height
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height)
  ) {
    return undefined
  }
  if (
    Math.abs(x as number) > 65536 ||
    Math.abs(y as number) > 65536 ||
    (width as number) < 1 ||
    (width as number) > 4096 ||
    (height as number) < 1 ||
    (height as number) > 4096
  ) {
    return undefined
  }
  return {
    x: x as number,
    y: y as number,
    width: width as number,
    height: height as number
  }
}

function clampRectIntoArea(rect: ScreenRectangle, area: ScreenRectangle): ScreenRectangle {
  const width = Math.max(1, Math.min(Math.round(rect.width), Math.max(1, Math.round(area.width))))
  const height = Math.max(1, Math.min(Math.round(rect.height), Math.max(1, Math.round(area.height))))
  const minX = Math.round(area.x)
  const minY = Math.round(area.y)
  const maxX = Math.max(minX, Math.round(area.x + area.width) - width)
  const maxY = Math.max(minY, Math.round(area.y + area.height) - height)
  return {
    x: Math.round(clamp(rect.x, minX, maxX)),
    y: Math.round(clamp(rect.y, minY, maxY)),
    width,
    height
  }
}

/**
 * 计算独立录制控制浮窗的初始屏幕坐标：
 * 1. 优先衔接前端上报的 toolbarAnchor（保证点击「开始录制」前后工具条位置无缝不跳动）；
 * 2. 次选按选区底部外侧 -> 选区顶部外侧 -> 选区底部内侧定位；
 * 3. 全屏/窗口模式默认位于目标显示器 workArea 底部居中；
 * 最终全部 clamp 至目标显示器 workArea 内。
 */
export function computeToolbarWindowBounds(
  display: RecordOverlayDisplayLike,
  region?: RecordDisplayRegion,
  anchor?: RecordPixelRect
): ScreenRectangle {
  const workArea = display.workArea
  if (anchor) {
    const width = Math.round(clamp(anchor.width + 24, TOOLBAR_MIN_WIDTH, TOOLBAR_MAX_WIDTH))
    const height = Math.round(clamp(anchor.height + 12, TOOLBAR_MIN_HEIGHT, TOOLBAR_MAX_HEIGHT))
    const centerX = anchor.x + anchor.width / 2
    const centerY = anchor.y + anchor.height / 2
    return clampRectIntoArea(
      {
        x: Math.round(centerX - width / 2),
        y: Math.round(centerY - height / 2),
        width,
        height
      },
      workArea
    )
  }

  const width = TOOLBAR_DEFAULT_WIDTH
  const height = TOOLBAR_DEFAULT_HEIGHT

  if (region) {
    const g = region.globalRect
    const isFullDisplay =
      g.width >= display.bounds.width - 4 &&
      g.height >= display.bounds.height - 4

    if (!isFullDisplay) {
      const rightAlignedX = g.x + g.width - width
      const bottomY = g.y + g.height + TOOLBAR_MARGIN
      if (bottomY + height <= workArea.y + workArea.height - 8) {
        return clampRectIntoArea({ x: rightAlignedX, y: bottomY, width, height }, workArea)
      }
      const topY = g.y - TOOLBAR_MARGIN - height
      if (topY >= workArea.y + 8) {
        return clampRectIntoArea({ x: rightAlignedX, y: topY, width, height }, workArea)
      }
      const insetY = g.y + g.height - TOOLBAR_MARGIN - height
      return clampRectIntoArea({ x: rightAlignedX, y: insetY, width, height }, workArea)
    }
  }

  // 全屏或窗口模式默认放在目标显示器 workArea 底部居中
  const x = Math.round(workArea.x + (workArea.width - width) / 2)
  const y = Math.round(workArea.y + workArea.height - height - TOOLBAR_BOTTOM_OFFSET)
  return clampRectIntoArea({ x, y, width, height }, workArea)
}

function hasBoundsOrScaleChanged(
  prev: RecordOverlayDisplayLike,
  next: { bounds?: Partial<ScreenRectangle>; scaleFactor?: number } | undefined
): boolean {
  if (!next) return false
  if (typeof next.scaleFactor === 'number' && Number.isFinite(next.scaleFactor)) {
    if (Math.abs(next.scaleFactor - prev.scaleFactor) > 0.001) {
      return true
    }
  }
  if (next.bounds) {
    const b = next.bounds
    if (
      (typeof b.x === 'number' && b.x !== prev.bounds.x) ||
      (typeof b.y === 'number' && b.y !== prev.bounds.y) ||
      (typeof b.width === 'number' && b.width !== prev.bounds.width) ||
      (typeof b.height === 'number' && b.height !== prev.bounds.height)
    ) {
      return true
    }
  }
  return false
}

/**
 * 交互式屏幕录制遮罩与独立录制控制浮窗管理器。
 *
 * 与 InteractiveScreenCapture 完全物理隔离（不共享 pluginBusy 锁、IPC 通道与窗口集合）：
 * - region 模式：抓全屏快照 -> 全屏透明遮罩框选（180s 超时）-> arm 释放冻屏并关副屏；
 * - fullscreen 模式：跳过冻屏 -> 目标屏透明遮罩预选整屏直接进入 armed；
 * - window 模式：跳过冻屏 -> 若携带目标窗口 initialRegion，则在目标屏创建纯穿透不可聚焦边框窗，并同屏创建贴近目标窗口的独立控制条小浮窗进入 armed；
 * - 录制态（countdown/recording/paused/finalizing）：全屏边框遮罩切纯穿透不可聚焦（无 forward），
 *   由独立不可聚焦紧凑小浮窗承载暂停/完成/取消与拖拽移动。
 */
export class InteractiveScreenRecordOverlay {
  readonly #windows = new Set<ScreenRecordOverlayWindow>()
  #stopped = false
  #activeSession: { close: () => Promise<void> } | undefined

  constructor(
    private readonly preloadPath: string,
    private readonly dependencies: InteractiveScreenRecordOverlayDependencies = {}
  ) {
    if (!path.isAbsolute(preloadPath)) {
      throw failed('Invalid preload path for screen record overlay')
    }
  }

  async openRecordOverlay(
    options: RecordOverlayOpenOptions,
    handlers: RecordOverlayHandlers,
    signal?: AbortSignal
  ): Promise<RecordOverlaySession> {
    const platform = this.dependencies.platform ?? process.platform
    if (platform !== 'darwin' && platform !== 'win32') {
      throw new ZToolsError(errorCodes.notSupported, t('screenCapture.error.unsupported'), {
        i18nKey: 'screenCapture.error.unsupported'
      })
    }
    if (this.#stopped || signal?.aborted) {
      throw cancelled()
    }
    if (this.#activeSession || this.#windows.size > 0) {
      throw new ZToolsError(errorCodes.pluginBusy, t('screenCapture.error.busy'), {
        i18nKey: 'screenCapture.error.busy'
      })
    }

    // macOS 屏幕录制权限 Fail-Fast 校验
    if (platform === 'darwin') {
      const status = (this.dependencies.getScreenPermission ?? (() => systemPreferences.getMediaAccessStatus('screen')))()
      if (status === 'denied' || status === 'restricted' || status === 'not-determined') {
        throw new ZToolsError(errorCodes.permissionDenied, t('screenCapture.error.permissionDenied'), {
          i18nKey: 'screenCapture.error.permissionDenied'
        })
      }
    }

    const locale = resolveLocaleOption(options.locale)
    const nonce = randomUUID()
    const getAllDisplays = this.dependencies.getAllDisplays ?? (() => screen.getAllDisplays().map(toDisplayLike))
    const getPrimaryDisplay = this.dependencies.getPrimaryDisplay ?? (() => toDisplayLike(screen.getPrimaryDisplay()))
    const getCursorPoint = this.dependencies.getCursorPoint ?? (() => screen.getCursorScreenPoint())

    const displays = getAllDisplays()
    if (!Array.isArray(displays) || displays.length === 0) {
      throw failed(t('screenCapture.error.noDisplay'), 'screenCapture.error.noDisplay')
    }
    const primaryDisplay = getPrimaryDisplay()
    const initialCursor = getCursorPoint()

    // 仅 region 模式抓取冻屏快照；fullscreen 与 window 模式绝不抓冻屏
    let snapshots: CaptureDisplaySnapshot[] = []
    if (options.mode === 'region') {
      snapshots = await (this.dependencies.captureSnapshots ?? captureAllDisplaySnapshots)()
      if (this.#stopped || signal?.aborted) {
        snapshots.length = 0
        throw cancelled()
      }
      if (!Array.isArray(snapshots) || snapshots.length === 0) {
        throw failed(t('screenCapture.error.noDisplay'), 'screenCapture.error.noDisplay')
      }
    }

    const overlayEntries = new Map<ScreenRecordOverlayWindow, OverlayWindowEntry>()
    const expectedClosing = new WeakSet<ScreenRecordOverlayWindow>()
    let toolbarWindow: ScreenRecordOverlayWindow | undefined
    let toolbarReady = false
    let toolbarFocusable = false
    let phase: RecordOverlayPhase = options.mode === 'region' ? 'selecting' : 'armed'
    let targetDisplay: RecordOverlayDisplayLike | undefined
    let currentRegion: RecordDisplayRegion | undefined
    let includeSystemAudio = options.includeSystemAudio
    let includeMicrophone = options.includeMicrophone
    let toolbarAnchor: RecordPixelRect | undefined
    let toolbarMovedByUser = false
    let pendingStateUpdate: RecordOverlayStateUpdate | undefined
    let selectTimer: NodeJS.Timeout | undefined
    let closed = false
    let displayInvalidatedFired = false

    const buildWindow = (createOpts: RecordOverlayCreateWindowOptions): ScreenRecordOverlayWindow => {
      if (this.dependencies.createWindow) {
        const win = this.dependencies.createWindow(createOpts)
        win.setContentProtection(true)
        win.webContents.setZoomFactor(1)
        return win
      }
      // Windows 透明全屏窗硬规则：transparent: true，严禁传 backgroundColor，严禁 setFullScreen(true)
      const browserWin = new BrowserWindow({
        x: createOpts.bounds.x,
        y: createOpts.bounds.y,
        width: createOpts.bounds.width,
        height: createOpts.bounds.height,
        ...(platform === 'darwin' ? { type: 'panel' } : { thickFrame: false }),
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        hasShadow: false,
        show: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        enableLargerThanScreen: true,
        acceptFirstMouse: true,
        focusable: createOpts.focusable,
        webPreferences: {
          preload: this.preloadPath,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          additionalArguments: [
            `--ztools-screen-record-overlay=${createOpts.nonce}`,
            `--ztools-locale=${createOpts.locale}`
          ]
        }
      })
      browserWin.setContentProtection(true)
      browserWin.webContents.setZoomFactor(1)
      browserWin.setMenu(null)
      browserWin.setAlwaysOnTop(true, 'screen-saver', 1)
      browserWin.setBounds(createOpts.bounds, false)
      browserWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      browserWin.webContents.on('will-navigate', (event, url) => {
        if (url !== SCREEN_CAPTURE_OVERLAY_URL) event.preventDefault()
      })
      browserWin.webContents.on('will-attach-webview', event => event.preventDefault())
      return browserWin as unknown as ScreenRecordOverlayWindow
    }

    const destroyWindowSafe = (win: ScreenRecordOverlayWindow): Promise<void> => {
      expectedClosing.add(win)
      return this.#destroyWindow(win)
    }

    const clearSelectTimer = () => {
      if (selectTimer) {
        clearTimeout(selectTimer)
        selectTimer = undefined
      }
    }

    const isTrustedWindow = (event: ScreenRecordOverlayEvent, win: ScreenRecordOverlayWindow): boolean =>
      !win.isDestroyed() &&
      event.sender === win.webContents &&
      event.senderFrame === win.webContents.mainFrame &&
      win.webContents.getURL() === SCREEN_CAPTURE_OVERLAY_URL

    const findOverlayEntry = (event: ScreenRecordOverlayEvent): OverlayWindowEntry | undefined => {
      for (const entry of overlayEntries.values()) {
        if (isTrustedWindow(event, entry.win)) {
          return entry
        }
      }
      return undefined
    }

    const isToolbarEvent = (event: ScreenRecordOverlayEvent): boolean =>
      Boolean(toolbarWindow && isTrustedWindow(event, toolbarWindow))

    const buildStateMessage = (update: RecordOverlayStateUpdate) => ({
      nonce,
      state: update.state,
      ...(typeof update.durationSec === 'number' ? { durationSec: update.durationSec } : {}),
      ...(typeof update.countdown === 'number' ? { countdown: update.countdown } : {}),
      ...(typeof update.message === 'string' ? { message: update.message } : {}),
      includeSystemAudio: update.includeSystemAudio ?? includeSystemAudio,
      includeMicrophone: update.includeMicrophone ?? includeMicrophone
    })

    const blurWindowIfFocused = (win: ScreenRecordOverlayWindow, wasFocusable: boolean) => {
      if (!wasFocusable) return
      // 仅在窗口当前确实持有焦点时才 blur，避免 Windows 下对无焦点窗口调 Deactivate 误伤前台输入窗口
      if (typeof win.isFocused === 'function') {
        if (win.isFocused()) {
          win.blur()
        }
        return
      }
      win.blur()
    }

    const applyRecordingPassthroughToOverlays = () => {
      for (const entry of overlayEntries.values()) {
        if (entry.win.isDestroyed()) continue
        if (entry.recordingPassthroughApplied) continue
        blurWindowIfFocused(entry.win, entry.focusable)
        if (entry.focusable) {
          entry.win.setFocusable(false)
          entry.focusable = false
        }
        // 录制态边框窗必须纯穿透，严禁传 { forward: true }，保证零鼠标 IPC
        entry.win.setIgnoreMouseEvents(true)
        entry.win.setAlwaysOnTop(true, 'screen-saver', 1)
        entry.recordingPassthroughApplied = true
      }
    }

    const showAndPositionWindow = (
      win: ScreenRecordOverlayWindow,
      targetBounds: ScreenRectangle,
      focusable: boolean,
      shouldFocus: boolean
    ) => {
      if (closed || win.isDestroyed()) return
      // show 前后两次 setBounds + screen-saver 置顶，确保 Windows 上无须 setFullScreen(true) 即可盖住任务栏
      win.setBounds(targetBounds, false)
      win.setAlwaysOnTop(true, 'screen-saver', 1)
      if (!focusable && typeof win.showInactive === 'function') {
        win.showInactive()
      } else {
        win.show()
      }
      win.setBounds(targetBounds, false)
      win.setAlwaysOnTop(true, 'screen-saver', 1)
      if (focusable && shouldFocus) {
        win.focus()
      }
    }

    const ensureToolbarWindow = (focusable: boolean) => {
      if (closed) return
      if (toolbarWindow && !toolbarWindow.isDestroyed()) {
        if (!focusable && toolbarFocusable) {
          blurWindowIfFocused(toolbarWindow, toolbarFocusable)
          toolbarWindow.setFocusable(false)
          toolbarFocusable = false
          toolbarWindow.setAlwaysOnTop(true, 'screen-saver', 1)
        }
        return
      }
      const displayForToolbar = targetDisplay ?? resolveTargetDisplay(displays, primaryDisplay, initialCursor, options.targetDisplayId)
      const bounds = computeToolbarWindowBounds(displayForToolbar, currentRegion, toolbarAnchor)
      const win = buildWindow({
        role: 'toolbar',
        bounds,
        nonce,
        focusable,
        locale
      })
      toolbarWindow = win
      toolbarReady = false
      toolbarFocusable = focusable
      this.#windows.add(win)

      win.once('closed', () => {
        this.#windows.delete(win)
        if (toolbarWindow === win) {
          toolbarWindow = undefined
          toolbarReady = false
          toolbarFocusable = false
        }
        if (!closed && !expectedClosing.has(win) && (phase === 'selecting' || phase === 'armed')) {
          void closeSession().finally(() => {
            handlers.onCancel()
          })
        }
      })

      void win.loadURL(SCREEN_CAPTURE_OVERLAY_URL).then(() => {
        showAndPositionWindow(win, bounds, focusable, focusable)
      }).catch(err => {
        console.warn('[ScreenRecordOverlay] 加载独立录制控制浮窗失败:', err)
      })
    }

    const closeNonTargetOverlays = (keepWin: ScreenRecordOverlayWindow) => {
      for (const [win, entry] of [...overlayEntries.entries()]) {
        // 释放冻结底图引用，防止高分 PNG 滞留内存
        entry.pngBytes = undefined
        if (win !== keepWin) {
          overlayEntries.delete(win)
          void destroyWindowSafe(win)
        }
      }
      snapshots.length = 0
    }

    const emitDisplayInvalidated = (reason: string) => {
      if (closed || displayInvalidatedFired) return
      displayInvalidatedFired = true
      handlers.onDisplayInvalidated(reason)
    }

    // 精细化显示器变更监听：忽略仅 workArea 变更；仅目标屏被移除或 bounds/scaleFactor 实际变化时触发
    const screenSource = this.dependencies.screenEvents ?? screen
    const onDisplayRemoved = (_event: unknown, oldDisplay?: { id?: number }) => {
      if (closed) return
      const removedId = oldDisplay?.id
      if (typeof removedId !== 'number') return
      if (targetDisplay) {
        if (removedId === targetDisplay.id) {
          emitDisplayInvalidated('display-removed')
        }
        return
      }
      for (const entry of overlayEntries.values()) {
        if (entry.display.id === removedId) {
          emitDisplayInvalidated('display-removed')
          return
        }
      }
    }

    const onDisplayMetricsChanged = (
      _event: unknown,
      changedDisplay?: { id?: number; bounds?: Partial<ScreenRectangle>; scaleFactor?: number },
      changedMetrics?: unknown
    ) => {
      if (closed) return
      if (Array.isArray(changedMetrics) && changedMetrics.length > 0) {
        const onlyWorkArea = changedMetrics.every(metric => metric === 'workArea')
        if (onlyWorkArea) {
          return
        }
      }
      const changedId = changedDisplay?.id
      if (typeof changedId !== 'number') return

      if (targetDisplay) {
        if (changedId === targetDisplay.id && hasBoundsOrScaleChanged(targetDisplay, changedDisplay)) {
          emitDisplayInvalidated('display-metrics-changed')
        }
        return
      }

      for (const entry of overlayEntries.values()) {
        if (entry.display.id === changedId && hasBoundsOrScaleChanged(entry.display, changedDisplay)) {
          emitDisplayInvalidated('display-metrics-changed')
          return
        }
      }
    }

    screenSource.on('display-removed', onDisplayRemoved)
    screenSource.on('display-metrics-changed', onDisplayMetricsChanged)

    // 绑定 5 个录制遮罩专用 IPC 通道
    const listenReady = this.dependencies.listenReady ?? (cb => {
      const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
      ipcMain.on(SCREEN_RECORD_OVERLAY_READY_CHANNEL, listener)
      return () => ipcMain.removeListener(SCREEN_RECORD_OVERLAY_READY_CHANNEL, listener)
    })
    const listenActiveDisplay = this.dependencies.listenActiveDisplay ?? (cb => {
      const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
      ipcMain.on(SCREEN_RECORD_OVERLAY_ACTIVE_DISPLAY_CHANNEL, listener)
      return () => ipcMain.removeListener(SCREEN_RECORD_OVERLAY_ACTIVE_DISPLAY_CHANNEL, listener)
    })
    const listenPassthrough = this.dependencies.listenPassthrough ?? (cb => {
      const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
      ipcMain.on(SCREEN_RECORD_OVERLAY_PASSTHROUGH_CHANNEL, listener)
      return () => ipcMain.removeListener(SCREEN_RECORD_OVERLAY_PASSTHROUGH_CHANNEL, listener)
    })
    const listenMove = this.dependencies.listenMove ?? (cb => {
      const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
      ipcMain.on(SCREEN_RECORD_OVERLAY_MOVE_CHANNEL, listener)
      return () => ipcMain.removeListener(SCREEN_RECORD_OVERLAY_MOVE_CHANNEL, listener)
    })
    const listenAction = this.dependencies.listenAction ?? (cb => {
      const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
      ipcMain.on(SCREEN_RECORD_OVERLAY_ACTION_CHANNEL, listener)
      return () => ipcMain.removeListener(SCREEN_RECORD_OVERLAY_ACTION_CHANNEL, listener)
    })

    const detachReady = listenReady((event, value) => {
      if (closed || !isPlainRecord(value) || value.nonce !== nonce) return

      const overlayEntry = findOverlayEntry(event)
      if (overlayEntry) {
        overlayEntry.ready = true
        const actualBounds = overlayEntry.win.getBounds()
        const initialPhase: RecordOverlayPhase = options.mode === 'region' ? phase : 'armed'
        overlayEntry.win.webContents.send(SCREEN_RECORD_OVERLAY_INIT_CHANNEL, {
          nonce,
          mode: 'record',
          recordMode: options.mode,
          variant: 'overlay',
          initialPhase,
          displayId: String(overlayEntry.display.id),
          bounds: overlayEntry.display.bounds,
          windowBounds: actualBounds,
          scaleFactor: overlayEntry.display.scaleFactor,
          pixelWidth: overlayEntry.pixelWidth,
          pixelHeight: overlayEntry.pixelHeight,
          ...(overlayEntry.pngBytes ? { pngBytes: overlayEntry.pngBytes } : {}),
          ...(currentRegion && String(overlayEntry.display.id) === currentRegion.displayId
            ? { initialSelection: currentRegion.localRect }
            : {}),
          initialCursor: {
            x: initialCursor.x - actualBounds.x,
            y: initialCursor.y - actualBounds.y
          },
          includeSystemAudio,
          includeMicrophone,
          locale
        })
        if (pendingStateUpdate) {
          overlayEntry.win.webContents.send(
            SCREEN_RECORD_OVERLAY_STATE_CHANNEL,
            {
              ...buildStateMessage(pendingStateUpdate),
              ...(overlayEntry.passthroughOnly && currentRegion && String(overlayEntry.display.id) === currentRegion.displayId
                ? { selection: currentRegion.localRect }
                : {})
            }
          )
        }
        return
      }

      if (isToolbarEvent(event) && toolbarWindow) {
        toolbarReady = true
        const displayForToolbar = targetDisplay ?? resolveTargetDisplay(displays, primaryDisplay, initialCursor, options.targetDisplayId)
        const actualBounds = toolbarWindow.getBounds()
        toolbarWindow.webContents.send(SCREEN_RECORD_OVERLAY_INIT_CHANNEL, {
          nonce,
          mode: 'record',
          recordMode: options.mode,
          variant: 'toolbar-only',
          initialPhase: phase,
          displayId: String(displayForToolbar.id),
          bounds: displayForToolbar.bounds,
          windowBounds: actualBounds,
          scaleFactor: displayForToolbar.scaleFactor,
          ...(currentRegion ? { initialSelection: currentRegion.localRect } : {}),
          includeSystemAudio,
          includeMicrophone,
          locale
        })
        if (pendingStateUpdate) {
          toolbarWindow.webContents.send(
            SCREEN_RECORD_OVERLAY_STATE_CHANNEL,
            buildStateMessage(pendingStateUpdate)
          )
        }
      }
    })

    const detachActiveDisplay = listenActiveDisplay((event, value) => {
      if (closed || phase !== 'selecting' || !isPlainRecord(value) || value.nonce !== nonce) return
      const activeEntry = findOverlayEntry(event)
      if (!activeEntry) return
      for (const entry of overlayEntries.values()) {
        if (entry.win !== activeEntry.win && !entry.win.isDestroyed()) {
          entry.win.webContents.send(SCREEN_RECORD_OVERLAY_CLEAR_SELECTION_CHANNEL, { nonce })
        }
      }
    })

    const detachPassthrough = listenPassthrough((event, value) => {
      if (closed || phase !== 'armed' || !isPlainRecord(value) || value.nonce !== nonce) return
      if (typeof value.ignoreMouse !== 'boolean') return
      const entry = findOverlayEntry(event)
      if (!entry || entry.passthroughOnly) return
      // 待命态穿透需开启 forward: true，使鼠标移回边框/8把手/控制条时渲染层仍可收到 mousemove 切回非穿透
      if (value.ignoreMouse) {
        entry.win.setIgnoreMouseEvents(true, { forward: true })
      } else {
        entry.win.setIgnoreMouseEvents(false)
      }
    })

    const detachMove = listenMove((event, value) => {
      if (closed || !toolbarWindow || !isToolbarEvent(event)) return
      if (!isPlainRecord(value) || value.nonce !== nonce) return
      const dx = value.dx
      const dy = value.dy
      if (
        typeof dx !== 'number' ||
        typeof dy !== 'number' ||
        !Number.isFinite(dx) ||
        !Number.isFinite(dy) ||
        Math.abs(dx) > MAX_MOVE_DELTA ||
        Math.abs(dy) > MAX_MOVE_DELTA
      ) {
        return
      }
      const currentBounds = toolbarWindow.getBounds()
      const displayForClamp =
        targetDisplay ??
        resolveTargetDisplay(
          displays,
          primaryDisplay,
          { x: currentBounds.x + currentBounds.width / 2, y: currentBounds.y + currentBounds.height / 2 },
          options.targetDisplayId
        )
      const nextBounds = clampRectIntoArea(
        {
          x: currentBounds.x + Math.round(dx),
          y: currentBounds.y + Math.round(dy),
          width: currentBounds.width,
          height: currentBounds.height
        },
        displayForClamp.bounds
      )
      toolbarWindow.setBounds(nextBounds, false)
      toolbarAnchor = { ...nextBounds }
      toolbarMovedByUser = true
    })

    const detachAction = listenAction((event, value) => {
      if (closed || !isPlainRecord(value) || value.nonce !== nonce) return
      const overlayEntry = findOverlayEntry(event)
      const fromToolbar = isToolbarEvent(event)
      if (!overlayEntry && !fromToolbar) return

      const action = value.action
      if (action === 'arm') {
        if (phase !== 'selecting' || !overlayEntry) return
        const region = normalizeAndClampRecordRegion(value.localRect, overlayEntry.display, value.scaleFactor)
        if (!region) return
        clearSelectTimer()
        targetDisplay = overlayEntry.display
        currentRegion = region
        const parsedAnchor = parseToolbarAnchor(value.toolbarAnchor)
        if (parsedAnchor) toolbarAnchor = parsedAnchor
        phase = 'armed'
        pendingStateUpdate = { state: 'armed', includeSystemAudio, includeMicrophone }
        closeNonTargetOverlays(overlayEntry.win)
        if (!overlayEntry.win.isDestroyed()) {
          overlayEntry.win.webContents.send(
            SCREEN_RECORD_OVERLAY_STATE_CHANNEL,
            buildStateMessage(pendingStateUpdate)
          )
        }
        handlers.onArm(region)
        return
      }

      if (action === 'region') {
        if (phase !== 'armed' || !overlayEntry) return
        const region = normalizeAndClampRecordRegion(value.localRect, overlayEntry.display, value.scaleFactor)
        if (!region) return
        currentRegion = region
        const parsedAnchor = parseToolbarAnchor(value.toolbarAnchor)
        if (parsedAnchor) toolbarAnchor = parsedAnchor
        handlers.onRegion(region)
        return
      }

      if (action === 'audio') {
        if (typeof value.systemAudio !== 'boolean' || typeof value.microphone !== 'boolean') return
        includeSystemAudio = value.systemAudio
        includeMicrophone = value.microphone
        handlers.onAudio({ systemAudio: includeSystemAudio, microphone: includeMicrophone })
        return
      }

      if (action === 'start') {
        if (phase !== 'armed') return
        const parsedAnchor = parseToolbarAnchor(value.toolbarAnchor)
        if (parsedAnchor) toolbarAnchor = parsedAnchor
        handlers.onStart()
        return
      }

      if (action === 'pause-toggle') {
        if (phase !== 'recording' && phase !== 'paused') return
        handlers.onPauseToggle()
        return
      }

      if (action === 'finish') {
        if (phase !== 'recording' && phase !== 'paused') return
        handlers.onFinish()
        return
      }

      if (action === 'cancel') {
        if (phase === 'finalizing') return
        handlers.onCancel()
      }
    })

    let closePromise: Promise<void> | undefined
    const closeSession = (): Promise<void> => {
      if (closePromise) return closePromise
      closed = true
      clearSelectTimer()
      if (signal) {
        signal.removeEventListener('abort', onSignalAbort)
      }
      try {
        screenSource.removeListener('display-removed', onDisplayRemoved)
        screenSource.removeListener('display-metrics-changed', onDisplayMetricsChanged)
      } catch (err) {
        console.warn('[ScreenRecordOverlay] 移除显示器监听失败:', err)
      }
      for (const detach of [detachAction, detachMove, detachPassthrough, detachActiveDisplay, detachReady]) {
        try {
          detach()
        } catch (err) {
          console.warn('[ScreenRecordOverlay] 释放录制遮罩 IPC 监听失败:', err)
        }
      }
      for (const entry of overlayEntries.values()) {
        entry.pngBytes = undefined
      }
      snapshots.length = 0

      const windowsToDestroy: ScreenRecordOverlayWindow[] = [
        ...overlayEntries.keys(),
        ...(toolbarWindow ? [toolbarWindow] : [])
      ]
      overlayEntries.clear()
      toolbarWindow = undefined
      toolbarReady = false
      toolbarFocusable = false

      closePromise = Promise.allSettled(windowsToDestroy.map(win => destroyWindowSafe(win))).then(() => {
        if (this.#activeSession?.close === closeSession) {
          this.#activeSession = undefined
        }
      })
      return closePromise
    }

    const onSignalAbort = () => {
      void closeSession()
    }
    if (signal) {
      signal.addEventListener('abort', onSignalAbort, { once: true })
    }

    this.#activeSession = { close: closeSession }

    const createOverlayForDisplay = (
      display: RecordOverlayDisplayLike,
      snap: CaptureDisplaySnapshot | undefined,
      shouldFocus: boolean,
      passthroughOnly = false
    ) => {
      const focusable = passthroughOnly ? false : !options.avoidStealingFocus
      const win = buildWindow({
        role: 'overlay',
        bounds: display.bounds,
        nonce,
        focusable,
        locale
      })
      if (passthroughOnly) {
        win.setIgnoreMouseEvents(true)
      }
      this.#windows.add(win)
      const entry: OverlayWindowEntry = {
        win,
        display,
        pixelWidth: snap?.pixelWidth ?? Math.round(display.bounds.width * display.scaleFactor),
        pixelHeight: snap?.pixelHeight ?? Math.round(display.bounds.height * display.scaleFactor),
        pngBytes: snap?.pngBytes,
        ready: false,
        passthroughOnly,
        focusable,
        recordingPassthroughApplied: passthroughOnly
      }
      overlayEntries.set(win, entry)

      win.once('closed', () => {
        this.#windows.delete(win)
        overlayEntries.delete(win)
        if (!closed && !expectedClosing.has(win) && (phase === 'selecting' || phase === 'armed')) {
          void closeSession().finally(() => {
            handlers.onCancel()
          })
        }
      })

      void win.loadURL(SCREEN_CAPTURE_OVERLAY_URL).then(() => {
        if (passthroughOnly && !win.isDestroyed()) {
          win.setIgnoreMouseEvents(true)
        }
        showAndPositionWindow(win, display.bounds, focusable, passthroughOnly ? false : shouldFocus)
      }).catch(err => {
        console.warn('[ScreenRecordOverlay] 加载录制全屏遮罩失败:', err)
        if (!closed) {
          void closeSession().finally(() => {
            handlers.onCancel()
          })
        }
      })
    }

    try {
      if (options.mode === 'region') {
        // 仅 selecting 阶段保留 180 秒超时，arm 后立即清除
        selectTimer = setTimeout(() => {
          if (closed || phase !== 'selecting') return
          void closeSession().finally(() => {
            handlers.onCancel()
          })
        }, this.dependencies.selectTimeoutMs ?? DEFAULT_SELECT_TIMEOUT_MS)

        const displayMap = new Map<number, RecordOverlayDisplayLike>(displays.map(d => [d.id, d]))
        let primaryIndex = snapshots.findIndex(
          snap =>
            initialCursor.x >= snap.bounds.x &&
            initialCursor.x < snap.bounds.x + snap.bounds.width &&
            initialCursor.y >= snap.bounds.y &&
            initialCursor.y < snap.bounds.y + snap.bounds.height
        )
        if (primaryIndex < 0) primaryIndex = 0

        for (let i = 0; i < snapshots.length; i++) {
          const snap = snapshots[i]!
          const matchedDisplay = displayMap.get(snap.displayId) ?? {
            id: snap.displayId,
            bounds: { ...snap.bounds },
            workArea: { ...snap.bounds },
            scaleFactor: clampScaleFactor(snap.scaleFactor)
          }
          createOverlayForDisplay(matchedDisplay, snap, i === primaryIndex)
        }
      } else if (options.mode === 'fullscreen') {
        targetDisplay = resolveTargetDisplay(displays, primaryDisplay, initialCursor, options.targetDisplayId)
        currentRegion = buildFullDisplayRegion(targetDisplay)
        createOverlayForDisplay(targetDisplay, undefined, true)
        handlers.onArm(currentRegion)
      } else {
        // window 模式：不抓冻屏；若携带目标窗口坐标则创建纯穿透不可聚焦边框窗，同时创建独立控制条小浮窗进入 armed
        const preferredDisplayId = options.initialRegion?.displayId ?? options.targetDisplayId
        targetDisplay = resolveTargetDisplay(displays, primaryDisplay, initialCursor, preferredDisplayId)
        currentRegion = options.initialRegion ?? buildFullDisplayRegion(targetDisplay)
        if (options.initialRegion) {
          createOverlayForDisplay(targetDisplay, undefined, false, true)
        }
        ensureToolbarWindow(!options.avoidStealingFocus)
        handlers.onArm(currentRegion)
      }
    } catch (err) {
      await closeSession()
      throw err
    }

    const session: RecordOverlaySession = {
      setState: (update: RecordOverlayStateUpdate) => {
        if (closed) return
        if (typeof update.includeSystemAudio === 'boolean') {
          includeSystemAudio = update.includeSystemAudio
        }
        if (typeof update.includeMicrophone === 'boolean') {
          includeMicrophone = update.includeMicrophone
        }
        phase = update.state
        pendingStateUpdate = {
          ...update,
          includeSystemAudio,
          includeMicrophone
        }
        const message = buildStateMessage(pendingStateUpdate)

        if (isRecordingStagePhase(update.state)) {
          clearSelectTimer()
          // 1. 先向全屏边框遮罩推状态（前端隐藏内置工具条，仅绘制边框/倒计时数字），再切纯穿透不可聚焦
          for (const entry of overlayEntries.values()) {
            if (!entry.win.isDestroyed()) {
              entry.win.webContents.send(SCREEN_RECORD_OVERLAY_STATE_CHANNEL, message)
            }
          }
          applyRecordingPassthroughToOverlays()

          // 2. 创建或更新独立不可聚焦紧凑控制条小浮窗
          ensureToolbarWindow(false)
          if (toolbarWindow && !toolbarWindow.isDestroyed() && toolbarReady) {
            toolbarWindow.webContents.send(SCREEN_RECORD_OVERLAY_STATE_CHANNEL, message)
          }
          return
        }

        // 回退至 armed 态：非 window 模式下若存在全屏遮罩，恢复其可交互并销毁独立小浮窗；window 模式保持边框窗纯穿透与独立小浮窗共存
        if (update.state === 'armed') {
          if (overlayEntries.size > 0 && options.mode !== 'window') {
            if (toolbarWindow && !toolbarWindow.isDestroyed()) {
              const oldToolbar = toolbarWindow
              toolbarWindow = undefined
              toolbarReady = false
              toolbarFocusable = false
              void destroyWindowSafe(oldToolbar)
            }
            const focusable = !options.avoidStealingFocus
            for (const entry of overlayEntries.values()) {
              if (entry.win.isDestroyed()) continue
              entry.recordingPassthroughApplied = false
              if (entry.focusable !== focusable) {
                entry.win.setFocusable(focusable)
                entry.focusable = focusable
              }
              entry.win.setIgnoreMouseEvents(false)
              entry.win.setAlwaysOnTop(true, 'screen-saver', 1)
              entry.win.webContents.send(SCREEN_RECORD_OVERLAY_STATE_CHANNEL, message)
            }
          } else {
            for (const entry of overlayEntries.values()) {
              if (entry.win.isDestroyed()) continue
              if (!entry.recordingPassthroughApplied) {
                blurWindowIfFocused(entry.win, entry.focusable)
                if (entry.focusable) {
                  entry.win.setFocusable(false)
                  entry.focusable = false
                }
                entry.win.setIgnoreMouseEvents(true)
                entry.win.setAlwaysOnTop(true, 'screen-saver', 1)
                entry.recordingPassthroughApplied = true
              }
              entry.win.webContents.send(SCREEN_RECORD_OVERLAY_STATE_CHANNEL, message)
            }
            if (toolbarWindow && !toolbarWindow.isDestroyed()) {
              const nextToolbarFocusable = !options.avoidStealingFocus
              if (toolbarFocusable !== nextToolbarFocusable) {
                toolbarWindow.setFocusable(nextToolbarFocusable)
                toolbarFocusable = nextToolbarFocusable
              }
              if (toolbarReady) {
                toolbarWindow.webContents.send(SCREEN_RECORD_OVERLAY_STATE_CHANNEL, message)
              }
            }
          }
          return
        }

        // selecting 态直接转发
        for (const entry of overlayEntries.values()) {
          if (!entry.win.isDestroyed()) {
            entry.win.webContents.send(SCREEN_RECORD_OVERLAY_STATE_CHANNEL, message)
          }
        }
      },
      updateRegion: (nextRegion: RecordDisplayRegion) => {
        if (closed) return
        currentRegion = nextRegion
        const latestDisplays = getAllDisplays()
        const matchedDisplay =
          latestDisplays.find(item => String(item.id) === nextRegion.displayId) ??
          targetDisplay ??
          resolveTargetDisplay(latestDisplays.length > 0 ? latestDisplays : displays, primaryDisplay, initialCursor, nextRegion.displayId)
        targetDisplay = matchedDisplay

        const baseState = buildStateMessage(
          pendingStateUpdate ?? {
            state: phase,
            includeSystemAudio,
            includeMicrophone
          }
        )

        if (overlayEntries.size === 0 && options.mode === 'window') {
          createOverlayForDisplay(matchedDisplay, undefined, false, true)
        } else {
          for (const entry of overlayEntries.values()) {
            if (entry.win.isDestroyed()) continue
            const displayChanged = String(entry.display.id) !== String(matchedDisplay.id)
            if (displayChanged) {
              entry.display = matchedDisplay
              entry.pixelWidth = Math.round(matchedDisplay.bounds.width * matchedDisplay.scaleFactor)
              entry.pixelHeight = Math.round(matchedDisplay.bounds.height * matchedDisplay.scaleFactor)
              entry.win.setBounds(matchedDisplay.bounds, false)
              entry.win.setAlwaysOnTop(true, 'screen-saver', 1)
            }
            const actualBounds = entry.win.getBounds()
            if (entry.ready) {
              entry.win.webContents.send(SCREEN_RECORD_OVERLAY_STATE_CHANNEL, {
                ...baseState,
                displayId: String(matchedDisplay.id),
                bounds: matchedDisplay.bounds,
                windowBounds: actualBounds,
                scaleFactor: matchedDisplay.scaleFactor,
                selection: nextRegion.localRect
              })
            }
          }
        }

        if (toolbarWindow && !toolbarWindow.isDestroyed() && !toolbarMovedByUser && phase === 'armed') {
          const nextToolbarBounds = computeToolbarWindowBounds(matchedDisplay, nextRegion)
          toolbarWindow.setBounds(nextToolbarBounds, false)
          toolbarWindow.setAlwaysOnTop(true, 'screen-saver', 1)
        }
      },
      close: closeSession
    }

    return session
  }

  async stop(): Promise<void> {
    this.#stopped = true
    const active = this.#activeSession
    if (active) {
      await active.close()
    }
    const leftovers = [...this.#windows]
    await Promise.allSettled(leftovers.map(win => this.#destroyWindow(win)))
  }

  #destroyWindow(win: ScreenRecordOverlayWindow): Promise<void> {
    return new Promise<void>(resolve => {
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
      }, this.dependencies.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS)
      win.once('closed', done)
      try {
        win.destroy()
      } catch (err) {
        console.warn('[ScreenRecordOverlay] 销毁录制遮罩窗口失败:', err)
        done()
      }
    })
  }
}
