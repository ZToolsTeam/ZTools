import { t } from '@/i18n'

/** 从触发器中识别插件启动快捷键目标。 */
export function getLaunchHotkeyTarget(trigger) {
  if (!trigger || trigger.type !== 'hotkey') return null

  const mode = trigger.action?.mode || trigger.actionMode || ''
  const target = trigger.action?.target || trigger.actionTarget || ''

  if (mode === 'window' && target) {
    return {
      id: String(target),
      kind: 'plugin',
      ownerId: String(trigger.pluginId || target)
    }
  }

  return null
}

export function buildLaunchHotkeyMap(triggers, shouldExclude = () => false) {
  const map = {}
  if (!Array.isArray(triggers)) return map

  for (const trigger of triggers) {
    if (shouldExclude(trigger)) continue
    const target = getLaunchHotkeyTarget(trigger)
    if (!target) continue
    const enabled = trigger.enabled !== false
    const effectiveEnabled = enabled && trigger.effectiveEnabled !== false
    const previous = map[target.id]
    const previousTriggerIds = previous?.triggerIds || []
    const nextTriggerIds = trigger.id && !previousTriggerIds.includes(trigger.id)
      ? [...previousTriggerIds, trigger.id]
      : previousTriggerIds
    // 同目标存在历史多条触发器时，保留生效中的那条作为主展示项，同时收集全部 triggerIds 供更新/清除时清扫
    const keepPreviousPrimary = Boolean(
      previous && previous.effectiveEnabled && !effectiveEnabled
    )
    map[target.id] = keepPreviousPrimary
      ? {
          ...previous,
          triggerIds: nextTriggerIds
        }
      : {
          triggerId: trigger.id,
          triggerIds: nextTriggerIds,
          key: trigger.config?.key || '',
          kind: target.kind,
          ownerId: target.ownerId,
          enabled,
          effectiveEnabled
        }
  }
  return map
}

export function buildLaunchHotkeyRegistration(target, hotkey, existingTriggerId = '') {
  const targetId = typeof target?.id === 'string' ? target.id.trim() : ''
  if (!target || target.kind !== 'plugin' || !targetId) {
    throw new Error(t('hotkey.launchModal.pluginOnly'))
  }

  const normalizedId = typeof existingTriggerId === 'string' ? existingTriggerId.trim() : ''
  return {
    ...(normalizedId ? { id: normalizedId } : {}),
    pluginId: targetId,
    type: 'hotkey',
    enabled: true,
    config: { key: hotkey },
    actionMode: 'window',
    actionTarget: targetId,
    actionParams: {}
  }
}
