<script setup>
import { ref, computed, watch, nextTick, onBeforeUnmount, onMounted, provide } from 'vue'
import ShortcutKeys from '@/components/base/ShortcutKeys.vue'
import { useRoute, useRouter } from 'vue-router'

import Header from '@/components/Header.vue'
import Sidebar from '@/components/Sidebar.vue'
import WakeHotkeyGuideBanner from '@/components/WakeHotkeyGuideBanner.vue'

import {
  useNavStore,
  isWorkbenchRouteName,
  DECLARATIVE_ENTRY_SOURCES,
  resolveDeclarativeEntrySource
} from '@/stores/nav'
import { useUIStore } from '@/stores/ui'
import { useCategoriesStore } from '@/stores/categories'
import { usePluginsStore } from '@/stores/plugins'
import { useKeymap, KEYMAP_SCOPES } from '@/utils/keymap'
import { SHELL_SHORTCUTS, matchesShellShortcut } from '@/utils/shellShortcuts'
import { layoutExtraComponents } from '@edition'
import { ROUTES } from '@/router/routes'
import { useAppI18n } from '@/i18n'

const { t } = useAppI18n()
const route = useRoute()
const router = useRouter()
const nav = useNavStore()
const uiStore = useUIStore()
const categoriesStore = useCategoriesStore()
const pluginsStore = usePluginsStore()

const mainScrollRef = ref(null)
const activePage = ref(null)

const isDeclarativeView = computed(() => route.name === 'declarative')

// 各工作台页面共用下面这一个滚动容器，滚动位置统一在这里管理：离开页面时按地址记下；
// 后退、前进或退出插件时放回原处，打开新页面从顶部开始，只变查询参数时还是同一页，不动
const workbenchScrollPositions = new Map()
let historyTarget = ''
let restoredFullPath = ''
// 返回时页面内容可能还没加载全，高度不够放不回原处：记下目标和当时停住的位置，等页面通知内容到齐再补一次
let pendingRestore = null

// 同一个地址，跳转时可能是中文原文，从历史记录回来却是编码后的；重新解析一遍，写法就一致了
const scrollKeyOf = ({ name, params, query }) => router.resolve({ name, params, query }).fullPath

function setMainScrollTop(top) {
  if (mainScrollRef.value) mainScrollRef.value.scrollTop = top
}

function restoreMainScroll(top) {
  setMainScrollTop(top)
  const stoppedAt = mainScrollRef.value?.scrollTop ?? top
  // 滚动位置可能带小数，差 1px 以内算已经到位
  pendingRestore = top - stoppedAt > 1 ? { top, stoppedAt } : null
}

function finishMainScrollRestore() {
  const pending = pendingRestore
  pendingRestore = null
  // 等待期间用户自己滚动过，就不再挪动
  if (!pending || !mainScrollRef.value || Math.abs(mainScrollRef.value.scrollTop - pending.stoppedAt) > 1) return
  setMainScrollTop(pending.top)
}

// 路由对象看不出是后退还是打开新页面，先由历史记录的通知记下要去的地址；步数为 0 是直接改地址，算打开新页面
const stopHistoryListener = router.options.history.listen((location, _from, { delta }) => {
  historyTarget = delta !== 0 ? location : ''
})
const stopScrollSync = router.afterEach((to, from, failure) => {
  const isExitingPlugin =
    from.name === ROUTES.DECLARATIVE.name && to.fullPath === nav.lastWorkbenchRoute?.fullPath
  const isHistoryNavigation = historyTarget === to.fullPath
  // 连续后退时前一次会被取消，它的失败通知不能清掉后一次的记录
  if (isHistoryNavigation || !failure) historyTarget = ''
  if (failure) return

  const isReturning = isHistoryNavigation || isExitingPlugin
  restoredFullPath = isReturning ? to.fullPath : ''
  pendingRestore = null
  if (to.path === from.path) return

  // 这时页面还没有切换，读到的是旧页面的位置
  if (isWorkbenchRouteName(from.name) && mainScrollRef.value) {
    workbenchScrollPositions.set(scrollKeyOf(from), mainScrollRef.value.scrollTop)
  }
  if (!isReturning) {
    // 立刻回顶：新页面自带的定位（如留言深链）随后就开始滚动，等到下一拍再设会把它取消
    setMainScrollTop(0)
    return
  }
  // 放回原处要等返回的页面渲染出来，否则会按旧页面的高度截断
  const savedTop = workbenchScrollPositions.get(scrollKeyOf(to)) ?? 0
  nextTick(() => restoreMainScroll(savedTop))
})
onBeforeUnmount(() => {
  stopHistoryListener()
  stopScrollSync()
})

