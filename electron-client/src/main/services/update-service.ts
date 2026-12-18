import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type { UpdateCheckParams, UpdatePackageParams } from '../../contracts/method-params.js'
import type { RuntimePaths } from '../runtime/runtime-paths.js'
import { resolveNormalizedRuntimePlatformAndArch } from '../platform/runtime-architecture.js'
import { verifyWindowsInstallerSignature } from '../platform/windows/authenticode.js'
import type { WebResourceService } from './web-resource-service.js'
import { getResolvedLocale, t } from '../i18n/index.js'

const MAX_UPDATE_BYTES = 2 * 1024 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000
const APP_DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000
const DOWNLOAD_METADATA_SCHEMA_VERSION = 1
const PRODUCT_VERSION_PATTERN = /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/
const UAC_CANCELLED_EXIT_CODE = 1223
const UPDATE_CHECK_TIMEOUT_MS = 30_000

/** 一次更新检查的输入 */
export interface UpdateCheckRequest {
  readonly platform: 'windows' | 'macos'
  readonly arch: string
  readonly appVersion: string
  readonly webVersion: string
  readonly source: UpdateCheckParams['source']
  /** 超时时中止 */
  readonly signal: AbortSignal
}

/**
 * 更新来源（由主进程版本提供）。
 * 返回 `{ app, web }` 原始更新描述，校验、版本比较与下载安装都由 UpdateService 统一完成；
 * 网络或服务端失败时抛错。没有更新来源的版本传 null，检查更新直接返回没有更新且不发任何请求。
 */
export interface UpdateSource {
  /** 由主进程装配，只有能验证热更新签名的来源才可开启。 */
  readonly webOtaEnabled?: boolean
  fetchLatest(request: UpdateCheckRequest): Promise<unknown>
}

type DownloadState = 'downloading' | 'downloaded' | 'started'

export interface UpdateProgress {
  operationId: string
  type: 'app' | 'web'
  downloaded: number
  total: number
  percent: number
}

type UpdateProgressListener = (progress: UpdateProgress) => void

interface DownloadOperation {
  operationId: string
  type: 'app' | 'web'
  version: string
  downloadUrl: string
  checksum: string
  fileSize: number
  path: string
  metadataPath: string
  controller: AbortController
  state: DownloadState
  started: boolean
}

interface DownloadMetadata {
  schemaVersion: number
  state: DownloadState
  operationId: string
  type: 'app' | 'web'
  version: string
  downloadUrl: string
  checksum: string
  fileSize: number
  path: string
}

export interface UpdateInfo {
  version: string
  changelog: string
  changelogI18n?: Record<string, string>
  force: boolean
  fileSize: number
  downloadUrl: string
  checksum: string
  minAppVersion?: string
  maxAppVersion?: string
  urgency?: 'normal' | 'urgent'
  signature?: string
  publishedAt?: string
}

function normalizeChangelogI18n(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [rawKey, rawVal] of Object.entries(value)) {
    if (!Object.hasOwn(value, rawKey)) continue
    const key = rawKey.trim()
    if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (typeof rawVal !== 'string') continue
    out[key] = rawVal
    count += 1
  }
  return count > 0 ? out : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function networkError(error: unknown, message: string): ZToolsError {
  if (error instanceof ZToolsError) return error
  const detail = error instanceof Error ? error.message.slice(0, 256) : String(error)
  return new ZToolsError(errorCodes.networkError, message + ': ' + detail)
}

function normalizeChecksum(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/^sha256:/, '')
  if (normalized === '') return ''
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : ''
}

function compareVersions(left: string, right: string): number {
  const parse = (value: string): number[] => (value.split(/[+-]/, 1)[0] ?? '').split('.').map((item) => Number.parseInt(item, 10) || 0)
  const leftParts = parse(left)
  const rightParts = parse(right)
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length, 4); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0)
    if (difference !== 0) return difference > 0 ? 1 : -1
  }
  return 0
}

function normalizeVersion(value: string, label: string): string {
  if (!PRODUCT_VERSION_PATTERN.test(value)) {
    throw new ZToolsError(errorCodes.dataCorrupt, t('update.invalidVersionFormat', { target: label }), {
      i18nKey: 'update.invalidVersionFormat',
      i18nParams: { target: label }
    })
  }
  return value
}

function normalizeUpdate(value: unknown, label: string): UpdateInfo | null {
  if (value === null || value === undefined) return null
  if (!isRecord(value) || typeof value.version !== 'string') {
    throw new ZToolsError(errorCodes.dataCorrupt, t('update.invalidTargetResponse', { target: label }), {
      i18nKey: 'update.invalidTargetResponse',
      i18nParams: { target: label }
    })
  }
  const version = normalizeVersion(value.version, label)
  const downloadUrl = typeof value.downloadUrl === 'string'
    ? value.downloadUrl
    : typeof value.url === 'string'
      ? value.url
      : typeof value.download_url === 'string'
        ? value.download_url
        : ''
  if (!downloadUrl || !/^https?:\/\//i.test(downloadUrl)) {
    throw new ZToolsError(errorCodes.dataCorrupt, t('update.invalidTargetUrl', { target: label }), {
      i18nKey: 'update.invalidTargetUrl',
      i18nParams: { target: label }
    })
  }
  const rawFileSize = value.fileSize ?? value.file_size ?? 0
  const validFileSize = typeof rawFileSize === 'number' && Number.isSafeInteger(rawFileSize) &&
    rawFileSize >= 0 && rawFileSize <= MAX_UPDATE_BYTES
  if (!validFileSize && label !== 'App') {
    throw new ZToolsError(errorCodes.dataCorrupt, t('update.invalidTargetSize', { target: label }), {
      i18nKey: 'update.invalidTargetSize',
      i18nParams: { target: label }
    })
  }
  const fileSize = validFileSize ? rawFileSize : 0
  const checksum = typeof value.checksum === 'string' ? value.checksum : ''
  const normalizedChecksum = normalizeChecksum(checksum)
  const rawMinAppVersion = value.minAppVersion ?? value.min_app_version
  const minAppVersion = label === 'App' || rawMinAppVersion === undefined
    ? undefined
    : typeof rawMinAppVersion === 'string'
      ? normalizeVersion(rawMinAppVersion, t('update.target.minHost', { target: label }))
      : (() => {
        throw new ZToolsError(errorCodes.dataCorrupt, t('update.invalidMinHostVersion', { target: label }), {
          i18nKey: 'update.invalidMinHostVersion',
          i18nParams: { target: label }
        })
      })()
  const rawMaxAppVersion = value.maxAppVersion ?? value.max_app_version
  const maxAppVersion = label === 'App' || rawMaxAppVersion === undefined || rawMaxAppVersion === null || rawMaxAppVersion === ''
    ? undefined
    : typeof rawMaxAppVersion === 'string'
      ? normalizeVersion(rawMaxAppVersion, t('update.target.minHost', { target: label }))
      : undefined
  const rawUrgency = value.urgency
  const urgency = rawUrgency === 'urgent' ? 'urgent' : rawUrgency === 'normal' ? 'normal' : undefined
  const signature = typeof value.signature === 'string' && value.signature.trim() !== '' ? value.signature.trim() : undefined
  const publishedAt = typeof value.publishedAt === 'string' && value.publishedAt.trim() !== ''
    ? value.publishedAt.trim()
    : typeof value.published_at === 'string' && value.published_at.trim() !== ''
      ? value.published_at.trim()
      : undefined
  const changelogI18n = normalizeChangelogI18n(value.changelogI18n ?? value.changelog_i18n)
  return {
    version,
    changelog: typeof value.changelog === 'string' ? value.changelog : '',
    ...(changelogI18n ? { changelogI18n } : {}),
    force: value.force === true,
    fileSize,
    downloadUrl,
    checksum: normalizedChecksum,
    ...(minAppVersion ? { minAppVersion } : {}),
    ...(maxAppVersion ? { maxAppVersion } : {}),
    ...(urgency ? { urgency } : {}),
    ...(signature ? { signature } : {}),
    ...(publishedAt ? { publishedAt } : {})
  }
}

