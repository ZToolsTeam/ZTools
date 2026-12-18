import { createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import yauzl, { type Entry } from 'yauzl'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type { RuntimePaths } from '../runtime/runtime-paths.js'

const WEB_ARCHIVE_LIMIT = 2 * 1024 * 1024 * 1024
const WEB_EXPANDED_LIMIT = 4 * 1024 * 1024 * 1024
const ENTRY_EXPANDED_LIMIT = 1024 * 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 100_000
const MAX_VERSION_BYTES = 1024 * 1024
const POINTER_SCHEMA_VERSION = 1
const TRANSACTION_SCHEMA_VERSION = 1
const QUARANTINE_SCHEMA_VERSION = 1
const BOOTING_SCHEMA_VERSION = 1
const MAX_QUARANTINE_ENTRIES = 20
const MAX_RETAINED_VERSION_DIRS = 2
const VERSION_PATTERN = /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/
const WINDOWS_DEVICE_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

type TransactionState = 'prepared' | 'activated'

interface ActivePointer {
  schemaVersion: typeof POINTER_SCHEMA_VERSION
  operationId: string
  version: string
  directory: string
  /** 仅内置拷贝（operationId === 'bundled'）记录：拷贝时内置资源的内容指纹，用于发现同版本号的新构建 */
  bundledFingerprint?: string
}

interface BootingMarker {
  schemaVersion: typeof BOOTING_SCHEMA_VERSION
  operationId: string
  version: string
  directory: string
  startedAt: string
}

interface QuarantineRecord {
  version: string
  reason: string
  quarantinedAt: string
}

interface QuarantineFile {
  schemaVersion: typeof QUARANTINE_SCHEMA_VERSION
  entries: QuarantineRecord[]
}

export interface WebResourceStateSnapshot {
  version: string
  isBundled: boolean
  pendingVersion: string | null
  bootingVersion: string | null
  quarantinedVersions: string[]
}

export interface WebResourceStageResult {
  operationId: string
  version: string
  root: string
  previousVersion: string
  deferred: true
}

interface BundledInfo {
  version: string
  fingerprint: string
}

const BUNDLED_OPERATION_ID = 'bundled'

interface WebTransaction {
  schemaVersion: typeof TRANSACTION_SCHEMA_VERSION
  operationId: string
  state: TransactionState
  staging: string
  directory: string
  previous: ActivePointer
  next: ActivePointer
}

export interface WebResourceServiceOptions {
  bundledRoot: string
  runtimePaths: Pick<RuntimePaths, 'businessDataRoot'>
}

export interface WebResourceUpdateResult {
  operationId: string
  version: string
  root: string
  previousVersion: string
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === '' || (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

function normalizeVersion(value: string): string {
  if (!VERSION_PATTERN.test(value)) {
    throw new ZToolsError(errorCodes.dataCorrupt, 'Invalid web resource version format')
  }
  return value
}

function requireNotAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  throw signal.reason instanceof Error
    ? signal.reason
    : new ZToolsError(errorCodes.appStopping, 'Web resource update cancelled')
}

function validateArchivePath(fileName: string): string[] {
  if (
    fileName.length === 0 ||
    fileName.length > 32 * 1024 ||
    fileName.includes('\0') ||
    fileName.includes('\\')
  ) {
    throw new ZToolsError(errorCodes.dataCorrupt, 'Web ZIP archive contains an invalid path')
  }
  const normalized = fileName.endsWith('/') ? fileName.slice(0, -1) : fileName
  const segments = normalized.split('/')
  if (
    normalized === '' ||
    path.posix.isAbsolute(normalized) ||
    segments.some((segment) =>
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      segment.includes(':') ||
      segment.endsWith('.') ||
      segment.endsWith(' ') ||
      WINDOWS_DEVICE_PATTERN.test(segment)
    )
  ) {
    throw new ZToolsError(errorCodes.dataCorrupt, 'Web ZIP archive contains an unsafe path')
  }
  return segments
}

function isSymlink(entry: Entry): boolean {
  const hostSystem = entry.versionMadeBy >>> 8
  const unixMode = entry.externalFileAttributes >>> 16
  return hostSystem === 3 && (unixMode & 0o170000) === 0o120000
}

async function lstatOrUndefined(target: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | undefined> {
  return fs.lstat(target).catch(() => undefined)
}

async function requireOrdinaryDirectory(target: string, message: string): Promise<void> {
  const stats = await lstatOrUndefined(target)
  if (!stats?.isDirectory() || stats.isSymbolicLink()) {
    throw new ZToolsError(errorCodes.storageError, message)
  }
}

async function requireOrdinaryFile(target: string, message: string): Promise<void> {
  const stats = await lstatOrUndefined(target)
  if (!stats?.isFile() || stats.isSymbolicLink()) {
    throw new ZToolsError(errorCodes.dataCorrupt, message)
  }
}

async function validateOrdinaryTree(root: string): Promise<void> {
  await requireOrdinaryDirectory(root, 'Web resource root is not an ordinary directory')
  const pending = [path.resolve(root)]
  while (pending.length > 0) {
    const current = pending.pop() as string
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const target = path.join(current, entry.name)
      if (entry.isSymbolicLink()) {
        throw new ZToolsError(errorCodes.dataCorrupt, 'Web resources cannot contain symbolic links')
      }
      if (entry.isDirectory()) {
        pending.push(target)
      } else if (!entry.isFile()) {
        throw new ZToolsError(errorCodes.dataCorrupt, 'Web resources contain unsupported file types')
      }
    }
  }
}

const COPY_CONCURRENCY = 8

// Electron's ASAR filesystem supports file reads but not recursive fs.cp; copy
// the bundled tree through ordinary reads so first-run production startup works.
async function copyBundledTree(source: string, destination: string): Promise<void> {
  await requireOrdinaryDirectory(source, 'Web resource root is not an ordinary directory')
  await fs.mkdir(destination)
  const fileTasks: Array<{ sourcePath: string; destinationPath: string }> = []
  const pendingDirs: Array<{ sourceDir: string; destinationDir: string }> = [
    { sourceDir: source, destinationDir: destination }
  ]

  while (pendingDirs.length > 0) {
    const { sourceDir, destinationDir } = pendingDirs.pop()!
    const entries = await fs.readdir(sourceDir, { withFileTypes: true })
    for (const entry of entries) {
      const sourcePath = path.join(sourceDir, entry.name)
      const destinationPath = path.join(destinationDir, entry.name)
      if (entry.isSymbolicLink()) {
        throw new ZToolsError(errorCodes.dataCorrupt, 'Web resources cannot contain symbolic links')
      }
      if (entry.isDirectory()) {
        await fs.mkdir(destinationPath)
        pendingDirs.push({ sourceDir: sourcePath, destinationDir: destinationPath })
      } else if (entry.isFile()) {
        fileTasks.push({ sourcePath, destinationPath })
      } else {
        throw new ZToolsError(errorCodes.dataCorrupt, 'Web resources contain unsupported file types')
      }
    }
  }

  let cursor = 0
  const workerCount = Math.min(COPY_CONCURRENCY, fileTasks.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < fileTasks.length) {
        const index = cursor++
        const task = fileTasks[index]!
        await fs.writeFile(task.destinationPath, await fs.readFile(task.sourcePath))
      }
    })
  )
}

