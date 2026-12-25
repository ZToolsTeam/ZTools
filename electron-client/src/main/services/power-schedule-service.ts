import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type { PowerScheduleTimeMode, ScheduledPowerAction, SystemPowerScheduleParams } from '../../contracts/method-params.js'
import { t } from '../i18n/index.js'
import type { SystemPowerAdapter } from './system-service.js'

const MAX_DELAY_SECONDS = 86_400
/** 分段定时上限（60 秒）：避免系统短暂休眠唤醒后长定时器产生大幅漂移 */
const MAX_TIMER_SLICE_MS = 60_000
/** 关机/重启到点前的提前通知（5 分钟） */
const EARLY_WARNING_LEAD_MS = 5 * 60_000
/** 只有延时大于 6 分钟的关机/重启计划才发 5 分钟提前通知 */
const EARLY_WARNING_MIN_DELAY_SECONDS = 6 * 60
/** 关机/重启到点前的最终预警 / 交互确认弹窗提前量（60 秒） */
const WARNING_LEAD_MS = 60_000
/** 只有延时大于该值的关机/重启计划才发预警（太短的计划用户刚设定，不需要再提醒） */
const WARNING_MIN_DELAY_SECONDS = 90
/** 临近执行弹窗中选择「延后」时增加的时长（10 分钟） */
const POSTPONE_SECONDS = 10 * 60
const ALLOWED_ACTIONS = new Set<ScheduledPowerAction>(['shutdown', 'restart', 'lock', 'sleep', 'hibernate'])

export interface PowerScheduleTask {
  readonly id: number
  readonly action: ScheduledPowerAction
  readonly force: boolean
  readonly delaySeconds: number
  readonly scheduledAtMs: number
  readonly executeAtMs: number
  readonly remainingMs: number
  readonly timeMode: PowerScheduleTimeMode
  readonly backend: 'host-timer'
}

export interface PowerScheduleFailure {
  readonly action: ScheduledPowerAction
  readonly message: string
  readonly occurredAtMs: number
}

export interface PowerScheduleStatus {
  readonly success: true
  readonly active: boolean
  readonly task: PowerScheduleTask | null
  readonly canceled?: boolean
  readonly lastError: PowerScheduleFailure | null
}

/** 调度服务发出的系统通知内容 */
export interface PowerScheduleNotification {
  readonly title: string
  readonly message: string
}

/** 系统通知发送器（由宿主注入）；失败只记录日志，不影响调度 */
export type PowerScheduleNotifier = (notification: PowerScheduleNotification) => Promise<void> | void

export type PowerScheduleWarningChoice = 'proceed' | 'cancel' | 'postpone'

/** 临近执行前的交互式确认弹窗请求 */
export interface PowerScheduleWarningPrompt {
  readonly action: ScheduledPowerAction
  readonly executeAtMs: number
  readonly formattedTime: string
  readonly signal?: AbortSignal
}

/** 交互式弹窗回调（由宿主注入）；异常时自动回退到普通系统通知 */
export type PowerScheduleWarningPrompter = (
  prompt: PowerScheduleWarningPrompt
) => Promise<PowerScheduleWarningChoice>

interface ActiveSchedule {
  readonly id: number
  readonly ownerPluginId: string | null
  readonly action: ScheduledPowerAction
  readonly force: boolean
  readonly delaySeconds: number
  readonly scheduledAtMs: number
  readonly executeAtMs: number
  readonly timeMode: PowerScheduleTimeMode
  timer?: ReturnType<typeof setTimeout>
  earlyWarningTimer?: ReturnType<typeof setTimeout> | undefined
  warningTimer?: ReturnType<typeof setTimeout> | undefined
  warningAbort?: AbortController | undefined
  earlyWarned: boolean
  warned: boolean
}

