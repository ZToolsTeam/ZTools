<script setup>
/**
 * 自定义程序 / 文件 / 文件夹全局快捷键管理弹窗
 * 展示悬浮条栏 1 已固定的 file 与 system-tool 条目，以及触发器表中残留的孤儿记录，
 * 支持搜索过滤、录制/修改/清空/启用切换、全局冲突校验与深链 pinKey 高亮定位。
 */
import { ref, computed, nextTick, onBeforeUnmount } from 'vue'
import { CircleXIcon, SearchIcon } from '@lucide/vue'
import { message } from 'ant-design-vue'
import HotkeyCaptureField from '@/components/HotkeyCaptureField.vue'
import { RcDialog, RcSquircle } from '@/components/base'
import { resolveItemGlyph, resolveKeywordGlyph } from '@/utils/brandIcons'
import { useAppI18n } from '@/i18n'
import { resolveErrorMessage } from '@/utils/errorMessage'
import { getHotkey } from '@/api/apiserver'
import {
  buildCustomQuickLaunchHotkeyMap,
  buildCustomQuickLaunchRegistration
} from '@/utils/customQuickLaunchHotkeys'
import {
  getHotkeyHostCapabilities,
  getHotkeyRuleDescription,
  getHotkeyWaitText,
  getShellReserveWarning,
  interpretRecorderKeydown,
  resetHotkeyRecorderState
} from '@/utils/hotkeyRecorder'
import { isValidImageDataUrl } from '@/composables/useCommandSearch'
import { vSwitchKeyboard } from '@/directives/switchKeyboard'

const emit = defineEmits(['update:count', 'closed'])
const { t } = useAppI18n()

const visible = ref(false)
const hotkeyPlatform = ref('unknown')
const supportsDoubleModifierHotkeys = ref(false)
const searchText = ref('')
const highlightedPinKey = ref('')
const pinnedCustomTargets = ref([])
const hotkeyMap = ref({})
const recordingPinKey = ref('')
const recordingText = ref('')
const recordingIsKeys = ref(false)
const loadingPinKey = ref('')
const failedIconKeys = ref(new Set())

const fieldRefs = new Map()
const itemRefs = new Map()

const setFieldRef = (pinKey, el) => {
  const key = String(pinKey)
  if (el) fieldRefs.set(key, el)
  else fieldRefs.delete(key)
}

const setItemRef = (pinKey, el) => {
  const key = String(pinKey)
  if (el) itemRefs.set(key, el)
  else itemRefs.delete(key)
}

function isRenderableIconUrl(icon) {
  if (typeof icon !== 'string' || !icon) return false
  if (/^(https?:|ztools:)/i.test(icon)) return true
  if (/^data:image\/svg\+xml;utf8,.+/i.test(icon)) return true
  return isValidImageDataUrl(icon)
}

function usesNativeIcon(target) {
  return Boolean(
    target?.isApplication ||
    target?.kind === 'system-tool' ||
    (target?.kind === 'file' && !target?.isDir && /\.(exe|lnk)$/i.test(String(target?.path || target?.name || '')))
  )
}

function markIconFailed(pinKey) {
  if (!pinKey || failedIconKeys.value.has(pinKey)) return
  const next = new Set(failedIconKeys.value)
  next.add(pinKey)
  failedIconKeys.value = next
}

/** 合并栏 1 已固定项 + triggers.json 中未匹配的孤儿记录 */
const allTargets = computed(() => {
  const list = [...pinnedCustomTargets.value]
  const knownKeys = new Set(list.map((item) => item.pinKey))

  for (const [pinKey, entry] of Object.entries(hotkeyMap.value)) {
    if (knownKeys.has(pinKey)) continue
    list.push({
      pinKey,
      kind: pinKey.startsWith('system-tool:') ? 'system-tool' : 'file',
      name: entry.label || pinKey.replace(/^(file:|system-tool:)/, ''),
      path: pinKey.startsWith('file:') ? pinKey.slice('file:'.length) : '',
      isDir: false,
      isApplication: false,
      icon: '',
      available: false,
      orphan: true
    })
  }
  return list
})

const filteredTargets = computed(() => {
  const keyword = searchText.value.trim().toLowerCase()
  if (!keyword) return allTargets.value
  return allTargets.value.filter((target) =>
    String(target.name || '').toLowerCase().includes(keyword) ||
    String(target.path || '').toLowerCase().includes(keyword) ||
    String(target.pinKey || '').toLowerCase().includes(keyword)
  )
})

