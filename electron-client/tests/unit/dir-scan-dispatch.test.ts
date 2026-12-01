import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractDirectoryScanTarget } from '../../src/main/services/file-search-query.js'
import { SidecarManager } from '../../src/main/services/sidecar-manager.js'
import { grantSearchResultsForCaller } from '../../src/main/ipc/router.js'
import { FileSystemService } from '../../src/main/services/file-system-service.js'
import type { WindowRegistry } from '../../src/main/windows/window-registry.js'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'

test('extractDirectoryScanTarget 严格区分 dir:<真实路径> 与高级搜索语法 dir: <关键词>', () => {
  // 合法目录扫描路径（含空格、连字符、盘符根、正斜杠、UNC、POSIX、Home、相对路径）
  assert.equal(extractDirectoryScanTarget('dir:C:\\Users\\Admin\\Downloads'), 'C:\\Users\\Admin\\Downloads')
  assert.equal(extractDirectoryScanTarget('dir:C:\\Users\\Admin\\Documents\\WeChat Files'), 'C:\\Users\\Admin\\Documents\\WeChat Files')
  assert.equal(extractDirectoryScanTarget('dir:C:\\Users\\Admin\\AppData\\Local\\npm-cache'), 'C:\\Users\\Admin\\AppData\\Local\\npm-cache')
  assert.equal(extractDirectoryScanTarget('DIR:C:/Users/Admin/Documents'), 'C:/Users/Admin/Documents')
  assert.equal(extractDirectoryScanTarget('dir:C:\\'), 'C:\\')
  assert.equal(extractDirectoryScanTarget('dir:C:'), 'C:')
  assert.equal(extractDirectoryScanTarget('dir:\\\\server\\share\\folder'), '\\\\server\\share\\folder')
  assert.equal(extractDirectoryScanTarget('dir:/Users/alice/Downloads'), '/Users/alice/Downloads')
  assert.equal(extractDirectoryScanTarget('dir:/'), '/')
  assert.equal(extractDirectoryScanTarget('dir:~'), '~')
  assert.equal(extractDirectoryScanTarget('dir:~/Desktop'), '~/Desktop')
  assert.equal(extractDirectoryScanTarget('dir:./sub'), './sub')

  // 高级搜索语法或非路径输入：必须返回 null，交由检索引擎处理
  assert.equal(extractDirectoryScanTarget(''), null)
  assert.equal(extractDirectoryScanTarget('dir:'), null)
  assert.equal(extractDirectoryScanTarget('dir:   '), null)
  assert.equal(extractDirectoryScanTarget('dir: report'), null)
  assert.equal(extractDirectoryScanTarget('dir: 财务 2026'), null)
  assert.equal(extractDirectoryScanTarget('dir: *.pdf'), null)
  assert.equal(extractDirectoryScanTarget('dir: C:\\Users\\Admin'), null)
  assert.equal(extractDirectoryScanTarget('dir:ext:pdf'), null)
  assert.equal(extractDirectoryScanTarget('dir:report'), null)
  assert.equal(extractDirectoryScanTarget('report dir:'), null)
})

