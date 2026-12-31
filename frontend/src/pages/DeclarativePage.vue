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
          :title="isFromLauncher ? t('declarative.footer.backToLauncherTitle') : t('declarative.footer.backToWorkspaceTitle')"
          data-decl-header-back
          @click="goBack"
        >
          <ArrowLeftIcon class="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
          <span>{{ isFromLauncher ? t('declarative.footer.backToLauncher') : t('declarative.footer.backToWorkspace') }}</span>
        </button>
        <span
          v-if="!effectiveIsPopout && headerPluginMeta"
          class="text-[var(--rc-text-faint)] flex-shrink-0"
          aria-hidden="true"
        >/</span>
        <div v-if="headerPluginMeta" class="flex items-center gap-2 min-w-0">
          <RcSquircle
            :plugin-id="headerPluginMeta.pluginId || headerPluginMeta.id || targetPluginId"
            :glyph="resolvePluginGlyph(headerPluginMeta.pluginId || headerPluginMeta.id || targetPluginId)"
            :fallback-glyph="resolveKeywordGlyph(getLocalizedPluginName(headerPluginMeta))"
            :size="22"
          />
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
          :isLauncher="isFromLauncher"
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

      <!-- 异常状态处理 (Beyond Happy Path: 非法、平台不兼容或客户端版本过低) -->
      <DeclEmptyState
        v-else
        class="bg-[var(--rc-surface)] rounded-2xl border border-[var(--rc-border)]"
        :title="errorTitle"
        :description="errorDescription"
      >
        <template #icon>
          <TriangleAlertIcon class="w-5 h-5" aria-hidden="true" />
        </template>
        <template v-if="loadError && !unsupportedOfficial && !hiddenPlugin && !versionIncompatible" #description>
          {{ t('declarativePage.errorNotFoundDesc', { id: targetPluginId || pluginId }) }}
          <span class="block mt-2 font-mono text-[var(--rc-error)] break-words">{{ loadError }}</span>
        </template>
        <div class="flex items-center justify-center gap-2">
          <button
            v-if="versionIncompatible"
            type="button"
            data-decl-error-update
            class="declarative-error-update-btn h-8 px-3.5 rounded-[var(--rc-radius-md)] text-xs font-medium bg-[var(--rc-accent-fill)] hover:bg-[var(--rc-accent-fill-hover)] text-[var(--rc-accent-contrast)] border border-transparent transition-colors cursor-pointer"
            @click="goToCheckUpdate"
          >
            {{ t('declarativePage.goToCheckUpdate') }}
          </button>
          <button
            type="button"
            data-decl-error-back
            class="declarative-error-back-btn h-8 px-3.5 rounded-[var(--rc-radius-md)] text-xs font-medium bg-[var(--rc-surface-hover)] hover:bg-[var(--rc-surface-active)] text-[var(--rc-text-primary)] border border-[var(--rc-border)] transition-colors cursor-pointer"
            @click="goBack"
          >
            {{ isFromLauncher ? t('declarative.footer.backToLauncher') : t('declarativePage.backToMyPlugins') }}
          </button>
        </div>
      </DeclEmptyState>
    </div>
  </div>
</template>

<script setup>
import { ArrowLeftIcon, ExternalLinkIcon, PinIcon, TriangleAlertIcon } from '@lucide/vue'
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router'
import { getActivePinia } from 'pinia'
import {
  useNavStore,
  DECLARATIVE_ENTRY_SOURCES,
  resolveDeclarativeEntrySource
} from '@/stores/nav'
import { switchWindowMode, WINDOW_MODES } from '@/utils/windowMode'
import { useUIStore } from '@/stores/ui'
import { usePluginsStore } from '@/stores/plugins'
import { getOfficialPlugin } from '@/utils/officialPlugins'
import { isPluginVisible, isDevLocalPlugin, resolveTargetFeatureCode, resolveTargetPluginId } from '@/utils/pluginVisibility'
import {
  isPluginSupportedOnCurrentPlatform,
  isMacOS,
  isWindows,
  shortcutLabel,
  resolvePlatformMinAppVersion,
  resolveRawPlatformMinAppVersion
} from '@/utils/platform'
import { fetchVersions, checkCompat } from '@/composables/useVersionCompat'
import { formatVersionForDisplay } from '@/utils/versionDisplay'
import { useKeymap, KEYMAP_SCOPES, isModalOpen } from '@/utils/keymap'
import { SHELL_SHORTCUTS, matchesShellShortcut } from '@/utils/shellShortcuts'
import { isStandalonePopoutWindow } from '@/utils/windowContext'
import { getCachedDeclarativePlugin, loadInstalledDeclarativePlugin } from '@/utils/declarativePluginLoader'
import DeclarativeView from '@/declarative/DeclarativeView.vue'
import DeclEmptyState from '@/declarative/components/DeclEmptyState.vue'
import { RcSquircle } from '@/components/base'
import { resolveKeywordGlyph, resolvePluginGlyph } from '@/utils/brandIcons'
import { ROUTES, routeUtils } from '@/router/routes'
import { useHostWindowApi } from '@/composables/useHostWindowApi'
import { getBundledPluginEntry, isBundledPlugin } from '@/utils/bundledPlugins'
import { useDeclarativePluginSession } from '@/declarative/composables/useDeclarativePluginSession'
import { isHandoffId, requestPopoutWindow, takePopoutHandoff } from '@/declarative/popoutHandoff'
import { track } from '@edition'
import { useAppI18n } from '@/i18n'
import { getLocalizedPluginField, getLocalizedPluginName } from '@/utils/pluginI18n'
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
function hasExplicitPluginName(meta) {
  if (!meta || typeof meta !== 'object') return false
  return Boolean(
    getLocalizedPluginField(meta, 'name') ||
    (typeof meta.title === 'string' && meta.title.trim())
  )
}

