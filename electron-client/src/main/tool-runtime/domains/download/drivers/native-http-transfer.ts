import crypto, { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  TOOL_RUNTIME_ERROR_CODES,
  type ToolTaskId
} from '../../../../../contracts/tool-runtime/common.js'
import type {
  DownloadTransferRecord,
  DownloadTransferState
} from '../../../../../contracts/tool-runtime/domains/download.js'
import {
  createToolRuntimeError,
  extractToolProgressFailureMeta,
  formatErrorMessage,
  isPlainObject
} from '../../../core/errors.js'
import type { ToolTaskProgressPayload } from '../../../core/task-manager.js'
import type { ResolvedDownloadTransferAddJob } from '../driver.js'

/**
 * 平台原生多连接 HTTP Range 断点续传下载引擎：
 * - 支持 HEAD 探测 Accept-Ranges: bytes 后的多连接（1~16）并发分片写入同一 .ztools-part 文件；
 * - 支持记录 ETag / Last-Modified 并在 Range 续传请求携带 If-Range；若远端变更返回 HTTP 200，立即丢弃旧分片与元数据从头重下；
 * - 支持原子落盘 <partPath>.json 元数据与可选 stateDir/transfer-index.json 索引，宿主重启后可恢复未完成任务为 paused 状态；
 * - 支持暂停、恢复、取消、字节级令牌桶限速与完成后 SHA-256 完整性校验，校验通过后原子重命名至目标文件；
 * - 零外部二进制依赖，Windows / macOS 双端均可无预下载直接就绪。
 */

const PERSISTED_TRANSFER_SCHEMA_VERSION = 1 as const
const PERSIST_THROTTLE_MS = 250
const SHA256_REGEX = /^[a-f0-9]{64}$/i

interface RangeSegment {
  readonly index: number
  readonly start: number
  readonly end: number
  downloaded: number
  completed: boolean
}

export interface PersistedTransferMeta {
  readonly schemaVersion: 1
  readonly taskId: ToolTaskId
  readonly url: string
  readonly outputDir: string
  readonly fileName: string
  readonly finalPath: string
  readonly partPath: string
  readonly maxConnections: number
  readonly maxRateBytesPerSec?: number
  readonly overwrite: boolean
  readonly expectedSha256?: string
  readonly totalBytes?: number
  readonly supportsRanges: boolean
  readonly etag?: string
  readonly lastModified?: string
  readonly segments: readonly RangeSegment[]
  readonly downloadedBytes: number
  readonly createdAt: number
  readonly updatedAt: number
}

interface PersistedTransferIndexEntry {
  readonly taskId: ToolTaskId
  readonly metaPath: string
  readonly partPath: string
  readonly updatedAt: number
}

interface PersistedTransferIndex {
  readonly schemaVersion: 1
  readonly entries: readonly PersistedTransferIndexEntry[]
}

interface ManagedTransfer {
  readonly taskId: ToolTaskId
  readonly url: string
  readonly outputDir: string
  readonly fileName: string
  readonly finalPath: string
  readonly partPath: string
  readonly metaPath: string
  readonly maxConnections: number
  readonly maxRateBytesPerSec?: number
  readonly overwrite: boolean
  readonly expectedSha256?: string
  readonly createdAt: number
  readonly onProgress?: (payload: ToolTaskProgressPayload) => void
  state: DownloadTransferState
  downloadedBytes: number
  totalBytes?: number
  supportsRanges: boolean
  etag?: string
  lastModified?: string
  resumedFromDisk?: boolean
  restartedFromScratch?: boolean
  segments: RangeSegment[]
  speedBytesPerSec: number
  activeConnections: number
  errorCode?: string
  errorMessage?: string
  updatedAt: number
  controller?: AbortController
  runPromise?: Promise<void>
}

export interface NativeHttpTransferEngineOptions {
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  /** 可选跨重启持久化状态目录（存放 transfer-index.json） */
  readonly stateDir?: string
}

class RemoteResourceChangedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RemoteResourceChangedError'
  }
}

function normalizeHeaderValue(raw: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.once('error', reject)
    stream.once('end', () => resolve(hash.digest('hex')))
  })
}

