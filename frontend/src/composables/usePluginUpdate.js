import { usePluginsStore } from '@/stores/plugins'
import { useToast } from '@/composables/useToast'
import { downloadPluginUpdate } from '@/api/apiserver'
import { isBundledPlugin } from '@/utils/bundledPlugins'
import { track } from '@edition'
import { resolveErrorMessage } from '@/utils/errorMessage'
import { t } from '@/i18n'

/**
 * 统一插件更新入口（直达更新按钮、右键菜单与动作面板共用）。
 * 负责兼容性/状态校验、并发互斥、埋点、错误提示及失败回滚下载态。
 */
export function usePluginUpdate() {
  const store = usePluginsStore()
  const { toastSuccess, toastError } = useToast()

  function hasUsableUpdate(pluginId) {
    const pid = String(pluginId || '').trim()
    if (!pid) return false
    if (!store.installedSet.has(pid)) return false
    if (store.isRevoked(pid) || isBundledPlugin(pid)) return false
    const info = store.updateMap?.[pid]
    return Boolean(info?.hasUpdate && !info?.incompatible)
  }

  function isUpdatingPlugin(pluginId) {
    const pid = String(pluginId || '').trim()
    if (!pid) return false
    return store.downloadingSet.has(pid) || store.installingSet.has(pid)
  }

  async function updateWithFeedback(pluginOrId) {
    const pid = typeof pluginOrId === 'object'
      ? String(pluginOrId?.pluginId || '').trim()
      : String(pluginOrId || '').trim()
    if (!pid) return false
    if (isUpdatingPlugin(pid)) return false

    const updateInfo = store.updateMap?.[pid]
    if (updateInfo?.hasUpdate && updateInfo?.incompatible) {
      toastError(updateInfo.incompatReason || t('pluginsStore.versionIncompatible'))
      return false
    }
    if (!hasUsableUpdate(pid) || !updateInfo) {
      toastError(t('details.noUpdateInfo'))
      return false
    }

    store.startDownload(pid)
    track('plugin_update', pid)
    try {
      await downloadPluginUpdate(pid, updateInfo)
      toastSuccess(t('details.updateStarted'))
      return true
    } catch (err) {
      store.endDownload(pid)
      toastError(t('details.updateFailed', { reason: resolveErrorMessage(err, 'common.unknownError') }))
      return false
    }
  }

  return {
    hasUsableUpdate,
    isUpdatingPlugin,
    updateWithFeedback
  }
}
