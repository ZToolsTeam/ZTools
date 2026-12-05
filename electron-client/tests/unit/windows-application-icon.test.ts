import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  createWindowsIconCache,
  EPHEMERAL_EXPIRE_MS,
  EPHEMERAL_SWR_INTERVAL_MS,
  isValidPngDataUrl,
  SYSTEM_REFRESH_INTERVAL_MS
} from '../../src/main/platform/windows/application-icon.js'

// 标准 PNG 签名 + IHDR 块头（长度 13 + 'IHDR'），保证 Base64 必然以 iVBORw0KGgo 开头
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])

function makePngBase64(tag: string, extraBytes = 16): string {
  const payload = Buffer.from(tag, 'utf8')
  const pad = Buffer.alloc(Math.max(0, extraBytes), 0x41)
  return Buffer.concat([PNG_SIGNATURE, payload, pad]).toString('base64')
}

function makePngDataUrl(tag: string, extraBytes = 16): string {
  return `data:image/png;base64,${makePngBase64(tag, extraBytes)}`
}

async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('等待异步条件超时')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('isValidPngDataUrl 严格校验 PNG 签名、拦截空图与超限载荷', () => {
  assert.equal(isValidPngDataUrl(makePngDataUrl('ok')), true)
  assert.equal(isValidPngDataUrl('data:image/png;base64,'), false)
  assert.equal(isValidPngDataUrl('data:image/png;base64,AAAA'), false)
  assert.equal(isValidPngDataUrl('data:image/jpeg;base64,iVBORw0KGgoAAAANSUhEUg=='), false)
  assert.equal(isValidPngDataUrl(`data:image/png;base64,${makePngBase64('huge', 260 * 1024)}`), false)
})

test('L1+L2 磁盘持久化、重启读盘命中、mtime/size 变更失效、损坏 PNG 自愈与孤儿清扫', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-win-icon-persist-'))
  const cachesToStop: Array<ReturnType<typeof createWindowsIconCache>> = []
  context.after(async () => {
    for (const instance of cachesToStop) {
      await instance.stop()
    }
    await fs.rm(root, { recursive: true, force: true })
  })
  const cacheDir = path.join(root, 'cache')
  const sampleExe = path.join(root, 'AppOne.exe')
  await fs.writeFile(sampleExe, 'v1-binary-content', 'utf8')

  let helperCalls = 0
  let currentTag = 'icon-v1'
  const runHelper = async (_executable: string, targets: readonly string[]) => {
    helperCalls += 1
    return Object.fromEntries(targets.map((target) => [target, makePngBase64(`${currentTag}:${path.basename(target)}`)]))
  }

  const cache1 = createWindowsIconCache({
    cacheDir,
    resolveHelperPath: () => 'C:\\mock\\ztools-win-helper.exe',
    runHelper,
    indexFlushDebounceMs: 20,
    maintenanceInitialDelayMs: 60_000,
    highBatchDelayMs: 5
  })
  cachesToStop.push(cache1)

  const first = await cache1.read(sampleExe, { tier: 'ephemeral' })
  assert.equal(first, makePngDataUrl('icon-v1:AppOne.exe'))
  assert.equal(helperCalls, 1)

  // L1 命中不再触发 helper
  assert.equal(await cache1.read(sampleExe), first)
  assert.equal(helperCalls, 1)

  // stop() 立即落盘 index.json
  await cache1.stop()

  // 重启新建缓存实例，直接从 L2 磁盘读盘命中（绝不调用 helper）
  const cache2 = createWindowsIconCache({
    cacheDir,
    resolveHelperPath: () => 'C:\\mock\\ztools-win-helper.exe',
    runHelper,
    indexFlushDebounceMs: 20,
    maintenanceInitialDelayMs: 60_000,
    highBatchDelayMs: 5
  })
  cachesToStop.push(cache2)

  const fromDiskOnly = await cache2.readCachedOnly(sampleExe)
  assert.equal(fromDiskOnly, first)
  assert.equal(helperCalls, 1)

  // 修改文件 size/mtime 后缓存失效并触发重提
  currentTag = 'icon-v2'
  await fs.writeFile(sampleExe, 'v2-updated-binary-content-longer', 'utf8')
  const refreshed = await cache2.read(sampleExe)
  assert.equal(refreshed, makePngDataUrl('icon-v2:AppOne.exe'))
  assert.equal(helperCalls, 2)
  await cache2.stop()

  // 破坏磁盘上的 PNG 文件，新建实例读取时应自动删损文件并自愈重提
  const indexRaw = JSON.parse(await fs.readFile(path.join(cacheDir, 'index.json'), 'utf8')) as {
    version: number
    entries: Record<string, { file: string }>
  }
  const storedEntry = Object.values(indexRaw.entries)[0]
  assert.ok(storedEntry, '索引中应存在已落盘的图标条目')
  await fs.writeFile(path.join(cacheDir, storedEntry.file), Buffer.from('NOT_A_VALID_PNG_FILE'))

  // 额外放置孤儿 .png 与残留 .tmp 文件，验证维护清扫
  const orphanPng = path.join(cacheDir, `${'0'.repeat(64)}.png`)
  const residualTmp = path.join(cacheDir, 'stale-index.json.123.tmp')
  await fs.writeFile(orphanPng, Buffer.concat([PNG_SIGNATURE, Buffer.from('orphan')]))
  await fs.writeFile(residualTmp, 'partial', 'utf8')

  currentTag = 'icon-v3-healed'
  const cache3 = createWindowsIconCache({
    cacheDir,
    resolveHelperPath: () => 'C:\\mock\\ztools-win-helper.exe',
    runHelper,
    indexFlushDebounceMs: 20,
    maintenanceInitialDelayMs: 60_000,
    highBatchDelayMs: 5
  })
  cachesToStop.push(cache3)

  // readCachedOnly 碰到损坏 PNG 应返回空串并删掉损坏文件
  assert.equal(await cache3.readCachedOnly(sampleExe), '')
  await assert.rejects(fs.stat(path.join(cacheDir, storedEntry.file)))

  // read 重新提取并自愈写入新文件
  const healed = await cache3.read(sampleExe)
  assert.equal(healed, makePngDataUrl('icon-v3-healed:AppOne.exe'))
  assert.equal(helperCalls, 3)

  await cache3.runMaintenance()
  await assert.rejects(fs.stat(orphanPng), '维护任务应清扫孤儿 .png')
  await assert.rejects(fs.stat(residualTmp), '维护任务应清扫残留 .tmp')
  assert.equal(await cache3.readCachedOnly(sampleExe), healed, '正常条目不应被误删')
})

