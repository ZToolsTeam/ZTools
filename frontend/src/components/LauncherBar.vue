<template>
  <div
    class="launcher-window-root flex flex-col h-screen w-screen overflow-hidden select-none"
    @keydown="handleKeyDown"
    @mousedown="keepSearchFocus"
  >
    <!-- 悬浮搜索条主体：克制的中性面板，橙色只用于标志、选中标记与匹配高亮 -->
    <div class="launcher-panel" :class="{ 'uses-native-corners': nativeCorners }">
      <!-- 声明式运行时形态（激活官方扩展或第三方 V2 声明式扩展时直接在悬浮条内打开） -->
      <template v-if="activeDeclarativePlugin && activeDeclarativePlugin.command">
        <div class="flex-1 flex flex-col overflow-hidden p-2">
          <DeclarativeView
            ref="declarativeViewRef"
            is-launcher
            :key="`${activeDeclarativePlugin.pluginId}:${activeDeclarativePlugin.featureCode || ''}`"
            :rootComponent="activeDeclarativePlugin.command"
            @exit="exitDeclarative"
          />
        </div>
      </template>

      <!-- 动态加载中或加载异常兜底态 -->
      <template v-else-if="loadingDeclarative || declarativeLoadError">
        <div class="launcher-empty flex-1">
          <template v-if="loadingDeclarative">
            <p class="launcher-empty-title">{{ t('launcher.loadingDeclarative') }}</p>
            <p class="launcher-empty-desc">{{ t('launcher.loadingDeclarativeDesc') }}</p>
          </template>
          <template v-else>
            <p class="launcher-empty-title">{{ t('launcher.openFailedTitle') }}</p>
            <p class="launcher-empty-desc">{{ declarativeLoadError }}</p>
            <RcButton variant="primary" size="sm" class="launcher-primary-btn" kbd="Escape" @click="exitDeclarative">
              {{ t('launcher.backToSearch') }}
            </RcButton>
          </template>
        </div>
      </template>

      <template v-else>
        <!-- 1. 搜索栏 -->
        <div class="launcher-head">
          <BrandMark :size="22" />
          <label for="launcherQuery" class="sr-only">{{ t('common.search') }}</label>
          <input
            id="launcherQuery"
            ref="inputRef"
            v-model="query"
            type="text"
            :placeholder="t('launcher.placeholder')"
            class="launcher-input"
            autocomplete="off"
            spellcheck="false"
            @mousedown="resetPinnedFocus"
          />
          <button
            v-if="query"
            type="button"
            class="launcher-icon-btn"
            :title="t('common.clear')"
            :aria-label="t('common.clear')"
            @click="clearQuery"
          >
            <XIcon class="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="launcher-workbench-btn"
            :title="t('launcher.workbenchTooltip')"
            @click="expandToDashboard()"
          >
            {{ t('launcher.workbenchBtn') }}
          </button>
        </div>
        <div class="launcher-hairline" aria-hidden="true"></div>

        <!-- 1.5 空输入态：纯净独占三栏快捷启动面板（无底部旧最近使用列表） -->
        <LauncherQuickLaunchPanel
          v-if="isEmptyQuickLaunchMode"
          ref="quickLaunchPanelRef"
          :sections="quickLaunchSections"
          :focused-nav-index="pinnedFocusIndex"
          :command-candidates="commandCandidates"
          :columns="PINNED_GRID_COLUMNS"
          @execute="executeItem"
          @unpin="handleTogglePin"
          @open-market="openPluginMarketFromLauncher"
          @pin-candidate="handlePinCandidate"
          @reorder-section="handleSectionDragReorder"
          @apply-pinned-entries="handleApplyPinnedEntries"
          @feedback="handlePanelFeedback"
          @overlay-change="handleQuickLaunchOverlayChange"
        />

        <div
          v-else
          ref="listContainerRef"
          class="launcher-list custom-scrollbar"
          tabindex="-1"
        >
          <template v-if="visibleItems.length > 0">
            <SearchResultRow
              v-for="(item, index) in visibleItems"
              :key="item.key || item.pluginId || index"
              :ref="el => registerItemEl(index, el)"
              :item="displayItems[index]"
              :active="activeIndex === index"
              :parts="displayHighlightParts[index]"
              @mousemove="handleRowPointerMove($event, index)"
              @click="selectRow(index); executeItem(item)"
            />
          </template>

          <div v-else class="launcher-empty" role="status">
            <p v-if="isSearching" class="launcher-empty-title">{{ t('launcher.searching') }}</p>
            <p v-else-if="fileSearchError" class="launcher-empty-title">{{ fileSearchError }}</p>
            <p v-else class="launcher-empty-title">{{ t('launcher.noResults', { query }) }}</p>
            <p v-if="!isSearching && !fileSearchError" class="launcher-empty-desc">
              {{ fileSearchDegraded ? t('launcher.degradedHint') : t('launcher.emptyDesc') }}
            </p>
            <RcButton v-if="canSearchMarket" variant="primary" size="sm" class="launcher-primary-btn" kbd="Enter" @click="searchInMarket">
              {{ t('launcher.searchInMarket') }}
            </RcButton>
          </div>
        </div>

        <!-- 3. 底栏 -->
        <div class="launcher-foot">
          <span v-if="footStatus" class="truncate min-w-0" role="status" :class="footStatus.isError ? 'text-[var(--rc-error)]' : 'text-[var(--rc-accent-text)]'">
            {{ footStatus.text }}
          </span>
          <span v-else-if="isEmptyQuickLaunchMode" class="truncate min-w-0">
            {{ displayedPinnedItems.length > 0 ? t('launcher.quickLaunch.footStatusCount', { count: displayedPinnedItems.length }) : t('launcher.quickLaunch.footStatusEmpty') }}
          </span>
          <span v-else-if="isSearching" class="truncate min-w-0" role="status">{{ t('launcher.searchingShort') }}</span>
          <span v-else-if="fileSearchError" class="truncate min-w-0" role="status">{{ fileSearchError }}</span>
          <span v-else-if="fileSearchDegraded" class="truncate min-w-0" role="status">{{ t('launcher.resultsCountDegraded', { count: filteredItems.length }, filteredItems.length) }}</span>
          <span v-else class="truncate min-w-0">{{ t('launcher.resultsCount', { count: filteredItems.length }, filteredItems.length) }}</span>
          <div class="flex items-center gap-3 flex-shrink-0">
            <button
              v-if="currentFocusedItem && currentFocusedItem.available !== false"
              type="button"
              class="launcher-foot-hint is-primary"
              @click="executeItem(currentFocusedItem)"
            >
              {{ currentFocusedItem.actionLabel || t('launcher.footOpen') }} <ShortcutKeys combo="Enter" />
            </button>
            <button
              v-if="currentFocusedItem?.type === 'market-plugin' && !currentFocusedItem?.isBundledHidden"
              type="button"
              class="launcher-foot-hint"
              @click="installMarketPluginFromLauncher(currentFocusedItem)"
            >
              {{ t('launcher.commandActions.install') }} <ShortcutKeys combo="Ctrl+Enter" />
            </button>
            <button
              v-if="currentFocusedItem?.type === 'file' && currentFocusedItem?.available !== false"
              type="button"
              class="launcher-foot-hint"
              @click="revealFocusedFile"
            >
              {{ t('launcher.footLocate') }} <ShortcutKeys combo="Ctrl+Enter" />
            </button>
            <button
              v-if="canPinActiveItem"
              type="button"
              class="launcher-foot-hint"
              @click="handleTogglePin(currentFocusedItem)"
            >
              {{ currentFocusedItem?.pinned ? t('launcher.footUnpin') : t('launcher.footPin') }} <ShortcutKeys combo="Ctrl+P" />
            </button>
            <button v-if="activeItemActions.length" type="button" class="launcher-foot-hint" @click="toggleActionPanel">
              {{ t('launcher.footActions') }} <ShortcutKeys v-if="SHELL_SHORTCUTS.ACTION_PANEL" :combo="SHELL_SHORTCUTS.ACTION_PANEL" />
            </button>
            <button type="button" class="launcher-foot-hint" @click="handleLauncherEscape">
              {{ pinnedFocusIndex >= 0 ? t('common.back') : (query ? t('common.clear') : t('launcher.footClose')) }}
              <ShortcutKeys combo="Escape" />
            </button>
          </div>
        </div>
      </template>
    </div>

    <!-- 动作面板 -->
    <ActionPanelModal
      v-if="actionPanelVisible"
      :visible="actionPanelVisible"
      :actions="activeItemActions"
      :reserved-combos="launcherPanelReservedShortcuts"
      @close="actionPanelVisible = false"
      @trigger="runLauncherAction"
    />
  </div>
</template>

