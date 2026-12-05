import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { WebContents } from 'electron'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import { FileSystemService } from '../../src/main/services/file-system-service.js'
import {
  parseWindowsRecycleInfoBuffer,
  RecycleBinService
} from '../../src/main/services/recycle-bin-service.js'
import type { SystemVolumeSnapshot } from '../../src/main/services/volume-service.js'
import { WindowRegistry } from '../../src/main/windows/window-registry.js'

const FILETIME_EPOCH_DIFF_100NS = 116444736000000000n

/** 构造模拟 Windows $I* v1 二进制元数据缓冲区（24 字节头 + 固定 520 字节 UTF-16LE 路径） */
function buildRecycleInfoV1(originalPath: string, sizeBytes: number, deletedAtMs: number): Buffer {
  const buf = Buffer.alloc(544)
  buf.writeBigUInt64LE(1n, 0)
  buf.writeBigUInt64LE(BigInt(sizeBytes), 8)
  const filetime = deletedAtMs > 0
    ? FILETIME_EPOCH_DIFF_100NS + BigInt(deletedAtMs) * 10000n
    : 0n
  buf.writeBigUInt64LE(filetime, 16)
  buf.write(`${originalPath}\u0000`, 24, 'utf16le')
  return buf
}

/** 构造模拟 Windows $I* v2 二进制元数据缓冲区（28 字节头含 pathLen + 动态 UTF-16LE 路径） */
function buildRecycleInfoV2(originalPath: string, sizeBytes: number, deletedAtMs: number): Buffer {
  const withNul = `${originalPath}\u0000`
  const pathBytes = Buffer.from(withNul, 'utf16le')
  const buf = Buffer.alloc(28 + pathBytes.byteLength)
  buf.writeBigUInt64LE(2n, 0)
  buf.writeBigUInt64LE(BigInt(sizeBytes), 8)
  const filetime = deletedAtMs > 0
    ? FILETIME_EPOCH_DIFF_100NS + BigInt(deletedAtMs) * 10000n
    : 0n
  buf.writeBigUInt64LE(filetime, 16)
  buf.writeUInt32LE(withNul.length, 24)
  pathBytes.copy(buf, 28)
  return buf
}

/** 创建可手动触发 destroyed 事件的模拟 WebContents，用于驱动真实的 WindowRegistry */
function createFakeWebContents(id: number): {
  webContents: WebContents
  destroy(): void
} {
  const emitter = new EventEmitter()
  let destroyed = false
  const webContents = Object.assign(emitter, {
    id,
    isDestroyed: () => destroyed,
    send: () => {}
  }) as unknown as WebContents
  return {
    webContents,
    destroy() {
      if (destroyed) return
      destroyed = true
      emitter.emit('destroyed')
    }
  }
}

function makeAttributedCaller(webContentsId: number, pluginId: string): CallerIdentity {
  return {
    type: 'main',
    webContentsId,
    attributedPlugin: {
      pluginId,
      sessionId: `ds_${pluginId.replace(/[^a-z0-9]/gi, '').padEnd(16, '0').slice(0, 16)}`,
      permissions: new Set(['fs', 'system']),
      source: 'bundled'
    }
  }
}

test('parseWindowsRecycleInfoBuffer 正确解析 v1/v2 二进制头并拒绝越界与损坏数据', () => {
  const deletedAtMs = Date.UTC(2026, 4, 15, 10, 30, 0)

  // v1 格式（含中文路径）
  const v1Buf = buildRecycleInfoV1('C:\\Users\\Alice\\Documents\\预算报表.xlsx', 4096, deletedAtMs)
  const v1 = parseWindowsRecycleInfoBuffer(v1Buf)
  assert.equal(v1.ok, true)
  if (v1.ok) {
    assert.equal(v1.headerVersion, 1)
    assert.equal(v1.originalSizeBytes, 4096)
    assert.equal(v1.deletedAtMs, deletedAtMs)
    assert.equal(v1.originalPath, 'C:\\Users\\Alice\\Documents\\预算报表.xlsx')
    assert.equal(v1.originalName, '预算报表.xlsx')
  }

  // v2 格式（超长多级目录路径）
  const longDir = 'D:\\Projects\\' + 'nested_folder\\'.repeat(25) + 'final.pdf'
  const v2Buf = buildRecycleInfoV2(longDir, 123456, deletedAtMs)
  const v2 = parseWindowsRecycleInfoBuffer(v2Buf)
  assert.equal(v2.ok, true)
  if (v2.ok) {
    assert.equal(v2.headerVersion, 2)
    assert.equal(v2.originalSizeBytes, 123456)
    assert.equal(v2.deletedAtMs, deletedAtMs)
    assert.equal(v2.originalPath, longDir)
    assert.equal(v2.originalName, 'final.pdf')
  }

  // 异常与越界输入
  assert.equal(parseWindowsRecycleInfoBuffer(new Uint8Array(10)).ok, false)

  const unsupportedVer = Buffer.alloc(64)
  unsupportedVer.writeBigUInt64LE(99n, 0)
  assert.equal(parseWindowsRecycleInfoBuffer(unsupportedVer).ok, false)

  // v2 声称的 pathLen 超出缓冲区长度
  const truncatedV2 = Buffer.alloc(40)
  truncatedV2.writeBigUInt64LE(2n, 0)
  truncatedV2.writeUInt32LE(500, 24)
  assert.equal(parseWindowsRecycleInfoBuffer(truncatedV2).ok, false)

  // 含控制字符的路径应被拒绝
  const corruptPath = buildRecycleInfoV2('C:\\bad\u0007file.txt', 10, deletedAtMs)
  assert.equal(parseWindowsRecycleInfoBuffer(corruptPath).ok, false)
})