test('分级清理：system 与 pinned 绝对免疫过期与容量淘汰，取消固定降级后按 LRU 与 30 天过期淘汰', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-win-icon-tiers-'))
  const cacheDir = path.join(root, 'cache')

  let currentTime = 1_700_000_000_000
  const files: Record<string, string> = {}
  for (const name of ['pinned.exe', 'eph-old.exe', 'eph-mid.exe', 'eph-new.exe', 'eph-huge.exe']) {
    const filePath = path.join(root, name)
    await fs.writeFile(filePath, name, 'utf8')
    files[name] = filePath
  }
  const sysTarget = 'shell:ControlPanelFolder'

  const cache = createWindowsIconCache({
    cacheDir,
    resolveHelperPath: () => 'C:\\mock\\ztools-win-helper.exe',
    runHelper: async (_exec, targets) => Object.fromEntries(
      targets.map((target) => [target, makePngBase64(target, target.endsWith('eph-huge.exe') ? 1024 : 64)])
    ),
    now: () => currentTime,
    indexFlushDebounceMs: 20,
    maintenanceInitialDelayMs: 60_000,
    highBatchDelayMs: 5,
    ephemeralMaxFiles: 2,
    ephemeralMaxBytes: 1200
  })
  context.after(async () => {
    await cache.stop()
    await fs.rm(root, { recursive: true, force: true })
  })

  // 写入 system、pinned 和 3 个不同访问时间的 ephemeral
  await cache.read(sysTarget, { tier: 'system' })
  cache.syncPinnedTargets([files['pinned.exe']!])
  await cache.read(files['pinned.exe']!, { tier: 'pinned' })

  currentTime += 1000
  await cache.read(files['eph-old.exe']!, { tier: 'ephemeral' })
  currentTime += 1000
  await cache.read(files['eph-mid.exe']!, { tier: 'ephemeral' })
  currentTime += 1000
  await cache.read(files['eph-new.exe']!, { tier: 'ephemeral' })

  // 超过容量上限（2）触发维护：应淘汰最旧的 eph-old，保留 eph-mid、eph-new 及全部 system/pinned
  await cache.runMaintenance()
  assert.notEqual(await cache.readCachedOnly(sysTarget), '')
  assert.notEqual(await cache.readCachedOnly(files['pinned.exe']!), '')
  assert.equal(await cache.readCachedOnly(files['eph-old.exe']!), '', '最久未访问的 ephemeral 应被容量淘汰')
  assert.notEqual(await cache.readCachedOnly(files['eph-mid.exe']!), '')
  assert.notEqual(await cache.readCachedOnly(files['eph-new.exe']!), '')

  // 写入体积较大的 eph-huge 触发总字节上限淘汰：优先淘汰较旧的 ephemeral，绝不碰 system 与 pinned
  currentTime += 1000
  await cache.read(files['eph-huge.exe']!, { tier: 'ephemeral' })
  await cache.runMaintenance()
  assert.equal(await cache.readCachedOnly(files['eph-mid.exe']!), '', '触发字节上限时应优先淘汰较旧的 ephemeral')
  assert.notEqual(await cache.readCachedOnly(files['eph-huge.exe']!), '')
  assert.notEqual(await cache.readCachedOnly(sysTarget), '')
  assert.notEqual(await cache.readCachedOnly(files['pinned.exe']!), '')

  // 推进时钟超过 30 天，system 与 pinned 绝对保留，剩余 ephemeral 全部过期删除
  currentTime += EPHEMERAL_EXPIRE_MS + 60_000
  await cache.runMaintenance()
  assert.notEqual(await cache.readCachedOnly(sysTarget), '', 'system 级永不因未访问过期')
  assert.notEqual(await cache.readCachedOnly(files['pinned.exe']!), '', 'pinned 级永不因未访问过期')
  assert.equal(await cache.readCachedOnly(files['eph-huge.exe']!), '', '30 天未访问的 ephemeral 应过期清理')
  assert.equal(await cache.readCachedOnly(files['eph-new.exe']!), '', '30 天未访问的 ephemeral 应过期清理')

  // 将 pinned.exe 移出保护集合降级为 ephemeral，再推进 30 天后应被正确淘汰
  cache.syncPinnedTargets([])
  currentTime += EPHEMERAL_EXPIRE_MS + 60_000
  await cache.runMaintenance()
  assert.equal(await cache.readCachedOnly(files['pinned.exe']!), '', '取消固定降级为 ephemeral 后应允许过期清理')
  assert.notEqual(await cache.readCachedOnly(sysTarget), '', 'system 级仍然保留')
})