/** 解析插件用于错误空态展示的元数据，优先复用已加载 manifest，其次官方/内置与 Store 目录 */
function resolvePluginMeta(id, explicitMeta = null) {
  if (hasExplicitPluginName(explicitMeta)) {
    return explicitMeta
  }
  const officialOrBundled = getOfficialPlugin(id) || getBundledPluginEntry(id)
  if (hasExplicitPluginName(officialOrBundled)) return officialOrBundled
  if (id && getActivePinia()) {
    const lowerId = String(id).trim().toLowerCase()
    const pluginsStore = usePluginsStore()
    const fromInstalled = (pluginsStore.installedPlugins || []).find(
      (item) => String(item?.pluginId || item?.id || '').trim().toLowerCase() === lowerId
    )
    if (hasExplicitPluginName(fromInstalled)) return fromInstalled
    const fromCatalog =
      pluginsStore._catalogManager?.getById?.(id) ||
      pluginsStore._catalogManager?._catalog?.find?.(
        (item) => String(item?.pluginId || item?.id || '').trim().toLowerCase() === lowerId
      ) ||
      (pluginsStore.items || []).find(
        (item) => String(item?.pluginId || item?.id || '').trim().toLowerCase() === lowerId
      )
    if (hasExplicitPluginName(fromCatalog)) return fromCatalog
  }
  return explicitMeta || officialOrBundled || null
}

/** 提取插件声明的当前平台最低客户端版本（保留损坏原始值以便 Fail-Closed 拦截） */
function extractRequiredMinAppVersion(meta) {
  const resolved = resolvePlatformMinAppVersion(meta)
  const raw = resolveRawPlatformMinAppVersion(meta)
  return raw !== undefined && resolved === undefined ? raw : resolved
}

/** 判断插件清单是否存在非默认版本门槛；随当前客户端分发的内置插件天生兼容且保持首帧同步直出 */
function hasVersionCompatConstraint(meta, id = '') {
  if (id && isBundledPlugin(id) && !isDevLocalPlugin(id)) return false
  if (!meta || typeof meta !== 'object') return false
  const minApp = extractRequiredMinAppVersion(meta)
  const hasAppConstraint =
    minApp !== null &&
    minApp !== undefined &&
    minApp !== '' &&
    minApp !== '1.0.0' &&
    minApp !== '1.0.0.0'
  const minWeb = meta.minWebVersion
  const hasWebConstraint = Boolean(minWeb && minWeb !== '1.0.0' && minWeb !== '1.0.0.0')
  return hasAppConstraint || hasWebConstraint
}

