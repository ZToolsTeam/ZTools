import { spawn } from 'node:child_process'
import { resolveExistingWinHelperPath } from './windows/win-helper-path.js'
import { windowsPowerShellPath } from './windows/monitor-helper.js'

export type SelectionGestureKind = 'drag' | 'double_click'
export type SelectionCancelReason = 'escape' | 'right_click' | 'aborted' | 'superseded'

export type SelectionGestureResult =
  | { status: 'selected'; gesture: SelectionGestureKind; x: number; y: number }
  | { status: 'canceled'; reason: SelectionCancelReason }
  | { status: 'timeout' }
  | { status: 'unsupported' }

export interface WaitSelectionGestureOptions {
  timeoutMs?: number | undefined
  dragThresholdPx?: number | undefined
  doubleClickMs?: number | undefined
  signal?: AbortSignal | undefined
  platform?: NodeJS.Platform | undefined
  helperPath?: string | null | undefined
  isPackaged?: boolean | undefined
  resourcesPath?: string | undefined
}

const DEFAULT_TIMEOUT_MS = 90_000
const MIN_TIMEOUT_MS = 500
const MAX_TIMEOUT_MS = 180_000
const DEFAULT_DRAG_THRESHOLD_PX = 6

const POWERSHELL_WAIT_SELECTION_BOOTSTRAP = String.raw`
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
try {
  $payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
  Add-Type -TypeDefinition ([string]$payload.source) -IgnoreWarnings
  $t = if ($null -ne $payload.timeoutMs) { [int]$payload.timeoutMs } else { 30000 }
  $d = if ($null -ne $payload.dragThresholdPx) { [int]$payload.dragThresholdPx } else { 6 }
  $dc = if ($null -ne $payload.doubleClickMs) { [int]$payload.doubleClickMs } else { 500 }
  [Console]::Out.Write([ZToolsSelectionWaiter.Helper]::Run($t, $d, $dc))
  exit 0
} catch {
  [Console]::Error.Write(($_ | Out-String))
  [Console]::Out.Write('{"success":false,"errorCode":"SELECTION_WAIT_FAILED"}')
  exit 1
}
`

