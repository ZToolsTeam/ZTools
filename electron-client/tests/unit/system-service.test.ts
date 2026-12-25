import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { showDesktopNotification } from '../../src/main/platform/desktop-notification.js'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import { FileSystemService } from '../../src/main/services/file-system-service.js'
import {
  createSystemBrowserUrlAdapter,
  createSystemPowerAdapter,
  interpretWindowsEmptyTrashOutput,
  parseBrowserWindowTitle,
  readSystemBatteryStatus,
  resolveSystemVolumePath,
  SystemService,
  type SystemAdapter,
  type SystemBrowserUrlAdapter,
  type SystemPowerAction,
  type SystemPowerAdapter
} from '../../src/main/services/system-service.js'
import type { AudioController } from '../../src/main/platform/macos/audio-controller.js'
import type { WindowRegistry } from '../../src/main/windows/window-registry.js'

const mainCaller: CallerIdentity = { type: 'main', webContentsId: 1 }
const pluginCaller: CallerIdentity = {
  type: 'plugin',
  webContentsId: 2,
  pluginId: 'plugin.test'
}

test('system service exposes compatible queries and cleans caller-owned blockers', async () => {
  assert.equal(resolveSystemVolumePath('win32', undefined, 'D:'), 'D:\\')
  assert.equal(resolveSystemVolumePath('win32', 'C:\\'), 'C:\\')
  assert.equal(resolveSystemVolumePath('darwin'), '/')
  assert.equal(resolveSystemVolumePath('darwin', '/Volumes/External Disk'), '/Volumes/External Disk')
  assert.throws(
    () => resolveSystemVolumePath('darwin', 'C:\\'),
    (error) => error instanceof ZToolsError && error.code === errorCodes.invalidRequest
  )
  assert.throws(
    () => resolveSystemVolumePath('win32', '/'),
    (error) => error instanceof ZToolsError && error.code === errorCodes.invalidRequest
  )

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-system-'))
  const removedListeners = new Set<(webContentsId: number) => void>()
  const registry = {
    onRemoved(listener: (webContentsId: number) => void) {
      removedListeners.add(listener)
      return () => removedListeners.delete(listener)
    }
  } as unknown as WindowRegistry
  const files = new FileSystemService(registry, path.join(root, 'Cache'))
  const blockerStarts: number[] = []
  const blockerStops: number[] = []
  const notifications: string[] = []
  const powerActions: Array<{
    action: SystemPowerAction
    options: { force?: boolean; timeout?: number }
  }> = []
  let darkMode = false
  const adapter: SystemAdapter = {
    appName: 'ZTools',
    appVersion: '1.1.7.1',
    isDev: true,
    getProductVersion: () => '15.0.1',
    paths: {
      app: root,
      home: root,
      appData: root,
      userData: root,
      desktop: root,
      documents: root,
      downloads: root,
      music: root,
      pictures: root,
      videos: root
    },
    isDarkMode: () => darkMode,
    setDarkMode: (enabled) => { darkMode = enabled },
    async showNotification(params) { notifications.push(params.message) },
    async getFileIcon() { return 'data:image/png;base64,AA==' },
    async getNativeId() { return '0446386f' },
    async getBatteryStatus() {
      return { percent: 42, isCharging: true, timeRemaining: 3600 }
    },
    startPreventSleep() {
      blockerStarts.push(7)
      return 7
    },
    stopPreventSleep(id) { blockerStops.push(id) }
  }
  const power: SystemPowerAdapter = {
    async execute(action, options) {
      powerActions.push({ action, options })
    }
  }
  const browser: SystemBrowserUrlAdapter = {
    async read() {
      return { url: 'https://example.test/page', browser: 'Chrome' }
    }
  }
  const service = new SystemService(files, registry, adapter, process.platform, power, browser, undefined, true)
  const macService = new SystemService(files, registry, adapter, 'darwin', undefined, undefined, undefined, true)
  const winUnavailableService = new SystemService(files, registry, adapter, 'win32', undefined, undefined, undefined, false)

  try {
    const macInfo = await macService.getInfo(mainCaller)
    assert.equal(macInfo.platform, 'macos')
    assert.equal(macInfo.osName, 'macOS')
    assert.equal(macInfo.osVersion, '15.0.1')
    assert.equal(['x86', 'x64', 'arm64', 'unknown'].includes(String(macInfo.nativeOsArch)), true)
    assert.equal(macInfo.supportsDoubleModifierHotkeys, false)
    assert.equal(macInfo.supportsMouseTriggers, false)
    assert.equal((await winUnavailableService.getInfo(mainCaller)).supportsDoubleModifierHotkeys, false)
    assert.equal((await winUnavailableService.getInfo(mainCaller)).supportsMouseTriggers, false)
    if (process.platform === 'win32') {
      const winInfo = await service.getInfo(mainCaller)
      assert.equal(winInfo.supportsDoubleModifierHotkeys, true)
      assert.equal(winInfo.supportsMouseTriggers, true)
      assert.equal(winInfo.osArch, os.arch())
      assert.equal(winInfo.processArch, process.arch)
      assert.equal(['x86', 'x64', 'arm64'].includes(String(winInfo.nativeOsArch)), true)
    }
    const rosettaMacService = new SystemService(
      files,
      registry,
      { ...adapter, runningUnderARM64Translation: () => true },
      'darwin'
    )
    try {
      const rosettaInfo = await rosettaMacService.getInfo(mainCaller)
      assert.equal(
        rosettaInfo.nativeOsArch,
        process.arch === 'x64' ? 'arm64' : 'unknown'
      )
    } finally {
      rosettaMacService.stop()
    }
    assert.equal(Object.hasOwn(macInfo, 'windowsFamily'), false)
    assert.equal(Object.hasOwn(macInfo, 'windowsRelease'), false)
    assert.equal(Object.hasOwn(macInfo, 'osMajor'), false)
    assert.equal(typeof macInfo.kernelRelease, 'string')
    adapter.getProductVersion = () => 'Darwin Kernel Version 24.0.0'
    // 读到的不是产品版本号：返回 null，不返回 'unknown' 占位
    assert.equal((await macService.getInfo(mainCaller)).osVersion, null)
    // 读取直接抛错：同样返回 null，getInfo 不因此失败
    adapter.getProductVersion = () => { throw new Error('sw_vers 不可用') }
    assert.equal((await macService.getInfo(mainCaller)).osVersion, null)
    adapter.getProductVersion = () => '   '
    assert.equal((await macService.getInfo(mainCaller)).osVersion, null)
    adapter.getProductVersion = () => '15.0.1'

    assert.deepEqual(service.getAppName(), { success: true, appName: 'ZTools' })
    assert.deepEqual(service.getAppVersion(), { success: true, appVersion: '1.1.7.1' })
    assert.deepEqual(await service.getNativeId(), { success: true, nativeId: '0446386F' })
    assert.deepEqual(await service.getBatteryStatus(), {
      success: true,
      percent: 42,
      isCharging: true,
      timeRemaining: 3600
    })
    assert.equal((await service.getInfo(mainCaller)).cachePath, await files.getScopedCachePath(mainCaller))
    assert.equal((await service.getPath({ name: 'temp' }, mainCaller)).path.includes('Temp'), true)
    assert.notEqual(
      (await service.getPath({ name: 'cache' }, mainCaller)).path,
      (await service.getPath({ name: 'cache' }, pluginCaller)).path
    )
    assert.deepEqual(service.setDarkMode(true), { success: true, dark: true })
    assert.equal((await service.getInfo(mainCaller)).darkMode, true)
    await service.notify({ title: 'Test', message: 'message', modal: false }, mainCaller)
    assert.deepEqual(notifications, ['message'])
    const notification = Object.assign(new EventEmitter(), { show() {}, close() {} })
    adapter.showNotification = params => showDesktopNotification(params.title || 'ZTools', params.message, {
      isSupported: () => true, create: () => notification
    })
    let delivered = false
    const pendingNotice = service.notify({ title: '通知测试', message: '等待系统确认', modal: false }, mainCaller).then(result => {
      delivered = true
      return result
    })
    await Promise.resolve()
    assert.equal(delivered, false)
    notification.emit('failed', {}, '系统拒绝通知')
    await assert.rejects(pendingNotice, { code: errorCodes.nativeHostError })
    assert.equal(delivered, false)
    assert.deepEqual(notification.eventNames(), [])
    assert.deepEqual(await service.readCurrentBrowserUrl(), {
      success: true,
      url: 'https://example.test/page',
      browser: 'Chrome'
    })
    assert.deepEqual(await service.shutdown({ force: true, timeout: 12 }), {
      success: true,
      action: 'shutdown'
    })
    assert.deepEqual(await service.restart({ force: false }), {
      success: true,
      action: 'restart'
    })
    assert.deepEqual(await service.logout({ force: true }), {
      success: true,
      action: 'logout'
    })
    assert.deepEqual(await service.lock(), { success: true, action: 'lock' })
    assert.deepEqual(await service.sleep(), { success: true, action: 'sleep' })
    assert.deepEqual(await service.hibernate(), { success: true, action: 'hibernate' })
    assert.deepEqual(powerActions, [
      { action: 'shutdown', options: { force: true, timeout: 12 } },
      { action: 'restart', options: { force: false } },
      { action: 'logout', options: { force: true } },
      { action: 'lock', options: {} },
      { action: 'sleep', options: {} },
      { action: 'hibernate', options: {} }
    ])

    const selected = path.join(root, 'selected.txt')
    await fs.writeFile(selected, 'selected')
    await files.grantOpenPath(selected, mainCaller)
    assert.equal((await service.getFileIcon({ filePath: selected }, mainCaller)).icon, 'data:image/png;base64,AA==')

    assert.equal(Number(service.getCpuUsage().data.total) >= 0, true)
    assert.equal(Number(((await service.getMemoryUsage()).data as Record<string, unknown>).total) > 0, true)
    assert.throws(
      () => service.getNetworkStats(),
      (error) => error instanceof ZToolsError &&
        error.code === errorCodes.notSupported &&
        error.message === 'Network traffic statistics are not implemented'
    )
    if (process.platform === 'win32') {
      const defaultDisk = await service.getDiskUsage({})
      assert.equal(Number((defaultDisk.data as Record<string, unknown>).total) > 0, true)
      const disk = await service.getDiskUsage({ drive: 'C:\\' })
      const diskData = disk.data as Record<string, unknown>
      assert.equal(Number(diskData.total) > 0, true)
      assert.equal(Number(diskData.free) >= 0, true)
    }

    service.setPreventSleep({ enable: true }, mainCaller)
    service.setPreventSleep({ enable: true }, pluginCaller)
    assert.deepEqual(blockerStarts, [7])
    service.setPreventSleep({ enable: false }, mainCaller)
    assert.deepEqual(blockerStops, [])
    for (const listener of removedListeners) listener(pluginCaller.webContentsId)
    assert.deepEqual(blockerStops, [7])

    blockerStarts.length = 0
    blockerStops.length = 0
    let nextBlockerId = 0
    adapter.startPreventSleep = () => { const id = nextBlockerId++; blockerStarts.push(id); return id }
    const winService = new SystemService(files, registry, adapter, 'win32', power, browser)
    try {
      const on = await winService.executeSystemAction('toggle-caffeinate')
      assert.deepEqual(on.state, { caffeinated: true })
      winService.setPreventSleep({ enable: true }, pluginCaller)
      const off = await winService.executeSystemAction('toggle-caffeinate')
      assert.deepEqual(off.state, { caffeinated: false })
      assert.deepEqual(blockerStops, [0], '关闭咖啡因不能释放其他调用方的 blocker')
      winService.setPreventSleep({ enable: false }, pluginCaller)
      assert.deepEqual(blockerStops, [0, 1])
      adapter.startPreventSleep = () => { throw new Error('电源阻止器启动失败') }
      await assert.rejects(winService.executeSystemAction('toggle-caffeinate'), /启动失败/)
      adapter.startPreventSleep = () => 2
      assert.deepEqual((await winService.executeSystemAction('toggle-caffeinate')).state, { caffeinated: true })
      winService.stop()
      winService.stop()
      assert.deepEqual(blockerStops, [0, 1, 2], '退出只释放一次')
    } finally {
      winService.stop()
    }
  } finally {
    macService.stop()
    service.stop()
    files.stop()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('native battery reader preserves the legacy unknown-value contract', async () => {
  const status = await readSystemBatteryStatus()
  assert.equal(Number.isInteger(status.percent), true)
  assert.equal(status.percent === 255 || (status.percent >= 0 && status.percent <= 100), true)
  assert.equal(typeof status.isCharging, 'boolean')
  assert.equal(Number.isSafeInteger(status.timeRemaining), true)
  assert.equal(status.timeRemaining >= -1, true)
})

test('system power adapter uses fixed Windows commands and rejects other platforms', async () => {
  const calls: Array<{ executable: string; args: string[] }> = []
  const adapter = createSystemPowerAdapter({
    async run(executable, args) {
      calls.push({ executable, args: [...args] })
    }
  }, 'win32')

  await adapter.execute('shutdown', { force: true, timeout: 30 })
  await adapter.execute('restart', { force: false })
  await adapter.execute('logout', { force: true })
  await adapter.execute('lock', {})
  await adapter.execute('sleep', {})
  await adapter.execute('hibernate', {})

  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  assert.deepEqual(calls, [
    {
      executable: path.win32.join(systemRoot, 'System32', 'shutdown.exe'),
      args: ['/s', '/f', '/t', '30']
    },
    {
      executable: path.win32.join(systemRoot, 'System32', 'shutdown.exe'),
      args: ['/r', '/t', '0']
    },
    {
      executable: path.win32.join(systemRoot, 'System32', 'shutdown.exe'),
      args: ['/l', '/f']
    },
    {
      executable: path.win32.join(systemRoot, 'System32', 'rundll32.exe'),
      args: ['user32.dll,LockWorkStation']
    },
    {
      executable: path.win32.join(systemRoot, 'System32', 'rundll32.exe'),
      args: ['powrprof.dll,SetSuspendState', '0', '0', '0']
    },
    {
      executable: path.win32.join(systemRoot, 'System32', 'rundll32.exe'),
      args: ['powrprof.dll,SetSuspendState', '1', '0', '0']
    }
  ])

  let called = false
  const unsupported = createSystemPowerAdapter({
    async run() { called = true }
  }, 'linux')
  await assert.rejects(
    unsupported.execute('lock', {}),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'NOT_SUPPORTED'
  )
  assert.equal(called, false)
})

test('browser URL adapter preserves the legacy title parsing contract', async () => {
  assert.deepEqual(parseBrowserWindowTitle('Docs - Google Chrome https://example.test/docs'), {
    url: 'https://example.test/docs',
    browser: 'Chrome'
  })
  assert.deepEqual(parseBrowserWindowTitle('Example — Firefox http://localhost:3000/'), {
    url: 'http://localhost:3000/',
    browser: 'Firefox'
  })
  assert.deepEqual(parseBrowserWindowTitle('Terminal - no browser URL'), {
    url: '',
    browser: ''
  })

  const adapter = createSystemBrowserUrlAdapter({
    async readTitle() {
      return 'Settings - Microsoft Edge https://example.test/settings'
    }
  }, 'win32')
  assert.deepEqual(await adapter.read(), {
    url: 'https://example.test/settings',
    browser: 'Edge'
  })

  let called = false
  const unsupported = createSystemBrowserUrlAdapter({
    async readTitle() { called = true; return 'ignored' }
  }, 'linux')
  assert.deepEqual(await unsupported.read(), { url: '', browser: '' })
  assert.equal(called, false)
})

test('SystemService.getDiskUsage 对不存在的路径返回 FILE_NOT_FOUND 而非泛化 FILE_ERROR', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-disk-enoent-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))

  const registry = {
    onRemoved() {
      return () => {}
    }
  } as unknown as WindowRegistry
  const files = new FileSystemService(registry, path.join(root, 'Cache'))
  const adapter: SystemAdapter = {
    appName: 'ZTools',
    appVersion: '1.1.7.1',
    isDev: true,
    paths: {
      app: root,
      home: root,
      appData: root,
      userData: root,
      desktop: root,
      documents: root,
      downloads: root,
      music: root,
      pictures: root,
      videos: root
    },
    isDarkMode: () => false,
    setDarkMode: () => {},
    async showNotification() {},
    async getFileIcon() { return '' },
    async getNativeId() { return '00000000' },
    startPreventSleep: () => 1,
    stopPreventSleep: () => {}
  }
  const service = new SystemService(files, registry, adapter, process.platform)
  t.after(() => {
    service.stop()
    files.stop()
  })

  const missingPath = path.join(root, 'definitely-missing-volume-path')
  await assert.rejects(
    service.getDiskUsage({ drive: missingPath }),
    (error: unknown) =>
      error instanceof ZToolsError &&
      error.code === errorCodes.fileNotFound &&
      error.message === 'Drive or volume path not found'
  )
})

