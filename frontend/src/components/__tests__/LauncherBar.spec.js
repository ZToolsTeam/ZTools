import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { config, mount, flushPromises } from '@vue/test-utils'
import { ref, computed } from 'vue'
import { createRouter, createMemoryHistory } from 'vue-router'
import { createPinia, setActivePinia } from 'pinia'

const items = ref([])
const pinned = ref([])
const pinnedEntriesRef = ref([])
const commandCandidatesRef = ref([])
const searching = ref(false)
const searchError = ref('')
const searchQuery = ref('')
const toggleItemPinMock = vi.fn().mockResolvedValue({ success: true, pinned: true })
const setItemPinnedMock = vi.fn().mockImplementation(async (_item, next) => ({ success: true, pinned: next }))
const reorderPinnedMock = vi.fn().mockResolvedValue({ success: true })
const reorderPinnedInSubsetMock = vi.fn()
const prepareItemForLaunchMock = vi.fn(async (item) => item)
const recordUsageMock = vi.fn()

function resolveMockPinKey(item) {
  if (item?.pinKey) return item.pinKey
  if (item?.type === 'system-tool') return `system-tool:${item.id}`
  if (item?.type === 'plugin-feature') return `plugin-feature:${item.pluginId}:${item.featureCode}`
  if (item?.type === 'file') return `file:${item.path}`
  if (item?.pluginId) return `plugin:${item.pluginId}`
  return item?.key ? `builtin:${item.key}` : ''
}

function swapPinnedKeysImpl(keyA, keyB) {
  const entries = [...pinnedEntriesRef.value]
  const idxA = entries.findIndex((r) => r.pinKey === keyA)
  const idxB = entries.findIndex((r) => r.pinKey === keyB)
  if (idxA < 0 || idxB < 0) return null
  ;[entries[idxA], entries[idxB]] = [entries[idxB], entries[idxA]]
  pinnedEntriesRef.value = entries

  const visible = [...pinned.value]
  const vIdxA = visible.findIndex((x) => resolveMockPinKey(x) === keyA)
  const vIdxB = visible.findIndex((x) => resolveMockPinKey(x) === keyB)
  if (vIdxA >= 0 && vIdxB >= 0) {
    ;[visible[vIdxA], visible[vIdxB]] = [visible[vIdxB], visible[vIdxA]]
    pinned.value = visible
  }
  return entries.map((r) => r.pinKey)
}

function restorePinnedEntriesImpl(snapshot) {
  if (!Array.isArray(snapshot)) return
  pinnedEntriesRef.value = [...snapshot]
  const byKey = new Map(pinned.value.map((x) => [resolveMockPinKey(x), x]))
  pinned.value = snapshot.map((r) => byKey.get(r.pinKey)).filter(Boolean)
}

async function reorderPinnedInSubsetImpl(subsetKeys, nextSubsetKeys, options = {}) {
  reorderPinnedInSubsetMock(subsetKeys, nextSubsetKeys, options)
  const keySet = new Set(subsetKeys)
  const currentEntries = [...pinnedEntriesRef.value]
  const slots = []
  const byKey = new Map()
  for (let i = 0; i < currentEntries.length; i++) {
    const rec = currentEntries[i]
    if (keySet.has(rec.pinKey)) {
      slots.push(i)
      byKey.set(rec.pinKey, rec)
    }
  }
  const ordered = nextSubsetKeys.map((k) => byKey.get(k)).filter(Boolean)
  if (slots.length === ordered.length && slots.length > 0) {
    for (let i = 0; i < slots.length; i++) {
      currentEntries[slots[i]] = ordered[i]
    }
    pinnedEntriesRef.value = currentEntries
    const byPin = new Map(pinned.value.map((x) => [resolveMockPinKey(x), x]))
    pinned.value = currentEntries.map((r) => byPin.get(r.pinKey)).filter(Boolean)
  }
  const fullOrder = currentEntries.map((r) => r.pinKey)
  return reorderPinnedMock(fullOrder, options)
}

function applyPinnedEntriesSnapshotImpl(entries) {
  if (!Array.isArray(entries)) return
  pinnedEntriesRef.value = [...entries]
}

let useRealCommandSearch = false

vi.mock('@/composables/useCommandSearch', async importOriginal => {
  const actual = await importOriginal()
  return {
    ...actual,
    normalizePluginFeatures: (...args) =>
      useRealCommandSearch ? actual.normalizePluginFeatures(...args) : [],
    useCommandSearch: (...args) => {
      if (useRealCommandSearch) return actual.useCommandSearch(...args)
      return {
        query: searchQuery,
        isSearching: searching,
        fileSearchError: searchError,
        fileSearchDegraded: ref(false),
        fileResults: ref([]),
        filteredItems: computed(() => items.value),
        pinnedEntries: pinnedEntriesRef,
        pinnedItems: computed(() => pinned.value),
        commandCandidates: computed(() => commandCandidatesRef.value),
        applyPinnedEntriesSnapshot: (...callArgs) => applyPinnedEntriesSnapshotImpl(...callArgs),
        setItemPinned: (...callArgs) => setItemPinnedMock(...callArgs),
        toggleItemPin: (...callArgs) => toggleItemPinMock(...callArgs),
        reorderPinned: (...callArgs) => reorderPinnedMock(...callArgs),
        reorderPinnedInSubset: (...callArgs) => reorderPinnedInSubsetImpl(...callArgs),
        swapPinnedKeys: (...callArgs) => swapPinnedKeysImpl(...callArgs),
        restorePinnedEntries: (...callArgs) => restorePinnedEntriesImpl(...callArgs),
        refreshPanelData: vi.fn().mockResolvedValue(),
        prepareItemForLaunch: (...callArgs) => prepareItemForLaunchMock(...callArgs),
        search: vi.fn(),
        clearSearch: () => { searchQuery.value = '' },
        recordUsage: (...callArgs) => recordUsageMock(...callArgs),
        highlightParts: item => [{ text: item?.name || item?.title || '', hit: false }]
      }
    }
  }
})
const openPlugin = vi.fn().mockResolvedValue({ success: true })
const installPluginMock = vi.fn().mockResolvedValue({ success: true })
const restoreBundledPluginMock = vi.fn().mockResolvedValue({ success: true })
const isBundledHiddenMock = vi.fn(() => false)
const isInstallingMock = vi.fn(() => false)
const isRevokedMock = vi.fn(() => false)
vi.mock('@/stores/plugins', () => ({
  BUNDLED_VISIBILITY_SIGNAL: 'ztools_bundled_visibility',
  usePluginsStore: () => ({
    init: vi.fn().mockResolvedValue(),
    openPlugin,
    installPlugin: installPluginMock,
    restoreBundledPlugin: restoreBundledPluginMock,
    isBundledHidden: isBundledHiddenMock,
    isInstalling: isInstallingMock,
    isRevoked: isRevokedMock,
    getRevokedReason: () => '',
    installedPlugins: []
  })
}))
const switchWindowMode = vi.fn()
vi.mock('@/utils/windowMode', () => ({
  switchWindowMode: (...args) => switchWindowMode(...args),
  WINDOW_MODES: { DASHBOARD: 'dashboard', LAUNCHER: 'launcher' },
  windowModeState: { launcherInitialQuery: '' }
}))

const ensureCanInstallMock = vi.fn().mockResolvedValue(true)
vi.mock('@edition', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    auth: {
      ...actual.auth,
      ensureCanInstall: (...args) => ensureCanInstallMock(...args)
    }
  }
})
import LauncherBar from '../LauncherBar.vue'
import ActionPanelModal from '@/declarative/components/ActionPanelModal.vue'
import ShellAPI from '../../../public/js/cef-ipc/src/api/shell.js'
import * as declarativeLoader from '@/utils/declarativePluginLoader'
import {
  LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY,
  LAUNCHER_EMPTY_MODES,
  saveLauncherEmptyDisplay,
  _resetLauncherEmptyDisplayForTesting
} from '@/utils/launcherEmptyDisplay'

const Empty = { template: '<div />' }

async function mountLauncher(stubs = { DeclarativeView: true }) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: Empty },
      { path: '/launcher', component: Empty },
      { path: '/details/:pluginId', name: 'details', component: Empty },
      { path: '/declarative/:pluginId', name: 'declarative', component: Empty },
      { path: '/list', name: 'list', component: Empty },
      { path: '/advanced-settings', name: 'advanced-settings', component: Empty },
      { path: '/popout/:pluginId', name: 'popout', component: Empty }
    ]
  })
  router.push('/launcher')
  await router.isReady()
  const wrapper = mount(LauncherBar, {
    global: { plugins: [router], stubs },
    attachTo: document.body
  })
  await flushPromises()
  return { wrapper, router }
}

async function openPanel(wrapper) {
  wrapper.vm.$.setupState.actionPanelVisible = true
  await flushPromises()
  return wrapper.findComponent(ActionPanelModal)
}

const pick = (panel, title) => panel.props('actions').find((a) => a.props.title === title)

describe('LauncherBar 声明式插件复用工作台窗口', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    searchQuery.value = '原搜索'
    switchWindowMode.mockReset()
    localStorage.clear()
    _resetLauncherEmptyDisplayForTesting()
  })
  afterEach(() => {
    delete window.__ztoolsLauncher
    vi.restoreAllMocks()
    delete globalThis.__ZTOOLS_PLATFORM_OVERRIDE__
    localStorage.clear()
    _resetLauncherEmptyDisplayForTesting()
    document.body.innerHTML = ''
  })

  it('通过桥接打开声明式插件时复用工作台窗口（不塞进不可缩放的悬浮条），保留功能码并清空搜索词', async () => {
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard, hide: vi.fn().mockResolvedValue() }
    const { wrapper, router } = await mountLauncher()
    try {
      const res = await window.__ztoolsOpenLauncherDeclarative('bridge-probe', { featureCode: 'second' })
      await flushPromises()
      expect(res).toEqual({ success: true })
      expect(expandToDashboard).toHaveBeenCalledWith('/declarative/bridge-probe?feature=second&source=launcher')
      expect(searchQuery.value).toBe('')
      expect(router.currentRoute.value.path).toBe('/launcher')
      expect(wrapper.findComponent({ name: 'DeclarativeView' }).exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('无原生悬浮条桥接（单窗口降级）时自动切换至工作台模式并跳转到声明式页面路由', async () => {
    const { wrapper, router } = await mountLauncher()
    try {
      const res = await window.__ztoolsOpenLauncherDeclarative('calculator')
      await flushPromises()
      expect(res).toEqual({ success: true })
      expect(switchWindowMode).toHaveBeenCalledWith('dashboard')
      expect(router.currentRoute.value.fullPath).toBe('/declarative/calculator?source=launcher')
      expect(searchQuery.value).toBe('')
    } finally {
      wrapper.unmount()
    }
  })

  it('非法或不支持当前平台的声明式插件在悬浮条底栏给出错误反馈，不错误展开工作台', async () => {
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard, hide: vi.fn().mockResolvedValue() }
    const { wrapper } = await mountLauncher()
    try {
      const missingRes = await window.__ztoolsOpenLauncherDeclarative('')
      expect(missingRes.success).toBe(false)
      expect(expandToDashboard).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })
})

describe('LauncherBar 悬浮条动作面板', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    items.value = [{ key: 'json', pluginId: 'json-format', name: 'JSON 格式化', actionLabel: '启动' }]
    switchWindowMode.mockReset()
    searching.value = false
    searchError.value = ''
    searchQuery.value = 'json'
  })
  afterEach(() => {
    delete window.__ztoolsLauncher
    document.body.innerHTML = ''
  })

  it('「查看详情」把目标页面交给主窗口跳转，悬浮条自身路由不动', async () => {
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard, hide: vi.fn().mockResolvedValue() }
    const { wrapper, router } = await mountLauncher()
    const panel = await openPanel(wrapper)
    panel.vm.$emit('trigger', pick(panel, '在完整工作台查看详情'))
    await flushPromises()
    expect(expandToDashboard).toHaveBeenCalledWith('/details/json-format')
    expect(router.currentRoute.value.path).toBe('/launcher')
    expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(false)
    wrapper.unmount()
  })

  it('「展开为完整应用中心」不带目标页面', async () => {
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard }
    const { wrapper } = await mountLauncher()
    const panel = await openPanel(wrapper)
    panel.vm.$emit('trigger', pick(panel, '展开为完整应用中心大窗口'))
    await flushPromises()
    expect(expandToDashboard).toHaveBeenCalledTimes(1)
    expect(expandToDashboard.mock.calls[0]).toEqual([])
    wrapper.unmount()
  })

  it('[破坏性] 主进程拒绝或桥接抛错时悬浮条不崩溃', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    window.__ztoolsLauncher = { expandToDashboard: vi.fn().mockRejectedValue(new Error('IPC 断开')) }
    const { wrapper } = await mountLauncher()
    let panel = await openPanel(wrapper)
    panel.vm.$emit('trigger', pick(panel, '在完整工作台查看详情'))
    await flushPromises()

    window.__ztoolsLauncher.expandToDashboard = () => { throw new Error('同步异常') }
    panel = await openPanel(wrapper)
    expect(() => panel.vm.$emit('trigger', pick(panel, '在完整工作台查看详情'))).not.toThrow()
    expect(warn).toHaveBeenCalled()
    // 畸形动作（无 onAction / null）被忽略
    expect(() => panel.vm.$emit('trigger', null)).not.toThrow()
    expect(() => panel.vm.$emit('trigger', { props: {} })).not.toThrow()
    warn.mockRestore()
    wrapper.unmount()
  })

  it('没有悬浮条桥接（单窗口降级）时在本窗口切换形态并跳转', async () => {
    const { wrapper, router } = await mountLauncher()
    const panel = await openPanel(wrapper)
    panel.vm.$emit('trigger', pick(panel, '在完整工作台查看详情'))
    await flushPromises()
    expect(switchWindowMode).toHaveBeenCalledWith('dashboard')
    expect(router.currentRoute.value.path).toBe('/details/json-format')
    wrapper.unmount()
  })
})