const POWERSHELL_WAIT_SELECTION_CS = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace ZToolsSelectionWaiter {
  public static class Helper {
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] static extern uint GetDoubleClickTime();

    static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }
    static string JsonOutcome(string status, string gesture, string reason, int x, int y) {
      if (!string.IsNullOrEmpty(gesture)) {
        return "{\"success\":true,\"status\":\"" + status + "\",\"gesture\":\"" + gesture + "\",\"x\":" + x + ",\"y\":" + y + "}";
      }
      if (!string.IsNullOrEmpty(reason)) {
        return "{\"success\":true,\"status\":\"" + status + "\",\"reason\":\"" + reason + "\"}";
      }
      return "{\"success\":true,\"status\":\"" + status + "\"}";
    }

    public static string Run(int timeoutMs, int dragThresholdPx, int doubleClickMs) {
      if (timeoutMs < 500) timeoutMs = 500;
      if (timeoutMs > 180000) timeoutMs = 180000;
      if (dragThresholdPx < 2) dragThresholdPx = 2;
      if (dragThresholdPx > 64) dragThresholdPx = 64;
      int sysDc = (int)GetDoubleClickTime();
      if (doubleClickMs <= 0) doubleClickMs = sysDc;
      if (doubleClickMs < 100) doubleClickMs = 100;
      if (doubleClickMs > 1500) doubleClickMs = 1500;

      long start = Environment.TickCount;
      while (Down(0x01)) {
        if (Down(0x1B)) return JsonOutcome("canceled", null, "escape", 0, 0);
        if (unchecked(Environment.TickCount - start) >= timeoutMs) return JsonOutcome("timeout", null, null, 0, 0);
        Thread.Sleep(15);
      }

      bool wasLeft = false;
      bool wasRight = Down(0x02);
      bool wasEsc = Down(0x1B);
      POINT downPos = new POINT();
      long downTick = 0;
      bool hasLast = false;
      POINT lastPos = new POINT();
      long lastTick = 0;
      double thSq = (double)dragThresholdPx * dragThresholdPx;

      while (true) {
        long now = Environment.TickCount;
        if (unchecked(now - start) >= timeoutMs) return JsonOutcome("timeout", null, null, 0, 0);

        bool esc = Down(0x1B);
        if (esc && !wasEsc) return JsonOutcome("canceled", null, "escape", 0, 0);
        wasEsc = esc;

        bool right = Down(0x02);
        if (right && !wasRight) return JsonOutcome("canceled", null, "right_click", 0, 0);
        wasRight = right;

        bool left = Down(0x01);
        if (left && !wasLeft) {
          GetCursorPos(out downPos);
          downTick = now;
        } else if (!left && wasLeft) {
          POINT upPos;
          GetCursorPos(out upPos);
          double dx = upPos.X - downPos.X;
          double dy = upPos.Y - downPos.Y;
          long hold = unchecked(now - downTick);
          if (dx * dx + dy * dy >= thSq && hold >= 30) {
            return JsonOutcome("selected", "drag", null, upPos.X, upPos.Y);
          }
          if (hasLast && unchecked(now - lastTick) <= doubleClickMs) {
            double cdx = upPos.X - lastPos.X;
            double cdy = upPos.Y - lastPos.Y;
            if (cdx * cdx + cdy * cdy <= thSq) {
              return JsonOutcome("selected", "double_click", null, upPos.X, upPos.Y);
            }
          }
          hasLast = true;
          lastPos = upPos;
          lastTick = now;
        }
        wasLeft = left;
        Thread.Sleep(15);
      }
    }
  }
}
`

export function parseSelectionGesturePayload(rawStdout: string): SelectionGestureResult {
  const trimmed = String(rawStdout || '').trim()
  if (!trimmed) {
    throw new Error('Selection gesture helper returned empty output')
  }
  let parsed: Record<string, unknown>
  try {
    const value = JSON.parse(trimmed)
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Payload must be a JSON object')
    }
    parsed = value as Record<string, unknown>
  } catch (err) {
    throw new Error(`Invalid selection gesture JSON: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (parsed.success === false) {
    const code = typeof parsed.errorCode === 'string' && parsed.errorCode ? parsed.errorCode : 'SELECTION_WAIT_FAILED'
    const msg = typeof parsed.errorMessage === 'string' && parsed.errorMessage ? parsed.errorMessage : code
    throw new Error(msg)
  }

  const status = parsed.status
  if (status === 'timeout') {
    return { status: 'timeout' }
  }
  if (status === 'canceled') {
    const reason =
      parsed.reason === 'escape' || parsed.reason === 'right_click' || parsed.reason === 'aborted'
        ? parsed.reason
        : 'escape'
    return { status: 'canceled', reason }
  }
  if (status === 'selected') {
    const gesture: SelectionGestureKind = parsed.gesture === 'double_click' ? 'double_click' : 'drag'
    const x = typeof parsed.x === 'number' && Number.isFinite(parsed.x) ? Math.round(parsed.x) : 0
    const y = typeof parsed.y === 'number' && Number.isFinite(parsed.y) ? Math.round(parsed.y) : 0
    return { status: 'selected', gesture, x, y }
  }
  throw new Error(`Unsupported selection gesture status: ${String(status)}`)
}

function clampTimeout(value?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(value)))
}

function runSubprocessWithStdin(
  command: string,
  args: string[],
  stdinText: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ stdout: string; stderr: string; exitCode: number | null; aborted: boolean }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ stdout: '', stderr: '', exitCode: null, aborted: true })
      return
    }

    const child = spawn(command, args, {
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    let aborted = false

    const killChild = () => {
      try {
        if (!child.killed) {
          child.kill()
        }
      } catch {
        // 进程已退出时忽略 kill 错误
      }
    }

    const cleanup = () => {
      clearTimeout(hardTimer)
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    const onAbort = () => {
      aborted = true
      killChild()
      if (!settled) {
        settled = true
        cleanup()
        resolve({ stdout, stderr, exitCode: null, aborted: true })
      }
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    // 硬超时兜底（比子进程内部超时多 4 秒），防止子进程异常卡死
    const hardTimer = setTimeout(() => {
      killChild()
      if (!settled) {
        settled = true
        cleanup()
        resolve({ stdout: '{"success":true,"status":"timeout"}', stderr, exitCode: 0, aborted: false })
      }
    }, timeoutMs + 4000)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdout += String(chunk)
    })
    child.stderr.on('data', chunk => {
      stderr += String(chunk)
    })

    child.once('error', err => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    })

    child.once('close', code => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ stdout, stderr, exitCode: code, aborted })
    })

    child.stdin.on('error', () => {
      // 忽略子进程提前退出导致的 EPIPE
    })
    child.stdin.end(stdinText, 'utf8')
  })
}