const getTargetTypeLabel = (target) => {
  if (target.orphan) return t('hotkey.customQuickLaunchModal.typeOrphan')
  if (target.kind === 'system-tool') return t('hotkey.customQuickLaunchModal.typeSystemTool')
  if (target.isApplication) return t('hotkey.customQuickLaunchModal.typeApp')
  if (target.isDir) return t('hotkey.customQuickLaunchModal.typeFolder')
  return t('hotkey.customQuickLaunchModal.typeFile')
}

const getTargetHotkey = (pinKey) => hotkeyMap.value[pinKey]?.key || ''

const isTargetHotkeyEnabled = (pinKey) => {
  const entry = hotkeyMap.value[pinKey]
  return Boolean(entry?.key && entry.enabled !== false)
}

const getTargetStatusBadge = (target) => {
  const entry = hotkeyMap.value[target.pinKey]
  if (target.available === false || target.orphan) {
    return {
      tone: 'unavailable',
      text: t('hotkey.customQuickLaunchModal.statusUnavailable'),
      title: t('hotkey.customQuickLaunchModal.statusUnavailableTitle')
    }
  }
  if (!entry?.key) return null
  if (entry.enabled === false) {
    return {
      tone: 'disabled',
      text: t('hotkey.customQuickLaunchModal.statusDisabled'),
      title: t('hotkey.customQuickLaunchModal.statusDisabledTitle')
    }
  }
  if (entry.effectiveEnabled === false) {
    return {
      tone: 'inactive',
      text: t('hotkey.customQuickLaunchModal.statusInactive'),
      title: t('hotkey.customQuickLaunchModal.statusInactiveTitle')
    }
  }
  return {
    tone: 'active',
    text: t('hotkey.customQuickLaunchModal.statusActive'),
    title: t('hotkey.customQuickLaunchModal.statusActiveTitle')
  }
}

const configuredCount = computed(() =>
  Object.values(hotkeyMap.value).filter((entry) => Boolean(entry?.key)).length
)

function emitCount() {
  emit('update:count', configuredCount.value)
}

// ========== 数据加载 ==========

function normalizePanelCustomTargets(data) {
  const rawEntries = Array.isArray(data?.pinnedEntries) ? data.pinnedEntries : []
  const rawItems = Array.isArray(data?.items) ? data.items : []
  const systemToolMap = new Map()
  for (const raw of rawItems) {
    if (raw?.type === 'system_tool' && raw.id) {
      systemToolMap.set(String(raw.id).trim(), raw)
    }
  }

  const targets = []
  const seen = new Set()
  for (const record of rawEntries) {
    const entry = record?.entry
    if (!entry || (entry.kind !== 'file' && entry.kind !== 'system-tool')) continue
    const pinKey = typeof record.pinKey === 'string' ? record.pinKey.trim() : ''
    if (!pinKey || seen.has(pinKey)) continue
    seen.add(pinKey)

    if (entry.kind === 'system-tool') {
      const toolMeta = systemToolMap.get(entry.toolId)
      targets.push({
        pinKey,
        kind: 'system-tool',
        type: 'system-tool',
        id: entry.toolId,
        name: String(toolMeta?.name || entry.toolId),
        path: '',
        isDir: false,
        isApplication: false,
        icon: String(record.iconUrl || toolMeta?.iconUrl || ''),
        available: record.available !== false,
        orphan: false
      })
    } else {
      const filePath = String(entry.path || '')
      const fileName = filePath.split(/[\\/]/).filter(Boolean).pop() || filePath
      targets.push({
        pinKey,
        kind: 'file',
        type: 'file',
        name: String(entry.name || fileName),
        path: filePath,
        isDir: Boolean(entry.isDir),
        isApplication: Boolean(entry.isApplication),
        icon: String(record.iconUrl || ''),
        available: record.available !== false,
        orphan: false
      })
    }
  }
  return targets
}

async function loadPanelCustomTargets() {
  try {
    const bridge = typeof window !== 'undefined' ? window.__ztoolsLauncher : null
    if (typeof bridge?.getPanelData !== 'function') {
      pinnedCustomTargets.value = []
      return
    }
    const res = await bridge.getPanelData()
    const data = res?.data ?? res
    pinnedCustomTargets.value = normalizePanelCustomTargets(data)
  } catch (err) {
    console.warn('[CustomQuickLaunchHotkeyModal] 读取栏 1 已固定项失败:', err)
    pinnedCustomTargets.value = []
  }
}

