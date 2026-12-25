import assert from 'node:assert/strict'
import test from 'node:test'
import { PowerScheduleService, type PowerScheduleNotification, type PowerScheduleNotifier } from '../../src/main/services/power-schedule-service.js'
import {
  buildPowerScheduleWarningHtml,
  formatPowerScheduleCountdownSeconds,
  parsePowerScheduleWarningActionUrl
} from '../../src/main/windows/power-schedule-warning.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import { isPlatformSupportedMethod, type CallerIdentity } from '../../src/contracts/capabilities.js'
import { selectSdkMethodRoute } from '../../src/contracts/sdk-method-routing.js'
import type { SystemPowerAction } from '../../src/main/services/system-service.js'

const caller: CallerIdentity = { type: 'plugin', webContentsId: 1, pluginId: 'shutdown-timer' }

function fixture(platform: NodeJS.Platform = 'win32', notifier?: PowerScheduleNotifier) {
  const executed: Array<{ action: SystemPowerAction; options: { force?: boolean; timeout?: number } }> = []
  const notifications: PowerScheduleNotification[] = []
  let failMessage: string | null = null
  const service = new PowerScheduleService(
    {
      async execute(action, options) {
        if (failMessage) throw new Error(failMessage)
        executed.push({ action, options })
      }
    },
    platform,
    notifier ?? ((notice) => { notifications.push(notice) })
  )
  return {
    service,
    executed,
    notifications,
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

test('timeMode 参数校验与回显：schedule 支持 countdown/clock（默认 countdown），status/cancel 拒绝携带', () => {
  validateMethodParams('system_power_schedule', { op: 'schedule', action: 'shutdown', delaySeconds: 60, timeMode: 'countdown' })
  validateMethodParams('system_power_schedule', { op: 'schedule', action: 'restart', delaySeconds: 120, timeMode: 'clock' })
  for (const bad of [
    { op: 'schedule', action: 'shutdown', delaySeconds: 60, timeMode: 'manual' },
    { op: 'schedule', action: 'shutdown', delaySeconds: 60, timeMode: 1 },
    { op: 'status', timeMode: 'countdown' },
    { op: 'cancel', timeMode: 'clock' }
  ]) {
    assert.throws(() => validateMethodParams('system_power_schedule', bad))
  }

  const { service } = fixture('win32')
  try {
    const defaultMode = service.execute({ op: 'schedule', action: 'lock', delaySeconds: 30 }, caller)
    assert.equal(defaultMode.task?.timeMode, 'countdown')

    const clockMode = service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 120, timeMode: 'clock' }, caller)
    assert.equal(clockMode.task?.timeMode, 'clock')
    assert.equal(service.execute({ op: 'status' }, caller).task?.timeMode, 'clock')

    assert.throws(() => service.execute({ op: 'status', timeMode: 'clock' }, caller))
    assert.throws(() => service.execute({ op: 'cancel', timeMode: 'countdown' }, caller))
    assert.throws(() => service.execute({ op: 'schedule', action: 'lock', delaySeconds: 10, timeMode: 'bad' as unknown as 'clock' }, caller))
  } finally {
    service.stop()
  }
})

test('关机/重启 60 秒到点预警：delay > 90 精准触发，delay <= 90 或其他动作不预警，取消/替换同步清理', async (t) => {
  // 2026-10-20 10:00:00 本地时间，确保 HH:mm 格式可断言
  const baseNow = new Date(2026, 9, 20, 10, 0, 0, 0).getTime()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: baseNow })
  const { service, executed, notifications } = fixture('win32')
  try {
    // 1. shutdown 150 秒（> 90）：在 +90s（执行前 60s）发一次预警，+150s 才真正执行
    service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 150, timeMode: 'clock' }, caller)
    t.mock.timers.tick(89_000)
    assert.equal(notifications.length, 0)
    t.mock.timers.tick(1_000)
    assert.equal(notifications.length, 1)
    assert.match(notifications[0]!.title, /即将关机|Shutting down soon/)
    assert.match(notifications[0]!.message, /10:02/)
    assert.match(notifications[0]!.message, /取消定时|cancel timer/i)
    assert.equal(executed.length, 0)

    t.mock.timers.tick(60_000)
    await Promise.resolve()
    assert.equal(executed.length, 1)
    assert.equal(notifications.length, 1, '同一计划只发一次预警')

    // 2. restart 120 秒：触发重启预警
    notifications.length = 0
    service.execute({ op: 'schedule', action: 'restart', delaySeconds: 120 }, caller)
    t.mock.timers.tick(60_000)
    assert.equal(notifications.length, 1)
    assert.match(notifications[0]!.title, /即将重启|Restarting soon/)
    service.execute({ op: 'cancel' }, caller)

    // 3. delay <= 90（临界值 90 秒）不触发预警
    notifications.length = 0
    service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 90 }, caller)
    t.mock.timers.tick(89_000)
    assert.equal(notifications.length, 0)
    t.mock.timers.tick(1_000)
    await Promise.resolve()
    assert.equal(notifications.length, 0)
    assert.equal(executed.length, 2)

    // 4. 非 shutdown/restart（如 sleep 300 秒）不触发预警
    notifications.length = 0
    service.execute({ op: 'schedule', action: 'sleep', delaySeconds: 300 }, caller)
    t.mock.timers.tick(299_000)
    assert.equal(notifications.length, 0)
    service.execute({ op: 'cancel' }, caller)

    // 5. 取消后预警定时器被清理，到达原预警时刻不发通知
    notifications.length = 0
    service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 120 }, caller)
    t.mock.timers.tick(30_000)
    service.execute({ op: 'cancel' }, caller)
    t.mock.timers.tick(120_000)
    assert.equal(notifications.length, 0)

    // 6. 被新计划替换后，旧计划的预警定时器被清理不误触发
    notifications.length = 0
    service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 120 }, caller)
    t.mock.timers.tick(30_000)
    service.execute({ op: 'schedule', action: 'lock', delaySeconds: 180 }, caller)
    t.mock.timers.tick(60_000)
    assert.equal(notifications.length, 0, '被替换的关机计划不应在原 60s 预警点发通知')
  } finally {
    service.stop()
  }
})