test('toggle-caffeinate 与全局 power_session 共用同一会话，不与 plugin 私有会话互相干扰', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-caffeinate-global-'))
  const registry = { onRemoved: () => () => {} } as unknown as WindowRegistry
  const files = new FileSystemService(registry, path.join(root, 'Cache'))
  const activeBlockers = new Set<number>()
  let nextId = 1
  const adapter: SystemAdapter = {
    appName: 'ZTools',
    appVersion: '1.3.3.6',
    isDev: true,
    paths: {
      app: root, home: root, appData: root, userData: root,
      desktop: root, documents: root, downloads: root, music: root, pictures: root, videos: root
    },
    isDarkMode: () => false,
    setDarkMode: () => {},
    async showNotification() {},
    async getFileIcon() { return '' },
    async getNativeId() { return '00000000' },
    startPreventSleep() {
      const id = nextId++
      activeBlockers.add(id)
      return id
    },
    stopPreventSleep(id) {
      activeBlockers.delete(id)
    }
  }
  const service = new SystemService(files, registry, adapter, 'win32')
  const caffeineCaller: CallerIdentity = { type: 'plugin', webContentsId: 10, pluginId: 'caffeine' }
  const systemToolsCaller: CallerIdentity = { type: 'plugin', webContentsId: 11, pluginId: 'system-tools' }

  try {
    // 1. caffeine 以 scope: 'global' 开启后，toggle-caffeinate 立即将其切换为关闭
    const started = service.managePowerSession({ action: 'start', scope: 'global', mode: 'display' }, caffeineCaller)
    assert.equal(started.active, true)
    assert.equal(started.scope, 'global')
    assert.equal(activeBlockers.size, 1)

    const toggledOff = await service.executeSystemAction('toggle-caffeinate')
    assert.deepEqual(toggledOff.state, { caffeinated: false })
    assert.equal(activeBlockers.size, 0)
    assert.equal(service.managePowerSession({ action: 'status', scope: 'global' }, systemToolsCaller).active, false)

    // 2. toggle-caffeinate 再次开启后，caffeine 和 system-tools 查询全局状态均为 active: true
    const toggledOn = await service.executeSystemAction('toggle-caffeinate')
    assert.deepEqual(toggledOn.state, { caffeinated: true })
    assert.equal(service.managePowerSession({ action: 'status', scope: 'global' }, caffeineCaller).active, true)
    assert.equal(service.managePowerSession({ action: 'status', scope: 'global' }, systemToolsCaller).active, true)

    // 3. 插件私有作用域不受全局会话影响
    assert.equal(service.managePowerSession({ action: 'status', scope: 'plugin' }, caffeineCaller).active, false)
  } finally {
    service.stop()
    files.stop()
    await fs.rm(root, { recursive: true, force: true })
  }
  assert.equal(activeBlockers.size, 0)
})

