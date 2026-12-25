<script setup>
import { CircleXIcon, SearchIcon, XIcon } from '@lucide/vue'
import { ref, watch, onMounted, onUnmounted, computed, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import ShortcutKeys from '@/components/base/ShortcutKeys.vue'
import { useUIStore } from '@/stores/ui'
import { usePluginsStore } from '@/stores/plugins'
import { useCommandSearch, canPinItem, createPointerTracker } from '@/composables/useCommandSearch'
import { usePluginInstall } from '@/composables/usePluginInstall'
import { useToast } from '@/composables/useToast'
import { useKeymap, KEYMAP_SCOPES } from '@/utils/keymap'
import { matchesShellShortcut } from '@/utils/shellShortcuts'
import { switchWindowMode, WINDOW_MODES } from '@/utils/windowMode'
import { ROUTES, routeUtils } from '@/router/routes'
import { isBundledPlugin } from '@/utils/bundledPlugins'
import { RcButton } from '@/components/base'
import SearchResultRow from '@/components/SearchResultRow.vue'
import { currentGlobalWakeHotkey } from '@/utils/globalWakeHotkey'
import { executeNoViewCommandOnce, isNoViewCommandRunning } from '@/utils/noViewCommand'
import { isMacOS } from '@/utils/platform'
import { auth, track } from '@edition'
import { useAppI18n } from '@/i18n'
import { resolveErrorMessage, resolveResponseMessage } from '@/utils/errorMessage'


const props = defineProps({
  modelValue: String,
  placeholder: String
})
const emit = defineEmits(['update:modelValue', 'search'])

const { t } = useAppI18n()
const router = useRouter()
const uiStore = useUIStore()
const pluginsStore = usePluginsStore()
const { installWithFeedback } = usePluginInstall()
const { success: toastSuccess, error: toastError, loading: toastLoading } = useToast()

const localValue = ref(props.modelValue || '')
const inputRef = ref(null)
const isFocused = ref(false)
const hintDismissed = ref(false)
const isDropdownOpen = ref(false)
const activeIndex = ref(0)
let blurCloseTimer = null
// 从这个搜索框触发、还没执行完的无界面命令数
let pendingNoViewCount = 0

const commandSearch = useCommandSearch({ enableFileSearch: true })
const {
  query: searchQuery,
  matchedPlugins,
  topItems,
  marketPlugins,
  localItems,
  filteredItems,
  search,
  clearSearch,
  recordUsage,
  prepareItemForLaunch,
  highlightParts
} = commandSearch
const setItemPinned = commandSearch.setItemPinned
  || ((item, pinned) => (Boolean(pinned) !== Boolean(item?.pinned) ? commandSearch.toggleItemPin?.(item) : Promise.resolve({ success: true, pinned: Boolean(pinned) })))

// 候选命令列表：有未安装市场插件命中时分配保底配额（同步本地<=5 + 未安装插件<=3 + 剩余补文件，上限 8 条），末尾固定「在插件市场搜索」
const candidateCommands = computed(() => {
  const fallbackSource = filteredItems?.value ?? matchedPlugins?.value ?? []
  const keyword = localValue.value.trim()
  if (!keyword) return fallbackSource.slice(0, 8)

  const marketList = Array.isArray(marketPlugins?.value) ? marketPlugins.value : []
  let selectedItems
  if (marketList.length > 0 && (topItems?.value || localItems?.value)) {
    const topList = Array.isArray(topItems?.value) ? topItems.value : []
    const topKeySet = new Set(topList.map((item) => item?.key || item?.pluginId).filter(Boolean))
    const fileList = Array.isArray(localItems?.value)
      ? localItems.value.filter((item) => !topKeySet.has(item?.key || item?.pluginId))
      : []
    const pickedTop = topList.slice(0, 5)
    const pickedMarket = marketList.slice(0, 3)
    const remainingSlots = Math.max(0, 8 - pickedTop.length - pickedMarket.length)
    selectedItems = [...pickedTop, ...pickedMarket, ...fileList.slice(0, remainingSlots)]
  } else {
    selectedItems = fallbackSource.slice(0, 8)
  }

  const mapped = selectedItems.map((item) => {
    if (item?.type === 'market-plugin' && pluginsStore.isInstalling?.(item.pluginId)) {
      return { ...item, badge: t('common.installing') }
    }
    return item
  })

  return [
    ...mapped,
    {
      key: 'market-search',
      type: 'market-search',
      name: t('search.marketSearchTitle', { keyword }),
      description: t('search.marketSearchDesc'),
      badge: t('search.marketSearchBadge'),
      badgeQuiet: true,
      actionLabel: t('common.search'),
      faIcon: 'fa-search',
      omitFromFrecencyTracking: true
    }
  ]
})

// 预计算每项高亮分片，避免悬停/键盘切换 activeIndex 时全列行组件因新数组引用重渲染
const displayHighlightParts = computed(() =>
  candidateCommands.value.map((item) => highlightParts(item))
)

// 滚动时从列表里按下标取行。不给每行绑 :ref 函数：过渡组件里的内容每次整体比对，函数一换整列行都要跟着更新
const listRef = ref(null)

/** 键盘选择或换词时选中一行并滚进可见区域 */
function moveActiveTo(index) {
  activeIndex.value = index
  nextTick(() => listRef.value?.children[index]?.scrollIntoView?.({ block: 'nearest' }))
}

// 鼠标悬停只选中不滚动：露出一半的行一滚就从光标下移走了
const rowPointer = createPointerTracker()
function handleRowPointerMove(event, index) {
  if (rowPointer.hasMoved(event)) activeIndex.value = index
}

// 候选变少时（文件结果到达）选中项不能落到列表外
watch(() => candidateCommands.value.length, (length) => {
  if (activeIndex.value >= length) moveActiveTo(Math.max(0, length - 1))
})

// 输入只更新下拉候选；跳到插件市场要按 Enter 或选「在插件市场搜索」（插件市场页里的实时筛选由 Header 负责）
watch(localValue, (newVal) => {
  emit('update:modelValue', newVal)
  search(newVal)
  moveActiveTo(0)

  if (isFocused.value && newVal && newVal.trim()) {
    isDropdownOpen.value = true
  } else {
    isDropdownOpen.value = false
  }
})

// 同步外部值变化
watch(
  () => props.modelValue,
  (newVal) => {
    if (newVal !== localValue.value) {
      localValue.value = newVal || ''
    }
  }
)

const clearBlurCloseTimer = () => {
  if (blurCloseTimer !== null) {
    clearTimeout(blurCloseTimer)
    blurCloseTimer = null
  }
}

const blurInput = () => {
  inputRef.value?.blur?.()
  inputRef.value?.input?.blur?.()
  isFocused.value = false
  uiStore.setSearchInputActive(false)
}

const handleEnter = () => {
  isDropdownOpen.value = false
  emit('search', localValue.value)
}

const onFocus = (event) => {
  clearBlurCloseTimer()
  isFocused.value = true
  uiStore.setSearchInputActive(true)
  uiStore.focusSearch()
  void pluginsStore.warmCatalogForSearch?.()
  // 取消动作面板时焦点会自动还回来，用户并没有要重新搜索，不弹下拉
  const isBackFromActionPanel = Boolean(event?.relatedTarget?.closest?.('.action-panel'))
  if (!isBackFromActionPanel && localValue.value && localValue.value.trim()) {
    // 从插件页返回会重新创建搜索框，旧词还在但没有搜过；等真要展开下拉时再搜，不必每次返回都白查一遍文件
    if (searchQuery.value !== localValue.value) search(localValue.value)
    isDropdownOpen.value = true
  }
}

onMounted(() => {
  void pluginsStore.warmCatalogForSearch?.()
})

const onBlur = () => {
  isFocused.value = false
  uiStore.setSearchInputActive(false)
  // 延时关闭以允许点击候选条目
  clearBlurCloseTimer()
  blurCloseTimer = setTimeout(() => {
    blurCloseTimer = null
    isDropdownOpen.value = false
  }, 220)
}

onUnmounted(() => {
  clearBlurCloseTimer()
  uiStore.setSearchInputActive(false)
})

const tryGeekLauncher = () => {
  hintDismissed.value = true
  isDropdownOpen.value = false
  switchWindowMode(WINDOW_MODES.LAUNCHER, { initialQuery: localValue.value })
}

const dismissHint = () => {
  hintDismissed.value = true
}

const focusInput = () => {
  inputRef.value?.focus?.()
  inputRef.value?.input?.focus?.()
  // 选中旧词，直接打字就能替换
  inputRef.value?.select?.()
  uiStore.focusSearch()
}

async function handleToggleCandidatePin(item) {
  if (!canPinItem(item)) return
  const nextPinned = !item.pinned
  const res = await setItemPinned(item, nextPinned)
  if (res?.success) {
    const name = item.name || item.title || t('search.fallbackItem')
    toastSuccess?.(
      res.pinned
        ? t('search.pinSuccess', { name })
        : t('search.unpinSuccess', { name })
    )
  } else if (res?.error) {
    toastError?.(resolveErrorMessage(res, 'launcher.pinnedErrors.togglePinFailed'))
  }
}

/** 执行无界面命令。提示是全局的，执行期间离开当前页面也照常显示结果 */
async function runNoViewCandidate(item) {
  const name = item.name || item.title
  pendingNoViewCount++
  try {
    const res = await executeNoViewCommandOnce(item, {
      query: searchQuery.value,
      markRecent: pluginsStore.markRecent,
      onRunning: () => toastLoading?.(t('launcher.commandRunning', { name }))
    })
    if (res) toastSuccess?.(resolveResponseMessage(res, 'launcher.commandExecuted', { name }))
  } finally {
    pendingNoViewCount--
  }
}

/** 只认鼠标主键；macOS 上按住 Ctrl 单击等同右键 */
function isPrimaryPress(event) {
  return event.button === 0 && !(event.ctrlKey && isMacOS())
}

async function executeCandidate(item) {
  if (!item) return
  if (item.available === false) {
    toastError?.(item.unavailableReason || t('launcher.pinnedItemUnavailable'))
    return
  }
  if (item.type === 'market-search') {
    isDropdownOpen.value = false
    emit('search', localValue.value)
    return
  }
  if (item.type === 'market-plugin') {
    const pid = String(item.pluginId || item.id || '').trim()
    isDropdownOpen.value = false
    if (!pid) return
    if (isBundledPlugin(pid) && pluginsStore.isBundledHidden?.(pid)) {
      try {
        const res = await pluginsStore.restoreBundledPlugin?.(pid)
        if (res?.success !== false) {
          toastSuccess?.(t('launcher.bundledRestoredAndOpened', { name: item.name || item.title || pid }))
          const openRes = await pluginsStore.openPlugin(pid)
          if (openRes?.isDeclarative) uiStore.focusDeclarative()
          else uiStore.focusGrid()
        }
      } catch (error) {
        toastError?.(resolveErrorMessage(error, 'market.install.restoreFailed'))
      }
      return
    }
    await router.push(routeUtils.toPluginDetails(pid))
    return
  }
  // 同一条命令没结束时不重复执行，也不多记使用次数
  if (isNoViewCommandRunning(item)) {
    isDropdownOpen.value = false
    return
  }
  if (!item.omitFromFrecencyTracking) {
    recordUsage(item.key || item.pluginId, item)
  }
  isDropdownOpen.value = false

  try {
    if (item.type === 'inline-calculator' || item.type === 'inline-color') {
      const copied = await item.action?.()
      if (copied === false) throw new Error(t('launcher.copyResultFailed'))
      toastSuccess?.(t('search.copiedResult', { answer: item.answer }))
    } else if (item.type === 'system-tool') {
      const bridge = window.__ztoolsLauncher
      if (typeof bridge?.openPanelItem !== 'function') {
        throw new Error(t('launcher.launchItemUnsupported'))
      }
      const itemType = item.panelItemType || 'system_tool'
      const res = await bridge.openPanelItem(item.id, itemType, searchQuery.value)
      if (res === false || res?.success === false) {
        throw new Error(resolveErrorMessage(res, 'launcher.openItemFailed'))
      }
    } else if (item.type === 'file') {
      if (
        item.isPinnedTile &&
        item.pinKey &&
        typeof window.__ztoolsLauncher?.openPanelItem === 'function'
      ) {
        // 置顶文件走主进程直放通道，避免冷启动未搜索过时受当前窗口路径授权表拦截
        const res = await window.__ztoolsLauncher.openPanelItem(item.pinKey, 'pinned', '', 'open')
        if (res === false || res?.success === false) {
          throw new Error(resolveErrorMessage(res, 'launcher.openFileFailed'))
        }
      } else {
        const bridge = typeof window.__ztoolsLauncher?.openPath === 'function'
          ? window.__ztoolsLauncher
          : window.ztools?.shell
        if (typeof bridge?.openPath !== 'function') throw new Error(t('launcher.fileApiUnavailable'))
        // 冷启动时用使用记录占位的程序：等程序列表返回、拿到打开授权后再打开
        const target = item.pendingGrant ? await prepareItemForLaunch(item) : item
        if (!target) throw new Error(t('launcher.appListUnavailable'))
        const res = await bridge.openPath(target.path)
        if (res !== true && res?.success !== true) {
          throw new Error(resolveErrorMessage(res, 'launcher.openFileFailed'))
        }
      }
    } else if (item.mode === 'no-view' && item.pluginId) {
      // 无界面命令直接执行并提示结果；打开页面视图只会得到一个空白的“未识别视图”页
      await runNoViewCandidate(item)
    } else if (item.pluginId) {
      const result = await pluginsStore.openPlugin(item.pluginId, { featureCode: item.featureCode })
      if (result?.cancelled) return
      if (result?.success === false) throw new Error(resolveErrorMessage(result, 'launcher.launchPluginFailed'))
      if (result?.isDeclarative) uiStore.focusDeclarative()
      else uiStore.focusGrid()
    } else if (typeof item.action === 'function') {
      await item.action()
    }
  } catch (error) {
    toastError?.(resolveErrorMessage(error, 'search.executeFailed'))
  }
}

// 统一快捷键注册（跟随常用快捷键 FOCUS_SEARCH 动态更新，清空后不触发）
useKeymap(KEYMAP_SCOPES.GLOBAL, {
  onKeyDown: (_event, { combo }) => {
    if (matchesShellShortcut(combo, 'FOCUS_SEARCH')) {
      focusInput()
      return true
    }
    return false
  }
})

useKeymap(KEYMAP_SCOPES.SEARCH, {
  'ArrowDown': () => {
    if (!isFocused.value) return false
    if (isDropdownOpen.value && candidateCommands.value.length > 0) {
      moveActiveTo((activeIndex.value + 1) % candidateCommands.value.length)
      return true
    }
    // 下拉未展开时按 ↓ 将唯一焦点光环顺畅移交给下方卡片网格
    hintDismissed.value = true
    isDropdownOpen.value = false
    blurInput()
    uiStore.focusGrid()
    return true
  },
  'ArrowUp': () => {
    if (!isFocused.value || !isDropdownOpen.value || candidateCommands.value.length === 0) return false
    moveActiveTo((activeIndex.value - 1 + candidateCommands.value.length) % candidateCommands.value.length)
    return true
  },
  'Home': () => {
    if (!isFocused.value || !isDropdownOpen.value || candidateCommands.value.length === 0) return false
    moveActiveTo(0)
    return true
  },
  'End': () => {
    if (!isFocused.value || !isDropdownOpen.value || candidateCommands.value.length === 0) return false
    moveActiveTo(candidateCommands.value.length - 1)
    return true
  },
  'Ctrl+P': () => {
    if (!isFocused.value || !isDropdownOpen.value || candidateCommands.value.length === 0) return false
    const item = candidateCommands.value[activeIndex.value]
    if (!canPinItem(item)) return false
    void handleToggleCandidatePin(item)
    return true
  },
  'Ctrl+Enter': () => {
    if (!isFocused.value || !isDropdownOpen.value || candidateCommands.value.length === 0) return false
    const item = candidateCommands.value[activeIndex.value]
    if (item?.type !== 'market-plugin') return false
    const pid = String(item.pluginId || item.id || '').trim()
    if (!pid) return false
    isDropdownOpen.value = false
    if (isBundledPlugin(pid) && pluginsStore.isBundledHidden?.(pid)) {
      void executeCandidate(item)
      return true
    }
    void installWithFeedback(pid, async () => {
      if (!(await auth.ensureCanInstall())) return false
      track('plugin_clickinstall', pid)
      return true
    })
    return true
  },
  'Enter': () => {
    if (!isFocused.value) return false
    if (isDropdownOpen.value && candidateCommands.value.length > 0 && candidateCommands.value[activeIndex.value]) {
      executeCandidate(candidateCommands.value[activeIndex.value])
      return true
    }
    // 执行命令会收起下拉；命令没结束时再按回车是连按，不能变成去插件市场搜索
    if (pendingNoViewCount > 0) return true
    // 下拉未展开但搜索框聚焦时拦截 Enter 执行市场搜索，防止穿透到 PAGE 误打开底层卡片
    handleEnter()
    return true
  },
  'Escape': () => {
    if (!isFocused.value) return false
    // 市场页里这个框同时是列表的筛选条件，下拉又正好盖住列表：先只收起下拉，把键盘交给筛选后的列表，不能连筛选一起清掉
    const isFilteringMarket = isDropdownOpen.value && router.currentRoute?.value?.name === ROUTES.LIST.name
    isDropdownOpen.value = false
    // 其他页面有字时先清空并留住焦点，接着就能输入新词；没有字了再按一次才离开搜索框
    if (localValue.value && !isFilteringMarket) {
      localValue.value = ''
      return true
    }
    blurInput()
    uiStore.focusGrid()
    return true
  }
})

const closeDropdown = () => {
  clearBlurCloseTimer()
  isDropdownOpen.value = false
}

defineExpose({ focusInput, closeDropdown })
</script>

<template>
  <div class="relative w-full">
    <a-input
      ref="inputRef"
      v-model:value="localValue"
      :placeholder="placeholder || t('search.placeholder')"
      allow-clear
      @press-enter="handleEnter"
      @focus="onFocus"
      @blur="onBlur"
      class="rc-search-input"
      style="
        height: 32px;
        border-radius: var(--rc-radius-md);
        font-size: var(--rc-fs-body);
      "
    >
      <template #prefix>
        <SearchIcon class="w-4 h-4 mr-1 text-[var(--rc-text-muted)]" aria-hidden="true" />
      </template>
      <template #clearIcon><CircleXIcon class="input-clear-icon" aria-hidden="true" /></template>
    </a-input>

    <!-- 下拉命令面板：结果行与悬浮条相同（名称独占一行，路径或说明在第二行），比输入框更宽，长名称能看全 -->
    <transition name="dropdown-fade">
      <div v-if="isDropdownOpen && candidateCommands.length > 0" class="search-dropdown">
        <div class="search-dropdown-head">
          <span>{{ t('search.dropdownTitle') }}</span>
          <span>{{ t('search.dropdownHint') }}</span>
        </div>

        <div ref="listRef" class="search-dropdown-list custom-scrollbar">
          <SearchResultRow
            v-for="(item, idx) in candidateCommands"
            :key="item.key || item.pluginId || idx"
            :item="item"
            :active="activeIndex === idx"
            :parts="displayHighlightParts[idx]"
            @mousedown.prevent="isPrimaryPress($event) && executeCandidate(item)"
            @mousemove="handleRowPointerMove($event, idx)"
          />
        </div>
      </div>
    </transition>

    <!-- 搜索情境提示：引导全局唤起悬浮条 -->
    <transition name="hint-fade">
      <div
        v-if="currentGlobalWakeHotkey && isFocused && localValue && !hintDismissed && !isDropdownOpen"
        class="search-hint absolute left-0 right-0 top-full mt-1.5 select-none"
      >
        <span class="truncate">
          {{ t('search.wakeHintBefore') }} <ShortcutKeys :combo="currentGlobalWakeHotkey" /> {{ t('search.wakeHintAfter') }}
        </span>
        <div class="flex items-center gap-1 flex-shrink-0">
          <RcButton variant="primary" size="xs" class="search-hint-btn" @mousedown.prevent="isPrimaryPress($event) && tryGeekLauncher()">
            {{ t('search.tryIt') }}
          </RcButton>
          <button type="button" class="search-hint-close" :title="t('search.closeHint')" :aria-label="t('search.closeHint')" @mousedown.prevent="isPrimaryPress($event) && dismissHint()">
            <XIcon class="w-3 h-3" aria-hidden="true" />
          </button>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
/* a-input 的根元素就是 affix-wrapper，直接带上组件作用域 */
.rc-search-input.ant-input-affix-wrapper {
  background-color: var(--rc-surface) !important;
  border-color: var(--rc-border-highlight) !important;
  transition: border-color var(--rc-dur) ease, box-shadow var(--rc-dur) ease;
}

.rc-search-input :deep(.ant-input) {
  font-size: var(--rc-fs-body);
  background: transparent !important;
  color: var(--rc-text-primary);
  caret-color: var(--rc-accent);
}

.rc-search-input :deep(.ant-input::placeholder) {
  color: var(--rc-text-faint);
}

.rc-search-input.ant-input-affix-wrapper:hover {
  border-color: var(--rc-border-highlight) !important;
}

/* 聚焦：余烬橙光晕（全站除标志外唯一的光晕） */
.rc-search-input.ant-input-affix-wrapper-focused {
  border-color: transparent !important;
  box-shadow: var(--rc-focus-ring) !important;
}

.search-dropdown {
  position: absolute;
  top: 100%;
  left: 0;
  z-index: 40;
  /* 至少与输入框同宽，最多 600px；工作台最窄 900px 时右侧仍留出边距 */
  width: max(100%, min(600px, calc(100vw - 300px)));
  margin-top: 6px;
  overflow: hidden;
  user-select: none;
  border: 1px solid var(--rc-border);
  border-radius: var(--rc-radius-lg);
  background: var(--rc-surface);
  box-shadow: var(--rc-shadow-lg);
  color: var(--rc-text-primary);
}

.search-dropdown-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 14px;
  border-bottom: 1px solid var(--rc-border);
  font-size: var(--rc-fs-caption);
  font-weight: 600;
  color: var(--rc-text-faint);
}

