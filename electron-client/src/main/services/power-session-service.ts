import type { CallerIdentity } from '../../contracts/capabilities.js'
import type { PowerSessionScope, SystemPowerSessionParams } from '../../contracts/method-params.js'

export interface PowerSessionAdapter {
  startPreventSleep(mode?: 'display' | 'system'): number
  stopPreventSleep(id: number): void
}

interface PowerSession {
  windowId: number
  blockerId: number
  mode: 'display' | 'system'
  durationMinutes: number
  startedAtMs: number
  expiresAtMs: number | null
  sessionId: number
  /** 开启该会话的插件（小写）；宿主内部或无插件身份的调用为 null */
  startedByPluginId: string | null
  timer?: ReturnType<typeof setTimeout>
}

/** 全局共享防止熄屏会话的归属键：所有调用方（caffeine、系统快捷操作等）共用同一个会话 */
export const GLOBAL_POWER_SESSION_OWNER = JSON.stringify(['global', 'keep-awake'])

function readPluginId(caller: CallerIdentity): string | null {
  const raw = caller.attributedPlugin?.pluginId ?? caller.pluginId ?? null
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : null
}

/** 主进程持有定时器与电源断言；退出插件页面不影响任务，开启它的窗口销毁、插件卸载停用和应用退出会释放。 */
export class PowerSessionService {
  readonly #sessions = new Map<string, PowerSession>()
  #sequence = 0

  constructor(private readonly adapter: PowerSessionAdapter) {}

  /**
   * 插件的防休眠按插件归属，不按窗口：在主窗口开启后，从悬浮条或独立窗口打开同一插件能看到并关闭它。
   * 没有插件身份的调用仍按窗口区分；scope 为 global 时所有调用方共用同一个全局会话。
   */
  #owner(caller: CallerIdentity, scope: PowerSessionScope): string {
    if (caller.stalePluginSession) throw new Error('Plugin session has expired; please reopen the plugin')
    if (scope === 'global') return GLOBAL_POWER_SESSION_OWNER
    const pluginId = readPluginId(caller)
    return pluginId ? JSON.stringify(['plugin', pluginId]) : JSON.stringify(['window', caller.webContentsId])
  }

  #release(owner: string): void {
    const session = this.#sessions.get(owner)
    if (!session) return
    this.adapter.stopPreventSleep(session.blockerId)
    clearTimeout(session.timer)
    this.#sessions.delete(owner)
  }

  #schedule(owner: string, session: PowerSession, delay: number): void {
    session.timer = setTimeout(() => {
      if (this.#sessions.get(owner) !== session) return
      this.#releaseSafely(owner, session)
    }, delay)
    session.timer.unref()
  }

  #releaseSafely(owner: string, session: PowerSession): void {
    try { this.#release(owner) }
    catch (error) {
      // 清理一项失败不能中断其他资源的释放；保留句柄重试，不能遗失原生断言。
      console.error('释放防休眠会话失败，将重试', error)
      clearTimeout(session.timer)
      this.#schedule(owner, session, 1000)
    }
  }

  execute(params: SystemPowerSessionParams, caller: CallerIdentity) {
    const scope: PowerSessionScope = params.scope ?? 'plugin'
    if (scope !== 'plugin' && scope !== 'global') throw new Error('Invalid power session scope')
    const owner = this.#owner(caller, scope)
    let session = this.#sessions.get(owner)
    if (session?.expiresAtMs !== null && session?.expiresAtMs !== undefined && session.expiresAtMs <= Date.now()) {
      this.#release(owner)
      session = undefined
    }
    const action = params.action === 'toggle' ? (session ? 'stop' : 'start') : params.action
    if (action === 'stop') this.#release(owner)
    else if (action === 'start') {
      const durationMinutes = params.durationMinutes ?? 0
      const mode = params.mode ?? 'display'
      if (!Number.isInteger(durationMinutes) || durationMinutes < 0 || durationMinutes > 10080) throw new Error('Power save duration must be an integer between 0 and 10080 minutes')
      if (mode !== 'display' && mode !== 'system') throw new Error('Invalid power save mode')
      // 先结束旧会话，再建立新断言；失败时没有失去归属的第二个断言。
      this.#release(owner)
      const blockerId = this.adapter.startPreventSleep(mode)
      if (!Number.isInteger(blockerId) || blockerId < 0) throw new Error('Unable to create system power save blocker')
      const now = Date.now()
      const next: PowerSession = {
        windowId: caller.webContentsId, blockerId, mode, durationMinutes,
        startedAtMs: now, expiresAtMs: durationMinutes ? now + durationMinutes * 60000 : null,
        sessionId: ++this.#sequence,
        startedByPluginId: readPluginId(caller)
      }
      this.#sessions.set(owner, next)
      if (next.expiresAtMs !== null) this.#schedule(owner, next, next.expiresAtMs - now)
    } else if (action !== 'status') throw new Error('Invalid power save action')

    const current = this.#sessions.get(owner)
    return {
      success: true as const,
      active: Boolean(current), mode: current?.mode ?? 'display', durationMinutes: current?.durationMinutes ?? 0,
      startedAtMs: current?.startedAtMs ?? null, expiresAtMs: current?.expiresAtMs ?? null,
      remainingMs: current?.expiresAtMs === null || !current ? null : Math.max(0, current.expiresAtMs - Date.now()),
      sessionId: current?.sessionId ?? 0,
      scope
    }
  }

  /**
   * 插件卸载、停用或下架后不再有界面可以关闭它的防休眠，必须一并释放（不论在哪个窗口建立）。
   * 全局共享会话只有在由该插件开启时才释放，避免卸载一个插件误关其他调用方正在使用的常亮。
   */
  releasePlugin(pluginId: string): void {
    const target = pluginId.trim().toLowerCase()
    if (!target) return
    const owner = JSON.stringify(['plugin', target])
    const session = this.#sessions.get(owner)
    if (session) this.#releaseSafely(owner, session)
    const global = this.#sessions.get(GLOBAL_POWER_SESSION_OWNER)
    if (global?.startedByPluginId === target) this.#releaseSafely(GLOBAL_POWER_SESSION_OWNER, global)
  }

  /** 窗口销毁时释放从这个窗口开启的防休眠（独立窗口关闭后不能留下无人可见的断言），全局会话规则相同 */
  releaseWindow(windowId: number): void {
    for (const [owner, session] of this.#sessions) {
      if (session.windowId !== windowId) continue
      this.#releaseSafely(owner, session)
    }
  }

  stop(): void {
    for (const [owner, session] of this.#sessions) this.#releaseSafely(owner, session)
  }
}
