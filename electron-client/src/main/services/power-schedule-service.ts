import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type { ScheduledPowerAction, SystemPowerScheduleParams } from '../../contracts/method-params.js'
import type { SystemPowerAdapter } from './system-service.js'

const MAX_DELAY_SECONDS = 86_400
/** 分段定时上限（60 秒）：避免系统短暂休眠唤醒后长定时器产生大幅漂移 */
const MAX_TIMER_SLICE_MS = 60_000
const ALLOWED_ACTIONS = new Set<ScheduledPowerAction>(['shutdown', 'restart', 'lock', 'sleep', 'hibernate'])

export interface PowerScheduleTask {
  readonly id: number
  readonly action: ScheduledPowerAction
  readonly force: boolean
  readonly delaySeconds: number
  readonly scheduledAtMs: number
  readonly executeAtMs: number
  readonly remainingMs: number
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

interface ActiveSchedule {
  readonly id: number
  readonly ownerPluginId: string | null
  readonly action: ScheduledPowerAction
  readonly force: boolean
  readonly delaySeconds: number
  readonly scheduledAtMs: number
  readonly executeAtMs: number
  timer?: ReturnType<typeof setTimeout>
}

/**
 * 主进程定时电源调度服务：
 * - 独立于插件视图生命周期，按 Esc 退出插件页面或隐藏窗口后依然在后台计时；
 * - 统一覆盖关机、重启、锁屏、睡眠、休眠五类动作，全局单计划互斥（新计划自动替换旧计划）；
 * - 采用 60 秒分段墙钟校准，降低系统休眠唤醒导致的倒计时漂移；
 * - 插件卸载/停用或应用退出时自动清理未到期定时器，杜绝幽灵关机。
 */
export class PowerScheduleService {
  #active: ActiveSchedule | null = null
  #lastError: PowerScheduleFailure | null = null
  #sequence = 0

  constructor(
    private readonly power: SystemPowerAdapter,
    private readonly runtimePlatform: NodeJS.Platform = process.platform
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
    this.#active = null
    return true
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
        backend: 'host-timer'
      },
      ...(canceled !== undefined ? { canceled } : {}),
      lastError: this.#lastError
    }
  }

  execute(params: SystemPowerScheduleParams, caller: CallerIdentity): PowerScheduleStatus {
    const pluginId = this.#resolvePluginId(caller)

    if (params.op === 'status') {
      return this.#snapshot()
    }

    if (params.op === 'cancel') {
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

    const force = params.force === true && (action === 'shutdown' || action === 'restart')

    // 全局单计划互斥：先清理旧计划再建立新计划，并清空前次遗留错误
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
      executeAtMs: now + delaySeconds * 1000
    }
    this.#active = next
    this.#armTimer(next)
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
