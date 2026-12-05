import { BrowserWindow, screen, type DesktopCapturerSource, type Display } from 'electron'
import { t, type SupportedLocale } from '../i18n/index.js'
import type { ScreenRectangle } from '../services/screen-service.js'
import type { HostSystemCommands } from '../services/host-plugins/shared-utils.js'

export interface DesktopWindowCandidate {
  id: string
  hwnd: number
  name: string
  bounds: ScreenRectangle
  thumbnailDataUrl?: string
  appIconDataUrl?: string
}

export interface WindowPickerPort {
  pickWindow(
    sources: DesktopCapturerSource[],
    signal?: AbortSignal
  ): Promise<DesktopWindowCandidate | undefined>
  stop(): Promise<void>
}

interface RawWin32Window {
  hwnd: number
  title: string
  left: number
  top: number
  right: number
  bottom: number
}

const WIN32_ENUM_WINDOWS_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class ZToolsWinEnum {
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")]
  private static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")]
  private static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")]
  private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("dwmapi.dll")]
  private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
  [DllImport("dwmapi.dll")]
  private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

  private const int GWL_EXSTYLE = -20;
  private const int WS_EX_TOOLWINDOW = 0x00000080;
  private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
  private const int DWMWA_CLOAKED = 14;

  public class WinInfo {
    public long hwnd;
    public string title;
    public int left;
    public int top;
    public int right;
    public int bottom;
  }

  public static List<WinInfo> Collect(uint excludePid) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    var list = new List<WinInfo>();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
      int exStyle = GetWindowLong(hWnd, GWL_EXSTYLE);
      if ((exStyle & WS_EX_TOOLWINDOW) != 0) return true;
      uint pid = 0;
      GetWindowThreadProcessId(hWnd, out pid);
      if (excludePid != 0 && pid == excludePid) return true;
      int cloaked = 0;
      if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int))) == 0 && cloaked != 0) {
        return true;
      }
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      string title = sb.ToString().Trim();
      if (string.IsNullOrEmpty(title)) return true;
      RECT rect;
      if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT))) != 0) {
        if (!GetWindowRect(hWnd, out rect)) return true;
      }
      if (rect.Right - rect.Left < 40 || rect.Bottom - rect.Top < 40) return true;
      list.Add(new WinInfo {
        hwnd = hWnd.ToInt64(),
        title = title,
        left = rect.Left,
        top = rect.Top,
        right = rect.Right,
        bottom = rect.Bottom
      });
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$res = [ZToolsWinEnum]::Collect([uint32]$env:ZTOOLS_EXCLUDE_PID)
if ($res.Count -eq 0) { '[]' } else { $res | ConvertTo-Json -Compress }
`

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 构造透明全屏选窗高亮遮罩 HTML（60fps 纯前端 Z-order 命中，零 IPC 延迟） */
export function buildWindowPickerOverlayHtml(params: {
  displayBounds: ScreenRectangle
  candidates: Array<{ index: number; name: string; x: number; y: number; width: number; height: number }>
  locale?: SupportedLocale
}): string {
  const hintText = escapeHtml(t('windowPicker.hint', undefined, params.locale))
  const emptyHintText = escapeHtml(t('windowPicker.emptyHint', undefined, params.locale))
  const candidatesJson = JSON.stringify(params.candidates)
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>ZTools Window Picker</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    cursor: crosshair;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  #dim {
    position: fixed; inset: 0;
    background: rgba(12, 15, 22, 0.34);
    pointer-events: none;
    transition: clip-path 0.05s linear;
  }
  #highlight {
    position: fixed;
    display: none;
    pointer-events: none;
    border: 2.5px solid #ff6b4a;
    border-radius: 6px;
    box-shadow: 0 0 0 1px rgba(0,0,0,0.45), 0 0 24px rgba(255, 107, 74, 0.45), inset 0 0 0 1px rgba(255,255,255,0.22);
    transition: left 0.04s linear, top 0.04s linear, width 0.04s linear, height 0.04s linear;
  }
  #badge {
    position: fixed;
    display: none;
    pointer-events: none;
    max-width: 460px;
    padding: 6px 12px;
    border-radius: 8px;
    background: rgba(18, 22, 30, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.16);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    color: #fff;
    font-size: 12px;
    line-height: 1.4;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  #badge .dim-size {
    color: rgba(255, 255, 255, 0.62);
    margin-left: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  #banner {
    position: fixed;
    top: 18px;
    left: 50%;
    transform: translateX(-50%);
    pointer-events: none;
    padding: 8px 16px;
    border-radius: 999px;
    background: rgba(18, 22, 30, 0.92);
    border: 1px solid rgba(255, 255, 255, 0.16);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
    color: #f3f4f6;
    font-size: 13px;
    font-weight: 500;
    letter-spacing: 0.2px;
  }
</style>
</head>
<body>
<div id="dim"></div>
<div id="highlight"></div>
<div id="badge"></div>
<div id="banner">${params.candidates.length > 0 ? hintText : emptyHintText}</div>
<script>
(() => {
  const ITEMS = ${candidatesJson};
  const dimEl = document.getElementById('dim');
  const hlEl = document.getElementById('highlight');
  const badgeEl = document.getElementById('badge');
  let active = null;

  function sendAction(action) {
    document.title = 'action:' + action;
    try { location.href = 'action:' + action; } catch (e) {}
  }

  function updateHover(mx, my) {
    const hit = ITEMS.find(item =>
      mx >= item.x && mx <= item.x + item.width &&
      my >= item.y && my <= item.y + item.height
    ) || null;
    if (hit === active) return;
    active = hit;
    if (!hit) {
      hlEl.style.display = 'none';
      badgeEl.style.display = 'none';
      dimEl.style.clipPath = 'none';
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const x1 = Math.max(0, Math.min(vw, hit.x));
    const y1 = Math.max(0, Math.min(vh, hit.y));
    const x2 = Math.max(0, Math.min(vw, hit.x + hit.width));
    const y2 = Math.max(0, Math.min(vh, hit.y + hit.height));

    // Cut out the hovered window rectangle from the dim backdrop using evenodd polygon
    dimEl.style.clipPath = \`polygon(evenodd, 0 0, \${vw}px 0, \${vw}px \${vh}px, 0 \${vh}px, 0 0, \${x1}px \${y1}px, \${x2}px \${y1}px, \${x2}px \${y2}px, \${x1}px \${y2}px, \${x1}px \${y1}px)\`;

    hlEl.style.display = 'block';
    hlEl.style.left = x1 + 'px';
    hlEl.style.top = y1 + 'px';
    hlEl.style.width = Math.max(2, x2 - x1) + 'px';
    hlEl.style.height = Math.max(2, y2 - y1) + 'px';

    badgeEl.style.display = 'block';
    badgeEl.textContent = '';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = hit.name;
    const sizeSpan = document.createElement('span');
    sizeSpan.className = 'dim-size';
    sizeSpan.textContent = Math.round(hit.width) + 'x' + Math.round(hit.height);
    badgeEl.appendChild(titleSpan);
    badgeEl.appendChild(sizeSpan);

    const bx = Math.max(12, Math.min(vw - 320, x1 + 8));
    const by = y1 >= 44 ? (y1 - 38) : Math.min(vh - 44, y1 + 10);
    badgeEl.style.left = bx + 'px';
    badgeEl.style.top = by + 'px';
  }

  window.addEventListener('mousemove', (e) => {
    updateHover(e.clientX, e.clientY);
  });

  window.addEventListener('mousedown', (e) => {
    if (e.button === 2) {
      e.preventDefault();
      sendAction('cancel');
      return;
    }
    if (e.button === 0) {
      updateHover(e.clientX, e.clientY);
      if (active) {
        sendAction('pick:' + active.index);
      }
    }
  });

  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    sendAction('cancel');
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      sendAction('cancel');
    }
  });
})();
</script>
</body>
</html>`
}