describe('LauncherBar 文件搜索结果执行', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    searchQuery.value = 'sample'
    items.value = [{ key: 'file:sample', type: 'file', name: 'sample.txt', path: '/search/sample.txt' }]
  })
  afterEach(() => {
    delete window.__ztoolsLauncher
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('文件结果到达让列表变短时，键盘选中项收回到列表内，Enter 仍打开一项', async () => {
    const openPath = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { openPath, hide: vi.fn().mockResolvedValue() }
    items.value = ['a', 'b', 'c'].map(name => ({ key: `file:${name}`, type: 'file', name: `${name}.txt`, path: `/search/${name}.txt` }))
    const { wrapper } = await mountLauncher()
    const input = wrapper.find('#launcherQuery')
    await input.trigger('keydown', { key: 'ArrowDown' })
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(wrapper.findAll('.launcher-row')[2].classes()).toContain('is-active')
    items.value = [{ key: 'file:new', type: 'file', name: 'new.txt', path: '/search/new.txt' }]
    await flushPromises()
    expect(wrapper.find('.launcher-row').classes()).toContain('is-active')
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(openPath).toHaveBeenCalledWith('/search/new.txt')
    wrapper.unmount()
  })

  it('等待打开成功才隐藏，并阻止重复点击', async () => {
    let complete
    const openPath = vi.fn(() => new Promise(resolve => { complete = resolve }))
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { openPath, hide }
    const { wrapper } = await mountLauncher()
    await wrapper.find('.launcher-row').trigger('click')
    await wrapper.find('.launcher-row').trigger('click')
    expect(openPath).toHaveBeenCalledTimes(1)
    expect(hide).not.toHaveBeenCalled()
    expect(searchQuery.value).toBe('sample')
    complete({ success: true, data: { success: true } })
    await flushPromises()
    expect(hide).toHaveBeenCalledOnce()
    expect(searchQuery.value).toBe('')
    wrapper.unmount()
  })

  it.each(['resolved-error', 'rejected-error'])('打开失败保持窗口并显示错误：%s', async mode => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = { code: 'PERMISSION_DENIED', message: '路径未由当前窗口授权' }
    const openPath = mode === 'resolved-error'
      ? vi.fn().mockResolvedValue({ success: false, error })
      : vi.fn().mockRejectedValue(new Error(error.message))
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { openPath, hide }
    const { wrapper } = await mountLauncher()
    await wrapper.find('.launcher-row').trigger('click')
    await flushPromises()
    expect(hide).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain(error.message)
    expect(searchQuery.value).toBe('sample')
    openPath.mockResolvedValue({ success: true })
    await wrapper.find('.launcher-row').trigger('click')
    await flushPromises()
    expect(hide).toHaveBeenCalledOnce()
    expect(searchQuery.value).toBe('')
    wrapper.unmount()
  })

  it('等待文件打开时开始了新搜索，旧结果返回后不关闭或清空新输入', async () => {
    let complete
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { openPath: () => new Promise(resolve => { complete = resolve }), hide }
    const { wrapper } = await mountLauncher()
    await wrapper.find('.launcher-row').trigger('click')
    await wrapper.find('#launcherQuery').setValue('新搜索')
    complete({ success: true })
    await flushPromises()
    expect(searchQuery.value).toBe('新搜索')
    expect(hide).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('定位失败和接口缺失都显示错误而不隐藏', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = {
      hide,
      showItemInFolder: vi.fn().mockResolvedValue({ success: false, error: { message: '文件已移走' } })
    }
    const { wrapper } = await mountLauncher()
    const panel = await openPanel(wrapper)
    panel.vm.$emit('trigger', panel.props('actions').find(a => /资源管理器|访达/.test(a.props.title)))
    await flushPromises()
    expect(wrapper.text()).toContain('文件已移走')
    expect(hide).not.toHaveBeenCalled()
    await wrapper.find('.launcher-row').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('文件打开接口不可用')
    expect(hide).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})

describe('LauncherBar 外部插件打开', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    searchQuery.value = '插件搜索'
    items.value = [{ key: 'external-test-plugin', pluginId: 'external-test-plugin', name: '测试插件' }]
    openPlugin.mockReset()
  })
  afterEach(() => {
    delete window.__ztoolsLauncher
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('成功后清空并收起，等待期间阻止重复打开', async () => {
    let complete
    openPlugin.mockReturnValue(new Promise(resolve => { complete = resolve }))
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { hide }
    const { wrapper } = await mountLauncher()
    await wrapper.find('.launcher-row').trigger('click')
    await wrapper.find('.launcher-row').trigger('click')
    expect(openPlugin).toHaveBeenCalledTimes(1)
    expect(hide).not.toHaveBeenCalled()
    expect(searchQuery.value).toBe('插件搜索')
    complete({ success: true })
    await flushPromises()
    expect(searchQuery.value).toBe('')
    expect(hide).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each(['returned', 'thrown'])('打开失败保留搜索和窗口，显示失败原因：%s', async mode => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    if (mode === 'returned') openPlugin.mockResolvedValue({ success: false, error: '插件暂不可用' })
    else openPlugin.mockRejectedValue(new Error('插件暂不可用'))
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { hide }
    const { wrapper } = await mountLauncher()
    await wrapper.find('.launcher-row').trigger('click')
    await flushPromises()
    expect(searchQuery.value).toBe('插件搜索')
    expect(hide).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('插件暂不可用')
    wrapper.unmount()
  })

  it('旧插件打开完成时不关闭用户新开始的搜索', async () => {
    let complete
    openPlugin.mockReturnValue(new Promise(resolve => { complete = resolve }))
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { hide }
    const { wrapper } = await mountLauncher()
    await wrapper.find('.launcher-row').trigger('click')
    await wrapper.find('#launcherQuery').setValue('下一次搜索')
    complete({ success: true })
    await flushPromises()
    expect(searchQuery.value).toBe('下一次搜索')
    expect(hide).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('宿主识别为声明式插件时交给工作台窗口打开，不额外调用悬浮条 hide', async () => {
    searchQuery.value = 'bridge'
    openPlugin.mockImplementation(async () => {
      const result = await window.__ztoolsOpenLauncherDeclarative('bridge-probe')
      return { ...result, isDeclarative: true }
    })
    const hide = vi.fn().mockResolvedValue()
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { hide, expandToDashboard }
    const { wrapper } = await mountLauncher()
    await wrapper.find('.launcher-row').trigger('click')
    await flushPromises()
    expect(hide).not.toHaveBeenCalled()
    expect(expandToDashboard).toHaveBeenCalledWith('/declarative/bridge-probe?source=launcher')
    wrapper.unmount()
  })
})

describe('LauncherBar 文件操作返回值契约', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    searchQuery.value = 'sample'
    items.value = [{ key: 'file:sample', type: 'file', name: 'sample.txt', path: '/search/sample.txt' }]
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    delete window.__ztoolsLauncher
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it.each(['shell_open_path', 'shell_show_item_in_folder'])('兼容真实 SDK 的布尔结果并允许失败后重试：%s', async method => {
    const call = vi.fn().mockResolvedValue({ success: false })
    const hide = vi.fn().mockResolvedValue()
    vi.stubGlobal('ztools', { shell: new ShellAPI({ call }), window: { hide } })
    const { wrapper } = await mountLauncher()
    const trigger = async () => {
      if (method === 'shell_open_path') await wrapper.find('.launcher-row').trigger('click')
      else {
        const panel = await openPanel(wrapper)
        panel.vm.$emit('trigger', panel.props('actions').find(a => /资源管理器|访达/.test(a.props.title)))
      }
      await flushPromises()
    }
    await trigger()
    expect(call).toHaveBeenCalledWith(method, { fullPath: '/search/sample.txt' })
    expect(hide).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain(method === 'shell_open_path' ? '打开文件失败' : '定位文件失败')
    call.mockResolvedValue({ success: true })
    await trigger()
    expect(hide).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([undefined, null, {}, false])('不把空或畸形的宿主响应误报为成功：%j', async result => {
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { openPath: vi.fn().mockResolvedValue(result), hide }
    const { wrapper } = await mountLauncher()
    await wrapper.find('.launcher-row').trigger('click')
    await flushPromises()
    expect(hide).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('打开文件失败')
    wrapper.unmount()
  })
})


describe('LauncherBar 搜索结果语义与等待状态', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    items.value = []; searching.value = false; searchError.value = ''; searchQuery.value = ''
  })
  afterEach(() => {
    delete window.__ztoolsLauncher
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('等待文件搜索时按回车不会误跳插件市场', async () => {
    setActivePinia(createPinia())
    items.value = []; searching.value = true; searchQuery.value = '图片'
    const expandToDashboard = vi.fn()
    window.__ztoolsLauncher = { expandToDashboard }
    const { wrapper } = await mountLauncher()
    expect(wrapper.text()).toContain('正在搜索文件与应用')
    await wrapper.find('#launcherQuery').trigger('keydown', { key: 'Enter' })
    expect(expandToDashboard).not.toHaveBeenCalled()
    wrapper.unmount(); searching.value = false; delete window.__ztoolsLauncher
  })

  it('无结果时只有市场搜索响应回车，空动作面板不会打开', async () => {
    searchQuery.value = 'nomatch'
    window.__ztoolsLauncher = { expandToDashboard: vi.fn().mockResolvedValue({ success: true }) }
    const { wrapper } = await mountLauncher()
    try {
      const footer = wrapper.get('.launcher-foot')
      expect(footer.text()).not.toContain('打开')
      expect(footer.text()).not.toContain('动作')
      expect(wrapper.get('.launcher-primary-btn').text()).toContain('在插件市场搜索')
      const input = wrapper.get('#launcherQuery')
      await input.trigger('keydown', { key: 'k', ctrlKey: true })
      expect(wrapper.vm.actionPanelVisible).toBe(false)
      await input.trigger('keydown', { key: 'Enter' })
      expect(window.__ztoolsLauncher.expandToDashboard).toHaveBeenCalledWith('/list?q=nomatch')
    } finally {
      wrapper.unmount()
    }
  })

  it('应用显示本地名称和真实图标，动作不再称为打开文件夹', async () => {
    setActivePinia(createPinia())
    searchQuery.value = '备忘录'
    items.value = [{ key: 'file:/System/Applications/Notes.app', type: 'file', name: '备忘录',
      path: '/System/Applications/Notes.app', isDir: true, isApplication: true, badge: '应用',
      description: '/System/Applications', icon: 'data:image/png;base64,aWNvbg==' }]
    const { wrapper } = await mountLauncher()
    expect(wrapper.find('.launcher-row-title').text()).toBe('备忘录')
    expect(wrapper.find('.launcher-row-desc').attributes('title')).toBe('/System/Applications/Notes.app')
    expect(wrapper.find('.launcher-row img').attributes('src')).toBe('data:image/png;base64,aWNvbg==')
    const panel = await openPanel(wrapper)
    expect(pick(panel, '打开应用')).toBeTruthy()
    expect(pick(panel, '打开文件夹')).toBeUndefined()
    wrapper.unmount()
  })

  it('搜索失败时不展示无效的市场快捷键，回车也不会跳转', async () => {
    searchError.value = '文件搜索暂不可用，请重试'; searchQuery.value = '备忘录'
    const expandToDashboard = vi.fn()
    window.__ztoolsLauncher = { expandToDashboard }
    const { wrapper } = await mountLauncher()
    expect(wrapper.text()).toContain(searchError.value)
    expect(wrapper.find('.launcher-primary-btn').exists()).toBe(false)
    await wrapper.find('#launcherQuery').trigger('keydown', { key: 'Enter' })
    expect(expandToDashboard).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([
    ['复制文件名', 'Notes.app', '文件名'],
    ['复制文件绝对路径', '/System/Applications/Notes.app', '文件路径']
  ])('%s 使用真实文件信息并反馈复制失败和重试结果', async (action, value, label) => {
    const writeText = vi.fn().mockRejectedValue(new Error('clipboard unavailable'))
    vi.stubGlobal('ztools', { clipboard: { writeText } })
    searchQuery.value = '备忘录'
    items.value = [{ key: 'file:notes', type: 'file', name: '备忘录', fileName: 'Notes.app',
      path: '/System/Applications/Notes.app', isApplication: true }]
    const { wrapper } = await mountLauncher()
    const trigger = async () => {
      const panel = await openPanel(wrapper)
      panel.vm.$emit('trigger', pick(panel, action))
      await flushPromises()
    }
    await trigger()
    expect(writeText).toHaveBeenCalledWith(value)
    expect(wrapper.text()).toContain(`复制${label}失败`)
    writeText.mockResolvedValue(undefined)
    await trigger()
    expect(wrapper.text()).toContain(`已复制${label}`)
    wrapper.unmount()
  })
})

describe('LauncherBar 拼音确认与快捷键隔离', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    openPlugin.mockClear()
    searching.value = false; searchError.value = ''; searchQuery.value = '备忘录'
  })
  afterEach(() => {
    delete window.__ztoolsLauncher
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it.each(['file', 'application', 'plugin'])('输入法确认不打开 %s，结束输入后的独立 Enter 才打开', async kind => {
    const path = kind === 'application' ? '/System/Applications/Notes.app' : '/search/备忘录.txt'
    items.value = kind === 'plugin'
      ? [{ key: 'ime-test-plugin', pluginId: 'ime-test-plugin', name: '输入法测试插件' }]
      : [{ key: `file:${path}`, type: 'file', name: '备忘录', path, isApplication: kind === 'application' }]
    const openPath = vi.fn().mockResolvedValue({ success: true })
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { openPath, hide }
    const { wrapper } = await mountLauncher()
    try {
      const input = wrapper.find('#launcherQuery')
      await input.trigger('compositionstart')
      input.element.value = 'bei wang lu'
      await input.trigger('input', { isComposing: true })
      for (const key of ['ArrowDown', 'Escape', 'Enter']) {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: false })
        input.element.dispatchEvent(event)
        await flushPromises()
        expect(event.defaultPrevented).toBe(false)
        expect(wrapper.find('#launcherQuery').exists()).toBe(true)
        expect(searchQuery.value).toBe('备忘录')
      }
      expect(openPath).not.toHaveBeenCalled()
      expect(openPlugin).not.toHaveBeenCalled()
      expect(hide).not.toHaveBeenCalled()
      input.element.value = '备忘录'
      await input.trigger('compositionend')
      // 部分输入法在 compositionend 后仍用 229 标记本次确认按键。
      await input.trigger('keydown', { key: 'Enter', keyCode: 229 })
      expect(openPath).not.toHaveBeenCalled()
      expect(wrapper.find('#launcherQuery').exists()).toBe(true)
      await input.trigger('keyup', { key: 'Enter', keyCode: 13 })
      await input.trigger('keydown', { key: 'Enter', keyCode: 13 })
      await flushPromises()
      if (kind === 'plugin') {
        expect(openPlugin).toHaveBeenCalledExactlyOnceWith('ime-test-plugin')
      } else {
        expect(openPath).toHaveBeenCalledExactlyOnceWith(path)
        expect(hide).toHaveBeenCalledOnce()
      }
    } finally {
      wrapper.unmount()
    }
  })
})

function seedPinnedItems(list, hiddenSpecs = []) {
  pinned.value = list.map((item) => ({ ...item, pinKey: resolveMockPinKey(item), pinned: true }))
  const entries = pinned.value.map((item) => ({
    pinKey: item.pinKey,
    entry: { kind: item.type || 'plugin' },
    available: item.available !== false
  }))
  for (const { index, pinKey } of hiddenSpecs) {
    entries.splice(index, 0, { pinKey, entry: { kind: 'plugin', pluginId: pinKey.replace('plugin:', '') }, available: true })
  }
  pinnedEntriesRef.value = entries
}

describe('LauncherBar 首屏三栏快捷启动、8列网格、动态窗高、栏内排序与快捷键闭环', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    openPlugin.mockClear()
    toggleItemPinMock.mockClear()
    setItemPinnedMock.mockClear().mockImplementation(async (_item, next) => ({ success: true, pinned: next }))
    reorderPinnedMock.mockClear().mockResolvedValue({ success: true })
    reorderPinnedInSubsetMock.mockClear()
    searching.value = false
    searchError.value = ''
    searchQuery.value = ''
    commandCandidatesRef.value = []
    seedPinnedItems([
      { key: 'system-tool:taskmgr', id: 'taskmgr', type: 'system-tool', panelItemType: 'system_tool', name: '任务管理器', pinned: true }
    ])
    items.value = [
      { key: 'plugin_1', pluginId: 'plugin_1', type: 'plugin', name: 'JSON 工具', pinned: false },
      { key: 'sys_1', id: 'sys_1', type: 'system-tool', panelItemType: 'system_tool', name: '系统计算器' }
    ]
  })

  afterEach(() => {
    vi.useRealTimers()
    delete window.__ztoolsLauncher
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('空查询时纯净独占三栏快捷启动面板（无旧底部列表）、8列网格、动态窗高与搜索态480px恢复，移除 Alt+1~9', async () => {
    const openPanelItem = vi.fn().mockResolvedValue({ success: true })
    const resizeHeight = vi.fn().mockResolvedValue({ success: true })
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { openPanelItem, resizeHeight, hide }

    seedPinnedItems([
      ...Array.from({ length: 8 }, (_, i) => ({
        key: `system-tool:tool_${i + 1}`,
        id: `tool_${i + 1}`,
        type: 'system-tool',
        panelItemType: 'system_tool',
        name: `工具 ${i + 1}`,
        pinned: true
      })),
      { key: 'plugin:json', pluginId: 'json', type: 'plugin', mode: 'view', name: 'JSON 工具', pinned: true }
    ])

    const { wrapper } = await mountLauncher()
    try {
      // 空输入态：仅渲染三栏，彻底移除旧 .launcher-list 与 .launcher-row
      expect(wrapper.find('.launcher-ql-root').exists()).toBe(true)
      expect(wrapper.find('.launcher-list').exists()).toBe(false)
      expect(wrapper.findAll('.launcher-row')).toHaveLength(0)
      expect(wrapper.findAll('.launcher-ql-section')).toHaveLength(3)

      // 栏 1 满 8 项：1 行、无行尾 +、栏头显示 + 新增
      const customGrid = wrapper.find('[data-testid="ql-grid-custom"]')
      expect(customGrid.classes()).not.toContain('is-two-rows')
      expect(wrapper.find('[data-testid="ql-inline-add-custom"]').exists()).toBe(false)
      expect(wrapper.find('[data-testid="ql-header-add-custom"]').exists()).toBe(true)

      // 栏 2 有 1 项：1 行、行尾有 + 添加
      expect(wrapper.find('[data-testid="ql-inline-add-plugins"]').exists()).toBe(true)
      // 栏 3 为空：空态引导不塌陷
      expect(wrapper.find('[data-testid="ql-empty-actions"]').exists()).toBe(true)

      // 3 栏全 1 行 → 动态窗高上报 409
      expect(resizeHeight).toHaveBeenLastCalledWith(409)

      // 按 Alt+1~9 均无响应且不阻止默认行为
      for (const digit of ['1', '2', '3', '4', '5', '6', '7', '8', '9']) {
        const evt = new KeyboardEvent('keydown', { key: digit, altKey: true, bubbles: true, cancelable: true })
        wrapper.element.dispatchEvent(evt)
        await flushPromises()
        expect(evt.defaultPrevented).toBe(false)
      }
      expect(openPanelItem).not.toHaveBeenCalled()

      // 栏 1 扩至 17 项：切 2 行 + 可滚动 + 窗高升至 473
      seedPinnedItems(Array.from({ length: 17 }, (_, i) => ({
        key: `system-tool:tool_${i + 1}`,
        id: `tool_${i + 1}`,
        type: 'system-tool',
        panelItemType: 'system_tool',
        name: `工具 ${i + 1}`,
        pinned: true
      })))
      await flushPromises()
      expect(wrapper.find('[data-testid="ql-grid-custom"]').classes()).toContain('is-two-rows')
      expect(wrapper.find('[data-testid="ql-grid-custom"]').classes()).toContain('is-scrollable')
      expect(resizeHeight).toHaveBeenLastCalledWith(473)

      // 点击磁贴正常触发
      await wrapper.findAll('.launcher-ql-tile')[0].trigger('click')
      await flushPromises()
      expect(openPanelItem).toHaveBeenCalledWith('tool_1', 'system_tool', '')

      // 键入搜索词：瞬切回单列 SearchResultRow 列表且上报恢复标准窗高 480
      searchQuery.value = '系统'
      await flushPromises()
      expect(wrapper.find('.launcher-ql-root').exists()).toBe(false)
      expect(wrapper.find('.launcher-list').exists()).toBe(true)
      expect(wrapper.findAll('.launcher-row')).toHaveLength(2)
      expect(resizeHeight).toHaveBeenLastCalledWith(480)
    } finally {
      wrapper.unmount()
    }
  })

  it('已移除顶栏「+ 添加软件」按钮与动作面板添加软件项；支持 5 类条目（含绿色 .exe 与开始菜单应用）按 Ctrl+P 及 Ctrl+K 固定；inline-* 不可固定', async () => {
    const openPath = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { openPath, hide: vi.fn().mockResolvedValue() }
    searchQuery.value = 'json'
    const { wrapper } = await mountLauncher()
    try {
      // 1. 顶栏不存在「+ 添加软件」按钮，Ctrl+K 动作面板不存在「添加本地软件到悬浮条」
      expect(wrapper.find('button[aria-label="添加本地软件"]').exists()).toBe(false)
      expect(wrapper.find('.launcher-head').text()).not.toContain('添加软件')
      const pluginPanel = await openPanel(wrapper)
      expect(pick(pluginPanel, '添加本地软件到悬浮条')).toBeUndefined()
      wrapper.vm.$.setupState.actionPanelVisible = false
      await flushPromises()

      // 2. 插件固定
      await wrapper.trigger('keydown', { key: 'p', ctrlKey: true })
      await flushPromises()
      expect(setItemPinnedMock).toHaveBeenCalledWith(expect.objectContaining({ pluginId: 'plugin_1' }), true)
      expect(wrapper.text()).toContain('已固定「JSON 工具」到悬浮条首屏')

      // 3. 全 5 类条目（含绿色 .exe 普通文件与开始菜单应用）固定后在 SearchResultRow 展示「已固定」且动作面板提供固定操作
      items.value = [
        { key: 'p1', pluginId: 'p1', type: 'plugin', name: '插件A', pinned: true },
        { key: 'p1:f1', pluginId: 'p1', featureCode: 'f1', type: 'plugin-feature', name: '子命令B', pinned: true },
        { key: 'system-settings', name: '系统设置', pinned: true },
        { key: 'system-tool:taskmgr', id: 'taskmgr', type: 'system-tool', name: '任务管理器', pinned: true },
        { key: 'file:D:\\Tools\\geek.exe', type: 'file', name: 'geek.exe', path: 'D:\\Tools\\geek.exe', isDir: false, isApplication: false, pinned: true },
        { key: 'file:C:\\Apps\\App.lnk', type: 'file', name: '开始菜单应用', path: 'C:\\Apps\\App.lnk', isDir: false, isApplication: true, pinned: true }
      ]
      await flushPromises()
      expect(wrapper.findAll('.launcher-row-pin')).toHaveLength(6)
      expect(wrapper.findAll('.launcher-row-pin').every((el) => el.text() === '已固定')).toBe(true)

      // 切换到绿色 .exe 行（下标 4）：验证动作面板显示「打开文件」与「从悬浮条首屏取消固定」，点击行可直接打开
      wrapper.vm.$.setupState.activeIndex = 4
      await flushPromises()
      const portablePanel = await openPanel(wrapper)
      expect(pick(portablePanel, '打开文件')).toBeTruthy()
      expect(pick(portablePanel, '从悬浮条首屏取消固定')).toBeTruthy()
      expect(pick(portablePanel, '添加本地软件到悬浮条')).toBeUndefined()
      wrapper.vm.$.setupState.actionPanelVisible = false
      await flushPromises()
      await wrapper.findAll('.launcher-row')[4].trigger('click')
      await flushPromises()
      expect(openPath).toHaveBeenCalledWith('D:\\Tools\\geek.exe')

      // 切换到开始菜单应用行（下标 5）：打开成功后搜索词已清空，重新进入搜索态继续验证
      searchQuery.value = 'app'
      await flushPromises()
      wrapper.vm.$.setupState.activeIndex = 5
      await flushPromises()
      const appPanel = await openPanel(wrapper)
      expect(pick(appPanel, '打开应用')).toBeTruthy()
      expect(pick(appPanel, '从悬浮条首屏取消固定')).toBeTruthy()
      wrapper.vm.$.setupState.actionPanelVisible = false
      await flushPromises()

      // 4. inline-calculator / inline-color 不可固定
      setItemPinnedMock.mockClear()
      items.value = [
        { key: 'inline-calc:math:1+1', type: 'inline-calculator', ephemeral: true, name: '1+1 = 2', answer: '2' }
      ]
      await flushPromises()
      expect(wrapper.findAll('.launcher-foot-hint').some((el) => el.text().includes('固定'))).toBe(false)
      await wrapper.trigger('keydown', { key: 'p', ctrlKey: true })
      expect(setItemPinnedMock).not.toHaveBeenCalled()
      const calcPanel = await openPanel(wrapper)
      expect(pick(calcPanel, '固定到悬浮条首屏')).toBeUndefined()
    } finally {
      wrapper.unmount()
    }
  })

  it('空输入态按 ↓ 进入三栏首个非空项并支持跨栏漫游、跳过空栏与顶行按 ↑ 回框，完整验证 Esc 5 级分层退回栈', async () => {
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { hide }
    commandCandidatesRef.value = [
      { key: 'plugin:calc', pluginId: 'calc', type: 'plugin', mode: 'view', name: '计算器', pinned: false }
    ]
    // 栏 1 有 2 项、栏 2 为空、栏 3 有 1 项（验证跳过空栏）
    seedPinnedItems([
      { key: 'file:/a.exe', path: '/a.exe', type: 'file', name: 'A', pinned: true },
      { key: 'file:/b.exe', path: '/b.exe', type: 'file', name: 'B', pinned: true },
      { key: 'ocr:shot', pluginId: 'ocr', featureCode: 'shot', type: 'plugin-feature', mode: 'no-view', name: '极速截图', pinned: true }
    ])

    const { wrapper } = await mountLauncher()
    try {
      const input = wrapper.find('#launcherQuery')
      // 搜索框按 ↓ 进入栏 1 第 1 项（navIndex = 0）
      await input.trigger('keydown', { key: 'ArrowDown' })
      await flushPromises()
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(0)

      // 按 → 移至栏 1 第 2 项（navIndex = 1）
      await wrapper.trigger('keydown', { key: 'ArrowRight' })
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(1)

      // 按 ↓ 自动跳过空的栏 2，直达栏 3 第 1 项（navIndex = 2）
      await wrapper.trigger('keydown', { key: 'ArrowDown' })
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(2)

      // 再按 ↑ 回到栏 1，顶行按 ↑ 交还搜索框
      await wrapper.trigger('keydown', { key: 'ArrowUp' })
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBeLessThan(2)
      await wrapper.trigger('keydown', { key: 'ArrowUp' })
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(-1)

      // Esc 5 级分层栈验证：
      // Level 2：打开栏 2 快速选择浮层，按 Esc 关闭浮层但不隐藏
      await wrapper.find('[data-testid="ql-empty-add-plugins"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-testid="ql-picker-overlay"]').exists()).toBe(true)
      await wrapper.trigger('keydown', { key: 'Escape' })
      await flushPromises()
      expect(wrapper.find('[data-testid="ql-picker-overlay"]').exists()).toBe(false)
      expect(hide).not.toHaveBeenCalled()

      // Level 3：焦点在三栏磁贴，按 Esc 回到搜索框
      await input.trigger('keydown', { key: 'ArrowDown' })
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(0)
      await wrapper.trigger('keydown', { key: 'Escape' })
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(-1)
      expect(hide).not.toHaveBeenCalled()

      // Level 4：搜索框存在输入，按 Esc 清空输入恢复三栏
      searchQuery.value = 'abc'
      await flushPromises()
      await wrapper.trigger('keydown', { key: 'Escape' })
      expect(searchQuery.value).toBe('')
      expect(hide).not.toHaveBeenCalled()

      // Level 5：空搜索框且聚焦，按 Esc 隐藏悬浮条
      await wrapper.trigger('keydown', { key: 'Escape' })
      expect(hide).toHaveBeenCalledOnce()
    } finally {
      wrapper.unmount()
    }
  })

  it('Ctrl+Shift+←/→ 严格限定在当前所属分栏内排序（栏首/栏尾止步不跨栏）、150ms 防抖与失败回滚；栏 1 动作面板提供「设置快捷键」直达设置页', async () => {
    vi.useFakeTimers()
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard, hide: vi.fn().mockResolvedValue() }

    // 栏 1 有 2 项，栏 2 有 2 项，且底层下标 1 插入隐藏项
    seedPinnedItems(
      [
        { key: 'system-tool:app_1', id: 'app_1', type: 'system-tool', panelItemType: 'system_tool', name: '工具 1', pinned: true },
        { key: 'system-tool:app_2', id: 'app_2', type: 'system-tool', panelItemType: 'system_tool', name: '工具 2', pinned: true },
        { key: 'plugin:p1', pluginId: 'p1', type: 'plugin', mode: 'view', name: '插件 1', pinned: true },
        { key: 'plugin:p2', pluginId: 'p2', type: 'plugin', mode: 'view', name: '插件 2', pinned: true }
      ],
      [{ index: 1, pinKey: 'plugin:hidden_x' }]
    )

    const { wrapper } = await mountLauncher()
    try {
      // 1. 搜索框内不拦截 Ctrl+Shift+ArrowLeft
      const inputEvt = new KeyboardEvent('keydown', { key: 'ArrowLeft', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true })
      wrapper.find('#launcherQuery').element.dispatchEvent(inputEvt)
      expect(inputEvt.defaultPrevented).toBe(false)

      // 2. 进入栏 1 第 1 项（navIndex = 0）：栏首左移原地止步
      await wrapper.find('#launcherQuery').trigger('keydown', { key: 'ArrowDown' })
      await flushPromises()
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(0)
      await wrapper.trigger('keydown', { key: 'ArrowLeft', ctrlKey: true, shiftKey: true })
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(0)

      // 栏 1 项右移到栏 1 末尾（navIndex = 1），再次右移止步不跨入栏 2（navIndex = 2）！
      await wrapper.trigger('keydown', { key: 'ArrowRight', ctrlKey: true, shiftKey: true })
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(1)
      await wrapper.trigger('keydown', { key: 'ArrowRight', ctrlKey: true, shiftKey: true })
      expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(1)

      // 150ms 防抖期满后经 reorderPinnedInSubset 提交，隐藏项保持在下标 1 不动
      expect(reorderPinnedMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(160)
      await flushPromises()
      expect(reorderPinnedInSubsetMock).toHaveBeenCalledTimes(1)
      expect(reorderPinnedMock).toHaveBeenCalledTimes(1)
      const submittedOrder = reorderPinnedMock.mock.calls[0][0]
      expect(submittedOrder[1]).toBe('plugin:hidden_x')

      // 3. 栏 1 磁贴动作面板包含「设置快捷键」，点击直达设置页快捷键 Tab 深链
      const panel = await openPanel(wrapper)
      expect(pick(panel, '前移')).toBeTruthy()
      expect(pick(panel, '后移')).toBeUndefined()
      const setHotkeyAction = pick(panel, '设置快捷键')
      expect(setHotkeyAction).toBeTruthy()
      panel.vm.$emit('trigger', setHotkeyAction)
      await flushPromises()
      expect(expandToDashboard).toHaveBeenCalledWith(
        '/advanced-settings?tab=shortcuts&openCustomQuickLaunchHotkey=true&pinKey=system-tool:app_1'
      )

      // 4. 提交失败时回滚原序并提示错误
      reorderPinnedMock.mockResolvedValueOnce({ success: false, error: '保存排序失败' })
      await wrapper.trigger('keydown', { key: 'ArrowLeft', ctrlKey: true, shiftKey: true })
      await vi.advanceTimersByTimeAsync(160)
      await flushPromises()
      expect(wrapper.text()).toContain('保存排序失败')
    } finally {
      wrapper.unmount()
    }
  })

  it('失效磁贴灰显并标「已失效」，支持 Ctrl+P/× 取消固定；点击/Enter 提示失效原因且不隐藏', async () => {
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { hide }
    seedPinnedItems([
      {
        key: 'file:C:\\gone.txt',
        pinKey: 'file:c:\\gone.txt',
        type: 'file',
        name: 'gone.txt',
        path: 'C:\\gone.txt',
        available: false,
        unavailableReason: '文件「gone.txt」不存在或已移动',
        isPinnedTile: true
      }
    ])

    const { wrapper } = await mountLauncher()
    try {
      const tile = wrapper.find('.launcher-ql-tile')
      expect(tile.classes()).toContain('is-unavailable')
      expect(tile.text()).toContain('已失效')

      await tile.trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('文件「gone.txt」不存在或已移动')
      expect(hide).not.toHaveBeenCalled()

      // 聚焦后按 Enter 也只提示失效原因，按 Ctrl+P 可取消固定
      await wrapper.find('#launcherQuery').trigger('keydown', { key: 'ArrowDown' })
      await wrapper.trigger('keydown', { key: 'Enter' })
      await flushPromises()
      expect(wrapper.text()).toContain('文件「gone.txt」不存在或已移动')
      expect(hide).not.toHaveBeenCalled()

      await wrapper.trigger('keydown', { key: 'p', ctrlKey: true })
      await flushPromises()
      expect(setItemPinnedMock).toHaveBeenCalledWith(expect.objectContaining({ pinKey: 'file:c:\\gone.txt' }), false)
    } finally {
      wrapper.unmount()
    }
  })

  it('已固定 file 磁贴打开与定位走 openPanelItem(pinKey, pinned, "", action)，不再走 openPath', async () => {
    const openPanelItem = vi.fn().mockResolvedValue({ success: true })
    const openPath = vi.fn().mockResolvedValue({ success: true })
    const showItemInFolder = vi.fn().mockResolvedValue({ success: true })
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { openPanelItem, openPath, showItemInFolder, hide }

    seedPinnedItems([
      {
        key: 'file:C:\\Docs\\manual.pdf',
        pinKey: 'file:c:\\docs\\manual.pdf',
        type: 'file',
        name: 'manual.pdf',
        path: 'C:\\Docs\\manual.pdf',
        isPinnedTile: true,
        available: true
      }
    ])
    const { wrapper } = await mountLauncher()
    try {
      // 点击打开走 openPanelItem('file:c:\\docs\\manual.pdf', 'pinned', '', 'open')
      await wrapper.find('.launcher-ql-tile').trigger('click')
      await flushPromises()
      expect(openPanelItem).toHaveBeenCalledWith('file:c:\\docs\\manual.pdf', 'pinned', '', 'open')
      expect(openPath).not.toHaveBeenCalled()
      expect(hide).toHaveBeenCalledOnce()

      // Ctrl+Enter 定位走 openPanelItem(..., 'reveal')
      openPanelItem.mockClear()
      hide.mockClear()
      await wrapper.find('#launcherQuery').trigger('keydown', { key: 'ArrowDown' })
      await wrapper.trigger('keydown', { key: 'Enter', ctrlKey: true })
      await flushPromises()
      expect(openPanelItem).toHaveBeenCalledWith('file:c:\\docs\\manual.pdf', 'pinned', '', 'reveal')
      expect(showItemInFolder).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

  it('修改常用快捷键 ACTION_PANEL 后悬浮条底栏提示与热键响应实时同步，清空后隐藏且不触发', async () => {
    const { SHELL_SHORTCUTS, _resetShellShortcutsForTesting } = await import('@/utils/shellShortcuts')
    _resetShellShortcutsForTesting()
    const { wrapper } = await mountLauncher()
    try {
      await wrapper.find('#launcherQuery').trigger('keydown', { key: 'ArrowDown' })
      await flushPromises()

      // 修改动作面板快捷键为 Ctrl+J
      SHELL_SHORTCUTS.ACTION_PANEL = 'Ctrl+J'
      await flushPromises()
      expect(wrapper.find('.launcher-foot').text()).toContain('J')

      // 旧键 Ctrl+K 不再打开动作面板，新键 Ctrl+J 正常打开
      await wrapper.trigger('keydown', { key: 'k', code: 'KeyK', ctrlKey: true })
      await flushPromises()
      expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(false)

      await wrapper.trigger('keydown', { key: 'j', code: 'KeyJ', ctrlKey: true })
      await flushPromises()
      expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(true)

      // 清空动作面板快捷键后不再响应
      wrapper.vm.$.setupState.actionPanelVisible = false
      SHELL_SHORTCUTS.ACTION_PANEL = ''
      await flushPromises()
      await wrapper.trigger('keydown', { key: 'j', code: 'KeyJ', ctrlKey: true })
      await flushPromises()
      expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(false)
    } finally {
      _resetShellShortcutsForTesting()
      wrapper.unmount()
    }
  })

  it('冷启动占位的程序先等程序列表返回拿到授权再打开；程序已卸载时提示且不打开', async () => {
    searchQuery.value = '微信'
    const pendingApp = { key: 'file:/Applications/WeChat.app', type: 'file', name: '微信', path: '/Applications/WeChat.app', isApplication: true, pendingGrant: true }
    items.value = [pendingApp]
    const openPath = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { openPath, hide: vi.fn().mockResolvedValue() }
    let release
    prepareItemForLaunchMock.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const { wrapper } = await mountLauncher()
    try {
      await wrapper.find('.launcher-row').trigger('click')
      await flushPromises()
      expect(prepareItemForLaunchMock).toHaveBeenCalledWith(pendingApp)
      expect(openPath).not.toHaveBeenCalled()
      release({ ...pendingApp, pendingGrant: false })
      await flushPromises()
      expect(openPath).toHaveBeenCalledExactlyOnceWith('/Applications/WeChat.app')

      openPath.mockClear()
      searchQuery.value = '微信'
      await flushPromises()
      prepareItemForLaunchMock.mockResolvedValueOnce(null)
      await wrapper.find('.launcher-row').trigger('click')
      await flushPromises()
      expect(openPath).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('程序列表读取失败或该程序已卸载')
    } finally {
      wrapper.unmount()
    }
  })

  it('悬浮条按下 Ctrl+,（含全角逗号、Cmd+, 与 IME 229/Comma）唤醒主窗口跳转设置页并收起动作面板，组字中不触发', async () => {
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard, hide: vi.fn().mockResolvedValue() }
    const { wrapper, router } = await mountLauncher()
    try {
      await openPanel(wrapper)
      expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(true)

      await wrapper.trigger('keydown', { key: ',', code: 'Comma', ctrlKey: true })
      await flushPromises()
      expect(expandToDashboard).toHaveBeenCalledWith('/advanced-settings')
      expect(router.currentRoute.value.path).toBe('/launcher')
      expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(false)

      expandToDashboard.mockClear()
      await wrapper.trigger('keydown', { key: '，', code: 'Comma', ctrlKey: true })
      await flushPromises()
      expect(expandToDashboard).toHaveBeenCalledWith('/advanced-settings')

      expandToDashboard.mockClear()
      globalThis.__ZTOOLS_PLATFORM_OVERRIDE__ = 'darwin'
      try {
        await wrapper.trigger('keydown', { key: ',', code: 'Comma', metaKey: true })
        await flushPromises()
      } finally {
        delete globalThis.__ZTOOLS_PLATFORM_OVERRIDE__
      }
      expect(expandToDashboard).toHaveBeenCalledWith('/advanced-settings')

      expandToDashboard.mockClear()
      const imeEvt = new KeyboardEvent('keydown', {
        key: 'Process',
        code: 'Comma',
        ctrlKey: true,
        isComposing: false,
        bubbles: true,
        cancelable: true
      })
      Object.defineProperty(imeEvt, 'keyCode', { value: 229 })
      window.dispatchEvent(imeEvt)
      await flushPromises()
      expect(expandToDashboard).toHaveBeenCalledWith('/advanced-settings')

      // 正在组字时不触发跳转
      expandToDashboard.mockClear()
      const composingEvt = new KeyboardEvent('keydown', {
        key: 'Process',
        code: 'Comma',
        ctrlKey: true,
        isComposing: true,
        bubbles: true,
        cancelable: true
      })
      Object.defineProperty(composingEvt, 'keyCode', { value: 229 })
      window.dispatchEvent(composingEvt)
      await flushPromises()
      expect(expandToDashboard).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

  it('无原生悬浮条桥接（单窗口降级）及 IPC 抛错时按 Ctrl+, 安全处理不崩溃', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { wrapper, router } = await mountLauncher()
    try {
      await wrapper.trigger('keydown', { key: ',', code: 'Comma', ctrlKey: true })
      await flushPromises()
      expect(switchWindowMode).toHaveBeenCalledWith('dashboard')
      expect(router.currentRoute.value.path).toBe('/advanced-settings')

      window.__ztoolsLauncher = {
        expandToDashboard: vi.fn().mockRejectedValueOnce(new Error('主窗口未响应'))
      }
      await wrapper.trigger('keydown', { key: ',', code: 'Comma', ctrlKey: true })
      await flushPromises()
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      wrapper.unmount()
    }
  })

  it('已移除未实现的“/ 快捷方式”占位文案；点击「工作台」按钮展开工作台（不再绑定 Ctrl+U）；聚焦可用文件时底栏展示定位提示', async () => {
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard, hide: vi.fn().mockResolvedValue() }
    searchQuery.value = 'report'
    items.value = [
      { key: 'file:/docs/report.pdf', type: 'file', name: 'report.pdf', path: '/docs/report.pdf' }
    ]
    const { wrapper } = await mountLauncher()
    try {
      expect(wrapper.find('#launcherQuery').attributes('placeholder')).not.toContain('快捷方式')
      expect(wrapper.find('.launcher-foot').text()).toContain('定位')

      // 「工作台」按钮干净展示文字、不含快捷键提示，按 Ctrl+U 不再误触发切换
      const workbenchBtn = wrapper.find('.launcher-workbench-btn')
      expect(workbenchBtn.text()).toBe('工作台')
      expect(workbenchBtn.findAll('kbd')).toHaveLength(0)
      expect(workbenchBtn.attributes('title')).not.toContain('Ctrl+U')

      await wrapper.trigger('keydown', { key: 'u', ctrlKey: true })
      await flushPromises()
      expect(expandToDashboard).not.toHaveBeenCalled()

      // 点击「工作台」按钮展开完整工作台
      await workbenchBtn.trigger('click')
      await flushPromises()
      expect(expandToDashboard).toHaveBeenCalledWith()

      // 切换为非文件项时底栏不再显示「定位」
      items.value = [{ key: 'calc', type: 'inline-calculator', name: '2', expression: '1+1', answer: '2' }]
      await flushPromises()
      expect(wrapper.find('.launcher-foot').text()).not.toContain('定位')
    } finally {
      wrapper.unmount()
    }
  })

  it('非编辑态与动作面板打开态均能真实触发计算器与文件快捷键，搜索框有选区时不抢占 Ctrl+C', async () => {
    const writeText = vi.fn().mockResolvedValue()
    vi.stubGlobal('ztools', { clipboard: { writeText } })
    const showItemInFolder = vi.fn().mockResolvedValue({ success: true })
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { showItemInFolder, expandToDashboard, hide: vi.fn().mockResolvedValue() }

    searchQuery.value = '1+2'
    items.value = [
      { key: 'calc', type: 'inline-calculator', name: '3', expression: '1+2', answer: '3' }
    ]
    const { wrapper } = await mountLauncher()
    try {
      // 1. 计算器：非编辑态 Ctrl+Shift+C 复制完整等式；Ctrl+O 复用工作台窗口打开计算器声明式视图
      await wrapper.trigger('keydown', { key: 'c', ctrlKey: true, shiftKey: true })
      await flushPromises()
      expect(writeText).toHaveBeenCalledWith('1+2 = 3')

      await wrapper.trigger('keydown', { key: 'o', ctrlKey: true })
      await flushPromises()
      expect(expandToDashboard).toHaveBeenCalledWith('/declarative/calculator?source=launcher')

      // 2. 文件：无选区按 Ctrl+C 复制文件名；有选区按 Ctrl+C 保留给原生复制不触发；Ctrl+Shift+C 复制路径
      writeText.mockClear()
      searchQuery.value = 'demo'
      items.value = [
        { key: 'file:/docs/demo.txt', type: 'file', name: 'demo.txt', fileName: 'demo.txt', path: '/docs/demo.txt' }
      ]
      await flushPromises()
      const input = wrapper.find('#launcherQuery').element
      input.focus()
      input.value = 'demo'
      input.setSelectionRange(0, 4)
      const copyWithSel = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })
      input.dispatchEvent(copyWithSel)
      await flushPromises()
      expect(copyWithSel.defaultPrevented).toBe(false)
      expect(writeText).not.toHaveBeenCalled()

      input.setSelectionRange(4, 4)
      const copyNoSel = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })
      input.dispatchEvent(copyNoSel)
      await flushPromises()
      expect(copyNoSel.defaultPrevented).toBe(true)
      expect(writeText).toHaveBeenCalledWith('demo.txt')

      // 3. 打开动作面板后按 Ctrl+Shift+C 直接复制文件路径并自动关闭面板
      writeText.mockClear()
      const panel = await openPanel(wrapper)
      expect(panel.exists()).toBe(true)
      await panel.find('.action-panel').trigger('keydown', { key: 'c', ctrlKey: true, shiftKey: true })
      await flushPromises()
      expect(writeText).toHaveBeenCalledWith('/docs/demo.txt')
      expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      wrapper.unmount()
    }
  })

  it('聚焦声明式插件条目时，列表态与动作面板内按 Ctrl+Shift+P 均可直接弹出独立常驻窗口', async () => {
    const nativeWinOpen = vi.fn().mockResolvedValue({ success: true })
    vi.stubGlobal('ztools', { win: { open: nativeWinOpen } })
    window.__ztoolsLauncher = { hide: vi.fn().mockResolvedValue() }

    searchQuery.value = '计算器'
    items.value = [
      { key: 'plugin:calculator', type: 'plugin', pluginId: 'calculator', name: '计算器', isDeclarative: true }
    ]
    const { wrapper } = await mountLauncher()
    try {
      const panel = await openPanel(wrapper)
      const popoutAction = pick(panel, '在独立常驻窗口中打开')
      expect(popoutAction).toBeTruthy()
      const popoutItemEl = panel.findAll('.action-panel-item').find((n) => n.text().includes('在独立常驻窗口中打开'))
      expect(popoutItemEl.findAll('kbd').map((k) => k.text())).toContain('P')

      await panel.find('.action-panel').trigger('keydown', { key: 'p', ctrlKey: true, shiftKey: true })
      await flushPromises()
      expect(nativeWinOpen).toHaveBeenCalledWith('ztools://web/index.html#/popout/calculator')
      expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(false)

      // 列表态直接按 Ctrl+Shift+P 同样触发独立窗弹出
      nativeWinOpen.mockClear()
      await wrapper.trigger('keydown', { key: 'p', code: 'KeyP', ctrlKey: true, shiftKey: true })
      await flushPromises()
      expect(nativeWinOpen).toHaveBeenCalledWith('ztools://web/index.html#/popout/calculator')
    } finally {
      vi.unstubAllGlobals()
      wrapper.unmount()
    }
  })

  it('英文态下结果均为同类插件时隐藏冗余 Plugin 类型标签，混入来源标签或异类时保留', async () => {
    const { getCurrentLocale, setI18nLocale } = await import('@/i18n')
    const prevLocale = getCurrentLocale()
    setI18nLocale('en-US')
    setActivePinia(createPinia())
    items.value = [
      { key: 'calc', pluginId: 'calculator', name: 'Calculator', badge: 'Plugin', actionLabel: 'Launch' },
      { key: 'json', pluginId: 'json-format', name: 'JSON Format', badge: 'Plugin', actionLabel: 'Launch' }
    ]
    const { wrapper } = await mountLauncher()
    try {
      expect(wrapper.vm.$.setupState.isUniformResultType).toBe(true)
      expect(wrapper.vm.$.setupState.displayItems.every((item) => item.badge === '')).toBe(true)

      // 混入不同类型（如 App）时恢复显示
      items.value = [
        { key: 'calc', pluginId: 'calculator', name: 'Calculator', badge: 'Plugin', actionLabel: 'Launch' },
        { key: 'app-1', type: 'file', name: 'Notes', badge: 'App', actionLabel: 'Open' }
      ]
      await flushPromises()
      expect(wrapper.vm.$.setupState.isUniformResultType).toBe(false)
      expect(wrapper.vm.$.setupState.displayItems[0].badge).toBe('Plugin')
      expect(wrapper.vm.$.setupState.displayItems[1].badge).toBe('App')

      // 混入子命令来源标签（badgeKind='source'）时不误判为同类类型标签
      items.value = [
        { key: 'f1', type: 'plugin-feature', name: 'Format', badge: 'Plugin', badgeKind: 'source' },
        { key: 'f2', type: 'plugin-feature', name: 'Minify', badge: 'Plugin', badgeKind: 'source' }
      ]
      await flushPromises()
      expect(wrapper.vm.$.setupState.isUniformResultType).toBe(false)
      expect(wrapper.vm.$.setupState.displayItems.every((item) => item.badge === 'Plugin' && item.badgeQuiet === true)).toBe(true)
    } finally {
      setI18nLocale(prevLocale)
      wrapper.unmount()
    }
  })
})

