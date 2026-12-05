<template>
  <div class="h-full flex flex-col overflow-hidden bg-[var(--rc-canvas)] text-[var(--rc-text-primary)] select-none">
    <!-- 顶部一体化可拖拽窗口标题与面包屑栏 (自动避让 Windows 原生最小化/最大化/关闭按钮区) -->
    <div
      class="flex items-center justify-between border-b border-[var(--rc-border)] bg-[var(--rc-head)] backdrop-blur-xl flex-shrink-0"
      :style="{
        // 标题栏高度与主进程 MAIN/POPOUT_TITLE_BAR_HEIGHT 一致：主窗口 52px、独立窗口 42px，系统按钮才能垂直居中
        height: effectiveIsPopout ? '42px' : '52px',
        // macOS 红绿灯位于左侧（x=18，3×12px + 2×8px），需要留出空间
        paddingLeft: isMacPlatform ? '86px' : '14px',
        paddingRight: isWindowsPlatform ? '142px' : '14px',
        WebkitAppRegion: 'drag'
      }"
    >
      <!--
        面包屑：主窗口内嵌态展示「← 返回工作台 / 插件名 / 子页面标题」，强化主窗口子页心智，避免误点右上角系统关闭按钮；
        独立窗口态只展示插件名 / 子页面标题，Esc 提示在底栏显示一处。
      -->
      <nav class="flex items-center gap-2 min-w-0" :aria-label="t('declarativePage.breadcrumbAria')" style="-webkit-app-region: no-drag">
        <button
          v-if="!effectiveIsPopout"
          type="button"
          class="declarative-header-back-btn flex items-center gap-1.5 px-2 py-1 -ml-1 rounded-lg text-xs font-medium text-[var(--rc-text-secondary)] hover:text-[var(--rc-text-primary)] hover:bg-[var(--rc-surface-hover)] transition-colors cursor-pointer flex-shrink-0 whitespace-nowrap"
          :title="t('declarative.footer.backToWorkspaceTitle')"
          data-decl-header-back
          @click="goBack"
        >
          <ArrowLeftIcon class="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
          <span>{{ t('declarative.footer.backToWorkspace') }}</span>
        </button>
        <span
          v-if="!effectiveIsPopout && headerPluginMeta"
          class="text-[var(--rc-text-faint)] flex-shrink-0"
          aria-hidden="true"
        >/</span>
        <div v-if="headerPluginMeta" class="flex items-center gap-2 min-w-0">
          <RcSquircle :glyph="resolvePluginGlyph(headerPluginMeta.pluginId || headerPluginMeta.id || targetPluginId)" :fallback-glyph="resolveKeywordGlyph(getLocalizedPluginName(headerPluginMeta))" :size="22" />
          <span class="text-sm font-semibold text-[var(--rc-text-primary)] truncate" :title="headerPluginMeta.featureExplain || getLocalizedPluginName(headerPluginMeta)">{{ getLocalizedPluginName(headerPluginMeta) }}</span>
        </div>
        <template v-if="viewTitle">
          <span class="text-[var(--rc-text-faint)] flex-shrink-0" aria-hidden="true">/</span>
          <span class="text-sm text-[var(--rc-text-secondary)] truncate" data-decl-page-subtitle>{{ viewTitle }}</span>
        </template>
      </nav>

      <div class="flex items-center gap-2 flex-shrink-0" style="-webkit-app-region: no-drag">
        <!-- 主窗口模式：提供【独立窗口弹出】按钮 (携带当前搜索/筛选状态无缝接力) -->
        <button
          v-if="!effectiveIsPopout && headerPluginMeta"
          type="button"
          class="declarative-popout-btn flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium text-[var(--rc-text-secondary)] hover:text-[var(--rc-text-primary)] hover:bg-[var(--rc-surface-hover)] border border-[var(--rc-border)] transition-all cursor-pointer whitespace-nowrap"
          :title="popoutTooltip"
          @click="handlePopout"
        >
          <ExternalLinkIcon class="w-3.5 h-3.5" aria-hidden="true" />
          <span>{{ t('declarativePage.popout') }}</span>
        </button>

        <!-- 独立窗口模式：提供【窗口置顶】与【收回工作台】控制 -->
        <template v-if="effectiveIsPopout">
          <button
            type="button"
            class="declarative-pin-btn flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-all border cursor-pointer whitespace-nowrap"
            :class="isAlwaysOnTop
              ? 'bg-[var(--rc-warning-subtle)] text-[var(--rc-warning)] border-[var(--rc-border)]'
              : 'bg-[var(--rc-surface-hover)] text-[var(--rc-text-secondary)] hover:text-[var(--rc-text-primary)] hover:bg-[var(--rc-surface-hover)] border-[var(--rc-border)]'"
            :title="t('declarativePage.alwaysOnTopTooltip')"
            @click="toggleAlwaysOnTop"
          >
            <PinIcon class="text-[length:var(--rc-fs-caption)]" />
            <span>{{ isAlwaysOnTop ? t('declarativePage.pinnedTop') : t('declarativePage.pinTop') }}</span>
          </button>

          <button
            type="button"
            class="declarative-dock-btn flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium text-[var(--rc-text-secondary)] hover:text-[var(--rc-text-primary)] hover:bg-[var(--rc-surface-hover)] border border-[var(--rc-border)] transition-all cursor-pointer whitespace-nowrap"
            :title="t('declarativePage.dockBackTooltip')"
            @click="dockBackToMain"
          >
            <span>{{ t('declarativePage.dockBack') }}</span>
          </button>
        </template>
      </div>
    </div>

    <!-- 主体区域：声明式统一渲染器 (零外边距占满视口) -->
    <div class="flex-1 overflow-hidden p-2 bg-[var(--rc-canvas)]">
      <!-- 独立窗口取交接状态期间（≤ 2 秒，与插件加载并行）先不挂载，避免插件用初始值渲染一帧再被替换 -->
      <template v-if="plugin && plugin.command && !handoffPending">
        <DeclarativeView
          ref="declarativeViewRef"
          :key="`${targetPluginId}:${targetFeatureCode}:${handoffMountKey}`"
          :rootComponent="plugin.command"
          :hideRootTitle="true"
          :isPopout="effectiveIsPopout"
          :initialSnapshot="initialSnapshot"
          :initialPopoutState="handoffSeed"
          :hostTitleBar="true"
          @exit="handleExit"
          @title-change="onViewTitleChange"
        />
      </template>

      <!-- 异步加载过渡占位：保持与画布同底色，杜绝在加载期间闪出警告图标或未找到报错卡片 -->
      <div
        v-else-if="loadingDynamic || handoffPending"
        data-test="declarative-loading-placeholder"
        class="h-full w-full bg-[var(--rc-canvas)]"
      />

      <!-- 异常状态处理 (Beyond Happy Path: 非法或不存在的插件ID) -->
      <DeclEmptyState
        v-else
        class="bg-[var(--rc-surface)] rounded-2xl border border-[var(--rc-border)]"
        :title="errorTitle"
        :description="errorDescription"
      >
        <template #icon>
          <TriangleAlertIcon class="w-5 h-5" aria-hidden="true" />
        </template>
        <template v-if="loadError && !unsupportedOfficial && !hiddenPlugin" #description>
          {{ t('declarativePage.errorNotFoundDesc', { id: targetPluginId || pluginId }) }}
          <span class="block mt-2 font-mono text-[var(--rc-error)] break-all">{{ loadError }}</span>
        </template>
        <button
          type="button"
          class="declarative-error-back-btn h-8 px-3.5 rounded-[var(--rc-radius-md)] text-xs font-medium bg-[var(--rc-surface-hover)] hover:bg-[var(--rc-surface-active)] text-[var(--rc-text-primary)] border border-[var(--rc-border)] transition-colors cursor-pointer"
          @click="goBack"
        >
          {{ t('declarativePage.backToMyPlugins') }}
        </button>
      </DeclEmptyState>
    </div>
  </div>
