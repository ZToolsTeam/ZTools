import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import { runtimePathsForBusinessDataRoot } from '../../src/main/runtime/runtime-paths.js'
import {
  AUTHENTICODE_ENCODED_COMMAND,
  parseAuthenticodeOutput,
  queryAuthenticodeSignature,
  verifyWindowsInstallerSignature,
  type AuthenticodeSignatureInfo
} from '../../src/main/platform/windows/authenticode.js'
import { UpdateService, type UpdateSource } from '../../src/main/services/update-service.js'
import { getLocaleSetting, getResolvedLocale, setLocale } from '../../src/main/i18n/index.js'

// Windows 更新器只在进程边界替换；路径、文件与下载服务使用真实实现，可跨平台回归。
// 更新来源由主进程版本提供；这里用一个经测试 fetch 读取的通用来源，覆盖与版本无关的校验、比较与下载链路
const TEST_LATEST_URL = 'https://updates.example/latest.json'
function testUpdateSource(fetchImpl: typeof fetch): UpdateSource {
  return {
    async fetchLatest({ signal }) {
      const response = await fetchImpl(TEST_LATEST_URL, { signal })
      return await response.json() as unknown
    }
  }
}


test('update service preserves the legacy response shape and verifies downloads', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-service-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  const body = Buffer.from('verified installer payload')
  const checksum = createHash('sha256').update(body).digest('hex')
  const calls: string[] = []
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input)
    calls.push(url)
    if (url === TEST_LATEST_URL) {
      return new Response(JSON.stringify({
        app: { version: '2.0.0', url: 'https://cdn.example/ZToolsSetup.exe', file_size: body.length, checksum },
        web: {
          version: '2.0.0',
          url: 'https://cdn.example/web.zip',
          file_size: 0,
          checksum: '',
          min_app_version: '1.0.0'
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } })
  }
  const service = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    updateSource: testUpdateSource(fetchImpl),
    fetchImpl
  })
  const progress: number[] = []
  const removeProgressListener = service.onProgress((event) => progress.push(event.percent))

  const checked = await service.check({ source: 'manual' })
  assert.equal(checked.success, true)
  assert.equal(checked.app?.downloadUrl, 'https://cdn.example/ZToolsSetup.exe')
  assert.equal(checked.app?.fileSize, body.length)
  assert.equal(checked.web?.version, '2.0.0')
  assert.equal(checked.web?.minAppVersion, '1.0.0')

  const downloaded = await service.download({
    type: 'app',
    version: '2.0.0',
    downloadUrl: 'https://cdn.example/ZToolsSetup.exe',
    checksum,
    fileSize: body.length
  })
  assert.equal(await fs.readFile(downloaded.path, 'utf8'), body.toString('utf8'))
  assert.ok(progress.length >= 2)
  assert.equal(progress.at(-1), 100)
  const restartedService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl
  })
  const restarted = await restartedService.download({
    type: 'app',
    version: '2.0.0',
    downloadUrl: 'https://cdn.example/ZToolsSetup.exe',
    checksum,
    fileSize: body.length
  })
  assert.equal(restarted.operationId, downloaded.operationId)
  assert.equal(calls.length, 2)
  const repeated = await service.download({
    type: 'app',
    version: '2.0.0',
    downloadUrl: 'https://cdn.example/ZToolsSetup.exe',
    checksum,
    fileSize: body.length
  })
  assert.equal(repeated.operationId, downloaded.operationId)
  assert.equal(calls.length, 2)
  const cancelled = service.cancel()
  assert.deepEqual(cancelled.cancelled, [downloaded.operationId])
  // cancel() 触发异步 fs.rm 清理，在并发测试磁盘负载下有界轮询等待删除落盘
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const stillExists = await fs.access(downloaded.path).then(() => true, () => false)
    if (!stillExists) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await assert.rejects(fs.access(downloaded.path))
  removeProgressListener()
  await fs.rm(root, { recursive: true, force: true })
})

test('web package installation requires the independent resource service', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-web-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const service = new UpdateService({
    platform: 'win32',
    runtimePaths: runtimePathsForBusinessDataRoot(path.join(root, 'Data')),
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(Buffer.from('unused'))
  })
  await assert.rejects(
    service.install({
      type: 'web',
      version: '2.0.0',
      downloadUrl: 'https://cdn.example/web.zip',
      checksum: '',
      fileSize: 0
    }),
    /Web 更新资源服务尚未启用/
  )
  await fs.rm(root, { recursive: true, force: true })
})