test('定时刷新：system/pinned 超 7 天静默刷新与变更检测，ephemeral 超 14 天 SWR 秒返旧图并后台更新', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-win-icon-refresh-'))
  const cacheDir = path.join(root, 'cache')
  const ephFile = path.join(root, 'SwrApp.exe')
  await fs.writeFile(ephFile, 'swr-exe', 'utf8')
  const sysTarget = 'shell:MyComputerFolder'

  let currentTime = 1_700_000_000_000
  let sysTag = 'sys-v1'
  let ephTag = 'eph-v1'
  let helperCalls = 0

  const cache = createWindowsIconCache({
    cacheDir,
    resolveHelperPath: () => 'C:\\mock\\ztools-win-helper.exe',
    runHelper: async (_exec, targets) => {
      helperCalls += 1
      const map: Record<string, string> = {}
      for (const target of targets) {
        map[target] = target === sysTarget ? makePngBase64(sysTag) : makePngBase64(ephTag)
      }
      return map
    },
    now: () => currentTime,
    indexFlushDebounceMs: 20,
    maintenanceInitialDelayMs: 60_000,
    highBatchDelayMs: 5,
    prefetchBatchIntervalMs: 5
  })
  context.after(async () => {
    await cache.stop()
    await fs.rm(root, { recursive: true, force: true })
  })

  const sysV1 = await cache.read(sysTarget, { tier: 'system' })
  const ephV1 = await cache.read(ephFile, { tier: 'ephemeral' })
  assert.equal(sysV1, makePngDataUrl('sys-v1'))
  assert.equal(ephV1, makePngDataUrl('eph-v1'))

  // 未满 7 天不刷新
  assert.equal(await cache.refreshStaleTargets('system', [sysTarget]), false)
  const callsAfterFreshCheck = helperCalls

  // 超过 7 天，图标字节不变：应执行刷新但返回 false，并更新 refreshedAt 防止立即重复刷新
  currentTime += SYSTEM_REFRESH_INTERVAL_MS + 1000
  assert.equal(await cache.refreshStaleTargets('system', [sysTarget]), false)
  assert.equal(helperCalls, callsAfterFreshCheck + 1)
  assert.equal(await cache.refreshStaleTargets('system', [sysTarget]), false)
  assert.equal(helperCalls, callsAfterFreshCheck + 1, '更新 refreshedAt 后短期内不应重复刷新')

  // 再过 7 天，图标字节变化：应原子覆盖并返回 true
  sysTag = 'sys-v2'
  currentTime += SYSTEM_REFRESH_INTERVAL_MS + 1000
  assert.equal(await cache.refreshStaleTargets('system', [sysTarget]), true)
  assert.equal(await cache.readCachedOnly(sysTarget), makePngDataUrl('sys-v2'))

  // ephemeral 超过 14 天：SWR 立即返回旧图，后台静默更新为新图
  ephTag = 'eph-v2'
  currentTime += EPHEMERAL_SWR_INTERVAL_MS + 1000
  const callsBeforeSwr = helperCalls
  const swrReturned = await cache.read(ephFile, { tier: 'ephemeral' })
  assert.equal(swrReturned, ephV1, 'SWR 命中必须 1ms 秒返旧图')
  await waitUntil(() => helperCalls > callsBeforeSwr)
  await waitUntil(() => true)
  // 等待后台写入完成
  let latest = ''
  await waitUntil(() => {
    void cache.readCachedOnly(ephFile).then((value) => { latest = value })
    return latest === makePngDataUrl('eph-v2')
  })
  assert.equal(latest, makePngDataUrl('eph-v2'))
})