<script setup>
import { XIcon } from '@lucide/vue'
import { ref, shallowRef, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import ShortcutKeys from '@/components/base/ShortcutKeys.vue'
import { useRouter } from 'vue-router'
import { usePluginsStore } from '@/stores/plugins'
import { switchWindowMode, WINDOW_MODES, windowModeState } from '@/utils/windowMode'
import { getOfficialPlugin } from '@/utils/officialPlugins'
import { isBundledPlugin } from '@/utils/bundledPlugins'
import { isPluginVisible, isDevLocalPlugin, resolveTargetFeatureCode, resolveTargetPluginId } from '@/utils/pluginVisibility'
import { loadInstalledDeclarativePlugin } from '@/utils/declarativePluginLoader'
import { executeNoViewCommandOnce, isNoViewCommandRunning } from '@/utils/noViewCommand'
import { useDeclarativePluginSession } from '@/declarative/composables/useDeclarativePluginSession'
import { fetchVersions, checkCompat } from '@/composables/useVersionCompat'
import { ROUTES, routeUtils } from '@/router/routes'
import {
  useCommandSearch,
  isDeclarativePluginItem,
  normalizePluginFeatures,
  copyInlineAnswerToClipboard,
  PINNED_GRID_COLUMNS,
  canPinItem,
  resolvePinKey,
  createPointerTracker
} from '@/composables/useCommandSearch'
import {
  useQuickLaunchSections,
  classifyPinnedItemSection
} from '@/composables/useQuickLaunchSections'
import { CUSTOM_QUICK_LAUNCH_HOTKEY_QUERY_KEY } from '@/utils/customQuickLaunchHotkeys'
import LauncherQuickLaunchPanel from '@/components/LauncherQuickLaunchPanel.vue'
import {
  useKeymap,
  registerKeyHandler,
  KEYMAP_SCOPES,
  dispatchKeyEvent,
  isComposingEvent,
  isInputElement
} from '@/utils/keymap'
import {
  SHELL_SHORTCUTS,
  comboToActionShortcut,
  getLauncherPanelReservedShortcuts,
  matchesShellShortcut
} from '@/utils/shellShortcuts'
import {
  resolveActionKeyBindings,
  normalizeEventShortcutKey
} from '@/utils/actionKeyBindings'
import { collectVisualRowsFromDOM, computeVisualNavStep } from '@/composables/useVisualGridNav'
import ActionPanelModal from '@/declarative/components/ActionPanelModal.vue'
import DeclarativeView from '@/declarative/DeclarativeView.vue'
import { requestPopoutWindow } from '@/declarative/popoutHandoff'
import BrandMark from '@/components/BrandMark.vue'
import { RcButton } from '@/components/base'
import SearchResultRow from '@/components/SearchResultRow.vue'
import { isMacOS, isPluginSupportedOnCurrentPlatform } from '@/utils/platform'
import { win as nativeWin } from '@/api/apiserver'
import { usePluginInstall } from '@/composables/usePluginInstall'
import { auth, track } from '@edition'
import { i18n, useAppI18n } from '@/i18n'
import { SUPPORTED_LOCALES } from '@/utils/locale'
import { resolveErrorMessage, resolveResponseMessage } from '@/utils/errorMessage'

const { t } = useAppI18n()
const router = useRouter()
const pluginsStore = usePluginsStore()
// 由宿主选择圆角策略；系统裁切时页面铺满窗口，避免两层圆角和边框互相露底。
const nativeCorners = new URLSearchParams(window.location.search).get('nativeCorners') === '1'

const STANDARD_LAUNCHER_HEIGHT = 480

const inputRef = ref(null)
const quickLaunchPanelRef = ref(null)
const listContainerRef = ref(null)
const declarativeViewRef = ref(null)
const activeIndex = ref(0)
const pinnedFocusIndex = ref(-1)
const pinnedAnchorX = ref(null)
const actionPanelVisible = ref(false)
const activeDeclarativePlugin = ref(null)
// 悬浮条里原位渲染的已安装声明式插件持有会话归属
useDeclarativePluginSession(activeDeclarativePlugin, { onInvalidated: exitDeclarative })
const loadingDeclarative = ref(false)
const declarativeLoadError = ref('')
const noViewStatus = ref(null)
// 已经显示「正在执行」的无界面命令，后开始的排在后面
const runningNoViewCommands = shallowRef([])
const itemElements = new Map()
const rowPointer = createPointerTracker()

let declarativeLoadToken = 0
let noViewStatusTimer = null
let reorderTimer = null
let pendingReorderBaseline = null
let pendingReorderSectionId = ''
let pendingReorderInitialKeys = null
let reorderGeneration = 0
let lastReportedWindowHeight = null
let fileActionPending = false
let externalPluginPending = false
let launcherUnmounted = false

const commandSearch = useCommandSearch({ enableFileSearch: true })
const {
  query,
  fileResults,
  filteredItems,
  isSearching,
  fileSearchError,
  fileSearchDegraded,
  search,
  clearSearch,
  recordUsage,
  highlightParts
} = commandSearch
const pinnedEntries = commandSearch.pinnedEntries || computed(() => [])
const pinnedItems = commandSearch.pinnedItems || computed(() => [])
const commandCandidates = commandSearch.commandCandidates || computed(() => [])
const applyPinnedEntriesSnapshot = commandSearch.applyPinnedEntriesSnapshot || null
const toggleItemPin = commandSearch.toggleItemPin || (async () => ({ success: false }))
const setItemPinned = commandSearch.setItemPinned
  || ((item, pinned) => (Boolean(pinned) !== Boolean(item?.pinned) ? toggleItemPin(item) : Promise.resolve({ success: true, pinned: Boolean(pinned) })))
const reorderPinned = commandSearch.reorderPinned || (async () => ({ success: true }))
const reorderPinnedInSubset = commandSearch.reorderPinnedInSubset || null
const swapPinnedKeys = commandSearch.swapPinnedKeys || null
const restorePinnedEntries = commandSearch.restorePinnedEntries || null
const refreshPanelData = commandSearch.refreshPanelData || (() => Promise.resolve())
const prepareItemForLaunch = commandSearch.prepareItemForLaunch || (async (item) => item)

const {
  sections: quickLaunchSections,
  flatNavItems,
  targetWindowHeight,
  getSectionForNavIndex,
  getSectionItemKeys
} = useQuickLaunchSections(pinnedItems, { columns: PINNED_GRID_COLUMNS || 8 })

const isEmptyQuickLaunchMode = computed(() => !query.value.trim())

const displayedPinnedItems = computed(() => {
  if (!isEmptyQuickLaunchMode.value) return []
  return flatNavItems.value
})

const desiredWindowHeight = computed(() => {
  if (
    activeDeclarativePlugin.value ||
    loadingDeclarative.value ||
    declarativeLoadError.value ||
    !isEmptyQuickLaunchMode.value
  ) {
    return STANDARD_LAUNCHER_HEIGHT
  }
  return targetWindowHeight.value
})

function reportLauncherWindowHeight(height, force = false) {
  if (launcherUnmounted) return
  const normalized = Math.round(Number(height))
  if (!Number.isFinite(normalized) || normalized <= 0) return
  if (!force && lastReportedWindowHeight === normalized) return
  lastReportedWindowHeight = normalized
  const resize = typeof window !== 'undefined' ? window.__ztoolsLauncher?.resizeHeight : null
  if (typeof resize === 'function') {
    Promise.resolve(resize(normalized)).catch((err) => {
      console.warn('[LauncherBar] 动态调整窗口高度失败:', err)
    })
  }
}

watch(
  desiredWindowHeight,
  (nextHeight) => {
    reportLauncherWindowHeight(nextHeight)
  },
  { immediate: true }
)

async function handleTogglePin(item) {
  if (!canPinItem(item)) return
  const targetPinned = !item.pinned
  const res = await setItemPinned(item, targetPinned)
  if (res?.success) {
    showNoViewFeedback(
      res.pinned
        ? t('launcher.pinSuccess', { name: item.name || item.title })
        : t('launcher.unpinSuccess', { name: item.name || item.title }),
      false
    )
  } else if (res?.error) {
    showNoViewFeedback(resolveErrorMessage(res, 'launcher.pinnedErrors.togglePinFailed'), true)
  }
}

async function handlePinCandidate(candidate) {
  if (!candidate || !canPinItem(candidate)) return
  const res = await setItemPinned(candidate, true)
  if (res?.success) {
    showNoViewFeedback(t('launcher.pinSuccess', { name: candidate.name || candidate.title }), false)
  } else if (res?.error) {
    showNoViewFeedback(resolveErrorMessage(res, 'launcher.pinnedErrors.togglePinFailed'), true)
  }
}

function handleApplyPinnedEntries(entries) {
  if (typeof applyPinnedEntriesSnapshot === 'function') {
    applyPinnedEntriesSnapshot(entries)
  } else {
    void refreshPanelData({ force: true })
  }
}

function handlePanelFeedback(payload) {
  if (!payload?.text) return
  showNoViewFeedback(payload.text, Boolean(payload.isError))
}

function handleQuickLaunchOverlayChange(open) {
  if (!open) {
    nextTick(restoreLauncherFocus)
  }
}

async function handleSectionDragReorder({ sectionId, initialKeys, nextKeys }) {
  if (!Array.isArray(initialKeys) || !Array.isArray(nextKeys) || nextKeys.length === 0) return
  if (reorderTimer) {
    clearTimeout(reorderTimer)
    reorderTimer = null
    pendingReorderBaseline = null
    pendingReorderSectionId = ''
    pendingReorderInitialKeys = null
  }
  const generation = ++reorderGeneration
  const baseline = Array.isArray(pinnedEntries.value) && pinnedEntries.value.length > 0
    ? [...pinnedEntries.value]
    : null
  let res
  if (typeof reorderPinnedInSubset === 'function') {
    res = await reorderPinnedInSubset(initialKeys, nextKeys, { kind: sectionId, baselineEntries: baseline })
  } else {
    res = await reorderPinned(nextKeys, { kind: sectionId, baselineEntries: baseline })
  }
  if (res?.success === false || res?.stale) {
    if (generation === reorderGeneration || res?.stale) {
      if (!Array.isArray(res?.pinnedEntries) && baseline && typeof restorePinnedEntries === 'function') {
        restorePinnedEntries(baseline)
      }
      showNoViewFeedback(resolveErrorMessage(res, 'launcher.reorderFailed'), true)
    }
  }
}

// 结果再多也只渲染前 50 条：键盘上下选择、Enter 与动作面板都只在这 50 条里进行
const MAX_VISIBLE_ITEMS = 50
const visibleItems = computed(() => filteredItems.value.slice(0, MAX_VISIBLE_ITEMS))

// 类型标签只在结果混合了不同类型（插件 / 软件 / 系统工具 / 文件…）时才有区分意义；
// 结果里全是同一类型时，每行都写一遍「插件」只是噪音，隐藏。
// 只隐藏固定的类型标签；「已失效」是状态，子命令行的标签是所属插件名（badgeKind='source'），都带信息，始终保留。
// 少于 2 条结果时不隐藏：单条结果没有「全部同类」可言，类型本身就是有用信息。
const TYPE_BADGE_KEYS = [
  'launcher.badges.plugin',
  'launcher.badges.app',
  'launcher.badges.file',
  'launcher.badges.folder',
  'launcher.badges.systemTool',
  'launcher.badges.system',
  'launcher.badges.quickAction'
]
const typeBadgeSet = computed(() => {
  const set = new Set()
  for (const key of TYPE_BADGE_KEYS) {
    set.add(t(key))
    for (const loc of SUPPORTED_LOCALES) {
      set.add(i18n.global.t(key, {}, { locale: loc }))
    }
  }
  return set
})
const isUniformResultType = computed(() => {
  const badges = typeBadgeSet.value
  const typeBadges = visibleItems.value
    .filter(item => item?.badgeKind !== 'source')
    .map(item => item?.badge || '')
    .filter(badge => badges.has(badge))
  return visibleItems.value.length >= 2 && typeBadges.length === visibleItems.value.length && new Set(typeBadges).size === 1
})

// 条目和标签都没变时沿用上一份副本：文件结果或图标到达后，只有变化的行需要重渲染
const displayCopies = new WeakMap()
function displayCopy(item, badge, badgeQuiet = item.badgeQuiet) {
  const previous = displayCopies.get(item)
  if (previous && previous.badge === badge && previous.badgeQuiet === badgeQuiet) return previous
  const copy = { ...item, badge, badgeQuiet }
  displayCopies.set(item, copy)
  return copy
}

// 渲染用副本只在结果或分组判断变化时重建，避免每次悬停都给全部行传入新对象、整列重绘；执行和选中仍用原始 item
// 类型标签（插件/应用/系统…）与来源名（子命令所属插件）在同一列：来源名由搜索层标记为 badgeKind='source'，降一档显示
// 注意：未安装插件（type === 'market-plugin'）的「未安装 / 安装中」标签不在 TYPE_BADGE_KEYS 中，全同类时也始终保留
const displayItems = computed(() =>
  visibleItems.value.map(item => {
    if (item?.type === 'market-plugin' && pluginsStore.isInstalling?.(item.pluginId)) {
      return displayCopy(item, t('common.installing'))
    }
    if (isUniformResultType.value) return displayCopy(item, '')
    if (item?.badge && item.badgeKind === 'source') return displayCopy(item, item.badge, true)
    return item
  })
)

// 预计算每项高亮分片，避免悬停/键盘切换 activeIndex 时整列行组件因新数组引用全量重绘
const displayHighlightParts = computed(() =>
  visibleItems.value.map((item) => highlightParts(item))
)

const currentFocusedItem = computed(() => {
  if (isEmptyQuickLaunchMode.value) {
    if (pinnedFocusIndex.value >= 0 && displayedPinnedItems.value[pinnedFocusIndex.value]) {
      return displayedPinnedItems.value[pinnedFocusIndex.value]
    }
    return null
  }
  return visibleItems.value[activeIndex.value] || null
})

const canSearchMarket = computed(() => !!query.value.trim() && !visibleItems.value.length && !isSearching.value && !fileSearchError.value)
const canPinActiveItem = computed(() => canPinItem(currentFocusedItem.value))

function registerItemEl(index, el) {
  const node = el?.$el ?? el
  if (node) itemElements.set(index, node)
  else itemElements.delete(index)
}

// 结果只停留几秒，过后如果还有命令没执行完，底栏要回到「正在执行」
const footStatus = computed(() => {
  if (noViewStatus.value) return noViewStatus.value
  const running = runningNoViewCommands.value.at(-1)
  return running ? { text: t('launcher.commandRunning', { name: running.name }), isError: false } : null
})

function clearNoViewFeedback() {
  clearTimeout(noViewStatusTimer)
  noViewStatusTimer = null
  noViewStatus.value = null
}

function showNoViewFeedback(text, isError = false) {
  // 操作返回时悬浮条可能已经卸载，不再留下没人清理的定时器
  if (launcherUnmounted) return
  clearTimeout(noViewStatusTimer)
  noViewStatus.value = { text: String(text || ''), isError: Boolean(isError) }
  noViewStatusTimer = setTimeout(clearNoViewFeedback, 2600)
}

/** 底栏显示「正在执行」，返回收起它的函数 */
function showCommandRunning(name) {
  const entry = { name }
  // 上一条结果还没消失时，也要立刻让位给新命令
  clearNoViewFeedback()
  runningNoViewCommands.value = [...runningNoViewCommands.value, entry]
  return () => {
    runningNoViewCommands.value = runningNoViewCommands.value.filter((item) => item !== entry)
  }
}

function findInstalledPluginMeta(pluginId) {
  const pid = String(pluginId || '').trim().toLowerCase()
  if (!pid) return null
  return (pluginsStore.installedPlugins || []).find(
    (p) => String(p?.pluginId || p?.id || '').trim().toLowerCase() === pid
  ) || null
}

function isDeclarativeTarget(pluginId, item = null) {
  if (item && item.isDeclarative === true) return true
  const pid = String(pluginId || '').trim()
  if (!pid) return false
  if ((isBundledPlugin(pid) && !pluginsStore.isBundledHidden(pid)) || getOfficialPlugin(pid)) return true
  const installed = findInstalledPluginMeta(pid)
  return isDeclarativePluginItem(installed)
}

// 当前聚焦项的 ActionPanel 动作
// 动作面板只负责选择，执行交给动作自己的 onAction；单个动作出错不影响悬浮条
const runLauncherAction = (action) => {
  try {
    action?.props?.onAction?.()
  } catch (error) {
    console.warn('[LauncherBar] 执行动作失败:', error)
  }
}

function appendCustomHotkeyAction(actions, item) {
  if (!item?.pinned) return
  if (classifyPinnedItemSection(item) !== 'custom') return
  const pinKey = item.pinKey || resolvePinKey(item)
  if (!pinKey) return
  const setHotkeyTitle = t('launcher.actionSetHotkey')
  if (actions.some((a) => a.props?.title === setHotkeyTitle)) return
  actions.push({
    type: 'Action',
    props: {
      title: setHotkeyTitle,
      onAction: () => {
        actionPanelVisible.value = false
        expandToDashboard({
          ...ROUTES.ADVANCED_SETTINGS,
          query: {
            tab: 'shortcuts',
            [CUSTOM_QUICK_LAUNCH_HOTKEY_QUERY_KEY]: 'true',
            pinKey
          }
        })
      }
    }
  })
}

function appendPinnedTileActions(actions, item) {
  if (pinnedFocusIndex.value < 0) return
  appendCustomHotkeyAction(actions, item)
  const pinTitle = t('launcher.actionPin')
  const unpinTitle = t('launcher.actionUnpin')
  if (canPinItem(item) && !actions.some((a) => a.props?.title === unpinTitle || a.props?.title === pinTitle)) {
    actions.push({
      type: 'Action',
      props: {
        title: item.pinned ? unpinTitle : pinTitle,
        shortcut: { modifiers: ['Ctrl'], key: 'P' },
        onAction: () => {
          actionPanelVisible.value = false
          handleTogglePin(item)
        }
      }
    })
  }
  const section = getSectionForNavIndex(pinnedFocusIndex.value)
  if (!section || section.count <= 1) return
  const localIdx = pinnedFocusIndex.value - section.navStartIndex
  if (localIdx > 0) {
    actions.push({
      type: 'Action',
      props: {
        title: t('launcher.actionMoveEarlier'),
        shortcut: { modifiers: ['Ctrl', 'Shift'], key: 'ArrowLeft' },
        onAction: () => {
          actionPanelVisible.value = false
          handlePinnedReorder(-1, true)
        }
      }
    })
  }
  if (localIdx < section.count - 1) {
    actions.push({
      type: 'Action',
      props: {
        title: t('launcher.actionMoveLater'),
        shortcut: { modifiers: ['Ctrl', 'Shift'], key: 'ArrowRight' },
        onAction: () => {
          actionPanelVisible.value = false
          handlePinnedReorder(1, true)
        }
      }
    })
  }
}

const activeItemActions = computed(() => {
  const item = currentFocusedItem.value
  if (!item) return []

  if (item.available === false) {
    const unavailableActions = []
    appendPinnedTileActions(unavailableActions, item)
    return unavailableActions
  }

  if (item.type === 'inline-calculator' || item.type === 'inline-color') {
    const calcActions = [
      {
        type: 'Action',
        props: {
          title: t('launcher.actionCopyResult', { answer: item.answer }),
          shortcut: { modifiers: [], key: 'Enter' },
          onAction: () => {
            actionPanelVisible.value = false
            executeItem(item)
          }
        }
      },
      {
        type: 'Action',
        props: {
          title: t('launcher.actionCopyEquation', { expression: item.expression, answer: item.answer }),
          shortcut: { modifiers: ['Ctrl', 'Shift'], key: 'C' },
          onAction: async () => {
            actionPanelVisible.value = false
            const eq = `${item.expression} = ${item.answer}`
            const ok = await copyInlineAnswerToClipboard(eq)
            if (ok !== false) {
              showNoViewFeedback(t('launcher.copiedEquation', { equation: eq }), false)
            } else {
              showNoViewFeedback(t('launcher.copyEquationFailed'), true)
            }
          }
        }
      }
    ]

    if (item.type === 'inline-color' && item.colorResult) {
      calcActions.push(
        {
          type: 'Action',
          props: {
            title: t('launcher.actionCopyRgb', { rgb: item.colorResult.rgb }),
            onAction: async () => {
              actionPanelVisible.value = false
              const ok = await copyInlineAnswerToClipboard(item.colorResult.rgb)
              if (ok !== false) {
                showNoViewFeedback(t('launcher.copiedRgb', { rgb: item.colorResult.rgb }), false)
              } else {
                showNoViewFeedback(t('launcher.copyRgbFailed'), true)
              }
            }
          }
        },
        {
          type: 'Action',
          props: {
            title: t('launcher.actionCopyHsl', { hsl: item.colorResult.hsl }),
            onAction: async () => {
              actionPanelVisible.value = false
              const ok = await copyInlineAnswerToClipboard(item.colorResult.hsl)
              if (ok !== false) {
                showNoViewFeedback(t('launcher.copiedHsl', { hsl: item.colorResult.hsl }), false)
              } else {
                showNoViewFeedback(t('launcher.copyHslFailed'), true)
              }
            }
          }
        }
      )
    }

    calcActions.push({
      type: 'Action',
      props: {
        title: t('launcher.actionOpenCalculator'),
        shortcut: { modifiers: ['Ctrl'], key: 'O' },
        onAction: () => {
          actionPanelVisible.value = false
          launchPlugin('calculator', { isDeclarative: true })
        }
      }
    })

    return calcActions
  }

  if (item.type === 'market-plugin') {
    const marketActions = [
      {
        type: 'Action',
        props: {
          title: item.isBundledHidden
            ? t('launcher.commandActions.restoreAndOpen')
            : t('launcher.commandActions.viewDetails'),
          shortcut: { modifiers: [], key: 'Enter' },
          onAction: () => {
            actionPanelVisible.value = false
            executeItem(item)
          }
        }
      }
    ]
    if (!item.isBundledHidden) {
      marketActions.push({
        type: 'Action',
        props: {
          title: t('launcher.actionInstallPlugin'),
          shortcut: { modifiers: ['Ctrl'], key: 'Enter' },
          onAction: () => {
            actionPanelVisible.value = false
            void installMarketPluginFromLauncher(item)
          }
        }
      })
    }
    if (query.value.trim()) {
      marketActions.push({
        type: 'Action',
        props: {
          title: t('search.marketSearchTitle', { keyword: query.value.trim() }),
          onAction: () => {
            actionPanelVisible.value = false
            searchInMarket()
          }
        }
      })
    }
    marketActions.push({
      type: 'Action',
      props: {
        title: t('launcher.actionExpandFullWindow'),
        onAction: () => {
          actionPanelVisible.value = false
          expandToDashboard()
        }
      }
    })
    return marketActions
  }

  if (item.type === 'file') {
    const fileActions = [
      {
        type: 'Action',
        props: {
          title: item.isApplication ? t('launcher.actionOpenApp') : item.isDir ? t('launcher.actionOpenFolder') : t('launcher.actionOpenFile'),
          onAction: () => {
            actionPanelVisible.value = false
            if (item.isPinnedTile && item.pinKey) {
              void openPinnedFileItem(item, 'open')
            } else {
              openFile(item.path)
            }
          }
        }
      },
      {
        type: 'Action',
        props: {
          title: isMacOS() ? t('launcher.actionRevealFinder') : t('launcher.actionRevealExplorer'),
          shortcut: { modifiers: ['Ctrl'], key: 'Enter' },
          onAction: () => {
            actionPanelVisible.value = false
            if (item.isPinnedTile && item.pinKey) {
              void openPinnedFileItem(item, 'reveal')
            } else {
              showInFolder(item.path)
            }
          }
        }
      },
      {
        type: 'Action',
        props: {
          title: t('launcher.actionCopyFilePath'),
          shortcut: { modifiers: ['Ctrl', 'Shift'], key: 'C' },
          onAction: () => {
            actionPanelVisible.value = false
            copyFileText(item.path, t('launcher.labelFilePath'))
          }
        }
      },
      {
        type: 'Action',
        props: {
          title: t('launcher.actionCopyFileName'),
          shortcut: { modifiers: ['Ctrl'], key: 'C' },
          onAction: () => {
            actionPanelVisible.value = false
            copyFileText(item.fileName || item.name, t('launcher.labelFileName'))
          }
        }
      }
    ]
    if (canPinItem(item)) {
      fileActions.push({
        type: 'Action',
        props: {
          title: item.pinned ? t('launcher.actionUnpin') : t('launcher.actionPin'),
          shortcut: { modifiers: ['Ctrl'], key: 'P' },
          onAction: () => {
            actionPanelVisible.value = false
            handleTogglePin(item)
          }
        }
      })
    }
    appendPinnedTileActions(fileActions, item)
    if (query.value.trim()) {
      fileActions.push({
        type: 'Action',
        props: {
          title: t('search.marketSearchTitle', { keyword: query.value.trim() }),
          onAction: () => {
            actionPanelVisible.value = false
            searchInMarket()
          }
        }
      })
    }
    fileActions.push({
      type: 'Action',
      props: {
        title: t('launcher.actionExpandWorkspace'),
        onAction: () => {
          actionPanelVisible.value = false
          expandToDashboard()
        }
      }
    })
    return fileActions
  }

  const actions = [
    {
      type: 'Action',
      props: {
        title: item.actionLabel || t('launcher.actionExecute'),
        onAction: () => {
          actionPanelVisible.value = false
          executeItem(item)
        }
      }
    }
  ]

  // 聚合插件声明的 features 子命令到 Ctrl+K 动作面板
  const features = Array.isArray(item.features)
    ? item.features
    : item.pluginId
      ? normalizePluginFeatures(findInstalledPluginMeta(item.pluginId))
      : []

  for (const feat of features) {
    if (item.featureCode && item.featureCode === feat.code) continue
    actions.push({
      type: 'Action',
      props: {
        title: feat.mode === 'no-view'
          ? t('launcher.actionRunFeature', { name: feat.explain })
          : t('launcher.actionOpenFeature', { name: feat.explain }),
        onAction: () => {
          actionPanelVisible.value = false
          executeItem({
            key: `${item.pluginId}:${feat.code}`,
            type: 'plugin-feature',
            pluginId: item.pluginId,
            featureCode: feat.code,
            name: feat.explain,
            mode: feat.mode,
            isDeclarative: isDeclarativeTarget(item.pluginId, item)
          })
        }
      }
    })
  }

  if (item.pluginId && isDeclarativeTarget(item.pluginId, item) && item.mode !== 'no-view') {
    const popoutActionShortcut = comboToActionShortcut(SHELL_SHORTCUTS.POPOUT_WINDOW)
    actions.push({
      type: 'Action',
      props: {
        title: t('launcher.actionOpenPopout'),
        ...(popoutActionShortcut ? { shortcut: popoutActionShortcut } : {}),
        onAction: () => {
          actionPanelVisible.value = false
          popoutDeclarativePlugin(item.pluginId, item.featureCode || '')
        }
      }
    })
  }

  if (canPinItem(item)) {
    actions.push({
      type: 'Action',
      props: {
        title: item.pinned ? t('launcher.actionUnpin') : t('launcher.actionPin'),
        shortcut: { modifiers: ['Ctrl'], key: 'P' },
        onAction: () => {
          actionPanelVisible.value = false
          handleTogglePin(item)
        }
      }
    })
  }

  appendPinnedTileActions(actions, item)

  if (item.pluginId) {
    actions.push({
      type: 'Action',
      props: {
        title: t('launcher.actionViewDetails'),
        shortcut: { modifiers: ['Ctrl'], key: 'O' },
        onAction: () => {
          actionPanelVisible.value = false
          expandToDashboard(`/details/${item.pluginId}`)
        }
      }
    })
  }

  if (query.value.trim()) {
    actions.push({
      type: 'Action',
      props: {
        title: t('search.marketSearchTitle', { keyword: query.value.trim() }),
        onAction: () => {
          actionPanelVisible.value = false
          searchInMarket()
        }
      }
    })
  }

  actions.push({
    type: 'Action',
    props: {
      title: t('launcher.actionExpandFullWindow'),
      onAction: () => {
        actionPanelVisible.value = false
        expandToDashboard()
      }
    }
  })

  return actions
})

/** 选中行滚动到可视区（长按方向键时不用平滑滚动，避免画面落后于选中项） */
function scrollToActiveItem() {
  nextTick(() => {
    const el = itemElements.get(activeIndex.value)
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' })
    }
  })
}

