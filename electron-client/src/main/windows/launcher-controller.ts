import {
  BrowserWindow,
  dialog,
  screen,
  ipcMain,
  nativeTheme
} from 'electron'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { isHostCaller } from '../ipc/plugin-principal.js'
import {
  type AccentTheme,
  DEFAULT_ACCENT_THEME,
  DEFAULT_THEME_SCHEME,
  getWindowBackgroundColor,
  isWindows11OrLater,
  normalizeAccentTheme,
  normalizeThemeScheme,
  secureWebPreferences,
  suppressWindowsSystemMenu,
  type ThemeScheme
} from './main-window.js'
import type { WindowRegistry } from './window-registry.js'
import {
  calculateCenteredBounds,
  calculateCursorRelativeBounds,
  clampBoundsToWorkArea
} from './display-bounds.js'
import { FrameSyncManager } from '../services/frame-sync-manager.js'
import { isShowingNativeDialog, withNativeDialog } from '../services/window-service.js'
import { prewarmMacosApplicationCache } from '../platform/macos/file-indexer.js'
import { t } from '../i18n/index.js'

export const LAUNCHER_CALL_CHANNEL = 'ztools:launcher_call' as const
const LAUNCHER_SIZE = { width: 750, height: 480 }
const LAUNCHER_MIN_HEIGHT = 60
const LAUNCHER_MAX_HEIGHT = 620
const MAX_DROP_PATHS = 50
const MAX_DROP_PATH_LENGTH = 32_768

export interface LauncherShowOptions {
  trigger?: 'keyboard_hotkey' | 'mouse_hotkey'
  position?: 'center' | 'cursor'
}

export interface LauncherPinLocalPathsResult {
  success: boolean
  added?: string[]
  skipped?: Array<{ path: string; reason: string }>
  pinnedEntries?: unknown[]
  error?: string
}

export interface LauncherPanelBridge {
  getData(): Promise<unknown>
  togglePin(id: string, itemType: string): Promise<{ success: boolean; pinned?: boolean }>
  setPin?(entry: unknown, pinned: unknown, caller?: CallerIdentity): Promise<{
    success: boolean
    pinned?: boolean
    pinKey?: string
    pinnedEntries?: unknown[]
    error?: string
  }>
  reorderPins?(order: unknown): Promise<{
    success: boolean
    stale?: boolean
    error?: string
    pinnedEntries?: unknown[]
  }>
  pinLocalPaths?(paths: readonly string[]): Promise<LauncherPinLocalPathsResult>
  openItem(
    id: string,
    itemType: string,
    query?: string,
    action?: unknown
  ): Promise<{ success: boolean; error?: string }>
}