test('RecycleBinService 完整覆盖枚举、文件/目录恢复、重名防覆盖、符号链接跳过、跨窗口/跨插件拦截与授权校验', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-recycle-bin-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))

  // 构造模拟 C 盘与 D 盘的 $Recycle.Bin 结构
  const fakeRecycleC = path.join(root, 'drive-C', '$Recycle.Bin')
  const fakeRecycleD = path.join(root, 'drive-D', '$Recycle.Bin')
  const sidC = path.join(fakeRecycleC, 'S-1-5-21-1000-2000-1001')
  const sidD = path.join(fakeRecycleD, 'S-1-5-21-1000-2000-1002')
  const nonSidDir = path.join(fakeRecycleC, 'NotASidDir')
  const outsideSecretDir = path.join(root, 'outside-secret')
  const authorizedOutDir = path.join(root, 'authorized-out')
  const unauthorizedOutDir = path.join(root, 'unauthorized-out')

  await Promise.all([
    fs.mkdir(sidC, { recursive: true }),
    fs.mkdir(sidD, { recursive: true }),
    fs.mkdir(nonSidDir, { recursive: true }),
    fs.mkdir(outsideSecretDir, { recursive: true }),
    fs.mkdir(authorizedOutDir, { recursive: true }),
    fs.mkdir(unauthorizedOutDir, { recursive: true })
  ])

  const deletedAtMs = Date.UTC(2026, 5, 1, 8, 0, 0)

  // 1. C 盘 v2 文件条目
  const v2DataPath = path.join(sidC, '$RABCD01.txt')
  const v2InfoPath = path.join(sidC, '$IABCD01.txt')
  await fs.writeFile(v2DataPath, 'hello recycle v2', 'utf8')
  await fs.writeFile(v2InfoPath, buildRecycleInfoV2('C:\\Users\\Demo\\report.txt', 16, deletedAtMs))

  // 2. C 盘目录条目（含子文件与目录内部联接点，验证递归恢复时跳过内部符号链接）
  const dirDataPath = path.join(sidC, '$RDIR001')
  const dirInfoPath = path.join(sidC, '$IDIR001')
  await fs.mkdir(path.join(dirDataPath, 'nested'), { recursive: true })
  await fs.writeFile(path.join(dirDataPath, 'nested', 'note.md'), '# recovered note', 'utf8')
  await fs.writeFile(dirInfoPath, buildRecycleInfoV1('C:\\Users\\Demo\\docs', 16, deletedAtMs))
  await fs.writeFile(path.join(outsideSecretDir, 'secret.txt'), 'TOP_SECRET', 'utf8')
  // Windows 下 junction 无需管理员权限即可创建真实目录符号链接
  const innerLinkPath = path.join(dirDataPath, 'escape-link')
  await fs.symlink(outsideSecretDir, innerLinkPath, process.platform === 'win32' ? 'junction' : 'dir')

  // 3. C 盘顶层 $R 符号链接条目（扫描必须直接跳过）
  const topSymlinkPath = path.join(sidC, '$RLINK99')
  await fs.symlink(outsideSecretDir, topSymlinkPath, process.platform === 'win32' ? 'junction' : 'dir')

  // 4. D 盘无 $I 配对的 raw 条目
  const rawDataPath = path.join(sidD, '$RRAW777.bin')
  await fs.writeFile(rawDataPath, Buffer.from([1, 2, 3, 4, 5]))

  // 5. 非 SID 目录下的干扰条目（不应被扫描）
  await fs.writeFile(path.join(nonSidDir, '$RIGNORE.txt'), 'ignored', 'utf8')

  const registry = new WindowRegistry()
  const win1 = createFakeWebContents(101)
  const win2 = createFakeWebContents(102)
  registry.registerMain(win1.webContents)
  registry.registerMain(win2.webContents)

  let fakeNow = Date.UTC(2026, 6, 1, 12, 0, 0)
  const files = new FileSystemService(registry, path.join(root, 'cache'), () => fakeNow)
  const mockVolumes: SystemVolumeSnapshot = {
    volumes: [
      { path: 'C:\\', label: 'OS', fileSystem: 'NTFS', totalBytes: 1000, usedBytes: 500, availableBytes: 500, capacityGroup: 'c' },
      { path: 'D:\\', label: 'Data', fileSystem: 'NTFS', totalBytes: 2000, usedBytes: 200, availableBytes: 1800, capacityGroup: 'd' },
      { path: 'Z:\\', label: 'Empty', fileSystem: 'NTFS', totalBytes: 1000, usedBytes: 0, availableBytes: 1000, capacityGroup: 'z' }
    ],
    partial: false,
    errors: []
  }

  const service = new RecycleBinService(files, registry, {
    platform: 'win32',
    now: () => fakeNow,
    listVolumes: async () => mockVolumes,
    resolveRecycleRoot: (drive) => {
      if (drive === 'C') return fakeRecycleC
      if (drive === 'D') return fakeRecycleD
      return path.join(root, `drive-${drive}`, '$Recycle.Bin')
    }
  })

  t.after(() => {
    service.stop()
    files.stop()
    registry.clear()
  })

  const callerPluginA = makeAttributedCaller(101, 'data-recovery')
  const callerPluginB = makeAttributedCaller(101, 'other-plugin')
  const callerWindow2 = makeAttributedCaller(102, 'data-recovery')

  // 默认自动通过 listVolumes 扫描（Z 盘目录不存在应静默跳过，不报错）
  const listRes = await service.list({}, callerPluginA)
  assert.equal(listRes.success, true)
  assert.deepEqual(listRes.data.scannedDrives, ['C', 'D', 'Z'])
  assert.deepEqual(listRes.data.readSuccessDrives, ['C', 'D'])
  assert.deepEqual(listRes.data.inaccessibleSids, [])
  // 应恰好包含 3 条有效记录（v2 文件、目录、raw 文件），跳过符号链接与非 SID 目录
  assert.equal(listRes.data.items.length, 3)

  const fileItem = listRes.data.items.find((item) => item.name === 'report.txt')
  const dirItem = listRes.data.items.find((item) => item.name === 'docs')
  const rawItem = listRes.data.items.find((item) => item.name === '$RRAW777.bin')
  assert.ok(fileItem, '应解析出 v2 文件 report.txt')
  assert.ok(dirItem, '应解析出 v1 目录 docs')
  assert.ok(rawItem, '应保留无 $I 的 raw 条目')
  assert.equal(fileItem.metadataStatus, 'parsed')
  assert.equal(fileItem.deletedAtMs, deletedAtMs)
  assert.equal(fileItem.originalPath, 'C:\\Users\\Demo\\report.txt')
  assert.equal(dirItem.isDirectory, true)
  assert.equal(rawItem.metadataStatus, 'raw')
  assert.equal(rawItem.sizeBytes, 5)

  // 未授权的目标目录必须被 PERMISSION_DENIED 拦截
  await assert.rejects(
    service.restore({ restoreToken: fileItem.restoreToken, targetDir: unauthorizedOutDir }, callerPluginA),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.permissionDenied
  )

  // 为窗口 101 授权输出目录
  await files.grantFolder(authorizedOutDir, callerPluginA)

  // 跨插件使用 restoreToken 必须被 PERMISSION_DENIED 拦截
  await assert.rejects(
    service.restore({ restoreToken: fileItem.restoreToken, targetDir: authorizedOutDir }, callerPluginB),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.permissionDenied
  )

  // 跨窗口使用 restoreToken 必须被 PERMISSION_DENIED 拦截
  await files.grantFolder(authorizedOutDir, callerWindow2)
  await assert.rejects(
    service.restore({ restoreToken: fileItem.restoreToken, targetDir: authorizedOutDir }, callerWindow2),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.permissionDenied
  )

  // 非法文件名（. / ..）拒绝
  for (const badName of ['.', '..']) {
    await assert.rejects(
      service.restore({ restoreToken: fileItem.restoreToken, targetDir: authorizedOutDir, fileName: badName }, callerPluginA),
      (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.invalidRequest
    )
  }

  // 正常恢复普通文件，并验证重名防覆盖（report.txt -> report_1.txt）及非法字符清洗
  const firstRestore = await service.restore(
    { restoreToken: fileItem.restoreToken, targetDir: authorizedOutDir },
    callerPluginA
  )
  assert.equal(firstRestore.success, true)
  assert.equal(path.basename(firstRestore.data.restoredPath), 'report.txt')
  assert.equal(firstRestore.data.sizeBytes, 16)
  assert.equal(await fs.readFile(firstRestore.data.restoredPath, 'utf8'), 'hello recycle v2')

  const secondRestore = await service.restore(
    { restoreToken: fileItem.restoreToken, targetDir: authorizedOutDir },
    callerPluginA
  )
  assert.equal(path.basename(secondRestore.data.restoredPath), 'report_1.txt')
  assert.equal(await fs.readFile(secondRestore.data.restoredPath, 'utf8'), 'hello recycle v2')

  const sanitizedRestore = await service.restore(
    { restoreToken: fileItem.restoreToken, targetDir: authorizedOutDir, fileName: '..\\bad/dir:name?.txt' },
    callerPluginA
  )
  assert.equal(path.basename(sanitizedRestore.data.restoredPath), '..baddirname.txt')
  assert.equal(path.dirname(sanitizedRestore.data.restoredPath), authorizedOutDir)

  // 验证恢复产物已获得只读结果授权（可经 FileSystemService 读取）
  const resolvedGranted = await files.resolveAuthorizedPath(firstRestore.data.restoredPath, callerPluginA, 'read', false)
  assert.equal(resolvedGranted.toLowerCase(), firstRestore.data.restoredPath.toLowerCase())

  // 正常恢复目录：验证递归复制子文件、跳过内部符号链接、且二次恢复自动加 _1 后缀
  const dirRestore1 = await service.restore(
    { restoreToken: dirItem.restoreToken, targetDir: authorizedOutDir },
    callerPluginA
  )
  assert.equal(path.basename(dirRestore1.data.restoredPath), 'docs')
  assert.equal(
    await fs.readFile(path.join(dirRestore1.data.restoredPath, 'nested', 'note.md'), 'utf8'),
    '# recovered note'
  )
  await assert.rejects(fs.lstat(path.join(dirRestore1.data.restoredPath, 'escape-link')), { code: 'ENOENT' })

  const dirRestore2 = await service.restore(
    { restoreToken: dirItem.restoreToken, targetDir: authorizedOutDir },
    callerPluginA
  )
  assert.equal(path.basename(dirRestore2.data.restoredPath), 'docs_1')

  // 过期 token 应被拒绝
  fakeNow += 31 * 60 * 1000
  await assert.rejects(
    service.restore({ restoreToken: rawItem.restoreToken, targetDir: authorizedOutDir }, callerPluginA),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.permissionDenied
  )

  // 窗口关闭后应自动清理该窗口签发的所有令牌
  const freshList = await service.list({ drives: ['D'] }, callerPluginA)
  assert.deepEqual(freshList.data.scannedDrives, ['D'])
  assert.equal(freshList.data.items.length, 1)
  const freshToken = freshList.data.items[0]!.restoreToken
  win1.destroy()
  await assert.rejects(
    service.restore({ restoreToken: freshToken, targetDir: authorizedOutDir }, callerPluginA),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.permissionDenied
  )
})

test('RecycleBinService 在非 win32 平台调用 list/restore 均抛出 NOT_SUPPORTED', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-recycle-nonwin-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))

  const registry = new WindowRegistry()
  const files = new FileSystemService(registry, path.join(root, 'cache'))
  const macService = new RecycleBinService(files, registry, { platform: 'darwin' })
  t.after(() => {
    macService.stop()
    files.stop()
    registry.clear()
  })

  const caller: CallerIdentity = { type: 'main', webContentsId: 1 }
  await assert.rejects(
    macService.list({}, caller),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.notSupported
  )
  await assert.rejects(
    macService.restore({ restoreToken: 'A'.repeat(32), targetDir: '/tmp/out' }, caller),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.notSupported
  )
})
