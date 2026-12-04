import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import { FileSystemService } from '../../src/main/services/file-system-service.js'
import { PersistedPathGrantStore } from '../../src/main/services/persisted-path-grant-store.js'
import { ScreenshotsService } from '../../src/main/services/screenshots-service.js'
import { extractGeneratedResultPaths } from '../../src/main/ipc/router.js'
import type { WindowRegistry } from '../../src/main/windows/window-registry.js'

function createPluginCaller(webContentsId: number, pluginId: string, permissions: readonly string[] = ['fs']): CallerIdentity {
  return {
    type: 'main',
    webContentsId,
    attributedPlugin: {
      pluginId,
      sessionId: `test-session-${webContentsId}-${pluginId}`,
      permissions: new Set(permissions),
      source: 'installed'
    }
  }
}

function createRegistry(callers: readonly CallerIdentity[]): {
  registry: WindowRegistry
  remove: (webContentsId: number) => void
} {
  const map = new Map<number, CallerIdentity>(callers.map((c) => [c.webContentsId, c]))
  let onRemovedListener: ((webContentsId: number) => void) | undefined
  const registry = {
    onRemoved(listener: (webContentsId: number) => void) {
      onRemovedListener = listener
      return () => {
        onRemovedListener = undefined
      }
    },
    get(webContentsId: number) {
      return map.get(webContentsId)
    }
  } as unknown as WindowRegistry
  return {
    registry,
    remove(webContentsId: number) {
      map.delete(webContentsId)
      onRemovedListener?.(webContentsId)
    }
  }
}

