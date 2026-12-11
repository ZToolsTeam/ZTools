import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  MAX_HISTORY_LIMIT,
  validateBrowserHistoryCancel,
  validateBrowserHistoryQuery,
  type BrowserHistoryEntry,
  type BrowserHistoryPermissionWarning,
  type BrowserHistoryQueryResult,
  type BrowserHistoryWarningCode,
  type HistoryBrowser,
  type HistoryTimeRange,
  type NormalizedBrowserHistoryQuery
} from '../../contracts/browser-history.js'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'

/** 浏览器历史发现所需的系统路径环境（支持测试注入隔离环境） */
export interface BrowserHistoryEnvironment {
  readonly platform: string
  readonly home: string
  readonly localAppData: string
  readonly appData: string
  readonly tempDir?: string
}

export interface BrowserHistorySource {
  readonly browser: HistoryBrowser
  readonly browserLabel: string
  readonly profile: string
  readonly file: string
  readonly format: 'chromium' | 'firefox' | 'safari'
}

export interface BrowserHistoryServiceOptions {
  readonly environment?: BrowserHistoryEnvironment
  readonly now?: () => number
  readonly maxConcurrentJobs?: number
  readonly maxDatabaseBytes?: number
  readonly perSourceRowLimit?: number
}

/** WebKit 纪元（1601-01-01）与 Unix 纪元（1970-01-01）之差（毫秒） */
export const WEBKIT_EPOCH_OFFSET_MS = 11644473600000
/** Safari Core Data 纪元（2001-01-01）与 Unix 纪元（1970-01-01）之差（秒） */
export const SAFARI_EPOCH_OFFSET_SEC = 978307200
/** JS Date 合法毫秒时间戳上限 */
const MAX_VALID_UNIX_MS = 8640000000000000
/** 单个历史数据库允许复制的最大体积（1 GiB） */
const DEFAULT_MAX_DATABASE_BYTES = 1024 * 1024 * 1024
/** 单源最多扫描的最新历史记录行数 */
const DEFAULT_PER_SOURCE_ROW_LIMIT = 4000
/** 最大允许发现的 Profile 数量 */
const MAX_PROFILES = 256
/** macOS 完全磁盘访问指引文案（Safari 与受“App 数据”保护的 Chrome 等浏览器目录都需要） */
export const MACOS_FDA_GUIDANCE =
  'System Settings > Privacy & Security > Full Disk Access: enable ZTools and reopen the app to read browser history.'

export function defaultBrowserHistoryEnvironment(): BrowserHistoryEnvironment {
  const home = os.homedir()
  return {
    platform: process.platform,
    home,
    localAppData: process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
    appData: process.env.APPDATA || path.join(home, 'AppData', 'Roaming'),
    tempDir: os.tmpdir()
  }
}

/** Chromium WebKit 微秒时间戳（自 1601-01-01 UTC）换算为 Unix 毫秒时间戳（兼容 64 位 bigint 防超出 MAX_SAFE_INTEGER） */
export function chromiumWebKitUsToUnixMs(rawUs: number | bigint): number | null {
  if (typeof rawUs === 'bigint') {
    if (rawUs <= 0n) return null
    const msBig = rawUs / 1000n - BigInt(WEBKIT_EPOCH_OFFSET_MS)
    if (msBig <= 0n || msBig > BigInt(MAX_VALID_UNIX_MS)) return null
    return Number(msBig)
  }
  if (typeof rawUs !== 'number' || !Number.isFinite(rawUs) || rawUs <= 0) return null
  const ms = Math.floor(rawUs / 1000 - WEBKIT_EPOCH_OFFSET_MS)
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_VALID_UNIX_MS ? ms : null
}