/** 用鼠标选中一行；焦点还在宫格里时一并交还搜索框，否则接着打的字没有输入框接收 */
function selectRow(index) {
  if (pinnedFocusIndex.value >= 0) focusSearchInputFromPinned()
  activeIndex.value = index
}

function handleRowPointerMove(event, index) {
  if (rowPointer.hasMoved(event)) selectRow(index)
}

function resetPinnedFocus() {
  pinnedFocusIndex.value = -1
  pinnedAnchorX.value = null
}

function resetPinnedScroll() {
  quickLaunchPanelRef.value?.resetScroll?.()
}

function scrollPinnedTileIntoView(index = pinnedFocusIndex.value) {
  if (index < 0) return
  nextTick(() => {
    quickLaunchPanelRef.value?.scrollNavIndexIntoView?.(index)
  })
}

function focusPinnedGrid() {
  inputRef.value?.blur?.()
  quickLaunchPanelRef.value?.getGridContainer?.()?.focus?.({ preventScroll: true })
}

function focusSearchInputFromPinned() {
  resetPinnedFocus()
  inputRef.value?.focus?.()
}

/** 点按钮、行或空白处时焦点留在搜索框：点完「清空」「固定」等可以接着打字 */
function keepSearchFocus(e) {
  if (isLauncherNavBlocked() || isInputElement(e.target)) return
  e.preventDefault()
}