/** 把目标时刻格式化为本地 HH:mm（通知正文使用） */
function formatClock(ms: number): string {
  const date = new Date(ms)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/**
 * 主进程定时电源调度服务：
 * - 独立于插件视图生命周期，按 Esc 退出插件页面或隐藏窗口后依然在后台计时；
 * - 统一覆盖关机、重启、锁屏、睡眠、休眠五类动作，全局单计划互斥（新计划自动替换旧计划）；
 * - 采用 60 秒分段墙钟校准，降低系统休眠唤醒导致的倒计时漂移；
 * - 关机/重启到点前 60 秒发系统预警通知，执行失败也发通知；计划取消或替换时预警同步清理；
 * - 插件卸载/停用或应用退出时自动清理未到期定时器，杜绝幽灵关机。
 */
export class PowerScheduleService {
  #active: ActiveSchedule | null = null
  #lastError: PowerScheduleFailure | null = null
  #sequence = 0

  constructor(
    private readonly power: SystemPowerAdapter,
    private readonly runtimePlatform: NodeJS.Platform = process.platform,
    private readonly notifier?: PowerScheduleNotifier,
    private readonly warningPrompter?: PowerScheduleWarningPrompter
  ) {}

  #resolvePluginId(caller: CallerIdentity): string | null {
    if (caller.stalePluginSession) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Plugin session has expired; please reopen the plugin')
    }
    const raw = caller.attributedPlugin?.pluginId ?? caller.pluginId ?? null
    return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : null
  }

  #clearActive(): boolean {
    if (!this.#active) return false
    if (this.#active.timer !== undefined) {
      clearTimeout(this.#active.timer)
    }
    if (this.#active.earlyWarningTimer !== undefined) {
      clearTimeout(this.#active.earlyWarningTimer)
    }
    if (this.#active.warningTimer !== undefined) {
      clearTimeout(this.#active.warningTimer)
    }
    if (this.#active.warningAbort !== undefined) {
      this.#active.warningAbort.abort()
      this.#active.warningAbort = undefined
    }
    this.#active = null
    return true
  }

  /** 发送系统通知：同步抛错与异步拒绝都只记录日志，绝不影响调度 */
  #notify(notification: PowerScheduleNotification): void {
    const notifier = this.notifier
    if (!notifier) return
    try {
      void Promise.resolve(notifier(notification)).catch((error: unknown) => {
        console.error('[power-schedule] 发送系统通知失败:', error)
      })
    } catch (error) {
      console.error('[power-schedule] 发送系统通知失败:', error)
    }
  }

  #armTimer(entry: ActiveSchedule): void {
    const remaining = entry.executeAtMs - Date.now()
    if (remaining <= 0) {
      this.#trigger(entry)
      return
    }
    const slice = Math.min(remaining, MAX_TIMER_SLICE_MS)
    entry.timer = setTimeout(() => {
      if (this.#active !== entry) return
      this.#armTimer(entry)
    }, slice)
    entry.timer.unref()
  }

  /** 5 分钟提前预警（非打扰系统通知）；若距离最终预警已不足 1 分钟则跳过以免连发 */
  #armEarlyWarning(entry: ActiveSchedule): void {
    if (entry.earlyWarned || this.#active !== entry) return
    const now = Date.now()
    const remaining = entry.executeAtMs - EARLY_WARNING_LEAD_MS - now
    if (remaining <= 0) {
      entry.earlyWarned = true
      entry.earlyWarningTimer = undefined
      if (now >= entry.executeAtMs - WARNING_LEAD_MS) return
      const actionLabel = t(`powerSchedule.action.${entry.action}`)
      this.#notify({
        title: t(entry.action === 'restart' ? 'powerSchedule.notify.warningTitleRestart' : 'powerSchedule.notify.warningTitleShutdown'),
        message: t('powerSchedule.notify.earlyWarningBody', { time: formatClock(entry.executeAtMs), action: actionLabel })
      })
      return
    }
    entry.earlyWarningTimer = setTimeout(() => {
      if (this.#active !== entry) return
      this.#armEarlyWarning(entry)
    }, Math.min(remaining, MAX_TIMER_SLICE_MS))
    entry.earlyWarningTimer.unref()
  }

  /** 最终预警定时器（60 秒）：优先弹可取消/可延后的交互弹窗，未注入或失败时回退为系统通知 */
  #armWarning(entry: ActiveSchedule): void {
    if (entry.warned || this.#active !== entry) return
    const now = Date.now()
    const remaining = entry.executeAtMs - WARNING_LEAD_MS - now
    if (remaining <= 0) {
      entry.warned = true
      entry.warningTimer = undefined
      // 系统休眠唤醒后已越过执行时刻：不再补发预警，由执行定时器处理
      if (now >= entry.executeAtMs) return
      const formattedTime = formatClock(entry.executeAtMs)
      const actionLabel = t(`powerSchedule.action.${entry.action}`)
      if (this.warningPrompter) {
        const warningAbort = new AbortController()
        entry.warningAbort = warningAbort
        void Promise.resolve(
          this.warningPrompter({
            action: entry.action,
            executeAtMs: entry.executeAtMs,
            formattedTime,
            signal: warningAbort.signal
          })
        )
          .then((choice) => {
            if (warningAbort.signal.aborted || this.#active !== entry) return
            if (choice === 'cancel') {
              this.#clearActive()
              this.#notify({
                title: t(entry.action === 'restart' ? 'powerSchedule.notify.warningTitleRestart' : 'powerSchedule.notify.warningTitleShutdown'),
                message: t('powerSchedule.notify.canceledBody', { action: actionLabel })
              })
            } else if (choice === 'postpone') {
              const currentNow = Date.now()
              const remainingSec = Math.max(0, Math.ceil((entry.executeAtMs - currentNow) / 1000))
              const nextDelaySeconds = Math.min(MAX_DELAY_SECONDS, Math.max(POSTPONE_SECONDS, remainingSec + POSTPONE_SECONDS))
              this.#clearActive()
              const postponed: ActiveSchedule = {
                id: ++this.#sequence,
                ownerPluginId: entry.ownerPluginId,
                action: entry.action,
                force: entry.force,
                delaySeconds: nextDelaySeconds,
                scheduledAtMs: currentNow,
                executeAtMs: currentNow + nextDelaySeconds * 1000,
                timeMode: entry.timeMode,
                earlyWarned: false,
                warned: false
              }
              this.#active = postponed
              this.#armTimer(postponed)
              if (nextDelaySeconds > EARLY_WARNING_MIN_DELAY_SECONDS) {
                this.#armEarlyWarning(postponed)
              }
              if (nextDelaySeconds > WARNING_MIN_DELAY_SECONDS) {
                this.#armWarning(postponed)
              }
              this.#notify({
                title: t(entry.action === 'restart' ? 'powerSchedule.notify.warningTitleRestart' : 'powerSchedule.notify.warningTitleShutdown'),
                message: t('powerSchedule.notify.postponedBody', { action: actionLabel, time: formatClock(postponed.executeAtMs) })
              })
            }
          })
          .catch((error: unknown) => {
            if (warningAbort.signal.aborted || this.#active !== entry) return
            console.error('[power-schedule] 最终预警弹窗失败，回退系统通知:', error)
            this.#notify({
              title: t(entry.action === 'restart' ? 'powerSchedule.notify.warningTitleRestart' : 'powerSchedule.notify.warningTitleShutdown'),
              message: t('powerSchedule.notify.warningBody', { time: formattedTime, action: actionLabel })
            })
          })
        return
      }
      this.#notify({
        title: t(entry.action === 'restart' ? 'powerSchedule.notify.warningTitleRestart' : 'powerSchedule.notify.warningTitleShutdown'),
        message: t('powerSchedule.notify.warningBody', { time: formattedTime, action: actionLabel })
      })
      return
    }
    entry.warningTimer = setTimeout(() => {
      if (this.#active !== entry) return
      this.#armWarning(entry)
    }, Math.min(remaining, MAX_TIMER_SLICE_MS))
    entry.warningTimer.unref()
  }

  #trigger(entry: ActiveSchedule): void {
    if (this.#active !== entry) return
    this.#clearActive()
    const options = entry.action === 'shutdown' || entry.action === 'restart'
      ? { force: entry.force, timeout: 0 }
      : {}
    void this.power.execute(entry.action, options).catch((error: unknown) => {
      const message = error instanceof Error && error.message ? error.message : String(error)
      this.#lastError = {
        action: entry.action,
        message,
        occurredAtMs: Date.now()
      }
      console.error(`[power-schedule] 执行定时电源动作 ${entry.action} 失败:`, error)
      this.#notify({
        title: t('powerSchedule.notify.failedTitle'),
        message: t('powerSchedule.notify.failedBody', { action: t(`powerSchedule.action.${entry.action}`), reason: message })
      })
    })
  }

  #snapshot(canceled?: boolean): PowerScheduleStatus {
    const current = this.#active
    if (!current) {
      return {
        success: true,
        active: false,
        task: null,
        ...(canceled !== undefined ? { canceled } : {}),
        lastError: this.#lastError
      }
    }
    const remainingMs = Math.max(0, current.executeAtMs - Date.now())
    return {
      success: true,
      active: true,
      task: {
        id: current.id,
        action: current.action,
        force: current.force,
        delaySeconds: current.delaySeconds,
        scheduledAtMs: current.scheduledAtMs,
        executeAtMs: current.executeAtMs,
        remainingMs,
        timeMode: current.timeMode,
        backend: 'host-timer'
      },
      ...(canceled !== undefined ? { canceled } : {}),
      lastError: this.#lastError
    }
  }

  execute(params: SystemPowerScheduleParams, caller: CallerIdentity): PowerScheduleStatus {
    const pluginId = this.#resolvePluginId(caller)

    if (params.op === 'status' || params.op === 'cancel') {
      if (params.timeMode !== undefined) {
        throw new ZToolsError(errorCodes.invalidRequest, 'status and cancel operations do not accept schedule fields')
      }
      if (params.op === 'status') return this.#snapshot()
      const hadTask = this.#clearActive()
      return this.#snapshot(hadTask)
    }

    if (params.op !== 'schedule') {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid power schedule operation')
    }

    if (this.runtimePlatform !== 'win32' && this.runtimePlatform !== 'darwin') {
      throw new ZToolsError(errorCodes.notSupported, 'Scheduled power actions are not supported on this platform')
    }

    const action = params.action
    if (!action || !ALLOWED_ACTIONS.has(action)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid scheduled power action')
    }

    const delaySeconds = params.delaySeconds
    if (typeof delaySeconds !== 'number' || !Number.isInteger(delaySeconds) || delaySeconds < 1 || delaySeconds > MAX_DELAY_SECONDS) {
      throw new ZToolsError(errorCodes.invalidRequest, 'delaySeconds must be an integer between 1 and 86400')
    }

    const timeMode = params.timeMode ?? 'countdown'
    if (timeMode !== 'countdown' && timeMode !== 'clock') {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid power schedule timeMode')
    }

    const force = params.force === true && (action === 'shutdown' || action === 'restart')

    // 全局单计划互斥：先清理旧计划（含预警定时器）再建立新计划，并清空前次遗留错误
    this.#clearActive()
    this.#lastError = null

    const now = Date.now()
    const next: ActiveSchedule = {
      id: ++this.#sequence,
      ownerPluginId: pluginId,
      action,
      force,
      delaySeconds,
      scheduledAtMs: now,
      executeAtMs: now + delaySeconds * 1000,
      timeMode,
      earlyWarned: false,
      warned: false
    }
    this.#active = next
    this.#armTimer(next)
    if (action === 'shutdown' || action === 'restart') {
      if (delaySeconds > EARLY_WARNING_MIN_DELAY_SECONDS) {
        this.#armEarlyWarning(next)
      }
      if (delaySeconds > WARNING_MIN_DELAY_SECONDS) {
        this.#armWarning(next)
      }
    }
    return this.#snapshot()
  }

  /** 插件卸载、停用或下架时清理该插件创建的定时电源计划，避免后台幽灵执行 */
  releasePlugin(pluginId: string): void {
    const target = pluginId.trim().toLowerCase()
    if (!target || !this.#active) return
    if (this.#active.ownerPluginId === target) {
      this.#clearActive()
    }
  }

  stop(): void {
    this.#clearActive()
  }
}
