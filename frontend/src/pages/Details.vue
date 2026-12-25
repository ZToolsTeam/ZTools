<script setup>
import { RcButton } from '@/components/base'
import { confirmDialog } from '@/utils/confirmDialog'
import { ArrowLeftIcon, RotateCwIcon, TriangleAlertIcon } from '@lucide/vue'
import { ref, watch, inject, onMounted, onActivated, onDeactivated, onBeforeUnmount, computed, nextTick } from 'vue'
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

// 滚动容器归主布局管，这里只问当前位置是不是返回时恢复的
const mainScroll = inject('mainScroll', null)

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

const isFavorite = computed(() => pluginsStore.isFavorite(pluginId.value))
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

// 详情来自目录条目；目录不可用时来自已安装插件的 plugin.json，其中的 screenshots 只有相对路径，这里只保留可展示的 https 地址
const toDisplayDetail = (detail) => {
  const source = detail || {}
  const baseUrl = resolveCatalogScreenshotBaseUrl(source)
  const normalizedI18n = normalizeCatalogI18nScreenshots(source.i18n, { baseUrl })
  const next = {
    ...source,
    screenshots: normalizeCatalogScreenshots(source.screenshots, { baseUrl })
  }
  if (normalizedI18n) next.i18n = normalizedI18n
  else delete next.i18n
  return next
}

// 目录条目经接口整理后一定带 downloadUrl（已下架的为空串）；没有这个字段，说明目录不可用、
// 接口改用已安装插件的 plugin.json 作答，里面没有截图地址、大小和安装量
const isCatalogDetail = (detail) => Boolean(detail) && Object.hasOwn(detail, 'downloadUrl')

// 目录里已有该插件时先显示出来，不让首屏等远程返回；当前系统不支持的不预览，由请求结果决定显示什么
const showPreview = async (pid, isCurrent) => {
  let entry = pluginsStore.getCatalogEntry(pid)
  if (!entry) {
    // 冷启动直接进入详情页时内存里还没有目录，改读本地快照
    try {
      await pluginsStore.ensureLocalCatalog()
    } catch (e) {
      console.warn('[Details] 读取本地插件目录失败，等待详情接口返回:', e)
      return
    }
    // 等待期间可能切换了插件，或者详情已经先返回
    if (!isCurrent() || !loading.value || plugin.value.pluginId) return
    entry = pluginsStore.getCatalogEntry(pid)
  }
  if (!entry || !isPluginSupportedOnCurrentPlatform(entry)) return
  plugin.value = toDisplayDetail(entry)
  loading.value = false
}

const load = async () => {
  const pid = routePluginId.value
  const requestId = ++loadRequestId
  const isCurrent = () => requestId === loadRequestId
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
    // 内置插件同样可以绑快捷键；更新随客户端走，不用查
    if (isInstalled.value) void fetchPluginHotkey(pid, () => isCurrent() && isInstalled.value)
    track('detail_view', pid)
    return
  }

  loading.value = true

  try {
    // 详情请求立即发出；用 allSettled 包住，下面等本地安装列表时它先失败也不会变成未处理的拒绝
    const detailRequest = Promise.allSettled([getPluginDetails(pid)])

    // 确保 Store 中有最新的本地插件列表
    // 只在首次访问时加载（installedSet 为空）
    // 从列表页跳转或安装完成后，信任 eventsStore 维护的 installedSet 状态
    if (pluginsStore.installedSet.size === 0) {
      await pluginsStore.fetchInstalledPlugins()
      if (!isCurrent()) return
    }

    // 先显示目录里已有的内容，请求返回后再更新
    const previewReady = showPreview(pid, isCurrent)
    const installedState = loadInstalledState(pid, isCurrent)
    const [detail] = await detailRequest

    // 断网、超时等拿不到新目录时保留已显示的内容；目录明确没有这个插件时不能再展示旧内容
    const catalogUnavailable =
      !isCatalogDetail(detail.value) &&
      !detail.value?.notInCatalog &&
      detail.reason?.code !== 'PLUGIN_NOT_IN_CATALOG'
    // 断网时请求可能比读本地目录更早返回，等它读完再判断有没有可以保留的内容
    if (catalogUnavailable) await previewReady
    if (!isCurrent()) return

    if (catalogUnavailable && plugin.value.pluginId) {
      console.warn('[Details] 插件目录暂不可用，继续显示本地目录中的内容:', detail.reason || '')
    } else if (detail.status === 'rejected') {
      throw detail.reason
    } else {
      plugin.value = toDisplayDetail(detail.value)
      if (!isPluginSupportedOnCurrentPlatform(plugin.value)) {
        error.value = t('details.platformUnsupported')
        return
      }
    }

    // 埋点：详情页访问
    track('detail_view', pid)

    // 没有预览时等更新与快捷键一起就绪再显示，避免主按钮从「打开」跳成「更新」
    await installedState
  } catch (e) {
    if (!isCurrent()) return
    plugin.value = {}
    error.value = resolveErrorMessage(e, 'common.unknownError')
    toastError(t('details.loadFailedToast', { reason: error.value }))
  } finally {
    if (isCurrent()) {
      loading.value = false
    }
  }
}