export interface LauncherControllerOptions {
  icon: Electron.NativeImage
  registry: WindowRegistry
  isAuthorizedCaller?: (info: { senderId: number; isMainFrame: boolean }) => boolean
  showMainWindow(): void
  hideMainWindow(): void
  /** 记录最近一次主动打开的窗口形态 */
  onShow?(): void
  /** 悬浮条因失焦自动隐藏时通知宿主，用于防托盘点击瞬时回弹 */
  onBlurHide?(): void
  /** 让主窗口跳到指定页面（hash 路由，如 /details/foo） */
  navigateMainWindow?(route: string): void
  /** 初始亮暗模式、主题色与主题方案（用于 Win11 非透明原生圆角窗口首帧底色对齐） */
  darkMode?: boolean
  accent?: AccentTheme
  scheme?: ThemeScheme
  panelBridge?: LauncherPanelBridge
  sidecars?: {
    trimProcessMemory(pid?: number): Promise<{ success: boolean; pid: number; trimmed: boolean }>
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface LauncherInvokeEventLike {
  sender?: {
    id?: unknown
    mainFrame?: unknown
    isDestroyed?: () => boolean
  }
  senderFrame?: unknown
}

export interface LauncherInputController {
  hide(): void
}

export function handleLauncherBeforeInputEvent(
  event: { preventDefault: () => void },
  input: { alt?: boolean; shift?: boolean; control?: boolean; meta?: boolean; code?: string; key?: string; type?: string },
  controller: LauncherInputController
): boolean {
  // 对标 Raycast: 极客条内按下纯 Alt+Space 彻底阻止原生菜单并收起隐藏 (Toggle Hide)，不误拦 Alt+Shift+Space 等其它组合键
  if (
    input.alt &&
    !input.shift &&
    !input.control &&
    !input.meta &&
    (input.key === ' ' || input.code === 'Space')
  ) {
    event.preventDefault()
    if (input.type === 'keyDown') {
      controller.hide()
    }
    return true
  }
  return false
}

// 悬浮条展开到工作台时可附带目标页面；路由来自渲染进程，按不可信输入校验
const MAX_DASHBOARD_ROUTE_LENGTH = 512
const DASHBOARD_ROUTE_PATTERN = /^\/(?!\/)[A-Za-z0-9\-._~%!$&'()*+,;=:@/?]*$/

export function normalizeDashboardRoute(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_DASHBOARD_ROUTE_LENGTH) return null
  if (!DASHBOARD_ROUTE_PATTERN.test(value)) return null
  return value
}

/**
 * 校验并钳制悬浮条动态高度至 [60, min(620, floor(workAreaHeight * 0.75))]，拦截 NaN/Infinity/非正数。
 * 60px 下限用于支持“仅显示悬浮条”紧凑形态及 1~2 栏固定面板自适应高度。
 */
export function normalizeLauncherHeight(
  rawHeight: unknown,
  workAreaHeight: number
): { height: number; maxHeight: number } | null {
  if (typeof rawHeight !== 'number' || !Number.isFinite(rawHeight) || rawHeight <= 0) {
    return null
  }
  const safeWorkAreaHeight =
    typeof workAreaHeight === 'number' && Number.isFinite(workAreaHeight) && workAreaHeight > 0
      ? workAreaHeight
      : 1080
  const maxHeight = Math.max(
    LAUNCHER_MIN_HEIGHT,
    Math.min(LAUNCHER_MAX_HEIGHT, Math.floor(safeWorkAreaHeight * 0.75))
  )
  const height = Math.min(maxHeight, Math.max(LAUNCHER_MIN_HEIGHT, Math.round(rawHeight)))
  return { height, maxHeight }
}

function normalizePickMode(rawMode: unknown): 'file' | 'directory' | 'any' | null {
  if (rawMode === undefined) return 'file'
  if (rawMode === 'file' || rawMode === 'directory' || rawMode === 'any') return rawMode
  return null
}

function normalizeDropPaths(rawPaths: unknown): string[] | null {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_DROP_PATHS) {
    return null
  }
  const normalized: string[] = []
  for (const item of rawPaths) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > MAX_DROP_PATH_LENGTH ||
      item.includes('\0')
    ) {
      return null
    }
    normalized.push(item)
  }
  return normalized
}

export interface LauncherResizeResult {
  success: boolean
  height?: number
  maxHeight?: number
  error?: string
}

export interface LauncherCallTarget {
  hide(): void
  show(): void
  toggle(): void
  showMainWindow(): void
  navigateMainWindow?(route: string): void
  resizeHeight?(height: unknown): LauncherResizeResult
}

export function handleLauncherCall(
  target: LauncherCallTarget,
  action: unknown,
  payload?: unknown
): LauncherResizeResult {
  if (action === 'expand_to_dashboard') {
    let route: string | null = null
    if (payload !== undefined && payload !== null) {
      const rawRoute = typeof payload === 'object' ? (payload as { route?: unknown }).route : undefined
      route = normalizeDashboardRoute(rawRoute)
      if (!route) return { success: false, error: t('launcher.error.invalidRoute') }
    }
    target.hide()
    target.showMainWindow()
    if (route) target.navigateMainWindow?.(route)
    return { success: true }
  }
  if (action === 'resize_height') {
    if (!isRecord(payload) || typeof payload.height !== 'number' || !Number.isFinite(payload.height) || payload.height <= 0) {
      return { success: false, error: t('launcher.error.invalidHeight') }
    }
    if (target.resizeHeight) {
      return target.resizeHeight(payload.height)
    }
    const normalized = normalizeLauncherHeight(payload.height, 1080)
    if (!normalized) return { success: false, error: t('launcher.error.invalidHeight') }
    return { success: true, height: normalized.height, maxHeight: normalized.maxHeight }
  }
  if (action === 'hide') {
    target.hide()
    return { success: true }
  }
  if (action === 'show') {
    target.show()
    return { success: true }
  }
  if (action === 'toggle') {
    target.toggle()
    return { success: true }
  }
  return { success: false, error: t('launcher.error.unknownAction') }
}

export class LauncherController {
  #window: BrowserWindow | null = null
  #frameSyncManager: FrameSyncManager | null = null
  #registered = false
  #screenListenerAttached = false
  #nativeCorners = false
  #currentHeight = LAUNCHER_SIZE.height
  #isDark: boolean
  #accent: AccentTheme
  #scheme: ThemeScheme