async function downloadResponseToFile(
  response: Response,
  temporary: string,
  signal: AbortSignal,
  expectedSize: number,
  maxBytes: number,
  onProgress: (downloaded: number, total: number) => void
): Promise<{ size: number; checksum: string }> {
  if (!response.body) throw new ZToolsError(errorCodes.networkError, t('update.responseEmpty'))
  const contentLength = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ZToolsError(errorCodes.fileTooLarge, t('update.packageTooLarge'))
  }
  if (expectedSize > 0 && contentLength > 0 && contentLength !== expectedSize) {
    throw new ZToolsError(errorCodes.dataCorrupt, t('update.packageSizeMismatch'))
  }
  const reader = response.body.getReader()
  const hash = createHash('sha256')
  let total = 0
  let file: Awaited<ReturnType<typeof fs.open>> | undefined
  try {
    file = await fs.open(temporary, 'wx')
    const opened = file
    while (true) {
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new ZToolsError(errorCodes.appStopping, t('update.downloadCancelled'))
      }
      const next = await reader.read()
      if (next.done) break
      const chunk = Buffer.from(next.value)
      total += chunk.length
      if (total > maxBytes || (expectedSize > 0 && total > expectedSize)) {
        throw new ZToolsError(errorCodes.fileTooLarge, t('update.packageTooLarge'))
      }
      hash.update(chunk)
      let offset = 0
      while (offset < chunk.length) {
        const written = await opened.write(chunk, offset, chunk.length - offset)
        if (written.bytesWritten <= 0) throw new ZToolsError(errorCodes.networkError, t('update.packageWriteFailed'))
        offset += written.bytesWritten
      }
      onProgress(total, expectedSize || contentLength || 0)
    }
    if (expectedSize > 0 && total !== expectedSize) {
      throw new ZToolsError(errorCodes.dataCorrupt, t('update.packageSizeMismatch'))
    }
    await opened.sync()
    return { size: total, checksum: hash.digest('hex') }
  } finally {
    reader.releaseLock()
    await file?.close()
  }
}

function updateType(params: UpdatePackageParams): 'app' | 'web' {
  return params.type === 'web' ? 'web' : 'app'
}

function resolveExpectedPackageExtension(
  platform: NodeJS.Platform,
  downloadUrl: URL,
  type: 'app' | 'web' = 'app'
): string {
  if (type === 'web') return '.zip'
  if (platform === 'darwin') return '.dmg'
  return downloadUrl.pathname.toLowerCase().endsWith('.zip') ? '.zip' : '.exe'
}

function normalizePathKey(filePath: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(filePath)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * 校验本地安装包/ZIP 是否与线上包一致：
 * 1. 必须为非符号链接的普通非空文件；
 * 2. 若线上声明了 fileSize > 0，文件字节数必须精确一致（O(1) 快速排除）；
 * 3. 流式计算文件真实 SHA-256，必须与线上期望摘要完全一致。
 */
async function verifyLocalPackageMatches(
  filePath: string,
  expectedChecksum: string,
  expectedFileSize: number,
  signal?: AbortSignal
): Promise<{ size: number } | null> {
  const normalizedChecksum = normalizeChecksum(expectedChecksum)
  if (!normalizedChecksum) return null
  try {
    signal?.throwIfAborted()
    const stats = await fs.lstat(filePath)
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size <= 0) return null
    if (expectedFileSize > 0 && stats.size !== expectedFileSize) return null
    const file = await fs.open(filePath, 'r')
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    try {
      for (;;) {
        signal?.throwIfAborted()
        const read = await file.read(buffer, 0, buffer.length, null)
        if (read.bytesRead === 0) break
        hash.update(buffer.subarray(0, read.bytesRead))
      }
    } finally {
      await file.close()
    }
    if (hash.digest('hex') !== normalizedChecksum) return null
    return { size: stats.size }
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
}

async function isUsableDownload(operation: DownloadOperation, signal?: AbortSignal): Promise<boolean> {
  return (await verifyLocalPackageMatches(operation.path, operation.checksum, operation.fileSize, signal)) !== null
}

function metadataFor(operation: DownloadOperation, state: DownloadState): DownloadMetadata {
  return {
    schemaVersion: DOWNLOAD_METADATA_SCHEMA_VERSION,
    state,
    operationId: operation.operationId,
    type: operation.type,
    version: operation.version,
    downloadUrl: operation.downloadUrl,
    checksum: operation.checksum,
    fileSize: operation.fileSize,
    path: operation.path
  }
}

async function persistDownloadMetadata(operation: DownloadOperation, state: DownloadState): Promise<void> {
  const temporary = operation.metadataPath + '.tmp'
  await fs.writeFile(temporary, JSON.stringify(metadataFor(operation, state)), { encoding: 'utf8' })
  await fs.rename(temporary, operation.metadataPath)
}

function createUpdaterEnvironment(): NodeJS.ProcessEnv {
  const inheritedEnvironment = new Map<string, string | undefined>()
  for (const [name, value] of Object.entries(process.env)) {
    inheritedEnvironment.set(name.toLowerCase(), value)
  }
  const environment: NodeJS.ProcessEnv = {}
  const allowedEnvironmentNames = [
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMDATA',
    'ALLUSERSPROFILE',
    'PUBLIC',
    'HOMEDRIVE',
    'HOMEPATH',
    'USERNAME',
    'USERDOMAIN',
    'USERDNSDOMAIN',
    'COMPUTERNAME',
    'SESSIONNAME',
    'OS',
    'SystemDrive',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'CommonProgramFiles',
    'CommonProgramFiles(x86)',
    'PROCESSOR_ARCHITECTURE',
    'PROCESSOR_IDENTIFIER',
    'PROCESSOR_LEVEL',
    'PROCESSOR_REVISION',
    'NUMBER_OF_PROCESSORS'
  ]
  for (const name of allowedEnvironmentNames) {
    const value = inheritedEnvironment.get(name.toLowerCase())
    if (value !== undefined) environment[name] = value
  }
  const systemRoot = environment.SystemRoot ?? environment.WINDIR
  if (systemRoot) {
    environment.SystemRoot = systemRoot
    environment.WINDIR = systemRoot
    environment.PATH = [path.join(systemRoot, 'System32'), systemRoot].join(path.delimiter)
    environment.ComSpec = path.join(systemRoot, 'System32', 'cmd.exe')
  }
  environment.ZTOOLS_LOCALE = getResolvedLocale()
  return environment
}

function createAppStoppingError(): ZToolsError {
  return new ZToolsError(errorCodes.appStopping, 'Application is exiting', {
    i18nKey: 'error.APP_STOPPING'
  })
}

function isAppStoppingReason(reason: unknown): boolean {
  if (reason === errorCodes.appStopping) return true
  return reason instanceof ZToolsError && reason.code === errorCodes.appStopping
}

/** 启动外部更新器/安装器进程的选项 */
export interface RunUpdaterOptions {
  /** 是否隐藏子进程窗口（默认 true；启动可视化更新器时设为 false） */
  windowsHide?: boolean
}

function runUpdaterAndWait(
  executable: string,
  argumentsList: string[],
  cwd: string,
  signal?: AbortSignal,
  options?: RunUpdaterOptions
): Promise<number> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(isAppStoppingReason(signal.reason) ? createAppStoppingError() : (signal.reason instanceof Error ? signal.reason : new Error('Updater launch aborted')))
      return
    }
    const child = spawn(executable, argumentsList, {
      cwd,
      detached: true,
      env: createUpdaterEnvironment(),
      stdio: 'ignore',
      windowsHide: options?.windowsHide ?? true
    })
    let settled = false
    const cleanup = (): void => {
      child.removeListener('error', onError)
      child.removeListener('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      // 保留无害 error 监听，防止脱离进程后续发出 error 事件导致未捕获异常
      child.on('error', () => undefined)
      reject(isAppStoppingReason(signal?.reason) ? createAppStoppingError() : (signal?.reason instanceof Error ? signal.reason : new Error('Updater wait aborted')))
    }
    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onClose = (code: number | null, closeSignal: NodeJS.Signals | null): void => {
      if (settled) return
      settled = true
      cleanup()
      if (code === null) {
        reject(new Error(closeSignal
          ? t('update.updaterNoExitCodeWithSignal', { signal: closeSignal })
          : t('update.updaterNoExitCode')))
        return
      }
      resolve(code)
    }
    child.once('error', onError)
    child.once('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.unref()
  })
}