export function matchWin32WindowsToSources(
  rawWindows: RawWin32Window[],
  sources: DesktopCapturerSource[],
  toDipRect: (physical: ScreenRectangle) => ScreenRectangle
): DesktopWindowCandidate[] {
  const byHwnd = new Map<number, DesktopCapturerSource>()
  const byTitle = new Map<string, DesktopCapturerSource>()

  for (const src of sources) {
    if (!src.id.startsWith('window:')) continue
    const match = /^window:(\d+):/.exec(src.id)
    if (match) {
      byHwnd.set(Number(match[1]), src)
    }
    const cleanTitle = (src.name || '').trim().toLowerCase()
    if (cleanTitle && !byTitle.has(cleanTitle)) {
      byTitle.set(cleanTitle, src)
    }
  }

  const out: DesktopWindowCandidate[] = []
  const seenIds = new Set<string>()

  for (const win of rawWindows) {
    const src = byHwnd.get(win.hwnd) ?? byTitle.get(win.title.trim().toLowerCase())
    if (!src || seenIds.has(src.id)) continue
    seenIds.add(src.id)
    const physical: ScreenRectangle = {
      x: win.left,
      y: win.top,
      width: Math.max(1, win.right - win.left),
      height: Math.max(1, win.bottom - win.top)
    }
    const bounds = toDipRect(physical)
    if (bounds.width < 20 || bounds.height < 20) continue
    const thumbUrl = src.thumbnail && !src.thumbnail.isEmpty() ? src.thumbnail.toDataURL() : undefined
    const iconUrl = src.appIcon && !src.appIcon.isEmpty() ? src.appIcon.toDataURL() : undefined
    out.push({
      id: src.id,
      hwnd: win.hwnd,
      name: src.name || win.title,
      bounds,
      ...(thumbUrl ? { thumbnailDataUrl: thumbUrl } : {}),
      ...(iconUrl ? { appIconDataUrl: iconUrl } : {})
    })
  }
  return out
}

