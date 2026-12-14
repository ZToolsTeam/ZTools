import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import {
  LaunchIntentDeduplicator,
  parseLaunchIntent
} from '../../src/main/runtime/launch-intent.js'
import {
  DEFAULT_MAIN_WINDOW_LOAD_TIMEOUT_MS,
  MAIN_FRAME_ABORTED_ERROR_CODE,
  waitForMainWindowLoad,
  type MainWindowLoadTarget
} from '../../src/main/windows/main-window.js'

test('launch intent parser accepts shortcut arguments and preserves paths with spaces', () => {
  const environment: NodeJS.ProcessEnv = {
    ZTOOLS_SOURCE: 'legacy-installer',
    ZTOOLS_LAUNCH_ID: 'env-launch'
  }
  const intent = parseLaunchIntent([
    'ZTools.exe',
    '--plugin',
    'plugin.with spaces',
    '--source=desktop-shortcut',
    '--launch-id=shortcut-1'
  ], environment)

  assert.deepEqual(intent, {
    source: 'desktop-shortcut',
    launchId: 'shortcut-1'
  })
  assert.equal(environment.ZTOOLS_SOURCE, undefined)
  assert.equal(environment.ZTOOLS_LAUNCH_ID, undefined)
})

test('launch intent parser validates plugin identifiers and adds safe source defaults', () => {
  assert.deepEqual(parseLaunchIntent(['ZTools.exe', '--plugin', 'plugin.test']), {
    pluginId: 'plugin.test',
    source: 'plugin-shortcut'
  })
  assert.equal(parseLaunchIntent(['ZTools.exe', '--plugin', '../outside']), undefined)
  assert.equal(parseLaunchIntent(['ZTools.exe', '--plugin', 'con']), undefined)
  assert.deepEqual(parseLaunchIntent(['ZTools.exe', '--autostart', '--updated']), {
    autostart: true,
    updated: true,
    source: 'autostart'
  })
})

test('launch intent context environment is one-shot and command line wins', () => {
  const environment: NodeJS.ProcessEnv = {
    ZTOOLS_PLUGIN_ID: 'from-env',
    ZTOOLS_SOURCE: 'env-source',
    ZTOOLS_AUTOSTART: '1',
    ZTOOLS_UPDATED: 'true'
  }
  const first = parseLaunchIntent(['--plugin=from-args', '--autostart=false'], environment)
  assert.deepEqual(first, {
    pluginId: 'from-args',
    source: 'env-source',
    autostart: false,
    updated: true
  })
  assert.equal(parseLaunchIntent([], environment), undefined)
})

test('launch intent preserves the startup attribution fields used by the legacy host', () => {
  const environment: NodeJS.ProcessEnv = {
    ZTOOLS_LAUNCH_REQUEST_ID: 'request-1',
    ZTOOLS_LAUNCH_TYPE: 'installer',
    ZTOOLS_LAUNCH_ATTEMPT_NO: '2',
    ZTOOLS_LAUNCH_METHOD: 'shortcut',
    ZTOOLS_INSTALL_SESSION_ID: 'session-1',
    ZTOOLS_INSTALLER_MODE: 'silent',
    ZTOOLS_REG_SOURCE: 'registry-source'
  }
  assert.deepEqual(parseLaunchIntent([
    '--launch-id=launch-1',
    '--source=installer',
    '--launch-method=command-line'
  ], environment), {
    source: 'installer',
    launchId: 'launch-1',
    launchRequestId: 'request-1',
    launchType: 'installer',
    launchAttemptNo: '2',
    launchMethod: 'command-line',
    installSessionId: 'session-1',
    installerMode: 'silent',
    registrySource: 'registry-source'
  })
  assert.equal(environment.ZTOOLS_INSTALL_SESSION_ID, undefined)
})

test('launch intent deduplicator only suppresses explicit launch ids', () => {
  const deduplicator = new LaunchIntentDeduplicator()
  assert.equal(deduplicator.accept({ pluginId: 'a' }), true)
  assert.equal(deduplicator.accept({ pluginId: 'a' }), true)
  assert.equal(deduplicator.accept({ launchId: 'launch-1' }), true)
  assert.equal(deduplicator.accept({ launchId: 'launch-1' }), false)
})

