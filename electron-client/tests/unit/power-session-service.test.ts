import assert from 'node:assert/strict'
import test from 'node:test'
import { PowerSessionService } from '../../src/main/services/power-session-service.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import { isPlatformSupportedMethod, type CallerIdentity } from '../../src/contracts/capabilities.js'

const caller: CallerIdentity = { type: 'plugin', webContentsId: 1, pluginId: 'caffeine' }
function fixture() {
  const active = new Map<number, string>()
  let next = 0
  const faults = { start: false, stop: new Set<number>() }
  const service = new PowerSessionService({
    startPreventSleep(mode = 'display') {
      if (faults.start) throw new Error('系统无法创建断言')
      active.set(++next, mode)
      return next
    },
    stopPreventSleep(id) {
      if (faults.stop.has(id)) throw new Error('系统暂时无法停止')
      active.delete(id)
    }
  })
  return { service, active, faults }
}

test('电源会话两平台可用，参数契约拒绝不完整与越界输入', () => {
  assert.equal(isPlatformSupportedMethod('system_power_session', 'darwin'), true)
  assert.equal(isPlatformSupportedMethod('system_power_session', 'win32'), true)
  validateMethodParams('system_power_session', { action: 'start', mode: 'system', durationMinutes: 1 })
  for (const params of [{}, { action: ['status'] }, { action: 'start', durationMinutes: 0.5 }, { action: 'start', durationMinutes: 10081 }, { action: 'start', mode: 'bad' }, { action: 'status', dryRun: true }]) {
    assert.throws(() => validateMethodParams('system_power_session', params))
  }
})

test('定时器独立于页面，真实时钟推进到期后自动释放断言', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const { service, active } = fixture()
  try {
    assert.equal(service.execute({ action: 'status' }, caller).active, false)
    const result = service.execute({ action: 'start', mode: 'system', durationMinutes: 1 }, caller)
    assert.equal(result.expiresAtMs, 160000)
    assert.deepEqual([...active.values()], ['system'])
    t.mock.timers.tick(59000)
    assert.equal(service.execute({ action: 'status' }, caller).remainingMs, 1000)
    t.mock.timers.tick(1000)
    assert.equal(active.size, 0)
    assert.equal(service.execute({ action: 'status' }, caller).active, false)
  } finally { service.stop() }
})

test('不同插件互不停止，窗口销毁只清理从该窗口开启的资源，失效归属不能调用', () => {
  const { service, active } = fixture()
  const ownerA: CallerIdentity = { type: 'main', webContentsId: 2, attributedPlugin: { pluginId: 'caffeine', sessionId: 'a', permissions: new Set(), source: 'installed' } }
  const ownerB: CallerIdentity = { ...ownerA, attributedPlugin: { ...ownerA.attributedPlugin!, pluginId: 'other' } }
  try {
    service.execute({ action: 'start' }, ownerA)
    service.execute({ action: 'start' }, ownerB)
    assert.equal(active.size, 2)
    service.execute({ action: 'stop' }, ownerB)
    assert.equal(service.execute({ action: 'status' }, ownerA).active, true)
    assert.throws(() => service.execute({ action: 'stop' }, { ...ownerA, stalePluginSession: true }))
    service.releaseWindow(9)
    assert.equal(active.size, 1)
    service.releaseWindow(2)
    assert.equal(active.size, 0)
  } finally { service.stop(); assert.equal(active.size, 0) }
})

