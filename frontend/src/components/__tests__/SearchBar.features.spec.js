import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

const candidates = ref([])
const filteredCandidates = ref(null)
const topCandidates = ref(null)
const marketCandidates = ref([])
const localCandidates = ref(null)
const mocks = vi.hoisted(() => ({ load: vi.fn(), noView: vi.fn(), error: vi.fn(), warning: vi.fn(), success: vi.fn(), loading: vi.fn(), recordUsage: vi.fn(), setItemPinned: vi.fn(), ensureCanInstall: vi.fn().mockResolvedValue(true), highlightParts: vi.fn(item => [{ text: item?.name || '', hit: false }]), keys: {} }))
vi.mock('@/composables/useCommandSearch', async (importOriginal) => ({
  ...(await importOriginal()),
  useCommandSearch: () => ({
    query: ref(''),
    matchedPlugins: candidates,
    topItems: topCandidates,
    marketPlugins: marketCandidates,
    localItems: localCandidates,
    filteredItems: filteredCandidates,
    search: vi.fn(),
    clearSearch: vi.fn(),
    recordUsage: (...args) => mocks.recordUsage(...args),
    setItemPinned: (...args) => mocks.setItemPinned(...args),
    highlightParts: item => mocks.highlightParts(item)
  })
}))
vi.mock('@/utils/keymap', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, useKeymap: (scope, handlers) => {
    mocks.keys[scope] = handlers
    return actual.useKeymap(scope, handlers)
  } }
})
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ error: mocks.error, warning: mocks.warning, success: mocks.success, loading: mocks.loading, toastError: mocks.error, toastWarning: mocks.warning, toastSuccess: mocks.success }) }))
vi.mock('@/utils/declarativePluginLoader', async (importOriginal) => ({
  ...(await importOriginal()),
  clearDeclarativePluginCache: vi.fn(),
  loadInstalledDeclarativePlugin: mocks.load,
  executeDeclarativeNoViewCommand: mocks.noView
}))
vi.mock('@/utils/officialPlugins', async (importOriginal) => ({
  ...(await importOriginal()),
  OFFICIAL_PLUGIN_ALIASES: {},
  OFFICIAL_PLUGINS_MAP: {},
  getOfficialPluginsList: () => [],
  isOfficialPlugin: id => id === 'builtin-test',
  getOfficialPlugin: id => id === 'builtin-test' ? { pluginId: id } : null
}))
vi.mock('@/router', async () => {
  const { createRouter, createMemoryHistory } = await import('vue-router')
  return { default: createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'my', component: { template: '<div />' } },
    { path: '/list/:category?', name: 'list', component: { template: '<div />' } },
    { path: '/details/:pluginId', name: 'details', component: { template: '<div />' } },
    { path: '/declarative/:pluginId', name: 'declarative', component: { template: '<div />' } }
  ] }) }
})

vi.mock('@edition', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    auth: {
      ...actual.auth,
      ensureCanInstall: (...args) => mocks.ensureCanInstall(...args)
    }
  }
})
import router from '@/router'
import { usePluginsStore } from '@/stores/plugins'
import { useUIStore } from '@/stores/ui'
import SearchBar from '../SearchBar.vue'
import { registerKeyHandler, dispatchKeyEvent, KEYMAP_SCOPES, _resetKeymapForTesting } from '@/utils/keymap'
import {
  currentGlobalWakeHotkey
} from '@/utils/globalWakeHotkey'

let wrapper
let store
let previousZtools
const candidate = (featureCode = 'cron-explainer') => ({ key: 'regex-cron:' + featureCode, pluginId: 'regex-cron', name: 'Cron 计算器', featureCode, isDeclarative: true, type: 'plugin-feature' })
async function prepare(item = candidate(), filesOnly = false) {
  candidates.value = filesOnly ? [] : [item]
  filteredCandidates.value = filesOnly ? [item] : null
  wrapper = mount(SearchBar, { global: { plugins: [router], stubs: {
    RcSquircle: true, ShortcutKeys: true,
    'a-input': { props: ['value'], emits: ['update:value', 'focus'], template: '<input :value="value" @input="$emit(\'update:value\', $event.target.value)" @focus="$emit(\'focus\')" />' }
  } } })
  await wrapper.find('input').trigger('focus')
  await wrapper.find('input').setValue('cron')
}

