import { BrowserWindow, session, screen, type Session } from 'electron'
import path from 'node:path'
import os from 'node:os'
import type { WindowRegistry } from './window-registry.js'
import type { FileSystemService } from '../services/file-system-service.js'
import { selectFileResourceRoute } from '../protocol/file-resource-dispatch.js'
import type { ReferenceFileResources } from '../protocol/reference-file-resources.js'
import { ensureBoundsVisible } from './display-bounds.js'
import { doubleModifierOf } from '../../contracts/hotkey-rules.js'
import { getResolvedLocale } from '../i18n/index.js'
import {
  DEFAULT_ACCENT_THEME,
  DEFAULT_THEME_SCHEME,
  getWindowThemePalette,
  isAccentTheme,
  isThemeScheme,
  normalizeAccentTheme,
  normalizeThemeScheme,
  WINDOW_SCHEME_PALETTES,
  type AccentTheme,
  type AccentThemePaletteMap,
  type ThemeScheme,
  type WindowThemePaletteEntry
} from './window-theme-palettes.js'

export {
  DEFAULT_ACCENT_THEME,
  DEFAULT_THEME_SCHEME,
  getWindowThemePalette,
  isAccentTheme,
  isThemeScheme,
  normalizeAccentTheme,
  normalizeThemeScheme,
  WINDOW_SCHEME_PALETTES,
  type AccentTheme,
  type AccentThemePaletteMap,
  type ThemeScheme,
  type WindowThemePaletteEntry
}

export function isWindows11OrLater(): boolean {
  if (process.platform !== 'win32') return false
  const parts = os.release().split('.')
  const buildStr = parts[2] || '0'
  return (parseInt(buildStr, 10) || 0) >= 22000
}

/** 标题栏高度：主窗口 52px（与 Header.vue 一致），独立插件窗口 42px（与 DeclarativePage.vue 一致） */
export const MAIN_TITLE_BAR_HEIGHT = 52
export const POPOUT_TITLE_BAR_HEIGHT = 42

/** Win32 WM_SYSCHAR 消息：Alt+Space 经 TranslateMessage 生成该消息后触发 DefWindowProc 弹出系统窗口菜单 */
export const WM_SYSCHAR = 0x0106

export interface SystemMenuControllableWindow {
  hookWindowMessage?(message: number, callback: (wParam: Buffer, lParam: Buffer) => void): void
  on?(event: 'system-context-menu', listener: (event: { preventDefault(): void }) => void): unknown
  removeMenu?(): void
  setMenuBarVisibility?(visible: boolean): void
}

/**
 * 抑制 Windows 原生窗口系统控制菜单（Alt+Space / 标题栏系统右键菜单 / 默认隐藏菜单栏抢焦），
 * 确保快捷键录入框按下 Alt 或 Alt+Space 时不会触发系统菜单导致隐藏输入框失焦退出录制。
 */
export function suppressWindowsSystemMenu(
  window: SystemMenuControllableWindow,
  platform: NodeJS.Platform = process.platform
): void {
  if (platform !== 'win32') return
  if (typeof window.removeMenu === 'function') {
    window.removeMenu()
  }
  if (typeof window.setMenuBarVisibility === 'function') {
    window.setMenuBarVisibility(false)
  }
  if (typeof window.hookWindowMessage === 'function') {
    window.hookWindowMessage(WM_SYSCHAR, () => {
      // 观测 WM_SYSCHAR，配合 removeMenu 与录制态 RegisterHotKey 阻止 SC_KEYMENU
    })
  }
  if (typeof window.on === 'function') {
    window.on('system-context-menu', (event) => {
      event.preventDefault()
    })
  }
}

/** Windows 原生标题栏控制按钮覆盖层全透明底色：透出渲染层标题栏背景、底部分割线与全屏弹窗遮罩 */
export const TRANSPARENT_TITLE_BAR_OVERLAY_COLOR = '#00000000'

/** 窗口首帧底色（与当前 scheme + accent 的 --rc-canvas 一致，避免打开时闪出旧配色） */
export function getWindowBackgroundColor(
  isDark: boolean,
  accent: AccentTheme = DEFAULT_ACCENT_THEME,
  scheme: ThemeScheme = DEFAULT_THEME_SCHEME
): string {
  return getWindowThemePalette(isDark, accent, scheme).canvas
}

