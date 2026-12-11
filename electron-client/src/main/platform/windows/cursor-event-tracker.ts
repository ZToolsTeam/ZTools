import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  createNdjsonLineSplitter,
  CursorEffectsError,
  parseCursorFxLine,
  type CursorEventTracker,
  type CursorFxEvent,
  type CursorTrackerStartOptions,
  type CursorTrackTarget
} from '../../tool-runtime/domains/media/cursor-effects.js'
import { resolveExistingWinHelperPath } from './win-helper-path.js'

/**
 * Windows 录屏光标事件追踪器：
 * 拉起 `ztools-win-helper.exe mouse-track` 常驻侧车（WH_MOUSE_LL 被动监听，绝不吞输入），
 * stdin 首行写入目标配置后保持打开作为生命周期管道，stdout 逐行解析 NDJSON 事件。
 */

const DEFAULT_READY_TIMEOUT_MS = 3_000
const GRACEFUL_EXIT_TIMEOUT_MS = 1_000
const MAX_STARTUP_ERROR_CHARS = 300

export interface Win32CursorTrackerDeps {
  readonly resolveHelperPath?: () => string | undefined
  readonly spawnProcess?: (executable: string, args: readonly string[]) => ChildProcess
  readonly killProcessTree?: (pid: number) => void
}

function defaultSpawnProcess(executable: string, args: readonly string[]): ChildProcess {
  return spawn(executable, [...args], {
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore']
  })
}

function defaultKillProcessTree(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  const result = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
    windowsHide: true,
    shell: false,
    timeout: 3_000
  })
  if (result.error) {
    console.warn('[CursorTracker] 清理 mouse-track 进程树失败', result.error.message)
  }
}

/** 从侧车启动失败输出中提取错误描述（兼容 EmitError 结构） */
function describeStartupFailure(line: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    if (!parsed || typeof parsed !== 'object') return undefined
    const rec = parsed as Record<string, unknown>
    if (rec.success !== false) return undefined
    if (typeof rec.errorCode === 'string' && rec.errorCode) {
      const msg = typeof rec.error === 'string' ? rec.error : typeof rec.message === 'string' ? rec.message : ''
      return `${rec.errorCode}${msg ? `: ${msg}` : ''}`.slice(0, MAX_STARTUP_ERROR_CHARS)
    }
    const err = rec.error
    if (err && typeof err === 'object') {
      const errRec = err as Record<string, unknown>
      const code = typeof errRec.code === 'string' ? errRec.code : 'UNKNOWN'
      const message = typeof errRec.message === 'string' ? errRec.message : ''
      return `${code}: ${message}`.slice(0, MAX_STARTUP_ERROR_CHARS)
    }
    return String(rec.message ?? rec.error ?? 'UNKNOWN').slice(0, MAX_STARTUP_ERROR_CHARS)
  } catch {
    return undefined
  }
}

/** 启动 Windows 光标事件追踪侧车，ready 前任何失败均抛出带稳定错误码的 CursorEffectsError */
export function startWin32CursorEventTracker(
  target: CursorTrackTarget,
  options: CursorTrackerStartOptions,
  deps: Win32CursorTrackerDeps = {}
): Promise<CursorEventTracker> {
  const helperPath = (deps.resolveHelperPath ?? (() => resolveExistingWinHelperPath()))()
  if (!helperPath) {
    return Promise.reject(
      new CursorEffectsError('CURSOR_FX_HELPER_MISSING', 'ztools-win-helper.exe is not available')
    )
  }
  const spawnProcess = deps.spawnProcess ?? defaultSpawnProcess
  const killProcessTree = deps.killProcessTree ?? defaultKillProcessTree
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS

  return new Promise<CursorEventTracker>((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawnProcess(helperPath, ['mouse-track'])
    } catch (error) {
      reject(
        new CursorEffectsError(
          'CURSOR_FX_TRACKER_FAILED',
          `Failed to spawn mouse-track helper: ${error instanceof Error ? error.message : String(error)}`
        )
      )
      return
    }

    const listeners = new Set<(evt: CursorFxEvent) => void>()
    const exitListeners: Array<() => void> = []
    let ready = false
    let settled = false
    let stopping = false
    let targetGone = false
    let exited = false
    let startupFailure: string | undefined
    let stopPromise: Promise<void> | undefined

    const killTree = (): void => {
      if (child.pid !== undefined && !exited) killProcessTree(child.pid)
    }

    const failStartup = (message: string): void => {
      if (settled) return
      settled = true
      clearTimeout(readyTimer)
      stopping = true
      killTree()
      reject(new CursorEffectsError('CURSOR_FX_TRACKER_FAILED', message))
    }

    const readyTimer = setTimeout(() => {
      failStartup(`mouse-track helper did not become ready within ${readyTimeoutMs}ms`)
    }, readyTimeoutMs)
    readyTimer.unref?.()

    const exitPromise = new Promise<void>((resolveExit) => {
      child.once('exit', () => {
        exited = true
        resolveExit()
      })
    })

    const tracker: CursorEventTracker = {
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      onUnexpectedExit(listener) {
        exitListeners.push(listener)
      },
      stop() {
        if (stopPromise) return stopPromise
        stopping = true
        listeners.clear()
        stopPromise = (async () => {
          if (exited) return
          child.stdin?.end()
          const graceful = await Promise.race([
            exitPromise.then(() => true),
            new Promise<boolean>((resolveTimeout) => {
              const timer = setTimeout(() => resolveTimeout(false), GRACEFUL_EXIT_TIMEOUT_MS)
              timer.unref?.()
            })
          ])
          if (!graceful) {
            killTree()
            await exitPromise
          }
        })()
        return stopPromise
      }
    }

    const handleLine = (line: string): void => {
      if (!ready) {
        const failure = describeStartupFailure(line)
        if (failure) {
          startupFailure = failure
          return
        }
        try {
          const parsed: unknown = JSON.parse(line)
          if (parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).t === 'ready') {
            ready = true
            if (!settled) {
              settled = true
              clearTimeout(readyTimer)
              resolve(tracker)
            }
          }
        } catch {
          // ready 之前的非 JSON 噪声行直接忽略
          return
        }
        return
      }
      const evt = parseCursorFxLine(line)
      if (!evt) return
      if (evt.t === 'gone') targetGone = true
      for (const listener of listeners) {
        try {
          listener(evt)
        } catch (error) {
          console.warn('[CursorTracker] 光标事件订阅者处理失败', error)
        }
      }
    }

    child.stdout?.on('data', createNdjsonLineSplitter(handleLine))

    child.once('error', (error) => {
      failStartup(`mouse-track helper error: ${error instanceof Error ? error.message : String(error)}`)
    })

    child.once('exit', (code) => {
      if (!settled) {
        failStartup(
          `mouse-track helper exited before ready (code=${String(code)})${startupFailure ? `: ${startupFailure}` : ''}`
        )
        return
      }
      if (!stopping && !targetGone) {
        for (const listener of exitListeners) {
          try {
            listener()
          } catch (error) {
            console.warn('[CursorTracker] 意外退出回调执行失败', error)
          }
        }
      }
    })

    child.stdin?.on('error', () => {
      // 侧车提前退出导致的 EPIPE 由 exit 事件统一处理
    })

    const config = { target, moveHz: options.moveHz }
    child.stdin?.write(`${JSON.stringify(config)}\n`, 'utf8')
  })
}
