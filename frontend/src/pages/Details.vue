<script setup>
import { RcButton } from '@/components/base'
import { confirmDialog } from '@/utils/confirmDialog'
import { ArrowLeftIcon, RotateCwIcon, TriangleAlertIcon } from '@lucide/vue'
import { ref, watch, onMounted, onActivated, onDeactivated, onBeforeUnmount, computed, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import PluginDetailHeader from './details-components/PluginDetailHeader.vue'
import PluginScreenshots from './details-components/PluginScreenshots.vue'
import PluginDescription from './details-components/PluginDescription.vue'

import { useNavStore } from '@/stores/nav'
import { usePluginsStore } from '@/stores/plugins'
import { usePluginDetailsApi } from '@/composables/usePluginDetailsApi'
import { useToast } from '@/composables/useToast'
import { usePluginInstall } from '@/composables/usePluginInstall'
import { useVersionCompat } from '@/composables/useVersionCompat'
import { ROUTES, routeUtils } from '@/router/routes'
import { getPluginFeatureHotkeyItemByTrigger } from '@/utils/pluginFeatureHotkeys'
import { isPluginSupportedOnCurrentPlatform, isWindows } from '@/utils/platform'
import { pluginDetailSections, pluginRatings, auth, onAuthRequired, track } from '@edition'
import { getOfficialPlugin, isClientProvidedPlugin } from '@/utils/officialPlugins'
import { getBundledPluginEntry, isBundledPlugin } from '@/utils/bundledPlugins'
import { loadInstalledDeclarativePlugin } from '@/utils/declarativePluginLoader'
import {
  normalizeCatalogI18nScreenshots,
  normalizeCatalogScreenshots,
  resolveCatalogScreenshotBaseUrl
} from '@/utils/pluginScreenshots'
import { useAppI18n } from '@/i18n'
import {
  getLocalizedFeatureCmds,
  getLocalizedFeatureExplain,
  getLocalizedPluginDescription,
  getLocalizedPluginField,
  getLocalizedPluginScreenshots
} from '@/utils/pluginI18n'
import { resolveErrorMessage } from '@/utils/errorMessage'

const { t } = useAppI18n()
const route = useRoute()
const router = useRouter()
const nav = useNavStore()
const pluginsStore = usePluginsStore()
const { installWithFeedback } = usePluginInstall()
const {
  getPluginDetails,
  checkPluginUpdate,
  downloadPluginUpdate,
  uninstallPluginNative,
  createShortcut: apiCreateShortcut
} = usePluginDetailsApi()

const plugin = ref({})
const loading = ref(true)
const isPageActive = ref(true)
const currentDetailsPluginId = ref(String(route.params.pluginId || ''))
const routePluginId = computed(() => currentDetailsPluginId.value)

const pluginId = computed(() =>
  String(routePluginId.value || plugin.value?.pluginId || '')
)
const error = ref('')
const { toastSuccess, toastError, toastWarning, toastInfo } = useToast()
const { checkPluginCompat } = useVersionCompat()

// 留言数（由官方版的「评价与留言」卡片加载后回报；开源版没有留言）
const loadedCommentsCount = ref(0)

const isFavorite = ref(false)
const hasUpdate = ref(false)
const updateInfo = ref(null)
const creatingShortcut = ref(false)
const downloading = computed(() =>
  pluginsStore.downloadingSet.has(pluginId.value)
)
const installFailed = computed(() =>
  pluginsStore.installFailedSet.has(pluginId.value)
)
const isRevoked = computed(() =>
  Boolean(plugin.value?.revoked || pluginsStore.isRevoked(pluginId.value))
)
const isRevokedAccessBlocked = computed(() =>
  pluginsStore.isRevokedAccessBlocked(plugin.value || pluginId.value)
)
const allowRevokedOpen = computed(() => isRevoked.value && !isRevokedAccessBlocked.value)
const revokedReason = computed(() =>
  getLocalizedPluginField(plugin.value, 'revokedReason') || pluginsStore.getRevokedReason(pluginId.value) || ''
)
const localizedScreenshots = computed(() => getLocalizedPluginScreenshots(plugin.value))
// 从插件实际声明的文本口令中取一个可用示例；无口令的插件只展示简介。
const usageExample = computed(() => {
  const entry = plugin.value
  const features = entry.features ?? entry.manifest?.features
  if (!Array.isArray(features)) return null
  for (const feature of features) {
    const explanation = getLocalizedFeatureExplain(entry, feature)
    if (!explanation || explanation === feature.code || explanation === feature.id) continue
    const command = getLocalizedFeatureCmds(entry, feature).find((item) => typeof item === 'string')
    if (command) return { command, explanation }
  }
  return null
})
const installError = computed(() =>
  pluginsStore.getInstallError(pluginId.value)
)
const downloadProgress = ref(0)
const downloadPhase = ref('')     // '' = 插件下载, 'library' = 依赖库安装
const libIndex = ref(0)           // 当前第几个依赖库
const libTotal = ref(0)           // 依赖库总数
// 当前插件绑定的快捷键文本
const hotkeyText = ref('')

// 使用 Store 中的安装状态（未隐藏的随客户端内置插件始终视为已安装，避免异步同步前按钮从“安装”跳变到“打开”；
// 已被假卸载隐藏的内置插件视为未安装以展示“还原”；插件市场分发的官方插件以实际安装状态为准）
const isBundled = computed(() => isBundledPlugin(pluginId.value))
const isInstalled = computed(() => {
  if (isBundled.value && pluginsStore.isBundledHidden(pluginId.value)) {
    return false
  }
  return (
    pluginsStore.installedSet.has(pluginId.value) ||
    isClientProvidedPlugin(pluginId.value)
  )
})

// 已安装的普通插件与随客户端内置插件具备“卸载”能力（内置插件引导跳转至设置页假卸载）；客户端宿主系统页不可卸载
const canUninstall = computed(
  () => isBundled.value || !isClientProvidedPlugin(pluginId.value)
)
// 桌面快捷方式只有 Windows 支持，且暂不对随客户端内置插件开放
const canCreateShortcut = computed(
  () => isWindows() && !isClientProvidedPlugin(pluginId.value)
)

// 详情页会缓存“有更新/快捷键”等仅对已安装插件有效的本地状态；
// 当前插件被卸载后需要立即清空，避免页面残留“有更新”标记。
watch(isInstalled, (installed) => {
  if (!installed) {
    hasUpdate.value = false
    updateInfo.value = null
    hotkeyText.value = ''
  }
})

// 详情页为单页垂直流：头部 →「插件详情」卡片（截图、介绍、版本附加的详情区块）→ 版本附加的独立卡片
// 附加区块由版本提供（官方版：详情卡底部的版本记录 + 「评价与留言」卡片；开源版没有）
const detailSections = pluginDetailSections.filter((section) => section.placement === 'detail')
const cardSections = pluginDetailSections.filter((section) => section.placement === 'card')
const hasCommentsSection = cardSections.some((section) => section.key === 'comments')
let loadRequestId = 0
// 「评价与留言」卡片的根元素，头部「查看留言」据此滚动定位
let commentsCardEl = null
// 留言是否已完成首次加载；未完成时点击「查看留言」需在加载结束后再校正一次滚动位置
const commentsReady = ref(false)
let scrollToCommentsPending = false

const setSectionRef = (key, el) => {
  if (key === 'comments') commentsCardEl = el
}

// 评分汇总由版本提供（官方版：真实评分；开源版没有评分，始终为 null，头部不显示）
const ratingSummary = computed(() =>
  pluginRatings.enabled ? pluginRatings.summaries[pluginId.value] || null : null
)

const commentsCount = computed(() => {
  if (!hasCommentsSection) return null
  const fields = [
    plugin.value?.commentsCount,
    plugin.value?.comments_count,
    plugin.value?.commentCount,
    plugin.value?.comment_count
  ]
  const count = fields.find((value) => value !== undefined && value !== null)
  if (count === undefined) return loadedCommentsCount.value

  const normalized = Number(count)
  return Number.isFinite(normalized) && normalized >= 0
    ? normalized
    : loadedCommentsCount.value
})

// 本地已安装插件版本号（供版本扩展区块上报评论环境信息，避免 @edition 反向导入 stores/plugins 引发循环依赖）
const installedPluginVersion = computed(() => {
  const pid = String(pluginId.value || '').trim()
  const installedList = Array.isArray(pluginsStore.installedPlugins)
    ? pluginsStore.installedPlugins
    : []
  const localPlugin = pid
    ? installedList.find(
        (item) => item && String(item.pluginId || item.id || '').trim() === pid
      )
    : null
  return String(localPlugin?.version || localPlugin?.currentVersion || '').trim()
})

// 传给版本附加区块的详情页上下文
const sectionContext = computed(() => ({
  pluginId: pluginId.value,
  plugin: plugin.value,
  isInstalled: isInstalled.value,
  isRevoked: isRevoked.value,
  commentsCount: commentsCount.value,
  installedPluginVersion: installedPluginVersion.value
}))

function resetDetailsState() {
  plugin.value = {}
  error.value = ''
  isFavorite.value = false
  hasUpdate.value = false
  updateInfo.value = null
  downloadProgress.value = 0
  downloadPhase.value = ''
  libIndex.value = 0
  libTotal.value = 0
  hotkeyText.value = ''
  loadedCommentsCount.value = 0
  commentsReady.value = false
  scrollToCommentsPending = false
}

const load = async () => {
  const pid = routePluginId.value
  const requestId = ++loadRequestId
  resetDetailsState()

  if (!pid) {
    loading.value = false
    error.value = t('details.pluginIdMissing')
    return
  }

  // 评分汇总后台加载，不阻塞详情显示（失败时由版本记日志，头部不显示评分）
  if (pluginRatings.enabled) {
    Promise.resolve(pluginRatings.load(pid)).catch(() => {})
  }

  // 官方内置应用与随包内置插件（bundledPlugins）直接在首帧同步就绪，无需骨架屏闪烁或远程 API 请求
  const localBuiltin = getOfficialPlugin(pid) || getBundledPluginEntry(pid)
  if (localBuiltin) {
    plugin.value = {
      ...localBuiltin,
      features: Array.isArray(localBuiltin.features) ? localBuiltin.features : [],
      comments: [],
      // 内置插件的截图来自随客户端分发的本地副本，没有就不显示
      screenshots: Array.isArray(localBuiltin.screenshots) ? localBuiltin.screenshots : []
    }
    isFavorite.value = pluginsStore.isFavorite(pid)
    loading.value = false

    // 后台静默预热内置声明式插件脚本，使随后点击“打开”进入具体插件页时零延迟直出
    if (isBundledPlugin(pid)) {
      loadInstalledDeclarativePlugin(pid).catch((prewarmErr) => {
        console.debug('[Details] 预热内置声明式插件未命中:', prewarmErr)
      })
    }
    if (pluginsStore.installedSet.size === 0) {
      pluginsStore.fetchInstalledPlugins().catch((fetchErr) => {
        console.warn('[Details] 同步本地已安装插件列表失败:', fetchErr)
      })
    }
    track('detail_view', pid)
    return
  }

  loading.value = true

  try {
    // 确保 Store 中有最新的本地插件列表
    // 只在首次访问时加载（installedSet 为空）
    // 从列表页跳转或安装完成后，信任 eventsStore 维护的 installedSet 状态
    if (pluginsStore.installedSet.size === 0) {
      await pluginsStore.fetchInstalledPlugins()
    }

    // 并行请求：详情
    const results = await Promise.allSettled([getPluginDetails(pid)])
    if (requestId !== loadRequestId) return

    // 1. 插件详情
    if (results[0].status === 'fulfilled') {
      // 目录不可用时详情来自已安装插件的 plugin.json，其中的 screenshots 只有相对路径，这里只保留可展示的 https 地址
      const detailValue = results[0].value || {}
      const detailBaseUrl = resolveCatalogScreenshotBaseUrl(detailValue)
      const normalizedDetailI18n = normalizeCatalogI18nScreenshots(detailValue.i18n, {
        baseUrl: detailBaseUrl
      })
      plugin.value = {
        ...detailValue,
        ...(normalizedDetailI18n ? { i18n: normalizedDetailI18n } : {}),
        screenshots: normalizeCatalogScreenshots(detailValue.screenshots, { baseUrl: detailBaseUrl })
      }
      if (!normalizedDetailI18n && Object.hasOwn(plugin.value, 'i18n')) {
        delete plugin.value.i18n
      }
      if (!isPluginSupportedOnCurrentPlatform(plugin.value)) {
        error.value = t('details.platformUnsupported')
        loading.value = false
        return
      }
    } else {
      throw results[0].reason
    }

    // 2. 从 Store 获取收藏状态
    isFavorite.value = pluginsStore.isFavorite(pid)

    // 3. 如果插件已安装，检查是否有更新
    if (pluginsStore.installedSet.has(pid)) {
      // 优先使用 Store 中已有的更新信息（列表页批量检查的结果）
      const cachedUpdate = pluginsStore.updateMap[pid]
      if (cachedUpdate && cachedUpdate.hasUpdate) {
        if (cachedUpdate.incompatible) {
          // 不兼容：显示"需升级"而非"更新"
          hasUpdate.value = false
          updateInfo.value = cachedUpdate
        } else {
          hasUpdate.value = true
          updateInfo.value = cachedUpdate
        }
      } else {
        // Store 中没有，单独向后端查询
        try {
          const localPlugin = pluginsStore.installedPlugins.find(
            (p) => String(p.pluginId) === pid
          )
          const localVersion =
            localPlugin?.version || localPlugin?.currentVersion || ''

          // 安装完成事件会先更新 installedSet，完整本地信息稍后才刷新。
          // 此时不能用猜测版本检查更新，否则刚安装的最新版会被误判为需更新。
          if (localVersion) {
            const updateResult = await checkPluginUpdate(pid, {
              current_version: localVersion
            })
            if (updateResult && updateResult.hasUpdate) {
              // 检查兼容性
              const compat = await checkPluginCompat(updateResult)
              if (compat.compatible) {
                hasUpdate.value = true
                updateInfo.value = updateResult
              } else {
                hasUpdate.value = false
                updateInfo.value = {
                  ...updateResult,
                  incompatible: true,
                  incompatReason: compat.reason
                }
              }
            } else {
              hasUpdate.value = false
              updateInfo.value = null
            }
          }
        } catch (e) {
          console.warn('[Details] 更新检测失败，跳过:', e)
        }
      }
    } else {
      hasUpdate.value = false
      updateInfo.value = null
    }

    // 埋点：详情页访问
    track('detail_view', pid)

    // 4. 如果插件已安装，查询快捷键绑定
    if (pluginsStore.installedSet.has(pid)) {
      try {
        await fetchPluginHotkey(pid)
      } catch (e) {
        console.warn('[Details] 查询插件快捷键失败，跳过:', e)
      }
    }
  } catch (e) {
    if (requestId !== loadRequestId) return
    error.value = resolveErrorMessage(e, 'common.unknownError')
    toastError(t('details.loadFailedToast', { reason: error.value }))
  } finally {
    if (requestId === loadRequestId) {
      loading.value = false
    }
  }
}

// 查询插件快捷键绑定
const fetchPluginHotkey = async (pid) => {
  hotkeyText.value = ''
  if (!window.ztools?.trigger) return
  try {
    const result = await window.ztools.trigger.list(pid)
    const triggers = result?.data || result || []
    if (Array.isArray(triggers)) {
      // 查找 hotkey 类型、window 动作模式的触发器
      // Delphi 端返回的结构：action: { mode, target, params }
      const hotkeyTrigger = triggers.find(
        (t) =>
          !getPluginFeatureHotkeyItemByTrigger(t) &&
          t.type === 'hotkey' &&
          (t.action?.mode === 'window' || t.actionMode === 'window')
      )
      if (hotkeyTrigger?.config?.key) {
        hotkeyText.value = hotkeyTrigger.config.key
      }
    }
  } catch (e) {
    console.warn('[Details] 查询插件快捷键失败:', e)
  }
}

// 「评价与留言」卡片的回报：count 为已加载留言数，loaded 表示一次加载结束
const commentsListeners = {
  count: (count) => {
    loadedCommentsCount.value = Number.isFinite(count) && count >= 0 ? count : 0
  },
  loaded: async () => {
    commentsReady.value = true
    if (!scrollToCommentsPending) return
    scrollToCommentsPending = false
    await nextTick()
    scrollCommentsToTop()
  }
}

const scrollCommentsToTop = () => {
  const card = commentsCardEl
  const scrollContainer = card?.closest('main')
  if (!card || !scrollContainer) return

  const cardRect = card.getBoundingClientRect()
  const scrollRect = scrollContainer.getBoundingClientRect()
  scrollContainer.scrollTo({
    top: Math.max(
      0,
      scrollContainer.scrollTop + cardRect.top - scrollRect.top
    ),
    behavior: 'smooth'
  })
}

const showComments = () => {
  if (!hasCommentsSection) return
  // 留言还在加载时，加载完成后卡片高度会变化，等加载回报后再校正一次位置（见 commentsListeners.loaded）
  scrollToCommentsPending = !commentsReady.value
  scrollCommentsToTop()
}

// 通用深链锚点：支持 route.query.section === 'comments' 自动平滑滚动到留言区
watch(
  [() => loading.value, () => route.query.section, () => isPageActive.value, () => route.name],
  async ([isLoading, section, active, name]) => {
    if (!active || isLoading || !hasCommentsSection) return
    if (name && name !== ROUTES.DETAILS.name) return
    if (section !== 'comments') return
    await nextTick()
    showComments()
  },
  { immediate: true }
)

const goBack = () => {
  // 优先使用浏览器历史返回，保留来源页面的状态（如 MyPage 的标签页）
  if (window.history.length > 1) {
    router.back()
  } else {
    // 无历史记录时回退到列表页
    router.push(routeUtils.toListCategory(nav.currentCategory || ''))
  }
}

const open = async () => {
  const pid = pluginId.value
  if (!pid) return

  if (isRevokedAccessBlocked.value) {
    toastError(t('market.cannotLaunch', { reason: revokedReason.value || t('market.revokedDefaultReason') }))
    return
  }

  try {
    const result = await pluginsStore.openPlugin(pid)
    if (result?.isDeclarative) {
      return
    }

    // 检查是否需要导航到详情页（插件已卸载的情况）
    if (result?.action === 'navigate_to_detail') {
      toastWarning(resolveErrorMessage(result, 'details.notInstalledReinstall'))
      // 如果当前不在详情页，则跳转到详情页
      if (
        route.name !== 'details' ||
        route.params.pluginId !== result.pluginId
      ) {
        router.push({
          ...ROUTES.DETAILS,
          params: { pluginId: result.pluginId }
        })
      }
      return
    }

    if (result?.success) {
      toastSuccess(t('details.pluginLaunched'))
    } else {
      toastError(t('details.launchFailed', { reason: resolveErrorMessage(result, 'common.unknownError') }))
    }
  } catch (e) {
    toastError(t('details.launchFailed', { reason: resolveErrorMessage(e, 'common.unknownError') }))
  }
}

const toggleFavorite = async () => {
  try {
    const pid = pluginId.value
    if (!pid) {
      toastError(t('details.pluginIdMissing'))
      return
    }

    await pluginsStore.toggleFavorite(pid)
    // 从 Store 更新收藏状态
    isFavorite.value = pluginsStore.isFavorite(pid)
    toastSuccess(isFavorite.value ? t('market.favoriteAdded') : t('market.favoriteRemoved'))
  } catch (e) {
    if (!onAuthRequired(e)) {
      toastError(t('market.operationFailed', { reason: resolveErrorMessage(e, 'common.unknownError') }))
    }
  }
}

const downloadPlugin = () => installWithFeedback(pluginId.value, async () => {
  if (!(await auth.ensureCanInstall())) return false
  track('plugin_clickinstall', pluginId.value)
  return true
})

const updatePlugin = async () => {
  if (updateInfo.value?.incompatible) {
    toastError(updateInfo.value.incompatReason || t('pluginsStore.versionIncompatible'))
    return
  }
  confirmDialog({
    title: t('details.updateConfirmTitle'),
    content: t('details.updateConfirmContent'),
    okText: t('common.update'),
    cancelText: t('common.cancel'),
    onOk: async () => {
      const pid = pluginId.value

      if (!updateInfo.value) {
        toastError(t('details.noUpdateInfo'))
        return
      }

      try {
        // 标记为下载中并上报用户发起插件更新
        pluginsStore.startDownload(pid)
        track('plugin_update', pid)

        // 使用更新流程（走 plugin_update IPC，Delphi 会先停止旧插件→备份→原子替换）
        await downloadPluginUpdate(pid, updateInfo.value)

        toastSuccess(t('details.updateStarted'))
        // 注意：不在这里清除 hasUpdate / updateInfo
        // 下载完成后由 handleInstallComplete 回调清除，避免按钮提前变成"打开"
      } catch (e) {
        // 出错时清除下载状态
        pluginsStore.endDownload(pid)
        toastError(t('details.updateFailed', { reason: resolveErrorMessage(e, 'common.unknownError') }))
      }
    }
  })
}

const uninstall = async () => {
  if (!canUninstall.value) {
    toastError(t('details.builtinCannotUninstall'))
    return
  }
  if (isBundled.value) {
    toastInfo?.(t('details.manageBundledInSettings'))
    router.push({
      ...ROUTES.ADVANCED_SETTINGS,
      query: { manageBundled: pluginId.value }
    })
    return
  }
  confirmDialog({
    title: t('details.uninstallConfirmTitle'),
    content: t('details.uninstallConfirmContent'),
    okText: t('common.uninstall'),
    cancelText: t('common.cancel'),
    okType: 'danger',
    onOk: async () => {
      const pid = pluginId.value
      try {
        const res = await uninstallPluginNative(pid)
        if (res && res.success) {
          toastSuccess(t('market.uninstallSuccess'))
          // Store will be updated by event, but we can optimistically update here if needed
          // Actually event loop is fast enough.

          if (window.ztools?.events) {
            await window.ztools.events
              .emit('plugin_uninstalled', { pluginId: pid })
              .catch(() => {})
          }
        } else {
          toastError(t('market.uninstallFailed', { reason: resolveErrorMessage(res, 'common.unknownError') }))
        }
      } catch (e) {
        toastError(t('market.uninstallFailed', { reason: resolveErrorMessage(e, 'common.unknownError') }))
      }
    }
  })
}

const createShortcut = async () => {
  if (!isInstalled.value) {
    toastError(t('details.installBeforeShortcut'))
    return
  }
  if (creatingShortcut.value) return

  creatingShortcut.value = true
  try {
    const res = await apiCreateShortcut(pluginId.value)
    if (res && res.success) {
      toastSuccess(t('details.shortcutCreated'))
      // 埋点：创建桌面快捷方式
      track('shortcut_create', pluginId.value)
    } else {
      toastError(t('details.shortcutFailed', { reason: resolveErrorMessage(res, 'common.unknownError') }))
    }
  } catch (e) {
    toastError(t('details.shortcutFailed', { reason: resolveErrorMessage(e, 'common.unknownError') }))
  } finally {
    creatingShortcut.value = false
  }
}

// 导航到高级设置页面并自动打开插件快捷键弹窗并定位当前插件
const setHotkey = () => {
  router.push({
    ...ROUTES.ADVANCED_SETTINGS,
    query: {
      openPluginHotkey: 'true',
      ...(pluginId.value ? { pluginId: pluginId.value } : {})
    }
  })
}

// 事件处理函数
const handleDownloadProgress = (envelope) => {
  if (!isPageActive.value) return
  try {
    const payload = envelope?.payload || {}
    const pid = payload.pluginId
    if (String(pid) === pluginId.value) {
      downloadProgress.value = payload.percent || 0
      // 处理依赖库安装阶段
      if (payload.phase === 'library') {
        downloadPhase.value = 'library'
        libIndex.value = payload.libIndex || 0
        libTotal.value = payload.libTotal || 0
      }
    }
  } catch (e) {
    console.error('处理下载进度事件失败:', e)
  }
}

const handleInstallComplete = async (envelope) => {
  if (!isPageActive.value) return
  try {
    const payload = envelope?.payload || {}
    if (!pluginsStore.acceptsInstallEvent(payload)) return
    const pid = payload.pluginId

    if (String(pid) === pluginId.value) {
      downloadProgress.value = 0
      downloadPhase.value = ''
      libIndex.value = 0
      libTotal.value = 0

      if (payload.success) {
        // 如果是更新完成，清除更新状态，让按钮从"更新"变为"打开"
        if (payload.isUpdate) {
          hasUpdate.value = false
          updateInfo.value = null
        }
        toastSuccess(payload.isUpdate ? t('details.updateSuccess') : t('details.installSuccess'))
        // eventsStore 已经通过 onInstallComplete 更新了 installedSet 和 downloadingSet
        // 无需再次调用 fetchInstalledPlugins，避免竞态条件
        // isInstalled 和 downloading 计算属性会自动响应状态变化
      } else {
        const reason = resolveErrorMessage(payload, 'common.unknownError')
        toastError(payload.isUpdate ? t('details.updateFailed', { reason }) : t('market.installFailed', { reason }))
      }
    }
  } catch (e) {
    console.error('处理安装完成事件失败:', e)
  }
}

onMounted(async () => {
  try {
    if (window.ztools && window.ztools.events) {
      // 仍然需要订阅下载进度，因为目前 eventsStore 没有分发这个高频事件
      window.ztools.events.subscribe('plugin_download_progress').catch(() => {})
      window.ztools.events.on(
        'plugin_download_progress',
        handleDownloadProgress
      )

      // 其他事件由 eventsStore 统一订阅，但我们这里需要处理页面特定的逻辑（如关闭下载状态）
      // 我们可以监听 eventsStore 的状态，或者简单地继续监听全局事件（因为 on 是多播的）
      // 为了减少重复订阅开销，subscribe 只需要做一次（eventsStore 做了），但 on 需要每个组件自己做
      window.ztools.events.on('plugin_install_complete', handleInstallComplete)
    }
  } catch (e) {
    console.error('订阅插件事件失败:', e)
  }
})

watch(
  [() => route.name, () => route.params.pluginId],
  ([name, nextPluginId], prev) => {
    if (!isPageActive.value) return
    if (name && name !== ROUTES.DETAILS.name) return
    const normalized = String(nextPluginId || '')
    if (prev && normalized === currentDetailsPluginId.value && Object.keys(plugin.value || {}).length > 0) return
    currentDetailsPluginId.value = normalized
    load()
  },
  { immediate: true }
)

onActivated(() => {
  isPageActive.value = true
  if (route.name && route.name !== ROUTES.DETAILS.name) return
  const normalized = String(route.params.pluginId || '')
  if (normalized !== currentDetailsPluginId.value) {
    currentDetailsPluginId.value = normalized
    load()
  }
})

onDeactivated(() => {
  isPageActive.value = false
})

onBeforeUnmount(() => {
  isPageActive.value = false
  try {
    if (window.ztools && window.ztools.events) {
      window.ztools.events.off(
        'plugin_download_progress',
        handleDownloadProgress
      )
      window.ztools.events.off('plugin_install_complete', handleInstallComplete)
    }
  } catch (e) {
    console.error('取消订阅插件事件失败:', e)
  }
})
</script>

<template>
  <div class="details-page rc-page">
    <!-- 返回按钮 -->
    <div class="back-nav">
      <button class="back-btn" @click="goBack">
        <ArrowLeftIcon  />
        <span>{{ t('common.back') }}</span>
      </button>
    </div>

    <!-- 加载中骨架屏 -->
    <div v-if="loading" class="skeleton-container">
      <div class="skeleton-header">
        <div class="skeleton-icon"></div>
        <div class="skeleton-info">
          <div class="skeleton-title"></div>
          <div class="skeleton-subtitle"></div>
        </div>
      </div>
      <div class="skeleton-stats">
        <div v-for="i in 5" :key="i" class="skeleton-stat"></div>
      </div>
      <div class="skeleton-content"></div>
    </div>

    <!-- 错误状态 -->
    <div v-else-if="error" class="error-container">
      <div class="error-icon">
        <TriangleAlertIcon  />
      </div>
      <h3 class="error-title">{{ t('details.loadFailed') }}</h3>
      <p class="error-message">{{ error }}</p>
      <RcButton variant="primary" size="md" class="retry-btn" :icon="RotateCwIcon" @click="load">{{ t('common.retry') }}</RcButton>
    </div>

    <!-- 正常内容 -->
    <div v-else>
      <section class="detail-card detail-overview" data-section="detail">
        <PluginDetailHeader
          :plugin="plugin"
          :isInstalled="isInstalled"
          :isBundled="isBundled"
          :canUninstall="canUninstall"
          :canCreateShortcut="canCreateShortcut"
          :hasUpdate="hasUpdate"
          :downloading="downloading"
          :installFailed="installFailed"
          :installError="installError"
          :isRevoked="isRevoked"
          :allowRevokedOpen="allowRevokedOpen"
          :revokedReason="revokedReason"
          :isFavorite="isFavorite"
          :downloadProgress="downloadProgress"
          :downloadPhase="downloadPhase"
          :libIndex="libIndex"
          :libTotal="libTotal"
          :updateInfo="updateInfo"
          :hotkeyText="hotkeyText"
          :creatingShortcut="creatingShortcut"
          :commentsCount="commentsCount"
          :ratingSummary="ratingSummary"
          @open="open"
          @update="updatePlugin"
          @uninstall="uninstall"
          @download="downloadPlugin"
          @toggle-favorite="toggleFavorite"
          @create-shortcut="createShortcut"
          @set-hotkey="setHotkey"
          @show-comments="showComments"
        />
        <PluginDescription :description="getLocalizedPluginDescription(plugin)" />
        <p v-if="usageExample" class="usage-example">
          <span class="usage-label">{{ t('details.usageExample') }}</span>
          <span class="usage-command">{{ usageExample.command }}</span>
          <span>{{ usageExample.explanation }}</span>
        </p>
        <PluginScreenshots :screenshots="localizedScreenshots" />
        <component
          :is="section.component"
          v-for="section in detailSections"
          :key="section.key"
          v-bind="section.props(sectionContext)"
        />
      </section>

      <!-- 版本附加的独立卡片（官方版：评价与留言；开源版没有） -->
      <section
        v-for="section in cardSections"
        :key="section.key"
        :ref="(el) => setSectionRef(section.key, el)"
        class="detail-card"
        :data-section="section.key"
      >
        <component
          :is="section.component"
          v-bind="section.props(sectionContext)"
          v-on="section.key === 'comments' ? commentsListeners : {}"
        />
      </section>
    </div>
  </div>
</template>

<style scoped>
.details-page {
  color: var(--rc-text-primary);
}

/* 返回导航 */
.back-nav {
  margin-bottom: 12px;
}

.back-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 12px;
  background: var(--rc-kbd-bg);
  border: none;
  border-radius: var(--rc-radius-sm);
  font-size: var(--rc-fs-small);
  color: var(--rc-text-secondary);
  cursor: pointer;
  transition: all var(--rc-dur-slow) ease;
}