/** macOS 红绿灯（12px 高）垂直居中到自定义标题栏 */
export function getTrafficLightPosition(titleBarHeight: number): Electron.Point {
  return { x: 18, y: Math.round((titleBarHeight - 12) / 2) }
}

export function getTitleBarOverlayOptions(
  isDark: boolean,
  height: number = MAIN_TITLE_BAR_HEIGHT,
  accent: AccentTheme = DEFAULT_ACCENT_THEME,
  scheme: ThemeScheme = DEFAULT_THEME_SCHEME
): Electron.TitleBarOverlayOptions {
  const palette = getWindowThemePalette(isDark, accent, scheme)
  const resolvedHeight =
    typeof height === 'number' && Number.isFinite(height) && height > 0
      ? Math.round(height)
      : MAIN_TITLE_BAR_HEIGHT
  return {
    // 使用全透明底色透出 WebContents 标题栏、1px 分割线与弹窗半透明遮罩，避免右上角出现突兀色块
    color: TRANSPARENT_TITLE_BAR_OVERLAY_COLOR,
    symbolColor: palette.symbol,
    height: resolvedHeight
  }
}

export interface ThemeControllableWindow {
  isDestroyed(): boolean
  setTitleBarOverlay?(options: Electron.TitleBarOverlayOptions): void
  setBackgroundColor(backgroundColor: string): void
}

export function updateWindowTheme(
  window: ThemeControllableWindow,
  isDark: boolean,
  accent: AccentTheme = DEFAULT_ACCENT_THEME,
  titleBarHeight: number = MAIN_TITLE_BAR_HEIGHT,
  platform: NodeJS.Platform = process.platform,
  scheme: ThemeScheme = DEFAULT_THEME_SCHEME
): void {
  if (!window || window.isDestroyed()) return
  const normalizedAccent = normalizeAccentTheme(accent)
  const normalizedScheme = normalizeThemeScheme(scheme)
  if (platform === 'win32' && typeof window.setTitleBarOverlay === 'function') {
    try {
      window.setTitleBarOverlay(
        getTitleBarOverlayOptions(isDark, titleBarHeight, normalizedAccent, normalizedScheme)
      )
    } catch (error) {
      console.warn('更新窗口标题栏覆盖层主题失败:', error)
    }
  }
  try {
    window.setBackgroundColor(getWindowBackgroundColor(isDark, normalizedAccent, normalizedScheme))
  } catch (error) {
    console.warn('更新窗口背景色失败:', error)
  }
}

export function updateMainWindowTheme(
  window: ThemeControllableWindow,
  isDark: boolean,
  accent: AccentTheme = DEFAULT_ACCENT_THEME,
  platform: NodeJS.Platform = process.platform,
  scheme: ThemeScheme = DEFAULT_THEME_SCHEME
): void {
  updateWindowTheme(window, isDark, accent, MAIN_TITLE_BAR_HEIGHT, platform, scheme)
}

export interface MainWindowOptions {
  icon: Electron.NativeImage
  webRoot: string
  registry: WindowRegistry
  /** 可选窗口标题（开发隔离态可传 ZTools [DEV] 便于与安装版区分） */
  title?: string
  showOnReady?: boolean
  darkMode?: boolean
  accent?: AccentTheme
  scheme?: ThemeScheme
  initialSize?: { width: number; height: number }
  persistNormalBounds?: (bounds: Electron.Rectangle) => void
  onToggleLauncher?: (() => void) | undefined
  /** 当前主窗口是否处于快捷键录制激活态，仅激活态拦截 Ctrl+Space / Alt+Space */
  isRecorderCaptureActive?: (() => boolean) | undefined
}

export function secureWebPreferences(): Electron.WebPreferences {
  return {
    preload: path.resolve(__dirname, '../../preload/main.js'),
    additionalArguments: [`--ztools-locale=${getResolvedLocale()}`],
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false
  }
}