/** 构造版本不兼容结构化错误态 */
function buildVersionIncompatibleState(id, meta, ver, compat) {
  const requiredMinApp = extractRequiredMinAppVersion(meta)
  const minAppVersion =
    requiredMinApp !== null && requiredMinApp !== undefined && String(requiredMinApp).trim() !== ''
      ? String(requiredMinApp).trim()
      : ''
  const currentAppVersion = formatVersionForDisplay(ver?.appVersion, ver?.appVersion || '')
  return {
    type: 'versionIncompatible',
    id,
    meta,
    minAppVersion,
    currentAppVersion,
    compat
  }
}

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
    const meta = resolvePluginMeta(state.id, state.meta)
    return t('declarativePage.unsupportedPluginDesc', { name: getLocalizedPluginName(meta) || state.id })
  }
  if (state.type === 'versionIncompatible') {
    if (state.minAppVersion) {
      const current = state.currentAppVersion || t('declarativePage.unknownVersion')
      return t('declarativePage.versionIncompatibleDesc', {
        current,
        min: state.minAppVersion
      })
    }
    return state.compat?.reason || t('pluginsStore.versionIncompatible')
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

const entrySource = computed(() => {
  if (effectiveIsPopout.value) return DECLARATIVE_ENTRY_SOURCES.WORKBENCH
  const querySource = typeof route?.query?.source === 'string' ? route.query.source.trim() : ''
  if (querySource === DECLARATIVE_ENTRY_SOURCES.LAUNCHER || querySource === DECLARATIVE_ENTRY_SOURCES.WORKBENCH) {
    return querySource
  }
  if (getActivePinia()) {
    return useNavStore().declarativeEntrySource
  }
  return resolveDeclarativeEntrySource(route)
})

const isFromLauncher = computed(() => !effectiveIsPopout.value && entrySource.value === DECLARATIVE_ENTRY_SOURCES.LAUNCHER)

// 脱离 MainLayout 独立挂载或路由查询参数显式变更时，确保进入来源同步写入 navStore
watch(
  () => [effectiveIsPopout.value, route?.query?.source, route?.fullPath],
  ([isPopout, rawSource]) => {
    if (isPopout || !getActivePinia()) return
    const querySource = typeof rawSource === 'string' ? rawSource.trim() : ''
    if (querySource === DECLARATIVE_ENTRY_SOURCES.LAUNCHER || querySource === DECLARATIVE_ENTRY_SOURCES.WORKBENCH) {
      useNavStore().setDeclarativeEntrySource(querySource)
    }
  },
  { immediate: true }
)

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

const versionIncompatible = computed(() => loadErrorState.value?.type === 'versionIncompatible')

const plugin = computed(() => {
  if (unsupportedOfficial.value || hiddenPlugin.value || versionIncompatible.value) return null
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

// 异常状态文案：未开放 / 当前系统不可用 / 客户端版本过低 / 未找到或加载失败
const errorTitle = computed(() => {
  if (hiddenPlugin.value) return t('declarativePage.errorHiddenTitle')
  if (unsupportedOfficial.value) return t('declarativePage.errorUnsupportedTitle')
  if (versionIncompatible.value) return t('declarativePage.errorVersionIncompatibleTitle')
  return t('declarativePage.errorNotFoundTitle')
})

const errorDescription = computed(() => {
  if (hiddenPlugin.value) return t('declarativePage.errorHiddenDesc')
  if (unsupportedOfficial.value) {
    if (loadError.value) return loadError.value
    const id = targetPluginId.value || props.pluginId
    const meta = resolvePluginMeta(id)
    return t('declarativePage.unsupportedPluginDesc', { name: getLocalizedPluginName(meta) || id })
  }
  if (versionIncompatible.value) return loadError.value
  return t('declarativePage.errorNotFoundDesc', { id: targetPluginId.value || props.pluginId })
})

const headerPluginMeta = computed(() => {
  void locale.value
  if (unsupportedOfficial.value || hiddenPlugin.value || versionIncompatible.value) return null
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
    const source = isPopout
      ? 'popout'
      : (route?.query?.source === 'launcher' ? 'launcher' : 'workbench')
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
      const officialMeta = getOfficialPlugin(id) || getBundledPluginEntry(id) || null
      loadErrorState.value = { type: 'unsupported', id, ...(officialMeta ? { meta: officialMeta } : {}) }
      return
    }

    if (!id || getOfficialPlugin(id)) {
      dynamicPlugin.value = null
      loadingDynamic.value = false
      return
    }

    const cached = getCachedDeclarativePlugin(id, { featureCode })
    if (cached) {
      const cachedMeta = cached.manifest || cached
      if (!isPluginSupportedOnCurrentPlatform(cachedMeta)) {
        dynamicPlugin.value = null
        loadingDynamic.value = false
        loadErrorState.value = { type: 'unsupported', id, meta: cachedMeta }
        return
      }
      if (hasVersionCompatConstraint(cachedMeta, id)) {
        dynamicPlugin.value = null
        loadingDynamic.value = true
        try {
          const ver = await fetchVersions()
          if (token !== currentLoadToken) return
          const compat = checkCompat(cachedMeta, ver.appVersion, ver.webVersion)
          if (!compat.compatible) {
            dynamicPlugin.value = null
            loadErrorState.value = buildVersionIncompatibleState(id, cachedMeta, ver, compat)
            return
          }
          dynamicPlugin.value = cached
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
        const loadedMeta = loaded.manifest || loaded
        if (!isPluginSupportedOnCurrentPlatform(loadedMeta)) {
          dynamicPlugin.value = null
          loadErrorState.value = { type: 'unsupported', id, meta: loadedMeta }
        } else if (hasVersionCompatConstraint(loadedMeta, id)) {
          const ver = await fetchVersions()
          if (token !== currentLoadToken) return
          const compat = checkCompat(loadedMeta, ver.appVersion, ver.webVersion)
          if (!compat.compatible) {
            dynamicPlugin.value = null
            loadErrorState.value = buildVersionIncompatibleState(id, loadedMeta, ver, compat)
          } else {
            dynamicPlugin.value = loaded
          }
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

/** 离开插件视图前调用：表单里有没保存的输入会先问，结果为 false 表示留在原地 */
const confirmLeaveView = () => declarativeViewRef.value?.confirmLeave?.() ?? true

// 页头返回、弹出独立窗口各自先问过了；这里兜住快捷键、托盘等跳到别的页面
onBeforeRouteLeave(confirmLeaveView)

// 独立窗口开着时用快捷键打开同一插件的其他功能，或者又弹出一次，新内容都会顶掉当前视图；只改搜索词等参数不会
const viewIdentity = ({ params, query }) => [params.pluginId, query.feature, query.handoff].join('|')
onBeforeRouteUpdate((to, from) => viewIdentity(to) === viewIdentity(from) || confirmLeaveView())

/** 独立窗口被直接关掉（关闭按钮、⌘W）：有没保存的输入时先拦下来问，同意放弃后再关 */
function handleWindowClose(event) {
  const leaving = confirmLeaveView()
  if (leaving === true) return
  event.preventDefault()
  Promise.resolve(leaving).then((discard) => {
    if (discard) window.close()
  })
}

// 主窗口不能拦：它的关闭按钮只是收进托盘，页面真正关闭是在退出应用时，拦了就退不出去。
// 独立窗口不受影响，宿主退出前会直接销毁它们，不走这里
if (isStandalonePopoutWindow()) {
  onMounted(() => window.addEventListener('beforeunload', handleWindowClose))
  onUnmounted(() => window.removeEventListener('beforeunload', handleWindowClose))
}

// 互斥：⌘⇧O 连按或重复点击时只发起一次弹出
let popoutInFlight = false

async function handlePopout() {
  const id = targetPluginId.value
  if (!id || popoutInFlight) return
  popoutInFlight = true
  try {
    if (!(await confirmLeaveView())) return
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
      // 单实例互斥接管：弹出独立窗口成功后，主窗口仅退回工作台界面（销毁主窗口内的轮询实例），不唤出悬浮条抢占独立窗口焦点
      exitToWorkbench()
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

function goToCheckUpdate() {
  router.push(ROUTES.ABOUT)
}

function exitToWorkbench() {
  if (getActivePinia()) {
    useNavStore().exitDeclarativeToWorkbench(router)
    return
  }
  router.push(ROUTES.HOME)
}

let exitInFlight = false

async function goBack() {
  if (exitInFlight) return
  exitInFlight = true
  try {
    if (!(await confirmLeaveView())) return
    const source = entrySource.value
    if (getActivePinia()) {
      await useNavStore().exitDeclarative(router, { source })
      return
    }
    if (source === DECLARATIVE_ENTRY_SOURCES.LAUNCHER) {
      const launcherBridge = typeof window !== 'undefined' ? window.__ztoolsLauncher : null
      if (typeof launcherBridge?.show === 'function') {
        try {
          await launcherBridge.show()
        } catch (err) {
          console.warn('[DeclarativePage] 返回悬浮条失败，降级退回工作台:', err)
        }
        router.push(ROUTES.HOME)
        return
      }
      await switchWindowMode(WINDOW_MODES.LAUNCHER).catch((err) => {
        console.warn('[DeclarativePage] 切换悬浮条窗口形态失败:', err)
      })
      const hasLauncherRoute = typeof router.hasRoute === 'function'
        ? router.hasRoute('launcher')
        : Boolean(router.resolve?.('/launcher')?.matched?.length)
      if (hasLauncherRoute) {
        await router.push({ name: 'launcher' })
        return
      }
    }
    router.push(ROUTES.HOME)
  } finally {
    exitInFlight = false
  }
}

function handleExit() {
  if (effectiveIsPopout.value) return
  void goBack()
}

defineExpose({
  goBack
})
</script>
