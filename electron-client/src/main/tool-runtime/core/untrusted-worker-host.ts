import { fork as cpFork, type Serializable } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  TOOL_RUNTIME_ERROR_CODES,
  type ToolRuntimeErrorCode,
  type ToolRuntimeErrorStage
} from '../../../contracts/tool-runtime/common.js'
import { createToolRuntimeError } from './errors.js'

/**
 * 横切约束 A：不受信文件解析独立进程宿主（UntrustedWorkerHost）
 *
 * 安全隔离保证：
 * 1. Electron 运行时环境优先使用 utilityProcess.fork 隔离进程解析不受信 PDF / ZIP / 图片；
 * 2. 纯 Node.js 单元测试环境优雅回落至 child_process.fork，保持完整跨进程隔离；
 * 3. 严禁在主进程或 worker_threads 中直接解析不受信外部文件；
 * 4. 懒启动 + 空闲自动回收（默认 60s 无请求自动优雅关闭）+ 请求级超时与 AbortSignal 取消 + 崩溃自动拒绝在途请求并在下次调用自动重建。
 */

const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_500
const STARTUP_HANDSHAKE_TIMEOUT_MS = 10_000

export interface UntrustedWorkerBridge {
  postMessage(data: unknown): void
  onMessage(handler: (data: unknown) => void): void
  onExit(handler: (code: number | null) => void): void
  kill(signal?: string): void
  readonly pid?: number | undefined
}

export interface UntrustedWorkerHostOptions {
  /** 自定义 worker 入口路径（默认自动解析同目录 untrusted-worker-entry.js） */
  readonly entryPath?: string
  /** 空闲自动回收毫秒数（默认 60_000，传 0 表示禁用自动空闲回收） */
  readonly idleTimeoutMs?: number
  /** 默认单请求超时毫秒数（默认 120_000） */
  readonly defaultTimeoutMs?: number
  /** 停止时等待优雅退出的宽限毫秒数 */
  readonly shutdownTimeoutMs?: number
  /** 测试专用子进程桥接适配器 */
  readonly spawnAdapter?: (entryPath: string) => UntrustedWorkerBridge
}

export interface UntrustedWorkerInvokeOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly primitiveId?: string
}

interface WorkerIncomingMessage {
  readonly type?: string
  readonly id?: string
  readonly action?: string
  readonly success?: boolean
  readonly data?: unknown
  readonly error?: {
    readonly toolCode?: string
    readonly message?: string
    readonly stage?: string
    readonly detail?: string
  }
}

interface PendingWorkerRequest {
  readonly id: string
  readonly action: string
  readonly primitiveId?: string
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly timer?: ReturnType<typeof setTimeout>
  readonly cleanupAbort?: () => void
}

const VALID_TOOL_ERROR_CODES: ReadonlySet<string> = new Set(Object.values(TOOL_RUNTIME_ERROR_CODES))

function toSafeToolErrorCode(raw: string | undefined): ToolRuntimeErrorCode {
  if (raw && VALID_TOOL_ERROR_CODES.has(raw)) {
    return raw as ToolRuntimeErrorCode
  }
  return TOOL_RUNTIME_ERROR_CODES.executionFailed
}

function toSafeErrorStage(raw: string | undefined): ToolRuntimeErrorStage | undefined {
  if (
    raw === 'validation' ||
    raw === 'provisioning' ||
    raw === 'verifying' ||
    raw === 'executing' ||
    raw === 'finalizing'
  ) {
    return raw
  }
  return undefined
}