provide('mainScroll', {
  scrollToTop: () => setMainScrollTop(0),
  /** 当前页面是返回来的、位置已经放回原处；页面自带的定位（如留言深链）不要再滚一次 */
  isRestored: () => Boolean(restoredFullPath) && restoredFullPath === route.fullPath,
  /** 页面后加载的内容到齐后调用：返回时因页面不够高没放回原处的，补放一次 */
  finishRestore: finishMainScrollRestore
})

// 工作台核心页按路由名单实例复用，避免按分类/插件 ID/无害查询参数堆叠多个 keep-alive 实例
const routeViewKey = computed(() => {
  if (route.name === ROUTES.LIST.name) return ROUTES.LIST.name
  if (route.name === ROUTES.DETAILS.name) return ROUTES.DETAILS.name
  if (route.name === ROUTES.ADVANCED_SETTINGS.name) return ROUTES.ADVANCED_SETTINGS.name
  return String(route.name || route.path)
})

// 启动后预取分类与插件目录：分类给插件市场用；目录统计会同时同步下架状态，主页上已安装插件的「已下架」标记依赖它
onMounted(() => {
  categoriesStore.fetchCategories()
  pluginsStore.refreshCategoryCounts()
})

// 根据路由同步导航状态，并记录打开插件前的工作台路由
watch(
  () => ({
    name: route.name,
    category: route.params.category,
    path: route.path,
    fullPath: route.fullPath,
    params: route.params,
    query: route.query
  }),
  (toRoute, fromRoute) => {
    if (toRoute.name === 'list') {
      nav.setCategory(toRoute.category)
    } else if (toRoute.name) {
      nav.setPage(toRoute.name)
    }

    if (isWorkbenchRouteName(toRoute.name)) {
      nav.recordWorkbenchRoute(toRoute)
      if (fromRoute?.name === 'declarative') {
        nav.markEnteredDeclarative(false, DECLARATIVE_ENTRY_SOURCES.WORKBENCH)
      }
    } else if (toRoute.name === 'declarative') {
      const entrySource = resolveDeclarativeEntrySource(toRoute, fromRoute)
      nav.markEnteredDeclarative(Boolean(fromRoute && isWorkbenchRouteName(fromRoute.name)), entrySource)
    }
  },
  { immediate: true }
)

const openSearchOrActions = () => {
  window.__ztoolsFocusHomeSearch?.()
  uiStore.focusSearch()
}

const openGlobalActions = () => {
  uiStore.toggleGlobalActionPanel()
}

const handleBackToHome = () => {
  nav.setPage('my')
  router.push('/')
}

const goBackFromDetails = () => {
  if (window.history.state?.back) router.back()
  else handleBackToHome()
}

// 底栏左侧「打开 ↵」与右侧「动作 Ctrl+K」只在支持插件卡片交互的主页和插件市场显示
const showCardActions = computed(() => route.name === 'my' || (route.name === 'list' && activePage.value?.hasCardActions))
const isDetails = computed(() => route.name === 'details')

// 全局基础快捷键调度 (GLOBAL 作用域)：通过 onKeyDown 动态匹配当前常用快捷键配置，修改与清空即时生效
useKeymap(KEYMAP_SCOPES.GLOBAL, {
  'Escape': () => {
    if (route.name === 'declarative') {
      if (typeof activePage.value?.goBack === 'function') {
        void activePage.value.goBack()
      } else {
        void nav.exitDeclarative(router)
      }
      return true
    }
    // 详情页的 Esc 与页面左上角「返回」一致：回到来时的页面（通常是插件市场）
    if (route.name === 'details') {
      goBackFromDetails()
      return true
    }
    if (route.name !== 'my') {
      handleBackToHome()
      return true
    }
    return false
  },
  onKeyDown: (_event, { combo }) => {
    if (matchesShellShortcut(combo, 'FOCUS_SEARCH')) {
      openSearchOrActions()
      return true
    }
    if (matchesShellShortcut(combo, 'ACTION_PANEL')) {
      if (!showCardActions.value) return false
      openGlobalActions()
      return true
    }
    if (matchesShellShortcut(combo, 'TOGGLE_SIDEBAR')) {
      uiStore.toggleSidebar()
      return true
    }
    if (matchesShellShortcut(combo, 'OPEN_SETTINGS')) {
      nav.setPage('advanced-settings')
      if (route.name !== 'advanced-settings') router.push(ROUTES.ADVANCED_SETTINGS)
      return true
    }
    return false
  }
})
</script>