describe('LauncherBar 原生图标异步响应式更新与系统工具直出展示', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    items.value = []
    pinned.value = []
    pinnedEntriesRef.value = []
    searching.value = false
    searchError.value = ''
    searchQuery.value = ''
  })

  afterEach(() => {
    useRealCommandSearch = false
    delete window.__ztoolsLauncher
    delete window.ztools
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('真实挂载下同类应用命中 isUniformResultType 时，异步图标延迟返回后不按键自动渲染 launcher-app-icon', async () => {
    useRealCommandSearch = true
    const deferred = new Map()
    const searchFiles = vi.fn(async (_q, _limit, options) => {
      if (options?.scope === 'applications') {
        return {
          scope: 'applications',
          files: [
            {
              name: 'WeChat.lnk',
              display_name: '微信',
              path: 'C:\\Apps\\WeChat.lnk',
              kind: 'application',
              is_dir: false,
              size: 1024,
              mtime: 2
            },
            {
              name: 'WeCom.lnk',
              display_name: '企业微信',
              path: 'C:\\Apps\\WeCom.lnk',
              kind: 'application',
              is_dir: false,
              size: 1024,
              mtime: 1
            }
          ]
        }
      }
      return { files: [], scope: 'files' }
    })
    const getFileIcon = vi.fn((filePath) => new Promise((resolve) => {
      deferred.set(filePath, resolve)
    }))
    window.__ztoolsLauncher = {
      searchFiles,
      getPanelData: vi.fn().mockResolvedValue({ items: [], pinnedEntries: [] })
    }
    window.ztools = { sys: { getFileIcon } }

    const { wrapper } = await mountLauncher()
    try {
      await wrapper.find('#launcherQuery').setValue('微信')
      await flushPromises()

      // 确认命中 2 个同类应用且触发 isUniformResultType 浅拷贝分支，此时图标尚未返回
      expect(wrapper.findAll('.launcher-row')).toHaveLength(2)
      expect(wrapper.vm.$.setupState.isUniformResultType).toBe(true)
      expect(wrapper.findAll('img.launcher-app-icon')).toHaveLength(0)

      // 不再次输入按键，直接完成异步图标拉取
      const wechatIcon = 'data:image/png;base64,d2VjaGF0'
      const wecomIcon = 'data:image/png;base64,d2Vjb20='
      deferred.get('C:\\Apps\\WeChat.lnk')?.(wechatIcon)
      deferred.get('C:\\Apps\\WeCom.lnk')?.(wecomIcon)
      await flushPromises()

      const imgs = wrapper.findAll('img.launcher-app-icon')
      expect(imgs).toHaveLength(2)
      expect(imgs.map((el) => el.attributes('src'))).toEqual([wechatIcon, wecomIcon])
    } finally {
      wrapper.unmount()
    }
  })

  it('system-tool 携带有效图标时原图直出（无 RcSquircle 包裹），图标为空或无效 base64 时回退 RcSquircle', async () => {
    const validIcon = 'data:image/png;base64,dGFza21ncg=='
    items.value = [
      {
        key: 'system-tool:taskmgr',
        id: 'taskmgr',
        type: 'system-tool',
        panelItemType: 'system_tool',
        name: '任务管理器',
        icon: validIcon
      },
      {
        key: 'system-tool:terminal',
        id: 'terminal',
        type: 'system-tool',
        panelItemType: 'system_tool',
        name: '终端',
        icon: ''
      },
      {
        key: 'system-tool:cmd',
        id: 'cmd',
        type: 'system-tool',
        panelItemType: 'system_tool',
        name: '命令提示符',
        icon: 'data:image/png;base64,'
      }
    ]
    seedPinnedItems([
      {
        key: 'system-tool:taskmgr',
        id: 'taskmgr',
        type: 'system-tool',
        panelItemType: 'system_tool',
        name: '任务管理器',
        icon: validIcon,
        pinned: true
      }
    ])

    const { wrapper } = await mountLauncher()
    try {
      // 1. 空输入态：三栏固定磁贴里的 system-tool 原图直出
      const tileImg = wrapper.find('.launcher-ql-tile img.launcher-ql-app-icon')
      expect(tileImg.exists()).toBe(true)
      expect(tileImg.attributes('src')).toBe(validIcon)

      // 2. 搜索态：单列结果行里的 system-tool 同样校验原图直出与回退
      searchQuery.value = '工具'
      await flushPromises()
      const rows = wrapper.findAll('.launcher-row')
      expect(rows).toHaveLength(3)

      const taskmgrImg = rows[0].find('img.launcher-app-icon')
      expect(taskmgrImg.exists()).toBe(true)
      expect(taskmgrImg.attributes('src')).toBe(validIcon)
      expect(rows[0].find('.rc-squircle-container').exists()).toBe(false)

      expect(rows[1].find('img.launcher-app-icon').exists()).toBe(false)
      expect(rows[1].find('.rc-squircle-container').exists()).toBe(true)

      expect(rows[2].find('img.launcher-app-icon').exists()).toBe(false)
      expect(rows[2].find('.rc-squircle-container').exists()).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })
})

describe('LauncherBar 未安装市场插件展示与安装/详情闭环', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    searchQuery.value = 'ocr'
    items.value = []
    pinned.value = []
    installPluginMock.mockReset().mockResolvedValue({ success: true })
    restoreBundledPluginMock.mockReset().mockResolvedValue({ success: true })
    isBundledHiddenMock.mockReset().mockReturnValue(false)
    isInstallingMock.mockReset().mockReturnValue(false)
    isRevokedMock.mockReset().mockReturnValue(false)
  })
  afterEach(() => {
    delete window.__ztoolsLauncher
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('全为未安装市场插件时仍保留「未安装」状态标签不被隐藏，Enter 展开工作台详情、Ctrl+Enter 触发安装、Ctrl+P 不固定', async () => {
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard, hide: vi.fn().mockResolvedValue() }
    items.value = [
      { key: 'market-plugin:ocr-a', pluginId: 'ocr-a', type: 'market-plugin', name: 'OCR 识别 A', badge: '未安装', actionLabel: '查看详情' },
      { key: 'market-plugin:ocr-b', pluginId: 'ocr-b', type: 'market-plugin', name: 'OCR 识别 B', badge: '未安装', actionLabel: '查看详情' }
    ]

    const { wrapper } = await mountLauncher()
    try {
      const rows = wrapper.findAll('.launcher-row')
      expect(rows).toHaveLength(2)
      expect(wrapper.vm.$.setupState.isUniformResultType).toBe(false)
      expect(rows[0].find('.launcher-row-tag').text()).toBe('未安装')
      expect(rows[1].find('.launcher-row-tag').text()).toBe('未安装')

      // 底栏展示「安装 Ctrl+Enter」提示
      expect(wrapper.find('.launcher-foot').text()).toContain('安装')

      // Ctrl+P 不触发固定
      const input = wrapper.find('#launcherQuery')
      await input.trigger('keydown', { key: 'p', ctrlKey: true })
      expect(setItemPinnedMock).not.toHaveBeenCalled()
      expect(toggleItemPinMock).not.toHaveBeenCalled()

      // Ctrl+K 动作面板包含「查看详情」、「立即安装插件」与「在插件市场搜索」
      const panel = await openPanel(wrapper)
      expect(pick(panel, '查看详情')).toBeTruthy()
      expect(pick(panel, '立即安装插件')).toBeTruthy()
      expect(pick(panel, '在插件市场搜索「ocr」')).toBeTruthy()
      wrapper.vm.$.setupState.actionPanelVisible = false
      await flushPromises()

      // Ctrl+Enter 立即安装：先测未登录回调展开工作台，再测已授权自动以 autoOpen: false 安装
      ensureCanInstallMock.mockReset()
        .mockImplementationOnce(async (opts) => {
          opts?.onUnauthenticated?.()
          return false
        })
        .mockResolvedValueOnce(true)

      await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
      await flushPromises()
      expect(wrapper.find('.launcher-foot').text()).toContain('请先在工作台登录')
      expect(expandToDashboard).toHaveBeenCalledWith('/details/ocr-a')
      expect(installPluginMock).not.toHaveBeenCalled()

      expandToDashboard.mockClear()
      await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
      await flushPromises()
      expect(ensureCanInstallMock).toHaveBeenCalledTimes(2)
      expect(installPluginMock).toHaveBeenCalledWith('ocr-a', { autoOpen: false })
      expect(wrapper.find('.launcher-foot').text()).toContain('安装完成')

      // Enter 展开工作台跳转详情页
      await input.trigger('keydown', { key: 'Enter' })
      await flushPromises()
      expect(expandToDashboard).toHaveBeenCalledWith('/details/ocr-a')
    } finally {
      wrapper.unmount()
    }
  })

  it('已隐藏的随包内置插件在悬浮条 Enter 时直接本地还原并启动', async () => {
    isBundledHiddenMock.mockImplementation((id) => id === 'qr-code')
    items.value = [
      { key: 'market-plugin:qr-code', pluginId: 'qr-code', type: 'market-plugin', isBundledHidden: true, name: '二维码生成', badge: '未安装', actionLabel: '恢复并打开' }
    ]
    const { wrapper } = await mountLauncher()
    try {
      const input = wrapper.find('#launcherQuery')
      await input.trigger('keydown', { key: 'Enter' })
      await flushPromises()
      expect(restoreBundledPluginMock).toHaveBeenCalledWith('qr-code')
      expect(installPluginMock).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })
})

