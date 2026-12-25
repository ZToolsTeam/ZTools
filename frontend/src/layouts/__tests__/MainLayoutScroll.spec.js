/**
 * 主内容区的滚动位置：所有工作台页面共用一个滚动容器，由主布局统一保存与恢复。
 * 使用与正式环境相同的 hash 历史，后退、前进走真实的 popstate。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, inject, nextTick } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createWebHashHistory } from 'vue-router'

import MainLayout from '../MainLayout.vue'
import Details from '@/pages/Details.vue'
import List from '@/pages/List.vue'
import { useNavStore } from '@/stores/nav'
import { useCategoriesStore } from '@/stores/categories'
import { usePluginsStore } from '@/stores/plugins'
import { dispatchKeyEvent } from '@/utils/keymap'

const apiMocks = vi.hoisted(() => ({ getPluginDetails: vi.fn() }))
vi.mock('@/api/apiserver', async (importOriginal) => ({
  ...(await importOriginal()),
  getCategories: vi.fn().mockResolvedValue([]),
  getPluginDetails: apiMocks.getPluginDetails
}))
vi.mock('@edition', () => import('@/edition-oss/index.js'))

const page = (name) => defineComponent({ name, template: `<div class="${name}">${name}</div>` })

describe('主内容区滚动位置', () => {
  let pinia
  let router
  let wrapper
  let mainScroll

  /** 历史记录的后退、前进是异步的，等 popstate 和随后的导航都结束 */
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    await flushPromises()
  }
  const go = async (location) => {
    await router.push(location)
    await flushPromises()
  }
  const historyGo = async (delta) => {
    router.go(delta)
    await settle()
  }
  const main = () => wrapper.find('main').element
  const scrollTo = (top) => {
    main().scrollTop = top
  }
  const top = () => main().scrollTop
  const path = () => router.currentRoute.value.fullPath

  function createTestRouter(overrides = {}) {
    const routes = {
      my: { path: '/', component: page('my-page') },
      list: { path: '/list/:category?', component: page('list-page') },
      details: { path: '/plugin/:pluginId', component: page('details-page') },
      about: { path: '/about', component: page('about-page') },
      'advanced-settings': { path: '/advanced-settings', component: page('settings-page') },
      declarative: { path: '/declarative/:pluginId?', component: page('DeclarativePage') }
    }
    return createRouter({
      history: createWebHashHistory(),
      routes: Object.entries(routes).map(([name, route]) => ({ name, ...route, ...overrides[name] }))
    })
  }

  async function mountLayout(overrides, onRouterReady) {
    router = createTestRouter(overrides)
    onRouterReady?.()
    await router.push('/')
    await router.isReady()
    wrapper = mount(MainLayout, {
      attachTo: document.body,
      global: {
        plugins: [pinia, router],
        stubs: {
          SearchBar: true, HeaderGeekModeTrigger: true, PluginCard3D: true, SkeletonCard: true, APagination: true, PluginDetailHeader: true
        }
      }
    })
    await flushPromises()
  }

  /** 记下主布局提供给页面的滚动接口 */
  const pageWithScroll = defineComponent({
    name: 'PageWithScroll',
    setup() {
      mainScroll = inject('mainScroll', null)
      return () => null
    }
  })

  beforeEach(() => {
    localStorage.clear()
    window.history.replaceState(null, '', '#/')
    pinia = createPinia()
    setActivePinia(pinia)
    mainScroll = null
    vi.spyOn(useCategoriesStore(), 'fetchCategories').mockResolvedValue([])
    vi.spyOn(usePluginsStore(), 'refreshCategoryCounts').mockResolvedValue(null)
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    router?.options.history.destroy()
    vi.restoreAllMocks()
  })

  it('从市场进详情再返回回到原位，前进也一样；打开的新页面从顶部开始', async () => {
    await mountLayout()
    await go('/list/system?q=进程')
    scrollTo(600)

    await go('/plugin/ocr')
    expect(top()).toBe(0)
    scrollTo(120)

    await historyGo(-1)
    expect(router.currentRoute.value.params.category).toBe('system')
    expect(top()).toBe(600)

    await historyGo(1)
    expect(path()).toBe('/plugin/ocr')
    expect(top()).toBe(120)
  })

  it.each([
    ['底栏的「返回」', async () => wrapper.get('footer .action-hint').trigger('click')],
    ['Esc', async () => dispatchKeyEvent(new KeyboardEvent('keydown', { key: 'Escape' }))]
  ])('主页进详情后用%s回去，回到主页原来的位置', async (_label, goBack) => {
    await mountLayout()
    scrollTo(420)
    await go('/plugin/ocr')
    expect(top()).toBe(0)

    await goBack()
    await settle()
    expect(path()).toBe('/')
    expect(top()).toBe(420)
  })

  it('等返回的页面渲染出来再放回位置：早了会改到旧页面，还会按旧页面的高度截断', async () => {
    await mountLayout()
    await go('/list/system')
    scrollTo(600)
    await go('/plugin/ocr')

    const writes = []
    let current = top()
    Object.defineProperty(main(), 'scrollTop', {
      configurable: true,
      get: () => current,
      set: (value) => {
        current = value
        writes.push([value, wrapper.find('.list-page').exists()])
      }
    })
    await historyGo(-1)
    expect(writes).toEqual([[600, true]])
  })

  it('再次点进同一个页面算新打开，从顶部开始，不沿用上次离开时的位置', async () => {
    await mountLayout()
    await go('/list/system')
    scrollTo(600)
    await go('/about')
    scrollTo(80)

    await go('/list/system')
    expect(top()).toBe(0)
    await go('/list/media')
    expect(top()).toBe(0)

    // 直接改地址同样会触发 popstate，但不是后退
    scrollTo(300)
    await go('/about')
    window.location.hash = '#/list/media'
    await settle()
    expect(path()).toBe('/list/media')
    expect(top()).toBe(0)
  })

  it('只变查询参数时不动：输入搜索词、清掉一次性参数、在搜索词之间后退都算同一页', async () => {
    await mountLayout()
    await go('/list/system')
    scrollTo(500)

    await router.replace('/list/system?q=a')
    await flushPromises()
    expect(top()).toBe(500)
    await go('/list/system?q=ab')
    expect(top()).toBe(500)

    scrollTo(300)
    await historyGo(-1)
    expect(path()).toBe('/list/system?q=a')
    expect(top()).toBe(300)
  })

  it('退出插件回到打开前的位置，插件里跳去别的页面从顶部开始', async () => {
    await mountLayout()
    const nav = useNavStore()
    await go('/list/system')
    scrollTo(260)

    await go('/declarative/ocr')
    expect(top()).toBe(0)
    nav.exitDeclarativeToWorkbench(router)
    await settle()
    expect(path()).toBe('/list/system')
    expect(top()).toBe(260)

    // 打开插件的历史不是从工作台来的时候，退出用的是跳转而不是后退
    await go('/declarative/ocr')
    nav.markEnteredDeclarative(false)
    nav.exitDeclarativeToWorkbench(router)
    await settle()
    expect(path()).toBe('/list/system')
    expect(top()).toBe(260)

    await go('/declarative/ocr')
    scrollTo(90)
    await go('/advanced-settings')
    expect(top()).toBe(0)
  })

  it('[竞态] 连点打开两个页面，只认最后一个；原页面的位置不被覆盖', async () => {
    await mountLayout()
    await go('/list/system')
    scrollTo(400)

    void router.push('/plugin/a')
    void router.push('/plugin/b')
    await settle()
    expect(path()).toBe('/plugin/b')
    expect(top()).toBe(0)

    await historyGo(-1)
    expect(path()).toBe('/list/system')
    expect(top()).toBe(400)
  })

  it('[竞态] 连续后退时前一次被取消，仍回到最后那一页的原位', async () => {
    await mountLayout()
    await go('/list/system')
    scrollTo(400)
    await go('/plugin/a')
    scrollTo(150)
    await go('/about')

    const guards = {}
    const removeGuard = router.beforeEach((to) => new Promise((resolve) => { guards[to.name] = resolve }))
    router.back()
    await settle()
    router.back()
    await settle()
    // 前一次先有结果（被取消），后一次还在等
    guards.details()
    await settle()
    guards.list()
    await settle()
    removeGuard()

    expect(path()).toBe('/list/system')
    expect(top()).toBe(400)
  })

  it('[异常] 后退被拦下时原地不动；之后再打开那个页面仍从顶部开始', async () => {
    await mountLayout()
    await go('/list/system')
    scrollTo(400)
    await go('/about')
    scrollTo(70)

    const removeGuard = router.beforeEach(() => false)
    await historyGo(-1)
    removeGuard()
    expect(path()).toBe('/about')
    expect(top()).toBe(70)

    await go('/list/system')
    expect(top()).toBe(0)
  })

  it('提供给页面的接口：能回到顶部，并能分清当前位置是不是返回时恢复的', async () => {
    await mountLayout({ details: { component: pageWithScroll } })
    await go('/plugin/a?section=comments')
    expect(mainScroll.isRestored()).toBe(false)
    scrollTo(300)
    mainScroll.scrollToTop()
    expect(top()).toBe(0)

    scrollTo(300)
    await go('/about')
    await historyGo(-1)
    expect(top()).toBe(300)
    expect(mainScroll.isRestored()).toBe(true)

    // 返回之后又在同一页点开留言链接，是新的跳转，应当重新定位
    await go('/plugin/a')
    expect(mainScroll.isRestored()).toBe(false)
    await go('/plugin/a?section=comments')
    expect(mainScroll.isRestored()).toBe(false)
  })

  it('主布局卸载时注销对导航和历史记录的监听', async () => {
    const stops = []
    await mountLayout(undefined, () => {
      for (const [target, key] of [[router, 'afterEach'], [router.options.history, 'listen']]) {
        const register = target[key]
        vi.spyOn(target, key).mockImplementation((listener) => {
          const stop = vi.fn(register(listener))
          stops.push(stop)
          return stop
        })
      }
    })
    expect(stops.length).toBeGreaterThanOrEqual(2)
    expect(stops.some((stop) => stop.mock.calls.length > 0)).toBe(false)

    wrapper.unmount()
    wrapper = null
    expect(stops.every((stop) => stop.mock.calls.length === 1)).toBe(true)
  })

  it('接连打开两个插件的详情都从顶部开始；请求返回后更新内容不动位置', async () => {
    const pluginsStore = usePluginsStore()
    const entry = (pid, name = pid) => ({ pluginId: pid, name, version: '1.0.0', downloadUrl: '', screenshots: [] })
    const details = {}
    pluginsStore.installedSet = new Set(['installed'])
    pluginsStore.getCatalogEntry = (pid) => entry(pid)
    apiMocks.getPluginDetails.mockImplementation((pid) => new Promise((resolve) => { details[pid] = resolve }))
    await mountLayout({ details: { component: Details } })
    scrollTo(500)
    await go('/plugin/a')
    expect(top()).toBe(0)

    scrollTo(200)
    details.a(entry('a', '最新内容'))
    await flushPromises()
    expect(wrapper.findComponent(Details).vm.plugin.name).toBe('最新内容')
    expect(top()).toBe(200)

    await go('/plugin/b')
    expect(top()).toBe(0)
  })

  describe('插件市场', () => {
    let pluginsStore

    const plugins = (prefix) =>
      Array.from({ length: 20 }, (_, i) => ({ pluginId: `${prefix}-${i}`, name: `${prefix} ${i}` }))

    beforeEach(() => {
      pluginsStore = usePluginsStore()
      useCategoriesStore().items = [{ id: 'system', name: '系统工具' }]
      pluginsStore.installedSet = new Set(['installed'])
      pluginsStore.hasDisplayableCatalog = () => true
      pluginsStore.checkInstalledUpdates = vi.fn().mockResolvedValue()
      pluginsStore.countPluginsBySource = vi.fn().mockResolvedValue({ all: 60, official: 0, community: 60 })
      pluginsStore.loadWithCache = vi.fn(async ({ page: current }) => ({ list: plugins(`p${current}`), total: 60 }))
    })

    const openMarket = async () => {
      await mountLayout({ list: { component: List } })
      await go('/list/system')
      return wrapper.findComponent(List)
    }

    it('翻页后回到列表顶部；进详情再返回，页码和位置都在', async () => {
      const list = await openMarket()
      scrollTo(900)
      await list.vm.handlePaginationChange(2)
      await flushPromises()
      expect(list.vm.items[0].pluginId).toBe('p2-0')
      expect(top()).toBe(0)

      scrollTo(700)
      await go('/plugin/p2-3')
      await historyGo(-1)
      expect(list.vm.page).toBe(2)
      expect(top()).toBe(700)
    })

    it('在详情页期间市场目录换了新的：返回后内容静默更新，不出骨架，位置不丢', async () => {
      const list = await openMarket()
      scrollTo(800)
      await go('/plugin/p1-3')

      let resolveList
      pluginsStore.loadWithCache = vi.fn(() => new Promise((resolve) => { resolveList = resolve }))
      pluginsStore.catalogRevision += 1
      await flushPromises()
      expect(pluginsStore.loadWithCache).not.toHaveBeenCalled()

      await historyGo(-1)
      expect(pluginsStore.loadWithCache).toHaveBeenCalledTimes(1)
      expect(top()).toBe(800)
      expect(wrapper.findAll('skeleton-card-stub')).toHaveLength(0)
      expect(wrapper.findAll('plugin-card3-d-stub')).toHaveLength(20)

      resolveList({ list: plugins('new'), total: 60 })
      await flushPromises()
      await nextTick()
      expect(list.vm.items[0].pluginId).toBe('new-0')
      expect(top()).toBe(800)
    })
  })
})