/**
 * 动作面板或选择浮层关闭后的兜底：防止焦点落到 body 导致后续打字丢失。
 */
function restoreLauncherFocus() {
  if (launcherUnmounted || isLauncherNavBlocked()) return
  const active = document.activeElement
  if (active && active !== document.body) return
  if (pinnedFocusIndex.value >= 0) quickLaunchPanelRef.value?.getGridContainer?.()?.focus?.({ preventScroll: true })
  else inputRef.value?.focus?.()
}

watch(actionPanelVisible, (visible) => {
  if (!visible) nextTick(restoreLauncherFocus)
})

function getPinnedVisualRows() {
  const count = displayedPinnedItems.value.length
  if (count <= 0) return []
  const container = quickLaunchPanelRef.value?.getGridContainer?.() || null
  const cols = PINNED_GRID_COLUMNS || 8
  return collectVisualRowsFromDOM(container, {
    totalCount: count,
    fallbackColumns: cols,
    getGroup: (idx) => displayedPinnedItems.value[idx]?.sectionId || 'plugins',
    getColumns: () => cols
  })
}

watch(query, (newVal) => {
  if (newVal.trim()) {
    resetPinnedFocus()
  } else {
    nextTick(resetPinnedScroll)
  }
  activeIndex.value = 0
  scrollToActiveItem()
  search(newVal)
})

// 固定项减少或清空时钳制宫格焦点索引；回退到 <= 9 项时复位滚动位置
watch(
  () => displayedPinnedItems.value.length,
  (len) => {
    if (len <= PINNED_GRID_COLUMNS) {
      resetPinnedScroll()
      nextTick(resetPinnedScroll)
    }
    if (pinnedFocusIndex.value < 0) return
    if (len <= 0) {
      focusSearchInputFromPinned()
    } else if (pinnedFocusIndex.value >= len) {
      pinnedFocusIndex.value = len - 1
    }
  }
)

// 输入没变时列表也会变短（文件结果到达替换掉保留的旧结果）：选中项不能落到列表外
watch(() => visibleItems.value.length, (length) => {
  if (activeIndex.value >= length) activeIndex.value = Math.max(0, length - 1)
})

function clearQuery() {
  resetPinnedFocus()
  resetPinnedScroll()
  clearSearch()
  activeIndex.value = 0
  nextTick(resetPinnedScroll)
}

/** 用快捷键关掉正在运行的插件前调用：表单里有没保存的输入会先问，同意放弃才执行 leave */
async function leaveRunningPlugin(leave) {
  const running = activeDeclarativePlugin.value
  const allowed = await (declarativeViewRef.value?.confirmLeave?.() ?? true)
  if (allowed && running && activeDeclarativePlugin.value === running) leave(running)
}

function exitDeclarative() {
  declarativeLoadToken++
  loadingDeclarative.value = false
  declarativeLoadError.value = ''
  activeDeclarativePlugin.value = null
  resetPinnedFocus()
  nextTick(() => {
    inputRef.value?.focus()
  })
}

