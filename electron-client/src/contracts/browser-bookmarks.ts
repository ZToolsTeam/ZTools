import { errorCodes, ZToolsError } from './errors.js'

export const BOOKMARK_BROWSERS = ['chrome', 'edge', 'brave', '360se', '360chrome', 'qqbrowser', 'firefox', 'safari'] as const
export type BookmarkBrowser = typeof BOOKMARK_BROWSERS[number]
export interface BookmarkSourceSummary {
  browser: BookmarkBrowser
  browserLabel: string
  profile: string
}
export interface BrowserBookmark {
  id: string; title: string; url: string; hostname: string; folderBreadcrumb: string
  browser: BookmarkBrowser; browserLabel: string; profile: string; dateAdded: number | null
  pinyinFull: string; pinyinInitials: string
  /** 浏览器底层稳定节点标识（Chromium guid/id、Firefox moz_bookmarks.id、Safari WebBookmarkUUID） */
  nodeKey?: string
}
export interface BookmarkScan {
  success: true
  bookmarks: BrowserBookmark[]
  warnings: string[]
  sourcesRead: number
  /** 已成功读取的浏览器 Profile 列表（供新增书签选择写入目标） */
  availableSources?: BookmarkSourceSummary[]
}

export type BookmarkMutateAction = 'create' | 'update' | 'delete'

export interface BrowserBookmarkMutateRequest {
  readonly action: BookmarkMutateAction
  readonly id?: string
  readonly nodeKey?: string
  readonly expectedUrl?: string
  readonly expectedTitle?: string
  readonly browser?: BookmarkBrowser
  readonly profile?: string
  readonly title?: string
  readonly url?: string
}

export interface BrowserBookmarkMutateResult {
  readonly success: true
  readonly action: BookmarkMutateAction
  readonly affectedBrowser: BookmarkBrowser
  readonly affectedProfile: string
  readonly bookmark?: BrowserBookmark
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/
const BOOKMARK_ID_PATTERN = /^[a-f0-9]{16,64}:[^\u0000-\u001f\u007f]{1,256}$/
const MUTATE_ALLOWED_KEYS = new Set([
  'action', 'id', 'nodeKey', 'expectedUrl', 'expectedTitle', 'browser', 'profile', 'title', 'url'
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype
  )
}

function validateHttpUrlField(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string') {
    throw new ZToolsError(errorCodes.invalidRequest, `Invalid ${fieldName} for bookmark mutation`)
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 16384 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new ZToolsError(errorCodes.invalidRequest, `Invalid ${fieldName} for bookmark mutation`)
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

function validateBookmarkTitleField(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid bookmark title')
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4096 || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Bookmark title must be 1..4096 printable characters')
  }
  return trimmed
}

export function validateBookmarkMutateRequest(value: unknown): BrowserBookmarkMutateRequest {
  if (!isPlainRecord(value)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid bookmark mutation parameters')
  }
  for (const key of Object.keys(value)) {
    if (!MUTATE_ALLOWED_KEYS.has(key)) {
      throw new ZToolsError(errorCodes.invalidRequest, `Unknown bookmark mutation field: ${key}`)
    }
  }
  const action = value.action
  if (action !== 'create' && action !== 'update' && action !== 'delete') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid bookmark mutation action')
  }

  if (action === 'create') {
    if (typeof value.browser !== 'string' || !BOOKMARK_BROWSERS.includes(value.browser as BookmarkBrowser)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid target browser for creating bookmark')
    }
    if (
      typeof value.profile !== 'string' ||
      !value.profile.trim() ||
      value.profile.length > 256 ||
      CONTROL_CHAR_PATTERN.test(value.profile)
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid target profile for creating bookmark')
    }
    return {
      action: 'create',
      browser: value.browser as BookmarkBrowser,
      profile: value.profile.trim(),
      title: validateBookmarkTitleField(value.title),
      url: validateHttpUrlField(value.url, 'url')
    }
  }

  if (typeof value.id !== 'string' || !BOOKMARK_ID_PATTERN.test(value.id)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid bookmark id for mutation')
  }
  const expectedUrl = validateHttpUrlField(value.expectedUrl, 'expectedUrl')

  let nodeKey: string | undefined
  if (value.nodeKey !== undefined) {
    if (typeof value.nodeKey !== 'string' || !value.nodeKey.trim() || value.nodeKey.length > 256 || CONTROL_CHAR_PATTERN.test(value.nodeKey)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid bookmark nodeKey')
    }
    nodeKey = value.nodeKey.trim()
  }

