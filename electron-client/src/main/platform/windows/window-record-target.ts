import { screen } from 'electron'
import type { ScreenRectangle } from '../../services/screen-service.js'
import type { RecordDisplayRegion, RecordPixelRect } from '../screen-record-overlay-types.js'
import { resolveExistingWinHelperPath } from './win-helper-path.js'
import { runWinPowerShellStdin, runWinProcessStdin } from './win-powershell.js'

/**
 * 窗口录制目标准备工具（Windows）：
 * - 从 Electron desktopCapturer 的 window:<hwnd>:<idx> 源 ID 解析合法 HWND；
 * - 优先调用原生侧车 ztools-win-helper.exe window-target（毫秒级 Win32 API，无 PowerShell / Add-Type 编译开销），
 *   仅在原生侧车尚未构建或调用异常时平滑回退至 Windows PowerShell；
 * - 将目标窗口激活到前台（仅在窗口最小化时执行 SW_RESTORE，绝不破坏已最大化窗口）；
 * - 经 Per-Monitor V2 DPI 感知的 DWMWA_EXTENDED_FRAME_BOUNDS 读取可视外框并换算为 Electron 逻辑 DIP，
 *   匹配最大相交显示器并安全裁切，供录制遮罩绘制紧贴目标窗口的常驻边框与定位悬浮控制条。
 */

export interface WindowTargetDisplayLike {
  readonly id: number
  readonly bounds: ScreenRectangle
  readonly scaleFactor: number
}

interface Win32WindowMeasurePayload {
  readonly alive?: boolean
  readonly activated?: boolean
  readonly iconic?: boolean
  readonly left?: number
  readonly top?: number
  readonly right?: number
  readonly bottom?: number
}

export interface PrepareWin32WindowRecordTargetDeps {
  readonly platform?: NodeJS.Platform
  readonly resolveWinHelperPath?: () => string | undefined
  readonly runWinHelper?: (
    executable: string,
    hwnd: number,
    activate: boolean,
    signal: AbortSignal
  ) => Promise<string>
  readonly runPowerShell?: (script: string, signal: AbortSignal) => Promise<string>
  readonly getAllDisplays?: () => readonly WindowTargetDisplayLike[]
  readonly getPrimaryDisplay?: () => WindowTargetDisplayLike | undefined
  readonly toDipRect?: (physical: ScreenRectangle) => ScreenRectangle
}

export interface VerifyWin32WindowSourceAliveDeps {
  readonly platform?: NodeJS.Platform
  readonly resolveWinHelperPath?: () => string | undefined
  readonly runWinHelper?: (
    executable: string,
    hwnd: number,
    activate: boolean,
    signal: AbortSignal
  ) => Promise<string>
}

const DEFAULT_PREPARE_TIMEOUT_MS = 4_000
const DEFAULT_HELPER_TIMEOUT_MS = 2_500
const MAX_HELPER_BUFFER_BYTES = 64 * 1024

/**
 * 调用原生侧车 ztools-win-helper.exe window-target 执行毫秒级窗口验活/置前/边界测算。
 */
export async function runWinHelperWindowTarget(
  executable: string,
  hwnd: number,
  activate: boolean,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_HELPER_TIMEOUT_MS
): Promise<string> {
  const safeHwnd = Math.trunc(hwnd)
  if (!Number.isSafeInteger(safeHwnd) || safeHwnd <= 0) {
    throw new Error('Invalid Win32 HWND for window record target')
  }
  return runWinProcessStdin(
    executable,
    ['window-target'],
    JSON.stringify({ hwnd: safeHwnd, activate }),
    signal,
    {
      timeoutMs,
      maxBufferBytes: MAX_HELPER_BUFFER_BYTES,
      label: 'ztools-win-helper window-target',
      unrefTimer: true
    }
  )
}

/**
 * 解析 Electron desktopCapturer 的窗口 sourceId（格式：window:<hwnd>:<idx>），返回正整数 HWND。
 */
export function parseWin32WindowSourceHwnd(sourceId?: string): number | undefined {
  if (typeof sourceId !== 'string') return undefined
  const match = /^window:(\d+):/.exec(sourceId.trim())
  if (!match) return undefined
  const hwnd = Number(match[1])
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0) return undefined
  return hwnd
}

