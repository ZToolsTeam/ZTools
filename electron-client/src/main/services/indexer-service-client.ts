import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import readline from 'node:readline'
import { getResolvedLocale, ZTOOLS_LOCALE_ENV_KEY } from '../i18n/index.js'

/** 桥进程专用退出码：服务未安装或普通用户无 SERVICE_START 权限，允许无感降级到本地侧车 */
export const INDEXER_BRIDGE_EXIT_SERVICE_UNAVAILABLE = 10

/** 桥进程专用退出码：SCM 服务端身份核验失败（疑似管道劫持），必须 Fail-Fast 安全告警 */
export const INDEXER_BRIDGE_EXIT_SECURITY_FAILED = 20

/** 索引服务桥默认命令行参数 */
export const DEFAULT_INDEXER_BRIDGE_ARGS: readonly string[] = [
  '--service-bridge',
  '--timeout-ms=5000'
]

const MAX_STDERR_RING_BYTES = 4096
const MAX_STDERR_IN_ERROR_CHARS = 512

export type IndexerServiceState =
  | 'unsupported'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'unavailable'
  | 'security-blocked'
  | 'degraded'

export type IndexerBridgeConnectOutcome =
  | 'connected'
  | 'unsupported'
  | 'binary-not-found'
  | 'service-unavailable'
  | 'security-failed'
  | 'connect-error'

export interface IndexerBridgeConnectResult {
  readonly connected: boolean
  readonly outcome: IndexerBridgeConnectOutcome
  readonly servicePid: number | null
  readonly exitCode: number | null
  readonly reason: string | null
}

export interface IndexerBridgeStopOutcome {
  readonly name: string
  readonly previousState: IndexerServiceState
  readonly pid: number | null
  readonly exitMethod: 'none' | 'already-exited' | 'stdin-eof' | 'sigterm' | 'taskkill'
  readonly forced: boolean
  readonly error?: string
}

export interface IndexerServiceClientOptions {
  resolveBinaryPath: () => string | null
  platform?: NodeJS.Platform | undefined
  bridgeArgs?: readonly string[] | undefined
  cwd?: string | undefined
  readyTimeoutMs?: number | undefined
  heartbeatIntervalMs?: number | undefined
  heartbeatTimeoutMs?: number | undefined
  heartbeatFailureThreshold?: number | undefined
  maxReconnectsWithinWindow?: number | undefined
  reconnectWindowMs?: number | undefined
  reconnectBaseDelayMs?: number | undefined
  degradedCooldownMs?: number | undefined
  onFallbackRequired?: ((reason: string) => void) | undefined
  onSecurityFailure?: ((reason: string) => void) | undefined
  onStateChanged?: ((state: IndexerServiceState) => void) | undefined
}

interface JsonRpcRequestPayload {
  jsonrpc: '2.0'
  id: number
  method: string
  params: Record<string, unknown>
}

interface JsonRpcResponsePayload {
  jsonrpc?: string
  id?: number | string
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

/**
 * 固定上限（默认 4KB）的 UTF-8 安全环形缓冲区：
 * - 持续消费子进程 stderr 防止 Windows 匿名管道写满触发子进程死锁；
 * - 仅保留最近 4KB 尾部内容用于故障与安全诊断，避免内存无限增长。
 */
export class StderrRingBuffer {
  private buffer: Buffer = Buffer.alloc(0)
  private readonly maxBytes: number

  constructor(maxBytes = MAX_STDERR_RING_BYTES) {
    this.maxBytes = Math.max(256, maxBytes)
  }

  public append(chunk: Buffer | string): string {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    if (incoming.length === 0) return this.toString()

    if (incoming.length >= this.maxBytes) {
      this.buffer = trimLeadingUtf8ContinuationBytes(
        Buffer.from(incoming.subarray(incoming.length - this.maxBytes))
      )
    } else {
      const combined = Buffer.concat([this.buffer, incoming])
      if (combined.length > this.maxBytes) {
        this.buffer = trimLeadingUtf8ContinuationBytes(
          Buffer.from(combined.subarray(combined.length - this.maxBytes))
        )
      } else {
        this.buffer = combined
      }
    }
    return this.toString()
  }

