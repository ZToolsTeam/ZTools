/**
 * 无界面命令（no-view）的执行与结果反馈。
 * 悬浮条、主窗口搜索框和快捷键三个入口共用，避免各写一套防重复与提示规则。
 */

import { getHostMethods } from '@/declarative/hostMethods.js'
import { t } from '@/i18n'
import { executeDeclarativeNoViewCommand } from '@/utils/declarativePluginLoader'
import { resolveErrorMessage, resolveResponseMessage } from '@/utils/errorMessage'

/** 超过这个时间还没结束才显示「正在执行」，很快完成的命令不闪一下 */
export const RUNNING_HINT_DELAY_MS = 150
/** 超过这个时间还没结束就不再等：多半是命令卡住了，不能让「正在执行」一直挂着，也不能一直拦着不让重试 */
export const RUNNING_LIMIT_MS = 5 * 60_000
/** 与宿主 hud_show 的长度校验一致，超出会被整条拒绝 */
const HUD_MESSAGE_MAX_LENGTH = 1000
/** 失败原因比结果长，比宿主默认的 1.5 秒多停留一会儿 */
const HUD_ERROR_DURATION_MS = 3000

// 记在模块里而不是组件里：主窗口从插件页返回会重新创建搜索框，没结束的命令仍要拦住重复触发
const runningKeys = new Set()
const commandKey = (item) => `${item.pluginId}:${item.featureCode || ''}`

/** 这条无界面命令是否还没执行完 */
export function isNoViewCommandRunning(item) {
  return item?.mode === 'no-view' && runningKeys.has(commandKey(item))
}

/** 最近使用只是附带记录：不等它写完再执行，写失败也不影响命令 */
async function recordRecent(markRecent, pluginId) {
  try {
    await markRecent?.(pluginId)
  } catch (err) {
    console.warn('[noViewCommand] 记录最近使用失败:', err)
  }
}

/**
 * 执行一次无界面命令；同一条命令还没结束时不重复执行，返回 null。命令失败时原样抛出，超过时限没结束也按失败处理。
 *
 * @param {{ pluginId: string, featureCode?: string, name?: string, title?: string }} item
 * @param {object} [options]
 * @param {string} [options.query] - 当前搜索框里的文字
 * @param {(pluginId: string) => unknown} [options.markRecent]
 * @param {() => (() => void) | void} [options.onRunning] - 命令较慢时显示「正在执行」，返回收起提示的函数
 */
export async function executeNoViewCommandOnce(item, { query = '', markRecent, onRunning } = {}) {
  const key = commandKey(item)
  if (runningKeys.has(key)) return null
  runningKeys.add(key)
  void recordRecent(markRecent, item.pluginId)

  let hideRunning = null
  const hintTimer = setTimeout(() => {
    hideRunning = onRunning?.()
  }, RUNNING_HINT_DELAY_MS)
  let limitTimer = null
  const limit = new Promise((_, reject) => {
    limitTimer = setTimeout(() => {
      reject(new Error(t('launcher.commandStuck', {
        name: item.name || item.title || item.pluginId,
        minutes: RUNNING_LIMIT_MS / 60_000
      })))
    }, RUNNING_LIMIT_MS)
  })
  try {
    return await Promise.race([
      executeDeclarativeNoViewCommand(item.pluginId, { featureCode: item.featureCode || '', query }),
      limit
    ])
  } finally {
    clearTimeout(hintTimer)
    clearTimeout(limitTimer)
    hideRunning?.()
    runningKeys.delete(key)
  }
}

/** 用系统 HUD 报告结果；宿主没有 HUD 或显示失败时退回窗口内提示 */
async function reportToUser(type, message) {
  const text = message.slice(0, HUD_MESSAGE_MAX_LENGTH)
  const showHud = getHostMethods()?.hud_show
  if (showHud) {
    try {
      await showHud({ message: text, ...(type === 'error' ? { durationMs: HUD_ERROR_DURATION_MS } : {}) })
      return
    } catch (err) {
      console.warn('[noViewCommand] 系统 HUD 显示失败，改用窗口内提示:', err)
    }
  }
  window.__ztoolsToast?.(type, text)
}

/**
 * 执行快捷键触发的无界面命令。这时主窗口往往是隐藏的，结果要用系统 HUD 报告。
 * 不做防重复：「粘贴栈出栈」这类命令连按几次就是要连续执行几次。
 *
 * @param {object} event - 宿主的 declarative_noview_hotkey 事件
 * @param {object} [options]
 * @param {(pluginId: string) => unknown} [options.markRecent]
 * @param {(pluginId: string) => string} [options.resolveName] - 取插件的显示名称
 */
export async function runNoViewHotkey(event, { markRecent, resolveName } = {}) {
  const payload = event?.payload || event || {}
  const pluginId = typeof payload.pluginId === 'string' ? payload.pluginId.trim() : ''
  const featureCode = typeof payload.featureCode === 'string' ? payload.featureCode.trim() : ''
  if (!pluginId || !featureCode) return

  void recordRecent(markRecent, pluginId)
  const target = resolveName?.(pluginId) || pluginId
  const reportFailure = (source) =>
    reportToUser('error', t('app.noViewHotkeyFailed', { target, reason: resolveErrorMessage(source, 'common.unknownError') }))

  let res
  try {
    res = await executeDeclarativeNoViewCommand(pluginId, { featureCode })
  } catch (err) {
    console.error('[noViewCommand] 快捷键命令执行失败:', pluginId, featureCode, err)
    // 执行器会再包一层「执行极速命令 [名称] 失败」；HUD 只有一行，直接给出最里面的原因才看得全
    await reportFailure((err?.code === 'NO_VIEW_EXECUTION_ERROR' && err.cause) || err)
    return
  }
  if (res?.success === false) {
    await reportFailure(res)
  } else if (typeof res?.result === 'string' && res.result.trim()) {
    // 只报命令自己返回的文字：没返回的多半已经弹过 HUD，再报一次「已执行」会把它盖掉
    await reportToUser('success', resolveResponseMessage(res.result, 'launcher.commandExecuted', { name: target }))
  }
}
