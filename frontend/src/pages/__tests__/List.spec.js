import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'

import List from '../List.vue'
import { usePluginsStore } from '@/stores/plugins'
import { StoreCatalogManager } from '@/utils/storeCatalogManager'

const apiMocks = vi.hoisted(() => ({
  getCategories: vi.fn(),
  getMarketPlugins: vi.fn(),
  openPlugin: vi.fn(),
  batchCheckPlugins: vi.fn(),
  getDownloadSign: vi.fn(),
  installPluginNative: vi.fn(),
  downloadPluginUpdate: vi.fn()
}))

const toastSpies = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn()
}))

vi.mock('@/api/apiserver', () => ({
  getCategories: apiMocks.getCategories,
  getMarketPlugins: apiMocks.getMarketPlugins,
  openPlugin: apiMocks.openPlugin,
  batchCheckPlugins: apiMocks.batchCheckPlugins,
  getDownloadSign: apiMocks.getDownloadSign,
  installPluginNative: apiMocks.installPluginNative,
  downloadPluginUpdate: apiMocks.downloadPluginUpdate,
  isPluginVersionIncompatibleError: () => false,
  getPluginVersionIncompatibleMessage: (e) => e?.message || ''
}))

vi.mock('@/composables/useToast', () => ({
  useToast: () => toastSpies
}))

// 公共列表页按开源版行为测试（两种仓库里结果一致）；官方版的登录拦截由版本扩展自行测试
vi.mock('@edition', () => import('@/edition-oss/index.js'))

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createTestRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/list/:category?',
        name: 'list',
        component: List
      }
    ]
  })
}

const EXPECTED_CATEGORIES = ['办公效率', '系统工具', '文件管理', '图像媒体', '开发工具', '网络工具', '安全隐私', '其他工具']

