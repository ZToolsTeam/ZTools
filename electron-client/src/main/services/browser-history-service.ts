import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  MAX_HISTORY_LIMIT,
  validateBrowserHistoryCancel,
  validateBrowserHistoryMutate,
  validateBrowserHistoryQuery,
  type BrowserHistoryEntry,
  type BrowserHistoryMutateRequest,
  type BrowserHistoryMutateResult,
  type BrowserHistoryPermissionWarning,
  type BrowserHistoryQueryResult,
  type BrowserHistoryWarningCode,
  type HistoryBrowser,
  type HistoryTimeRange,
  type NormalizedBrowserHistoryQuery
} from '../../contracts/browser-history.js'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { t } from '../i18n/index.js'
import {
  assertBrowserNotRunning,
  isSqliteLockError,
  withWritableSqliteTransaction,
  type BrowserProcessChecker
} from './browser-process-guard.js'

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
  readonly processChecker?: BrowserProcessChecker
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
          ['arc', 'Arc', path.join(macSupport, 'Arc', 'User Data')],
          ['chrome', 'Vivaldi', path.join(macSupport, 'Vivaldi')],
          ['chrome', 'Opera', path.join(macSupport, 'com.operasoftware.Opera')],
          ['chrome', 'Opera GX', path.join(macSupport, 'com.operasoftware.OperaGX')],
          ['chrome', 'QQ Browser', path.join(macSupport, 'QQBrowser')],
          ['chrome', '360 Extreme', path.join(macSupport, '360Chrome')]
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
          ],
          ['chrome', 'Vivaldi', path.join(env.localAppData, 'Vivaldi', 'User Data')],
          ['chrome', 'Opera', path.join(env.appData, 'Opera Software', 'Opera Stable')],
          ['chrome', 'Opera GX', path.join(env.appData, 'Opera Software', 'Opera GX Stable')],
          ['chrome', 'QQ Browser', path.join(env.localAppData, 'Tencent', 'QQBrowser', 'User Data')],
          ['chrome', 'QQ Browser', path.join(env.localAppData, 'Tencent', 'QQBrowser')],
          ['chrome', '360 Extreme', path.join(env.localAppData, '360ChromeX', 'Chrome', 'User Data')],
          ['chrome', '360 Extreme', path.join(env.localAppData, '360Chrome', 'Chrome', 'User Data')],
          ['chrome', '360 Secure', path.join(env.appData, '360se6', 'User Data')]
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

function historySourceHash(file: string): string {
  return createHash('sha256').update(file).digest('hex').slice(0, 16)
}

function createHistorySourceNotFoundError(browser: string): ZToolsError {
  return new ZToolsError(
    errorCodes.fileNotFound,
    t('browserHistory.error.sourceNotFound', { browser }),
    {
      hostCode: 'HISTORY_SOURCE_NOT_FOUND',
      i18nKey: 'browserHistory.error.sourceNotFound',
      i18nParams: { browser },
      public: { hostCode: 'HISTORY_SOURCE_NOT_FOUND', browser }
    }
  )
}

function createHistoryNotFoundError(): ZToolsError {
  return new ZToolsError(
    errorCodes.databaseKeyNotFound,
    t('browserHistory.error.notFound'),
    {
      hostCode: 'HISTORY_NOT_FOUND',
      i18nKey: 'browserHistory.error.notFound',
      public: { hostCode: 'HISTORY_NOT_FOUND' }
    }
  )
}

function createHistoryConflictError(): ZToolsError {
  return new ZToolsError(
    errorCodes.fileError,
    t('browserHistory.error.conflict'),
    {
      hostCode: 'HISTORY_CONFLICT',
      i18nKey: 'browserHistory.error.conflict',
      public: { hostCode: 'HISTORY_CONFLICT' }
    }
  )
}

function createHistoryUrlConflictError(): ZToolsError {
  return new ZToolsError(
    errorCodes.fileAlreadyExists,
    t('browserHistory.error.urlConflict'),
    {
      hostCode: 'HISTORY_URL_CONFLICT',
      i18nKey: 'browserHistory.error.urlConflict',
      public: { hostCode: 'HISTORY_URL_CONFLICT' }
    }
  )
}

