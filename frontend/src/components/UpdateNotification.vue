<template>
  <RcDialog
    v-model:open="visible"
    :title="dialogTitle"
    :aria-label="dialogTitle"
    :description="dialogDescription"
    :width="480"
    :closable="!force && !updating"
    :keyboard="!force && !updating"
    :mask-closable="false"
    wrap-class-name="update-dialog-wrap"
    destroy-on-close
    @cancel="dismiss"
  >
    <template #icon>
      <CircleAlertIcon v-if="failureOnly" class="update-heading-icon update-heading-icon-error" aria-hidden="true" />
      <CircleArrowUpIcon v-else class="update-heading-icon" aria-hidden="true" />
    </template>

    <div class="update-body">
      <div v-if="!failureOnly" class="update-notes-scroll">
        <div v-if="activeChangelog" class="update-changelog" v-html="formattedChangelog"></div>
        <p v-else class="update-empty">{{ t('modals.update.emptyChangelog') }}</p>
      </div>

      <div v-if="showStatusArea" class="update-status" :class="{ 'update-status-standalone': failureOnly }">
        <p v-if="!failureOnly && !updating && updateType === 'app'" class="update-install-hint">
          {{ t('modals.update.restartHint') }}
        </p>

        <div v-if="updating" class="update-progress" aria-live="polite">
          <div class="update-progress-row">
            <span>{{ progress < 100 ? t('modals.update.downloading') : t('modals.update.verifying') }}</span>
            <strong>{{ progress }}%</strong>
          </div>
          <div class="update-progress-track" role="progressbar" :aria-label="t('modals.update.progressAria')" :aria-valuenow="progress" aria-valuemin="0" aria-valuemax="100">
            <div class="update-progress-value" :style="{ width: `${progress}%` }"></div>
          </div>
        </div>

        <div v-if="updateError" class="update-error-panel" role="alert">
          <p class="update-error">{{ updateError }}</p>
          <p class="update-fallback-hint">{{ t('modals.update.manualDownloadHint') }}</p>
        </div>
      </div>
    </div>

    <template #footer>
      <div v-if="failureOnly" class="update-actions">
        <div class="update-primary-actions">
          <RcButton variant="secondary" size="md" class="update-btn-ghost" @click="dismiss">
            {{ t('common.close') }}
          </RcButton>
          <RcButton variant="primary" size="md" class="update-btn-download" :icon="ExternalLinkIcon" @click="openOfficialDownload">
            {{ t('modals.update.downloadFromWebsite') }}
          </RcButton>
        </div>
      </div>
      <div v-else-if="!updating" class="update-actions">
        <button v-if="!force && !updating" type="button" class="update-skip" @click="skipVersion">{{ t('modals.update.skipVersion') }}</button>
        <div class="update-primary-actions">
          <RcButton v-if="!force && !updating && !updateError" variant="secondary" size="md" class="update-btn-ghost" @click="remindLater">{{ t('modals.update.remindLater') }}</RcButton>
          <RcButton v-if="updateError" variant="secondary" size="md" class="update-btn-download" :icon="ExternalLinkIcon" @click="openOfficialDownload">
            {{ t('modals.update.downloadFromWebsite') }}
          </RcButton>
          <RcButton variant="primary" size="md" class="update-btn-primary" :loading="updating" @click="doUpdate">
            {{ t('modals.update.updateNow') }}
          </RcButton>
        </div>
      </div>
      <div v-else class="update-actions">
        <RcButton v-if="updateError" variant="secondary" size="md" class="update-btn-download" :icon="ExternalLinkIcon" @click="openOfficialDownload">
          {{ t('modals.update.downloadFromWebsite') }}
        </RcButton>
        <RcButton v-if="progress < 100" variant="secondary" size="md" class="update-btn-ghost" :disabled="cancelling" @click="cancelInProgress">{{ t('modals.update.cancelUpdate') }}</RcButton>
        <span v-else class="update-install-hint" role="status">{{ t('modals.update.preparingInstall') }}</span>
      </div>
    </template>
  </RcDialog>
</template>