test('执行失败发送系统通知；notifier 同步抛错或异步拒绝只记日志不影响调度', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 5_000_000 })
  const errors: unknown[][] = []
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args) })

  // 1. 电源动作执行失败时发失败通知
  const failedFixture = fixture('win32')
  try {
    failedFixture.setFail('权限被拒绝')
    failedFixture.service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 10 }, caller)
    t.mock.timers.tick(10_000)
    await Promise.resolve()
    assert.equal(failedFixture.notifications.length, 1)
    assert.match(failedFixture.notifications[0]!.message, /权限被拒绝/)
    assert.equal(failedFixture.service.execute({ op: 'status' }, caller).lastError?.message, '权限被拒绝')
  } finally {
    failedFixture.service.stop()
  }

  // 2. notifier 同步抛错不阻断调度执行
  const syncThrow = fixture('win32', () => { throw new Error('通知通道不可用') })
  try {
    syncThrow.service.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 120 }, caller)
    t.mock.timers.tick(60_000)
    assert.equal(syncThrow.service.execute({ op: 'status' }, caller).active, true)
    t.mock.timers.tick(60_000)
    await Promise.resolve()
    assert.equal(syncThrow.executed.length, 1)
    assert.ok(errors.some(args => String(args[0]).includes('[power-schedule]')))
  } finally {
    syncThrow.service.stop()
  }

  // 3. notifier 返回 rejected Promise 也不阻断调度执行且无未处理拒绝
  const asyncReject = fixture('win32', () => Promise.reject(new Error('异步通知超时')))
  try {
    asyncReject.service.execute({ op: 'schedule', action: 'restart', delaySeconds: 120 }, caller)
    t.mock.timers.tick(60_000)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(asyncReject.service.execute({ op: 'status' }, caller).active, true)
    t.mock.timers.tick(60_000)
    await Promise.resolve()
    assert.equal(asyncReject.executed.length, 1)
  } finally {
    asyncReject.service.stop()
  }
})