async function loadTriggers() {
  hotkeyMap.value = {}
  try {
    if (!window.ztools?.trigger?.list) return
    const result = await window.ztools.trigger.list()
    const triggers = result?.data || result || []
    hotkeyMap.value = buildCustomQuickLaunchHotkeyMap(triggers)
    emitCount()
  } catch (err) {
    console.error('[CustomQuickLaunchHotkeyModal] 加载触发器列表失败:', err)
  }
}

// ========== 弹窗生命周期 ==========

let showRequestId = 0

const show = async (options = {}) => {
  const requestId = ++showRequestId
  const targetPinKey =
    typeof options === 'string'
      ? options.trim()
      : (typeof options?.pinKey === 'string' ? options.pinKey.trim() : '')

  resetHotkeyRecorderState()
  const capabilities = await getHotkeyHostCapabilities()
  hotkeyPlatform.value = capabilities.platform
  supportsDoubleModifierHotkeys.value = capabilities.supportsDoubleModifierHotkeys

  searchText.value = ''
  highlightedPinKey.value = ''
  recordingPinKey.value = ''
  recordingText.value = ''
  recordingIsKeys.value = false

  await Promise.all([loadPanelCustomTargets(), loadTriggers()])
  if (requestId !== showRequestId) return

  if (targetPinKey) {
    const lowerTarget = targetPinKey.toLowerCase()
    const matched = allTargets.value.find(
      (item) => item.pinKey.toLowerCase() === lowerTarget
    )
    if (matched) {
      highlightedPinKey.value = matched.pinKey
    } else {
      searchText.value = targetPinKey
    }
  }

  visible.value = true
  if (highlightedPinKey.value) {
    await nextTick()
    itemRefs.get(highlightedPinKey.value)?.scrollIntoView?.({ block: 'nearest' })
  }
}

const hide = () => {
  showRequestId += 1
  cancelRecording(false)
  highlightedPinKey.value = ''
  visible.value = false
}

const handleCancel = () => {
  hide()
}

// ========== 快捷键录制与保存 ==========

const startRecording = (pinKey) => {
  if (loadingPinKey.value) return
  resetHotkeyRecorderState()
  recordingPinKey.value = pinKey
  recordingText.value = ''
  recordingIsKeys.value = false
}

const cancelRecording = (restoreFocus = false) => {
  const activeKey = recordingPinKey.value
  resetHotkeyRecorderState()
  recordingPinKey.value = ''
  recordingText.value = ''
  recordingIsKeys.value = false
  if (activeKey) {
    fieldRefs.get(activeKey)?.blurInput?.({ restoreFocus })
  }
}

const handleKeydown = async (event, target) => {
  if (!recordingPinKey.value || recordingPinKey.value !== target.pinKey || loadingPinKey.value) return
  const result = interpretRecorderKeydown(event, {
    platform: hotkeyPlatform.value,
    allowDoubleTap: supportsDoubleModifierHotkeys.value
  })
  if (result.action === 'cancel') {
    cancelRecording(true)
    return
  }
  if (result.action === 'clear') {
    cancelRecording(true)
    if (getTargetHotkey(target.pinKey)) await clearHotkey(target.pinKey)
    return
  }
  recordingText.value = result.text
  recordingIsKeys.value = result.isKeys
  if (result.action !== 'valid') return
  await handleHotkeyRecorded(target, result.hotkey)
}

async function getGlobalWakeHotkey() {
  try {
    return (await getHotkey()) || ''
  } catch {
    return ''
  }
}

function getExistingTriggerIds(existing) {
  const ids = Array.isArray(existing?.triggerIds) ? existing.triggerIds : [existing?.triggerId]
  return [...new Set(ids.filter(Boolean))]
}

async function doUnregister(triggerId) {
  if (!window.ztools?.trigger?.unregister || !triggerId) return
  const result = await window.ztools.trigger.unregister(triggerId)
  const data = result?.data || result || {}
  if (result === false || data.success === false || data.error) {
    const resolved = data.error ? resolveErrorMessage(data, 'hotkey.launchModal.unregisterFailed') : ''
    const hasDetail = Boolean(resolved && resolved !== t('hotkey.launchModal.unregisterFailed'))
    throw new Error(
      hasDetail
        ? t('hotkey.launchModal.unregisterFailedWithDetail', { detail: resolved })
        : t('hotkey.launchModal.unregisterFailed')
    )
  }
}

