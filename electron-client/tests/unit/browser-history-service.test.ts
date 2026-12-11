import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import {
  MAX_HISTORY_LIMIT,
  validateBrowserHistoryCancel,
  validateBrowserHistoryQuery
} from '../../src/contracts/browser-history.js'
import {
  BrowserHistoryService,
  SAFARI_EPOCH_OFFSET_SEC,
  WEBKIT_EPOCH_OFFSET_MS,
  chromiumWebKitUsToUnixMs,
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
