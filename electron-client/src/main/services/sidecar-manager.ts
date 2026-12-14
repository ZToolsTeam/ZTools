import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import readline from 'node:readline'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import type { SystemSearchFilesScope } from '../../contracts/method-params.js'
import {
  extractDirectoryScanTarget,
  extractSpotlightPrimaryTerm,
  filterSortAndPaginateFileRecords,
  hasAdvancedFileSearchSyntax,
  resolveContentTypeMask,
  type FileSearchOptions
} from './file-search-query.js'
import {
  listMacosApplications,
  scanDirectoryForSearch,
  scanLocalRecentFiles,
  searchFilesOnMacos
} from '../platform/macos/file-indexer.js'
import { getCachedStartMenuApplications } from '../platform/windows/start-menu-apps.js'
import {
  pasteToActiveWindowOnMac,
  setFrontmostWindowBounds,
  type MacosWindowBounds
} from '../platform/macos/window-controller.js'
import { expandSnippetMacros } from './snippets-service.js'
import { getResolvedLocale, ZTOOLS_LOCALE_ENV_KEY } from '../i18n/index.js'
import {
  INDEXER_BRIDGE_EXIT_SECURITY_FAILED,
  INDEXER_BRIDGE_EXIT_SERVICE_UNAVAILABLE,
  IndexerServiceClient,
  StderrRingBuffer,
  type IndexerServiceState
} from './indexer-service-client.js'

export {
  INDEXER_BRIDGE_EXIT_SECURITY_FAILED,
  INDEXER_BRIDGE_EXIT_SERVICE_UNAVAILABLE,
  type IndexerServiceState
}