<script setup>
import { RcButton, RcDialog } from '@/components/base'
import { CircleAlertIcon, CircleArrowUpIcon, ExternalLinkIcon } from '@lucide/vue'
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { useUpdateStore } from '@/stores/update'
import { useAppUpdate } from '@/composables/useAppUpdate'
import { renderMarkdown } from '@/declarative/markdown'
import { resolveLocalizedChangelog } from '@/utils/updateChangelog'
import { resolveErrorMessage } from '@/utils/errorMessage'
import { getCurrentLocale, useAppI18n } from '@/i18n'

const { t, locale } = useAppI18n()

// 更新偏好存储 key（LevelDB，pluginId = __system__）
const SKIP_VERSION_KEY = 'update:skipVersion'
const REMIND_AFTER_KEY = 'update:remindAfter'
const SYSTEM_PLUGIN_ID = '__system__'
// 稍后提醒间隔：3天（毫秒）
const REMIND_LATER_MS = 3 * 24 * 60 * 60 * 1000
// 官网手动下载兜底地址
const OFFICIAL_DOWNLOAD_URL = 'https://www.ztools.cn/download.html'

const visible = ref(false)
const version = ref('')
const changelog = ref('')
const changelogI18n = ref(null)
const updateType = ref('web')
const force = ref(false)
const updating = ref(false)
const progress = ref(0)
const updateError = ref('')
const operationId = ref('')
const cancelling = ref(false)
const failureOnly = ref(false)

const dialogTitle = computed(() =>
  failureOnly.value ? t('modals.update.failedTitle') : t('modals.update.title')
)

const dialogDescription = computed(() => {
  if (failureOnly.value) {
    return version.value
      ? `${updateType.value === 'app' ? t('modals.update.appUpdate') : t('modals.update.webUpdate')} · v${version.value}`
      : t('modals.update.failedDesc')
  }
  return `${updateType.value === 'app' ? t('modals.update.appUpdate') : t('modals.update.webUpdate')} · v${version.value}`
})

// 按当前响应式 locale 优先读取 changelogI18n，缺失时安全回退默认 changelog
const activeChangelog = computed(() =>
  resolveLocalizedChangelog(
    { changelog: changelog.value, changelogI18n: changelogI18n.value },
    locale.value
  )
)

// 复用宿主的安全 Markdown 渲染器，兼容旧接口使用字面量 \n 的说明。
const formattedChangelog = computed(() => renderMarkdown(String(activeChangelog.value).replace(/\\n/g, '\n')))

// 更新进度、错误与重启提示固定在滚动区外，避免浏览长更新说明时被滚出视口。
const showStatusArea = computed(() =>
  failureOnly.value || updating.value || Boolean(updateError.value) || updateType.value === 'app'
)

const updateStore = useUpdateStore()
const { downloadAndInstall, silentWebUpdate, cancelUpdate } = useAppUpdate()

let pendingType = null
let pendingData = null
let actionRevision = 0
let cancellationTask = null

/**
 * 从 LevelDB 读取更新偏好，判断是否应该展示通知
 * @param {string} ver - 新版本号
 * @param {boolean} isForce - 是否强制更新
 * @returns {Promise<boolean>} true=应该展示
 */
async function shouldShowNotification(ver, isForce) {
  // 强制更新无视所有跳过设置
  if (isForce) return true
  if (!window.ztools?.db) return true

  try {
    // 检查是否跳过了此版本
    const skipResult = await window.ztools.db.get({
      _id: SKIP_VERSION_KEY,
      pluginId: SYSTEM_PLUGIN_ID
    })
    if (skipResult?.value === ver) {
      console.log(`[update] 版本 ${ver} 已被用户跳过，不展示通知`)
      return false
    }

    // 检查是否在"稍后提醒"冷却期内
    const remindResult = await window.ztools.db.get({
      _id: REMIND_AFTER_KEY,
      pluginId: SYSTEM_PLUGIN_ID
    })
    if (remindResult?.value) {
      const remindAfter = Number(remindResult.value)
      if (remindAfter > 0 && Date.now() < remindAfter) {
        console.log(`[update] 稍后提醒冷却中，${new Date(remindAfter).toLocaleString(getCurrentLocale())} 后再提醒`)
        return false
      }
    }
  } catch (e) {
    // 读取失败不影响展示
    console.warn('[update] 读取更新偏好失败:', e)
  }
  return true
}

