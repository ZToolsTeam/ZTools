import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { createHash } from 'node:crypto'
import {
  MAX_HISTORY_LIMIT,
  validateBrowserHistoryCancel,
  validateBrowserHistoryMutate,
  validateBrowserHistoryQuery
} from '../../src/contracts/browser-history.js'
import {
  BrowserHistoryService,
  SAFARI_EPOCH_OFFSET_SEC,
  WEBKIT_EPOCH_OFFSET_MS,
  chromiumWebKitUsToUnixMs,
  discoverHistorySources,
  firefoxUsToUnixMs,
  safariCoreDataSecToUnixMs,
  withSnapshotDatabaseCopy,
  type BrowserHistoryEnvironment
} from '../../src/main/services/browser-history-service.js'

const CALLER: CallerIdentity = {
  type: 'plugin',
  webContentsId: 101,
  pluginId: 'browser-history',
  pluginInstanceId: 'inst-1'
}

function makeTempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function unixMsToWebKitUs(unixMs: number): bigint {
  return (BigInt(unixMs) + BigInt(WEBKIT_EPOCH_OFFSET_MS)) * 1000n
}

function unixMsToSafariSec(unixMs: number): number {
  return unixMs / 1000 - SAFARI_EPOCH_OFFSET_SEC
}

test('三种浏览器时间戳换算精确到毫秒并拒绝非法值', () => {
  const sampleMs = Date.UTC(2026, 4, 15, 12, 30, 45)
  assert.equal(chromiumWebKitUsToUnixMs(unixMsToWebKitUs(sampleMs)), sampleMs)
  assert.equal(firefoxUsToUnixMs(sampleMs * 1000), sampleMs)
  assert.equal(safariCoreDataSecToUnixMs(unixMsToSafariSec(sampleMs)), sampleMs)

  // 非法/零/负值均返回 null
  assert.equal(chromiumWebKitUsToUnixMs(0), null)
  assert.equal(chromiumWebKitUsToUnixMs(-1), null)
  assert.equal(firefoxUsToUnixMs(Number.NaN), null)
  assert.equal(safariCoreDataSecToUnixMs(0), null)
})

test('参数校验拒绝非法 limit（含 0 / 超过 500）、未知字段与非法控制字符', () => {
  const defaults = validateBrowserHistoryQuery({})
  assert.equal(defaults.browser, 'all')
  assert.equal(defaults.timeRange, '7d')
  assert.equal(defaults.limit, 200)

  assert.throws(() => validateBrowserHistoryQuery({ limit: 0 }))
  assert.throws(() => validateBrowserHistoryQuery({ limit: -5 }))
  assert.throws(() => validateBrowserHistoryQuery({ limit: MAX_HISTORY_LIMIT + 1 }))
  assert.throws(() => validateBrowserHistoryQuery({ browser: 'unknown' }))
  assert.throws(() => validateBrowserHistoryQuery({ timeRange: '90d' }))
  assert.throws(() => validateBrowserHistoryQuery({ query: 'abc\u0000def' }))
  assert.throws(() => validateBrowserHistoryQuery({ unknownField: 1 }))

  assert.doesNotThrow(() => validateBrowserHistoryCancel({ operationId: 'op_123' }))
  assert.throws(() => validateBrowserHistoryCancel({ operationId: '' }))
})