  constructor(private readonly options: LauncherControllerOptions) {
    this.#isDark = typeof options.darkMode === 'boolean'
      ? options.darkMode
      : (nativeTheme?.shouldUseDarkColors ?? false)
    this.#accent = normalizeAccentTheme(options.accent ?? DEFAULT_ACCENT_THEME)
    this.#scheme = normalizeThemeScheme(options.scheme ?? DEFAULT_THEME_SCHEME)
  }

  /**
   * 同步极客悬浮窗的亮暗模式、主题色与主题方案；
   * 在 Windows 11 原生圆角（非透明）模式下实时更新窗口底层背景色，避免与渲染层出现边缘色差。
   */
  updateTheme(theme: { isDark?: boolean; accent?: unknown; scheme?: unknown }): void {
    if (typeof theme?.isDark === 'boolean') {
      this.#isDark = theme.isDark
    } else if (typeof nativeTheme?.shouldUseDarkColors === 'boolean') {
      this.#isDark = nativeTheme.shouldUseDarkColors
    }
    if (theme && 'accent' in theme && theme.accent !== undefined) {
      this.#accent = normalizeAccentTheme(theme.accent)
    }
    if (theme && 'scheme' in theme && theme.scheme !== undefined) {
      this.#scheme = normalizeThemeScheme(theme.scheme)
    }
    if (
      this.#window &&
      !this.#window.isDestroyed() &&
      this.#nativeCorners &&
      typeof this.#window.setBackgroundColor === 'function'
    ) {
      try {
        this.#window.setBackgroundColor(getWindowBackgroundColor(this.#isDark, this.#accent, this.#scheme))
      } catch (error) {
        console.warn('更新极客悬浮窗背景色失败:', error)
      }
    }
  }

  get webContentsId(): number | undefined {
    return this.#window && !this.#window.isDestroyed() ? this.#window.webContents.id : undefined
  }

  #authorizeCaller(event: unknown): CallerIdentity | null {
    const invokeEvent = isRecord(event) ? (event as LauncherInvokeEventLike) : undefined
    const sender = invokeEvent?.sender
    if (!sender || typeof sender.id !== 'number') return null
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return null
    const hasFrameInfo = invokeEvent?.senderFrame !== undefined || sender.mainFrame !== undefined
    const isMainFrame = hasFrameInfo
      ? Boolean(invokeEvent?.senderFrame && sender.mainFrame && invokeEvent.senderFrame === sender.mainFrame)
      : true
    if (!isMainFrame) return null

