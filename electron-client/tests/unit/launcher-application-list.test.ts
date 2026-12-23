import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createApplicationListCache } from '../../src/main/platform/common/application-list-cache.js'
import { createMacosApplicationIconCache } from '../../src/main/platform/macos/application-icon.js'
import { buildMacosApplicationsCache, rankSearchFiles, searchFilesOnMacos } from '../../src/main/platform/macos/file-indexer.js'
import * as spotlightSearch from '../../src/main/platform/macos/spotlight-search.js'
import {
  extractExePathFromRegistryValue,
  isExcludedApplicationExePath,
  parseLnkLocalTarget,
  scanStartMenuApplications,
  windowsDesktopDirectories,
  windowsStartMenuDirectories
} from '../../src/main/platform/windows/start-menu-apps.js'
import { indexerMtimeToMs, SidecarManager, type FileRecord } from '../../src/main/services/sidecar-manager.js'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='

function app(name: string, mtime = 0): FileRecord {
  return { kind: 'application', display_name: name, name: `${name}.app`, path: `/Applications/${name}.app`, is_dir: true, size: 0, mtime, acronym: '', pinyin: '' }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

test('程序列表缓存：并发只扫一次；过期后先返回旧列表再后台重扫；重扫失败保留旧列表', async t => {
  t.mock.method(console, 'warn', () => {})
  let clock = 1000
  const builds: Array<ReturnType<typeof deferred<FileRecord[]>>> = []
  const cache = createApplicationListCache({
    build: () => {
      const next = deferred<FileRecord[]>()
      builds.push(next)
      return next.promise
    },
    ttlMs: 100,
    now: () => clock
  })
  t.after(() => cache.dispose())

  const first = cache.get()
  const concurrent = cache.get()
  assert.equal(builds.length, 1)
  builds[0]!.resolve([app('Alpha')])
  assert.deepEqual((await first).map(item => item.name), ['Alpha.app'])
  assert.equal(await concurrent, await first)

  clock += 50
  assert.deepEqual((await cache.get()).map(item => item.name), ['Alpha.app'])
  assert.equal(builds.length, 1, '未过期时不重扫')

  clock += 100
  assert.deepEqual((await cache.get()).map(item => item.name), ['Alpha.app'], '过期时不等扫描，直接给旧列表')
  assert.equal(builds.length, 2)
  builds[1]!.resolve([app('Alpha'), app('Beta')])
  await builds[1]!.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual((await cache.get()).map(item => item.name), ['Alpha.app', 'Beta.app'])

  clock += 200
  assert.equal((await cache.get()).length, 2)
  builds[2]!.reject(new Error('readdir EACCES'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await cache.get()).length, 2, '后台重扫失败时继续用旧列表')
})

test('程序列表缓存：扫描进行中发生的目录变化不会被这次扫描的结果盖掉，完成后会再扫一次', async t => {
  const builds: Array<ReturnType<typeof deferred<FileRecord[]>>> = []
  const cache = createApplicationListCache({
    build: () => {
      const next = deferred<FileRecord[]>()
      builds.push(next)
      return next.promise
    },
    ttlMs: 60_000,
    refreshDelayMs: 5
  })
  t.after(() => cache.dispose())

  const first = cache.get()
  // 扫描还没结束时装了新程序：这次扫描可能没读到它
  cache.invalidate()
  builds[0]!.resolve([app('Alpha')])
  assert.deepEqual((await first).map(item => item.name), ['Alpha.app'])
  const deadline = Date.now() + 2000
  while (builds.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(builds.length, 2, '扫描期间有变化时，完成后自动再扫一次')
  builds[1]!.resolve([app('Alpha'), app('Beta')])
  await builds[1]!.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual((await cache.get()).map(item => item.name), ['Alpha.app', 'Beta.app'])
  assert.equal(builds.length, 2, '第二次扫描期间没有新变化，结果按正常过期时间缓存')
})

test('程序列表缓存：首次扫描失败如实抛错；程序目录变化后提前重扫；释放后不再监听', async t => {
  const dir = await tempDir(t, 'ztools-app-watch-')
  let names = ['Alpha.app']
  let builds = 0
  let fail = true
  const cache = createApplicationListCache({
    build: async () => {
      builds += 1
      if (fail) throw new Error('首次扫描失败')
      return names.map(name => app(name.replace(/\.app$/, '')))
    },
    ttlMs: 60_000,
    watchDirs: () => [dir, path.join(dir, 'missing')],
    refreshDelayMs: 20
  })
  t.after(() => cache.dispose())

  await assert.rejects(cache.get(), /首次扫描失败/)
  fail = false
  assert.deepEqual((await cache.get()).map(item => item.name), ['Alpha.app'])

  names = ['Alpha.app', 'Beta.app']
  await fs.mkdir(path.join(dir, 'Beta.app'))
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && (await cache.get()).length < 2) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.deepEqual((await cache.get()).map(item => item.name), ['Alpha.app', 'Beta.app'], '安装新程序后不必等过期就能搜到')

  cache.dispose()
  const before = builds
  await fs.mkdir(path.join(dir, 'Gamma.app'))
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(builds, before)
})

test('macOS 程序扫描：常规目录里的 .app 与安装目录里一层子文件夹中的 .app，跳过普通文件与隐藏文件夹', async t => {
  const root = await tempDir(t, 'ztools-mac-apps-')
  const applications = path.join(root, 'Applications')
  const system = path.join(root, 'System')
  for (const dir of [
    'Applications/Alpha.app',
    'Applications/Adobe Photoshop 2024/Adobe Photoshop 2024.app',
    'Applications/Adobe Photoshop 2024/Presets',
    'Applications/.hidden/Hidden.app',
    'Applications/Deep/Level/TooDeep.app',
    'System/Notes.app',
    'System/Folder/NotNested.app'
  ]) {
    await fs.mkdir(path.join(root, dir), { recursive: true })
  }
  await fs.writeFile(path.join(applications, 'Fake.app'), 'not a bundle')
  // 像 /Applications/Safari.app 指向系统目录那样：链接与真实位置是同一个程序，只列一次
  await fs.symlink(path.join(system, 'Notes.app'), path.join(applications, 'Notes.app'), process.platform === 'win32' ? 'junction' : 'dir')

  const apps = await buildMacosApplicationsCache([
    { dir: applications, nested: true },
    { dir: system, nested: false },
    { dir: path.join(root, 'missing'), nested: true }
  ])
  const names = apps.map(item => item.name).sort()
  if (process.platform === 'darwin') {
    assert.deepEqual(names, ['Adobe Photoshop 2024.app', 'Alpha.app', 'Notes.app'])
    assert.equal(apps.find(item => item.name === 'Notes.app')?.path, path.join(applications, 'Notes.app'), '保留先找到的路径')
    assert.ok(apps.every(item => item.kind === 'application' && item.is_dir))
  } else {
    assert.deepEqual(names, [], '只有 macOS 把 .app 文件夹当作程序')
  }
})

test('Windows 开始菜单扫描：当前用户优先、同名去重、卸载与帮助类快捷方式不算程序、目录过深截止', async t => {
  const root = await tempDir(t, 'ztools-start-menu-')
  const user = path.join(root, 'user')
  const common = path.join(root, 'common')
  const files = [
    'user/Google Chrome.lnk',
    'user/Tools/Visual Studio Code.lnk',
    'user/Tools/Uninstall Tool.lnk',
    'user/Tools/卸载微信.lnk',
    'user/Tools/readme.txt',
    'common/Google Chrome.lnk',
    'common/微信/微信.lnk',
    'common/微信/微信帮助.lnk',
    'common/a/b/c/d/Shallow Enough.lnk',
    'common/a/b/c/d/e/Too Deep.lnk'
  ]
  for (const file of files) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), 'shortcut')
  }
  const apps = await scanStartMenuApplications([user, common, path.join(root, 'missing')])
  assert.deepEqual(apps.map(item => item.display_name).sort(), ['Google Chrome', 'Shallow Enough', 'Visual Studio Code', '微信'])
  assert.equal(apps.find(item => item.display_name === 'Google Chrome')?.path, path.join(user, 'Google Chrome.lnk'))
  assert.ok(apps.every(item => item.kind === 'application' && !item.is_dir && item.name.endsWith('.lnk') && item.mtime > 1e12))
  assert.ok(!apps.some(item => /Too Deep|Uninstall|卸载|帮助/.test(item.display_name ?? '')))

  assert.deepEqual(windowsStartMenuDirectories({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming', ProgramData: 'D:\\ProgramData' }), [
    'C:\\Users\\a\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs',
    'D:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs'
  ])
  assert.deepEqual(windowsStartMenuDirectories({}), ['C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs'])
})

