import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, KeepAlive, ref } from 'vue'
import { Modal } from 'ant-design-vue'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'

import List from '../List.vue'
import { useCategoriesStore } from '@/stores/categories'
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

/** 把市场页放进 keep-alive，可以切走再切回来 */
function createKeepAliveHost() {
  const active = ref(true)
  const Host = defineComponent({
    components: { KeepAlive, List },
    setup: () => ({ active }),
    template: '<KeepAlive><List v-if="active" /></KeepAlive>'
  })
  return { Host, active }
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

  describe('先显示本地数据，目录在后台更新后静默换新', () => {
    const plugin = (id) => ({ pluginId: id, name: `插件 ${id}` })
    const page = (ids, total = ids.length) => ({ list: ids.map(plugin), total })
    const mountOptions = () => ({
      attachTo: document.body,
      global: {
        plugins: [router],
        stubs: {
          PluginCard3D: { props: ['plugin'], template: '<article class="card-stub" tabindex="-1">{{ plugin.pluginId }}</article>' },
          SkeletonCard: { template: '<div class="skeleton-stub" />' },
          APagination: true,
          AButton: true
        }
      }
    })
    const cardIds = (target = wrapper) => target.findAll('.card-stub').map((card) => card.text())

    beforeEach(() => {
      pluginsStore.hasDisplayableCatalog = vi.fn(() => true)
    })

    it('分类接口一直不返回时，分类概览照样按内置的 8 类显示', async () => {
      apiMocks.getCategories.mockReturnValue(new Promise(() => {}))
      pluginsStore.loadCategoryOverview = vi.fn().mockResolvedValue({
        total: 1,
        groups: [{ id: 'system', name: '系统工具', total: 1, plugins: [plugin('sys-1')] }]
      })
      await router.push({ name: 'list' })
      wrapper = mount(List, mountOptions())
      await flushPromises()

      expect(pluginsStore.loadCategoryOverview.mock.calls[0][0]).toHaveLength(EXPECTED_CATEGORIES.length)
      expect(wrapper.find('.skeleton-stub').exists()).toBe(false)
      expect(cardIds()).toEqual(['sys-1'])
    })

    it('首次加载显示骨架；之后目录过期但仍可展示时，切换分类不再闪骨架', async () => {
      const first = createDeferred()
      const second = createDeferred()
      apiMocks.getMarketPlugins
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
      pluginsStore.hasFreshCatalog = vi.fn(() => false)
      wrapper = mount(List, mountOptions())
      await flushPromises()
      expect(wrapper.find('.skeleton-stub').exists()).toBe(true)
      first.resolve(page(['a']))
      await flushPromises()
      expect(cardIds()).toEqual(['a'])

      await router.push({ name: 'list', params: { category: 'system' } })
      await flushPromises()
      expect(wrapper.find('.skeleton-stub').exists()).toBe(false)
      second.resolve(page(['sys-1']))
      await flushPromises()
      expect(cardIds()).toEqual(['sys-1'])
    })

    it('换新目录期间不闪骨架、不进入加载状态，页码不变，焦点跟着原来的插件走', async () => {
      apiMocks.getMarketPlugins.mockResolvedValue(page(['a', 'b', 'c'], 45))
      wrapper = mount(List, mountOptions())
      await flushPromises()
      await wrapper.vm.handlePaginationChange(2)
      await flushPromises()
      wrapper.vm.focusedCardIndex = 1
      const updateChecks = vi.spyOn(pluginsStore, 'checkInstalledUpdates')
      const next = createDeferred()
      apiMocks.getMarketPlugins.mockReturnValueOnce(next.promise)

      pluginsStore.catalogRevision += 1
      await flushPromises()
      expect(apiMocks.getMarketPlugins).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, category: 'tools', keyword: 'old' }))
      expect(wrapper.vm.isFetching).toBe(false)
      expect(wrapper.find('.skeleton-stub').exists()).toBe(false)
      expect(cardIds()).toEqual(['a', 'b', 'c'])

      next.resolve(page(['new', 'a', 'b', 'c'], 46))
      await flushPromises()
      expect(cardIds()).toEqual(['new', 'a', 'b', 'c'])
      expect(wrapper.vm.total).toBe(46)
      expect(wrapper.vm.page).toBe(2)
      expect(wrapper.find('.is-list-card-focused').text()).toBe('b')
      expect(updateChecks).not.toHaveBeenCalled()
    })

    it('同一插件出现在两个分类时，焦点留在原来的分类里', async () => {
      const overview = (systemIds) => ({
        total: 4,
        groups: [
          { id: 'system', name: '系统工具', total: systemIds.length, plugins: systemIds.map(plugin) },
          { id: 'productivity', name: '办公效率', total: 2, plugins: ['shared', 'office'].map(plugin) }
        ]
      })
      pluginsStore.loadCategoryOverview = vi.fn().mockResolvedValueOnce(overview(['shared', 'sys'])).mockResolvedValueOnce(overview(['added', 'shared', 'sys']))
      await router.push({ name: 'list' })
      wrapper = mount(List, mountOptions())
      await flushPromises()
      wrapper.vm.focusedCardIndex = 2

      pluginsStore.catalogRevision += 1
      await flushPromises()
      expect(cardIds()).toEqual(['added', 'shared', 'sys', 'shared', 'office'])
      expect(wrapper.vm.focusedCardIndex).toBe(3)
    })

    it('卡片换位后把键盘焦点还给原来的卡片；焦点已移到别处时不抢', async () => {
      const { watch } = await import('vue')
      const reload = async (ids) => {
        apiMocks.getMarketPlugins.mockResolvedValueOnce(page(ids))
        pluginsStore.catalogRevision += 1
        await flushPromises()
        expect(cardIds()).toEqual(ids)
      }
      const focusCard = async (id) => {
        wrapper.findAll('.card-stub').find((card) => card.text() === id).element.focus()
        await flushPromises()
      }
      apiMocks.getMarketPlugins.mockResolvedValueOnce(page(['a', 'b', 'c']))
      wrapper = mount(List, mountOptions())
      await flushPromises()

      await focusCard('b')
      expect(wrapper.vm.focusedCardIndex).toBe(1)
      await reload(['b', 'a', 'c'])
      expect(document.activeElement.textContent).toBe('b')
      expect(wrapper.vm.focusedCardIndex).toBe(0)

      const search = document.createElement('input')
      document.body.appendChild(search)
      search.focus()
      await reload(['a', 'b', 'c'])
      expect(document.activeElement).toBe(search)

      // 新列表渲染的同时焦点被移到搜索框
      await focusCard('b')
      const stop = watch(() => wrapper.vm.items, () => search.focus(), { flush: 'post' })
      await reload(['b', 'a', 'c'])
      expect(document.activeElement).toBe(search)
      stop()
      search.remove()
    })

    it('[故障] 换新失败时保留当前内容，不显示错误也不弹提示', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      apiMocks.getMarketPlugins.mockResolvedValueOnce(page(['a', 'b']))
      pluginsStore.countPluginsBySource.mockResolvedValueOnce({ all: 5, official: 4, community: 1 }).mockRejectedValue(new Error('目录不可用'))
      wrapper = mount(List, mountOptions())
      await flushPromises()

      apiMocks.getMarketPlugins.mockRejectedValueOnce(new Error('目录不可用'))
      pluginsStore.catalogRevision += 1
      await flushPromises()
      expect(cardIds()).toEqual(['a', 'b'])
      expect(wrapper.vm.error).toBe('')
      expect(wrapper.vm.sourceCounts).toEqual({ all: 5, official: 4, community: 1 })
      expect(toastSpies.toastError).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it('[竞态] 静默更新晚于用户切换分类返回时作废；加载进行中换目录不重复请求', async () => {
      apiMocks.getMarketPlugins.mockResolvedValueOnce(page(['a']))
      wrapper = mount(List, mountOptions())
      await flushPromises()

      const silent = createDeferred()
      const switched = createDeferred()
      apiMocks.getMarketPlugins.mockReturnValueOnce(silent.promise).mockReturnValueOnce(switched.promise)
      pluginsStore.catalogRevision += 1
      await flushPromises()
      await router.push({ name: 'list', params: { category: 'system' } })
      await flushPromises()
      const callsWhileLoading = apiMocks.getMarketPlugins.mock.calls.length
      pluginsStore.catalogRevision += 1
      await flushPromises()
      expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(callsWhileLoading)

      switched.resolve(page(['sys-1']))
      await flushPromises()
      silent.resolve(page(['stale']))
      await flushPromises()
      expect(cardIds()).toEqual(['sys-1'])
    })

    it('页面不在前台时换了目录，回到页面后静默补一次；目录没变则不重取', async () => {
      const { defineComponent, ref, KeepAlive } = await import('vue')
      apiMocks.getMarketPlugins.mockResolvedValue(page(['a']))
      const active = ref(true)
      const Host = defineComponent({
        components: { KeepAlive, List },
        setup: () => ({ active }),
        template: '<KeepAlive><List v-if="active" /></KeepAlive>'
      })
      const host = mount(Host, mountOptions())
      try {
        await flushPromises()
        const calls = apiMocks.getMarketPlugins.mock.calls.length

        active.value = false
        await flushPromises()
        pluginsStore.catalogRevision += 1
        await flushPromises()
        expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(calls)

        const next = createDeferred()
        apiMocks.getMarketPlugins.mockReturnValueOnce(next.promise)
        active.value = true
        await flushPromises()
        expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(calls + 1)
        expect(host.find('.skeleton-stub').exists()).toBe(false)
        expect(cardIds(host)).toEqual(['a'])
        next.resolve(page(['a', 'b']))
        await flushPromises()
        expect(cardIds(host)).toEqual(['a', 'b'])

        active.value = false
        await flushPromises()
        active.value = true
        await flushPromises()
        expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(calls + 1)
      } finally {
        host.unmount()
      }
    })

    it('冷启动时先显示列表，读到已安装列表后按新顺序静默更新一次；离开期间读到的回来再补', async () => {
      const { Host, active } = createKeepAliveHost()
      apiMocks.getMarketPlugins.mockResolvedValue(page(['a', 'installed-plugin']))
      const host = mount(Host, mountOptions())
      try {
        await flushPromises()
        expect(cardIds(host)).toEqual(['a', 'installed-plugin'])
        const calls = apiMocks.getMarketPlugins.mock.calls.length

        const sorted = createDeferred()
        apiMocks.getMarketPlugins.mockReturnValueOnce(sorted.promise)
        pluginsStore.installedListLoaded = true
        await flushPromises()
        expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(calls + 1)
        expect(host.find('.skeleton-stub').exists()).toBe(false)
        sorted.resolve(page(['installed-plugin', 'a']))
        await flushPromises()
        expect(cardIds(host)).toEqual(['installed-plugin', 'a'])

        // 读取失败会退回未读到的状态，不为此重取
        pluginsStore.installedListLoaded = false
        active.value = false
        await flushPromises()
        pluginsStore.installedListLoaded = true
        await flushPromises()
        expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(calls + 1)
        active.value = true
        await flushPromises()
        expect(apiMocks.getMarketPlugins).toHaveBeenCalledTimes(calls + 2)
      } finally {
        host.unmount()
      }
    })

    it('[故障] 已安装列表在首次查询返回前就读到了，而这次查询失败：照常显示错误，不能停在空白', async () => {
      const first = createDeferred()
      apiMocks.getMarketPlugins.mockReturnValueOnce(first.promise).mockRejectedValue(new Error('目录读取失败'))
      wrapper = mount(List, mountOptions())
      await flushPromises()
      pluginsStore.installedListLoaded = true
      await flushPromises()
      first.resolve(page(['a']))
      await flushPromises()
      expect(wrapper.vm.error).toContain('目录读取失败')
      expect(toastSpies.toastError).toHaveBeenCalledOnce()
    })

    it('新目录变短、当前页已不存在时退到最后一页', async () => {
      apiMocks.getMarketPlugins.mockResolvedValue(page(['a'], 45))
      wrapper = mount(List, mountOptions())
      await flushPromises()
      await wrapper.vm.handlePaginationChange(3)
      await flushPromises()

      apiMocks.getMarketPlugins.mockImplementation(async (params) => (params.page <= 2 ? page([`p${params.page}`], 25) : page([], 25)))
      pluginsStore.catalogRevision += 1
      await flushPromises()
      expect(wrapper.vm.page).toBe(2)
      expect(cardIds()).toEqual(['p2'])
    })

    it('动作面板打开时，目标插件还在就保持打开并仍指向它；不在新列表里就关闭', async () => {
      apiMocks.getMarketPlugins.mockResolvedValueOnce(page(['a', 'b']))
      wrapper = mount(List, mountOptions())
      await flushPromises()
      wrapper.vm.focusedCardIndex = 1
      wrapper.vm.actionPanelVisible = true

      apiMocks.getMarketPlugins.mockResolvedValueOnce(page(['b', 'a']))
      pluginsStore.catalogRevision += 1
      await flushPromises()
      expect(wrapper.vm.actionPanelVisible).toBe(true)
      expect(wrapper.vm.focusedPlugin.pluginId).toBe('b')

      apiMocks.getMarketPlugins.mockResolvedValueOnce(page(['a']))
      pluginsStore.catalogRevision += 1
      await flushPromises()
      expect(wrapper.vm.actionPanelVisible).toBe(false)
    })

    it('页头排序下拉用默认高度，与旁边的按钮一致', async () => {
      apiMocks.getMarketPlugins.mockResolvedValue(page(['a']))
      wrapper = mount(List, mountOptions())
      await flushPromises()
      const select = wrapper.findComponent({ name: 'RcSelect' })
      expect(select.classes()).toContain('market-sort-select')
      expect(select.classes()).not.toContain('ant-select-sm')
    })
  })

  describe('翻页后回到列表顶部', () => {
    const page = (id) => ({ list: [{ pluginId: id, name: id }], total: 60 })
    const mountWithScroll = async () => {
      const mainScroll = { scrollToTop: vi.fn(), isRestored: () => false }
      apiMocks.getMarketPlugins.mockResolvedValueOnce(page('p1'))
      wrapper = mount(List, {
        global: {
          plugins: [router],
          provide: { mainScroll },
          stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true, AButton: true }
        }
      })
      await flushPromises()
      return mainScroll
    }

    it('新一页显示出来后才回顶；切换分类、搜索和后台换目录都不在这里动滚动位置', async () => {
      const mainScroll = await mountWithScroll()
      const next = createDeferred()
      apiMocks.getMarketPlugins.mockReturnValueOnce(next.promise)
      const turning = wrapper.vm.handlePaginationChange(2)
      await flushPromises()
      expect(mainScroll.scrollToTop).not.toHaveBeenCalled()

      next.resolve(page('p2'))
      await turning
      expect(wrapper.vm.items[0].pluginId).toBe('p2')
      expect(mainScroll.scrollToTop).toHaveBeenCalledTimes(1)

      apiMocks.getMarketPlugins.mockResolvedValue(page('other'))
      await router.push({ name: 'list', params: { category: 'system' }, query: { q: 'json' } })
      await flushPromises()
      pluginsStore.catalogRevision += 1
      await flushPromises()
      expect(mainScroll.scrollToTop).toHaveBeenCalledTimes(1)
    })

    it('[竞态] 连续翻页只在最后一页显示出来后回顶一次', async () => {
      const mainScroll = await mountWithScroll()
      const second = createDeferred()
      const third = createDeferred()
      apiMocks.getMarketPlugins.mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise)
      const turns = [wrapper.vm.handlePaginationChange(2), wrapper.vm.handlePaginationChange(3)]

      second.resolve(page('p2'))
      await flushPromises()
      expect(mainScroll.scrollToTop).not.toHaveBeenCalled()
      third.resolve(page('p3'))
      await Promise.all(turns)
      expect(wrapper.vm.items[0].pluginId).toBe('p3')
      expect(mainScroll.scrollToTop).toHaveBeenCalledTimes(1)
    })

    it('[故障] 新一页加载失败时停在原处，能看到分页旁的错误信息', async () => {
      const mainScroll = await mountWithScroll()
      apiMocks.getMarketPlugins.mockRejectedValueOnce(new Error('目录不可用'))
      await wrapper.vm.handlePaginationChange(2)
      expect(wrapper.vm.error).toBe('目录不可用')
      expect(mainScroll.scrollToTop).not.toHaveBeenCalled()
    })

    it('[竞态] 翻页还没加载完就离开市场：不能把别的页面滚到顶部', async () => {
      const { Host, active } = createKeepAliveHost()
      const mainScroll = { scrollToTop: vi.fn(), isRestored: () => false }
      apiMocks.getMarketPlugins.mockResolvedValueOnce(page('p1'))
      wrapper = mount(Host, {
        global: {
          plugins: [router],
          provide: { mainScroll },
          stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true, AButton: true }
        }
      })
      await flushPromises()
      const next = createDeferred()
      apiMocks.getMarketPlugins.mockReturnValueOnce(next.promise)
      const turning = wrapper.findComponent(List).vm.handlePaginationChange(2)
      active.value = false
      await flushPromises()
      next.resolve(page('p2'))
      await turning
      expect(mainScroll.scrollToTop).not.toHaveBeenCalled()
    })
  })

  describe('市场目录没有加载成功时的说明', () => {
    const mountList = async (component = List) => {
      wrapper = mount(component, {
        global: { plugins: [router], stubs: { PluginCard3D: true, SkeletonCard: true, APagination: true } }
      })
      await flushPromises()
    }
    const alert = () => wrapper.find('.market-catalog-alert')

    it('默认不显示；目录不可用时说明只有内置插件，搜索不到结果时也看得到', async () => {
      await mountList()
      expect(alert().exists()).toBe(false)
      expect(wrapper.find('.rc-empty').exists()).toBe(true)

      pluginsStore.catalogUnavailable = true
      await flushPromises()
      expect(wrapper.find('.rc-empty').exists()).toBe(true)
      expect(alert().attributes('role')).toBe('alert')
      expect(alert().text()).toContain('插件目录没有加载成功')
      expect(alert().text()).toContain('内置插件')
      expect(alert().find('button').text()).toBe('重试')
    })

    it('重试期间按钮显示加载状态、重复点击只请求一次；成功后提示消失，失败过的分类一并重取', async () => {
      pluginsStore.catalogUnavailable = true
      const pending = createDeferred()
      pluginsStore.retryCatalog = vi.fn(() => pending.promise)
      await mountList()
      const categoriesStore = useCategoriesStore()
      categoriesStore.error = '离线'
      const fetchCategories = vi.spyOn(categoriesStore, 'fetchCategories').mockResolvedValue([])

      const retry = alert().find('button')
      await retry.trigger('click')
      await retry.trigger('click')
      void wrapper.vm.retryCatalog()
      expect(pluginsStore.retryCatalog).toHaveBeenCalledTimes(1)
      expect(wrapper.vm.retryingCatalog).toBe(true)
      expect(retry.attributes('disabled')).toBeDefined()
      expect(alert().exists()).toBe(true)

      pluginsStore.catalogUnavailable = false
      pending.resolve(true)
      await flushPromises()
      expect(alert().exists()).toBe(false)
      expect(wrapper.vm.retryingCatalog).toBe(false)
      expect(fetchCategories).toHaveBeenCalledExactlyOnceWith(true)
      expect(toastSpies.toastWarning).not.toHaveBeenCalled()
    })

    it('[故障] 重试仍然失败：说明还在、告诉用户没有成功，并且可以再试', async () => {
      pluginsStore.catalogUnavailable = true
      pluginsStore.retryCatalog = vi.fn().mockResolvedValue(false)
      await mountList()
      const fetchCategories = vi.spyOn(useCategoriesStore(), 'fetchCategories')

      for (const times of [1, 2]) {
        await alert().find('button').trigger('click')
        await flushPromises()
        expect(pluginsStore.retryCatalog).toHaveBeenCalledTimes(times)
        expect(toastSpies.toastWarning).toHaveBeenCalledTimes(times)
      }
      expect(toastSpies.toastWarning).toHaveBeenLastCalledWith(expect.stringContaining('插件目录没有加载成功'))
      expect(alert().exists()).toBe(true)
      expect(alert().find('button').attributes('disabled')).toBeUndefined()
      expect(fetchCategories).not.toHaveBeenCalled()
    })

    it('重试还没有结果就离开市场：失败后不在别的页面弹提示，回来时说明还在、可以再试', async () => {
      const { Host, active } = createKeepAliveHost()
      pluginsStore.catalogUnavailable = true
      const pending = createDeferred()
      pluginsStore.retryCatalog = vi.fn(() => pending.promise)
      await mountList(Host)
      await alert().find('button').trigger('click')
      active.value = false
      await flushPromises()
      pending.resolve(false)
      await flushPromises()
      expect(toastSpies.toastWarning).not.toHaveBeenCalled()

      active.value = true
      await flushPromises()
      expect(alert().find('button').attributes('disabled')).toBeUndefined()
    })
  })

  describe('卸载前先确认', () => {
    const revoked = { pluginId: 'revoked-plugin', name: '旧工具', revoked: true }
    const mountRevoked = async (stubs = { AButton: true }) => {
      pluginsStore.$patch({
        installedSet: new Set(['revoked-plugin']),
        installedPlugins: [{ pluginId: 'revoked-plugin', version: '1.0.0' }]
      })
      apiMocks.getMarketPlugins.mockResolvedValue({ list: [revoked], total: 1 })
      wrapper = mount(List, {
        global: {
          plugins: [router],
          stubs: {
            PluginCard3D: {
              props: ['plugin'],
              emits: ['uninstall'],
              template: '<button class="card-uninstall" @click="$emit(\'uninstall\', plugin.pluginId)">卸载</button>'
            },
            SkeletonCard: true,
            APagination: true,
            ...stubs
          }
        }
      })
      await flushPromises()
    }
    const triggers = [
      ['卡片按钮', () => wrapper.find('.card-uninstall').trigger('click')],
      ['动作面板', () => wrapper.vm.activePluginActions.find((act) => act.props.title.includes('卸载')).props.onAction()]
    ]
    let confirmSpy

    beforeEach(() => {
      pluginsStore.uninstallPlugin = vi.fn().mockResolvedValue({ success: true })
    })
    afterEach(() => {
      confirmSpy?.mockRestore()
      confirmSpy = null
    })

    it.each(triggers)('%s：确认框写明插件名并标为危险操作，确认后才卸载', async (_name, trigger) => {
      confirmSpy = vi.spyOn(Modal, 'confirm').mockReturnValue({ destroy: vi.fn(), update: vi.fn() })
      await mountRevoked()
      await trigger()
      expect(confirmSpy).toHaveBeenCalledTimes(1)
      const options = confirmSpy.mock.calls[0][0]
      expect(options.title).toContain('旧工具')
      expect(options.okType).toBe('danger')
      expect(pluginsStore.uninstallPlugin).not.toHaveBeenCalled()

      await options.onOk()
      expect(pluginsStore.uninstallPlugin).toHaveBeenCalledExactlyOnceWith('revoked-plugin')
      expect(toastSpies.toastSuccess).toHaveBeenCalledTimes(1)
      expect(toastSpies.toastError).not.toHaveBeenCalled()
    })

    it.each([
      ['主进程拒绝', () => vi.fn().mockResolvedValue({ success: false, error: '插件正在运行' }), '插件正在运行'],
      ['调用抛错', () => vi.fn().mockRejectedValue(new Error('IPC 通道已关闭')), 'IPC 通道已关闭'],
      ['没有返回结果', () => vi.fn().mockResolvedValue(undefined), '卸载']
    ])('[故障] %s时提示原因，不误报成功', async (_name, createMock, reason) => {
      confirmSpy = vi.spyOn(Modal, 'confirm').mockReturnValue({ destroy: vi.fn(), update: vi.fn() })
      pluginsStore.uninstallPlugin = createMock()
      await mountRevoked()
      await triggers[0][1]()
      await expect(confirmSpy.mock.calls[0][0].onOk()).resolves.toBeUndefined()
      expect(toastSpies.toastError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(reason))
      expect(toastSpies.toastSuccess).not.toHaveBeenCalled()
    })

    it('真实确认框：重复触发不叠加，取消什么都不做，关闭后可以再次打开', async () => {
      const dialogs = () => [...document.querySelectorAll('.rc-confirm-wrap')]
      const button = (text) => [...document.querySelectorAll('.rc-confirm-wrap button')].find((el) => el.textContent.replace(/\s/g, '') === text)
      try {
        // 替身会作用到确认框内部：按钮和关闭动画都要用真的，否则等不到关闭回调
        await mountRevoked({ transition: false })
        await triggers[0][1]()
        await triggers[1][1]()
        await triggers[0][1]()
        await vi.waitFor(() => expect(dialogs()).toHaveLength(1))
        expect(dialogs()[0].textContent).toContain('旧工具')

        button('取消').click()
        await vi.waitFor(() => expect(dialogs()).toHaveLength(0))
        expect(pluginsStore.uninstallPlugin).not.toHaveBeenCalled()

        await triggers[1][1]()
        await vi.waitFor(() => expect(dialogs()).toHaveLength(1))
        button('卸载').click()
        await vi.waitFor(() => expect(dialogs()).toHaveLength(0))
        expect(pluginsStore.uninstallPlugin).toHaveBeenCalledExactlyOnceWith('revoked-plugin')
      } finally {
        Modal.destroyAll()
        await flushPromises()
      }
    })
  })
})