/** 原子写 JSON 文件：先写同目录 .tmp 再 rename 替换，杜绝半写损坏 */
async function atomicWriteJson(targetPath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(targetPath)
  await fs.mkdir(dir, { recursive: true })
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const serialized = JSON.stringify(payload, null, 2)
  try {
    await fs.writeFile(tmpPath, serialized, 'utf8')
    await fs.rename(tmpPath, targetPath)
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

/** 校验并解析持久化元数据及对应 .ztools-part 文件完整性 */
function validatePersistedMetaObject(
  raw: unknown,
  partSize: number
): PersistedTransferMeta | null {
  if (!isPlainObject(raw)) return null
  if (raw.schemaVersion !== PERSISTED_TRANSFER_SCHEMA_VERSION) return null
  if (typeof raw.taskId !== 'string' || raw.taskId.length === 0 || raw.taskId.length > 128) return null
  if (typeof raw.url !== 'string' || raw.url.length === 0 || raw.url.length > 4096) return null
  try {
    const parsedUrl = new URL(raw.url)
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null
  } catch {
    return null
  }
  if (typeof raw.outputDir !== 'string' || !raw.outputDir) return null
  if (typeof raw.fileName !== 'string' || !raw.fileName) return null
  if (typeof raw.finalPath !== 'string' || !raw.finalPath) return null
  if (typeof raw.partPath !== 'string' || !raw.partPath) return null

  const expectedFinal = path.resolve(raw.outputDir, raw.fileName)
  if (path.resolve(raw.finalPath) !== expectedFinal) return null
  if (path.dirname(path.resolve(raw.partPath)) !== path.resolve(raw.outputDir)) return null

  if (
    typeof raw.maxConnections !== 'number' ||
    !Number.isInteger(raw.maxConnections) ||
    raw.maxConnections < 1 ||
    raw.maxConnections > 16
  ) {
    return null
  }
  if (
    raw.maxRateBytesPerSec !== undefined &&
    (typeof raw.maxRateBytesPerSec !== 'number' ||
      !Number.isInteger(raw.maxRateBytesPerSec) ||
      raw.maxRateBytesPerSec < 1_024 ||
      raw.maxRateBytesPerSec > 10_000_000_000)
  ) {
    return null
  }
  if (typeof raw.overwrite !== 'boolean') return null
  if (
    raw.expectedSha256 !== undefined &&
    (typeof raw.expectedSha256 !== 'string' || !SHA256_REGEX.test(raw.expectedSha256))
  ) {
    return null
  }
  if (
    raw.totalBytes !== undefined &&
    (typeof raw.totalBytes !== 'number' || !Number.isSafeInteger(raw.totalBytes) || raw.totalBytes < 0)
  ) {
    return null
  }
  if (typeof raw.supportsRanges !== 'boolean') return null
  if (raw.etag !== undefined && typeof raw.etag !== 'string') return null
  if (raw.lastModified !== undefined && typeof raw.lastModified !== 'string') return null
  if (
    typeof raw.downloadedBytes !== 'number' ||
    !Number.isSafeInteger(raw.downloadedBytes) ||
    raw.downloadedBytes < 0
  ) {
    return null
  }
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) return null
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) return null
  if (!Array.isArray(raw.segments)) return null

  const segments: RangeSegment[] = []
  if (raw.supportsRanges) {
    if (raw.totalBytes === undefined || raw.totalBytes <= 0 || raw.segments.length === 0) {
      return null
    }
    let sumDownloaded = 0
    let prevEnd = -1
    let maxWrittenEnd = 0
    for (let i = 0; i < raw.segments.length; i += 1) {
      const seg = raw.segments[i]
      if (!isPlainObject(seg)) return null
      if (seg.index !== i) return null
      if (typeof seg.start !== 'number' || !Number.isSafeInteger(seg.start) || seg.start < 0) return null
      if (
        typeof seg.end !== 'number' ||
        !Number.isSafeInteger(seg.end) ||
        seg.end < seg.start ||
        seg.end >= raw.totalBytes
      ) {
        return null
      }
      if (seg.start <= prevEnd) return null
      prevEnd = seg.end
      const segLen = seg.end - seg.start + 1
      if (
        typeof seg.downloaded !== 'number' ||
        !Number.isSafeInteger(seg.downloaded) ||
        seg.downloaded < 0 ||
        seg.downloaded > segLen
      ) {
        return null
      }
      if (typeof seg.completed !== 'boolean') return null
      if (seg.completed && seg.downloaded !== segLen) return null
      if (!seg.completed && seg.downloaded === segLen) return null
      sumDownloaded += seg.downloaded
      if (seg.downloaded > 0) {
        maxWrittenEnd = Math.max(maxWrittenEnd, seg.start + seg.downloaded)
      }
      segments.push({
        index: seg.index,
        start: seg.start,
        end: seg.end,
        downloaded: seg.downloaded,
        completed: seg.completed
      })
    }
    if (sumDownloaded !== raw.downloadedBytes || raw.downloadedBytes > raw.totalBytes) {
      return null
    }
    if (partSize < maxWrittenEnd || partSize > raw.totalBytes) {
      return null
    }
  } else {
    if (raw.segments.length > 0) return null
    if (partSize !== raw.downloadedBytes) return null
    if (raw.totalBytes !== undefined && raw.downloadedBytes > raw.totalBytes) return null
  }

  return {
    schemaVersion: 1,
    taskId: raw.taskId,
    url: raw.url,
    outputDir: raw.outputDir,
    fileName: raw.fileName,
    finalPath: raw.finalPath,
    partPath: raw.partPath,
    maxConnections: raw.maxConnections,
    ...(raw.maxRateBytesPerSec !== undefined ? { maxRateBytesPerSec: raw.maxRateBytesPerSec } : {}),
    overwrite: raw.overwrite,
    ...(raw.expectedSha256 !== undefined ? { expectedSha256: raw.expectedSha256.toLowerCase() } : {}),
    ...(raw.totalBytes !== undefined ? { totalBytes: raw.totalBytes } : {}),
    supportsRanges: raw.supportsRanges,
    ...(raw.etag !== undefined && raw.etag.trim() ? { etag: raw.etag.trim() } : {}),
    ...(raw.lastModified !== undefined && raw.lastModified.trim()
      ? { lastModified: raw.lastModified.trim() }
      : {}),
    segments,
    downloadedBytes: raw.downloadedBytes,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt
  }
}

export class NativeHttpTransferEngine {
  readonly #fetchImpl: typeof fetch
  readonly #now: () => number
  readonly #stateDir?: string
  readonly #transfers = new Map<ToolTaskId, ManagedTransfer>()
  readonly #indexEntries = new Map<ToolTaskId, PersistedTransferIndexEntry>()
  #persistChain: Promise<void> = Promise.resolve()
  #persistedLoaded = false
  #loadPromise: Promise<readonly DownloadTransferRecord[]> | undefined
  #stopped = false

  constructor(options: NativeHttpTransferEngineOptions = {}) {
    this.#fetchImpl = options.fetchImpl ?? fetch
    this.#now = options.now ?? Date.now
    if (options.stateDir && options.stateDir.trim().length > 0) {
      this.#stateDir = path.resolve(options.stateDir)
    }
  }

