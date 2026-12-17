import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID, type Hash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { build as buildPlist, parse as parsePlist } from 'plist'
import type {
  BrowserBookmarkMutateRequest,
  BrowserBookmarkMutateResult
} from '../../contracts/browser-bookmarks.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { t } from '../i18n/index.js'
import { discoverBookmarks, readBookmarkFile, type BookmarkEnvironment } from './bookmark-discovery.js'
import { bookmarkItem, record, type BookmarkSource } from './bookmark-parser.js'
import {
  assertBrowserNotRunning,
  atomicReplaceWithBackup,
  withWritableSqliteTransaction,
  type BrowserProcessChecker
} from './browser-process-guard.js'

const WEBKIT_EPOCH_OFFSET_MS = 11644473600000n
const CHROMIUM_CHECKSUM_ROOTS = ['bookmark_bar', 'other', 'synced'] as const
const MAX_TREE_DEPTH = 64
const MAX_TREE_NODES = 50000

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function sourceHashOf(file: string): string {
  return createHash('sha256').update(file).digest('hex').slice(0, 24)
}

function nowWebKitUsString(nowMs: number = Date.now()): string {
  return String((BigInt(Math.floor(nowMs)) + WEBKIT_EPOCH_OFFSET_MS) * 1000n)
}

function webKitUsToUnixMs(raw: unknown): number {
  const numeric = Number(raw)
  return Number.isFinite(numeric) ? numeric / 1000 - Number(WEBKIT_EPOCH_OFFSET_MS) : Number.NaN
}

function createSourceNotFoundError(browser: string): ZToolsError {
  return new ZToolsError(
    errorCodes.fileNotFound,
    t('browserBookmarks.error.sourceNotFound', { browser }),
    {
      hostCode: 'BOOKMARK_SOURCE_NOT_FOUND',
      i18nKey: 'browserBookmarks.error.sourceNotFound',
      i18nParams: { browser },
      public: { hostCode: 'BOOKMARK_SOURCE_NOT_FOUND', browser }
    }
  )
}

function createBookmarkNotFoundError(): ZToolsError {
  return new ZToolsError(
    errorCodes.databaseKeyNotFound,
    t('browserBookmarks.error.notFound'),
    {
      hostCode: 'BOOKMARK_NOT_FOUND',
      i18nKey: 'browserBookmarks.error.notFound',
      public: { hostCode: 'BOOKMARK_NOT_FOUND' }
    }
  )
}

function createBookmarkConflictError(): ZToolsError {
  return new ZToolsError(
    errorCodes.fileError,
    t('browserBookmarks.error.conflict'),
    {
      hostCode: 'BOOKMARK_CONFLICT',
      i18nKey: 'browserBookmarks.error.conflict',
      public: { hostCode: 'BOOKMARK_CONFLICT' }
    }
  )
}

function updateChromiumChecksumNode(md5: Hash, node: Record<string, unknown>, depth: number): void {
  if (depth > MAX_TREE_DEPTH) {
    throw new ZToolsError(errorCodes.dataCorrupt, 'Bookmark tree exceeds maximum depth')
  }
  const id = typeof node.id === 'string' || typeof node.id === 'number' ? String(node.id) : ''
  const name = typeof node.name === 'string' ? node.name : ''
  const isFolder = node.type === 'folder'
  const nodeType = isFolder ? 'folder' : 'url'

  md5.update(Buffer.from(id, 'ascii'))
  md5.update(Buffer.from(name, 'utf16le'))
  md5.update(Buffer.from(nodeType, 'ascii'))

  if (isFolder) {
    const children = Array.isArray(node.children) ? node.children : []
    for (const child of children) {
      if (isPlainObject(child)) {
        updateChromiumChecksumNode(md5, child, depth + 1)
      }
    }
  } else {
    const url = typeof node.url === 'string' ? node.url : ''
    md5.update(Buffer.from(url, 'ascii'))
  }
}