function isLauncherNavBlocked() {
  return Boolean(
    actionPanelVisible.value ||
    quickLaunchPanelRef.value?.hasOpenOverlay ||
    quickLaunchPanelRef.value?.isDragging ||
    activeDeclarativePlugin.value ||
    loadingDeclarative.value ||
    declarativeLoadError.value
  )
}

function handleLauncherArrowDown() {
  if (isLauncherNavBlocked()) return false
  if (isEmptyQuickLaunchMode.value) {
    if (displayedPinnedItems.value.length === 0) return false
    if (pinnedFocusIndex.value < 0) {
      const rows = getPinnedVisualRows()
      const firstCell = rows[0]?.[0]
      pinnedFocusIndex.value = firstCell ? firstCell.index : 0
      pinnedAnchorX.value = firstCell ? firstCell.centerX : null
      focusPinnedGrid()
      scrollPinnedTileIntoView(pinnedFocusIndex.value)
      return true
    }
    const rows = getPinnedVisualRows()
    if (rows.length === 0) {
      focusSearchInputFromPinned()
      return false
    }
    const step = computeVisualNavStep(rows, pinnedFocusIndex.value, 'ArrowDown', {
      preferredCenterX: pinnedAnchorX.value
    })
    if (step.reachBottom) {
      return true
    }
    if (step.nextIndex >= 0) {
      pinnedFocusIndex.value = step.nextIndex
    }
    if (step.nextAnchorX !== null) {
      pinnedAnchorX.value = step.nextAnchorX
    }
    scrollPinnedTileIntoView(pinnedFocusIndex.value)
    return true
  }

  if (visibleItems.value.length > 0) {
    activeIndex.value = (activeIndex.value + 1) % visibleItems.value.length
    scrollToActiveItem()
    return true
  }
  return false
}

function handleLauncherArrowUp() {
  if (isLauncherNavBlocked()) return false
  if (isEmptyQuickLaunchMode.value) {
    if (pinnedFocusIndex.value < 0) return false
    const rows = getPinnedVisualRows()
    if (rows.length === 0) {
      focusSearchInputFromPinned()
      return true
    }
    const step = computeVisualNavStep(rows, pinnedFocusIndex.value, 'ArrowUp', {
      preferredCenterX: pinnedAnchorX.value
    })
    if (step.reachTop) {
      focusSearchInputFromPinned()
      return true
    }
    if (step.nextIndex >= 0) {
      pinnedFocusIndex.value = step.nextIndex
    }
    if (step.nextAnchorX !== null) {
      pinnedAnchorX.value = step.nextAnchorX
    }
    scrollPinnedTileIntoView(pinnedFocusIndex.value)
    return true
  }

  if (visibleItems.value.length > 0) {
    activeIndex.value = (activeIndex.value - 1 + visibleItems.value.length) % visibleItems.value.length
    scrollToActiveItem()
    return true
  }
  return false
}

function handleLauncherHorizontalKey(key) {
  if (isLauncherNavBlocked()) return false
  if (pinnedFocusIndex.value < 0) return false
  const rows = getPinnedVisualRows()
  if (rows.length === 0) return false
  const step = computeVisualNavStep(rows, pinnedFocusIndex.value, key, {
    preferredCenterX: pinnedAnchorX.value
  })
  if (step.nextIndex >= 0) {
    pinnedFocusIndex.value = step.nextIndex
  }
  if (step.nextAnchorX !== null) {
    pinnedAnchorX.value = step.nextAnchorX
  }
  scrollPinnedTileIntoView(pinnedFocusIndex.value)
  return true
}

function handleLauncherHomeEnd(key) {
  if (isLauncherNavBlocked()) return false
  if (isEmptyQuickLaunchMode.value) {
    if (displayedPinnedItems.value.length === 0) return false
    const rows = getPinnedVisualRows()
    if (rows.length === 0) return false
    if (pinnedFocusIndex.value < 0) {
      const target = key === 'Home' ? rows[0][0] : rows[rows.length - 1][rows[rows.length - 1].length - 1]
      pinnedFocusIndex.value = target.index
      pinnedAnchorX.value = target.centerX
      focusPinnedGrid()
      scrollPinnedTileIntoView(target.index)
      return true
    }
    const step = computeVisualNavStep(rows, pinnedFocusIndex.value, key, {
      preferredCenterX: pinnedAnchorX.value
    })
    if (step.nextIndex >= 0) {
      pinnedFocusIndex.value = step.nextIndex
    }
    if (step.nextAnchorX !== null) {
      pinnedAnchorX.value = step.nextAnchorX
    }
    scrollPinnedTileIntoView(pinnedFocusIndex.value)
    return true
  }

  if (visibleItems.value.length > 0) {
    activeIndex.value = key === 'Home' ? 0 : visibleItems.value.length - 1
    scrollToActiveItem()
    return true
  }
  return false
}

function handleLauncherPageStep(delta) {
  if (isLauncherNavBlocked()) return false
  if (isEmptyQuickLaunchMode.value) {
    if (pinnedFocusIndex.value < 0 || displayedPinnedItems.value.length === 0) return false
    const nextIdx = delta < 0 ? 0 : displayedPinnedItems.value.length - 1
    pinnedFocusIndex.value = nextIdx
    pinnedAnchorX.value = null
    scrollPinnedTileIntoView(nextIdx)
    return true
  }

  if (visibleItems.value.length > 0) {
    activeIndex.value = Math.min(visibleItems.value.length - 1, Math.max(0, activeIndex.value + delta))
    scrollToActiveItem()
    return true
  }
  return false
}

/**
 * 栏内键盘调序（Ctrl+Shift+←/→）：
 * 严格限定在当前所属分栏内前移/后移，到达栏首/栏尾原地止步不跨栏；
 * 与鼠标拖拽共用 reorderPinnedInSubset 持久化通道，支持 150ms 防抖合并及失败/stale 回滚。
 */
function handlePinnedReorder(delta, allowFromPanel = false) {
  if (!allowFromPanel && isLauncherNavBlocked()) return false
  if (pinnedFocusIndex.value < 0) return false
  const curIdx = pinnedFocusIndex.value
  const section = getSectionForNavIndex(curIdx)
  if (!section || section.count <= 1) return true

  const localIdx = curIdx - section.navStartIndex
  const targetLocalIdx = localIdx + delta
  // 栏首/栏尾原地止步，绝不跨栏
  if (targetLocalIdx < 0 || targetLocalIdx >= section.count) return true

  const curItem = displayedPinnedItems.value[curIdx]
  const adjItem = displayedPinnedItems.value[curIdx + delta]
  if (!curItem || !adjItem) return true

  const curPinKey = curItem.pinKey || resolvePinKey(curItem)
  const adjPinKey = adjItem.pinKey || resolvePinKey(adjItem)
  if (!curPinKey || !adjPinKey) return true

  const currentSubsetKeys = getSectionItemKeys(section.id)
  const movedKind = curItem.pinEntry?.kind || resolvePinKey(curItem).split(':')[0] || section.id

  // 切换分栏时重置上一栏防抖基线
  if (reorderTimer !== null && pendingReorderSectionId && pendingReorderSectionId !== section.id) {
    clearTimeout(reorderTimer)
    reorderTimer = null
    pendingReorderBaseline = null
    pendingReorderSectionId = ''
    pendingReorderInitialKeys = null
  }

  if (reorderTimer === null && !pendingReorderBaseline) {
    pendingReorderBaseline = Array.isArray(pinnedEntries.value) && pinnedEntries.value.length > 0
      ? [...pinnedEntries.value]
      : null
    pendingReorderSectionId = section.id
    pendingReorderInitialKeys = [...currentSubsetKeys]
  }

  const nextSubsetKeys = [...currentSubsetKeys]
  const temp = nextSubsetKeys[localIdx]
  nextSubsetKeys[localIdx] = nextSubsetKeys[targetLocalIdx]
  nextSubsetKeys[targetLocalIdx] = temp

  if (typeof swapPinnedKeys === 'function' && Array.isArray(pinnedEntries.value) && pinnedEntries.value.length > 0) {
    swapPinnedKeys(curPinKey, adjPinKey)
  }

  pinnedFocusIndex.value = curIdx + delta
  pinnedAnchorX.value = null
  scrollPinnedTileIntoView(pinnedFocusIndex.value)

  if (reorderTimer) {
    clearTimeout(reorderTimer)
    reorderTimer = null
  }
  const generation = ++reorderGeneration
  const baseline = pendingReorderBaseline
  const initialKeys = pendingReorderInitialKeys || [...currentSubsetKeys]
  reorderTimer = setTimeout(() => {
    reorderTimer = null
    pendingReorderBaseline = null
    pendingReorderSectionId = ''
    pendingReorderInitialKeys = null
    void commitPinnedReorder(initialKeys, nextSubsetKeys, movedKind, baseline, generation)
  }, 150)

  return true
}

async function commitPinnedReorder(initialSubsetKeys, nextSubsetKeys, kind, baseline, generation) {
  let res
  if (typeof reorderPinnedInSubset === 'function') {
    res = await reorderPinnedInSubset(initialSubsetKeys, nextSubsetKeys, { kind, baselineEntries: baseline })
  } else {
    const fullOrder = Array.isArray(pinnedEntries.value) && pinnedEntries.value.length > 0
      ? pinnedEntries.value.map((r) => r.pinKey)
      : nextSubsetKeys
    res = await reorderPinned(fullOrder, { kind, baselineEntries: baseline })
  }
  if (res?.success === false || res?.stale) {
    if (generation === reorderGeneration || res?.stale) {
      if (!Array.isArray(res?.pinnedEntries) && baseline && typeof restorePinnedEntries === 'function') {
        restorePinnedEntries(baseline)
      }
      showNoViewFeedback(resolveErrorMessage(res, 'launcher.reorderFailed'), true)
    }
  }
}

// 悬浮条动作面板专属保留键：动态读取当前生效的动作面板与打开设置快捷键，不屏蔽独立窗
const launcherPanelReservedShortcuts = computed(() => getLauncherPanelReservedShortcuts())

// 悬浮条「所见即所按」快捷键解析器
const resolvedLauncherBindings = computed(() =>
  resolveActionKeyBindings(activeItemActions.value, {
    viewType: 'List',
    reservedCombos: launcherPanelReservedShortcuts.value
  })
)