export type SidecarState = 'stopped' | 'starting' | 'running' | 'restarting' | 'degraded'
export type IndexerMode = 'service' | 'sidecar' | 'degraded'

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: number | string
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse<T = unknown> {
  jsonrpc: '2.0'
  id: number | string
  result?: T
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

export interface ActiveWindowInfo {
  active: boolean
  hwnd: number
  title: string
  pid: number
  process_name: string
  process_path: string
}

export interface SelectedTextInfo {
  text: string
  source: string
}

/**
 * Windows 索引侧车返回的修改时间是 FILETIME（1601 年起的 100 纳秒数），换成毫秒时间戳；
 * 已经是毫秒（如 macOS / 本地扫描）的原样返回
 */
export function indexerMtimeToMs(value: unknown): number {
  const raw = Number(value)
  if (!Number.isFinite(raw) || raw <= 0) return 0
  if (raw < 1e15) return Math.round(raw)
  return Math.max(0, Math.round(raw / 10_000 - 11_644_473_600_000))
}

/** 全部可启动的程序：macOS 程序目录里的 .app，Windows 开始菜单里的快捷方式 */
async function listLaunchableApplications(): Promise<SearchFilesResult> {
  if (process.platform === 'darwin') return await listMacosApplications()
  const t0 = performance.now()
  const files = process.platform === 'win32' ? (await getCachedStartMenuApplications()).map(app => ({ ...app })) : []
  const elapsedMs = performance.now() - t0
  return {
    query: '',
    limit: files.length,
    files,
    count: files.length,
    total_matches: files.length,
    total_bytes: 0,
    elapsed_us: Math.round(elapsedMs * 1000),
    elapsed_ms: elapsedMs,
    total_indexed: files.length,
    source: process.platform === 'win32' ? 'windows-start-menu' : 'none',
    scope: 'applications'
  }
}

export interface BrowserUrlInfo {
  found: boolean
  url: string
  browser: string
}

export interface FileRecord {
  display_name?: string
  kind?: 'application'
  name: string
  path: string
  is_dir: boolean
  size: number
  mtime: number
  acronym: string
  pinyin: string
}

export interface SubdirStatRecord {
  name: string
  path: string
  fileCount: number
  sizeBytes: number
  file_count?: number | undefined
  total_bytes?: number | undefined
  mtime?: number | undefined
  /** 体积不是完整统计（扫描截断且独立体积统计超时 / 无权限） */
  approximate?: boolean | undefined
}

export interface SearchFilesResult {
  query?: string | undefined
  limit?: number | undefined
  offset?: number | undefined
  has_more?: boolean | undefined
  files: FileRecord[]
  count: number
  total_matches: number
  total_bytes?: number | undefined
  subdirs?: SubdirStatRecord[] | undefined
  elapsed_us: number
  elapsed_ms: number
  total_indexed: number
  degraded?: boolean | undefined
  source?: string | undefined
  /** Spotlight 查询超时或被新查询取消，只返回了已读到的部分结果 */
  partial?: boolean | undefined
  /** dir: 扫描达到条目上限停止，files / total_matches 只是已遍历部分 */
  truncated?: boolean | undefined
  /** dir: 扫描体积是近似值（截断后部分子目录体积未能完整统计） */
  approximate?: boolean | undefined
  /** dir: 部分路径读取失败时保留原因，仍返回已读到的结果 */
  scan_error?: string | undefined
  /** 按范围检索时回显实际使用的范围；旧版主进程不返回，界面据此判断能否在本地匹配程序 */
  scope?: SystemSearchFilesScope | undefined
  visited_entries?: number | undefined
  max_entries?: number | undefined
  /** 索引器后台是否仍在执行全盘/增量扫描 */
  indexing?: boolean | undefined
  /** 当前已纳入全盘索引的盘符/卷根列表 */
  indexed_drives?: string[] | undefined
}

export interface IndexPathResult {
  total_indexed: number
  scanner_used: string
  elapsed_ms: number
  indexed_drives?: string[] | undefined
}

export interface SyncDrivesResult {
  changed: boolean
  added_count: number
  removed_count: number
  total_indexed: number
  elapsed_ms: number
  indexed_drives?: string[] | undefined
}

export interface MockDatasetResult {
  total_indexed: number
  elapsed_ms: number
}

export interface IndexerStatsResult {
  total_indexed: number
  index_type: string
  indexing?: boolean | undefined
  indexed_drives?: string[] | undefined
}

export interface SidecarBinaryResolveContext {
  isPackaged?: boolean | undefined
  resourcesPath?: string | undefined
  appPath?: string | undefined
  cwd?: string | undefined
  platform?: NodeJS.Platform | undefined
  arch?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  defaultApp?: boolean | undefined
}

export interface SidecarProcessOptions {
  name: string
  binaryName: string
  fallbackBinaryName?: string | undefined
  args?: string[] | undefined
  cwd?: string | undefined
  handshakeTimeoutMs?: number | undefined
  startupRetryDelaysMs?: readonly number[] | undefined
  heartbeatIntervalMs?: number | undefined
  heartbeatTimeoutMs?: number | undefined
  heartbeatFailureThreshold?: number | undefined
  degradedCooldownMs?: number | undefined
  maxRestartsWithinWindow?: number | undefined
  restartWindowMs?: number | undefined
  resolveContext?: SidecarBinaryResolveContext | undefined
  onRestarted?: (() => void) | undefined
}

export interface SidecarStopOutcome {
  name: string
  previousState: SidecarState
  pid: number | null
  exitMethod: 'none' | 'already-exited' | 'rpc-shutdown' | 'stdin-eof' | 'sigterm' | 'taskkill'
  forced: boolean
  error?: string
}

export interface SidecarManagerStopReport {
  uiaccess: SidecarStopOutcome
  indexer: SidecarStopOutcome
}

export interface SidecarProcessStatus {
  state: SidecarState
  pid: number | null
  activeBinary: string | null
  usingFallback: boolean
  fallbackReason: string | null
  restarts: number
  lastError: string | null
  lastStderr: string
  degradedAt: number | null
}

export interface IndexerSidecarStatus extends SidecarProcessStatus {
  mode: IndexerMode
  serviceState: IndexerServiceState
  servicePid: number | null
  binaryPath: string | null
}

export interface IndexerRebuildOptions {
  targetPath?: string | undefined
  scanner?: 'auto' | 'usn' | 'directory' | undefined
  cachePath?: string | undefined
}

export interface IndexerRebuildResult {
  success: boolean
  recovered: boolean
  mode: IndexerMode
  state: SidecarState
  serviceState: IndexerServiceState
  totalIndexed: number
  indexedDrives: string[]
  scannerUsed: string
  elapsedMs: number
  lastError: string | null
}

/**
 * 校验目标文件是否为受控目录内的普通非符号链接文件：
 * - 先经 lstatSync 确认目标本身为普通文件且非符号链接；
 * - 再对比文件自身 realpathSync 与受控根目录 realpathSync 的包含关系，
 *   兼容 Windows 大小写、8.3 短路径及盘符挂载点/祖先目录链接，同时阻断子路径符号链接逃逸。
 */
export function isControlledRegularFile(filePath: string, allowedRoot?: string): boolean {
  try {
    const stats = fs.lstatSync(filePath)
    if (!stats.isFile() || stats.isSymbolicLink()) return false

    const canonicalFile = path.resolve(fs.realpathSync(filePath))
    const rootToCheck = allowedRoot ?? path.dirname(filePath)
    const canonicalRoot = path.resolve(fs.realpathSync(rootToCheck))

    const isWin = process.platform === 'win32'
    const normalizedFile = isWin ? canonicalFile.toLowerCase() : canonicalFile
    const normalizedRoot = isWin ? canonicalRoot.toLowerCase() : canonicalRoot
    const rootPrefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`

    if (!normalizedFile.startsWith(rootPrefix)) {
      return false
    }
    const relative = path.relative(normalizedRoot, normalizedFile)
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
  } catch (err) {
    // 路径不存在、无权限或断链统一按不可信拒绝
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false
    }
    return false
  }
}

/**
 * 解析侧车可执行文件路径：
 * - 打包态优先并仅从受控 resources/native/ 目录定位，避免命中 app.asar 虚拟路径或外部 cwd 劫持
 * - 开发态与单测态按构建输出目录及工作目录回退查找
 */
export function resolveSidecarBinaryPath(
  name: string,
  context: SidecarBinaryResolveContext = {}
): string | null {
  const env = context.env ?? process.env
  const envKey = `ZTOOLS_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_PATH`
  const envOverride = env[envKey]
  if (envOverride && fs.existsSync(envOverride)) {
    return envOverride
  }

  const platform = context.platform ?? process.platform
  const arch = context.arch ?? process.arch
  const isWin = platform === 'win32'
  const binName = isWin ? `${name}.exe` : name
  const resourcesPath = context.resourcesPath ?? process.resourcesPath
  const defaultApp = context.defaultApp ?? Boolean(process.defaultApp)
  const isPackaged =
    context.isPackaged ??
    (typeof resourcesPath === 'string' && resourcesPath.length > 0 && !defaultApp)

  const platformDirs = isWin
    ? ['win32-x64']
    : [`darwin-${arch}`, 'darwin-universal', 'darwin']

  if (isPackaged) {
    if (typeof resourcesPath !== 'string' || resourcesPath.length === 0) {
      return null
    }
    const allowedRoot = path.join(resourcesPath, 'native')
    const packagedCandidates = [
      path.join(allowedRoot, binName),
      ...platformDirs.map((dir) => path.join(allowedRoot, dir, 'bin', binName))
    ]
    for (const candidate of packagedCandidates) {
      if (isControlledRegularFile(candidate, allowedRoot)) {
        return candidate
      }
    }
    return null
  }

  const appRoot = context.appPath ?? path.resolve(__dirname, '..', '..', '..')
  const cwd = context.cwd ?? process.cwd()
  const devCandidates: string[] = []
  for (const dir of platformDirs) {
    devCandidates.push(
      path.join(appRoot, 'out', 'native', dir, 'bin', binName),
      path.join(appRoot, 'resources', 'native', dir, 'bin', binName),
      path.join(cwd, 'out', 'native', dir, 'bin', binName),
      path.join(cwd, 'electron-client', 'out', 'native', dir, 'bin', binName)
    )
  }
  if (!isWin) {
    devCandidates.push(
      path.join(appRoot, 'out', 'native', 'win32-x64', 'bin', `${name}.exe`),
      path.join(appRoot, 'resources', 'native', 'win32-x64', 'bin', `${name}.exe`),
      path.join(cwd, 'out', 'native', 'win32-x64', 'bin', `${name}.exe`),
      path.join(cwd, 'electron-client', 'out', 'native', 'win32-x64', 'bin', `${name}.exe`)
    )
  }

  for (const candidate of devCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

function normalizePathPrefix(targetPath: string): string {
  const resolved = path.win32.resolve(targetPath).toLowerCase()
  return resolved.endsWith('\\') ? resolved : `${resolved}\\`
}

/**
 * Windows 强制要求带 uiAccess="true" 清单的可执行文件必须位于系统受信任位置且签名有效。
 * 非受信任目录（例如便携版、非 Program Files 自定义路径）直接尝试 spawn 必然触发 EACCES。
 */
export function isTrustedWindowsUiAccessLocation(
  executablePath: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const normalizedTarget = path.win32.resolve(executablePath).toLowerCase()
  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows'
  const trustedRoots = [
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.ProgramW6432,
    path.win32.join(systemRoot, 'System32')
  ].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)

  return trustedRoots.some((root) => normalizedTarget.startsWith(normalizePathPrefix(root)))
}

function hasCustomSidecarPathOverride(
  binaryName: string,
  context: SidecarBinaryResolveContext = {}
): boolean {
  const env = context.env ?? process.env
  const envKey = `ZTOOLS_${binaryName.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_PATH`
  return Boolean(env[envKey])
}

function isPackagedContext(context: SidecarBinaryResolveContext = {}): boolean {
  const resourcesPath = context.resourcesPath ?? process.resourcesPath
  const defaultApp = context.defaultApp ?? Boolean(process.defaultApp)
  return (
    context.isPackaged ??
    (typeof resourcesPath === 'string' && resourcesPath.length > 0 && !defaultApp)
  )
}

function formatSidecarError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function hasProcessExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasProcessExited(child)) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const onExit = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.removeListener('exit', onExit)
      resolve(hasProcessExited(child))
    }, timeoutMs)
    child.once('exit', onExit)
  })
}

function forceKillProcessTree(pid: number): boolean {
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
  } catch {
    return false
  }
}

function isBinaryMissingError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
    return true
  }
  const message = formatSidecarError(err)
  return message.includes('Binary not found') || message.includes('ENOENT')
}

export class ManagedSidecarProcess {
  public state: SidecarState = 'stopped'
  public child: ChildProcess | null = null
  public pid: number | null = null
  public lastError: string | null = null
  public lastStderr = ''
  public degradedAt: number | null = null
  public activeBinary: string | null = null
  public usingFallback = false
  public fallbackReason: string | null = null
  public restartCount = 0

  private nextRequestId = 1
  private pendingRequests = new Map<number | string, {
    resolve: (res: unknown) => void
    reject: (err: Error) => void
    timer: NodeJS.Timeout
  }>()

  private stderrRing = new StderrRingBuffer(4096)
  private heartbeatTimer: NodeJS.Timeout | null = null
  private heartbeatInFlight = false
  private consecutiveHeartbeatFailures = 0
  private restartTimer: NodeJS.Timeout | null = null
  private handshakeTimer: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private restartTimestamps: number[] = []
  private intentionallyStopped = false
  private rl: readline.Interface | null = null
  private abortPendingSpawn: ((err: Error) => void) | null = null
  private startPromise: Promise<void> | null = null
  private stopPromise: Promise<SidecarStopOutcome> | null = null
  private recoveryPromise: Promise<boolean> | null = null

  constructor(public readonly options: SidecarProcessOptions) {}

  public canRecoverFromDegraded(now = Date.now()): boolean {
    if (this.intentionallyStopped) return false
    if (this.state !== 'degraded' || this.degradedAt === null) return false
    const cooldownMs = this.options.degradedCooldownMs ?? 60_000
    return now - this.degradedAt >= cooldownMs
  }

  public async tryRecoverFromDegraded(force = false): Promise<boolean> {
    if (this.intentionallyStopped) return false
    if (this.state === 'running') return true
    if (this.recoveryPromise) return this.recoveryPromise
    if (!force && !this.canRecoverFromDegraded()) return false

    this.recoveryPromise = (async () => {
      // 打破永久 degraded 死锁：重置重启窗口与连续心跳失败计数后重新拉起
      this.restartTimestamps = []
      this.consecutiveHeartbeatFailures = 0
      this.degradedAt = null
      await this.start()
      if (this.state === 'running' && !this.intentionallyStopped) {
        this.options.onRestarted?.()
        return true
      }
      return false
    })().finally(() => {
      this.recoveryPromise = null
    })
    return this.recoveryPromise
  }

  public async probeHealth(): Promise<boolean> {
    if (this.state !== 'running') return false
    const timeoutMs = this.options.heartbeatTimeoutMs ?? 5000
    try {
      await this.sendRequest('ping', {}, timeoutMs)
      this.consecutiveHeartbeatFailures = 0
      return true
    } catch (err) {
      console.warn(`[Sidecar:${this.options.name}] 唤醒健康探测失败:`, formatSidecarError(err))
      this.consecutiveHeartbeatFailures += 1
      const threshold = Math.max(1, this.options.heartbeatFailureThreshold ?? 3)
      if (this.consecutiveHeartbeatFailures >= threshold) {
        this.lastError = this.appendStderrHint(
          `Heartbeat probe failed ${this.consecutiveHeartbeatFailures} consecutive times: ${formatSidecarError(err)}`
        )
        this.handleUnexpectedExit()
      }
      return false
    }
  }

  public async start(): Promise<void> {
    if (this.stopPromise) {
      await this.stopPromise.catch((err) => {
        console.warn(`[Sidecar:${this.options.name}] 等待前一次停机完成时出现异常:`, formatSidecarError(err))
      })
    }
    if (this.startPromise) {
      return this.startPromise
    }
    if (this.state === 'running' || this.state === 'starting') return

    this.startPromise = this.performStart().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private appendStderrHint(message: string): string {
    const snippet = this.stderrRing.snippet()
    return snippet && !message.includes('stderr:') ? `${message} | stderr: ${snippet}` : message
  }

  private markDegraded(errorMessage: string | null): void {
    this.state = 'degraded'
    this.degradedAt = Date.now()
    this.activeBinary = null
    this.lastError = errorMessage ? this.appendStderrHint(errorMessage) : null
  }

  private sleepCancellable(delayMs: number): Promise<void> {
    if (delayMs <= 0 || this.intentionallyStopped) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const abort = (err: Error): void => {
        if (this.retryTimer) {
          clearTimeout(this.retryTimer)
          this.retryTimer = null
        }
        this.abortPendingSpawn = null
        reject(err)
      }
      this.abortPendingSpawn = abort
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        if (this.abortPendingSpawn === abort) {
          this.abortPendingSpawn = null
        }
        resolve()
      }, delayMs)
    })
  }

  private async spawnProcessWithRetry(executablePath: string, binaryLabel: string): Promise<void> {
    const retryDelays = this.options.startupRetryDelaysMs ?? [500, 1500]
    let attempt = 0
    while (true) {
      try {
        await this.spawnProcess(executablePath, binaryLabel)
        return
      } catch (err) {
        if (this.intentionallyStopped || isBinaryMissingError(err) || attempt >= retryDelays.length) {
          throw err
        }
        const delayMs = retryDelays[attempt]!
        attempt += 1
        console.warn(
          `[Sidecar:${this.options.name}] 启动/握手失败，将在 ${delayMs}ms 后执行第 ${attempt}/${retryDelays.length} 次指数退避重试:`,
          this.appendStderrHint(formatSidecarError(err))
        )
        await this.sleepCancellable(delayMs)
      }
    }
  }

  private async performStart(): Promise<void> {
    this.intentionallyStopped = false
    this.state = 'starting'
    this.lastError = null
    this.degradedAt = null
    this.activeBinary = null
    this.usingFallback = false
    this.fallbackReason = null
    this.consecutiveHeartbeatFailures = 0

    const resolveContext = this.options.resolveContext
    const platform = resolveContext?.platform ?? process.platform
    const env = resolveContext?.env ?? process.env
    const binaryPath = this.resolveBinaryPath(this.options.binaryName)
    const fallbackPath = this.options.fallbackBinaryName
      ? this.resolveBinaryPath(this.options.fallbackBinaryName)
      : null

    let primaryFailureReason: string | null = null

    // Windows 打包态若未安装在受信任系统目录，直接跳过必然触发 EACCES 的 uiAccess 试探并优雅降级
    const shouldSkipUntrustedUiAccess =
      platform === 'win32' &&
      this.options.binaryName === 'ztools-uiaccess' &&
      Boolean(this.options.fallbackBinaryName) &&
      Boolean(fallbackPath) &&
      Boolean(binaryPath) &&
      !hasCustomSidecarPathOverride(this.options.binaryName, resolveContext) &&
      isPackagedContext(resolveContext) &&
      !isTrustedWindowsUiAccessLocation(binaryPath!, env)

    if (shouldSkipUntrustedUiAccess) {
      primaryFailureReason = `untrusted-install-location: ${binaryPath}`
    } else if (binaryPath) {
      try {
        await this.spawnProcessWithRetry(binaryPath, this.options.binaryName)
        return
      } catch (err) {
        primaryFailureReason = this.appendStderrHint(formatSidecarError(err))
      }
    } else {
      primaryFailureReason = `Binary not found: ${this.options.binaryName}`
    }

    if (this.intentionallyStopped) {
      this.state = 'stopped'
      this.degradedAt = null
      return
    }

    // 主二进制缺失、不可信任或启动失败时尝试回退二进制，回退成功后清除陈旧 lastError 并保留降级原因
    if (this.options.fallbackBinaryName && fallbackPath && fallbackPath !== binaryPath) {
      try {
        await this.spawnProcessWithRetry(fallbackPath, this.options.fallbackBinaryName)
        this.usingFallback = true
        this.fallbackReason = primaryFailureReason
        this.lastError = null
        return
      } catch (fallbackErr) {
        if (this.intentionallyStopped) {
          this.state = 'stopped'
          this.degradedAt = null
          return
        }
        this.usingFallback = false
        this.fallbackReason = primaryFailureReason
        this.markDegraded(formatSidecarError(fallbackErr))
        return
      }
    }

    this.markDegraded(primaryFailureReason)
  }

  private resolveBinaryPath(name: string): string | null {
    return resolveSidecarBinaryPath(name, this.options.resolveContext)
  }

  private cleanupSpawnResources(child: ChildProcess): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
    if (this.child !== child) return
    if (this.rl) {
      this.rl.close()
      this.rl = null
    }
    if (!child.killed && !hasProcessExited(child)) {
      const oldPid = child.pid ?? this.pid
      try {
        child.kill('SIGTERM')
      } catch (err) {
        console.warn(`[Sidecar:${this.options.name}] 清理失败子进程 SIGTERM 异常:`, formatSidecarError(err))
      }
      if (oldPid) {
        void waitForChildExit(child, 300).then((exited) => {
          if (!exited && !hasProcessExited(child)) {
            forceKillProcessTree(oldPid)
          }
        })
      }
    }
    this.child = null
    this.pid = null
    this.activeBinary = null
  }

  private spawnProcess(executablePath: string, binaryLabel: string): Promise<void> {
    if (this.intentionallyStopped) {
      return Promise.reject(new Error('Sidecar stopped during startup'))
    }
    const handshakeTimeoutMs = this.options.handshakeTimeoutMs ?? 8000
    this.stderrRing.clear()
    this.lastStderr = ''

    return new Promise((resolve, reject) => {
      let settled = false
      const settleError = (err: unknown): void => {
        if (settled) return
        settled = true
        this.abortPendingSpawn = null
        reject(err)
      }
      const settleSuccess = (): void => {
        if (settled) return
        settled = true
        this.abortPendingSpawn = null
        resolve()
      }
      this.abortPendingSpawn = (abortErr: Error): void => {
        if (this.handshakeTimer) {
          clearTimeout(this.handshakeTimer)
          this.handshakeTimer = null
        }
        settleError(abortErr)
      }

      try {
        const sessionToken = crypto.randomBytes(24).toString('hex')
        const child = spawn(executablePath, this.options.args || [], {
          cwd: this.options.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: {
            ...process.env,
            ZTOOLS_SIDECAR_TOKEN: sessionToken,
            [ZTOOLS_LOCALE_ENV_KEY]: getResolvedLocale()
          }
        })

        this.child = child
        this.pid = child.pid ?? null

        // 持续消费 stderr 并保留最近 4KB 环形缓冲，消除 Windows 匿名管道写满死锁与排障盲区
        if (child.stderr) {
          child.stderr.on('data', (chunk: Buffer | string) => {
            if (this.child !== child) return
            this.lastStderr = this.stderrRing.append(chunk)
          })
          child.stderr.on('error', (err) => {
            if (this.child === child && !this.intentionallyStopped) {
              this.lastError = this.appendStderrHint(err.message)
            }
          })
        }

        child.on('error', (err) => {
          if (this.child !== child) return
          const detail = this.appendStderrHint(err.message)
          this.lastError = detail
          if (!settled) {
            this.cleanupSpawnResources(child)
            settleError(err)
          } else {
            this.handleUnexpectedExit()
          }
        })

        child.on('exit', (code, signal) => {
          if (this.child !== child) return
          if (!settled) {
            // 启动与握手尚未完成前的退出交回 performStart() 做重试/回退或 degraded 收敛，不调度后台重连定时器
            const detail = this.appendStderrHint(
              `Sidecar exited prematurely with code ${code}, signal ${signal}`
            )
            this.cleanupSpawnResources(child)
            settleError(new Error(detail))
            return
          }
          this.handleExit(code, signal)
        })

        if (!child.stdout || !child.stdin) {
          throw new Error('Failed to attach stdio pipes')
        }

        // 避免侧车瞬时退出后 stdin 写入触发未捕获 EPIPE / 流销毁异常
        child.stdin.on('error', (err) => {
          if (this.child === child && !this.intentionallyStopped) {
            this.lastError = this.appendStderrHint(err.message)
          }
        })

        this.rl = readline.createInterface({ input: child.stdout })
        this.rl.on('line', (line) => {
          this.handleRpcLine(line)
        })

        // 初始握手与 ping 探测（放宽冷启动超时至 8000ms，防止冷盘或高负载时误判超时）
        if (this.handshakeTimer) {
          clearTimeout(this.handshakeTimer)
          this.handshakeTimer = null
        }
        this.handshakeTimer = setTimeout(async () => {
          this.handshakeTimer = null
          if (this.child !== child || this.intentionallyStopped) {
            settleError(new Error('Sidecar spawn aborted before handshake'))
            return
          }
          try {
            await this.sendRequest('handshake', { token: sessionToken }, handshakeTimeoutMs)
            await this.sendRequest('ping', {}, handshakeTimeoutMs)
            if (this.child !== child || this.intentionallyStopped) {
              throw new Error('Sidecar stopped during handshake')
            }
            this.state = 'running'
            this.degradedAt = null
            this.activeBinary = binaryLabel
            this.lastError = null
            this.consecutiveHeartbeatFailures = 0
            this.startHeartbeat()
            settleSuccess()
          } catch (handshakeErr) {
            const detail = this.appendStderrHint(formatSidecarError(handshakeErr))
            this.lastError = detail
            this.cleanupSpawnResources(child)
            settleError(new Error(detail))
          }
        }, 100)
      } catch (err) {
        if (this.child) {
          this.cleanupSpawnResources(this.child)
        }
        settleError(err)
      }
    })
  }

  public async stop(): Promise<SidecarStopOutcome> {
    if (this.stopPromise) {
      return this.stopPromise
    }
    this.stopPromise = this.performStop().finally(() => {
      this.stopPromise = null
    })
    return this.stopPromise
  }

  private async performStop(): Promise<SidecarStopOutcome> {
    const previousState = this.state
    const child = this.child
    const pid = child?.pid ?? this.pid
    const hadPendingHandshake = Boolean(this.handshakeTimer) || previousState === 'starting'
    const pendingSpawnAbort = this.abortPendingSpawn
    this.abortPendingSpawn = null

    this.intentionallyStopped = true
    this.stopHeartbeat()
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.clearPendingRequests(new Error('Sidecar stopped'))

    let exitMethod: SidecarStopOutcome['exitMethod'] = 'none'
    let forced = false
    let stopError: string | undefined

    if (child) {
      if (hasProcessExited(child)) {
        exitMethod = 'already-exited'
      } else {
        // 尚未完成初始握手时不发 shutdown RPC 避免白等 1s 超时，直接走宽限终止
        let exitedGracefully = false
        if (!hadPendingHandshake) {
          try {
            await this.sendRequest('shutdown', {}, 1000).catch((err) => {
              console.warn(`[Sidecar:${this.options.name}] 停机 shutdown RPC 未返回:`, formatSidecarError(err))
            })
          } catch (err) {
            // 忽略停机 RPC 错误，继续走宽限等待与强杀兜底
            console.warn(`[Sidecar:${this.options.name}] 停机 shutdown RPC 抛出异常:`, formatSidecarError(err))
          }
          exitedGracefully = await waitForChildExit(child, 400)
        }
        if (exitedGracefully) {
          exitMethod = 'rpc-shutdown'
        } else {
          if (this.child === child && !child.killed && !hasProcessExited(child)) {
            try {
              child.kill('SIGTERM')
            } catch (err) {
              stopError = formatSidecarError(err)
            }
          }
          const exitedOnSigterm = await waitForChildExit(child, hadPendingHandshake ? 250 : 500)
          if (exitedOnSigterm) {
            exitMethod = 'sigterm'
          } else {
            forced = true
            exitMethod = 'taskkill'
            const killed = pid ? forceKillProcessTree(pid) : false
            if (!killed && !hasProcessExited(child)) {
              stopError = stopError || 'Failed to force-terminate sidecar process tree'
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

    this.state = 'stopped'
    this.degradedAt = null
    this.consecutiveHeartbeatFailures = 0
    this.pid = null
    this.activeBinary = null
    pendingSpawnAbort?.(new Error('Sidecar stopped during startup'))
    return {
      name: this.options.name,
      previousState,
      pid,
      exitMethod,
      forced,
      ...(stopError ? { error: stopError } : {})
    }
  }

  public async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }

  public sendRequest<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 5000): Promise<T> {
    if (this.state !== 'running' && this.state !== 'starting') {
      return Promise.reject(new Error(`Cannot send request, sidecar is in ${this.state} state`))
    }

    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error('Sidecar stdin is not writable'))
    }

    const id = this.nextRequestId++
    const req: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id)
        reject(new Error(`JSON-RPC request '${method}' timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pendingRequests.set(id, { resolve: resolve as (res: unknown) => void, reject, timer })

      try {
        const payload = JSON.stringify(req) + '\n'
        this.child!.stdin!.write(payload)
      } catch (writeErr) {
        clearTimeout(timer)
        this.pendingRequests.delete(id)
        reject(writeErr as Error)
      }
    })
  }

  private handleRpcLine(line: string) {
    if (!line || !line.trim()) return
    try {
      const msg: JsonRpcResponse = JSON.parse(line)
      if (msg.id !== undefined && this.pendingRequests.has(msg.id)) {
        const req = this.pendingRequests.get(msg.id)!
        this.pendingRequests.delete(msg.id)
        clearTimeout(req.timer)

        if (msg.error) {
          req.reject(new Error(`RPC Error [${msg.error.code}]: ${msg.error.message}`))
        } else {
          req.resolve(msg.result)
        }
      }
    } catch {
      // Ignore unparseable non-JSON-RPC lines
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null) {
    this.stopHeartbeat()
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
    if (this.rl) {
      this.rl.close()
      this.rl = null
    }
    this.pid = null
    this.child = null
    this.activeBinary = null

    if (this.intentionallyStopped) {
      this.state = 'stopped'
      this.degradedAt = null
      return
    }

    this.lastError = this.appendStderrHint(
      `Sidecar exited unexpectedly with code ${code}, signal ${signal}`
    )
    console.warn(`[Sidecar:${this.options.name}] 进程异常退出:`, this.lastError)
    this.handleUnexpectedExit()
  }

  private handleUnexpectedExit() {
    this.stopHeartbeat()
    this.clearPendingRequests(new Error('Sidecar process exited unexpectedly'))
    if (this.rl) {
      this.rl.close()
      this.rl = null
    }
    if (this.child) {
      const oldChild = this.child
      const oldPid = oldChild.pid ?? this.pid
      this.child = null
      this.pid = null
      this.activeBinary = null
      if (!oldChild.killed && !hasProcessExited(oldChild)) {
        try {
          oldChild.kill('SIGTERM')
        } catch (err) {
          // 记录 SIGTERM 发送异常，交由进程树强杀兜底
          console.warn(`[Sidecar:${this.options.name}] 发送 SIGTERM 异常:`, formatSidecarError(err))
        }
        // SIGTERM 若未能在短窗内结束子进程，则强杀整棵进程树防止孤儿残留
        if (oldPid) {
          void waitForChildExit(oldChild, 300).then((exited) => {
            if (!exited && !hasProcessExited(oldChild)) {
              forceKillProcessTree(oldPid)
            }
          })
        }
      }
    }

    if (this.intentionallyStopped || this.state === 'restarting' || this.state === 'degraded' || this.state === 'stopped') {
      return
    }

    const now = Date.now()
    const windowMs = this.options.restartWindowMs || 60000
    const maxRestarts = this.options.maxRestartsWithinWindow || 5

    this.restartTimestamps = this.restartTimestamps.filter(t => now - t < windowMs)
    this.restartTimestamps.push(now)
    this.restartCount++

    if (this.restartTimestamps.length > maxRestarts) {
      console.warn(
        `[Sidecar:${this.options.name}] Max restarts exceeded (${maxRestarts} within ${windowMs}ms). Degrading.`,
        this.lastStderr ? { lastStderr: this.stderrRing.snippet() } : undefined
      )
      this.markDegraded(this.lastError ?? `Max restarts exceeded (${maxRestarts} within ${windowMs}ms)`)
      return
    }

    const backoffMs = Math.min(500 * Math.pow(2, this.restartTimestamps.length - 1), 5000)
    console.info(`[Sidecar:${this.options.name}] Process crashed. Restarting in ${backoffMs}ms (attempt ${this.restartTimestamps.length}/${maxRestarts})...`)
    this.state = 'restarting'

    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
    }
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.intentionallyStopped) {
        this.start().then(() => {
          if (this.state === 'running' && !this.intentionallyStopped) {
            this.options.onRestarted?.()
          }
        }).catch(err => {
          console.error(`[Sidecar:${this.options.name}] Failed to auto-restart:`, err)
        })
      }
    }, backoffMs)
  }

  private startHeartbeat() {
    this.stopHeartbeat()
    const interval = this.options.heartbeatIntervalMs || 15000
    const pingTimeoutMs = this.options.heartbeatTimeoutMs ?? 5000
    const failureThreshold = Math.max(1, this.options.heartbeatFailureThreshold ?? 3)

    this.heartbeatTimer = setInterval(() => {
      if (this.state !== 'running' || this.heartbeatInFlight || this.intentionallyStopped) {
        return
      }
      this.heartbeatInFlight = true
      void this.sendRequest('ping', {}, pingTimeoutMs)
        .then(() => {
          this.consecutiveHeartbeatFailures = 0
        })
        .catch((err) => {
          if (this.state !== 'running' || this.intentionallyStopped) return
          this.consecutiveHeartbeatFailures += 1
          console.warn(
            `[Sidecar:${this.options.name}] Heartbeat failed (${this.consecutiveHeartbeatFailures}/${failureThreshold}):`,
            formatSidecarError(err)
          )
          if (this.consecutiveHeartbeatFailures >= failureThreshold) {
            this.lastError = this.appendStderrHint(
              `Heartbeat failed ${this.consecutiveHeartbeatFailures} consecutive times: ${formatSidecarError(err)}`
            )
            this.handleUnexpectedExit()
          }
        })
        .finally(() => {
          this.heartbeatInFlight = false
        })
    }, interval)
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.heartbeatInFlight = false
  }

  private clearPendingRequests(err: Error) {
    for (const [, req] of this.pendingRequests) {
      clearTimeout(req.timer)
      req.reject(err)
    }
    this.pendingRequests.clear()
  }
}