/**
 * 等待用户在外部应用执行一次划词手势（鼠标拖选或双击选词）。
 * - Windows：优先走编译后的原生助手 ztools-win-helper.exe wait-selection（毫秒级启动），缺失时平滑回退至内置 PowerShell C#；
 * - 其他平台：返回 unsupported，由调用方按平台语义提示或降级。
 */
export async function waitForExternalSelectionGesture(
  options: WaitSelectionGestureOptions = {}
): Promise<SelectionGestureResult> {
  if (options.signal?.aborted) {
    return { status: 'canceled', reason: 'aborted' }
  }

  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { status: 'unsupported' }
  }

  const timeoutMs = clampTimeout(options.timeoutMs)
  const dragThresholdPx =
    typeof options.dragThresholdPx === 'number' && Number.isFinite(options.dragThresholdPx)
      ? Math.max(2, Math.min(64, Math.round(options.dragThresholdPx)))
      : DEFAULT_DRAG_THRESHOLD_PX
  const doubleClickMs =
    typeof options.doubleClickMs === 'number' && Number.isFinite(options.doubleClickMs)
      ? Math.max(100, Math.min(1500, Math.round(options.doubleClickMs)))
      : undefined

  const helperBinary =
    options.helperPath !== undefined
      ? options.helperPath
      : resolveExistingWinHelperPath(options.isPackaged, options.resourcesPath)

  if (helperBinary) {
    const reqPayload = JSON.stringify({
      timeoutMs,
      dragThresholdPx,
      ...(doubleClickMs !== undefined ? { doubleClickMs } : {})
    })
    const res = await runSubprocessWithStdin(
      helperBinary,
      ['wait-selection'],
      reqPayload,
      timeoutMs,
      options.signal
    )
    if (res.aborted) {
      return { status: 'canceled', reason: 'aborted' }
    }
    // 兼容旧版未包含 wait-selection 子命令的本地预编译二进制：识别 UNKNOWN_SUBCOMMAND 后平滑回退 PowerShell
    if (res.exitCode !== 0 && res.stdout.includes('UNKNOWN_SUBCOMMAND')) {
      // fall through to PowerShell fallback below
    } else {
      return parseSelectionGesturePayload(res.stdout)
    }
  }

  const psPayload = JSON.stringify({
    source: POWERSHELL_WAIT_SELECTION_CS,
    timeoutMs,
    dragThresholdPx,
    ...(doubleClickMs !== undefined ? { doubleClickMs } : {})
  })
  const psRes = await runSubprocessWithStdin(
    windowsPowerShellPath(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', POWERSHELL_WAIT_SELECTION_BOOTSTRAP],
    psPayload,
    timeoutMs,
    options.signal
  )
  if (psRes.aborted) {
    return { status: 'canceled', reason: 'aborted' }
  }
  return parseSelectionGesturePayload(psRes.stdout)
}