test('App package formats leave install-scope resolution to the native updater', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-updater-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  await fs.mkdir(runtimePaths.installRoot, { recursive: true })
  await fs.writeFile(path.join(runtimePaths.installRoot, 'ZToolsUpdater.exe'), 'updater')
  const payload = Buffer.from('verified package')
  const checksum = createHash('sha256').update(payload).digest('hex')
  const launches: Array<{
    executable: string
    argumentsList: string[]
    cwd: string
    windowsHide: boolean | undefined
    updaterContents: string
  }> = []
  const createService = () => new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (executable, argumentsList, cwd, _signal, options) => {
      launches.push({
        executable,
        argumentsList,
        cwd,
        windowsHide: options?.windowsHide,
        updaterContents: await fs.readFile(executable, 'utf8')
      })
      return 0
    }
  })

  for (const extension of ['exe', 'zip']) {
    const service = createService()
    const targetVersion = `2.0.${extension === 'exe' ? '0' : '1'}`
    const downloadUrl = `https://cdn.example/ZToolsSetup.${extension}`
    const result = await service.install({
      type: 'app',
      version: targetVersion,
      downloadUrl,
      checksum,
      fileSize: payload.length
    })
    const launch = launches.at(-1)
    assert.equal(result.success, true)
    assert.ok(launch)
    assert.equal(path.basename(launch.executable), 'ZToolsUpdater.exe')
    assert.equal(launch.windowsHide, false)
    assert.equal(launch.argumentsList[0], '--ui')
    assert.equal(launch.argumentsList[1]?.startsWith('--source='), true)
    assert.equal(path.extname(launch.argumentsList[1]?.slice('--source='.length) ?? ''), `.${extension}`)
    assert.equal(launch.argumentsList[2], `--target=${runtimePaths.installRoot}`)
    assert.deepEqual(launch.argumentsList.slice(3), [
      '--source-version=1.0.0',
      `--target-version=${targetVersion}`,
      '--updated',
      '--need-cleanup',
      `--lang=${getResolvedLocale()}`
    ])
    assert.equal(launch.cwd, path.dirname(launch.executable))
    assert.equal(launch.updaterContents, 'updater')
    await assert.rejects(service.install({ type: 'app', version: '3.0.0', downloadUrl, checksum, fileSize: payload.length }), /已交接/)
    await service.stop()
  }

  // 当当前版本号为空白时做去空白安全兜底，不传空的 --source-version=
  const blankVersionService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '   ',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (executable, argumentsList, cwd, _signal, options) => {
      launches.push({
        executable,
        argumentsList,
        cwd,
        windowsHide: options?.windowsHide,
        updaterContents: await fs.readFile(executable, 'utf8')
      })
      return 0
    }
  })
  await blankVersionService.install({
    type: 'app',
    version: '2.5.0',
    downloadUrl: 'https://cdn.example/ZToolsSetup-2.5.0.exe',
    checksum,
    fileSize: payload.length
  })
  const blankLaunch = launches.at(-1)
  assert.ok(blankLaunch)
  assert.equal(blankLaunch.windowsHide, false)
  assert.equal(blankLaunch.argumentsList.some((arg) => arg.startsWith('--source-version=')), false)
  assert.ok(blankLaunch.argumentsList.includes('--target-version=2.5.0'))
  await blankVersionService.stop()

  await fs.rm(root, { recursive: true, force: true })
})

test('UAC cancellation and updater launch failures remain visible and retryable', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-updater-errors-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  await fs.mkdir(runtimePaths.installRoot, { recursive: true })
  await fs.writeFile(path.join(runtimePaths.installRoot, 'ZToolsUpdater.exe'), 'updater')
  const payload = Buffer.from('verified package')
  const checksum = createHash('sha256').update(payload).digest('hex')
  let launchError: Error | undefined = new Error('spawn ENOENT')
  let exitCode = 1223
  let downloadCalls = 0
  const service = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => {
      downloadCalls += 1
      return new Response(payload, { status: 200 })
    },
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async () => {
      if (launchError) throw launchError
      return exitCode
    }
  })
  const params = {
    type: 'app' as const,
    version: '2.0.0',
    downloadUrl: 'https://cdn.example/ZToolsSetup.exe',
    checksum,
    fileSize: payload.length
  }

  await assert.rejects(service.install(params), (error: unknown) =>
    error instanceof ZToolsError &&
    error.code === errorCodes.processError &&
    error.message.includes('准备应用更新失败: spawn ENOENT')
  )
  launchError = undefined
  await assert.rejects(service.install(params), (error: unknown) =>
    error instanceof ZToolsError &&
    error.code === errorCodes.cancelled &&
    error.message.includes('用户取消了 UAC 授权')
  )
  exitCode = 7
  await assert.rejects(service.install(params), (error: unknown) =>
    error instanceof ZToolsError &&
    error.code === errorCodes.processError &&
    error.message.includes('退出代码 7')
  )
  exitCode = 0
  const retried = await service.install(params)
  assert.equal(retried.success, true)
  assert.equal(downloadCalls, 1)
  await fs.rm(root, { recursive: true, force: true })
})

test('Windows app update falls back to direct .exe installer when ZToolsUpdater.exe is missing or blocked by policy', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-direct-fallback-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  await fs.mkdir(runtimePaths.installRoot, { recursive: true })
  const payload = Buffer.from('verified setup exe')
  const checksum = createHash('sha256').update(payload).digest('hex')
  const launches: Array<{ executable: string; argumentsList: string[]; cwd: string; windowsHide: boolean | undefined }> = []

  // 1) 便携版安装目录缺失 ZToolsUpdater.exe 时，.exe 包自动回退直装，而 .zip 包拒绝作为进程启动
  const portableZipService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (executable, argumentsList, cwd, _signal, options) => {
      launches.push({ executable, argumentsList, cwd, windowsHide: options?.windowsHide })
      return 0
    }
  })
  await assert.rejects(
    portableZipService.install({
      type: 'app',
      version: '2.0.0',
      downloadUrl: 'https://cdn.example/ZToolsPortable.zip',
      checksum,
      fileSize: payload.length
    }),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.processError
  )
  assert.equal(launches.length, 0)
  await portableZipService.stop()

  const portableExeService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (executable, argumentsList, cwd, _signal, options) => {
      launches.push({ executable, argumentsList, cwd, windowsHide: options?.windowsHide })
      return 0
    }
  })
  const directRes = await portableExeService.install({
    type: 'app',
    version: '2.0.0',
    downloadUrl: 'https://cdn.example/ZToolsSetup.exe',
    checksum,
    fileSize: payload.length
  })
  assert.equal(directRes.success, true)
  assert.equal(launches.length, 1)
  assert.equal(launches[0]?.windowsHide, true)
  assert.equal(path.extname(launches[0]?.executable ?? '').toLowerCase(), '.exe')
  assert.notEqual(path.basename(launches[0]?.executable ?? ''), 'ZToolsUpdater.exe')
  assert.deepEqual(launches[0]?.argumentsList, [
    '/S',
    `/D=${runtimePaths.installRoot}`,
    '--updated',
    '--need-cleanup',
    `--lang=${getResolvedLocale()}`
  ])
  await portableExeService.stop()

  // 2) ZToolsUpdater.exe 存在但临时目录执行被系统策略拦截（EACCES）时，自动回退直接运行已校验安装包
  await fs.writeFile(path.join(runtimePaths.installRoot, 'ZToolsUpdater.exe'), 'updater')
  launches.length = 0
  const policyBlockedService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (executable, argumentsList, cwd, _signal, options) => {
      launches.push({ executable, argumentsList, cwd, windowsHide: options?.windowsHide })
      if (path.basename(executable) === 'ZToolsUpdater.exe') {
        const err = Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })
        throw err
      }
      return 0
    }
  })
  const policyRes = await policyBlockedService.install({
    type: 'app',
    version: '2.0.1',
    downloadUrl: 'https://cdn.example/ZToolsSetup-2.0.1.exe',
    checksum,
    fileSize: payload.length
  })
  assert.equal(policyRes.success, true)
  assert.equal(launches.length, 2)
  assert.equal(path.basename(launches[0]?.executable ?? ''), 'ZToolsUpdater.exe')
  assert.equal(launches[0]?.windowsHide, false)
  assert.ok(launches[0]?.argumentsList.includes('--ui'))
  assert.ok(launches[0]?.argumentsList.includes('--source-version=1.0.0'))
  assert.ok(launches[0]?.argumentsList.includes('--target-version=2.0.1'))
  assert.equal(launches[1]?.windowsHide, true)
  assert.deepEqual(launches[1]?.argumentsList, [
    '/S',
    `/D=${runtimePaths.installRoot}`,
    '--updated',
    '--need-cleanup',
    `--lang=${getResolvedLocale()}`
  ])
  await policyBlockedService.stop()

  await fs.rm(root, { recursive: true, force: true })
})