export interface SidecarManagerOptions {
  resolveContext?: SidecarBinaryResolveContext | undefined
  /** Windows 下是否优先探测并连接独立索引服务桥（默认 win32 启用） */
  enableIndexerServiceBridge?: boolean | undefined
  /** 覆盖服务桥参数（默认 ['--service-bridge', '--timeout-ms=5000']，便于测试注入脚本） */
  indexerServiceBridgeArgs?: readonly string[] | undefined
  /** 覆盖本地索引侧车启动参数（便于测试注入脚本） */
  indexerSidecarArgs?: string[] | undefined
  /** 冷启动握手与服务桥就绪超时（默认 8000ms） */
  handshakeTimeoutMs?: number | undefined
  /** 首次启动/握手失败指数退避重试间隔（默认 [500, 1500]） */
  startupRetryDelaysMs?: readonly number[] | undefined
  /** 心跳间隔（默认 15000ms） */
  heartbeatIntervalMs?: number | undefined
  /** 单次心跳 ping 超时（默认 5000ms） */
  heartbeatTimeoutMs?: number | undefined
  /** 连续心跳失败触发强杀重启的阈值（默认 3） */
  heartbeatFailureThreshold?: number | undefined
  /** degraded 状态懒恢复冷却时长（默认 60000ms） */
  degradedCooldownMs?: number | undefined
  /** 窗口内最大重启/重连次数（默认 5） */
  maxRestartsWithinWindow?: number | undefined
  /** 重启/重连统计窗口时长（默认 60000ms） */
  restartWindowMs?: number | undefined
  /** 服务桥断连重连基础退避延迟（默认 500ms） */
  reconnectBaseDelayMs?: number | undefined
}