/**
 * 写入更新偏好到 LevelDB
 */
async function saveUpdatePref(key, value) {
  if (!window.ztools?.db) return
  try {
    await window.ztools.db.put({
      _id: key,
      pluginId: SYSTEM_PLUGIN_ID,
      value: String(value)
    })
  } catch (e) {
    console.warn('[update] 保存更新偏好失败:', e)
  }
}

/**
 * 清除更新偏好（用户选择立即更新时）
 */
async function clearUpdatePrefs() {
  if (!window.ztools?.db) return
  try {
    await window.ztools.db.delete({ _id: SKIP_VERSION_KEY, pluginId: SYSTEM_PLUGIN_ID })
    await window.ztools.db.delete({ _id: REMIND_AFTER_KEY, pluginId: SYSTEM_PLUGIN_ID })
  } catch (e) {
    console.warn('[update] 清除更新偏好失败:', e)
  }
}

async function show(type, data) {
  const ver = data.version || ''
  const isForce = data.force || false

  // 检查是否应该展示
  if (updating.value || !(await shouldShowNotification(ver, isForce)) || updating.value) return

  failureOnly.value = false
  updateType.value = type
  actionRevision += 1
  version.value = ver
  changelog.value = data.changelog || ''
  changelogI18n.value = data.changelogI18n || data.changelog_i18n || null
  force.value = isForce
  pendingType = type
  pendingData = data
  updating.value = false
  progress.value = 0
  updateError.value = ''
  operationId.value = ''
  visible.value = true
}

/**
 * 统一接收来自任意入口（弹窗内、异步事件、检查更新、静默更新）的更新失败结果，
 * 确保在更新弹窗内呈现具体失败原因并提供前往官网下载的兜底按钮。
 */
function showFailure(type, reason, data = null) {
  const normalizedType = type === 'web' ? 'web' : 'app'
  const errReason = resolveErrorMessage(reason, normalizedType === 'web' ? 'modals.update.webIncomplete' : 'common.unknownError')

  // 若弹窗当前已打开且持有待更新版本数据，直接保留当前上下文并原地呈现失败信息，同时使旧异步任务失效
  if (visible.value && pendingData && !failureOnly.value) {
    actionRevision += 1
    updating.value = false
    updateError.value = errReason
    return
  }

  actionRevision += 1
  updateType.value = normalizedType
  updating.value = false
  progress.value = 0
  operationId.value = ''
  updateError.value = errReason

  if (data && typeof data === 'object' && (data.downloadUrl || data.url)) {
    failureOnly.value = false
    version.value = data.version || ''
    changelog.value = data.changelog || ''
    changelogI18n.value = data.changelogI18n || data.changelog_i18n || null
    force.value = Boolean(data.force)
    pendingType = normalizedType
    pendingData = data
  } else {
    failureOnly.value = true
    version.value = data && typeof data === 'object' ? (data.version || '') : ''
    changelog.value = ''
    changelogI18n.value = null
    force.value = false
    pendingType = null
    pendingData = null
  }
  visible.value = true
}

function dismiss() {
  if (updating.value) return
  actionRevision += 1
  visible.value = false
  failureOnly.value = false
  updateError.value = ''
  pendingType = null
  pendingData = null
}

async function openOfficialDownload() {
  try {
    if (window.ztools?.shell?.openExternal) {
      await window.ztools.shell.openExternal(OFFICIAL_DOWNLOAD_URL)
      return
    }
    window.open(OFFICIAL_DOWNLOAD_URL, '_blank', 'noopener,noreferrer')
  } catch (error) {
    console.error('打开官网下载页失败:', error)
    const reason = resolveErrorMessage(error, 'modals.update.openWebsiteFailed')
    updateError.value = reason
    window.__ztoolsToast?.('error', reason)
  }
}

function handleUpdateComplete(envelope) {
  const payload = envelope?.payload || envelope || {}
  if (payload.success !== false) return
  if (operationId.value && payload.operationId && payload.operationId !== operationId.value) return
  const type = payload.type === 'web' ? 'web' : 'app'
  const reason = resolveErrorMessage(payload.message || payload, type === 'web' ? 'modals.update.webIncomplete' : 'common.unknownError')
  showFailure(type, reason, payload.version ? { version: payload.version } : null)
}