test('update service compares all four numeric version components and rejects malformed versions', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-version-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  const service = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0.9',
    webVersion: '1.0.0.9',
    updateSource: testUpdateSource(async () => new Response(JSON.stringify({
      app: { version: '1.0.0.10', url: 'https://cdn.example/ZToolsSetup.exe', file_size: 0 },
      web: { version: '1.0.0.8', url: 'https://cdn.example/web.zip', file_size: 0 }
    }), { status: 200 }))
  })
  const checked = await service.check({ source: 'manual' })
  assert.equal(checked.app?.version, '1.0.0.10')
  assert.equal(checked.web, null)

  const malformed = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0.9',
    webVersion: '1.0.0.9',
    updateSource: testUpdateSource(async () => new Response(JSON.stringify({
      app: { version: 'release-latest', url: 'https://cdn.example/ZToolsSetup.exe', file_size: 0 }
    }), { status: 200 }))
  })
  await assert.rejects(malformed.check({ source: 'manual' }), /版本格式无效/)
  await fs.rm(root, { recursive: true, force: true })
})

test('update check without a source makes no request; source faults surface as typed errors', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-source-'))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  const base = { platform: 'win32' as const, runtimePaths, appVersion: '1.0.0', webVersion: '1.0.0' }
  try {
    let fetched = 0
    const countingFetch = (async () => { fetched += 1; return new Response('{}') }) as typeof fetch
    for (const updateSource of [undefined, null]) {
      const noSource = new UpdateService({ ...base, fetchImpl: countingFetch, ...(updateSource === null ? { updateSource } : {}) })
      for (const source of ['startup', 'manual'] as const) {
        assert.deepEqual(await noSource.check({ source }), { success: true, source, app: null, web: null })
      }
    }
    assert.equal(fetched, 0, '没有更新来源时不能发出任何请求')

    const cases: Array<[string, UpdateSource, string]> = [
      ['来源抛普通错误', { fetchLatest: async () => { throw new TypeError('socket hang up') } }, errorCodes.networkError],
      ['来源抛类型化错误', { fetchLatest: async () => { throw new ZToolsError(errorCodes.dataCorrupt, '坏数据') } }, errorCodes.dataCorrupt],
      ['来源返回数组', { fetchLatest: async () => [1, 2] }, errorCodes.dataCorrupt],
      ['来源返回 null', { fetchLatest: async () => null }, errorCodes.dataCorrupt],
      ['更新描述缺版本', { fetchLatest: async () => ({ app: { url: 'https://cdn.example/a.exe' } }) }, errorCodes.dataCorrupt],
      ['篡改的下载地址', { fetchLatest: async () => ({ app: { version: '9.0.0', url: 'file:///C:/evil.exe' } }) }, errorCodes.dataCorrupt],
      ['超大文件', { fetchLatest: async () => ({ web: { version: '2.0.0', url: 'https://cdn.example/w.zip', file_size: Number.MAX_SAFE_INTEGER } }) }, errorCodes.dataCorrupt]
    ]
    for (const [name, updateSource, code] of cases) {
      const service = new UpdateService({ ...base, updateSource })
      await assert.rejects(service.check({ source: 'manual' }), (error: unknown) =>
        error instanceof ZToolsError && error.code === code, name)
    }

    // 来源收到的请求参数与可中止信号；旧版本、同版本不算更新
    let seenSignal: AbortSignal | undefined
    const echo = new UpdateService({ ...base, updateSource: { fetchLatest: async (request) => {
      seenSignal = request.signal
      assert.deepEqual({ appVersion: request.appVersion, webVersion: request.webVersion, source: request.source },
        { appVersion: '1.0.0', webVersion: '1.0.0', source: 'manual' })
      return { app: { version: '1.0.0', url: 'https://cdn.example/a.exe' }, web: { version: '0.9.0', url: 'https://cdn.example/w.zip', file_size: 1 } }
    } } })
    assert.deepEqual(await echo.check({ source: 'manual' }), { success: true, source: 'manual', app: null, web: null })
    assert.equal(seenSignal?.aborted, true, '检查结束后释放请求及未读取的响应体')

    // 20 次并发检查互不干扰
    let concurrent = 0
    const parallel = new UpdateService({ ...base, updateSource: { fetchLatest: async () => {
      concurrent += 1
      await new Promise((resolve) => setImmediate(resolve))
      return { app: { version: '2.0.0', url: 'https://cdn.example/a.exe' }, web: null }
    } } })
    const results = await Promise.all(Array.from({ length: 20 }, () => parallel.check({ source: 'startup' })))
    assert.equal(concurrent, 20)
    assert.ok(results.every((result) => result.app?.version === '2.0.0' && result.web === null))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('cleanupConsumedDownloads removes consumed, outdated, and orphan artifacts while preserving pending newer updates', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-cleanup-'))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'DataV2'))
  const downloadRoot = path.join(runtimePaths.transactionRoot, 'Downloads')
  const maintenanceDir = path.join(runtimePaths.transactionRoot, 'Maintenance', 'stale-session')
  await fs.mkdir(downloadRoot, { recursive: true })
  await fs.mkdir(maintenanceDir, { recursive: true })

  try {
    // 1. 已消费的当前版本更新包（state = 'started'）-> 应被清理
    const consumedExe = path.join(downloadRoot, 'app-2.0.0-op1.exe')
    const consumedMeta = consumedExe + '.json'
    await fs.writeFile(consumedExe, 'consumed-binary')
    await fs.writeFile(consumedMeta, JSON.stringify({
      schemaVersion: 1,
      state: 'started',
      operationId: 'op1',
      type: 'app',
      version: '2.0.0',
      downloadUrl: 'https://cdn.example/ZTools-2.0.0.exe',
      checksum: 'a'.repeat(64),
      fileSize: 15,
      path: consumedExe
    }))

    // 2. 低于当前版本的历史下载包（version = '1.5.0' < '2.0.0'）-> 应被清理
    const outdatedExe = path.join(downloadRoot, 'app-1.5.0-op2.exe')
    const outdatedMeta = outdatedExe + '.json'
    await fs.writeFile(outdatedExe, 'outdated-binary')
    await fs.writeFile(outdatedMeta, JSON.stringify({
      schemaVersion: 1,
      state: 'downloaded',
      operationId: 'op2',
      type: 'app',
      version: '1.5.0',
      downloadUrl: 'https://cdn.example/ZTools-1.5.0.exe',
      checksum: 'b'.repeat(64),
      fileSize: 15,
      path: outdatedExe
    }))

    // 3. 高于当前版本且尚未消费的待安装包（version = '2.1.0' > '2.0.0', state = 'downloaded'）-> 必须保留
    const futureExe = path.join(downloadRoot, 'app-2.1.0-op3.exe')
    const futureMeta = futureExe + '.json'
    await fs.writeFile(futureExe, 'future-binary')
    await fs.writeFile(futureMeta, JSON.stringify({
      schemaVersion: 1,
      state: 'downloaded',
      operationId: 'op3',
      type: 'app',
      version: '2.1.0',
      downloadUrl: 'https://cdn.example/ZTools-2.1.0.exe',
      checksum: 'c'.repeat(64),
      fileSize: 13,
      path: futureExe
    }))

    // 4. 无元数据的孤立安装包与残留 Maintenance 目录 -> needCleanup=true 时应被清理
    const orphanExe = path.join(downloadRoot, 'app-1.9.0-orphan.exe')
    const orphanTmp = path.join(downloadRoot, 'app-2.0.0-partial.exe.tmp')
    await fs.writeFile(orphanExe, 'orphan')
    await fs.writeFile(orphanTmp, 'partial')
    await fs.writeFile(path.join(maintenanceDir, 'ZToolsUpdater.exe'), 'updater-copy')

    const service = new UpdateService({
      platform: 'win32',
      runtimePaths,
      appVersion: '2.0.0',
      webVersion: '2.0.0'
    })

    await service.cleanupConsumedDownloads({ needCleanup: true, retryDelaysMs: [10, 20] })

    await assert.rejects(fs.stat(consumedExe))
    await assert.rejects(fs.stat(consumedMeta))
    await assert.rejects(fs.stat(outdatedExe))
    await assert.rejects(fs.stat(outdatedMeta))
    await assert.rejects(fs.stat(orphanExe))
    await assert.rejects(fs.stat(orphanTmp))
    await assert.rejects(fs.stat(maintenanceDir))

    assert.equal(await fs.readFile(futureExe, 'utf8'), 'future-binary')
    assert.ok((await fs.stat(futureMeta)).isFile())
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('UpdateService 未显式传 arch 时自动归一化原生架构，显式传 arch 时优先采用显式值', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-arch-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))

  const captureArch = async (options: ConstructorParameters<typeof UpdateService>[0]): Promise<{ platform: string; arch: string }> => {
    let observed: { platform: string; arch: string } | undefined
    const service = new UpdateService({
      ...options,
      updateSource: {
        async fetchLatest(request) {
          observed = { platform: request.platform, arch: request.arch }
          return { app: null, web: null }
        }
      }
    })
    try {
      await service.check({ source: 'manual' })
      assert.ok(observed)
      return observed
    } finally {
      await service.stop()
    }
  }

  // Windows WOW64：32 位进程跑在 64 位系统上应上报原生 x64
  assert.deepEqual(
    await captureArch({
      platform: 'win32',
      processArch: 'ia32',
      processorArchitecture: 'x86',
      processorArchitew6432: 'AMD64',
      runtimePaths,
      appVersion: '1.0.0',
      webVersion: '1.0.0'
    }),
    { platform: 'windows', arch: 'x64' }
  )

  // 原生 32 位 Windows：无 PROCESSOR_ARCHITEW6432 时归一化为 ia32
  assert.deepEqual(
    await captureArch({
      platform: 'win32',
      processArch: 'ia32',
      processorArchitecture: 'x86',
      processorArchitew6432: undefined,
      runtimePaths,
      appVersion: '1.0.0',
      webVersion: '1.0.0'
    }),
    { platform: 'windows', arch: 'ia32' }
  )

  // macOS Rosetta：x64 进程且 runningUnderARM64Translation 为 true 应上报原生 arm64
  assert.deepEqual(
    await captureArch({
      platform: 'darwin',
      processArch: 'x64',
      runningUnderARM64Translation: true,
      processorArchitecture: undefined,
      processorArchitew6432: undefined,
      runtimePaths,
      appVersion: '1.0.0',
      webVersion: '1.0.0'
    }),
    { platform: 'macos', arch: 'arm64' }
  )

  // 显式传入 options.arch 时优先使用显式值（保持单测可控）
  assert.deepEqual(
    await captureArch({
      platform: 'darwin',
      arch: 'x64',
      processArch: 'x64',
      runningUnderARM64Translation: true,
      runtimePaths,
      appVersion: '1.0.0',
      webVersion: '1.0.0'
    }),
    { platform: 'macos', arch: 'x64' }
  )
})

test('Windows Authenticode 验签在启动更新器之前拦截未签名/篡改/换签安装包，合法签名放行', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-authenticode-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  await fs.mkdir(runtimePaths.installRoot, { recursive: true })
  await fs.writeFile(path.join(runtimePaths.installRoot, 'ZToolsUpdater.exe'), 'updater')
  const payload = Buffer.from('signed installer payload')
  const checksum = createHash('sha256').update(payload).digest('hex')
  const hostPath = path.join(root, 'ZTools.exe')
  const hostSubject = 'CN=ZTools Team, O=ZTools Inc.'
  const hostThumbprint = 'AABBCCDD11223344556677889900AABBCCDD1122'

  // 1) 底层 verifyWindowsInstallerSignature 单元测试：合法签名、无效签名、换签、开发态受控跳过
  const validSig: AuthenticodeSignatureInfo = {
    status: 'Valid',
    subject: hostSubject,
    thumbprint: hostThumbprint
  }
  const verified = await verifyWindowsInstallerSignature('C:\\tmp\\ZToolsSetup.exe', {
    isPackaged: true,
    hostExecutablePath: hostPath,
    querySignature: async () => validSig
  })
  assert.equal(verified?.status, 'Valid')

  // 签名无效（NotSigned / HashMismatch）必须 Fail-Closed 抛 DATA_CORRUPT
  for (const badStatus of ['NotSigned', 'HashMismatch', 'UnknownError']) {
    await assert.rejects(
      verifyWindowsInstallerSignature('C:\\tmp\\ZToolsSetup.exe', {
        isPackaged: true,
        hostExecutablePath: hostPath,
        querySignature: async () => ({ status: badStatus, statusMessage: 'bad sig' })
      }),
      (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.dataCorrupt
    )
  }

  // 换签攻击：安装包签名本身 Valid，但发布者与当前宿主不一致，必须拦截抛 PERMISSION_DENIED
  await assert.rejects(
    verifyWindowsInstallerSignature('C:\\tmp\\EvilSigned.exe', {
      isPackaged: true,
      hostExecutablePath: hostPath,
      querySignature: async (filePath) => filePath === hostPath
        ? validSig
        : { status: 'Valid', subject: 'CN=Evil Corp', thumbprint: '0000111122223333444455556666777788889999' }
    }),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.permissionDenied
  )

  // 开发态（isPackaged: false）未强制时受控跳过；开启 enforceInDev 时仍严格拦截
  assert.equal(
    await verifyWindowsInstallerSignature('C:\\tmp\\DevSetup.exe', {
      isPackaged: false,
      querySignature: async () => ({ status: 'NotSigned' })
    }),
    null
  )
  await assert.rejects(
    verifyWindowsInstallerSignature('C:\\tmp\\DevSetup.exe', {
      isPackaged: false,
      enforceInDev: true,
      querySignature: async () => ({ status: 'NotSigned' })
    }),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.dataCorrupt
  )

  // queryAuthenticodeSignature 使用 -EncodedCommand 与环境变量传参，拒绝空字节与畸形 JSON
  const capturedCommands: Array<{ args: readonly string[]; envTarget: string | undefined }> = []
  const queried = await queryAuthenticodeSignature(
    'C:\\tmp\\setup$(calc).exe',
    undefined,
    async (_file, args, options) => {
      capturedCommands.push({ args, envTarget: options.env.ZTOOLS_AUTH_TARGET_PATH })
      return {
        stdout: JSON.stringify({ Status: 'Valid', Subject: hostSubject, Thumbprint: hostThumbprint }),
        stderr: ''
      }
    }
  )
  assert.equal(queried.status, 'Valid')
  assert.equal(capturedCommands.length, 1)
  assert.ok(capturedCommands[0]?.args.includes('-EncodedCommand'))
  assert.ok(capturedCommands[0]?.args.includes(AUTHENTICODE_ENCODED_COMMAND))
  assert.equal(capturedCommands[0]?.args.join(' ').includes('$(calc)'), false)
  assert.ok(capturedCommands[0]?.envTarget?.includes('setup$(calc).exe'))
  await assert.rejects(
    queryAuthenticodeSignature('C:\\tmp\\bad\0.exe'),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.invalidRequest
  )
  assert.throws(
    () => parseAuthenticodeOutput('not-json'),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.dataCorrupt
  )

  // 2) UpdateService.#installApp 集成：验签失败绝不启动 ZToolsUpdater.exe，验签通过后按序执行
  const events: string[] = []
  const rejectedService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async (installerPath, signal) => {
      events.push(`verify:${path.basename(installerPath)}`)
      await verifyWindowsInstallerSignature(installerPath, {
        isPackaged: true,
        hostExecutablePath: hostPath,
        signal,
        querySignature: async (target) => target === hostPath
          ? validSig
          : { status: 'Valid', subject: 'CN=Attacker', thumbprint: 'FFFFFFFF' }
      })
    },
    runUpdaterImpl: async () => {
      events.push('runUpdater')
      return 0
    }
  })
  await assert.rejects(
    rejectedService.install({
      type: 'app',
      version: '2.0.0',
      downloadUrl: 'https://cdn.example/ZToolsSetup.exe',
      checksum,
      fileSize: payload.length
    }),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.permissionDenied
  )
  assert.equal(events.some((e) => e === 'runUpdater'), false, '验签失败绝不能启动更新器')
  await rejectedService.stop()

  events.length = 0
  const verifiedService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async (installerPath, signal) => {
      events.push('verify')
      await verifyWindowsInstallerSignature(installerPath, {
        isPackaged: true,
        hostExecutablePath: hostPath,
        signal,
        querySignature: async () => validSig
      })
    },
    runUpdaterImpl: async () => {
      events.push('runUpdater')
      return 0
    }
  })
  const okRes = await verifiedService.install({
    type: 'app',
    version: '2.0.1',
    downloadUrl: 'https://cdn.example/ZToolsSetup-2.0.1.exe',
    checksum,
    fileSize: payload.length
  })
  assert.equal(okRes.success, true)
  assert.deepEqual(events, ['verify', 'runUpdater'])
  await verifiedService.stop()
})

