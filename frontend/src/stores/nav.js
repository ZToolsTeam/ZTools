import { defineStore } from 'pinia'
import { ROUTES } from '@/router/routes'
import { switchWindowMode, WINDOW_MODES } from '@/utils/windowMode'

const NON_WORKBENCH_ROUTE_NAMES = new Set(['declarative', 'popout', 'launcher'])

export const DECLARATIVE_ENTRY_SOURCES = Object.freeze({
  WORKBENCH: 'workbench',
  LAUNCHER: 'launcher'
})

export function isWorkbenchRouteName(name) {
  return Boolean(name && !NON_WORKBENCH_ROUTE_NAMES.has(String(name)))
}

export function normalizeDeclarativeEntrySource(source) {
  return source === DECLARATIVE_ENTRY_SOURCES.LAUNCHER
    ? DECLARATIVE_ENTRY_SOURCES.LAUNCHER
    : DECLARATIVE_ENTRY_SOURCES.WORKBENCH
}

export function resolveDeclarativeEntrySource(toRoute, fromRoute) {
  const querySource = typeof toRoute?.query?.source === 'string'
    ? toRoute.query.source.trim()
    : ''
  if (querySource === DECLARATIVE_ENTRY_SOURCES.LAUNCHER) {
    return DECLARATIVE_ENTRY_SOURCES.LAUNCHER
  }
  if (querySource === DECLARATIVE_ENTRY_SOURCES.WORKBENCH) {
    return DECLARATIVE_ENTRY_SOURCES.WORKBENCH
  }
  if (fromRoute?.name === 'launcher') {
    return DECLARATIVE_ENTRY_SOURCES.LAUNCHER
  }
  return DECLARATIVE_ENTRY_SOURCES.WORKBENCH
}

export const useNavStore = defineStore('nav', {
  state: () => ({
    currentCategory: '',
    currentPage: '',
    isInCategoryMode: false,
    // 记录进入未分离插件前所在的主窗口工作台路由快照，供 Esc 退出插件时精准恢复
    lastWorkbenchRoute: null,
    // 标记当前声明式插件页是否由工作台页面直接推入历史栈（为 true 时优先 router.back() 保持历史栈干净）
    canBackFromDeclarative: false,
    // 记录进入当前声明式插件的来源：'workbench'（工作台）| 'launcher'（悬浮条）
    declarativeEntrySource: DECLARATIVE_ENTRY_SOURCES.WORKBENCH,
    // 跨 Header 卸载/重挂载保留主窗口顶部搜索框输入词
    headerSearchKeyword: ''
  }),
  actions: {
    setCategory(c) {
      this.currentCategory = c || ''
      this.currentPage = ''
      this.isInCategoryMode = true
    },
    setPage(page) {
      this.currentPage = page
      this.currentCategory = ''
      this.isInCategoryMode = false
    },
    recordWorkbenchRoute(routeSnapshot) {
      if (!routeSnapshot || typeof routeSnapshot !== 'object') return
      if (!isWorkbenchRouteName(routeSnapshot.name)) return
      this.lastWorkbenchRoute = {
        name: routeSnapshot.name || '',
        path: routeSnapshot.path || '',
        fullPath: routeSnapshot.fullPath || routeSnapshot.path || '/',
        params: routeSnapshot.params ? { ...routeSnapshot.params } : {},
        query: routeSnapshot.query ? { ...routeSnapshot.query } : {}
      }
    },
    setDeclarativeEntrySource(source) {
      this.declarativeEntrySource = normalizeDeclarativeEntrySource(source)
    },
    markEnteredDeclarative(fromWorkbench = true, source = DECLARATIVE_ENTRY_SOURCES.WORKBENCH) {
      this.canBackFromDeclarative = Boolean(fromWorkbench)
      this.declarativeEntrySource = normalizeDeclarativeEntrySource(source)
    },
    setHeaderSearchKeyword(keyword) {
      this.headerSearchKeyword = typeof keyword === 'string' ? keyword : ''
    },
    /**
     * 从未分离声明式插件页退出并返回打开插件前的工作台界面
     */
    exitDeclarativeToWorkbench(router) {
      this.declarativeEntrySource = DECLARATIVE_ENTRY_SOURCES.WORKBENCH
      if (!router) return
      if (this.canBackFromDeclarative && typeof router.back === 'function') {
        this.canBackFromDeclarative = false
        router.back()
        return
      }
      this.canBackFromDeclarative = false
      if (this.lastWorkbenchRoute) {
        const target = this.lastWorkbenchRoute.fullPath || this.lastWorkbenchRoute
        router.push(target)
        return
      }
      router.push(ROUTES.HOME)
    },
    /**
     * 按记录的进入来源退出声明式插件：
     * - 工作台进入：返回进入前的工作台页面
     * - 悬浮条进入：呼出悬浮条（双窗口模式由宿主同步隐藏主窗口），并卸载主窗口插件回到工作台路由
     */
    async exitDeclarative(router, options = {}) {
      const source = normalizeDeclarativeEntrySource(options.source ?? this.declarativeEntrySource)
      this.declarativeEntrySource = DECLARATIVE_ENTRY_SOURCES.WORKBENCH

      if (source === DECLARATIVE_ENTRY_SOURCES.LAUNCHER) {
        const launcherBridge = typeof window !== 'undefined' ? window.__ztoolsLauncher : null
        if (typeof launcherBridge?.show === 'function') {
          try {
            const res = await launcherBridge.show()
            if (res?.success === false) {
              console.warn('[nav] 返回悬浮条失败，降级退回工作台:', res?.error || res)
            }
          } catch (err) {
            console.warn('[nav] 调用悬浮条显示接口异常，降级退回工作台:', err)
          }
          // 无论悬浮条桥接是否成功，主窗口都必须离开插件路由，避免插件会话残留或下次打开主窗口停在旧插件页
          this.exitDeclarativeToWorkbench(router)
          return
        }

        // 单窗口降级模式（浏览器预览 / 无原生独立悬浮窗桥接）：切回悬浮条形态并跳转 /launcher
        this.canBackFromDeclarative = false
        try {
          await switchWindowMode(WINDOW_MODES.LAUNCHER)
        } catch (err) {
          console.warn('[nav] 切换悬浮条窗口形态失败:', err)
        }
        if (router) {
          const hasLauncherRoute = typeof router.hasRoute === 'function'
            ? router.hasRoute('launcher')
            : Boolean(router.resolve?.('/launcher')?.matched?.length)
          if (hasLauncherRoute) {
            await router.push({ name: 'launcher' })
            return
          }
        }
      }

      this.exitDeclarativeToWorkbench(router)
    }
  }
})