test('system_execute_action 假成功修复：非 macOS 动作如实报不支持，volume-set 严格校验 0~100，empty-trash 真实失败报错', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-actions-fix-'))
  const registry = { onRemoved: () => () => {} } as unknown as WindowRegistry
  const files = new FileSystemService(registry, path.join(root, 'Cache'))
  const volumeCalls: number[] = []
  const fakeAudio = {
    async list() { return [] },
    async change(req: { volume?: number }) {
      if (typeof req.volume === 'number') volumeCalls.push(req.volume)
      return { volume: req.volume ?? 0, muted: false }
    }
  } as unknown as AudioController
  const adapter: SystemAdapter = {
    appName: 'ZTools',
    appVersion: '1.3.3.6',
    isDev: true,
    paths: {
      app: root, home: root, appData: root, userData: root,
      desktop: root, documents: root, downloads: root, music: root, pictures: root, videos: root
    },
    isDarkMode: () => false,
    setDarkMode: () => {},
    async showNotification() {},
    async getFileIcon() { return '' },
    async getNativeId() { return '00000000' },
    startPreventSleep: () => 1,
    stopPreventSleep: () => {}
  }
  const winService = new SystemService(files, registry, adapter, 'win32', undefined, undefined, fakeAudio)
  const linuxService = new SystemService(files, registry, adapter, 'linux', undefined, undefined, fakeAudio)

  try {
    // 非 macOS 平台不再伪报成功
    for (const actionKey of ['toggle-hidden-files', 'toggle-desktop-icons', 'toggle-wifi'] as const) {
      const res = await winService.executeSystemAction(actionKey)
      assert.equal(res.success, false)
      assert.equal(res.errorCode, 'PLATFORM_NOT_SUPPORTED')
    }

    // 非 Windows/macOS 平台清空回收站返回不支持
    const linuxTrash = await linuxService.executeSystemAction('empty-trash')
    assert.equal(linuxTrash.success, false)
    assert.equal(linuxTrash.errorCode, 'PLATFORM_NOT_SUPPORTED')

    // Windows 清空回收站输出解析：仅确认为空或本来为空才成功，其余失败如实报错
    assert.deepEqual(interpretWindowsEmptyTrashOutput('OK'), { success: true, message: 'Trash emptied' })
    assert.deepEqual(interpretWindowsEmptyTrashOutput('ALREADY_EMPTY'), {
      success: true,
      message: 'Trash is already empty',
      alreadyEmpty: true
    })
    const remaining = interpretWindowsEmptyTrashOutput('REMAINING:4')
    assert.equal(remaining.success, false)
    assert.equal(remaining.errorCode, 'EMPTY_TRASH_INCOMPLETE')
    assert.equal(remaining.remaining, 4)
    const clearFailed = interpretWindowsEmptyTrashOutput('CLEAR_FAILED:文件被占用')
    assert.equal(clearFailed.success, false)
    assert.equal(clearFailed.errorCode, 'EMPTY_TRASH_FAILED')
    assert.match(clearFailed.message, /文件被占用/)
    const unconfirmed = interpretWindowsEmptyTrashOutput('')
    assert.equal(unconfirmed.success, false)
    assert.equal(unconfirmed.errorCode, 'EMPTY_TRASH_FAILED')

    // volume-set 严格校验 0~100 有限数值（缺失与越界全部抛 invalidRequest，0 与 100 合法）
    for (const badParams of [
      {},
      { volume: -1 },
      { volume: 101 },
      { volume: Number.NaN },
      { volume: Number.POSITIVE_INFINITY },
      { volume: '50' as unknown as number },
      { level: -0.1 }
    ]) {
      await assert.rejects(
        winService.executeSystemAction('volume-set', badParams),
        (err: unknown) => err instanceof ZToolsError && err.code === errorCodes.invalidRequest
      )
    }
    const zero = await winService.executeSystemAction('volume-set', { volume: 0 })
    assert.equal(zero.success, true)
    assert.deepEqual(zero.state, { volume: 0 })
    const thirty = await winService.executeSystemAction('volume-set', { volume: 30 })
    assert.equal(thirty.success, true)
    assert.deepEqual(thirty.state, { volume: 30 })
    const full = await winService.executeSystemAction('volume-set', { volume: 100 })
    assert.equal(full.success, true)
    assert.deepEqual(full.state, { volume: 100 })
    assert.deepEqual(volumeCalls, [0, 30, 100])
  } finally {
    winService.stop()
    linuxService.stop()
    files.stop()
    await fs.rm(root, { recursive: true, force: true })
  }
})