function getSqliteTables(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  const tables = new Set<string>()
  for (const row of rows) {
    if (typeof row.name === 'string') tables.add(row.name)
  }
  return tables
}

function getSqliteTableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare('SELECT name FROM pragma_table_info(?)').all(table)
  const cols = new Set<string>()
  for (const row of rows) {
    if (typeof row.name === 'string') cols.add(row.name)
  }
  return cols
}

function parseHostnameLower(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl) return null
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.hostname.toLowerCase()
  } catch {
    return null
  }
}

function computeFirefoxRevHost(rawUrl: string): string {
  const host = new URL(rawUrl).hostname.toLowerCase()
  return `${host.split('').reverse().join('')}.`
}

function generateFirefoxGuid(): string {
  return randomBytes(9).toString('base64url')
}

function parseHistoryRowId(rawId: string): {
  browser: string
  sourceHash: string
  rowId: number
} | null {
  const firstColon = rawId.indexOf(':')
  const secondColon = firstColon > 0 ? rawId.indexOf(':', firstColon + 1) : -1
  if (firstColon <= 0 || secondColon <= firstColon + 1 || secondColon >= rawId.length - 1) {
    return null
  }
  const browser = rawId.slice(0, firstColon)
  const sourceHash = rawId.slice(firstColon + 1, secondColon)
  const rowIdText = rawId.slice(secondColon + 1)
  if (!/^\d+$/.test(rowIdText)) return null
  const rowId = Number(rowIdText)
  if (!Number.isSafeInteger(rowId) || rowId <= 0) return null
  return { browser, sourceHash, rowId }
}

function deleteChromiumUrlRow(
  db: DatabaseSync,
  tables: Set<string>,
  colsCache: Map<string, Set<string>>,
  urlId: number
): void {
  const colsOf = (table: string): Set<string> => {
    let cols = colsCache.get(table)
    if (!cols) {
      cols = tables.has(table) ? getSqliteTableColumns(db, table) : new Set<string>()
      colsCache.set(table, cols)
    }
    return cols
  }

  const hasVisits = tables.has('visits') && colsOf('visits').has('url') && colsOf('visits').has('id')
  if (hasVisits) {
    if (tables.has('visit_source') && colsOf('visit_source').has('id')) {
      db.prepare('DELETE FROM visit_source WHERE id IN (SELECT id FROM visits WHERE url = ?)').run(urlId)
    }
    if (tables.has('content_annotations') && colsOf('content_annotations').has('visit_id')) {
      db.prepare('DELETE FROM content_annotations WHERE visit_id IN (SELECT id FROM visits WHERE url = ?)').run(urlId)
    }
    if (tables.has('context_annotations') && colsOf('context_annotations').has('visit_id')) {
      db.prepare('DELETE FROM context_annotations WHERE visit_id IN (SELECT id FROM visits WHERE url = ?)').run(urlId)
    }
    db.prepare('DELETE FROM visits WHERE url = ?').run(urlId)
  }

  if (tables.has('keyword_search_terms') && colsOf('keyword_search_terms').has('url_id')) {
    db.prepare('DELETE FROM keyword_search_terms WHERE url_id = ?').run(urlId)
  }

  if (tables.has('segments') && colsOf('segments').has('url_id')) {
    if (
      tables.has('segment_usage') &&
      colsOf('segment_usage').has('segment_id') &&
      colsOf('segments').has('id')
    ) {
      db.prepare('DELETE FROM segment_usage WHERE segment_id IN (SELECT id FROM segments WHERE url_id = ?)').run(urlId)
    }
    db.prepare('DELETE FROM segments WHERE url_id = ?').run(urlId)
  }

  db.prepare('DELETE FROM urls WHERE id = ?').run(urlId)
}

function isFirefoxPlaceReferencedByBookmark(
  db: DatabaseSync,
  tables: Set<string>,
  foreignCount: number,
  placeId: number
): boolean {
  if (foreignCount > 0) return true
  if (tables.has('moz_bookmarks')) {
    const bmCols = getSqliteTableColumns(db, 'moz_bookmarks')
    if (bmCols.has('fk')) {
      const ref = db.prepare('SELECT 1 AS hit FROM moz_bookmarks WHERE fk = ? LIMIT 1').get(placeId) as
        | { hit?: unknown }
        | undefined
      if (ref) return true
    }
  }
  return false
}