test('Windows 更新交接给外部安装器期间收到应用退出信号时立即和平返回不死锁，且不回滚状态或误删运行中目录', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-handoff-exit-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  await fs.mkdir(runtimePaths.installRoot, { recursive: true })
  await fs.writeFile(path.join(runtimePaths.installRoot, 'ZToolsUpdater.exe'), 'updater')
  const payload = Buffer.from('verified installer binary')
  const checksum = createHash('sha256').update(payload).digest('hex')

  // 1) 模拟真实 ZToolsUpdater.exe 启动后在 Quiesce 中向宿主发 WM_CLOSE 触发退出（不自行先退出）
  let updaterStarted!: () => void
  const updaterLaunched = new Promise<void>((resolve) => { updaterStarted = resolve })
  let observedMaintenanceDir = ''
  let observedSignalAborted = false
  const handoffService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: (_executable, _argumentsList, cwd, signal) => {
      observedMaintenanceDir = cwd
      updaterStarted()
      return new Promise<number>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          observedSignalAborted = true
          reject(new ZToolsError(errorCodes.appStopping, 'Application is exiting'))
        }, { once: true })
      })
    }
  })

  const requestController = new AbortController()
  const installPromise = handoffService.install({
    type: 'app',
    version: '2.0.0',
    downloadUrl: 'https://cdn.example/ZToolsSetup-2.0.0.exe',
    checksum,
    fileSize: payload.length
  }, requestController.signal)

  await updaterLaunched
  assert.equal(handoffService.isAppHandoffInProgress, true)

  // 模拟 router.stop() 中止请求信号 + coreServices.stop() 调用 update.stop()
  requestController.abort(errorCodes.appStopping)
  const stopStartedAt = Date.now()
  const [installResult] = await Promise.all([installPromise, handoffService.stop()])
  const stopElapsedMs = Date.now() - stopStartedAt

  assert.equal(installResult.success, true)
  assert.equal(installResult.state, 'started')
  assert.equal(installResult.restartRequired, true)
  assert.equal(observedSignalAborted, true, '必须向外部更新器等待器传递停止信号避免泄露监听')
  assert.ok(stopElapsedMs < 2000, `update.stop() 必须立即释放而非与 Quiesce 死锁，实际耗时 ${stopElapsedMs}ms`)
  assert.equal(handoffService.isAppHandoffInProgress, true)

  // 运行中的 maintenanceRoot 不得在交接退出时被删除
  assert.ok((await fs.stat(path.join(observedMaintenanceDir, 'ZToolsUpdater.exe'))).isFile())
  // 下载元数据保持 state = 'started'，供新版启动后由 cleanupConsumedDownloads 清理
  const downloadRoot = path.join(runtimePaths.transactionRoot, 'Downloads')
  const metaFiles = (await fs.readdir(downloadRoot)).filter((name) => name.endsWith('.json'))
  assert.equal(metaFiles.length, 1)
  const persistedMeta = JSON.parse(await fs.readFile(path.join(downloadRoot, metaFiles[0]!), 'utf8')) as { state: string }
  assert.equal(persistedMeta.state, 'started')

  // 2) 交接启动外部更新器之前（验签阶段）收到 APP_STOPPING，仍应正常抛 APP_STOPPING 并保持未交接状态
  let verifyStarted!: () => void
  const verifyInProgress = new Promise<void>((resolve) => { verifyStarted = resolve })
  const preHandoffService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async (_installerPath, signal) => {
      verifyStarted()
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
    runUpdaterImpl: async () => {
      throw new Error('交接前中止不得启动更新器')
    }
  })
  const preController = new AbortController()
  const preInstall = preHandoffService.install({
    type: 'app',
    version: '2.0.1',
    downloadUrl: 'https://cdn.example/ZToolsSetup-2.0.1.exe',
    checksum,
    fileSize: payload.length
  }, preController.signal)
  await verifyInProgress
  preController.abort(errorCodes.appStopping)
  await assert.rejects(
    preInstall,
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.appStopping
  )
  assert.equal(preHandoffService.isAppHandoffInProgress, false)
  await preHandoffService.stop()
})