async function doRegister(target, hotkeyStr, options = {}) {
  if (!window.ztools?.trigger?.register) {
    throw new Error(t('hotkey.launchModal.triggerApiUnavailable'))
  }
  const enabled = options.enabled !== false
  const payload = buildCustomQuickLaunchRegistration({
    triggerId: options.existingTriggerId || '',
    pinKey: target.pinKey,
    label: target.name || '',
    key: hotkeyStr,
    enabled
  })
  const result = await window.ztools.trigger.register(payload)
  const data = result?.data || result || {}
  if (result === false || data.success === false || data.error) {
    const resolved = data.error ? resolveErrorMessage(data, 'hotkey.launchModal.registerOccupied') : ''
    const hasDetail = Boolean(resolved && resolved !== t('hotkey.launchModal.registerOccupied'))
    throw new Error(
      hasDetail
        ? t('hotkey.launchModal.registerOccupiedWithDetail', { detail: resolved })
        : t('hotkey.launchModal.registerOccupied')
    )
  }

  const triggerId = data.triggerId || data.id || payload.id
  if (typeof triggerId !== 'string' || !triggerId) {
    throw new Error(t('hotkey.launchModal.missingTriggerId'))
  }

  hotkeyMap.value = {
    ...hotkeyMap.value,
    [target.pinKey]: {
      triggerId,
      triggerIds: [triggerId],
      key: hotkeyStr,
      enabled,
      effectiveEnabled: enabled && data.effectiveEnabled !== false,
      pinKey: target.pinKey,
      label: target.name || ''
    }
  }
  emitCount()
  return triggerId
}

async function handleHotkeyRecorded(target, hotkeyStr) {
  loadingPinKey.value = target.pinKey
  try {
    const globalHotkey = await getGlobalWakeHotkey()
    if (globalHotkey && globalHotkey.toLowerCase() === hotkeyStr.toLowerCase()) {
      message.warning(t('hotkey.featureModal.conflictGlobalWake'))
      cancelRecording(true)
      return
    }

    const existing = hotkeyMap.value[target.pinKey]
    const currentTriggerId = existing?.triggerId || ''

    if (window.ztools?.trigger?.checkConflict) {
      const conflictResult = currentTriggerId
        ? await window.ztools.trigger.checkConflict(hotkeyStr, 'system', currentTriggerId)
        : await window.ztools.trigger.checkConflict(hotkeyStr, 'system')
      const data = conflictResult?.data || conflictResult || {}
      if (data.hasConflict && data.conflicts?.length > 0) {
        const names = data.conflicts
          .map((c) => c.pluginName || c.pluginId)
          .join(t('settings.shortcuts.wakeHotkey.listSeparator'))
        message.warning(t('hotkey.customQuickLaunchModal.conflictTargets', { names }))
        cancelRecording(true)
        return
      }
    }

    const existingTriggerIds = getExistingTriggerIds(existing)
    const newTriggerId = await doRegister(target, hotkeyStr, {
      existingTriggerId: currentTriggerId,
      enabled: true
    })

    const staleTriggerIds = existingTriggerIds.filter((id) => id !== newTriggerId)
    const failedCleanupIds = []
    for (const staleId of staleTriggerIds) {
      try {
        await doUnregister(staleId)
      } catch (cleanupErr) {
        console.warn('[CustomQuickLaunchHotkeyModal] 清理历史触发器失败:', staleId, cleanupErr)
        failedCleanupIds.push(staleId)
      }
    }

    if (failedCleanupIds.length > 0) {
      const current = hotkeyMap.value[target.pinKey]
      hotkeyMap.value = {
        ...hotkeyMap.value,
        [target.pinKey]: {
          ...current,
          triggerIds: [newTriggerId, ...failedCleanupIds]
        }
      }
      message.warning(t('hotkey.customQuickLaunchModal.cleanupPartialWarning'))
    } else {
      message.success(t('hotkey.customQuickLaunchModal.setSuccess'))
      const reserveWarning = getShellReserveWarning(hotkeyStr)
      if (reserveWarning) message.warning(reserveWarning)
    }

    cancelRecording(true)
  } catch (err) {
    console.error('[CustomQuickLaunchHotkeyModal] 快捷键设置失败:', err)
    message.error(
      t('hotkey.customQuickLaunchModal.setFailed', {
        reason: resolveErrorMessage(err, 'common.unknownError')
      })
    )
    cancelRecording(true)
  } finally {
    loadingPinKey.value = ''
  }
}