export function configureSessionSecurity(files: FileSystemService, referencesOrSession?: ReferenceFileResources | Session, explicitSession?: Session): void {
  const references = referencesOrSession && !('setPermissionRequestHandler' in referencesOrSession) ? referencesOrSession : undefined
  const targetSession = referencesOrSession && 'setPermissionRequestHandler' in referencesOrSession ? referencesOrSession : explicitSession ?? session.defaultSession
  targetSession.setPermissionCheckHandler(() => false)
  targetSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  targetSession.on('will-download', (event) => event.preventDefault())
  targetSession.webRequest.onBeforeRequest(
    { urls: ['ztools://file/*'] },
    (details, callback) => {
      const webContentsId = details.webContentsId
      if (!references) {
        callback({ cancel: webContentsId === undefined || !files.canLoadFileCapability(details.url, webContentsId) })
        return
      }
      const route = selectFileResourceRoute(details.url, { claimsUrl: url => files.claimsFileCapabilityUrl(url) }, references)
      const allowed = route === 'reference' ? references.allowsNativeRequest(details, targetSession) :
        route === 'legacy' && references.allowsLegacyRequest(details, targetSession, files)
      callback({ cancel: !allowed })
    }
  )
}

export interface BeforeInputEventLike {
  preventDefault(): void
}

export interface InputDetailsLike {
  type?: string
  key?: string
  code?: string
  alt?: boolean
  control?: boolean
  shift?: boolean
  meta?: boolean
}

export interface RecorderKeyPayload {
  key: string
  code: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

export function acceleratorToRecorderKeyPayload(
  accelerator: string,
  platform: NodeJS.Platform = process.platform
): RecorderKeyPayload | null {
  if (typeof accelerator !== 'string' || !accelerator.trim()) return null
  const doubleModifier = doubleModifierOf(accelerator)
  if (doubleModifier === 'ctrl') {
    return { key: 'DoubleCtrl', code: 'DoubleCtrl', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }
  }
  if (doubleModifier === 'alt') {
    return { key: 'DoubleAlt', code: 'DoubleAlt', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }
  }
  if (doubleModifier === 'shift') {
    return { key: 'DoubleShift', code: 'DoubleShift', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false }
  }
  const tokens = accelerator
    .split('+')
    .map((t) => t.trim())
    .filter(Boolean)
  if (tokens.length === 0) return null

  let ctrlKey = false
  let altKey = false
  let shiftKey = false
  let metaKey = false
  let mainToken = ''

  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'ctrl' || lower === 'commandorcontrol' || lower === 'cmdorctrl') {
      if (platform === 'darwin') metaKey = true
      else ctrlKey = true
    } else if (lower === 'control') {
      ctrlKey = true
    } else if (lower === 'alt' || lower === 'option') {
      altKey = true
    } else if (lower === 'shift') {
      shiftKey = true
    } else if (lower === 'cmd' || lower === 'command' || lower === 'meta' || lower === 'super') {
      metaKey = true
    } else {
      if (mainToken) return null
      mainToken = token
    }
  }

  if (!mainToken) return null
  const lowerMain = mainToken.toLowerCase()
  if (lowerMain === 'space' || mainToken === ' ') {
    return { key: ' ', code: 'Space', ctrlKey, altKey, shiftKey, metaKey }
  }
  if (/^[a-z]$/i.test(mainToken)) {
    const upper = mainToken.toUpperCase()
    return { key: upper, code: `Key${upper}`, ctrlKey, altKey, shiftKey, metaKey }
  }
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(mainToken)) {
    const upper = mainToken.toUpperCase()
    return { key: upper, code: upper, ctrlKey, altKey, shiftKey, metaKey }
  }
  if (mainToken === '`' || mainToken === '~') {
    return { key: mainToken, code: 'Backquote', ctrlKey, altKey, shiftKey, metaKey }
  }
  return null
}