function clearFirefoxPlaceHistoryStats(
  db: DatabaseSync,
  placesCols: Set<string>,
  placeId: number
): void {
  const updates: string[] = []
  if (placesCols.has('visit_count')) updates.push('visit_count = 0')
  if (placesCols.has('last_visit_date')) updates.push('last_visit_date = NULL')
  if (updates.length > 0) {
    db.prepare(`UPDATE moz_places SET ${updates.join(', ')} WHERE id = ?`).run(placeId)
  }
}

function insertFirefoxHistoryPlace(
  db: DatabaseSync,
  placesCols: Set<string>,
  url: string,
  title: string,
  visitCount: number,
  lastVisitDate: bigint | number | null
): number {
  const cols: string[] = ['url']
  const vals: Array<string | number | bigint | null> = [url]
  const optionalPairs: Array<[string, string | number | bigint | null]> = [
    ['title', title],
    ['rev_host', computeFirefoxRevHost(url)],
    ['visit_count', visitCount],
    ['last_visit_date', lastVisitDate],
    ['hidden', 0],
    ['typed', 0],
    ['frecency', -1],
    ['guid', generateFirefoxGuid()],
    ['foreign_count', 0],
    ['url_hash', 0]
  ]
  for (const [col, val] of optionalPairs) {
    if (placesCols.has(col)) {
      cols.push(col)
      vals.push(val)
    }
  }
  const placeholders = cols.map(() => '?').join(', ')
  const info = db
    .prepare(`INSERT INTO moz_places (${cols.join(', ')}) VALUES (${placeholders})`)
    .run(...vals)
  return Number(info.lastInsertRowid)
}

