import { app, BrowserWindow, dialog, nativeTheme, screen, webContents } from 'electron'
import path from 'node:path'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { normalizeDialogFilters, type DialogFiltersInput } from '../../contracts/dialog-filters.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type {
  PopoutHandoffParams,
  WindowCloseConfirmParams,
  WindowDialogParams,
  WindowOpenParams,
  WindowPopoutHandoffTakeParams,
  WindowSetAlwaysOnTopParams,
  WindowSetHeightParams,
  WindowSetOpacityParams,
  WindowSetSizeParams,
  WindowUrlParams
} from '../../contracts/method-params.js'
import type { FileSystemService } from './file-system-service.js'
import type { PathGrantService } from './path-grant-service.js'
import { PathReferenceDialogs } from './path-reference-dialogs.js'
import { createElectronReferenceDialogProvider } from '../platform/electron-reference-dialog.js'
import type { WindowRegistry } from '../windows/window-registry.js'
import { clampBoundsToWorkArea } from '../windows/display-bounds.js'
import { getResolvedLocale, t, type SupportedLocale } from '../i18n/index.js'
import {
  type AccentTheme,
  DEFAULT_ACCENT_THEME,
  DEFAULT_THEME_SCHEME,
  getTitleBarOverlayOptions,
  getTrafficLightPosition,
  getWindowBackgroundColor,
  isWindows11OrLater,
  normalizeAccentTheme,
  normalizeThemeScheme,
  POPOUT_TITLE_BAR_HEIGHT,
  secureWebPreferences,
  suppressWindowsSystemMenu,
  type ThemeScheme,
  updateWindowTheme
} from '../windows/main-window.js'

const localWebOrigin = 'ztools://web'
const MAX_POPOUT_WINDOWS = 8
/** 新窗口必须在此时间内取走交接的状态，否则丢弃 */
export const POPOUT_HANDOFF_TTL_MS = 60_000

const nativeDialogWindows = new WeakSet<BrowserWindow>()

/** 判断指定窗口当前是否正在展示系统原生文件/目录对话框（避免悬浮窗因失焦自动隐藏） */
export function isShowingNativeDialog(win: BrowserWindow): boolean {
  return nativeDialogWindows.has(win)
}

export async function withNativeDialog<T>(owner: BrowserWindow, task: () => Promise<T>): Promise<T> {
  nativeDialogWindows.add(owner)
  try {
    return await task()
  } finally {
    nativeDialogWindows.delete(owner)
    if (typeof owner.isDestroyed === 'function' && !owner.isDestroyed() && typeof owner.focus === 'function') {
      owner.focus()
    }
  }
}

function showOpenDialogWithGuard(
  owner: BrowserWindow,
  options: Electron.OpenDialogOptions
): Promise<Electron.OpenDialogReturnValue> {
  return withNativeDialog(owner, () => dialog.showOpenDialog(owner, options))
}

function showSaveDialogWithGuard(
  owner: BrowserWindow,
  options: Electron.SaveDialogOptions
): Promise<Electron.SaveDialogReturnValue> {
  return withNativeDialog(owner, () => dialog.showSaveDialog(owner, options))
}

/** 等待新窗口取走的插件状态（一个窗口只保留最新一份） */
interface PendingPopoutHandoff {
  readonly id: string
  readonly pluginId: string
  readonly featureCode: string
  readonly state: string
  readonly expiresAt: number
  timer: ReturnType<typeof setTimeout> | undefined
}

export type PopoutHandoffTakeResult =
  | { success: true; status: 'none' }
  | { success: true; status: 'ok'; pluginId: string; featureCode: string; state: string }

/** 从 #/popout/<id>?... 或 #/declarative/<id>?... 里取出插件 ID（原样，不改大小写）与 hash 查询参数 */
export function parsePopoutRoute(localUrl: string): { pluginId: string; query: URLSearchParams } | undefined {
  const hash = new URL(requireLocalUrl(localUrl)).hash || ''
  const match = /^#\/(?:popout|declarative)\/([A-Za-z0-9._-]+)(?:\?(.*))?$/s.exec(hash)
  if (!match?.[1]) return undefined
  return { pluginId: match[1], query: new URLSearchParams(match[2] ?? '') }
}

function callerWindow(caller: CallerIdentity): BrowserWindow {
  const contents = webContents.fromId(caller.webContentsId)
  const window = contents ? BrowserWindow.fromWebContents(contents) : null
  if (!window || window.isDestroyed()) {
    throw new ZToolsError(errorCodes.callerDestroyed, 'Caller window has been destroyed')
  }
  return window
}

export function requireLocalUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value, `${localWebOrigin}/`)
  } catch {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid URL')
  }
  if (url.protocol !== 'ztools:' || url.hostname !== 'web' || url.username || url.password) {
    throw new ZToolsError(errorCodes.permissionDenied, 'Only local ztools://web pages are allowed')
  }
  return url.toString()
}

export function extractPopoutKey(localUrl: string): string {
  const normalized = requireLocalUrl(localUrl)
  const parsed = new URL(normalized)
  const hash = parsed.hash || ''
  const pluginMatch = /^#\/(?:popout|declarative)\/([A-Za-z0-9._-]+)/.exec(hash)
  if (pluginMatch?.[1]) {
    return `plugin:${pluginMatch[1].toLowerCase()}`
  }
  const hashPath = (hash.split('?')[0] || '#').trim()
  return `route:${parsed.pathname}${hashPath}`
}

export function parseDialogFilters(value?: DialogFiltersInput): Electron.FileFilter[] | undefined {
  return normalizeDialogFilters(value)
}

export function normalizeOpenDialogProperties(
  value?: string[]
): NonNullable<Electron.OpenDialogOptions['properties']> {
  const properties = [...new Set(value ?? ['openFile'])] as NonNullable<Electron.OpenDialogOptions['properties']>
  if (!properties.includes('openFile') && !properties.includes('openDirectory')) {
    properties.unshift('openFile')
  }
  return properties
}

