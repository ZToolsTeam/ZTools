import { randomUUID } from 'node:crypto'
import { errorCodes, ZToolsError } from './errors.js'

/** 支持自动发现与只读查询历史记录的浏览器标识 */
export const HISTORY_BROWSERS = ['chrome', 'edge', 'brave', 'arc', 'firefox', 'safari'] as const
export type HistoryBrowser = (typeof HISTORY_BROWSERS)[number]

/** 支持的时间范围过滤预设 */
export const HISTORY_TIME_RANGES = ['24h', '7d', '30d', 'all'] as const
export type HistoryTimeRange = (typeof HISTORY_TIME_RANGES)[number]

/** 单次历史记录查询允许返回的最大条目数 */
export const MAX_HISTORY_LIMIT = 500
/** 卡片模式下每个浏览器单独返回的最大条目数 */
export const MAX_HISTORY_PER_BROWSER_LIMIT = 100
/** 默认单次返回条目数 */
export const DEFAULT_HISTORY_LIMIT = 200
/** 关键词查询最大长度 */
export const MAX_HISTORY_QUERY_LENGTH = 512

export interface BrowserHistoryQueryRequest {
  readonly operationId?: string
  readonly query?: string
  readonly browser?: HistoryBrowser | 'all'
  /** 可选：限定仅扫描指定的一组已启用浏览器 */
  readonly browsers?: readonly HistoryBrowser[]
  readonly timeRange?: HistoryTimeRange
  readonly limit?: number
  /** 可选：多浏览器卡片视图下按每个浏览器独立截取最新 N 条 */
  readonly perBrowserLimit?: number
}

export interface NormalizedBrowserHistoryQuery {
  readonly operationId: string
  readonly query: string
  readonly browser: HistoryBrowser | 'all'
  readonly browsers?: readonly HistoryBrowser[]
  readonly timeRange: HistoryTimeRange
  readonly limit: number
  readonly perBrowserLimit?: number
}

export type HistoryMutateAction = 'update' | 'delete' | 'deleteByDomain'

export interface BrowserHistoryMutateRequest {
  readonly action: HistoryMutateAction
  readonly id?: string
  readonly expectedUrl?: string
  readonly title?: string
  readonly url?: string
  readonly browser?: HistoryBrowser
  readonly profile?: string
  readonly hostname?: string
}

export interface BrowserHistoryMutateResult {
  readonly success: true
  readonly action: HistoryMutateAction
  readonly affectedCount: number
  readonly affectedBrowser: HistoryBrowser
  readonly affectedProfile: string
}

export interface BrowserHistoryCancelRequest {
  readonly operationId: string
}

export interface BrowserHistoryEntry {
  readonly id: string
  readonly title: string
  readonly url: string
  readonly hostname: string
  readonly browser: HistoryBrowser
  readonly browserLabel: string
  readonly profile: string
  /** Unix 毫秒时间戳（UTC） */
  readonly visitedAt: number
  readonly visitCount: number
}

export type BrowserHistoryWarningCode =
  | 'FULL_DISK_ACCESS_REQUIRED'
  | 'PERMISSION_DENIED'
  | 'DATABASE_CORRUPT'
  | 'DATABASE_BUSY'
  | 'READ_ERROR'

export interface BrowserHistoryPermissionWarning {
  readonly browser: HistoryBrowser
  readonly browserLabel: string
  readonly profile: string
  readonly code: BrowserHistoryWarningCode
  readonly message: string
  readonly guidance?: string
}

export interface BrowserHistoryQueryResult {
  readonly success: true
  readonly items: readonly BrowserHistoryEntry[]
  readonly totalMatched: number
  readonly sourcesRead: number
  readonly browsersDetected: readonly HistoryBrowser[]
  readonly warnings: readonly string[]
  readonly permissionWarnings: readonly BrowserHistoryPermissionWarning[]
}

const ALLOWED_QUERY_KEYS = new Set(['operationId', 'query', 'browser', 'browsers', 'timeRange', 'limit', 'perBrowserLimit'])
const ALLOWED_MUTATE_KEYS = new Set(['action', 'id', 'expectedUrl', 'title', 'url', 'browser', 'profile', 'hostname'])
const OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/
const HISTORY_ID_PATTERN = /^[a-z0-9]+:[a-f0-9]{16,64}:[^\u0000-\u001f\u007f]{1,128}$/
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype
  )
}