function mutateSingleHistorySource(
  source: BrowserHistorySource,
  req: BrowserHistoryMutateRequest,
  rowId: number,
  baseTempDir: string
): number {
  return withWritableSqliteTransaction(
    source.file,
    source.browserLabel,
    (db) => {
      const tables = getSqliteTables(db)

      if (source.format === 'chromium') {
        const existing = db.prepare('SELECT id, url FROM urls WHERE id = ?').get(rowId) as
          | { id?: unknown; url?: unknown }
          | undefined
        if (!existing) throw createHistoryNotFoundError()
        const currentUrl = typeof existing.url === 'string' ? existing.url : ''
        if (currentUrl !== req.expectedUrl) throw createHistoryConflictError()

        if (req.action === 'delete') {
          deleteChromiumUrlRow(db, tables, new Map(), rowId)
          return 1
        }

        if (req.url! !== currentUrl) {
          const dup = db
            .prepare('SELECT id FROM urls WHERE url = ? AND id != ? LIMIT 1')
            .get(req.url!, rowId) as { id?: unknown } | undefined
          if (dup) throw createHistoryUrlConflictError()
        }
        db.prepare('UPDATE urls SET title = ?, url = ? WHERE id = ?').run(req.title!, req.url!, rowId)
        return 1
      }

      if (source.format === 'firefox') {
        const placesCols = getSqliteTableColumns(db, 'moz_places')
        const selectExtras = [
          placesCols.has('foreign_count') ? 'foreign_count' : '0 AS foreign_count',
          placesCols.has('visit_count') ? 'visit_count' : '0 AS visit_count',
          placesCols.has('last_visit_date') ? 'last_visit_date' : 'NULL AS last_visit_date'
        ]
        const stmt = db.prepare(
          `SELECT id, url, ${selectExtras.join(', ')} FROM moz_places WHERE id = ?`
        )
        stmt.setReadBigInts(true)
        const existing = stmt.get(BigInt(rowId)) as
          | {
              id?: unknown
              url?: unknown
              foreign_count?: unknown
              visit_count?: unknown
              last_visit_date?: unknown
            }
          | undefined
        if (!existing) throw createHistoryNotFoundError()
        const currentUrl = typeof existing.url === 'string' ? existing.url : ''
        if (currentUrl !== req.expectedUrl) throw createHistoryConflictError()

        const foreignCount = Number(existing.foreign_count ?? 0)
        const referencedByBookmark = isFirefoxPlaceReferencedByBookmark(db, tables, foreignCount, rowId)
        const hasHistoryVisits = tables.has('moz_historyvisits')

        if (req.action === 'delete') {
          if (hasHistoryVisits) {
            db.prepare('DELETE FROM moz_historyvisits WHERE place_id = ?').run(rowId)
          }
          clearFirefoxPlaceHistoryStats(db, placesCols, rowId)
          // 绝对保护被书签引用的 moz_places 记录：仅在 foreign_count === 0 且无书签引用时才物理删除
          if (!referencedByBookmark) {
            db.prepare('DELETE FROM moz_places WHERE id = ?').run(rowId)
          }
          return 1
        }

        // update
        if (req.url! === currentUrl) {
          if (placesCols.has('title')) {
            db.prepare('UPDATE moz_places SET title = ? WHERE id = ?').run(req.title!, rowId)
          }
          return 1
        }

        if (referencedByBookmark) {
          // 该 moz_places 同时被书签引用：绝不修改原行 URL，将访问记录迁往新/已有目标 URL 行
          const oldVisitCount = Number(existing.visit_count ?? 0)
          const oldLastVisitDate =
            typeof existing.last_visit_date === 'bigint' || typeof existing.last_visit_date === 'number'
              ? existing.last_visit_date
              : null

          const targetStmt = db.prepare(
            `SELECT id, ${placesCols.has('visit_count') ? 'visit_count' : '0 AS visit_count'}, ${
              placesCols.has('last_visit_date') ? 'last_visit_date' : 'NULL AS last_visit_date'
            } FROM moz_places WHERE url = ? LIMIT 1`
          )
          targetStmt.setReadBigInts(true)
          const targetRow = targetStmt.get(req.url!) as
            | { id?: unknown; visit_count?: unknown; last_visit_date?: unknown }
            | undefined

          let targetId: number
          if (targetRow && (typeof targetRow.id === 'bigint' || typeof targetRow.id === 'number')) {
            targetId = Number(targetRow.id)
            const updates: string[] = []
            const params: Array<string | number | bigint | null> = []
            if (placesCols.has('title')) {
              updates.push('title = ?')
              params.push(req.title!)
            }
            if (placesCols.has('visit_count')) {
              updates.push('visit_count = COALESCE(visit_count, 0) + ?')
              params.push(oldVisitCount)
            }
            if (placesCols.has('last_visit_date') && oldLastVisitDate !== null) {
              const prevTargetDate =
                typeof targetRow.last_visit_date === 'bigint' ||
                typeof targetRow.last_visit_date === 'number'
                  ? BigInt(targetRow.last_visit_date)
                  : 0n
              const oldDateBig = BigInt(oldLastVisitDate)
              const nextDate = oldDateBig > prevTargetDate ? oldDateBig : prevTargetDate
              updates.push('last_visit_date = ?')
              params.push(nextDate)
            }
            if (updates.length > 0) {
              params.push(targetId)
              db.prepare(`UPDATE moz_places SET ${updates.join(', ')} WHERE id = ?`).run(...params)
            }
          } else {
            targetId = insertFirefoxHistoryPlace(
              db,
              placesCols,
              req.url!,
              req.title!,
              oldVisitCount,
              oldLastVisitDate
            )
          }

          if (hasHistoryVisits) {
            db.prepare('UPDATE moz_historyvisits SET place_id = ? WHERE place_id = ?').run(
              targetId,
              rowId
            )
          }
          clearFirefoxPlaceHistoryStats(db, placesCols, rowId)
          return 1
        }

        // 未被书签引用：校验无重复 URL 冲突后原地更新
        const dup = db
          .prepare('SELECT id FROM moz_places WHERE url = ? AND id != ? LIMIT 1')
          .get(req.url!, rowId) as { id?: unknown } | undefined
        if (dup) throw createHistoryUrlConflictError()

        const updates: string[] = ['url = ?']
        const params: Array<string | number | bigint | null> = [req.url!]
        if (placesCols.has('title')) {
          updates.push('title = ?')
          params.push(req.title!)
        }
        if (placesCols.has('rev_host')) {
          updates.push('rev_host = ?')
          params.push(computeFirefoxRevHost(req.url!))
        }
        params.push(rowId)
        db.prepare(`UPDATE moz_places SET ${updates.join(', ')} WHERE id = ?`).run(...params)
        return 1
      }

      // Safari History.db
      const existing = db.prepare('SELECT id, url FROM history_items WHERE id = ?').get(rowId) as
        | { id?: unknown; url?: unknown }
        | undefined
      if (!existing) throw createHistoryNotFoundError()
      const currentUrl = typeof existing.url === 'string' ? existing.url : ''
      if (currentUrl !== req.expectedUrl) throw createHistoryConflictError()

      if (req.action === 'delete') {
        db.prepare('DELETE FROM history_visits WHERE history_item = ?').run(rowId)
        db.prepare('DELETE FROM history_items WHERE id = ?').run(rowId)
        return 1
      }

      if (req.url! !== currentUrl) {
        const dup = db
          .prepare('SELECT id FROM history_items WHERE url = ? AND id != ? LIMIT 1')
          .get(req.url!, rowId) as { id?: unknown } | undefined
        if (dup) throw createHistoryUrlConflictError()
      }
      db.prepare('UPDATE history_items SET url = ? WHERE id = ?').run(req.url!, rowId)
      db.prepare('UPDATE history_visits SET title = ? WHERE history_item = ?').run(req.title!, rowId)
      return 1
    },
    baseTempDir
  )
}