test('程序图标缓存：同一程序只读一次、并发共用、程序升级后重读、失败不缓存、无效路径拒绝', async () => {
  let runs = 0
  let mtime = 1
  let fail = false
  const gate = deferred<void>()
  const cache = createMacosApplicationIconCache({
    run: async (_executable, args) => {
      runs += 1
      await gate.promise
      if (fail) throw new Error('osascript timeout')
      assert.equal(args.at(-1), '/Applications/Alpha.app')
      return png
    },
    readMtime: async () => mtime
  })

  const first = cache.read('/Applications/Alpha.app')
  const second = cache.read('/Applications/Alpha.app')
  gate.resolve()
  assert.equal(await first, `data:image/png;base64,${png}`)
  assert.equal(await second, await first)
  assert.equal(runs, 1)
  await cache.read('/Applications/Alpha.app')
  assert.equal(runs, 1, '命中缓存不再起 osascript')

  mtime = 2
  await cache.read('/Applications/Alpha.app')
  assert.equal(runs, 2, '程序包修改时间变了要重读')

  fail = true
  mtime = 3
  await assert.rejects(cache.read('/Applications/Alpha.app'), /timeout/)
  fail = false
  await cache.read('/Applications/Alpha.app')
  assert.equal(runs, 4, '失败的读取不进缓存')

  for (const invalid of ['relative.app', '/Applications/file.png', '/bad\0.app']) {
    await assert.rejects(cache.read(invalid), /Invalid macOS application path/)
  }
})