function validateHistoryHttpUrl(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string') {
    throw new ZToolsError(errorCodes.invalidRequest, `Invalid ${fieldName} for browser history mutation`)
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 16384 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new ZToolsError(errorCodes.invalidRequest, `Invalid ${fieldName} for browser history mutation`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ZToolsError(errorCodes.invalidRequest, `Invalid URL in ${fieldName}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ZToolsError(errorCodes.invalidRequest, `Only http/https URLs are allowed in ${fieldName}`)
  }
  return trimmed
}

/**
 * 校验并规范化 `browser_history_query` 请求参数。
 * 注意：允许省略全部可选字段，但传入非法类型、越界 limit（如 0 或 >500）或未知字段时直接 Fail-Fast。
 */
export function validateBrowserHistoryQuery(value: unknown): NormalizedBrowserHistoryQuery {
  const input = value === undefined ? {} : value
  if (!isPlainRecord(input)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid browser history query parameters')
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      throw new ZToolsError(errorCodes.invalidRequest, `Unknown browser history query field: ${key}`)
    }
  }

  let operationId = ''
  if (input.operationId !== undefined) {
    if (typeof input.operationId !== 'string' || !OPERATION_ID_PATTERN.test(input.operationId)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid operationId for browser history query')
    }
    operationId = input.operationId
  } else {
    operationId = `hist_${randomUUID().replace(/-/g, '')}`
  }

  let query = ''
  if (input.query !== undefined) {
    if (
      typeof input.query !== 'string' ||
      input.query.length > MAX_HISTORY_QUERY_LENGTH ||
      CONTROL_CHAR_PATTERN.test(input.query)
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid query string for browser history')
    }
    query = input.query.trim()
  }

  let browser: HistoryBrowser | 'all' = 'all'
  if (input.browser !== undefined) {
    if (
      typeof input.browser !== 'string' ||
      (input.browser !== 'all' && !HISTORY_BROWSERS.includes(input.browser as HistoryBrowser))
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid browser filter for browser history')
    }
    browser = input.browser as HistoryBrowser | 'all'
  }

  let browsers: HistoryBrowser[] | undefined
  if (input.browsers !== undefined) {
    if (!Array.isArray(input.browsers) || input.browsers.length === 0 || input.browsers.length > HISTORY_BROWSERS.length) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid browsers list for browser history')
    }
    const deduped: HistoryBrowser[] = []
    for (const item of input.browsers) {
      if (typeof item !== 'string' || !HISTORY_BROWSERS.includes(item as HistoryBrowser)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid browser item in browsers list')
      }
      if (!deduped.includes(item as HistoryBrowser)) {
        deduped.push(item as HistoryBrowser)
      }
    }
    browsers = deduped
  }

  let timeRange: HistoryTimeRange = '7d'
  if (input.timeRange !== undefined) {
    if (
      typeof input.timeRange !== 'string' ||
      !HISTORY_TIME_RANGES.includes(input.timeRange as HistoryTimeRange)
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid timeRange for browser history')
    }
    timeRange = input.timeRange as HistoryTimeRange
  }

  let limit = DEFAULT_HISTORY_LIMIT
  if (input.limit !== undefined) {
    if (
      typeof input.limit !== 'number' ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > MAX_HISTORY_LIMIT
    ) {
      throw new ZToolsError(
        errorCodes.invalidRequest,
        `limit must be an integer between 1 and ${MAX_HISTORY_LIMIT}`
      )
    }
    limit = input.limit
  }

  let perBrowserLimit: number | undefined
  if (input.perBrowserLimit !== undefined) {
    if (
      typeof input.perBrowserLimit !== 'number' ||
      !Number.isSafeInteger(input.perBrowserLimit) ||
      input.perBrowserLimit < 1 ||
      input.perBrowserLimit > MAX_HISTORY_PER_BROWSER_LIMIT
    ) {
      throw new ZToolsError(
        errorCodes.invalidRequest,
        `perBrowserLimit must be an integer between 1 and ${MAX_HISTORY_PER_BROWSER_LIMIT}`
      )
    }
    perBrowserLimit = input.perBrowserLimit
  }

  return {
    operationId,
    query,
    browser,
    ...(browsers ? { browsers } : {}),
    timeRange,
    limit,
    ...(perBrowserLimit !== undefined ? { perBrowserLimit } : {})
  }
}

/** 校验浏览器历史记录写回请求（修改标题/网址、删除单条、按域名批量删除） */
export function validateBrowserHistoryMutate(value: unknown): BrowserHistoryMutateRequest {
  if (!isPlainRecord(value)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid browser history mutation parameters')
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_MUTATE_KEYS.has(key)) {
      throw new ZToolsError(errorCodes.invalidRequest, `Unknown browser history mutation field: ${key}`)
    }
  }
  const action = value.action
  if (action !== 'update' && action !== 'delete' && action !== 'deleteByDomain') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid browser history mutation action')
  }

  if (action === 'deleteByDomain') {
    if (typeof value.browser !== 'string' || !HISTORY_BROWSERS.includes(value.browser as HistoryBrowser)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid browser for deleteByDomain')
    }
    if (
      typeof value.hostname !== 'string' ||
      !value.hostname.trim() ||
      value.hostname.trim().length > 253 ||
      CONTROL_CHAR_PATTERN.test(value.hostname) ||
      /\s/.test(value.hostname.trim())
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid hostname for deleteByDomain')
    }
    let profile: string | undefined
    if (value.profile !== undefined) {
      if (typeof value.profile !== 'string' || !value.profile.trim() || value.profile.length > 256 || CONTROL_CHAR_PATTERN.test(value.profile)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid profile for deleteByDomain')
      }
      profile = value.profile.trim()
    }
    return {
      action: 'deleteByDomain',
      browser: value.browser as HistoryBrowser,
      hostname: value.hostname.trim().toLowerCase(),
      ...(profile ? { profile } : {})
    }
  }

  if (typeof value.id !== 'string' || !HISTORY_ID_PATTERN.test(value.id)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid history id for mutation')
  }
  const expectedUrl = validateHistoryHttpUrl(value.expectedUrl, 'expectedUrl')

  if (action === 'delete') {
    return { action: 'delete', id: value.id, expectedUrl }
  }

  if (typeof value.title !== 'string' || value.title.length > 1024 || CONTROL_CHAR_PATTERN.test(value.title)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid history title for mutation')
  }
  const url = validateHistoryHttpUrl(value.url, 'url')
  return {
    action: 'update',
    id: value.id,
    expectedUrl,
    title: value.title.trim(),
    url
  }
}

/** 校验取消浏览器历史查询请求 */
export function validateBrowserHistoryCancel(value: unknown): asserts value is BrowserHistoryCancelRequest {
  if (
    !isPlainRecord(value) ||
    Object.keys(value).some((key) => key !== 'operationId') ||
    typeof value.operationId !== 'string' ||
    !OPERATION_ID_PATTERN.test(value.operationId)
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid browser history cancel parameters')
  }
}
