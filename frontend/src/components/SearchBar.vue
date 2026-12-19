<script setup>
import { CircleXIcon, SearchIcon, XIcon } from '@lucide/vue'
import { ref, watch, onMounted, onUnmounted, computed, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import ShortcutKeys from '@/components/base/ShortcutKeys.vue'
import { useUIStore } from '@/stores/ui'
import { usePluginsStore } from '@/stores/plugins'
import { useCommandSearch, canPinItem } from '@/composables/useCommandSearch'
import { usePluginInstall } from '@/composables/usePluginInstall'
import { useToast } from '@/composables/useToast'
import { useKeymap, KEYMAP_SCOPES } from '@/utils/keymap'
import { matchesShellShortcut } from '@/utils/shellShortcuts'
import { switchWindowMode, WINDOW_MODES } from '@/utils/windowMode'
import { routeUtils } from '@/router/routes'
import { isBundledPlugin } from '@/utils/bundledPlugins'
import { RcButton } from '@/components/base'
import SearchResultRow from '@/components/SearchResultRow.vue'
import { currentGlobalWakeHotkey } from '@/utils/globalWakeHotkey'
import { executeDeclarativeNoViewCommand } from '@/utils/declarativePluginLoader'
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
const { success: toastSuccess, error: toastError } = useToast()

const localValue = ref(props.modelValue || '')
const inputRef = ref(null)
const isFocused = ref(false)
const hintDismissed = ref(false)
const isDropdownOpen = ref(false)
const activeIndex = ref(0)
let blurCloseTimer = null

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

// 候选变少时（文件结果到达）选中项不能落到列表外
watch(() => candidateCommands.value.length, (length) => {
  if (activeIndex.value >= length) activeIndex.value = Math.max(0, length - 1)
})

// 键盘上下选择时把选中行滚进可见区域
const rowElements = new Map()
function registerRowEl(index, el) {
  const node = el?.$el ?? el
  if (node) rowElements.set(index, node)
  else rowElements.delete(index)
}
watch(activeIndex, (index) => {
  nextTick(() => rowElements.get(index)?.scrollIntoView?.({ block: 'nearest' }))
})

// 输入只更新下拉候选；跳到插件市场要按 Enter 或选「在插件市场搜索」（插件市场页里的实时筛选由 Header 负责）
watch(localValue, (newVal) => {
  emit('update:modelValue', newVal)
  search(newVal)
  activeIndex.value = 0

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

const onFocus = () => {
  clearBlurCloseTimer()
  isFocused.value = true
  uiStore.setSearchInputActive(true)
  uiStore.focusSearch()
  void pluginsStore.warmCatalogForSearch?.()
  if (localValue.value && localValue.value.trim()) {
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
      await pluginsStore.markRecent?.(item.pluginId)
      const res = await executeDeclarativeNoViewCommand(item.pluginId, { featureCode: item.featureCode || '', query: searchQuery.value })
      toastSuccess?.(resolveResponseMessage(res, 'launcher.commandExecuted', { name: item.name || item.title }))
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
      activeIndex.value = (activeIndex.value + 1) % candidateCommands.value.length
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
    activeIndex.value = (activeIndex.value - 1 + candidateCommands.value.length) % candidateCommands.value.length
    return true
  },
  'Home': () => {
    if (!isFocused.value || !isDropdownOpen.value || candidateCommands.value.length === 0) return false
    activeIndex.value = 0
    return true
  },
  'End': () => {
    if (!isFocused.value || !isDropdownOpen.value || candidateCommands.value.length === 0) return false
    activeIndex.value = candidateCommands.value.length - 1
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
    // 下拉未展开但搜索框聚焦时拦截 Enter 执行市场搜索，防止穿透到 PAGE 误打开底层卡片
    handleEnter()
    return true
  },
  'Escape': () => {
    if (!isFocused.value) return false
    if (isDropdownOpen.value && candidateCommands.value.length > 0) {
      isDropdownOpen.value = false
      blurInput()
      uiStore.focusGrid()
      return true
    }
    if (localValue.value) {
      localValue.value = ''
      isDropdownOpen.value = false
      return true
    }
    isDropdownOpen.value = false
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
        height: 34px;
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

        <div class="search-dropdown-list custom-scrollbar">
          <SearchResultRow
            v-for="(item, idx) in candidateCommands"
            :key="item.key || item.pluginId || idx"
            :ref="el => registerRowEl(idx, el)"
            :item="item"
            :active="activeIndex === idx"
            :parts="displayHighlightParts[idx]"
            @mousedown.prevent="executeCandidate(item)"
            @mouseenter="activeIndex = idx"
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
          <RcButton variant="primary" size="xs" class="search-hint-btn" @mousedown.prevent="tryGeekLauncher">
            {{ t('search.tryIt') }}
          </RcButton>
          <button type="button" class="search-hint-close" :title="t('search.closeHint')" :aria-label="t('search.closeHint')" @mousedown.prevent="dismissHint">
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
  max-height: min(440px, 62vh);
  overflow-y: auto;
  padding: 6px 8px;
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