function revealFocusedFile() {
  const cur = currentFocusedItem.value
  if (!cur || cur.type !== 'file' || cur.available === false) return
  if (cur.isPinnedTile && cur.pinKey) {
    void openPinnedFileItem(cur, 'reveal')
  } else {
    showInFolder(cur.path)
  }
}

function hasLauncherInputSelection(el) {
  try {
    return typeof el?.selectionStart === 'number' && el.selectionStart !== el.selectionEnd
  } catch {
    return false
  }
}

/** 悬浮条搜索框里的原生编辑键保留给输入框（有选区保护 Ctrl+C/X；粘贴/撤销/重做始终保护） */
function isLauncherNativeEditCombo(e) {
  const target = e?.target
  if (!target || typeof target.tagName !== 'string') return false
  const tag = target.tagName.toUpperCase()
  const isText =
    tag === 'TEXTAREA' ||
    (tag === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes(String(target.type || '').toLowerCase()))
  if (!isText || e.altKey || !(e.ctrlKey || e.metaKey)) return false

  const keyLower = normalizeEventShortcutKey(e).toLowerCase()
  const hasValue = Boolean(target.value)
  if (!e.shiftKey) {
    if (keyLower === 'c' || keyLower === 'x') return hasLauncherInputSelection(target)
    if (keyLower === 'v' || keyLower === 'z' || keyLower === 'y') return true
    if (keyLower === 'a' || keyLower === 'backspace' || keyLower === 'delete') return hasValue
    return false
  }
  return keyLower === 'z'
}

/** 悬浮条非编辑态直达当前聚焦条目的动作快捷键（如 Ctrl+Shift+C、Ctrl+C、Ctrl+O 等） */
function handleLauncherActionShortcut(e) {
  if (actionPanelVisible.value) return false
  if (activeDeclarativePlugin.value || loadingDeclarative.value || declarativeLoadError.value) return false
  if (!(e.ctrlKey || e.metaKey || e.altKey)) {
    if (isInputElement(e.target)) return false
    const keyName = normalizeEventShortcutKey(e)
    if (['Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Tab'].includes(keyName)) {
      return false
    }
  }
  if (isLauncherNativeEditCombo(e)) return false
  const matched = resolvedLauncherBindings.value.matchEvent(e)
  if (!matched) return false
  runLauncherAction(matched)
  return true
}

// 宿主保留热键：高于 DECLARATIVE 作用域，保证悬浮条内嵌运行插件时弹出独立窗口快捷键始终优先
useKeymap(KEYMAP_SCOPES.HOST_RESERVED, {
  onKeyDown: (_event, { combo }) => {
    if (!matchesShellShortcut(combo, 'POPOUT_WINDOW')) return false
    if (actionPanelVisible.value) return false
    if (activeDeclarativePlugin.value) {
      void leaveRunningPlugin((running) =>
        popoutDeclarativePlugin(running.pluginId, running.featureCode || '', collectDeclarativeQuery(running))
      )
      return true
    }
    const cur = currentFocusedItem.value
    if (cur && cur.pluginId && isDeclarativeTarget(cur.pluginId, cur) && cur.mode !== 'no-view') {
      popoutDeclarativePlugin(cur.pluginId, cur.featureCode || '')
      return true
    }
    return false
  }
})

// 跨窗口级直达热键（非模态挂载于顶层作用域，保证动作面板打开期间按打开设置仍能立即收起面板并跳转主窗口）
useKeymap(KEYMAP_SCOPES.ACTION_PANEL, {
  onKeyDown: (_event, { combo }) => {
    if (matchesShellShortcut(combo, 'OPEN_SETTINGS')) {
      if (activeDeclarativePlugin.value) void leaveRunningPlugin(() => expandToDashboard(ROUTES.ADVANCED_SETTINGS))
      else expandToDashboard(ROUTES.ADVANCED_SETTINGS)
      return true
    }
    return false
  }
})

// 先注册通用动作快捷键解析器，再注册固定页级按键表（LIFO 确保 Enter / Ctrl+K / Ctrl+P 等固定键优先）
const unregisterLauncherActionShortcuts = registerKeyHandler(KEYMAP_SCOPES.PAGE, handleLauncherActionShortcut)
onBeforeUnmount(() => unregisterLauncherActionShortcuts())

// 统一注册极客工具条按键 (PAGE 作用域)
useKeymap(KEYMAP_SCOPES.PAGE, {
  'ArrowDown': () => {
    if (actionPanelVisible.value) return false
    return handleLauncherArrowDown()
  },
  'ArrowUp': () => {
    if (actionPanelVisible.value) return false
    return handleLauncherArrowUp()
  },
  'ArrowLeft': () => {
    if (actionPanelVisible.value) return false
    return handleLauncherHorizontalKey('ArrowLeft')
  },
  'ArrowRight': () => {
    if (actionPanelVisible.value) return false
    return handleLauncherHorizontalKey('ArrowRight')
  },
  'Home': () => {
    if (actionPanelVisible.value) return false
    return handleLauncherHomeEnd('Home')
  },
  'End': () => {
    if (actionPanelVisible.value) return false
    return handleLauncherHomeEnd('End')
  },
  'PageUp': () => {
    if (actionPanelVisible.value) return false
    return handleLauncherPageStep(-8)
  },
  'PageDown': () => {
    if (actionPanelVisible.value) return false
    return handleLauncherPageStep(8)
  },
  'Enter': (event) => {
    if (event?.target?.closest?.('button')) return false
    if (actionPanelVisible.value) return false
    if (activeDeclarativePlugin.value || loadingDeclarative.value || declarativeLoadError.value) return false
    if (currentFocusedItem.value) {
      executeItem(currentFocusedItem.value)
      return true
    }
    if (canSearchMarket.value) {
      searchInMarket()
      return true
    }
    return false
  },
  'Ctrl+Enter': () => {
    if (actionPanelVisible.value) return false
    if (activeDeclarativePlugin.value || loadingDeclarative.value || declarativeLoadError.value) return false
    const cur = currentFocusedItem.value
    if (!cur) return false
    if (cur.available === false) {
      executeItem(cur)
      return true
    }
    if (cur.type === 'file') {
      revealFocusedFile()
      return true
    } else if (cur.type === 'market-plugin') {
      if (cur.isBundledHidden) {
        executeItem(cur)
      } else {
        void installMarketPluginFromLauncher(cur)
      }
      return true
    } else {
      executeItem(cur)
      return true
    }
  },
  'Ctrl+P': () => {
    if (actionPanelVisible.value) return false
    if (activeDeclarativePlugin.value || loadingDeclarative.value || declarativeLoadError.value) return false
    const cur = currentFocusedItem.value
    if (canPinItem(cur)) {
      handleTogglePin(cur)
      return true
    }
    return false
  },
  'Ctrl+Shift+ArrowLeft': () => handlePinnedReorder(-1),
  'Ctrl+Shift+ArrowRight': () => handlePinnedReorder(1),
  'Escape': handleLauncherEscape,
  onKeyDown: (_event, { combo }) => {
    if (matchesShellShortcut(combo, 'ACTION_PANEL')) {
      if (activeDeclarativePlugin.value || loadingDeclarative.value || declarativeLoadError.value) return false
      return toggleActionPanel()
    }
    return false
  }
})