describe('List page', () => {
  let wrapper
  let router
  let pluginsStore

  beforeEach(async () => {
    // 兜底断开真实网络，防止任何遗漏的路径在测试中访问 CDN
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('测试环境断网')))
    window.localStorage.clear()
    setActivePinia(createPinia())
    pluginsStore = usePluginsStore()
    for (const mock of Object.values(apiMocks)) {
      mock.mockReset()
    }
    apiMocks.getCategories.mockResolvedValue([])
    apiMocks.getMarketPlugins.mockResolvedValue({ list: [], total: 0 })
    pluginsStore.$patch({
      favorites: new Set(),
      installedSet: new Set(['installed-plugin']),
      installedPlugins: [{ pluginId: 'installed-plugin', version: '1.0.0' }],
      downloadingSet: new Set(),
      updateMap: {}
    })
    // List 只依赖 store.loadWithCache（目录拉取 / 本地筛选分页由 StoreCatalogManager 负责，另有测试覆盖），
    // 这里把边界接到 apiMocks.getMarketPlugins 上，断言 List 传出的查询参数与竞态处理；
    // 单趟 loadCategoryOverview 路径在下方单独用例与 marketCategories.integration.spec.js 中验证。
    pluginsStore.loadWithCache = vi.fn((params) => apiMocks.getMarketPlugins(params))
    pluginsStore.loadCategoryOverview = undefined
    // 来源数量在本地目录上统计（store 另有测试），这里固定返回，断言 List 的展示与刷新时机
    pluginsStore.countPluginsBySource = vi.fn().mockResolvedValue({ all: 13, official: 10, community: 3 })
    pluginsStore.fetchInstalledPlugins = vi.fn().mockResolvedValue([])
    pluginsStore.shouldCheckUpdate = vi.fn().mockReturnValue(false)

    window.ztools = {
      analytics: {
        report: vi.fn()
      },
      events: {
        on: vi.fn(),
        off: vi.fn()
      }
    }

    router = createTestRouter()
    await router.push({
      name: 'list',
      params: { category: 'tools' },
      query: { q: 'old' }
    })
    await router.isReady()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (wrapper) {
      wrapper.unmount()
      wrapper = null
    }
    delete window.ztools
    vi.clearAllMocks()
  })

  it.each(['declarative', 'cancelled', 'failure'])('已安装卡片通过统一启动入口处理 %s', async (outcome) => {
    const plugin = { pluginId: 'quick-folders', name: '常用文件夹', entry: 'dist/index.js' }
    apiMocks.getMarketPlugins.mockResolvedValue({ list: [plugin], total: 1 })
    const launch = vi.spyOn(pluginsStore, 'openPlugin')
    if (outcome === 'failure') launch.mockRejectedValue(new Error('插件已下架'))
    else launch.mockResolvedValue(outcome === 'cancelled' ? { cancelled: true } : { success: true, isDeclarative: true })
    wrapper = mount(List, {
      global: { plugins: [router], stubs: {
        PluginCard3D: {
          props: ['plugin'], emits: ['open-app'],
          template: '<button class="launch-test" @click="$emit(\'open-app\', plugin.pluginId)">打开</button>'
        },
        SkeletonCard: true, APagination: true, AButton: true
      } }
    })
    await flushPromises()
    await wrapper.find('.launch-test').trigger('click')
    await flushPromises()
    expect(launch).toHaveBeenCalledWith('quick-folders')
    expect(apiMocks.openPlugin).not.toHaveBeenCalled()
    expect(toastSpies.toastSuccess).not.toHaveBeenCalled()
    if (outcome === 'failure') expect(toastSpies.toastError).toHaveBeenCalledWith(expect.stringContaining('插件已下架'))
    else expect(toastSpies.toastError).not.toHaveBeenCalled()
  })

  it('开源版不显示评分、不请求评分汇总：卡片收到的 ratingSummary 始终为 null，目录里的旧 rating 字段也不用', async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error('测试环境断网'))
    vi.stubGlobal('fetch', fetchSpy)
    apiMocks.getMarketPlugins.mockResolvedValue({
      list: [{ pluginId: 'rated-plugin', name: '有旧评分', rating: 4.9 }],
      total: 1
    })
    const received = []
    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: {
            props: ['plugin', 'ratingSummary'],
            setup(props) {
              received.push(props.ratingSummary)
              return () => null
            }
          },
          SkeletonCard: true,
          APagination: true,
          AButton: true
        }
      }
    })
    await flushPromises()
    expect(received.length).toBeGreaterThan(0)
    expect(received.every((v) => v === null)).toBe(true)
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('ratings'))).toBe(false)
    expect(wrapper.text()).not.toContain('4.9')
  })

  it('keeps the latest search results when older requests resolve later', async () => {
    const firstRequest = createDeferred()
    const secondRequest = createDeferred()

    apiMocks.getMarketPlugins
      .mockImplementationOnce(() => firstRequest.promise)
      .mockImplementationOnce(() => secondRequest.promise)

    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: true,
          SkeletonCard: true,
          APagination: true,
          AButton: true
        }
      }
    })

    await flushPromises()
    expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(1)
    expect(apiMocks.getMarketPlugins).toHaveBeenLastCalledWith({
      category: 'tools',
      page: 1,
      per_page: 20,
      sourceType: 'all',
      keyword: 'old'
    })

    await router.push({
      name: 'list',
      params: { category: 'tools' },
      query: { q: 'new' }
    })
    await flushPromises()

    expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(2)
    expect(apiMocks.getMarketPlugins).toHaveBeenLastCalledWith({
      category: 'tools',
      page: 1,
      per_page: 20,
      sourceType: 'all',
      keyword: 'new'
    })

    secondRequest.resolve({
      list: [{ pluginId: 'new-plugin', name: 'New Plugin' }],
      total: 1
    })
    await flushPromises()

    expect(wrapper.vm.items).toEqual([
      { pluginId: 'new-plugin', name: 'New Plugin' }
    ])
    expect(wrapper.vm.total).toBe(1)

    firstRequest.resolve({
      list: [{ pluginId: 'old-plugin', name: 'Old Plugin' }],
      total: 1
    })
    await flushPromises()

    expect(wrapper.vm.items).toEqual([
      { pluginId: 'new-plugin', name: 'New Plugin' }
    ])
    expect(wrapper.vm.total).toBe(1)
  })

  it('开源版没有账号：安装不要求登录，直接安装并上报点击', async () => {
    pluginsStore.installPlugin = vi.fn().mockResolvedValue({ success: true })
    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: true,
          SkeletonCard: true,
          APagination: true,
          AButton: true
        }
      }
    })
    await flushPromises()

    await wrapper.vm.handleDownload('public-plugin')

    expect(toastSpies.toastError).not.toHaveBeenCalledWith('请先登录后下载插件')
    expect(pluginsStore.installPlugin).toHaveBeenCalledWith('public-plugin', { autoOpen: true })
    // 开源版不上报使用统计
    expect(window.ztools.analytics.report).not.toHaveBeenCalled()
  })

  it('[故障] 开源版安装返回 401 / need_login 时按普通失败提示，不走登录流程', async () => {
    for (const err of [
      Object.assign(new Error('Unauthorized'), { status: 401 }),
      Object.assign(new Error('需要登录'), { need_login: true })
    ]) {
      toastSpies.toastError.mockClear()
      pluginsStore.installPlugin = vi.fn().mockRejectedValue(err)
      wrapper?.unmount()
      wrapper = mount(List, {
        global: {
          plugins: [router],
          stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true, AButton: true }
        }
      })
      await flushPromises()

      await wrapper.vm.handleDownload('public-plugin')

      expect(toastSpies.toastError).toHaveBeenCalledWith('安装失败: ' + err.message)
      expect(toastSpies.toastWarning).not.toHaveBeenCalledWith(err.message)
    }
  })

  it('开源版安装中途失败（如 CDN 不可用）时提示原因且不弹登录框', async () => {
    pluginsStore.installPlugin = vi.fn().mockRejectedValue(new Error('插件目录暂不可用'))
    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true, AButton: true }
      }
    })
    await flushPromises()

    await wrapper.vm.handleDownload('public-plugin')

    expect(toastSpies.toastError).toHaveBeenCalledWith('安装失败: 插件目录暂不可用')
  })

  it('全部插件页按分类展示前 8 个，总数按完整目录去重而非累加分类或预览数量', async () => {
    apiMocks.getCategories.mockResolvedValue([
      {
        id: 1,
        name: '系统工具',
        slug: 'system',
        pluginsCount: 12
      },
      {
        id: 2,
        name: '办公效率',
        slug: 'office',
        pluginsCount: 2
      }
    ])
    const manager = new StoreCatalogManager({
      fetchRemote: async () => [
        ...Array.from({ length: 12 }, (_, index) => ({
          pluginId: `system-${index + 1}`,
          name: `系统插件 ${index + 1}`,
          category: index === 0 ? ['系统工具', '办公效率'] : ['系统工具']
        })),
        { pluginId: 'office-1', name: '办公插件 1', category: ['办公效率'] }
      ]
    })
    apiMocks.getMarketPlugins.mockImplementation((params) => manager.query(params))

    await router.push({ name: 'list' })
    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: {
            props: ['plugin'],
            template:
              '<article class="plugin-card-stub">{{ plugin.name }}</article>'
          },
          SkeletonCard: true,
          APagination: true,
          AButton: {
            template:
              '<button class="view-all-stub" @click="$emit(\'click\')"><slot /></button>'
          }
        }
      }
    })
    await flushPromises()

    // 各分类取一次预览，另从完整目录读取去重总数（只取一条，不拉取全量卡片）。
    expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(EXPECTED_CATEGORIES.length + 1)
    expect(apiMocks.getMarketPlugins).toHaveBeenCalledWith({
      sourceType: 'all', page: 1, per_page: 1
    })
    expect(apiMocks.getMarketPlugins).toHaveBeenCalledWith({
      category: 'system',
      page: 1,
      per_page: 8
    })
    expect(apiMocks.getMarketPlugins).toHaveBeenCalledWith({
      category: 'productivity',
      page: 1,
      per_page: 8
    })
    expect(wrapper.vm.previewGroups).toHaveLength(2)
    expect(wrapper.findAll('.plugin-card-stub')).toHaveLength(10)
    // 去除官方/社区来源切换 UI 显示
    expect(wrapper.find('[aria-label="来源"]').exists()).toBe(false)
    expect(wrapper.find('.market-total').exists()).toBe(false)
    expect(wrapper.text()).toContain('系统工具')
    expect(wrapper.text()).toContain('12')
    expect(wrapper.text()).toContain('办公效率')
    expect(wrapper.text()).toContain('2')
    expect(wrapper.findAll('.category-view-all-btn')).toHaveLength(2)

    await wrapper.findAll('.category-view-all-btn')[1].trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.params.category).toBe('system')
  })

  it('分类概览下键盘焦点按页面展示顺序移动，Enter 打开焦点插件不报错', async () => {
    apiMocks.getCategories.mockResolvedValue([
      { id: 1, name: '系统工具', slug: 'system', pluginsCount: 3 },
      { id: 2, name: '办公效率', slug: 'office', pluginsCount: 2 }
    ])
    apiMocks.getMarketPlugins.mockImplementation(({ category }) => {
      if (category === 'system' || category === '系统工具') {
        return Promise.resolve({
          list: Array.from({ length: 3 }, (_, i) => ({ pluginId: `system-${i + 1}`, name: `系统插件 ${i + 1}`, category })),
          total: 3
        })
      }
      if (category === 'productivity' || category === '办公效率') {
        return Promise.resolve({
          list: [
            { pluginId: 'office-1', name: '办公插件 1', category },
            { pluginId: 'installed-plugin', name: '已装插件', category }
          ],
          total: 2
        })
      }
      return Promise.resolve({ list: [], total: 0 })
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await router.push({ name: 'list' })
    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: { props: ['plugin'], template: '<article class="plugin-card-stub">{{ plugin.name }}</article>' },
          SkeletonCard: true,
          APagination: true,
          AButton: true
        }
      }
    })
    await flushPromises()

    // 键盘导航列表 = 概览里实际渲染的卡片（按分类顺序展开），不再引用未定义变量
    expect(wrapper.vm.currentDisplayList.map((p) => p.pluginId)).toEqual([
      'office-1', 'installed-plugin', 'system-1', 'system-2', 'system-3'
    ])
    expect(wrapper.vm.previewFlatIndex(1, 1)).toBe(3)

    // 焦点高亮落在跨分类的正确卡片上
    wrapper.vm.focusedCardIndex = 1
    await flushPromises()
    const focused = wrapper.findAll('.is-list-card-focused')
    expect(focused).toHaveLength(1)
    expect(focused[0].text()).toBe('已装插件')

    // 越界下标：Enter 时取不到插件，不抛异常
    wrapper.vm.focusedCardIndex = 99
    await flushPromises()
    expect(wrapper.findAll('.is-list-card-focused')).toHaveLength(0)
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('isOverviewMode'), expect.anything())
    errorSpy.mockRestore()
  })

  it('搜索无结果只保留一个开发者链接，清空后返回完整目录', async () => {
    pluginsStore.setSourceFilter('community')
    wrapper = mount(List, { global: { plugins: [router], stubs: { APagination: true } } })
    await flushPromises()
    expect(wrapper.vm.hasCardActions).toBe(false)
    expect(wrapper.find('.market-submit').exists()).toBe(false)
    expect(wrapper.find('.market-repo-banner').exists()).toBe(false)
    const actions = wrapper.get('.rc-empty').findAll('button')
    expect(actions.map(button => button.text())).toEqual(['清除搜索，浏览全部插件', '开发入门指南'])
    await actions[0].trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/list')
    expect(pluginsStore.sourceFilter).toBe('all')
  })

  it('全部插件搜索结果保持相关性顺序并使用普通分页', async () => {
    apiMocks.getCategories.mockResolvedValue([
      { id: 1, name: '系统工具', pluginsCount: 10 },
      { id: 2, name: '办公效率', pluginsCount: 10 }
    ])
    apiMocks.getMarketPlugins.mockResolvedValue({
      list: [
        {
          pluginId: 'best-match',
          name: '最佳匹配',
          category: '办公效率'
        },
        {
          pluginId: 'second-match',
          name: '次要匹配',
          category: '系统工具'
        }
      ],
      total: 51
    })

    await router.push({ name: 'list', query: { q: '匹配' } })
    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: {
            props: ['plugin'],
            template:
              '<article class="plugin-card-stub">{{ plugin.name }}</article>'
          },
          SkeletonCard: true,
          APagination: {
            template: '<div class="pagination-stub"></div>'
          },
          AButton: true
        }
      }
    })
    await flushPromises()

    expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(1)
    expect(apiMocks.getMarketPlugins).toHaveBeenCalledWith({
      category: '',
      page: 1,
      per_page: 20,
      sourceType: 'all',
      keyword: '匹配'
    })
    expect(wrapper.vm.previewGroups).toEqual([])
    expect(wrapper.findAll('.plugin-card-stub').map((item) => item.text())).toEqual([
      '最佳匹配',
      '次要匹配'
    ])
    expect(wrapper.find('.pagination-stub').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('查看全部')

    // 翻页只换页码，每页条数固定 20（即使分页组件传回别的条数）
    await wrapper.vm.handlePaginationChange(2, 10)
    await flushPromises()
    expect(wrapper.vm.page).toBe(2)
    expect(wrapper.vm.pageSize).toBe(20)
    expect(window.localStorage.getItem('ztools_market_page_size')).toBe(null)
    expect(apiMocks.getMarketPlugins).toHaveBeenLastCalledWith({
      category: '',
      page: 2,
      per_page: 20,
      sourceType: 'all',
      keyword: '匹配'
    })
  })

  it('分类只有一页（恰好 10 个插件）时仍显示分页', async () => {
    apiMocks.getMarketPlugins.mockResolvedValue({
      list: Array.from({ length: 10 }, (_, index) => ({
        pluginId: `media-${index + 1}`,
        name: `媒体插件 ${index + 1}`,
        category: '媒体处理'
      })),
      total: 10
    })

    await router.push({
      name: 'list',
      params: { category: '媒体处理' }
    })
    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: true,
          SkeletonCard: true,
          APagination: {
            template: '<div class="pagination-stub"></div>'
          },
          AButton: true
        }
      }
    })
    await flushPromises()

    expect(wrapper.vm.pageSize).toBe(20)
    expect(wrapper.vm.total).toBe(10)
    expect(wrapper.find('.pagination-stub').exists()).toBe(true)
  })

  it('分页不提供每页条数切换：旧版本保存的分页容量不再生效，每页固定 20 条', async () => {
    window.localStorage.setItem('ztools_market_page_size', '50')
    apiMocks.getMarketPlugins.mockResolvedValue({
      list: [],
      total: 1
    })

    await router.push({
      name: 'list',
      params: { category: '系统工具' }
    })
    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: true,
          SkeletonCard: true,
          APagination: true,
          AButton: true
        }
      }
    })
    await flushPromises()

    expect(wrapper.vm.pageSize).toBe(20)
    expect(apiMocks.getMarketPlugins).toHaveBeenLastCalledWith({
      category: 'system',
      page: 1,
      per_page: 20,
      sourceType: 'all',
      keyword: ''
    })
    const pagination = wrapper.findComponent({ name: 'APagination' })
    expect(pagination.exists()).toBe(true)
    expect(pagination.attributes('show-size-changer')).toBeUndefined()
    expect(pagination.attributes('page-size-options')).toBeUndefined()
  })

  it('页头显示「插件市场」，随侧栏分类 / 搜索切换标题，页面内不再展示分类或官方社区筛选', async () => {
    apiMocks.getCategories.mockResolvedValue([
      { id: 1, name: '系统工具', pluginsCount: 1 },
      { id: 2, name: '办公效率', pluginsCount: 1 }
    ])
    await router.push({ name: 'list' })
    wrapper = mount(List, {
      global: { plugins: [router], stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true, AButton: true } }
    })
    await flushPromises()

    expect(wrapper.find('.page-title').text()).toBe('插件市场')
    expect(wrapper.find('[aria-label="分类"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="来源"]').exists()).toBe(false)

    await router.push({ name: 'list', params: { category: '系统工具' } })
    await flushPromises()
    expect(router.currentRoute.value.params.category).toBe('系统工具')
    expect(wrapper.find('.page-title').text()).toBe('系统工具')

    await router.push({ name: 'list', query: { q: 'json' } })
    await flushPromises()
    expect(wrapper.find('.page-title').text()).toBe('搜索「json」')
  })
  it.each(['pending', 'busy'])('安装%s时不误报完成', async state => {
    pluginsStore.installPlugin = vi.fn().mockResolvedValue({ success: false, [state]: true, message: '安装结果待确认' })
    wrapper = mount(List, { global: { plugins: [router], stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true, AButton: true } } })
    await flushPromises()
    await wrapper.vm.handleDownload('public-plugin')
    expect(toastSpies.toastSuccess).not.toHaveBeenCalledWith('插件安装完成')
    expect(toastSpies.toastWarning).toHaveBeenCalledWith('安装结果待确认')
  })

  it('本窗口安装期间忽略页面旁路收到的旧任务通知', async () => {
    wrapper = mount(List, { global: { plugins: [router], stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true, AButton: true } } })
    await flushPromises()
    pluginsStore.installingSet.add('public-plugin')
    for (const success of [true, false]) {
      await wrapper.vm.handleInstallComplete({ payload: { pluginId: 'public-plugin', operationId: 'old-operation', success, isUpdate: true, error: '旧任务失败' } })
    }
    expect(toastSpies.toastSuccess).not.toHaveBeenCalled()
    expect(toastSpies.toastError).not.toHaveBeenCalled()
    pluginsStore.installingSet.delete('public-plugin')
    await wrapper.vm.handleInstallComplete({ payload: { pluginId: 'public-plugin', operationId: 'external-update', success: true, isUpdate: true } })
    expect(toastSpies.toastSuccess).toHaveBeenCalled()
  })


  it('来源数量底层逻辑保留，但界面不渲染官方与社区切换 UI', async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/list/:category?', name: 'list', component: List }] })
    await router.push('/list/系统工具')
    pluginsStore.countPluginsBySource = vi.fn().mockResolvedValue({ all: 5, official: 4, community: 1 })
    const wrapper = mount(List, { global: { plugins: [router], stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true, AButton: true } } })
    try {
      await flushPromises()
      expect(pluginsStore.countPluginsBySource).toHaveBeenLastCalledWith({ category: 'system', keyword: '' })
      expect(wrapper.vm.sourceCounts).toEqual({ all: 5, official: 4, community: 1 })
      expect(wrapper.find('[aria-label="来源"]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it('[性能] 分类概览优先走单趟 loadCategoryOverview 并预计算 startIndex，不循环调用 loadWithCache', async () => {
    const manager = new StoreCatalogManager({
      fetchRemote: async () => [
        { pluginId: 'office-1', name: '办公插件 1', category: ['办公效率'], downloads: 50 },
        { pluginId: 'office-2', name: '办公插件 2', category: ['办公效率'], downloads: 20 },
        { pluginId: 'sys-1', name: '系统插件 1', category: ['系统工具'], downloads: 30 }
      ],
      getOfficialList: () => []
    })
    pluginsStore._getCatalogManager = () => manager
    pluginsStore.loadCategoryOverview = vi.fn((categories, limit) => manager.queryCategoryOverview(categories, limit))
    pluginsStore.loadWithCache.mockClear()

    await router.push({ name: 'list' })
    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: { props: ['plugin'], template: '<article class="card-stub">{{ plugin.name }}</article>' },
          SkeletonCard: true,
          APagination: true,
          AButton: true
        }
      }
    })
    await flushPromises()

    expect(pluginsStore.loadCategoryOverview).toHaveBeenCalledTimes(1)
    expect(pluginsStore.loadWithCache).not.toHaveBeenCalled()
    expect(wrapper.vm.total).toBe(3)
    expect(wrapper.vm.previewGroups.map((g) => ({ id: g.id, startIndex: g.startIndex, len: g.plugins.length }))).toEqual([
      { id: 'productivity', startIndex: 0, len: 2 },
      { id: 'system', startIndex: 2, len: 1 }
    ])
    expect(wrapper.findAll('.card-stub').map((el) => el.attributes('data-nav-index'))).toEqual(['0', '1', '2'])
  })

  it('[性能] 内存目录就绪时切分类不置 loading 闪烁骨架屏；失活期间不弹重复 Toast 并在激活后同步重载', async () => {
    const { defineComponent, ref, KeepAlive } = await import('vue')
    const { useCategoriesStore } = await import('@/stores/categories')
    const categoriesStore = useCategoriesStore()
    categoriesStore.loaded = true
    pluginsStore.hasFreshCatalog = vi.fn(() => true)

    let resolveNext
    apiMocks.getMarketPlugins
      .mockResolvedValueOnce({ list: [{ pluginId: 'a', name: 'A' }], total: 1 })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNext = resolve }))
      .mockResolvedValue({ list: [{ pluginId: 'b', name: 'B' }], total: 1 })

    const active = ref(true)
    const Host = defineComponent({
      components: { KeepAlive, List },
      setup: () => ({ active }),
      template: '<KeepAlive><List v-if="active" ref="listRef" /></KeepAlive>'
    })

    const hostWrapper = mount(Host, {
      global: {
        plugins: [router],
        stubs: { PluginCard3D: true, SkeletonCard: { template: '<div class="skeleton-stub" />' }, APagination: true, AButton: true }
      }
    })
    try {
      await flushPromises()
      const listComp = hostWrapper.findComponent(List)
      expect(listComp.vm.items).toEqual([{ pluginId: 'a', name: 'A' }])

      // 内存目录就绪时切分类：请求在途期间不置 loading=true，也不渲染骨架屏
      await router.push({ name: 'list', params: { category: 'system' } })
      await hostWrapper.vm.$nextTick()
      expect(listComp.vm.loading).toBe(false)
      expect(hostWrapper.find('.skeleton-stub').exists()).toBe(false)
      resolveNext({ list: [{ pluginId: 'sys-a', name: 'SysA' }], total: 1 })
      await flushPromises()
      expect(listComp.vm.items).toEqual([{ pluginId: 'sys-a', name: 'SysA' }])

      // KeepAlive 失活期间：路由变化与安装完成事件不触发重载也不弹重复 Toast
      active.value = false
      await flushPromises()
      const callsBeforeDeactivated = apiMocks.getMarketPlugins.mock.calls.length
      await listComp.vm.handleInstallComplete({
        payload: { pluginId: 'sys-a', operationId: 'bg-op', success: true, isUpdate: true }
      })
      expect(toastSpies.toastSuccess).not.toHaveBeenCalled()
      expect(apiMocks.getMarketPlugins.mock.calls.length).toBe(callsBeforeDeactivated)

      // 重新激活后自动按失活期间的更新标记执行一次重载
      active.value = true
      await flushPromises()
      expect(apiMocks.getMarketPlugins.mock.calls.length).toBe(callsBeforeDeactivated + 1)
    } finally {
      hostWrapper.unmount()
    }
  })

  it('动作面板对已安装且有兼容更新的插件提供「更新插件」动作并触发更新', async () => {
    const updateInfo = { hasUpdate: true, incompatible: false, version: '2.0.0' }
    apiMocks.getMarketPlugins.mockResolvedValue({
      list: [{ pluginId: 'installed-plugin', name: '已装插件' }],
      total: 1
    })
    apiMocks.downloadPluginUpdate.mockResolvedValue({ success: true })
    pluginsStore.$patch({
      updateMap: { 'installed-plugin': updateInfo }
    })

    wrapper = mount(List, {
      global: {
        plugins: [router],
        stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true, AButton: true }
      }
    })
    await flushPromises()

    const updateAction = wrapper.vm.activePluginActions.find((act) => act.props?.title === '更新插件')
    expect(updateAction).toBeTruthy()
    await updateAction.props.onAction()
    await flushPromises()

    expect(apiMocks.downloadPluginUpdate).toHaveBeenCalledWith('installed-plugin', updateInfo)
    expect(toastSpies.toastSuccess).toHaveBeenCalledWith('开始更新插件，请稍候...')
  })
})