test('同一插件在不同窗口共用一份防休眠：主窗口开启，悬浮条能看到并关闭；不会叠加第二个断言', () => {
  const { service, active } = fixture()
  const mainWindow: CallerIdentity = { type: 'main', webContentsId: 2, attributedPlugin: { pluginId: 'caffeine', sessionId: 'main', permissions: new Set(), source: 'installed' } }
  const launcher: CallerIdentity = { type: 'main', webContentsId: 3, attributedPlugin: { pluginId: 'Caffeine', sessionId: 'launcher', permissions: new Set(), source: 'installed' } }
  try {
    service.execute({ action: 'start', durationMinutes: 0 }, mainWindow)
    const seen = service.execute({ action: 'status' }, launcher)
    assert.equal(seen.active, true)
    service.execute({ action: 'start', durationMinutes: 15 }, launcher)
    assert.equal(active.size, 1)
    assert.equal(service.execute({ action: 'status' }, mainWindow).durationMinutes, 15)
    service.execute({ action: 'stop' }, launcher)
    assert.equal(active.size, 0)
    assert.equal(service.execute({ action: 'status' }, mainWindow).active, false)
    service.execute({ action: 'start' }, mainWindow)
    service.releasePlugin('CAFFEINE')
    assert.equal(active.size, 0)
    const host: CallerIdentity = { type: 'main', webContentsId: 2 }
    service.execute({ action: 'start' }, host)
    assert.equal(service.execute({ action: 'status' }, { type: 'main', webContentsId: 3 }).active, false)
  } finally { service.stop(); assert.equal(active.size, 0) }
})

test('重新开始取消旧倒计时；切换停止后没有遗留定时器', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const { service, active } = fixture()
  try {
    service.execute({ action: 'start', durationMinutes: 1 }, caller)
    t.mock.timers.tick(30000)
    service.execute({ action: 'start', durationMinutes: 0, mode: 'display' }, caller)
    t.mock.timers.tick(120000)
    assert.equal(active.size, 1)
    assert.equal(service.execute({ action: 'status' }, caller).expiresAtMs, null)
    assert.equal(service.execute({ action: 'toggle' }, caller).active, false)
    assert.equal(active.size, 0)
  } finally { service.stop() }
})

test('原生启动或停止失败不伪报成功；一项释放失败不跳过其他项，恢复后重试释放', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  t.mock.method(console, 'error', () => {})
  const { service, active, faults } = fixture()
  try {
    service.execute({ action: 'start' }, caller)
    faults.stop.add(1)
    assert.throws(() => service.execute({ action: 'start' }, caller))
    assert.throws(() => service.execute({ action: 'stop' }, caller))
    assert.equal(active.size, 1)
    assert.equal(service.execute({ action: 'status' }, caller).active, true)
    service.execute({ action: 'start' }, { ...caller, webContentsId: 2, pluginId: 'other-plugin' })
    service.stop()
    assert.deepEqual([...active.keys()], [1])
    faults.stop.clear()
    t.mock.timers.tick(1000)
    assert.equal(active.size, 0)
    faults.start = true
    assert.throws(() => service.execute({ action: 'start' }, caller))
    assert.equal(service.execute({ action: 'status' }, caller).active, false)
  } finally { faults.stop.clear(); service.stop() }
})

test('[回归] 插件卸载、停用或下架时释放它在主窗口建立的不限时防休眠，其他插件的会话保留', () => {
  const { service, active } = fixture()
  const attributed = (pluginId: string): CallerIdentity => ({
    type: 'main', webContentsId: 1,
    attributedPlugin: { pluginId, sessionId: `s-${pluginId}`, permissions: new Set(['system']), source: 'installed' }
  })
  service.execute({ action: 'start', mode: 'display', durationMinutes: 0 }, attributed('caffeine'))
  service.execute({ action: 'start', mode: 'system', durationMinutes: 0 }, attributed('other-plugin'))
  assert.equal(active.size, 2)
  service.releasePlugin(' Caffeine ')
  assert.equal(active.size, 1)
  assert.equal(service.execute({ action: 'status' }, attributed('caffeine')).active, false)
  assert.equal(service.execute({ action: 'status' }, attributed('other-plugin')).active, true)
  service.releasePlugin('caffeine')
  assert.equal(active.size, 1)
  service.stop()
})

test('[失败重试] 释放插件会话时系统暂时无法停止断言，保留句柄稍后重试，不遗失原生断言', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 })
  const { service, active, faults } = fixture()
  service.execute({ action: 'start', durationMinutes: 0 }, caller)
  const [id] = [...active.keys()]
  faults.stop.add(id!)
  service.releasePlugin('caffeine')
  assert.equal(active.size, 1)
  faults.stop.delete(id!)
  t.mock.timers.tick(1000)
  assert.equal(active.size, 0)
})