test('程序图标预取：一次进程处理一批，单个失败不影响同批，整批失败与无效路径不阻断后续读取', async t => {
  t.mock.method(console, 'warn', () => {})
  const batches: string[][] = []
  let singleRuns = 0
  let failBatch = false
  const cache = createMacosApplicationIconCache({
    prefetchDelayMs: 0,
    readMtime: async () => 1,
    run: async () => { singleRuns += 1; return png },
    runBatch: async (_executable, args) => {
      const paths = args.slice(4)
      batches.push(paths)
      if (failBatch) throw new Error('batch crashed')
      return JSON.stringify(paths.map(item => item.includes('Broken') ? '' : png))
    }
  })
  const apps = Array.from({ length: 20 }, (_, index) => `/Applications/App${index}.app`)
  cache.prefetch([...apps, '/Applications/Broken.app', 'not-absolute.app', apps[0]!])
  const deadline = Date.now() + 2000
  while (batches.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(batches.map(batch => batch.length), [16, 5], '每批最多 16 个，重复与无效路径不入队')

  for (const appPath of apps) await cache.read(appPath)
  assert.equal(singleRuns, 0, '预取过的图标直接从缓存返回')
  await cache.read('/Applications/Broken.app')
  assert.equal(singleRuns, 1, '批量里没取到的，界面需要时再单独读')

  failBatch = true
  cache.prefetch(['/Applications/Later.app'])
  while (batches.length < 3 && Date.now() < deadline + 2000) await new Promise(resolve => setTimeout(resolve, 5))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(await cache.read('/Applications/Later.app'), `data:image/png;base64,${png}`)
})

test('只搜文件：不合并缓存里的程序；被新检索取代的旧检索跳过后续读取，带部分结果返回', { skip: process.platform !== 'darwin' }, async t => {
  const root = await tempDir(t, 'ztools-files-scope-')
  t.mock.method(os, 'homedir', () => root)
  const doc = path.join(root, 'Documents', 'Chrome 使用手册.pdf')
  await fs.mkdir(path.dirname(doc), { recursive: true })
  await fs.writeFile(doc, 'manual')

  const collect = t.mock.method(spotlightSearch, 'collectSpotlightPaths', async () => ({ paths: [doc], degraded: false }))
  const filesOnly = await searchFilesOnMacos('Chrome', 12, [], { excludeApplications: true })
  assert.equal(filesOnly.scope, 'files')
  assert.ok(filesOnly.files.every(file => file.kind !== 'application'), '程序已在界面本地匹配，这里只返回文件')
  assert.ok(filesOnly.files.some(file => file.path === doc))

  // 第一次检索卡在 Spotlight 时第二次开始：第一次回来后不再读文件信息与扫描目录
  const gate = deferred<{ paths: string[]; degraded: boolean }>()
  collect.mock.mockImplementation(async () => gate.promise)
  const stale = searchFilesOnMacos('Chrome', 12, [], { excludeApplications: true })
  await new Promise(resolve => setImmediate(resolve))
  collect.mock.mockImplementation(async () => ({ paths: [], degraded: false }))
  const fresh = await searchFilesOnMacos('Manual', 12, [], { excludeApplications: true })
  assert.notEqual(fresh.partial, true)
  gate.resolve({ paths: [doc], degraded: true })
  const superseded = await stale
  assert.equal(superseded.partial, true)
  assert.deepEqual(superseded.files, [], '被取代后跳过读取，不返回过时的半成品')

  // 插件、文件秒搜等其它调用方的检索不会把悬浮条的检索判成过期，反过来也一样
  const gate2 = deferred<{ paths: string[]; degraded: boolean }>()
  collect.mock.mockImplementation(async () => gate2.promise)
  const launcher = searchFilesOnMacos('Chrome', 12, [], { excludeApplications: true })
  await new Promise(resolve => setImmediate(resolve))
  collect.mock.mockImplementation(async () => ({ paths: [], degraded: false }))
  const plugin = await searchFilesOnMacos('Other', 12)
  assert.notEqual(plugin.partial, true)
  gate2.resolve({ paths: [doc], degraded: false })
  const launcherResult = await launcher
  assert.notEqual(launcherResult.partial, true)
  assert.ok(launcherResult.files.some(file => file.path === doc))
})

test('文件排序：同分时最近修改、路径浅的在前；Windows 索引的修改时间换成毫秒', () => {
  const file = (name: string, dir: string, mtime: number): FileRecord => ({
    name, path: `${dir}/${name}`, is_dir: false, size: 1, mtime, acronym: '', pinyin: ''
  })
  const oldShallow = file('report.pdf', '/Users/a', 1000)
  const newDeep = file('report.docx', '/Users/a/b/c/d', 5000)
  const newShallow = file('report.txt', '/Users/a', 5000)
  assert.deepEqual(rankSearchFiles([oldShallow, newDeep, newShallow], 'report').map(item => item.path), [
    newShallow.path, newDeep.path, oldShallow.path
  ])

  // 2026-01-01T00:00:00Z 的 FILETIME
  const filetime = (Date.UTC(2026, 0, 1) + 11_644_473_600_000) * 10_000
  assert.equal(indexerMtimeToMs(filetime), Date.UTC(2026, 0, 1))
  assert.equal(indexerMtimeToMs(Date.UTC(2026, 0, 1)), Date.UTC(2026, 0, 1), '已经是毫秒的原样返回')
  for (const invalid of [0, -1, Number.NaN, 'abc', null, undefined]) assert.equal(indexerMtimeToMs(invalid), 0)
})

test('检索服务按范围分流：程序列表回显范围且只含程序，只搜文件回显范围', async t => {
  t.mock.method(spotlightSearch, 'collectSpotlightPaths', async () => ({ paths: [], degraded: false }))
  const sidecars = new SidecarManager()
  const listed = await sidecars.searchFiles('ignored', 5, { scope: 'applications' })
  assert.equal(listed.scope, 'applications')
  assert.ok(listed.files.every(file => file.kind === 'application'))
  if (process.platform !== 'darwin' && process.platform !== 'win32') assert.deepEqual(listed.files, [])

  if (process.platform === 'darwin') {
    const files = await sidecars.searchFiles('zz-no-such-file', 5, { scope: 'files' })
    assert.equal(files.scope, 'files')
    const legacy = await sidecars.searchFiles('zz-no-such-file', 5)
    assert.equal(legacy.scope, undefined, '不带范围的旧调用方结果不变')
  }
})

test('Windows 开始菜单扫描：合并 UWP/MSIX 商店应用、按名称去重、拦截非法 AppID 并过滤坏 .lnk', async t => {
  const root = await tempDir(t, 'ztools-start-menu-uwp-')
  const user = path.join(root, 'user')
  await fs.mkdir(user, { recursive: true })
  const validLnk = path.join(user, 'Terminal.lnk')
  const emptyLnk = path.join(user, 'BrokenEmpty.lnk')
  const deadTargetLnk = path.join(user, 'DeadTarget.lnk')
  await fs.writeFile(validLnk, 'shortcut')
  await fs.writeFile(emptyLnk, '')
  await fs.writeFile(deadTargetLnk, 'shortcut')

  const apps = await scanStartMenuApplications([user], {
    includeStoreApps: true,
    readShortcutTarget: async (lnkPath) => {
      if (lnkPath === deadTargetLnk) return 'C:\\NonExistent\\MissingApp\\app.exe'
      return null
    },
    fileExists: () => false,
    listStoreApps: async () => [
      { name: 'Calculator', appId: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
      // 与已有 .lnk 同名，应该去重
      { name: 'Terminal', appId: 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App' },
      // 卸载类名称应被过滤
      { name: 'Uninstall Helper', appId: 'Vendor.Uninstall_1234!App' },
      // 恶意注入或缺少 ! 的非法 AppID 必须拦截
      { name: 'EvilInject', appId: 'Vendor.App!Main & calc.exe' },
      { name: 'NoBang', appId: 'Vendor.PlainId' },
      { name: 'Traversal', appId: 'Vendor..Evil!App' }
    ]
  })

  assert.deepEqual(
    apps.map((item) => ({ name: item.display_name, path: item.path })),
    [
      { name: 'Terminal', path: validLnk },
      { name: 'Calculator', path: 'shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' }
    ]
  )
})

function buildMinimalLnkBuffer(options: { ansiPath?: Buffer; unicodePath?: string }): Buffer {
  const header = Buffer.alloc(76)
  header.writeUInt32LE(0x4c, 0)
  // ShellLink CLSID {00021401-0000-0000-C000-000000000046}
  Buffer.from([0x01, 0x14, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46]).copy(header, 4)
  header.writeUInt32LE(0x02, 20) // HasLinkInfo only

  const hasUnicode = typeof options.unicodePath === 'string' && options.unicodePath.length > 0
  const linkInfoHeaderSize = hasUnicode ? 0x24 : 0x1c
  const ansiBytes = Buffer.concat([options.ansiPath ?? Buffer.alloc(0), Buffer.from([0])])
  const unicodeBytes = hasUnicode ? Buffer.concat([Buffer.from(options.unicodePath!, 'utf16le'), Buffer.from([0, 0])]) : Buffer.alloc(0)
  const localBaseOffset = linkInfoHeaderSize
  const localBaseUnicodeOffset = hasUnicode ? linkInfoHeaderSize + ansiBytes.length : 0
  const linkInfoSize = linkInfoHeaderSize + ansiBytes.length + unicodeBytes.length

  const linkInfo = Buffer.alloc(linkInfoSize)
  linkInfo.writeUInt32LE(linkInfoSize, 0)
  linkInfo.writeUInt32LE(linkInfoHeaderSize, 4)
  linkInfo.writeUInt32LE(0x01, 8) // VolumeIDAndLocalBasePath
  linkInfo.writeUInt32LE(localBaseOffset, 16)
  if (hasUnicode) linkInfo.writeUInt32LE(localBaseUnicodeOffset, 28)
  ansiBytes.copy(linkInfo, localBaseOffset)
  if (hasUnicode) unicodeBytes.copy(linkInfo, localBaseUnicodeOffset)
  return Buffer.concat([header, linkInfo])
}

test('parseLnkLocalTarget：ASCII 正常解析、ANSI 含非 ASCII 字节返回 null 防误杀、Unicode 正常解码中文路径', () => {
  const asciiBuf = buildMinimalLnkBuffer({ ansiPath: Buffer.from('C:\\Program Files\\Demo\\Demo.exe', 'ascii') })
  assert.equal(parseLnkLocalTarget(asciiBuf), 'C:\\Program Files\\Demo\\Demo.exe')

  // 模拟中文 Windows GBK 编码的 D:\微信\Weixin.exe（hdr=0x1c，无 Unicode 字段）
  const gbkWeixinPath = Buffer.from([
    0x44, 0x3a, 0x5c, 0xce, 0xa2, 0xd0, 0xc5, 0x5c, // D:\微信\
    ...Buffer.from('Weixin.exe', 'ascii')
  ])
  const gbkOnlyBuf = buildMinimalLnkBuffer({ ansiPath: gbkWeixinPath })
  assert.equal(parseLnkLocalTarget(gbkOnlyBuf), null, '非 ASCII 的 ANSI 路径不得用 UTF-8 乱码返回以免误杀应用')

  // hdr=0x24 带 LocalBasePathOffsetUnicode 时应优先返回完整中文 Unicode 路径
  const unicodeBuf = buildMinimalLnkBuffer({
    ansiPath: gbkWeixinPath,
    unicodePath: 'D:\\微信\\Weixin.exe'
  })
  assert.equal(parseLnkLocalTarget(unicodeBuf), 'D:\\微信\\Weixin.exe')
})

test('Windows 桌面目录解析与注册表 .exe 路径提取、安装器/卸载器噪声拦截', () => {
  assert.deepEqual(
    windowsDesktopDirectories({
      USERPROFILE: 'C:\\Users\\Alice',
      OneDrive: 'C:\\Users\\Alice\\OneDrive',
      OneDriveConsumer: 'C:\\Users\\Alice\\OneDrive',
      PUBLIC: 'C:\\Users\\Public'
    }),
    [
      'C:\\Users\\Alice\\Desktop',
      'C:\\Users\\Alice\\OneDrive\\Desktop',
      'C:\\Users\\Public\\Desktop'
    ]
  )
  assert.deepEqual(windowsDesktopDirectories({}), ['C:\\Users\\Public\\Desktop'])

  assert.equal(
    extractExePathFromRegistryValue('"D:\\Program Files\\Tencent\\Weixin\\Weixin.exe",0'),
    'D:\\Program Files\\Tencent\\Weixin\\Weixin.exe'
  )
  assert.equal(
    extractExePathFromRegistryValue('C:\\Program Files\\7-Zip\\7zFM.exe,-101'),
    'C:\\Program Files\\7-Zip\\7zFM.exe'
  )
  assert.equal(
    extractExePathFromRegistryValue('C:\\Program Files\\Demo\\uninst.exe /S'),
    'C:\\Program Files\\Demo\\uninst.exe'
  )
  assert.equal(extractExePathFromRegistryValue('D:\\Program Files\\Git\\git.ico'), null)
  assert.equal(extractExePathFromRegistryValue('C:\\Program Files\\..\\Windows\\cmd.exe'), null)
  assert.equal(extractExePathFromRegistryValue('relative\\app.exe'), null)

  assert.equal(isExcludedApplicationExePath('C:\\Users\\a\\AppData\\Local\\Package Cache\\{1}\\PowerToysUserSetup-0.97.0-x64.exe'), true)
  assert.equal(isExcludedApplicationExePath('C:\\Program Files\\WindowsApps\\Pkg\\App.exe'), true)
  assert.equal(isExcludedApplicationExePath('C:\\Users\\a\\OneDrive\\OneDriveSetup.exe'), true)
  assert.equal(isExcludedApplicationExePath('E:\\Ollama\\unins000.exe'), true)
  assert.equal(isExcludedApplicationExePath('D:\\Qt\\MaintenanceTool.exe'), true)
  assert.equal(isExcludedApplicationExePath('C:\\DIFX\\DPInst64.exe'), true)
  assert.equal(isExcludedApplicationExePath('C:\\Program Files\\Npcap\\NPFInstall.exe'), true)
  assert.equal(isExcludedApplicationExePath('D:\\Program Files\\Tencent\\Weixin\\Weixin.exe'), false)
  assert.equal(isExcludedApplicationExePath('C:\\Program Files\\Everything\\Everything.exe'), false)
  assert.equal(isExcludedApplicationExePath('C:\\Program Files\\VS Revo Group\\Revo Uninstaller\\RevoUnin.exe'), false)
})

test('Windows 四源应用扫描：桌面仅收有效 .exe 快捷方式、注册表兜底并按名称+目标双去重且过滤噪声与异常', async t => {
  t.mock.method(console, 'warn', () => {})
  const root = await tempDir(t, 'ztools-win-four-sources-')
  const startMenuDir = path.join(root, 'start-menu')
  const desktopDir = path.join(root, 'desktop')
  const desktopSubDir = path.join(desktopDir, 'MyFolder')
  const installWeixinDir = path.join(root, 'apps', 'Weixin')
  const installMultiDir = path.join(root, 'apps', 'LocalSend')
  const installAmbiguousDir = path.join(root, 'apps', 'AmbiguousTool')
  await Promise.all([
    fs.mkdir(startMenuDir, { recursive: true }),
    fs.mkdir(desktopSubDir, { recursive: true }),
    fs.mkdir(installWeixinDir, { recursive: true }),
    fs.mkdir(installMultiDir, { recursive: true }),
    fs.mkdir(installAmbiguousDir, { recursive: true })
  ])

  const codeStartLnk = path.join(startMenuDir, 'Visual Studio Code.lnk')
  const greenDesktopLnk = path.join(desktopDir, 'BCompare.lnk')
  const docDesktopLnk = path.join(desktopDir, '季度报表.lnk')
  const folderDesktopLnk = path.join(desktopDir, '工作目录.lnk')
  const deadDesktopLnk = path.join(desktopDir, '已卸载工具.lnk')
  const setupDesktopLnk = path.join(desktopDir, '安装向导.lnk')
  const nestedDesktopLnk = path.join(desktopSubDir, 'NestedApp.lnk')

  const codeExe = 'C:\\Apps\\VSCode\\Code.exe'
  const bcompareExe = 'D:\\Green\\BCompare\\BCompare.exe'
  const weixinExe = path.join(installWeixinDir, 'Weixin.exe')
  const localsendExe = path.join(installMultiDir, 'localsend.exe')
  const localsendHelperExe = path.join(installMultiDir, 'helper.exe')
  const ambiguousAExe = path.join(installAmbiguousDir, 'alpha.exe')
  const ambiguousBExe = path.join(installAmbiguousDir, 'beta.exe')
  const customUninstExe = 'D:\\Apps\\Custom\\remove_app.exe'

  for (const file of [
    codeStartLnk,
    greenDesktopLnk,
    docDesktopLnk,
    folderDesktopLnk,
    deadDesktopLnk,
    setupDesktopLnk,
    nestedDesktopLnk,
    weixinExe,
    localsendExe,
    localsendHelperExe,
    ambiguousAExe,
    ambiguousBExe
  ]) {
    await fs.writeFile(file, 'dummy')
  }

  const existingVirtualPaths = new Set([codeExe, bcompareExe, customUninstExe, weixinExe, localsendExe, ambiguousAExe, ambiguousBExe])
  const targets = new Map<string, string>([
    [codeStartLnk, codeExe],
    [greenDesktopLnk, bcompareExe],
    [docDesktopLnk, 'D:\\Docs\\report.xlsx'],
    [folderDesktopLnk, 'D:\\Work'],
    [deadDesktopLnk, 'D:\\Missing\\gone.exe'],
    [setupDesktopLnk, 'D:\\Installer\\OneDriveSetup.exe'],
    [nestedDesktopLnk, bcompareExe]
  ])

  const apps = await scanStartMenuApplications([startMenuDir], {
    includeDesktopApps: true,
    desktopDirs: [desktopDir, path.join(root, 'missing-desktop')],
    includeStoreApps: true,
    includeRegistryApps: true,
    readShortcutTarget: async (lnkPath) => targets.get(lnkPath) ?? null,
    fileExists: (targetPath) => existingVirtualPaths.has(targetPath),
    listStoreApps: async () => [
      { name: 'Calculator', appId: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' }
    ],
    listRegistryApps: async () => [
      // 开始菜单已存在 Visual Studio Code -> Code.exe，注册表虽改名为 Microsoft Visual Studio Code (User)，仍应按目标 .exe 去重
      { displayName: 'Microsoft Visual Studio Code (User)', displayIcon: `"${codeExe}",0` },
      // 与开始菜单/桌面仅差版本号后缀（如 BCompare v4.4.6），即便不同 exe 路径也按去版本号紧凑名去重
      { displayName: 'BCompare 版本 4.4.6+2026', displayIcon: weixinExe },
      // 桌面已收录 BCompare -> BCompare.exe，注册表不再重复
      { displayName: 'Beyond Compare 4', displayIcon: bcompareExe },
      // 开始菜单和桌面都没有微信，注册表 DisplayIcon 兜底补齐
      { displayName: '微信', displayIcon: `"${weixinExe}"`, uninstallString: `"${path.join(installWeixinDir, 'Uninstall.exe')}"` },
      // DisplayIcon 是 .ico 时，从 InstallLocation 根目录精确匹配同名 .exe
      { displayName: 'LocalSend 1.17.0', displayIcon: path.join(installMultiDir, 'app.ico'), installLocation: installMultiDir },
      // InstallLocation 存在多个无关 .exe 且都不匹配名称/目录名时，不盲猜乱选
      { displayName: 'Unknown Suite', installLocation: installAmbiguousDir },
      // DisplayIcon 与 UninstallString 指向同一文件，识别为卸载器并拦截
      { displayName: 'Custom App', displayIcon: customUninstExe, uninstallString: `"${customUninstExe}" /S` },
      // 系统组件、补丁、运行库、安装器全部拦截
      { displayName: 'System Hidden', displayIcon: weixinExe, systemComponent: true },
      { displayName: 'Patch KB500001', displayIcon: weixinExe, releaseType: 'Security Update' },
      { displayName: 'Microsoft Visual C++ 2022 Redistributable', displayIcon: weixinExe },
      { displayName: 'PowerToys Setup', displayIcon: 'C:\\Users\\a\\AppData\\Local\\Package Cache\\{1}\\PowerToysUserSetup-0.97.0-x64.exe,0' }
    ]
  })

  assert.deepEqual(
    apps.map(item => ({ name: item.display_name, fileName: item.name, path: item.path })),
    [
      { name: 'Visual Studio Code', fileName: 'Visual Studio Code.lnk', path: codeStartLnk },
      { name: 'BCompare', fileName: 'BCompare.lnk', path: greenDesktopLnk },
      { name: 'Calculator', fileName: 'Calculator', path: 'shell:AppsFolder\\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
      { name: '微信', fileName: 'Weixin.exe', path: weixinExe },
      { name: 'LocalSend 1.17.0', fileName: 'localsend.exe', path: localsendExe }
    ]
  )

  // 注册表拉取器抛错时应优雅降级，不影响开始菜单与桌面结果
  const degraded = await scanStartMenuApplications([startMenuDir], {
    includeDesktopApps: true,
    desktopDirs: [desktopDir],
    includeRegistryApps: true,
    readShortcutTarget: async (lnkPath) => targets.get(lnkPath) ?? null,
    fileExists: (targetPath) => existingVirtualPaths.has(targetPath),
    listRegistryApps: async () => {
      throw new Error('registry unavailable')
    }
  })
  assert.deepEqual(degraded.map(item => item.display_name), ['Visual Studio Code', 'BCompare'])
})