export function dispatchRecorderKeyToWebContents(
  webContents:
    | {
        isDestroyed?: () => boolean
        executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>
      }
    | undefined,
  payload: RecorderKeyPayload
): Promise<boolean> {
  if (
    !webContents ||
    webContents.isDestroyed?.() ||
    typeof webContents.executeJavaScript !== 'function'
  ) {
    return Promise.resolve(false)
  }
  const serialized = JSON.stringify({
    key: payload.key,
    code: payload.code,
    ctrlKey: Boolean(payload.ctrlKey),
    altKey: Boolean(payload.altKey),
    shiftKey: Boolean(payload.shiftKey),
    metaKey: Boolean(payload.metaKey)
  })
  return webContents
    .executeJavaScript(
      `Boolean(typeof window !== 'undefined' && typeof window.__ztoolsDispatchRecorderHotkey === 'function' && window.__ztoolsDispatchRecorderHotkey(${serialized}))`,
      true
    )
    .then((handled) => handled === true)
    .catch(() => false)
}

export function handleMainWindowBeforeInputEvent(
  event: BeforeInputEventLike,
  input: InputDetailsLike,
  options: {
    onToggleLauncher?: (() => void) | undefined
    isDestroyed?: (() => boolean) | undefined
    sendIpc?: ((channel: string) => void) | undefined
    forwardRecorderKey?: ((payload: RecorderKeyPayload) => void) | undefined
    isRecorderCaptureActive?: (() => boolean) | undefined
  }
): boolean {
  // 仅在录制框处于激活态时拦截 (Alt/Ctrl)+Space，非录制态放行系统输入法切换与用户按键
  if (options.isRecorderCaptureActive?.() !== true) {
    return false
  }
  const isSpace =
    input.code === 'Space' ||
    input.key === ' ' ||
    (typeof input.key === 'string' && input.key.toLowerCase() === 'space')
  if ((input.alt || input.control) && isSpace) {
    event.preventDefault()
    if (input.type === 'keyDown' && !options.isDestroyed?.()) {
      options.forwardRecorderKey?.({
        key: ' ',
        code: 'Space',
        ctrlKey: Boolean(input.control),
        altKey: Boolean(input.alt),
        shiftKey: Boolean(input.shift),
        metaKey: Boolean(input.meta)
      })
    }
    return true
  }
  return false
}

export interface NormalBoundsPersistController {
  schedulePersist(): void
  flushPersist(): void
  dispose(): void
}

export function createNormalBoundsPersistController(options: {
  getBounds: () => Electron.Rectangle
  canPersist: () => boolean
  persistNormalBounds?: ((bounds: Electron.Rectangle) => void) | undefined
  initialSize?: { width: number; height: number } | undefined
  delayMs?: number
}): NormalBoundsPersistController {
  let persistTimer: NodeJS.Timeout | undefined
  let lastPersistedSize: { width: number; height: number } | undefined =
    options.initialSize
      ? { width: options.initialSize.width, height: options.initialSize.height }
      : undefined

  const isSizeUnchanged = (bounds: Electron.Rectangle): boolean =>
    lastPersistedSize !== undefined &&
    lastPersistedSize.width === bounds.width &&
    lastPersistedSize.height === bounds.height

  const persistIfSizeChanged = (): void => {
    if (!options.persistNormalBounds || !options.canPersist()) return
    const bounds = options.getBounds()
    if (isSizeUnchanged(bounds)) return
    lastPersistedSize = { width: bounds.width, height: bounds.height }
    options.persistNormalBounds(bounds)
  }

  return {
    schedulePersist(): void {
      if (!options.persistNormalBounds || !options.canPersist()) return
      if (isSizeUnchanged(options.getBounds())) return
      if (persistTimer) clearTimeout(persistTimer)
      persistTimer = setTimeout(() => {
        persistTimer = undefined
        persistIfSizeChanged()
      }, options.delayMs ?? 250)
    },
    flushPersist(): void {
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = undefined
      }
      persistIfSizeChanged()
    },
    dispose(): void {
      if (persistTimer) {
        clearTimeout(persistTimer)
        persistTimer = undefined
      }
    }
  }
}

export const DEFAULT_MAIN_WINDOW_LOAD_TIMEOUT_MS = 3000
export const MAIN_FRAME_ABORTED_ERROR_CODE = -3

export type MainWindowDidFailLoadListener = (
  event: unknown,
  errorCode: number,
  errorDescription: string,
  validatedURL: string,
  isMainFrame: boolean
) => void