function mapServiceStateToSidecarState(serviceState: IndexerServiceState): SidecarState {
  switch (serviceState) {
    case 'connected':
      return 'running'
    case 'connecting':
      return 'starting'
    case 'reconnecting':
      return 'restarting'
    case 'degraded':
    case 'security-blocked':
      return 'degraded'
    default:
      return 'stopped'
  }
}

export class SidecarManager {
  private readonly options: SidecarManagerOptions
  private uiaccessProcess: ManagedSidecarProcess
  private indexerProcess: ManagedSidecarProcess
  private indexerServiceClient: IndexerServiceClient

  private indexerMode: IndexerMode = 'degraded'
  private indexerSecurityBlocked = false
  private indexerFallbackReason: string | null = null
  private indexerLastError: string | null = null
  private indexerDegradedAt: number | null = null
  private indexerBinaryPath: string | null = null
  private indexerRecoveryPromise: Promise<boolean> | null = null
  private intentionallyStopped = false
  private indexerPausedForUpdate = false

  // In-memory fallback dataset for degraded indexer mode
  private fallbackFiles: FileRecord[] = []
  private pastedHistory: string[] = []
  private lastIndexRequest: { targetPath: string; scanner: 'auto' | 'usn' | 'directory'; cachePath?: string | undefined } | null = null