const toggleHotkeyEnabled = async (target, nextEnabled) => {
  const existing = hotkeyMap.value[target.pinKey]
  if (!existing?.key || loadingPinKey.value) return
  loadingPinKey.value = target.pinKey
  try {
    await doRegister(target, existing.key, {
      existingTriggerId: existing.triggerId,
      enabled: Boolean(nextEnabled)
    })
    message.success(t('hotkey.customQuickLaunchModal.toggleSuccess'))
  } catch (err) {
    console.error('[CustomQuickLaunchHotkeyModal] 切换快捷键启用状态失败:', err)
    message.error(
      t('hotkey.customQuickLaunchModal.toggleFailed', {
        reason: resolveErrorMessage(err, 'common.unknownError')
      })
    )
  } finally {
    loadingPinKey.value = ''
  }
}

const clearHotkey = async (pinKey) => {
  const existing = hotkeyMap.value[pinKey]
  const triggerIds = getExistingTriggerIds(existing)
  if (triggerIds.length === 0) return

  loadingPinKey.value = pinKey
  try {
    for (const id of triggerIds) {
      await doUnregister(id)
    }
    const next = { ...hotkeyMap.value }
    delete next[pinKey]
    hotkeyMap.value = next
    emitCount()
    message.success(t('hotkey.customQuickLaunchModal.clearSuccess'))
  } catch (err) {
    console.error('[CustomQuickLaunchHotkeyModal] 清除快捷键失败:', err)
    message.error(t('hotkey.customQuickLaunchModal.clearFailed'))
  } finally {
    loadingPinKey.value = ''
  }
}

onBeforeUnmount(() => {
  cancelRecording(false)
})

defineExpose({ show, hide, configuredCount })
</script>

<template>
  <RcDialog
    v-model:open="visible"
    :after-close="() => emit('closed')"
    :title="t('hotkey.customQuickLaunchModal.title')"
    :width="600"
    @cancel="handleCancel"
  >
    <a-input
      v-model:value="searchText"
      :placeholder="t('hotkey.customQuickLaunchModal.searchPlaceholder')"
      allow-clear
      class="mb-3"
      data-testid="custom-hotkey-search"
    >
      <template #prefix><SearchIcon class="input-prefix-icon" aria-hidden="true" /></template>
      <template #clearIcon><CircleXIcon class="input-clear-icon" aria-hidden="true" /></template>
    </a-input>

    <div class="hotkey-rule-tip">
      {{ getHotkeyRuleDescription(hotkeyPlatform, supportsDoubleModifierHotkeys) }}
    </div>

    <div class="custom-hotkey-list">
      <div v-if="filteredTargets.length === 0" class="empty-tip" data-testid="custom-hotkey-empty">
        {{ searchText ? t('hotkey.customQuickLaunchModal.emptySearch') : t('hotkey.customQuickLaunchModal.emptyList') }}
      </div>

      <div
        v-for="target in filteredTargets"
        :key="target.pinKey"
        :ref="(el) => setItemRef(target.pinKey, el)"
        :data-pin-key="target.pinKey"
        class="custom-hotkey-item"
        :class="{
          'is-unavailable': target.available === false || target.orphan,
          'is-highlighted': highlightedPinKey === target.pinKey
        }"
      >
        <div class="custom-icon-wrap">
          <img
            v-if="usesNativeIcon(target) && isRenderableIconUrl(target.icon) && !failedIconKeys.has(target.pinKey)"
            :src="target.icon"
            width="28"
            height="28"
            class="custom-native-icon"
            alt=""
            @error="markIconFailed(target.pinKey)"
          />
          <RcSquircle
            v-else
            :glyph="resolveItemGlyph(target)"
            :fallback-glyph="resolveKeywordGlyph(target.name)"
            :src="!usesNativeIcon(target) && isRenderableIconUrl(target.icon) ? target.icon : ''"
            :size="30"
          />
        </div>

        <div class="custom-meta">
          <div class="custom-meta-top">
            <span class="custom-name-text">{{ target.name }}</span>
            <span class="custom-type-tag">{{ getTargetTypeLabel(target) }}</span>
            <span
              v-if="getTargetStatusBadge(target)"
              class="hotkey-status-badge"
              :class="`is-${getTargetStatusBadge(target).tone}`"
              :title="getTargetStatusBadge(target).title"
            >
              {{ getTargetStatusBadge(target).text }}
            </span>
          </div>
          <div v-if="target.path" class="custom-path-text" :title="target.path">
            {{ target.path }}
          </div>
        </div>

        <div class="custom-controls">
          <a-switch
            v-if="getTargetHotkey(target.pinKey) && !target.orphan"
            v-switch-keyboard
            size="small"
            :checked="isTargetHotkeyEnabled(target.pinKey)"
            :loading="loadingPinKey === target.pinKey"
            :aria-label="t('hotkey.customQuickLaunchModal.toggleEnableAria')"
            :data-testid="`custom-hotkey-toggle-${target.pinKey}`"
            @change="(checked) => toggleHotkeyEnabled(target, checked)"
          />
          <HotkeyCaptureField
            :ref="(el) => setFieldRef(target.pinKey, el)"
            :hotkey="getTargetHotkey(target.pinKey)"
            :recording="recordingPinKey === target.pinKey"
            :loading="loadingPinKey === target.pinKey"
            :disabled="target.orphan"
            :platform="hotkeyPlatform"
            :supports-double-modifier="supportsDoubleModifierHotkeys"
            :recording-text="recordingText"
            :recording-is-keys="recordingIsKeys"
            :wait-text="getHotkeyWaitText(hotkeyPlatform, supportsDoubleModifierHotkeys)"
            :empty-text="t('hotkeyCapture.emptyText')"
            @start="startRecording(target.pinKey)"
            @cancel="cancelRecording(false)"
            @keydown="handleKeydown($event, target)"
            @clear="clearHotkey(target.pinKey)"
          />
        </div>
      </div>
    </div>
  </RcDialog>
