/**
 * 悬浮条栏 1（自定义程序 / 文件 / 文件夹）全局直达快捷键工具函数
 *
 * 契约对齐：
 * - 触发器 ID：`custom_pin:<16hex>`（严格满足 `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`，绝不拼裸中文/空格/反斜杠）
 * - 触发器动作：`action: { mode: 'builtin', target: 'open_pinned_custom', params: { pinKey, label } }`
 * - 设置页深链 query：`openCustomQuickLaunchHotkey=true&pinKey=<pinKey>`
 */

export const CUSTOM_QUICK_LAUNCH_HOTKEY_QUERY_KEY = 'openCustomQuickLaunchHotkey'
export const CUSTOM_PIN_TRIGGER_PREFIX = 'custom_pin:'
export const CUSTOM_PIN_BUILTIN_TARGET = 'open_pinned_custom'

const SAFE_TRIGGER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const ALLOWED_PIN_KEY_PREFIXES = ['file:', 'system-tool:']

function encodeUtf8Bytes(input) {
  const text = String(input ?? '')
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text)
  }
  const bytes = []
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    bytes.push((code >> 8) & 0xff, code & 0xff)
  }
  return bytes
}

function fnv1a32Hex(bytes, seed) {
  let hash = seed >>> 0
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 为任意 pinKey 生成稳定、确定性、纯 ASCII 合法触发器 ID（custom_pin:<16位十六进制>）
 */
export function buildCustomPinTriggerId(pinKey) {
  const normalized = String(pinKey || '').trim()
  if (!normalized) return ''
  const bytesA = encodeUtf8Bytes(`ztools:custom_pin:v1:${normalized}`)
  const bytesB = encodeUtf8Bytes(`ztools:custom_pin:salt:${normalized}`)
  const hexA = fnv1a32Hex(bytesA, 0x811c9dc5)
  const hexB = fnv1a32Hex(bytesB, 0x9e3779b9)
  return `${CUSTOM_PIN_TRIGGER_PREFIX}${hexA}${hexB}`
}

/**
 * 校验 pinKey 是否为合法的栏 1 自定义快捷项键（仅允许 file: 或 system-tool: 前缀，无空字节）
 */
export function isValidCustomPinKey(pinKey) {
  if (typeof pinKey !== 'string') return false
  const trimmed = pinKey.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  return ALLOWED_PIN_KEY_PREFIXES.some((prefix) => trimmed.startsWith(prefix) && trimmed.length > prefix.length)
}

/**
 * 从触发器中提取关联的 pinKey
 */
export function getCustomQuickLaunchPinKey(trigger) {
  const raw = trigger?.action?.params?.pinKey ?? trigger?.actionParams?.pinKey ?? ''
  return typeof raw === 'string' ? raw.trim() : ''
}

/**
 * 从触发器中提取冗余保存的展示标签（供目标移除后孤儿记录展示）
 */
export function getCustomQuickLaunchLabel(trigger) {
  const raw = trigger?.action?.params?.label ?? trigger?.actionParams?.label ?? ''
  return typeof raw === 'string' ? raw.trim() : ''
}

/**
 * 判断一条触发器记录是否为栏 1 自定义快捷启动全局快捷键
 */
export function isCustomQuickLaunchTrigger(trigger) {
  if (!trigger || typeof trigger !== 'object') return false
  if (trigger.type !== 'hotkey') return false
  const mode = trigger.action?.mode || trigger.actionMode || ''
  const target = trigger.action?.target || trigger.actionTarget || ''
  return mode === 'builtin' && target === CUSTOM_PIN_BUILTIN_TARGET
}

/**
 * 将触发器数组按 action.params.pinKey 聚合为映射表：
 * 同 pinKey 存在多条历史触发器时，优先保留 effectiveEnabled 项为主记录，并收集全部 triggerIds 供更新/清空时一并清扫。
 */
export function buildCustomQuickLaunchHotkeyMap(triggers) {
  const map = {}
  if (!Array.isArray(triggers)) return map

  for (const trigger of triggers) {
    if (!isCustomQuickLaunchTrigger(trigger)) continue
    const pinKey = getCustomQuickLaunchPinKey(trigger)
    if (!pinKey) continue

    const enabled = trigger.enabled !== false
    const effectiveEnabled = enabled && trigger.effectiveEnabled !== false
    const label = getCustomQuickLaunchLabel(trigger)
    const previous = map[pinKey]
    const previousIds = previous?.triggerIds || []
    const triggerId = typeof trigger.id === 'string' ? trigger.id.trim() : ''
    const nextTriggerIds = triggerId && !previousIds.includes(triggerId)
      ? [...previousIds, triggerId]
      : previousIds

    const keepPreviousPrimary = Boolean(previous && previous.effectiveEnabled && !effectiveEnabled)
    map[pinKey] = keepPreviousPrimary
      ? {
          ...previous,
          label: previous.label || label,
          triggerIds: nextTriggerIds
        }
      : {
          triggerId: triggerId || buildCustomPinTriggerId(pinKey),
          triggerIds: nextTriggerIds,
          key: typeof trigger.config?.key === 'string' ? trigger.config.key.trim() : '',
          enabled,
          effectiveEnabled,
          pinKey,
          label: label || previous?.label || ''
        }
  }

  return map
}

/**
 * 构建标准 window.ztools.trigger.register 载荷
 */
export function buildCustomQuickLaunchRegistration({
  triggerId = '',
  pinKey,
  label = '',
  key,
  enabled = true
} = {}) {
  const normalizedPinKey = typeof pinKey === 'string' ? pinKey.trim() : ''
  if (!isValidCustomPinKey(normalizedPinKey)) {
    throw new Error('Invalid custom quick launch pinKey')
  }
  const normalizedKey = typeof key === 'string' ? key.trim() : ''
  if (!normalizedKey) {
    throw new Error('Hotkey key is required')
  }
  const candidateId = typeof triggerId === 'string' ? triggerId.trim() : ''
  const resolvedId = candidateId && SAFE_TRIGGER_ID_PATTERN.test(candidateId)
    ? candidateId
    : buildCustomPinTriggerId(normalizedPinKey)
  const normalizedLabel = typeof label === 'string' ? label.trim() : ''

  return {
    id: resolvedId,
    pluginId: 'system',
    type: 'hotkey',
    enabled: enabled !== false,
    config: { key: normalizedKey },
    action: {
      mode: 'builtin',
      target: CUSTOM_PIN_BUILTIN_TARGET,
      params: {
        pinKey: normalizedPinKey,
        ...(normalizedLabel ? { label: normalizedLabel } : {})
      }
    }
  }
}