export interface DesktopWindowPickerDeps {
  runCommand: HostSystemCommands['runCommand']
  getAllDisplays?: () => Display[]
  toDipRect?: (physical: ScreenRectangle) => ScreenRectangle
  platform?: NodeJS.Platform
}

export class DesktopWindowPicker implements WindowPickerPort {
  readonly #runCommand: HostSystemCommands['runCommand']
  readonly #getAllDisplays: () => Display[]
  readonly #toDipRect: (physical: ScreenRectangle) => ScreenRectangle
  readonly #platform: NodeJS.Platform
  #activeOverlays: BrowserWindow[] = []
  #cancelCurrent: (() => void) | null = null

  constructor(deps: DesktopWindowPickerDeps) {
    this.#runCommand = deps.runCommand
    this.#getAllDisplays = deps.getAllDisplays ?? (() => screen.getAllDisplays())
    this.#toDipRect =
      deps.toDipRect ??
      ((physical) => {
        if (typeof screen?.screenToDipRect === 'function') {
          return screen.screenToDipRect(null, physical)
        }
        return physical
      })
    this.#platform = deps.platform ?? process.platform
  }

  async #enumerateWin32Windows(signal?: AbortSignal): Promise<RawWin32Window[]> {
    if (this.#platform !== 'win32') return []
    const prevEnv = process.env.ZTOOLS_EXCLUDE_PID
    process.env.ZTOOLS_EXCLUDE_PID = String(process.pid)
    try {
      const encoded = Buffer.from(WIN32_ENUM_WINDOWS_SCRIPT, 'utf16le').toString('base64')
      const res = await this.#runCommand(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        6_000,
        signal
      )
      if (res.exitCode !== 0 || !res.stdout.trim()) return []
      const parsed = JSON.parse(res.stdout.trim()) as RawWin32Window | RawWin32Window[]
      return Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      return []
    } finally {
      if (prevEnv === undefined) delete process.env.ZTOOLS_EXCLUDE_PID
      else process.env.ZTOOLS_EXCLUDE_PID = prevEnv
    }
  }

  #destroyOverlays(): void {
    const list = this.#activeOverlays
    this.#activeOverlays = []
    for (const win of list) {
      if (!win.isDestroyed()) win.destroy()
    }
  }

  async pickWindow(
    sources: DesktopCapturerSource[],
    signal?: AbortSignal
  ): Promise<DesktopWindowCandidate | undefined> {
    if (this.#cancelCurrent) {
      this.#cancelCurrent()
    }
    const rawWindows = await this.#enumerateWin32Windows(signal)
    if (signal?.aborted) return undefined
    const candidates = matchWin32WindowsToSources(rawWindows, sources, this.#toDipRect)
    const displays = this.#getAllDisplays()
    if (displays.length === 0) return undefined

    return new Promise<DesktopWindowCandidate | undefined>((resolve) => {
      let settled = false
      const finish = (result: DesktopWindowCandidate | undefined) => {
        if (settled) return
        settled = true
        this.#cancelCurrent = null
        signal?.removeEventListener('abort', onAbort)
        this.#destroyOverlays()
        resolve(result)
      }
      const onAbort = () => finish(undefined)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#cancelCurrent = () => finish(undefined)

      const handleAction = (action: string) => {
        if (action === 'cancel') {
          finish(undefined)
          return
        }
        if (action.startsWith('pick:')) {
          const idx = Number(action.slice('pick:'.length))
          if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length) {
            finish(candidates[idx])
          } else {
            finish(undefined)
          }
        }
      }

      for (const display of displays) {
        const db = display.bounds
        const localCandidates = candidates
          .map((c, index) => ({
            index,
            name: c.name,
            x: c.bounds.x - db.x,
            y: c.bounds.y - db.y,
            width: c.bounds.width,
            height: c.bounds.height
          }))
          .filter(
            (c) =>
              c.x + c.width > 0 &&
              c.y + c.height > 0 &&
              c.x < db.width &&
              c.y < db.height
          )

        const overlay = new BrowserWindow({
          x: db.x,
          y: db.y,
          width: db.width,
          height: db.height,
          frame: false,
          transparent: true,
          resizable: false,
          movable: false,
          skipTaskbar: true,
          alwaysOnTop: true,
          hasShadow: false,
          show: false,
          title: 'ZTools Window Picker',
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
          }
        })
        overlay.setAlwaysOnTop(true, 'screen-saver')
        overlay.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
        overlay.webContents.on('will-attach-webview', (ev) => ev.preventDefault())
        overlay.webContents.on('will-navigate', (ev, url) => {
          ev.preventDefault()
          if (url.startsWith('action:')) handleAction(url.slice('action:'.length))
        })
        overlay.on('page-title-updated', (ev, title) => {
          ev.preventDefault()
          if (title.startsWith('action:')) handleAction(title.slice('action:'.length))
        })
        overlay.once('closed', () => {
          if (!settled && this.#activeOverlays.every((w) => w.isDestroyed())) {
            finish(undefined)
          }
        })
        this.#activeOverlays.push(overlay)

        const html = buildWindowPickerOverlayHtml({
          displayBounds: db,
          candidates: localCandidates
        })
        void overlay
          .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
          .then(() => {
            if (!settled && !overlay.isDestroyed()) {
              overlay.show()
              overlay.focus()
            }
          })
          .catch(() => undefined)
      }
    })
  }

  async stop(): Promise<void> {
    if (this.#cancelCurrent) {
      this.#cancelCurrent()
    }
    this.#destroyOverlays()
  }
}