/**
 * 严格按照 Chromium `BookmarkCodec::ComputeChecksum` 算法重算 Bookmarks JSON 校验和：
 * 依次处理 `bookmark_bar`、`other`、`synced`，对每个节点喂入 id(ASCII) + name(UTF-16LE) + type(ASCII)，
 * url 节点追加 url(ASCII)，folder 节点按序递归 children。
 */
export function computeChromiumBookmarksChecksum(roots: Record<string, unknown>): string {
  const md5 = createHash('md5')
  for (const rootKey of CHROMIUM_CHECKSUM_ROOTS) {
    const rootNode = roots[rootKey]
    if (isPlainObject(rootNode)) {
      updateChromiumChecksumNode(md5, rootNode, 0)
    }
  }
  return md5.digest('hex')
}

function findMaxNumericId(roots: Record<string, unknown>): number {
  let maxId = 0
  const stack: Array<{ node: unknown; depth: number }> = Object.values(roots).map((node) => ({
    node,
    depth: 0
  }))
  let visited = 0
  while (stack.length > 0) {
    const current = stack.pop()!
    if (++visited > MAX_TREE_NODES || current.depth > MAX_TREE_DEPTH) {
      throw new ZToolsError(errorCodes.dataCorrupt, 'Bookmark tree exceeds size or depth limit')
    }
    if (!isPlainObject(current.node)) continue
    const rawId = current.node.id
    if (typeof rawId === 'string' && /^\d+$/.test(rawId)) {
      const parsed = Number(rawId)
      if (Number.isSafeInteger(parsed) && parsed > maxId) maxId = parsed
    } else if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > maxId) {
      maxId = rawId
    }
    if (Array.isArray(current.node.children)) {
      for (const child of current.node.children) {
        stack.push({ node: child, depth: current.depth + 1 })
      }
    }
  }
  return maxId
}

interface LocatedChromiumBookmark {
  readonly parent: Record<string, unknown>
  readonly parentChildren: unknown[]
  readonly index: number
  readonly node: Record<string, unknown>
  readonly trail: string[]
  readonly pathId: string
  readonly guid: string
  readonly rawId: string
}

function collectChromiumUrlNodes(roots: Record<string, unknown>): LocatedChromiumBookmark[] {
  const rootValues = Object.values(roots)
  const found: LocatedChromiumBookmark[] = []
  const stack: Array<{
    node: unknown
    parent: Record<string, unknown> | null
    parentChildren: unknown[] | null
    index: number
    trail: string[]
    pathId: string
    depth: number
  }> = rootValues.map((node, i) => ({
    node,
    parent: null,
    parentChildren: null,
    index: -1,
    trail: [],
    pathId: String(i),
    depth: 0
  }))
  let visited = 0

  while (stack.length > 0) {
    const current = stack.pop()!
    if (++visited > MAX_TREE_NODES || current.depth > MAX_TREE_DEPTH) {
      throw new ZToolsError(errorCodes.dataCorrupt, 'Bookmark tree exceeds size or depth limit')
    }
    const entry = record(current.node)
    if (entry.type === 'url') {
      if (current.parent && current.parentChildren) {
        found.push({
          parent: current.parent,
          parentChildren: current.parentChildren,
          index: current.index,
          node: entry,
          trail: current.trail,
          pathId: current.pathId,
          guid: typeof entry.guid === 'string' ? entry.guid : '',
          rawId: typeof entry.id === 'string' || typeof entry.id === 'number' ? String(entry.id) : ''
        })
      }
    } else if (entry.type === 'folder') {
      const children = entry.children
      if (!Array.isArray(children)) {
        throw new ZToolsError(errorCodes.dataCorrupt, 'Invalid bookmark folder children')
      }
      const label = typeof entry.name === 'string' ? entry.name : ''
      const nextTrail = label ? [...current.trail, label] : current.trail
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({
          node: children[i],
          parent: entry,
          parentChildren: children,
          index: i,
          trail: nextTrail,
          pathId: `${current.pathId}.${i}`,
          depth: current.depth + 1
        })
      }
    }
  }
  return found
}