</template>

<script setup>
import { ArrowLeftIcon, ExternalLinkIcon, PinIcon, TriangleAlertIcon } from '@lucide/vue'
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { getActivePinia } from 'pinia'
import { useNavStore } from '@/stores/nav'
import { useUIStore } from '@/stores/ui'
import { getOfficialPlugin } from '@/utils/officialPlugins'
import { isPluginVisible, resolveTargetFeatureCode, resolveTargetPluginId } from '@/utils/pluginVisibility'
import { isPluginSupportedOnCurrentPlatform, isMacOS, isWindows, shortcutLabel } from '@/utils/platform'
import { useKeymap, KEYMAP_SCOPES, isModalOpen } from '@/utils/keymap'
import { SHELL_SHORTCUTS, matchesShellShortcut } from '@/utils/shellShortcuts'
import { getCachedDeclarativePlugin, loadInstalledDeclarativePlugin } from '@/utils/declarativePluginLoader'
import DeclarativeView from '@/declarative/DeclarativeView.vue'
import DeclEmptyState from '@/declarative/components/DeclEmptyState.vue'
import { RcSquircle } from '@/components/base'
import { resolveKeywordGlyph, resolvePluginGlyph } from '@/utils/brandIcons'
import { ROUTES, routeUtils } from '@/router/routes'
import { useHostWindowApi } from '@/composables/useHostWindowApi'
import { getBundledPluginEntry } from '@/utils/bundledPlugins'
import { useDeclarativePluginSession } from '@/declarative/composables/useDeclarativePluginSession'
import { isHandoffId, requestPopoutWindow, takePopoutHandoff } from '@/declarative/popoutHandoff'
import { track } from '@edition'
import { useAppI18n } from '@/i18n'
import { getLocalizedPluginName } from '@/utils/pluginI18n'
import { resolveErrorMessage } from '@/utils/errorMessage'