test('双阶段预警：5 分钟提前通知 + 60 秒交互弹窗支持取消、延后 10 分钟与失败回退通知', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 5, 1, 14, 0, 0).getTime() })
  t.mock.method(console, 'error', () => {})

  // 1. 弹窗选择 cancel：立即取消计划并清除原执行定时器
  const cancelNotes: Array<{ title: string; message: string }> = []
  const cancelExecuted: string[] = []
  let cancelPrompts = 0
  const cancelSvc = new PowerScheduleService(
    { execute: async (action) => { cancelExecuted.push(action) } },
    'win32',
    (n) => { cancelNotes.push(n) },
    async () => { cancelPrompts += 1; return 'cancel' }
  )
  try {
    cancelSvc.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 600 }, caller)
    t.mock.timers.tick(299_000)
    assert.equal(cancelNotes.length, 0)
    t.mock.timers.tick(1_000)
    assert.equal(cancelNotes.length, 1, '剩余 5 分钟发提前预警通知')
    assert.match(cancelNotes[0]!.message, /5 分钟|5 minutes/i)
    t.mock.timers.tick(240_000)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(cancelPrompts, 1, '剩余 60 秒弹出交互对话框')
    assert.equal(cancelSvc.execute({ op: 'status' }, caller).active, false, '选择取消后计划应立即清除')
    t.mock.timers.tick(120_000)
    assert.equal(cancelExecuted.length, 0, '原执行点不再触发')
  } finally {
    cancelSvc.stop()
  }

  // 2. 弹窗选择 postpone：计划延后 10 分钟（原剩余 60s + 600s = 660s）
  const postNotes: Array<{ title: string; message: string }> = []
  const postExecuted: string[] = []
  let nextChoice: 'postpone' | 'proceed' = 'postpone'
  const postSvc = new PowerScheduleService(
    { execute: async (action) => { postExecuted.push(action) } },
    'win32',
    (n) => { postNotes.push(n) },
    async () => nextChoice
  )
  try {
    postSvc.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 180 }, caller)
    t.mock.timers.tick(120_000)
    await Promise.resolve()
    await Promise.resolve()
    const status = postSvc.execute({ op: 'status' }, caller)
    assert.equal(status.active, true)
    assert.equal(status.task?.delaySeconds, 660)
    assert.equal(postExecuted.length, 0)
    nextChoice = 'proceed'
    t.mock.timers.tick(660_000)
    await Promise.resolve()
    assert.equal(postExecuted.length, 1, '延后到期后正常执行')
  } finally {
    postSvc.stop()
  }

  // 3. 弹窗抛错：回退普通系统通知，不阻断原计划
  const fallbackNotes: Array<{ title: string; message: string }> = []
  const fallbackExecuted: string[] = []
  const fallbackSvc = new PowerScheduleService(
    { execute: async (action) => { fallbackExecuted.push(action) } },
    'win32',
    (n) => { fallbackNotes.push(n) },
    async () => { throw new Error('dialog unavailable') }
  )
  try {
    fallbackSvc.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 120 }, caller)
    t.mock.timers.tick(60_000)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(fallbackNotes.length, 1)
    assert.equal(fallbackSvc.execute({ op: 'status' }, caller).active, true)
    t.mock.timers.tick(60_000)
    await Promise.resolve()
    assert.equal(fallbackExecuted.length, 1)
  } finally {
    fallbackSvc.stop()
  }
})

test('60 秒倒计时弹窗辅助函数：秒数计算、HTML 渲染与安全动作解析、外部取消触发 AbortSignal', async (t) => {
  const now = 10_000_000
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })

  assert.equal(formatPowerScheduleCountdownSeconds(now + 60_000, now), 60)
  assert.equal(formatPowerScheduleCountdownSeconds(now + 59_100, now), 60)
  assert.equal(formatPowerScheduleCountdownSeconds(now + 59_000, now), 59)
  assert.equal(formatPowerScheduleCountdownSeconds(now + 100, now), 1)
  assert.equal(formatPowerScheduleCountdownSeconds(now - 500, now), 0)

  assert.equal(parsePowerScheduleWarningActionUrl('ztools-power-warning://action/proceed'), 'proceed')
  assert.equal(parsePowerScheduleWarningActionUrl('ztools-power-warning://action/postpone'), 'postpone')
  assert.equal(parsePowerScheduleWarningActionUrl('ztools-power-warning://action/cancel'), 'cancel')
  assert.equal(parsePowerScheduleWarningActionUrl('ztools-power-warning://action/evil'), null)
  assert.equal(parsePowerScheduleWarningActionUrl('https://example.com'), null)

  const html = buildPowerScheduleWarningHtml({
    title: '即将执行定时关机',
    actionLabel: '关机',
    formattedTime: '16:45',
    bodyTemplate: '电脑将在 {seconds} 后执行{action}，请尽快保存未保存的工作。',
    btnProceed: '继续执行',
    btnPostpone: '延后 10 分钟',
    btnCancel: '取消计划',
    executeAtMs: now + 60_000,
    totalSeconds: 60,
    locale: 'zh-CN'
  })
  assert.match(html, /class="countdown-pill"[^>]*>60s<\/span>/)
  assert.doesNotMatch(html, /16:45/, '不应再重复显示括号时刻')
  assert.equal((html.match(/id="countdownPill"/g) ?? []).length, 1, '弹窗内只保留一处倒计时胶囊')
  assert.match(html, /tabular-nums/)

  // 外部取消计划时，正在打开的弹窗必须收到 AbortSignal，且不会触发失败回退通知
  let observedSignal: AbortSignal | undefined
  const abortNotes: Array<{ title: string; message: string }> = []
  const abortSvc = new PowerScheduleService(
    { execute: async () => {} },
    'win32',
    (n) => { abortNotes.push(n) },
    ({ signal }) => new Promise(() => { observedSignal = signal })
  )
  try {
    abortSvc.execute({ op: 'schedule', action: 'shutdown', delaySeconds: 120 }, caller)
    t.mock.timers.tick(60_000)
    assert.ok(observedSignal, '应向 warningPrompter 传入 AbortSignal')
    assert.equal(observedSignal?.aborted, false)
    abortSvc.execute({ op: 'cancel' }, caller)
    assert.equal(observedSignal?.aborted, true, '外部取消计划应中止仍在展示的倒计时弹窗')
    assert.equal(abortNotes.length, 0)
  } finally {
    abortSvc.stop()
  }
})