export interface InteractiveSelectionCaptureDeps {
  waitForGesture: (opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<SelectionGestureResult>
  captureSelectedText: () => Promise<{ text?: string; metadata?: Record<string, unknown> | undefined }>
  showHud?: (message: string, durationMs: number) => Promise<void> | void
  hideHud?: () => void
  delay?: (ms: number) => Promise<void>
  now?: () => number
  messages: {
    guideHud: string
    retryHud: string
    unsupported: string
  }
}

export type InteractiveSelectionCaptureOutcome =
  | { ok: true; text: string; selectionSource: string; gesture: SelectionGestureKind }
  | { ok: false; canceled: true; reason: SelectionCancelReason | 'timeout' | 'unsupported'; message?: string }

function defaultDelay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 交互式划词协调器：
 * - 单会话互斥：后发起的交互划词自动中止旧会话，防止多子进程争抢剪贴板与焦点；
 * - 空选区重试：用户若误拖滚动条或空白区域未选中文本，不中断会话，继续等待剩余时间内的下一次有效划词；
 * - 对称资源清理：无论成功、取消、超时或异常，finally 必关闭引导 HUD。
 */
export class InteractiveSelectionCoordinator {
  #activeController: AbortController | null = null

  cancelActive(): void {
    if (this.#activeController) {
      this.#activeController.abort(new Error('superseded'))
      this.#activeController = null
    }
  }

  async captureInteractive(
    deps: InteractiveSelectionCaptureDeps,
    options: {
      timeoutMs?: number | undefined
      signal?: AbortSignal | undefined
      maxEmptyRetries?: number | undefined
      postGestureSettleMs?: number | undefined
    } = {}
  ): Promise<InteractiveSelectionCaptureOutcome> {
    this.cancelActive()
    const controller = new AbortController()
    this.#activeController = controller

    const onExternalAbort = () => {
      controller.abort(options.signal?.reason)
    }
    if (options.signal) {
      if (options.signal.aborted) {
        controller.abort(options.signal.reason)
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    const nowFn = deps.now ?? Date.now
    const delayFn = deps.delay ?? defaultDelay
    const totalTimeoutMs = clampTimeout(options.timeoutMs)
    const maxAttempts = Math.max(1, Math.min(12, (options.maxEmptyRetries ?? 6) + 1))
    const settleMs = Math.max(0, options.postGestureSettleMs ?? 90)
    const deadline = nowFn() + totalTimeoutMs

    try {
      if (controller.signal.aborted) {
        return { ok: false, canceled: true, reason: 'aborted' }
      }

      await deps.showHud?.(deps.messages.guideHud, totalTimeoutMs)

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (controller.signal.aborted) {
          return {
            ok: false,
            canceled: true,
            reason: this.#activeController !== controller ? 'superseded' : 'aborted'
          }
        }
        const remaining = deadline - nowFn()
        if (remaining < 300) {
          return { ok: false, canceled: true, reason: 'timeout' }
        }

        const gestureRes = await deps.waitForGesture({
          timeoutMs: remaining,
          signal: controller.signal
        })

        if (gestureRes.status === 'unsupported') {
          return {
            ok: false,
            canceled: true,
            reason: 'unsupported',
            message: deps.messages.unsupported
          }
        }
        if (gestureRes.status === 'timeout') {
          return { ok: false, canceled: true, reason: 'timeout' }
        }
        if (gestureRes.status === 'canceled') {
          const reason: SelectionCancelReason =
            this.#activeController !== controller && gestureRes.reason === 'aborted'
              ? 'superseded'
              : gestureRes.reason
          return { ok: false, canceled: true, reason }
        }

        if (settleMs > 0) {
          await delayFn(settleMs)
        }
        if (controller.signal.aborted) {
          return {
            ok: false,
            canceled: true,
            reason: this.#activeController !== controller ? 'superseded' : 'aborted'
          }
        }

        const captured = await deps.captureSelectedText()
        const text = String(captured?.text || '').trim()
        if (text) {
          const selectionSource = String(captured?.metadata?.selectionSource || 'interactive')
          return {
            ok: true,
            text,
            selectionSource,
            gesture: gestureRes.gesture
          }
        }

        // 未抓到文字（如拖滚动条或空白处），若还有剩余时间与重试机会则保持引导继续等待
        if (attempt + 1 < maxAttempts) {
          const nextRemaining = deadline - nowFn()
          if (nextRemaining >= 500) {
            await deps.showHud?.(deps.messages.retryHud, nextRemaining)
          }
        }
      }

      return { ok: false, canceled: true, reason: 'timeout' }
    } finally {
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort)
      }
      if (this.#activeController === controller) {
        this.#activeController = null
        deps.hideHud?.()
      }
    }
  }
}