  public toString(): string {
    if (this.buffer.length === 0) return ''
    return this.buffer.toString('utf8').trim()
  }

  public snippet(maxChars = MAX_STDERR_IN_ERROR_CHARS): string {
    const full = this.toString()
    if (!full) return ''
    if (full.length <= maxChars) return full
    return `...${full.slice(full.length - maxChars)}`
  }

  public clear(): void {
    this.buffer = Buffer.alloc(0)
  }
}

function trimLeadingUtf8ContinuationBytes(buf: Buffer): Buffer {
  let offset = 0
  // 跳过被头部截断遗留的 UTF-8 续字节（10xxxxxx），避免解码产生替换乱码字符
  while (offset < buf.length && (buf[offset]! & 0xc0) === 0x80) {
    offset += 1
  }
  return offset > 0 ? buf.subarray(offset) : buf
}

/**
 * 解析 `--service-bridge` 在 stderr 输出的 JSON 就绪信号行：
 * 格式：`{"status":"ready","servicePid":<pid>}`
 */
export function parseIndexerBridgeReadyLine(line: string): { servicePid: number } | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    if (rec.status !== 'ready') return null
    const pid = rec.servicePid
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null
    return { servicePid: pid }
  } catch {
    // 非就绪 JSON 的普通诊断文本直接忽略
    return null
  }
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const onExit = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.removeListener('exit', onExit)
      resolve(hasExited(child))
    }, timeoutMs)
    child.once('exit', onExit)
  })
}

function forceKillBridgeTree(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 3000
    })
    return res.status === 0
  }
  try {
    process.kill(pid, 'SIGKILL')
    return true
  } catch (err) {
    console.warn(`[IndexerServiceClient] 终止桥进程 ${pid} 失败:`, formatError(err))
    return false
  }
}

/**
 * Windows 独立 64 位索引服务客户端（基于 `ztools-indexer.exe --service-bridge` 命名管道桥）：
 * - 通过 stderr 就绪信号与 ping 建立端到端 JSON-RPC 通道；
 * - 区分退出码 10（服务未安装/无权限，无感降级到本地侧车）与退出码 20（SCM 身份核验失败，Fail-Fast 安全告警）；
 * - 停机仅关闭桥进程与 stdio 管道，绝不发送 shutdown RPC，保留后台服务 5 分钟空闲宽限期。
 */
export class IndexerServiceClient {
  public serviceState: IndexerServiceState
  public bridgePid: number | null = null
  public servicePid: number | null = null
  public lastError: string | null = null
  public lastStderr = ''
  public reconnectCount = 0
  public degradedAt: number | null = null

  private child: ChildProcess | null = null
  private rl: readline.Interface | null = null
  private nextRequestId = 1
  private pendingRequests = new Map<number, {
    resolve: (res: unknown) => void
    reject: (err: Error) => void
    timer: NodeJS.Timeout
  }>()

  private stderrRing = new StderrRingBuffer(MAX_STDERR_RING_BYTES)
  private heartbeatTimer: NodeJS.Timeout | null = null
  private heartbeatInFlight = false
  private consecutiveHeartbeatFailures = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectTimestamps: number[] = []
  private intentionallyStopped = false
  private abortPendingConnect: ((err: Error) => void) | null = null
  private connectPromise: Promise<IndexerBridgeConnectResult> | null = null
  private stopPromise: Promise<IndexerBridgeStopOutcome> | null = null

  constructor(private readonly options: IndexerServiceClientOptions) {
    const platform = options.platform ?? process.platform
    this.serviceState = platform === 'win32' ? 'disconnected' : 'unsupported'
  }

  public get isConnected(): boolean {
    return this.serviceState === 'connected' && this.child !== null && !hasExited(this.child)
  }

  public canRecoverFromDegraded(now = Date.now()): boolean {
    if (this.intentionallyStopped) return false
    if (this.serviceState !== 'degraded' || this.degradedAt === null) return false
    const cooldownMs = this.options.degradedCooldownMs ?? 60_000
    return now - this.degradedAt >= cooldownMs
  }