    const caller = this.options.registry.get(sender.id)
    if (!caller || !isHostCaller(caller)) return null
    if (this.options.isAuthorizedCaller && !this.options.isAuthorizedCaller({ senderId: sender.id, isMainFrame })) {
      return null
    }
    return caller
  }

  async #dispatchPanelBridgeAction(
    bridge: LauncherPanelBridge,
    action: unknown,
    payload: unknown,
    caller: CallerIdentity
  ): Promise<{ handled: true; result: unknown } | { handled: false }> {
    const body = isRecord(payload) ? payload : {}
    if (action === 'get_panel_data') {
      return { handled: true, result: await bridge.getData() }
    }
    if (action === 'set_pin') {
      if (!bridge.setPin) {
        return { handled: true, result: { success: false, error: t('launcher.error.pinUnsupported') } }
      }
      return { handled: true, result: await bridge.setPin(body.entry, body.pinned, caller) }
    }
    if (action === 'reorder_pins') {
      if (!bridge.reorderPins) {
        return { handled: true, result: { success: false, error: t('launcher.error.reorderUnsupported') } }
      }
      return { handled: true, result: await bridge.reorderPins(body.order) }
    }
    if (action === 'toggle_pin') {
      return {
        handled: true,
        result: await bridge.togglePin(
          typeof body.id === 'string' ? body.id : '',
          typeof body.itemType === 'string' ? body.itemType : ''
        )
      }
    }
    if (action === 'open_panel_item') {
      const res = await bridge.openItem(
        typeof body.id === 'string' ? body.id : '',
        typeof body.itemType === 'string' ? body.itemType : '',
        typeof body.query === 'string' ? body.query : undefined,
        body.action
      )
      if (res && res.success !== false) {
        this.hide()
      }
      return { handled: true, result: res }
    }
    return { handled: false }
  }

  register(): void {
    if (this.#registered) return
    ipcMain.handle(LAUNCHER_CALL_CHANNEL, async (event, action: unknown, payload?: unknown) => {
      const caller = this.#authorizeCaller(event)
      if (!caller) {
        return { success: false, error: t('launcher.error.unauthorized') }
      }
      if (isRecord(payload) && ('attributedPlugin' in payload || 'stalePluginSession' in payload)) {
        return { success: false, error: t('launcher.error.unauthorized') }
      }
      const bridge = this.options.panelBridge
      if (action === 'pick_and_pin_files') {
        return this.#handlePickAndPinFiles(payload, bridge)
      }
      if (action === 'pin_dropped_files') {
        return this.#handlePinDroppedFiles(payload, bridge)
      }
      if (bridge) {
        try {
          const dispatched = await this.#dispatchPanelBridgeAction(bridge, action, payload, caller)
          if (dispatched.handled) return dispatched.result
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : String(error)
          }
        }
      }
      return handleLauncherCall({
        hide: () => this.hide(),
        show: () => this.show(),
        toggle: () => this.toggle(),
        showMainWindow: () => this.options.showMainWindow(),
        navigateMainWindow: (route) => this.options.navigateMainWindow?.(route),
        resizeHeight: (height) => this.resizeHeight(height)
      }, action, payload)
    })
    this.#registered = true
  }

  /**
   * 后台静默预热极客悬浮窗与应用索引（避免用户首次按下快捷键时承受 BrowserWindow 创建与页面冷启动延迟）
   */
  prewarm(): void {
    try {
      prewarmMacosApplicationCache()
      this.#ensureWindow()
    } catch (error) {
      console.error('极客悬浮窗后台预热失败:', error)
    }
  }

  isVisible(): boolean {
    return Boolean(this.#window && !this.#window.isDestroyed() && this.#window.isVisible())
  }

  isFocused(): boolean {
    return Boolean(this.#window && !this.#window.isDestroyed() && this.#window.isFocused())
  }

  /**
   * 保持悬浮条顶部 y 与水平 x 坐标锚定不变，安全动态调整窗口高度（并钳制在工作区允许范围内）。
   */
  resizeHeight(rawHeight: unknown): LauncherResizeResult {
    const window = this.#window && !this.#window.isDestroyed() ? this.#window : null
    const display = this.#resolveDisplayForWindow(window)
    const workArea = display?.workArea ?? { x: 0, y: 0, width: 1920, height: 1080 }
    const normalized = normalizeLauncherHeight(rawHeight, workArea.height)
    if (!normalized) {
      return { success: false, error: t('launcher.error.invalidHeight') }
    }
    if (!window) {
      this.#currentHeight = normalized.height
      return { success: true, height: normalized.height, maxHeight: normalized.maxHeight }
    }
    const current = typeof window.getBounds === 'function'
      ? window.getBounds()
      : { x: workArea.x, y: workArea.y, width: LAUNCHER_SIZE.width, height: this.#currentHeight }
    const nextBounds = {
      x: current.x,
      y: current.y,
      width: LAUNCHER_SIZE.width,
      height: normalized.height
    }
    const clamped = clampBoundsToWorkArea(nextBounds, workArea)
    this.#applyBounds(window, clamped)
    this.#currentHeight = clamped.height
    return { success: true, height: clamped.height, maxHeight: normalized.maxHeight }
  }

  async #handlePickAndPinFiles(
    payload: unknown,
    bridge: LauncherPanelBridge | undefined
  ): Promise<LauncherPinLocalPathsResult & { canceled?: boolean }> {
    if (payload !== undefined && payload !== null && !isRecord(payload)) {
      return { success: false, error: t('launcher.error.invalidPickMode') }
    }
    const mode = normalizePickMode(isRecord(payload) ? payload.mode : undefined)
    if (!mode) {
      return { success: false, error: t('launcher.error.invalidPickMode') }
    }
    if (!bridge?.pinLocalPaths) {
      return { success: false, error: t('launcher.error.pinFilesUnsupported') }
    }
    const window = this.#window
    if (!window || window.isDestroyed()) {
      return { success: false, error: t('launcher.error.windowUnavailable') }
    }
    const properties: NonNullable<Electron.OpenDialogOptions['properties']> =
      mode === 'directory'
        ? ['openDirectory', 'multiSelections']
        : mode === 'any' && process.platform === 'darwin'
          ? ['openFile', 'openDirectory', 'multiSelections']
          : ['openFile', 'multiSelections']
    try {
      const dialogResult = await withNativeDialog(window, () =>
        dialog.showOpenDialog(window, { properties })
      )
      if (dialogResult.canceled || !Array.isArray(dialogResult.filePaths) || dialogResult.filePaths.length === 0) {
        return { success: true, canceled: true, added: [], skipped: [] }
      }
      const res = await bridge.pinLocalPaths(dialogResult.filePaths)
      return { ...res, canceled: false }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  async #handlePinDroppedFiles(
    payload: unknown,
    bridge: LauncherPanelBridge | undefined
  ): Promise<LauncherPinLocalPathsResult> {
    const paths = isRecord(payload) ? normalizeDropPaths(payload.paths) : null
    if (!paths) {
      return { success: false, error: t('launcher.error.invalidDropPaths') }
    }
    if (!bridge?.pinLocalPaths) {
      return { success: false, error: t('launcher.error.pinFilesUnsupported') }
    }
    try {
      return await bridge.pinLocalPaths(paths)
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  #resolveDisplayForWindow(window: BrowserWindow | null): Electron.Display | undefined {
    if (window && typeof window.getBounds === 'function' && typeof screen?.getDisplayMatching === 'function') {
      try {
        const matched = screen.getDisplayMatching(window.getBounds())
        if (matched) return matched
      } catch {
        // 窗口坐标异常时回退到光标所在显示器
      }
    }
    const point = typeof screen?.getCursorScreenPoint === 'function'
      ? screen.getCursorScreenPoint()
      : { x: 0, y: 0 }
    if (typeof screen?.getDisplayNearestPoint === 'function') {
      const nearest = screen.getDisplayNearestPoint(point)
      if (nearest) return nearest
    }
    return typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : undefined
  }

  #applyBounds(window: BrowserWindow, targetBounds: { x: number; y: number; width: number; height: number }): void {
    if (typeof window.getBounds === 'function') {
      const cur = window.getBounds()
      if (
        cur.x === targetBounds.x &&
        cur.y === targetBounds.y &&
        cur.width === targetBounds.width &&
        cur.height === targetBounds.height
      ) {
        return
      }
    }
    const canToggleResizable = typeof window.setResizable === 'function'
    const wasResizable = typeof window.isResizable === 'function' ? window.isResizable() : true
    if (!wasResizable && canToggleResizable) {
      window.setResizable(true)
    }
    try {
      window.setBounds(targetBounds)
    } finally {
      if (!wasResizable && canToggleResizable && !window.isDestroyed()) {
        window.setResizable(false)
      }
    }
  }

  show(showOptions?: LauncherShowOptions): void {
    this.options.onShow?.()
    const window = this.#ensureWindow()
    this.#positionWindow(window, showOptions?.position)
    if (this.#frameSyncManager) {
      this.options.hideMainWindow()
      void this.#frameSyncManager.showWindow().catch((error: unknown) => {
        console.error('悬浮条显示失败:', error)
      })
    } else {
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
      this.options.hideMainWindow()
    }
  }

  hide(): void {
    if (this.#window && !this.#window.isDestroyed()) {
      if (this.#frameSyncManager) {
        this.#frameSyncManager.hideWindow()
      } else {
        this.#window.hide()
      }
    }
  }

  toggle(showOptions?: LauncherShowOptions): void {
    // 另一个 Space 上仍映射的窗口不算当前唤醒目标；只有正在交互时才切换为隐藏。
    if (this.isFocused() || this.#frameSyncManager?.state === 'resuming') {
      this.hide()
    } else {
      this.show(showOptions)
    }
  }

  #onDisplayMetricsChanged = (): void => {
    if (this.#window && !this.#window.isDestroyed() && this.#window.isVisible()) {
      this.#positionWindow(this.#window)
    }
  }

  #attachScreenListeners(): void {
    if (this.#screenListenerAttached || typeof screen?.on !== 'function') return
    screen.on('display-metrics-changed', this.#onDisplayMetricsChanged)
    screen.on('display-removed', this.#onDisplayMetricsChanged)
    this.#screenListenerAttached = true
  }

  #detachScreenListeners(): void {
    if (!this.#screenListenerAttached || typeof screen?.removeListener !== 'function') return
    screen.removeListener('display-metrics-changed', this.#onDisplayMetricsChanged)
    screen.removeListener('display-removed', this.#onDisplayMetricsChanged)
    this.#screenListenerAttached = false
  }

  #ensureWindow(): BrowserWindow {
    if (this.#window && !this.#window.isDestroyed()) return this.#window

    this.#attachScreenListeners()

    // Windows 11 由系统统一裁切圆角和绘制边框，避免矩形描边露出页面的透明圆角。
    const nativeCorners = isWindows11OrLater()
    this.#nativeCorners = nativeCorners
    const isDark = typeof nativeTheme?.shouldUseDarkColors === 'boolean'
      ? nativeTheme.shouldUseDarkColors
      : this.#isDark
    this.#isDark = isDark
    const window = new BrowserWindow({
      icon: this.options.icon,
      width: LAUNCHER_SIZE.width,
      height: this.#currentHeight,
      frame: false,
      transparent: !nativeCorners,
      roundedCorners: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      maximizable: false,
      show: false,
      // panel 自带跨桌面与全屏辅助窗口行为；自身不能成为全屏主窗口。
      // 不再调用 setVisibleOnAllWorkspaces：它会改变整个应用的激活策略。
      ...(process.platform === 'darwin'
        ? { type: 'panel', fullscreenable: false, hasShadow: false }
        : {}),
      backgroundColor: nativeCorners
        ? getWindowBackgroundColor(isDark, this.#accent, this.#scheme)
        : '#00000000',
      autoHideMenuBar: true,
      webPreferences: {
        ...secureWebPreferences(),
        additionalArguments: [
          ...(secureWebPreferences().additionalArguments ?? []),
          '--ztools-window-mode=launcher'
        ]
      }
    })

    this.options.registry.registerMain(window.webContents)
    suppressWindowsSystemMenu(window)
    window.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith('ztools://web/')) event.preventDefault()
    })
    window.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
    window.webContents.on('will-attach-webview', (event) => event.preventDefault())
    window.webContents.on('before-input-event', (event, input) => {
      handleLauncherBeforeInputEvent(event, input, this)
    })

    window.on('blur', () => {
      if (!window.isDestroyed() && !isShowingNativeDialog(window)) {
        const wasVisible = window.isVisible() || this.#frameSyncManager?.state === 'resuming'
        this.hide()
        if (wasVisible) {
          this.options.onBlurHide?.()
        }
      }
    })

    window.once('closed', () => {
      if (this.#frameSyncManager) {
        this.#frameSyncManager.dispose()
        this.#frameSyncManager = null
      }
      if (this.#window === window) {
        this.#window = null
        this.#nativeCorners = false
      }
      this.#detachScreenListeners()
    })

    this.#frameSyncManager = new FrameSyncManager({
      suspendTimeoutMs: 15000,
      frameSyncTimeoutMs: 150,
      platform: process.platform,
      trimMemory: async () => {
        if (this.options.sidecars?.trimProcessMemory) {
          await this.options.sidecars.trimProcessMemory(process.pid)
        }
      }
    })
    this.#frameSyncManager.attach(window)

    const launcherUrl = `ztools://web/index.html?mode=launcher${nativeCorners ? '&nativeCorners=1' : ''}#/launcher`
    void window.loadURL(launcherUrl).catch((err) => {
      console.error('极客悬浮窗加载失败:', err)
    })

    this.#window = window
    return window
  }

  #positionWindow(window: BrowserWindow, positionMode: 'center' | 'cursor' = 'center'): void {
    const point = typeof screen?.getCursorScreenPoint === 'function'
      ? screen.getCursorScreenPoint()
      : { x: 0, y: 0 }
    const display = typeof screen?.getDisplayNearestPoint === 'function'
      ? (screen.getDisplayNearestPoint(point) || (typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : undefined))
      : undefined
    const effectiveHeight = display
      ? (normalizeLauncherHeight(this.#currentHeight, display.workArea.height)?.height ?? LAUNCHER_SIZE.height)
      : this.#currentHeight
    const currentSize = { width: LAUNCHER_SIZE.width, height: effectiveHeight }
    const targetBounds = display
      ? (positionMode === 'cursor'
          ? calculateCursorRelativeBounds(currentSize, point, display, 'cursor')
          : calculateCenteredBounds(currentSize, display, 0.12))
      : { x: 0, y: 0, ...currentSize }
    this.#currentHeight = targetBounds.height
    this.#applyBounds(window, targetBounds)
  }

  stop(): void {
    this.#detachScreenListeners()
    if (this.#registered) {
      ipcMain.removeHandler(LAUNCHER_CALL_CHANNEL)
      this.#registered = false
    }
    if (this.#frameSyncManager) {
      this.#frameSyncManager.dispose()
      this.#frameSyncManager = null
    }
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.destroy()
      this.#window = null
    }
  }
}