describe('LauncherBar 焦点始终有去处', () => {
  const activeEl = () => document.activeElement
  const input = () => document.querySelector('#launcherQuery')
  const press = async (init) => {
    activeEl().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
    await flushPromises()
  }
  const openByShortcut = async (wrapper) => {
    await press({ key: 'k', code: 'KeyK', ctrlKey: true })
    expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(true)
    expect(wrapper.find('.action-panel').element.contains(activeEl())).toBe(true)
  }
  const pinnedFile = (i) => ({ key: `file:/apps/app_${i}.exe`, path: `/apps/app_${i}.exe`, type: 'file', name: `应用 ${i}`, pinned: true })

  let wrapper
  beforeEach(() => {
    setActivePinia(createPinia())
    searching.value = false
    searchError.value = ''
    searchQuery.value = '报告'
    pinned.value = []
    items.value = ['a', 'b', 'c'].map((name) => ({ key: `file:/${name}`, type: 'file', name: `报告${name}.txt`, fileName: `报告${name}.txt`, path: `/${name}` }))
    window.__ztoolsLauncher = { hide: vi.fn().mockResolvedValue(), openPath: vi.fn().mockResolvedValue({ success: true }) }
    window.ztools = { clipboard: { writeText: vi.fn().mockResolvedValue(true) } }
  })
  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    pinned.value = []
    delete window.__ztoolsLauncher
    delete window.ztools
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('Ctrl+K 打开动作面板后，按 Esc、再按一次 Ctrl+K、点遮罩关闭，都能接着打字', async () => {
    ({ wrapper } = await mountLauncher())
    expect(activeEl()).toBe(input())

    await openByShortcut(wrapper)
    await press({ key: 'Escape' })
    expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(false)
    expect(activeEl()).toBe(input())
    // 关闭面板的 Esc 不能顺手把搜索词也清掉
    expect(searchQuery.value).toBe('报告')

    await openByShortcut(wrapper)
    await press({ key: 'k', code: 'KeyK', ctrlKey: true })
    expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(false)
    expect(activeEl()).toBe(input())

    await openByShortcut(wrapper)
    activeEl().blur()
    await wrapper.find('.action-panel-scrim').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent(ActionPanelModal).exists()).toBe(false)
    expect(activeEl()).toBe(input())
  })

  it('执行「复制文件名」后回到搜索框；焦点已被别的元素接走时不抢', async () => {
    ({ wrapper } = await mountLauncher())
    await openByShortcut(wrapper)
    const panel = wrapper.findComponent(ActionPanelModal)
    const copyName = pick(panel, '复制文件名')
    await wrapper.findAll('.action-panel-item')[panel.props('actions').indexOf(copyName)].trigger('click')
    await flushPromises()
    expect(window.ztools.clipboard.writeText).toHaveBeenCalledWith('报告a.txt')
    expect(activeEl()).toBe(input())

    await openByShortcut(wrapper)
    const workbench = wrapper.find('.launcher-workbench-btn').element
    wrapper.vm.$.setupState.actionPanelVisible = false
    workbench.focus()
    await flushPromises()
    expect(activeEl()).toBe(workbench)
  })

  it('[时序] 面板刚关又被打开时，兜底不把焦点从面板里抢走', async () => {
    ({ wrapper } = await mountLauncher())
    await openByShortcut(wrapper)
    wrapper.vm.$.setupState.actionPanelVisible = false
    await wrapper.vm.$nextTick()
    wrapper.vm.$.setupState.actionPanelVisible = true
    await flushPromises()
    expect(wrapper.find('.action-panel').element.contains(activeEl())).toBe(true)
    await press({ key: 'Escape' })
    expect(activeEl()).toBe(input())
  })

  it('动作打开声明式插件时展开工作台窗口并清空搜索词，不留在不可缩放的悬浮条内', async () => {
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard, hide: vi.fn().mockResolvedValue() }
    items.value = [{ key: 'bridge-probe', pluginId: 'bridge-probe', name: '桥接插件', isDeclarative: true, actionLabel: '启动' }]
    ;({ wrapper } = await mountLauncher())
    await openByShortcut(wrapper)
    await press({ key: 'Enter' })
    await flushPromises()
    expect(expandToDashboard).toHaveBeenCalledWith('/declarative/bridge-probe?source=launcher')
    expect(searchQuery.value).toBe('')
    delete window.__ztoolsLauncher
  })

  it('从三栏磁贴打开面板：取消或执行动作后焦点仍在三栏容器；固定项被清空时回到搜索框', async () => {
    searchQuery.value = ''
    seedPinnedItems([1, 2, 3].map(pinnedFile))
    ;({ wrapper } = await mountLauncher())
    const grid = wrapper.find('.launcher-ql-root').element
    await press({ key: 'ArrowDown' })
    expect(activeEl()).toBe(grid)

    await openByShortcut(wrapper)
    await press({ key: 'Escape' })
    expect(activeEl()).toBe(grid)
    expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(0)

    await openByShortcut(wrapper)
    const panel = wrapper.findComponent(ActionPanelModal)
    const copyName = pick(panel, '复制文件名')
    await wrapper.findAll('.action-panel-item')[panel.props('actions').indexOf(copyName)].trigger('click')
    await flushPromises()
    expect(activeEl()).toBe(grid)

    // 面板开着时固定项在别处被清空，焦点安全交还搜索框
    await openByShortcut(wrapper)
    seedPinnedItems([])
    await flushPromises()
    await press({ key: 'Escape' })
    expect(activeEl()).toBe(input())
  })

  it('鼠标点清空、底栏按钮、列表空白处都不让搜索框失焦；点输入框本身、面板打开时不拦截', async () => {
    ({ wrapper } = await mountLauncher())
    const mousedown = (selector) => {
      const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      document.querySelector(selector).dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(mousedown('.launcher-icon-btn')).toBe(true)
    expect(mousedown('.launcher-foot-hint')).toBe(true)
    expect(mousedown('.launcher-list')).toBe(true)
    expect(mousedown('.launcher-row')).toBe(true)
    expect(mousedown('#launcherQuery')).toBe(false)

    await openByShortcut(wrapper)
    expect(mousedown('.action-panel-input, .action-panel')).toBe(false)
    await press({ key: 'Escape' })

    await wrapper.find('.launcher-icon-btn').trigger('click')
    expect(searchQuery.value).toBe('')
    expect(activeEl()).toBe(input())
  })
})