<template>
  <div
    class="h-screen overflow-hidden flex flex-col"
    style="background: var(--rc-canvas); color: var(--rc-text-primary)"
  >
    <Header v-if="!isDeclarativeView" />
    <div class="flex flex-1 overflow-hidden">
      <Sidebar v-if="!isDeclarativeView" />
      <!-- 页面内边距统一由 .rc-page / --rc-page-pad-* 提供，main 自身不再叠加一层 -->
      <main
        ref="mainScrollRef"
        class="flex-1 overflow-y-auto custom-scrollbar"
        :style="{
          background: 'var(--rc-canvas)',
          padding: '0'
        }"
      >
        <WakeHotkeyGuideBanner v-if="!isDeclarativeView" />
        <router-view v-slot="{ Component }">
          <keep-alive :exclude="['DeclarativePage']" :max="8">
            <component :is="Component" :key="routeViewKey" ref="activePage" />
          </keep-alive>
        </router-view>
      </main>
    </div>

    <!-- 底部动作栏：左侧当前可执行动作，右侧全局快捷键；按平台显示 ⌘ / Ctrl -->
    <footer v-if="!isDeclarativeView" class="action-bar select-none">
      <div class="flex items-center gap-4">
        <span v-if="showCardActions && uiStore.isGridFocused" class="action-hint is-primary">
          {{ t('common.open') }}
          <ShortcutKeys combo="Enter" />
        </span>
        <button
          v-if="route.name !== 'my'"
          type="button"
          class="action-hint"
          @click="isDetails ? goBackFromDetails() : handleBackToHome()"
        >
          {{ isDetails ? t('common.back') : t('nav.backToHome') }}
          <ShortcutKeys combo="Escape" />
        </button>
      </div>

      <div class="flex items-center gap-1">
        <button v-if="showCardActions" type="button" class="action-btn" @click="openGlobalActions">
          {{ t('nav.actions') }}
          <ShortcutKeys v-if="SHELL_SHORTCUTS.ACTION_PANEL" :combo="SHELL_SHORTCUTS.ACTION_PANEL" />
        </button>
        <button type="button" class="action-btn" @click="openSearchOrActions">
          {{ t('common.search') }}
          <ShortcutKeys v-if="SHELL_SHORTCUTS.FOCUS_SEARCH" :combo="SHELL_SHORTCUTS.FOCUS_SEARCH" />
        </button>
      </div>
    </footer>

    <!-- 版本附加的全局组件（官方版的登录弹窗，开源版没有） -->
    <component
      :is="extraComponent"
      v-for="(extraComponent, index) in layoutExtraComponents"
      :key="index"
    />
  </div>
</template>

<style scoped>
.action-bar {
  height: 36px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 10px 0 18px;
  border-top: 1px solid var(--rc-border);
  background: var(--rc-head);
  font-size: var(--rc-fs-small);
  color: var(--rc-text-muted);
}

.action-hint {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  padding: 0;
  font: inherit;
  color: var(--rc-text-muted);
  cursor: default;
}

button.action-hint {
  cursor: pointer;
}

button.action-hint:hover {
  color: var(--rc-text-primary);
}

.action-hint.is-primary {
  color: var(--rc-text-secondary);
}

.action-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 8px;
  border: none;
  border-radius: var(--rc-radius-sm);
  background: transparent;
  font: inherit;
  color: var(--rc-text-muted);
  cursor: pointer;
  transition: background-color var(--rc-dur) ease, color var(--rc-dur) ease;
}

.action-btn:hover {
  background: var(--rc-surface-hover);
  color: var(--rc-text-primary);
}

.fade-enter-active {
  transition: opacity 0.07s ease-in;
}
.fade-leave-active {
  transition: opacity 0.05s ease-out;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