function clampScaleFactor(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  return Math.min(4, Math.max(0.5, value))
}

function intersectionArea(a: ScreenRectangle, b: ScreenRectangle): number {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  if (right <= left || bottom <= top) return 0
  return (right - left) * (bottom - top)
}

/**
 * 将全局逻辑 DIP 窗口矩形投影到相交面积最大的显示器，并裁切至该显示器可视范围内。
 * 若窗口尺寸非法或完全位于全部显示器之外，返回 undefined。
 */
export function projectWindowRectToDisplayRegion(
  dipRect: ScreenRectangle,
  displays: readonly WindowTargetDisplayLike[],
  primaryDisplay?: WindowTargetDisplayLike
): RecordDisplayRegion | undefined {
  if (
    !Number.isFinite(dipRect.x) ||
    !Number.isFinite(dipRect.y) ||
    !Number.isFinite(dipRect.width) ||
    !Number.isFinite(dipRect.height) ||
    dipRect.width < 2 ||
    dipRect.height < 2 ||
    displays.length === 0
  ) {
    return undefined
  }

  let bestDisplay: WindowTargetDisplayLike | undefined
  let bestArea = 0
  for (const display of displays) {
    const area = intersectionArea(dipRect, display.bounds)
    if (area > bestArea) {
      bestArea = area
      bestDisplay = display
    }
  }

  if (!bestDisplay || bestArea <= 0) {
    // 窗口完全不在任何显示器可视范围内时拒绝构造越界边框
    return undefined
  }

  const targetDisplay = bestDisplay ?? primaryDisplay
  if (!targetDisplay) return undefined

  const dispX = Math.round(targetDisplay.bounds.x)
  const dispY = Math.round(targetDisplay.bounds.y)
  const dispW = Math.max(1, Math.round(targetDisplay.bounds.width))
  const dispH = Math.max(1, Math.round(targetDisplay.bounds.height))

  const clippedLeft = Math.max(dispX, Math.round(dipRect.x))
  const clippedTop = Math.max(dispY, Math.round(dipRect.y))
  const clippedRight = Math.min(dispX + dispW, Math.round(dipRect.x + dipRect.width))
  const clippedBottom = Math.min(dispY + dispH, Math.round(dipRect.y + dipRect.height))

  const width = clippedRight - clippedLeft
  const height = clippedBottom - clippedTop
  if (width < 2 || height < 2) {
    return undefined
  }

  const localRect: RecordPixelRect = {
    x: clippedLeft - dispX,
    y: clippedTop - dispY,
    width,
    height
  }
  const globalRect: RecordPixelRect = {
    x: clippedLeft,
    y: clippedTop,
    width,
    height
  }

  return {
    displayId: String(targetDisplay.id),
    scaleFactor: clampScaleFactor(targetDisplay.scaleFactor),
    localRect,
    globalRect
  }
}

/**
 * 构造 Win32 窗口激活与精确测量脚本：
 * - 仅在 IsIconic(hWnd) 为真时调用 SW_RESTORE，严禁误还原最大化窗口；
 * - 通过 AttachThreadInput + BringWindowToTop + SetForegroundWindow 提升跨进程前台激活成功率；
 * - 在 Per-Monitor V2 DPI 感知下优先读取 DWMWA_EXTENDED_FRAME_BOUNDS，失败回退 GetWindowRect。
 */