  constructor(options: SidecarManagerOptions = {}) {
    this.options = options
    const platform = options.resolveContext?.platform ?? process.platform

    this.uiaccessProcess = new ManagedSidecarProcess({
      name: 'ztools-uiaccess',
      binaryName: 'ztools-uiaccess',
      fallbackBinaryName: 'ztools-uiaccess-standard',
      handshakeTimeoutMs: options.handshakeTimeoutMs,
      startupRetryDelaysMs: options.startupRetryDelaysMs,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 15000,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 5000,
      heartbeatFailureThreshold: options.heartbeatFailureThreshold ?? 3,
      degradedCooldownMs: options.degradedCooldownMs ?? 60000,
      maxRestartsWithinWindow: options.maxRestartsWithinWindow,
      restartWindowMs: options.restartWindowMs,
      resolveContext: options.resolveContext
    })

    this.indexerProcess = new ManagedSidecarProcess({
      name: 'ztools-indexer',
      binaryName: 'ztools-indexer',
      args: options.indexerSidecarArgs,
      handshakeTimeoutMs: options.handshakeTimeoutMs,
      startupRetryDelaysMs: options.startupRetryDelaysMs,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 15000,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 5000,
      heartbeatFailureThreshold: options.heartbeatFailureThreshold ?? 3,
      degradedCooldownMs: options.degradedCooldownMs ?? 60000,
      maxRestartsWithinWindow: options.maxRestartsWithinWindow,
      restartWindowMs: options.restartWindowMs,
      resolveContext: options.resolveContext,
      onRestarted: () => {
        if (this.indexerMode !== 'service') {
          this.indexerMode = 'sidecar'
          this.indexerDegradedAt = null
          this.indexerLastError = null
        }
        // 索引侧车异常重启后内存索引已清空，自动按上次范围重建索引避免陷入永久空索引降级
        const req = this.lastIndexRequest
        if (req) {
          void this.indexPath(req.targetPath, req.scanner, req.cachePath).catch((err) => {
            console.warn('[SidecarManager] Auto re-index after crash recovery failed:', err)
          })
        }
      }
    })

    this.indexerServiceClient = new IndexerServiceClient({
      resolveBinaryPath: () => resolveSidecarBinaryPath('ztools-indexer', options.resolveContext),
      platform,
      bridgeArgs: options.indexerServiceBridgeArgs,
      readyTimeoutMs: options.handshakeTimeoutMs ?? 8000,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 15000,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? 5000,
      heartbeatFailureThreshold: options.heartbeatFailureThreshold ?? 3,
      maxReconnectsWithinWindow: options.maxRestartsWithinWindow ?? 5,
      reconnectWindowMs: options.restartWindowMs ?? 60000,
      reconnectBaseDelayMs: options.reconnectBaseDelayMs ?? 500,
      degradedCooldownMs: options.degradedCooldownMs ?? 60000,
      onSecurityFailure: (reason) => {
        this.indexerSecurityBlocked = true
        this.indexerMode = 'degraded'
        this.indexerDegradedAt = Date.now()
        this.indexerLastError = reason
      },
      onFallbackRequired: (reason) => {
        if (this.intentionallyStopped || this.indexerPausedForUpdate || this.indexerSecurityBlocked) return
        console.info('[SidecarManager] 索引服务运行期不可用，自动切换至本地侧车模式:', reason)
        this.indexerFallbackReason = reason
        void this.startLocalIndexerSidecar().catch((err) => {
          console.warn('[SidecarManager] 切换至本地索引侧车失败:', formatSidecarError(err))
        })
      },
      onStateChanged: (nextState) => {
        if (nextState === 'connected') {
          this.indexerMode = 'service'
          this.indexerSecurityBlocked = false
          this.indexerDegradedAt = null
          this.indexerLastError = null
        } else if (nextState === 'degraded' && this.indexerMode === 'service') {
          this.indexerMode = 'degraded'
          this.indexerDegradedAt = this.indexerServiceClient.degradedAt ?? Date.now()
          this.indexerLastError = this.indexerServiceClient.lastError
        }
      }
    })
  }

  public getPastedHistory(): readonly string[] {
    return [...this.pastedHistory]
  }

  public setFallbackFiles(files: readonly FileRecord[]): void {
    this.fallbackFiles = [...files]
  }

  private shouldUseServiceBridge(): boolean {
    const platform = this.options.resolveContext?.platform ?? process.platform
    if (platform !== 'win32') return false
    return this.options.enableIndexerServiceBridge !== false
  }

  private async startLocalIndexerSidecar(): Promise<void> {
    if (this.intentionallyStopped || this.indexerPausedForUpdate) return
    await this.indexerProcess.start()
    if (this.intentionallyStopped || this.indexerPausedForUpdate) {
      await this.indexerProcess.stop()
      return
    }
    if (this.indexerProcess.state === 'running') {
      this.indexerMode = 'sidecar'
      this.indexerDegradedAt = null
      this.indexerLastError = null
    } else {
      this.indexerMode = 'degraded'
      this.indexerDegradedAt = this.indexerProcess.degradedAt ?? Date.now()
      this.indexerLastError = this.indexerProcess.lastError
    }
  }

  private async startIndexer(): Promise<void> {
    if (this.indexerPausedForUpdate) return
    this.intentionallyStopped = false
    this.indexerBinaryPath = resolveSidecarBinaryPath('ztools-indexer', this.options.resolveContext)

    if (this.shouldUseServiceBridge() && this.indexerBinaryPath) {
      const bridgeResult = await this.indexerServiceClient.connect()
      if (this.intentionallyStopped || this.indexerPausedForUpdate) {
        await this.indexerServiceClient.stop()
        return
      }

      if (bridgeResult.connected) {
        this.indexerMode = 'service'
        this.indexerSecurityBlocked = false
        this.indexerFallbackReason = null
        this.indexerDegradedAt = null
        this.indexerLastError = null
        return
      }

      if (bridgeResult.outcome === 'security-failed') {
        // 退出码 20：SCM 服务端身份核验失败，严格 Fail-Fast，严禁静默当作普通未安装降级
        this.indexerMode = 'degraded'
        this.indexerSecurityBlocked = true
        this.indexerDegradedAt = this.indexerServiceClient.degradedAt ?? Date.now()
        this.indexerLastError = bridgeResult.reason
        console.error(
          '[SidecarManager] [SECURITY] 索引服务 SCM 身份核验失败（退出码 20），已阻断连接并保留高优先级安全告警:',
          bridgeResult.reason
        )
        return
      }

      if (bridgeResult.outcome === 'service-unavailable') {
        // 退出码 10：服务未安装或普通用户无 SERVICE_START 权限，无感降级到本地侧车模式
        this.indexerFallbackReason = bridgeResult.reason
        console.info('[SidecarManager] Windows 索引服务不可用（退出码 10），自动降级至本地侧车模式')
      } else if (bridgeResult.reason) {
        this.indexerFallbackReason = bridgeResult.reason
        console.warn('[SidecarManager] Windows 索引服务桥连接失败，回退至本地侧车模式:', bridgeResult.reason)
      }
    }

    await this.startLocalIndexerSidecar()
  }

  public async startAll(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return
    this.intentionallyStopped = false
    await Promise.allSettled([
      this.uiaccessProcess.start(),
      this.startIndexer()
    ])
    if (signal?.aborted) {
      await this.stop()
    }
  }

  /**
   * 应用触发外部更新器交接前暂停索引服务桥接与本地侧车：
   * 关闭桥进程并取消自动重连定时器，防止卸载器停止 ZToolsIndexerService 时被客户端再次按需唤醒。
   */
  public async pauseIndexerForAppUpdate(): Promise<void> {
    this.indexerPausedForUpdate = true
    await Promise.all([
      this.indexerServiceClient.stop(),
      this.indexerProcess.stop()
    ])
  }

  /**
   * 更新交接中止（如用户取消 UAC 或更新器异常退出）后恢复索引服务连接。
   */
  public async resumeIndexerAfterAppUpdate(): Promise<void> {
    if (!this.indexerPausedForUpdate) return
    this.indexerPausedForUpdate = false
    if (this.intentionallyStopped) return
    await this.startIndexer()
  }

  public async stop(): Promise<SidecarManagerStopReport> {
    this.intentionallyStopped = true
    this.indexerPausedForUpdate = false
    const usingServiceBridge =
      this.indexerMode === 'service' ||
      this.indexerServiceClient.serviceState === 'connected' ||
      this.indexerServiceClient.serviceState === 'connecting' ||
      this.indexerServiceClient.serviceState === 'reconnecting'

    const [uiaccess, serviceOutcome, sidecarOutcome] = await Promise.all([
      this.uiaccessProcess.stop(),
      this.indexerServiceClient.stop(),
      this.indexerProcess.stop()
    ])

    const indexer: SidecarStopOutcome = usingServiceBridge
      ? {
          name: 'ztools-indexer',
          previousState: mapServiceStateToSidecarState(serviceOutcome.previousState),
          pid: serviceOutcome.pid,
          exitMethod: serviceOutcome.exitMethod,
          forced: serviceOutcome.forced,
          ...(serviceOutcome.error ? { error: serviceOutcome.error } : {})
        }
      : sidecarOutcome

    this.indexerMode = 'degraded'
    this.indexerDegradedAt = null
    return { uiaccess, indexer }
  }

  private isIndexerRunning(): boolean {
    if (this.indexerMode === 'service') {
      return this.indexerServiceClient.isConnected
    }
    if (this.indexerMode === 'sidecar') {
      return this.indexerProcess.state === 'running'
    }
    return false
  }