test('真实 Chromium WAL 数据库：连带复制 -wal/-shm 读出未 checkpoint 最新记录，且查完零临时目录残留', async () => {
  const root = makeTempRoot('ztools-hist-wal-')
  const tempDir = path.join(root, 'isolated-tmp')
  const localAppData = path.join(root, 'LocalAppData')
  const appData = path.join(root, 'AppData')
  const chromeProfile = path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default')
  fs.mkdirSync(chromeProfile, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const nowMs = Date.UTC(2026, 4, 20, 10, 0, 0)
  const oldMs = nowMs - 2 * 60 * 60 * 1000
  const freshWalMs = nowMs - 5 * 60 * 1000
  const historyDbPath = path.join(chromeProfile, 'History')

  // 持有活动写入连接并禁用自动 checkpoint，确保 freshWalMs 记录仅停留在 History-wal 中
  const writerDb = new DatabaseSync(historyDbPath)
  try {
    writerDb.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;')
    writerDb.exec(`
      CREATE TABLE urls (
        id INTEGER PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        visit_count INTEGER NOT NULL,
        last_visit_time INTEGER NOT NULL
      );
    `)
    writerDb
      .prepare('INSERT INTO urls (id, url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?, ?)')
      .run(1, 'https://example.com/base', 'Base Page', 3, unixMsToWebKitUs(oldMs))
    writerDb.exec('PRAGMA wal_checkpoint(TRUNCATE);')

    // 写入一条仅留在 WAL 文件中的最新浏览记录（不 checkpoint）
    writerDb
      .prepare('INSERT INTO urls (id, url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?, ?)')
      .run(2, 'https://ztools.dev/wal-fresh', 'Fresh WAL Visit', 1, unixMsToWebKitUs(freshWalMs))
    // 顺便插入一条非 http 协议地址，验证被协议白名单过滤
    writerDb
      .prepare('INSERT INTO urls (id, url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?, ?)')
      .run(3, 'javascript:alert(1)', 'Bad Scheme', 1, unixMsToWebKitUs(freshWalMs))

    assert.equal(fs.existsSync(`${historyDbPath}-wal`), true, '应已生成真实 -wal 伴生文件')

    const env: BrowserHistoryEnvironment = {
      platform: 'win32',
      home: root,
      localAppData,
      appData,
      tempDir
    }
    const service = new BrowserHistoryService({ environment: env, now: () => nowMs })
    const res = await service.query({ timeRange: '24h', limit: 20 }, CALLER, new AbortController().signal)

    assert.equal(res.success, true)
    assert.equal(res.sourcesRead, 1)
    assert.deepEqual(res.browsersDetected, ['chrome'])
    assert.equal(res.items.length, 2)
    assert.equal(res.items[0]!.url, 'https://ztools.dev/wal-fresh')
    assert.equal(res.items[0]!.visitedAt, freshWalMs)
    assert.equal(res.items[1]!.url, 'https://example.com/base')
    assert.equal(res.items[1]!.visitedAt, oldMs)

    // 查完必须零临时目录残留
    const leftovers = fs.readdirSync(tempDir)
    assert.deepEqual(leftovers, [], '临时目录必须零残留')
  } finally {
    writerDb.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('多浏览器（Chrome / Firefox / Safari）混合查询、关键词与时间范围筛选、损坏库明确告警', async () => {
  const root = makeTempRoot('ztools-hist-multi-')
  const tempDir = path.join(root, 'tmp')
  const home = path.join(root, 'home')
  const support = path.join(home, 'Library', 'Application Support')

  const chromeDir = path.join(support, 'Google', 'Chrome', 'Profile 1')
  const edgeDir = path.join(support, 'Microsoft Edge', 'Default')
  const ffDir = path.join(support, 'Firefox', 'Profiles', 'abcd.default-release')
  const safariDir = path.join(home, 'Library', 'Safari')

  for (const dir of [chromeDir, edgeDir, ffDir, safariDir, tempDir]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const nowMs = Date.UTC(2026, 4, 20, 12, 0, 0)
  const within24h = nowMs - 3 * 60 * 60 * 1000
  const within7d = nowMs - 3 * 24 * 60 * 60 * 1000
  const olderThan30d = nowMs - 45 * 24 * 60 * 60 * 1000

  // 1. 构造 Chrome 历史库
  const chromeDb = new DatabaseSync(path.join(chromeDir, 'History'))
  chromeDb.exec(`
    CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);
  `)
  chromeDb
    .prepare('INSERT INTO urls VALUES (?, ?, ?, ?, ?)')
    .run(1, 'https://docs.ztools.dev/chrome', 'Chrome Architecture Guide', 5, unixMsToWebKitUs(within24h))
  chromeDb
    .prepare('INSERT INTO urls VALUES (?, ?, ?, ?, ?)')
    .run(2, 'https://archive.example.org/old', 'Very Old Article', 1, unixMsToWebKitUs(olderThan30d))
  chromeDb.close()

  // 2. 构造损坏的 Edge 历史库（非 SQLite 文件）
  fs.writeFileSync(path.join(edgeDir, 'History'), 'not-a-valid-sqlite-database', 'utf8')

  // 3. 构造 Firefox places.sqlite
  const ffDb = new DatabaseSync(path.join(ffDir, 'places.sqlite'))
  ffDb.exec(`
    CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);
  `)
  ffDb
    .prepare('INSERT INTO moz_places VALUES (?, ?, ?, ?, ?)')
    .run(10, 'https://developer.mozilla.org/en-US/docs/Web', 'MDN Web Docs', 12, within7d * 1000)
  ffDb.close()

  // 4. 构造 Safari History.db（history_items + history_visits）
  const safariDb = new DatabaseSync(path.join(safariDir, 'History.db'))
  safariDb.exec(`
    CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER);
    CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, title TEXT, visit_time REAL);
  `)
  safariDb.prepare('INSERT INTO history_items VALUES (?, ?, ?)').run(100, 'https://webkit.org/blog/', 4)
  safariDb
    .prepare('INSERT INTO history_visits VALUES (?, ?, ?, ?)')
    .run(1, 100, 'WebKit Blog', unixMsToSafariSec(within24h + 60_000))
  safariDb.close()

  try {
    const env: BrowserHistoryEnvironment = {
      platform: 'darwin',
      home,
      localAppData: home,
      appData: home,
      tempDir
    }
    const service = new BrowserHistoryService({ environment: env, now: () => nowMs })

    // 查 7 天内全部浏览器
    const all7d = await service.query({ timeRange: '7d', limit: 50 }, CALLER, new AbortController().signal)
    assert.equal(all7d.sourcesRead, 3)
    assert.equal(all7d.items.length, 3)
    // 顺序应按 visitedAt 降序：Safari -> Chrome -> Firefox
    assert.equal(all7d.items[0]!.browser, 'safari')
    assert.equal(all7d.items[0]!.visitedAt, within24h + 60_000)
    assert.equal(all7d.items[1]!.browser, 'chrome')
    assert.equal(all7d.items[1]!.visitedAt, within24h)
    assert.equal(all7d.items[2]!.browser, 'firefox')
    assert.equal(all7d.items[2]!.visitedAt, within7d)

    // 损坏库必须产出明确的 DATABASE_CORRUPT 告警
    assert.equal(
      all7d.permissionWarnings.some((w) => w.browser === 'edge' && w.code === 'DATABASE_CORRUPT'),
      true
    )

    // 关键词 + domain: 筛选
    const domainRes = await service.query(
      { query: 'domain:mozilla.org mdn', timeRange: '30d' },
      CALLER,
      new AbortController().signal
    )
    assert.equal(domainRes.items.length, 1)
    assert.equal(domainRes.items[0]!.browser, 'firefox')

    // timeRange=all 包含 45 天前的记录
    const allRes = await service.query(
      { browser: 'chrome', timeRange: 'all' },
      CALLER,
      new AbortController().signal
    )
    assert.equal(allRes.items.length, 2)

    assert.deepEqual(fs.readdirSync(tempDir), [], '所有查询结束后临时目录必须清空')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('macOS Safari 出现 EPERM/EACCES 时在 permissionWarnings 返回完全磁盘访问指引', async () => {
  const root = makeTempRoot('ztools-hist-safari-perm-')
  const tempDir = path.join(root, 'tmp')
  const home = path.join(root, 'home')
  const safariDir = path.join(home, 'Library', 'Safari')
  fs.mkdirSync(safariDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })
  const safariDb = path.join(safariDir, 'History.db')
  fs.writeFileSync(safariDb, 'placeholder', 'utf8')

  const origCopyFileSync = fs.copyFileSync
  const env: BrowserHistoryEnvironment = {
    platform: 'darwin',
    home,
    localAppData: home,
    appData: home,
    tempDir
  }

  try {
    // 模拟 macOS TCC 阻止读取 ~/Library/Safari/History.db 返回 EPERM
    ;(fs as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = ((src: fs.PathLike, dest: fs.PathLike) => {
      if (String(src).endsWith('History.db')) {
        const err = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
        throw err
      }
      return origCopyFileSync(src, dest)
    }) as typeof fs.copyFileSync

    const service = new BrowserHistoryService({ environment: env })
    const result = await service.query({ browser: 'safari', timeRange: 'all' }, CALLER, new AbortController().signal)

    assert.equal(result.items.length, 0)
    assert.equal(result.sourcesRead, 0)
    const safariWarn = result.permissionWarnings.find(
      (w) => w.browser === 'safari' && w.code === 'FULL_DISK_ACCESS_REQUIRED'
    )
    assert.ok(safariWarn, '必须返回 FULL_DISK_ACCESS_REQUIRED 结构化权限告警')
    assert.match(safariWarn.guidance ?? '', /Full Disk Access/i)
    assert.deepEqual(fs.readdirSync(tempDir), [], '权限失败路径同样不能残留临时目录')
  } finally {
    ;(fs as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = origCopyFileSync
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('withSnapshotDatabaseCopy 读取抛出异常时 finally 仍彻底删除临时副本', () => {
  const root = makeTempRoot('ztools-hist-cleanup-')
  const tempDir = path.join(root, 'tmp')
  const dbPath = path.join(root, 'History')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY);')
  db.close()

  try {
    assert.throws(
      () =>
        withSnapshotDatabaseCopy(dbPath, tempDir, 10 * 1024 * 1024, () => {
          throw new Error('simulated query failure')
        }),
      /simulated query failure/
    )
    assert.deepEqual(fs.readdirSync(tempDir), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('已取消的 AbortSignal 立即拒绝查询', async () => {
  const root = makeTempRoot('ztools-hist-abort-')
  try {
    const service = new BrowserHistoryService({
      environment: { platform: 'win32', home: root, localAppData: root, appData: root, tempDir: root }
    })
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () => service.query({ timeRange: '24h' }, CALLER, controller.signal),
      /cancelled/i
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('macOS 上 Chrome 被 TCC 拒绝同样返回完全磁盘访问指引；Windows 权限被拒保持通用 PERMISSION_DENIED；其他来源不受影响', async () => {
  for (const platform of ['darwin', 'win32'] as const) {
    const root = makeTempRoot(`ztools-hist-chrome-perm-${platform}-`)
    const tempDir = path.join(root, 'tmp')
    const home = path.join(root, 'home')
    const local = path.join(root, 'Local')
    fs.mkdirSync(tempDir, { recursive: true })
    const chromeRoot = platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Google', 'Chrome')
      : path.join(local, 'Google', 'Chrome', 'User Data')
    const chromeDb = path.join(chromeRoot, 'Default', 'History')
    fs.mkdirSync(path.dirname(chromeDb), { recursive: true })
    fs.writeFileSync(chromeDb, 'placeholder', 'utf8')
    const origCopyFileSync = fs.copyFileSync
    const env: BrowserHistoryEnvironment = { platform, home, localAppData: local, appData: path.join(root, 'Roaming'), tempDir }
    try {
      ;(fs as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = ((src: fs.PathLike, dest: fs.PathLike) => {
        if (String(src).endsWith(path.join('Chrome', 'Default', 'History')) || String(src).endsWith(path.join('User Data', 'Default', 'History'))) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
        }
        return origCopyFileSync(src, dest)
      }) as typeof fs.copyFileSync
      const service = new BrowserHistoryService({ environment: env })
      const result = await service.query({ browser: 'all', timeRange: 'all' }, CALLER, new AbortController().signal)
      const chromeWarn = result.permissionWarnings.find(w => w.browser === 'chrome')
      assert.ok(chromeWarn, `${platform}: Chrome 被拒必须返回结构化告警`)
      if (platform === 'darwin') {
        assert.equal(chromeWarn.code, 'FULL_DISK_ACCESS_REQUIRED')
        assert.match(chromeWarn.guidance ?? '', /Full Disk Access/)
        assert.doesNotMatch(chromeWarn.guidance ?? '', /Safari/, '指引不能只针对 Safari')
      } else {
        assert.equal(chromeWarn.code, 'PERMISSION_DENIED')
        assert.equal(chromeWarn.guidance, undefined)
      }
      assert.deepEqual(fs.readdirSync(tempDir), [])
    } finally {
      ;(fs as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = origCopyFileSync
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test('多浏览器查询支持 browsers 白名单与 perBrowserLimit 分组配额（保留 totalMatched）', async () => {
  const root = makeTempRoot('ztools-hist-per-browser-')
  const tempDir = path.join(root, 'tmp')
  const localAppData = path.join(root, 'LocalAppData')
  const appData = path.join(root, 'AppData')
  const chromeDir = path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default')
  const edgeDir = path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Default')
  const ffDir = path.join(appData, 'Mozilla', 'Firefox', 'Profiles', 'p1.default')
  for (const dir of [chromeDir, edgeDir, ffDir, tempDir]) fs.mkdirSync(dir, { recursive: true })

  const nowMs = Date.UTC(2026, 4, 20, 12, 0, 0)
  const chromeDb = new DatabaseSync(path.join(chromeDir, 'History'))
  chromeDb.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);')
  for (let i = 1; i <= 4; i++) {
    chromeDb.prepare('INSERT INTO urls VALUES (?, ?, ?, ?, ?)').run(i, `https://chrome.test/${i}`, `Chrome ${i}`, 1, unixMsToWebKitUs(nowMs - i * 1000))
  }
  chromeDb.close()

  const edgeDb = new DatabaseSync(path.join(edgeDir, 'History'))
  edgeDb.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);')
  for (let i = 1; i <= 3; i++) {
    edgeDb.prepare('INSERT INTO urls VALUES (?, ?, ?, ?, ?)').run(i, `https://edge.test/${i}`, `Edge ${i}`, 1, unixMsToWebKitUs(nowMs - i * 10_000))
  }
  edgeDb.close()

  const ffDb = new DatabaseSync(path.join(ffDir, 'places.sqlite'))
  ffDb.exec('CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER);')
  for (let i = 1; i <= 3; i++) {
    ffDb.prepare('INSERT INTO moz_places VALUES (?, ?, ?, ?, ?)').run(i, `https://ff.test/${i}`, `FF ${i}`, 1, (nowMs - i * 100_000) * 1000)
  }
  ffDb.close()

  try {
    const service = new BrowserHistoryService({
      environment: { platform: 'win32', home: root, localAppData, appData, tempDir },
      now: () => nowMs
    })
    const res = await service.query(
      { browsers: ['chrome', 'firefox'], perBrowserLimit: 2, timeRange: '24h' },
      CALLER,
      new AbortController().signal
    )
    assert.equal(res.totalMatched, 7)
    assert.equal(res.items.length, 4)
    assert.equal(res.items.filter((i) => i.browser === 'chrome').length, 2)
    assert.equal(res.items.filter((i) => i.browser === 'firefox').length, 2)
    assert.equal(res.items.filter((i) => i.browser === 'edge').length, 0)
    // 确认结果合并后按 visitedAt 降序
    for (let i = 1; i < res.items.length; i++) {
      assert.ok(res.items[i - 1]!.visitedAt >= res.items[i]!.visitedAt)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Chromium History 真实写回：update/delete/deleteByDomain、子表级联清理、URL 冲突与进程护栏', async () => {
  const root = makeTempRoot('ztools-hist-chrome-mutate-')
  const tempDir = path.join(root, 'tmp')
  const localAppData = path.join(root, 'LocalAppData')
  const appData = path.join(root, 'AppData')
  const chromeDir = path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Default')
  fs.mkdirSync(chromeDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const nowMs = Date.UTC(2026, 4, 20, 12, 0, 0)
  const historyPath = path.join(chromeDir, 'History')
  const db = new DatabaseSync(historyPath)
  db.exec(`
    CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, title TEXT NOT NULL, visit_count INTEGER NOT NULL, last_visit_time INTEGER NOT NULL);
    CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER NOT NULL REFERENCES urls(id));
    CREATE TABLE visit_source (id INTEGER PRIMARY KEY REFERENCES visits(id), source INTEGER);
    CREATE TABLE keyword_search_terms (keyword_id INTEGER, url_id INTEGER REFERENCES urls(id), term TEXT);
    CREATE TABLE content_annotations (visit_id INTEGER PRIMARY KEY REFERENCES visits(id), annotation TEXT);
    CREATE TABLE context_annotations (visit_id INTEGER PRIMARY KEY REFERENCES visits(id), context TEXT);
    CREATE TABLE segments (id INTEGER PRIMARY KEY, name TEXT, url_id INTEGER REFERENCES urls(id));
  `)
  db.prepare('INSERT INTO urls VALUES (?, ?, ?, ?, ?)').run(1, 'https://alpha.example.com/a', 'Alpha A', 2, unixMsToWebKitUs(nowMs - 1000))
  db.prepare('INSERT INTO urls VALUES (?, ?, ?, ?, ?)').run(2, 'https://alpha.example.com/b', 'Alpha B', 1, unixMsToWebKitUs(nowMs - 2000))
  db.prepare('INSERT INTO urls VALUES (?, ?, ?, ?, ?)').run(3, 'https://sub.alpha.example.com/c', 'Sub Alpha', 1, unixMsToWebKitUs(nowMs - 3000))
  db.prepare('INSERT INTO urls VALUES (?, ?, ?, ?, ?)').run(4, 'https://keep.example.org/k', 'Keep', 3, unixMsToWebKitUs(nowMs - 4000))
  for (const id of [1, 2, 3, 4]) {
    db.prepare('INSERT INTO visits VALUES (?, ?)').run(id * 10, id)
    db.prepare('INSERT INTO visit_source VALUES (?, 0)').run(id * 10)
    db.prepare('INSERT INTO keyword_search_terms VALUES (1, ?, ?)').run(id, 'term')
    db.prepare('INSERT INTO content_annotations VALUES (?, ?)').run(id * 10, 'ann')
    db.prepare('INSERT INTO context_annotations VALUES (?, ?)').run(id * 10, 'ctx')
    db.prepare('INSERT INTO segments VALUES (?, ?, ?)').run(id * 100, `seg_${id}`, id)
  }
  db.close()

  let running = false
  const env: BrowserHistoryEnvironment = { platform: 'win32', home: root, localAppData, appData, tempDir }
  const service = new BrowserHistoryService({
    environment: env,
    now: () => nowMs,
    processChecker: () => running
  })

  try {
    const initial = await service.query({ timeRange: 'all' }, CALLER, new AbortController().signal)
    const item1 = initial.items.find((i) => i.url === 'https://alpha.example.com/a')!
    const item4 = initial.items.find((i) => i.url === 'https://keep.example.org/k')!

    // 1. 浏览器运行中拦截写入且数据库字节零变化
    running = true
    const beforeHash = createHash('sha256').update(fs.readFileSync(historyPath)).digest('hex')
    await assert.rejects(
      service.mutate(
        { action: 'delete', id: item1.id, expectedUrl: item1.url },
        CALLER,
        new AbortController().signal
      ),
      (err: unknown) =>
        (err as { code?: string; details?: { hostCode?: string } }).code === 'DATABASE_LOCKED' &&
        (err as { details?: { hostCode?: string } }).details?.hostCode === 'BROWSER_RUNNING'
    )
    assert.equal(createHash('sha256').update(fs.readFileSync(historyPath)).digest('hex'), beforeHash)
    running = false

    // 2. CAS 校验失败抛出 HISTORY_CONFLICT
    await assert.rejects(
      service.mutate(
        { action: 'delete', id: item1.id, expectedUrl: 'https://wrong.example.com/' },
        CALLER,
        new AbortController().signal
      ),
      (err: unknown) =>
        (err as { details?: { hostCode?: string } }).details?.hostCode === 'HISTORY_CONFLICT'
    )

    // 3. update 改为已存在 URL 抛出 HISTORY_URL_CONFLICT
    await assert.rejects(
      service.mutate(
        {
          action: 'update',
          id: item1.id,
          expectedUrl: item1.url,
          title: 'Dup',
          url: 'https://alpha.example.com/b'
        },
        CALLER,
        new AbortController().signal
      ),
      (err: unknown) =>
        (err as { details?: { hostCode?: string } }).details?.hostCode === 'HISTORY_URL_CONFLICT'
    )

    // 4. 正常 update 标题与网址
    const upd = await service.mutate(
      {
        action: 'update',
        id: item1.id,
        expectedUrl: item1.url,
        title: 'Updated Alpha',
        url: 'https://alpha.example.com/a-v2'
      },
      CALLER,
      new AbortController().signal
    )
    assert.equal(upd.affectedCount, 1)

    // 5. delete 单条（id=4）级联清理全部关联子表
    const delOne = await service.mutate(
      { action: 'delete', id: item4.id, expectedUrl: item4.url },
      CALLER,
      new AbortController().signal
    )
    assert.equal(delOne.affectedCount, 1)

    // 6. deleteByDomain 精确按 alpha.example.com 删除（保留 sub.alpha.example.com）
    const delDomain = await service.mutate(
      { action: 'deleteByDomain', browser: 'chrome', hostname: 'alpha.example.com' },
      CALLER,
      new AbortController().signal
    )
    assert.equal(delDomain.affectedCount, 2)

    const verifyDb = new DatabaseSync(historyPath, { readOnly: true })
    try {
      const urls = verifyDb.prepare('SELECT id, url FROM urls').all() as Array<{ id: number; url: string }>
      assert.equal(urls.length, 1)
      assert.equal(urls[0]!.url, 'https://sub.alpha.example.com/c')
      assert.equal((verifyDb.prepare('SELECT COUNT(*) AS c FROM visits').get() as { c: number }).c, 1)
      assert.equal((verifyDb.prepare('SELECT COUNT(*) AS c FROM visit_source').get() as { c: number }).c, 1)
      assert.equal((verifyDb.prepare('SELECT COUNT(*) AS c FROM keyword_search_terms').get() as { c: number }).c, 1)
      assert.equal((verifyDb.prepare('SELECT COUNT(*) AS c FROM content_annotations').get() as { c: number }).c, 1)
      assert.equal((verifyDb.prepare('SELECT COUNT(*) AS c FROM context_annotations').get() as { c: number }).c, 1)
      assert.equal((verifyDb.prepare('SELECT COUNT(*) AS c FROM segments').get() as { c: number }).c, 1)
    } finally {
      verifyDb.close()
    }
  } finally {
    await service.stop()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Firefox places.sqlite 历史写回严格保护被书签引用的记录（foreign_count > 0 绝不删或改坏书签）', async () => {
  const root = makeTempRoot('ztools-hist-ff-bookmark-protect-')
  const tempDir = path.join(root, 'tmp')
  const appData = path.join(root, 'AppData')
  const ffDir = path.join(appData, 'Mozilla', 'Firefox', 'Profiles', 'main.default')
  fs.mkdirSync(ffDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const nowMs = Date.UTC(2026, 4, 20, 12, 0, 0)
  const dbPath = path.join(ffDir, 'places.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE moz_places (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL UNIQUE,
      title TEXT,
      rev_host TEXT,
      visit_count INTEGER DEFAULT 0,
      hidden INTEGER DEFAULT 0,
      typed INTEGER DEFAULT 0,
      frecency INTEGER DEFAULT -1,
      last_visit_date INTEGER,
      guid TEXT,
      foreign_count INTEGER DEFAULT 0,
      url_hash INTEGER DEFAULT 0
    );
    CREATE TABLE moz_bookmarks (
      id INTEGER PRIMARY KEY,
      type INTEGER NOT NULL,
      fk INTEGER REFERENCES moz_places(id),
      parent INTEGER NOT NULL,
      title TEXT
    );
    CREATE TABLE moz_historyvisits (
      id INTEGER PRIMARY KEY,
      place_id INTEGER NOT NULL REFERENCES moz_places(id),
      visit_date INTEGER
    );
    INSERT INTO moz_places(id, url, title, rev_host, visit_count, last_visit_date, guid, foreign_count) VALUES
      (1, 'https://shared.ff.test/bookmarked-1', 'Bookmarked 1', 'tset.ff.derahs.', 5, ${nowMs * 1000}, 'guid00000001', 1),
      (2, 'https://shared.ff.test/bookmarked-2', 'Bookmarked 2', 'tset.ff.derahs.', 3, ${(nowMs - 1000) * 1000}, 'guid00000002', 1),
      (3, 'https://shared.ff.test/history-only', 'History Only', 'tset.ff.derahs.', 2, ${(nowMs - 2000) * 1000}, 'guid00000003', 0),
      (4, 'https://plain.ff.test/editable', 'Plain Editable', 'tset.ff.nialp.', 4, ${(nowMs - 3000) * 1000}, 'guid00000004', 0);
    INSERT INTO moz_bookmarks(id, type, fk, parent, title) VALUES
      (10, 1, 1, 0, '重要书签1'),
      (11, 1, 2, 0, '重要书签2');
    INSERT INTO moz_historyvisits(id, place_id, visit_date) VALUES
      (100, 1, ${nowMs * 1000}),
      (101, 2, ${(nowMs - 1000) * 1000}),
      (102, 3, ${(nowMs - 2000) * 1000}),
      (103, 4, ${(nowMs - 3000) * 1000});
  `)
  db.close()

  const service = new BrowserHistoryService({
    environment: { platform: 'win32', home: root, localAppData: root, appData, tempDir },
    now: () => nowMs,
    processChecker: () => false
  })

  try {
    const initial = await service.query({ timeRange: 'all' }, CALLER, new AbortController().signal)
    const bm1 = initial.items.find((i) => i.url === 'https://shared.ff.test/bookmarked-1')!
    const plain = initial.items.find((i) => i.url === 'https://plain.ff.test/editable')!

    // 1. 修改被书签引用记录的 URL：必须保留原 moz_places(id=1) 的 URL 给书签，并将历史访问迁移到新行
    await service.mutate(
      {
        action: 'update',
        id: bm1.id,
        expectedUrl: bm1.url,
        title: 'Migrated History',
        url: 'https://migrated.ff.test/new-url'
      },
      CALLER,
      new AbortController().signal
    )

    // 2. 修改未被书签引用记录的 URL：直接原地更新且更新 rev_host
    await service.mutate(
      {
        action: 'update',
        id: plain.id,
        expectedUrl: plain.url,
        title: 'Plain Updated',
        url: 'https://plain2.ff.test/edited'
      },
      CALLER,
      new AbortController().signal
    )

    // 3. 按域名 shared.ff.test 删除历史：书签行 id=2 仅清零历史不删行，纯历史行 id=3 物理删除
    const delDomain = await service.mutate(
      { action: 'deleteByDomain', browser: 'firefox', hostname: 'shared.ff.test' },
      CALLER,
      new AbortController().signal
    )
    assert.equal(delDomain.affectedCount, 2)

    const verify = new DatabaseSync(dbPath, { readOnly: true })
    try {
      // 书签 10、11 所指向的 moz_places 行必须完好存在且 URL 未被篡改
      const p1 = verify.prepare('SELECT url, foreign_count, visit_count, last_visit_date FROM moz_places WHERE id = 1').get() as {
        url: string; foreign_count: number; visit_count: number; last_visit_date: number | null
      }
      assert.equal(p1.url, 'https://shared.ff.test/bookmarked-1')
      assert.equal(p1.foreign_count, 1)
      assert.equal(p1.visit_count, 0)
      assert.equal(p1.last_visit_date, null)

      const p2 = verify.prepare('SELECT url, foreign_count, visit_count, last_visit_date FROM moz_places WHERE id = 2').get() as {
        url: string; foreign_count: number; visit_count: number; last_visit_date: number | null
      }
      assert.equal(p2.url, 'https://shared.ff.test/bookmarked-2')
      assert.equal(p2.foreign_count, 1)
      assert.equal(p2.visit_count, 0)
      assert.equal(p2.last_visit_date, null)

      // 纯历史行 id=3 必须已物理删除
      assert.equal(verify.prepare('SELECT id FROM moz_places WHERE id = 3').get(), undefined)

      // 迁移生成的新行应承接原 visit(id=100)
      const migrated = verify.prepare('SELECT id, title, foreign_count FROM moz_places WHERE url = ?').get('https://migrated.ff.test/new-url') as {
        id: number; title: string; foreign_count: number
      }
      assert.ok(migrated)
      assert.equal(migrated.title, 'Migrated History')
      assert.equal(migrated.foreign_count, 0)
      const migratedVisit = verify.prepare('SELECT place_id FROM moz_historyvisits WHERE id = 100').get() as { place_id: number }
      assert.equal(migratedVisit.place_id, migrated.id)

      // 原地更新的纯历史行 id=4 应已更新 rev_host
      const p4 = verify.prepare('SELECT url, title, rev_host FROM moz_places WHERE id = 4').get() as {
        url: string; title: string; rev_host: string
      }
      assert.equal(p4.url, 'https://plain2.ff.test/edited')
      assert.equal(p4.title, 'Plain Updated')
      assert.equal(p4.rev_host, 'tset.ff.2nialp.')
    } finally {
      verify.close()
    }
  } finally {
    await service.stop()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Safari History.db 真实写回（update/delete/URL 冲突）与非法写回参数拒绝', async () => {
  for (const bad of [
    null,
    {},
    { action: 'truncate' },
    { action: 'delete', id: 'chrome:short:1', expectedUrl: 'https://a.com' },
    { action: 'update', id: 'safari:0123456789abcdef:1', expectedUrl: 'https://a.com', title: 'ok', url: 'javascript:alert(1)' },
    { action: 'deleteByDomain', browser: 'safari', hostname: 'bad host' }
  ]) {
    assert.throws(() => validateBrowserHistoryMutate(bad))
  }

  const root = makeTempRoot('ztools-hist-safari-mutate-')
  const tempDir = path.join(root, 'tmp')
  const home = path.join(root, 'home')
  const safariDir = path.join(home, 'Library', 'Safari')
  fs.mkdirSync(safariDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const nowMs = Date.UTC(2026, 4, 20, 12, 0, 0)
  const dbPath = path.join(safariDir, 'History.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, visit_count INTEGER);
    CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER NOT NULL REFERENCES history_items(id), title TEXT, visit_time REAL);
  `)
  db.prepare('INSERT INTO history_items VALUES (?, ?, ?)').run(10, 'https://webkit.org/a', 2)
  db.prepare('INSERT INTO history_items VALUES (?, ?, ?)').run(11, 'https://webkit.org/b', 1)
  db.prepare('INSERT INTO history_visits VALUES (?, ?, ?, ?)').run(1, 10, 'WebKit A', unixMsToSafariSec(nowMs - 1000))
  db.prepare('INSERT INTO history_visits VALUES (?, ?, ?, ?)').run(2, 11, 'WebKit B', unixMsToSafariSec(nowMs - 2000))
  db.close()

  const service = new BrowserHistoryService({
    environment: { platform: 'darwin', home, localAppData: home, appData: home, tempDir },
    now: () => nowMs,
    processChecker: () => false
  })

  try {
    const initial = await service.query({ browser: 'safari', timeRange: 'all' }, CALLER, new AbortController().signal)
    const itemA = initial.items.find((i) => i.url === 'https://webkit.org/a')!
    const itemB = initial.items.find((i) => i.url === 'https://webkit.org/b')!

    // 重复 URL 冲突
    await assert.rejects(
      service.mutate(
        { action: 'update', id: itemA.id, expectedUrl: itemA.url, title: 'Dup', url: itemB.url },
        CALLER,
        new AbortController().signal
      ),
      (err: unknown) =>
        (err as { details?: { hostCode?: string } }).details?.hostCode === 'HISTORY_URL_CONFLICT'
    )

    // 正常 update
    await service.mutate(
      { action: 'update', id: itemA.id, expectedUrl: itemA.url, title: 'WebKit A New', url: 'https://webkit.org/a2' },
      CALLER,
      new AbortController().signal
    )

    // 正常 delete
    await service.mutate(
      { action: 'delete', id: itemB.id, expectedUrl: itemB.url },
      CALLER,
      new AbortController().signal
    )

    const after = await service.query({ browser: 'safari', timeRange: 'all' }, CALLER, new AbortController().signal)
    assert.equal(after.items.length, 1)
    assert.equal(after.items[0]!.url, 'https://webkit.org/a2')
    assert.equal(after.items[0]!.title, 'WebKit A New')

    const verify = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal((verify.prepare('SELECT COUNT(*) AS c FROM history_visits WHERE history_item = 11').get() as { c: number }).c, 0)
    } finally {
      verify.close()
    }
  } finally {
    await service.stop()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('历史记录发现覆盖国产浏览器（QQ / 360 极速 / 360 安全）及 Vivaldi / Opera / Opera GX', () => {
  const root = makeTempRoot('ztools-hist-extra-browsers-')
  try {
    const localAppData = path.join(root, 'Local')
    const appData = path.join(root, 'Roaming')
    const files = [
      path.join(localAppData, 'Tencent', 'QQBrowser', 'User Data', 'Default', 'History'),
      path.join(localAppData, '360ChromeX', 'Chrome', 'User Data', 'Default', 'History'),
      path.join(appData, '360se6', 'User Data', 'Default', 'History'),
      path.join(localAppData, 'Vivaldi', 'User Data', 'Default', 'History'),
      path.join(appData, 'Opera Software', 'Opera Stable', 'History'),
      path.join(appData, 'Opera Software', 'Opera GX Stable', 'History')
    ]
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, 'placeholder')
    }
    const res = discoverHistorySources({
      platform: 'win32',
      home: root,
      localAppData,
      appData
    })
    assert.deepEqual(
      res.sources.map((s) => s.browserLabel).sort(),
      ['360 Extreme', '360 Secure', 'Opera', 'Opera GX', 'QQ Browser', 'Vivaldi']
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