function handleUpdateProgress(envelope) {
  const payload = envelope?.payload || {}
  if (!updating.value || payload.type !== 'app') return
  if (operationId.value && payload.operationId !== operationId.value) return
  if (typeof payload.percent === 'number') {
    progress.value = Math.max(0, Math.min(100, Math.floor(payload.percent)))
  }
  if (!operationId.value && typeof payload.operationId === 'string') {
    operationId.value = payload.operationId
  }
}

function cancelInProgress() {
  if (cancelling.value || progress.value >= 100) return
  cancelling.value = true
  cancellationTask = (async () => {
    try {
      const result = await cancelUpdate()
      if (result?.installing) {
        progress.value = 100
        return
      }
      actionRevision += 1
      updating.value = false
      visible.value = false
      pendingType = null
      pendingData = null
    } catch (error) {
      updateError.value = resolveErrorMessage(error, 'modals.update.cancelFailed')
    } finally {
      cancelling.value = false
    }
  })()
  void cancellationTask.finally(() => { cancellationTask = null })
}

/**
 * 此版本不再提醒
 */
async function skipVersion() {
  await saveUpdatePref(SKIP_VERSION_KEY, version.value)
  dismiss()
}

/**
 * 稍后提醒（3天后）
 */
async function remindLater() {
  await saveUpdatePref(REMIND_AFTER_KEY, Date.now() + REMIND_LATER_MS)
  dismiss()
}

async function doUpdate() {
  if (!pendingType || !pendingData || updating.value) return
  const type = pendingType
  const data = pendingData
  const revision = actionRevision

  // 在异步清理偏好前锁定按钮，避免重复打开下载或启动安装器。
  if (type === 'app') updating.value = true
  await clearUpdatePrefs()
  if (cancellationTask) await cancellationTask
  if (revision !== actionRevision) return

  if (type === 'app') {
    updating.value = true
    operationId.value = ''
    progress.value = 0
    updateError.value = ''
    try {
      updateStore.setUpdateInfo({
        hasUpdate: true,
        isMandatory: data.force || false,
        versionInfo: {
          version: data.version,
          changelog: data.changelog,
          changelogI18n: data.changelogI18n || data.changelog_i18n || null,
          fileSize: data.fileSize || 0,
          downloadUrl: data.downloadUrl || data.url || '',
          checksum: data.checksum || ''
        }
      })
      const result = await downloadAndInstall()
      if (cancellationTask) await cancellationTask
      if (revision !== actionRevision) return
      if (result?.operationId) operationId.value = result.operationId
      progress.value = 100
      updating.value = false
      visible.value = false
      pendingType = null
      pendingData = null
      window.__ztoolsToast?.('success', t('modals.update.readyToRestart'))
    } catch (err) {
      if (cancellationTask) await cancellationTask
      if (revision !== actionRevision) return
      // 应用正在退出（外部更新安装器要求旧客户端退出或用户主动退出），避免在关闭窗口前误报红色更新失败提示
      if (err?.code === 'APP_STOPPING') {
        updating.value = false
        visible.value = false
        pendingType = null
        pendingData = null
        return
      }
      updating.value = false
      const errReason = resolveErrorMessage(err, 'common.unknownError')
      updateError.value = errReason
      console.error('App 更新失败:', err)
      const cancelled = err.code === 'CANCELLED'
      window.__ztoolsToast?.(
        cancelled ? 'warning' : 'error',
        cancelled ? t('modals.update.updateCancelled') : t('modals.update.updateFailed', { reason: errReason })
      )
    }
  } else {
    updating.value = true
    updateError.value = ''
    try {
      const started = await silentWebUpdate(data)
      if (revision !== actionRevision) return
      updating.value = false
      if (!started) {
        const reason = t('modals.update.webIncomplete')
        updateError.value = reason
        window.__ztoolsToast?.('error', reason)
      }
    } catch (err) {
      if (revision !== actionRevision) return
      updating.value = false
      if (err?.code === 'APP_STOPPING') return
      const errReason = resolveErrorMessage(err, 'common.unknownError')
      updateError.value = errReason
      console.error('Web 更新失败:', err)
      window.__ztoolsToast?.('error', t('modals.update.webFailed', { reason: errReason }))
    }
  }
}