/** Firefox places.sqlite 微秒时间戳（自 1970-01-01 UTC）换算为 Unix 毫秒时间戳 */
export function firefoxUsToUnixMs(rawUs: number | bigint): number | null {
  if (typeof rawUs === 'bigint') {
    if (rawUs <= 0n) return null
    const msBig = rawUs / 1000n
    if (msBig <= 0n || msBig > BigInt(MAX_VALID_UNIX_MS)) return null
    return Number(msBig)
  }
  if (typeof rawUs !== 'number' || !Number.isFinite(rawUs) || rawUs <= 0) return null
  const ms = Math.floor(rawUs / 1000)
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_VALID_UNIX_MS ? ms : null
}

/** Safari Core Data 秒时间戳（自 2001-01-01 UTC）换算为 Unix 毫秒时间戳 */
export function safariCoreDataSecToUnixMs(rawSec: number): number | null {
  if (typeof rawSec !== 'number' || !Number.isFinite(rawSec) || rawSec <= 0) return null
  const ms = Math.floor((rawSec + SAFARI_EPOCH_OFFSET_SEC) * 1000)
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_VALID_UNIX_MS ? ms : null
}

/** 根据时间范围计算最早允许的 Unix 毫秒时间戳；`all` 返回 `null` */
export function resolveTimeRangeCutoffMs(timeRange: HistoryTimeRange, nowMs: number): number | null {
  if (timeRange === 'all') return null
  const dayMs = 24 * 60 * 60 * 1000
  if (timeRange === '24h') return nowMs - dayMs
  if (timeRange === '7d') return nowMs - 7 * dayMs
  return nowMs - 30 * dayMs
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function classifyHistoryError(
  error: unknown,
  browser: HistoryBrowser,
  platform: string
): { code: BrowserHistoryWarningCode; message: string; guidance?: string } {
  const errCode = String((error as NodeJS.ErrnoException | undefined)?.code ?? '')
  const rawMessage = error instanceof Error ? error.message : String(error)
  const lowerMsg = rawMessage.toLowerCase()

  if (errCode === 'EACCES' || errCode === 'EPERM' || lowerMsg.includes('operation not permitted') || lowerMsg.includes('permission denied')) {
    // macOS 上 Safari 目录与其他 App 的数据目录（Chrome、Edge 等）都受 TCC 保护，被拒时同样需要完全磁盘访问权限
    if (platform === 'darwin') {
      return {
        code: 'FULL_DISK_ACCESS_REQUIRED',
        message: browser === 'safari'
          ? 'Safari history requires Full Disk Access permission on macOS.'
          : 'Reading this browser history requires Full Disk Access permission on macOS.',
        guidance: MACOS_FDA_GUIDANCE
      }
    }
    return {
      code: 'PERMISSION_DENIED',
      message: 'Permission denied while reading browser history database.'
    }
  }

  if (errCode === 'EBUSY' || errCode === 'SQLITE_BUSY' || lowerMsg.includes('database is locked') || lowerMsg.includes('busy')) {
    return {
      code: 'DATABASE_BUSY',
      message: 'Browser history database is busy; retry in a moment.'
    }
  }

  if (
    errCode === 'SQLITE_CORRUPT' ||
    errCode === 'SQLITE_NOTADB' ||
    lowerMsg.includes('not a database') ||
    lowerMsg.includes('malformed') ||
    lowerMsg.includes('corrupt') ||
    lowerMsg.includes('no such table') ||
    lowerMsg.includes('schema')
  ) {
    return {
      code: 'DATABASE_CORRUPT',
      message: `History database is corrupted or has an unsupported schema: ${rawMessage.slice(0, 300)}`
    }
  }

  return {
    code: 'READ_ERROR',
    message: rawMessage.slice(0, 400) || 'Failed to read browser history database'
  }
}

function pushWarning(
  warnings: string[],
  permissionWarnings: BrowserHistoryPermissionWarning[],
  source: Pick<BrowserHistorySource, 'browser' | 'browserLabel' | 'profile'>,
  error: unknown,
  platform: string
): void {
  const classified = classifyHistoryError(error, source.browser, platform)
  warnings.push(`${source.browserLabel} / ${source.profile}: ${classified.message}`)
  permissionWarnings.push({
    browser: source.browser,
    browserLabel: source.browserLabel,
    profile: source.profile,
    code: classified.code,
    message: classified.message,
    ...(classified.guidance ? { guidance: classified.guidance } : {})
  })
}

function listSubDirectories(
  dir: string,
  browser: HistoryBrowser,
  browserLabel: string,
  platform: string,
  warnings: string[],
  permissionWarnings: BrowserHistoryPermissionWarning[]
): string[] {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    if (entries.length > 4096) {
      throw new Error('Too many entries in browser profile directory')
    }
    return entries
      .filter((entry) => {
        if (!entry.isSymbolicLink()) return entry.isDirectory()
        try {
          return fs.statSync(path.join(dir, entry.name)).isDirectory()
        } catch (error) {
          if (!isMissingError(error)) {
            pushWarning(warnings, permissionWarnings, { browser, browserLabel, profile: entry.name }, error, platform)
          }
          return false
        }
      })
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    if (!isMissingError(error)) {
      pushWarning(warnings, permissionWarnings, { browser, browserLabel, profile: 'Default' }, error, platform)
    }
    return []
  }
}