  /**
   * 懒加载跨重启持久化索引与元数据，将完整可信的未完成任务恢复为 paused 状态；
   * 若元数据损坏、版本不符、分片越界或 .ztools-part 丢失，则拒绝续传并安全清理残留文件。
   */
  async loadPersistedTransfers(): Promise<readonly DownloadTransferRecord[]> {
    if (this.#persistedLoaded) {
      return Array.from(this.#transfers.values()).map((item) => this.#snapshot(item))
    }
    if (this.#loadPromise) {
      return this.#loadPromise
    }
    this.#loadPromise = this.#doLoadPersistedTransfers().finally(() => {
      this.#persistedLoaded = true
      this.#loadPromise = undefined
    })
    return this.#loadPromise
  }

  async add(
    job: ResolvedDownloadTransferAddJob,
    onProgress?: (payload: ToolTaskProgressPayload) => void
  ): Promise<DownloadTransferRecord> {
    if (this.#stopped) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskCancelled,
        'Download transfer engine is stopped'
      )
    }
    await this.loadPersistedTransfers()
    if (this.#transfers.has(job.taskId)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        `Transfer task "${job.taskId}" already exists`
      )
    }
    await fs.mkdir(job.outputDir, { recursive: true })
    const finalPath = path.join(job.outputDir, job.fileName)
    if (!job.overwrite) {
      const exists = await fs.lstat(finalPath).then(() => true).catch(() => false)
      if (exists) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `Output file "${job.fileName}" already exists and overwrite is false`
        )
      }
    }

    const nowMs = this.#now()
    const partPath = `${finalPath}.${job.taskId.replace(/[^A-Za-z0-9_-]/g, '_')}.ztools-part`
    const metaPath = `${partPath}.json`
    // 若同路径存在未纳入索引的损坏残留，提前安全清理避免污染新任务
    await fs.unlink(partPath).catch(() => undefined)
    await fs.unlink(metaPath).catch(() => undefined)

    const transfer: ManagedTransfer = {
      taskId: job.taskId,
      url: job.url,
      outputDir: job.outputDir,
      fileName: job.fileName,
      finalPath,
      partPath,
      metaPath,
      maxConnections: job.maxConnections,
      ...(job.maxRateBytesPerSec !== undefined ? { maxRateBytesPerSec: job.maxRateBytesPerSec } : {}),
      overwrite: job.overwrite,
      ...(job.expectedSha256 !== undefined ? { expectedSha256: job.expectedSha256 } : {}),
      createdAt: nowMs,
      ...(onProgress ? { onProgress } : {}),
      state: 'queued',
      downloadedBytes: 0,
      supportsRanges: false,
      segments: [],
      speedBytesPerSec: 0,
      activeConnections: 0,
      updatedAt: nowMs
    }
    this.#transfers.set(job.taskId, transfer)
    this.#startTransfer(transfer)
    return this.#snapshot(transfer)
  }

  async pause(taskId: ToolTaskId): Promise<DownloadTransferRecord> {
    await this.loadPersistedTransfers()
    const transfer = this.#requireTransfer(taskId)
    if (transfer.state === 'completed' || transfer.state === 'cancelled') {
      return this.#snapshot(transfer)
    }
    transfer.state = 'paused'
    transfer.speedBytesPerSec = 0
    transfer.activeConnections = 0
    transfer.updatedAt = this.#now()
    transfer.controller?.abort('paused')
    if (transfer.runPromise) {
      await transfer.runPromise.catch(() => undefined)
    }
    await this.#persistTransfer(transfer)
    return this.#snapshot(transfer)
  }

  async resume(taskId: ToolTaskId): Promise<DownloadTransferRecord> {
    if (this.#stopped) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskCancelled,
        'Download transfer engine is stopped'
      )
    }
    await this.loadPersistedTransfers()
    const transfer = this.#requireTransfer(taskId)
    if (transfer.state !== 'paused' && transfer.state !== 'failed') {
      return this.#snapshot(transfer)
    }
    delete transfer.errorCode
    delete transfer.errorMessage
    transfer.state = 'queued'
    transfer.updatedAt = this.#now()
    this.#startTransfer(transfer)
    return this.#snapshot(transfer)
  }

  async cancel(taskId: ToolTaskId): Promise<DownloadTransferRecord> {
    await this.loadPersistedTransfers()
    const transfer = this.#requireTransfer(taskId)
    if (transfer.state === 'completed') {
      return this.#snapshot(transfer)
    }
    transfer.state = 'cancelled'
    transfer.speedBytesPerSec = 0
    transfer.activeConnections = 0
    transfer.updatedAt = this.#now()
    transfer.controller?.abort('cancelled')
    if (transfer.runPromise) {
      await transfer.runPromise.catch(() => undefined)
    }
    await fs.unlink(transfer.partPath).catch(() => undefined)
    await this.#removePersistedTransfer(transfer)
    transfer.onProgress?.({ phase: 'cancelled' })
    return this.#snapshot(transfer)
  }

  status(taskId?: ToolTaskId): readonly DownloadTransferRecord[] {
    if (!this.#persistedLoaded && !this.#loadPromise && this.#stateDir) {
      this.#loadPersistedTransfersSync()
    }
    if (taskId !== undefined) {
      const transfer = this.#transfers.get(taskId)
      if (!transfer) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.taskNotFound,
          `Transfer task "${taskId}" was not found`
        )
      }
      return [this.#snapshot(transfer)]
    }
    return Array.from(this.#transfers.values()).map((item) => this.#snapshot(item))
  }

  async stop(): Promise<void> {
    this.#stopped = true
    const running: Promise<void>[] = []
    const toPersist: ManagedTransfer[] = []
    for (const transfer of this.#transfers.values()) {
      if (transfer.state === 'running' || transfer.state === 'queued') {
        transfer.state = 'paused'
        transfer.speedBytesPerSec = 0
        transfer.activeConnections = 0
        transfer.updatedAt = this.#now()
        transfer.controller?.abort('stopped')
        toPersist.push(transfer)
      } else if (transfer.state === 'paused') {
        toPersist.push(transfer)
      }
      if (transfer.runPromise) {
        running.push(transfer.runPromise.catch(() => undefined))
      }
    }
    await Promise.allSettled(running)
    for (const transfer of toPersist) {
      const hasPart = await fs.stat(transfer.partPath).then((s) => s.isFile()).catch(() => false)
      if (hasPart) {
        await this.#persistTransfer(transfer)
      }
    }
    await this.#persistChain
  }

  #getIndexPath(): string | undefined {
    return this.#stateDir ? path.join(this.#stateDir, 'transfer-index.json') : undefined
  }

  async #doLoadPersistedTransfers(): Promise<readonly DownloadTransferRecord[]> {
    const indexPath = this.#getIndexPath()
    if (!indexPath) {
      return Array.from(this.#transfers.values()).map((item) => this.#snapshot(item))
    }
    let rawText: string
    try {
      rawText = await fs.readFile(indexPath, 'utf8')
    } catch {
      return Array.from(this.#transfers.values()).map((item) => this.#snapshot(item))
    }

    let parsedIndex: unknown
    try {
      parsedIndex = JSON.parse(rawText)
    } catch {
      await fs.unlink(indexPath).catch(() => undefined)
      return Array.from(this.#transfers.values()).map((item) => this.#snapshot(item))
    }

    if (
      !isPlainObject(parsedIndex) ||
      parsedIndex.schemaVersion !== PERSISTED_TRANSFER_SCHEMA_VERSION ||
      !Array.isArray(parsedIndex.entries)
    ) {
      await fs.unlink(indexPath).catch(() => undefined)
      return Array.from(this.#transfers.values()).map((item) => this.#snapshot(item))
    }

    let indexDirty = false
    for (const rawEntry of parsedIndex.entries) {
      if (
        !isPlainObject(rawEntry) ||
        typeof rawEntry.taskId !== 'string' ||
        typeof rawEntry.metaPath !== 'string' ||
        typeof rawEntry.partPath !== 'string'
      ) {
        indexDirty = true
        continue
      }
      if (this.#transfers.has(rawEntry.taskId)) {
        continue
      }
      const restored = await this.#tryRestoreSingleTransfer(rawEntry.taskId, rawEntry.metaPath, rawEntry.partPath)
      if (!restored) {
        indexDirty = true
        continue
      }
      this.#transfers.set(restored.taskId, restored)
      this.#indexEntries.set(restored.taskId, {
        taskId: restored.taskId,
        metaPath: restored.metaPath,
        partPath: restored.partPath,
        updatedAt: restored.updatedAt
      })
    }

    if (indexDirty) {
      await this.#writeIndexAtomic()
    }
    return Array.from(this.#transfers.values()).map((item) => this.#snapshot(item))
  }

  /** 兼容直接同步调用 engine.status() 时的首次冷启动索引加载 */
  #loadPersistedTransfersSync(): void {
    this.#persistedLoaded = true
    const indexPath = this.#getIndexPath()
    if (!indexPath || !existsSync(indexPath)) return
    let parsedIndex: unknown
    try {
      parsedIndex = JSON.parse(readFileSync(indexPath, 'utf8'))
    } catch {
      void fs.unlink(indexPath).catch(() => undefined)
      return
    }
    if (
      !isPlainObject(parsedIndex) ||
      parsedIndex.schemaVersion !== PERSISTED_TRANSFER_SCHEMA_VERSION ||
      !Array.isArray(parsedIndex.entries)
    ) {
      void fs.unlink(indexPath).catch(() => undefined)
      return
    }
    let indexDirty = false
    for (const rawEntry of parsedIndex.entries) {
      if (
        !isPlainObject(rawEntry) ||
        typeof rawEntry.taskId !== 'string' ||
        typeof rawEntry.metaPath !== 'string' ||
        typeof rawEntry.partPath !== 'string'
      ) {
        indexDirty = true
        continue
      }
      if (this.#transfers.has(rawEntry.taskId)) continue
      const restored = this.#tryRestoreSingleTransferSync(rawEntry.taskId, rawEntry.metaPath, rawEntry.partPath)
      if (!restored) {
        indexDirty = true
        continue
      }
      this.#transfers.set(restored.taskId, restored)
      this.#indexEntries.set(restored.taskId, {
        taskId: restored.taskId,
        metaPath: restored.metaPath,
        partPath: restored.partPath,
        updatedAt: restored.updatedAt
      })
    }
    if (indexDirty) {
      this.#enqueuePersist(async () => {
        await this.#writeIndexAtomic()
      })
    }
  }

  async #tryRestoreSingleTransfer(
    expectedTaskId: ToolTaskId,
    metaPath: string,
    partPath: string
  ): Promise<ManagedTransfer | null> {
    const cleanupInvalid = async (): Promise<void> => {
      await fs.unlink(metaPath).catch(() => undefined)
      await fs.unlink(partPath).catch(() => undefined)
    }
    const partStat = await fs.stat(partPath).catch(() => null)
    if (!partStat || !partStat.isFile()) {
      await fs.unlink(metaPath).catch(() => undefined)
      return null
    }
    let rawMeta: unknown
    try {
      rawMeta = JSON.parse(await fs.readFile(metaPath, 'utf8'))
    } catch {
      await cleanupInvalid()
      return null
    }
    const validated = validatePersistedMetaObject(rawMeta, partStat.size)
    if (
      !validated ||
      validated.taskId !== expectedTaskId ||
      path.resolve(validated.partPath) !== path.resolve(partPath)
    ) {
      await cleanupInvalid()
      return null
    }
    return this.#createRestoredManagedTransfer(validated, metaPath)
  }

  #tryRestoreSingleTransferSync(
    expectedTaskId: ToolTaskId,
    metaPath: string,
    partPath: string
  ): ManagedTransfer | null {
    const cleanupInvalid = (): void => {
      void fs.unlink(metaPath).catch(() => undefined)
      void fs.unlink(partPath).catch(() => undefined)
    }
    let partStat: ReturnType<typeof statSync>
    try {
      partStat = statSync(partPath)
    } catch {
      void fs.unlink(metaPath).catch(() => undefined)
      return null
    }
    if (!partStat.isFile()) {
      void fs.unlink(metaPath).catch(() => undefined)
      return null
    }
    let rawMeta: unknown
    try {
      rawMeta = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch {
      cleanupInvalid()
      return null
    }
    const validated = validatePersistedMetaObject(rawMeta, partStat.size)
    if (
      !validated ||
      validated.taskId !== expectedTaskId ||
      path.resolve(validated.partPath) !== path.resolve(partPath)
    ) {
      cleanupInvalid()
      return null
    }
    return this.#createRestoredManagedTransfer(validated, metaPath)
  }

  #createRestoredManagedTransfer(meta: PersistedTransferMeta, metaPath: string): ManagedTransfer {
    return {
      taskId: meta.taskId,
      url: meta.url,
      outputDir: meta.outputDir,
      fileName: meta.fileName,
      finalPath: meta.finalPath,
      partPath: meta.partPath,
      metaPath,
      maxConnections: meta.maxConnections,
      ...(meta.maxRateBytesPerSec !== undefined ? { maxRateBytesPerSec: meta.maxRateBytesPerSec } : {}),
      overwrite: meta.overwrite,
      ...(meta.expectedSha256 !== undefined ? { expectedSha256: meta.expectedSha256 } : {}),
      createdAt: meta.createdAt,
      state: 'paused',
      downloadedBytes: meta.downloadedBytes,
      ...(meta.totalBytes !== undefined ? { totalBytes: meta.totalBytes } : {}),
      supportsRanges: meta.supportsRanges,
      ...(meta.etag !== undefined ? { etag: meta.etag } : {}),
      ...(meta.lastModified !== undefined ? { lastModified: meta.lastModified } : {}),
      resumedFromDisk: true,
      segments: meta.segments.map((seg) => ({ ...seg })),
      speedBytesPerSec: 0,
      activeConnections: 0,
      updatedAt: meta.updatedAt
    }
  }

  #buildPersistedMeta(transfer: ManagedTransfer): PersistedTransferMeta {
    return {
      schemaVersion: PERSISTED_TRANSFER_SCHEMA_VERSION,
      taskId: transfer.taskId,
      url: transfer.url,
      outputDir: transfer.outputDir,
      fileName: transfer.fileName,
      finalPath: transfer.finalPath,
      partPath: transfer.partPath,
      maxConnections: transfer.maxConnections,
      ...(transfer.maxRateBytesPerSec !== undefined
        ? { maxRateBytesPerSec: transfer.maxRateBytesPerSec }
        : {}),
      overwrite: transfer.overwrite,
      ...(transfer.expectedSha256 !== undefined ? { expectedSha256: transfer.expectedSha256 } : {}),
      ...(transfer.totalBytes !== undefined ? { totalBytes: transfer.totalBytes } : {}),
      supportsRanges: transfer.supportsRanges,
      ...(transfer.etag !== undefined ? { etag: transfer.etag } : {}),
      ...(transfer.lastModified !== undefined ? { lastModified: transfer.lastModified } : {}),
      segments: transfer.segments.map((seg) => ({
        index: seg.index,
        start: seg.start,
        end: seg.end,
        downloaded: seg.downloaded,
        completed: seg.completed
      })),
      downloadedBytes: transfer.downloadedBytes,
      createdAt: transfer.createdAt,
      updatedAt: transfer.updatedAt
    }
  }

  #enqueuePersist(operation: () => Promise<void>): Promise<void> {
    this.#persistChain = this.#persistChain
      .then(operation)
      .catch(() => undefined)
    return this.#persistChain
  }

  #schedulePersist(transfer: ManagedTransfer): void {
    const meta = this.#buildPersistedMeta(transfer)
    this.#enqueuePersist(async () => {
      if (transfer.state === 'completed' || transfer.state === 'cancelled') return
      await atomicWriteJson(transfer.metaPath, meta)
      this.#indexEntries.set(transfer.taskId, {
        taskId: transfer.taskId,
        metaPath: transfer.metaPath,
        partPath: transfer.partPath,
        updatedAt: meta.updatedAt
      })
      await this.#writeIndexAtomic()
    })
  }

  async #persistTransfer(transfer: ManagedTransfer): Promise<void> {
    const meta = this.#buildPersistedMeta(transfer)
    await this.#enqueuePersist(async () => {
      if (transfer.state === 'completed' || transfer.state === 'cancelled') return
      await atomicWriteJson(transfer.metaPath, meta)
      this.#indexEntries.set(transfer.taskId, {
        taskId: transfer.taskId,
        metaPath: transfer.metaPath,
        partPath: transfer.partPath,
        updatedAt: meta.updatedAt
      })
      await this.#writeIndexAtomic()
    })
  }

  async #removePersistedTransfer(transfer: ManagedTransfer): Promise<void> {
    await this.#enqueuePersist(async () => {
      await fs.unlink(transfer.metaPath).catch(() => undefined)
      this.#indexEntries.delete(transfer.taskId)
      await this.#writeIndexAtomic()
    })
  }

  async #writeIndexAtomic(): Promise<void> {
    const indexPath = this.#getIndexPath()
    if (!indexPath) return
    const indexPayload: PersistedTransferIndex = {
      schemaVersion: PERSISTED_TRANSFER_SCHEMA_VERSION,
      entries: Array.from(this.#indexEntries.values())
    }
    await atomicWriteJson(indexPath, indexPayload)
  }

  #requireTransfer(taskId: ToolTaskId): ManagedTransfer {
    const transfer = this.#transfers.get(taskId)
    if (!transfer) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskNotFound,
        `Transfer task "${taskId}" was not found`
      )
    }
    return transfer
  }

  #snapshot(transfer: ManagedTransfer): DownloadTransferRecord {
    return {
      taskId: transfer.taskId,
      url: transfer.url,
      fileName: transfer.fileName,
      state: transfer.state,
      downloadedBytes: transfer.downloadedBytes,
      ...(transfer.totalBytes !== undefined ? { totalBytes: transfer.totalBytes } : {}),
      speedBytesPerSec: transfer.speedBytesPerSec,
      connections: transfer.activeConnections,
      ...(transfer.etag !== undefined ? { etag: transfer.etag } : {}),
      ...(transfer.lastModified !== undefined ? { lastModified: transfer.lastModified } : {}),
      ...(transfer.resumedFromDisk !== undefined ? { resumedFromDisk: transfer.resumedFromDisk } : {}),
      ...(transfer.restartedFromScratch !== undefined
        ? { restartedFromScratch: transfer.restartedFromScratch }
        : {}),
      ...(transfer.errorCode !== undefined ? { errorCode: transfer.errorCode } : {}),
      ...(transfer.errorMessage !== undefined ? { errorMessage: transfer.errorMessage } : {}),
      createdAt: transfer.createdAt,
      updatedAt: transfer.updatedAt
    }
  }

  #startTransfer(transfer: ManagedTransfer): void {
    const controller = new AbortController()
    transfer.controller = controller
    transfer.state = 'running'
    transfer.updatedAt = this.#now()

    const promise = this.#executeTransfer(transfer, controller.signal)
      .catch((error: unknown) => {
        if (transfer.state === 'paused' || transfer.state === 'cancelled') {
          return
        }
        const failure = extractToolProgressFailureMeta(error)
        transfer.state = 'failed'
        transfer.speedBytesPerSec = 0
        transfer.activeConnections = 0
        transfer.errorCode = failure.errorCode
        transfer.errorMessage = formatErrorMessage(error)
        transfer.updatedAt = this.#now()
        transfer.onProgress?.({
          phase: 'failed',
          errorCode: failure.errorCode,
          retryable: failure.retryable,
          userAction: failure.userAction,
          message: transfer.errorMessage
        })
      })
      .finally(() => {
        if (transfer.controller === controller) {
          delete transfer.controller
        }
      })

    transfer.runPromise = promise
  }

  async #resetTransferForScratchRestart(transfer: ManagedTransfer): Promise<void> {
    await fs.unlink(transfer.partPath).catch(() => undefined)
    await this.#removePersistedTransfer(transfer)
    transfer.downloadedBytes = 0
    delete transfer.totalBytes
    transfer.supportsRanges = false
    transfer.segments = []
    delete transfer.etag
    delete transfer.lastModified
    transfer.resumedFromDisk = false
    transfer.restartedFromScratch = true
    transfer.speedBytesPerSec = 0
    transfer.activeConnections = 0
    transfer.updatedAt = this.#now()
    transfer.onProgress?.({
      phase: 'running',
      percent: 0,
      transferredBytes: 0,
      message: 'Remote resource changed; restarted download from scratch'
    })
  }

  async #executeTransfer(transfer: ManagedTransfer, signal: AbortSignal): Promise<void> {
    // 最多允许因远端资源变更（If-Range 未命中返回 200）自动从头重下 1 次，二次触发则直接降级单流从头拉取，防止死循环
    let forceSingleStream = false
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal.aborted || transfer.state !== 'running') return
      try {
        if (!forceSingleStream && transfer.segments.length === 0 && transfer.downloadedBytes === 0) {
          await this.#probeRemoteAndPlanSegments(transfer, signal)
        }

        if (
          !forceSingleStream &&
          transfer.supportsRanges &&
          transfer.totalBytes !== undefined &&
          transfer.totalBytes > 0 &&
          transfer.segments.length > 0
        ) {
          await this.#runSegmentedRangeDownload(transfer, signal)
        } else {
          await this.#runSingleStreamDownload(transfer, signal)
        }
        break
      } catch (error) {
        if (error instanceof RemoteResourceChangedError && !signal.aborted && transfer.state === 'running') {
          await this.#resetTransferForScratchRestart(transfer)
          if (attempt === 1) {
            forceSingleStream = true
            await this.#runSingleStreamDownload(transfer, signal)
            break
          }
          continue
        }
        throw error
      }
    }

    if (signal.aborted || transfer.state !== 'running') return

    // 完成后可选 SHA-256 校验，再原子落盘至最终文件
    transfer.onProgress?.({
      phase: 'finalizing',
      percent: 99,
      transferredBytes: transfer.downloadedBytes,
      ...(transfer.totalBytes !== undefined ? { totalBytes: transfer.totalBytes } : {})
    })
    if (transfer.expectedSha256) {
      const actualDigest = await computeFileSha256(transfer.partPath)
      if (actualDigest !== transfer.expectedSha256) {
        await fs.unlink(transfer.partPath).catch(() => undefined)
        await this.#removePersistedTransfer(transfer)
        transfer.downloadedBytes = 0
        transfer.segments = []
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.trustVerificationFailed,
          `Downloaded file SHA-256 mismatch (expected ${transfer.expectedSha256}, got ${actualDigest})`
        )
      }
    }

    await fs.rename(transfer.partPath, transfer.finalPath)
    transfer.state = 'completed'
    transfer.speedBytesPerSec = 0
    transfer.activeConnections = 0
    transfer.updatedAt = this.#now()
    await this.#removePersistedTransfer(transfer)
    transfer.onProgress?.({
      phase: 'completed',
      percent: 100,
      transferredBytes: transfer.downloadedBytes,
      ...(transfer.totalBytes !== undefined ? { totalBytes: transfer.totalBytes } : {})
    })
  }

  async #probeRemoteAndPlanSegments(transfer: ManagedTransfer, signal: AbortSignal): Promise<void> {
    try {
      const headRes = await this.#fetchImpl(transfer.url, {
        method: 'HEAD',
        signal,
        cache: 'no-store'
      })
      if (headRes.ok) {
        const etag = normalizeHeaderValue(headRes.headers.get('etag'))
        const lastModified = normalizeHeaderValue(headRes.headers.get('last-modified'))
        if (etag !== undefined) transfer.etag = etag
        if (lastModified !== undefined) transfer.lastModified = lastModified
        const lenHeader = headRes.headers.get('content-length')
        const acceptRanges = headRes.headers.get('accept-ranges') ?? ''
        const total = lenHeader ? Number(lenHeader) : Number.NaN
        if (Number.isSafeInteger(total) && total > 0) {
          transfer.totalBytes = total
          transfer.supportsRanges = acceptRanges.toLowerCase().includes('bytes')
        }
      }
    } catch {
      // HEAD 失败时优雅降级到 GET 单流下载
    }

    if (transfer.supportsRanges && transfer.totalBytes !== undefined && transfer.totalBytes > 0) {
      const connCount = Math.min(transfer.maxConnections, Math.max(1, Math.ceil(transfer.totalBytes / (64 * 1024))))
      const chunkSize = Math.ceil(transfer.totalBytes / connCount)
      const segments: RangeSegment[] = []
      for (let i = 0; i < connCount; i += 1) {
        const start = i * chunkSize
        const end = Math.min(transfer.totalBytes - 1, start + chunkSize - 1)
        if (start <= end) {
          segments.push({ index: i, start, end, downloaded: 0, completed: false })
        }
      }
      transfer.segments = segments
    }
  }

  async #runSegmentedRangeDownload(transfer: ManagedTransfer, signal: AbortSignal): Promise<void> {
    // 严禁使用 'a+'（O_APPEND 会忽略 offset 强制追加到文件末尾）；已存在用 'r+' 随机写，不存在先用 'w+' 创建
    let fileHandle: fs.FileHandle
    try {
      fileHandle = await fs.open(transfer.partPath, 'r+')
    } catch {
      fileHandle = await fs.open(transfer.partPath, 'w+')
    }
    try {
      if (transfer.totalBytes !== undefined && transfer.downloadedBytes === 0) {
        await fileHandle.truncate(transfer.totalBytes)
      }
      const perConnLimit =
        transfer.maxRateBytesPerSec !== undefined
          ? Math.max(1024, Math.floor(transfer.maxRateBytesPerSec / Math.max(1, transfer.segments.length)))
          : undefined

      const pendingSegments = transfer.segments.filter((seg) => !seg.completed)
      transfer.activeConnections = pendingSegments.length
      let lastSpeedTick = this.#now()
      let lastPersistTick = lastSpeedTick
      let bytesSinceTick = 0

      // 内部联动取消器：任一分片失败或远端变更时立即中止其余分片，待全部协程退出后再关闭文件句柄，杜绝句柄关闭后竞态写入与连接泄漏
      const segmentController = new AbortController()
      const combinedSignal = AbortSignal.any([signal, segmentController.signal])

      const workers = pendingSegments.map(async (segment) => {
        const rangeStart = segment.start + segment.downloaded
        if (rangeStart > segment.end) {
          segment.completed = true
          return
        }
        const headers: Record<string, string> = {
          Range: `bytes=${rangeStart}-${segment.end}`
        }
        const ifRangeValidator = transfer.etag ?? transfer.lastModified
        if (ifRangeValidator !== undefined) {
          headers['If-Range'] = ifRangeValidator
        }

        const res = await this.#fetchImpl(transfer.url, {
          method: 'GET',
          headers,
          signal: combinedSignal,
          cache: 'no-store'
        })

        // 首次从 0 下载且仅单分片时允许服务端直接返回 HTTP 200；
        // 其余场景（续传、多分片、非 0 偏移）收到 HTTP 200 代表远端文件已变更或忽略了 Range，必须抛 RemoteResourceChangedError 丢弃旧分片从头重下
        const isFreshSingleFromZero =
          transfer.segments.length === 1 &&
          rangeStart === 0 &&
          transfer.downloadedBytes === 0 &&
          !transfer.resumedFromDisk

        if (res.status === 200 && !isFreshSingleFromZero) {
          await res.body?.cancel().catch(() => undefined)
          throw new RemoteResourceChangedError(
            'Remote server returned HTTP 200 for Range/If-Range request; restarting transfer from scratch'
          )
        }
        if (res.status !== 206 && !(res.status === 200 && isFreshSingleFromZero)) {
          throw createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.executionFailed,
            `Range download expected HTTP 206 but received HTTP ${res.status}`
          )
        }
        if (!res.body) {
          throw createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.executionFailed,
            'Remote server returned empty body for range download'
          )
        }

        const respEtag = normalizeHeaderValue(res.headers.get('etag'))
        const respLastMod = normalizeHeaderValue(res.headers.get('last-modified'))
        if (transfer.etag === undefined && respEtag !== undefined) transfer.etag = respEtag
        if (transfer.lastModified === undefined && respLastMod !== undefined) {
          transfer.lastModified = respLastMod
        }

        const reader = res.body.getReader()
        let windowStart = this.#now()
        let windowBytes = 0

        try {
          while (true) {
            if (combinedSignal.aborted) return
            const { done, value } = await reader.read()
            if (done) break
            const buf = Buffer.from(value)
            const remainingInSegment = segment.end - (segment.start + segment.downloaded) + 1
            const toWrite = buf.byteLength <= remainingInSegment ? buf : buf.subarray(0, remainingInSegment)
            if (toWrite.byteLength <= 0) break

            const offset = segment.start + segment.downloaded
            await fileHandle.write(toWrite, 0, toWrite.byteLength, offset)
            segment.downloaded += toWrite.byteLength
            transfer.downloadedBytes += toWrite.byteLength
            bytesSinceTick += toWrite.byteLength
            windowBytes += toWrite.byteLength

            const nowMs = this.#now()
            if (nowMs - lastSpeedTick >= 200) {
              const elapsedSec = Math.max(0.05, (nowMs - lastSpeedTick) / 1000)
              transfer.speedBytesPerSec = Math.round(bytesSinceTick / elapsedSec)
              transfer.updatedAt = nowMs
              bytesSinceTick = 0
              lastSpeedTick = nowMs
              this.#emitTransferProgress(transfer)
            }
            if (nowMs - lastPersistTick >= PERSIST_THROTTLE_MS) {
              lastPersistTick = nowMs
              transfer.updatedAt = nowMs
              this.#schedulePersist(transfer)
            }

            if (perConnLimit !== undefined) {
              const expectedMs = (windowBytes / perConnLimit) * 1000
              const actualMs = this.#now() - windowStart
              if (expectedMs > actualMs + 10) {
                await this.#sleepAbortable(Math.min(1000, expectedMs - actualMs), combinedSignal)
              }
              if (this.#now() - windowStart >= 1000) {
                windowStart = this.#now()
                windowBytes = 0
              }
            }
          }
          if (segment.start + segment.downloaded > segment.end) {
            segment.completed = true
            transfer.updatedAt = this.#now()
            this.#schedulePersist(transfer)
          }
        } finally {
          await reader.cancel().catch(() => undefined)
          reader.releaseLock()
        }
      })

      try {
        await Promise.all(workers)
      } catch (error) {
        segmentController.abort('segment_failed')
        await Promise.allSettled(workers)
        throw error
      }
      transfer.activeConnections = 0
      transfer.updatedAt = this.#now()
      this.#emitTransferProgress(transfer)
    } finally {
      await fileHandle.close()
    }
  }

  async #runSingleStreamDownload(transfer: ManagedTransfer, signal: AbortSignal): Promise<void> {
    const existingSize = await fs
      .stat(transfer.partPath)
      .then((s) => s.size)
      .catch(() => 0)

    const headers: Record<string, string> = {}
    if (existingSize > 0) {
      headers.Range = `bytes=${existingSize}-`
      const ifRangeValidator = transfer.etag ?? transfer.lastModified
      if (ifRangeValidator !== undefined) {
        headers['If-Range'] = ifRangeValidator
      }
    }
    const res = await this.#fetchImpl(transfer.url, {
      method: 'GET',
      headers,
      signal,
      cache: 'no-store'
    })
    if (!res.ok || !res.body) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.executionFailed,
        `Download failed with HTTP ${res.status}`
      )
    }

    const respEtag = normalizeHeaderValue(res.headers.get('etag'))
    const respLastMod = normalizeHeaderValue(res.headers.get('last-modified'))
    const resumed = res.status === 206 && existingSize > 0
    if (existingSize > 0 && res.status === 200) {
      // 远端忽略 Range 或 If-Range 校验不匹配返回 200：丢弃旧 .ztools-part 与旧元数据，从头重新写入
      await this.#removePersistedTransfer(transfer)
      transfer.segments = []
      transfer.supportsRanges = false
      transfer.resumedFromDisk = false
      transfer.restartedFromScratch = true
      if (respEtag !== undefined) {
        transfer.etag = respEtag
      } else {
        delete transfer.etag
      }
      if (respLastMod !== undefined) {
        transfer.lastModified = respLastMod
      } else {
        delete transfer.lastModified
      }
      transfer.onProgress?.({
        phase: 'running',
        percent: 0,
        transferredBytes: 0,
        message: 'Remote resource changed; restarted download from scratch'
      })
    } else {
      if (transfer.etag === undefined && respEtag !== undefined) transfer.etag = respEtag
      if (transfer.lastModified === undefined && respLastMod !== undefined) {
        transfer.lastModified = respLastMod
      }
    }

    const lenHeader = res.headers.get('content-length')
    const contentLen = lenHeader ? Number(lenHeader) : Number.NaN
    if (Number.isSafeInteger(contentLen) && contentLen >= 0) {
      transfer.totalBytes = resumed ? existingSize + contentLen : contentLen
    } else if (!resumed) {
      delete transfer.totalBytes
    }

    const fileHandle = await fs.open(transfer.partPath, resumed ? 'a' : 'w')
    transfer.downloadedBytes = resumed ? existingSize : 0
    transfer.activeConnections = 1
    let lastSpeedTick = this.#now()
    let lastPersistTick = lastSpeedTick
    let bytesSinceTick = 0
    let windowStart = this.#now()
    let windowBytes = 0
    const reader = res.body.getReader()

    try {
      while (true) {
        if (signal.aborted) return
        const { done, value } = await reader.read()
        if (done) break
        const buf = Buffer.from(value)
        await fileHandle.write(buf, 0, buf.byteLength)
        transfer.downloadedBytes += buf.byteLength
        bytesSinceTick += buf.byteLength
        windowBytes += buf.byteLength

        const nowMs = this.#now()
        if (nowMs - lastSpeedTick >= 200) {
          const elapsedSec = Math.max(0.05, (nowMs - lastSpeedTick) / 1000)
          transfer.speedBytesPerSec = Math.round(bytesSinceTick / elapsedSec)
          transfer.updatedAt = nowMs
          bytesSinceTick = 0
          lastSpeedTick = nowMs
          this.#emitTransferProgress(transfer)
        }
        if (nowMs - lastPersistTick >= PERSIST_THROTTLE_MS) {
          lastPersistTick = nowMs
          transfer.updatedAt = nowMs
          this.#schedulePersist(transfer)
        }

        if (transfer.maxRateBytesPerSec !== undefined) {
          const expectedMs = (windowBytes / transfer.maxRateBytesPerSec) * 1000
          const actualMs = this.#now() - windowStart
          if (expectedMs > actualMs + 10) {
            await this.#sleepAbortable(Math.min(1000, expectedMs - actualMs), signal)
          }
          if (this.#now() - windowStart >= 1000) {
            windowStart = this.#now()
            windowBytes = 0
          }
        }
      }
      transfer.activeConnections = 0
      transfer.updatedAt = this.#now()
      this.#emitTransferProgress(transfer)
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
      await fileHandle.close()
    }
  }

  #emitTransferProgress(transfer: ManagedTransfer): void {
    const percent =
      transfer.totalBytes && transfer.totalBytes > 0
        ? Math.min(99, Math.round((transfer.downloadedBytes / transfer.totalBytes) * 100))
        : undefined
    transfer.onProgress?.({
      phase: 'running',
      ...(percent !== undefined ? { percent } : {}),
      transferredBytes: transfer.downloadedBytes,
      ...(transfer.totalBytes !== undefined ? { totalBytes: transfer.totalBytes } : {}),
      speedBytesPerSec: transfer.speedBytesPerSec
    })
  }

  #sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}