function deleteHistoryByDomainInSource(
  source: BrowserHistorySource,
  hostname: string,
  baseTempDir: string
): number {
  return withWritableSqliteTransaction(
    source.file,
    source.browserLabel,
    (db) => {
      const tables = getSqliteTables(db)

      if (source.format === 'chromium') {
        const rows = db.prepare('SELECT id, url FROM urls').all()
        const matchedIds: number[] = []
        for (const row of rows) {
          if (parseHostnameLower(row.url) === hostname) {
            const numericId = Number(row.id)
            if (Number.isSafeInteger(numericId)) matchedIds.push(numericId)
          }
        }
        const colsCache = new Map<string, Set<string>>()
        for (const id of matchedIds) {
          deleteChromiumUrlRow(db, tables, colsCache, id)
        }
        return matchedIds.length
      }

      if (source.format === 'firefox') {
        const placesCols = getSqliteTableColumns(db, 'moz_places')
        const hasHistoryVisits = tables.has('moz_historyvisits')
        const selectExtras = [
          placesCols.has('foreign_count') ? 'foreign_count' : '0 AS foreign_count',
          placesCols.has('visit_count') ? 'visit_count' : '0 AS visit_count',
          placesCols.has('last_visit_date') ? 'last_visit_date' : 'NULL AS last_visit_date'
        ]
        const stmt = db.prepare(`SELECT id, url, ${selectExtras.join(', ')} FROM moz_places`)
        stmt.setReadBigInts(true)
        const rows = stmt.all()
        let affected = 0

        for (const row of rows) {
          if (parseHostnameLower(row.url) !== hostname) continue
          const placeId = Number(row.id)
          if (!Number.isSafeInteger(placeId)) continue
          const foreignCount = Number(row.foreign_count ?? 0)
          const referencedByBookmark = isFirefoxPlaceReferencedByBookmark(
            db,
            tables,
            foreignCount,
            placeId
          )
          const visitCount = Number(row.visit_count ?? 0)
          const hasLastVisit = row.last_visit_date !== null && row.last_visit_date !== undefined

          let deletedVisits = 0
          if (hasHistoryVisits) {
            const delInfo = db.prepare('DELETE FROM moz_historyvisits WHERE place_id = ?').run(placeId)
            deletedVisits = Number(delInfo.changes ?? 0)
          }

          if (referencedByBookmark) {
            if (visitCount > 0 || hasLastVisit || deletedVisits > 0) {
              clearFirefoxPlaceHistoryStats(db, placesCols, placeId)
              affected += 1
            }
          } else {
            clearFirefoxPlaceHistoryStats(db, placesCols, placeId)
            db.prepare('DELETE FROM moz_places WHERE id = ?').run(placeId)
            affected += 1
          }
        }
        return affected
      }

      // Safari History.db
      const rows = db.prepare('SELECT id, url FROM history_items').all()
      const matchedIds: number[] = []
      for (const row of rows) {
        if (parseHostnameLower(row.url) === hostname) {
          const numericId = Number(row.id)
          if (Number.isSafeInteger(numericId)) matchedIds.push(numericId)
        }
      }
      const delVisits = db.prepare('DELETE FROM history_visits WHERE history_item = ?')
      const delItems = db.prepare('DELETE FROM history_items WHERE id = ?')
      for (const id of matchedIds) {
        delVisits.run(id)
        delItems.run(id)
      }
      return matchedIds.length
    },
    baseTempDir
  )
}