/** 自动发现当前系统已安装浏览器的只读历史记录数据库路径 */
export function discoverHistorySources(env: BrowserHistoryEnvironment): {
  sources: BrowserHistorySource[]
  warnings: string[]
  permissionWarnings: BrowserHistoryPermissionWarning[]
} {
  if (!['darwin', 'win32'].includes(env.platform)) {
    throw new ZToolsError(
      errorCodes.platformNotSupported,
      'Automatic browser history reading is only supported on Windows and macOS'
    )
  }

  const sources: BrowserHistorySource[] = []
  const warnings: string[] = []
  const permissionWarnings: BrowserHistoryPermissionWarning[] = []
  const seen = new Set<string>()

  const addSource = (candidate: BrowserHistorySource): void => {
    if (sources.length >= MAX_PROFILES) {
      throw new Error(`More than ${MAX_PROFILES} browser profiles found, cannot complete history query`)
    }
    try {
      const stat = fs.statSync(candidate.file)
      if (!stat.isFile()) return
      const real = fs.realpathSync(candidate.file)
      if (!seen.has(real)) {
        seen.add(real)
        sources.push({ ...candidate, file: real })
      }
    } catch (error) {
      if (!isMissingError(error)) {
        pushWarning(warnings, permissionWarnings, candidate, error, env.platform)
      }
    }
  }

  const macSupport = path.join(env.home, 'Library', 'Application Support')
  const chromiumRoots: Array<[HistoryBrowser, string, string]> =
    env.platform === 'darwin'
      ? [
          ['chrome', 'Chrome', path.join(macSupport, 'Google', 'Chrome')],
          ['edge', 'Edge', path.join(macSupport, 'Microsoft Edge')],
          ['brave', 'Brave', path.join(macSupport, 'BraveSoftware', 'Brave-Browser')],
          ['arc', 'Arc', path.join(macSupport, 'Arc', 'User Data')]
        ]
      : [
          ['chrome', 'Chrome', path.join(env.localAppData, 'Google', 'Chrome', 'User Data')],
          ['edge', 'Edge', path.join(env.localAppData, 'Microsoft', 'Edge', 'User Data')],
          ['brave', 'Brave', path.join(env.localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data')],
          ['arc', 'Arc', path.join(env.localAppData, 'Arc', 'User Data')],
          [
            'arc',
            'Arc',
            path.join(
              env.localAppData,
              'Packages',
              'TheBrowserCompany.Arc_ttt1ap7aakyb4',
              'LocalCache',
              'Local',
              'Arc',
              'User Data'
            )
          ]
        ]

  for (const [browser, browserLabel, root] of chromiumRoots) {
    for (const profile of listSubDirectories(root, browser, browserLabel, env.platform, warnings, permissionWarnings)) {
      addSource({
        browser,
        browserLabel,
        profile,
        file: path.join(root, profile, 'History'),
        format: 'chromium'
      })
    }
    addSource({
      browser,
      browserLabel,
      profile: 'Default',
      file: path.join(root, 'History'),
      format: 'chromium'
    })
  }

  // Firefox Profile 发现（扫描 Profiles 目录与 profiles.ini）
  const firefoxRoot =
    env.platform === 'darwin'
      ? path.join(macSupport, 'Firefox')
      : path.join(env.appData, 'Mozilla', 'Firefox')
  const addFirefox = (folder: string, profile: string): void => {
    addSource({
      browser: 'firefox',
      browserLabel: 'Firefox',
      profile,
      file: path.join(folder, 'places.sqlite'),
      format: 'firefox'
    })
  }

  for (const profile of listSubDirectories(
    path.join(firefoxRoot, 'Profiles'),
    'firefox',
    'Firefox',
    env.platform,
    warnings,
    permissionWarnings
  )) {
    addFirefox(path.join(firefoxRoot, 'Profiles', profile), profile)
  }

  try {
    const iniPath = path.join(firefoxRoot, 'profiles.ini')
    const stat = fs.statSync(iniPath)
    if (stat.isFile() && stat.size <= 1024 * 1024) {
      const ini = fs.readFileSync(iniPath, 'utf8')
      for (const section of ini.split(/^\[/m).slice(1)) {
        if (!/^Profile\d+\]/.test(section)) continue
        const readField = (key: string) =>
          section
            .split(/\r?\n/)
            .find((line) => line.startsWith(`${key}=`))
            ?.slice(key.length + 1)
            .trim()
        const relPath = readField('Path')
        if (!relPath) continue
        const folder =
          readField('IsRelative') === '0'
            ? path.resolve(relPath)
            : path.resolve(firefoxRoot, relPath)
        addFirefox(folder, readField('Name') || path.basename(relPath))
      }
    }
  } catch (error) {
    if (!isMissingError(error)) {
      pushWarning(
        warnings,
        permissionWarnings,
        { browser: 'firefox', browserLabel: 'Firefox', profile: 'profiles.ini' },
        error,
        env.platform
      )
    }
  }

  // macOS Safari History.db
  if (env.platform === 'darwin') {
    addSource({
      browser: 'safari',
      browserLabel: 'Safari',
      profile: 'Default',
      file: path.join(env.home, 'Library', 'Safari', 'History.db'),
      format: 'safari'
    })
  }

  return { sources, warnings, permissionWarnings }
}

/**
 * 将 SQLite 数据库连同 `-wal` 和 `-shm` 一并复制到受控私有临时目录并执行回调，
 * 在 `finally` 中强制彻底清理临时目录，确保不锁活动浏览器数据库且零临时残留。
 */
export function withSnapshotDatabaseCopy<T>(
  sourceFile: string,
  baseTempDir: string,
  maxDatabaseBytes: number,
  reader: (db: DatabaseSync) => T
): T {
  const stat = fs.statSync(sourceFile)
  if (!stat.isFile()) {
    throw new Error('History database path is not a regular file')
  }
  if (stat.size > maxDatabaseBytes) {
    throw new Error(`History database exceeds ${Math.round(maxDatabaseBytes / (1024 * 1024))} MiB limit`)
  }

  fs.mkdirSync(baseTempDir, { recursive: true })
  const snapshotDir = fs.mkdtempSync(path.join(baseTempDir, 'ztools-history-'))
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(snapshotDir, 0o700)
    } catch {
      // 部分受限文件系统可能不支持 chmod，目录本身已由 mkdtemp 以 0700 创建
    }
  }

  const dbFileName = path.basename(sourceFile) || 'history.sqlite'
  const copiedDbPath = path.join(snapshotDir, dbFileName)
  let db: DatabaseSync | null = null

  try {
    fs.copyFileSync(sourceFile, copiedDbPath)
    // 关键一致性保障：同目录存在 -wal 与 -shm 时必须一并复制，否则 WAL 模式下的最新浏览记录会丢失
    for (const suffix of ['-wal', '-shm'] as const) {
      const sidecarSrc = `${sourceFile}${suffix}`
      const sidecarDst = `${copiedDbPath}${suffix}`
      try {
        const sidecarStat = fs.statSync(sidecarSrc)
        if (sidecarStat.isFile() && sidecarStat.size <= maxDatabaseBytes) {
          fs.copyFileSync(sidecarSrc, sidecarDst)
        }
      } catch (error) {
        if (!isMissingError(error)) {
          throw error
        }
      }
    }

    db = new DatabaseSync(copiedDbPath, {
      readOnly: true,
      timeout: 1500,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false
    })
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-2048;')
    return reader(db)
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // 即使关闭异常也必须继续清理临时目录
      }
    }
    fs.rmSync(snapshotDir, { recursive: true, force: true })
  }
}