function locateChromiumBookmark(
  roots: Record<string, unknown>,
  localId: string,
  nodeKey?: string
): LocatedChromiumBookmark | null {
  const candidates = collectChromiumUrlNodes(roots)
  if (nodeKey) {
    // 1. guid 在 Chromium 书签树内全局唯一，优先匹配
    const byGuid = candidates.find((item) => item.guid !== '' && item.guid === nodeKey)
    if (byGuid) return byGuid

    // 2. id 命中且同时匹配树路径（防止旧文件里重复数字 id 误命中其他书签）
    const byIdAndPath = candidates.find(
      (item) => item.rawId === nodeKey && item.pathId === localId
    )
    if (byIdAndPath) return byIdAndPath

    // 3. 若该 id 在整棵树中唯一，即使树路径偏移也能精确命中
    const sameIds = candidates.filter((item) => item.rawId === nodeKey)
    if (sameIds.length === 1) return sameIds[0]!
  }

  // 4. 回退按树路径下标定位
  return candidates.find((item) => item.pathId === localId) ?? null
}

function mutateChromiumBookmark(
  source: BookmarkSource,
  req: BrowserBookmarkMutateRequest,
  localId: string
): BrowserBookmarkMutateResult {
  const bytes = readBookmarkFile(source.file)
  const data = record(JSON.parse(bytes.toString('utf8')))
  const roots = record(data.roots)

  if (req.action === 'create') {
    const nowMs = Date.now()
    const nowUs = nowWebKitUsString(nowMs)
    let maxId = findMaxNumericId(roots)
    let bookmarkBar: Record<string, unknown>
    if (isPlainObject(roots.bookmark_bar) && roots.bookmark_bar.type === 'folder') {
      bookmarkBar = roots.bookmark_bar
      if (!Array.isArray(bookmarkBar.children)) {
        bookmarkBar.children = []
      }
    } else {
      maxId += 1
      bookmarkBar = {
        children: [],
        date_added: nowUs,
        date_modified: nowUs,
        guid: randomUUID(),
        id: String(maxId),
        name: 'Bookmarks bar',
        type: 'folder'
      }
      roots.bookmark_bar = bookmarkBar
    }

    const nextId = String(maxId + 1)
    const nextGuid = randomUUID()
    const newNode: Record<string, unknown> = {
      date_added: nowUs,
      date_last_used: '0',
      guid: nextGuid,
      id: nextId,
      name: req.title!,
      type: 'url',
      url: req.url!
    }
    const barChildren = bookmarkBar.children as unknown[]
    const insertedIndex = barChildren.length
    barChildren.push(newNode)
    bookmarkBar.date_modified = nowUs

    data.checksum = computeChromiumBookmarksChecksum(roots)
    const nextBytes = Buffer.from(`${JSON.stringify(data, null, 3)}\n`, 'utf8')
    atomicReplaceWithBackup(source.file, nextBytes, source.browserLabel)

    const rootIndex = Object.values(roots).indexOf(bookmarkBar)
    const pathId = `${rootIndex >= 0 ? rootIndex : 0}.${insertedIndex}`
    const barName = typeof bookmarkBar.name === 'string' && bookmarkBar.name ? [bookmarkBar.name] : []
    const created = bookmarkItem(source, pathId, newNode.name, newNode.url, barName, nowMs, nextGuid)
    return {
      success: true,
      action: 'create',
      affectedBrowser: source.browser,
      affectedProfile: source.profile,
      ...(created ? { bookmark: created } : {})
    }
  }

  const target = locateChromiumBookmark(roots, localId, req.nodeKey)
  if (!target) {
    throw createBookmarkNotFoundError()
  }
  if (String(target.node.url ?? '') !== req.expectedUrl) {
    throw createBookmarkConflictError()
  }

  const nowUs = nowWebKitUsString()
  if (req.action === 'delete') {
    target.parentChildren.splice(target.index, 1)
    target.parent.date_modified = nowUs
    data.checksum = computeChromiumBookmarksChecksum(roots)
    const nextBytes = Buffer.from(`${JSON.stringify(data, null, 3)}\n`, 'utf8')
    atomicReplaceWithBackup(source.file, nextBytes, source.browserLabel)
    return {
      success: true,
      action: 'delete',
      affectedBrowser: source.browser,
      affectedProfile: source.profile
    }
  }

  target.node.name = req.title!
  target.node.url = req.url!
  target.parent.date_modified = nowUs
  data.checksum = computeChromiumBookmarksChecksum(roots)
  const nextBytes = Buffer.from(`${JSON.stringify(data, null, 3)}\n`, 'utf8')
  atomicReplaceWithBackup(source.file, nextBytes, source.browserLabel)

  const stableKey = String(target.node.guid || target.node.id || target.pathId)
  const updated = bookmarkItem(
    source,
    target.pathId,
    target.node.name,
    target.node.url,
    target.trail,
    webKitUsToUnixMs(target.node.date_added),
    stableKey
  )
  return {
    success: true,
    action: 'update',
    affectedBrowser: source.browser,
    affectedProfile: source.profile,
    ...(updated ? { bookmark: updated } : {})
  }
}

function getSqliteTableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare('SELECT name FROM pragma_table_info(?)').all(table)
  const cols = new Set<string>()
  for (const row of rows) {
    if (typeof row.name === 'string') cols.add(row.name)
  }
  return cols
}

function validateFirefoxWritableTables(db: DatabaseSync): {
  bmCols: Set<string>
  placesCols: Set<string>
} {
  const bmCols = getSqliteTableColumns(db, 'moz_bookmarks')
  const placesCols = getSqliteTableColumns(db, 'moz_places')
  const requiredBm = ['id', 'parent', 'type', 'title', 'fk', 'dateAdded']
  const requiredPlaces = ['id', 'url']
  if (
    requiredBm.some((col) => !bmCols.has(col)) ||
    requiredPlaces.some((col) => !placesCols.has(col))
  ) {
    throw new ZToolsError(errorCodes.dataCorrupt, 'Invalid Firefox bookmark database schema')
  }
  return { bmCols, placesCols }
}

function computeFirefoxRevHost(rawUrl: string): string {
  const host = new URL(rawUrl).hostname.toLowerCase()
  return `${host.split('').reverse().join('')}.`
}

function generateFirefoxGuid(): string {
  // Firefox Places GUID 为 12 位 URL-safe Base64（9 字节随机熵）
  return randomBytes(9).toString('base64url')
}