export interface MainWindowWebContentsLoadLike {
  isDestroyed?(): boolean
  isLoadingMainFrame?(): boolean
  on?(event: 'did-finish-load', listener: () => void): unknown
  on?(event: 'did-fail-load', listener: MainWindowDidFailLoadListener): unknown
  once?(event: 'did-finish-load', listener: () => void): unknown
  once?(event: 'did-fail-load', listener: MainWindowDidFailLoadListener): unknown
  removeListener?(event: 'did-finish-load', listener: () => void): unknown
  removeListener?(event: 'did-fail-load', listener: MainWindowDidFailLoadListener): unknown
}

export interface MainWindowLoadTarget {
  isDestroyed(): boolean
  once?(event: 'closed', listener: () => void): unknown
  on?(event: 'closed', listener: () => void): unknown
  removeListener?(event: 'closed', listener: () => void): unknown
  webContents: MainWindowWebContentsLoadLike
}

export type MainWindowLoadResult =
  | { status: 'loaded' }
  | { status: 'timeout' }
  | { status: 'aborted' }
  | {
      status: 'failed'
      errorCode: number
      errorDescription: string
      validatedURL: string
    }

type InitialLoadState =
  | { status: 'pending' }
  | { status: 'loaded' }
  | {
      status: 'failed'
      errorCode: number
      errorDescription: string
      validatedURL: string
    }

const initialLoadStates = new WeakMap<object, InitialLoadState>()

/** 追踪由 createMainWindow 创建的窗口首帧加载状态，避免异步初始化期间错过早到的成功或失败事件 */
function trackInitialMainWindowLoad(window: MainWindowLoadTarget): void {
  initialLoadStates.set(window, { status: 'pending' })
  const webContents = window.webContents
  const cleanup = (): void => {
    webContents.removeListener?.('did-finish-load', onDidFinishLoad)
    webContents.removeListener?.('did-fail-load', onDidFailLoad)
    window.removeListener?.('closed', onClosed)
  }
  const onDidFinishLoad = (): void => {
    if (initialLoadStates.get(window)?.status === 'pending') {
      initialLoadStates.set(window, { status: 'loaded' })
    }
    cleanup()
  }
  const onDidFailLoad: MainWindowDidFailLoadListener = (
    _event,
    errorCode,
    errorDescription,
    validatedURL,
    isMainFrame
  ) => {
    if (!isMainFrame || errorCode === MAIN_FRAME_ABORTED_ERROR_CODE) return
    if (initialLoadStates.get(window)?.status === 'pending') {
      initialLoadStates.set(window, {
        status: 'failed',
        errorCode,
        errorDescription,
        validatedURL
      })
    }
    cleanup()
  }
  const onClosed = (): void => {
    if (initialLoadStates.get(window)?.status === 'pending') {
      initialLoadStates.set(window, {
        status: 'failed',
        errorCode: -1,
        errorDescription: 'MAIN_WINDOW_CLOSED',
        validatedURL: ''
      })
    }
    cleanup()
  }
  if (typeof webContents.on === 'function') {
    webContents.on('did-finish-load', onDidFinishLoad)
    webContents.on('did-fail-load', onDidFailLoad)
  } else {
    webContents.once?.('did-finish-load', onDidFinishLoad)
    webContents.once?.('did-fail-load', onDidFailLoad)
  }
  if (typeof window.once === 'function') {
    window.once('closed', onClosed)
  } else {
    window.on?.('closed', onClosed)
  }
}

/**
 * 等待主窗口主框架首屏加载完成或失败，最多等待 timeoutMs（默认 3000ms）。
 * 结束时自动清理所有事件监听器和定时器，防止内存泄漏；
 * 仅主框架且非 ERR_ABORTED(-3) 的 did-fail-load 判定为失败。
 */