/**
 * 宿主浏览器历史记录查询与受控写回服务（IPC：`browser_history_query` / `browser_history_cancel` / `browser_history_mutate`）。
 * 查询时复制数据库与 `-wal`/`-shm` 至受控私有临时目录并在 `finally` 中彻底删除；
 * 写回前严格校验目标浏览器未运行并经写前备份 + SQLite 写事务保护。
 */
export class BrowserHistoryService {
  readonly #env: BrowserHistoryEnvironment
  readonly #now: () => number
  readonly #maxConcurrentJobs: number
  readonly #maxDatabaseBytes: number
  readonly #perSourceRowLimit: number
  readonly #processChecker: BrowserProcessChecker | undefined
  readonly #activeJobs = new Map<string, { operationId: string; controller: AbortController; done: Promise<void> }>()
  readonly #mutatingOwners = new Set<string>()
  readonly #activeMutations = new Set<Promise<unknown>>()
  #stopped = false

  constructor(options: BrowserHistoryServiceOptions = {}) {
    this.#env = options.environment ?? defaultBrowserHistoryEnvironment()
    this.#now = options.now ?? (() => Date.now())
    this.#maxConcurrentJobs = options.maxConcurrentJobs ?? 2
    this.#maxDatabaseBytes = options.maxDatabaseBytes ?? DEFAULT_MAX_DATABASE_BYTES
    this.#perSourceRowLimit = options.perSourceRowLimit ?? DEFAULT_PER_SOURCE_ROW_LIMIT
    this.#processChecker = options.processChecker
  }