function handleKeyDown(e) {
  if (isComposingEvent(e)) return
  // 焦点位于固定宫格时敲击可打印字符或退格键，自动将焦点交还顶部搜索框以无缝继续输入
  if (
    pinnedFocusIndex.value >= 0 &&
    !isLauncherNavBlocked() &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    ((typeof e.key === 'string' && e.key.length === 1) || e.key === 'Backspace')
  ) {
    focusSearchInputFromPinned()
  }

  if (dispatchKeyEvent(e)) return

  // 补充处理单行搜索框无需占用的列表翻页键，以及空搜索框或宫格激活期间的受保护方向/首尾键
  if (isLauncherNavBlocked() || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  if (e.key === 'PageUp') {
    if (handleLauncherPageStep(-8)) e.preventDefault()
  } else if (e.key === 'PageDown') {
    if (handleLauncherPageStep(8)) e.preventDefault()
  } else if (pinnedFocusIndex.value >= 0 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    if (handleLauncherHorizontalKey(e.key)) e.preventDefault()
  } else if ((pinnedFocusIndex.value >= 0 || !query.value) && (e.key === 'Home' || e.key === 'End')) {
    if (handleLauncherHomeEnd(e.key)) e.preventDefault()
  }
}

const { installWithFeedback } = usePluginInstall({
  autoOpen: false,
  isDisposed: () => launcherUnmounted,
  feedback: {
    success: (msg) => showNoViewFeedback(msg, false),
    warning: (msg) => showNoViewFeedback(msg, true),
    error: (msg) => showNoViewFeedback(msg, true)
  }
})

function finishExternalLaunch(searchAtStart) {
  // 打开期间用户可能已经开始下一次搜索，旧请求不能清空或关闭新的搜索。
  if (query.value !== searchAtStart) return
  clearQuery()
  hideLauncher()
}

async function copyFileText(text, label) {
  const copied = await copyInlineAnswerToClipboard(text)
  showNoViewFeedback(
    copied ? t('launcher.copiedLabel', { label }) : t('launcher.copyLabelFailed', { label }),
    !copied
  )
}

async function runFileAction(filePath, action, failureKey) {
  if (fileActionPending) return
  fileActionPending = true
  const searchAtStart = query.value
  try {
    const bridge = typeof window.__ztoolsLauncher?.[action] === 'function'
      ? window.__ztoolsLauncher : window.ztools?.shell
    if (typeof bridge?.[action] !== 'function') throw new Error(t('launcher.fileApiUnavailable'))
    const result = await bridge[action](filePath)
    if (result !== true && result?.success !== true) {
      throw new Error(resolveErrorMessage(result, failureKey))
    }
    finishExternalLaunch(searchAtStart)
  } catch (error) {
    console.warn('[LauncherBar] 文件操作失败:', error)
    showNoViewFeedback(resolveErrorMessage(error, failureKey), true)
  } finally {
    fileActionPending = false
  }
}

function openFile(filePath) {
  return runFileAction(filePath, 'openPath', 'launcher.openFileFailed')
}

/** 冷启动时用使用记录占位的程序：等程序列表返回、拿到打开授权后再打开 */
async function openPendingApplication(item) {
  const ready = await prepareItemForLaunch(item)
  if (!ready) {
    showNoViewFeedback(t('launcher.appListUnavailable'), true)
    return
  }
  await openFile(ready.path)
}

function showInFolder(filePath) {
  return runFileAction(filePath, 'showItemInFolder', 'launcher.revealFileFailed')
}

async function openPinnedFileItem(item, action = 'open') {
  if (!item?.pinKey || fileActionPending) return
  fileActionPending = true
  const searchAtStart = query.value
  const failureKey = action === 'reveal' ? 'launcher.revealFileFailed' : 'launcher.openFileFailed'
  try {
    const bridge = window.__ztoolsLauncher
    if (typeof bridge?.openPanelItem !== 'function') {
      throw new Error(t('launcher.launchItemUnsupported'))
    }
    const res = await bridge.openPanelItem(item.pinKey, 'pinned', '', action)
    if (res?.success === false) {
      throw new Error(resolveErrorMessage(res, failureKey))
    }
    finishExternalLaunch(searchAtStart)
  } catch (err) {
    console.warn('[LauncherBar] 打开固定文件条目失败:', err)
    showNoViewFeedback(resolveErrorMessage(err, failureKey), true)
  } finally {
    fileActionPending = false
  }
}

async function openPanelEntry(item) {
  if (!item?.id) return
  const searchAtStart = query.value
  try {
    const bridge = window.__ztoolsLauncher
    if (typeof bridge?.openPanelItem !== 'function') {
      throw new Error(t('launcher.launchItemUnsupported'))
    }
    const itemType = item.panelItemType || 'system_tool'
    const res = await bridge.openPanelItem(item.id, itemType, query.value)
    if (res?.success === false) {
      throw new Error(resolveErrorMessage(res, 'launcher.openItemFailed'))
    }
    finishExternalLaunch(searchAtStart)
  } catch (err) {
    console.warn('[LauncherBar] 打开面板条目失败:', err)
    showNoViewFeedback(resolveErrorMessage(err, 'launcher.openItemFailed'), true)
  }
}

function executeItem(item) {
  if (!item) return
  if (item.available === false) {
    showNoViewFeedback(item.unavailableReason || t('launcher.pinnedItemUnavailable'), true)
    return
  }
  // 命令没结束时连按回车：不重复执行，也不多记使用次数
  if (isNoViewCommandRunning(item)) return
  if (!item.omitFromFrecencyTracking) {
    recordUsage(item.key || item.pluginId, item)
  }
  if (item.type === 'market-search') {
    searchInMarket()
    return
  }
  if (item.type === 'market-plugin') {
    const pid = String(item.pluginId || item.id || '').trim()
    if (!pid) return
    if (isBundledPlugin(pid) && pluginsStore.isBundledHidden?.(pid)) {
      void restoreAndOpenHiddenBundled(pid, item)
      return
    }
    expandToDashboard(routeUtils.toPluginDetails(pid))
    return
  }
  if (item.type === 'inline-calculator' || item.type === 'inline-color') {
    Promise.resolve(item.action?.()).then((ok) => {
      if (ok !== false) {
        showNoViewFeedback(t('launcher.copiedResult', { answer: item.answer }), false)
      } else {
        showNoViewFeedback(t('launcher.copyResultFailed'), true)
      }
    })
    return
  }
  if (item.type === 'system-tool') {
    openPanelEntry(item)
    return
  }
  if (item.type === 'file') {
    if (item.isPinnedTile && item.pinKey) {
      void openPinnedFileItem(item, 'open')
    } else if (item.pendingGrant) {
      void openPendingApplication(item)
    } else {
      openFile(item.path)
    }
  } else if (typeof item.action === 'function') {
    item.action()
  } else if (item.mode === 'no-view' && item.pluginId) {
    runNoViewCommand(item)
  } else if (item.pluginId) {
    launchPlugin(item.pluginId, {
      featureCode: item.featureCode || '',
      isDeclarative: isDeclarativeTarget(item.pluginId, item)
    })
  }
}

async function restoreAndOpenHiddenBundled(pluginId, item) {
  const pid = String(pluginId || '').trim()
  if (!pid) return
  const displayName = item?.name || item?.title || pid
  try {
    if (pluginsStore.isTogglingBundled?.(pid)) return
    const res = await pluginsStore.restoreBundledPlugin?.(pid)
    if (launcherUnmounted) return
    if (res?.success !== false) {
      showNoViewFeedback(t('launcher.bundledRestoredAndOpened', { name: displayName }), false)
      await launchPlugin(pid, {
        isDeclarative: isDeclarativeTarget(pid, item)
      })
    }
  } catch (err) {
    if (!launcherUnmounted) {
      showNoViewFeedback(resolveErrorMessage(err, 'market.install.restoreFailed'), true)
    }
  }
}

async function installMarketPluginFromLauncher(item) {
  const pid = String(item?.pluginId || item?.id || '').trim()
  if (!pid) return
  if (isBundledPlugin(pid) && pluginsStore.isBundledHidden?.(pid)) {
    await restoreAndOpenHiddenBundled(pid, item)
    return
  }
  await installWithFeedback(pid, async () => {
    const canInstall = await auth.ensureCanInstall({
      onUnauthenticated: () => {
        showNoViewFeedback(t('launcher.installLoginRequired'), true)
        expandToDashboard(routeUtils.toPluginDetails(pid))
      }
    })
    if (!canInstall || launcherUnmounted) return false
    track('plugin_clickinstall', pid)
    return true
  })
}

async function runNoViewCommand(item) {
  const name = item.name || item.title
  try {
    const res = await executeNoViewCommandOnce(item, {
      query: query.value,
      markRecent: pluginsStore.markRecent,
      onRunning: () => showCommandRunning(name)
    })
    if (res) showNoViewFeedback(`✓ ${resolveResponseMessage(res, 'launcher.commandExecuted', { name })}`, false)
  } catch (err) {
    showNoViewFeedback(resolveErrorMessage(err, 'launcher.runNoViewFailed'), true)
  }
}

async function launchPlugin(pluginId, options = {}) {
  // 已合并进内置插件的旧插件（如 notes → memo, dictionary → translator:translate-standard）直接打开保留的那个
  const rawPluginId = String(pluginId || '').trim()
  const pid = resolveTargetPluginId(rawPluginId)
  if (!pid) return { success: false, error: t('launcher.pluginIdMissing') }

  const featureCode = resolveTargetFeatureCode(rawPluginId, options.featureCode)
  if (!isPluginVisible(pid)) {
    declarativeLoadError.value = t('launcher.pluginNotPublic')
    return { success: false, error: declarativeLoadError.value }
  }
  // 别名跳转、历史记录可能指向当前系统不支持的插件（例如只声明了 Windows 的内置插件）
  if (!isPluginSupportedOnCurrentPlatform(pid)) {
    declarativeLoadError.value = t('launcher.pluginUnsupportedPlatform')
    return { success: false, error: declarativeLoadError.value }
  }
  const official = getOfficialPlugin(pid)
  if (official) {
    // 官方标杆应用：直接在 Launcher 内秒开以声明式模式运行
    declarativeLoadToken++
    loadingDeclarative.value = false
    declarativeLoadError.value = ''
    activeDeclarativePlugin.value = featureCode ? { ...official, featureCode } : official
    track('plugin_open', official.pluginId || pid, { source: 'launcher', plugin_type: 'declarative' })
    clearQuery()
    pluginsStore.markRecent?.(pid)?.catch?.(() => {})
    return { success: true }
  }

  // 第三方已安装 V2 声明式插件：直接在悬浮条内通过安全沙箱加载并原位渲染
  if (options.isDeclarative || isDeclarativeTarget(pid)) {
    const token = ++declarativeLoadToken
    activeDeclarativePlugin.value = null
    declarativeLoadError.value = ''
    loadingDeclarative.value = true

    try {
      const loaded = await loadInstalledDeclarativePlugin(pid, { featureCode })
      if (token !== declarativeLoadToken) return { success: false, cancelled: true }
      const loadedMeta = loaded.manifest || loaded
      if (!isPluginSupportedOnCurrentPlatform(loadedMeta)) {
        activeDeclarativePlugin.value = null
        declarativeLoadError.value = t('launcher.pluginUnsupportedPlatform')
        return { success: false, error: declarativeLoadError.value }
      }
      if (!isBundledPlugin(pid) || isDevLocalPlugin(pid)) {
        const ver = await fetchVersions()
        if (token !== declarativeLoadToken) return { success: false, cancelled: true }
        const compat = checkCompat(loadedMeta, ver.appVersion, ver.webVersion)
        if (!compat.compatible) {
          activeDeclarativePlugin.value = null
          declarativeLoadError.value = compat.reason || t('pluginsStore.versionIncompatible')
          return { success: false, code: 'VERSION_INCOMPATIBLE', error: declarativeLoadError.value }
        }
      }
      activeDeclarativePlugin.value = loaded
      track('plugin_open', loaded.pluginId || pid, { source: 'launcher', plugin_type: 'declarative' })
      clearQuery()
      pluginsStore.markRecent?.(pid)?.catch?.(() => {})
      return { success: true }
    } catch (err) {
      if (token !== declarativeLoadToken) return { success: false, cancelled: true }
      declarativeLoadError.value = resolveErrorMessage(err, 'launcher.loadDeclarativeFailed')
      return { success: false, error: declarativeLoadError.value }
    } finally {
      if (token === declarativeLoadToken) {
        loadingDeclarative.value = false
      }
    }
    return
  }

  if (externalPluginPending) return { success: false, busy: true }
  externalPluginPending = true
  const searchAtStart = query.value
  try {
    const result = await pluginsStore.openPlugin(pid)
    if (result?.success === true && !result.isDeclarative) {
      finishExternalLaunch(searchAtStart)
    } else if (result?.success !== true && !result?.cancelled) {
      showNoViewFeedback(resolveErrorMessage(result, 'launcher.launchPluginFailed'), true)
    }
    return result
  } catch (err) {
    console.error('[Launcher] 启动插件失败:', err)
    showNoViewFeedback(resolveErrorMessage(err, 'launcher.launchPluginFailed'), true)
    return { success: false, error: resolveErrorMessage(err, 'launcher.launchPluginFailedShort') }
  } finally {
    externalPluginPending = false
  }
}

function searchInMarket() {
  const q = query.value.trim()
  expandToDashboard({ name: 'list', query: { q } })
}

function handleLauncherEscape() {
  // 0. 声明式加载/异常或运行态保持既有逻辑
  if (loadingDeclarative.value || declarativeLoadError.value) {
    exitDeclarative()
    return true
  }
  if (activeDeclarativePlugin.value) return false
  // 1. 正在拖拽磁贴 → 取消本次拖拽并还原
  if (quickLaunchPanelRef.value?.isDragging) {
    quickLaunchPanelRef.value.cancelDrag()
    return true
  }
  // 2. 打开了添加选择浮层/栏 1 轻菜单 或 动作面板 → 关闭浮层并还原焦点
  if (quickLaunchPanelRef.value?.hasOpenOverlay) {
    quickLaunchPanelRef.value.closeOverlays()
    nextTick(restoreLauncherFocus)
    return true
  }
  if (actionPanelVisible.value) {
    actionPanelVisible.value = false
    return true
  }
  // 3. 当前焦点在三栏磁贴 → 交还搜索框
  if (pinnedFocusIndex.value >= 0) {
    focusSearchInputFromPinned()
    return true
  }
  // 4. 搜索框存在输入内容 → 清空输入并恢复三栏
  if (query.value) {
    clearQuery()
    return true
  }
  // 5. 搜索框为空且聚焦 → 隐藏悬浮条
  resetPinnedFocus()
  hideLauncher()
  return true
}

function toggleActionPanel() {
  if (!actionPanelVisible.value && !activeItemActions.value.length) return false
  actionPanelVisible.value = !actionPanelVisible.value
  return true
}

function collectDeclarativeQuery(pluginObj) {
  const snap = declarativeViewRef.value?.getViewStateSnapshot?.() || {}
  const qObj = {}
  if (snap.searchText) qObj.q = String(snap.searchText)
  if (snap.segmentedValue) qObj.seg = String(snap.segmentedValue)
  if (snap.dropdownValue) qObj.drop = String(snap.dropdownValue)
  if (snap.selectedId) qObj.sel = String(snap.selectedId)
  if (pluginObj?.featureCode) qObj.feature = String(pluginObj.featureCode)
  return qObj
}

async function popoutDeclarativePlugin(pluginId, featureCode = '', snapshotQuery = null) {
  const pid = String(pluginId || '').trim()
  if (!pid) return

  const qObj = snapshotQuery
    ? { ...snapshotQuery }
    : featureCode
      ? { feature: String(featureCode) }
      : {}

  // 正在悬浮条里运行的插件：一并交接 usePopoutState（必须在 hideLauncher 卸载插件之前读取），并携带 handoff 避免独立窗口重复上报 plugin_open
  if (snapshotQuery) {
    const collected = declarativeViewRef.value?.getPopoutState?.() || null
    hideLauncher()
    const result = await requestPopoutWindow({ pluginId: pid, query: qObj, collected })
    if (result.outcome === 'opened') return
    // 建窗失败：回退到工作台打开
    expandToDashboard(routeUtils.toPopout(pid, result.query || qObj))
    return
  }

  const searchParams = new URLSearchParams(qObj).toString()
  const hashRoute = `#/popout/${encodeURIComponent(pid)}${searchParams ? `?${searchParams}` : ''}`
  const popoutUrl = `ztools://web/index.html${hashRoute}`

  hideLauncher()
  try {
    if (typeof nativeWin?.open === 'function') {
      const res = await nativeWin.open(popoutUrl)
      if (res && res.success !== false) {
        return
      }
    }
  } catch (err) {
    console.warn("[LauncherBar] 打开独立窗口失败，回退工作台:", err)
  }

  expandToDashboard(routeUtils.toPopout(pid, qObj))
}

// 悬浮条与工作台是两个窗口：目标页面要交给主窗口去跳转，不能在悬浮条自己的路由里 push
function expandToDashboard(target) {
  declarativeLoadToken++
  actionPanelVisible.value = false
  loadingDeclarative.value = false
  declarativeLoadError.value = ''
  const currentDeclarative = activeDeclarativePlugin.value
  const snapQuery = currentDeclarative ? collectDeclarativeQuery(currentDeclarative) : {}
  activeDeclarativePlugin.value = null
  const location = target || (currentDeclarative ? routeUtils.toDeclarative(currentDeclarative.pluginId, snapQuery) : null)
  const route = location ? router.resolve(location).fullPath : undefined
  if (window.__ztoolsLauncher?.expandToDashboard) {
    const request = route ? window.__ztoolsLauncher.expandToDashboard(route) : window.__ztoolsLauncher.expandToDashboard()
    Promise.resolve(request).catch((err) => console.warn("[LauncherBar] 异步操作失败:", err))
  } else {
    switchWindowMode(WINDOW_MODES.DASHBOARD)
    if (route) router.push(route)
    else if (router.currentRoute.value.path === '/launcher') router.push('/')
  }
}

function openPluginMarketFromLauncher(keyword) {
  const q = String(keyword || '').trim()
  expandToDashboard(q ? routeUtils.toListWithSearch(q) : { name: 'list' })
}

function hideLauncher() {
  declarativeLoadToken++
  loadingDeclarative.value = false
  declarativeLoadError.value = ''
  activeDeclarativePlugin.value = null
  if (window.__ztoolsLauncher?.hide) {
    window.__ztoolsLauncher.hide().catch((err) => console.warn("[LauncherBar] 异步操作失败:", err))
  } else if (window.ztools?.window?.hide) {
    window.ztools.window.hide().catch((err) => console.warn("[LauncherBar] 异步操作失败:", err))
  }
}

function handleWindowFocus() {
  // 悬浮条可能正好弹在鼠标底下，之前记下的坐标不能再用来判断鼠标有没有动
  rowPointer.reset()
  actionPanelVisible.value = false
  quickLaunchPanelRef.value?.cancelDrag?.()
  quickLaunchPanelRef.value?.closeOverlays?.()
  resetPinnedFocus()
  resetPinnedScroll()
  void refreshPanelData()
  reportLauncherWindowHeight(desiredWindowHeight.value, true)
  if (!activeDeclarativePlugin.value && !loadingDeclarative.value && !declarativeLoadError.value) {
    inputRef.value?.focus()
    inputRef.value?.select?.()
  }
}

onMounted(async () => {
  window.__ztoolsOpenLauncherDeclarative = (pluginId, options = {}) => {
    return launchPlugin(pluginId, { ...options, isDeclarative: true })
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleWindowFocus)
  }

  if (windowModeState.launcherInitialQuery) {
    query.value = windowModeState.launcherInitialQuery
  }

  inputRef.value?.focus()
  await pluginsStore.init()
  await nextTick()
  if (!activeDeclarativePlugin.value && !loadingDeclarative.value && !declarativeLoadError.value) {
    inputRef.value?.focus()
  }
})

