import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import {
  useNavStore,
  DECLARATIVE_ENTRY_SOURCES,
  normalizeDeclarativeEntrySource,
  resolveDeclarativeEntrySource
} from '../nav'
import { windowModeState, WINDOW_MODES, _resetWindowModeForTesting } from '@/utils/windowMode'

describe('useNavStore', () => {
  let originalLauncherBridge

  beforeEach(() => {
    setActivePinia(createPinia())
    _resetWindowModeForTesting()
    originalLauncherBridge = window.__ztoolsLauncher
    delete window.__ztoolsLauncher
  })

  afterEach(() => {
    if (originalLauncherBridge === undefined) {
      delete window.__ztoolsLauncher
    } else {
      window.__ztoolsLauncher = originalLauncherBridge
    }
    vi.restoreAllMocks()
  })

  it('初始状态正确', () => {
    const store = useNavStore()
    expect(store.currentCategory).toBe('')
    expect(store.currentPage).toBe('')
    expect(store.isInCategoryMode).toBe(false)
    expect(store.lastWorkbenchRoute).toBeNull()
    expect(store.canBackFromDeclarative).toBe(false)
    expect(store.headerSearchKeyword).toBe('')
  })

  it('setCategory 设置分类并清空 page', () => {
    const store = useNavStore()
    store.setPage('settings')
    store.setCategory('tools')
    expect(store.currentCategory).toBe('tools')
    expect(store.currentPage).toBe('')
    expect(store.isInCategoryMode).toBe(true)
  })

  it('setCategory 传空值时 currentCategory 为空字符串', () => {
    const store = useNavStore()
    store.setCategory(null)
    expect(store.currentCategory).toBe('')
    expect(store.isInCategoryMode).toBe(true)
  })

  it('setPage 设置页面并清空 category', () => {
    const store = useNavStore()
    store.setCategory('tools')
    store.setPage('settings')
    expect(store.currentPage).toBe('settings')
    expect(store.currentCategory).toBe('')
    expect(store.isInCategoryMode).toBe(false)
  })

  it('setCategory 和 setPage 互斥切换', () => {
    const store = useNavStore()
    store.setCategory('design')
    expect(store.isInCategoryMode).toBe(true)
    store.setPage('my')
    expect(store.isInCategoryMode).toBe(false)
    store.setCategory('dev')
    expect(store.isInCategoryMode).toBe(true)
  })

  it('recordWorkbenchRoute 仅记录工作台路由并忽略 declarative/popout/launcher，exitDeclarativeToWorkbench 按优先级精准恢复', () => {
    const store = useNavStore()
    const router = {
      back: vi.fn(),
      push: vi.fn()
    }

    // 1. 无历史记录与工作台快照时，兜底返回首页
    store.exitDeclarativeToWorkbench(router)
    expect(router.push).toHaveBeenCalledWith({ name: 'my' })
    router.push.mockClear()

    // 2. 记录工作台路由（忽略非工作台路由）
    store.recordWorkbenchRoute({
      name: 'list',
      path: '/list/系统工具',
      fullPath: '/list/系统工具?q=清理',
      params: { category: '系统工具' },
      query: { q: '清理' }
    })
    store.recordWorkbenchRoute({
      name: 'declarative',
      path: '/declarative/process-monitor',
      fullPath: '/declarative/process-monitor'
    })
    expect(store.lastWorkbenchRoute.name).toBe('list')
    expect(store.lastWorkbenchRoute.fullPath).toBe('/list/系统工具?q=清理')

    // 3. 从工作台正向推入 declarative 时，优先走 router.back()
    store.markEnteredDeclarative(true)
    store.exitDeclarativeToWorkbench(router)
    expect(router.back).toHaveBeenCalledTimes(1)
    expect(store.canBackFromDeclarative).toBe(false)

    // 4. 非直接 back 场景（如从独立窗口收回后退出），回退到 lastWorkbenchRoute.fullPath
    store.exitDeclarativeToWorkbench(router)
    expect(router.push).toHaveBeenCalledWith('/list/系统工具?q=清理')
  })

  it('normalizeDeclarativeEntrySource / resolveDeclarativeEntrySource 正确归一化与解析进入来源', () => {
    expect(normalizeDeclarativeEntrySource('launcher')).toBe(DECLARATIVE_ENTRY_SOURCES.LAUNCHER)
    expect(normalizeDeclarativeEntrySource('workbench')).toBe(DECLARATIVE_ENTRY_SOURCES.WORKBENCH)
    expect(normalizeDeclarativeEntrySource('')).toBe(DECLARATIVE_ENTRY_SOURCES.WORKBENCH)
    expect(normalizeDeclarativeEntrySource('unknown')).toBe(DECLARATIVE_ENTRY_SOURCES.WORKBENCH)

    expect(resolveDeclarativeEntrySource({ query: { source: 'launcher' } }, { name: 'list' })).toBe('launcher')
    expect(resolveDeclarativeEntrySource({ query: { source: 'workbench' } }, { name: 'launcher' })).toBe('workbench')
    expect(resolveDeclarativeEntrySource({ query: {} }, { name: 'launcher' })).toBe('launcher')
    expect(resolveDeclarativeEntrySource({ query: {} }, { name: 'my' })).toBe('workbench')
    expect(resolveDeclarativeEntrySource(null, null)).toBe('workbench')
  })

  it('exitDeclarative 按来源返回：工作台来源仅回工作台；悬浮条来源（双窗口）先呼出悬浮条并卸载主窗口插件', async () => {
    const store = useNavStore()
    const callOrder = []
    const showLauncher = vi.fn(async () => {
      callOrder.push('launcher.show')
      return { success: true }
    })
    window.__ztoolsLauncher = { show: showLauncher }
    const router = {
      back: vi.fn(() => callOrder.push('router.back')),
      push: vi.fn(() => callOrder.push('router.push'))
    }

    store.recordWorkbenchRoute({
      name: 'list',
      path: '/list/dev',
      fullPath: '/list/dev'
    })

    // 1. 从工作台进入：退出仅回工作台，不呼出悬浮条
    store.markEnteredDeclarative(true, 'workbench')
    await store.exitDeclarative(router)
    expect(showLauncher).not.toHaveBeenCalled()
    expect(router.back).toHaveBeenCalledTimes(1)
    expect(store.declarativeEntrySource).toBe('workbench')

    // 2. 从悬浮条进入：先呼出悬浮条（隐藏主窗口），再退回工作台路由卸载插件
    callOrder.length = 0
    store.markEnteredDeclarative(true, 'launcher')
    await store.exitDeclarative(router)
    expect(showLauncher).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(['launcher.show', 'router.back'])
    expect(store.declarativeEntrySource).toBe('workbench')
  })

  it('[破坏性] exitDeclarative 悬浮条桥接失败或抛异常时不崩溃，降级卸载插件退回工作台', async () => {
    const store = useNavStore()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const router = {
      back: vi.fn(),
      push: vi.fn()
    }
    store.recordWorkbenchRoute({
      name: 'details',
      path: '/details/json-format',
      fullPath: '/details/json-format'
    })

    window.__ztoolsLauncher = { show: vi.fn().mockResolvedValue({ success: false, error: 'window unavailable' }) }
    store.markEnteredDeclarative(false, 'launcher')
    await store.exitDeclarative(router)
    expect(warnSpy).toHaveBeenCalled()
    expect(router.push).toHaveBeenCalledWith('/details/json-format')

    router.push.mockClear()
    window.__ztoolsLauncher = { show: vi.fn().mockRejectedValue(new Error('IPC 断开')) }
    store.markEnteredDeclarative(false, 'launcher')
    await store.exitDeclarative(router)
    expect(router.push).toHaveBeenCalledWith('/details/json-format')
    expect(store.declarativeEntrySource).toBe('workbench')
  })

  it('exitDeclarative 在无原生悬浮窗桥接的单窗口降级模式下切回悬浮条路由', async () => {
    const store = useNavStore()
    const router = {
      back: vi.fn(),
      push: vi.fn().mockResolvedValue(undefined),
      hasRoute: vi.fn((name) => name === 'launcher')
    }

    store.markEnteredDeclarative(false, 'launcher')
    await store.exitDeclarative(router)
    expect(windowModeState.currentMode).toBe(WINDOW_MODES.LAUNCHER)
    expect(router.push).toHaveBeenCalledWith({ name: 'launcher' })
    expect(store.declarativeEntrySource).toBe('workbench')
  })
})
