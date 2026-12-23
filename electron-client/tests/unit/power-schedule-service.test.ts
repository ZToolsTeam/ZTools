import assert from 'node:assert/strict'
import test from 'node:test'
import { PowerScheduleService } from '../../src/main/services/power-schedule-service.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import { isPlatformSupportedMethod, type CallerIdentity } from '../../src/contracts/capabilities.js'
import { selectSdkMethodRoute } from '../../src/contracts/sdk-method-routing.js'
import type { SystemPowerAction } from '../../src/main/services/system-service.js'

const caller: CallerIdentity = { type: 'plugin', webContentsId: 1, pluginId: 'shutdown-timer' }

function fixture(platform: NodeJS.Platform = 'win32') {
  const executed: Array<{ action: SystemPowerAction; options: { force?: boolean; timeout?: number } }> = []
  let failMessage: string | null = null
  const service = new PowerScheduleService(
    {
      async execute(action, options) {
        if (failMessage) throw new Error(failMessage)
        executed.push({ action, options })
      }
    },
    platform
  )
  return {
    service,
    executed,
    setFail(msg: string | null) {
      failMessage = msg
    }
  }
}

test('定时电源调度契约：双平台路由正确，参数校验严格拦截非法与越界输入', () => {
  assert.equal(isPlatformSupportedMethod('system_power_schedule', 'win32'), true)
  assert.equal(isPlatformSupportedMethod('system_power_schedule', 'darwin'), true)
  for (const lane of [1, 2] as const) {
    assert.equal(selectSdkMethodRoute('system_power_schedule', lane, 2).route, 'legacy')
  }

  validateMethodParams('system_power_schedule', { op: 'status' })
  validateMethodParams('system_power_schedule', { op: 'cancel' })
  validateMethodParams('system_power_schedule', { op: 'schedule', action: 'lock', delaySeconds: 60 })
  validateMethodParams('system_power_schedule', { op: 'schedule', action: 'shutdown', delaySeconds: 86_400, force: true })

  for (const bad of [
    {},
    { op: 'invalid' },
    { op: 'schedule' },
    { op: 'schedule', action: 'logout', delaySeconds: 60 },
    { op: 'schedule', action: 'sleep', delaySeconds: 0 },
    { op: 'schedule', action: 'sleep', delaySeconds: 86_401 },
    { op: 'schedule', action: 'sleep', delaySeconds: 12.5 },
    { op: 'schedule', action: 'shutdown', delaySeconds: 60, force: 'yes' },
    { op: 'status', action: 'lock' },
    { op: 'cancel', delaySeconds: 10 },
    { op: 'status', extra: 1 }
  ]) {
    assert.throws(() => validateMethodParams('system_power_schedule', bad))
  }
})

test('支持五类电源动作及跨 60 秒分段时钟推进，到期精准触发且清理状态', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  const { service, executed } = fixture('win32')
  try {
    assert.equal(service.execute({ op: 'status' }, caller).active, false)

    // 125 秒跨两个 60 秒切片 + 5 秒尾段
    const scheduled = service.execute({ op: 'schedule', action: 'sleep', delaySeconds: 125 }, caller)
    assert.equal(scheduled.active, true)
    assert.equal(scheduled.task?.action, 'sleep')
    assert.equal(scheduled.task?.executeAtMs, 1_125_000)
    assert.equal(scheduled.task?.remainingMs, 125_000)

    t.mock.timers.tick(60_000)
    assert.equal(executed.length, 0)
    assert.equal(service.execute({ op: 'status' }, caller).task?.remainingMs, 65_000)

    t.mock.timers.tick(64_000)
    assert.equal(executed.length, 0)
    assert.equal(service.execute({ op: 'status' }, caller).task?.remainingMs, 1_000)

    t.mock.timers.tick(1_000)
    await Promise.resolve()
    assert.deepEqual(executed, [{ action: 'sleep', options: {} }])
    assert.equal(service.execute({ op: 'status' }, caller).active, false)

    // 校验 shutdown 带 force 与 lock/hibernate/restart
    service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 5, force: true }, caller)
    t.mock.timers.tick(5_000)
    await Promise.resolve()
    assert.deepEqual(executed[1], { action: 'shutdown', options: { force: true, timeout: 0 } })

    service.execute({ op: 'schedule', action: 'lock', delaySeconds: 3 }, caller)
    t.mock.timers.tick(3_000)
    await Promise.resolve()
    assert.deepEqual(executed[2], { action: 'lock', options: {} })

    service.execute({ op: 'schedule', action: 'hibernate', delaySeconds: 2 }, caller)
    t.mock.timers.tick(2_000)
    await Promise.resolve()
    assert.deepEqual(executed[3], { action: 'hibernate', options: {} })

    service.execute({ op: 'schedule', action: 'restart', delaySeconds: 4, force: false }, caller)
    t.mock.timers.tick(4_000)
    await Promise.resolve()
    assert.deepEqual(executed[4], { action: 'restart', options: { force: false, timeout: 0 } })
  } finally {
    service.stop()
  }
})