</template>

<style scoped>
.custom-hotkey-list {
  max-height: min(400px, calc(100vh - 280px));
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 4px;
  box-sizing: border-box;
  /* 四周留出焦点环与高亮描边安全内边距，防止首行及贴边项选中框被滚动容器裁切 */
  padding: 4px 6px 12px;
}

.empty-tip {
  text-align: center;
  color: var(--rc-text-secondary);
  padding: 32px 12px;
  font-size: var(--rc-fs-body);
}

.custom-hotkey-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--rc-radius-md);
  transition: background var(--rc-dur) ease;
}

.custom-hotkey-item:hover {
  background: var(--rc-surface-hover);
}

.custom-hotkey-item.is-unavailable {
  opacity: 0.72;
}

.custom-hotkey-item.is-highlighted {
  background: var(--rc-accent-subtle);
  outline: 1px solid var(--rc-accent);
}

.custom-icon-wrap {
  flex-shrink: 0;
  width: 30px;
  height: 30px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.custom-native-icon {
  width: 28px;
  height: 28px;
  object-fit: contain;
}

.custom-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.custom-meta-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.custom-name-text {
  font-size: var(--rc-fs-body);
  font-weight: 500;
  color: var(--rc-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.custom-type-tag {
  flex-shrink: 0;
  padding: 0 5px;
  border-radius: var(--rc-radius-xs);
  border: 1px solid var(--rc-border);
  background: var(--rc-surface-subtle);
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-muted);
}

.custom-path-text {
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.custom-controls {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}

.hotkey-status-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--rc-radius-sm, 4px);
  font-size: var(--rc-fs-xs, 11px);
  font-weight: 500;
  line-height: 1.5;
}

.hotkey-status-badge.is-active {
  background: var(--rc-accent-subtle);
  color: var(--rc-accent-text);
}

.hotkey-status-badge.is-inactive {
  background: var(--rc-warning-subtle);
  color: var(--rc-warning);
}

.hotkey-status-badge.is-disabled {
  background: var(--rc-surface-subtle);
  color: var(--rc-text-muted);
}

.hotkey-status-badge.is-unavailable {
  background: var(--rc-surface-subtle);
  color: var(--rc-error);
}

.hotkey-rule-tip {
  margin: -4px 0 12px;
  padding: 8px 10px;
  border-radius: var(--rc-radius-md);
  background: var(--rc-surface-subtle);
  border: 1px solid var(--rc-border);
  color: var(--rc-text-secondary);
  font-size: var(--rc-fs-small);
  line-height: 1.6;
}
</style>