// 已安装插件的可用更新与快捷键：只取决于本机安装状态，与详情请求同时进行；失败只记日志，不影响页面显示
const loadInstalledState = async (pid, isCurrent) => {
  // 查询期间插件可能被卸载，晚到的结果同样作废
  const isValid = () => isCurrent() && pluginsStore.installedSet.has(pid)
  if (!isValid()) return
  await Promise.all([loadPluginUpdate(pid, isValid), fetchPluginHotkey(pid, isValid)])
}

const loadPluginUpdate = async (pid, isValid) => {
  // 优先使用 Store 中已有的更新信息（列表页批量检查的结果）；不兼容时显示"需升级"而非"更新"
  const cachedUpdate = pluginsStore.updateMap[pid]
  if (cachedUpdate?.hasUpdate) {
    hasUpdate.value = !cachedUpdate.incompatible
    updateInfo.value = cachedUpdate
    return
  }

  // Store 中没有，单独查询
  try {
    const localPlugin = pluginsStore.installedPlugins.find(
      (p) => String(p.pluginId) === pid
    )
    const localVersion =
      localPlugin?.version || localPlugin?.currentVersion || ''

    // 安装完成事件会先更新 installedSet，完整本地信息稍后才刷新。
    // 此时不能用猜测版本检查更新，否则刚安装的最新版会被误判为需更新。
    if (!localVersion) return
    const updateResult = await checkPluginUpdate(pid, {
      current_version: localVersion
    })
    if (!updateResult?.hasUpdate) return

    // 检查兼容性
    const compat = await checkPluginCompat(updateResult)
    if (!isValid()) return
    hasUpdate.value = Boolean(compat.compatible)
    updateInfo.value = compat.compatible
      ? updateResult
      : { ...updateResult, incompatible: true, incompatReason: compat.reason }
  } catch (e) {
    console.warn('[Details] 更新检测失败，跳过:', e)
  }
}