const { t, locale } = useAppI18n()

// 宿主窗口控制（弹出窗口调整尺寸、置顶），经 composable 访问，页面不直接依赖 api 层
const nativeWin = useHostWindowApi()

defineOptions({
  name: 'DeclarativePage'
})

const props = defineProps({
  pluginId: {
    type: String,
    default: ''
  },
  isPopout: {
    type: Boolean,
    default: false
  }
})

const route = useRoute()
const router = useRouter()

const declarativeViewRef = ref(null)
const dynamicPlugin = ref(null)
const loadingDynamic = ref(false)
// 结构化记录加载异常，避免切语时固化旧语言的报错文案
const loadErrorState = ref(null)
const loadError = computed(() => {
  void locale.value
  const state = loadErrorState.value
  if (!state) return ''
  if (state.type === 'key') {
    return state.params ? t(state.key, state.params) : t(state.key)
  }
  if (state.type === 'unsupported') {
    const meta = getOfficialPlugin(state.id) || getBundledPluginEntry(state.id)
    return t('declarativePage.unsupportedPluginDesc', { name: getLocalizedPluginName(meta) || state.id })
  }
  return resolveErrorMessage(state.rawError, state.fallbackKey || 'declarativePage.dynamicLoadFailed')
})
const isAlwaysOnTop = ref(false)
const isMacPlatform = computed(() => isMacOS())
const isWindowsPlatform = computed(() => isWindows())

const effectiveIsPopout = computed(() => {
  return Boolean(
    props.isPopout ||
    route?.name === 'popout' ||
    route?.query?.popout === '1'
  )
})

const initialSnapshot = computed(() => {
  const q = route?.query
  if (!q || typeof q !== 'object') return null
  const searchText = typeof q.q === 'string' ? q.q : ''
  const segmentedValue = typeof q.seg === 'string' ? q.seg : ''
  const dropdownValue = typeof q.drop === 'string' ? q.drop : ''
  const selectedId = typeof q.sel === 'string' ? q.sel : ''
  if (!searchText && !segmentedValue && !dropdownValue && !selectedId) {
    return null
  }
  return { searchText, segmentedValue, dropdownValue, selectedId }
})

// 悬停提示展示当前平台规范键帽文案，随语言与常用快捷键修改/清空响应更新
const popoutShortcutText = computed(() => {
  void locale.value
  return SHELL_SHORTCUTS.POPOUT_WINDOW ? shortcutLabel(SHELL_SHORTCUTS.POPOUT_WINDOW) : ''
})
const popoutTooltip = computed(() =>
  popoutShortcutText.value
    ? t('declarativePage.popoutTooltip', { shortcut: popoutShortcutText.value })
    : t('declarativePage.popoutTooltipNoShortcut')
)