test('发现已下载安装包/ZIP 且与线上包一致时跳过重复下载、推送 100% 进度并直接启动更新器', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-reuse-consistent-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  const downloadRoot = path.join(runtimePaths.transactionRoot, 'Downloads')
  await fs.mkdir(runtimePaths.installRoot, { recursive: true })
  await fs.mkdir(downloadRoot, { recursive: true })
  await fs.writeFile(path.join(runtimePaths.installRoot, 'ZToolsUpdater.exe'), 'updater')

  // 场景 1：已有无元数据孤立 .exe 安装包，与线上 SHA-256/大小一致 -> 0 次下载、推送 100% 进度并直接启动更新器
  const exePayload = Buffer.from('pre-downloaded-official-exe-payload-2.0.0')
  const exeChecksum = createHash('sha256').update(exePayload).digest('hex')
  const orphanExePath = path.join(downloadRoot, 'ZTools-2.0.0-windows-x64.exe')
  await fs.writeFile(orphanExePath, exePayload)

  let fetchCalls = 0
  const launchedSources: string[] = []
  const exeProgress: number[] = []
  const exeService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => {
      fetchCalls += 1
      return new Response(exePayload, { status: 200 })
    },
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (_executable, argumentsList) => {
      const sourceArg = argumentsList.find((arg) => arg.startsWith('--source='))
      if (sourceArg) launchedSources.push(sourceArg.slice('--source='.length))
      return 0
    }
  })
  exeService.onProgress((event) => exeProgress.push(event.percent))
  const exeResult = await exeService.install({
    type: 'app',
    version: '2.0.0',
    downloadUrl: 'https://cdn.ztools.cn/client-v2/2.0.0/ZTools-2.0.0-windows-x64.exe',
    checksum: exeChecksum,
    fileSize: exePayload.length
  })
  assert.equal(exeResult.success, true)
  assert.equal(fetchCalls, 0, '本地已有与线上一致的 .exe 时不得重复下载')
  assert.equal(exeProgress.at(-1), 100, '命中本地包复用时必须推送 100% 进度供 UI 进入启动阶段')
  assert.equal(launchedSources.length, 1)
  assert.equal(path.resolve(launchedSources[0]!), path.resolve(orphanExePath))
  await exeService.stop()

  // 场景 2：已有无元数据孤立 .zip 更新包，与线上一致 -> 0 次下载直接启动更新器
  const zipPayload = Buffer.from('pre-downloaded-official-zip-payload-2.0.1')
  const zipChecksum = createHash('sha256').update(zipPayload).digest('hex')
  const orphanZipPath = path.join(downloadRoot, 'ZTools-2.0.1-windows-x64.zip')
  await fs.writeFile(orphanZipPath, zipPayload)

  const zipProgress: number[] = []
  const zipService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => {
      fetchCalls += 1
      return new Response(zipPayload, { status: 200 })
    },
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (_executable, argumentsList) => {
      const sourceArg = argumentsList.find((arg) => arg.startsWith('--source='))
      if (sourceArg) launchedSources.push(sourceArg.slice('--source='.length))
      return 0
    }
  })
  zipService.onProgress((event) => zipProgress.push(event.percent))
  const zipResult = await zipService.install({
    type: 'app',
    version: '2.0.1',
    downloadUrl: 'https://cdn.ztools.cn/client-v2/2.0.1/ZTools-2.0.1-windows-x64.zip',
    checksum: zipChecksum,
    fileSize: zipPayload.length
  })
  assert.equal(zipResult.success, true)
  assert.equal(fetchCalls, 0, '本地已有与线上一致的 .zip 时不得重复下载')
  assert.equal(zipProgress.at(-1), 100)
  assert.equal(path.resolve(launchedSources.at(-1)!), path.resolve(orphanZipPath))
  await zipService.stop()

  // 场景 3：上次交接后残留 state='started' 且镜像 URL 改变/旧 fileSize=0，但真实文件与线上包一致 -> 重启后直接复用启动
  const retryPayload = Buffer.from('interrupted-handoff-installer-2.0.2')
  const retryChecksum = createHash('sha256').update(retryPayload).digest('hex')
  const retryExePath = path.join(downloadRoot, 'app-2.0.2-prev-op.exe')
  await fs.writeFile(retryExePath, retryPayload)
  await fs.writeFile(retryExePath + '.json', JSON.stringify({
    schemaVersion: 1,
    state: 'started',
    operationId: 'prev-op',
    type: 'app',
    version: '2.0.2',
    downloadUrl: 'https://mirror-old.example/ZTools-2.0.2.exe',
    checksum: retryChecksum,
    fileSize: 0,
    path: retryExePath
  }))

  const retryService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => {
      fetchCalls += 1
      return new Response(retryPayload, { status: 200 })
    },
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (_executable, argumentsList) => {
      const sourceArg = argumentsList.find((arg) => arg.startsWith('--source='))
      if (sourceArg) launchedSources.push(sourceArg.slice('--source='.length))
      return 0
    }
  })
  const retryResult = await retryService.install({
    type: 'app',
    version: '2.0.2',
    downloadUrl: 'https://cdn.ztools.cn/client-v2/2.0.2/ZTools-2.0.2-windows-x64.exe',
    checksum: retryChecksum,
    fileSize: retryPayload.length
  })
  assert.equal(retryResult.success, true)
  assert.equal(retryResult.operationId, 'prev-op')
  assert.equal(fetchCalls, 0, '重启后历史 started 安装包若与线上一致应直接复用而不重复下载')
  assert.equal(path.resolve(launchedSources.at(-1)!), path.resolve(retryExePath))
  await retryService.stop()
})