test('grantSavePath 保持 write-only 禁止读回字节，写盘成功后仅放行 shell 定位/打开（reveal）', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-save-read-')))
  const caller = createPluginCaller(1, 'archive-manager')
  const { registry } = createRegistry([caller])
  const service = new FileSystemService(registry, path.join(root, 'cache'))
  try {
    const existingTarget = path.join(root, 'existing.txt')
    await fs.writeFile(existingTarget, 'secret-before-overwrite', 'utf8')
    await service.grantSavePath(existingTarget, caller)

    // 安全红线：写入前既不能读回字节，也不能 reveal
    await assert.rejects(
      service.readFile({ path: existingTarget, encoding: 'utf8' }, caller),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )
    await assert.rejects(
      service.resolveAuthorizedPath(existingTarget, caller, 'reveal', false),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )

    // 真正成功写盘后：依然禁止 filesystem_read_file（严守 write-only 红线），但允许 shell_open_path / show_item_in_folder（reveal）
    await service.writeFile({ path: existingTarget, content: 'new-output', encoding: 'utf8', overwrite: true }, caller)
    await assert.rejects(
      service.readFile({ path: existingTarget, encoding: 'utf8' }, caller),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )
    assert.equal(await service.resolveAuthorizedPath(existingTarget, caller, 'reveal', false), existingTarget)

    // 流式分片写入 finishWrite 成功后同样仅放行 reveal，不放行 readFile
    const streamedTarget = path.join(root, 'streamed.bin')
    await service.grantSavePath(streamedTarget, caller)
    await assert.rejects(
      service.resolveAuthorizedPath(streamedTarget, caller, 'reveal', true),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )
    const payload = Buffer.from('chunked-data', 'utf8')
    const started = await service.startWrite({ path: streamedTarget, totalSize: payload.byteLength }, caller)
    await service.writeChunk({ handle: started.handle, offset: 0, content: payload.toString('base64') }, caller)
    await service.finishWrite(started.handle, caller)
    assert.equal(await service.resolveAuthorizedPath(streamedTarget, caller, 'reveal', false), streamedTarget)
    await assert.rejects(
      service.readFile({ path: streamedTarget, encoding: 'utf8' }, caller),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )
  } finally {
    await service.stop()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('PersistedPathGrantStore 跨重启生效、按插件严格隔离，并拒绝系统敏感目录与宿主保护目录', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-persisted-grants-')))
  const storeFile = path.join(root, 'data', 'persisted-path-grants.json')
  const protectedDataDir = path.join(root, 'data')
  const userDir = path.join(root, 'workspace')
  const userFile = path.join(userDir, 'demo.sqlite')
  const nonPersistedFile = path.join(root, 'dragged.txt')
  await fs.mkdir(protectedDataDir, { recursive: true })
  await fs.mkdir(userDir, { recursive: true })
  await fs.writeFile(userFile, 'sqlite-bytes', 'utf8')
  await fs.writeFile(nonPersistedFile, 'drag-only', 'utf8')

  const pluginA = createPluginCaller(10, 'quick-folders')
  const pluginB = createPluginCaller(11, 'other-plugin')

  // 第一次运行：通过系统对话框（persist: true）授权目录与文件
  const store1 = new PersistedPathGrantStore({ filePath: storeFile, protectedRoots: [protectedDataDir] })
  const { registry: reg1 } = createRegistry([pluginA, pluginB])
  const fs1 = new FileSystemService(reg1, path.join(root, 'cache'), Date.now, undefined, {
    protectedTrashRoots: [protectedDataDir],
    persistedGrants: store1
  })
  try {
    await fs1.grantFolder(userDir, pluginA, { persist: true })
    // 未设置 persist（例如拖拽/剪贴板）不得落盘
    await fs1.grantOpenPath(nonPersistedFile, pluginA)
    // 尝试把宿主保护目录或包含保护目录的父目录持久化必须被拦截
    assert.equal(await store1.recordGrant({ pluginId: 'quick-folders', path: protectedDataDir, recursive: true, read: true, write: true }), false)
    assert.equal(await store1.recordGrant({ pluginId: 'quick-folders', path: root, recursive: true, read: true, write: true }), false)
    if (process.platform === 'win32') {
      assert.equal(await store1.recordGrant({ pluginId: 'quick-folders', path: 'C:\\Windows', recursive: true, read: true, write: true }), false)
      assert.equal(await store1.recordGrant({ pluginId: 'quick-folders', path: 'C:\\', recursive: true, read: true, write: true }), false)
    }
    await store1.flush()
  } finally {
    await fs1.stop()
  }

  // 模拟应用重启：全新 FileSystemService 与新 webContentsId（纯内存表为空）
  const store2 = new PersistedPathGrantStore({ filePath: storeFile, protectedRoots: [protectedDataDir] })
  const pluginARestarted = createPluginCaller(20, 'quick-folders')
  const pluginBRestarted = createPluginCaller(21, 'other-plugin')
  const { registry: reg2 } = createRegistry([pluginARestarted, pluginBRestarted])
  const fs2 = new FileSystemService(reg2, path.join(root, 'cache'), Date.now, undefined, {
    protectedTrashRoots: [protectedDataDir],
    persistedGrants: store2
  })
  try {
    // 同一插件跨重启后直接读写此前对话框选定的目录及子文件均通过
    const resolvedRead = await fs2.resolveAuthorizedPath(userFile, pluginARestarted, 'read', false)
    assert.equal(resolvedRead, userFile)
    const resolvedWrite = await fs2.resolveAuthorizedPath(path.join(userDir, 'new.txt'), pluginARestarted, 'write', true)
    assert.equal(resolvedWrite, path.join(userDir, 'new.txt'))

    // 非对话框持久化文件（如拖拽）重启后不得放行
    await assert.rejects(
      fs2.resolveAuthorizedPath(nonPersistedFile, pluginARestarted, 'read', false),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )

    // 跨插件严格隔离：pluginB 不可使用 pluginA 的持久化书签
    await assert.rejects(
      fs2.resolveAuthorizedPath(userFile, pluginBRestarted, 'read', false),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )

    // 清理书签后立即失效
    const listed = await fs2.listPersistedGrants('quick-folders')
    assert.equal(listed.length, 1)
    const removed = await fs2.clearPersistedGrants({ pluginId: 'quick-folders' })
    assert.equal(removed, 1)
    await assert.rejects(
      fs2.resolveAuthorizedPath(userFile, pluginARestarted, 'read', false),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )
  } finally {
    await fs2.stop()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('tool-output 结果授权允许读取与受限回收站，并按插件隔离且自动继承至独立弹出窗口', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-tool-output-')))
  const protectedRoot = path.join(root, 'protected')
  const outputDir = path.join(root, 'downloads')
  await fs.mkdir(protectedRoot, { recursive: true })
  await fs.mkdir(outputDir, { recursive: true })

  const outA = path.join(outputDir, 'video.mp4')
  const outB = path.join(outputDir, 'secret-b.pdf')
  const protectedFile = path.join(protectedRoot, 'db.sqlite')
  await fs.writeFile(outA, 'mp4-data', 'utf8')
  await fs.writeFile(outB, 'pdf-data', 'utf8')
  await fs.writeFile(protectedFile, 'host-db', 'utf8')

  const win1PluginA = createPluginCaller(1, 'multi-download', ['fs'])
  const win1PluginB = createPluginCaller(1, 'pdf', ['fs'])
  const popoutWinPluginA = createPluginCaller(2, 'multi-download', ['fs'])
  const popoutWinPluginB = createPluginCaller(2, 'pdf', ['fs'])
  const { registry } = createRegistry([
    { type: 'main', webContentsId: 1 },
    { type: 'main', webContentsId: 2 }
  ])
  const service = new FileSystemService(registry, path.join(root, 'cache'), Date.now, undefined, {
    protectedTrashRoots: [protectedRoot]
  })
  try {
    await service.grantResultPaths(win1PluginA, [
      { path: outA, isDir: false },
      { path: protectedFile, isDir: false }
    ], 'tool-output')
    await service.grantResultPaths(win1PluginB, [{ path: outB, isDir: false }], 'tool-output')

    // 正常输出文件允许读取和回收站，禁止直接写入覆写
    assert.equal(await service.resolveAuthorizedPath(outA, win1PluginA, 'read', false), outA)
    assert.equal(await service.resolveAuthorizedPath(outA, win1PluginA, 'trash', false), outA)
    await assert.rejects(
      service.resolveAuthorizedPath(outA, win1PluginA, 'write', false),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )
    // 宿主保护目录内的文件即使进入结果表也绝对不允许移入回收站
    await assert.rejects(
      service.resolveAuthorizedPath(protectedFile, win1PluginA, 'trash', false),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )

    // 独立窗口自动继承：只转交 multi-download 的结果授权，绝不泄露 pdf 的结果授权
    const transfer = await service.transferPluginGrants({ type: 'main', webContentsId: 1 }, 2, 'multi-download')
    assert.ok(transfer.transferred >= 1)
    assert.equal(await service.resolveAuthorizedPath(outA, popoutWinPluginA, 'read', false), outA)
    assert.equal(await service.resolveAuthorizedPath(outA, popoutWinPluginA, 'trash', false), outA)
    await assert.rejects(
      service.resolveAuthorizedPath(outB, popoutWinPluginB, 'read', false),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )

    // 回滚后目标窗口授权被撤销
    transfer.revoke()
    await assert.rejects(
      service.resolveAuthorizedPath(outA, popoutWinPluginA, 'read', false),
      (err) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
    )
  } finally {
    await service.stop()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('ScreenshotsService 纳入 appScreenshotsDir 并支持 invalidateCache 与安全删除', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-screenshots-')))
  const appShotsDir = path.join(root, 'DataV2', 'Screenshots')
  await fs.mkdir(appShotsDir, { recursive: true })
  const trashed: string[] = []
  const service = new ScreenshotsService({
    appScreenshotsDir: appShotsDir,
    trashItem: async (filePath) => {
      trashed.push(filePath)
      await fs.rm(filePath, { force: true })
    }
  })

  try {
    assert.equal(service.getDefaultLocations()[0], appShotsDir)
    // 首次空扫描触发 5 秒缓存
    const initial = service.scanScreenshotsReport(true)
    const shotPath = path.join(appShotsDir, 'ZTools_Region_2026-12-04_10-03-56.png')
    await fs.writeFile(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    // 失效缓存后立即可扫描、可解析、可安全移入回收站
    service.invalidateCache()
    const afterCapture = service.scanScreenshotsReport(false)
    assert.ok(afterCapture.screenshots.length >= initial.screenshots.length)
    assert.ok(afterCapture.screenshots.some((item) => item.path === shotPath))

    const resolved = await service.resolveScannedScreenshot(shotPath)
    assert.equal(resolved.path, shotPath)
    assert.equal(await service.deleteScreenshot(resolved.path), true)
    assert.deepEqual(trashed, [shotPath])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('extractGeneratedResultPaths 仅提取白名单字段中的绝对路径', () => {
  const sampleFile = path.resolve(os.tmpdir(), 'sample-out.png')
  const sampleDir = path.resolve(os.tmpdir(), 'sample-dir')
  const sampleListFile = path.resolve(os.tmpdir(), 'batch-1.mp3')
  const entries = extractGeneratedResultPaths({
    outputPath: sampleFile,
    outputDir: sampleDir,
    relativeIgnored: 'relative/path.png',
    unrelatedText: sampleFile,
    data: {
      outputPaths: [sampleListFile, 'not-absolute.txt'],
      files: [{ path: sampleFile, isDir: false }]
    }
  })
  assert.ok(entries.some((e) => e.path === sampleFile && e.isDir === false))
  assert.ok(entries.some((e) => e.path === sampleDir && e.isDir === true))
  assert.ok(entries.some((e) => e.path === sampleListFile && e.isDir === false))
  assert.equal(entries.some((e) => e.path.includes('relative') || e.path.includes('not-absolute')), false)
})