onBeforeUnmount(() => {
  launcherUnmounted = true
  declarativeLoadToken++
  reorderGeneration++
  if (noViewStatusTimer) {
    clearTimeout(noViewStatusTimer)
    noViewStatusTimer = null
  }
  if (reorderTimer) {
    clearTimeout(reorderTimer)
    reorderTimer = null
    pendingReorderBaseline = null
    pendingReorderSectionId = ''
    pendingReorderInitialKeys = null
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('focus', handleWindowFocus)
    delete window.__ztoolsOpenLauncherDeclarative
  }
})

watch(
  () => windowModeState.launcherInitialQuery,
  (val) => {
    if (val) {
      query.value = val
    }
  }
)
</script>

<style scoped>
.launcher-window-root {
  background: transparent;
  box-sizing: border-box;
}

.launcher-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--rc-radius-xl);
  border: 1px solid var(--rc-border-highlight);
  background: var(--rc-surface);
  color: var(--rc-text-secondary);
}

.launcher-panel.uses-native-corners {
  border: none;
  border-radius: 0;
}

.launcher-head {
  height: 60px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 14px 0 20px;
}

.launcher-input {
  flex: 1;
  min-width: 0;
  height: 40px;
  border: none;
  /* 整个窗口就是这个输入框，光标已经指明焦点，不再画环 */
  outline: none;
  background: transparent;
  font: inherit;
  font-size: var(--rc-fs-title-md);
  letter-spacing: -0.01em;
  color: var(--rc-text-primary);
  caret-color: var(--rc-accent);
}

.launcher-input::placeholder {
  color: var(--rc-text-faint);
}

.launcher-icon-btn {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--rc-radius-sm);
  background: transparent;
  color: var(--rc-text-faint);
  cursor: pointer;
}

.launcher-icon-btn:hover {
  background: var(--rc-surface-hover);
  color: var(--rc-text-primary);
}

.launcher-workbench-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--rc-radius-md);
  background: transparent;
  font: inherit;
  font-size: var(--rc-fs-small);
  color: var(--rc-text-muted);
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}

.launcher-workbench-btn:hover {
  background: var(--rc-surface-hover);
  color: var(--rc-text-primary);
}

/* 主题强调发丝线：从左侧淡入淡出，暗示「从这里点亮」 */
.launcher-hairline {
  height: 1px;
  flex-shrink: 0;
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--rc-accent) 42%, transparent) 14%, transparent 55%);
}

.launcher-list {
  flex: 1;
  overflow-y: auto;
  scrollbar-width: auto;
  scrollbar-color: auto;
  padding: 6px 8px;
  /* 键盘滚动到首尾行时保留上下留白，选中框不贴边 */
  scroll-padding-block: 6px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.launcher-list::-webkit-scrollbar {
  width: 14px;
}

.launcher-list::-webkit-scrollbar-thumb {
  border: 4px solid transparent;
  border-top: 0;
  border-bottom: 0;
  border-radius: var(--rc-radius-md);
  background-clip: padding-box;
}

.launcher-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 40px 16px;
  text-align: center;
}

.launcher-empty-title {
  font-size: var(--rc-fs-emph);
  font-weight: 500;
  color: var(--rc-text-primary);
}

.launcher-empty-desc {
  margin: 4px 0 14px;
  font-size: var(--rc-fs-small);
  color: var(--rc-text-muted);
}

.launcher-foot {
  height: 42px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 14px 0 20px;
  border-top: 1px solid var(--rc-border);
  font-size: var(--rc-fs-small);
  color: var(--rc-text-muted);
}

.launcher-foot-hint {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  /* 内边距让键盘焦点环不贴着文字；等量负外边距抵消，间距不变 */
  padding: 3px 5px;
  margin: -3px -5px;
  border-radius: var(--rc-radius-sm);
  background: transparent;
  font: inherit;
  color: var(--rc-text-muted);
  white-space: nowrap;
  flex-shrink: 0;
}

button.launcher-foot-hint {
  cursor: pointer;
}

button.launcher-foot-hint:hover,
.launcher-foot-hint.is-primary {
  color: var(--rc-text-secondary);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