// 宿主保留热键：优先于声明式插件自身的快捷键注册，防止插件冲突阻塞独立窗口弹出
useKeymap(KEYMAP_SCOPES.HOST_RESERVED, {
  onKeyDown: (_event, { combo }) => {
    if (!matchesShellShortcut(combo, 'POPOUT_WINDOW')) return false
    if (isModalOpen()) return false
    if (effectiveIsPopout.value) return true
    if (!plugin.value) return false
    handlePopout()
    return true
  }
})

onMounted(() => {
  if (getActivePinia()) {
    useUIStore().focusDeclarative()
  }
})

onUnmounted(() => {
  if (getActivePinia()) {
    useUIStore().restoreFocusAfterDeclarative()
  }
})

const rawRequestedPluginId = computed(() => {
  return String(props.pluginId || route?.params?.pluginId || '').trim()
})

const targetPluginId = computed(() => {
  // 已合并进内置插件的旧插件（如 notes → memo）直接显示保留的那个；测试模式本地已部署原下架插件时直开原插件
  return resolveTargetPluginId(rawRequestedPluginId.value)
})

const targetFeatureCode = computed(() => {
  const explicit = typeof route?.query?.feature === 'string' ? route.query.feature.trim() : ''
  return resolveTargetFeatureCode(rawRequestedPluginId.value, explicit)
})

// 直接打开路由（旧快捷方式、历史记录）也要拦住当前系统上不能工作的插件
const unsupportedOfficial = computed(() => {
  if (loadErrorState.value?.type === 'unsupported') return true
  const official = getOfficialPlugin(targetPluginId.value) || getBundledPluginEntry(targetPluginId.value)
  return Boolean(official && !isPluginSupportedOnCurrentPlatform(official))
})

const hiddenPlugin = computed(() => Boolean(targetPluginId.value) && !isPluginVisible(targetPluginId.value))

const plugin = computed(() => {
  if (unsupportedOfficial.value || hiddenPlugin.value) return null
  return getOfficialPlugin(targetPluginId.value) || dynamicPlugin.value
})

// 当前显示的已安装声明式插件持有会话归属（加密存储、结束进程等需要知道「是哪个插件」的能力依赖它）
let currentLoadToken = 0
useDeclarativePluginSession(plugin, {
  onInvalidated() {
    currentLoadToken += 1
    dynamicPlugin.value = null
    loadingDynamic.value = false
    loadErrorState.value = { type: 'key', key: 'declarativePage.sessionInvalidated' }
  }
})

// 子页面标题（由声明式视图上报），显示在面包屑插件名之后；根页面为空
const viewTitle = ref('')
function onViewTitleChange(title) {
  viewTitle.value = typeof title === 'string' ? title : ''
}
// 切换插件或功能时视图会重建，旧的子页面标题不能留在面包屑里
watch([targetPluginId, targetFeatureCode], () => {
  viewTitle.value = ''
})

// 异常状态文案：未开放 / 当前系统不可用 / 未找到或加载失败
const errorTitle = computed(() => {
  if (hiddenPlugin.value) return t('declarativePage.errorHiddenTitle')
  if (unsupportedOfficial.value) return t('declarativePage.errorUnsupportedTitle')
  return t('declarativePage.errorNotFoundTitle')
})

const errorDescription = computed(() => {
  if (hiddenPlugin.value) return t('declarativePage.errorHiddenDesc')
  if (unsupportedOfficial.value) return loadError.value
  return t('declarativePage.errorNotFoundDesc', { id: targetPluginId.value || props.pluginId })
})

const headerPluginMeta = computed(() => {
  void locale.value
  if (unsupportedOfficial.value || hiddenPlugin.value) return null
  const bundled = getBundledPluginEntry(targetPluginId.value)
  if (!plugin.value) return bundled
  const i18n = plugin.value.i18n || bundled?.i18n
  return i18n ? { ...(bundled || {}), ...plugin.value, i18n } : plugin.value
})

// ---------------------------------------------------------------------------
// 独立窗口交接状态（usePopoutState）：URL 里的 handoff=<一次性编号> 出现或变化时取一次。
// 复用已有独立窗口时只有 hash 变化、页面不重载，因此要监听编号变化并用新初值重新挂载根组件。
// ---------------------------------------------------------------------------
const handoffPending = ref(false)
const handoffSeed = shallowRef(null)
const handoffMountKey = ref(0)
let handoffToken = 0
let lastHandoffKey = ''