function ensureFirefoxPlaceRow(
  db: DatabaseSync,
  placesCols: Set<string>,
  url: string,
  title: string
): number {
  const existing = db.prepare('SELECT id FROM moz_places WHERE url = ? LIMIT 1').get(url) as
    | { id?: unknown }
    | undefined
  if (existing && (typeof existing.id === 'number' || typeof existing.id === 'bigint')) {
    const existingId = Number(existing.id)
    if (placesCols.has('foreign_count')) {
      db.prepare('UPDATE moz_places SET foreign_count = COALESCE(foreign_count, 0) + 1 WHERE id = ?').run(existingId)
    }
    return existingId
  }

  const cols: string[] = ['url']
  const vals: Array<string | number | bigint | null> = [url]
  const optionalPairs: Array<[string, string | number | bigint | null]> = [
    ['title', title],
    ['rev_host', computeFirefoxRevHost(url)],
    ['visit_count', 0],
    ['hidden', 0],
    ['typed', 0],
    ['frecency', -1],
    ['guid', generateFirefoxGuid()],
    ['foreign_count', 1],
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

function decrementFirefoxPlaceForeignCount(
  db: DatabaseSync,
  placesCols: Set<string>,
  placeId: number | null
): void {
  if (placeId === null || !placesCols.has('foreign_count')) return
  db.prepare(
    'UPDATE moz_places SET foreign_count = MAX(0, COALESCE(foreign_count, 0) - 1) WHERE id = ?'
  ).run(placeId)
}

function buildFirefoxFolderTrail(db: DatabaseSync, initialParent: number): string[] {
  const trail: string[] = []
  const seen = new Set<number>()
  let parent = initialParent
  const stmt = db.prepare('SELECT id, parent, type, title FROM moz_bookmarks WHERE id = ?')
  while (parent && !seen.has(parent) && seen.size <= MAX_TREE_DEPTH) {
    seen.add(parent)
    const folder = stmt.get(parent) as
      | { id?: unknown; parent?: unknown; type?: unknown; title?: unknown }
      | undefined
    if (!folder || Number(folder.type) !== 2) break
    if (typeof folder.title === 'string' && folder.title) {
      trail.unshift(folder.title)
    }
    parent = Number(folder.parent ?? 0)
  }
  return trail
}

function mutateFirefoxBookmark(
  source: BookmarkSource,
  req: BrowserBookmarkMutateRequest,
  localId: string
): BrowserBookmarkMutateResult {
  return withWritableSqliteTransaction(source.file, source.browserLabel, (db) => {
    const { bmCols, placesCols } = validateFirefoxWritableTables(db)
    const nowMs = Date.now()
    const nowUs = BigInt(nowMs) * 1000n

    if (req.action === 'create') {
      let targetParent: number | null = null
      if (bmCols.has('guid')) {
        const toolbar = db
          .prepare("SELECT id FROM moz_bookmarks WHERE type = 2 AND guid = 'toolbar_____' LIMIT 1")
          .get() as { id?: unknown } | undefined
        if (toolbar && typeof toolbar.id === 'number') {
          targetParent = toolbar.id
        } else {
          const menu = db
            .prepare("SELECT id FROM moz_bookmarks WHERE type = 2 AND guid = 'menu________' LIMIT 1")
            .get() as { id?: unknown } | undefined
          if (menu && typeof menu.id === 'number') {
            targetParent = menu.id
          }
        }
      }
      if (targetParent === null) {
        const idThree = db
          .prepare('SELECT id FROM moz_bookmarks WHERE id = 3 AND type = 2 LIMIT 1')
          .get() as { id?: unknown } | undefined
        if (idThree && typeof idThree.id === 'number') {
          targetParent = idThree.id
        } else {
          const fallbackFolder = db
            .prepare('SELECT id FROM moz_bookmarks WHERE type = 2 ORDER BY id DESC LIMIT 1')
            .get() as { id?: unknown } | undefined
          if (fallbackFolder && typeof fallbackFolder.id === 'number') {
            targetParent = fallbackFolder.id
          }
        }
      }
      if (targetParent === null) {
        throw createBookmarkNotFoundError()
      }

      const placeId = ensureFirefoxPlaceRow(db, placesCols, req.url!, req.title!)
      const cols: string[] = ['type', 'fk', 'parent', 'title', 'dateAdded']
      const vals: Array<string | number | bigint | null> = [
        1,
        placeId,
        targetParent,
        req.title!,
        nowUs
      ]
      if (bmCols.has('position')) {
        const posRow = db
          .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM moz_bookmarks WHERE parent = ?')
          .get(targetParent) as { nextPos?: unknown } | undefined
        cols.push('position')
        vals.push(Number(posRow?.nextPos ?? 0))
      }
      if (bmCols.has('lastModified')) {
        cols.push('lastModified')
        vals.push(nowUs)
      }
      if (bmCols.has('guid')) {
        cols.push('guid')
        vals.push(generateFirefoxGuid())
      }
      if (bmCols.has('syncStatus')) {
        cols.push('syncStatus')
        vals.push(1)
      }
      if (bmCols.has('syncChangeCounter')) {
        cols.push('syncChangeCounter')
        vals.push(1)
      }

      const placeholders = cols.map(() => '?').join(', ')
      const info = db
        .prepare(`INSERT INTO moz_bookmarks (${cols.join(', ')}) VALUES (${placeholders})`)
        .run(...vals)
      const newId = String(Number(info.lastInsertRowid))
      const trail = buildFirefoxFolderTrail(db, targetParent)
      const created = bookmarkItem(source, newId, req.title!, req.url!, trail, nowMs, newId)
      return {
        success: true,
        action: 'create',
        affectedBrowser: source.browser,
        affectedProfile: source.profile,
        ...(created ? { bookmark: created } : {})
      }
    }

    const rawKey = req.nodeKey ?? localId
    if (!/^\d+$/.test(rawKey)) {
      throw createBookmarkNotFoundError()
    }
    const bookmarkId = Number(rawKey)
    if (!Number.isSafeInteger(bookmarkId) || bookmarkId <= 0) {
      throw createBookmarkNotFoundError()
    }

    const selectPos = bmCols.has('position') ? ', b.position AS position' : ''
    const existing = db
      .prepare(
        `SELECT b.id, b.parent, b.type, b.title, b.fk, b.dateAdded${selectPos}, p.url AS url
         FROM moz_bookmarks b
         LEFT JOIN moz_places p ON p.id = b.fk
         WHERE b.id = ?`
      )
      .get(bookmarkId) as
      | {
          id?: unknown
          parent?: unknown
          type?: unknown
          title?: unknown
          fk?: unknown
          dateAdded?: unknown
          position?: unknown
          url?: unknown
        }
      | undefined

    if (!existing || Number(existing.type) !== 1) {
      throw createBookmarkNotFoundError()
    }
    const currentUrl = typeof existing.url === 'string' ? existing.url : ''
    if (currentUrl !== req.expectedUrl) {
      throw createBookmarkConflictError()
    }

    const oldFk =
      typeof existing.fk === 'number' || typeof existing.fk === 'bigint'
        ? Number(existing.fk)
        : null

    if (req.action === 'delete') {
      db.prepare('DELETE FROM moz_bookmarks WHERE id = ?').run(bookmarkId)
      if (bmCols.has('position') && typeof existing.position === 'number') {
        db.prepare(
          'UPDATE moz_bookmarks SET position = position - 1 WHERE parent = ? AND position > ?'
        ).run(Number(existing.parent), existing.position)
      }
      decrementFirefoxPlaceForeignCount(db, placesCols, oldFk)
      return {
        success: true,
        action: 'delete',
        affectedBrowser: source.browser,
        affectedProfile: source.profile
      }
    }

    const setClauses: string[] = ['title = ?']
    const params: Array<string | number | bigint | null> = [req.title!]

    let nextFk = oldFk
    if (req.url! !== currentUrl) {
      nextFk = ensureFirefoxPlaceRow(db, placesCols, req.url!, req.title!)
      setClauses.push('fk = ?')
      params.push(nextFk)
    }
    if (bmCols.has('lastModified')) {
      setClauses.push('lastModified = ?')
      params.push(nowUs)
    }
    if (bmCols.has('syncChangeCounter')) {
      setClauses.push('syncChangeCounter = COALESCE(syncChangeCounter, 0) + 1')
    }
    params.push(bookmarkId)
    db.prepare(`UPDATE moz_bookmarks SET ${setClauses.join(', ')} WHERE id = ?`).run(...params)

    if (oldFk !== null && nextFk !== oldFk) {
      decrementFirefoxPlaceForeignCount(db, placesCols, oldFk)
    }

    const trail = buildFirefoxFolderTrail(db, Number(existing.parent ?? 0))
    const dateAddedMs =
      existing.dateAdded !== null && existing.dateAdded !== undefined
        ? Number(existing.dateAdded) / 1000
        : Number.NaN
    const rowIdStr = String(bookmarkId)
    const updated = bookmarkItem(source, rowIdStr, req.title!, req.url!, trail, dateAddedMs, rowIdStr)
    return {
      success: true,
      action: 'update',
      affectedBrowser: source.browser,
      affectedProfile: source.profile,
      ...(updated ? { bookmark: updated } : {})
    }
  })
}

interface LocatedSafariBookmark {
  readonly parentChildren: unknown[]
  readonly index: number
  readonly node: Record<string, unknown>
  readonly trail: string[]
  readonly pathId: string
  readonly uuid: string
}

function collectSafariLeafNodes(root: Record<string, unknown>): LocatedSafariBookmark[] {
  const found: LocatedSafariBookmark[] = []
  const stack: Array<{
    node: unknown
    parentChildren: unknown[] | null
    index: number
    trail: string[]
    pathId: string
    depth: number
  }> = [{ node: root, parentChildren: null, index: -1, trail: [], pathId: '0', depth: 0 }]
  let visited = 0

  while (stack.length > 0) {
    const current = stack.pop()!
    if (++visited > MAX_TREE_NODES || current.depth > MAX_TREE_DEPTH) {
      throw new ZToolsError(errorCodes.dataCorrupt, 'Safari bookmark tree exceeds size or depth limit')
    }
    const entry = record(current.node)
    const type = entry.WebBookmarkType
    if (type === 'WebBookmarkTypeLeaf') {
      if (current.parentChildren) {
        found.push({
          parentChildren: current.parentChildren,
          index: current.index,
          node: entry,
          trail: current.trail,
          pathId: current.pathId,
          uuid: typeof entry.WebBookmarkUUID === 'string' ? entry.WebBookmarkUUID : ''
        })
      }
    } else if (type === 'WebBookmarkTypeList') {
      const children = entry.Children === undefined ? [] : entry.Children
      if (!Array.isArray(children)) {
        throw new ZToolsError(errorCodes.dataCorrupt, 'Invalid Safari bookmark folder children')
      }
      const label = typeof entry.Title === 'string' ? entry.Title : ''
      const nextTrail = label ? [...current.trail, label] : current.trail
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({
          node: children[i],
          parentChildren: children,
          index: i,
          trail: nextTrail,
          pathId: `${current.pathId}.${i}`,
          depth: current.depth + 1
        })
      }
    }
  }
  return found
}

function writeSafariBinaryPlist(source: BookmarkSource, data: Record<string, unknown>): void {
  const xmlStr = buildPlist(data as Parameters<typeof buildPlist>[0])
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-safari-plist-'))
  const tmpBin = path.join(tmpDir, 'Bookmarks.plist')
  try {
    execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', tmpBin, '--', '-'], {
      input: Buffer.from(xmlStr, 'utf8'),
      timeout: 5000,
      maxBuffer: 32 * 1024 * 1024
    })
    const nextBytes = fs.readFileSync(tmpBin)
    atomicReplaceWithBackup(source.file, nextBytes, source.browserLabel)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function mutateSafariBookmark(
  source: BookmarkSource,
  req: BrowserBookmarkMutateRequest,
  localId: string
): BrowserBookmarkMutateResult {
  const rawBytes = readBookmarkFile(source.file)
  const xml = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], {
    input: rawBytes,
    timeout: 5000,
    maxBuffer: 32 * 1024 * 1024
  }).toString('utf8')
  const data = record(parsePlist(xml))

  if (req.action === 'create') {
    if (!Array.isArray(data.Children)) {
      data.Children = []
    }
    const rootChildren = data.Children as unknown[]
    let targetContainer: Record<string, unknown> = data
    let targetChildren: unknown[] = rootChildren
    let prefixPath = '0'
    const trail: string[] = []
    if (typeof data.Title === 'string' && data.Title) {
      trail.push(data.Title)
    }

    for (let i = 0; i < rootChildren.length; i++) {
      const child = rootChildren[i]
      if (
        isPlainObject(child) &&
        child.WebBookmarkType === 'WebBookmarkTypeList' &&
        child.Title === 'BookmarksBar'
      ) {
        if (!Array.isArray(child.Children)) {
          child.Children = []
        }
        targetContainer = child
        targetChildren = child.Children as unknown[]
        prefixPath = `0.${i}`
        trail.push('BookmarksBar')
        break
      }
    }

    const uuid = randomUUID().toUpperCase()
    const newNode: Record<string, unknown> = {
      URIDictionary: { title: req.title! },
      URLString: req.url!,
      WebBookmarkType: 'WebBookmarkTypeLeaf',
      WebBookmarkUUID: uuid
    }
    const insertedIndex = targetChildren.length
    targetChildren.push(newNode)
    targetContainer.Children = targetChildren
    writeSafariBinaryPlist(source, data)

    const pathId = `${prefixPath}.${insertedIndex}`
    const created = bookmarkItem(source, pathId, req.title!, req.url!, trail, Number.NaN, uuid)
    return {
      success: true,
      action: 'create',
      affectedBrowser: source.browser,
      affectedProfile: source.profile,
      ...(created ? { bookmark: created } : {})
    }
  }

  const leaves = collectSafariLeafNodes(data)
  const target =
    (req.nodeKey ? leaves.find((item) => item.uuid !== '' && item.uuid === req.nodeKey) : undefined) ??
    leaves.find((item) => item.pathId === localId) ??
    null
  if (!target) {
    throw createBookmarkNotFoundError()
  }
  if (String(target.node.URLString ?? '') !== req.expectedUrl) {
    throw createBookmarkConflictError()
  }

  if (req.action === 'delete') {
    target.parentChildren.splice(target.index, 1)
    writeSafariBinaryPlist(source, data)
    return {
      success: true,
      action: 'delete',
      affectedBrowser: source.browser,
      affectedProfile: source.profile
    }
  }

  target.node.URLString = req.url!
  const uriDict = isPlainObject(target.node.URIDictionary) ? target.node.URIDictionary : {}
  uriDict.title = req.title!
  target.node.URIDictionary = uriDict
  writeSafariBinaryPlist(source, data)

  const stableKey = String(target.node.WebBookmarkUUID || target.pathId)
  const updated = bookmarkItem(
    source,
    target.pathId,
    req.title!,
    req.url!,
    target.trail,
    Number.NaN,
    stableKey
  )
  return {
    success: true,
    action: 'update',
    affectedBrowser: source.browser,
    affectedProfile: source.profile,
    ...(updated ? { bookmark: updated } : {})
  }
}

