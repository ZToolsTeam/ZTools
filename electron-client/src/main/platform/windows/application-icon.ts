import { app } from 'electron'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveExistingWinHelperPath } from './win-helper-path.js'

export type WindowsIconTier = 'system' | 'pinned' | 'ephemeral'

export interface WindowsIconReadOptions {
  tier?: WindowsIconTier
}

export type WindowsIconHelperRunner = (
  executable: string,
  targets: readonly string[],
  size: number
) => Promise<Record<string, string>>

export interface WindowsIconStat {
  mtimeMs: number
  size: number
}

export interface WindowsIconCacheOptions {
  cacheDir?: string
  resolveHelperPath?: () => string | undefined
  runHelper?: WindowsIconHelperRunner
  fallbackGetFileIcon?: (target: string) => Promise<string>
  readStat?: (filePath: string) => Promise<WindowsIconStat>
  fileExists?: (filePath: string) => boolean
  osRelease?: string
  now?: () => number
  l1MaxEntries?: number
  highBatchDelayMs?: number
  highBatchMaxSize?: number
  prefetchDelayMs?: number
  prefetchBatchSize?: number
  prefetchBatchIntervalMs?: number
  indexFlushDebounceMs?: number
  maintenanceInitialDelayMs?: number
  maintenanceIntervalMs?: number
  systemRefreshIntervalMs?: number
  ephemeralSwrIntervalMs?: number
  ephemeralExpireMs?: number
  ephemeralMaxFiles?: number
  ephemeralMaxBytes?: number
}

interface L1Entry {
  stamp: string
  dataUrl: string
  tier: WindowsIconTier
  refreshedAt: number
  lastAccessedAt: number
}

interface DiskIndexEntry {
  file: string
  stamp: string
  tier: WindowsIconTier
  sizeBytes: number
  refreshedAt: number
  lastAccessedAt: number
}

interface DiskIndexDocument {
  version: 1
  entries: Record<string, DiskIndexEntry>
}

interface HighBatchItem {
  normalizedKey: string
  target: string
  stamp: string
  tier: WindowsIconTier
  resolves: Array<(value: string) => void>
}

interface CacheHit {
  dataUrl: string
  tier: WindowsIconTier
  refreshedAt: number
}

interface ParsedPngData {
  buffer: Buffer
  dataUrl: string
}

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,'
const PNG_BASE64_PATTERN = /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/
const PNG_DATA_URL_PATTERN = /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/
const DISK_PNG_FILE_PATTERN = /^[a-f0-9]{64}\.png$/
const ICON_INDEX_SUFFIX_PATTERN = /^(.*),\s*(-?\d+)$/
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const ICON_TARGET_SIZE = 64
const MAX_PNG_BYTES = 128 * 1024
const MAX_DATA_URL_LENGTH = 256 * 1024
const MAX_TARGET_LENGTH = 4096
const HELPER_TIMEOUT_MS = 10_000
const HELPER_MAX_BUFFER_BYTES = 16 * 1024 * 1024

const DEFAULT_L1_MAX_ENTRIES = 512
const DEFAULT_HIGH_BATCH_DELAY_MS = 15
const DEFAULT_HIGH_BATCH_MAX_SIZE = 24
const DEFAULT_PREFETCH_DELAY_MS = 2_000
const DEFAULT_PREFETCH_BATCH_SIZE = 16
const DEFAULT_PREFETCH_BATCH_INTERVAL_MS = 150
const DEFAULT_INDEX_FLUSH_DEBOUNCE_MS = 3_000
const DEFAULT_MAINTENANCE_INITIAL_DELAY_MS = 30_000
const DEFAULT_MAINTENANCE_INTERVAL_MS = 24 * 3600_000

export const SYSTEM_REFRESH_INTERVAL_MS = 7 * 24 * 3600_000
export const EPHEMERAL_SWR_INTERVAL_MS = 14 * 24 * 3600_000
export const EPHEMERAL_EXPIRE_MS = 30 * 24 * 3600_000
const DEFAULT_EPHEMERAL_MAX_FILES = 512
const DEFAULT_EPHEMERAL_MAX_BYTES = 16 * 1024 * 1024

const INDEX_FILE_NAME = 'index.json'

/** 校验是否为非空、签名合法且体积受控的 PNG Data URL（彻底拦截 Electron 返回的空图） */
export function isValidPngDataUrl(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length <= MAX_DATA_URL_LENGTH &&
    PNG_DATA_URL_PATTERN.test(value)
  )
}

function hasPngSignature(buffer: Buffer): boolean {
  return buffer.length >= PNG_SIGNATURE.length && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}

function isShellTarget(target: string): boolean {
  return target.toLowerCase().startsWith('shell:')
}

function validateTarget(rawTarget: string): string | null {
  if (typeof rawTarget !== 'string') return null
  const trimmed = rawTarget.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_TARGET_LENGTH || trimmed.includes('\0')) {
    return null
  }
  return trimmed
}

function splitTargetAndIconIndex(target: string): { filePath: string; iconIndex: string | null } {
  if (isShellTarget(target)) {
    return { filePath: target, iconIndex: null }
  }
  const match = ICON_INDEX_SUFFIX_PATTERN.exec(target)
  if (match && match[1] && match[2] !== undefined) {
    const filePart = match[1].trim()
    if (filePart.length > 0) {
      return { filePath: filePart, iconIndex: match[2] }
    }
  }
  return { filePath: target, iconIndex: null }
}

function normalizeTargetKey(target: string): string {
  if (isShellTarget(target)) {
    return target.toLowerCase()
  }
  const { filePath, iconIndex } = splitTargetAndIconIndex(target)
  const normalizedPath = path.win32.normalize(filePath).toLowerCase()
  return iconIndex !== null ? `${normalizedPath},${iconIndex}` : normalizedPath
}