describe('工作台搜索子命令到宿主加载链路', () => {
  beforeEach(async () => {
    previousZtools = window.ztools
    window.ztools = {}
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    setActivePinia(createPinia())
    mocks.load.mockReset().mockResolvedValue({})
    mocks.noView.mockReset()
    mocks.error.mockReset(); mocks.success.mockReset(); mocks.loading.mockReset(); mocks.recordUsage.mockReset()
    mocks.setItemPinned.mockReset().mockResolvedValue({ success: true, pinned: true })
    store = usePluginsStore()
    topCandidates.value = null
    marketCandidates.value = []
    localCandidates.value = null
    store.installedPlugins = [{ pluginId: 'regex-cron', entry: 'dist/index.js', isDeclarative: true }]
    store.markRecent = vi.fn().mockResolvedValue()
    await router.push('/')
    await router.isReady()
  })
  afterEach(() => {
    wrapper?.unmount(); wrapper = null
    _resetKeymapForTesting()
    delete window.__ztoolsOpenLauncherDeclarative
    delete window.__ztoolsLauncher
    window.ztools = previousZtools
    vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks()
  })

  it('Enter保留功能码到预热与路由，随后不再发出迟到的市场搜索', async () => {
    await prepare()
    expect(mocks.keys.search.Enter()).toBe(true)
    await flushPromises()
    expect(mocks.load).toHaveBeenCalledWith('regex-cron', { featureCode: 'cron-explainer' })
    expect(router.currentRoute.value.query).toEqual({ feature: 'cron-explainer' })
    await vi.advanceTimersByTimeAsync(500)
    expect(wrapper.emitted('search')).toBeUndefined()
  })

  it('无界面命令直接执行并提示插件返回的结果，不跳到空白的插件页面；执行失败如实提示', async () => {
    const item = { key: 'audio-device:audio-mute-toggle', pluginId: 'audio-device', name: '静音', featureCode: 'audio-mute-toggle', mode: 'no-view', isDeclarative: true, type: 'plugin-feature' }
    store.installedPlugins = [{ pluginId: 'audio-device', entry: 'dist/index.js', isDeclarative: true }]
    mocks.noView.mockResolvedValueOnce({ success: true, message: '默认输出设备已静音' })
    await prepare(item)
    expect(mocks.keys.search.Enter()).toBe(true)
    await flushPromises()
    expect(mocks.noView).toHaveBeenCalledWith('audio-device', { featureCode: 'audio-mute-toggle', query: expect.any(String) })
    expect(mocks.success).toHaveBeenCalledWith('默认输出设备已静音')
    expect(router.currentRoute.value.name).toBe('my')
    expect(mocks.load).not.toHaveBeenCalled()

    mocks.noView.mockRejectedValueOnce(new Error('此设备不支持软件静音'))
    await wrapper.find('input').trigger('focus')
    await wrapper.find('input').setValue('mute')
    expect(mocks.keys.search.Enter()).toBe(true)
    await flushPromises()
    expect(mocks.error).toHaveBeenCalledWith('此设备不支持软件静音')
    expect(router.currentRoute.value.name).toBe('my')
  })

  describe('无界面命令的执行反馈', () => {
    const mute = { key: 'audio-device:audio-mute-toggle', pluginId: 'audio-device', name: '静音', featureCode: 'audio-mute-toggle', mode: 'no-view', isDeclarative: true, type: 'plugin-feature' }
    let hide
    let finish
    let fail

    beforeEach(() => {
      hide = vi.fn()
      mocks.loading.mockImplementation(() => hide)
      mocks.noView.mockImplementation(() => new Promise((resolve, reject) => { finish = resolve; fail = reject }))
    })

    it('超过 150ms 才提示正在执行，结束后收起并换成结果', async () => {
      await prepare(mute)
      mocks.keys.search.Enter()
      await vi.advanceTimersByTimeAsync(149)
      expect(mocks.loading).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.loading).toHaveBeenCalledExactlyOnceWith('正在执行「静音」…')
      expect(hide).not.toHaveBeenCalled()

      finish({ success: true, message: '默认输出设备已静音' })
      await flushPromises()
      expect(hide).toHaveBeenCalledOnce()
      expect(mocks.success).toHaveBeenCalledExactlyOnceWith('默认输出设备已静音')
    })

    it('很快完成的命令只提示结果，不闪一下「正在执行」', async () => {
      await prepare(mute)
      mocks.keys.search.Enter()
      await vi.advanceTimersByTimeAsync(100)
      finish({ success: true, message: '默认输出设备已静音' })
      await vi.advanceTimersByTimeAsync(1000)
      expect(mocks.success).toHaveBeenCalledOnce()
      expect(mocks.loading).not.toHaveBeenCalled()
    })

    it('执行期间连按回车、再次选中同一条都不重复触发，也不会跳去插件市场；结束后可以再执行', async () => {
      await prepare(mute)
      for (let i = 0; i < 3; i++) expect(mocks.keys.search.Enter()).toBe(true)
      await flushPromises()
      // 下拉已收起，重新输入后又选中同一条
      await wrapper.find('input').setValue('静音')
      expect(wrapper.find('.search-dropdown').exists()).toBe(true)
      expect(mocks.keys.search.Enter()).toBe(true)
      await flushPromises()
      expect(wrapper.find('.search-dropdown').exists()).toBe(false)
      expect(mocks.noView).toHaveBeenCalledOnce()
      expect(mocks.recordUsage).toHaveBeenCalledOnce()
      expect(wrapper.emitted('search')).toBeUndefined()

      finish({ success: true, message: '默认输出设备已静音' })
      await flushPromises()
      await wrapper.find('input').setValue('静')
      expect(mocks.keys.search.Enter()).toBe(true)
      expect(mocks.noView).toHaveBeenCalledTimes(2)
      finish({ success: true })
      await flushPromises()
    })

    it('执行失败：收起进行中并提示原因，之后可以重试', async () => {
      await prepare(mute)
      mocks.keys.search.Enter()
      await vi.advanceTimersByTimeAsync(200)
      fail(new Error('此设备不支持软件静音'))
      await flushPromises()
      expect(hide).toHaveBeenCalledOnce()
      expect(mocks.error).toHaveBeenCalledExactlyOnceWith('此设备不支持软件静音')
      expect(mocks.success).not.toHaveBeenCalled()

      await wrapper.find('input').setValue('静音')
      mocks.keys.search.Enter()
      expect(mocks.noView).toHaveBeenCalledTimes(2)
      finish({ success: true })
      await flushPromises()
    })

    it('离开页面后命令才返回：进行中提示照样收起、结果照样提示；新搜索框在此之前也不重复触发', async () => {
      await prepare(mute)
      mocks.keys.search.Enter()
      await vi.advanceTimersByTimeAsync(200)
      expect(mocks.loading).toHaveBeenCalledOnce()
      wrapper.unmount()

      await prepare(mute)
      mocks.keys.search.Enter()
      await flushPromises()
      expect(mocks.noView).toHaveBeenCalledOnce()

      finish({ success: true, message: '默认输出设备已静音' })
      await flushPromises()
      expect(hide).toHaveBeenCalledOnce()
      expect(mocks.success).toHaveBeenCalledExactlyOnceWith('默认输出设备已静音')
    })
  })

  describe('下拉行只响应鼠标主键', () => {
    afterEach(() => { delete globalThis.__ZTOOLS_PLATFORM_OVERRIDE__ })
    const press = (init) => wrapper.find('.launcher-row').trigger('mousedown', init)

    it.each([
      ['右键', 'win32', { button: 2 }],
      ['中键', 'win32', { button: 1 }],
      ['macOS 的 Ctrl+单击', 'darwin', { button: 0, ctrlKey: true }]
    ])('%s 不执行，也不让搜索框失焦、下拉收起', async (_, platform, init) => {
      globalThis.__ZTOOLS_PLATFORM_OVERRIDE__ = platform
      await prepare()
      const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, ...init })
      wrapper.find('.launcher-row').element.dispatchEvent(event)
      await flushPromises()
      expect(event.defaultPrevented).toBe(true)
      expect(mocks.load).not.toHaveBeenCalled()
      expect(mocks.recordUsage).not.toHaveBeenCalled()
      expect(router.currentRoute.value.name).toBe('my')
      expect(wrapper.find('.search-dropdown').exists()).toBe(true)
    })

    it.each([['win32', { ctrlKey: true }], ['darwin', {}]])('主键单击照常执行（%s，%j）', async (platform, init) => {
      globalThis.__ZTOOLS_PLATFORM_OVERRIDE__ = platform
      await prepare()
      await press({ button: 0, ...init })
      await flushPromises()
      expect(router.currentRoute.value.query).toEqual({ feature: 'cron-explainer' })
    })
  })

  it('搜索候选打开时，后挂载的市场页面不能抢走 Enter', async () => {
    await prepare()
    const openGridCard = vi.fn(() => true)
    registerKeyHandler(KEYMAP_SCOPES.PAGE, { Enter: openGridCard })
    dispatchKeyEvent({ key: 'Enter', target: wrapper.find('input').element })
    await flushPromises()
    expect(openGridCard).not.toHaveBeenCalled()
    expect(router.currentRoute.value.query).toEqual({ feature: 'cron-explainer' })
  })

  it('搜索失焦后把 Enter 交还页面，不受下拉关闭延迟影响', async () => {
    await prepare()
    await wrapper.find('input').trigger('blur')
    const openGridCard = vi.fn(() => true)
    registerKeyHandler(KEYMAP_SCOPES.PAGE, { Enter: openGridCard })
    dispatchKeyEvent({ key: 'Enter', target: document.body })
    expect(openGridCard).toHaveBeenCalledOnce()
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it('鼠标启动正则测试保留不同功能码，插件普通入口仍使用默认模式', async () => {
    await prepare(candidate('regex-tester'))
    await wrapper.find('.is-active').trigger('mousedown')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ feature: 'regex-tester' })
    await store.openPlugin('regex-cron')
    expect(router.currentRoute.value.query).toEqual({})
  })

  it('悬浮条桥接同样接收功能码，旧插件别名保留对应默认子功能', async () => {
    window.__ztoolsOpenLauncherDeclarative = vi.fn().mockResolvedValue({ success: true })
    await store.openPlugin('regex-cron', { featureCode: 'regex-tester' })
    expect(window.__ztoolsOpenLauncherDeclarative).toHaveBeenCalledWith('regex-cron', { featureCode: 'regex-tester' })
    // 旧的单位换算插件已合并进内置计算器：打开旧 id 直接进入计算器的单位换算子功能
    await store.openPlugin('unit-converter')
    expect(window.__ztoolsOpenLauncherDeclarative).toHaveBeenCalledWith('calculator', { featureCode: 'calc-unit' })
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it('官方内置命令也经过下架拦截，拒绝时展示错误而不跳转', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    store.revokedMap = { 'builtin-test': { revoked: true, reason: '测试下架' } }
    await prepare({ ...candidate(), pluginId: 'builtin-test' })
    await wrapper.find('.is-active').trigger('mousedown')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/')
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('测试下架'))
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it('预热失败仍把正确功能码交给页面重试，不退到默认入口', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {})
    mocks.load.mockRejectedValueOnce(new Error('暂时读取失败'))
    await prepare()
    await wrapper.find('.is-active').trigger('mousedown')
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ feature: 'cron-explainer' })
  })

  it('宿主返回失败和桥接异步拒绝均展示错误，不作成功处理', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await prepare()
    vi.spyOn(store, 'openPlugin').mockResolvedValueOnce({ success: false, error: { message: '启动失败' } })
    await wrapper.find('.is-active').trigger('mousedown')
    await flushPromises()
    expect(mocks.error).toHaveBeenCalledWith('启动失败')
    expect(router.currentRoute.value.path).toBe('/')
    window.__ztoolsOpenLauncherDeclarative = vi.fn().mockRejectedValue(new Error('桥接断开'))
    await expect(store.openPlugin('regex-cron', { featureCode: 'regex-tester' })).rejects.toThrow('桥接断开')
    expect(mocks.success).not.toHaveBeenCalled()
  })

  const fileCandidate = { key: 'file:/test/report.txt', type: 'file', name: '测试文件', path: '/test/report.txt' }

  it.each([true, { success: true }])('文件候选来自混排结果，宿主返回 %j 时正确打开', async result => {
    const openPath = vi.fn().mockResolvedValue(result)
    window.ztools = { shell: { openPath } }
    await prepare(fileCandidate, true)
    expect(wrapper.find('.is-active').text()).toContain('测试文件')
    mocks.keys.search.Enter()
    await flushPromises()
    expect(openPath).toHaveBeenCalledWith(fileCandidate.path)
    expect(mocks.error).not.toHaveBeenCalled()
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it.each([
    [false, '打开文件失败'],
    [{ success: false, error: { message: '没有访问权限' } }, '没有访问权限'],
    [new Error('桥接断开'), '桥接断开']
  ])('文件打开失败 %j 时显示实际错误', async (result, message) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const openPath = result instanceof Error ? vi.fn().mockRejectedValue(result) : vi.fn().mockResolvedValue(result)
    window.__ztoolsLauncher = { openPath }
    await prepare(fileCandidate, true)
    mocks.keys.search.Enter()
    await flushPromises()
    expect(mocks.error).toHaveBeenCalledWith(message)
    expect(mocks.success).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/')
  })

  it('缺少文件打开桥接时报告不可用，不跳到插件页面', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await prepare(fileCandidate, true)
    mocks.keys.search.Enter()
    await flushPromises()
    expect(mocks.error).toHaveBeenCalledWith('文件打开接口不可用')
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it('置顶文件条目优先通过 openPanelItem 主进程直放通道打开，不走 openPath', async () => {
    const pinnedFile = {
      key: 'file:C:\\Docs\\pinned.pdf',
      type: 'file',
      name: 'pinned.pdf',
      path: 'C:\\Docs\\pinned.pdf',
      isPinnedTile: true,
      pinned: true,
      pinKey: 'file:c:\\docs\\pinned.pdf'
    }
    const openPanelItem = vi.fn().mockResolvedValue({ success: true })
    const openPath = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { openPanelItem, openPath }
    await prepare(pinnedFile, true)
    mocks.keys.search.Enter()
    await flushPromises()
    expect(openPanelItem).toHaveBeenCalledWith('file:c:\\docs\\pinned.pdf', 'pinned', '', 'open')
    expect(openPath).not.toHaveBeenCalled()
    expect(mocks.error).not.toHaveBeenCalled()
  })

  it.each([
    [false, '打开文件失败'],
    [{ success: false, error: { message: '置顶目标不存在' } }, '置顶目标不存在'],
    [new Error('面板通道异常'), '面板通道异常']
  ])('置顶文件通过 openPanelItem 失败 %j 时提示本地化或实际错误', async (result, message) => {
    const pinnedFile = {
      key: 'file:C:\\Docs\\missing.pdf',
      type: 'file',
      name: 'missing.pdf',
      path: 'C:\\Docs\\missing.pdf',
      isPinnedTile: true,
      pinned: true,
      pinKey: 'file:c:\\docs\\missing.pdf'
    }
    const openPanelItem = result instanceof Error
      ? vi.fn().mockRejectedValue(result)
      : vi.fn().mockResolvedValue(result)
    window.__ztoolsLauncher = { openPanelItem, openPath: vi.fn() }
    await prepare(pinnedFile, true)
    mocks.keys.search.Enter()
    await flushPromises()
    expect(openPanelItem).toHaveBeenCalledWith('file:c:\\docs\\missing.pdf', 'pinned', '', 'open')
    expect(mocks.error).toHaveBeenCalledWith(message)
    expect(mocks.success).not.toHaveBeenCalled()
  })

  it('不可用的置顶文件条目直接提示不可用原因，不触发打开桥接', async () => {
    const unavailablePinnedFile = {
      key: 'file:C:\\Docs\\gone.pdf',
      type: 'file',
      name: 'gone.pdf',
      path: 'C:\\Docs\\gone.pdf',
      isPinnedTile: true,
      pinned: true,
      pinKey: 'file:c:\\docs\\gone.pdf',
      available: false,
      unavailableReason: '文件「gone.pdf」已不存在或被移动'
    }
    const openPanelItem = vi.fn().mockResolvedValue({ success: true })
    const openPath = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { openPanelItem, openPath }
    await prepare(unavailablePinnedFile, true)
    mocks.keys.search.Enter()
    await flushPromises()
    expect(openPanelItem).not.toHaveBeenCalled()
    expect(openPath).not.toHaveBeenCalled()
    expect(mocks.error).toHaveBeenCalledWith('文件「gone.pdf」已不存在或被移动')
  })

  it('缺少 openPanelItem 时置顶文件回退至原有 openPath 打开链路', async () => {
    const pinnedFile = {
      key: 'file:C:\\Docs\\legacy.pdf',
      type: 'file',
      name: 'legacy.pdf',
      path: 'C:\\Docs\\legacy.pdf',
      isPinnedTile: true,
      pinned: true,
      pinKey: 'file:c:\\docs\\legacy.pdf'
    }
    const openPath = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { openPath }
    await prepare(pinnedFile, true)
    mocks.keys.search.Enter()
    await flushPromises()
    expect(openPath).toHaveBeenCalledWith('C:\\Docs\\legacy.pdf')
    expect(mocks.error).not.toHaveBeenCalled()
  })

  it('输入只更新下拉候选，不会自己跳到插件市场；最后一条固定是「在插件市场搜索」，选它才跳', async () => {
    await prepare()
    await vi.advanceTimersByTimeAsync(1000)
    expect(wrapper.emitted('search')).toBeUndefined()
    expect(wrapper.text()).toContain('在插件市场搜索「cron」')
    expect(wrapper.find('.is-active').text()).toContain('Cron 计算器')

    expect(mocks.keys.search.ArrowUp()).toBe(true)
    await flushPromises()
    expect(wrapper.find('.is-active').text()).toContain('在插件市场搜索')
    expect(mocks.keys.search.Enter()).toBe(true)
    await flushPromises()
    expect(wrapper.emitted('search')).toEqual([['cron']])
    expect(mocks.load).not.toHaveBeenCalled()
  })

  it('本地没有任何匹配时下拉只剩「在插件市场搜索」，按 Enter 就去插件市场', async () => {
    candidates.value = []
    filteredCandidates.value = []
    wrapper = mount(SearchBar, { global: { plugins: [router], stubs: {
      RcSquircle: true, ShortcutKeys: true,
      'a-input': { props: ['value'], emits: ['update:value', 'focus'], template: '<input :value="value" @input="$emit(\'update:value\', $event.target.value)" @focus="$emit(\'focus\')" />' }
    } } })
    await wrapper.find('input').trigger('focus')
    await wrapper.find('input').setValue('没有这个插件')
    expect(wrapper.find('.is-active').text()).toContain('在插件市场搜索「没有这个插件」')
    expect(mocks.keys.search.Enter()).toBe(true)
    expect(wrapper.emitted('search')).toEqual([['没有这个插件']])
  })

  it('下拉展开时按 Ctrl+P 固定或取消固定当前可固定条目并弹 Toast；下拉未展开时不拦截', async () => {
    const fileItem = { key: 'file:/test/notes.txt', type: 'file', name: 'notes.txt', path: '/test/notes.txt', pinned: false }
    await prepare(fileItem, true)

    // 首次固定
    expect(mocks.keys.search['Ctrl+P']()).toBe(true)
    await flushPromises()
    expect(mocks.setItemPinned).toHaveBeenCalledWith(fileItem, true)
    expect(mocks.success).toHaveBeenCalledWith('已固定「notes.txt」到悬浮条首屏')

    // 取消固定 + 失败反馈
    mocks.setItemPinned.mockResolvedValueOnce({ success: false, error: '保存固定状态失败' })
    fileItem.pinned = true
    expect(mocks.keys.search['Ctrl+P']()).toBe(true)
    await flushPromises()
    expect(mocks.setItemPinned).toHaveBeenCalledWith(fileItem, false)
    expect(mocks.error).toHaveBeenCalledWith('保存固定状态失败')

    // 下拉关闭时不拦截
    mocks.setItemPinned.mockClear()
    expect(mocks.keys.search.Escape()).toBe(true)
    await flushPromises()
    expect(mocks.keys.search['Ctrl+P']()).toBe(false)
    expect(mocks.setItemPinned).not.toHaveBeenCalled()
  })

  it('市场页的搜索框同时是筛选条件：Esc 只收起下拉、把键盘交给列表，筛选词留着；其他页面 Esc 先清空', async () => {
    const uiStore = useUIStore()
    await router.push({ name: 'list' })
    await prepare()
    expect(wrapper.find('.search-dropdown').exists()).toBe(true)
    expect(mocks.keys.search.Escape()).toBe(true)
    await flushPromises()
    expect(wrapper.find('input').element.value).toBe('cron')
    expect(wrapper.find('.search-dropdown').exists()).toBe(false)
    expect(uiStore.isSearchInputActive).toBe(false)
    expect(uiStore.isGridFocused).toBe(true)

    // 换到其他页面，同样的操作先清空并留住焦点
    wrapper.unmount()
    await router.push({ name: 'my' })
    await prepare()
    expect(mocks.keys.search.Escape()).toBe(true)
    await flushPromises()
    expect(wrapper.find('input').element.value).toBe('')
    expect(uiStore.isSearchInputActive).toBe(true)
  })

  it('当前选中项为 inline-* / ephemeral / market-search 时，Ctrl+P 不触发固定', async () => {
    // 1. market-search
    candidates.value = []
    filteredCandidates.value = []
    wrapper = mount(SearchBar, { global: { plugins: [router], stubs: {
      RcSquircle: true, ShortcutKeys: true,
      'a-input': { props: ['value'], emits: ['update:value', 'focus'], template: '<input :value="value" @input="$emit(\'update:value\', $event.target.value)" @focus="$emit(\'focus\')" />' }
    } } })
    await wrapper.find('input').trigger('focus')
    await wrapper.find('input').setValue('不存在的词')
    expect(mocks.keys.search['Ctrl+P']()).toBe(false)
    expect(mocks.setItemPinned).not.toHaveBeenCalled()

    // 2. inline-calculator / inline-color / ephemeral
    for (const bad of [
      { key: 'inline-calc:math:1+1', type: 'inline-calculator', ephemeral: true, name: '1+1 = 2' },
      { key: 'inline-calc:color:#fff', type: 'inline-color', ephemeral: true, name: '#fff' }
    ]) {
      filteredCandidates.value = [bad]
      await wrapper.find('input').setValue('1+1')
      expect(mocks.keys.search['Ctrl+P']()).toBe(false)
    }
    expect(mocks.setItemPinned).not.toHaveBeenCalled()
  })

  it('搜索框内不再显示 Ctrl+F 快捷键提示，但 Ctrl+F 聚焦快捷键效果仍保留', async () => {
    const focusSpy = vi.fn()
    wrapper = mount(SearchBar, {
      global: {
        plugins: [router],
        stubs: {
          RcSquircle: true,
          ShortcutKeys: true,
          'a-input': {
            props: ['value'],
            emits: ['update:value', 'focus'],
            methods: { focus: focusSpy },
            template: '<div><slot name="prefix" /><input :value="value" @input="$emit(\'update:value\', $event.target.value)" @focus="$emit(\'focus\')" /><slot name="suffix" /></div>'
          }
        }
      }
    })
    // 搜索框内不渲染 Ctrl+F 快捷键徽标
    expect(wrapper.findAllComponents({ name: 'ShortcutKeys' })).toHaveLength(0)
    expect(wrapper.html()).not.toContain('Ctrl+F')
    // 全局 Ctrl+F 快捷键仍可触发输入框聚焦
    expect(dispatchKeyEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }))).toBe(true)
    expect(focusSpy).toHaveBeenCalledOnce()
  })

  it('[性能] 下拉列表切换 activeIndex（方向键或鼠标悬停）不会重复计算 highlightParts', async () => {
    await prepare()
    mocks.highlightParts.mockClear()

    // 多次切换选中项，不应重新调用 highlightParts
    expect(mocks.keys.search.ArrowDown()).toBe(true)
    await flushPromises()
    expect(mocks.keys.search.ArrowUp()).toBe(true)
    await flushPromises()
    expect(mocks.highlightParts).not.toHaveBeenCalled()
  })

  it('搜索情境提示展示唯一全局唤醒快捷键，关闭后自动隐藏', async () => {
    const prevWake = currentGlobalWakeHotkey.value
    try {
      currentGlobalWakeHotkey.value = 'Alt+Space'
      wrapper = mount(SearchBar, {
        global: {
          plugins: [router],
          stubs: {
            RcSquircle: true,
            ShortcutKeys: { name: 'ShortcutKeys', props: ['combo'], template: '<kbd>{{ combo }}</kbd>' },
            'a-input': {
              props: ['value'],
              emits: ['update:value', 'focus'],
              template: '<input :value="value" @input="$emit(\'update:value\', $event.target.value)" @focus="$emit(\'focus\')" />'
            }
          }
        }
      })

      await wrapper.find('input').trigger('focus')
      // 输入空格使 localValue 非空且下拉不展开，触发引导唤起悬浮条的情境提示
      await wrapper.find('input').setValue(' ')
      await wrapper.vm.$nextTick()

      const hint = wrapper.find('.search-hint')
      expect(hint.exists()).toBe(true)
      expect(hint.findComponent({ name: 'ShortcutKeys' }).props('combo')).toBe('Alt+Space')

      // 关闭全局唤醒快捷键后情境提示隐藏
      currentGlobalWakeHotkey.value = ''
      await wrapper.vm.$nextTick()
      expect(wrapper.find('.search-hint').exists()).toBe(false)
    } finally {
      currentGlobalWakeHotkey.value = prevWake
    }
  })

  it('未安装市场插件配额保护：本地超过 8 条时不截断未安装插件，Enter 跳详情、Ctrl+Enter 触发安装', async () => {
    const localTop = Array.from({ length: 6 }, (_, i) => ({
      key: `app-${i}`,
      type: 'file',
      isApplication: true,
      name: `App ${i}`
    }))
    const localFiles = Array.from({ length: 4 }, (_, i) => ({
      key: `file-${i}`,
      type: 'file',
      name: `doc-${i}.txt`
    }))
    const markets = [
      { key: 'market-plugin:ocr-1', pluginId: 'ocr-1', type: 'market-plugin', name: 'OCR 一号', badge: '未安装' },
      { key: 'market-plugin:ocr-2', pluginId: 'ocr-2', type: 'market-plugin', name: 'OCR 二号', badge: '未安装' }
    ]
    topCandidates.value = localTop
    marketCandidates.value = markets
    localCandidates.value = [...localTop, ...localFiles]
    filteredCandidates.value = [...localTop, ...markets, ...localFiles]
    store.installPlugin = vi.fn().mockResolvedValue({ success: true })

    wrapper = mount(SearchBar, {
      global: {
        plugins: [router],
        stubs: {
          RcSquircle: true,
          ShortcutKeys: true,
          'a-input': {
            props: ['value'],
            emits: ['update:value', 'focus'],
            template: '<input :value="value" @input="$emit(\'update:value\', $event.target.value)" @focus="$emit(\'focus\')" />'
          }
        }
      }
    })
    await wrapper.find('input').trigger('focus')
    await wrapper.find('input').setValue('ocr')
    await flushPromises()

    const rows = wrapper.findAll('.launcher-row')
    // 5 条同步本地 + 2 条未安装市场插件 + 1 条文件 + 1 条末尾 market-search = 9 行
    expect(rows.some((r) => r.text().includes('OCR 一号'))).toBe(true)
    expect(rows.some((r) => r.text().includes('OCR 二号'))).toBe(true)
    expect(rows[rows.length - 1].text()).toContain('在插件市场搜索')

    // 选中第一个未安装插件按 Ctrl+P 不固定
    const marketIdx = rows.findIndex((r) => r.text().includes('OCR 一号'))
    for (let i = 0; i < marketIdx; i++) mocks.keys.search.ArrowDown()
    expect(mocks.keys.search['Ctrl+P']()).toBe(false)
    expect(mocks.setItemPinned).not.toHaveBeenCalled()

    // Ctrl+Enter 触发立即安装（已登录/开源放行态）
    mocks.ensureCanInstall.mockReset().mockResolvedValueOnce(true)
    expect(mocks.keys.search['Ctrl+Enter']()).toBe(true)
    await flushPromises()
    expect(mocks.ensureCanInstall).toHaveBeenCalledOnce()
    expect(store.installPlugin).toHaveBeenCalledWith('ocr-1', { autoOpen: true })

    // Enter 跳转详情页（重新输入以重置 activeIndex 为 0）
    await wrapper.find('input').trigger('focus')
    await wrapper.find('input').setValue('')
    await wrapper.find('input').setValue('ocr')
    await flushPromises()
    for (let i = 0; i < marketIdx; i++) mocks.keys.search.ArrowDown()
    expect(mocks.keys.search.Enter()).toBe(true)
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/details/ocr-1')
  })

  describe('下拉结果行的键盘与鼠标选择', () => {
    const rows = (count) => Array.from({ length: count }, (_, i) => ({ key: `file:/${i}`, type: 'file', name: `报告${i}.txt`, path: `/${i}` }))
    const activeRow = () => wrapper.findAll('.launcher-row').findIndex((row) => row.classes().includes('is-active'))
    const move = (index, screenX, screenY) => wrapper.findAll('.launcher-row')[index].trigger('mousemove', { screenX, screenY })
    let updates = 0
    let scrolls = []
    const scrolledTo = () => scrolls.map(([element, options]) => [wrapper.findAll('.launcher-row').findIndex((row) => row.element === element), options])

    async function openWith(count) {
      filteredCandidates.value = rows(count)
      wrapper = mount(SearchBar, {
        attachTo: document.body,
        global: {
          plugins: [router],
          mixins: [{ updated() { if (this.$options.__name === 'SearchResultRow') updates++ } }],
          stubs: {
            RcSquircle: true, ShortcutKeys: true,
            // 与真实输入框一样把原生聚焦事件传出来
            'a-input': { props: ['value'], emits: ['update:value', 'focus', 'blur'], template: '<input :value="value" @input="$emit(\'update:value\', $event.target.value)" @focus="$emit(\'focus\', $event)" @blur="$emit(\'blur\', $event)" />' }
          }
        }
      })
      wrapper.find('input').element.focus()
      await wrapper.find('input').setValue('报告')
      await flushPromises()
      scrolls = []
      wrapper.findAll('.launcher-row').forEach(({ element }) => {
        element.scrollIntoView = (options) => scrolls.push([element, options])
      })
      updates = 0
    }

    it('方向键与 Home/End 换行时直接滚到位，只更新变化的两行', async () => {
      await openWith(8)
      for (const [key, expected] of [['ArrowDown', 1], ['End', 8], ['ArrowDown', 0], ['ArrowUp', 8], ['Home', 0]]) {
        updates = 0
        scrolls = []
        expect(mocks.keys.search[key]()).toBe(true)
        await flushPromises()
        expect(activeRow()).toBe(expected)
        expect(updates).toBe(2)
        expect(scrolledTo()).toEqual([[expected, { block: 'nearest' }]])
      }
    })

    it('停着不动的鼠标不抢键盘选中的行；移动鼠标只选中不滚动，露出一半的行不会从光标下移走', async () => {
      await openWith(8)
      expect(mocks.keys.search.ArrowDown()).toBe(true)
      await flushPromises()
      scrolls = []
      await move(5, 100, 100)
      await move(6, 100, 100)
      expect(activeRow()).toBe(1)

      updates = 0
      await move(6, 100, 101)
      expect(activeRow()).toBe(6)
      expect(updates).toBe(2)
      expect(scrolls).toEqual([])
    })

    it('候选变少时选中项收回到最后一行；换词后回到第一行并滚回顶部', async () => {
      await openWith(8)
      expect(mocks.keys.search.End()).toBe(true)
      await flushPromises()
      scrolls = []
      filteredCandidates.value = rows(3)
      await flushPromises()
      expect(activeRow()).toBe(3)
      expect(scrolledTo()).toEqual([[3, { block: 'nearest' }]])

      scrolls = []
      await wrapper.find('input').setValue('报告1')
      await flushPromises()
      expect(activeRow()).toBe(0)
      expect(scrolledTo()).toEqual([[0, { block: 'nearest' }]])
    })

    it('取消动作面板后焦点还给搜索框时不弹出下拉；从别处点进搜索框照常弹出', async () => {
      await openWith(2)
      const input = wrapper.find('input').element
      const panel = document.createElement('div')
      panel.className = 'action-panel'
      const outside = document.createElement('button')
      panel.append(document.createElement('input'))
      document.body.append(panel, outside)
      try {
        panel.firstElementChild.focus()
        await vi.advanceTimersByTimeAsync(300)
        expect(wrapper.find('.search-dropdown').exists()).toBe(false)
        input.focus()
        await flushPromises()
        expect(wrapper.find('.search-dropdown').exists()).toBe(false)
        // 焦点确实回来了，接着打字立即出结果
        await wrapper.find('input').setValue('报告2')
        expect(wrapper.find('.search-dropdown').exists()).toBe(true)

        outside.focus()
        await vi.advanceTimersByTimeAsync(300)
        expect(wrapper.find('.search-dropdown').exists()).toBe(false)
        input.focus()
        await flushPromises()
        expect(wrapper.find('.search-dropdown').exists()).toBe(true)
      } finally {
        panel.remove()
        outside.remove()
      }
    })
  })
})
