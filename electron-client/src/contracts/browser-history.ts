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
/** 默认单次返回条目数 */
export const DEFAULT_HISTORY_LIMIT = 200
/** 关键词查询最大长度 */
export const MAX_HISTORY_QUERY_LENGTH = 512

export interface BrowserHistoryQueryRequest {
  readonly operationId?: string
  readonly query?: string
  readonly browser?: HistoryBrowser | 'all'
  readonly timeRange?: HistoryTimeRange
  readonly limit?: number
}

export interface NormalizedBrowserHistoryQuery {
  readonly operationId: string
  readonly query: string
  readonly browser: HistoryBrowser | 'all'
  readonly timeRange: HistoryTimeRange
  readonly limit: number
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

const ALLOWED_QUERY_KEYS = new Set(['operationId', 'query', 'browser', 'timeRange', 'limit'])
const OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype
  )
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

  return { operationId, query, browser, timeRange, limit }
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