export function buildActivateAndMeasureWindowScript(hwnd: number): string {
  const safeHwnd = Math.trunc(hwnd)
  if (!Number.isSafeInteger(safeHwnd) || safeHwnd <= 0) {
    throw new Error('Invalid Win32 HWND for window record target')
  }
  return `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class ZToolsWinRecordTarget {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [DllImport("user32.dll")]
  private static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")]
  private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")]
  private static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")]
  private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("dwmapi.dll")]
  private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

  private const int SW_SHOW = 5;
  private const int SW_RESTORE = 9;
  private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

  public class Result {
    public bool alive;
    public bool activated;
    public bool iconic;
    public int left;
    public int top;
    public int right;
    public int bottom;
  }

  public static Result ActivateAndMeasure(long rawHwnd) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    var hWnd = new IntPtr(rawHwnd);
    if (!IsWindow(hWnd)) {
      return new Result { alive = false };
    }

    bool wasIconic = IsIconic(hWnd);
    if (wasIconic) {
      ShowWindow(hWnd, SW_RESTORE);
    } else if (!IsWindowVisible(hWnd)) {
      ShowWindow(hWnd, SW_SHOW);
    }

    IntPtr fgWnd = GetForegroundWindow();
    uint curTid = GetCurrentThreadId();
    uint dummyPid = 0;
    uint fgTid = fgWnd != IntPtr.Zero ? GetWindowThreadProcessId(fgWnd, out dummyPid) : 0;
    uint targetTid = GetWindowThreadProcessId(hWnd, out dummyPid);

    bool attachedFg = false;
    bool attachedTarget = false;
    bool activated = false;
    try {
      if (fgTid != 0 && fgTid != curTid) {
        attachedFg = AttachThreadInput(curTid, fgTid, true);
      }
      if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) {
        attachedTarget = AttachThreadInput(curTid, targetTid, true);
      }
      BringWindowToTop(hWnd);
      activated = SetForegroundWindow(hWnd);
    } finally {
      if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
      if (attachedFg) AttachThreadInput(curTid, fgTid, false);
    }

    // Wait briefly after restoring from iconic state so DWM frame bounds settle
    Thread.Sleep(wasIconic ? 120 : 30);

    RECT rect;
    bool gotRect = DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT))) == 0;
    if (!gotRect || rect.Right <= rect.Left || rect.Bottom <= rect.Top) {
      gotRect = GetWindowRect(hWnd, out rect);
    }
    if (!gotRect) {
      return new Result { alive = true, activated = activated, iconic = IsIconic(hWnd) };
    }

    return new Result {
      alive = true,
      activated = activated,
      iconic = IsIconic(hWnd),
      left = rect.Left,
      top = rect.Top,
      right = rect.Right,
      bottom = rect.Bottom
    };
  }
}
"@
[ZToolsWinRecordTarget]::ActivateAndMeasure(${safeHwnd}) | ConvertTo-Json -Compress
`
}

function parseWindowMeasurePayload(rawOutput: string): Win32WindowMeasurePayload | undefined {
  const trimmed = rawOutput.trim()
  if (!trimmed) return undefined
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined
    }
    return parsed as Win32WindowMeasurePayload
  } catch (error) {
    console.warn('[WindowRecordTarget] 解析 Win32 窗口坐标 JSON 失败:', error)
    return undefined
  }
}

/**
 * 通过原生侧车极速只读验活目标窗口（不抢焦点、不枚举全桌面窗口缩略图）：
 * - 返回 true/false 表示原生已明确判定窗口存活状态；
 * - 返回 undefined 表示当前非 Windows、sourceId 非法、原生侧车不可用或执行异常，调用方应回退 desktopCapturer 验活。
 */
export async function verifyWin32WindowSourceAlive(
  sourceId: string,
  signal?: AbortSignal,
  deps: VerifyWin32WindowSourceAliveDeps = {}
): Promise<boolean | undefined> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return undefined

  const hwnd = parseWin32WindowSourceHwnd(sourceId)
  if (hwnd === undefined) return undefined
  if (signal?.aborted) return undefined

  const helperPath = deps.resolveWinHelperPath ? deps.resolveWinHelperPath() : resolveExistingWinHelperPath()
  if (!helperPath) return undefined

  const runHelper =
    deps.runWinHelper ??
    ((executable, targetHwnd, activate, abortSignal) =>
      runWinHelperWindowTarget(executable, targetHwnd, activate, abortSignal))

  try {
    const rawOutput = await runHelper(helperPath, hwnd, false, signal ?? new AbortController().signal)
    if (signal?.aborted) return undefined
    const parsed = parseWindowMeasurePayload(rawOutput)
    if (!parsed || typeof parsed.alive !== 'boolean') {
      return undefined
    }
    return parsed.alive
  } catch (error) {
    if (!signal?.aborted) {
      console.warn('[WindowRecordTarget] 原生侧车验活窗口失败，将回退 desktopCapturer:', error)
    }
    return undefined
  }
}