test('launch intent parses --need-cleanup flag and ZTOOLS_NEED_CLEANUP without masking ZTOOLS_SOURCE', () => {
  const environment: NodeJS.ProcessEnv = {
    ZTOOLS_SOURCE: 'baidu',
    ZTOOLS_REG_SOURCE: 'baidu',
    ZTOOLS_LAUNCH_ID: '20261030150000001_ABCDEF',
    ZTOOLS_NEED_CLEANUP: '1'
  }
  const intent = parseLaunchIntent(['ZTools.exe', '--install-session-id=sess-1'], environment)
  assert.deepEqual(intent, {
    source: 'baidu',
    registrySource: 'baidu',
    launchId: '20261030150000001_ABCDEF',
    installSessionId: 'sess-1',
    needCleanup: true
  })
  assert.equal(environment.ZTOOLS_NEED_CLEANUP, undefined)

  assert.deepEqual(parseLaunchIntent(['ZTools.exe', '--updated', '--source=update', '--need-cleanup']), {
    updated: true,
    source: 'update',
    needCleanup: true
  })
})

function createMockLoadWindow(options: {
  destroyed?: boolean
  loadingMainFrame?: boolean
} = {}): {
  window: MainWindowLoadTarget
  windowEmitter: EventEmitter
  webContentsEmitter: EventEmitter
  setDestroyed: (value: boolean) => void
} {
  const windowEmitter = new EventEmitter()
  const webContentsEmitter = new EventEmitter()
  let destroyed = options.destroyed === true
  const loadingMainFrame = options.loadingMainFrame ?? true
  const window: MainWindowLoadTarget = {
    isDestroyed: () => destroyed,
    once: (event, listener) => windowEmitter.once(event, listener),
    on: (event, listener) => windowEmitter.on(event, listener),
    removeListener: (event, listener) => windowEmitter.removeListener(event, listener),
    webContents: {
      isDestroyed: () => destroyed,
      isLoadingMainFrame: () => loadingMainFrame,
      on: (event, listener) => webContentsEmitter.on(event, listener),
      once: (event, listener) => webContentsEmitter.once(event, listener),
      removeListener: (event, listener) => webContentsEmitter.removeListener(event, listener)
    }
  }
  return {
    window,
    windowEmitter,
    webContentsEmitter,
    setDestroyed: (value: boolean) => { destroyed = value }
  }
}

test('waitForMainWindowLoad resolves immediately when main frame finished loading and cleans listeners after async events', async () => {
  assert.equal(DEFAULT_MAIN_WINDOW_LOAD_TIMEOUT_MS, 3000)
  assert.equal(MAIN_FRAME_ABORTED_ERROR_CODE, -3)

  // 1) 主框架已加载完成，直接返回 loaded 且不残留监听器
  const alreadyLoaded = createMockLoadWindow({ loadingMainFrame: false })
  assert.deepEqual(await waitForMainWindowLoad(alreadyLoaded.window), { status: 'loaded' })
  assert.equal(alreadyLoaded.webContentsEmitter.listenerCount('did-finish-load'), 0)
  assert.equal(alreadyLoaded.webContentsEmitter.listenerCount('did-fail-load'), 0)

  // 2) 异步 did-finish-load 到达后返回 loaded，并清理所有监听器
  const asyncWindow = createMockLoadWindow({ loadingMainFrame: true })
  const loadPromise = waitForMainWindowLoad(asyncWindow.window, { timeoutMs: 200 })
  assert.equal(asyncWindow.webContentsEmitter.listenerCount('did-finish-load'), 1)
  assert.equal(asyncWindow.webContentsEmitter.listenerCount('did-fail-load'), 1)
  assert.equal(asyncWindow.windowEmitter.listenerCount('closed'), 1)
  asyncWindow.webContentsEmitter.emit('did-finish-load')
  assert.deepEqual(await loadPromise, { status: 'loaded' })
  assert.equal(asyncWindow.webContentsEmitter.listenerCount('did-finish-load'), 0)
  assert.equal(asyncWindow.webContentsEmitter.listenerCount('did-fail-load'), 0)
  assert.equal(asyncWindow.windowEmitter.listenerCount('closed'), 0)
})