/**
 * 浏览器书签真实文件写回入口（Chromium JSON / Firefox places.sqlite / Safari Bookmarks.plist）。
 * 严禁接受调用方传入任意路径；严格通过 `discoverBookmarks(env)` 反查受控来源并校验目标浏览器未运行。
 */
export function mutateBrowserBookmark(
  req: BrowserBookmarkMutateRequest,
  env: BookmarkEnvironment,
  processChecker?: BrowserProcessChecker
): BrowserBookmarkMutateResult {
  const { sources } = discoverBookmarks(env)

  let targetSource: BookmarkSource | undefined
  let localId = ''

  if (req.action === 'create') {
    targetSource = sources.find(
      (source) => source.browser === req.browser && source.profile === req.profile
    )
    if (!targetSource) {
      throw createSourceNotFoundError(req.browser ?? 'unknown')
    }
  } else {
    const rawId = req.id ?? ''
    const colonIndex = rawId.indexOf(':')
    if (colonIndex <= 0 || colonIndex === rawId.length - 1) {
      throw createSourceNotFoundError(req.browser ?? 'unknown')
    }
    const sourceHash = rawId.slice(0, colonIndex)
    localId = rawId.slice(colonIndex + 1)
    targetSource = sources.find((source) => {
      if (sourceHashOf(source.file) !== sourceHash) return false
      if (req.browser && source.browser !== req.browser) return false
      if (req.profile && source.profile !== req.profile) return false
      return true
    })
    if (!targetSource) {
      throw createSourceNotFoundError(req.browser ?? 'unknown')
    }
  }

  assertBrowserNotRunning(targetSource.browser, targetSource.browserLabel, env.platform, processChecker)

  if (targetSource.format === 'chromium') {
    return mutateChromiumBookmark(targetSource, req, localId)
  }
  if (targetSource.format === 'firefox') {
    return mutateFirefoxBookmark(targetSource, req, localId)
  }
  return mutateSafariBookmark(targetSource, req, localId)
}