function isDirectDownloadPath(downloadRoot: string, candidate: string): boolean {
  const root = path.resolve(downloadRoot)
  const normalized = path.resolve(candidate)
  return path.dirname(normalized) === root
}

const CLEANUP_RETRY_DELAYS_MS = [350, 800, 1600, 3000] as const

function isTransientCleanupLockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY'
}

async function removePathWithRetry(
  targetPath: string,
  options: { recursive?: boolean | undefined; retryDelaysMs?: readonly number[] | undefined } = {}
): Promise<boolean> {
  const delays = options.retryDelaysMs ?? CLEANUP_RETRY_DELAYS_MS
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      await fs.rm(targetPath, {
        force: true,
        recursive: options.recursive === true
      })
      return true
    } catch (error) {
      if (!isTransientCleanupLockError(error) || attempt === delays.length) {
        return false
      }
      const delayMs = delays[attempt] ?? 500
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs)
        timer.unref?.()
      })
    }
  }
  return false
}

export interface MacUpdateInstaller {
  assertSupported(): void
  prepare(dmgPath: string, version: string, signal: AbortSignal): Promise<void>
  requestRestart(): void
}

export type WindowsInstallerVerifier = (installerPath: string, signal: AbortSignal) => Promise<unknown>

export interface UpdateServiceOptions {
  platform?: NodeJS.Platform
  arch?: string
  /** 仅在未显式传 arch 时用于解析原生硬件架构（测试可控） */
  processArch?: string
  runningUnderARM64Translation?: boolean | null
  processorArchitecture?: string | undefined
  processorArchitew6432?: string | undefined
  runtimePaths: RuntimePaths
  appVersion: string
  webVersion: string
  /** 更新来源；不传或为 null 表示没有更新来源 */
  updateSource?: UpdateSource | null
  fetchImpl?: typeof fetch
  webResources?: WebResourceService
  runUpdaterImpl?: typeof runUpdaterAndWait
  macUpdater?: MacUpdateInstaller
  /** 是否为打包态生产环境（默认 true，确保 Windows 更新包严格执行 Authenticode 验签 Fail-Closed） */
  isPackaged?: boolean
  /** 可选注入 Windows 更新包 Authenticode 验签实现，便于单测 */
  verifyWindowsInstallerImpl?: WindowsInstallerVerifier
  /** 应用更新向外部更新器/安装器交接前的预处理钩子（如暂停索引服务自动重连） */
  onBeforeAppHandoff?: () => Promise<void> | void
  /** 应用更新交接中止（如用户取消 UAC 或更新器失败）后的恢复钩子 */
  onAppHandoffAborted?: () => Promise<void> | void
}