  public async connect(): Promise<IndexerBridgeConnectResult> {
    if (this.stopPromise) {
      await this.stopPromise.catch((err) => {
        console.warn('[IndexerServiceClient] 等待上一次停机完成时出现异常:', formatError(err))
      })
    }
    if (this.connectPromise) {
      return this.connectPromise
    }
    if (this.isConnected) {
      return {
        connected: true,
        outcome: 'connected',
        servicePid: this.servicePid,
        exitCode: null,
        reason: null
      }
    }

    this.connectPromise = this.performConnect().finally(() => {
      this.connectPromise = null
    })
    return this.connectPromise
  }

  public async tryRecoverFromDegraded(force = false): Promise<IndexerBridgeConnectResult> {
    if (this.intentionallyStopped) {
      return {
        connected: false,
        outcome: 'connect-error',
        servicePid: null,
        exitCode: null,
        reason: 'IndexerServiceClient is stopped'
      }
    }
    if (this.isConnected) {
      return {
        connected: true,
        outcome: 'connected',
        servicePid: this.servicePid,
        exitCode: null,
        reason: null
      }
    }
    if (!force && !this.canRecoverFromDegraded()) {
      return {
        connected: false,
        outcome: 'connect-error',
        servicePid: null,
        exitCode: null,
        reason: this.lastError ?? 'IndexerServiceClient is cooling down'
      }
    }
    this.reconnectTimestamps = []
    this.consecutiveHeartbeatFailures = 0
    this.degradedAt = null
    return this.connect()
  }

  public async probeHealth(): Promise<boolean> {
    if (!this.isConnected) return false
    const timeoutMs = this.options.heartbeatTimeoutMs ?? 5000
    try {
      await this.sendRequest('ping', {}, timeoutMs)
      this.consecutiveHeartbeatFailures = 0
      return true
    } catch (err) {
      console.warn('[IndexerServiceClient] 唤醒健康探测失败:', formatError(err))
      this.handleUnexpectedDisconnect(null, null, `Wakeup probe failed: ${formatError(err)}`)
      return false
    }
  }

  public async stop(): Promise<IndexerBridgeStopOutcome> {
    if (this.stopPromise) {
      return this.stopPromise
    }
    this.stopPromise = this.performStop().finally(() => {
      this.stopPromise = null
    })
    return this.stopPromise
  }