function normalizeHistoryEntry(
  source: BrowserHistorySource,
  rawId: unknown,
  rawUrl: unknown,
  rawTitle: unknown,
  rawVisitCount: unknown,
  visitedAtMs: number | null
): BrowserHistoryEntry | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 16384) return null
  if (visitedAtMs === null) return null

  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null

  const cleanTitle =
    typeof rawTitle === 'string' ? rawTitle.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 1024) : ''
  const title = cleanTitle || parsed.hostname
  const numericCount = typeof rawVisitCount === 'bigint' ? Number(rawVisitCount) : Number(rawVisitCount)
  const visitCount = Number.isFinite(numericCount) && numericCount >= 0 ? Math.floor(numericCount) : 1
  const sourceHash = createHash('sha256').update(source.file).digest('hex').slice(0, 16)
  const idPart =
    typeof rawId === 'number' || typeof rawId === 'string' || typeof rawId === 'bigint'
      ? String(rawId)
      : createHash('sha1').update(rawUrl).digest('hex').slice(0, 12)

  return {
    id: `${source.browser}:${sourceHash}:${idPart}`,
    title,
    url: rawUrl,
    hostname: parsed.hostname,
    browser: source.browser,
    browserLabel: source.browserLabel,
    profile: source.profile,
    visitedAt: visitedAtMs,
    visitCount
  }
}