const routeHandoffId = computed(() => {
  const value = route?.query?.handoff
  return typeof value === 'string' ? value : ''
})

function showViewToast(title, style = 'FAILURE') {
  try {
    declarativeViewRef.value?.showToast?.({ title, style })
  } catch (err) {
    console.warn("[DeclarativePage] 视图已卸载，忽略 Toast:", err)
  }
}

// 交接结果的提示要等视图挂载后再显示（取状态可能早于插件代码加载完成）
const pendingHandoffNotice = ref('')
watch(
  [declarativeViewRef, pendingHandoffNotice],
  ([view, notice]) => {
    if (!view || !notice) return
    pendingHandoffNotice.value = ''
    showViewToast(notice)
  },
  { flush: 'post' }
)

watch(
  [routeHandoffId, targetPluginId, targetFeatureCode, effectiveIsPopout],
  async ([handoffId, pluginId, featureCode, isPopout]) => {
    const key = `${handoffId}|${pluginId}|${featureCode}`
    if (!isPopout || !isHandoffId(handoffId) || !pluginId) {
      handoffToken++
      lastHandoffKey = ''
      handoffPending.value = false
      handoffSeed.value = null
      return
    }
    if (key === lastHandoffKey) return
    lastHandoffKey = key
    const token = ++handoffToken
    handoffPending.value = true
    let result
    try {
      result = await takePopoutHandoff({ handoffId, pluginId, featureCode })
    } catch (error) {
      result = { status: 'failed', error }
    }
    if (token !== handoffToken) return
    handoffSeed.value = result.status === 'ok' ? result.seed : null
    handoffMountKey.value += 1
    handoffPending.value = false
    pendingHandoffNotice.value = result.status === 'failed' || result.status === 'timeout'
      ? t('declarativePage.handoffRestoreFailed')
      : result.notice || ''
  },
  { immediate: true }
)

// 声明式插件在工作台或独立窗口真实就绪可渲染时上报 plugin_open（从已打开视图经 popoutHandoff 移交恢复时不重复上报）
let lastTrackedOpenKey = ''

watch(
  [plugin, handoffPending, effectiveIsPopout, targetFeatureCode, routeHandoffId],
  ([currentPlugin, isPending, isPopout, featureCode, handoffId]) => {
    if (!currentPlugin || !currentPlugin.command || isPending) {
      if (!currentPlugin) {
        lastTrackedOpenKey = ''
      }
      return
    }
    const resolvedId = currentPlugin.pluginId || targetPluginId.value
    if (!resolvedId) return
    const source = isPopout ? 'popout' : 'workbench'
    const openKey = `${source}:${resolvedId}:${featureCode || ''}`
    if (openKey === lastTrackedOpenKey) return
    lastTrackedOpenKey = openKey
    if (isPopout && isHandoffId(handoffId)) {
      return
    }
    track('plugin_open', resolvedId, { source, plugin_type: 'declarative' })
  },
  { immediate: true }
)

watch(
  [targetPluginId, targetFeatureCode],
  async ([id, featureCode]) => {
    const token = ++currentLoadToken
    loadErrorState.value = null

    if (id && !isPluginVisible(id)) {
      dynamicPlugin.value = null
      loadingDynamic.value = false
      loadErrorState.value = { type: 'key', key: 'declarativePage.errorHiddenTitle' }
      return
    }

    if (unsupportedOfficial.value) {
      dynamicPlugin.value = null
      loadingDynamic.value = false
      loadErrorState.value = { type: 'unsupported', id }
      return
    }

    if (!id || getOfficialPlugin(id)) {
      dynamicPlugin.value = null
      loadingDynamic.value = false
      return
    }

    const cached = getCachedDeclarativePlugin(id, { featureCode })
    if (cached) {
      if (!isPluginSupportedOnCurrentPlatform(cached.manifest || cached)) {
        dynamicPlugin.value = null
        loadingDynamic.value = false
        loadErrorState.value = { type: 'unsupported', id }
        return
      }
      dynamicPlugin.value = cached
      loadingDynamic.value = false
      return
    }

    dynamicPlugin.value = null
    loadingDynamic.value = true
    try {
      const loaded = await loadInstalledDeclarativePlugin(id, { featureCode })
      if (token === currentLoadToken) {
        if (!isPluginSupportedOnCurrentPlatform(loaded.manifest || loaded)) {
          dynamicPlugin.value = null
          loadErrorState.value = { type: 'unsupported', id }
        } else {
          dynamicPlugin.value = loaded
        }
      }
    } catch (err) {
      if (token === currentLoadToken) {
        dynamicPlugin.value = null
        loadErrorState.value = {
          type: 'error',
          rawError: err,
          fallbackKey: 'declarativePage.dynamicLoadFailed'
        }
      }
    } finally {
      if (token === currentLoadToken) {
        loadingDynamic.value = false
      }
    }
  },
  { immediate: true }
)