test('本地已下载安装包/ZIP 与线上不一致或扩展名不匹配时自动清理失效包并重新下载', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-reuse-mismatch-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  const downloadRoot = path.join(runtimePaths.transactionRoot, 'Downloads')
  await fs.mkdir(runtimePaths.installRoot, { recursive: true })
  await fs.mkdir(downloadRoot, { recursive: true })
  await fs.writeFile(path.join(runtimePaths.installRoot, 'ZToolsUpdater.exe'), 'updater')

  // 1) 同版本旧包被篡改/线上重新发包导致哈希不一致 -> 必须删除旧包并重新从线上下载后启动
  const stalePayload = Buffer.from('stale-or-tampered-exe-payload')
  const freshPayload = Buffer.from('fresh-online-exe-payload-2.1.0')
  const freshChecksum = createHash('sha256').update(freshPayload).digest('hex')
  const staleExePath = path.join(downloadRoot, 'app-2.1.0-stale.exe')
  const staleMetaPath = staleExePath + '.json'
  await fs.writeFile(staleExePath, stalePayload)
  await fs.writeFile(staleMetaPath, JSON.stringify({
    schemaVersion: 1,
    state: 'downloaded',
    operationId: 'stale-op',
    type: 'app',
    version: '2.1.0',
    downloadUrl: 'https://cdn.ztools.cn/client-v2/2.1.0/ZTools-2.1.0-windows-x64.exe',
    checksum: createHash('sha256').update(stalePayload).digest('hex'),
    fileSize: stalePayload.length,
    path: staleExePath
  }))

  let fetchCalls = 0
  let launchedSource = ''
  const service = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => {
      fetchCalls += 1
      return new Response(freshPayload, { status: 200, headers: { 'content-length': String(freshPayload.length) } })
    },
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (_executable, argumentsList) => {
      const sourceArg = argumentsList.find((arg) => arg.startsWith('--source='))
      launchedSource = sourceArg ? sourceArg.slice('--source='.length) : ''
      return 0
    }
  })

  const res = await service.install({
    type: 'app',
    version: '2.1.0',
    downloadUrl: 'https://cdn.ztools.cn/client-v2/2.1.0/ZTools-2.1.0-windows-x64.exe',
    checksum: freshChecksum,
    fileSize: freshPayload.length
  })
  assert.equal(res.success, true)
  assert.equal(fetchCalls, 1, '本地包与线上不一致时必须重新下载')
  assert.notEqual(path.resolve(launchedSource), path.resolve(staleExePath))
  assert.equal(await fs.readFile(launchedSource, 'utf8'), freshPayload.toString('utf8'))
  await assert.rejects(fs.access(staleExePath), '失效旧包应被清理')
  await assert.rejects(fs.access(staleMetaPath), '失效旧包元数据应被清理')
  await service.stop()

  // 2) 本地仅存在同内容 .zip 但线上要求 .exe -> 不得跨扩展名误复用，必须下载 .exe
  const crossPayload = Buffer.from('same-bytes-different-ext-2.2.0')
  const crossChecksum = createHash('sha256').update(crossPayload).digest('hex')
  const localZipPath = path.join(downloadRoot, 'ZTools-2.2.0-windows-x64.zip')
  await fs.writeFile(localZipPath, crossPayload)

  let crossFetches = 0
  let crossLaunchedSource = ''
  const crossService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => {
      crossFetches += 1
      return new Response(crossPayload, { status: 200, headers: { 'content-length': String(crossPayload.length) } })
    },
    verifyWindowsInstallerImpl: async () => undefined,
    runUpdaterImpl: async (_executable, argumentsList) => {
      const sourceArg = argumentsList.find((arg) => arg.startsWith('--source='))
      crossLaunchedSource = sourceArg ? sourceArg.slice('--source='.length) : ''
      return 0
    }
  })

  const crossRes = await crossService.install({
    type: 'app',
    version: '2.2.0',
    downloadUrl: 'https://cdn.ztools.cn/client-v2/2.2.0/ZTools-2.2.0-windows-x64.exe',
    checksum: crossChecksum,
    fileSize: crossPayload.length
  })
  assert.equal(crossRes.success, true)
  assert.equal(crossFetches, 1, '扩展名不匹配时不得误复用 .zip 替代 .exe')
  assert.equal(path.extname(crossLaunchedSource).toLowerCase(), '.exe')
  await crossService.stop()
})