function querySourceRows(
  db: DatabaseSync,
  source: BrowserHistorySource,
  cutoffMs: number | null,
  rowLimit: number
): BrowserHistoryEntry[] {
  const entries: BrowserHistoryEntry[] = []

  if (source.format === 'chromium') {
    const cutoffUs = cutoffMs !== null ? (BigInt(cutoffMs) + BigInt(WEBKIT_EPOCH_OFFSET_MS)) * 1000n : 0n
    const stmt = db.prepare(
      `SELECT id, url, title, visit_count, last_visit_time
       FROM urls
       WHERE last_visit_time > ?
       ORDER BY last_visit_time DESC
       LIMIT ?`
    )
    // Chromium WebKit 微秒时间戳（~1.34e16）超过 Number.MAX_SAFE_INTEGER，必须启用 BigInt 防止 ERR_OUT_OF_RANGE
    stmt.setReadBigInts(true)
    const rows = stmt.all(cutoffUs, BigInt(rowLimit))
    for (const row of rows) {
      const rawTime = row.last_visit_time
      const visitedAt =
        typeof rawTime === 'bigint' || typeof rawTime === 'number'
          ? chromiumWebKitUsToUnixMs(rawTime)
          : null
      const entry = normalizeHistoryEntry(source, row.id, row.url, row.title, row.visit_count, visitedAt)
      if (entry) entries.push(entry)
    }
    return entries
  }

  if (source.format === 'firefox') {
    const cutoffUs = cutoffMs !== null ? BigInt(cutoffMs) * 1000n : 0n
    const stmt = db.prepare(
      `SELECT id, url, title, visit_count, last_visit_date
       FROM moz_places
       WHERE last_visit_date > ?
       ORDER BY last_visit_date DESC
       LIMIT ?`
    )
    stmt.setReadBigInts(true)
    const rows = stmt.all(cutoffUs, BigInt(rowLimit))
    for (const row of rows) {
      const rawTime = row.last_visit_date
      const visitedAt =
        typeof rawTime === 'bigint' || typeof rawTime === 'number'
          ? firefoxUsToUnixMs(rawTime)
          : null
      const entry = normalizeHistoryEntry(source, row.id, row.url, row.title, row.visit_count, visitedAt)
      if (entry) entries.push(entry)
    }
    return entries
  }

  // Safari History.db（history_items + history_visits）
  const cutoffSec = cutoffMs !== null ? cutoffMs / 1000 - SAFARI_EPOCH_OFFSET_SEC : 0
  const stmt = db.prepare(
    `SELECT i.id AS id,
            i.url AS url,
            (SELECT v2.title FROM history_visits v2
             WHERE v2.history_item = i.id AND v2.title IS NOT NULL AND v2.title != ''
             ORDER BY v2.visit_time DESC LIMIT 1) AS title,
            i.visit_count AS visit_count,
            MAX(v.visit_time) AS last_visit_time
     FROM history_items i
     INNER JOIN history_visits v ON v.history_item = i.id
     WHERE v.visit_time > ?
     GROUP BY i.id, i.url, i.visit_count
     ORDER BY last_visit_time DESC
     LIMIT ?`
  )
  const rows = stmt.all(cutoffSec, rowLimit)
  for (const row of rows) {
    const visitedAt = safariCoreDataSecToUnixMs(Number(row.last_visit_time))
    const entry = normalizeHistoryEntry(source, row.id, row.url, row.title, row.visit_count, visitedAt)
    if (entry) entries.push(entry)
  }
  return entries
}