// 互斥：⌘⇧O 连按或重复点击时只发起一次弹出
let popoutInFlight = false

async function handlePopout() {
  const id = targetPluginId.value
  if (!id || popoutInFlight) return
  popoutInFlight = true
  try {
    const snap = declarativeViewRef.value?.getViewStateSnapshot?.() || {}
    const query = {}
    if (snap.searchText) query.q = String(snap.searchText)
    if (snap.segmentedValue) query.seg = String(snap.segmentedValue)
    if (snap.dropdownValue) query.drop = String(snap.dropdownValue)
    if (snap.selectedId) query.sel = String(snap.selectedId)
    if (targetFeatureCode.value) query.feature = targetFeatureCode.value

    // 只取导航栈根页面的 usePopoutState；旧实例在独立窗口加载成功之后才卸载，失败不丢内容
    const collected = declarativeViewRef.value?.getPopoutState?.() || null
    const result = await requestPopoutWindow({ pluginId: id, query, collected })
    if (result.outcome === 'opened') {
      // 单实例互斥接管：弹出独立窗口成功后，主窗口退回打开插件前的工作台界面（销毁主窗口内的轮询实例）
      goBack()
      return
    }
    if (result.outcome === 'kept') {
      // 主进程明确拒绝（窗口数上限等）：保持原样，内容不动
      if (result.error?.code !== 'CANCELLED') {
        showViewToast(t('declarativePage.popoutFailed', { reason: resolveErrorMessage(result.error, 'common.unknownError') }))
      }
      return
    }
    // 宿主不支持多窗口或建窗失败：同窗口放大到 popout 页，状态已放进本窗口内存，由新页面取走
    try {
      await nativeWin?.setSize?.(1140, 760, true)
    } catch (err) {
      console.warn("[DeclarativePage] 调整窗口尺寸失败:", err)
    }
    router.push(routeUtils.toPopout(id, result.query))
  } finally {
    popoutInFlight = false
  }
}

async function toggleAlwaysOnTop() {
  const nextVal = !isAlwaysOnTop.value
  isAlwaysOnTop.value = nextVal
  try {
    await nativeWin?.setAlwaysOnTop?.(nextVal)
  } catch (err) {
    isAlwaysOnTop.value = !nextVal
    console.warn("[DeclarativePage] 设置窗口置顶失败:", err)
  }
}

async function dockBackToMain() {
  if (isAlwaysOnTop.value) {
    isAlwaysOnTop.value = false
    try {
      await nativeWin?.setAlwaysOnTop?.(false)
    } catch (err) {
      console.warn("[DeclarativePage] 取消窗口置顶失败:", err)
    }
  }
  const snap = declarativeViewRef.value?.getViewStateSnapshot?.() || {}
  const query = {}
  if (snap.searchText) query.q = String(snap.searchText)
  if (snap.segmentedValue) query.seg = String(snap.segmentedValue)
  if (snap.dropdownValue) query.drop = String(snap.dropdownValue)
  if (snap.selectedId) query.sel = String(snap.selectedId)
  if (targetFeatureCode.value) query.feature = targetFeatureCode.value

  router.push(routeUtils.toDeclarative(targetPluginId.value, query))
}

function goBack() {
  if (getActivePinia()) {
    useNavStore().exitDeclarativeToWorkbench(router)
    return
  }
  router.push(ROUTES.HOME)
}

function handleExit() {
  if (effectiveIsPopout.value) return
  goBack()
}
</script>