onMounted(() => {
  const events = window.ztools?.events
  if (!events) return
  Promise.resolve(events.subscribe?.('update_download_progress')).catch(error => {
    console.warn('[update] 订阅下载进度失败:', error)
  })
  Promise.resolve(events.subscribe?.('update_complete')).catch(error => {
    console.warn('[update] 订阅更新完成事件失败:', error)
  })
  events.on?.('update_download_progress', handleUpdateProgress)
  events.on?.('update_complete', handleUpdateComplete)
})

onBeforeUnmount(() => {
  window.ztools?.events?.off?.('update_download_progress', handleUpdateProgress)
  window.ztools?.events?.off?.('update_complete', handleUpdateComplete)
})

defineExpose({ show, showFailure, dismiss })
</script>

<style scoped>
.update-heading-icon {
  color: var(--rc-accent);
}

.update-heading-icon-error {
  color: var(--rc-error);
}

/* 让对话框正文区成为 Flex 容器，使 .update-body 精确承接剩余视口高度，避免 header/footer 折行引发双重滚动条。 */
:global(.update-dialog-wrap .rc-dialog-body) {
  display: flex;
  flex-direction: column;
}

/* 仅更新说明区域独立滚动，标题、更新进度/状态与操作栏始终可见。 */
.update-body {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  max-height: 380px;
  min-height: 0;
  font-size: var(--rc-fs-body);
  line-height: 1.7;
  color: var(--rc-text-secondary);
  overflow-wrap: anywhere;
}

.update-notes-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding-inline-end: 16px;
}

.update-status {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--rc-border-subtle);
}

.update-changelog :deep(> * + *) {
  margin-top: 14px;
}

.update-changelog :deep(h1),
.update-changelog :deep(h2),
.update-changelog :deep(h3) {
  margin-bottom: 10px;
  padding: 0;
  border: 0;
  font-size: var(--rc-fs-body);
  line-height: 1.5;
  font-weight: 600;
}

.update-changelog :deep(.space-y-1 > * + *) {
  margin-top: 8px;
}

.update-empty {
  margin: 0;
}

.update-install-hint {
  margin: 0;
  color: var(--rc-text-muted);
  font-size: var(--rc-fs-body);
  line-height: 1.7;
}

.update-progress {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.update-progress-row {
  display: flex;
  justify-content: space-between;
}

.update-progress-row strong {
  color: var(--rc-text-primary);
  font-variant-numeric: tabular-nums;
}

.update-progress-track {
  height: 4px;
  overflow: hidden;
  border-radius: var(--rc-radius-full);
  background: var(--rc-border);
}

.update-progress-value {
  height: 100%;
  border-radius: inherit;
  background: var(--rc-accent);
  transition: width var(--rc-dur-fast) var(--rc-ease-out);
}

.update-status-standalone {
  margin-top: 0;
  padding-top: 0;
  border-top: none;
}

.update-error-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--rc-radius-md);
  background: var(--rc-surface);
  border: 1px solid var(--rc-border);
}

.update-error {
  margin: 0;
  color: var(--rc-error);
  font-weight: 500;
  line-height: 1.5;
}

.update-fallback-hint {
  margin: 0;
  color: var(--rc-text-muted);
  font-size: var(--rc-fs-small);
  line-height: 1.5;
}

.update-actions {
  width: 100%;
  min-height: 36px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.update-primary-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.update-btn-primary,
.update-btn-ghost,
.update-btn-download {
  flex-shrink: 0;
  white-space: nowrap;
}

.update-skip {
  min-height: 36px;
  padding: 0;
  border: none;
  border-radius: var(--rc-radius-sm);
  background: transparent;
  color: var(--rc-text-muted);
  font-size: var(--rc-fs-small);
  cursor: pointer;
  white-space: nowrap;
}

.update-skip:hover {
  color: var(--rc-text-primary);
}

.update-skip:focus-visible {
  outline: none;
  box-shadow: var(--rc-focus-ring);
}
</style>