test('L3 15ms 微批合并（10 并发合并为 1 次调用）与高优先级抢占礼让低优先级预热', async (context) => {
  const batches: string[][] = []
  const callOrder: string[] = []
  let releaseFirstHigh!: () => void
  const firstHighStarted = new Promise<void>((resolve) => {
    // 由 runHelper 内部触发
    void resolve
  })
  let notifyFirstHighStarted: (() => void) | null = null
  const firstHighGate = new Promise<void>((resolve) => {
    releaseFirstHigh = resolve
  })
  const firstHighStartedPromise = new Promise<void>((resolve) => {
    notifyFirstHighStarted = resolve
  })
  void firstHighStarted

  const cache = createWindowsIconCache({
    resolveHelperPath: () => 'C:\\mock\\ztools-win-helper.exe',
    readStat: async () => ({ mtimeMs: 1000, size: 100 }),
    runHelper: async (_exec, targets) => {
      batches.push([...targets])
      const label = targets.some((item) => item.includes('high-gate'))
        ? 'high-gate'
        : targets.some((item) => item.includes('prefetch-'))
          ? 'prefetch'
          : 'high'
      callOrder.push(label)
      if (label === 'high-gate') {
        notifyFirstHighStarted?.()
        await firstHighGate
      }
      return Object.fromEntries(targets.map((target) => [target, makePngBase64(target)]))
    },
    highBatchDelayMs: 15,
    highBatchMaxSize: 24,
    prefetchDelayMs: 10,
    prefetchBatchSize: 4,
    prefetchBatchIntervalMs: 10
  })
  context.after(() => cache.stop())

  // 10 个并发高优请求应在 15ms 微批内合并为单次 helper 调用
  const targets = Array.from({ length: 10 }, (_, idx) => `C:\\Apps\\Tool${idx}.exe`)
  const results = await Promise.all(targets.map((target) => cache.read(target)))
  assert.equal(batches.length, 1, '10 个并发请求应合并为 1 次 helper 调用')
  assert.equal(batches[0]?.length, 10)
  results.forEach((dataUrl, idx) => {
    assert.equal(dataUrl, makePngDataUrl(targets[idx]!))
  })

  // 测试高优抢占：先启动一个阻塞中的高优请求，再投递低优 prefetch，确认 prefetch 等待高优结束后才运行
  callOrder.length = 0
  const gatePromise = cache.read('C:\\Apps\\high-gate.exe')
  await firstHighStartedPromise
  cache.prefetch(['C:\\Apps\\prefetch-1.exe', 'C:\\Apps\\prefetch-2.exe'])
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual(callOrder, ['high-gate'], '高优先级执行期间，低优先级预热必须礼让等待')

  releaseFirstHigh()
  await gatePromise
  await waitUntil(() => callOrder.includes('prefetch'))
  assert.deepEqual(callOrder, ['high-gate', 'prefetch'])
})