.back-btn:focus-visible {
  outline: none;
  box-shadow: var(--rc-focus-ring);
}

.back-btn:hover {
  background: var(--rc-surface-active);
  color: var(--rc-text-primary);
}

/* 骨架屏 */
.skeleton-container {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.skeleton-header {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 16px;
  background: var(--rc-surface);
  border: 1px solid var(--rc-border);
  border-radius: var(--rc-radius-lg);
}

.skeleton-icon {
  width: 72px;
  height: 72px;
  border-radius: var(--rc-radius-xl);
  background: linear-gradient(90deg, var(--rc-surface-subtle) 25%, var(--rc-surface-active) 50%, var(--rc-surface-subtle) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
}

.skeleton-info {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.skeleton-title {
  width: 40%;
  height: 24px;
  border-radius: var(--rc-radius-sm);
  background: linear-gradient(90deg, var(--rc-surface-subtle) 25%, var(--rc-surface-active) 50%, var(--rc-surface-subtle) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
}

.skeleton-subtitle {
  width: 60%;
  height: 16px;
  border-radius: var(--rc-radius-xs);
  background: linear-gradient(90deg, var(--rc-surface-subtle) 25%, var(--rc-surface-active) 50%, var(--rc-surface-subtle) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
}

.skeleton-stats {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 12px;
  padding: 0 24px;
}

.skeleton-stat {
  height: 60px;
  border-radius: var(--rc-radius-lg);
  background: linear-gradient(90deg, var(--rc-surface-subtle) 25%, var(--rc-surface-active) 50%, var(--rc-surface-subtle) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
}

.skeleton-content {
  height: 300px;
  border-radius: var(--rc-radius-lg);
  background: linear-gradient(90deg, var(--rc-surface-subtle) 25%, var(--rc-surface-active) 50%, var(--rc-surface-subtle) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
}

@keyframes shimmer {
  0% {
    background-position: -200% 0;
  }
  100% {
    background-position: 200% 0;
  }
}

/* 错误状态 */
.error-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 32px 16px;
  background: var(--rc-surface);
  border: 1px solid var(--rc-border);
  border-radius: var(--rc-radius-lg);
  text-align: center;
}

.error-icon {
  width: 64px;
  height: 64px;
  border-radius: 50%;
  background: var(--rc-error-subtle);
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--rc-fs-display); /* 图标字形尺寸 */
  color: var(--rc-error);
  margin-bottom: 20px;
}

.error-title {
  font-size: var(--rc-fs-title-md);
  font-weight: 600;
  color: var(--rc-text-primary);
  margin: 0 0 8px;
}

.error-message {
  font-size: var(--rc-fs-body);
  color: var(--rc-text-secondary);
  margin: 0 0 20px;
}

/* 内容卡片：插件详情卡与版本附加的独立卡片，垂直排列（与头部卡同圆角、同内边距、同间距） */
.detail-card {
  background: var(--rc-surface);
  border: 1px solid var(--rc-border);
  border-radius: var(--rc-radius-lg);
  padding: 20px;
}

.detail-card + .detail-card {
  margin-top: 12px;
}

.detail-overview {
  display: grid;
  gap: 16px;
}

.usage-example {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  margin: 0;
  color: var(--rc-text-secondary);
  font-size: var(--rc-fs-body);
}

.usage-label {
  color: var(--rc-text-muted);
  font-size: var(--rc-fs-small);
}

.usage-command {
  color: var(--rc-text-primary);
  font-weight: 600;
}

/* 响应式 */
@media (max-width: 600px) {
  .skeleton-stats {
    grid-template-columns: repeat(2, 1fr);
  }
}
</style>