test('Windows 应用更新交接前触发 onBeforeAppHandoff 暂停索引重连，UAC 取消时触发 onAppHandoffAborted 恢复，正常交接退出时不误恢复', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-update-handoff-hooks-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runtimePaths = runtimePathsForBusinessDataRoot(path.join(root, 'Data'))
  await fs.mkdir(runtimePaths.installRoot, { recursive: true })
  await fs.writeFile(path.join(runtimePaths.installRoot, 'ZToolsUpdater.exe'), 'updater')
  const payload = Buffer.from('signed-installer-payload-2.3.0')
  const checksum = createHash('sha256').update(payload).digest('hex')

  // 1) 用户取消 UAC（1223）：必须按 beforeHandoff -> runUpdater -> handoffAborted 顺序执行
  const cancelEvents: string[] = []
  const cancelService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async () => { cancelEvents.push('verify') },
    onBeforeAppHandoff: async () => { cancelEvents.push('beforeHandoff') },
    onAppHandoffAborted: async () => { cancelEvents.push('handoffAborted') },
    runUpdaterImpl: async () => {
      cancelEvents.push('runUpdater')
      return 1223
    }
  })

  await assert.rejects(
    cancelService.install({
      type: 'app',
      version: '2.3.0',
      downloadUrl: 'https://cdn.example/ZToolsSetup-2.3.0.exe',
      checksum,
      fileSize: payload.length
    }),
    (error: unknown) => error instanceof ZToolsError && error.code === errorCodes.cancelled
  )
  assert.deepEqual(cancelEvents, ['verify', 'beforeHandoff', 'runUpdater', 'handoffAborted'])
  await cancelService.stop()

  // 2) 正常交接给更新器后宿主收到 APP_STOPPING 退出：只触发 beforeHandoff，绝不触发 handoffAborted
  const handoffEvents: string[] = []
  let updaterReady!: () => void
  const updaterReadyPromise = new Promise<void>((resolve) => { updaterReady = resolve })
  const handoffService = new UpdateService({
    platform: 'win32',
    runtimePaths,
    appVersion: '1.0.0',
    webVersion: '1.0.0',
    fetchImpl: async () => new Response(payload, { status: 200 }),
    verifyWindowsInstallerImpl: async () => undefined,
    onBeforeAppHandoff: async () => { handoffEvents.push('beforeHandoff') },
    onAppHandoffAborted: async () => { handoffEvents.push('handoffAborted') },
    runUpdaterImpl: (_executable, _args, _cwd, signal) => {
      handoffEvents.push('runUpdater')
      updaterReady()
      return new Promise<number>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new ZToolsError(errorCodes.appStopping, 'Application is exiting'))
        }, { once: true })
      })
    }
  })

  const controller = new AbortController()
  const installPromise = handoffService.install({
    type: 'app',
    version: '2.3.1',
    downloadUrl: 'https://cdn.example/ZToolsSetup-2.3.1.exe',
    checksum,
    fileSize: payload.length
  }, controller.signal)
  await updaterReadyPromise
  controller.abort(errorCodes.appStopping)
  const [res] = await Promise.all([installPromise, handoffService.stop()])
  assert.equal(res.success, true)
  assert.deepEqual(handoffEvents, ['beforeHandoff', 'runUpdater'])
})
