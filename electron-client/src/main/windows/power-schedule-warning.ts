import type { PowerScheduleWarningChoice } from '../services/power-schedule-service.js'

const ACTION_URL_PREFIX = 'ztools-power-warning://action/'
const ALLOWED_CHOICES = new Set<PowerScheduleWarningChoice>(['proceed', 'postpone', 'cancel'])

export interface PowerScheduleWarningDialogContent {
  readonly title: string
  readonly actionLabel: string
  readonly formattedTime: string
  /** 含 `{seconds}`、`{time}`、`{action}` 占位符的正文模板 */
  readonly bodyTemplate: string
  readonly btnProceed: string
  readonly btnPostpone: string
  readonly btnCancel: string
  readonly executeAtMs: number
  readonly totalSeconds: number
  readonly locale: string
}

interface WarningBrowserWindowLike {
  setMenu: (menu: null) => void
  setAlwaysOnTop: (flag: boolean, level?: string) => void
  loadURL: (url: string) => Promise<void>
  show: () => void
  focus: () => void
  isDestroyed: () => boolean
  destroy: () => void
  once: (event: string, listener: (...args: unknown[]) => void) => void
  webContents: {
    setWindowOpenHandler: (handler: () => { action: 'deny' }) => void
    on: (event: string, listener: (event: { preventDefault: () => void }, url: string) => void) => void
  }
}

export type WarningBrowserWindowConstructor = new (options: {
  useContentSize?: boolean
  width: number
  height: number
  title: string
  show: boolean
  resizable: boolean
  minimizable: boolean
  maximizable: boolean
  fullscreenable: boolean
  alwaysOnTop: boolean
  autoHideMenuBar: boolean
  backgroundColor: string
  webPreferences: {
    nodeIntegration: boolean
    contextIsolation: boolean
    sandbox: boolean
    webSecurity: boolean
  }
}) => WarningBrowserWindowLike

function escapeHtml(value: string): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

export function formatPowerScheduleCountdownSeconds(executeAtMs: number, nowMs = Date.now()): number {
  if (!Number.isFinite(executeAtMs) || !Number.isFinite(nowMs)) return 0
  return Math.max(0, Math.ceil((executeAtMs - nowMs) / 1000))
}

