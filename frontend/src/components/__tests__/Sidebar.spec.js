import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'

import Sidebar from '../Sidebar.vue'
import { useNavStore } from '@/stores/nav'
import { useCategoriesStore } from '@/stores/categories'
import { usePluginsStore } from '@/stores/plugins'
import { useUIStore } from '@/stores/ui'
import { ROUTES } from '@/router/routes'
import { feedbackEntry } from '@edition'

// 模拟路由响应式状态
const mockRoute = reactive({ name: 'my', path: '/', params: {} })
const mockPush = vi.fn()

vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal()),
  useRoute: () => mockRoute,
  useRouter: () => ({ push: mockPush })
}))

describe('Sidebar.vue 侧边栏高亮与导航测试', () => {
  let pinia

  beforeEach(() => {
    localStorage.clear()
    pinia = createPinia()
    setActivePinia(pinia)
    mockPush.mockReset()
    mockRoute.name = 'my'
    mockRoute.path = '/'
    mockRoute.params = {}

    const categoriesStore = useCategoriesStore()
    categoriesStore.fetchCategories = vi.fn()
    categoriesStore.items = [
      { name: '系统工具' },
      { name: '办公效率' }
    ]
    categoriesStore.loaded = true
    categoriesStore.loading = false
    categoriesStore.error = null

    pluginsStore = usePluginsStore()
    pluginsStore.refreshCategoryCounts = vi.fn()
  })

  let pluginsStore

  const itemTexts = (wrapper) => wrapper.findAll('.sidebar-item').map((i) => i.text().trim())

  it('侧栏在「插件市场」下方列出插件分类，收起时只显示图标，展开显示图标和文字', async () => {
    const wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
    const texts = itemTexts(wrapper)
    expect(texts).toContain('主页')
    expect(texts).toContain('插件市场')
    expect(texts).toContain('系统工具')
    expect(texts).toContain('办公效率')

    // 点击边界居中的收起按钮：展开态显示左箭头，收起后显示右箭头，只保留图标、隐藏文字标签
    const toggleBtn = wrapper.find('aside.sidebar-root > .sidebar-toggle-btn')
    expect(toggleBtn.exists()).toBe(true)
    expect(toggleBtn.find('.lucide-chevron-left').exists()).toBe(true)
    await toggleBtn.trigger('click')
    expect(useUIStore().isSidebarCollapsed).toBe(true)
    expect(wrapper.find('aside.sidebar-root').classes()).toContain('is-collapsed')
    expect(toggleBtn.find('.lucide-chevron-right').exists()).toBe(true)
    expect(wrapper.findAll('.sidebar-label')).toHaveLength(0)
    expect(wrapper.findAll('.sidebar-item svg').length).toBeGreaterThan(0)

    // 再次点击展开：恢复显示图标和文字
    await toggleBtn.trigger('click')
    expect(useUIStore().isSidebarCollapsed).toBe(false)
    expect(wrapper.find('aside.sidebar-root').classes()).not.toContain('is-collapsed')
    expect(toggleBtn.find('.lucide-chevron-left').exists()).toBe(true)
    expect(wrapper.findAll('.sidebar-label').length).toBeGreaterThan(0)
  })

  it('初始状态下“主页”为激活高亮状态', () => {
    const wrapper = mount(Sidebar, {
      global: { plugins: [pinia] }
    })

    const items = wrapper.findAll('.sidebar-item')
    const myItem = items.find((i) => i.text().includes('主页'))
    expect(myItem.classes()).toContain('active')
  })

  it('点击设置时立即获得 active 高亮，并推入 ADVANCED_SETTINGS 路由', async () => {
    const wrapper = mount(Sidebar, {
      global: { plugins: [pinia] }
    })
    const nav = useNavStore()

    const items = wrapper.findAll('.sidebar-item')
    const settingsItem = items.find((i) => i.text().includes('设置'))
    expect(settingsItem).toBeDefined()

    await settingsItem.trigger('click')

    expect(nav.currentPage).toBe('advanced-settings')
    expect(settingsItem.classes()).toContain('active')
    expect(mockPush).toHaveBeenCalledWith(ROUTES.ADVANCED_SETTINGS)
  })

  it('点击关于时立即获得 active 高亮，并推入 ABOUT 路由', async () => {
    const wrapper = mount(Sidebar, {
      global: { plugins: [pinia] }
    })
    const nav = useNavStore()

    const items = wrapper.findAll('.sidebar-item')
    const aboutItem = items.find((i) => i.text().includes('关于'))
    expect(aboutItem).toBeDefined()

    await aboutItem.trigger('click')

    expect(nav.currentPage).toBe('about')
    expect(aboutItem.classes()).toContain('active')
    expect(mockPush).toHaveBeenCalledWith(ROUTES.ABOUT)
  })

  // 反馈入口随版本变化：官方版进入端内反馈页，开源版打开 GitHub Issues（两种版本的细节用例见各自的测试）
  it('点击反馈建议按当前版本的入口配置跳转', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined)
    window.ztools = { shell: { openExternal } }
    const wrapper = mount(Sidebar, {
      global: { plugins: [pinia] }
    })
    const nav = useNavStore()

    const items = wrapper.findAll('.sidebar-item')
    const feedbackItem = items.find((i) => i.text().includes(feedbackEntry.title))
    expect(Boolean(feedbackItem)).toBe(feedbackEntry.visible)
    if (!feedbackItem) return

    await feedbackItem.trigger('click')

    if (feedbackEntry.routeName) {
      expect(nav.currentPage).toBe(feedbackEntry.routeName)
      expect(feedbackItem.classes()).toContain('active')
      expect(mockPush).toHaveBeenCalledWith({ name: feedbackEntry.routeName })
      expect(openExternal).not.toHaveBeenCalled()
    } else {
      expect(openExternal).toHaveBeenCalledWith(feedbackEntry.externalUrl)
      expect(mockPush).not.toHaveBeenCalled()
    }
    delete window.ztools
  })

  it('[边界] 在插件市场的具体分类下，侧栏高亮对应分类项，其它项互斥不高亮', async () => {
    const wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
    const nav = useNavStore()
    nav.setCategory('系统工具')
    await wrapper.vm.$nextTick()
    const items = wrapper.findAll('.sidebar-item')
    const active = items.filter((i) => i.classes().includes('active')).map((i) => i.text().trim())
    expect(active).toEqual(['系统工具'])
  })

  it('外部路由切换同步到 nav 与高亮', async () => {
    const wrapper = mount(Sidebar, {
      global: { plugins: [pinia] }
    })
    const nav = useNavStore()

    mockRoute.name = 'about'
    mockRoute.path = '/about'
    await wrapper.vm.$nextTick()

    expect(nav.currentPage).toBe('about')
    const aboutItem = wrapper.findAll('.sidebar-item').find((i) => i.text().includes('关于'))
    expect(aboutItem.classes()).toContain('active')
  })

  it('点「插件市场」进入无分类的列表页并高亮，点具体分类进入对应分类页', async () => {
    const wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
    const market = wrapper.findAll('.sidebar-item').find((i) => i.text().includes('插件市场'))
    await market.trigger('click')
    expect(mockPush).toHaveBeenCalledWith({ ...ROUTES.LIST, params: { category: '' } })
    expect(market.classes()).toContain('active')

    const sysCat = wrapper.findAll('.sidebar-item').find((i) => i.text().includes('系统工具'))
    await sysCat.trigger('click')
    expect(mockPush).toHaveBeenCalledWith({ ...ROUTES.LIST, params: { category: 'system' } })
    expect(sysCat.classes()).toContain('active')
  })

  describe('分类加载状态', () => {
    const categoryArea = (wrapper) => wrapper.find('.sidebar-category-list')
    const skeletonRows = (wrapper) => categoryArea(wrapper).findAll('.sidebar-item[aria-hidden="true"]')
    // 前面用例的侧栏没有卸载，共用的路由一变它们就会把当前 pinia 换成旧的，所以取 store 时要指明 pinia

    it('目录请求期间已有分类就直接显示，不用骨架占位', () => {
      const store = useCategoriesStore(pinia)
      store.loading = true
      store.loaded = false
      const wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
      expect(skeletonRows(wrapper)).toHaveLength(0)
      expect(categoryArea(wrapper).text()).toContain('系统工具')
      expect(categoryArea(wrapper).text()).toContain('办公效率')
    })

    it('一个分类都没有时才显示骨架', async () => {
      const store = useCategoriesStore(pinia)
      store.items = []
      store.loading = true
      store.loaded = false
      const wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
      expect(skeletonRows(wrapper)).toHaveLength(4)

      store.items = [{ name: '系统工具' }]
      await wrapper.vm.$nextTick()
      expect(skeletonRows(wrapper)).toHaveLength(0)
      expect(categoryArea(wrapper).text()).toContain('系统工具')
    })

    describe('[故障] 目录请求失败', () => {
      const rowTexts = (wrapper) => categoryArea(wrapper).findAll('.sidebar-item').map((row) => row.text())
      const retryRow = (wrapper) => categoryArea(wrapper).findAll('.sidebar-item').at(-1)
      /** 每次调用都等测试给出结果；和真实 store 一样，请求一开始就清空错误 */
      const deferFetch = (store) => {
        const settle = []
        store.fetchCategories = vi.fn(() => {
          store.error = null
          store.loading = true
          return new Promise((resolve) => {
            settle.push((error) => {
              store.error = error
              store.loading = false
              resolve(store.items)
            })
          })
        })
        return settle
      }
      const mountFailed = () => {
        const store = useCategoriesStore(pinia)
        store.loaded = false
        store.error = '目录超时'
        return { store, wrapper: mount(Sidebar, { global: { plugins: [pinia] } }) }
      }

      it('已经显示的分类保留并照常可点，重试接在最后；收起时重试有文字提示', async () => {
        const { wrapper } = mountFailed()
        expect(rowTexts(wrapper)).toEqual(['系统工具', '办公效率', '重试分类'])
        await categoryArea(wrapper).findAll('.sidebar-item')[1].trigger('click')
        expect(mockPush).toHaveBeenCalledWith({ ...ROUTES.LIST, params: { category: 'productivity' } })

        useUIStore(pinia).toggleSidebar()
        await wrapper.vm.$nextTick()
        expect(retryRow(wrapper).attributes('title')).toBe('重试分类')
        wrapper.unmount()
      })

      it('重试期间留在原位显示加载，重复点击只请求一次；仍失败可以再试，成功后消失', async () => {
        const { store, wrapper } = mountFailed()
        const settle = deferFetch(store)
        await retryRow(wrapper).trigger('click')
        await retryRow(wrapper).trigger('click')
        expect(store.fetchCategories).toHaveBeenCalledExactlyOnceWith(true)
        expect(rowTexts(wrapper)).toEqual(['系统工具', '办公效率', '重试分类'])
        expect(retryRow(wrapper).attributes('aria-busy')).toBe('true')

        settle[0]('还是超时')
        await flushPromises()
        expect(rowTexts(wrapper)).toEqual(['系统工具', '办公效率', '重试分类'])
        expect(retryRow(wrapper).attributes('aria-busy')).toBeUndefined()

        await retryRow(wrapper).trigger('keydown', { key: 'Enter' })
        expect(store.fetchCategories).toHaveBeenCalledTimes(2)
        settle[1](null)
        await flushPromises()
        expect(rowTexts(wrapper)).toEqual(['系统工具', '办公效率'])
        wrapper.unmount()
      })

      it('重试成功时顺带补上同样没加载成功的市场目录；重试失败或目录正常时不多请求', async () => {
        const { store, wrapper } = mountFailed()
        const settle = deferFetch(store)
        pluginsStore.retryCatalog = vi.fn().mockResolvedValue(true)
        const retryAndSettle = async (error) => {
          await retryRow(wrapper).trigger('click')
          settle.at(-1)(error)
          await flushPromises()
        }

        pluginsStore.catalogUnavailable = true
        await retryAndSettle('还是超时')
        expect(pluginsStore.retryCatalog).not.toHaveBeenCalled()
        await retryAndSettle(null)
        expect(pluginsStore.retryCatalog).toHaveBeenCalledTimes(1)

        store.error = '目录超时'
        pluginsStore.catalogUnavailable = false
        await wrapper.vm.$nextTick()
        await retryAndSettle(null)
        expect(pluginsStore.retryCatalog).toHaveBeenCalledTimes(1)
        wrapper.unmount()
      })
    })
  })

  it('「设置」项显示快捷键键帽', () => {
    const wrapper = mount(Sidebar, { global: { plugins: [pinia] } })
    const settingsItem = wrapper.findAll('.sidebar-item').find((i) => i.text().includes('设置'))
    expect(settingsItem.find('.sidebar-kbd').exists()).toBe(true)
    expect(settingsItem.findAll('.sidebar-kbd kbd').map((k) => k.text())).toEqual(['Ctrl', ','])
  })

  it('收起侧栏按钮 title 动态随平台显示 Toggle Sidebar 快捷键，不含硬编码 Ctrl+B', () => {
    const winWrapper = mount(Sidebar, { global: { plugins: [pinia] } })
    const winToggle = winWrapper.find('aside.sidebar-root > .sidebar-toggle-btn')
    expect(winToggle.attributes('title')).toContain('Ctrl+B')
    winWrapper.unmount()

    globalThis.__ZTOOLS_PLATFORM_OVERRIDE__ = 'darwin'
    try {
      const macWrapper = mount(Sidebar, { global: { plugins: [pinia] } })
      const macToggle = macWrapper.find('aside.sidebar-root > .sidebar-toggle-btn')
      expect(macToggle.attributes('title')).toContain('⌘B')
      expect(macToggle.attributes('title')).not.toContain('Ctrl+B')
      const macSettings = macWrapper.findAll('.sidebar-item').find((i) => i.text().includes('设置'))
      expect(macSettings.findAll('.sidebar-kbd kbd').map((k) => k.text())).toEqual(['⌘', ','])
      macWrapper.unmount()
    } finally {
      delete globalThis.__ZTOOLS_PLATFORM_OVERRIDE__
    }
  })
})
