import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { build as buildPlist } from 'plist'
import { BrowserBookmarksService, parseUnreadableWarnings, unreadableSourcesError } from '../../src/main/services/browser-bookmarks-service.js'
import { toLocalizedPublicError } from '../../src/main/ipc/error-localizer.js'
import { scanBrowserBookmarks, readBookmarkSource } from '../../src/main/services/bookmark-reader.js'
import { computeChromiumBookmarksChecksum } from '../../src/main/services/bookmark-writer.js'
import { discoverBookmarks, errorMessage, type BookmarkEnvironment } from '../../src/main/services/bookmark-discovery.js'
import { parseBookmarkTree, type BookmarkSource } from '../../src/main/services/bookmark-parser.js'
import { validateBookmarkMutateRequest, validateBookmarkRequest, validateBookmarkScan } from '../../src/contracts/browser-bookmarks.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import { canCall } from '../../src/contracts/capabilities.js'
import { toPublicError } from '../../src/contracts/errors.js'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'

const caller: CallerIdentity = { type: 'plugin', webContentsId: 771, pluginId: 'browser-bookmarks' }
const signal = () => new AbortController().signal
function fixture(platform = 'darwin') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-bookmarks-'))
  const env: BookmarkEnvironment = { platform, home, localAppData: path.join(home, 'Local'), appData: path.join(home, 'Roaming') }
  return { env, close: () => fs.rmSync(home, { recursive: true, force: true }) }
}
function put(file: string, data: string | Buffer) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); return file }
function chrome(env: BookmarkEnvironment, profile = 'Default') { return env.platform === 'darwin' ? path.join(env.home, 'Library', 'Application Support', 'Google', 'Chrome', profile, 'Bookmarks') : path.join(env.localAppData, 'Google', 'Chrome', 'User Data', profile, 'Bookmarks') }
function tree(count = 1) {
  return { roots: { bookmark_bar: { type: 'folder', name: '资料', children: Array.from({ length: count }, (_, i) => ({ type: 'url', id: '1', name: `测试文档 ${i}`, url: `https://example.com/${i}?x=a%20b#part`, date_added: '13374374400000000' })) } } }
}
const source = (file: string, format: BookmarkSource['format'] = 'chromium'): BookmarkSource => ({ browser: format === 'firefox' ? 'firefox' : 'chrome', browserLabel: 'Browser', profile: 'test', file, format })
const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
function firefox(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE moz_places(id INTEGER PRIMARY KEY, url TEXT);
    CREATE TABLE moz_bookmarks(id INTEGER PRIMARY KEY, parent INTEGER, type INTEGER, title TEXT, fk INTEGER, dateAdded INTEGER);
    INSERT INTO moz_bookmarks VALUES(1,0,2,'根目录',NULL,NULL),(2,1,2,'学习',NULL,NULL);
    PRAGMA wal_checkpoint(TRUNCATE);
    INSERT INTO moz_places VALUES(1,'https://example.org/wal');
    INSERT INTO moz_bookmarks VALUES(3,2,1,'最新书签',1,1730000000000000);`)
  return db
}
test('校验与能力表拒绝任意路径、SQL及无效操作号', () => {
  assert.equal(canCall('browser_bookmarks_scan', caller), true)
  for (const method of ['browser_bookmarks_scan', 'browser_bookmarks_cancel'] as const) validateMethodParams(method, { operationId: 'valid_1' })
  for (const value of [null, [], {}, { operationId: '' }, { operationId: '../x' }, { operationId: 'x', file: '/etc/passwd' }, { operationId: 'x', sql: 'select 1' }]) assert.throws(() => validateBookmarkRequest(value))
  for (const value of [{}, { success: false }, { success: true, bookmarks: [], warnings: [], sourcesRead: -1 }]) assert.throws(() => validateBookmarkScan(value))
})
test('完整 worker 链路：多配置超过100/500条、重复原始编号、全拼首字母、来源文件不变', async () => {
  const f = fixture(), service = new BrowserBookmarksService(f.env)
  const files = [put(chrome(f.env), JSON.stringify(tree(520))), put(chrome(f.env, 'Profile 1'), JSON.stringify(tree(2)))]
  const before = files.map(digest)
  try {
    const result = await service.scan({ operationId: 'all' }, caller, signal())
    assert.equal(result.bookmarks.length, 522); assert.equal(result.sourcesRead, 2); assert.deepEqual(result.warnings, [])
    assert.equal(new Set(result.bookmarks.map(b => b.id)).size, 522)
    assert.match(result.bookmarks[0]!.pinyinFull, /ceshiwendang/); assert.match(result.bookmarks[0]!.pinyinInitials, /cswd/)
    assert.equal(result.bookmarks[0]!.url, 'https://example.com/0?x=a%20b#part')
    assert.deepEqual(files.map(digest), before)
  } finally { await service.stop(); f.close() }
})
test('Firefox 只读查询包含未checkpoint的WAL；保留主库与WAL且正确构造文件夹', async () => {
  const f = fixture(), file = path.join(f.env.home, 'Library', 'Application Support', 'Firefox', 'Profiles', 'sample.default', 'places.sqlite')
  const db = firefox(file), before = [digest(file), digest(`${file}-wal`)], service = new BrowserBookmarksService(f.env)
  try {
    const result = await service.scan({ operationId: 'wal' }, caller, signal())
    assert.equal(result.bookmarks.length, 1); assert.deepEqual(result.warnings, [])
    assert.equal(result.bookmarks[0]!.title, '最新书签'); assert.equal(result.bookmarks[0]!.folderBreadcrumb, '根目录 / 学习')
    assert.deepEqual([digest(file), digest(`${file}-wal`)], before)
    db.exec('UPDATE moz_bookmarks SET parent=2 WHERE id=2')
    assert.throws(() => readBookmarkSource(source(file, 'firefox')), /cycle/i)
  } finally { await service.stop(); db.close(); f.close() }
})
test('Firefox 拒绝递归 VIEW、虚表、非 rowid 主键和生成列，服务随后仍可读取', async () => {
  const f = fixture(), file = path.join(f.env.home, 'Library', 'Application Support', 'Firefox', 'Profiles', 'bad.default', 'places.sqlite')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const declarations = [
    "CREATE VIEW moz_bookmarks AS WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM x WHERE n<100000000) SELECT sum(n) AS id,0 AS parent,2 AS type,'folder' AS title,NULL AS fk,NULL AS dateAdded FROM x",
    'CREATE VIRTUAL TABLE moz_bookmarks USING fts5(id,parent,type,title,fk,dateAdded)',
    'CREATE TABLE moz_bookmarks(id INTEGER PRIMARY KEY DESC,parent INTEGER,type INTEGER,title TEXT,fk INTEGER,dateAdded INTEGER)',
    'CREATE TABLE moz_bookmarks(id INTEGER,parent INTEGER,type INTEGER,title TEXT,fk INTEGER,dateAdded INTEGER,PRIMARY KEY(id,parent))',
    'CREATE TABLE moz_bookmarks(id TEXT PRIMARY KEY,parent INTEGER,type INTEGER,title TEXT,fk INTEGER,dateAdded INTEGER)',
    'CREATE TABLE moz_bookmarks(id INTEGER PRIMARY KEY,parent INTEGER,type INTEGER,title TEXT,fk INTEGER,dateAdded INTEGER) WITHOUT ROWID',
    "CREATE TABLE moz_bookmarks(id INTEGER PRIMARY KEY,parent INTEGER,type INTEGER,title TEXT GENERATED ALWAYS AS ('computed'),fk INTEGER,dateAdded INTEGER)"
  ]
  const service = new BrowserBookmarksService(f.env, 2000)
  try {
    for (const [index, declaration] of declarations.entries()) {
      const db = new DatabaseSync(file)
      db.exec(`CREATE TABLE moz_places(id INTEGER PRIMARY KEY,url TEXT); ${declaration}`); db.close()
      const before = digest(file)
      await assert.rejects(service.scan({ operationId: `schema_${index}` }, caller, signal()), /Invalid Firefox .* table schema/)
      assert.equal(digest(file), before)
      fs.unlinkSync(file)
    }
    const db = firefox(file)
    try {
      assert.equal((await service.scan({ operationId: 'healthy' }, caller, signal())).bookmarks.length, 1)
      db.exec('DROP TABLE moz_places; CREATE TABLE moz_places(id INTEGER PRIMARY KEY DESC,url TEXT)')
      await assert.rejects(service.scan({ operationId: 'bad_places' }, caller, signal()), /Invalid Firefox moz_places table schema/)
    } finally { db.close() }
  } finally { await service.stop(); f.close() }
})
test('Firefox 在进入 JS 前拒绝巨型或错误类型字段，累计原始结果也有上限', () => {
  const f = fixture(), file = path.join(f.env.home, 'places.sqlite'), db = firefox(file)
  try {
    for (const sql of ["UPDATE moz_bookmarks SET title=zeroblob(16777216) WHERE id=3", "UPDATE moz_bookmarks SET title=printf('%.*c',16385,'x') WHERE id=3", "UPDATE moz_places SET url=zeroblob(16777216)", "UPDATE moz_bookmarks SET parent=x'00' WHERE id=3", "UPDATE moz_bookmarks SET dateAdded=x'00' WHERE id=3"]) {
      db.exec(sql)
      assert.throws(() => readBookmarkSource(source(file, 'firefox')), /Invalid Firefox bookmark field type or length limit exceeded/)
      db.exec("UPDATE moz_bookmarks SET title='最新书签',parent=2,dateAdded=1730000000000000 WHERE id=3; UPDATE moz_places SET url='https://example.org/wal'")
    }
    db.exec('BEGIN')
    const insert = db.prepare('INSERT INTO moz_bookmarks VALUES(?,2,1,?,1,NULL)')
    for (let i = 4; i < 1304; i++) insert.run(i, '甲'.repeat(2000))
    db.exec('COMMIT')
    assert.throws(() => readBookmarkSource(source(file, 'firefox')), /exceeds 7 MiB/)
  } finally { db.close(); f.close() }
})
test('Windows路径、Firefox profiles.ini自定义配置和同文件去重', () => {
  const f = fixture('win32'), dbPath = path.join(f.env.home, 'custom', 'places.sqlite')
  const db = firefox(dbPath)
  try {
    put(chrome(f.env, 'Profile 7'), JSON.stringify(tree()))
    put(path.join(f.env.appData, 'Mozilla', 'Firefox', 'profiles.ini'), `[Profile0]\nName=自定义\nIsRelative=0\nPath=${path.dirname(dbPath)}\n`)
    const result = scanBrowserBookmarks(f.env)
    assert.equal(result.bookmarks.length, 2); assert.equal(result.sourcesRead, 2)
    assert.equal(result.bookmarks.find(b => b.browser === 'firefox')!.profile, '自定义')
    fs.symlinkSync(path.dirname(chrome(f.env, 'Profile 7')), path.dirname(chrome(f.env, 'Profile linked')), process.platform === 'win32' ? 'junction' : 'dir')
    // Windows 普通用户未必有文件符号链接权限；目录去重仍用无需提权的 junction 验证。
    if (process.platform !== 'win32') fs.symlinkSync(chrome(f.env, 'Profile 7'), path.join(path.dirname(path.dirname(chrome(f.env, 'Profile 7'))), 'SingletonSocket'))
    assert.equal(discoverBookmarks(f.env).sources.length, 2)
    assert.deepEqual(discoverBookmarks(f.env).warnings, [])
  } finally { db.close(); f.close() }
})
test('损坏、无权限与超大来源显式告警；不存在/合法空库才返回空结果', () => {
  const f = fixture()
  try {
    assert.deepEqual(scanBrowserBookmarks(f.env), { success: true, bookmarks: [], warnings: [], sourcesRead: 0, availableSources: [] })
    const file = put(chrome(f.env), '{broken'), valid = put(chrome(f.env, 'Profile 1'), JSON.stringify(tree(0)))
    let result = scanBrowserBookmarks(f.env)
    assert.equal(result.sourcesRead, 1); assert.equal(result.warnings.length, 1); assert.equal(result.bookmarks.length, 0)
    fs.writeFileSync(file, Buffer.alloc(16 * 1024 * 1024 + 1)); result = scanBrowserBookmarks(f.env)
    assert.match(result.warnings[0]!, /16 MiB/)
    if (process.getuid && process.getuid() !== 0) {
      fs.chmodSync(valid, 0)
      try { assert.throws(() => scanBrowserBookmarks(f.env), /Permission denied/i) }
      finally { fs.chmodSync(valid, 0o600) }
    }
    assert.throws(() => scanBrowserBookmarks({ ...f.env, platform: 'unsupported' }), /not supported/i)
  } finally { f.close() }
})
test('解析拒绝过深或损坏树；过滤非网页链接，未知日期不冒充今天', () => {
  const s = source('/fixture/Bookmarks'), data = tree(1)
  data.roots.bookmark_bar.children[0]!.date_added = 'bad'
  const item = parseBookmarkTree(data, s)[0]!
  assert.equal(item.dateAdded, null)
  for (const url of ['javascript:alert(1)', 'file:///tmp/a', 'data:text/html,x', 'about:blank', 'invalid']) {
    data.roots.bookmark_bar.children[0]!.url = url; assert.deepEqual(parseBookmarkTree(data, s), [])
  }
  assert.throws(() => parseBookmarkTree({}, s)); assert.throws(() => parseBookmarkTree({ roots: { a: { type: 'folder' } } }, s))
  let node: unknown = { type: 'folder', children: [] }
  for (let i = 0; i < 70; i++) node = { type: 'folder', children: [node] }
  assert.throws(() => parseBookmarkTree({ roots: { a: node } }, s), /64/)
})
test('Safari 二进制 plist 实际只读转换', { skip: process.platform !== 'darwin' }, () => {
  const f = fixture(), file = path.join(f.env.home, 'Library', 'Safari', 'Bookmarks.plist')
  try {
    put(file, buildPlist({ WebBookmarkType: 'WebBookmarkTypeList', DateAdded: new Date('2024-01-01T00:00:00Z'), ReadingList: { Data: Buffer.from([1, 2, 3]) }, Children: [{ WebBookmarkType: 'WebBookmarkTypeList', Title: '空目录' }, { WebBookmarkType: 'WebBookmarkTypeLeaf', URLString: 'https://example.net/safari', URIDictionary: { title: 'Safari 书签' } }] }))
    execFileSync('/usr/bin/plutil', ['-convert', 'binary1', file])
    const before = digest(file), result = scanBrowserBookmarks(f.env)
    assert.deepEqual(result.warnings, []); assert.equal(result.bookmarks[0]!.browser, 'safari'); assert.equal(digest(file), before)
  } finally { f.close() }
})
test('取消隔离、重复调用、超时和服务退出后释放worker，拒绝迟到成功', async () => {
  const f = fixture(), service = new BrowserBookmarksService(f.env), controller = new AbortController()
  try {
    const task = service.scan({ operationId: 'cancel' }, caller, controller.signal)
    assert.equal(service.cancel({ operationId: 'cancel' }, { ...caller, webContentsId: 999 }).cancelRequested, false)
    await assert.rejects(service.scan({ operationId: 'again' }, caller, signal()), (e: unknown) => (e as { code?: string }).code === 'PLUGIN_BUSY')
    assert.equal(service.cancel({ operationId: 'cancel' }, caller).cancelRequested, true)
    await assert.rejects(task, /cancelled/i)
    assert.equal((await service.scan({ operationId: 'retry' }, caller, signal())).sourcesRead, 0)
    const stopped = service.scan({ operationId: 'stop' }, caller, signal()), rejected = assert.rejects(stopped, /cancelled/i)
    await service.stop(); await rejected
    await assert.rejects(service.scan({ operationId: 'late' }, caller, signal()), /stopped/i)
    const timeout = new BrowserBookmarksService(f.env, 1)
    await assert.rejects(timeout.scan({ operationId: 'timeout' }, caller, signal()), (e: unknown) => (e as { code?: string }).code === 'REQUEST_TIMEOUT'); await timeout.stop()
    controller.abort(); await assert.rejects(service.scan({ operationId: 'abort' }, caller, controller.signal))
  } finally { await service.stop(); f.close() }
})
test('读取大量真实条目过程中取消，等待 worker 退出后可重新读取', async () => {
  const f = fixture(), data = tree(1000), service = new BrowserBookmarksService(f.env)
  for (const item of data.roots.bookmark_bar.children) item.name = '测试书签'.repeat(200)
  const file = put(chrome(f.env), JSON.stringify(data))
  const started = Date.now(), task = service.scan({ operationId: 'running' }, caller, signal())
  const rejected = assert.rejects(task, /cancelled/i)
  const timer = setTimeout(() => service.cancel({ operationId: 'running' }, caller), 150)
  try {
    await rejected
    assert.ok(Date.now() - started < 3000)
    fs.writeFileSync(file, JSON.stringify(tree(1)))
    assert.equal((await service.scan({ operationId: 'after_running' }, caller, signal())).bookmarks.length, 1)
  } finally { clearTimeout(timer); await service.stop(); f.close() }
})

test('Safari 书签无权读取时提示完全磁盘访问，其他浏览器保持通用权限提示', () => {
  const denied = Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
  assert.match(errorMessage(denied, 'safari'), /Full Disk Access/)
  assert.doesNotMatch(errorMessage(denied, 'chrome'), /Full Disk Access/)
  assert.match(errorMessage(denied), /file access permissions/)
  assert.equal(errorMessage(Object.assign(new Error('x'), { code: 'EBUSY' }), 'safari'), 'Browser is currently using the bookmark database, please refresh later')
})

test('一个来源都读不到时，插件收到真实原因（无权限），而不是“宿主内部错误”', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const f = fixture(), service = new BrowserBookmarksService(f.env)
  const file = put(chrome(f.env), JSON.stringify(tree(1)))
  fs.chmodSync(file, 0o000)
  try {
    const error = await service.scan({ operationId: 'denied' }, caller, signal()).then(() => null, e => e)
    assert.ok(error)
    const exposed = toPublicError(error)
    assert.equal(exposed.code, 'PERMISSION_DENIED')
    assert.equal(exposed.details?.hostCode, 'FULL_DISK_ACCESS_REQUIRED')
    assert.match(String(exposed.details?.warnings), /^Chrome \/ Default: Permission denied/)
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const localized = toLocalizedPublicError(error, locale)
      assert.notEqual(localized.code, 'INTERNAL_ERROR')
      assert.match(localized.message, locale === 'zh-CN' ? /完全磁盘访问权限/ : /Full Disk Access/)
      assert.match(localized.message, /Chrome/)
    }
  } finally { fs.chmodSync(file, 0o600); await service.stop(); f.close() }
})

test('全部来源读不到时按原因映射：macOS 权限→完全磁盘访问，Windows 权限→文件权限，其余如实带回逐个来源原因', () => {
  const chromeDenied = 'Chrome / Default: Permission denied; check file access permissions for ZTools in system privacy settings'
  const safariDenied = 'Safari / Default: Permission denied; grant Full Disk Access to ZTools in System Settings > Privacy & Security, then reopen ZTools'
  const broken = 'Firefox / abc.default: Invalid Firefox moz_places table schema; profile skipped'
  const mac = unreadableSourcesError([chromeDenied, safariDenied, broken], 'darwin')
  assert.equal(mac.code, 'PERMISSION_DENIED')
  assert.equal(mac.details?.hostCode, 'FULL_DISK_ACCESS_REQUIRED')
  assert.deepEqual(mac.details?.i18nParams, { browsers: 'Chrome, Safari' })
  assert.equal(String(mac.details?.public?.warnings).split('\n').length, 3, '每个来源的原因都要带回')
  const listDenied = unreadableSourcesError(['Chrome: Permission denied; check file access permissions for ZTools in system privacy settings'], 'darwin')
  assert.deepEqual(listDenied.details?.i18nParams, { browsers: 'Chrome' })
  const win = unreadableSourcesError([chromeDenied], 'win32')
  assert.equal(win.code, 'PERMISSION_DENIED'); assert.equal(win.details?.hostCode, 'BOOKMARK_PERMISSION_DENIED')
  assert.match(toLocalizedPublicError(win, 'zh-CN').message, /文件读取权限/)
  const other = unreadableSourcesError([broken], 'darwin')
  assert.equal(other.code, 'FILE_ERROR'); assert.equal(other.details?.hostCode, 'BOOKMARK_SOURCES_UNREADABLE')
  assert.equal(other.details?.public?.warnings, broken)
  const many = unreadableSourcesError(Array.from({ length: 40 }, (_, i) => `Edge / P${i}: ${'x'.repeat(900)}`), 'darwin')
  const lines = String(many.details?.public?.warnings).split('\n')
  assert.equal(lines.length, 20); assert.ok(lines.every(line => line.length <= 500), '公开明细有条数与长度上限')
})

test('worker 整体失败文本拆回逐个来源原因：原因内含分号不误切，未知格式返回 null', () => {
  const text = 'Failed to read any browser bookmarks: Chrome / Default: Permission denied; check file access permissions for ZTools in system privacy settings; QQ Browser / Profile 1: Browser is updating bookmarks, please refresh later; Safari / Default: Permission denied; grant Full Disk Access to ZTools in System Settings > Privacy & Security, then reopen ZTools'
  assert.deepEqual(parseUnreadableWarnings(text), [
    'Chrome / Default: Permission denied; check file access permissions for ZTools in system privacy settings',
    'QQ Browser / Profile 1: Browser is updating bookmarks, please refresh later',
    'Safari / Default: Permission denied; grant Full Disk Access to ZTools in System Settings > Privacy & Security, then reopen ZTools'
  ])
  assert.equal(parseUnreadableWarnings('Bookmark reader worker exited unexpectedly'), null)
  assert.equal(parseUnreadableWarnings('Failed to read any browser bookmarks: '), null)
  assert.equal(parseUnreadableWarnings(''), null)
})

test('computeChromiumBookmarksChecksum 严格符合 Chromium MD5 算法（含中文 UTF-16LE 与三根顺序）', () => {
  const roots = {
    bookmark_bar: {
      id: '1',
      name: '书签栏',
      type: 'folder',
      children: [
        { id: '10', name: 'ZTools 官网', type: 'url', url: 'https://ztools.dev/' }
      ]
    },
    other: {
      id: '2',
      name: 'Other bookmarks',
      type: 'folder',
      children: []
    },
    synced: {
      id: '3',
      name: 'Mobile bookmarks',
      type: 'folder',
      children: [
        { id: '11', name: 'Docs', type: 'url', url: 'https://docs.ztools.dev' }
      ]
    }
  }
  const expected = createHash('md5')
    .update(Buffer.from('1', 'ascii'))
    .update(Buffer.from('书签栏', 'utf16le'))
    .update(Buffer.from('folder', 'ascii'))
    .update(Buffer.from('10', 'ascii'))
    .update(Buffer.from('ZTools 官网', 'utf16le'))
    .update(Buffer.from('url', 'ascii'))
    .update(Buffer.from('https://ztools.dev/', 'ascii'))
    .update(Buffer.from('2', 'ascii'))
    .update(Buffer.from('Other bookmarks', 'utf16le'))
    .update(Buffer.from('folder', 'ascii'))
    .update(Buffer.from('3', 'ascii'))
    .update(Buffer.from('Mobile bookmarks', 'utf16le'))
    .update(Buffer.from('folder', 'ascii'))
    .update(Buffer.from('11', 'ascii'))
    .update(Buffer.from('Docs', 'utf16le'))
    .update(Buffer.from('url', 'ascii'))
    .update(Buffer.from('https://docs.ztools.dev', 'ascii'))
    .digest('hex')
  assert.equal(computeChromiumBookmarksChecksum(roots), expected)
})

test('Chromium JSON 真实写回：create/update/delete、重算 checksum、nodeKey/availableSources 与 CAS/进程护栏', async () => {
  const f = fixture('win32')
  const file = put(
    chrome(f.env, 'Default'),
    JSON.stringify({
      checksum: 'stale',
      roots: {
        bookmark_bar: {
          children: [
            {
              date_added: '13374374400000000',
              guid: '11111111-1111-4111-8111-111111111111',
              id: '5',
              name: '旧标题',
              type: 'url',
              url: 'https://old.example.com/'
            }
          ],
          date_added: '13374374400000000',
          date_modified: '13374374400000000',
          guid: '00000000-0000-4000-8000-000000000001',
          id: '1',
          name: '书签栏',
          type: 'folder'
        },
        other: { children: [], id: '2', name: '其他书签', type: 'folder' },
        synced: { children: [], id: '3', name: '移动设备书签', type: 'folder' }
      },
      version: 1
    })
  )

  let browserRunning = false
  const service = new BrowserBookmarksService(f.env, 15000, () => browserRunning)

  try {
    // 1. 扫描验证 availableSources 与 nodeKey
    const initial = await service.scan({ operationId: 'init_1' }, caller, signal())
    assert.deepEqual(initial.availableSources, [
      { browser: 'chrome', browserLabel: 'Chrome', profile: 'Default' }
    ])
    assert.equal(initial.bookmarks.length, 1)
    assert.equal(initial.bookmarks[0]!.nodeKey, '11111111-1111-4111-8111-111111111111')

    // 2. 浏览器运行中拦截写回且文件零改动
    browserRunning = true
    const beforeBlocked = digest(file)
    await assert.rejects(
      service.mutate(
        {
          action: 'create',
          browser: 'chrome',
          profile: 'Default',
          title: '被拦截的书签',
          url: 'https://blocked.example.com/'
        },
        caller,
        signal()
      ),
      (err: unknown) =>
        (err as { code?: string; details?: { hostCode?: string } }).code === 'DATABASE_LOCKED' &&
        (err as { details?: { hostCode?: string } }).details?.hostCode === 'BROWSER_RUNNING'
    )
    assert.equal(digest(file), beforeBlocked)
    browserRunning = false

    // 3. create 新书签：id=6、guid 存在、checksum 精确重算
    const createdRes = await service.mutate(
      {
        action: 'create',
        browser: 'chrome',
        profile: 'Default',
        title: '新增文档',
        url: 'https://docs.ztools.dev/new'
      },
      caller,
      signal()
    )
    assert.equal(createdRes.success, true)
    assert.equal(createdRes.action, 'create')
    assert.equal(createdRes.affectedBrowser, 'chrome')
    assert.equal(createdRes.affectedProfile, 'Default')
    assert.ok(createdRes.bookmark?.nodeKey)
    assert.equal(createdRes.bookmark?.title, '新增文档')

    const afterCreateJson = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      checksum: string
      roots: Record<string, unknown> & {
        bookmark_bar: { children: Array<Record<string, unknown>>; date_modified: string }
      }
    }
    assert.equal(afterCreateJson.roots.bookmark_bar.children.length, 2)
    assert.equal(afterCreateJson.roots.bookmark_bar.children[1]!.id, '6')
    assert.match(String(afterCreateJson.roots.bookmark_bar.children[1]!.guid), /^[0-9a-f-]{36}$/i)
    assert.equal(
      afterCreateJson.checksum,
      computeChromiumBookmarksChecksum(afterCreateJson.roots)
    )

    // 4. CAS 校验失败（expectedUrl 不一致）必须抛 BOOKMARK_CONFLICT 且不改盘
    const beforeConflict = digest(file)
    await assert.rejects(
      service.mutate(
        {
          action: 'update',
          id: initial.bookmarks[0]!.id,
          nodeKey: initial.bookmarks[0]!.nodeKey,
          expectedUrl: 'https://mismatch.example.com/',
          title: '不应生效',
          url: 'https://new.example.com/'
        },
        caller,
        signal()
      ),
      (err: unknown) =>
        (err as { details?: { hostCode?: string } }).details?.hostCode === 'BOOKMARK_CONFLICT'
    )
    assert.equal(digest(file), beforeConflict)

    // 5. update 正常更新并重算 checksum
    const updatedRes = await service.mutate(
      {
        action: 'update',
        id: initial.bookmarks[0]!.id,
        nodeKey: initial.bookmarks[0]!.nodeKey,
        expectedUrl: 'https://old.example.com/',
        title: '新标题',
        url: 'https://updated.example.com/path'
      },
      caller,
      signal()
    )
    assert.equal(updatedRes.bookmark?.title, '新标题')
    assert.equal(updatedRes.bookmark?.url, 'https://updated.example.com/path')

    const afterUpdateJson = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      checksum: string
      roots: Record<string, unknown>
    }
    assert.equal(
      afterUpdateJson.checksum,
      computeChromiumBookmarksChecksum(afterUpdateJson.roots)
    )

    // 6. delete 删除第二条（刚创建的书签）并校验残留结果
    const deletedRes = await service.mutate(
      {
        action: 'delete',
        id: createdRes.bookmark!.id,
        nodeKey: createdRes.bookmark!.nodeKey,
        expectedUrl: 'https://docs.ztools.dev/new'
      },
      caller,
      signal()
    )
    assert.equal(deletedRes.action, 'delete')
    const rescanned = scanBrowserBookmarks(f.env)
    assert.equal(rescanned.bookmarks.length, 1)
    assert.equal(rescanned.bookmarks[0]!.url, 'https://updated.example.com/path')
  } finally {
    await service.stop()
    f.close()
  }
})

test('Firefox places.sqlite 真实写回：create/update（复用与新建 moz_places）/delete 与 position/foreign_count 维护', async () => {
  const f = fixture('win32')
  const file = path.join(f.env.appData, 'Mozilla', 'Firefox', 'Profiles', 'work.default', 'places.sqlite')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const initDb = new DatabaseSync(file)
  initDb.exec(`
    CREATE TABLE moz_places (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL,
      title TEXT,
      rev_host TEXT,
      visit_count INTEGER DEFAULT 0,
      hidden INTEGER DEFAULT 0,
      typed INTEGER DEFAULT 0,
      frecency INTEGER DEFAULT -1,
      guid TEXT,
      foreign_count INTEGER DEFAULT 0,
      url_hash INTEGER DEFAULT 0
    );
    CREATE TABLE moz_bookmarks (
      id INTEGER PRIMARY KEY,
      type INTEGER NOT NULL,
      fk INTEGER,
      parent INTEGER NOT NULL,
      position INTEGER DEFAULT 0,
      title TEXT,
      dateAdded INTEGER,
      lastModified INTEGER,
      guid TEXT,
      syncStatus INTEGER DEFAULT 1,
      syncChangeCounter INTEGER DEFAULT 1
    );
    INSERT INTO moz_bookmarks(id, type, fk, parent, position, title, dateAdded, lastModified, guid)
    VALUES
      (1, 2, NULL, 0, 0, '', 1730000000000000, 1730000000000000, 'root________'),
      (2, 2, NULL, 1, 0, '书签菜单', 1730000000000000, 1730000000000000, 'menu________'),
      (3, 2, NULL, 1, 1, '书签工具栏', 1730000000000000, 1730000000000000, 'toolbar_____');
    INSERT INTO moz_places(id, url, title, rev_host, guid, foreign_count)
    VALUES
      (10, 'https://first.example.org/', 'First', 'gro.elpmaxe.tsrif.', 'aaaaaaaaaaaa', 1),
      (11, 'https://shared.example.org/', 'Shared', 'gro.elpmaxe.derahs.', 'bbbbbbbbbbbb', 1);
    INSERT INTO moz_bookmarks(id, type, fk, parent, position, title, dateAdded, lastModified, guid, syncChangeCounter)
    VALUES
      (20, 1, 10, 3, 0, '第一条', 1730000000000000, 1730000000000000, 'bm0000000001', 1),
      (21, 1, 11, 3, 1, '第二条', 1730000000000000, 1730000000000000, 'bm0000000002', 1);
  `)
  initDb.close()

  const service = new BrowserBookmarksService(f.env, 15000, () => false)
  try {
    const scan1 = scanBrowserBookmarks(f.env)
    assert.equal(scan1.bookmarks.length, 2)
    assert.equal(scan1.bookmarks[0]!.nodeKey, '20')

    // 1. create：插入 toolbar_____ 末尾 position = 2，写入 rev_host/guid/foreign_count=1
    const created = await service.mutate(
      {
        action: 'create',
        browser: 'firefox',
        profile: 'work.default',
        title: '新建火狐书签',
        url: 'https://new.firefox.test/docs'
      },
      caller,
      signal()
    )
    assert.equal(created.bookmark?.title, '新建火狐书签')
    assert.equal(created.bookmark?.folderBreadcrumb, '书签工具栏')

    // 2. update：把第 1 条改向已存在的 https://shared.example.org/（应复用 place id=11，11.foreign_count 变为 2，10.foreign_count 变为 0）
    const updated = await service.mutate(
      {
        action: 'update',
        id: scan1.bookmarks[0]!.id,
        nodeKey: scan1.bookmarks[0]!.nodeKey,
        expectedUrl: 'https://first.example.org/',
        title: '改向共享地址',
        url: 'https://shared.example.org/'
      },
      caller,
      signal()
    )
    assert.equal(updated.bookmark?.url, 'https://shared.example.org/')

    // 3. delete：删掉 position=0 的第 1 条（id=20），同目录兄弟 position 应自动前移，且 place id=11 的 foreign_count 减回 1
    await service.mutate(
      {
        action: 'delete',
        id: updated.bookmark!.id,
        nodeKey: updated.bookmark!.nodeKey,
        expectedUrl: 'https://shared.example.org/'
      },
      caller,
      signal()
    )

    const checkDb = new DatabaseSync(file, { readOnly: true })
    try {
      const places = checkDb.prepare('SELECT id, url, rev_host, foreign_count, guid FROM moz_places ORDER BY id').all() as Array<{
        id: number; url: string; rev_host: string; foreign_count: number; guid: string
      }>
      const p10 = places.find((p) => p.id === 10)!
      const p11 = places.find((p) => p.id === 11)!
      const pNew = places.find((p) => p.url === 'https://new.firefox.test/docs')!
      assert.equal(p10.foreign_count, 0)
      assert.equal(p11.foreign_count, 1)
      assert.equal(pNew.foreign_count, 1)
      assert.equal(pNew.rev_host, 'tset.xoferif.wen.')
      assert.equal(pNew.guid.length, 12)

      const remaining = checkDb
        .prepare('SELECT id, position, title FROM moz_bookmarks WHERE parent = 3 ORDER BY position')
        .all() as Array<{ id: number; position: number; title: string }>
      assert.equal(remaining.length, 2)
      assert.equal(remaining[0]!.id, 21)
      assert.equal(remaining[0]!.position, 0)
      assert.equal(remaining[1]!.title, '新建火狐书签')
      assert.equal(remaining[1]!.position, 1)
    } finally {
      checkDb.close()
    }
  } finally {
    await service.stop()
    f.close()
  }
})

test('书签写回参数校验与异常路径：非法协议、未知字段、不存在来源均被安全拒绝', async () => {
  for (const bad of [
    null,
    {},
    { action: 'drop' },
    { action: 'create', browser: 'chrome', profile: 'Default', title: 'x', url: 'javascript:alert(1)' },
    { action: 'create', browser: 'chrome', profile: 'Default', title: '', url: 'https://a.com' },
    { action: 'create', browser: 'chrome', profile: 'Default', title: 'x', url: 'https://a.com', file: '/etc/passwd' },
    { action: 'delete', id: 'bad-id', expectedUrl: 'https://a.com' }
  ]) {
    assert.throws(() => validateBookmarkMutateRequest(bad))
  }

  const f = fixture('win32')
  const service = new BrowserBookmarksService(f.env, 15000, () => false)
  try {
    await assert.rejects(
      service.mutate(
        {
          action: 'create',
          browser: 'chrome',
          profile: 'NonExistent',
          title: '不存在',
          url: 'https://example.com/'
        },
        caller,
        signal()
      ),
      (err: unknown) =>
        (err as { code?: string; details?: { hostCode?: string } }).code === 'FILE_NOT_FOUND' &&
        (err as { details?: { hostCode?: string } }).details?.hostCode === 'BOOKMARK_SOURCE_NOT_FOUND'
    )
  } finally {
    await service.stop()
    f.close()
  }
})

test('书签发现覆盖 Arc、Vivaldi、Opera 与 Opera GX（Windows 与 macOS）', () => {
  const win = fixture('win32')
  try {
    put(path.join(win.env.localAppData, 'Arc', 'User Data', 'Default', 'Bookmarks'), JSON.stringify(tree(1)))
    put(path.join(win.env.localAppData, 'Vivaldi', 'User Data', 'Default', 'Bookmarks'), JSON.stringify(tree(1)))
    put(path.join(win.env.appData, 'Opera Software', 'Opera Stable', 'Bookmarks'), JSON.stringify(tree(1)))
    put(path.join(win.env.appData, 'Opera Software', 'Opera GX Stable', 'Bookmarks'), JSON.stringify(tree(1)))

    const discovered = discoverBookmarks(win.env)
    const labels = discovered.sources.map((s) => s.browserLabel).sort()
    assert.deepEqual(labels, ['Arc', 'Opera', 'Opera GX', 'Vivaldi'])
  } finally {
    win.close()
  }

  const mac = fixture('darwin')
  try {
    const support = path.join(mac.env.home, 'Library', 'Application Support')
    put(path.join(support, 'Arc', 'User Data', 'Default', 'Bookmarks'), JSON.stringify(tree(1)))
    put(path.join(support, 'Vivaldi', 'Default', 'Bookmarks'), JSON.stringify(tree(1)))
    put(path.join(support, 'com.operasoftware.Opera', 'Bookmarks'), JSON.stringify(tree(1)))
    put(path.join(support, 'com.operasoftware.OperaGX', 'Bookmarks'), JSON.stringify(tree(1)))

    const discovered = discoverBookmarks(mac.env)
    const labels = discovered.sources.map((s) => s.browserLabel).sort()
    assert.deepEqual(labels, ['Arc', 'Opera', 'Opera GX', 'Vivaldi'])
  } finally {
    mac.close()
  }
})