export function waitForMainWindowLoad(
  window: MainWindowLoadTarget | null | undefined,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<MainWindowLoadResult> {
  if (!window) {
    return Promise.resolve({
      status: 'failed',
      errorCode: -1,
      errorDescription: 'MAIN_WINDOW_UNAVAILABLE',
      validatedURL: ''
    })
  }
  const tracked = initialLoadStates.get(window)
  if (tracked?.status === 'loaded') {
    return Promise.resolve({ status: 'loaded' })
  }
  if (tracked?.status === 'failed') {
    return Promise.resolve(tracked)
  }
  if (window.isDestroyed() || window.webContents.isDestroyed?.()) {
    return Promise.resolve({
      status: 'failed',
      errorCode: -1,
      errorDescription: 'MAIN_WINDOW_DESTROYED',
      validatedURL: ''
    })
  }
  if (options.signal?.aborted) {
    return Promise.resolve({ status: 'aborted' })
  }
  if (typeof window.webContents.isLoadingMainFrame === 'function' && !window.webContents.isLoadingMainFrame()) {
    return Promise.resolve({ status: 'loaded' })
  }

  const rawTimeout = options.timeoutMs ?? DEFAULT_MAIN_WINDOW_LOAD_TIMEOUT_MS
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.round(rawTimeout) : DEFAULT_MAIN_WINDOW_LOAD_TIMEOUT_MS
  const webContents = window.webContents

  return new Promise<MainWindowLoadResult>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      webContents.removeListener?.('did-finish-load', onDidFinishLoad)
      webContents.removeListener?.('did-fail-load', onDidFailLoad)
      window.removeListener?.('closed', onClosed)
      options.signal?.removeEventListener('abort', onAbort)
    }

    const settle = (result: MainWindowLoadResult): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }

    const onDidFinishLoad = (): void => {
      settle({ status: 'loaded' })
    }

    const onDidFailLoad: MainWindowDidFailLoadListener = (
      _event,
      errorCode,
      errorDescription,
      validatedURL,
      isMainFrame
    ) => {
      // 忽略子框架加载错误以及主动中止/重定向导致的 ERR_ABORTED(-3)
      if (!isMainFrame || errorCode === MAIN_FRAME_ABORTED_ERROR_CODE) return
      settle({
        status: 'failed',
        errorCode,
        errorDescription,
        validatedURL
      })
    }

    const onClosed = (): void => {
      const latestTracked = initialLoadStates.get(window)
      if (latestTracked?.status === 'failed') {
        settle(latestTracked)
        return
      }
      settle({
        status: 'failed',
        errorCode: -1,
        errorDescription: 'MAIN_WINDOW_CLOSED',
        validatedURL: ''
      })
    }

    const onAbort = (): void => {
      settle({ status: 'aborted' })
    }

    timer = setTimeout(() => {
      settle({ status: 'timeout' })
    }, timeoutMs)

    if (typeof webContents.on === 'function') {
      webContents.on('did-finish-load', onDidFinishLoad)
      webContents.on('did-fail-load', onDidFailLoad)
    } else {
      webContents.once?.('did-finish-load', onDidFinishLoad)
      webContents.once?.('did-fail-load', onDidFailLoad)
    }

    if (typeof window.once === 'function') {
      window.once('closed', onClosed)
    } else {
      window.on?.('closed', onClosed)
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createMainWindow(options: MainWindowOptions): BrowserWindow {
  const primaryDisplay = typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : undefined
  const workArea = primaryDisplay?.workArea ?? { x: 0, y: 0, width: 1920, height: 1080 }
  const maxWidth = Math.max(320, workArea.width)
  const maxHeight = Math.max(240, workArea.height)

  const minWidth = Math.min(900, maxWidth)
  const minHeight = Math.min(600, maxHeight)
  const width = Math.min(maxWidth, Math.max(minWidth, Math.min(8192, options.initialSize?.width ?? 1040)))
  const height = Math.min(maxHeight, Math.max(minHeight, Math.min(8192, options.initialSize?.height ?? 680)))
  const isDark = options.darkMode === true
  const accent = normalizeAccentTheme(options.accent)
  const scheme = normalizeThemeScheme(options.scheme)
  const isWin = process.platform === 'win32'
  const isMac = process.platform === 'darwin'
  const hasMica = isWindows11OrLater()

  const window = new BrowserWindow({
    icon: options.icon,
    ...(options.title ? { title: options.title } : {}),
    width,
    height,
    minWidth,
    minHeight,
    show: false,
    backgroundColor: getWindowBackgroundColor(isDark, accent, scheme),
    autoHideMenuBar: true,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac ? { trafficLightPosition: getTrafficLightPosition(MAIN_TITLE_BAR_HEIGHT) } : {}),
    ...(isWin ? {
      titleBarOverlay: getTitleBarOverlayOptions(isDark, MAIN_TITLE_BAR_HEIGHT, accent, scheme)
    } : {}),
    ...(hasMica ? {
      backgroundMaterial: 'mica'
    } : {}),
    ...(isMac ? {
      vibrancy: 'sidebar'
    } : {}),
    webPreferences: secureWebPreferences()
  })
  options.registry.registerMain(window.webContents)
  suppressWindowsSystemMenu(window)

  const onDisplayMetricsChanged = (): void => {
    if (window.isDestroyed() || window.isMinimized() || window.isMaximized() || window.isFullScreen()) return
    if (typeof screen?.getAllDisplays !== 'function' || typeof screen?.getPrimaryDisplay !== 'function') return
    const currentBounds = window.getNormalBounds ? window.getNormalBounds() : window.getBounds()
    const allDisplays = screen.getAllDisplays()
    const fallback = screen.getPrimaryDisplay()
    const safeBounds = ensureBoundsVisible(currentBounds, allDisplays, fallback, 10000)
    if (
      safeBounds.x !== currentBounds.x ||
      safeBounds.y !== currentBounds.y ||
      safeBounds.width !== currentBounds.width ||
      safeBounds.height !== currentBounds.height
    ) {
      window.setBounds(safeBounds)
    }
  }

  if (typeof screen?.on === 'function') {
    screen.on('display-metrics-changed', onDisplayMetricsChanged)
    screen.on('display-removed', onDisplayMetricsChanged)
    window.once('closed', () => {
      if (typeof screen?.removeListener === 'function') {
        screen.removeListener('display-metrics-changed', onDisplayMetricsChanged)
        screen.removeListener('display-removed', onDisplayMetricsChanged)
      }
    })
  }
  const boundsPersister = createNormalBoundsPersistController({
    getBounds: () => window.getNormalBounds(),
    canPersist: () => !window.isDestroyed() && !window.isMinimized() && !window.isMaximized() && !window.isFullScreen(),
    persistNormalBounds: options.persistNormalBounds,
    initialSize: { width, height },
    delayMs: 250
  })
  const persistBounds = (): void => {
    boundsPersister.schedulePersist()
  }
  window.on('resize', persistBounds)
  window.on('move', persistBounds)
  window.on('unmaximize', persistBounds)
  window.on('close', () => {
    boundsPersister.flushPersist()
  })
  window.once('closed', () => {
    boundsPersister.dispose()
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('ztools://web/')) event.preventDefault()
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-attach-webview', (event) => event.preventDefault())
  window.webContents.on('before-input-event', (event, input) => {
    handleMainWindowBeforeInputEvent(event, input, {
      ...(options.onToggleLauncher ? { onToggleLauncher: options.onToggleLauncher } : {}),
      ...(options.isRecorderCaptureActive ? { isRecorderCaptureActive: options.isRecorderCaptureActive } : {}),
      isDestroyed: () => window.isDestroyed(),
      sendIpc: (channel) => window.webContents.send(channel),
      forwardRecorderKey: (payload) => {
        void dispatchRecorderKeyToWebContents(window.webContents, payload)
      }
    })
  })
  if (options.showOnReady !== false) {
    window.once('ready-to-show', () => {
      console.log('MAIN_WINDOW_READY_TO_SHOW triggered')
      window.show()
    })
    window.webContents.once('did-finish-load', () => {
      console.log('MAIN_WINDOW_DID_FINISH_LOAD triggered')
      window.show()
    })
  }
  trackInitialMainWindowLoad(window)
  void window.loadURL('ztools://web/index.html').catch((error: unknown) => {
    console.error('Main renderer load failed', error)
    if (!window.isDestroyed()) window.destroy()
  })
  return window
}