  private sendIndexerRequest<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 5000
  ): Promise<T> {
    if (this.indexerMode === 'service' && this.indexerServiceClient.isConnected) {
      return this.indexerServiceClient.sendRequest<T>(method, params, timeoutMs)
    }
    if (this.indexerMode === 'sidecar' && this.indexerProcess.state === 'running') {
      return this.indexerProcess.sendRequest<T>(method, params, timeoutMs)
    }
    return Promise.reject(new Error(`Indexer is not running (mode=${this.indexerMode})`))
  }

  private getEffectiveIndexerDegradedAt(): number | null {
    if (this.indexerDegradedAt !== null) return this.indexerDegradedAt
    if (this.indexerProcess.state === 'degraded' && this.indexerProcess.degradedAt !== null) {
      return this.indexerProcess.degradedAt
    }
    if (this.indexerServiceClient.serviceState === 'degraded' && this.indexerServiceClient.degradedAt !== null) {
      return this.indexerServiceClient.degradedAt
    }
    return null
  }

  public canRecoverIndexerFromDegraded(now = Date.now()): boolean {
    if (this.intentionallyStopped || this.isIndexerRunning()) return false
    if (this.indexerSecurityBlocked) return false
    const status = this.getStatus().indexer
    if (status.state !== 'degraded') return false
    const degradedAt = this.getEffectiveIndexerDegradedAt()
    if (degradedAt === null) return false
    const cooldownMs = this.options.degradedCooldownMs ?? 60_000
    return now - degradedAt >= cooldownMs
  }

  public async tryRecoverIndexerFromDegraded(force = false): Promise<boolean> {
    if (this.intentionallyStopped || this.indexerPausedForUpdate) return false
    if (this.isIndexerRunning()) return true
    if (this.indexerSecurityBlocked && !force) return false
    if (this.indexerRecoveryPromise) return this.indexerRecoveryPromise
    if (!force && !this.canRecoverIndexerFromDegraded()) return false

    const wasSecurityBlocked = this.indexerSecurityBlocked
    this.indexerRecoveryPromise = (async () => {
      console.info(`[SidecarManager] 开始尝试恢复降级态索引引擎 (force=${force})`)
      this.indexerDegradedAt = null
      this.indexerLastError = null

      if (this.shouldUseServiceBridge() && resolveSidecarBinaryPath('ztools-indexer', this.options.resolveContext)) {
        const res = await this.indexerServiceClient.tryRecoverFromDegraded(true)
        if (this.intentionallyStopped || this.indexerPausedForUpdate) {
          await this.indexerServiceClient.stop()
          return false
        }
        if (res.connected) {
          this.indexerMode = 'service'
          this.indexerSecurityBlocked = false
          this.indexerFallbackReason = null
          this.indexerLastError = null
          return true
        }
        if (res.outcome === 'security-failed' || wasSecurityBlocked) {
          // 曾命中退出码 20 安全阻断且未重新通过 SCM 身份核验，严禁降级到本地侧车掩盖安全告警
          this.indexerMode = 'degraded'
          this.indexerSecurityBlocked = true
          this.indexerDegradedAt = this.indexerServiceClient.degradedAt ?? Date.now()
          this.indexerLastError = res.reason ?? this.indexerServiceClient.lastError
          return false
        }
        if (res.reason) {
          this.indexerFallbackReason = res.reason
        }
      } else if (wasSecurityBlocked) {
        this.indexerMode = 'degraded'
        this.indexerSecurityBlocked = true
        this.indexerDegradedAt = Date.now()
        this.indexerLastError = 'Indexer service bridge unavailable while security-blocked'
        return false
      }

      const recovered = await this.indexerProcess.tryRecoverFromDegraded(true)
      if (this.intentionallyStopped || this.indexerPausedForUpdate) {
        await this.indexerProcess.stop()
        return false
      }
      if (recovered && this.indexerProcess.state === 'running') {
        this.indexerMode = 'sidecar'
        this.indexerDegradedAt = null
        this.indexerLastError = null
        return true
      }

      this.indexerMode = 'degraded'
      this.indexerDegradedAt = this.indexerProcess.degradedAt ?? Date.now()
      this.indexerLastError = this.indexerProcess.lastError
      return false
    })().finally(() => {
      this.indexerRecoveryPromise = null
    })

    return this.indexerRecoveryPromise
  }

  /**
   * 系统从休眠/睡眠唤醒时的侧车自愈钩子：
   * - 若侧车处于 degraded 且冷却期已满，自动尝试恢复；
   * - 若处于运行态，发送轻量 ping 探测管道活性，及时发现休眠导致的半开断连。
   */
  public async onSystemResume(): Promise<void> {
    if (this.intentionallyStopped) return

    const tasks: Promise<unknown>[] = []
    if (this.uiaccessProcess.canRecoverFromDegraded()) {
      tasks.push(this.uiaccessProcess.tryRecoverFromDegraded())
    } else if (this.uiaccessProcess.state === 'running') {
      tasks.push(this.uiaccessProcess.probeHealth())
    }

    if (!this.indexerPausedForUpdate) {
      if (this.canRecoverIndexerFromDegraded()) {
        tasks.push(this.tryRecoverIndexerFromDegraded())
      } else if (this.indexerMode === 'service' && this.indexerServiceClient.isConnected) {
        tasks.push(this.indexerServiceClient.probeHealth())
      } else if (this.indexerMode === 'sidecar' && this.indexerProcess.state === 'running') {
        tasks.push(this.indexerProcess.probeHealth())
      }
    }

    await Promise.allSettled(tasks)
  }

  /**
   * 手动触发索引器恢复或全盘重建（供诊断 IPC `system_indexer_rebuild` 调用）：
   * - 若当前未运行（含 degraded），先强制尝试恢复服务连接或重启本地侧车；
   * - 若恢复后仍未运行，如实返回 success: false 与真实错误原因，绝不伪造成功；
   * - 若处于运行态（含 service 与 sidecar 模式），调用 indexPath 触发重建并返回真实统计。
   */
  public async rebuildIndex(options: IndexerRebuildOptions = {}): Promise<IndexerRebuildResult> {
    const platform = this.options.resolveContext?.platform ?? process.platform
    const targetPath = options.targetPath?.trim() || (platform === 'win32' ? '*' : os.homedir())
    const scanner = options.scanner ?? 'auto'

    let recovered = false
    if (!this.isIndexerRunning()) {
      recovered = await this.tryRecoverIndexerFromDegraded(true)
    }

    const currentStatus = this.getStatus().indexer
    if (!this.isIndexerRunning()) {
      return {
        success: false,
        recovered,
        mode: currentStatus.mode,
        state: currentStatus.state,
        serviceState: currentStatus.serviceState,
        totalIndexed: 0,
        indexedDrives: [],
        scannerUsed: 'degraded_unindexed',
        elapsedMs: 0,
        lastError: currentStatus.lastError ?? 'Indexer is unavailable'
      }
    }

    // service 模式由服务内部自行持久化至 %ProgramData%\ZTools\Indexer\file-index.zidx，无需传客户端 cachePath
    const effectiveCachePath = currentStatus.mode === 'service' ? undefined : options.cachePath
    const res = await this.indexPath(targetPath, scanner, effectiveCachePath)
    const afterStatus = this.getStatus().indexer
    const succeeded = res.scanner_used !== 'degraded_unindexed'
    return {
      success: succeeded,
      recovered,
      mode: afterStatus.mode,
      state: afterStatus.state,
      serviceState: afterStatus.serviceState,
      totalIndexed: res.total_indexed,
      indexedDrives: Array.isArray(res.indexed_drives) ? [...res.indexed_drives] : [],
      scannerUsed: res.scanner_used,
      elapsedMs: res.elapsed_ms,
      lastError: succeeded ? null : (afterStatus.lastError ?? 'Index rebuild did not execute on native indexer')
    }
  }

  public getStatus(): { uiaccess: SidecarProcessStatus; indexer: IndexerSidecarStatus } {
    const uiaccess: SidecarProcessStatus = {
      state: this.uiaccessProcess.state,
      pid: this.uiaccessProcess.pid,
      activeBinary: this.uiaccessProcess.activeBinary,
      usingFallback: this.uiaccessProcess.usingFallback,
      fallbackReason: this.uiaccessProcess.fallbackReason,
      restarts: this.uiaccessProcess.restartCount,
      lastError: this.uiaccessProcess.lastError,
      lastStderr: this.uiaccessProcess.lastStderr,
      degradedAt: this.uiaccessProcess.degradedAt
    }

    const serviceState = this.indexerServiceClient.serviceState

    if (this.indexerSecurityBlocked || serviceState === 'security-blocked') {
      return {
        uiaccess,
        indexer: {
          mode: 'degraded',
          state: 'degraded',
          serviceState: 'security-blocked',
          pid: null,
          servicePid: null,
          activeBinary: null,
          usingFallback: false,
          fallbackReason: null,
          restarts: this.indexerServiceClient.reconnectCount,
          lastError: this.indexerLastError ?? this.indexerServiceClient.lastError,
          lastStderr: this.indexerServiceClient.lastStderr,
          degradedAt: this.indexerDegradedAt ?? this.indexerServiceClient.degradedAt,
          binaryPath: this.indexerBinaryPath
        }
      }
    }

    if (this.indexerMode === 'service' || (this.indexerProcess.state === 'stopped' && serviceState === 'degraded')) {
      const mappedState = mapServiceStateToSidecarState(serviceState)
      const effectiveMode: IndexerMode = mappedState === 'degraded' ? 'degraded' : 'service'
      return {
        uiaccess,
        indexer: {
          mode: effectiveMode,
          state: mappedState,
          serviceState,
          pid: this.indexerServiceClient.bridgePid,
          servicePid: this.indexerServiceClient.servicePid,
          activeBinary: this.indexerServiceClient.isConnected ? 'ztools-indexer' : null,
          usingFallback: false,
          fallbackReason: null,
          restarts: this.indexerServiceClient.reconnectCount,
          lastError: this.indexerServiceClient.lastError ?? this.indexerLastError,
          lastStderr: this.indexerServiceClient.lastStderr,
          degradedAt: this.indexerServiceClient.degradedAt ?? this.indexerDegradedAt,
          binaryPath: this.indexerBinaryPath
        }
      }
    }

    const procState = this.indexerProcess.state
    const effectiveMode: IndexerMode =
      procState === 'running' || procState === 'starting' || procState === 'restarting'
        ? 'sidecar'
        : 'degraded'

    return {
      uiaccess,
      indexer: {
        mode: effectiveMode,
        state: procState,
        serviceState,
        pid: this.indexerProcess.pid,
        servicePid: null,
        activeBinary: this.indexerProcess.activeBinary,
        usingFallback: Boolean(this.indexerFallbackReason) || this.indexerProcess.usingFallback,
        fallbackReason: this.indexerFallbackReason ?? this.indexerProcess.fallbackReason,
        restarts: this.indexerProcess.restartCount,
        lastError: this.indexerProcess.lastError ?? this.indexerLastError,
        lastStderr: this.indexerProcess.lastStderr || this.indexerServiceClient.lastStderr,
        degradedAt: this.indexerProcess.degradedAt ?? this.indexerDegradedAt,
        binaryPath: this.indexerBinaryPath
      }
    }
  }

  // --- UIAccess Methods with Graceful Degradation ---

  public async getActiveWindow(): Promise<ActiveWindowInfo> {
    if (this.uiaccessProcess.state === 'running') {
      try {
        return await this.uiaccessProcess.sendRequest<ActiveWindowInfo>('get_active_window', {})
      } catch (err) {
        console.warn('[SidecarManager] getActiveWindow RPC failed, falling back:', err)
      }
    }
    // Degraded fallback
    return {
      active: false,
      hwnd: 0,
      title: '',
      pid: 0,
      process_name: '',
      process_path: ''
    }
  }

  public async getSelectedText(): Promise<SelectedTextInfo> {
    if (this.uiaccessProcess.state === 'running') {
      try {
        return await this.uiaccessProcess.sendRequest<SelectedTextInfo>('get_selected_text', {})
      } catch (err) {
        console.warn('[SidecarManager] getSelectedText RPC failed, falling back:', err)
      }
    }
    // Degraded fallback
    return {
      text: '',
      source: 'degraded_fallback'
    }
  }

  public async getBrowserUrl(): Promise<BrowserUrlInfo> {
    if (this.uiaccessProcess.state === 'running') {
      try {
        return await this.uiaccessProcess.sendRequest<BrowserUrlInfo>('get_browser_url', {})
      } catch (err) {
        console.warn('[SidecarManager] getBrowserUrl RPC failed, falling back:', err)
      }
    }
    // Degraded fallback
    return {
      found: false,
      url: '',
      browser: 'none'
    }
  }

  public async setMockState(state: Record<string, unknown>): Promise<boolean> {
    if (this.uiaccessProcess.state === 'running') {
      return await this.uiaccessProcess.sendRequest<boolean>('set_mock_state', state)
    }
    return false
  }

  public async manageWindow(
    action: string,
    bounds?: MacosWindowBounds,
    target?: { hwnd: number; pid: number }
  ): Promise<{
    success: boolean
    action: string
    rect?: MacosWindowBounds
    previousRect?: MacosWindowBounds
    monitor?: MacosWindowBounds
    error?: string
    errorCode?: string
  }> {
    if (this.uiaccessProcess.state === 'running') {
      try {
        const rpcRes = await this.uiaccessProcess.sendRequest<{
          success?: boolean
          action?: string
          rect?: unknown
          previousRect?: unknown
          monitor?: unknown
          error?: string
          errorCode?: string
        }>('manage_window', {
          action,
          host_pid: process.pid,
          ...(target ? { target_hwnd: target.hwnd, target_pid: target.pid } : {}),
          ...(bounds ? { bounds } : {})
        })
        const parseBounds = (raw: unknown): MacosWindowBounds | undefined => {
          if (!raw || typeof raw !== 'object') return undefined
          const rec = raw as Record<string, unknown>
          const x = Number(rec.x)
          const y = Number(rec.y)
          const width = Number(rec.width)
          const height = Number(rec.height)
          if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
            return undefined
          }
          return { x, y, width, height }
        }
        const rect = parseBounds(rpcRes?.rect)
        const previousRect = parseBounds(rpcRes?.previousRect)
        const monitor = parseBounds(rpcRes?.monitor)
        return {
          success: rpcRes?.success === true,
          action: typeof rpcRes?.action === 'string' ? rpcRes.action : action,
          ...(rect ? { rect } : {}),
          ...(previousRect ? { previousRect } : {}),
          ...(monitor ? { monitor } : {}),
          ...(typeof rpcRes?.error === 'string' && rpcRes.error ? { error: rpcRes.error } : {}),
          ...(typeof rpcRes?.errorCode === 'string' && rpcRes.errorCode ? { errorCode: rpcRes.errorCode } : {})
        }
      } catch (err: unknown) {
        console.warn('[SidecarManager] manage_window RPC failed:', err)
        return { success: false, action, error: err instanceof Error ? err.message : String(err) }
      }
    }

    if (process.platform === 'darwin') {
      const targetBounds = bounds ?? { x: 100, y: 80, width: 1200, height: 800 }
      const macRes = await setFrontmostWindowBounds(targetBounds, action)
      return {
        success: macRes.success,
        action,
        ...(macRes.rect ? { rect: macRes.rect } : bounds ? { rect: bounds } : {}),
        ...(macRes.error ? { error: macRes.error } : {}),
        ...(macRes.errorCode ? { errorCode: macRes.errorCode } : {})
      }
    }

    return {
      success: false,
      action,
      ...(bounds ? { rect: bounds } : {}),
      error: 'UIAccess sidecar is not running'
    }
  }

  public async setSnippets(snippets: unknown[]): Promise<unknown> {
    if (this.uiaccessProcess.state === 'running') {
      try {
        return await this.uiaccessProcess.sendRequest('set_snippets', { snippets })
      } catch (err: unknown) {
        console.warn('[SidecarManager] set_snippets RPC failed:', err)
      }
    }
    return { success: false, count: Array.isArray(snippets) ? snippets.length : 0 }
  }

  public async pasteToActive(targetHwnd = 0): Promise<{ success: boolean }> {
    if (this.uiaccessProcess.state === 'running') {
      try {
        return await this.uiaccessProcess.sendRequest<{ success: boolean }>('paste_to_active', { target_hwnd: targetHwnd })
      } catch (err: unknown) {
        console.warn('[SidecarManager] paste_to_active RPC failed:', err)
      }
    }
    if (process.platform === 'darwin') {
      const lastText = this.pastedHistory[this.pastedHistory.length - 1] ?? ''
      const res = await pasteToActiveWindowOnMac(lastText, 0)
      return { success: res.success }
    }
    return { success: false }
  }

  public async pasteToActiveWindow(
    text: string,
    targetHwnd = 0
  ): Promise<{ success: boolean; pasted: string; error?: string; errorCode?: string }> {
    const safeText = String(text ?? '')
    this.pastedHistory.push(safeText)
    if (this.pastedHistory.length > 200) {
      this.pastedHistory.shift()
    }

    if (this.uiaccessProcess.state === 'running') {
      try {
        const rpcRes = await this.uiaccessProcess.sendRequest<{ success: boolean }>('paste_to_active', {
          text: safeText,
          target_hwnd: targetHwnd
        })
        return { success: Boolean(rpcRes?.success), pasted: safeText }
      } catch (err: unknown) {
        console.warn('[SidecarManager] pasteToActiveWindow RPC failed:', err)
      }
    }

    if (process.platform === 'darwin') {
      const macRes = await pasteToActiveWindowOnMac(safeText, 0)
      return {
        success: macRes.success,
        pasted: safeText,
        ...(macRes.error ? { error: macRes.error } : {}),
        ...(macRes.errorCode ? { errorCode: macRes.errorCode } : {})
      }
    }

    return {
      success: false,
      pasted: safeText,
      error: 'UIAccess sidecar is not running'
    }
  }

  public async expandSnippet(
    keyword: string,
    content: string,
    clipboard = ''
  ): Promise<{
    success: boolean
    expanded: string
    backspaces: number
    cursorOffset: number
    error?: string
    errorCode?: string
  }> {
    const { expanded, cursorOffset } = expandSnippetMacros(String(content ?? ''), {
      clipboard,
      now: new Date()
    })
    const backspaces = String(keyword ?? '').length

    this.pastedHistory.push(expanded)
    if (this.pastedHistory.length > 200) {
      this.pastedHistory.shift()
    }

    if (this.uiaccessProcess.state === 'running') {
      try {
        await this.uiaccessProcess.sendRequest('expand_snippet', {
          keyword,
          content: expanded,
          backspaces,
          cursor_offset: cursorOffset
        })
        return { success: true, expanded, backspaces, cursorOffset }
      } catch (err: unknown) {
        console.warn('[SidecarManager] expandSnippet RPC failed:', err)
      }
    }

    if (process.platform === 'darwin') {
      const macRes = await pasteToActiveWindowOnMac(expanded, cursorOffset)
      return {
        success: macRes.success,
        expanded,
        backspaces,
        cursorOffset,
        ...(macRes.error ? { error: macRes.error } : {}),
        ...(macRes.errorCode ? { errorCode: macRes.errorCode } : {})
      }
    }

    return {
      success: false,
      expanded,
      backspaces,
      cursorOffset,
      error: 'UIAccess sidecar is not running'
    }
  }

  public async trimProcessMemory(pid = 0): Promise<{ success: boolean; pid: number; trimmed: boolean }> {
    if (this.uiaccessProcess.state === 'running') {
      try {
        return await this.uiaccessProcess.sendRequest<{ success: boolean; pid: number; trimmed: boolean }>('trim_process_memory', { pid })
      } catch (err: unknown) {
        console.warn('[SidecarManager] trim_process_memory RPC failed:', err)
      }
    }
    return { success: false, pid, trimmed: false }
  }

  // --- Indexer Methods with Graceful Degradation ---

  public registerFallbackFile(file: FileRecord): void {
    this.fallbackFiles.push(file)
  }

  public async searchFiles(
    query: string,
    limit = 50,
    options: FileSearchOptions = {}
  ): Promise<SearchFilesResult> {
    const trimmed = String(query || '').trim()
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50))
    const safeOffset = Math.max(0, Math.min(4500, Math.trunc(Number(options.offset ?? 0) || 0)))
    const scope = options.scope ?? 'all'
    const contentTypeMask = resolveContentTypeMask(options.contentType)
    const kind = options.kind ?? 'all'
    const sortBy = options.sortBy ?? 'relevance'
    const includeHidden = options.includeHidden !== false
    const pathPrefix = typeof options.pathPrefix === 'string' ? options.pathPrefix.trim() : ''
    const hasEngineFilters = contentTypeMask !== 0 || kind !== 'all' || pathPrefix.length > 0

    if (scope === 'applications') {
      return await listLaunchableApplications()
    }
    const dirScanTarget = extractDirectoryScanTarget(trimmed)
    if (dirScanTarget) {
      return await scanDirectoryForSearch(
        dirScanTarget,
        safeLimit,
        this.fallbackFiles,
        undefined,
        sortBy === 'mtime-desc' ? { sortBy: 'mtime-desc' } : {}
      )
    }

    // 1. 若外部单测注入了 fallbackFiles，优先用同一套查询引擎语义匹配 fallbackFiles
    if (this.fallbackFiles.length > 0) {
      const t0 = performance.now()
      const filtered = filterSortAndPaginateFileRecords(this.fallbackFiles, trimmed, safeLimit, {
        offset: safeOffset,
        contentType: contentTypeMask,
        kind,
        sortBy,
        includeHidden,
        pathPrefix
      })
      const elapsedMs = performance.now() - t0
      const totalBytes = filtered.files.reduce((acc, f) => acc + (f.size || 0), 0)

      return {
        query: trimmed,
        limit: safeLimit,
        offset: filtered.offset,
        has_more: filtered.hasMore,
        files: filtered.files,
        count: filtered.files.length,
        total_matches: filtered.totalMatches,
        total_bytes: totalBytes,
        elapsed_us: Math.round(elapsedMs * 1000),
        elapsed_ms: elapsedMs,
        total_indexed: this.fallbackFiles.length,
        degraded: true,
        source: 'macos-fs'
      }
    }

    // 2. 若索引引擎处于 degraded 且冷却期已满，非阻塞异步尝试自愈恢复
    if (!this.isIndexerRunning() && this.canRecoverIndexerFromDegraded()) {
      void this.tryRecoverIndexerFromDegraded().catch((err) => {
        console.warn('[SidecarManager] Lazy recovery during searchFiles failed:', formatSidecarError(err))
      })
    }

    // 3. Windows 与 macOS 统一优先走同源 C++20 原生索引引擎（服务桥或本地侧车，多词/模糊/通配符/拼音/位掩码过滤/排序/分页全下推）
    let indexerWarming = false
    let indexedDrives: string[] | undefined
    const shouldQueryIndexer = (Boolean(trimmed) || hasEngineFilters) && this.isIndexerRunning()
    if (shouldQueryIndexer) {
      try {
        const rpcRes = await this.sendIndexerRequest<SearchFilesResult>('search_files', {
          query: trimmed,
          limit: safeLimit,
          offset: safeOffset,
          content_type: contentTypeMask,
          kind,
          sort_by: sortBy,
          include_hidden: includeHidden,
          ...(pathPrefix ? { path_prefix: pathPrefix } : {})
        })
        if (rpcRes && Array.isArray(rpcRes.files) && (rpcRes.files.length > 0 || (rpcRes.total_indexed ?? 0) > 0)) {
          return {
            ...rpcRes,
            files: rpcRes.files.map(file => ({ ...file, mtime: indexerMtimeToMs(file.mtime) })),
            source: 'ztools-indexer',
            ...(scope === 'files' ? { scope } : {})
          }
        }
        if (rpcRes) {
          indexerWarming = rpcRes.indexing === true
          if (Array.isArray(rpcRes.indexed_drives)) {
            indexedDrives = rpcRes.indexed_drives
          }
        }
      } catch (err) {
        console.warn('[SidecarManager] searchFiles RPC failed, falling back:', err)
      }
    }

    // 3. macOS 侧车未就绪或空查询时，回退至原生应用缓存 + Spotlight / 本地目录，并用同一套查询/过滤/分页逻辑收口
    if (process.platform === 'darwin') {
      const needsPostFilter = hasAdvancedFileSearchSyntax(trimmed) || hasEngineFilters || sortBy !== 'relevance' || safeOffset > 0
      const spotlightQuery = hasAdvancedFileSearchSyntax(trimmed) ? extractSpotlightPrimaryTerm(trimmed) : trimmed
      const fetchLimit = needsPostFilter ? Math.min(500, Math.max(safeLimit * 4, safeOffset + safeLimit)) : safeLimit
      const macRes = await searchFilesOnMacos(spotlightQuery, fetchLimit, this.fallbackFiles, {
        excludeApplications: scope === 'files'
      })
      if (!needsPostFilter) {
        return macRes
      }
      const filtered = filterSortAndPaginateFileRecords(macRes.files, trimmed, safeLimit, {
        offset: safeOffset,
        contentType: contentTypeMask,
        kind,
        sortBy,
        includeHidden,
        pathPrefix
      })
      const totalBytes = filtered.files.reduce((acc, f) => acc + (f.size || 0), 0)
      return {
        ...macRes,
        query: trimmed,
        limit: safeLimit,
        offset: filtered.offset,
        has_more: filtered.hasMore,
        files: filtered.files,
        count: filtered.files.length,
        total_matches: filtered.totalMatches,
        total_bytes: totalBytes
      }
    }

    // 4. 空查询或 Windows 侧车未返回有效全盘索引时，扫描本机真实用户目录（Downloads/Desktop/Documents）并应用同一套查询过滤
    const t0 = performance.now()
    const needsLocalFilter = hasAdvancedFileSearchSyntax(trimmed) || hasEngineFilters || sortBy !== 'relevance' || safeOffset > 0
    const local = await scanLocalRecentFiles(needsLocalFilter ? '' : trimmed, needsLocalFilter ? 500 : safeLimit)
    const finalFiles = needsLocalFilter
      ? filterSortAndPaginateFileRecords(local.files, trimmed, safeLimit, {
          offset: safeOffset,
          contentType: contentTypeMask,
          kind,
          sortBy,
          includeHidden,
          pathPrefix
        })
      : { files: local.files, totalMatches: local.files.length, offset: 0, hasMore: false }
    const elapsedMs = performance.now() - t0
    const totalBytes = finalFiles.files.reduce((acc, f) => acc + (f.size || 0), 0)

    return {
      query: trimmed,
      limit: safeLimit,
      offset: finalFiles.offset,
      has_more: finalFiles.hasMore,
      files: finalFiles.files,
      count: finalFiles.files.length,
      total_matches: finalFiles.totalMatches,
      total_bytes: totalBytes,
      subdirs: local.subdirs,
      elapsed_us: Math.round(elapsedMs * 1000),
      elapsed_ms: elapsedMs,
      total_indexed: local.files.length,
      // 非空关键词回退到 local-fs 时如实标记 degraded，避免全盘索引为 0 时伪装成正常全盘检索
      degraded: !this.isIndexerRunning() || Boolean(trimmed),
      source: 'local-fs',
      ...(indexerWarming ? { indexing: true } : {}),
      ...(indexedDrives ? { indexed_drives: indexedDrives } : {}),
      ...(scope === 'files' ? { scope } : {})
    }
  }

  public async loadIndexCache(cachePath: string): Promise<{ loaded: boolean; total_indexed: number; elapsed_ms: number; indexed_drives?: string[] }> {
    if (!cachePath || !this.isIndexerRunning()) {
      return { loaded: false, total_indexed: 0, elapsed_ms: 0 }
    }
    try {
      return await this.sendIndexerRequest<{ loaded: boolean; total_indexed: number; elapsed_ms: number; indexed_drives?: string[] }>(
        'load_cache',
        { cache_path: cachePath },
        15000
      )
    } catch (err) {
      console.warn('[SidecarManager] loadIndexCache RPC failed:', err)
      return { loaded: false, total_indexed: 0, elapsed_ms: 0 }
    }
  }

  public async indexPath(
    targetPath: string,
    scanner: 'auto' | 'usn' | 'directory' = 'auto',
    cachePath?: string
  ): Promise<IndexPathResult> {
    this.lastIndexRequest = { targetPath, scanner, cachePath }
    if (!this.isIndexerRunning() && this.canRecoverIndexerFromDegraded()) {
      await this.tryRecoverIndexerFromDegraded().catch((err) => {
        console.warn('[SidecarManager] Lazy recovery during indexPath failed:', formatSidecarError(err))
      })
    }
    if (this.isIndexerRunning()) {
      const isAllDrives = targetPath === '*' || targetPath === 'all'
      const timeoutMs = isAllDrives ? 600000 : 60000
      try {
        return await this.sendIndexerRequest<IndexPathResult>(
          'index_path',
          {
            path: targetPath,
            scanner,
            ...(cachePath ? { cache_path: cachePath } : {})
          },
          timeoutMs
        )
      } catch (err) {
        console.warn('[SidecarManager] indexPath RPC failed, falling back:', err)
      }
    }

    return {
      total_indexed: this.fallbackFiles.length,
      scanner_used: 'degraded_unindexed',
      elapsed_ms: 0
    }
  }

  public async syncDrives(roots?: string[]): Promise<SyncDrivesResult> {
    if (this.isIndexerRunning()) {
      const params = Array.isArray(roots) ? { roots } : {}
      try {
        return await this.sendIndexerRequest<SyncDrivesResult>('sync_drives', params, 180000)
      } catch (err) {
        console.warn('[SidecarManager] syncDrives RPC failed:', err)
      }
    }
    return {
      changed: false,
      added_count: 0,
      removed_count: 0,
      total_indexed: this.fallbackFiles.length,
      elapsed_ms: 0
    }
  }

  public async generateMockDataset(count = 1000000): Promise<MockDatasetResult> {
    if (this.isIndexerRunning()) {
      return await this.sendIndexerRequest<MockDatasetResult>('generate_mock_dataset', { count }, 30000)
    }
    return {
      total_indexed: 0,
      elapsed_ms: 0
    }
  }

  public async getStats(): Promise<IndexerStatsResult> {
    if (this.isIndexerRunning()) {
      return await this.sendIndexerRequest<IndexerStatsResult>('get_stats', {})
    }
    return {
      total_indexed: this.fallbackFiles.length,
      index_type: 'degraded_in_memory'
    }
  }
}