  async stop(): Promise<void> {
    this.#stopped = true
    const jobs = [...this.#activeJobs.values()]
    for (const job of jobs) {
      job.controller.abort()
    }
    await Promise.allSettled([...jobs.map((job) => job.done), ...this.#activeMutations])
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

  /** 受控修改/删除真实浏览器历史记录（带单调用方互斥写锁、浏览器进程护栏与书签引用保护） */
  async mutate(
    value: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<BrowserHistoryMutateResult> {
    const req = validateBrowserHistoryMutate(value)
    if (this.#stopped) {
      throw new ZToolsError(errorCodes.appStopping, 'Browser history service has stopped')
    }
    if (signal.aborted) {
      throw new ZToolsError(errorCodes.cancelled, 'Browser history mutation was cancelled')
    }

    const key = ownerKey(caller)
    if (this.#mutatingOwners.has(key)) {
      throw new ZToolsError(
        errorCodes.pluginBusy,
        'A browser history mutation is already in progress; please retry shortly'
      )
    }

    this.#mutatingOwners.add(key)
    const runPromise = (async (): Promise<BrowserHistoryMutateResult> => {
      try {
        await Promise.resolve()
        if (this.#stopped) {
          throw new ZToolsError(errorCodes.appStopping, 'Browser history service has stopped')
        }
        if (signal.aborted) {
          throw new ZToolsError(errorCodes.cancelled, 'Browser history mutation was cancelled')
        }
        return this.#runMutate(req)
      } catch (error) {
        if (error instanceof ZToolsError) throw error
        const errCode = (error as NodeJS.ErrnoException | undefined)?.code
        if (errCode === 'EACCES' || errCode === 'EPERM') {
          throw new ZToolsError(
            errorCodes.permissionDenied,
            'Permission denied while updating browser history database'
          )
        }
        if (isSqliteLockError(error)) {
          const browser = req.browser ?? 'Browser'
          throw new ZToolsError(
            errorCodes.databaseLocked,
            t('browserData.error.dbLocked', { browser }),
            {
              hostCode: 'BROWSER_DB_LOCKED',
              i18nKey: 'browserData.error.dbLocked',
              i18nParams: { browser },
              public: { hostCode: 'BROWSER_DB_LOCKED', browser }
            }
          )
        }
        throw new ZToolsError(
          errorCodes.nativeHostError,
          (error instanceof Error ? error.message : String(error)).slice(0, 1000)
        )
      } finally {
        this.#mutatingOwners.delete(key)
      }
    })()

    this.#activeMutations.add(runPromise)
    try {
      return await runPromise
    } finally {
      this.#activeMutations.delete(runPromise)
    }
  }

  #runMutate(req: BrowserHistoryMutateRequest): BrowserHistoryMutateResult {
    const discovered = discoverHistorySources(this.#env)
    const baseTempDir = this.#env.tempDir ?? os.tmpdir()

    if (req.action === 'deleteByDomain') {
      const targetBrowser = req.browser!
      const matchedSources = discovered.sources.filter(
        (source) =>
          source.browser === targetBrowser &&
          (req.profile === undefined || source.profile === req.profile)
      )
      if (matchedSources.length === 0) {
        throw createHistorySourceNotFoundError(targetBrowser)
      }

      assertBrowserNotRunning(
        matchedSources[0]!.browser,
        matchedSources[0]!.browserLabel,
        this.#env.platform,
        this.#processChecker
      )

      let totalAffected = 0
      for (const source of matchedSources) {
        totalAffected += deleteHistoryByDomainInSource(source, req.hostname!, baseTempDir)
      }
      return {
        success: true,
        action: 'deleteByDomain',
        affectedCount: totalAffected,
        affectedBrowser: targetBrowser,
        affectedProfile: req.profile ?? (matchedSources.length === 1 ? matchedSources[0]!.profile : 'all')
      }
    }

    const parsed = parseHistoryRowId(req.id!)
    if (!parsed) {
      throw createHistoryNotFoundError()
    }
    const targetSource = discovered.sources.find(
      (source) =>
        source.browser === parsed.browser && historySourceHash(source.file) === parsed.sourceHash
    )
    if (!targetSource) {
      throw createHistorySourceNotFoundError(parsed.browser)
    }

    assertBrowserNotRunning(
      targetSource.browser,
      targetSource.browserLabel,
      this.#env.platform,
      this.#processChecker
    )

    const affectedCount = mutateSingleHistorySource(targetSource, req, parsed.rowId, baseTempDir)
    return {
      success: true,
      action: req.action,
      affectedCount,
      affectedBrowser: targetSource.browser,
      affectedProfile: targetSource.profile
    }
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

    const allowedBrowsers = req.browsers && req.browsers.length > 0 ? new Set(req.browsers) : null
    const targetSources = discovered.sources.filter((source) => {
      if (allowedBrowsers && !allowedBrowsers.has(source.browser)) return false
      if (req.browser !== 'all' && source.browser !== req.browser) return false
      return true
    })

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
    const totalMatched = collected.length

    let items: BrowserHistoryEntry[]
    if (req.perBrowserLimit !== undefined) {
      const counts = new Map<HistoryBrowser, number>()
      const grouped: BrowserHistoryEntry[] = []
      for (const item of collected) {
        const current = counts.get(item.browser) ?? 0
        if (current < req.perBrowserLimit) {
          counts.set(item.browser, current + 1)
          grouped.push(item)
        }
      }
      grouped.sort((a, b) => b.visitedAt - a.visitedAt || b.visitCount - a.visitCount)
      items = grouped
    } else {
      const limit = Math.min(MAX_HISTORY_LIMIT, req.limit)
      items = collected.slice(0, limit)
    }

    return {
      success: true,
      items,
      totalMatched,
      sourcesRead,
      browsersDetected: [...detectedSet],
      warnings,
      permissionWarnings
    }
  }
}