function matchesSearchQuery(entry: BrowserHistoryEntry, rawQuery: string): boolean {
  if (!rawQuery) return true
  const tokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const haystack = `${entry.title} ${entry.url} ${entry.hostname} ${entry.browserLabel} ${entry.profile}`.toLowerCase()
  const hostLower = entry.hostname.toLowerCase()

  for (const token of tokens) {
    if (token.startsWith('domain:')) {
      const expected = token.slice('domain:'.length).trim()
      if (!expected) continue
      if (hostLower !== expected && !hostLower.endsWith(`.${expected}`)) return false
      continue
    }
    if (!haystack.includes(token)) return false
  }
  return true
}

function ownerKey(caller: CallerIdentity): string {
  return JSON.stringify([
    caller.webContentsId,
    caller.pluginId,
    caller.pluginInstanceId,
    caller.attributedPlugin?.sessionId
  ])
}

/**
 * 宿主只读浏览器历史记录查询服务（IPC：`browser_history_query` / `browser_history_cancel`）。
 * 严禁写回任何浏览器数据库；每次读取均复制数据库与 `-wal`/`-shm` 至受控私有临时目录并在 `finally` 中彻底删除。
 */
export class BrowserHistoryService {
  readonly #env: BrowserHistoryEnvironment
  readonly #now: () => number
  readonly #maxConcurrentJobs: number
  readonly #maxDatabaseBytes: number
  readonly #perSourceRowLimit: number
  readonly #activeJobs = new Map<string, { operationId: string; controller: AbortController; done: Promise<void> }>()
  #stopped = false

  constructor(options: BrowserHistoryServiceOptions = {}) {
    this.#env = options.environment ?? defaultBrowserHistoryEnvironment()
    this.#now = options.now ?? (() => Date.now())
    this.#maxConcurrentJobs = options.maxConcurrentJobs ?? 2
    this.#maxDatabaseBytes = options.maxDatabaseBytes ?? DEFAULT_MAX_DATABASE_BYTES
    this.#perSourceRowLimit = options.perSourceRowLimit ?? DEFAULT_PER_SOURCE_ROW_LIMIT
  }