test('waitForMainWindowLoad ignores subframe and ERR_ABORTED(-3) failures, fails on real main-frame error, and resolves timeout cleanly', async () => {
  // 1) 子框架失败与主框架 ERR_ABORTED(-3) 均忽略；主框架真实错误时立刻失败并清理监听器
  const failing = createMockLoadWindow({ loadingMainFrame: true })
  const failPromise = waitForMainWindowLoad(failing.window, { timeoutMs: 500 })
  failing.webContentsEmitter.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'ztools://web/sub.js', false)
  failing.webContentsEmitter.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'ztools://web/index.html', true)
  assert.equal(failing.webContentsEmitter.listenerCount('did-fail-load'), 1)
  failing.webContentsEmitter.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'ztools://web/index.html', true)
  assert.deepEqual(await failPromise, {
    status: 'failed',
    errorCode: -105,
    errorDescription: 'ERR_NAME_NOT_RESOLVED',
    validatedURL: 'ztools://web/index.html'
  })
  assert.equal(failing.webContentsEmitter.listenerCount('did-finish-load'), 0)
  assert.equal(failing.webContentsEmitter.listenerCount('did-fail-load'), 0)
  assert.equal(failing.windowEmitter.listenerCount('closed'), 0)

  // 2) 超时返回 timeout 并清理监听器（防止慢机器误报失败或内存泄漏）
  const slow = createMockLoadWindow({ loadingMainFrame: true })
  const timeoutResult = await waitForMainWindowLoad(slow.window, { timeoutMs: 25 })
  assert.deepEqual(timeoutResult, { status: 'timeout' })
  assert.equal(slow.webContentsEmitter.listenerCount('did-finish-load'), 0)
  assert.equal(slow.webContentsEmitter.listenerCount('did-fail-load'), 0)
  assert.equal(slow.windowEmitter.listenerCount('closed'), 0)

  // 3) 已销毁或等待中关闭返回 failed
  const destroyed = createMockLoadWindow({ destroyed: true, loadingMainFrame: true })
  assert.deepEqual(await waitForMainWindowLoad(destroyed.window), {
    status: 'failed',
    errorCode: -1,
    errorDescription: 'MAIN_WINDOW_DESTROYED',
    validatedURL: ''
  })

  const closing = createMockLoadWindow({ loadingMainFrame: true })
  const closePromise = waitForMainWindowLoad(closing.window, { timeoutMs: 500 })
  closing.windowEmitter.emit('closed')
  assert.deepEqual(await closePromise, {
    status: 'failed',
    errorCode: -1,
    errorDescription: 'MAIN_WINDOW_CLOSED',
    validatedURL: ''
  })
})

test('bootstrap.ts wires single-instance failure, outer readiness catch failure, and main window readiness wait before signalDeploymentReady', async () => {
  const bootstrapSource = await fs.readFile(path.resolve(__dirname, '../../../src/main/bootstrap.ts'), 'utf8')

  // 1) 单实例锁竞争失败先写 SINGLE_INSTANCE_LOCK_BUSY 再退出
  const lockStart = bootstrapSource.indexOf('if (!app.requestSingleInstanceLock())')
  const lockElse = bootstrapSource.indexOf('} else {', lockStart)
  assert.ok(lockStart > 0 && lockElse > lockStart, '应存在单实例锁竞争分支')
  const lockBlock = bootstrapSource.slice(lockStart, lockElse)
  const signalBusyIdx = lockBlock.indexOf("signalDeploymentFailure(initialLaunchIntent, new Error('SINGLE_INSTANCE_LOCK_BUSY'))")
  const quitIdx = lockBlock.indexOf('app.quit()')
  assert.ok(lockBlock.includes('initialLaunchIntent?.installSessionId'), '应校验 installSessionId')
  assert.ok(signalBusyIdx > 0 && quitIdx > signalBusyIdx, '单实例锁失败必须先上报 .app-failure 再 app.quit()')

  // 2) 外层 app.whenReady().then(...).catch(...) 必须补充 signalDeploymentFailure
  const outerCatchIdx = bootstrapSource.indexOf("console.error('Electron readiness failed', error)")
  assert.ok(outerCatchIdx > 0, '应存在外层 readiness catch')
  const outerCatchBlock = bootstrapSource.slice(outerCatchIdx)
  assert.ok(
    outerCatchBlock.includes('signalDeploymentFailure(initialLaunchIntent, error)'),
    '外层 readiness catch 必须调用 signalDeploymentFailure'
  )

  // 3) windows-and-tray.initialize 之后、signalDeploymentReady 之前等待非 autostart 主窗口加载
  const initEndIdx = bootstrapSource.indexOf("await runLifecyclePhase('windows-and-tray.initialize'")
  const readySignalIdx = bootstrapSource.indexOf('signalDeploymentReady(initialLaunchIntent)')
  assert.ok(initEndIdx > 0 && readySignalIdx > initEndIdx, '应存在初始化与就绪上报阶段')
  const between = bootstrapSource.slice(initEndIdx, readySignalIdx)
  assert.ok(between.includes('!initialLaunchIntent?.autostart'), '仅非 autostart 启动等待主窗口加载')
  assert.ok(between.includes('waitForMainWindowLoad('), '应调用 waitForMainWindowLoad 等待主窗口')
  assert.ok(between.includes('signalDeploymentFailure(initialLaunchIntent, failureError)'), '主窗口加载失败应写入 .app-failure 并中止就绪上报')
})