function resolveDefaultEntryPath(): string {
  const candidates = [
    path.join(__dirname, 'untrusted-worker-entry.js'),
    path.join(__dirname, 'untrusted-worker-entry.ts')
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return candidates[0]!
}

export class UntrustedWorkerHost {
  readonly #entryPath: string
  readonly #idleTimeoutMs: number
  readonly #defaultTimeoutMs: number
  readonly #shutdownTimeoutMs: number
  readonly #spawnAdapter?: (entryPath: string) => UntrustedWorkerBridge

  #bridge: UntrustedWorkerBridge | null = null
  #startingPromise: Promise<void> | null = null
  #readyResolve: (() => void) | null = null
  #readyReject: ((err: Error) => void) | null = null
  #idleTimer: ReturnType<typeof setTimeout> | null = null
  #stopping = false
  #disposed = false
  readonly #pending = new Map<string, PendingWorkerRequest>()

  constructor(options: UntrustedWorkerHostOptions = {}) {
    this.#entryPath = options.entryPath ?? resolveDefaultEntryPath()
    this.#idleTimeoutMs =
      options.idleTimeoutMs !== undefined && Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs >= 0
        ? options.idleTimeoutMs
        : DEFAULT_IDLE_TIMEOUT_MS
    this.#defaultTimeoutMs =
      options.defaultTimeoutMs !== undefined && Number.isFinite(options.defaultTimeoutMs) && options.defaultTimeoutMs > 0
        ? options.defaultTimeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS
    this.#shutdownTimeoutMs =
      options.shutdownTimeoutMs !== undefined && Number.isFinite(options.shutdownTimeoutMs) && options.shutdownTimeoutMs > 0
        ? options.shutdownTimeoutMs
        : DEFAULT_SHUTDOWN_TIMEOUT_MS
    if (options.spawnAdapter) {
      this.#spawnAdapter = options.spawnAdapter
    }
  }

  get isRunning(): boolean {
    return this.#bridge !== null && !this.#stopping
  }

  get processPid(): number | undefined {
    return this.#bridge?.pid
  }

  get pendingCount(): number {
    return this.#pending.size
  }

  /** 向隔离解析子进程派发任务，自动懒启动并在空闲后自动回收 */
  async invoke<TResult>(
    action: string,
    payload: unknown,
    options: UntrustedWorkerInvokeOptions = {}
  ): Promise<TResult> {
    if (this.#disposed) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskCancelled,
        'Untrusted worker host has been stopped',
        { ...(options.primitiveId ? { primitiveId: options.primitiveId } : {}) }
      )
    }
    if (options.signal?.aborted) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskCancelled,
        `Worker action "${action}" was cancelled before dispatch`,
        { ...(options.primitiveId ? { primitiveId: options.primitiveId } : {}) }
      )
    }

    this.#clearIdleTimer()
    await this.#ensureStarted()

    if (options.signal?.aborted) {
      this.#scheduleIdleShutdownIfPossible()
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskCancelled,
        `Worker action "${action}" was cancelled before execution`,
        { ...(options.primitiveId ? { primitiveId: options.primitiveId } : {}) }
      )
    }

    const bridge = this.#bridge
    if (!bridge) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.executionFailed,
        'Untrusted worker process is not available after startup',
        {
          ...(options.primitiveId ? { primitiveId: options.primitiveId } : {}),
          stage: 'executing'
        }
      )
    }

    const id = randomUUID()
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutMs

    return new Promise<TResult>((resolve, reject) => {
      let settled = false
      const settleCleanup = (): void => {
        const entry = this.#pending.get(id)
        if (entry) {
          this.#pending.delete(id)
          if (entry.timer) clearTimeout(entry.timer)
          entry.cleanupAbort?.()
        }
        this.#scheduleIdleShutdownIfPossible()
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (settled) return
              settled = true
              settleCleanup()
              // 超时可能由恶意畸形文件导致解析死循环，主动通知取消并回收子进程防止永久阻塞
              try {
                bridge.postMessage({ type: 'cancel', id })
              } catch {
                // 忽略通道已断开
              }
              if (this.#pending.size === 0 && this.#bridge === bridge) {
                void this.#recycleProcess()
              }
              reject(
                createToolRuntimeError(
                  TOOL_RUNTIME_ERROR_CODES.executionTimeout,
                  `Untrusted worker action "${action}" timed out after ${timeoutMs}ms`,
                  {
                    ...(options.primitiveId ? { primitiveId: options.primitiveId } : {}),
                    stage: 'executing',
                    timedOut: true
                  }
                )
              )
            }, timeoutMs)
          : undefined

      let cleanupAbort: (() => void) | undefined
      if (options.signal) {
        const onAbort = (): void => {
          if (settled) return
          settled = true
          settleCleanup()
          try {
            bridge.postMessage({ type: 'cancel', id })
          } catch {
            // 忽略通道已断开
          }
          reject(
            createToolRuntimeError(
              TOOL_RUNTIME_ERROR_CODES.taskCancelled,
              `Untrusted worker action "${action}" was cancelled`,
              { ...(options.primitiveId ? { primitiveId: options.primitiveId } : {}) }
            )
          )
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => options.signal?.removeEventListener('abort', onAbort)
      }

      this.#pending.set(id, {
        id,
        action,
        ...(options.primitiveId ? { primitiveId: options.primitiveId } : {}),
        resolve: (value) => {
          if (settled) return
          settled = true
          settleCleanup()
          resolve(value as TResult)
        },
        reject: (err) => {
          if (settled) return
          settled = true
          settleCleanup()
          reject(err)
        },
        ...(timer ? { timer } : {}),
        ...(cleanupAbort ? { cleanupAbort } : {})
      })

      try {
        bridge.postMessage({
          type: 'request',
          id,
          action,
          payload
        })
      } catch (error) {
        if (!settled) {
          settled = true
          settleCleanup()
          reject(
            createToolRuntimeError(
              TOOL_RUNTIME_ERROR_CODES.executionFailed,
              `Failed to send request "${action}" to untrusted worker: ${
                error instanceof Error ? error.message : String(error)
              }`,
              {
                ...(options.primitiveId ? { primitiveId: options.primitiveId } : {}),
                stage: 'executing'
              }
            )
          )
        }
      }
    })
  }

  /** 优雅关闭隔离解析子进程并拒绝所有在途请求 */
  async stop(): Promise<void> {
    this.#disposed = true
    this.#clearIdleTimer()
    this.#rejectAllPending(
      createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskCancelled,
        'Untrusted worker host is stopping'
      )
    )
    await this.#recycleProcess()
  }

  async #ensureStarted(): Promise<void> {
    if (this.#bridge && !this.#stopping) return
    if (this.#startingPromise) {
      await this.#startingPromise
      return
    }
    this.#startingPromise = this.#startProcess().finally(() => {
      this.#startingPromise = null
    })
    await this.#startingPromise
  }

  async #startProcess(): Promise<void> {
    this.#stopping = false
    const bridge = this.#createBridge()
    this.#bridge = bridge

    await new Promise<void>((resolve, reject) => {
      let handshakeDone = false
      const timeout = setTimeout(() => {
        if (handshakeDone) return
        handshakeDone = true
        this.#readyResolve = null
        this.#readyReject = null
        try {
          bridge.kill('SIGKILL')
        } catch {
          // 忽略已退出
        }
        if (this.#bridge === bridge) {
          this.#bridge = null
        }
        reject(
          createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.executionTimeout,
            'Untrusted worker process failed to initialize within startup timeout',
            { stage: 'executing', timedOut: true }
          )
        )
      }, STARTUP_HANDSHAKE_TIMEOUT_MS)

      this.#readyResolve = () => {
        if (handshakeDone) return
        handshakeDone = true
        clearTimeout(timeout)
        this.#readyResolve = null
        this.#readyReject = null
        resolve()
      }

      this.#readyReject = (err: Error) => {
        if (handshakeDone) return
        handshakeDone = true
        clearTimeout(timeout)
        this.#readyResolve = null
        this.#readyReject = null
        reject(err)
      }

      bridge.onMessage((rawMsg) => {
        if (this.#bridge !== bridge) return
        this.#handleMessage(rawMsg)
      })

      bridge.onExit((code) => {
        this.#handleExit(bridge, code)
      })
    })
  }

  #createBridge(): UntrustedWorkerBridge {
    if (this.#spawnAdapter) {
      return this.#spawnAdapter(this.#entryPath)
    }

    // 1. Electron 环境优先通过 utilityProcess.fork 启动独立无 DOM 隔离进程
    try {
      const electron = require('electron') as {
        utilityProcess?: {
          fork?: (
            modulePath: string,
            args: string[],
            options: { serviceName: string; env: NodeJS.ProcessEnv }
          ) => {
            postMessage: (data: unknown) => void
            on: (event: string, listener: (...args: unknown[]) => void) => void
            kill: () => boolean | void
            pid?: number
          }
        }
      }
      if (electron?.utilityProcess?.fork) {
        const child = electron.utilityProcess.fork(this.#entryPath, [], {
          serviceName: 'ztools-untrusted-worker',
          env: { ...process.env }
        })
        return {
          postMessage: (data: unknown) => child.postMessage(data),
          onMessage: (handler: (data: unknown) => void) => {
            child.on('message', (data: unknown) => handler(data))
          },
          onExit: (handler: (code: number | null) => void) => {
            child.on('exit', (code: unknown) => handler(typeof code === 'number' ? code : null))
          },
          kill: () => {
            child.kill()
          },
          pid: child.pid
        }
      }
    } catch {
      // 非 Electron 测试环境继续回落到 child_process.fork
    }

    // 2. 非 Electron 单测环境优雅回落 child_process.fork
    const cp = cpFork(this.#entryPath, [], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })

    return {
      postMessage: (data: unknown) => {
        if (cp.connected) {
          cp.send(data as Serializable)
        } else {
          throw new Error('Worker IPC channel is disconnected')
        }
      },
      onMessage: (handler: (data: unknown) => void) => {
        cp.on('message', handler)
      },
      onExit: (handler: (code: number | null) => void) => {
        cp.on('exit', (code) => handler(code))
      },
      kill: (signal?: string) => {
        cp.kill((signal as NodeJS.Signals | undefined) || 'SIGTERM')
      },
      ...(typeof cp.pid === 'number' ? { pid: cp.pid } : {})
    }
  }

  #handleMessage(rawMsg: unknown): void {
    if (!rawMsg || typeof rawMsg !== 'object') return
    const msg = rawMsg as WorkerIncomingMessage

    if (msg.type === 'notify' && msg.action === 'ready') {
      this.#readyResolve?.()
      return
    }

    if (msg.type === 'result' && typeof msg.id === 'string') {
      const pending = this.#pending.get(msg.id)
      if (!pending) return

      if (msg.success) {
        pending.resolve(msg.data)
      } else {
        const toolCode = toSafeToolErrorCode(msg.error?.toolCode)
        const stage = toSafeErrorStage(msg.error?.stage)
        const rawMessage = msg.error?.message || `Untrusted worker action "${pending.action}" failed`
        const isAlreadyExists =
          toolCode === TOOL_RUNTIME_ERROR_CODES.policyViolation &&
          /already exists and overwrite is false/i.test(rawMessage)
        pending.reject(
          createToolRuntimeError(
            toolCode,
            rawMessage,
            {
              ...(pending.primitiveId ? { primitiveId: pending.primitiveId } : {}),
              ...(stage ? { stage } : {}),
              ...(msg.error?.detail ? { detail: msg.error.detail } : {}),
              ...(isAlreadyExists
                ? {
                    i18nKey: 'error.FILE_ALREADY_EXISTS',
                    publicExtras: { reason: 'FILE_ALREADY_EXISTS' }
                  }
                : {})
            }
          )
        )
      }
    }
  }

  #handleExit(exitedBridge: UntrustedWorkerBridge, code: number | null): void {
    const isCurrent = this.#bridge === exitedBridge
    if (isCurrent) {
      this.#bridge = null
      this.#clearIdleTimer()
    }

    if (this.#readyReject && isCurrent) {
      this.#readyReject(
        createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          `Untrusted worker exited before ready (exitCode=${String(code)})`,
          {
            stage: 'executing',
            exitCode: code,
            publicExtras: { workerCrashed: true }
          }
        )
      )
    }

    if (!isCurrent) return
    if (this.#stopping) return

    // 子进程意外崩溃：拒绝所有在途请求并返回清晰错误，下次调用自动重新懒启动
    for (const pending of Array.from(this.#pending.values())) {
      pending.reject(
        createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          `Untrusted worker process crashed unexpectedly (exitCode=${String(code)})`,
          {
            ...(pending.primitiveId ? { primitiveId: pending.primitiveId } : {}),
            stage: 'executing',
            exitCode: code,
            retryable: true,
            userAction: 'retry',
            publicExtras: { workerCrashed: true }
          }
        )
      )
    }
  }

  #rejectAllPending(error: Error): void {
    for (const pending of Array.from(this.#pending.values())) {
      pending.reject(error)
    }
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = null
    }
  }

  #scheduleIdleShutdownIfPossible(): void {
    this.#clearIdleTimer()
    if (this.#disposed || this.#stopping || !this.#bridge) return
    if (this.#pending.size > 0) return
    if (this.#idleTimeoutMs <= 0) return

    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null
      if (this.#pending.size === 0 && this.#bridge && !this.#stopping) {
        void this.#recycleProcess()
      }
    }, this.#idleTimeoutMs)
    this.#idleTimer.unref?.()
  }

  async #recycleProcess(): Promise<void> {
    const bridge = this.#bridge
    if (!bridge) return
    this.#stopping = true
    this.#bridge = null
    this.#clearIdleTimer()

    await new Promise<void>((resolve) => {
      let finished = false
      const done = (): void => {
        if (finished) return
        finished = true
        clearTimeout(forceKillTimer)
        this.#stopping = false
        resolve()
      }

      const forceKillTimer = setTimeout(() => {
        try {
          bridge.kill('SIGKILL')
        } catch {
          // 忽略已退出
        }
        done()
      }, this.#shutdownTimeoutMs)
      forceKillTimer.unref?.()

      bridge.onExit(() => done())
      try {
        bridge.postMessage({ type: 'notify', action: 'terminate' })
      } catch {
        try {
          bridge.kill('SIGKILL')
        } catch {
          // 忽略已退出
        }
        done()
      }
    })
  }
}