export function parsePowerScheduleWarningActionUrl(url: string): PowerScheduleWarningChoice | null {
  if (typeof url !== 'string' || !url.startsWith(ACTION_URL_PREFIX)) return null
  const raw = url.slice(ACTION_URL_PREFIX.length).split(/[?#]/, 1)[0]
  if (raw && ALLOWED_CHOICES.has(raw as PowerScheduleWarningChoice)) {
    return raw as PowerScheduleWarningChoice
  }
  return null
}

/**
 * 构建自包含的定时电源 60s 实时倒计时确认弹窗 HTML（零外部依赖、零 IPC、支持深浅色自适应）。
 */
export function buildPowerScheduleWarningHtml(content: PowerScheduleWarningDialogContent): string {
  const initialSeconds = formatPowerScheduleCountdownSeconds(content.executeAtMs)
  const safeTotal = Math.max(1, Math.round(content.totalSeconds || 60))
  const initialRatio = Math.max(0, Math.min(1, initialSeconds / safeTotal))
  const resolvedTemplate = content.bodyTemplate
    .replaceAll('{time}', content.formattedTime)
    .replaceAll('{action}', content.actionLabel)
  const [bodyPrefix = '', bodySuffix = ''] = resolvedTemplate.split('{seconds}')
  const hasInlineCountdown = resolvedTemplate.includes('{seconds}')

  const config = {
    executeAtMs: content.executeAtMs,
    totalSeconds: safeTotal,
    actionPrefix: ACTION_URL_PREFIX
  }

  return `<!DOCTYPE html>
<html lang="${escapeHtml(content.locale || 'zh-CN')}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(content.title)}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #ffffff;
    --surface: #f5f6f8;
    --border: rgba(15, 23, 42, 0.10);
    --text: #0f172a;
    --text-muted: #475569;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --accent-text: #ffffff;
    --warn-bg: rgba(245, 158, 11, 0.14);
    --warn-fg: #d97706;
    --danger-bg: rgba(239, 68, 68, 0.12);
    --danger-fg: #dc2626;
    --btn-bg: #f1f5f9;
    --btn-hover: #e2e8f0;
    --btn-border: rgba(15, 23, 42, 0.12);
    --track: rgba(15, 23, 42, 0.08);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #1e2024;
      --surface: #26292e;
      --border: rgba(255, 255, 255, 0.10);
      --text: #f1f5f9;
      --text-muted: #a1a9b8;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --accent-text: #ffffff;
      --warn-bg: rgba(245, 158, 11, 0.20);
      --warn-fg: #fbbf24;
      --danger-bg: rgba(239, 68, 68, 0.22);
      --danger-fg: #f87171;
      --btn-bg: #2d3138;
      --btn-hover: #383d46;
      --btn-border: rgba(255, 255, 255, 0.12);
      --track: rgba(255, 255, 255, 0.10);
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif;
    background: var(--bg);
    color: var(--text);
    user-select: none;
    -webkit-font-smoothing: antialiased;
  }
  .root {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    height: 100%;
    padding: 20px 22px 16px;
  }
  .main {
    display: flex;
    align-items: flex-start;
    gap: 14px;
  }
  .icon-wrap {
    flex: 0 0 40px;
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: var(--warn-bg);
    color: var(--warn-fg);
    display: flex;
    align-items: center;
    justify-content: center;
    transition: background-color 0.2s ease, color 0.2s ease;
  }
  .icon-wrap.urgent {
    background: var(--danger-bg);
    color: var(--danger-fg);
  }
  .content {
    flex: 1;
    min-width: 0;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 6px;
  }
  .title {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    line-height: 1.3;
    letter-spacing: -0.01em;
  }
  .countdown-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 44px;
    padding: 1px 8px;
    margin: 0 3px;
    border-radius: 999px;
    background: var(--warn-bg);
    color: var(--warn-fg);
    font-size: 13px;
    font-weight: 700;
    line-height: 1.45;
    vertical-align: baseline;
    font-variant-numeric: tabular-nums;
    transition: background-color 0.2s ease, color 0.2s ease;
  }
  .countdown-pill.urgent {
    background: var(--danger-bg);
    color: var(--danger-fg);
  }
  .body {
    margin: 0;
    font-size: 13.5px;
    line-height: 1.75;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }
  .progress-track {
    width: 100%;
    height: 4px;
    border-radius: 999px;
    background: var(--track);
    overflow: hidden;
    margin-top: 14px;
  }
  .progress-fill {
    width: ${(initialRatio * 100).toFixed(2)}%;
    height: 100%;
    border-radius: 999px;
    background: var(--warn-fg);
    transition: width 0.2s linear, background-color 0.2s ease;
  }
  .progress-fill.urgent {
    background: var(--danger-fg);
  }
  .footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 16px;
    padding-top: 14px;
    border-top: 1px solid var(--border);
  }
  button {
    appearance: none;
    height: 32px;
    padding: 0 14px;
    border-radius: 8px;
    border: 1px solid var(--btn-border);
    background: var(--btn-bg);
    color: var(--text);
    font: inherit;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.05s ease;
  }
  button:hover {
    background: var(--btn-hover);
  }
  button:active {
    transform: translateY(0.5px);
  }
  button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  button.primary {
    border-color: transparent;
    background: var(--accent);
    color: var(--accent-text);
  }
  button.primary:hover {
    background: var(--accent-hover);
  }
</style>
</head>
<body>
  <div class="root">
    <div>
      <div class="main">
        <div id="iconWrap" class="icon-wrap${initialSeconds <= 10 ? ' urgent' : ''}" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 9v4"></path>
            <path d="M12 17h.01"></path>
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
          </svg>
        </div>
        <div class="content">
          <div class="header">
            <h1 class="title">${escapeHtml(content.title)}</h1>
          </div>
          <p id="bodyText" class="body">${
            hasInlineCountdown
              ? `${escapeHtml(bodyPrefix)}<span id="countdownPill" class="countdown-pill${initialSeconds <= 10 ? ' urgent' : ''}" aria-live="polite">${initialSeconds}s</span>${escapeHtml(bodySuffix)}`
              : `${escapeHtml(resolvedTemplate)} <span id="countdownPill" class="countdown-pill${initialSeconds <= 10 ? ' urgent' : ''}" aria-live="polite">${initialSeconds}s</span>`
          }</p>
        </div>
      </div>
      <div class="progress-track" aria-hidden="true">
        <div id="progressFill" class="progress-fill${initialSeconds <= 10 ? ' urgent' : ''}"></div>
      </div>
    </div>
    <div class="footer">
      <button id="btnCancel" type="button">${escapeHtml(content.btnCancel)}</button>
      <button id="btnPostpone" type="button">${escapeHtml(content.btnPostpone)}</button>
      <button id="btnProceed" type="button" class="primary">${escapeHtml(content.btnProceed)}</button>
    </div>
  </div>
  <script>
    (function () {
      const cfg = ${safeJsonForScript(config)};
      const pill = document.getElementById('countdownPill');
      const fill = document.getElementById('progressFill');
      const iconWrap = document.getElementById('iconWrap');
      let finished = false;
      let timer = null;

      function sendChoice(choice) {
        if (finished) return;
        finished = true;
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        window.location.href = cfg.actionPrefix + choice;
      }

      function render() {
        const remaining = Math.max(0, Math.ceil((cfg.executeAtMs - Date.now()) / 1000));
        const ratio = Math.max(0, Math.min(1, remaining / cfg.totalSeconds));
        const urgent = remaining <= 10;
        if (pill) {
          pill.textContent = remaining + 's';
          pill.classList.toggle('urgent', urgent);
        }
        if (fill) {
          fill.style.width = (ratio * 100).toFixed(2) + '%';
          fill.classList.toggle('urgent', urgent);
        }
        if (iconWrap) {
          iconWrap.classList.toggle('urgent', urgent);
        }
        if (remaining <= 0) {
          sendChoice('proceed');
        }
      }

      document.getElementById('btnProceed')?.addEventListener('click', () => sendChoice('proceed'));
      document.getElementById('btnPostpone')?.addEventListener('click', () => sendChoice('postpone'));
      document.getElementById('btnCancel')?.addEventListener('click', () => sendChoice('cancel'));

      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          sendChoice('cancel');
        } else if (event.key === 'Enter' && document.activeElement?.tagName !== 'BUTTON') {
          event.preventDefault();
          sendChoice('proceed');
        }
      });

      document.getElementById('btnProceed')?.focus();
      render();
      timer = setInterval(render, 200);
    })();
  </script>
</body>
</html>`
}

/**
 * 弹出置顶的实时倒计时确认窗；支持外部 AbortSignal 自动关窗（取消/替换/退出时绝不遗留孤儿弹窗）。
 */
export async function showPowerScheduleWarningDialog(params: {
  BrowserWindowCtor: WarningBrowserWindowConstructor
  content: PowerScheduleWarningDialogContent
  signal?: AbortSignal
}): Promise<PowerScheduleWarningChoice> {
  const { BrowserWindowCtor, content, signal } = params
  if (signal?.aborted) return 'proceed'

  const win = new BrowserWindowCtor({
    useContentSize: true,
    width: 448,
    height: 164,
    title: content.title,
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true
    }
  })

  win.setMenu(null)
  win.setAlwaysOnTop(true, 'screen-saver')
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  const html = buildPowerScheduleWarningHtml(content)
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`

  return await new Promise<PowerScheduleWarningChoice>((resolve, reject) => {
    let settled = false
    let safetyTimer: ReturnType<typeof setTimeout> | undefined

    const cleanup = () => {
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer)
        safetyTimer = undefined
      }
      signal?.removeEventListener('abort', onAbort)
      if (!win.isDestroyed()) {
        win.destroy()
      }
    }

    const settle = (choice: PowerScheduleWarningChoice) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(choice)
    }

    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const onAbort = () => {
      settle('proceed')
    }

    signal?.addEventListener('abort', onAbort, { once: true })

    win.webContents.on('will-navigate', (event, url) => {
      event.preventDefault()
      const choice = parsePowerScheduleWarningActionUrl(url)
      if (choice) settle(choice)
    })

    win.once('ready-to-show', () => {
      if (settled || win.isDestroyed()) return
      win.show()
      win.focus()
    })

    // 用户直接点右上角 × 或按 Alt+F4 关闭弹窗时按取消处理，避免误触发关机
    win.once('closed', () => {
      if (settled) return
      settled = true
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer)
        safetyTimer = undefined
      }
      signal?.removeEventListener('abort', onAbort)
      resolve('cancel')
    })

    const remainingMs = Math.max(0, content.executeAtMs - Date.now())
    safetyTimer = setTimeout(() => {
      settle('proceed')
    }, remainingMs + 1000)
    safetyTimer.unref?.()

    void win.loadURL(dataUrl).then(() => {
      if (!settled && !win.isDestroyed()) {
        win.show()
        win.focus()
      }
    }).catch(fail)
  })
}