.search-dropdown-list {
  /* 行高 46px 加间隔 1px，首尾留白合计 11px；最多 9 行（8 条候选加「在插件市场搜索」）。
     112px 是列表上方占用的高度加下方留白，窗口放不下 9 行时按整行减少，末行不会被切掉一半 */
  max-height: calc(round(down, min(9 * 47px, 100vh - 112px), 47px) + 11px);
  overflow-y: auto;
  padding: 6px 8px;
  /* 键盘滚动后上下仍留出内边距，正好停在整行 */
  scroll-padding-block: 6px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.search-hint {
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 6px 6px 12px;
  border-radius: var(--rc-radius-md);
  border: 1px solid var(--rc-border-highlight);
  background: var(--rc-surface);
  box-shadow: var(--rc-shadow-md);
  font-size: var(--rc-fs-small);
  color: var(--rc-text-secondary);
}

.search-hint-close {
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--rc-radius-sm);
  background: transparent;
  color: var(--rc-text-faint);
  cursor: pointer;
}

.search-hint-close:hover {
  background: var(--rc-surface-hover);
  color: var(--rc-text-primary);
}

.hint-fade-enter-active,
.hint-fade-leave-active,
.dropdown-fade-enter-active,
.dropdown-fade-leave-active {
  transition: opacity var(--rc-dur) ease, transform var(--rc-dur) ease;
}

.hint-fade-enter-from,
.hint-fade-leave-to,
.dropdown-fade-enter-from,
.dropdown-fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
</style>
