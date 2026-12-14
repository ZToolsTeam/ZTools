import { usePluginsStore } from '@/stores/plugins'
import { useToast } from '@/composables/useToast'
import { isPluginVersionIncompatibleError, getPluginVersionIncompatibleMessage } from '@/api/apiserver'
import { isBundledPlugin } from '@/utils/bundledPlugins'
import { onAuthRequired } from '@edition'
import { resolveErrorMessage, resolveResponseMessage } from '@/utils/errorMessage'
import { t } from '@/i18n'

/**
 * 统一安装入口反馈，只有核验成功才显示完成。登录等入口前置条件由调用方提供。
 * @param {object} [options]
 * @param {boolean} [options.autoOpen=true] 安装完成后是否自动打开插件
 * @param {{ success?: Function, warning?: Function, error?: Function }} [options.feedback] 自定义反馈通道（如悬浮条底栏状态提示）
 * @param {() => boolean} [options.isDisposed] 组件卸载检查回调，卸载后不再更新反馈状态
 */
export function usePluginInstall(options = {}) {
  const store = usePluginsStore()
  const toast = options.feedback ? null : useToast()
  const toastSuccess = options.feedback?.success || ((msg) => toast?.toastSuccess?.(msg))
  const toastWarning = options.feedback?.warning || ((msg) => toast?.toastWarning?.(msg))
  const toastError = options.feedback?.error || ((msg) => toast?.toastError?.(msg))
  const autoOpen = options.autoOpen !== false
  const isDisposed = typeof options.isDisposed === 'function' ? options.isDisposed : () => false

  async function installWithFeedback(pluginId, beforeInstall) {
    if (!pluginId) return
    if (store.isRevoked?.(pluginId)) {
      toastError(t('market.install.cannotInstall', { reason: store.getRevokedReason?.(pluginId) || t('market.revokedDefaultReason') }))
      return
    }
    // 已被用户假卸载（隐藏）的内置插件：无需登录或远程下载，直接本地一键还原
    if (isBundledPlugin(pluginId) && store.isBundledHidden?.(pluginId)) {
      if (store.isTogglingBundled?.(pluginId)) return
      try {
        const res = await store.restoreBundledPlugin(pluginId)
        if (!isDisposed() && res?.success) toastSuccess(t('market.install.bundledRestored'))
      } catch (error) {
        if (!isDisposed()) {
          toastError(t('market.install.restoreFailed', { reason: resolveErrorMessage(error, 'common.unknownError') }))
        }
      }
      return
    }
    if (store.isInstalling?.(pluginId)) {
      toastWarning(t('market.install.alreadyInstalling'))
      return
    }
    try {
      if (beforeInstall && !(await beforeInstall())) return
      if (isDisposed()) return
      toastSuccess(t('market.install.installingToast'))
      const result = await store.installPlugin(pluginId, { autoOpen })
      if (isDisposed()) return
      if (result?.success) toastSuccess(t('market.install.installComplete'))
      else toastWarning(resolveResponseMessage(result, 'market.install.installPendingVerify'))
    } catch (error) {
      if (isDisposed()) return
      if (isPluginVersionIncompatibleError(error)) toastWarning(getPluginVersionIncompatibleMessage(error))
      else if (!onAuthRequired(error, { action: 'install' })) toastError(t('market.installFailed', { reason: resolveErrorMessage(error, 'common.unknownError') }))
    }
  }
  return { installWithFeedback }
}
