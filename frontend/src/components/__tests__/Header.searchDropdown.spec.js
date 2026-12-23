import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createPinia, setActivePinia } from 'pinia'

const mockMatchedPlugins = ref([])
const mockFilteredItems = ref(null)

vi.mock('@/api/apiserver', () => ({ isNative: true, sys: { getInfo: async () => ({}) } }))
vi.mock('@edition', async (importOriginal) => ({
  ...(await importOriginal()),
  useUserStore: () => ({ checkLoginStatus() {}, initEventListeners() {}, cleanupEventListeners() {} }),
  headerExtraComponents: [],
  topBarExtraComponents: []
}))
vi.mock('@/composables/useCommandSearch', async (importOriginal) => ({
  ...(await importOriginal()),
  useCommandSearch: () => ({
    query: ref(''),
    matchedPlugins: mockMatchedPlugins,
    filteredItems: mockFilteredItems,
    search: vi.fn(),
    clearSearch: vi.fn(),
    recordUsage: vi.fn(),
    setItemPinned: vi.fn().mockResolvedValue({ success: true, pinned: true }),
    highlightParts: (item) => [{ text: item?.name || '', hit: false }]
  })
}))
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
vi.mock('../HeaderGeekModeTrigger.vue', () => ({ default: { template: '<button>悬浮条</button>' } }))

import Header from '../Header.vue'
import { _resetKeymapForTesting } from '@/utils/keymap'

let wrapper
let router
let pinia

async function mountHeader(initialPath = '/list') {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'my', component: { template: '<div />' } },
      { path: '/list/:category?', name: 'list', component: { template: '<div />' } },
      { path: '/settings', name: 'advanced-settings', component: { template: '<div />' } }
    ]
  })
  await router.push(initialPath)
  await router.isReady()

  wrapper = mount(Header, {
    attachTo: document.body,
    global: {
      plugins: [pinia, router],
      stubs: {
        BrandMark: true,
        HeaderGeekModeTrigger: true,
        RcSquircle: true,
        ShortcutKeys: true,
        'a-input': {
          props: ['value'],
          emits: ['update:value', 'focus', 'blur', 'press-enter'],
          template:
            '<input :value="value" @input="$emit(\'update:value\', $event.target.value)" @focus="$emit(\'focus\')" @blur="$emit(\'blur\')" />'
        }
      }
    }
  })
  await flushPromises()
  await nextTick()
}

describe('主面板搜索栏下拉框显隐生命周期（真实装配 Header + SearchBar）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    pinia = createPinia()
    setActivePinia(pinia)
    mockMatchedPlugins.value = [
      { key: 'json-format', pluginId: 'json-format', name: 'JSON 格式化', isDeclarative: true, type: 'plugin' }
    ]
    mockFilteredItems.value = null
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    document.body.replaceChildren()
    _resetKeymapForTesting()
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('在插件市场页搜索输入并完成 250ms 防抖同步 URL 后，下拉框保持展开，直到搜索栏失焦才消失', async () => {
    await mountHeader('/list')

    const input = wrapper.get('input')
    await input.trigger('focus')
    await input.setValue('json')
    await nextTick()

    // 输入后下拉立即展开
    expect(wrapper.find('.search-dropdown').exists()).toBe(true)

    // 推进 300ms 触发 Header 同页防抖 router.replace('/list?q=json')
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()
    await nextTick()

    expect(router.currentRoute.value.fullPath).toBe('/list?q=json')
    // 核心断言：搜索完成后搜索栏仍聚焦，下拉框不得消失
    expect(wrapper.find('.search-dropdown').exists()).toBe(true)

    // 连续二次修改搜索词并完成防抖，下拉框依然稳定保持展开
    await input.setValue('json2')
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()
    await nextTick()

    expect(router.currentRoute.value.fullPath).toBe('/list?q=json2')
    expect(wrapper.find('.search-dropdown').exists()).toBe(true)

    // 搜索栏失焦后，经过关闭延迟下拉框才消失
    await input.trigger('blur')
    await vi.advanceTimersByTimeAsync(250)
    await nextTick()
    expect(wrapper.find('.search-dropdown').exists()).toBe(false)
  })

  it('下拉框展开状态下真正切换分类或离开当前页时，立即收起下拉框避免遮挡目标页', async () => {
    await mountHeader('/list')

    const input = wrapper.get('input')
    await input.trigger('focus')
    await input.setValue('json')
    await nextTick()
    expect(wrapper.find('.search-dropdown').exists()).toBe(true)

    // 切换分类（即使尚未触发 blur）
    await router.push('/list/dev')
    await flushPromises()
    await nextTick()
    expect(wrapper.find('.search-dropdown').exists()).toBe(false)

    // 再次聚焦并输入后切到设置页，下拉同样立即收起
    await input.trigger('focus')
    await input.setValue('cron')
    await nextTick()
    expect(wrapper.find('.search-dropdown').exists()).toBe(true)

    await router.push('/settings')
    await flushPromises()
    await nextTick()
    expect(wrapper.find('.search-dropdown').exists()).toBe(false)
  })

  it('外部历史/URL 重置市场搜索词时，收起下拉框并同步输入框内容', async () => {
    await mountHeader('/list?q=json')

    const input = wrapper.get('input')
    await input.trigger('focus')
    await nextTick()
    expect(wrapper.find('.search-dropdown').exists()).toBe(true)

    // 模拟空结果页点击「查看全部插件」重置 URL 查询参数
    await router.replace({ name: 'list', params: { category: '' }, query: {} })
    await flushPromises()
    await nextTick()

    expect(wrapper.find('.search-dropdown').exists()).toBe(false)
    expect(input.element.value).toBe('')
  })

  it('同页防抖 router.replace 抛错时清理挂起状态并告警，不影响后续切页关闭下拉框', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await mountHeader('/list')

    const replaceSpy = vi.spyOn(router, 'replace').mockRejectedValueOnce(new Error('导航中断'))

    const input = wrapper.get('input')
    await input.trigger('focus')
    await input.setValue('json')
    await nextTick()
    expect(wrapper.find('.search-dropdown').exists()).toBe(true)

    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()
    await nextTick()

    expect(replaceSpy).toHaveBeenCalledOnce()
    expect(warnSpy).toHaveBeenCalledWith('[Header] 更新插件市场搜索词失败:', expect.any(Error))
    // 路由未变，搜索栏仍聚焦，下拉保持打开
    expect(wrapper.find('.search-dropdown').exists()).toBe(true)

    // 后续真正跳转到目标路由，即使路径与之前失败目标一致也应正常收起下拉
    await router.push('/list?q=json')
    await flushPromises()
    await nextTick()
    expect(wrapper.find('.search-dropdown').exists()).toBe(false)
  })
})