test('新计划原子替换旧计划，取消后旧定时器不触发', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2_000_000 })
  const { service, executed } = fixture('win32')
  try {
    service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 10 }, caller)
    t.mock.timers.tick(5_000)
    const replaced = service.execute({ op: 'schedule', action: 'lock', delaySeconds: 20 }, caller)
    assert.equal(replaced.task?.action, 'lock')

    t.mock.timers.tick(10_000)
    await Promise.resolve()
    assert.equal(executed.length, 0, '被替换的关机计划不应触发')

    const cancelRes = service.execute({ op: 'cancel' }, caller)
    assert.equal(cancelRes.active, false)
    assert.equal(cancelRes.canceled, true)

    const cancelAgain = service.execute({ op: 'cancel' }, caller)
    assert.equal(cancelAgain.canceled, false)

    t.mock.timers.tick(30_000)
    await Promise.resolve()
    assert.equal(executed.length, 0)
  } finally {
    service.stop()
  }
})

test('插件卸载清理对应计划、失效会话拒绝调用、执行失败记录 lastError 且新计划清错', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 3_000_000 })
  t.mock.method(console, 'error', () => {})
  const { service, executed, setFail } = fixture('win32')
  try {
    assert.throws(() => service.execute({ op: 'status' }, { ...caller, stalePluginSession: true }))

    service.execute({ op: 'schedule', action: 'sleep', delaySeconds: 10 }, caller)
    service.releasePlugin('other-plugin')
    assert.equal(service.execute({ op: 'status' }, caller).active, true)
    service.releasePlugin('SHUTDOWN-TIMER')
    assert.equal(service.execute({ op: 'status' }, caller).active, false)

    // 底层执行报错时不吞错，写入 lastError
    setFail('系统电源接口拒绝执行')
    service.execute({ op: 'schedule', action: 'lock', delaySeconds: 5 }, caller)
    t.mock.timers.tick(5_000)
    await Promise.resolve()
    const failedStatus = service.execute({ op: 'status' }, caller)
    assert.equal(failedStatus.active, false)
    assert.equal(failedStatus.lastError?.action, 'lock')
    assert.equal(failedStatus.lastError?.message, '系统电源接口拒绝执行')

    // 恢复后新设定计划自动清空历史错误
    setFail(null)
    const next = service.execute({ op: 'schedule', action: 'sleep', delaySeconds: 2 }, caller)
    assert.equal(next.lastError, null)
    t.mock.timers.tick(2_000)
    await Promise.resolve()
    assert.equal(executed.length, 1)
  } finally {
    service.stop()
  }
})

test('不支持的平台拒绝创建定时电源计划', () => {
  const { service } = fixture('linux')
  assert.throws(
    () => service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 60 }, caller),
    /not supported/i
  )
})