test('故障注入：空图拦截、helper 崩溃降级、helper 缺失平滑回退、不写永久负缓存与非法路径拒绝', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-win-icon-fault-'))
  const cachesToStop: Array<ReturnType<typeof createWindowsIconCache>> = []
  context.after(async () => {
    for (const instance of cachesToStop) {
      await instance.stop()
    }
    await fs.rm(root, { recursive: true, force: true })
  })
  const localExe = path.join(root, 'LocalApp.exe')
  await fs.writeFile(localExe, 'exe-bytes', 'utf8')

  let helperAttempts = 0
  let shouldCrash = true
  let fallbackCalls: string[] = []
  const fallbackReturn = 'data:image/png;base64,'

  const cache = createWindowsIconCache({
    resolveHelperPath: () => 'C:\\mock\\ztools-win-helper.exe',
    runHelper: async (_exec, targets) => {
      helperAttempts += 1
      if (shouldCrash) {
        throw new Error('helper crashed with timeout')
      }
      return Object.fromEntries(targets.map((target) => [target, makePngBase64('recovered')]))
    },
    fallbackGetFileIcon: async (target) => {
      fallbackCalls.push(target)
      return fallbackReturn
    },
    highBatchDelayMs: 5
  })
  cachesToStop.push(cache)

  // 1. 非法路径直接拒绝返回空串，绝不触发 helper 或 fallback
  assert.equal(await cache.read(''), '')
  assert.equal(await cache.read('   '), '')
  assert.equal(await cache.read('C:\\bad\0path.exe'), '')
  assert.equal(await cache.read(`C:\\${'a'.repeat(5000)}.exe`), '')
  assert.equal(helperAttempts, 0)

  // 2. helper 崩溃且 fallback 返回 Electron 空图 'data:image/png;base64,' -> 拦截返回空串，且不写负缓存
  assert.equal(await cache.read(localExe), '')
  assert.deepEqual(fallbackCalls, [localExe])

  // shell: 与 ,index 目标在 helper 崩溃时不得走 Electron fallback
  fallbackCalls = []
  assert.equal(await cache.read('shell:ControlPanelFolder'), '')
  assert.equal(await cache.read(`${localExe},0`), '')
  assert.deepEqual(fallbackCalls, [], 'shell: 与带 ,index 的路径不应走 fallbackGetFileIcon')

  // 3. helper 恢复后，此前失败的 localExe 不受负缓存影响，能够重新成功提取
  shouldCrash = false
  const recovered = await cache.read(localExe)
  assert.equal(recovered, makePngDataUrl('recovered'))

  // 4. helper 缺失时平滑回退到 fallbackGetFileIcon 并缓存合法 PNG
  const fallbackOnlyCalls: string[] = []
  const fallbackCache = createWindowsIconCache({
    resolveHelperPath: () => undefined,
    fallbackGetFileIcon: async (target) => {
      fallbackOnlyCalls.push(target)
      return makePngDataUrl('fallback-ok')
    },
    highBatchDelayMs: 5
  })
  cachesToStop.push(fallbackCache)

  const viaFallback = await fallbackCache.read(localExe)
  assert.equal(viaFallback, makePngDataUrl('fallback-ok'))
  assert.equal(await fallbackCache.readCachedOnly(localExe), makePngDataUrl('fallback-ok'))
  assert.deepEqual(fallbackOnlyCalls, [localExe])
})