  public sendRequest<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5000
  ): Promise<T> {
    if (this.serviceState !== 'connected' && this.serviceState !== 'connecting') {
      return Promise.reject(
        new Error(`Cannot send indexer service request while in ${this.serviceState} state`)
      )
    }
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error('Indexer service bridge stdin is not writable'))
    }

    const id = this.nextRequestId++
    const req: JsonRpcRequestPayload = {
      jsonrpc: '2.0',
      id,
      method,
      params
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id)
        reject(new Error(`Indexer service JSON-RPC '${method}' timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pendingRequests.set(id, {
        resolve: resolve as (res: unknown) => void,
        reject,
        timer
      })

      try {
        this.child!.stdin!.write(`${JSON.stringify(req)}\n`)
      } catch (writeErr) {
        clearTimeout(timer)
        this.pendingRequests.delete(id)
        reject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)))
      }
    })
  }

  private setState(next: IndexerServiceState): void {
    if (this.serviceState === next) return
    this.serviceState = next
    this.options.onStateChanged?.(next)
  }

  private appendStderrHint(message: string): string {
    const snippet = this.stderrRing.snippet()
    return snippet ? `${message} | stderr: ${snippet}` : message
  }

  private classifyPrematureBridgeExit(
    code: number | null,
    signal: NodeJS.Signals | null
  ): IndexerBridgeConnectResult {
    if (code === INDEXER_BRIDGE_EXIT_SERVICE_UNAVAILABLE) {
      const reason = this.appendStderrHint(
        'Windows indexer service unavailable or lacks SERVICE_START permission (exit code 10)'
      )
      this.lastError = null
      this.setState('unavailable')
      return {
        connected: false,
        outcome: 'service-unavailable',
        servicePid: null,
        exitCode: code,
        reason
      }
    }
    if (code === INDEXER_BRIDGE_EXIT_SECURITY_FAILED) {
      const reason = this.appendStderrHint(
        'SECURITY_FAIL_FAST: SCM indexer service identity verification failed (exit code 20, possible pipe hijacking)'
      )
      this.lastError = reason
      this.degradedAt = Date.now()
      this.setState('security-blocked')
      console.error('[IndexerServiceClient] [SECURITY] SCM 服务端身份核验失败，已拒绝信任命名管道:', reason)
      this.options.onSecurityFailure?.(reason)
      return {
        connected: false,
        outcome: 'security-failed',
        servicePid: null,
        exitCode: code,
        reason
      }
    }
    const reason = this.appendStderrHint(
      `Indexer service bridge exited prematurely with code ${code}, signal ${signal}`
    )
    this.lastError = reason
    this.setState('disconnected')
    return {
      connected: false,
      outcome: 'connect-error',
      servicePid: null,
      exitCode: code,
      reason
    }
  }

  private async verifyReadyAndPing(
    child: ChildProcess,
    detectedServicePid: number,
    readyTimeoutMs: number,
    isSettled: () => boolean,
    finish: (result: IndexerBridgeConnectResult) => void
  ): Promise<void> {
    if (this.child !== child || this.intentionallyStopped || isSettled()) return
    try {
      await this.sendRequest('ping', {}, readyTimeoutMs)
      if (this.child !== child || this.intentionallyStopped || isSettled()) return
      this.servicePid = detectedServicePid
      this.lastError = null
      this.degradedAt = null
      this.consecutiveHeartbeatFailures = 0
      this.setState('connected')
      this.startHeartbeat()
      finish({
        connected: true,
        outcome: 'connected',
        servicePid: detectedServicePid,
        exitCode: null,
        reason: null
      })
    } catch (pingErr) {
      if (this.child !== child || isSettled()) return
      const reason = this.appendStderrHint(`Indexer service bridge ping failed: ${formatError(pingErr)}`)
      this.lastError = reason
      this.cleanupChild(child, true)
      this.setState('disconnected')
      finish({
        connected: false,
        outcome: 'connect-error',
        servicePid: null,
        exitCode: null,
        reason
      })
    }
  }

  private async performConnect(): Promise<IndexerBridgeConnectResult> {
    const platform = this.options.platform ?? process.platform
    if (platform !== 'win32') {
      this.setState('unsupported')
      return {
        connected: false,
        outcome: 'unsupported',
        servicePid: null,
        exitCode: null,
        reason: 'Windows indexer service bridge is only supported on win32'
      }
    }

    this.intentionallyStopped = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    const binaryPath = this.options.resolveBinaryPath()
    if (!binaryPath) {
      const reason = 'Binary not found: ztools-indexer'
      this.lastError = reason
      this.setState('unavailable')
      return {
        connected: false,
        outcome: 'binary-not-found',
        servicePid: null,
        exitCode: null,
        reason
      }
    }

    this.setState('connecting')
    this.lastError = null
    this.stderrRing.clear()
    this.lastStderr = ''

    const bridgeArgs = [...(this.options.bridgeArgs ?? DEFAULT_INDEXER_BRIDGE_ARGS)]
    const readyTimeoutMs = this.options.readyTimeoutMs ?? 8000

    return new Promise<IndexerBridgeConnectResult>((resolve) => {
      let settled = false
      let readyReceived = false
      let stderrLineRemainder = ''
      let readyTimer: NodeJS.Timeout | null = null

      const finish = (result: IndexerBridgeConnectResult): void => {
        if (settled) return
        settled = true
        if (readyTimer) {
          clearTimeout(readyTimer)
          readyTimer = null
        }
        this.abortPendingConnect = null
        resolve(result)
      }

      this.abortPendingConnect = (abortErr: Error): void => {
        finish({
          connected: false,
          outcome: 'connect-error',
          servicePid: null,
          exitCode: null,
          reason: abortErr.message
        })
      }

      let child: ChildProcess
      try {
        child = spawn(binaryPath, bridgeArgs, {
          cwd: this.options.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: {
            ...process.env,
            [ZTOOLS_LOCALE_ENV_KEY]: getResolvedLocale()
          }
        })
      } catch (spawnErr) {
        const reason = `Failed to spawn indexer service bridge: ${formatError(spawnErr)}`
        this.lastError = reason
        this.setState('disconnected')
        finish({ connected: false, outcome: 'connect-error', servicePid: null, exitCode: null, reason })
        return
      }

      this.child = child
      this.bridgePid = child.pid ?? null
      this.servicePid = null

      if (!child.stdout || !child.stdin || !child.stderr) {
        this.cleanupChild(child, true)
        const reason = 'Failed to attach stdio pipes for indexer service bridge'
        this.lastError = reason
        this.setState('disconnected')
        finish({ connected: false, outcome: 'connect-error', servicePid: null, exitCode: null, reason })
        return
      }

      child.stdin.on('error', (err) => {
        if (this.child === child && !this.intentionallyStopped) {
          this.lastError = err.message
        }
      })
      child.stderr.on('error', (err) => {
        if (this.child === child && !this.intentionallyStopped) {
          this.lastError = err.message
        }
      })

      this.rl = readline.createInterface({ input: child.stdout })
      this.rl.on('line', (line) => {
        this.handleRpcLine(line)
      })

      // 持续消费 stderr：既写入 4KB 环形缓冲防死锁，又解析就绪 JSON 信号行
      child.stderr.on('data', (chunk: Buffer | string) => {
        if (this.child !== child) return
        this.lastStderr = this.stderrRing.append(chunk)
        if (readyReceived || settled) return

        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
        stderrLineRemainder += text
        const lines = stderrLineRemainder.split(/\r?\n/)
        stderrLineRemainder = lines.pop() ?? ''
        for (const rawLine of lines) {
          const ready = parseIndexerBridgeReadyLine(rawLine)
          if (ready) {
            readyReceived = true
            void this.verifyReadyAndPing(child, ready.servicePid, readyTimeoutMs, () => settled, finish)
            break
          }
        }
      })

      readyTimer = setTimeout(() => {
        readyTimer = null
        if (this.child !== child || settled) return
        const reason = this.appendStderrHint(
          `Indexer service bridge ready signal timed out after ${readyTimeoutMs}ms`
        )
        this.lastError = reason
        this.cleanupChild(child, true)
        this.setState('disconnected')
        finish({ connected: false, outcome: 'connect-error', servicePid: null, exitCode: null, reason })
      }, readyTimeoutMs)

      child.on('error', (err) => {
        if (this.child !== child) return
        const reason = this.appendStderrHint(`Indexer service bridge error: ${err.message}`)
        this.lastError = reason
        if (!settled) {
          this.cleanupChild(child, true)
          this.setState('disconnected')
          finish({ connected: false, outcome: 'connect-error', servicePid: null, exitCode: null, reason })
          return
        }
        this.handleUnexpectedDisconnect(null, null, reason)
      })

      child.on('exit', (code, signal) => {
        if (this.child !== child) return
        if (!settled) {
          this.cleanupChild(child, false)
          finish(this.classifyPrematureBridgeExit(code, signal))
          return
        }
        // 已就绪进入运行期后的退出事件
        this.handleBridgeExit(code, signal)
      })
    })
  }

  private handleRpcLine(line: string): void {
    if (!line || !line.trim()) return
    try {
      const msg = JSON.parse(line) as JsonRpcResponsePayload
      if (typeof msg.id === 'number' && this.pendingRequests.has(msg.id)) {
        const req = this.pendingRequests.get(msg.id)!
        this.pendingRequests.delete(msg.id)
        clearTimeout(req.timer)
        if (msg.error) {
          req.reject(new Error(`RPC Error [${msg.error.code}]: ${msg.error.message}`))
        } else {
          req.resolve(msg.result)
        }
      }
    } catch (parseErr) {
      // 忽略非 JSON-RPC 的杂散 stdout 行，同时记录诊断日志便于排查
      console.warn('[IndexerServiceClient] 忽略无法解析的 stdout 行:', formatError(parseErr))
    }
  }

  private handleBridgeExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.stopHeartbeat()
    if (this.rl) {
      this.rl.close()
      this.rl = null
    }
    this.child = null
    this.bridgePid = null
    this.servicePid = null

    if (this.intentionallyStopped) {
      this.setState('disconnected')
      return
    }

    const detail = this.appendStderrHint(
      `Indexer service bridge disconnected unexpectedly (code=${code}, signal=${signal})`
    )
    this.handleUnexpectedDisconnect(code, signal, detail)
  }

  private handleUnexpectedDisconnect(
    code: number | null,
    _signal: NodeJS.Signals | null,
    detail: string
  ): void {
    this.stopHeartbeat()
    this.clearPendingRequests(new Error(detail))
    if (this.child) {
      this.cleanupChild(this.child, true)
    }

    if (this.intentionallyStopped) {
      this.setState('disconnected')
      return
    }

    // 退出码 20：绝对 Fail-Fast，严禁自动重连或静默降级
    if (code === INDEXER_BRIDGE_EXIT_SECURITY_FAILED) {
      const reason = this.appendStderrHint(
        'SECURITY_FAIL_FAST: SCM indexer service identity verification failed during runtime (exit code 20)'
      )
      this.lastError = reason
      this.degradedAt = Date.now()
      this.setState('security-blocked')
      console.error('[IndexerServiceClient] [SECURITY] 运行期 SCM 服务端身份核验失败:', reason)
      this.options.onSecurityFailure?.(reason)
      return
    }

    // 退出码 10：服务不可用/被卸载，交由上层无感降级到本地侧车
    if (code === INDEXER_BRIDGE_EXIT_SERVICE_UNAVAILABLE) {
      const reason = this.appendStderrHint(
        'Windows indexer service became unavailable during runtime (exit code 10)'
      )
      this.lastError = reason
      this.setState('unavailable')
      this.options.onFallbackRequired?.(reason)
      return
    }

    if (
      this.serviceState === 'reconnecting' ||
      this.serviceState === 'degraded' ||
      this.serviceState === 'security-blocked'
    ) {
      return
    }

    this.lastError = detail
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.intentionallyStopped) return
    const now = Date.now()
    const windowMs = this.options.reconnectWindowMs ?? 60_000
    const maxReconnects = this.options.maxReconnectsWithinWindow ?? 5

    this.reconnectTimestamps = this.reconnectTimestamps.filter((ts) => now - ts < windowMs)
    this.reconnectTimestamps.push(now)
    this.reconnectCount += 1

    if (this.reconnectTimestamps.length > maxReconnects) {
      console.warn(
        `[IndexerServiceClient] 窗口内重连超限 (${maxReconnects}/${windowMs}ms)，进入 degraded 冷却态`
      )
      this.degradedAt = now
      this.setState('degraded')
      return
    }

    const baseDelayMs = this.options.reconnectBaseDelayMs ?? 500
    const backoffMs = Math.min(baseDelayMs * Math.pow(2, this.reconnectTimestamps.length - 1), 5000)
    console.info(
      `[IndexerServiceClient] 桥接断连，将在 ${backoffMs}ms 后执行第 ${this.reconnectTimestamps.length}/${maxReconnects} 次重连...`
    )
    this.setState('reconnecting')

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.intentionallyStopped) return
      void this.connect().then((res) => {
        if (this.intentionallyStopped) return
        if (res.connected) return
        if (res.outcome === 'security-failed') return
        if (res.outcome === 'service-unavailable') {
          this.options.onFallbackRequired?.(res.reason ?? 'Indexer service unavailable')
          return
        }
        // 非 10/20 的重连失败继续指数退避，直至恢复或进入 degraded
        this.scheduleReconnect()
      }).catch((err) => {
        console.error('[IndexerServiceClient] 重连调度异常:', formatError(err))
        if (!this.intentionallyStopped) {
          this.scheduleReconnect()
        }
      })
    }, backoffMs)
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    const intervalMs = this.options.heartbeatIntervalMs ?? 15_000
    const timeoutMs = this.options.heartbeatTimeoutMs ?? 5000
    const threshold = Math.max(1, this.options.heartbeatFailureThreshold ?? 3)

    this.heartbeatTimer = setInterval(() => {
      if (this.serviceState !== 'connected' || this.heartbeatInFlight || this.intentionallyStopped) {
        return
      }
      this.heartbeatInFlight = true
      void this.sendRequest('ping', {}, timeoutMs)
        .then(() => {
          this.consecutiveHeartbeatFailures = 0
        })
        .catch((err) => {
          if (this.serviceState !== 'connected' || this.intentionallyStopped) return
          this.consecutiveHeartbeatFailures += 1
          console.warn(
            `[IndexerServiceClient] 心跳失败 (${this.consecutiveHeartbeatFailures}/${threshold}):`,
            formatError(err)
          )
          if (this.consecutiveHeartbeatFailures >= threshold) {
            const reason = this.appendStderrHint(
              `Indexer service bridge heartbeat failed ${this.consecutiveHeartbeatFailures} consecutive times: ${formatError(err)}`
            )
            this.handleUnexpectedDisconnect(null, null, reason)
          }
        })
        .finally(() => {
          this.heartbeatInFlight = false
        })
    }, intervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.heartbeatInFlight = false
  }

  private cleanupChild(child: ChildProcess, terminate: boolean): void {
    if (this.child !== child) return
    if (this.rl) {
      this.rl.close()
      this.rl = null
    }
    const oldPid = child.pid ?? this.bridgePid
    this.child = null
    this.bridgePid = null
    this.servicePid = null
    // 立即释放所有在途 RPC 及其超时定时器，避免启动超时或异常退出残留挂起定时器
    this.clearPendingRequests(new Error('Indexer service bridge process cleaned up'))

    if (!terminate || hasExited(child)) return
    try {
      child.stdin?.end()
    } catch (err) {
      console.warn('[IndexerServiceClient] 关闭桥进程 stdin 失败:', formatError(err))
    }
    if (!child.killed && !hasExited(child)) {
      try {
        child.kill('SIGTERM')
      } catch (err) {
        console.warn('[IndexerServiceClient] 向桥进程发送 SIGTERM 失败:', formatError(err))
      }
    }
    if (oldPid) {
      void waitForExit(child, 300).then((exited) => {
        if (!exited && !hasExited(child)) {
          forceKillBridgeTree(oldPid)
        }
      })
    }
  }

  private async performStop(): Promise<IndexerBridgeStopOutcome> {
    const previousState = this.serviceState
    const child = this.child
    const pid = child?.pid ?? this.bridgePid
    const pendingAbort = this.abortPendingConnect
    this.abortPendingConnect = null

    this.intentionallyStopped = true
    this.stopHeartbeat()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.clearPendingRequests(new Error('Indexer service bridge stopped'))

    let exitMethod: IndexerBridgeStopOutcome['exitMethod'] = 'none'
    let forced = false
    let stopError: string | undefined

    if (child) {
      if (hasExited(child)) {
        exitMethod = 'already-exited'
      } else {
        // 服务模式下绝不发送 shutdown RPC：仅关闭桥进程 stdin/管道，保留后台服务 5 分钟空闲宽限期
        try {
          child.stdin?.end()
        } catch (err) {
          stopError = formatError(err)
        }
        const exitedOnEof = await waitForExit(child, 250)
        if (exitedOnEof) {
          exitMethod = 'stdin-eof'
        } else {
          if (!child.killed && !hasExited(child)) {
            try {
              child.kill('SIGTERM')
            } catch (err) {
              stopError = stopError ?? formatError(err)
            }
          }
          const exitedOnSigterm = await waitForExit(child, 400)
          if (exitedOnSigterm) {
            exitMethod = 'sigterm'
          } else {
            forced = true
            exitMethod = 'taskkill'
            const killed = pid ? forceKillBridgeTree(pid) : false
            if (!killed && !hasExited(child)) {
              stopError = stopError ?? 'Failed to force-terminate indexer service bridge process'
            }
          }
        }
      }
      if (this.child === child) {
        this.child = null
      }
    }

    if (this.rl) {
      this.rl.close()
      this.rl = null
    }

    this.bridgePid = null
    this.servicePid = null
    this.degradedAt = null
    this.consecutiveHeartbeatFailures = 0
    const platform = this.options.platform ?? process.platform
    this.setState(platform === 'win32' ? 'disconnected' : 'unsupported')
    pendingAbort?.(new Error('Indexer service bridge stopped during connect'))

    return {
      name: 'ztools-indexer-service-bridge',
      previousState,
      pid,
      exitMethod,
      forced,
      ...(stopError ? { error: stopError } : {})
    }
  }

  private clearPendingRequests(err: Error): void {
    for (const [, req] of this.pendingRequests) {
      clearTimeout(req.timer)
      req.reject(err)
    }
    this.pendingRequests.clear()
  }
}