function saveDefaultPath(options: WindowDialogParams): string | undefined {
  if (options.defaultPath && options.defaultName) return path.join(options.defaultPath, options.defaultName)
  return options.defaultPath ?? options.defaultName
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function tooltipHtml(text: string): string {
  const escaped = escapeHtml(text)
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;background:transparent;overflow:hidden}
    body{display:flex;box-sizing:border-box;padding:7px 10px;color:#f7f9fc;
      background:#20252b;border:1px solid #56606b;border-radius:4px;
      font:13px "Segoe UI",sans-serif;line-height:18px;white-space:pre-wrap}
  </style></head><body>${escaped}</body></html>`
}

export function recordBarHtml(
  initialDuration = 0,
  locale?: SupportedLocale,
  options?: { paused?: boolean | undefined; countdown?: number | undefined }
): string {
  const safeSeconds = Math.max(0, Math.floor(initialDuration))
  const initialPaused = Boolean(options?.paused)
  const initialCountdown = Math.max(0, Math.floor(options?.countdown ?? 0))
  const resolvedLocale = locale ?? getResolvedLocale()
  const titleText = escapeHtml(t('recordBar.title', undefined, resolvedLocale))
  const dragHandleTitle = escapeHtml(t('recordBar.dragHandle', undefined, resolvedLocale))
  const pauseTooltip = escapeHtml(t('recordBar.pauseTooltip', undefined, resolvedLocale))
  const resumeTooltip = escapeHtml(t('recordBar.resumeTooltip', undefined, resolvedLocale))
  const countdownLabel = escapeHtml(t('recordBar.countdownLabel', undefined, resolvedLocale))
  const stopTooltip = escapeHtml(t('recordBar.stopTooltip', undefined, resolvedLocale))
  const stopButtonText = escapeHtml(t('recordBar.stopButton', undefined, resolvedLocale))
  const restoreTooltip = escapeHtml(t('recordBar.restoreTooltip', undefined, resolvedLocale))
  const cancelTooltip = escapeHtml(t('recordBar.cancelTooltip', undefined, resolvedLocale))
  return `<!doctype html>
<html lang="${resolvedLocale}">
<head>
<meta charset="utf-8">
<title>${titleText}</title>
<style>
  * { box-sizing: border-box; user-select: none; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  }
  .capsule-bar {
    width: 100%; height: 100%;
    display: flex; align-items: center; justify-content: space-between;
    padding: 0 10px 0 12px;
    background: rgba(22, 26, 33, 0.95);
    backdrop-filter: blur(20px);
    -webkit-backdrop-filter: blur(20px);
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 25px;
    box-shadow: 0 8px 30px rgba(0, 0, 0, 0.5), 0 2px 8px rgba(0, 0, 0, 0.3);
    color: #fff;
    -webkit-app-region: drag;
  }
  .drag-handle {
    display: flex; align-items: center; justify-content: center;
    color: rgba(255, 255, 255, 0.35);
    font-size: 15px; margin-right: 6px;
    cursor: grab;
    line-height: 1;
  }
  .indicator-group {
    display: flex; align-items: center; gap: 8px;
    -webkit-app-region: no-drag;
  }
  .rec-dot {
    width: 10px; height: 10px; border-radius: 50%; background: #ff4d4f;
    box-shadow: 0 0 10px #ff4d4f;
    animation: recPulse 1.4s infinite ease-in-out;
  }
  .rec-dot.paused {
    background: #faad14;
    box-shadow: 0 0 8px rgba(250, 173, 20, 0.65);
    animation: none;
  }
  .rec-dot.countdown {
    background: #40a9ff;
    box-shadow: 0 0 8px rgba(64, 169, 255, 0.7);
  }
  @keyframes recPulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.3; transform: scale(0.8); }
  }
  .timer {
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
    font-size: 14px; font-weight: 600; color: #ffffff; letter-spacing: 0.8px;
    white-space: nowrap;
  }
  .divider {
    width: 1px; height: 18px; background: rgba(255, 255, 255, 0.15); margin: 0 4px;
    -webkit-app-region: no-drag;
  }
  .actions {
    display: flex; align-items: center; gap: 6px;
    -webkit-app-region: no-drag;
  }
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    height: 30px; border-radius: 6px; border: none;
    cursor: pointer; transition: all 0.15s ease; outline: none;
    font-size: 12px; font-weight: 500;
  }
  .btn-stop {
    padding: 0 10px;
    background: #ff4d4f; color: #fff;
    box-shadow: 0 2px 6px rgba(255, 77, 79, 0.4);
    gap: 5px;
  }
  .btn-stop:hover {
    background: #ff7875;
    box-shadow: 0 3px 10px rgba(255, 77, 79, 0.6);
  }
  .btn-stop .stop-icon {
    width: 10px; height: 10px; background: #fff; border-radius: 2px;
  }
  .btn-icon {
    width: 30px; padding: 0;
    color: rgba(255, 255, 255, 0.72);
    background: rgba(255, 255, 255, 0.08);
  }
  .btn-icon:hover {
    color: #fff;
    background: rgba(255, 255, 255, 0.18);
  }
  .btn-icon.active {
    color: #faad14;
    background: rgba(250, 173, 20, 0.18);
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="capsule-bar">
  <div class="drag-handle" title="${dragHandleTitle}">⋮⋮</div>
  <div class="indicator-group">
    <div class="rec-dot" id="dot"></div>
    <div class="timer" id="timer">00:00</div>
  </div>
  <div class="divider"></div>
  <div class="actions">
    <button class="btn btn-icon" id="btn-pause" title="${pauseTooltip}">
      <svg id="icon-pause" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
      <svg id="icon-resume" class="hidden" width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><polygon points="6,4 20,12 6,20"/></svg>
    </button>
    <button class="btn btn-stop" id="btn-stop" title="${stopTooltip}">
      <span class="stop-icon"></span>
      <span>${stopButtonText}</span>
    </button>
    <button class="btn btn-icon" id="btn-restore" title="${restoreTooltip}">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
    </button>
    <button class="btn btn-icon" id="btn-cancel" title="${cancelTooltip}">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
    </button>
  </div>
</div>
<script>
  let seconds = ${safeSeconds};
  let paused = ${initialPaused ? 'true' : 'false'};
  let countdown = ${initialCountdown};
  const PAUSE_TIP = ${JSON.stringify(pauseTooltip)};
  const RESUME_TIP = ${JSON.stringify(resumeTooltip)};
  const COUNTDOWN_LABEL = ${JSON.stringify(countdownLabel)};
  const timerEl = document.getElementById('timer');
  const dotEl = document.getElementById('dot');
  const btnPause = document.getElementById('btn-pause');
  const btnStop = document.getElementById('btn-stop');
  const iconPause = document.getElementById('icon-pause');
  const iconResume = document.getElementById('icon-resume');

  function formatTime(s) {
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const p = n => String(n).padStart(2, '0');
    return hrs > 0 ? (p(hrs) + ':' + p(mins) + ':' + p(secs)) : (p(mins) + ':' + p(secs));
  }

  function render() {
    if (countdown > 0) {
      dotEl.className = 'rec-dot countdown';
      timerEl.textContent = COUNTDOWN_LABEL + ' ' + countdown;
      btnPause.classList.add('hidden');
      btnStop.classList.add('hidden');
      return;
    }
    btnPause.classList.remove('hidden');
    btnStop.classList.remove('hidden');
    timerEl.textContent = formatTime(seconds);
    if (paused) {
      dotEl.className = 'rec-dot paused';
      btnPause.classList.add('active');
      btnPause.title = RESUME_TIP;
      iconPause.classList.add('hidden');
      iconResume.classList.remove('hidden');
    } else {
      dotEl.className = 'rec-dot';
      btnPause.classList.remove('active');
      btnPause.title = PAUSE_TIP;
      iconPause.classList.remove('hidden');
      iconResume.classList.add('hidden');
    }
  }

  render();
  setInterval(() => {
    if (countdown > 0 || paused) return;
    seconds++;
    render();
  }, 1000);

  function sendAction(action) {
    document.title = 'action:' + action;
    try { location.href = 'action:' + action; } catch (e) {}
  }
  btnPause.onclick = () => { sendAction('pause-toggle'); };
  btnStop.onclick = () => { sendAction('stop'); };
  document.getElementById('btn-restore').onclick = () => { sendAction('restore'); };
  document.getElementById('btn-cancel').onclick = () => { sendAction('cancel'); };

  window.updateDuration = (newSeconds) => {
    seconds = Math.max(0, Math.floor(Number(newSeconds) || 0));
    render();
  };
  window.updateRecorderState = (state) => {
    if (state && typeof state.duration === 'number') seconds = Math.max(0, Math.floor(state.duration));
    if (state && typeof state.paused === 'boolean') paused = state.paused;
    if (state && typeof state.countdown === 'number') countdown = Math.max(0, Math.floor(state.countdown));
    render();
  };
</script>
</body>
</html>`
}

export class WindowService {
  #tooltip: BrowserWindow | null = null
  #tooltipOwner: number | null = null
  #tooltipGeneration = 0
  #recordBar: BrowserWindow | null = null
  #recordBarOwnerId: number | null = null
  #recordBarCallbacks: {
    onStop: () => void
    onPauseToggle: () => void
    onCancel: () => void
    onRestore: () => void
  } | null = null
  readonly #registry: WindowRegistry | undefined
  readonly #createWindow: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow
  readonly #popoutWindows = new Map<string, BrowserWindow>()
  readonly #popoutBounds = new Map<string, Electron.Rectangle>()
  #isDark: boolean = nativeTheme?.shouldUseDarkColors ?? false
  #accent: AccentTheme = DEFAULT_ACCENT_THEME
  #scheme: ThemeScheme = DEFAULT_THEME_SCHEME
  /** 按新窗口 webContentsId 登记的交接状态 */
  readonly #popoutHandoffs = new Map<number, PendingPopoutHandoff>()
  /** 每个 popoutKey 的打开序号：加载失败时据此判断是否已被更新的弹出请求取代 */
  readonly #popoutGenerations = new Map<string, number>()
  readonly #removeRegistryListener: (() => void) | null

  constructor(
    private readonly files: FileSystemService,
    grantsOrRegistry?: PathGrantService | WindowRegistry,
    explicitRegistry?: WindowRegistry,
    createWindow: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow = (opts) => new BrowserWindow(opts)
  ) {
    const registry = grantsOrRegistry && 'onRemoved' in grantsOrRegistry ? grantsOrRegistry : explicitRegistry
    const pathGrants = grantsOrRegistry && !('onRemoved' in grantsOrRegistry) ? grantsOrRegistry : undefined
    this.#registry = registry
    this.#createWindow = createWindow
    this.#referenceDialogs = pathGrants ? new PathReferenceDialogs(
      createElectronReferenceDialogProvider(callerWindow, parseDialogFilters, normalizeOpenDialogProperties), pathGrants) : undefined
    this.#removeRegistryListener = registry?.onRemoved((webContentsId) => {
      if (this.#tooltipOwner === webContentsId) this.#hideTooltip()
      this.#dropHandoff(webContentsId)
    }) ?? null
  }

  readonly #referenceDialogs: PathReferenceDialogs | undefined
  showReferenceDialog(mode: 'open' | 'save' | 'folder', params: unknown, caller: CallerIdentity, signal?: AbortSignal) {
    if (!this.#referenceDialogs) throw new ZToolsError(errorCodes.notSupported, 'File reference dialog is not initialized')
    return this.#referenceDialogs.show(mode, params, caller, signal)
  }

  unsupported(feature: string): never {
    throw new ZToolsError(errorCodes.notSupported, `${feature} is not supported in the current Electron architecture`)
  }

  async open(
    params: WindowOpenParams,
    caller: CallerIdentity
  ): Promise<{ success: true; windowInstanceStatus: 'created' | 'reused'; popoutKey: string }> {
    if (caller.type !== 'main') {
      throw new ZToolsError(errorCodes.permissionDenied, 'Only the main host UI is allowed to open popout windows')
    }
    return this.#openPopout(params, caller, false)
  }

  /**
   * 供主进程内部（如全局快捷键、外部 launch_intent）直接打开或激活声明式插件独立弹出窗口。
   * 复用与 window_open 完全一致的单例 popoutKey、位置记忆、主题、安全偏好与上限控制。
   */
  openHostPopout(
    url: string
  ): Promise<{ success: true; windowInstanceStatus: 'created' | 'reused'; popoutKey: string }> {
    return this.#openPopout({ url }, undefined, true)
  }

  async #openPopout(
    params: WindowOpenParams,
    caller?: CallerIdentity,
    skipSameUrlReload = false
  ): Promise<{ success: true; windowInstanceStatus: 'created' | 'reused'; popoutKey: string }> {
    const targetUrl = requireLocalUrl(params.url)
    const popoutKey = extractPopoutKey(targetUrl)
    const handoff = params.handoff && caller ? this.#checkHandoff(params.handoff, targetUrl, caller) : undefined
    const generation = (this.#popoutGenerations.get(popoutKey) ?? 0) + 1
    this.#popoutGenerations.set(popoutKey, generation)
    const superseded = (): boolean => this.#popoutGenerations.get(popoutKey) !== generation

    for (const [key, win] of this.#popoutWindows.entries()) {
      if (win.isDestroyed()) {
        this.#popoutWindows.delete(key)
      }
    }

    const existing = this.#popoutWindows.get(popoutKey)
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore()
      existing.show()
      existing.focus()
      const currentUrl = typeof existing.webContents?.getURL === 'function' ? existing.webContents.getURL() : ''
      if (skipSameUrlReload && !handoff && currentUrl === targetUrl) {
        return { success: true, windowInstanceStatus: 'reused', popoutKey }
      }
      const staged = handoff && caller ? await this.#stageHandoff(existing.webContents.id, handoff, caller) : undefined
      try {
        // 复用窗口时 URL 只有 hash 不同（同文档导航，页面不重载）：页面按 URL 里新的 handoff 编号重新取状态
        await existing.loadURL(targetUrl)
        if (existing.isDestroyed()) throw new ZToolsError(errorCodes.cancelled, 'Plugin window closed')
      } catch (error) {
        staged?.rollback()
        if (superseded()) throw new ZToolsError(errorCodes.cancelled, 'Superseded by a newer popout request')
        throw error
      }
      return { success: true, windowInstanceStatus: 'reused', popoutKey }
    }

    if (this.#popoutWindows.size >= MAX_POPOUT_WINDOWS) {
      throw new ZToolsError(errorCodes.pluginBusy, `Maximum popout window count reached (${MAX_POPOUT_WINDOWS})`)
    }
    const primaryDisplay = typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : undefined
    const workArea = primaryDisplay?.workArea ?? { x: 0, y: 0, width: 1920, height: 1080 }
    const saved = this.#popoutBounds.get(popoutKey)
    const defaultWidth = Math.min(1140, Math.max(820, workArea.width - 120))
    const defaultHeight = Math.min(760, Math.max(540, workArea.height - 100))
    const initialBounds = clampBoundsToWorkArea(
      saved ?? {
        x: Math.round(workArea.x + (workArea.width - defaultWidth) / 2),
        y: Math.round(workArea.y + (workArea.height - defaultHeight) / 2),
        width: defaultWidth,
        height: defaultHeight
      },
      workArea
    )

    const isDark = nativeTheme?.shouldUseDarkColors ?? this.#isDark
    this.#isDark = isDark
    const accent = this.#accent
    const scheme = this.#scheme
    const isWin = process.platform === 'win32'
    const isMac = process.platform === 'darwin'
    const hasMica = isWindows11OrLater()

    const popout = this.#createWindow({
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      minWidth: Math.min(820, workArea.width),
      minHeight: Math.min(540, workArea.height),
      show: false,
      backgroundColor: getWindowBackgroundColor(isDark, accent, scheme),
      autoHideMenuBar: true,
      titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
      ...(isMac ? { trafficLightPosition: getTrafficLightPosition(POPOUT_TITLE_BAR_HEIGHT) } : {}),
      ...(isWin ? { titleBarOverlay: getTitleBarOverlayOptions(isDark, POPOUT_TITLE_BAR_HEIGHT, accent, scheme) } : {}),
      ...(hasMica ? { backgroundMaterial: 'mica' } : {}),
      ...(isMac ? { vibrancy: 'sidebar' } : {}),
      webPreferences: secureWebPreferences()
    })
    // 抑制 Windows 独立弹出窗口的系统默认菜单
    suppressWindowsSystemMenu(popout)

    if (this.#registry && popout.webContents && typeof popout.webContents.id === 'number') {
      try {
        this.#registry.registerMain(popout.webContents)
      } catch {
        // Ignore if already registered in mock test environment
      }
    }

    const savePopoutBounds = (): void => {
      if (popout.isDestroyed() || popout.isMinimized() || popout.isMaximized() || popout.isFullScreen()) return
      const b = typeof popout.getNormalBounds === 'function' ? popout.getNormalBounds() : popout.getBounds()
      this.#popoutBounds.set(popoutKey, b)
    }

    popout.on('resize', savePopoutBounds)
    popout.on('move', savePopoutBounds)
    const popoutContentsId = popout.webContents?.id
    popout.once('closed', () => {
      if (this.#popoutWindows.get(popoutKey) === popout) {
        this.#popoutWindows.delete(popoutKey)
      }
      if (typeof popoutContentsId === 'number') this.#dropHandoff(popoutContentsId)
    })

    if (popout.webContents?.on) {
      popout.webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith('ztools://web/')) event.preventDefault()
      })
      popout.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
      popout.webContents.on('will-attach-webview', (event) => event.preventDefault())
    }

    this.#popoutWindows.set(popoutKey, popout)

    let staged: { rollback(): void } | undefined
    try {
      // 先登记交接状态与授权、再加载：页面一加载就可能来取
      staged = handoff && caller ? await this.#stageHandoff(popout.webContents.id, handoff, caller) : undefined
      await popout.loadURL(targetUrl)
      if (popout.isDestroyed()) throw new ZToolsError(errorCodes.cancelled, 'Plugin window closed')
      if (!popout.isDestroyed()) {
        popout.show()
        popout.focus()
      }
    } catch (error) {
      staged?.rollback()
      const cancelled = superseded() || popout.isDestroyed()
      // 加载被同一插件更新的弹出请求打断（复用了这个窗口）：窗口留给新请求，本次按取消处理
      if (superseded() && !popout.isDestroyed() && this.#popoutWindows.get(popoutKey) === popout) {
        throw new ZToolsError(errorCodes.cancelled, 'Superseded by a newer popout request')
      }
      if (this.#popoutWindows.get(popoutKey) === popout) this.#popoutWindows.delete(popoutKey)
      if (!popout.isDestroyed()) popout.destroy()
      if (cancelled) throw new ZToolsError(errorCodes.cancelled, 'Plugin window closed or popout request superseded')
      throw error
    }

    return { success: true, windowInstanceStatus: 'created', popoutKey }
  }

  /**
   * 新窗口取走弹出前交接的插件状态：只交给登记时的那个窗口、只交付 URL 里编号对应的最新一份，读取即删除。
   * 插件代码（带会话归属的调用）不能代取。
   */
  takePopoutHandoff(params: WindowPopoutHandoffTakeParams, caller: CallerIdentity): PopoutHandoffTakeResult {
    if (caller.type !== 'main' || caller.attributedPlugin) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Only the host UI can take popout handoff state')
    }
    const entry = this.#popoutHandoffs.get(caller.webContentsId)
    if (!entry || entry.id !== params.handoffId) return { success: true, status: 'none' }
    this.#dropHandoff(caller.webContentsId)
    if (entry.expiresAt <= Date.now()) return { success: true, status: 'none' }
    return { success: true, status: 'ok', pluginId: entry.pluginId, featureCode: entry.featureCode, state: entry.state }
  }

  /** 交接参数与 URL 交叉校验：插件 ID、功能码、交接编号必须与 URL 一致；state 必须是 JSON 对象 */
  #checkHandoff(handoff: PopoutHandoffParams, targetUrl: string, caller: CallerIdentity): PopoutHandoffParams & { featureCode: string } {
    if (caller.attributedPlugin) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Plugins cannot initiate popout handoff on behalf of the host')
    }
    const route = parsePopoutRoute(targetUrl)
    if (!route || route.pluginId !== handoff.pluginId) {
      throw new ZToolsError(errorCodes.invalidRequest, 'handoff.pluginId does not match popout URL', { path: 'handoff.pluginId' })
    }
    if (route.query.get('handoff') !== handoff.id) {
      throw new ZToolsError(errorCodes.invalidRequest, 'handoff.id does not match popout URL', { path: 'handoff.id' })
    }
    const featureCode = handoff.featureCode ?? ''
    if ((route.query.get('feature') ?? '') !== featureCode) {
      throw new ZToolsError(errorCodes.invalidRequest, 'handoff.featureCode does not match popout URL', { path: 'handoff.featureCode' })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(handoff.state)
    } catch {
      parsed = undefined
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'handoff.state must be a JSON object', { path: 'handoff.state' })
    }
    return { ...handoff, featureCode }
  }

  /** 以新窗口身份登记交接状态（替换旧的一份）并转交路径授权；返回撤销本次登记的函数 */
  async #stageHandoff(
    webContentsId: number,
    handoff: PopoutHandoffParams & { featureCode: string },
    caller: CallerIdentity
  ): Promise<{ rollback(): void }> {
    this.#dropHandoff(webContentsId)
    const entry: PendingPopoutHandoff = {
      id: handoff.id,
      pluginId: handoff.pluginId,
      featureCode: handoff.featureCode,
      state: handoff.state,
      expiresAt: Date.now() + POPOUT_HANDOFF_TTL_MS,
      timer: undefined
    }
    entry.timer = setTimeout(() => {
      if (this.#popoutHandoffs.get(webContentsId) === entry) this.#dropHandoff(webContentsId)
    }, POPOUT_HANDOFF_TTL_MS)
    entry.timer.unref?.()
    this.#popoutHandoffs.set(webContentsId, entry)

    let revokeGrants: (() => void) | undefined
    if (handoff.paths && handoff.paths.length > 0) {
      try {
        const transfer = await this.files.transferGrants(caller, webContentsId, handoff.paths, handoff.pluginId)
        revokeGrants = transfer.revoke
        console.info('[popout] 交接路径授权', {
          pluginId: handoff.pluginId, transferred: transfer.transferred, dropped: transfer.dropped
        })
      } catch (error) {
        // 授权转交失败不阻止弹出：状态照常交接，新窗口里这些路径需要用户重新选择
        console.warn('[popout] 路径授权转交失败', {
          pluginId: handoff.pluginId, code: error instanceof ZToolsError ? error.code : 'UNKNOWN'
        })
      }
    } else if (handoff.pluginId) {
      try {
        const transfer = await this.files.transferPluginGrants(caller, webContentsId, handoff.pluginId)
        revokeGrants = transfer.revoke
        if (transfer.transferred > 0) {
          console.info('[popout] 自动继承插件路径授权', {
            pluginId: handoff.pluginId, transferred: transfer.transferred
          })
        }
      } catch (error) {
        console.warn('[popout] 自动继承插件路径授权失败', {
          pluginId: handoff.pluginId, code: error instanceof ZToolsError ? error.code : 'UNKNOWN'
        })
      }
    }
    return {
      rollback: () => {
        if (this.#popoutHandoffs.get(webContentsId) === entry) this.#dropHandoff(webContentsId)
        revokeGrants?.()
      }
    }
  }

  #dropHandoff(webContentsId: number): void {
    const entry = this.#popoutHandoffs.get(webContentsId)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    this.#popoutHandoffs.delete(webContentsId)
  }

  close(caller: CallerIdentity): { success: true } {
    const window = callerWindow(caller)
    setImmediate(() => {
      if (!window.isDestroyed()) window.close()
    })
    return { success: true }
  }

  minimize(caller: CallerIdentity): { success: true } {
    callerWindow(caller).minimize()
    return { success: true }
  }

  maximize(caller: CallerIdentity): { success: true; maximized: boolean } {
    const window = callerWindow(caller)
    if (window.isMaximized()) window.unmaximize()
    else window.maximize()
    return { success: true, maximized: window.isMaximized() }
  }

  toggleFullscreen(caller: CallerIdentity): { success: true; fullscreen: boolean } {
    const window = callerWindow(caller)
    const fullscreen = !window.isFullScreen()
    window.setFullScreen(fullscreen)
    return { success: true, fullscreen }
  }

  hide(caller: CallerIdentity): { success: true } {
    callerWindow(caller).hide()
    return { success: true }
  }

  show(caller: CallerIdentity): { success: true } {
    const window = callerWindow(caller)
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    return { success: true }
  }

  setHeight(params: WindowSetHeightParams, caller: CallerIdentity): { success: true } {
    const window = callerWindow(caller)
    const width = window.getSize()[0] ?? 1
    window.setSize(width, params.height)
    return { success: true }
  }

  async redirect(params: WindowUrlParams, caller: CallerIdentity): Promise<{ success: true }> {
    const window = callerWindow(caller)
    await window.loadURL(requireLocalUrl(params.url))
    return { success: true }
  }

  async showOpenDialog(params: WindowDialogParams, caller: CallerIdentity): Promise<unknown> {
    const properties = normalizeOpenDialogProperties(params.properties)
    const filters = parseDialogFilters(params.filters)
    const result = await showOpenDialogWithGuard(callerWindow(caller), {
      ...(params.title ? { title: params.title } : {}),
      ...(params.defaultPath ? { defaultPath: params.defaultPath } : {}),
      ...(filters ? { filters } : {}),
      properties
    })
    if (result.canceled) return { canceled: true }
    const fileUrls = await Promise.all(result.filePaths.map((item) => this.files.grantOpenPath(item, caller, { persist: true })))
    if (result.filePaths.length === 1) {
      return {
        canceled: false,
        filePath: result.filePaths[0],
        ...(fileUrls[0] ? { fileUrl: fileUrls[0] } : {})
      }
    }
    return {
      canceled: false,
      filePaths: result.filePaths.map((item, index) => ({
        path: item,
        ...(fileUrls[index] ? { fileUrl: fileUrls[index] } : {})
      }))
    }
  }

  async showSaveDialog(params: WindowDialogParams, caller: CallerIdentity): Promise<unknown> {
    const filters = parseDialogFilters(params.filters)
    const defaultPath = saveDefaultPath(params)
    const result = await showSaveDialogWithGuard(callerWindow(caller), {
      ...(params.title ? { title: params.title } : {}),
      ...(defaultPath ? { defaultPath } : {}),
      ...(filters ? { filters } : {})
    })
    if (result.canceled || !result.filePath) return { canceled: true }
    const fileUrl = await this.files.grantSavePath(result.filePath, caller)
    return { canceled: false, filePath: result.filePath, fileUrl }
  }

  async showSelectFolderDialog(params: WindowDialogParams, caller: CallerIdentity): Promise<unknown> {
    const result = await showOpenDialogWithGuard(callerWindow(caller), {
      ...(params.title ? { title: params.title } : {}),
      ...(params.defaultPath ? { defaultPath: params.defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled) return { canceled: true }
    const folderPath = result.filePaths[0]
    if (!folderPath) throw new ZToolsError(errorCodes.internalError, 'Folder selection dialog did not return a path')
    await this.files.grantFolder(folderPath, caller, { persist: true })
    return { canceled: false, folderPath }
  }

  async showTooltip(text: string, caller: CallerIdentity): Promise<{ success: true }> {
    const owner = callerWindow(caller)
    const point = typeof screen?.getCursorScreenPoint === 'function'
      ? screen.getCursorScreenPoint()
      : { x: 0, y: 0 }
    const display = typeof screen?.getDisplayNearestPoint === 'function'
      ? (screen.getDisplayNearestPoint(point) || (typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : undefined))
      : undefined
    const workArea = display?.workArea ?? { x: 0, y: 0, width: 1920, height: 1080 }
    const characterCount = [...text].length
    const width = Math.min(640, Math.max(96, 20 + Math.min(72, characterCount) * 8))
    const lineCount = Math.max(1, Math.ceil(characterCount / Math.max(1, Math.floor((width - 20) / 8))))
    const height = Math.min(240, 14 + lineCount * 18)
    const bounds = clampBoundsToWorkArea({
      x: point.x + 12,
      y: point.y + 18,
      width,
      height
    }, workArea)
    const generation = ++this.#tooltipGeneration
    let tooltip = this.#tooltip
    if (!tooltip || tooltip.isDestroyed()) {
      tooltip = new BrowserWindow({
        width: bounds.width,
        height: bounds.height,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        focusable: false,
        skipTaskbar: true,
        show: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true
        }
      })
      tooltip.setAlwaysOnTop(true, 'floating')
      tooltip.webContents.on('will-navigate', (event) => event.preventDefault())
      tooltip.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
      tooltip.webContents.on('will-attach-webview', (event) => event.preventDefault())
      tooltip.once('closed', () => {
        if (this.#tooltip === tooltip) {
          this.#tooltip = null
          this.#tooltipOwner = null
        }
      })
      this.#tooltip = tooltip
    }
    this.#tooltipOwner = owner.webContents.id
    tooltip.setBounds(bounds)
    await tooltip.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(tooltipHtml(text))}`)
    if (generation === this.#tooltipGeneration && !tooltip.isDestroyed()) tooltip.showInactive()
    return { success: true }
  }

  hideTooltip(caller: CallerIdentity): { success: true } {
    if (this.#tooltipOwner === caller.webContentsId) this.#hideTooltip()
    return { success: true }
  }

  #createRecordBarWindow(bounds: Electron.Rectangle): BrowserWindow {
    const recordBar = new BrowserWindow({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    recordBar.setAlwaysOnTop(true, 'screen-saver')
    if (typeof recordBar.setContentProtection === 'function') {
      recordBar.setContentProtection(true)
    }
    recordBar.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
    recordBar.webContents.on('will-attach-webview', (event) => event.preventDefault())
    recordBar.once('closed', () => {
      if (this.#recordBar === recordBar) {
        this.#recordBar = null
        this.#recordBarOwnerId = null
        this.#recordBarCallbacks = null
      }
    })
    return recordBar
  }

  async showRecordBar(
    params: { duration?: number; taskId?: string },
    caller: CallerIdentity
  ): Promise<{ success: true }> {
    const owner = callerWindow(caller)
    this.hideRecordBar()

    const point = typeof screen?.getCursorScreenPoint === 'function'
      ? screen.getCursorScreenPoint()
      : { x: 0, y: 0 }
    const display = typeof screen?.getDisplayNearestPoint === 'function'
      ? (screen.getDisplayNearestPoint(point) || (typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : undefined))
      : undefined
    const workArea = display?.workArea ?? { x: 0, y: 0, width: 1920, height: 1080 }
    const width = 320
    const height = 50
    const bounds = clampBoundsToWorkArea({
      x: workArea.x + workArea.width - width - 24,
      y: workArea.y + workArea.height - height - 36,
      width,
      height
    }, workArea)

    const recordBar = this.#createRecordBarWindow(bounds)

    recordBar.webContents.on('will-navigate', (event, url) => {
      event.preventDefault()
      if (url.startsWith('action:')) {
        const action = url.slice('action:'.length)
        this.#handleRecordBarAction(action, owner)
      }
    })

    recordBar.on('page-title-updated', (event, title) => {
      event.preventDefault()
      if (title.startsWith('action:')) {
        const action = title.slice('action:'.length)
        this.#handleRecordBarAction(action, owner)
      }
    })

    owner.once('closed', () => {
      this.hideRecordBar()
    })

    this.#recordBar = recordBar
    this.#recordBarOwnerId = owner.webContents.id

    const html = recordBarHtml(params.duration ?? 0)
    await recordBar.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    if (!recordBar.isDestroyed()) {
      recordBar.showInactive()
    }
    return { success: true }
  }

  updateRecordBar(
    params: { duration?: number; status?: string },
    caller: CallerIdentity
  ): { success: true } {
    if (this.#recordBar && !this.#recordBar.isDestroyed() && this.#recordBarOwnerId === caller.webContentsId) {
      if (params.duration !== undefined) {
        this.#recordBar.webContents
          .executeJavaScript(`typeof window.updateDuration === 'function' && window.updateDuration(${Math.floor(params.duration)})`)
          .catch(() => undefined)
      }
    }
    return { success: true }
  }

  hideRecordBar(caller?: CallerIdentity): { success: true } {
    if (this.#recordBar && !this.#recordBar.isDestroyed()) {
      if (!caller || this.#recordBarOwnerId === caller.webContentsId) {
        this.#recordBar.destroy()
        this.#recordBar = null
        this.#recordBarOwnerId = null
        this.#recordBarCallbacks = null
      }
    }
    return { success: true }
  }

  async showForRecorder(
    params: { duration?: number; paused?: boolean; countdown?: number; modeLabel?: string },
    callbacks: { onStop: () => void; onPauseToggle: () => void; onCancel: () => void; onRestore: () => void }
  ): Promise<void> {
    this.hideForRecorder()
    const point = typeof screen?.getCursorScreenPoint === 'function'
      ? screen.getCursorScreenPoint()
      : { x: 0, y: 0 }
    const display = typeof screen?.getDisplayNearestPoint === 'function'
      ? (screen.getDisplayNearestPoint(point) || (typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : undefined))
      : undefined
    const workArea = display?.workArea ?? { x: 0, y: 0, width: 1920, height: 1080 }
    const width = 360
    const height = 50
    const bounds = clampBoundsToWorkArea({
      x: workArea.x + Math.round((workArea.width - width) / 2),
      y: workArea.y + workArea.height - height - 36,
      width,
      height
    }, workArea)

    const recordBar = this.#createRecordBarWindow(bounds)

    const dispatchRecorderAction = (action: string) => {
      const cb = this.#recordBarCallbacks
      if (!cb) return
      if (action === 'stop') cb.onStop()
      else if (action === 'pause-toggle') cb.onPauseToggle()
      else if (action === 'cancel') cb.onCancel()
      else if (action === 'restore') cb.onRestore()
    }

    let lastActionAt = 0
    let lastActionName = ''
    const dedupDispatch = (action: string) => {
      const now = Date.now()
      if (action === lastActionName && now - lastActionAt < 180) return
      lastActionName = action
      lastActionAt = now
      dispatchRecorderAction(action)
    }

    recordBar.webContents.on('will-navigate', (event, url) => {
      event.preventDefault()
      if (url.startsWith('action:')) {
        dedupDispatch(url.slice('action:'.length))
      }
    })
    recordBar.on('page-title-updated', (event, title) => {
      event.preventDefault()
      if (title.startsWith('action:')) {
        dedupDispatch(title.slice('action:'.length))
      }
    })

    this.#recordBar = recordBar
    this.#recordBarOwnerId = null
    this.#recordBarCallbacks = callbacks

    const html = recordBarHtml(params.duration ?? 0, undefined, {
      paused: params.paused,
      countdown: params.countdown
    })
    await recordBar.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    if (!recordBar.isDestroyed()) {
      recordBar.showInactive()
    }
  }

  updateForRecorder(params: { duration?: number; paused?: boolean; countdown?: number }): void {
    if (this.#recordBar && !this.#recordBar.isDestroyed()) {
      this.#recordBar.webContents
        .executeJavaScript(`typeof window.updateRecorderState === 'function' && window.updateRecorderState(${JSON.stringify(params)})`)
        .catch(() => undefined)
    }
  }

  hideForRecorder(): void {
    if (this.#recordBar && !this.#recordBar.isDestroyed()) {
      this.#recordBar.destroy()
    }
    this.#recordBar = null
    this.#recordBarOwnerId = null
    this.#recordBarCallbacks = null
  }

  #handleRecordBarAction(action: string, owner: BrowserWindow): void {
    if (!owner.isDestroyed()) {
      if (owner.isMinimized()) owner.restore()
      owner.show()
      owner.focus()
      owner.webContents
        .executeJavaScript(
          `window.dispatchEvent(new CustomEvent('ztools-record-bar:action', { detail: { action: ${JSON.stringify(action)} } }))`
        )
        .catch(() => undefined)
    }
    if (action === 'stop' || action === 'cancel') {
      this.hideRecordBar()
    }
  }

  /** 插件停用或替换前，销毁独立宿主窗口并作废在途交接。 */
  closePlugin(pluginId: string): void {
    const key = `plugin:${pluginId.trim().toLowerCase()}`
    this.#popoutGenerations.set(key, (this.#popoutGenerations.get(key) ?? 0) + 1)
    const window = this.#popoutWindows.get(key)
    this.#popoutWindows.delete(key)
    if (!window) return
    this.#dropHandoff(window.webContents.id)
    if (!window.isDestroyed()) window.destroy()
  }

  /**
   * 同步更新所有已打开独立弹出窗口（popout）的标题栏覆盖层符号色与窗口底色，
   * 并缓存最新亮暗模式、主题色与主题方案供后续新弹出的独立窗口继承。
   */
  updateTheme(
    theme: { isDark?: boolean; accent?: unknown; scheme?: unknown },
    platform: NodeJS.Platform = process.platform
  ): void {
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
    for (const [key, popout] of this.#popoutWindows.entries()) {
      if (popout.isDestroyed()) {
        this.#popoutWindows.delete(key)
        continue
      }
      updateWindowTheme(popout, this.#isDark, this.#accent, POPOUT_TITLE_BAR_HEIGHT, platform, this.#scheme)
    }
  }

  /**
   * 语言热切换时同步刷新已打开的悬浮录屏条（原地更新文案，保留录制计时）与独立弹出窗口的语言标记。
   */
  refreshLocale(locale: SupportedLocale): void {
    const resolvedLocale = locale ?? getResolvedLocale()
    if (this.#recordBar && !this.#recordBar.isDestroyed()) {
      const texts = JSON.stringify({
        locale: resolvedLocale,
        title: t('recordBar.title', undefined, resolvedLocale),
        dragHandle: t('recordBar.dragHandle', undefined, resolvedLocale),
        stopTooltip: t('recordBar.stopTooltip', undefined, resolvedLocale),
        stopButton: t('recordBar.stopButton', undefined, resolvedLocale),
        restoreTooltip: t('recordBar.restoreTooltip', undefined, resolvedLocale),
        cancelTooltip: t('recordBar.cancelTooltip', undefined, resolvedLocale)
      })
      const script = `(()=>{const data=${texts};if(document&&document.documentElement){document.documentElement.lang=data.locale;}document.title=data.title;const drag=document.querySelector('.drag-handle');if(drag)drag.title=data.dragHandle;const stopBtn=document.getElementById('btn-stop');if(stopBtn)stopBtn.title=data.stopTooltip;const stopText=document.getElementById('btn-stop-text')||document.querySelector('#btn-stop span:last-child');if(stopText)stopText.textContent=data.stopButton;const restoreBtn=document.getElementById('btn-restore');if(restoreBtn)restoreBtn.title=data.restoreTooltip;const cancelBtn=document.getElementById('btn-cancel');if(cancelBtn)cancelBtn.title=data.cancelTooltip;})()`
      if (typeof this.#recordBar.webContents?.executeJavaScript === 'function') {
        void Promise.resolve(this.#recordBar.webContents.executeJavaScript(script)).catch((error: unknown) => {
          if (!this.#recordBar || this.#recordBar.isDestroyed()) return
          console.warn('刷新录屏悬浮条语言失败:', error)
        })
      }
    }
    const serializedLocale = JSON.stringify(resolvedLocale)
    const popoutScript = `(()=>{window.__ztoolsLocale=${serializedLocale};if(document&&document.documentElement){document.documentElement.lang=${serializedLocale};}})()`
    for (const [key, popout] of this.#popoutWindows.entries()) {
      if (popout.isDestroyed()) {
        this.#popoutWindows.delete(key)
        continue
      }
      if (typeof popout.webContents?.executeJavaScript === 'function') {
        void Promise.resolve(popout.webContents.executeJavaScript(popoutScript)).catch((error: unknown) => {
          if (popout.isDestroyed()) return
          console.warn(`刷新独立弹出窗口语言失败: key=${key}`, error)
        })
      }
    }
  }

  stop(): void {
    this.#removeRegistryListener?.()
    this.#hideTooltip()
    this.hideRecordBar()
    this.#tooltip?.destroy()
    this.#tooltip = null
    this.#tooltipOwner = null
    for (const popout of this.#popoutWindows.values()) {
      try {
        if (!popout.isDestroyed()) popout.destroy()
      } catch {
        // Ignore destruction errors on shutdown
      }
    }
    this.#popoutWindows.clear()
    for (const webContentsId of [...this.#popoutHandoffs.keys()]) this.#dropHandoff(webContentsId)
    this.#popoutGenerations.clear()
  }

  setSize(params: WindowSetSizeParams, caller: CallerIdentity): { success: true } {
    callerWindow(caller).setSize(params.width, params.height, params.animate)
    return { success: true }
  }

  getBounds(caller: CallerIdentity): { success: true; x: number; y: number; width: number; height: number } {
    return { success: true, ...callerWindow(caller).getBounds() }
  }

  setOpacity(params: WindowSetOpacityParams, caller: CallerIdentity): { success: true } {
    callerWindow(caller).setOpacity(params.opacity)
    return { success: true }
  }

  setAlwaysOnTop(params: WindowSetAlwaysOnTopParams, caller: CallerIdentity): { success: true } {
    callerWindow(caller).setAlwaysOnTop(params.alwaysOnTop)
    return { success: true }
  }

  toggleDevTools(caller: CallerIdentity, isPackaged: boolean = app?.isPackaged === true): { success: true } {
    if (isPackaged) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Opening DevTools is not allowed in packaged builds')
    }
    const contents = callerWindow(caller).webContents
    if (contents.isDevToolsOpened()) contents.closeDevTools()
    else contents.openDevTools({ mode: 'detach' })
    return { success: true }
  }

  async handleCloseConfirm(
    params: WindowCloseConfirmParams,
    caller: CallerIdentity,
    disableFutureConfirmation: () => Promise<void>
  ): Promise<WindowCloseConfirmParams & { success: true }> {
    const window = callerWindow(caller)
    if (params.doNotAskAgain) await disableFutureConfirmation()
    if (params.action === 'exit') setImmediate(() => app.quit())
    else if (params.action === 'minimize') setImmediate(() => !window.isDestroyed() && window.hide())
    return { success: true, ...params }
  }

  #hideTooltip(): void {
    this.#tooltipGeneration += 1
    if (this.#tooltip && !this.#tooltip.isDestroyed()) this.#tooltip.hide()
    this.#tooltipOwner = null
  }
}