test('scope 参数校验：只接受 plugin / global，返回体带回 scope 字段', () => {
  validateMethodParams('system_power_session', { action: 'status', scope: 'plugin' })
  validateMethodParams('system_power_session', { action: 'toggle', scope: 'global', mode: 'display' })
  for (const badScope of ['all', '', 123, true, null]) {
    assert.throws(() => validateMethodParams('system_power_session', { action: 'status', scope: badScope }))
  }
  const { service } = fixture()
  try {
    assert.equal(service.execute({ action: 'status' }, caller).scope, 'plugin')
    assert.equal(service.execute({ action: 'status', scope: 'global' }, caller).scope, 'global')
    assert.throws(() => service.execute({ action: 'status', scope: 'invalid' as unknown as 'plugin' }, caller))
  } finally {
    service.stop()
  }
})

test('scope=global 跨插件共享同一个会话，releasePlugin 只释放开启者，releaseWindow 释放同窗口开启的全局会话', () => {
  const { service, active } = fixture()
  const caffeineCaller: CallerIdentity = {
    type: 'main',
    webContentsId: 10,
    attributedPlugin: { pluginId: 'caffeine', sessionId: 's-caf', permissions: new Set(['system']), source: 'installed' }
  }
  const systemToolsCaller: CallerIdentity = {
    type: 'main',
    webContentsId: 11,
    attributedPlugin: { pluginId: 'system-tools', sessionId: 's-sys', permissions: new Set(['system']), source: 'installed' }
  }
  const hostCaller: CallerIdentity = { type: 'main', webContentsId: 0 }

  try {
    // 1. caffeine 开启全局会话，system-tools 能立即看到并操作，不与 plugin 作用域冲突
    const started = service.execute({ action: 'start', scope: 'global', mode: 'display', durationMinutes: 30 }, caffeineCaller)
    assert.equal(started.active, true)
    assert.equal(started.scope, 'global')
    assert.equal(active.size, 1)

    const seenBySystemTools = service.execute({ action: 'status', scope: 'global' }, systemToolsCaller)
    assert.equal(seenBySystemTools.active, true)
    assert.equal(seenBySystemTools.durationMinutes, 30)
    assert.equal(seenBySystemTools.scope, 'global')
    // 插件私有作用域互不影响
    assert.equal(service.execute({ action: 'status', scope: 'plugin' }, caffeineCaller).active, false)
    assert.equal(service.execute({ action: 'status' }, systemToolsCaller).active, false)

    // 2. 非开启者卸载不应释放全局会话，开启者卸载才释放
    service.releasePlugin('system-tools')
    assert.equal(service.execute({ action: 'status', scope: 'global' }, caffeineCaller).active, true)
    assert.equal(active.size, 1)
    service.releasePlugin('CAFFEINE')
    assert.equal(service.execute({ action: 'status', scope: 'global' }, systemToolsCaller).active, false)
    assert.equal(active.size, 0)

    // 3. system-tools 在窗口 11 开启全局会话，caffeine 可以直接 toggle 关闭
    service.execute({ action: 'start', scope: 'global', mode: 'display' }, systemToolsCaller)
    const toggledOff = service.execute({ action: 'toggle', scope: 'global', mode: 'display' }, caffeineCaller)
    assert.equal(toggledOff.active, false)
    assert.equal(toggledOff.scope, 'global')
    assert.equal(active.size, 0)

    // 4. 窗口销毁释放从该窗口开启的全局会话，其他窗口销毁不影响
    service.execute({ action: 'start', scope: 'global', mode: 'display' }, systemToolsCaller)
    service.releaseWindow(10)
    assert.equal(active.size, 1)
    service.releaseWindow(11)
    assert.equal(active.size, 0)

    // 5. 宿主内部开启的全局会话，任何插件卸载都不会释放它
    service.execute({ action: 'start', scope: 'global', mode: 'display' }, hostCaller)
    service.releasePlugin('caffeine')
    service.releasePlugin('system-tools')
    assert.equal(service.execute({ action: 'status', scope: 'global' }, caffeineCaller).active, true)
    assert.equal(active.size, 1)
  } finally {
    service.stop()
    assert.equal(active.size, 0)
  }
})