export class UpdateService {
  readonly #platform: NodeJS.Platform
  readonly #arch: string
  readonly #runtimePaths: RuntimePaths
  readonly #appVersion: string
  #webVersion: string
  #webCheckRevision = 0
  #verifiedWeb: Readonly<UpdateInfo> | null = null
  readonly #updateSource: UpdateSource | null
  readonly #fetch: typeof fetch
  readonly #webResources: WebResourceService | undefined
  readonly #macUpdater: MacUpdateInstaller | undefined
  readonly #runUpdater: typeof runUpdaterAndWait
  readonly #isPackaged: boolean
  readonly #verifyWindowsInstaller: WindowsInstallerVerifier
  readonly #onBeforeAppHandoff: (() => Promise<void> | void) | undefined
  readonly #onAppHandoffAborted: (() => Promise<void> | void) | undefined
  readonly #operations = new Map<string, DownloadOperation>()
  readonly #downloadPromises = new Map<string, Promise<{
    success: true
    operationId: string
    status: 'downloaded'
    type: 'app' | 'web'
    version: string
    path: string
  }>>()
  readonly #progressListeners = new Set<UpdateProgressListener>()
  readonly #installing = new Set<string>()
  readonly #activeDownloads = new Set<Promise<unknown>>()
  readonly #pendingCleanups = new Set<Promise<unknown>>()
  #installQueue: Promise<void> = Promise.resolve()
  #appHandoffStarted = false
  readonly #stopping = new AbortController()

  constructor(options: UpdateServiceOptions) {
    this.#platform = options.platform ?? process.platform
    this.#arch = options.arch ?? resolveNormalizedRuntimePlatformAndArch({
      platform: this.#platform,
      processArch: options.processArch ?? process.arch,
      runningUnderARM64Translation: options.runningUnderARM64Translation ?? null,
      processorArchitecture: 'processorArchitecture' in options
        ? options.processorArchitecture
        : process.env.PROCESSOR_ARCHITECTURE,
      processorArchitew6432: 'processorArchitew6432' in options
        ? options.processorArchitew6432
        : process.env.PROCESSOR_ARCHITEW6432
    }).arch
    this.#runtimePaths = options.runtimePaths
    this.#appVersion = options.appVersion
    this.#webVersion = options.webVersion
    // 没有更新来源（开源版、未配置后台的构建）时检查更新不发任何请求
    this.#updateSource = options.updateSource ?? null
    this.#fetch = options.fetchImpl ?? fetch
    this.#webResources = options.webResources
    this.#runUpdater = options.runUpdaterImpl ?? runUpdaterAndWait
    this.#macUpdater = options.macUpdater
    this.#isPackaged = options.isPackaged ?? true
    this.#verifyWindowsInstaller = options.verifyWindowsInstallerImpl ?? ((installerPath, signal) =>
      verifyWindowsInstallerSignature(installerPath, {
        isPackaged: this.#isPackaged,
        signal
      })
    )
    this.#onBeforeAppHandoff = options.onBeforeAppHandoff
    this.#onAppHandoffAborted = options.onAppHandoffAborted
  }

  get webOtaEnabled(): boolean {
    return this.#webResources !== undefined && this.#updateSource?.webOtaEnabled === true
  }

  #assertVerifiedWeb(params: UpdatePackageParams): void {
    if (!this.#webResources) {
      throw new ZToolsError(errorCodes.notSupported, t('update.webResourceDisabled'))
    }
    const web = this.#verifiedWeb
    if (!web || !this.webOtaEnabled || web.version !== params.version ||
        web.downloadUrl !== params.downloadUrl || web.checksum !== normalizeChecksum(params.checksum) ||
        web.fileSize !== params.fileSize || web.minAppVersion !== params.minAppVersion ||
        web.maxAppVersion !== params.maxAppVersion ||
        (params.signature !== undefined && params.signature !== web.signature) ||
        (params.publishedAt !== undefined && params.publishedAt !== web.publishedAt) ||
        this.#webResources.isQuarantined(web.version) || compareVersions(web.version, this.#webVersion) <= 0) {
      throw new ZToolsError(errorCodes.dataCorrupt, t('update.releasePackageInvalid'))
    }
    if ((web.minAppVersion && compareVersions(this.#appVersion, web.minAppVersion) < 0) ||
        (web.maxAppVersion && compareVersions(this.#appVersion, web.maxAppVersion) > 0)) {
      throw new ZToolsError(errorCodes.notSupported, t('update.appVersionTooLow'))
    }
  }

  #assertUpdateSupported(params: UpdatePackageParams): void {
    if ((this.#platform === 'darwin' || this.#platform === 'win32') && updateType(params) === 'web') {
      this.#assertVerifiedWeb(params)
      return
    }
    if (this.#platform === 'win32') return
    if (this.#platform === 'darwin' && this.#macUpdater && updateType(params) === 'app') {
      this.#macUpdater.assertSupported()
      return
    }
    throw new ZToolsError(errorCodes.notSupported, t('update.unsupportedEnvironment'))
  }

  /** 是否已向外部更新安装器完成应用更新交接（用于退出阶段放行与免死锁） */
  get isAppHandoffInProgress(): boolean {
    return this.#appHandoffStarted
  }

  onProgress(listener: UpdateProgressListener): () => void {
    this.#progressListeners.add(listener)
    return () => this.#progressListeners.delete(listener)
  }

  #collectActiveDownloadPathKeys(): Set<string> {
    const active = new Set<string>()
    for (const operation of this.#operations.values()) {
      if (operation.state === 'downloading' || operation.started || this.#installing.has(operation.operationId)) {
        active.add(normalizePathKey(operation.path, this.#platform))
        active.add(normalizePathKey(operation.metadataPath, this.#platform))
      }
    }
    return active
  }

  async #findPersistedDownload(
    downloadRoot: string,
    type: 'app' | 'web',
    version: string,
    downloadUrl: string,
    checksum: string,
    fileSize: number,
    expectedExtension: string,
    signal?: AbortSignal
  ): Promise<{ operation: DownloadOperation; size: number } | undefined> {
    const entries = await fs.readdir(downloadRoot, { withFileTypes: true }).catch(() => undefined)
    if (!entries) return undefined
    const activePathKeys = this.#collectActiveDownloadPathKeys()
    const checkedPackageKeys = new Set<string>()
    const safeVersion = version.replace(/[^0-9A-Za-z.-]/g, '_')
    const sameVersionPrefix = `${type}-${safeVersion}-`.toLowerCase()

    // 第一阶段：扫描带元数据 JSON 的已下载包（含历史异常中断残留的 started 包），严格校验文件与线上一致
    for (const entry of entries) {
      signal?.throwIfAborted()
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const metadataPath = path.join(downloadRoot, entry.name)
      const metadataKey = normalizePathKey(metadataPath, this.#platform)
      if (activePathKeys.has(metadataKey)) continue

      let metadata: Partial<DownloadMetadata>
      try {
        metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8')) as Partial<DownloadMetadata>
      } catch {
        await fs.rm(metadataPath, { force: true }).catch(() => undefined)
        continue
      }
      if (
        metadata.schemaVersion !== DOWNLOAD_METADATA_SCHEMA_VERSION ||
        metadata.type !== type ||
        typeof metadata.path !== 'string' ||
        !isDirectDownloadPath(downloadRoot, metadata.path)
      ) {
        continue
      }
      const candidatePath = path.resolve(metadata.path)
      const candidateKey = normalizePathKey(candidatePath, this.#platform)
      if (activePathKeys.has(candidateKey)) continue
      if (metadata.state === 'downloading') {
        checkedPackageKeys.add(candidateKey)
        continue
      }
      if (metadata.state !== 'downloaded' && metadata.state !== 'started') continue
      if (metadata.state === 'started') {
        // 本进程正在进行应用更新交接或正在安装该任务时不得复用
        const inProgressOperation = typeof metadata.operationId === 'string'
          ? this.#operations.get(metadata.operationId)
          : undefined
        if (
          (type === 'app' && this.#appHandoffStarted) ||
          (typeof metadata.operationId === 'string' && this.#installing.has(metadata.operationId)) ||
          inProgressOperation?.started === true
        ) {
          checkedPackageKeys.add(candidateKey)
          continue
        }
      }
      if (path.extname(candidatePath).toLowerCase() !== expectedExtension) continue
      checkedPackageKeys.add(candidateKey)

      const metadataChecksum = typeof metadata.checksum === 'string' ? normalizeChecksum(metadata.checksum) : ''
      if (metadata.version !== version) continue

      const verified = await verifyLocalPackageMatches(candidatePath, checksum, fileSize, signal)
      if (verified) {
        const operationId = typeof metadata.operationId === 'string' && metadata.operationId.trim() !== ''
          ? metadata.operationId
          : randomUUID()
        const operation: DownloadOperation = {
          operationId,
          type,
          version,
          downloadUrl,
          checksum,
          fileSize: verified.size,
          path: candidatePath,
          metadataPath,
          controller: new AbortController(),
          state: 'downloaded',
          started: false
        }
        if (
          metadata.state !== 'downloaded' ||
          metadata.downloadUrl !== downloadUrl ||
          metadataChecksum !== checksum ||
          metadata.fileSize !== verified.size
        ) {
          await persistDownloadMetadata(operation, 'downloaded').catch(() => undefined)
        }
        this.#operations.set(operation.operationId, operation)
        return { operation, size: verified.size }
      }

      // 命中同版本但本地文件与线上包不一致（损坏/被替换/线上重新发包），立即清理避免残留
      await fs.rm(candidatePath, { force: true }).catch(() => undefined)
      await fs.rm(metadataPath, { force: true }).catch(() => undefined)
    }

    // 第二阶段：扫描 Downloads 目录下无元数据的直接安装包/ZIP，若大小与 SHA-256 与线上包一致则直接复用
    for (const entry of entries) {
      signal?.throwIfAborted()
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      const lowerName = entry.name.toLowerCase()
      if (lowerName.endsWith('.json') || lowerName.endsWith('.tmp') || lowerName.endsWith('.part')) continue
      if (path.extname(lowerName) !== expectedExtension) continue

      const candidatePath = path.resolve(downloadRoot, entry.name)
      const candidateKey = normalizePathKey(candidatePath, this.#platform)
      if (activePathKeys.has(candidateKey) || checkedPackageKeys.has(candidateKey)) continue
      checkedPackageKeys.add(candidateKey)

      const verified = await verifyLocalPackageMatches(candidatePath, checksum, fileSize, signal)
      if (verified) {
        const operationId = randomUUID()
        const operation: DownloadOperation = {
          operationId,
          type,
          version,
          downloadUrl,
          checksum,
          fileSize: verified.size,
          path: candidatePath,
          metadataPath: candidatePath + '.json',
          controller: new AbortController(),
          state: 'downloaded',
          started: false
        }
        await persistDownloadMetadata(operation, 'downloaded').catch(() => undefined)
        this.#operations.set(operation.operationId, operation)
        return { operation, size: verified.size }
      }

      // 仅清理本服务命名的同版本失效残包，避免误删用户放置的其他文件
      if (lowerName.startsWith(sameVersionPrefix)) {
        await fs.rm(candidatePath, { force: true }).catch(() => undefined)
      }
    }

    return undefined
  }

  async check(params: UpdateCheckParams): Promise<{
    success: true
    source: UpdateCheckParams['source']
    app: UpdateInfo | null
    web: UpdateInfo | null
    webAction?: 'rollback_to_bundled'
  }> {
    if (this.#platform !== 'win32' && this.#platform !== 'darwin') {
      throw new ZToolsError(errorCodes.notSupported, t('update.unsupportedPlatform'))
    }
    const updateSource = this.#updateSource
    if (updateSource === null) return { success: true, source: params.source, app: null, web: null }
    // 新检查立即失效旧授权，较早发出的并发请求不能覆盖后一次检查。
    const revision = ++this.#webCheckRevision
    this.#verifiedWeb = null
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS)
    try {
      const envelope = await updateSource.fetchLatest({
        platform: this.#platform === 'darwin' ? 'macos' : 'windows',
        arch: this.#arch,
        appVersion: this.#appVersion,
        webVersion: this.#webVersion,
        source: params.source,
        signal: controller.signal
      })
      if (!isRecord(envelope)) throw new ZToolsError(errorCodes.dataCorrupt, t('update.invalidServerResponse'))
      const app = normalizeUpdate(envelope.app, 'App')
      const rawWeb = normalizeUpdate(envelope.web, 'Web')
      const webAction = envelope.webAction === 'rollback_to_bundled' ? 'rollback_to_bundled' as const : undefined
      if (revision === this.#webCheckRevision && webAction === 'rollback_to_bundled' && this.#webResources) {
        await this.#webResources.resetToBundled({ quarantineCurrent: true, reason: 'remote_kill_switch' })
        this.refreshWebVersion()
      }
      const web = rawWeb && revision === this.#webCheckRevision && !webAction &&
        compareVersions(rawWeb.version, this.#webVersion) > 0 &&
        !(this.#webResources?.isQuarantined(rawWeb.version)) &&
        this.#webResources?.pendingVersion !== rawWeb.version
        ? rawWeb
        : null
      // 只保存来源验签后的独立副本，不信任渲染进程回传的元数据。
      if (web && this.webOtaEnabled && web.signature && web.publishedAt && web.minAppVersion &&
          web.checksum && web.fileSize > 0) {
        this.#verifiedWeb = Object.freeze({ ...web })
      }
      return {
        success: true,
        source: params.source,
        app: app && compareVersions(app.version, this.#appVersion) > 0 ? app : null,
        web,
        ...(webAction ? { webAction } : {})
      }
    } catch (error) {
      throw networkError(error, t('update.checkFailed'))
    } finally {
      clearTimeout(timeout)
      controller.abort()
    }
  }

  async download(params: UpdatePackageParams, signal: AbortSignal = new AbortController().signal): Promise<{
    success: true
    operationId: string
    status: 'downloaded'
    type: 'app' | 'web'
    version: string
    path: string
  }> {
    this.#assertUpdateSupported(params)
    const requestKey = JSON.stringify([
      params.type ?? 'app',
      params.version,
      params.downloadUrl,
      params.checksum,
      params.fileSize,
      params.minAppVersion
    ])
    const inFlight = this.#downloadPromises.get(requestKey)
    if (inFlight) return inFlight
    const task = this.#download(params, signal)
    this.#downloadPromises.set(requestKey, task)
    this.#activeDownloads.add(task)
    try {
      return await task
    } finally {
      this.#activeDownloads.delete(task)
      if (this.#downloadPromises.get(requestKey) === task) this.#downloadPromises.delete(requestKey)
    }
  }

  async #findInMemoryDownload(
    type: 'app' | 'web',
    version: string,
    downloadUrl: string,
    expectedChecksum: string,
    fileSize: number,
    expectedExtension: string,
    signal: AbortSignal
  ): Promise<{ operation: DownloadOperation; size: number } | undefined> {
    for (const operation of [...this.#operations.values()]) {
      signal.throwIfAborted()
      if (
        operation.started ||
        operation.state !== 'downloaded' ||
        this.#installing.has(operation.operationId) ||
        operation.type !== type ||
        operation.version !== version
      ) continue
      if (path.extname(operation.path).toLowerCase() !== expectedExtension) continue
      if (operation.checksum !== expectedChecksum) {
        this.#operations.delete(operation.operationId)
        await fs.rm(operation.path, { force: true }).catch(() => undefined)
        await fs.rm(operation.metadataPath, { force: true }).catch(() => undefined)
        continue
      }
      const verified = await verifyLocalPackageMatches(
        operation.path,
        expectedChecksum,
        fileSize > 0 ? fileSize : operation.fileSize,
        signal
      )
      if (verified) {
        const needsRefresh =
          operation.downloadUrl !== downloadUrl ||
          operation.fileSize !== verified.size
        operation.downloadUrl = downloadUrl
        operation.fileSize = verified.size
        if (needsRefresh) {
          await persistDownloadMetadata(operation, 'downloaded').catch(() => undefined)
        }
        return { operation, size: verified.size }
      }
      this.#operations.delete(operation.operationId)
      await fs.rm(operation.path, { force: true }).catch(() => undefined)
      await fs.rm(operation.metadataPath, { force: true }).catch(() => undefined)
    }
    return undefined
  }

  async #download(params: UpdatePackageParams, requestSignal: AbortSignal): Promise<{
    success: true
    operationId: string
    status: 'downloaded'
    type: 'app' | 'web'
    version: string
    path: string
  }> {
    requestSignal.throwIfAborted()
    const type = updateType(params)
    const version = normalizeVersion(params.version, t('update.target.generic'))
    const currentVersion = type === 'web' ? this.#webVersion : this.#appVersion
    const targetLabel = type === 'web' ? 'Web' : 'App'
    if (compareVersions(version, currentVersion) <= 0) {
      throw new ZToolsError(errorCodes.invalidRequest, t('update.versionNotNewer', { target: targetLabel }))
    }
    const timeoutMs = type === 'app' ? APP_DOWNLOAD_TIMEOUT_MS : DOWNLOAD_TIMEOUT_MS
    const expectedChecksum = normalizeChecksum(params.checksum)
    if (!expectedChecksum) {
      throw new ZToolsError(errorCodes.dataCorrupt, t('update.missingChecksum', { target: targetLabel }))
    }
    const validFileSize = Number.isSafeInteger(params.fileSize) && params.fileSize >= 0 && params.fileSize <= MAX_UPDATE_BYTES
    if (type === 'web' && !validFileSize) {
      throw new ZToolsError(errorCodes.invalidRequest, t('update.invalidSize'))
    }
    const fileSize = validFileSize ? params.fileSize : 0
    let downloadUrl: URL
    try {
      downloadUrl = new URL(params.downloadUrl)
    } catch {
      throw new ZToolsError(errorCodes.invalidRequest, t('update.invalidUrl'))
    }
    const loopback = downloadUrl.hostname === '127.0.0.1' || downloadUrl.hostname === 'localhost' || downloadUrl.hostname === '::1'
    if (
      (downloadUrl.protocol !== 'https:' && !(downloadUrl.protocol === 'http:' && loopback)) ||
      downloadUrl.username !== '' ||
      downloadUrl.password !== ''
    ) {
      throw new ZToolsError(errorCodes.permissionDenied, t('update.httpsOnly'))
    }
    const expectedExtension = resolveExpectedPackageExtension(this.#platform, downloadUrl, type)
    const downloadRoot = path.join(this.#runtimePaths.transactionRoot, 'Downloads')
    const existing = await this.#findInMemoryDownload(
      type,
      version,
      params.downloadUrl,
      expectedChecksum,
      fileSize,
      expectedExtension,
      requestSignal
    )
    if (existing) {
      this.#publishProgress({
        operationId: existing.operation.operationId,
        type,
        downloaded: existing.size,
        total: existing.size,
        percent: 100
      })
      return {
        success: true,
        operationId: existing.operation.operationId,
        status: 'downloaded',
        type,
        version: existing.operation.version,
        path: existing.operation.path
      }
    }
    const persisted = await this.#findPersistedDownload(
      downloadRoot,
      type,
      version,
      params.downloadUrl,
      expectedChecksum,
      fileSize,
      expectedExtension,
      requestSignal
    )
    if (persisted) {
      this.#publishProgress({
        operationId: persisted.operation.operationId,
        type,
        downloaded: persisted.size,
        total: persisted.size,
        percent: 100
      })
      return {
        success: true,
        operationId: persisted.operation.operationId,
        status: 'downloaded',
        type,
        version,
        path: persisted.operation.path
      }
    }
    const operationId = randomUUID()
    const controller = new AbortController()
    const safeVersion = params.version.replace(/[^0-9A-Za-z.-]/g, '_')
    const target = path.join(downloadRoot, type + '-' + safeVersion + '-' + operationId + expectedExtension)
    const temporary = target + '.tmp'
    const operation: DownloadOperation = {
      operationId,
      type,
      version,
      downloadUrl: params.downloadUrl,
      checksum: expectedChecksum,
      fileSize,
      path: target,
      metadataPath: target + '.json',
      controller,
      state: 'downloading',
      started: false
    }
    this.#operations.set(operationId, operation)
    const timeoutController = new AbortController()
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await fs.mkdir(downloadRoot, { recursive: true })
      await persistDownloadMetadata(operation, 'downloading')
      timeout = setTimeout(() => {
        timeoutController.abort(new ZToolsError(errorCodes.networkError, t('update.downloadTimeout')))
      }, timeoutMs)
      const signal = AbortSignal.any([controller.signal, timeoutController.signal, requestSignal, this.#stopping.signal])
      const response = await this.#fetch(params.downloadUrl, { signal })
      if (!response.ok) throw new ZToolsError(errorCodes.networkError, t('update.downloadHttpFailed', { status: response.status }))
      const downloaded = await downloadResponseToFile(
        response,
        temporary,
        signal,
        type === 'web' || this.#platform === 'darwin' ? fileSize : 0,
        type === 'web' || this.#platform === 'darwin' ? MAX_UPDATE_BYTES : Number.MAX_SAFE_INTEGER,
        (downloadedBytes, totalBytes) => {
          this.#publishProgress({
            operationId,
            type,
            downloaded: downloadedBytes,
            total: totalBytes,
            percent: totalBytes > 0 ? Math.min(99, Math.floor(downloadedBytes * 100 / totalBytes)) : 0
          })
        }
      )
      if (expectedChecksum && downloaded.checksum !== expectedChecksum) {
        throw new ZToolsError(errorCodes.dataCorrupt, t('update.checksumFailed'))
      }
      await fs.rename(temporary, target)
      operation.state = 'downloaded'
      if (operation.fileSize === 0 && downloaded.size > 0) {
        operation.fileSize = downloaded.size
      }
      await persistDownloadMetadata(operation, 'downloaded')
      this.#publishProgress({
        operationId,
        type,
        downloaded: downloaded.size,
        total: downloaded.size,
        percent: 100
      })
      return { success: true, operationId, status: 'downloaded', type, version: params.version, path: target }
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined)
      await fs.rm(operation.path, { force: true }).catch(() => undefined)
      await fs.rm(operation.metadataPath, { force: true }).catch(() => undefined)
      this.#operations.delete(operationId)
      if (error instanceof ZToolsError) throw error
      throw networkError(error, t('update.downloadFailed'))
    } finally {
      clearTimeout(timeout)
      // 同一 signal 覆盖响应头和正文；提前拒绝响应时也关闭底层连接。
      timeoutController.abort()
    }
  }

  async install(
    params: UpdatePackageParams,
    signal: AbortSignal = new AbortController().signal
  ): Promise<{
    success: true
    operationId: string
    state: 'started' | 'completed'
    restartRequired: boolean
    reloadRequired?: boolean
    deferred?: boolean
    version?: string
  }> {
    this.#assertUpdateSupported(params)
    const previous = this.#installQueue
    const task = previous.then(() => this.#install(params, AbortSignal.any([signal, this.#stopping.signal])))
    this.#installQueue = task.then(() => undefined, () => undefined)
    return task
  }

  async #install(
    params: UpdatePackageParams,
    signal: AbortSignal
  ): Promise<{
    success: true
    operationId: string
    state: 'started' | 'completed'
    restartRequired: boolean
    reloadRequired?: boolean
    deferred?: boolean
    version?: string
  }> {
    if (updateType(params) === 'web') return this.#installWeb(params, signal)
    return this.#installApp(params, signal)
  }

  async #resolveDownload(
    params: UpdatePackageParams,
    type: 'app' | 'web',
    version: string,
    checksum: string,
    signal: AbortSignal
  ): Promise<DownloadOperation | undefined> {
    let expectedExtension: string | undefined
    if (params.downloadUrl) {
      try {
        expectedExtension = resolveExpectedPackageExtension(this.#platform, new URL(params.downloadUrl), type)
      } catch {
        expectedExtension = undefined
      }
    }
    let download = [...this.#operations.values()].find((operation) =>
      !operation.started &&
      operation.state === 'downloaded' &&
      operation.type === type &&
      operation.version === version &&
      (!expectedExtension || path.extname(operation.path).toLowerCase() === expectedExtension) &&
      (checksum
        ? operation.checksum === checksum
        : (!params.downloadUrl || operation.downloadUrl === params.downloadUrl)) &&
      (!params.fileSize || operation.fileSize === 0 || operation.fileSize === params.fileSize)
    )
    if (!download && params.downloadUrl) {
      const result = await this.download(params, signal)
      download = this.#operations.get(result.operationId)
    }
    return download
  }

  async #installApp(params: UpdatePackageParams, signal: AbortSignal): Promise<{
    success: true
    operationId: string
    state: 'started'
    restartRequired: true
  }> {
    signal.throwIfAborted()
    if (this.#appHandoffStarted) throw new ZToolsError(errorCodes.invalidRequest, t('update.appHandoffInProgress'))
    const version = normalizeVersion(params.version, t('update.target.generic'))
    if (compareVersions(version, this.#appVersion) <= 0) {
      throw new ZToolsError(errorCodes.invalidRequest, t('update.installVersionNotNewer'))
    }
    const requestedChecksum = params.checksum ? normalizeChecksum(params.checksum) : ''
    const download = await this.#resolveDownload(params, 'app', version, requestedChecksum, signal)
    if (!download) throw new ZToolsError(errorCodes.invalidRequest, t('update.noAppPackage'))
    if (!download.checksum || !(await isUsableDownload(download, signal))) {
      await fs.rm(download.path, { force: true }).catch(() => undefined)
      await fs.rm(download.metadataPath, { force: true }).catch(() => undefined)
      this.#operations.delete(download.operationId)
      throw new ZToolsError(errorCodes.dataCorrupt, t('update.appPackageUnavailable'))
    }
    signal.throwIfAborted()
    if (this.#installing.has(download.operationId)) {
      throw new ZToolsError(errorCodes.invalidRequest, t('update.appPackageInProgress'))
    }
    this.#installing.add(download.operationId)
    const maintenanceRoot = path.join(this.#runtimePaths.transactionRoot, 'Maintenance', randomUUID())
    const appHandoffWasStarted = this.#appHandoffStarted
    const isAppStopping = (): boolean =>
      this.#stopping.signal.aborted || isAppStoppingReason(signal.reason)
    let handedOffOnExit = false
    const handoffStopController = new AbortController()
    const syncHandoffStop = (): void => {
      if (isAppStopping() && !handoffStopController.signal.aborted) {
        handoffStopController.abort(errorCodes.appStopping)
      }
    }
    const awaitUpdaterOrAppStop = async (
      runPromise: Promise<number>
    ): Promise<{ exitCode: number; handedOffOnExit: boolean }> => {
      syncHandoffStop()
      if (handoffStopController.signal.aborted) {
        void runPromise.catch(() => undefined)
        return { exitCode: 0, handedOffOnExit: true }
      }
      return await new Promise<{ exitCode: number; handedOffOnExit: boolean }>((resolve, reject) => {
        let settled = false
        const onStop = (): void => {
          if (settled) return
          settled = true
          void runPromise.catch(() => undefined)
          resolve({ exitCode: 0, handedOffOnExit: true })
        }
        handoffStopController.signal.addEventListener('abort', onStop, { once: true })
        runPromise.then(
          (code) => {
            if (settled) return
            settled = true
            handoffStopController.signal.removeEventListener('abort', onStop)
            resolve({ exitCode: code, handedOffOnExit: false })
          },
          (error: unknown) => {
            if (settled) return
            settled = true
            handoffStopController.signal.removeEventListener('abort', onStop)
            if (isAppStopping() || isAppStoppingReason(error)) {
              resolve({ exitCode: 0, handedOffOnExit: true })
              return
            }
            reject(error)
          }
        )
      })
    }
    signal.addEventListener('abort', syncHandoffStop)
    this.#stopping.signal.addEventListener('abort', syncHandoffStop)
    let handoffPrepared = false
    try {
      if (this.#platform === 'darwin' && this.#macUpdater) {
        await this.#macUpdater.prepare(download.path, version, signal)
        download.started = true
        download.state = 'started'
        this.#appHandoffStarted = true
        await persistDownloadMetadata(download, 'started').catch(error => console.warn('记录 macOS 更新交接状态失败', error))
        this.#macUpdater.requestRestart()
        return { success: true, operationId: download.operationId, state: 'started', restartRequired: true }
      }
      // Windows 路径在拷贝/启动 ZToolsUpdater.exe 或直装安装包之前强制执行 Authenticode 验签（Fail-Closed）
      if (this.#platform === 'win32') {
        await this.#verifyWindowsInstaller(download.path, signal)
        if (isAppStopping()) throw createAppStoppingError()
        signal.throwIfAborted()
      }
      const canFallbackToDirectInstaller = path.extname(download.path).toLowerCase() === '.exe'
      const updaterPath = path.join(maintenanceRoot, 'ZToolsUpdater.exe')
      let useDirectInstallerFallback = false
      try {
        await fs.mkdir(maintenanceRoot, { recursive: true })
        await fs.copyFile(path.join(this.#runtimePaths.installRoot, 'ZToolsUpdater.exe'), updaterPath)
      } catch (stageError) {
        if (!canFallbackToDirectInstaller) throw stageError
        useDirectInstallerFallback = true
        console.warn('准备临时 ZToolsUpdater.exe 失败，回退为直接静默运行已校验安装包', stageError)
      }
      if (isAppStopping()) throw createAppStoppingError()
      signal.throwIfAborted()
      download.started = true
      download.state = 'started'
      this.#appHandoffStarted = true
      await persistDownloadMetadata(download, 'started').catch(() => undefined)
      if (isAppStopping()) throw createAppStoppingError()
      signal.throwIfAborted()
      if (this.#onBeforeAppHandoff) {
        handoffPrepared = true
        try {
          await this.#onBeforeAppHandoff()
        } catch (prepareError) {
          console.warn('应用更新交接前暂停后台索引服务失败，继续更新流程', prepareError)
        }
      }
      if (isAppStopping()) throw createAppStoppingError()
      signal.throwIfAborted()
      const updaterLocaleArg = `--lang=${getResolvedLocale()}`
      const currentVersion = String(this.#appVersion ?? '').trim()
      const targetVersion = String(version ?? '').trim()
      const updaterArgs = [
        '--ui',
        `--source=${download.path}`,
        `--target=${this.#runtimePaths.installRoot}`,
        ...(currentVersion ? [`--source-version=${currentVersion}`] : []),
        ...(targetVersion ? [`--target-version=${targetVersion}`] : []),
        '--updated',
        '--need-cleanup',
        updaterLocaleArg
      ]
      const runDirectInstaller = () => this.#runUpdater(
        download.path,
        ['/S', `/D=${this.#runtimePaths.installRoot}`, '--updated', '--need-cleanup', updaterLocaleArg],
        path.dirname(download.path),
        handoffStopController.signal,
        { windowsHide: true }
      )
      // Let the native updater resolve scope through the Unicode Win32 registry API.
      let runOutcome: { exitCode: number; handedOffOnExit: boolean }
      if (useDirectInstallerFallback) {
        runOutcome = await awaitUpdaterOrAppStop(runDirectInstaller())
      } else {
        try {
          runOutcome = await awaitUpdaterOrAppStop(this.#runUpdater(
            updaterPath,
            updaterArgs,
            maintenanceRoot,
            handoffStopController.signal,
            { windowsHide: false }
          ))
        } catch (launchError) {
          const errnoCode =
            launchError && typeof launchError === 'object' && 'code' in launchError
              ? (launchError as { code?: unknown }).code
              : undefined
          const blockedBySystemPolicy = errnoCode === 'EACCES' || errnoCode === 'EPERM'
          if (!canFallbackToDirectInstaller || !blockedBySystemPolicy) throw launchError
          console.warn('临时 ZToolsUpdater.exe 被系统执行策略拦截，回退为直接静默运行已校验安装包', launchError)
          runOutcome = await awaitUpdaterOrAppStop(runDirectInstaller())
        }
      }
      handedOffOnExit = runOutcome.handedOffOnExit
      if (!handedOffOnExit) {
        if (runOutcome.exitCode === UAC_CANCELLED_EXIT_CODE) {
          throw new ZToolsError(errorCodes.cancelled, t('update.uacCancelled'))
        }
        if (runOutcome.exitCode !== 0) {
          throw new ZToolsError(errorCodes.processError, t('update.updaterFailed', { exitCode: runOutcome.exitCode }))
        }
      }
    } catch (error) {
      download.started = false
      download.state = 'downloaded'
      this.#appHandoffStarted = appHandoffWasStarted
      await persistDownloadMetadata(download, 'downloaded').catch(() => undefined)
      if (handoffPrepared && this.#onAppHandoffAborted && !isAppStopping() && !isAppStoppingReason(error)) {
        try {
          await this.#onAppHandoffAborted()
        } catch (resumeError) {
          console.warn('应用更新交接中止后恢复后台索引服务失败', resumeError)
        }
      }
      if (isAppStopping() || isAppStoppingReason(error)) {
        throw createAppStoppingError()
      }
      if (error instanceof ZToolsError) throw error
      const detail = error instanceof Error ? error.message.slice(0, 256) : String(error)
      throw new ZToolsError(errorCodes.processError, t('update.prepareFailed', { detail }))
    } finally {
      signal.removeEventListener('abort', syncHandoffStop)
      this.#stopping.signal.removeEventListener('abort', syncHandoffStop)
      // 外部更新器触发应用退出时仍在 maintenanceRoot 内运行，延迟交由新版本启动后的 cleanupConsumedDownloads 清理
      if (!handedOffOnExit) {
        await fs.rm(maintenanceRoot, { recursive: true, force: true }).catch(() => undefined)
      }
      this.#installing.delete(download.operationId)
    }
    return { success: true, operationId: download.operationId, state: 'started', restartRequired: true }
  }

  async #installWeb(
    params: UpdatePackageParams,
    signal: AbortSignal
  ): Promise<{
    success: true
    operationId: string
    state: 'completed'
    restartRequired: false
    reloadRequired: boolean
    deferred?: boolean
    version: string
  }> {
    if (!this.#webResources) {
      throw new ZToolsError(errorCodes.notSupported, t('update.webResourceDisabled'))
    }
    if (this.#appHandoffStarted) {
      throw new ZToolsError(errorCodes.invalidRequest, t('update.webBlockedByAppHandoff'))
    }
    const version = normalizeVersion(params.version, t('update.target.generic'))
    const requestedChecksum = normalizeChecksum(params.checksum)
    if (!requestedChecksum) {
      throw new ZToolsError(errorCodes.dataCorrupt, t('update.webMissingChecksum'))
    }
    this.#assertVerifiedWeb(params)
    const download = await this.#resolveDownload(params, 'web', version, requestedChecksum, signal)
    if (!download) throw new ZToolsError(errorCodes.invalidRequest, t('update.noWebPackage'))
    if (!download.checksum || !(await isUsableDownload(download, signal))) {
      await fs.rm(download.path, { force: true }).catch(() => undefined)
      await fs.rm(download.metadataPath, { force: true }).catch(() => undefined)
      this.#operations.delete(download.operationId)
      throw new ZToolsError(errorCodes.dataCorrupt, t('update.webPackageCorrupt'))
    }
    signal.throwIfAborted()
    this.#assertVerifiedWeb(params)
    if (this.#installing.has(download.operationId)) {
      throw new ZToolsError(errorCodes.invalidRequest, t('update.webPackageInProgress'))
    }
    this.#installing.add(download.operationId)
    try {
      if (params.mode === 'deferred') {
        const staged = await this.#webResources.stageArchive(download.path, version, signal)
        return {
          success: true,
          operationId: staged.operationId,
          state: 'completed',
          restartRequired: false,
          reloadRequired: false,
          deferred: true,
          version: staged.version
        }
      }
      const result = await this.#webResources.applyArchive(download.path, version, signal)
      this.#webVersion = result.version
      return {
        success: true,
        operationId: result.operationId,
        state: 'completed',
        restartRequired: false,
        reloadRequired: true,
        version: result.version
      }
    } finally {
      this.#installing.delete(download.operationId)
    }
  }

  refreshWebVersion(): void {
    if (this.#webResources) this.#webVersion = this.#webResources.version
  }

  #trackCleanup(task: Promise<unknown>): void {
    const tracked = task.catch(() => undefined).finally(() => {
      this.#pendingCleanups.delete(tracked)
    })
    this.#pendingCleanups.add(tracked)
  }

  cancel(): { success: true; cancelled: string[]; installing: boolean } {
    const cancelled: string[] = []
    for (const [operationId, operation] of this.#operations) {
      if (operation.started || this.#installing.has(operationId)) continue
      operation.controller.abort(errorCodes.appStopping)
      this.#trackCleanup(fs.rm(operation.path, { force: true }))
      this.#trackCleanup(fs.rm(operation.metadataPath, { force: true }))
      this.#operations.delete(operationId)
      cancelled.push(operationId)
    }
    return { success: true, cancelled, installing: this.#installing.size > 0 || this.#appHandoffStarted }
  }

  async stop(): Promise<void> {
    this.#webCheckRevision++
    this.#verifiedWeb = null
    this.#stopping.abort(errorCodes.appStopping)
    this.cancel()
    await Promise.allSettled([...this.#activeDownloads])
    await this.#installQueue
    await Promise.allSettled([...this.#pendingCleanups])
  }

  /**
   * 清理已消费（state === 'started'）或版本不高于当前运行版本的更新安装包及残留临时目录。
   * 必须在主程序完成部署就绪握手（signalDeploymentReady）之后调用，遇到安装器进程尚未退出的文件锁时自动退避重试。
   */
  async cleanupConsumedDownloads(options: {
    needCleanup?: boolean | undefined
    retryDelaysMs?: readonly number[] | undefined
  } = {}): Promise<void> {
    if (this.#platform !== 'win32' && this.#platform !== 'darwin') return
    try {
      const downloadRoot = path.join(this.#runtimePaths.transactionRoot, 'Downloads')
      const entries = await fs.readdir(downloadRoot, { withFileTypes: true }).catch(() => undefined)
      const activePaths = new Set<string>()
      for (const operation of this.#operations.values()) {
        if (operation.state === 'downloading' || this.#installing.has(operation.operationId)) {
          activePaths.add(path.resolve(operation.path))
          activePaths.add(path.resolve(operation.metadataPath))
        }
      }

      const retainedPackagePaths = new Set<string>()
      if (entries) {
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue
          const metadataPath = path.resolve(downloadRoot, entry.name)
          if (activePaths.has(metadataPath)) continue

          let metadata: Partial<DownloadMetadata> | undefined
          try {
            metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8')) as Partial<DownloadMetadata>
          } catch {
            await removePathWithRetry(metadataPath, { retryDelaysMs: options.retryDelaysMs })
            continue
          }

          const rawTargetPath = typeof metadata.path === 'string' && isDirectDownloadPath(downloadRoot, metadata.path)
            ? path.resolve(metadata.path)
            : path.resolve(downloadRoot, entry.name.slice(0, -'.json'.length))

          const currentBaseline = metadata.type === 'web' ? this.#webVersion : this.#appVersion
          const versionOutdated = typeof metadata.version === 'string' &&
            PRODUCT_VERSION_PATTERN.test(metadata.version) &&
            compareVersions(metadata.version, currentBaseline) <= 0
          const consumedOrStale =
            metadata.state === 'started' ||
            versionOutdated ||
            (options.needCleanup === true && metadata.state === 'downloading')

          if (!consumedOrStale) {
            retainedPackagePaths.add(rawTargetPath)
            continue
          }

          if (typeof metadata.operationId === 'string' && !this.#installing.has(metadata.operationId)) {
            this.#operations.delete(metadata.operationId)
          }
          if (!activePaths.has(rawTargetPath)) {
            await removePathWithRetry(rawTargetPath, { retryDelaysMs: options.retryDelaysMs })
            await removePathWithRetry(rawTargetPath + '.tmp', { retryDelaysMs: options.retryDelaysMs })
          }
          await removePathWithRetry(metadataPath, { retryDelaysMs: options.retryDelaysMs })
          await removePathWithRetry(metadataPath + '.tmp', { retryDelaysMs: options.retryDelaysMs })
        }

        if (options.needCleanup === true) {
          const remaining = await fs.readdir(downloadRoot, { withFileTypes: true }).catch(() => undefined)
          if (remaining) {
            for (const entry of remaining) {
              if (!entry.isFile() || entry.name.endsWith('.json')) continue
              const candidatePath = path.resolve(downloadRoot, entry.name)
              if (activePaths.has(candidatePath) || retainedPackagePaths.has(candidatePath)) continue
              const lowerName = entry.name.toLowerCase()
              if (
                lowerName.endsWith('.tmp') ||
                lowerName.endsWith('.part') ||
                (lowerName.startsWith('app-') && (lowerName.endsWith('.exe') || lowerName.endsWith('.dmg'))) ||
                ((lowerName.startsWith('app-') || lowerName.startsWith('web-')) && lowerName.endsWith('.zip'))
              ) {
                await removePathWithRetry(candidatePath, { retryDelaysMs: options.retryDelaysMs })
              }
            }
          }
        }
      }

      if (this.#installing.size === 0 && !this.#appHandoffStarted) {
        const maintenanceRoot = path.join(this.#runtimePaths.transactionRoot, 'Maintenance')
        const maintenanceEntries = await fs.readdir(maintenanceRoot, { withFileTypes: true }).catch(() => undefined)
        if (maintenanceEntries) {
          for (const entry of maintenanceEntries) {
            const entryPath = path.join(maintenanceRoot, entry.name)
            await removePathWithRetry(entryPath, {
              recursive: entry.isDirectory(),
              retryDelaysMs: options.retryDelaysMs
            })
          }
        }
      }
    } catch (error) {
      console.warn('清理已消费更新安装包失败:', error)
    }
  }

  #publishProgress(progress: UpdateProgress): void {
    for (const listener of this.#progressListeners) {
      try {
        listener(progress)
      } catch (error) {
        console.warn('更新进度监听器失败:', error)
      }
    }
  }
}