describe('LauncherBar 无界面命令的执行反馈', () => {
  const command = (id, name) => ({ key: `feature:${id}`, type: 'plugin-feature', pluginId: 'ocr', featureCode: id, mode: 'no-view', isDeclarative: true, name })
  const foot = () => wrapper.find('.launcher-foot > span').text()
  const enter = () => wrapper.find('#launcherQuery').trigger('keydown', { key: 'Enter' })
  const down = () => wrapper.find('#launcherQuery').trigger('keydown', { key: 'ArrowDown' })
  let wrapper
  let execute
  let pending

  beforeEach(async () => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    recordUsageMock.mockClear()
    searchQuery.value = '识别'
    pinned.value = []
    items.value = [command('ocr-clipboard', '识别剪贴板图片'), command('ocr-region', '区域文字识别')]
    pending = []
    execute = vi.spyOn(declarativeLoader, 'executeDeclarativeNoViewCommand')
      .mockImplementation((_id, options) => new Promise((resolve, reject) => pending.push({ ...options, resolve, reject })))
    window.__ztoolsLauncher = { hide: vi.fn().mockResolvedValue() }
    ;({ wrapper } = await mountLauncher())
  })
  afterEach(async () => {
    // 防重复记在模块里，没结束的命令会影响后面的用例
    pending.forEach(({ resolve }) => resolve({ success: true }))
    await flushPromises()
    wrapper?.unmount()
    wrapper = null
    delete window.__ztoolsLauncher
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('超过 150ms 显示「正在执行」，一直保留到结束，再换成结果；结果几秒后消失', async () => {
    const idle = foot()
    await enter()
    expect(execute).toHaveBeenCalledWith('ocr', { featureCode: 'ocr-clipboard', query: '识别' })
    await vi.advanceTimersByTimeAsync(149)
    expect(foot()).toBe(idle)
    await vi.advanceTimersByTimeAsync(1)
    expect(foot()).toBe('正在执行「识别剪贴板图片」…')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(foot()).toBe('正在执行「识别剪贴板图片」…')

    pending[0].resolve({ success: true, message: '已复制 12 个字符' })
    await flushPromises()
    expect(foot()).toBe('✓ 已复制 12 个字符')
    await vi.advanceTimersByTimeAsync(2600)
    expect(foot()).toBe(idle)
  })

  it('很快完成的命令直接显示结果，不闪一下「正在执行」；连着执行时上一条结果保留到新结果出来', async () => {
    const seen = new Set()
    const watchFoot = async (ms) => {
      for (let i = 0; i < ms; i += 10) {
        await vi.advanceTimersByTimeAsync(10)
        seen.add(foot())
      }
    }
    await enter()
    await watchFoot(100)
    pending[0].resolve({ success: true, message: '已静音' })
    await flushPromises()
    seen.clear()
    await enter()
    await watchFoot(100)
    pending[1].resolve({ success: true, message: '已取消静音' })
    await watchFoot(500)
    expect([...seen]).toEqual(['✓ 已静音', '✓ 已取消静音'])
  })

  it('上一条结果还没消失就执行较慢的命令：到时间立刻换成「正在执行」，不等上一条过期', async () => {
    await enter()
    pending[0].reject(new Error('剪贴板里没有图片'))
    await flushPromises()
    expect(foot()).toBe('剪贴板里没有图片')
    await enter()
    await vi.advanceTimersByTimeAsync(150)
    expect(foot()).toBe('正在执行「识别剪贴板图片」…')
  })

  it('执行期间连按回车只执行一次、只记一次使用；中间换执行别的命令后仍然有效', async () => {
    await enter()
    await enter()
    await enter()
    expect(execute).toHaveBeenCalledTimes(1)
    await down()
    await enter()
    expect(execute).toHaveBeenCalledTimes(2)
    await wrapper.find('#launcherQuery').trigger('keydown', { key: 'ArrowUp' })
    await enter()
    expect(execute).toHaveBeenCalledTimes(2)
    expect(recordUsageMock).toHaveBeenCalledTimes(2)

    pending[0].resolve({ success: true })
    await flushPromises()
    await enter()
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it('两条命令同时执行：先完成的显示结果，过后回到还没完成的那条', async () => {
    await enter()
    await down()
    await enter()
    await vi.advanceTimersByTimeAsync(200)
    expect(foot()).toBe('正在执行「区域文字识别」…')
    pending[1].resolve({ success: true, message: '已取消框选' })
    await flushPromises()
    expect(foot()).toBe('✓ 已取消框选')
    await vi.advanceTimersByTimeAsync(2600)
    expect(foot()).toBe('正在执行「识别剪贴板图片」…')
  })

  it('命令抛错时把「正在执行」换成错误原因，之后可以重试', async () => {
    await enter()
    await vi.advanceTimersByTimeAsync(200)
    pending[0].reject(new Error('剪贴板里没有图片'))
    await flushPromises()
    expect(foot()).toBe('剪贴板里没有图片')
    expect(wrapper.find('.launcher-foot > span').classes()).toContain('text-[var(--rc-error)]')
    await vi.advanceTimersByTimeAsync(2600)
    expect(foot()).not.toContain('正在执行')
    await enter()
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['成功', (run) => run.resolve({ success: true, message: '已复制' })],
    ['失败', (run) => run.reject(new Error('识别失败'))]
  ])('悬浮条卸载后命令才返回（%s）：不报错，也不留下定时器', async (_, settle) => {
    await enter()
    await vi.advanceTimersByTimeAsync(200)
    wrapper.unmount()
    wrapper = null
    settle(pending[0])
    await flushPromises()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('LauncherBar 结果行的键盘与鼠标选择', () => {
  let wrapper
  const activeRow = () => wrapper.findAll('.launcher-row').findIndex((row) => row.classes().includes('is-active'))
  const move = (index, screenX, screenY) => wrapper.findAll('.launcher-row')[index].trigger('mousemove', { screenX, screenY })

  beforeEach(() => {
    setActivePinia(createPinia())
    searchQuery.value = '报告'
    pinned.value = []
    items.value = Array.from({ length: 12 }, (_, i) => ({ key: `file:/${i}`, type: 'file', name: `报告${i}.txt`, path: `/${i}` }))
    window.__ztoolsLauncher = { hide: vi.fn().mockResolvedValue(), openPath: vi.fn().mockResolvedValue({ success: true }) }
  })
  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    pinned.value = []
    delete window.__ztoolsLauncher
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('长按方向键时直接滚到位，不用平滑滚动', async () => {
    ({ wrapper } = await mountLauncher())
    const scroll = vi.fn()
    wrapper.findAll('.launcher-row').forEach((row) => { row.element.scrollIntoView = scroll })
    await wrapper.find('#launcherQuery').trigger('keydown', { key: 'ArrowDown' })
    await flushPromises()
    expect(scroll).toHaveBeenCalledTimes(1)
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
  })

  it('停着不动的鼠标不抢键盘选中的行，坐标变了才跟随；窗口重新弹出后重新判断', async () => {
    ({ wrapper } = await mountLauncher())
    const input = wrapper.find('#launcherQuery')
    await input.trigger('keydown', { key: 'ArrowDown' })
    // 窗口刚弹在鼠标底下：第一次收到的移动事件没有可比的坐标
    await move(5, 100, 100)
    expect(activeRow()).toBe(1)
    // 列表滚动后同一坐标下换成了别的行
    await move(6, 100, 100)
    expect(activeRow()).toBe(1)
    await move(6, 100, 101)
    expect(activeRow()).toBe(6)

    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    await input.trigger('keydown', { key: 'ArrowUp' })
    await move(3, 400, 300)
    expect(activeRow()).toBe(5)
    await move(3, 401, 300)
    expect(activeRow()).toBe(3)
  })

  it('点一行就打开这一行并选中它，即使鼠标没有移动过', async () => {
    ({ wrapper } = await mountLauncher())
    await wrapper.findAll('.launcher-row')[4].trigger('click')
    await flushPromises()
    expect(window.__ztoolsLauncher.openPath).toHaveBeenCalledTimes(1)
    expect(window.__ztoolsLauncher.openPath).toHaveBeenCalledWith('/4')
  })

  it('右键、中键按在结果行或固定磁贴上不会打开', async () => {
    seedPinnedItems([{ key: 'file:/p1', path: '/p1', type: 'file', name: '固定 1', pinned: true }])
    window.__ztoolsLauncher.openPanelItem = vi.fn().mockResolvedValue({ success: true })
    ;({ wrapper } = await mountLauncher())
    for (const button of [1, 2]) {
      for (const type of ['mousedown', 'mouseup', 'auxclick', 'contextmenu']) {
        await wrapper.findAll('.launcher-row')[2].trigger(type, { button })
      }
    }
    searchQuery.value = ''
    await flushPromises()
    for (const button of [1, 2]) {
      for (const type of ['mousedown', 'mouseup', 'auxclick', 'contextmenu']) {
        await wrapper.find('.launcher-ql-tile').trigger(type, { button })
      }
    }
    await flushPromises()
    expect(window.__ztoolsLauncher.openPath).not.toHaveBeenCalled()
    expect(window.__ztoolsLauncher.openPanelItem).not.toHaveBeenCalled()
  })

  it('焦点在三栏磁贴期间直接打字自动交还搜索框并切入搜索列表', async () => {
    searchQuery.value = ''
    seedPinnedItems([1, 2].map((i) => ({ key: `file:/p${i}`, path: `/p${i}`, type: 'file', name: `固定 ${i}`, pinned: true })))
    ;({ wrapper } = await mountLauncher())
    const input = wrapper.find('#launcherQuery')
    await input.trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(wrapper.find('.launcher-ql-root').element)
    await wrapper.trigger('keydown', { key: 'a' })
    await flushPromises()
    expect(wrapper.vm.$.setupState.pinnedFocusIndex).toBe(-1)
    expect(document.activeElement).toBe(input.element)
  })

  describe('[性能] 只更新变化的行', () => {
    let updates = 0
    beforeEach(() => {
      config.global.mixins = [{ updated() { if (this.$options.__name === 'SearchResultRow') updates++ } }]
    })
    afterEach(() => {
      config.global.mixins = []
      useRealCommandSearch = false
      delete window.ztools
    })

    it('按方向键或移动鼠标换一行选中时，只更新变化的两行', async () => {
      // 子命令行带来源名，走渲染副本那条路径
      items.value = Array.from({ length: 12 }, (_, i) => ({ key: `f:${i}`, type: 'plugin-feature', pluginId: 'p', featureCode: `${i}`, name: `命令 ${i}`, badge: '某插件', badgeKind: 'source' }))
      ;({ wrapper } = await mountLauncher())
      updates = 0
      await wrapper.find('#launcherQuery').trigger('keydown', { key: 'ArrowDown' })
      expect(activeRow()).toBe(1)
      expect(updates).toBe(2)

      updates = 0
      await move(7, 5, 5)
      await move(7, 6, 5)
      expect(activeRow()).toBe(7)
      expect(updates).toBe(2)
    })

    it('图标到达只更新取到图标的行；文件结果到达只新增行，不更新已有的行', async () => {
      useRealCommandSearch = true
      const icons = new Map()
      let returnFiles
      window.ztools = { sys: { getFileIcon: vi.fn((path) => new Promise((resolve) => icons.set(path, resolve))) } }
      window.__ztoolsLauncher = {
        // 混有系统工具，类型标签一开始就显示，不会因为来了文件再补一遍
        getPanelData: vi.fn().mockResolvedValue({ items: [{ id: 'system-tool:draw', target: 'draw', name: '绘图板', type: 'system_tool', keywords: [] }], pinnedEntries: [] }),
        searchFiles: vi.fn(async (_q, _limit, options) => options?.scope === 'applications'
          ? {
              scope: 'applications',
              files: Array.from({ length: 6 }, (_, i) => ({ name: `Tool${i}.lnk`, display_name: `绘图工具${i}`, path: `C:\\Apps\\Tool${i}.lnk`, kind: 'application', is_dir: false, size: 1, mtime: 1 }))
            }
          : new Promise((resolve) => { returnFiles = resolve }))
      }
      ;({ wrapper } = await mountLauncher())
      await wrapper.find('#launcherQuery').setValue('绘图')
      await vi.waitFor(() => expect(returnFiles).toBeTypeOf('function'))
      const names = () => wrapper.findAll('.launcher-row-title').map((el) => el.text())
      expect(names()).toHaveLength(7)
      expect(icons.size).toBe(6)

      // 6 个图标里 2 个有效、1 个是空载荷，其余读取失败
      updates = 0
      const paths = [...icons.keys()]
      icons.get(paths[0])('data:image/png;base64,aWNvbjA=')
      icons.get(paths[3])('data:image/png;base64,aWNvbjM=')
      icons.get(paths[1])('data:image/png;base64,')
      for (const path of [paths[2], paths[4], paths[5]]) icons.get(path)(null)
      await flushPromises()
      expect(wrapper.findAll('img.launcher-app-icon')).toHaveLength(2)
      expect(updates).toBe(2)

      updates = 0
      returnFiles({ files: [{ name: '绘图说明.txt', path: 'C:\\Docs\\绘图说明.txt', is_dir: false, size: 1, mtime: 1 }], scope: 'files' })
      await flushPromises()
      expect(names()).toHaveLength(8)
      expect(names().at(-1)).toBe('绘图说明.txt')
      expect(updates).toBe(0)
    })
  })
})

describe('LauncherBar 图标区拖拽热区与空搜索词展示模式配置', () => {
  let wrapper
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    _resetLauncherEmptyDisplayForTesting()
    searchQuery.value = ''
    items.value = [
      { key: 'plugin:json-format', type: 'plugin', pluginId: 'json-format', name: 'JSON 格式化', isDeclarative: true, actionLabel: '启动' },
      { key: 'plugin:calculator', type: 'plugin', pluginId: 'calculator', name: '计算器', isDeclarative: true, actionLabel: '启动' }
    ]
    pinned.value = [
      { key: 'file:/app.exe', pinKey: 'file:/app.exe', path: '/app.exe', type: 'file', name: '应用 A', pinned: true },
      { key: 'plugin:json-format', pinKey: 'plugin:json-format', type: 'plugin', pluginId: 'json-format', name: 'JSON 格式化', pinned: true },
      { key: 'plugin:clean', pinKey: 'plugin:clean', type: 'plugin', pluginId: 'clean', mode: 'no-view', name: '一键清理', pinned: true }
    ]
  })

  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    delete window.__ztoolsLauncher
    localStorage.clear()
    _resetLauncherEmptyDisplayForTesting()
    document.body.innerHTML = ''
  })

  it('搜索输入框前方图标区域提供独立拖拽热区，mousedown 放行原生拖拽且不包裹输入框', async () => {
    ;({ wrapper } = await mountLauncher())
    const handle = wrapper.find('[data-testid="launcher-drag-handle"]')
    expect(handle.exists()).toBe(true)
    expect(handle.find('svg.brand-mark').exists()).toBe(true)
    expect(handle.find('#launcherQuery').exists()).toBe(false)

    // 点击图标拖拽区不调用 preventDefault，避免阻断原生窗口拖动
    const downEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    handle.element.dispatchEvent(downEvt)
    expect(downEvt.defaultPrevented).toBe(false)
  })

  it('固定模式下可按配置仅展示部分区域并自动收缩窗口高度', async () => {
    const resizeHeight = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { resizeHeight, hide: vi.fn().mockResolvedValue() }
    await saveLauncherEmptyDisplay({
      mode: LAUNCHER_EMPTY_MODES.PINNED,
      sections: { custom: false, plugins: true, actions: false }
    })

    ;({ wrapper } = await mountLauncher())
    const sections = wrapper.findAll('.launcher-ql-section').map((el) => el.attributes('data-section-id'))
    expect(sections).toEqual(['plugins'])
    // 1 个单行分栏高度：103 + 102 = 205
    expect(resizeHeight).toHaveBeenLastCalledWith(205)
  })

  it('固定模式三块区域全关或切换为「仅悬浮条」模式时：仅显示顶部搜索条，输入即展开、清空收回', async () => {
    const resizeHeight = vi.fn().mockResolvedValue({ success: true })
    const hide = vi.fn().mockResolvedValue()
    window.__ztoolsLauncher = { resizeHeight, hide }

    await saveLauncherEmptyDisplay({
      mode: LAUNCHER_EMPTY_MODES.PINNED,
      sections: { custom: false, plugins: false, actions: false }
    })
    ;({ wrapper } = await mountLauncher())

    expect(wrapper.find('.launcher-head').exists()).toBe(true)
    expect(wrapper.find('.launcher-ql-root').exists()).toBe(false)
    expect(wrapper.find('.launcher-list').exists()).toBe(false)
    expect(wrapper.find('.launcher-foot').exists()).toBe(false)
    expect(resizeHeight).toHaveBeenLastCalledWith(62)

    // 紧凑态按 Enter/方向键不误触发隐藏列表项
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher.expandToDashboard = expandToDashboard
    await wrapper.find('#launcherQuery').trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(expandToDashboard).not.toHaveBeenCalled()

    // 键入搜索词立刻展开为标准高度 480 并渲染结果列表与底栏
    await wrapper.find('#launcherQuery').setValue('json')
    await flushPromises()
    expect(wrapper.find('.launcher-list').exists()).toBe(true)
    expect(wrapper.find('.launcher-foot').exists()).toBe(true)
    expect(resizeHeight).toHaveBeenLastCalledWith(480)

    // 清空搜索词后自动收回为紧凑悬浮条
    await wrapper.find('#launcherQuery').setValue('')
    await flushPromises()
    expect(wrapper.find('.launcher-list').exists()).toBe(false)
    expect(resizeHeight).toHaveBeenLastCalledWith(62)
  })

  it('切换为「最近搜索」模式时：无搜索词展示旧逻辑列表与底栏，支持跨窗口 storage 实时生效', async () => {
    const resizeHeight = vi.fn().mockResolvedValue({ success: true })
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { resizeHeight, expandToDashboard, hide: vi.fn().mockResolvedValue() }

    await saveLauncherEmptyDisplay({ mode: LAUNCHER_EMPTY_MODES.RECENT })
    ;({ wrapper } = await mountLauncher())

    expect(wrapper.find('.launcher-ql-root').exists()).toBe(false)
    expect(wrapper.find('.launcher-list').exists()).toBe(true)
    expect(wrapper.findAll('.launcher-row')).toHaveLength(2)
    expect(wrapper.find('.launcher-foot').text()).toContain('最近使用')
    expect(resizeHeight).toHaveBeenLastCalledWith(480)

    // 方向键选择第二项并 Enter 复用工作台打开
    await wrapper.find('#launcherQuery').trigger('keydown', { key: 'ArrowDown' })
    await wrapper.find('#launcherQuery').trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(expandToDashboard).toHaveBeenCalledWith('/declarative/calculator?source=launcher')

    // 模拟另一个窗口修改为「仅悬浮条」触发 storage 事件实时切换
    localStorage.setItem(LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY, JSON.stringify({
      mode: LAUNCHER_EMPTY_MODES.NONE,
      sections: { custom: true, plugins: true, actions: true }
    }))
    window.dispatchEvent(new StorageEvent('storage', { key: LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY }))
    await flushPromises()
    expect(wrapper.find('.launcher-list').exists()).toBe(false)
    expect(resizeHeight).toHaveBeenLastCalledWith(62)
  })
})