// 查询插件快捷键绑定；拿到结果才替换，重查失败时保留原来的显示
const fetchPluginHotkey = async (pid, isValid) => {
  if (!window.ztools?.trigger) return
  try {
    const result = await window.ztools.trigger.list(pid)
    if (!isValid()) return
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
      hotkeyText.value = hotkeyTrigger?.config?.key || ''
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
    const shouldScrollToComments = scrollToCommentsPending
    scrollToCommentsPending = false
    await nextTick()
    if (shouldScrollToComments) scrollCommentsToTop()
    // 返回到这里时留言还没加载，页面不够高、放不回离开前的位置，现在补上
    else mainScroll?.finishRestore()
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

// 通用深链锚点：支持 route.query.section === 'comments' 自动平滑滚动到留言区。
// 目录里已有的插件不经过加载状态就显示，接连打开两个插件的留言时要靠插件 ID 的变化触发
watch(
  [() => loading.value, () => route.query.section, () => isPageActive.value, () => route.name, routePluginId],
  async ([isLoading, section, active, name]) => {
    if (!active || isLoading || !hasCommentsSection) return
    if (name && name !== ROUTES.DETAILS.name) return
    if (section !== 'comments') return
    // 从插件或设置页返回时已经回到离开前的位置，不再跳去留言区
    if (mainScroll?.isRestored()) return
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
    toastSuccess(pluginsStore.isFavorite(pid) ? t('market.favoriteAdded') : t('market.favoriteRemoved'))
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
  const isReturning = !isPageActive.value
  isPageActive.value = true
  if (route.name && route.name !== ROUTES.DETAILS.name) return
  const normalized = String(route.params.pluginId || '')
  if (normalized !== currentDetailsPluginId.value) {
    currentDetailsPluginId.value = normalized
    load()
    return
  }
  // 可能刚在设置页改过快捷键；同一个插件不会重新加载，绑定单独重查
  if (isReturning && isInstalled.value) {
    const requestId = loadRequestId
    void fetchPluginHotkey(normalized, () => requestId === loadRequestId && isInstalled.value)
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

    <!-- 加载中骨架屏：与「插件详情」卡片同结构、同尺寸（头部、介绍、截图），内容到达时不跳动 -->
    <div v-if="loading" class="skeleton-container detail-card detail-overview" aria-hidden="true">
      <div class="skeleton-header">
        <span class="skeleton-block skeleton-icon"></span>
        <span class="skeleton-info">
          <span class="skeleton-block skeleton-title"></span>
          <span class="skeleton-block skeleton-meta"></span>
        </span>
        <span class="skeleton-actions">
          <span class="skeleton-block skeleton-action"></span>
          <span class="skeleton-block skeleton-action is-icon-only"></span>
        </span>
      </div>
      <span class="skeleton-block skeleton-text"></span>
      <div class="skeleton-shots">
        <span v-for="i in 2" :key="i" class="skeleton-block skeleton-shot"></span>
      </div>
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

/* 骨架屏：外框沿用 .detail-card / .detail-overview，这里只有占位块的尺寸 */
.skeleton-block {
  display: block;
  border-radius: var(--rc-radius-xs);
  background: linear-gradient(90deg, var(--rc-surface-subtle) 25%, var(--rc-surface-active) 50%, var(--rc-surface-subtle) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
}

.skeleton-header {
  display: flex;
  align-items: center;
  gap: 16px;
}

.skeleton-icon {
  flex-shrink: 0;
  width: 64px;
  height: 64px;
  /* 与 RcSquircle 一致：圆角为边长的 28% */
  border-radius: 28%;
}

/* 占位条比文字矮，上下外边距补足到标题 28px、元信息 20px 的行高 */
.skeleton-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.skeleton-title {
  width: 40%;
  max-width: 200px;
  height: 18px;
  margin: 5px 0;
}

.skeleton-meta {
  width: 70%;
  max-width: 340px;
  height: 12px;
  margin: 4px 0;
}

.skeleton-actions {
  flex-shrink: 0;
  display: flex;
  gap: 8px;
}

.skeleton-action {
  width: 76px;
  height: 32px;
  border-radius: var(--rc-radius-md);
}

.skeleton-action.is-icon-only {
  width: 32px;
}

.skeleton-text {
  width: 80%;
  height: 12px;
  margin: 4px 0;
}

.skeleton-shots {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 16px;
}

.skeleton-shot {
  aspect-ratio: 16 / 10;
  border-radius: var(--rc-radius-md);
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

/* 窄窗口下截图与头部的排布跟随真实内容 */
@media (max-width: 640px) {
  .skeleton-shots {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 600px) {
  .skeleton-header {
    flex-direction: column;
  }

  .skeleton-info {
    align-items: center;
    align-self: stretch;
  }
}
</style>