  let expectedTitle: string | undefined
  if (value.expectedTitle !== undefined) {
    if (typeof value.expectedTitle !== 'string' || value.expectedTitle.length > 4096 || CONTROL_CHAR_PATTERN.test(value.expectedTitle)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid expectedTitle for bookmark mutation')
    }
    expectedTitle = value.expectedTitle
  }

  let browser: BookmarkBrowser | undefined
  if (value.browser !== undefined) {
    if (typeof value.browser !== 'string' || !BOOKMARK_BROWSERS.includes(value.browser as BookmarkBrowser)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid browser for bookmark mutation')
    }
    browser = value.browser as BookmarkBrowser
  }

  let profile: string | undefined
  if (value.profile !== undefined) {
    if (typeof value.profile !== 'string' || !value.profile.trim() || value.profile.length > 256 || CONTROL_CHAR_PATTERN.test(value.profile)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid profile for bookmark mutation')
    }
    profile = value.profile.trim()
  }

  if (action === 'delete') {
    return {
      action: 'delete',
      id: value.id,
      expectedUrl,
      ...(nodeKey ? { nodeKey } : {}),
      ...(expectedTitle !== undefined ? { expectedTitle } : {}),
      ...(browser ? { browser } : {}),
      ...(profile ? { profile } : {})
    }
  }

  return {
    action: 'update',
    id: value.id,
    expectedUrl,
    ...(nodeKey ? { nodeKey } : {}),
    ...(expectedTitle !== undefined ? { expectedTitle } : {}),
    ...(browser ? { browser } : {}),
    ...(profile ? { profile } : {}),
    title: validateBookmarkTitleField(value.title),
    url: validateHttpUrlField(value.url, 'url')
  }
}

export function validateBookmarkRequest(value: unknown): asserts value is { operationId: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'operationId') ||
      typeof (value as { operationId?: unknown }).operationId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test((value as { operationId: string }).operationId)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid bookmark scan parameters')
  }
}
export function validateBookmarkScan(value: unknown): BookmarkScan {
  const data = value as Partial<BookmarkScan> | null
  if (!data || data.success !== true || !Array.isArray(data.bookmarks) || data.bookmarks.length > 20000 ||
      !Array.isArray(data.warnings) || data.warnings.some(w => typeof w !== 'string' || w.length > 2048) || data.warnings.length > 512 ||
      !Number.isSafeInteger(data.sourcesRead) || data.sourcesRead! < 0 || data.sourcesRead! > 256) throw new Error('Invalid bookmark scan result')
  if (data.sourcesRead === 0 && data.warnings.length) throw new Error(`Failed to read any browser bookmarks: ${data.warnings.slice(0, 5).join('; ')}`)
  if (data.sourcesRead === 0 && data.bookmarks.length) throw new Error('Bookmark sources are missing')
  if (data.availableSources !== undefined) {
    if (!Array.isArray(data.availableSources) || data.availableSources.length > 256 ||
        data.availableSources.some(s => !s || !BOOKMARK_BROWSERS.includes(s.browser) || typeof s.browserLabel !== 'string' || typeof s.profile !== 'string')) {
      throw new Error('Invalid bookmark availableSources')
    }
  }
  const ids = new Set<string>()
  for (const b of data.bookmarks) {
    if (!b || !BOOKMARK_BROWSERS.includes(b.browser) || !['id', 'title', 'url', 'hostname', 'folderBreadcrumb', 'browserLabel', 'profile', 'pinyinFull', 'pinyinInitials'].every(key => typeof b[key as keyof BrowserBookmark] === 'string') ||
        (b.nodeKey !== undefined && (typeof b.nodeKey !== 'string' || !b.nodeKey || b.nodeKey.length > 256)) ||
        !b.id || ids.has(b.id) || b.url.length > 16384 || b.title.length > 4096 ||
        (b.dateAdded !== null && (!Number.isFinite(b.dateAdded) || b.dateAdded <= 0 || b.dateAdded > 8640000000000000))) throw new Error('Invalid bookmark entry')
    const url = new URL(b.url)
    if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== b.hostname) throw new Error('Invalid bookmark URL')
    ids.add(b.id)
  }
  if (Buffer.byteLength(JSON.stringify(data)) > 8 * 1024 * 1024) throw new Error('Bookmark result exceeds 8 MiB; reduce bookmarks in browser profiles and try again')
  return data as BookmarkScan
}