/**
 * 窗口录制前置准备：激活目标窗口到前台并返回对应显示器的精确逻辑 DIP 边框区域。
 * 优先走原生侧车 ztools-win-helper.exe，缺失或异常时平滑回退 PowerShell；
 * 非 Windows 平台或目标窗口已关闭/完全离屏时优雅返回 undefined（不阻塞主流程）。
 */
export async function prepareWin32WindowRecordTarget(
  sourceId: string,
  signal: AbortSignal,
  deps: PrepareWin32WindowRecordTargetDeps = {}
): Promise<RecordDisplayRegion | undefined> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return undefined

  const hwnd = parseWin32WindowSourceHwnd(sourceId)
  if (hwnd === undefined) return undefined
  if (signal.aborted) return undefined

  let parsed: Win32WindowMeasurePayload | undefined
  // 仅当调用方未仅注入 runPowerShell 桩时，优先尝试原生侧车
  const shouldTryNativeHelper =
    deps.runWinHelper !== undefined ||
    deps.resolveWinHelperPath !== undefined ||
    deps.runPowerShell === undefined

  if (shouldTryNativeHelper) {
    const helperPath = deps.resolveWinHelperPath ? deps.resolveWinHelperPath() : resolveExistingWinHelperPath()
    if (helperPath) {
      const runHelper =
        deps.runWinHelper ??
        ((executable, targetHwnd, activate, abortSignal) =>
          runWinHelperWindowTarget(executable, targetHwnd, activate, abortSignal))
      try {
        const helperOutput = await runHelper(helperPath, hwnd, true, signal)
        if (signal.aborted) return undefined
        const helperParsed = parseWindowMeasurePayload(helperOutput)
        if (helperParsed && typeof helperParsed.alive === 'boolean') {
          parsed = helperParsed
        }
      } catch (error) {
        if (signal.aborted) return undefined
        console.warn('[WindowRecordTarget] 原生侧车置前测框失败，将回退 PowerShell:', error)
      }
    }
  }

  if (!parsed) {
    const runPowerShell =
      deps.runPowerShell ??
      ((script, abortSignal) =>
        runWinPowerShellStdin(script, abortSignal, {
          timeoutMs: DEFAULT_PREPARE_TIMEOUT_MS,
          maxBufferBytes: 256 * 1024
        }))

    const rawOutput = await runPowerShell(buildActivateAndMeasureWindowScript(hwnd), signal)
    if (signal.aborted) return undefined
    parsed = parseWindowMeasurePayload(rawOutput)
  }

  if (!parsed || parsed.alive !== true || parsed.iconic === true) {
    return undefined
  }

  const { left, top, right, bottom } = parsed
  if (
    typeof left !== 'number' ||
    typeof top !== 'number' ||
    typeof right !== 'number' ||
    typeof bottom !== 'number' ||
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom)
  ) {
    return undefined
  }

  const physicalWidth = right - left
  const physicalHeight = bottom - top
  if (physicalWidth < 2 || physicalHeight < 2) {
    return undefined
  }

  const physicalRect: ScreenRectangle = {
    x: left,
    y: top,
    width: physicalWidth,
    height: physicalHeight
  }

  const toDipRect =
    deps.toDipRect ??
    ((physical: ScreenRectangle) =>
      typeof screen?.screenToDipRect === 'function' ? screen.screenToDipRect(null, physical) : physical)

  const dipRect = toDipRect(physicalRect)
  const displays =
    deps.getAllDisplays?.() ??
    screen.getAllDisplays().map((d) => ({
      id: d.id,
      bounds: { ...d.bounds },
      scaleFactor: d.scaleFactor
    }))
  const primaryDisplay =
    deps.getPrimaryDisplay?.() ??
    (() => {
      const primary = screen.getPrimaryDisplay()
      return primary
        ? { id: primary.id, bounds: { ...primary.bounds }, scaleFactor: primary.scaleFactor }
        : undefined
    })()

  return projectWindowRectToDisplayRegion(dipRect, displays, primaryDisplay)
}