async function readWebVersion(root: string): Promise<string> {
  const versionFile = path.join(root, 'version.json')
  await requireOrdinaryFile(versionFile, 'Web resources are missing version.json')
  const stats = await fs.stat(versionFile)
  if (stats.size > MAX_VERSION_BYTES) {
    throw new ZToolsError(errorCodes.fileTooLarge, 'Web version.json exceeds size limit')
  }
  let value: unknown
  try {
    value = JSON.parse((await fs.readFile(versionFile, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    throw new ZToolsError(errorCodes.dataCorrupt, 'Web version.json is not valid JSON')
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    typeof value.version !== 'string'
  ) {
    throw new ZToolsError(errorCodes.dataCorrupt, 'Web version.json is missing a valid version')
  }
  return normalizeVersion(value.version)
}

async function validateWebRoot(root: string, expectedVersion?: string): Promise<string> {
  await validateOrdinaryTree(root)
  await requireOrdinaryFile(path.join(root, 'index.html'), 'Web resources are missing entry index.html')
  const version = await readWebVersion(root)
  if (expectedVersion !== undefined && version !== expectedVersion) {
    throw new ZToolsError(errorCodes.dataCorrupt, 'Web resource version does not match update request')
  }
  return version
}

async function atomicWriteJson(target: string, value: unknown): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`
  const handle = await fs.open(temporary, 'wx')
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await fs.rename(temporary, target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' && code !== 'EPERM') throw error
    await fs.rm(target, { force: true })
    await fs.rename(temporary, target)
  }
}

async function readJson(target: string): Promise<unknown | undefined> {
  try {
    return JSON.parse((await fs.readFile(target, 'utf8')).replace(/^\uFEFF/, '')) as unknown
  } catch {
    return undefined
  }
}

function isPointer(value: unknown): value is ActivePointer {
  const fingerprint = typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>).bundledFingerprint
    : undefined
  return typeof value === 'object' && value !== null &&
    (value as Record<string, unknown>).schemaVersion === POINTER_SCHEMA_VERSION &&
    typeof (value as Record<string, unknown>).operationId === 'string' &&
    typeof (value as Record<string, unknown>).version === 'string' &&
    typeof (value as Record<string, unknown>).directory === 'string' &&
    (fingerprint === undefined || typeof fingerprint === 'string')
}

/**
 * 内置资源指纹：version.json + index.html。index.html 引用的产物文件名带内容哈希，
 * 任意一次前端重新构建都会改变指纹，即使 version.json 的版本号没变。
 */
async function readBundledFingerprint(root: string): Promise<string> {
  const hash = createHash('sha256')
  hash.update(await fs.readFile(path.join(root, 'version.json')))
  hash.update('\0')
  hash.update(await fs.readFile(path.join(root, 'index.html')))
  return hash.digest('hex')
}

/** 数字段逐段比较（1.1.7.1 < 1.1.8）；预发布 / 构建后缀不参与比较 */
export function compareWebVersions(left: string, right: string): number {
  const parts = (value: string) => (value.split(/[-+]/)[0] ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0)
  const a = parts(left)
  const b = parts(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

/**
 * 启动时是否应以内置资源替换当前激活资源：
 * - 当前是内置拷贝：指纹不同即刷新（覆盖安装同版本号的新构建、开发态重新构建）；
 * - 当前是热更新资源：仅当内置版本严格更高（安装包已越过热更新版本）才切回内置。
 */
export function shouldRefreshFromBundled(
  active: Pick<ActivePointer, 'operationId' | 'version' | 'bundledFingerprint'>,
  bundled: BundledInfo
): boolean {
  if (active.operationId === BUNDLED_OPERATION_ID) {
    return active.bundledFingerprint !== bundled.fingerprint
  }
  return compareWebVersions(bundled.version, active.version) > 0
}

function isTransaction(value: unknown): value is WebTransaction {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return record.schemaVersion === TRANSACTION_SCHEMA_VERSION &&
    typeof record.operationId === 'string' &&
    (record.state === 'prepared' || record.state === 'activated') &&
    typeof record.staging === 'string' &&
    typeof record.directory === 'string' &&
    isPointer(record.previous) &&
    isPointer(record.next)
}

function isSafeDirectoryName(value: string): boolean {
  return value.length > 0 &&
    path.basename(value) === value &&
    !value.includes('/') &&
    !value.includes('\\') &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('\0')
}

function isDirectChild(root: string, candidate: string): boolean {
  const normalizedRoot = path.resolve(root)
  const normalizedCandidate = path.resolve(candidate)
  return path.dirname(normalizedCandidate) === normalizedRoot
}

function isBootingMarker(value: unknown): value is BootingMarker {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return record.schemaVersion === BOOTING_SCHEMA_VERSION &&
    typeof record.operationId === 'string' &&
    typeof record.version === 'string' &&
    typeof record.directory === 'string' &&
    typeof record.startedAt === 'string'
}

function isQuarantineFile(value: unknown): value is QuarantineFile {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== QUARANTINE_SCHEMA_VERSION || !Array.isArray(record.entries)) return false
  return record.entries.every((item) =>
    typeof item === 'object' &&
    item !== null &&
    typeof (item as Record<string, unknown>).version === 'string' &&
    typeof (item as Record<string, unknown>).reason === 'string' &&
    typeof (item as Record<string, unknown>).quarantinedAt === 'string'
  )
}

export class WebResourceService {
  readonly #bundledRoot: string
  readonly #webRoot: string
  readonly #versionsRoot: string
  readonly #stagingRoot: string
  readonly #transactionRoot: string
  readonly #pointerPath: string
  readonly #pendingPointerPath: string
  readonly #bootingMarkerPath: string
  readonly #quarantinePath: string
  #active: ActivePointer | undefined
  #pending: ActivePointer | undefined
  #booting: BootingMarker | undefined
  #quarantined: QuarantineRecord[] = []
  #initialized = false
  #pendingOperationId: string | undefined
  #mutationQueue: Promise<void> = Promise.resolve()

  constructor(options: WebResourceServiceOptions) {
    this.#bundledRoot = path.resolve(options.bundledRoot)
    this.#webRoot = path.join(path.dirname(path.resolve(options.runtimePaths.businessDataRoot)), 'Web')
    this.#versionsRoot = path.join(this.#webRoot, 'versions')
    this.#stagingRoot = path.join(this.#webRoot, 'staging')
    this.#transactionRoot = path.join(this.#webRoot, 'transactions')
    this.#pointerPath = path.join(this.#webRoot, 'active.json')
    this.#pendingPointerPath = path.join(this.#webRoot, 'pending.json')
    this.#bootingMarkerPath = path.join(this.#webRoot, 'booting.json')
    this.#quarantinePath = path.join(this.#webRoot, 'quarantine.json')
  }

  get root(): string {
    if (!this.#active) throw new Error('WebResourceService is not initialized')
    return path.join(this.#versionsRoot, this.#active.directory)
  }

  get version(): string {
    if (!this.#active) throw new Error('WebResourceService is not initialized')
    return this.#active.version
  }

  get isBundled(): boolean {
    if (!this.#active) throw new Error('WebResourceService is not initialized')
    return this.#active.operationId === BUNDLED_OPERATION_ID
  }

  get pendingVersion(): string | null {
    return this.#pending?.version ?? null
  }

  isQuarantined(version: string): boolean {
    const normalized = version.trim()
    return this.#quarantined.some((entry) => entry.version === normalized)
  }

  getState(): WebResourceStateSnapshot {
    if (!this.#active) throw new Error('WebResourceService is not initialized')
    return {
      version: this.#active.version,
      isBundled: this.#active.operationId === BUNDLED_OPERATION_ID,
      pendingVersion: this.#pending?.version ?? null,
      bootingVersion: this.#booting?.version ?? null,
      quarantinedVersions: this.#quarantined.map((entry) => entry.version)
    }
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return
    await fs.mkdir(this.#webRoot, { recursive: true })
    await requireOrdinaryDirectory(this.#webRoot, 'Web resource directory is not an ordinary directory')
    await fs.mkdir(this.#versionsRoot, { recursive: true })
    await fs.mkdir(this.#stagingRoot, { recursive: true })
    await fs.mkdir(this.#transactionRoot, { recursive: true })
    await requireOrdinaryDirectory(this.#versionsRoot, 'Web versions directory is not an ordinary directory')
    await requireOrdinaryDirectory(this.#stagingRoot, 'Web staging directory is not an ordinary directory')
    await requireOrdinaryDirectory(this.#transactionRoot, 'Web transactions directory is not an ordinary directory')
    await this.#recoverTransactions()
    this.#quarantined = await this.#readQuarantineList()

    // 冷启动闪退检测：若上次启动热更槽位未完成健康确认即退出，直接拉黑该版本并准备回退内置
    const staleBooting = await this.#readBootingMarker()
    if (staleBooting) {
      await this.#addQuarantineEntry(staleBooting.version, 'boot_crash_unconfirmed')
      await fs.rm(this.#bootingMarkerPath, { force: true }).catch(() => undefined)
      console.warn('Detected unconfirmed web OTA boot; quarantined version and falling back', {
        version: staleBooting.version,
        operationId: staleBooting.operationId
      })
    }

    let active = await this.#readActivePointer()
    let promotedPending = false
    const pending = await this.#readPointerFile(this.#pendingPointerPath)
    if (pending) {
      if (this.isQuarantined(pending.version)) {
        await fs.rm(this.#pendingPointerPath, { force: true }).catch(() => undefined)
      } else {
        await atomicWriteJson(this.#pointerPath, pending)
        await fs.rm(this.#pendingPointerPath, { force: true }).catch(() => undefined)
        active = pending
        promotedPending = true
        console.info('Promoted pending web OTA slot on startup', {
          version: pending.version,
          operationId: pending.operationId
        })
      }
    }

    if (!active || (active.operationId !== BUNDLED_OPERATION_ID && this.isQuarantined(active.version))) {
      // 首次启动、指针损坏或当前热更版本已被拉黑：切回内置兜底资源
      active = await this.#installBundled(await this.#inspectBundled())
      promotedPending = false
    } else {
      const before = active
      active = await this.#refreshFromBundledIfNeeded(active)
      if (active.operationId === BUNDLED_OPERATION_ID && before.operationId !== BUNDLED_OPERATION_ID) {
        promotedPending = false
      }
    }

    this.#active = active
    this.#pending = undefined
    if (promotedPending && active.operationId !== BUNDLED_OPERATION_ID) {
      await this.#writeBootingMarker(active)
    } else {
      this.#booting = undefined
      await fs.rm(this.#bootingMarkerPath, { force: true }).catch(() => undefined)
    }
    this.#initialized = true
  }

  async #inspectBundled(): Promise<BundledInfo> {
    // 仅验证入口文件与版本清单并计算指纹，避免每次冷启动都对 app.asar 全树遍历触发大量 ASAR fs.Stats 调用；
    // 真正需要复制落地时，copyBundledTree 与目标盘 validateWebRoot 会完整校验文件类型与符号链接。
    await requireOrdinaryDirectory(this.#bundledRoot, 'Web resource root is not an ordinary directory')
    await requireOrdinaryFile(path.join(this.#bundledRoot, 'index.html'), 'Web resources are missing entry index.html')
    const version = await readWebVersion(this.#bundledRoot)
    return { version, fingerprint: await readBundledFingerprint(this.#bundledRoot) }
  }

  async #installBundled(bundled: BundledInfo): Promise<ActivePointer> {
    const directory = `bundled-${bundled.version}-${randomUUID()}`
    const target = path.join(this.#versionsRoot, directory)
    try {
      await copyBundledTree(this.#bundledRoot, target)
      await validateWebRoot(target, bundled.version)
    } catch (error) {
      await fs.rm(target, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    const pointer: ActivePointer = {
      schemaVersion: POINTER_SCHEMA_VERSION,
      operationId: BUNDLED_OPERATION_ID,
      version: bundled.version,
      directory,
      bundledFingerprint: bundled.fingerprint
    }
    await atomicWriteJson(this.#pointerPath, pointer)
    return pointer
  }

  /**
   * 已有激活资源时的刷新：任何失败都保留原资源继续启动，只记录日志。
   * 事务恢复已在此之前完成（事务日志全部处理并删除），不存在待确认的热更新，可安全切换。
   */
  async #refreshFromBundledIfNeeded(active: ActivePointer): Promise<ActivePointer> {
    let bundled: BundledInfo
    try {
      bundled = await this.#inspectBundled()
    } catch (error) {
      console.warn('Bundled web resources unavailable; keeping active resources', { error })
      return active
    }
    if (!shouldRefreshFromBundled(active, bundled)) return active
    let next: ActivePointer
    try {
      next = await this.#installBundled(bundled)
    } catch (error) {
      console.warn('Refreshing bundled web resources failed; keeping active resources', { error })
      return active
    }
    console.info('Web resources refreshed from bundled build', {
      previousVersion: active.version,
      previousOperationId: active.operationId,
      version: next.version
    })
    const previousRoot = path.join(this.#versionsRoot, active.directory)
    if (isSafeDirectoryName(active.directory) && isDirectChild(this.#versionsRoot, previousRoot) && active.directory !== next.directory) {
      await fs.rm(previousRoot, { recursive: true, force: true }).catch((error: unknown) => {
        console.warn('Removing superseded web resources failed', { directory: active.directory, error })
      })
    }
    return next
  }

  async applyArchive(
    archivePath: string,
    requestedVersion: string,
    signal: AbortSignal = new AbortController().signal
  ): Promise<WebResourceUpdateResult> {
    const previous = this.#mutationQueue
    const task = previous.then(() => this.#applyArchive(archivePath, requestedVersion, signal))
    this.#mutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  /**
   * 静默准备热更新槽位（不切换当前运行中的 active.json，等待下次冷启动或安全空闲时激活）。
   */
  async stageArchive(
    archivePath: string,
    requestedVersion: string,
    signal: AbortSignal = new AbortController().signal
  ): Promise<WebResourceStageResult> {
    const previous = this.#mutationQueue
    const task = previous.then(() => this.#stageArchive(archivePath, requestedVersion, signal))
    this.#mutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  /** 将已准备的 pending 槽位原子切换为 active 并写入 booting 守卫标记 */
  async activatePending(): Promise<WebResourceUpdateResult | null> {
    const previous = this.#mutationQueue
    const task = previous.then(() => this.#activatePending())
    this.#mutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  /** 渲染层完成健康握手后清除 booting 标记并清理过期历史版本目录 */
  async confirmBootHealthy(): Promise<void> {
    const previous = this.#mutationQueue
    const task = previous.then(() => this.#confirmBootHealthy())
    this.#mutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  /** 启动超时/加载失败/进程崩溃时拉黑坏版本并原子回退到内置版本 */
  async quarantineAndRollbackToBundled(
    failedVersion?: string,
    reason = 'health_check_failed'
  ): Promise<{ restoredVersion: string; quarantinedVersion: string | null }> {
    const previous = this.#mutationQueue
    const task = previous.then(() => this.#quarantineAndRollbackToBundled(failedVersion, reason))
    this.#mutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  /** 用户设置页手动重置或远端 killSwitch 撤回时回退内置版本 */
  async resetToBundled(options: { quarantineCurrent?: boolean; reason?: string } = {}): Promise<{ restoredVersion: string }> {
    const previous = this.#mutationQueue
    const task = previous.then(() => this.#resetToBundled(options))
    this.#mutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  async confirm(operationId: string): Promise<void> {
    const previous = this.#mutationQueue
    const task = previous.then(() => this.#confirm(operationId))
    this.#mutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  async rollback(operationId: string): Promise<void> {
    const previous = this.#mutationQueue
    const task = previous.then(() => this.#rollback(operationId))
    this.#mutationQueue = task.then(() => undefined, () => undefined)
    return task
  }

  async #validateArchiveFile(archivePath: string): Promise<string> {
    const archive = path.resolve(archivePath)
    if (path.extname(archive).toLowerCase() !== '.zip') {
      throw new ZToolsError(errorCodes.invalidRequest, 'Web update package must be a ZIP archive')
    }
    const archiveStats = await lstatOrUndefined(archive)
    if (!archiveStats?.isFile() || archiveStats.isSymbolicLink()) {
      throw new ZToolsError(errorCodes.dataCorrupt, 'Web update package is not an ordinary file')
    }
    if (archiveStats.size > WEB_ARCHIVE_LIMIT) {
      throw new ZToolsError(errorCodes.fileTooLarge, 'Web update package exceeds size limit')
    }
    return archive
  }

  async #applyArchive(
    archivePath: string,
    requestedVersion: string,
    signal: AbortSignal
  ): Promise<WebResourceUpdateResult> {
    if (!this.#initialized || !this.#active) throw new Error('WebResourceService is not initialized')
    if (this.#pendingOperationId) {
      throw new ZToolsError(errorCodes.invalidRequest, 'A pending web resource transaction already exists')
    }
    const version = normalizeVersion(requestedVersion)
    const archive = await this.#validateArchiveFile(archivePath)
    requireNotAborted(signal)

    const operationId = randomUUID()
    const staging = path.join(this.#stagingRoot, operationId)
    const directory = `web-${version}-${operationId}`
    const destination = path.join(this.#versionsRoot, directory)
    const next: ActivePointer = {
      schemaVersion: POINTER_SCHEMA_VERSION,
      operationId,
      version,
      directory
    }
    const transaction: WebTransaction = {
      schemaVersion: TRANSACTION_SCHEMA_VERSION,
      operationId,
      state: 'prepared',
      staging,
      directory: destination,
      previous: this.#active,
      next
    }
    const transactionPath = path.join(this.#transactionRoot, `${operationId}.json`)
    let switched = false
    try {
      await fs.mkdir(staging, { recursive: false })
      await atomicWriteJson(transactionPath, transaction)
      await this.#extractArchive(archive, staging, signal)
      requireNotAborted(signal)
      await validateWebRoot(staging, version)
      await fs.rename(staging, destination)
      await atomicWriteJson(transactionPath, { ...transaction, state: 'activated' })
      await atomicWriteJson(this.#pointerPath, next)
      switched = true
      this.#active = next
      this.#pendingOperationId = operationId
      console.info('Web resource transaction activated', {
        operationId,
        version,
        previousVersion: transaction.previous.version
      })
      return {
        operationId,
        version,
        root: destination,
        previousVersion: transaction.previous.version
      }
    } catch (error) {
      if (switched) {
        try {
          await atomicWriteJson(this.#pointerPath, transaction.previous)
          this.#active = transaction.previous
        } catch (rollbackError) {
          console.error('Web resource pointer rollback failed', {
            operationId,
            error: rollbackError
          })
          throw new ZToolsError(errorCodes.storageError, 'Web update failed and previous active pointer rollback failed')
        }
      }
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
      await fs.rm(destination, { recursive: true, force: true }).catch(() => undefined)
      await fs.rm(transactionPath, { force: true }).catch(() => undefined)
      throw error instanceof ZToolsError
        ? error
        : new ZToolsError(errorCodes.dataCorrupt, 'Failed to extract or activate web update package')
    }
  }

  async #confirm(operationId: string): Promise<void> {
    if (!this.#initialized) throw new Error('WebResourceService is not initialized')
    if (this.#pendingOperationId !== operationId) return
    const transactionPath = path.join(this.#transactionRoot, `${operationId}.json`)
    await fs.rm(transactionPath, { force: true })
    await fs.rm(path.join(this.#stagingRoot, operationId), { recursive: true, force: true })
    this.#pendingOperationId = undefined
  }

  async #rollback(operationId: string): Promise<void> {
    if (!this.#initialized || !this.#active) throw new Error('WebResourceService is not initialized')
    const transactionPath = path.join(this.#transactionRoot, `${operationId}.json`)
    const value = await readJson(transactionPath)
    if (!isTransaction(value)) return
    const nextRoot = path.join(this.#versionsRoot, value.next.directory)
    if (
      !isSafeDirectoryName(value.next.directory) ||
      !isSafeDirectoryName(value.previous.directory) ||
      !isDirectChild(this.#versionsRoot, nextRoot) ||
      path.resolve(value.directory) !== path.resolve(nextRoot) ||
      !isDirectChild(this.#stagingRoot, value.staging) ||
      path.basename(path.resolve(value.staging)) !== value.operationId
    ) {
      throw new ZToolsError(errorCodes.dataCorrupt, 'Invalid web transaction log path')
    }
    if (this.#active.operationId === value.next.operationId) {
      await validateWebRoot(path.join(this.#versionsRoot, value.previous.directory), value.previous.version)
      await atomicWriteJson(this.#pointerPath, value.previous)
      this.#active = value.previous
    }
    await fs.rm(nextRoot, { recursive: true, force: true })
    await fs.rm(value.staging, { recursive: true, force: true })
    await fs.rm(transactionPath, { force: true })
    this.#pendingOperationId = undefined
    console.warn('Web resource transaction rolled back', {
      operationId,
      restoredVersion: value.previous.version
    })
  }

  async #recoverTransactions(): Promise<void> {
    const entries = await fs.readdir(this.#transactionRoot, { withFileTypes: true })
    let active = await this.#readActivePointer()
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const transactionPath = path.join(this.#transactionRoot, entry.name)
      const value = await readJson(transactionPath)
      const transactionDirectory = isTransaction(value) ? path.resolve(value.directory) : ''
      const stagingDirectory = isTransaction(value) ? path.resolve(value.staging) : ''
      if (
        !isTransaction(value) ||
        !isSafeDirectoryName(value.next.directory) ||
        !isSafeDirectoryName(value.previous.directory) ||
        !isDirectChild(this.#versionsRoot, transactionDirectory) ||
        path.basename(transactionDirectory) !== value.next.directory ||
        !isDirectChild(this.#stagingRoot, stagingDirectory) ||
        path.basename(stagingDirectory) !== value.operationId
      ) {
        await fs.rm(transactionPath, { force: true })
        continue
      }
      const nextRoot = transactionDirectory
      const nextIsValid = await validateWebRoot(nextRoot, value.next.version)
        .then(() => true)
        .catch(() => false)
      if (
        value.state === 'activated' &&
        nextIsValid &&
        (!active || active.operationId === value.previous.operationId)
      ) {
        await atomicWriteJson(this.#pointerPath, value.next)
        active = value.next
      }
      if (active?.operationId !== value.next.operationId) {
        await fs.rm(nextRoot, { recursive: true, force: true })
        await fs.rm(value.staging, { recursive: true, force: true })
      }
      await fs.rm(transactionPath, { force: true })
    }
  }

  async #stageArchive(
    archivePath: string,
    requestedVersion: string,
    signal: AbortSignal
  ): Promise<WebResourceStageResult> {
    if (!this.#initialized || !this.#active) throw new Error('WebResourceService is not initialized')
    const version = normalizeVersion(requestedVersion)
    if (this.isQuarantined(version)) {
      throw new ZToolsError(errorCodes.invalidRequest, `Web update version ${version} is quarantined`)
    }
    const archive = await this.#validateArchiveFile(archivePath)
    requireNotAborted(signal)

    const operationId = randomUUID()
    const staging = path.join(this.#stagingRoot, operationId)
    const directory = `web-${version}-${operationId}`
    const destination = path.join(this.#versionsRoot, directory)
    const next: ActivePointer = {
      schemaVersion: POINTER_SCHEMA_VERSION,
      operationId,
      version,
      directory
    }
    const previousPending = this.#pending
    try {
      await fs.mkdir(staging, { recursive: false })
      await this.#extractArchive(archive, staging, signal)
      requireNotAborted(signal)
      await validateWebRoot(staging, version)
      await fs.rename(staging, destination)
      await atomicWriteJson(this.#pendingPointerPath, next)
      this.#pending = next
      if (
        previousPending &&
        previousPending.directory !== next.directory &&
        previousPending.directory !== this.#active.directory &&
        isSafeDirectoryName(previousPending.directory)
      ) {
        const obsoleteDir = path.join(this.#versionsRoot, previousPending.directory)
        if (isDirectChild(this.#versionsRoot, obsoleteDir)) {
          await fs.rm(obsoleteDir, { recursive: true, force: true }).catch(() => undefined)
        }
      }
      console.info('Web OTA slot staged for deferred activation', {
        operationId,
        version,
        activeVersion: this.#active.version
      })
      return {
        operationId,
        version,
        root: destination,
        previousVersion: this.#active.version,
        deferred: true
      }
    } catch (error) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined)
      await fs.rm(destination, { recursive: true, force: true }).catch(() => undefined)
      throw error instanceof ZToolsError
        ? error
        : new ZToolsError(errorCodes.dataCorrupt, 'Failed to extract or stage web update package')
    }
  }

  async #activatePending(): Promise<WebResourceUpdateResult | null> {
    if (!this.#initialized || !this.#active) throw new Error('WebResourceService is not initialized')
    const pending = this.#pending ?? await this.#readPointerFile(this.#pendingPointerPath)
    if (!pending) return null
    if (this.isQuarantined(pending.version)) {
      this.#pending = undefined
      await fs.rm(this.#pendingPointerPath, { force: true }).catch(() => undefined)
      return null
    }
    const previous = this.#active
    await validateWebRoot(path.join(this.#versionsRoot, pending.directory), pending.version)
    await this.#writeBootingMarker(pending)
    await atomicWriteJson(this.#pointerPath, pending)
    await fs.rm(this.#pendingPointerPath, { force: true }).catch(() => undefined)
    this.#active = pending
    this.#pending = undefined
    console.info('Activated pending web OTA slot', {
      operationId: pending.operationId,
      version: pending.version,
      previousVersion: previous.version
    })
    return {
      operationId: pending.operationId,
      version: pending.version,
      root: path.join(this.#versionsRoot, pending.directory),
      previousVersion: previous.version
    }
  }

  async #confirmBootHealthy(): Promise<void> {
    if (!this.#initialized || !this.#active) return
    this.#booting = undefined
    await fs.rm(this.#bootingMarkerPath, { force: true }).catch(() => undefined)
    await this.#pruneOldVersions().catch((error: unknown) => {
      console.warn('Pruning old web OTA versions failed', { error })
    })
  }

  async #quarantineAndRollbackToBundled(
    failedVersion?: string,
    reason = 'health_check_failed'
  ): Promise<{ restoredVersion: string; quarantinedVersion: string | null }> {
    if (!this.#initialized || !this.#active) throw new Error('WebResourceService is not initialized')
    const targetVersion = failedVersion
      ?? this.#booting?.version
      ?? (this.#active.operationId !== BUNDLED_OPERATION_ID ? this.#active.version : undefined)
    let quarantinedVersion: string | null = null
    if (targetVersion) {
      await this.#addQuarantineEntry(targetVersion, reason)
      quarantinedVersion = targetVersion
    }
    if (this.#pending && targetVersion && this.#pending.version === targetVersion) {
      this.#pending = undefined
      await fs.rm(this.#pendingPointerPath, { force: true }).catch(() => undefined)
    }
    this.#booting = undefined
    await fs.rm(this.#bootingMarkerPath, { force: true }).catch(() => undefined)
    const previousActive = this.#active
    const bundled = await this.#installBundled(await this.#inspectBundled())
    this.#active = bundled
    if (
      previousActive.operationId !== BUNDLED_OPERATION_ID &&
      previousActive.directory !== bundled.directory &&
      isSafeDirectoryName(previousActive.directory)
    ) {
      const badDir = path.join(this.#versionsRoot, previousActive.directory)
      if (isDirectChild(this.#versionsRoot, badDir)) {
        await fs.rm(badDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    console.warn('Quarantined web OTA version and restored bundled resources', {
      quarantinedVersion,
      reason,
      restoredVersion: bundled.version
    })
    return { restoredVersion: bundled.version, quarantinedVersion }
  }

  async #resetToBundled(options: { quarantineCurrent?: boolean; reason?: string }): Promise<{ restoredVersion: string }> {
    if (!this.#initialized || !this.#active) throw new Error('WebResourceService is not initialized')
    // 必须等队列里更早的解压任务结束，才能判断远端撤回是否需要清理待激活版本。
    if (options.reason === 'remote_kill_switch' && this.isBundled && !this.#pending) {
      return { restoredVersion: this.#active.version }
    }
    if (options.quarantineCurrent && this.#active.operationId !== BUNDLED_OPERATION_ID) {
      await this.#addQuarantineEntry(this.#active.version, options.reason ?? 'remote_kill_switch')
    }
    this.#pending = undefined
    this.#booting = undefined
    await fs.rm(this.#pendingPointerPath, { force: true }).catch(() => undefined)
    await fs.rm(this.#bootingMarkerPath, { force: true }).catch(() => undefined)
    const bundled = await this.#installBundled(await this.#inspectBundled())
    this.#active = bundled
    await this.#pruneOldVersions().catch(() => undefined)
    return { restoredVersion: bundled.version }
  }

  async #readPointerFile(pointerPath: string): Promise<ActivePointer | undefined> {
    const value = await readJson(pointerPath)
    if (!isPointer(value) || !isSafeDirectoryName(value.directory)) return undefined
    if (!isWithin(this.#versionsRoot, path.join(this.#versionsRoot, value.directory))) return undefined
    try {
      await validateWebRoot(path.join(this.#versionsRoot, value.directory), value.version)
      return value
    } catch {
      return undefined
    }
  }

  async #readActivePointer(): Promise<ActivePointer | undefined> {
    return this.#readPointerFile(this.#pointerPath)
  }

  async #readBootingMarker(): Promise<BootingMarker | undefined> {
    const value = await readJson(this.#bootingMarkerPath)
    return isBootingMarker(value) ? value : undefined
  }

  async #writeBootingMarker(pointer: ActivePointer): Promise<void> {
    const marker: BootingMarker = {
      schemaVersion: BOOTING_SCHEMA_VERSION,
      operationId: pointer.operationId,
      version: pointer.version,
      directory: pointer.directory,
      startedAt: new Date().toISOString()
    }
    await atomicWriteJson(this.#bootingMarkerPath, marker)
    this.#booting = marker
  }

  async #readQuarantineList(): Promise<QuarantineRecord[]> {
    const value = await readJson(this.#quarantinePath)
    if (!isQuarantineFile(value)) return []
    return value.entries.slice(-MAX_QUARANTINE_ENTRIES)
  }

  async #addQuarantineEntry(version: string, reason: string): Promise<void> {
    const normalized = version.trim()
    if (!normalized) return
    const filtered = this.#quarantined.filter((item) => item.version !== normalized)
    filtered.push({
      version: normalized,
      reason: reason.slice(0, 128),
      quarantinedAt: new Date().toISOString()
    })
    const trimmed = filtered.slice(-MAX_QUARANTINE_ENTRIES)
    this.#quarantined = trimmed
    const file: QuarantineFile = {
      schemaVersion: QUARANTINE_SCHEMA_VERSION,
      entries: trimmed
    }
    await atomicWriteJson(this.#quarantinePath, file)
  }

  async #pruneOldVersions(): Promise<void> {
    if (!this.#active) return
    const keep = new Set<string>([this.#active.directory])
    if (this.#pending) keep.add(this.#pending.directory)
    const entries = await fs.readdir(this.#versionsRoot, { withFileTypes: true }).catch(() => [])
    const candidates: Array<{ name: string; mtimeMs: number }> = []
    for (const entry of entries) {
      if (!entry.isDirectory() || keep.has(entry.name) || !isSafeDirectoryName(entry.name)) continue
      const target = path.join(this.#versionsRoot, entry.name)
      const stat = await fs.stat(target).catch(() => undefined)
      candidates.push({ name: entry.name, mtimeMs: stat?.mtimeMs ?? 0 })
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const extraKeepSlots = Math.max(0, MAX_RETAINED_VERSION_DIRS - keep.size)
    const toDelete = candidates.slice(extraKeepSlots)
    for (const item of toDelete) {
      const target = path.join(this.#versionsRoot, item.name)
      if (isDirectChild(this.#versionsRoot, target)) {
        await fs.rm(target, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  async #extractArchive(archive: string, destination: string, signal: AbortSignal): Promise<void> {
    const zip = await yauzl.openPromise(archive, {
      autoClose: false,
      decodeStrings: true,
      validateEntrySizes: true,
      strictFileNames: true
    })
    const names = new Set<string>()
    let entries = 0
    let expanded = 0
    try {
      for await (const entry of zip.eachEntry()) {
        requireNotAborted(signal)
        entries += 1
        if (
          !Number.isSafeInteger(entry.uncompressedSize) ||
          entry.uncompressedSize < 0 ||
          entry.uncompressedSize > ENTRY_EXPANDED_LIMIT
        ) {
          throw new ZToolsError(errorCodes.fileTooLarge, 'Web ZIP entry exceeds single-file size limit')
        }
        expanded += entry.uncompressedSize
        if (entries > MAX_ARCHIVE_ENTRIES || expanded > WEB_EXPANDED_LIMIT) {
          throw new ZToolsError(errorCodes.fileTooLarge, 'Web ZIP extracted size or entry count exceeds limit')
        }
        if (entry.isEncrypted() || !entry.canDecodeFileData() || isSymlink(entry)) {
          throw new ZToolsError(errorCodes.dataCorrupt, 'Web ZIP contains unsupported or unsafe entry')
        }
        const segments = validateArchivePath(entry.fileName)
        const relative = segments.join(path.sep)
        const target = path.resolve(destination, relative)
        if (!isWithin(destination, target) || target === path.resolve(destination)) {
          throw new ZToolsError(errorCodes.dataCorrupt, 'Web ZIP path traversal detected')
        }
        const key = relative.toLowerCase()
        if (names.has(key)) {
          throw new ZToolsError(errorCodes.dataCorrupt, 'Web ZIP contains duplicate or case-conflicting paths')
        }
        names.add(key)
        if (entry.fileName.endsWith('/')) {
          await fs.mkdir(target, { recursive: true, mode: 0o700 })
          continue
        }
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
        const input = await zip.openReadStreamPromise(entry)
        await pipeline(input, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal })
      }
    } catch (error) {
      requireNotAborted(signal)
      throw error instanceof ZToolsError
        ? error
        : new ZToolsError(errorCodes.dataCorrupt, 'Web ZIP archive is corrupted or cannot be extracted')
    } finally {
      zip.close()
    }
  }
}