function hashNormalizedKey(normalizedKey: string): string {
  return crypto.createHash('sha256').update(normalizedKey, 'utf8').digest('hex')
}

function parseHelperBase64Png(raw: unknown): ParsedPngData | null {
  if (typeof raw !== 'string') return null
  const base64 = raw.trim()
  if (base64.length === 0 || base64.length > MAX_DATA_URL_LENGTH || !PNG_BASE64_PATTERN.test(base64)) {
    return null
  }
  const buffer = Buffer.from(base64, 'base64')
  if (buffer.length < PNG_SIGNATURE.length || buffer.length > MAX_PNG_BYTES || !hasPngSignature(buffer)) {
    return null
  }
  const dataUrl = `${PNG_DATA_URL_PREFIX}${base64}`
  if (!isValidPngDataUrl(dataUrl)) return null
  return { buffer, dataUrl }
}

function parsePngDataUrlToBuffer(raw: unknown): ParsedPngData | null {
  if (typeof raw !== 'string' || !isValidPngDataUrl(raw)) return null
  const base64 = raw.slice(PNG_DATA_URL_PREFIX.length)
  const buffer = Buffer.from(base64, 'base64')
  if (buffer.length < PNG_SIGNATURE.length || buffer.length > MAX_PNG_BYTES || !hasPngSignature(buffer)) {
    return null
  }
  return { buffer, dataUrl: raw }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidTier(value: unknown): value is WindowsIconTier {
  return value === 'system' || value === 'pinned' || value === 'ephemeral'
}

function mergeTier(
  existing: WindowsIconTier | undefined,
  requested: WindowsIconTier,
  isPinned: boolean
): WindowsIconTier {
  if (existing === 'system' || requested === 'system') return 'system'
  if (existing === 'pinned' || requested === 'pinned' || isPinned) return 'pinned'
  return 'ephemeral'
}

const defaultRunWindowsIconHelper: WindowsIconHelperRunner = (executable, targets, size) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      ['icon'],
      {
        encoding: 'utf8',
        timeout: HELPER_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: HELPER_MAX_BUFFER_BYTES,
        windowsHide: true
      },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        try {
          const parsed: unknown = JSON.parse(stdout)
          if (!isRecord(parsed) || parsed.success !== true || !isRecord(parsed.icons)) {
            reject(new Error('Invalid ztools-win-helper icon response'))
            return
          }
          const icons: Record<string, string> = {}
          for (const [key, value] of Object.entries(parsed.icons)) {
            if (typeof value === 'string') {
              icons[key] = value
            }
          }
          resolve(icons)
        } catch (parseError) {
          reject(parseError instanceof Error ? parseError : new Error(String(parseError)))
        }
      }
    )
    child.stdin?.on('error', () => {
      // 子进程提前结束时交由 execFile 回调统一汇报错误
    })
    child.stdin?.end(JSON.stringify({ targets, size }))
  })

async function defaultFallbackGetFileIcon(target: string): Promise<string> {
  if (typeof app?.getFileIcon !== 'function') return ''
  try {
    const image = await app.getFileIcon(target, { size: 'large' })
    if (!image || image.isEmpty()) return ''
    const dataUrl = image.toDataURL()
    return isValidPngDataUrl(dataUrl) ? dataUrl : ''
  } catch {
    // 降级读取系统图标失败时按未命中返回，避免向外抛错或写入负缓存
    return ''
  }
}

async function defaultReadStat(filePath: string): Promise<WindowsIconStat> {
  const stat = await fs.promises.stat(filePath)
  return { mtimeMs: stat.mtimeMs, size: stat.size }
}