test('SidecarManager.searchFiles 真实集成：dir:<含空格/连字符路径> 正确走目录树扫描，dir: <关键词> 保留高级目录过滤与结果授权', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-dir-dispatch-')))
  const wechatDir = path.join(root, 'WeChat Files')
  const npmCacheDir = path.join(root, 'npm-cache')
  const emptyDir = path.join(root, 'Empty Folder')
  const reportDir = path.join(root, 'Report 2026')
  const sidecars = new SidecarManager()
  const caller: CallerIdentity = { type: 'main', webContentsId: 77 }
  const registry = { onRemoved: () => () => {}, get: (id: number) => (id === 77 ? caller : undefined) } as unknown as WindowRegistry
  const files = new FileSystemService(registry, path.join(root, 'cache'))
  try {
    await fs.mkdir(path.join(wechatDir, 'wxid_1'), { recursive: true })
    await fs.mkdir(npmCacheDir, { recursive: true })
    await fs.mkdir(emptyDir, { recursive: true })
    await fs.mkdir(reportDir, { recursive: true })
    const bigFile = path.join(wechatDir, 'wxid_1', 'video.mp4')
    const cacheFile = path.join(npmCacheDir, 'index-v5.bin')
    await fs.writeFile(bigFile, Buffer.alloc(4096, 1))
    await fs.writeFile(cacheFile, Buffer.alloc(1024, 2))

    // 1. 含空格路径目录树扫描：返回真实文件、子目录与总字节数
    const wechatScan = await sidecars.searchFiles(`dir:${wechatDir}`, 200)
    assert.equal(wechatScan.total_matches, 1)
    assert.equal(wechatScan.total_bytes, 4096)
    assert.deepEqual(wechatScan.files.map(f => f.path), [bigFile])
    assert.deepEqual(wechatScan.subdirs?.map(s => s.name), ['wxid_1'])

    // 2. 含连字符路径目录树扫描
    const npmScan = await sidecars.searchFiles(`dir:${npmCacheDir}`, 200)
    assert.equal(npmScan.total_matches, 1)
    assert.equal(npmScan.total_bytes, 1024)
    assert.deepEqual(npmScan.files.map(f => f.path), [cacheFile])

    // 3. 真实空目录返回 0 文件，不伪造数据
    const emptyScan = await sidecars.searchFiles(`dir:${emptyDir}`, 200)
    assert.equal(emptyScan.total_matches, 0)
    assert.equal(emptyScan.total_bytes, 0)
    assert.deepEqual(emptyScan.files, [])

    // 4. 不存在目录明确抛错且透传 ENOENT reason
    await assert.rejects(
      () => sidecars.searchFiles(`dir:${path.join(root, 'Missing Dir')}`, 200),
      (err: unknown) => {
        assert.match(String(err), /Directory does not exist|目录不存在/)
        const details = (err as { details?: { public?: { reason?: string } } })?.details
        assert.equal(details?.public?.reason, 'ENOENT')
        return true
      }
    )

    // 4.5 sortBy='mtime-desc' 时按最新修改时间保留小文件，不被旧大文件挤出 Top-N
    const recDir = path.join(root, 'Recent Mix')
    await fs.mkdir(recDir, { recursive: true })
    const oldBig = path.join(recDir, 'old-big.iso')
    const newSmall = path.join(recDir, 'new-small.txt')
    await fs.writeFile(oldBig, Buffer.alloc(65536, 1))
    await fs.writeFile(newSmall, Buffer.alloc(32, 2))
    const oldTime = new Date(Date.now() - 86_400_000 * 30)
    const newTime = new Date()
    await fs.utimes(oldBig, oldTime, oldTime)
    await fs.utimes(newSmall, newTime, newTime)
    const recentTop1 = await sidecars.searchFiles(`dir:${recDir}`, 1, { sortBy: 'mtime-desc' })
    assert.deepEqual(recentTop1.files.map(f => f.path), [newSmall])
    const sizeTop1 = await sidecars.searchFiles(`dir:${recDir}`, 1, { sortBy: 'size-desc' })
    assert.deepEqual(sizeTop1.files.map(f => f.path), [oldBig])

    // 5. 高级检索语法 `dir: report` 走检索引擎（仅匹配目录）且 grantSearchResultsForCaller 按 'search' 正常登记授权
    sidecars.registerFallbackFile({
      name: 'Report 2026',
      path: reportDir,
      size: 0,
      mtime: Date.now(),
      is_dir: true,
      acronym: '',
      pinyin: ''
    })
    sidecars.registerFallbackFile({
      name: 'report.txt',
      path: path.join(root, 'report.txt'),
      size: 16,
      mtime: Date.now(),
      is_dir: false,
      acronym: '',
      pinyin: ''
    })
    const advResult = await sidecars.searchFiles('dir: report', 20)
    assert.deepEqual(advResult.files.map(f => f.path), [reportDir])
    await grantSearchResultsForCaller('dir: report', advResult, caller, files)
    assert.equal(await files.resolveAuthorizedPath(reportDir, caller, 'read', false), reportDir)
  } finally {
    await sidecars.stop()
    await files.stop()
    await fs.rm(root, { recursive: true, force: true })
  }
})