  async stop(): Promise<void> {
    this.#stopped = true
    const jobs = [...this.#activeJobs.values()]
    for (const job of jobs) {
      job.controller.abort()
    }
    await Promise.allSettled(jobs.map((job) => job.done))
  }

  cancel(value: unknown, caller: CallerIdentity): { success: true; cancelRequested: boolean } {
    validateBrowserHistoryCancel(value)
    const active = this.#activeJobs.get(ownerKey(caller))
    const matched = active?.operationId === value.operationId
    if (matched) {
      active.controller.abort()
    }
    return { success: true, cancelRequested: matched }
  }

  async query(
    value: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<BrowserHistoryQueryResult> {
    const req = validateBrowserHistoryQuery(value)
    if (this.#stopped) {
      throw new ZToolsError(errorCodes.appStopping, 'Browser history service has stopped')
    }
    if (signal.aborted) {
      throw new ZToolsError(errorCodes.cancelled, 'Browser history query was cancelled')
    }

    const key = ownerKey(caller)
    if (this.#activeJobs.has(key) || this.#activeJobs.size >= this.#maxConcurrentJobs) {
      throw new ZToolsError(
        errorCodes.pluginBusy,
        'A browser history query is already in progress; please retry shortly'
      )
    }

    const controller = new AbortController()
    const combinedSignal = AbortSignal.any([signal, controller.signal])
    let finishJob!: () => void
    const done = new Promise<void>((resolve) => {
      finishJob = resolve
    })
    this.#activeJobs.set(key, { operationId: req.operationId, controller, done })

    try {
      return await this.#runQuery(req, combinedSignal)
    } catch (error) {
      if (error instanceof ZToolsError) throw error
      if (combinedSignal.aborted) {
        throw new ZToolsError(errorCodes.cancelled, 'Browser history query was cancelled')
      }
      throw new ZToolsError(
        errorCodes.nativeHostError,
        (error instanceof Error ? error.message : String(error)).slice(0, 1000)
      )
    } finally {
      this.#activeJobs.delete(key)
      finishJob()
    }
  }

  async #runQuery(
    req: NormalizedBrowserHistoryQuery,
    signal: AbortSignal
  ): Promise<BrowserHistoryQueryResult> {
    const checkAborted = (): void => {
      if (this.#stopped) {
        throw new ZToolsError(errorCodes.appStopping, 'Browser history service has stopped')
      }
      if (signal.aborted) {
        throw new ZToolsError(errorCodes.cancelled, 'Browser history query was cancelled')
      }
    }

    checkAborted()
    const discovered = discoverHistorySources(this.#env)
    const warnings = [...discovered.warnings]
    const permissionWarnings = [...discovered.permissionWarnings]
    const detectedSet = new Set<HistoryBrowser>(discovered.sources.map((s) => s.browser))

    const targetSources =
      req.browser === 'all'
        ? discovered.sources
        : discovered.sources.filter((source) => source.browser === req.browser)

    const nowMs = this.#now()
    const cutoffMs = resolveTimeRangeCutoffMs(req.timeRange, nowMs)
    const baseTempDir = this.#env.tempDir ?? os.tmpdir()
    const collected: BrowserHistoryEntry[] = []
    let sourcesRead = 0

    for (const source of targetSources) {
      checkAborted()
      try {
        const rows = withSnapshotDatabaseCopy(
          source.file,
          baseTempDir,
          this.#maxDatabaseBytes,
          (db) => querySourceRows(db, source, cutoffMs, this.#perSourceRowLimit)
        )
        sourcesRead += 1
        for (const item of rows) {
          if (cutoffMs !== null && item.visitedAt < cutoffMs) continue
          if (matchesSearchQuery(item, req.query)) {
            collected.push(item)
          }
        }
      } catch (error) {
        pushWarning(warnings, permissionWarnings, source, error, this.#env.platform)
      }
      // 让出事件循环以响应中途取消信号
      await Promise.resolve()
    }

    checkAborted()
    collected.sort((a, b) => b.visitedAt - a.visitedAt || b.visitCount - a.visitCount)
    const limit = Math.min(MAX_HISTORY_LIMIT, req.limit)

    return {
      success: true,
      items: collected.slice(0, limit),
      totalMatched: collected.length,
      sourcesRead,
      browsersDetected: [...detectedSet],
      warnings,
      permissionWarnings
    }
  }
}