function defaultFileExists(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    // 文件不存在或无权限访问时视为不可回退
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export interface WindowsIconCache {
  readCachedOnly(target: string, options?: WindowsIconReadOptions): Promise<string>
  read(target: string, options?: WindowsIconReadOptions): Promise<string>
  readBatch(targets: readonly string[], options?: WindowsIconReadOptions): Promise<Record<string, string>>
  syncPinnedTargets(targets: readonly string[]): void
  prefetch(targets: readonly string[]): void
  refreshStaleTargets(tier: 'system' | 'pinned', targets: readonly string[]): Promise<boolean>
  runMaintenance(): Promise<void>
  stop(): Promise<void>
}

/**
 * Windows 图标三级分级缓存服务：
 * - L1 内存 LRU（上限 512 项）
 * - L2 分级磁盘持久缓存（system / pinned / ephemeral，SHA-256 哈希原位原子覆盖）
 * - L3 高优先级 15ms 微批合并 + 低优先级礼让后台预热 + 定时维护与 SWR 保鲜
 */
export function createWindowsIconCache(options: WindowsIconCacheOptions = {}): WindowsIconCache {
  const cacheDir = options.cacheDir?.trim() || ''
  const resolveHelperPath = options.resolveHelperPath ?? (() => resolveExistingWinHelperPath())
  const runHelper = options.runHelper ?? defaultRunWindowsIconHelper
  const fallbackGetFileIcon = options.fallbackGetFileIcon ?? defaultFallbackGetFileIcon
  const readStat = options.readStat ?? defaultReadStat
  const fileExists = options.fileExists ?? defaultFileExists
  const osRelease = options.osRelease ?? os.release()
  const now = options.now ?? (() => Date.now())

  const l1MaxEntries = options.l1MaxEntries ?? DEFAULT_L1_MAX_ENTRIES
  const highBatchDelayMs = options.highBatchDelayMs ?? DEFAULT_HIGH_BATCH_DELAY_MS
  const highBatchMaxSize = options.highBatchMaxSize ?? DEFAULT_HIGH_BATCH_MAX_SIZE
  const prefetchDelayMs = options.prefetchDelayMs ?? DEFAULT_PREFETCH_DELAY_MS
  const prefetchBatchSize = options.prefetchBatchSize ?? DEFAULT_PREFETCH_BATCH_SIZE
  const prefetchBatchIntervalMs = options.prefetchBatchIntervalMs ?? DEFAULT_PREFETCH_BATCH_INTERVAL_MS
  const indexFlushDebounceMs = options.indexFlushDebounceMs ?? DEFAULT_INDEX_FLUSH_DEBOUNCE_MS
  const maintenanceInitialDelayMs = options.maintenanceInitialDelayMs ?? DEFAULT_MAINTENANCE_INITIAL_DELAY_MS
  const maintenanceIntervalMs = options.maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS
  const systemRefreshIntervalMs = options.systemRefreshIntervalMs ?? SYSTEM_REFRESH_INTERVAL_MS
  const ephemeralSwrIntervalMs = options.ephemeralSwrIntervalMs ?? EPHEMERAL_SWR_INTERVAL_MS
  const ephemeralExpireMs = options.ephemeralExpireMs ?? EPHEMERAL_EXPIRE_MS
  const ephemeralMaxFiles = options.ephemeralMaxFiles ?? DEFAULT_EPHEMERAL_MAX_FILES
  const ephemeralMaxBytes = options.ephemeralMaxBytes ?? DEFAULT_EPHEMERAL_MAX_BYTES

  const l1Cache = new Map<string, L1Entry>()
  const pendingReads = new Map<string, Promise<string>>()
  const pinnedSet = new Set<string>()
  let hasSyncedPinned = false

  // L2 磁盘索引状态
  let diskIndexLoaded = false
  let diskIndexLoadPromise: Promise<void> | null = null
  const diskEntries: Record<string, DiskIndexEntry> = {}
  let diskIndexDirty = false
  let indexFlushTimer: ReturnType<typeof setTimeout> | null = null
  let indexFlushChain: Promise<void> = Promise.resolve()
  let tempWriteSeq = 0
  const activeTempFiles = new Set<string>()
  const pendingDiskWrites = new Set<Promise<void>>()

  // L3 高优先级微批与低优先级礼让调度状态
  const highQueueMap = new Map<string, HighBatchItem>()
  const highQueueOrder: HighBatchItem[] = []
  let highBatchTimer: ReturnType<typeof setTimeout> | null = null
  let activeHighBatches = 0
  const highIdleWaiters: Array<() => void> = []

  // 低优先级后台预热与 SWR 刷新队列
  const prefetchQueue: string[] = []
  const prefetchQueuedKeys = new Set<string>()
  let prefetchTimer: ReturnType<typeof setTimeout> | null = null
  let prefetchRunning = false

  const swrQueue: Array<{ normalizedKey: string; target: string }> = []
  const swrQueuedKeys = new Set<string>()
  let swrRunning = false

  // 维护定时器状态
  let maintenanceInitialTimer: ReturnType<typeof setTimeout> | null = null
  let maintenanceIntervalTimer: ReturnType<typeof setInterval> | null = null
  let maintenanceRunning: Promise<void> | null = null
  let stopped = false

  function isHighPriorityBusy(): boolean {
    return highQueueOrder.length > 0 || highBatchTimer !== null || activeHighBatches > 0
  }

  function notifyHighPriorityIdleIfNeeded(): void {
    if (isHighPriorityBusy() || highIdleWaiters.length === 0) return
    const waiters = highIdleWaiters.splice(0, highIdleWaiters.length)
    for (const wake of waiters) {
      wake()
    }
  }

  function waitForHighPriorityIdle(): Promise<void> {
    if (!isHighPriorityBusy() || stopped) return Promise.resolve()
    return new Promise((resolve) => {
      highIdleWaiters.push(resolve)
    })
  }

  async function computeStamp(target: string): Promise<string> {
    if (isShellTarget(target)) {
      return `os:${osRelease}`
    }
    const { filePath } = splitTargetAndIconIndex(target)
    try {
      const stat = await readStat(filePath)
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      // 目标文件不可 stat 时使用占位标记，避免阻塞有效提取或缓存匹配
      return 'missing'
    }
  }

  function storeL1(normalizedKey: string, entry: L1Entry): void {
    l1Cache.delete(normalizedKey)
    if (l1Cache.size >= l1MaxEntries) {
      const oldestKey = l1Cache.keys().next().value
      if (oldestKey !== undefined) {
        l1Cache.delete(oldestKey)
      }
    }
    l1Cache.set(normalizedKey, entry)
  }

  function applyPinnedSetToMemoryAndDisk(): void {
    if (!hasSyncedPinned) return
    let dirty = false
    for (const [key, entry] of l1Cache.entries()) {
      if (entry.tier === 'system') continue
      const nextTier: WindowsIconTier = pinnedSet.has(key) ? 'pinned' : 'ephemeral'
      if (entry.tier !== nextTier) {
        entry.tier = nextTier
      }
    }
    for (const [key, entry] of Object.entries(diskEntries)) {
      if (entry.tier === 'system') continue
      const nextTier: WindowsIconTier = pinnedSet.has(key) ? 'pinned' : 'ephemeral'
      if (entry.tier !== nextTier) {
        entry.tier = nextTier
        dirty = true
      }
    }
    if (dirty) {
      markDiskIndexDirty()
    }
  }

  function markDiskIndexDirty(): void {
    if (!cacheDir) return
    diskIndexDirty = true
    if (stopped || indexFlushTimer) return
    indexFlushTimer = setTimeout(() => {
      indexFlushTimer = null
      void flushIndexNow()
    }, indexFlushDebounceMs)
    indexFlushTimer.unref?.()
  }

  async function flushIndexNow(): Promise<void> {
    if (!cacheDir || !diskIndexDirty) return
    diskIndexDirty = false
    const snapshot: DiskIndexDocument = {
      version: 1,
      entries: Object.fromEntries(
        Object.entries(diskEntries).map(([key, entry]) => [key, { ...entry }])
      )
    }
    const task = async (): Promise<void> => {
      await fs.promises.mkdir(cacheDir, { recursive: true })
      tempWriteSeq += 1
      const tmpName = `${INDEX_FILE_NAME}.${process.pid}.${tempWriteSeq}.tmp`
      const tmpPath = path.join(cacheDir, tmpName)
      const finalPath = path.join(cacheDir, INDEX_FILE_NAME)
      activeTempFiles.add(tmpName)
      try {
        await fs.promises.writeFile(tmpPath, JSON.stringify(snapshot), 'utf8')
        await fs.promises.rename(tmpPath, finalPath)
      } catch (error) {
        console.warn('[WindowsIconCache] 写入磁盘索引失败:', error instanceof Error ? error.message : String(error))
        await fs.promises.unlink(tmpPath).catch(() => {
          // 清理临时索引文件失败时留待下一次维护清扫
        })
      } finally {
        activeTempFiles.delete(tmpName)
      }
    }
    indexFlushChain = indexFlushChain.then(task, task)
    await indexFlushChain
  }

  async function ensureDiskIndexLoaded(): Promise<void> {
    if (!cacheDir || diskIndexLoaded) return
    if (diskIndexLoadPromise) {
      await diskIndexLoadPromise
      return
    }
    diskIndexLoadPromise = (async () => {
      try {
        const indexPath = path.join(cacheDir, INDEX_FILE_NAME)
        const raw = await fs.promises.readFile(indexPath, 'utf8')
        const parsed: unknown = JSON.parse(raw)
        if (isRecord(parsed) && parsed.version === 1 && isRecord(parsed.entries)) {
          for (const [key, value] of Object.entries(parsed.entries)) {
            if (!isRecord(value)) continue
            const file = typeof value.file === 'string' ? value.file : ''
            const stamp = typeof value.stamp === 'string' ? value.stamp : ''
            const tier = value.tier
            const sizeBytes = typeof value.sizeBytes === 'number' ? value.sizeBytes : 0
            const refreshedAt = typeof value.refreshedAt === 'number' ? value.refreshedAt : 0
            const lastAccessedAt = typeof value.lastAccessedAt === 'number' ? value.lastAccessedAt : 0
            if (
              !DISK_PNG_FILE_PATTERN.test(file) ||
              !isValidTier(tier) ||
              !Number.isSafeInteger(sizeBytes) ||
              sizeBytes < PNG_SIGNATURE.length ||
              sizeBytes > MAX_PNG_BYTES ||
              !Number.isFinite(refreshedAt) ||
              !Number.isFinite(lastAccessedAt)
            ) {
              continue
            }
            // 加载前可能已有运行中写入的新条目，避免旧索引覆盖新条目
            if (!Object.hasOwn(diskEntries, key)) {
              diskEntries[key] = {
                file,
                stamp,
                tier,
                sizeBytes,
                refreshedAt,
                lastAccessedAt
              }
            }
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT') {
          console.warn('[WindowsIconCache] 读取磁盘索引失败，将重建索引:', error instanceof Error ? error.message : String(error))
        }
      } finally {
        diskIndexLoaded = true
        diskIndexLoadPromise = null
        applyPinnedSetToMemoryAndDisk()
      }
    })()
    await diskIndexLoadPromise
  }

  async function writeEntryToL1AndL2(
    normalizedKey: string,
    stamp: string,
    tier: WindowsIconTier,
    png: ParsedPngData,
    timestamp: number
  ): Promise<void> {
    const existingL1 = l1Cache.get(normalizedKey)
    const existingDisk = diskEntries[normalizedKey]
    const mergedTier = mergeTier(existingL1?.tier ?? existingDisk?.tier, tier, pinnedSet.has(normalizedKey))

    storeL1(normalizedKey, {
      stamp,
      dataUrl: png.dataUrl,
      tier: mergedTier,
      refreshedAt: timestamp,
      lastAccessedAt: timestamp
    })

    if (!cacheDir || stopped) return
    await ensureDiskIndexLoaded()
    if (stopped) return
    const fileName = `${hashNormalizedKey(normalizedKey)}.png`
    tempWriteSeq += 1
    const tmpName = `${fileName}.${process.pid}.${tempWriteSeq}.tmp`
    const tmpPath = path.join(cacheDir, tmpName)
    const finalPath = path.join(cacheDir, fileName)
    activeTempFiles.add(tmpName)
    const writeTask = (async () => {
      try {
        await fs.promises.mkdir(cacheDir, { recursive: true })
        await fs.promises.writeFile(tmpPath, png.buffer)
        await fs.promises.rename(tmpPath, finalPath)
        diskEntries[normalizedKey] = {
          file: fileName,
          stamp,
          tier: mergedTier,
          sizeBytes: png.buffer.length,
          refreshedAt: timestamp,
          lastAccessedAt: timestamp
        }
        markDiskIndexDirty()
      } catch (error) {
        console.warn('[WindowsIconCache] 写入图标文件失败:', error instanceof Error ? error.message : String(error))
        await fs.promises.unlink(tmpPath).catch(() => {
          // 清理临时 PNG 失败时留待维护清扫
        })
      } finally {
        activeTempFiles.delete(tmpName)
      }
    })()
    pendingDiskWrites.add(writeTask)
    try {
      await writeTask
    } finally {
      pendingDiskWrites.delete(writeTask)
    }
  }

  async function lookupL1OrL2(
    normalizedKey: string,
    stamp: string,
    requestedTier: WindowsIconTier
  ): Promise<CacheHit | null> {
    const currentTime = now()
    const l1Hit = l1Cache.get(normalizedKey)
    if (l1Hit && l1Hit.stamp === stamp) {
      const nextTier = mergeTier(l1Hit.tier, requestedTier, pinnedSet.has(normalizedKey))
      l1Hit.tier = nextTier
      l1Hit.lastAccessedAt = currentTime
      l1Cache.delete(normalizedKey)
      l1Cache.set(normalizedKey, l1Hit)
      if (cacheDir && diskIndexLoaded) {
        const diskEntry = diskEntries[normalizedKey]
        if (diskEntry) {
          diskEntry.lastAccessedAt = currentTime
          if (diskEntry.tier !== nextTier) {
            diskEntry.tier = nextTier
          }
          markDiskIndexDirty()
        }
      }
      return {
        dataUrl: l1Hit.dataUrl,
        tier: l1Hit.tier,
        refreshedAt: l1Hit.refreshedAt
      }
    }

    if (!cacheDir) return null
    await ensureDiskIndexLoaded()
    const diskEntry = diskEntries[normalizedKey]
    if (!diskEntry || diskEntry.stamp !== stamp) return null

    const filePath = path.join(cacheDir, diskEntry.file)
    try {
      const buffer = await fs.promises.readFile(filePath)
      if (buffer.length < PNG_SIGNATURE.length || buffer.length > MAX_PNG_BYTES || !hasPngSignature(buffer)) {
        throw new Error('Invalid cached PNG signature or size')
      }
      const dataUrl = `${PNG_DATA_URL_PREFIX}${buffer.toString('base64')}`
      if (!isValidPngDataUrl(dataUrl)) {
        throw new Error('Invalid cached PNG data URL')
      }
      const nextTier = mergeTier(diskEntry.tier, requestedTier, pinnedSet.has(normalizedKey))
      diskEntry.tier = nextTier
      diskEntry.lastAccessedAt = currentTime
      diskEntry.sizeBytes = buffer.length
      markDiskIndexDirty()

      storeL1(normalizedKey, {
        stamp,
        dataUrl,
        tier: nextTier,
        refreshedAt: diskEntry.refreshedAt,
        lastAccessedAt: currentTime
      })
      return {
        dataUrl,
        tier: nextTier,
        refreshedAt: diskEntry.refreshedAt
      }
    } catch {
      // 磁盘 PNG 损坏或丢失时自动清理条目与残损文件，视为未命中触发自愈重提
      delete diskEntries[normalizedKey]
      l1Cache.delete(normalizedKey)
      markDiskIndexDirty()
      await fs.promises.unlink(filePath).catch(() => {
        // 文件可能已不存在，忽略删除错误
      })
      return null
    }
  }

  function canFallbackToElectronIcon(target: string): boolean {
    if (isShellTarget(target)) return false
    const { iconIndex } = splitTargetAndIconIndex(target)
    if (iconIndex !== null) return false
    return fileExists(target)
  }

  async function extractBatchWithHelperOrFallback(
    items: ReadonlyArray<{ normalizedKey: string; target: string; stamp: string; tier: WindowsIconTier }>
  ): Promise<Map<string, ParsedPngData>> {
    const results = new Map<string, ParsedPngData>()
    if (items.length === 0) return results

    const helperPath = resolveHelperPath()
    let helperFailed = !helperPath

    if (helperPath) {
      const uniqueTargets = Array.from(new Set(items.map((item) => item.target)))
      try {
        const helperIcons = await runHelper(helperPath, uniqueTargets, ICON_TARGET_SIZE)
        for (const item of items) {
          const rawBase64 = helperIcons[item.target] ?? helperIcons[item.normalizedKey]
          const parsed = parseHelperBase64Png(rawBase64)
          if (parsed) {
            results.set(item.normalizedKey, parsed)
          }
        }
      } catch (error) {
        helperFailed = true
        console.warn('[WindowsIconCache] ztools-win-helper 图标提取失败，尝试平滑降级:', error instanceof Error ? error.message : String(error))
      }
    }

    if (helperFailed) {
      await Promise.all(items.map(async (item) => {
        if (!canFallbackToElectronIcon(item.target)) return
        try {
          const rawUrl = await fallbackGetFileIcon(item.target)
          const parsed = parsePngDataUrlToBuffer(rawUrl)
          if (parsed) {
            results.set(item.normalizedKey, parsed)
          }
        } catch {
          // 降级提取单个目标失败不阻断同批其他目标，也不写入负缓存
        }
      }))
    }

    return results
  }

  function flushHighQueue(): void {
    if (highBatchTimer) {
      clearTimeout(highBatchTimer)
      highBatchTimer = null
    }
    if (highQueueOrder.length === 0) {
      notifyHighPriorityIdleIfNeeded()
      return
    }
    const batch = highQueueOrder.splice(0, highBatchMaxSize)
    for (const item of batch) {
      highQueueMap.delete(item.normalizedKey)
    }
    if (highQueueOrder.length > 0 && !stopped) {
      scheduleHighBatchFlush()
    }

    activeHighBatches += 1
    void (async () => {
      try {
        const extracted = await extractBatchWithHelperOrFallback(batch)
        const timestamp = now()
        await Promise.all(batch.map(async (item) => {
          const parsed = extracted.get(item.normalizedKey)
          if (parsed) {
            await writeEntryToL1AndL2(item.normalizedKey, item.stamp, item.tier, parsed, timestamp)
            for (const resolve of item.resolves) {
              resolve(parsed.dataUrl)
            }
          } else {
            // 禁止永久负缓存：提取失败直接返回空字符串
            for (const resolve of item.resolves) {
              resolve('')
            }
          }
        }))
      } catch (error) {
        console.warn('[WindowsIconCache] 高优先级微批处理异常:', error instanceof Error ? error.message : String(error))
        for (const item of batch) {
          for (const resolve of item.resolves) {
            resolve('')
          }
        }
      } finally {
        activeHighBatches -= 1
        notifyHighPriorityIdleIfNeeded()
      }
    })()
  }

  function scheduleHighBatchFlush(): void {
    if (stopped) return
    if (highQueueOrder.length >= highBatchMaxSize) {
      flushHighQueue()
      return
    }
    if (highBatchTimer) return
    highBatchTimer = setTimeout(() => {
      highBatchTimer = null
      if (!stopped) flushHighQueue()
    }, highBatchDelayMs)
  }

  function enqueueHighPriorityExtract(
    normalizedKey: string,
    target: string,
    stamp: string,
    tier: WindowsIconTier
  ): Promise<string> {
    if (stopped) return Promise.resolve('')
    return new Promise((resolve) => {
      if (stopped) {
        resolve('')
        return
      }
      const existing = highQueueMap.get(normalizedKey)
      if (existing) {
        existing.tier = mergeTier(existing.tier, tier, pinnedSet.has(normalizedKey))
        existing.resolves.push(resolve)
        return
      }
      const item: HighBatchItem = {
        normalizedKey,
        target,
        stamp,
        tier,
        resolves: [resolve]
      }
      highQueueMap.set(normalizedKey, item)
      highQueueOrder.push(item)
      scheduleHighBatchFlush()
    })
  }

  function enqueueSwrRefresh(normalizedKey: string, target: string): void {
    if (stopped || swrQueuedKeys.has(normalizedKey)) return
    swrQueuedKeys.add(normalizedKey)
    swrQueue.push({ normalizedKey, target })
    if (!swrRunning) {
      void drainSwrQueue()
    }
  }

  async function drainSwrQueue(): Promise<void> {
    if (swrRunning || stopped) return
    swrRunning = true
    try {
      while (swrQueue.length > 0 && !stopped) {
        await waitForHighPriorityIdle()
        if (stopped) break
        const batch = swrQueue.splice(0, prefetchBatchSize)
        const prepared = await Promise.all(batch.map(async (entry) => ({
          normalizedKey: entry.normalizedKey,
          target: entry.target,
          stamp: await computeStamp(entry.target),
          tier: pinnedSet.has(entry.normalizedKey) ? 'pinned' as const : 'ephemeral' as const
        })))
        await waitForHighPriorityIdle()
        if (stopped) break
        const extracted = await extractBatchWithHelperOrFallback(prepared)
        const timestamp = now()
        for (const item of prepared) {
          swrQueuedKeys.delete(item.normalizedKey)
          const parsed = extracted.get(item.normalizedKey)
          if (parsed) {
            await writeEntryToL1AndL2(item.normalizedKey, item.stamp, item.tier, parsed, timestamp)
          }
        }
        if (swrQueue.length > 0 && !stopped && prefetchBatchIntervalMs > 0) {
          await sleep(prefetchBatchIntervalMs)
        }
      }
    } finally {
      swrRunning = false
    }
  }

  async function readCachedOnly(rawTarget: string, readOptions: WindowsIconReadOptions = {}): Promise<string> {
    const target = validateTarget(rawTarget)
    if (!target) return ''
    const normalizedKey = normalizeTargetKey(target)
    const stamp = await computeStamp(target)
    const tier = readOptions.tier ?? 'ephemeral'
    const hit = await lookupL1OrL2(normalizedKey, stamp, tier)
    return hit?.dataUrl ?? ''
  }

  async function read(rawTarget: string, readOptions: WindowsIconReadOptions = {}): Promise<string> {
    if (stopped) return ''
    const target = validateTarget(rawTarget)
    if (!target) return ''
    const normalizedKey = normalizeTargetKey(target)
    const tier = readOptions.tier ?? 'ephemeral'
    const stamp = await computeStamp(target)
    if (stopped) return ''

    const hit = await lookupL1OrL2(normalizedKey, stamp, tier)
    if (stopped) return ''
    if (hit) {
      if (hit.tier === 'ephemeral' && now() - hit.refreshedAt > ephemeralSwrIntervalMs) {
        enqueueSwrRefresh(normalizedKey, target)
      }
      return hit.dataUrl
    }

    const pendingKey = `${normalizedKey}\0${stamp}`
    const existingPending = pendingReads.get(pendingKey)
    if (existingPending) {
      const queuedItem = highQueueMap.get(normalizedKey)
      if (queuedItem) {
        queuedItem.tier = mergeTier(queuedItem.tier, tier, pinnedSet.has(normalizedKey))
      }
      return existingPending
    }

    const request = enqueueHighPriorityExtract(normalizedKey, target, stamp, tier)
      .finally(() => {
        pendingReads.delete(pendingKey)
      })
    pendingReads.set(pendingKey, request)
    return request
  }

  async function readBatch(
    rawTargets: readonly string[],
    readOptions: WindowsIconReadOptions = {}
  ): Promise<Record<string, string>> {
    const result: Record<string, string> = {}
    const uniqueTargets = Array.from(new Set(rawTargets))
    await Promise.all(uniqueTargets.map(async (rawTarget) => {
      const icon = await read(rawTarget, readOptions)
      if (icon) {
        result[rawTarget] = icon
      }
    }))
    return result
  }

  function syncPinnedTargets(targets: readonly string[]): void {
    const nextPinned = new Set<string>()
    for (const rawTarget of targets) {
      const valid = validateTarget(rawTarget)
      if (!valid) continue
      nextPinned.add(normalizeTargetKey(valid))
    }
    hasSyncedPinned = true
    pinnedSet.clear()
    for (const key of nextPinned) {
      pinnedSet.add(key)
    }
    applyPinnedSetToMemoryAndDisk()
  }

  async function drainPrefetchQueue(): Promise<void> {
    if (prefetchRunning || stopped) return
    prefetchRunning = true
    try {
      while (prefetchQueue.length > 0 && !stopped) {
        await waitForHighPriorityIdle()
        if (stopped) break

        const rawBatch = prefetchQueue.splice(0, prefetchBatchSize)
        const missingItems: Array<{ normalizedKey: string; target: string; stamp: string; tier: WindowsIconTier }> = []
        for (const target of rawBatch) {
          const normalizedKey = normalizeTargetKey(target)
          const tier: WindowsIconTier = pinnedSet.has(normalizedKey) ? 'pinned' : 'ephemeral'
          const stamp = await computeStamp(target)
          const hit = await lookupL1OrL2(normalizedKey, stamp, tier)
          if (!hit) {
            missingItems.push({ normalizedKey, target, stamp, tier })
          }
        }

        if (missingItems.length > 0 && !stopped) {
          // 启动原生进程前再次检查高优先级队列，确保前台请求零排队抢占
          await waitForHighPriorityIdle()
          if (stopped) break
          const extracted = await extractBatchWithHelperOrFallback(missingItems)
          const timestamp = now()
          for (const item of missingItems) {
            const parsed = extracted.get(item.normalizedKey)
            if (parsed) {
              await writeEntryToL1AndL2(item.normalizedKey, item.stamp, item.tier, parsed, timestamp)
            }
          }
        }

        if (prefetchQueue.length > 0 && !stopped && prefetchBatchIntervalMs > 0) {
          await sleep(prefetchBatchIntervalMs)
        }
      }
    } finally {
      prefetchRunning = false
    }
  }

  function prefetch(targets: readonly string[]): void {
    if (stopped) return
    for (const rawTarget of targets) {
      const target = validateTarget(rawTarget)
      if (!target) continue
      const normalizedKey = normalizeTargetKey(target)
      if (prefetchQueuedKeys.has(normalizedKey)) continue
      prefetchQueuedKeys.add(normalizedKey)
      prefetchQueue.push(target)
    }
    if (prefetchQueue.length === 0 || prefetchTimer || prefetchRunning) return
    prefetchTimer = setTimeout(() => {
      prefetchTimer = null
      void drainPrefetchQueue()
    }, prefetchDelayMs)
    prefetchTimer.unref?.()
  }

  async function refreshStaleTargets(
    tier: 'system' | 'pinned',
    rawTargets: readonly string[]
  ): Promise<boolean> {
    if (stopped) return false
    await ensureDiskIndexLoaded()

    const currentTime = now()
    const staleItems: Array<{
      normalizedKey: string
      target: string
      stamp: string
      tier: 'system' | 'pinned'
      previousDataUrl: string
    }> = []
    const seen = new Set<string>()

    for (const rawTarget of rawTargets) {
      const target = validateTarget(rawTarget)
      if (!target) continue
      const normalizedKey = normalizeTargetKey(target)
      if (seen.has(normalizedKey)) continue
      seen.add(normalizedKey)

      const stamp = await computeStamp(target)
      const hit = await lookupL1OrL2(normalizedKey, stamp, tier)
      if (!hit) continue
      if (currentTime - hit.refreshedAt <= systemRefreshIntervalMs) continue

      staleItems.push({
        normalizedKey,
        target,
        stamp,
        tier,
        previousDataUrl: hit.dataUrl
      })
    }

    if (staleItems.length === 0 || stopped) return false
    await waitForHighPriorityIdle()
    if (stopped) return false

    const extracted = await extractBatchWithHelperOrFallback(staleItems)
    const refreshTime = now()
    let changed = false

    for (const item of staleItems) {
      const parsed = extracted.get(item.normalizedKey)
      if (!parsed) continue
      if (parsed.dataUrl !== item.previousDataUrl) {
        await writeEntryToL1AndL2(item.normalizedKey, item.stamp, item.tier, parsed, refreshTime)
        changed = true
      } else {
        // 图标字节未变化时仅更新 refreshedAt，避免后续重复刷新
        const l1Entry = l1Cache.get(item.normalizedKey)
        if (l1Entry) {
          l1Entry.refreshedAt = refreshTime
          l1Entry.stamp = item.stamp
        }
        const diskEntry = diskEntries[item.normalizedKey]
        if (diskEntry) {
          diskEntry.refreshedAt = refreshTime
          diskEntry.stamp = item.stamp
          markDiskIndexDirty()
        }
      }
    }

    return changed
  }

  async function runMaintenance(): Promise<void> {
    if (!cacheDir || stopped) return
    if (maintenanceRunning) {
      await maintenanceRunning
      return
    }
    maintenanceRunning = (async () => {
      await ensureDiskIndexLoaded()
      applyPinnedSetToMemoryAndDisk()

      const currentTime = now()
      let indexChanged = false
      const filesToDelete = new Set<string>()

      // 1. 删除超过 30 天未访问的 ephemeral 条目（绝不碰 system 与 pinned）
      for (const [key, entry] of Object.entries(diskEntries)) {
        if (entry.tier !== 'ephemeral') continue
        if (currentTime - entry.lastAccessedAt > ephemeralExpireMs) {
          filesToDelete.add(entry.file)
          delete diskEntries[key]
          l1Cache.delete(key)
          indexChanged = true
        }
      }

      // 2. 对剩余 ephemeral 条目执行容量封顶（文件数与总字节），按 lastAccessedAt 升序淘汰最久未访问项
      const remainingEphemeral = Object.entries(diskEntries)
        .filter(([, entry]) => entry.tier === 'ephemeral')
        .sort((left, right) => left[1].lastAccessedAt - right[1].lastAccessedAt)

      let totalFiles = remainingEphemeral.length
      let totalBytes = remainingEphemeral.reduce((sum, [, entry]) => sum + entry.sizeBytes, 0)

      for (const [key, entry] of remainingEphemeral) {
        if (totalFiles <= ephemeralMaxFiles && totalBytes <= ephemeralMaxBytes) break
        filesToDelete.add(entry.file)
        delete diskEntries[key]
        l1Cache.delete(key)
        totalFiles -= 1
        totalBytes -= entry.sizeBytes
        indexChanged = true
      }

      for (const fileName of filesToDelete) {
        await fs.promises.unlink(path.join(cacheDir, fileName)).catch(() => {
          // 淘汰的图标文件若已被外部清理则安全忽略
        })
      }

      // 3. 清扫磁盘上不在 index.json 中的孤儿 .png 与残留 .tmp
      try {
        const referencedFiles = new Set(Object.values(diskEntries).map((entry) => entry.file))
        const dirEntries = await fs.promises.readdir(cacheDir, { withFileTypes: true })
        for (const dirEntry of dirEntries) {
          if (!dirEntry.isFile()) continue
          const name = dirEntry.name
          if (name === INDEX_FILE_NAME || activeTempFiles.has(name)) continue
          const isOrphanPng = name.endsWith('.png') && !referencedFiles.has(name)
          const isResidualTmp = name.endsWith('.tmp')
          if (isOrphanPng || isResidualTmp) {
            await fs.promises.unlink(path.join(cacheDir, name)).catch(() => {
              // 清理孤儿或残留临时文件失败时留待下一次维护周期
            })
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT') {
          console.warn('[WindowsIconCache] 扫描孤儿缓存文件失败:', error instanceof Error ? error.message : String(error))
        }
      }

      if (indexChanged) {
        diskIndexDirty = true
        await flushIndexNow()
      }
    })().finally(() => {
      maintenanceRunning = null
    })
    await maintenanceRunning
  }

  async function stop(): Promise<void> {
    if (stopped) return
    stopped = true
    if (maintenanceInitialTimer) {
      clearTimeout(maintenanceInitialTimer)
      maintenanceInitialTimer = null
    }
    if (maintenanceIntervalTimer) {
      clearInterval(maintenanceIntervalTimer)
      maintenanceIntervalTimer = null
    }
    if (prefetchTimer) {
      clearTimeout(prefetchTimer)
      prefetchTimer = null
    }
    if (highBatchTimer) {
      clearTimeout(highBatchTimer)
      highBatchTimer = null
    }
    if (indexFlushTimer) {
      clearTimeout(indexFlushTimer)
      indexFlushTimer = null
    }

    // 释放挂起的高优先级微批与等待者，避免退出阶段挂死
    const pendingItems = highQueueOrder.splice(0, highQueueOrder.length)
    highQueueMap.clear()
    for (const item of pendingItems) {
      for (const resolve of item.resolves) {
        resolve('')
      }
    }
    const waiters = highIdleWaiters.splice(0, highIdleWaiters.length)
    for (const wake of waiters) {
      wake()
    }

    if (pendingDiskWrites.size > 0) {
      await Promise.allSettled(Array.from(pendingDiskWrites))
    }
    await flushIndexNow()
    await indexFlushChain
  }

  if (cacheDir) {
    maintenanceInitialTimer = setTimeout(() => {
      maintenanceInitialTimer = null
      void runMaintenance()
      if (!stopped) {
        maintenanceIntervalTimer = setInterval(() => {
          void runMaintenance()
        }, maintenanceIntervalMs)
        maintenanceIntervalTimer.unref?.()
      }
    }, maintenanceInitialDelayMs)
    maintenanceInitialTimer.unref?.()
  }

  return {
    readCachedOnly,
    read,
    readBatch,
    syncPinnedTargets,
    prefetch,
    refreshStaleTargets,
    runMaintenance,
    stop
  }
}

let defaultIconCache: WindowsIconCache = createWindowsIconCache()
let lastPinnedTargets: readonly string[] | null = null

/** 配置默认 Windows 图标缓存单例（通常在主进程初始化阶段传入磁盘缓存目录） */
export function configureWindowsIconCache(options: WindowsIconCacheOptions): void {
  const previous = defaultIconCache
  defaultIconCache = createWindowsIconCache(options)
  if (lastPinnedTargets) {
    defaultIconCache.syncPinnedTargets(lastPinnedTargets)
  }
  void previous.stop()
}

export function readWindowsIconCached(target: string, options?: WindowsIconReadOptions): Promise<string> {
  return defaultIconCache.read(target, options)
}

export function readWindowsIconsBatchCached(
  targets: readonly string[],
  options?: WindowsIconReadOptions
): Promise<Record<string, string>> {
  return defaultIconCache.readBatch(targets, options)
}

export function readWindowsIconFromCacheOnly(target: string, options?: WindowsIconReadOptions): Promise<string> {
  return defaultIconCache.readCachedOnly(target, options)
}

export function syncWindowsPinnedIconTargets(targets: readonly string[]): void {
  lastPinnedTargets = [...targets]
  defaultIconCache.syncPinnedTargets(targets)
}

export function prefetchWindowsApplicationIcons(targets: readonly string[]): void {
  defaultIconCache.prefetch(targets)
}

export function triggerWindowsTierRefresh(
  tier: 'system' | 'pinned',
  targets: readonly string[]
): Promise<boolean> {
  return defaultIconCache.refreshStaleTargets(tier, targets)
}

export function runWindowsIconCacheMaintenance(): Promise<void> {
  return defaultIconCache.runMaintenance()
}

export function stopWindowsIconCache(): Promise<void> {
  return defaultIconCache.stop()
}
