import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, KeepAlive, reactive, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createMemoryHistory } from 'vue-router'

const mocks = vi.hoisted(() => ({
  setWakePreference: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  getShowTrayIcon: vi.fn(),
  setShowTrayIcon: vi.fn(),
  isMac: false,
  routeQuery: null,
  routerReplace: vi.fn(),
  routerBack: vi.fn(),
  pluginHotkeyShow: vi.fn(),
  pluginHotkeyHide: vi.fn(),
  pluginFeatureHotkeyShow: vi.fn(),
  customQuickLaunchHotkeyShow: vi.fn(),
  customQuickLaunchHotkeyHide: vi.fn()
}))

vi.mock('@/utils/platform', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, isMacOS: () => mocks.isMac }
})

vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal()),
  useRouter: () => ({ push: vi.fn(), replace: mocks.routerReplace, back: mocks.routerBack }),
  useRoute: () => ({ query: mocks.routeQuery, name: 'advanced-settings' })
}))
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    success: mocks.success,
    error: mocks.error,
    warning: mocks.warning,
    info: vi.fn(),
    toastSuccess: mocks.success,
    toastError: mocks.error
  })
}))
vi.mock('@/api/apiserver', () => ({
  isNative: false,
  getAutostart: vi.fn().mockResolvedValue(false),
  setAutostart: vi.fn().mockResolvedValue(true),
  getHotkey: vi.fn().mockResolvedValue('Alt+Space'),
  setHotkey: vi.fn().mockResolvedValue(true),
  getMinimizeToTray: vi.fn().mockResolvedValue(true),
  setMinimizeToTray: vi.fn().mockResolvedValue(true),
  getShowTrayIcon: mocks.getShowTrayIcon,
  setShowTrayIcon: mocks.setShowTrayIcon,
  getCloseConfirm: vi.fn().mockResolvedValue(true),
  setCloseConfirm: vi.fn().mockResolvedValue(true)
}))
vi.mock('@/utils/windowMode', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, setWakePreference: mocks.setWakePreference }
})

import AdvancedSettings from '../AdvancedSettings.vue'
import * as api from '@/api/apiserver'
import { useThemeStore } from '@/stores/theme'
import { BUILTIN_SHORTCUT_HINTS, SHELL_SHORTCUTS, _resetShellShortcutsForTesting } from '@/utils/shellShortcuts'
import { MOUSE_WAKE_OPTIONS } from '@/utils/globalWakeHotkey'
import { setI18nLocale } from '@/i18n'

beforeEach(() => {
  setI18nLocale('zh-CN')
})

const PluginHotkeyModalStub = defineComponent({
  name: 'PluginHotkeyModal',
  setup(_, { expose }) {
    expose({ show: mocks.pluginHotkeyShow, hide: mocks.pluginHotkeyHide, updateMap: vi.fn() })
    return () => null
  }
})

const PluginFeatureHotkeyModalStub = defineComponent({
  name: 'PluginFeatureHotkeyModal',
  setup(_, { expose }) {
    expose({ show: mocks.pluginFeatureHotkeyShow })
    return () => null
  }
})

const CustomQuickLaunchHotkeyModalStub = defineComponent({
  name: 'CustomQuickLaunchHotkeyModal',
  setup(_, { expose }) {
    expose({ show: mocks.customQuickLaunchHotkeyShow, hide: mocks.customQuickLaunchHotkeyHide })
    return () => null
  }
})

function mountPage(options = {}) {
  return mount(options.component || AdvancedSettings, {
    attachTo: options.attachTo,
    global: {
      stubs: {
        ScreenPermissionPanel: { template: '<div class="settings-card" data-testid="screen-permission-panel"><h2 class="card-title">隐私与权限</h2></div>' },
        PluginHotkeyModal: PluginHotkeyModalStub,
        PluginFeatureHotkeyModal: PluginFeatureHotkeyModalStub,
        CustomQuickLaunchHotkeyModal: CustomQuickLaunchHotkeyModalStub,
        'a-switch': true,
        'a-select': true,
        'a-select-option': true,
        'a-radio-group': true,
        'a-radio-button': true,
        'a-slider': true,
        'a-input-number': true,
        ...(options.stubs || {})
      }
    }
  })
}

async function switchTab(wrapper, label) {
  const btn = wrapper.findAll('[data-testid="settings-tabs"] .seg-btn').find((item) => item.text() === label)
  expect(btn, `未找到设置 Tab: ${label}`).toBeTruthy()
  await btn.trigger('click')
  await flushPromises()
  return btn
}

describe('AdvancedSettings 设置页（6 Tab 带外框分段槽版式）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mocks.routeQuery = reactive({})
    mocks.routerReplace.mockImplementation((next) => {
      if (next && next.query && mocks.routeQuery) {
        for (const [k, v] of Object.entries(next.query)) {
          if (v === undefined) delete mocks.routeQuery[k]
          else mocks.routeQuery[k] = v
        }
      }
      return Promise.resolve()
    })
    Object.values(mocks).forEach((m) => typeof m === 'function' && m.mockClear())
    mocks.isMac = false
    api.getHotkey.mockResolvedValue('Alt+Space')
    api.setHotkey.mockClear()
    api.setHotkey.mockResolvedValue(true)
    api.getCloseConfirm.mockResolvedValue(true)
    api.setCloseConfirm.mockResolvedValue(true)
    api.getMinimizeToTray.mockResolvedValue(true)
    api.setMinimizeToTray.mockResolvedValue(true)
    mocks.getShowTrayIcon.mockResolvedValue(true)
    mocks.setShowTrayIcon.mockResolvedValue(true)
  })

  it('顶部为带外框分段槽 6 个 Tab，按 Tab 分组互斥渲染且不渲染装饰图标', async () => {
    const wrapper = mountPage()
    await flushPromises()

    expect(wrapper.find('.page-title').text()).toBe('设置')
    const tabGroup = wrapper.find('[data-testid="settings-tabs"]')
    expect(tabGroup.exists()).toBe(true)
    expect(tabGroup.classes()).toContain('is-marker')

    const tabBtns = tabGroup.findAll('.seg-btn')
    expect(tabBtns.map((b) => b.text())).toEqual(['常规与外观', '悬浮条', '快捷键', '内置插件', '隐私与权限', '工具与存储'])
    expect(tabBtns[0].classes()).toContain('active')
    expect(tabBtns[0].attributes('aria-checked')).toBe('true')

    // Tab 1: 常规与外观
    expect(wrapper.findAll('.card-title').map((t) => t.text())).toEqual(['外观', '通用'])
    expect(wrapper.find('[data-testid="launcher-display-settings-card"]').exists()).toBe(false)
    expect(wrapper.find('.setting-icon').exists()).toBe(false)
    expect(wrapper.find('.card-icon').exists()).toBe(false)

    // Tab 2: 悬浮条
    await switchTab(wrapper, '悬浮条')
    expect(wrapper.find('[data-testid="launcher-display-settings-card"]').exists()).toBe(true)
    expect(wrapper.findAll('.card-title').map((t) => t.text())).toEqual(['悬浮条'])
    expect(wrapper.find('[data-testid="tray-icon-switch"]').exists()).toBe(false)

    // Tab 3: 快捷键
    await switchTab(wrapper, '快捷键')
    expect(wrapper.findAll('.card-title').map((t) => t.text())).toEqual(['快捷键', '常用快捷键'])
    expect(wrapper.find('[data-testid="tray-icon-switch"]').exists()).toBe(false)

    // Tab 4: 内置插件
    await switchTab(wrapper, '内置插件')
    expect(wrapper.find('[data-testid="bundled-plugins-settings"]').exists()).toBe(true)
    expect(wrapper.findAll('.card-title').map((t) => t.text())).toEqual(['内置插件'])

    // Tab 5: 隐私与权限
    await switchTab(wrapper, '隐私与权限')
    expect(wrapper.find('[data-testid="screen-permission-panel"]').exists()).toBe(true)

    // Tab 6: 工具与存储
    await switchTab(wrapper, '工具与存储')
    expect(wrapper.find('[data-testid="commonlibs-settings"]').exists()).toBe(true)

    wrapper.unmount()
  })

  it('顶部 Tab 支持方向键与 Home/End 全键盘导航', async () => {
    const wrapper = mountPage({ attachTo: document.body })
    await flushPromises()

    const buttons = () => wrapper.findAll('[data-testid="settings-tabs"] [role="radio"]')
    buttons()[0].element.focus()

    await buttons()[0].trigger('keydown', { key: 'ArrowRight' })
    await flushPromises()
    expect(buttons()[1].classes()).toContain('active')
    expect(document.activeElement).toBe(buttons()[1].element)
    expect(wrapper.find('[data-testid="launcher-display-settings-card"]').exists()).toBe(true)

    await buttons()[1].trigger('keydown', { key: 'End' })
    await flushPromises()
    expect(buttons()[5].classes()).toContain('active')
    expect(wrapper.find('[data-testid="commonlibs-settings"]').exists()).toBe(true)

    await buttons()[5].trigger('keydown', { key: 'Home' })
    await flushPromises()
    expect(buttons()[0].classes()).toContain('active')
    expect(wrapper.findAll('.card-title').map((t) => t.text())).toEqual(['外观', '通用'])

    wrapper.unmount()
  })

  it('托盘图标开关：读取已保存的值，切换后写入；保存失败时开关回到原状态并提示', async () => {
    mocks.getShowTrayIcon.mockResolvedValue(false)
    const wrapper = mountPage()
    await flushPromises()
    const traySwitch = wrapper.findComponent('[data-testid="tray-icon-switch"]')
    expect(traySwitch.exists()).toBe(true)
    expect(traySwitch.attributes('checked')).toBe('false')

    traySwitch.vm.$emit('update:checked', true)
    traySwitch.vm.$emit('change', true)
    await flushPromises()
    expect(mocks.setShowTrayIcon).toHaveBeenCalledWith(true)
    expect(mocks.success).toHaveBeenCalled()

    mocks.setShowTrayIcon.mockResolvedValueOnce(false)
    traySwitch.vm.$emit('update:checked', false)
    traySwitch.vm.$emit('change', false)
    await flushPromises()
    expect(mocks.setShowTrayIcon).toHaveBeenLastCalledWith(false)
    expect(mocks.error).toHaveBeenCalled()
    expect(wrapper.find('[data-testid="tray-icon-switch"]').attributes('checked')).toBe('true')
    wrapper.unmount()
  })

  it('[破坏性] 退出确认保存失败（setter 返回 false）时提示错误、不报成功，并按配置恢复开关', async () => {
    const wrapper = mountPage()
    await flushPromises()
    const closeSwitch = wrapper.findAllComponents('a-switch-stub')
      .find((sw) => sw.element.closest('.setting-item')?.textContent.includes('退出确认'))
    expect(closeSwitch).toBeTruthy()
    api.setCloseConfirm.mockResolvedValueOnce(false)
    api.getCloseConfirm.mockClear()
    mocks.success.mockClear()
    closeSwitch.vm.$emit('update:checked', false)
    closeSwitch.vm.$emit('change', false)
    await flushPromises()
    expect(mocks.error).toHaveBeenCalledWith('关闭窗口设置保存失败')
    expect(mocks.success).not.toHaveBeenCalled()
    expect(api.getCloseConfirm).toHaveBeenCalledTimes(1)
    expect(closeSwitch.attributes('checked')).toBe('true')
    wrapper.unmount()
  })

  it('主题卡片：点击另一主题会切换并标记选中；重复点击当前主题不重复保存', async () => {
    const wrapper = mountPage()
    await flushPromises()
    const theme = useThemeStore()
    const spy = vi.spyOn(theme, 'setTheme').mockImplementation(async value => { theme.mode = value })
    const cards = wrapper.findAll('.theme-btn')
    expect(cards.map(card => card.text())).toEqual(['跟随系统', '浅色', '深色'])
    const current = wrapper.find('.theme-btn.active')
    await current.trigger('click')
    expect(spy).not.toHaveBeenCalled()

    const other = cards.find((c) => !c.classes().includes('active'))
    await other.trigger('click')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(other.classes()).toContain('active')
    expect(other.attributes('aria-checked')).toBe('true')
    wrapper.unmount()
  })

  it('预览卡：未选中的“跟随系统”显示半浅半深，浅色、深色固定', async () => {
    const wrapper = mountPage()
    await flushPromises()
    const theme = useThemeStore()
    theme.mode = 'dark'
    await wrapper.vm.$nextTick()
    const card = (label) => wrapper.findAll('.theme-btn').find((c) => c.text() === label)
    expect(card('跟随系统').findAll('.theme-preview').map((p) => p.attributes('data-theme'))).toEqual(['light', 'dark'])
    expect(card('浅色').find('.theme-preview').attributes('data-theme')).toBe('light')
    expect(card('深色').find('.theme-preview').attributes('data-theme')).toBe('dark')
    wrapper.unmount()
  })

  it('跟随系统时颜色变化不会把选项变成固定深色', async () => {
    const wrapper = mountPage()
    await flushPromises()
    const theme = useThemeStore()
    theme.handleSystemThemeChange(true, 'system')
    await wrapper.vm.$nextTick()
    const selected = wrapper.find('.theme-btn.active')
    expect(selected.text()).toBe('跟随系统')
    expect(selected.find('.dark-preview').exists()).toBe(true)
    wrapper.unmount()
  })

  it('默认呼出形态：在快捷键 Tab 下点击未选中项才保存，保存失败时提示错误且页面不崩溃', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await switchTab(wrapper, '快捷键')

    const group = wrapper.find('[aria-label="默认呼出形态"]')
    const segs = group.findAll('.seg-btn')
    expect(segs.map((s) => s.text())).toEqual(['悬浮条', '工作台'])
    const active = group.find('.seg-btn.active')
    await active.trigger('click')
    expect(mocks.setWakePreference).not.toHaveBeenCalled()

    const other = segs.find((s) => !s.classes().includes('active'))
    mocks.setWakePreference.mockImplementationOnce(() => { throw new Error('写入失败') })
    await other.trigger('click')
    expect(mocks.setWakePreference).toHaveBeenCalledTimes(1)
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('写入失败'))
    expect(group.exists()).toBe(true)
    wrapper.unmount()
  })

  it('三个快捷键入口可用键盘聚焦，关闭对应弹窗后焦点回到触发按钮', async () => {
    const wrapper = mountPage({ attachTo: document.body })
    await flushPromises()
    await switchTab(wrapper, '快捷键')
    const rows = wrapper.findAll('button[aria-haspopup="dialog"]')
    expect(rows.map(row => row.get('.setting-label').text())).toEqual([
      '启动快捷键',
      '功能快捷键',
      '自定义程序 / 文件 / 文件夹快捷键'
    ])
    const modals = [PluginHotkeyModalStub, PluginFeatureHotkeyModalStub, CustomQuickLaunchHotkeyModalStub]
    const showMocks = [mocks.pluginHotkeyShow, mocks.pluginFeatureHotkeyShow, mocks.customQuickLaunchHotkeyShow]
    for (const [index, modal] of modals.entries()) {
      const row = rows[index]
      expect(row.element.tabIndex).toBe(0)
      await row.trigger('click')
      expect(showMocks[index]).toHaveBeenCalled()
      wrapper.findComponent(modal).vm.$emit('closed')
      expect(document.activeElement).toBe(row.element)
    }
    wrapper.unmount()
  })

  it('路由携带 openCustomQuickLaunchHotkey=true 与 pinKey 时自动切到快捷键 Tab、清理 query 并定位弹窗', async () => {
    mocks.customQuickLaunchHotkeyShow.mockClear()
    mocks.routerReplace.mockClear()
    mocks.routeQuery = reactive({
      tab: 'shortcuts',
      openCustomQuickLaunchHotkey: 'true',
      pinKey: 'file:c:\\apps\\code.exe'
    })
    const wrapper = mountPage()
    await flushPromises()

    expect(mocks.customQuickLaunchHotkeyShow).toHaveBeenCalledWith({ pinKey: 'file:c:\\apps\\code.exe' })
    expect(mocks.routerReplace).toHaveBeenCalledWith({
      query: expect.objectContaining({
        openCustomQuickLaunchHotkey: undefined,
        pinKey: undefined
      })
    })
    wrapper.unmount()
  })

  describe('从插件详情页进来设置快捷键', () => {
    const fromDetails = { openPluginHotkey: 'true', pluginId: 'demo-plugin' }
    const closeModal = (wrapper) => wrapper.findComponent(PluginHotkeyModalStub).vm.$emit('closed')
    const launchButton = (wrapper) => wrapper.find('button[aria-haspopup="dialog"]')

    it('关闭弹窗后回到详情，只回一次；之后在设置页里自己打开的弹窗关闭后留在设置页', async () => {
      mocks.routeQuery = reactive({ ...fromDetails })
      const wrapper = mountPage({ attachTo: document.body })
      await flushPromises()
      expect(mocks.pluginHotkeyShow).toHaveBeenCalledWith({ pluginId: 'demo-plugin' })
      expect(mocks.routerBack).not.toHaveBeenCalled()

      closeModal(wrapper)
      expect(mocks.routerBack).toHaveBeenCalledTimes(1)
      expect(document.activeElement).not.toBe(launchButton(wrapper).element)
      // 返回还没完成时重复收到关闭通知，不能一次退两页
      closeModal(wrapper)
      expect(mocks.routerBack).toHaveBeenCalledTimes(1)

      await launchButton(wrapper).trigger('click')
      expect(mocks.pluginHotkeyShow).toHaveBeenLastCalledWith(undefined)
      closeModal(wrapper)
      expect(mocks.routerBack).toHaveBeenCalledTimes(1)
      expect(document.activeElement).toBe(launchButton(wrapper).element)
      wrapper.unmount()
    })

    it.each([
      ['冲突弹窗跳来（不带插件）', { openPluginHotkey: 'true' }],
      ['插件参数为空白', { openPluginHotkey: 'true', pluginId: '  ' }]
    ])('%s：关闭后留在设置页，焦点回到入口按钮', async (_name, query) => {
      mocks.routeQuery = reactive({ ...query })
      const wrapper = mountPage({ attachTo: document.body })
      await flushPromises()
      expect(mocks.pluginHotkeyShow).toHaveBeenCalledWith(undefined)
      closeModal(wrapper)
      expect(mocks.routerBack).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(launchButton(wrapper).element)
      wrapper.unmount()
    })

    it('[竞态] 弹窗还开着就切去别的页面：之后关闭弹窗或再回到设置页，都不会被拉回详情', async () => {
      mocks.routeQuery = reactive({ ...fromDetails })
      const active = ref(true)
      const Host = defineComponent({
        components: { KeepAlive, AdvancedSettings },
        setup: () => ({ active }),
        template: '<KeepAlive><AdvancedSettings v-if="active" /></KeepAlive>'
      })
      const wrapper = mountPage({ component: Host })
      await flushPromises()
      const modal = wrapper.findComponent(PluginHotkeyModalStub)
      mocks.pluginHotkeyHide.mockClear()

      active.value = false
      await flushPromises()
      // 弹窗挂在页面外层，离开时不关掉（或数据没读完才弹出来）会盖住别的页面
      expect(mocks.pluginHotkeyHide).toHaveBeenCalledOnce()
      modal.vm.$emit('closed')
      expect(mocks.routerBack).not.toHaveBeenCalled()

      active.value = true
      await flushPromises()
      closeModal(wrapper)
      expect(mocks.routerBack).not.toHaveBeenCalled()

      // 再次从详情页进来时仍然生效
      Object.assign(mocks.routeQuery, fromDetails)
      await flushPromises()
      closeModal(wrapper)
      expect(mocks.routerBack).toHaveBeenCalledTimes(1)
      wrapper.unmount()
    })
  })

  it('常用快捷键表与 MainLayout 的全局绑定一致，每项逐键显示键帽', async () => {
    const wrapper = mountPage()
    await flushPromises()
    await switchTab(wrapper, '快捷键')

    const rows = wrapper.findAll('.setting-item.compact')
    expect(rows.map((r) => r.find('.setting-label').text())).toEqual(
      BUILTIN_SHORTCUT_HINTS.map((item) => item.label)
    )
    rows.forEach((row) => expect(row.findAll('kbd').length).toBeGreaterThan(0))
    const openSettingsRow = rows.find((r) => r.find('.setting-label').text() === '打开设置')
    expect(openSettingsRow?.findAll('kbd').map((k) => k.text())).toEqual(['Ctrl', ','])
    expect(rows.find((r) => r.find('.setting-label').text() === '工作台与悬浮条切换')).toBeUndefined()
    const popoutRow = rows.find((r) => r.find('.setting-label').text() === '弹出为独立常驻窗口')
    expect(popoutRow?.findAll('kbd').map((k) => k.text())).toEqual(['Ctrl', 'Shift', 'P'])
    wrapper.unmount()
  })

  describe('外部路由深链参数联动与异常防御', () => {
    it('支持 ?tab=launcher 直达「悬浮条」Tab，支持 ?tab=hotkey 别名直达「快捷键」Tab，并支持 ?openPluginHotkey&pluginId / ?openPluginFeatureHotkey 自动切 Tab 并弹窗', async () => {
      mocks.routeQuery.tab = 'launcher'
      const wrapper0 = mountPage()
      await flushPromises()
      expect(wrapper0.find('[data-testid="settings-tabs"] .seg-btn.active').text()).toBe('悬浮条')
      expect(wrapper0.find('[data-testid="launcher-display-settings-card"]').exists()).toBe(true)
      wrapper0.unmount()

      mocks.routeQuery = reactive({ tab: 'hotkey' })
      const wrapper1 = mountPage()
      await flushPromises()
      expect(wrapper1.find('[data-testid="settings-tabs"] .seg-btn.active').text()).toBe('快捷键')
      wrapper1.unmount()

      mocks.routeQuery = reactive({ openPluginHotkey: 'true', pluginId: 'demo-plugin' })
      const wrapper2 = mountPage()
      await flushPromises()
      expect(wrapper2.find('[data-testid="settings-tabs"] .seg-btn.active').text()).toBe('快捷键')
      expect(mocks.pluginHotkeyShow).toHaveBeenCalledWith({ pluginId: 'demo-plugin' })
      expect(mocks.routeQuery.openPluginHotkey).toBeUndefined()
      expect(mocks.routeQuery.pluginId).toBeUndefined()
      wrapper2.unmount()

      mocks.routeQuery = reactive({ openPluginFeatureHotkey: 'true' })
      const wrapper3 = mountPage()
      await flushPromises()
      expect(wrapper3.find('[data-testid="settings-tabs"] .seg-btn.active').text()).toBe('快捷键')
      expect(mocks.pluginFeatureHotkeyShow).toHaveBeenCalledTimes(1)
      expect(mocks.routeQuery.openPluginFeatureHotkey).toBeUndefined()
      wrapper3.unmount()
    })

    it('携带 ?manageBundled=calculator 时自动切到「内置插件」Tab 并高亮目标内置插件行', async () => {
      mocks.routeQuery = reactive({ manageBundled: 'calculator' })
      const wrapper = mountPage()
      await flushPromises()

      expect(wrapper.find('[data-testid="settings-tabs"] .seg-btn.active').text()).toBe('内置插件')
      expect(mocks.routeQuery.manageBundled).toBeUndefined()
      const calcRow = wrapper.find('[data-plugin-id="calculator"]')
      expect(calcRow.exists()).toBe(true)
      expect(calcRow.classes()).toContain('is-highlighted')

      // 已处于其它 Tab 后若再次收到 manageBundled 参数，同样切换并聚焦目标行
      await switchTab(wrapper, '常规与外观')
      mocks.routeQuery.manageBundled = 'json-format'
      await flushPromises()
      expect(wrapper.find('[data-testid="settings-tabs"] .seg-btn.active').text()).toBe('内置插件')
      expect(wrapper.find('[data-plugin-id="json-format"]').classes()).toContain('is-highlighted')

      wrapper.unmount()
    })

    it('[破坏性] 非法或原型链污染 ?tab= 参数安全回退到默认「常规与外观」Tab，不报错不白屏', async () => {
      for (const badTab of ['__proto__', 'constructor', 'toString', 'unknown-tab', '', '   ']) {
        mocks.routeQuery = reactive({ tab: badTab })
        const wrapper = mountPage()
        await flushPromises()
        expect(wrapper.find('[data-testid="settings-tabs"] .seg-btn.active').text()).toBe('常规与外观')
        expect(wrapper.findAll('.card-title').map((t) => t.text())).toEqual(['外观', '通用'])
        wrapper.unmount()
      }
    })
  })

  describe('依赖 window.ztools 的设置项', () => {
    let config
    beforeEach(() => {
      config = { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue(true) }
      window.ztools = { config }
    })
    afterEach(() => {
      delete window.ztools
    })

    it('悬浮条无搜索词展示配置：在「悬浮条」Tab 支持切换固定/最近搜索/仅悬浮条及开关三块区域，保存失败回滚', async () => {
      const { _resetLauncherEmptyDisplayForTesting, LAUNCHER_EMPTY_DISPLAY_CONFIG_KEY } = await import('@/utils/launcherEmptyDisplay')
      localStorage.clear()
      _resetLauncherEmptyDisplayForTesting()

      const wrapper = mountPage()
      await flushPromises()
      try {
        expect(wrapper.find('[data-testid="launcher-display-settings-card"]').exists()).toBe(false)
        await switchTab(wrapper, '悬浮条')
        expect(wrapper.find('[data-testid="launcher-display-settings-card"]').exists()).toBe(true)
        // 默认固定模式下展示三块区域开关
        expect(wrapper.find('[data-testid="launcher-pinned-section-row-custom"]').exists()).toBe(true)
        expect(wrapper.find('[data-testid="launcher-pinned-section-row-plugins"]').exists()).toBe(true)
        expect(wrapper.find('[data-testid="launcher-pinned-section-row-actions"]').exists()).toBe(true)
        expect(wrapper.find('[data-testid="launcher-all-sections-off-hint"]').exists()).toBe(false)

        // 依次关闭三块区域后显示「仅显示悬浮条」提示
        for (const sec of ['custom', 'plugins', 'actions']) {
          const sw = wrapper.findComponent(`[data-testid="launcher-pinned-section-switch-${sec}"]`)
          sw.vm.$emit('change', false)
          await flushPromises()
        }
        expect(wrapper.find('[data-testid="launcher-all-sections-off-hint"]').exists()).toBe(true)
        expect(config.set).toHaveBeenLastCalledWith(
          LAUNCHER_EMPTY_DISPLAY_CONFIG_KEY,
          JSON.stringify({ mode: 'pinned', sections: { custom: false, plugins: false, actions: false } }),
          true,
          'user_settings.json'
        )

        // 切换到「最近搜索」模式后隐藏固定三栏开关
        const modeBtns = wrapper.findAll('[data-testid="launcher-empty-mode-segmented"] .seg-btn')
        expect(modeBtns.map((b) => b.text())).toEqual(['固定面板', '最近搜索', '仅悬浮条'])
        await modeBtns[1].trigger('click')
        await flushPromises()
        expect(wrapper.find('[data-testid="launcher-pinned-section-row-custom"]').exists()).toBe(false)
        expect(config.set).toHaveBeenLastCalledWith(
          LAUNCHER_EMPTY_DISPLAY_CONFIG_KEY,
          JSON.stringify({ mode: 'recent', sections: { custom: false, plugins: false, actions: false } }),
          true,
          'user_settings.json'
        )

        // 保存失败时报错提示并保持原值
        config.set.mockRejectedValueOnce(new Error('write denied'))
        await modeBtns[2].trigger('click')
        await flushPromises()
        expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('write denied'))
        expect(modeBtns[1].classes()).toContain('active')
      } finally {
        wrapper.unmount()
        localStorage.clear()
        _resetLauncherEmptyDisplayForTesting()
      }
    })

    it('超级面板设置区块已删除：所有 Tab 下均不渲染相关设置，也不读写 super_panel 配置', async () => {
      const wrapper = mountPage()
      await flushPromises()
      for (const tabLabel of ['常规与外观', '悬浮条', '快捷键', '内置插件', '隐私与权限', '工具与存储']) {
        await switchTab(wrapper, tabLabel)
        for (const text of ['超级面板', '鼠标热键', '面板位置', '面板大小', '默认标签', '最近使用数量', '快捷方式设置']) {
          expect(wrapper.text()).not.toContain(text)
        }
      }
      expect(config.get).not.toHaveBeenCalledWith('super_panel')
      expect(config.set).not.toHaveBeenCalledWith('super_panel', expect.anything())
      wrapper.unmount()
    })

    it('全局唤醒已关闭（空串）时在「快捷键」Tab 显示「点击设置」', async () => {
      api.getHotkey.mockResolvedValue('')
      const wrapper = mountPage()
      await flushPromises()
      await switchTab(wrapper, '快捷键')
      expect(wrapper.find('.hotkey-item .no-hotkey').text()).toBe('点击设置')
      expect(api.setHotkey).not.toHaveBeenCalled()
      wrapper.unmount()
    })

    it('[破坏性] 读取唤醒快捷键失败时提示错误，其余设置照常加载，且不会把唤醒快捷键当成已关闭', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      api.getHotkey.mockRejectedValue(new Error('IPC 超时'))
      const wrapper = mountPage()
      await flushPromises()
      expect(mocks.error).toHaveBeenCalledWith('读取全局唤醒快捷键失败')
      expect(mocks.getShowTrayIcon).toHaveBeenCalled()
      await switchTab(wrapper, '快捷键')
      expect(wrapper.find('.hotkey-item .no-hotkey').exists()).toBe(false)
      spy.mockRestore()
      wrapper.unmount()
    })

    it('macOS 与 Windows 开发版均禁用开机自启开关并说明原因，不读取也不写入；正式版照常读取', async () => {
      for (const isMac of [true, false]) {
        mocks.isMac = isMac
        window.ztools.sys = { isDev: vi.fn().mockResolvedValue(true) }
        api.getAutostart.mockClear()
        const dev = mountPage()
        await flushPromises()
        expect(dev.find('[data-testid="autostart-status"]').text()).toContain('开发版不支持开机启动')
        expect(dev.findComponent('[data-testid="autostart-switch"]').attributes('disabled')).toBe('true')
        expect(api.getAutostart).not.toHaveBeenCalled()
        dev.unmount()

        window.ztools.sys.isDev.mockResolvedValue(false)
        const packaged = mountPage()
        await flushPromises()
        expect(api.getAutostart).toHaveBeenCalled()
        expect(packaged.findComponent('[data-testid="autostart-switch"]').attributes('disabled')).toBe('false')
        packaged.unmount()
      }
      mocks.isMac = false
    })

    it('[破坏性] Windows 自启动被系统禁用时展示提示；关闭后回读仍为开启时弹出失败提示而非假成功', async () => {
      mocks.isMac = false
      window.ztools.sys = { isDev: vi.fn().mockResolvedValue(false) }
      api.getAutostart.mockResolvedValue(false)
      config.get.mockImplementation((key) =>
        key === 'system.autostartStatus' ? Promise.resolve('disabled-by-system') : Promise.resolve(null)
      )

      const disabledWrapper = mountPage()
      await flushPromises()
      expect(disabledWrapper.find('[data-testid="autostart-status"]').text()).toContain('已在 Windows 启动项设置中被系统禁用')
      disabledWrapper.unmount()

      // 模拟底层返回 true 但回读仍处于开启态：必须弹 error 且开关恢复为开启态，不能弹 success
      mocks.success.mockClear()
      mocks.error.mockClear()
      api.getAutostart.mockResolvedValue(true)
      api.setAutostart.mockResolvedValue(true)
      config.get.mockImplementation((key) =>
        key === 'system.autostartStatus' ? Promise.resolve('enabled') : Promise.resolve(null)
      )

      const stuckWrapper = mountPage()
      await flushPromises()
      await stuckWrapper.findComponent('[data-testid="autostart-switch"]').vm.$emit('change', false)
      await flushPromises()

      expect(api.setAutostart).toHaveBeenCalledWith(false)
      expect(mocks.success).not.toHaveBeenCalled()
      expect(mocks.error).toHaveBeenCalledWith('登录启动设置未保存，请检查当前系统状态')
      stuckWrapper.unmount()
    })

    it('快捷键录入框：录入 Alt+Space 时阻止事件冒泡，且切换 Tab 时自动中止未完成的快捷键录入', async () => {
      window.ztools.sys = { getInfo: vi.fn().mockResolvedValue({ platform: 'windows' }) }
      window.ztools.trigger = {
        list: vi.fn().mockResolvedValue([]),
        register: vi.fn().mockResolvedValue({ success: true, triggerId: 'global_wake_hotkey' })
      }
      const windowKeydownSpy = vi.fn()
      window.addEventListener('keydown', windowKeydownSpy)
      try {
        const wrapper = mountPage()
        await flushPromises()
        await switchTab(wrapper, '快捷键')

        const wakeRecorder = wrapper.find('.hotkey-item .hotkey-recorder')
        await wakeRecorder.trigger('click')
        expect(wakeRecorder.classes()).toContain('recording')

        // 未完成录入直接切走 Tab，再切回时录制状态必须已被清理
        await switchTab(wrapper, '常规与外观')
        await switchTab(wrapper, '快捷键')
        expect(wrapper.find('.hotkey-item .hotkey-recorder').classes()).not.toContain('recording')

        const wakeRecorderAgain = wrapper.find('.hotkey-item .hotkey-recorder')
        await wakeRecorderAgain.trigger('click')
        const wakeInput = wakeRecorderAgain.find('input.hotkey-hidden-input')
        await wakeInput.trigger('keydown', { key: ' ', code: 'Space', altKey: true })
        await flushPromises()
        expect(windowKeydownSpy).not.toHaveBeenCalled()
        expect(api.setHotkey).toHaveBeenCalledWith('Alt+Space')
        // 快捷键 Tab 包含 1 个单一「全局唤醒快捷键」录入框 + 5 个可编辑常用快捷键录入框（不再展示独立悬浮条快捷键，Esc 保持只读）
        expect(wrapper.findAll('.hotkey-recorder')).toHaveLength(6)
        expect(wrapper.find('[data-testid="launcher-hotkey-setting"]').exists()).toBe(false)
        expect(wrapper.find('[data-testid="common-shortcut-row-back"] .hotkey-recorder').exists()).toBe(false)
        wrapper.unmount()
      } finally {
        window.removeEventListener('keydown', windowKeydownSpy)
      }
    })

    it('[破坏性] 初始化异步加载未完成即卸载组件时，监听器对称注销且不触发残留深链弹窗', async () => {
      let resolveSysInfo
      window.ztools.sys = {
        getInfo: vi.fn(() => new Promise((resolve) => { resolveSysInfo = resolve }))
      }
      mocks.routeQuery = reactive({ openPluginHotkey: 'true' })
      const addSpy = vi.spyOn(window, 'addEventListener')
      const removeSpy = vi.spyOn(window, 'removeEventListener')
      try {
        const wrapper = mountPage()
        expect(resolveSysInfo).toBeTypeOf('function')
        wrapper.unmount()
        resolveSysInfo({ platform: 'windows' })
        await flushPromises()

        const addedHandler = addSpy.mock.calls.find(([type]) => type === 'ztools-settings-changed')?.[1]
        const removedHandler = removeSpy.mock.calls.find(([type]) => type === 'ztools-settings-changed')?.[1]
        expect(addedHandler).toBeTypeOf('function')
        expect(removedHandler).toBe(addedHandler)
        expect(mocks.pluginHotkeyShow).not.toHaveBeenCalled()
      } finally {
        addSpy.mockRestore()
        removeSpy.mockRestore()
      }
    })

    it('全局唤醒快捷键支持「恢复默认」与双向冲突预检，保存后刷新托盘并支持壳层保留提醒', async () => {
      api.getHotkey.mockResolvedValue('Ctrl+Shift+Z')
      const checkConflictMock = vi.fn().mockResolvedValue({ hasConflict: false, conflicts: [] })
      const reloadHotkeysMock = vi.fn().mockResolvedValue(true)
      window.ztools.sys = {
        getInfo: vi.fn().mockResolvedValue({ platform: 'windows' }),
        reloadHotkeys: reloadHotkeysMock
      }
      window.ztools.trigger = {
        list: vi.fn().mockResolvedValue([]),
        register: vi.fn().mockResolvedValue({ success: true, data: { triggerId: 'global_wake_hotkey' } }),
        unregister: vi.fn().mockResolvedValue({ success: true }),
        checkConflict: checkConflictMock
      }

      const wrapper = mountPage({ attachTo: document.body })
      await flushPromises()
      await switchTab(wrapper, '快捷键')

      // 1. 双向冲突预检命中时阻止保存、不覆盖已配置热键并提示冲突目标
      checkConflictMock.mockResolvedValueOnce({
        hasConflict: true,
        conflicts: [{ pluginId: 'demo', pluginName: '截图工具' }]
      })
      await wrapper.find('.hotkey-item .hotkey-recorder').trigger('click')
      await wrapper.find('.hotkey-item input.hotkey-hidden-input').trigger('keydown', { key: 'A', ctrlKey: true, altKey: true })
      await flushPromises()
      expect(checkConflictMock).toHaveBeenCalledWith('Ctrl+Alt+A', 'system', 'global_wake_hotkey')
      expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('截图工具'))
      expect(api.setHotkey).not.toHaveBeenCalledWith('Ctrl+Alt+A')

      // 2. 命中壳层保留快捷键时允许保存，但给出温和 warning 提示并调用 reloadHotkeys
      await wrapper.find('.hotkey-item .hotkey-recorder').trigger('click')
      await wrapper.find('.hotkey-item input.hotkey-hidden-input').trigger('keydown', { key: 'B', ctrlKey: true })
      await flushPromises()
      expect(api.setHotkey).toHaveBeenCalledWith('Ctrl+B')
      expect(reloadHotkeysMock).toHaveBeenCalled()
      expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('展开 / 收起侧栏'))

      // 3. 点击「恢复默认」恢复为 Alt+Space 并再次刷新托盘
      const restoreBtn = wrapper.find('[data-testid="restore-default-wake-hotkey"]')
      expect(restoreBtn.exists()).toBe(true)
      expect(restoreBtn.attributes('disabled')).toBeUndefined()
      await restoreBtn.trigger('click')
      await flushPromises()
      expect(checkConflictMock).toHaveBeenLastCalledWith('Alt+Space', 'system', 'global_wake_hotkey')
      expect(api.setHotkey).toHaveBeenLastCalledWith('Alt+Space')
      expect(reloadHotkeysMock).toHaveBeenCalledTimes(2)
      expect(restoreBtn.attributes('disabled')).toBeDefined()

      // 4. Esc 取消录入后焦点自动归还外层 .hotkey-recorder 容器而非停在隐藏 input
      const recorder = wrapper.find('.hotkey-item .hotkey-recorder')
      const hiddenInput = wrapper.find('.hotkey-item input.hotkey-hidden-input')
      await recorder.trigger('click')
      await flushPromises()
      expect(document.activeElement).toBe(hiddenInput.element)
      await hiddenInput.trigger('keydown', { key: 'Escape' })
      await flushPromises()
      expect(recorder.classes()).not.toContain('recording')
      expect(document.activeElement).toBe(recorder.element)

      wrapper.unmount()
    })

    it('Windows 原生双模拓展设置：仅支持双按/鼠标的宿主展示鼠标快捷唤醒（无右键单击）、200~500ms 阈值与全屏免打扰开关', async () => {
      // 1. macOS（无能力标识）隐藏相关设置
      window.ztools.sys = { getInfo: vi.fn().mockResolvedValue({ platform: 'macos', supportsDoubleModifierHotkeys: false, supportsMouseTriggers: false }) }
      window.ztools.trigger = { list: vi.fn().mockResolvedValue([]) }
      const macWrapper = mountPage()
      await flushPromises()
      await switchTab(macWrapper, '快捷键')
      expect(macWrapper.find('[data-testid="mouse-wake-select"]').exists()).toBe(false)
      expect(macWrapper.find('[data-testid="fullscreen-dnd-switch"]').exists()).toBe(false)
      macWrapper.unmount()

      // 2. Windows 真实宿主展示完整拓展并联动保存 mouse_wake_hook 与全屏免打扰
      const registerMock = vi.fn().mockResolvedValue({ success: true, data: { triggerId: 'mouse_wake_hook' } })
      const reloadHotkeysMock = vi.fn().mockResolvedValue(true)
      const triggerListMock = vi.fn().mockResolvedValue([
        {
          id: 'mouse_wake_hook',
          pluginId: 'system',
          type: 'hook',
          enabled: true,
          config: { kind: 'mouse', button: 'middle', action: 'long', longPressMs: 350, fullscreenDnd: false },
          action: { mode: 'builtin', target: 'toggle_main_window', params: {} }
        }
      ])
      window.ztools.sys = {
        getInfo: vi.fn().mockResolvedValue({
          platform: 'windows',
          supportsDoubleModifierHotkeys: true,
          supportsMouseTriggers: true
        }),
        reloadHotkeys: reloadHotkeysMock
      }
      window.ztools.trigger = {
        list: triggerListMock,
        register: registerMock,
        unregister: vi.fn().mockResolvedValue({ success: true })
      }

      const winWrapper = mountPage({
        stubs: {
          'a-select': {
            props: ['value', 'options', 'disabled'],
            emits: ['update:value', 'change'],
            template:
              '<select :value="value" :disabled="disabled" @change="$emit(\'update:value\', $event.target.value); $emit(\'change\', $event.target.value)"><option v-for="opt in options" :key="opt.value" :value="opt.value">{{ opt.label }}</option></select>'
          }
        }
      })
      await flushPromises()
      await switchTab(winWrapper, '快捷键')

      const mouseSelect = winWrapper.findComponent('[data-testid="mouse-wake-select"]')
      expect(mouseSelect.exists()).toBe(true)
      expect(MOUSE_WAKE_OPTIONS.some((opt) => opt.value === 'right:press')).toBe(false)
      expect(winWrapper.find('[data-testid="mouse-long-press-slider"]').exists()).toBe(true)
      expect(winWrapper.text()).toContain('350 ms')

      // 切换全屏免打扰开关
      const dndSwitch = winWrapper.findComponent('[data-testid="fullscreen-dnd-switch"]')
      expect(dndSwitch.exists()).toBe(true)
      await dndSwitch.vm.$emit('change', true)
      await flushPromises()

      expect(registerMock).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'mouse_wake_hook',
          type: 'hook',
          config: expect.objectContaining({ kind: 'mouse', button: 'middle', action: 'long', longPressMs: 350, fullscreenDnd: true })
        })
      )
      expect(reloadHotkeysMock).toHaveBeenCalled()

      winWrapper.unmount()
    })

    it('常规与外观页提供界面语言选择项，切换为 English 后即时刷新设置页文案并持久化', async () => {
      const configSet = vi.fn().mockResolvedValue(true)
      global.window.ztools = {
        config: { get: vi.fn().mockResolvedValue(null), set: configSet }
      }
      const wrapper = mountPage()
      await flushPromises()

      expect(wrapper.find('.page-title').text()).toBe('设置')
      const localeSelect = wrapper.findComponent('[data-testid="locale-select"]')
      expect(localeSelect.exists()).toBe(true)

      await localeSelect.vm.$emit('update:value', 'en-US')
      await flushPromises()

      expect(configSet).toHaveBeenCalledWith('ui.locale', 'en-US', true, 'user_settings.json')
      expect(wrapper.find('.page-title').text()).toBe('Settings')
      expect(wrapper.findAll('[data-testid="settings-tabs"] .seg-btn').slice(0, 2).map((b) => b.text())).toEqual([
        'General & Appearance',
        'Launcher'
      ])

      wrapper.unmount()
    })

    it('单一全局唤醒快捷键与底层 TriggerService 真实注册态对齐：未生效时展示警告，同步失败时回滚配置与界面', async () => {
      api.getHotkey.mockResolvedValue('Alt+Space')
      const checkConflictMock = vi.fn().mockResolvedValue({ data: { hasConflict: false, conflicts: [] } })
      const registerMock = vi.fn()
        .mockRejectedValueOnce(new Error('操作系统拒绝注册'))
        .mockResolvedValue({ success: true, data: { triggerId: 'global_wake_hotkey' } })
      const listMock = vi.fn().mockResolvedValue([
        {
          id: 'global_wake_hotkey',
          pluginId: 'system',
          type: 'hotkey',
          enabled: true,
          effectiveEnabled: false,
          config: { key: 'Ctrl+Space' },
          action: { mode: 'builtin', target: 'toggle_main_window', params: {} }
        }
      ])
      window.ztools = {
        sys: {
          getInfo: vi.fn().mockResolvedValue({ platform: 'windows', supportsDoubleModifierHotkeys: false, supportsMouseTriggers: false }),
          reloadHotkeys: vi.fn().mockResolvedValue(true)
        },
        trigger: {
          list: listMock,
          register: registerMock,
          unregister: vi.fn().mockResolvedValue({ success: true }),
          checkConflict: checkConflictMock
        }
      }

      const wrapper = mountPage({ attachTo: document.body })
      await flushPromises()
      await switchTab(wrapper, '快捷键')

      // 1. 不再展示独立悬浮条快捷键，改由「默认呼出形态」与单一全局唤醒快捷键配合
      expect(wrapper.find('[data-testid="launcher-hotkey-setting"]').exists()).toBe(false)
      expect(wrapper.find('[data-testid="wake-preference-setting"]').exists()).toBe(true)

      // 2. 以 TriggerService 真实键位 Ctrl+Space 对齐展示，且 effectiveEnabled=false 时显式提示未生效
      expect(wrapper.find('.hotkey-item .hotkey-recorder').text()).toContain('Ctrl')
      expect(wrapper.find('[data-testid="wake-hotkey-inactive-hint"]').exists()).toBe(true)

      // 3. 录制新热键注册失败时，必须回滚界面与 hotkey.global 配置为旧键 Ctrl+Space，且文案准确无误导
      const recorder = wrapper.find('.hotkey-item .hotkey-recorder')
      const hiddenInput = wrapper.find('.hotkey-item input.hotkey-hidden-input')
      await recorder.trigger('click')
      await flushPromises()
      await hiddenInput.trigger('keydown', { key: 'l', code: 'KeyL', ctrlKey: true, altKey: true })
      await flushPromises()
      expect(api.setHotkey).toHaveBeenCalledWith('Ctrl+Alt+L')
      expect(api.setHotkey).toHaveBeenLastCalledWith('Ctrl+Space')
      expect(mocks.error).toHaveBeenCalledTimes(1)
      const firstErrorText = mocks.error.mock.calls[0][0]
      expect(firstErrorText).toContain('全局唤醒快捷键修改失败')
      expect(firstErrorText).not.toContain('设置已保存')
      expect(firstErrorText).toContain('已保留原快捷键')
      expect(firstErrorText).toContain('请更换其他组合键')
      expect(wrapper.find('[data-testid="wake-hotkey-inactive-hint"]').exists()).toBe(true)

      // 4. 再次录制有效热键注册成功后，清除未生效警告提示
      await recorder.trigger('click')
      await flushPromises()
      await hiddenInput.trigger('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true })
      await flushPromises()
      expect(api.setHotkey).toHaveBeenLastCalledWith('Ctrl+Alt+K')
      expect(wrapper.find('[data-testid="wake-hotkey-inactive-hint"]').exists()).toBe(false)

      wrapper.unmount()
    })

    it('全局唤醒快捷键注册被系统占用时：按双按能力、有无原键、回滚失败与 en-US 精准展示无矛盾提示', async () => {
      const checkConflictMock = vi.fn().mockResolvedValue({ data: { hasConflict: false, conflicts: [] } })

      // 场景 A：Windows 支持双击修饰键、原快捷键恢复成功 → 引导尝试双击 Alt
      api.getHotkey.mockResolvedValue('Alt+Space')
      window.ztools = {
        sys: {
          getInfo: vi.fn().mockResolvedValue({
            platform: 'windows',
            supportsDoubleModifierHotkeys: true,
            supportsMouseTriggers: false
          }),
          reloadHotkeys: vi.fn().mockResolvedValue(true)
        },
        trigger: {
          list: vi.fn().mockResolvedValue([
            {
              id: 'global_wake_hotkey',
              pluginId: 'system',
              type: 'hotkey',
              enabled: true,
              effectiveEnabled: true,
              config: { key: 'Alt+Space' },
              action: { mode: 'builtin', target: 'toggle_main_window', params: {} }
            }
          ]),
          register: vi.fn()
            .mockResolvedValueOnce({ success: false, error: '该快捷键可能已被系统或其他程序占用，无法注册' })
            .mockResolvedValueOnce({ success: true, data: { triggerId: 'global_wake_hotkey' } }),
          unregister: vi.fn().mockResolvedValue({ success: true }),
          checkConflict: checkConflictMock
        }
      }

      const wrapperA = mountPage({ attachTo: document.body })
      await flushPromises()
      await switchTab(wrapperA, '快捷键')
      await wrapperA.find('.hotkey-item .hotkey-recorder').trigger('click')
      await flushPromises()
      await wrapperA.find('.hotkey-item input.hotkey-hidden-input').trigger('keydown', { key: 'q', code: 'KeyQ', altKey: true })
      await flushPromises()
      expect(mocks.error).toHaveBeenLastCalledWith(
        '全局唤醒快捷键修改失败：该快捷键可能已被系统或其他程序占用，无法注册，已保留原快捷键。请更换其他组合键，或尝试双击 Alt。'
      )
      wrapperA.unmount()

      // 场景 B：恢复原快捷键也失败（rollbackFailed=true）→ 不误报「已保留原快捷键」
      mocks.error.mockClear()
      window.ztools.trigger.register = vi.fn()
        .mockResolvedValueOnce({ success: false, error: '该快捷键可能已被系统或其他程序占用，无法注册' })
        .mockResolvedValueOnce({ success: false, error: '恢复失败' })

      const wrapperB = mountPage({ attachTo: document.body })
      await flushPromises()
      await switchTab(wrapperB, '快捷键')
      await wrapperB.find('.hotkey-item .hotkey-recorder').trigger('click')
      await flushPromises()
      await wrapperB.find('.hotkey-item input.hotkey-hidden-input').trigger('keydown', { key: 'q', code: 'KeyQ', altKey: true })
      await flushPromises()
      const rollbackFailText = mocks.error.mock.calls[0][0]
      expect(rollbackFailText).toContain('恢复原快捷键也失败')
      expect(rollbackFailText).not.toContain('已保留原快捷键')
      wrapperB.unmount()

      // 场景 C：原本已关闭全局唤醒（无原快捷键）时注册失败，且切换 en-US 无中文标点混入
      mocks.error.mockClear()
      setI18nLocale('en-US')
      api.getHotkey.mockResolvedValue('')
      window.ztools.trigger.list = vi.fn().mockResolvedValue([])
      window.ztools.trigger.register = vi.fn().mockResolvedValue({
        success: false,
        error: 'This shortcut may already be in use by the system or another app and cannot be registered'
      })

      const wrapperC = mountPage({ attachTo: document.body })
      await flushPromises()
      await switchTab(wrapperC, 'Shortcuts')
      await wrapperC.find('.hotkey-item .hotkey-recorder').trigger('click')
      await flushPromises()
      await wrapperC.find('.hotkey-item input.hotkey-hidden-input').trigger('keydown', { key: 'q', code: 'KeyQ', altKey: true })
      await flushPromises()
      const enErrorText = mocks.error.mock.calls[0][0]
      expect(enErrorText).toBe(
        'Failed to update global wake hotkey: This shortcut may already be in use by the system or another app and cannot be registered. Please try another key combination or Double Alt.'
      )
      expect(enErrorText).not.toContain('previous hotkey was kept')
      expect(enErrorText).not.toMatch(/[：。；]/)
      wrapperC.unmount()
    })

    it('[性能与生命周期] 挂载时只调用一次 trigger.list() 供三方复用，失活期间忽略 ztools-settings-changed 与查询参数变化', async () => {
      const { KeepAlive, ref } = await import('vue')
      const listMock = vi.fn().mockResolvedValue([
        {
          id: 'plugin_hotkey_demo',
          pluginId: 'demo',
          type: 'hotkey',
          enabled: true,
          config: { key: 'Alt+D' },
          action: { mode: 'window', target: 'demo', params: {} }
        }
      ])
      window.ztools = {
        config: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue(true) },
        sys: { getInfo: vi.fn().mockResolvedValue({ platform: 'windows' }) },
        trigger: { list: listMock }
      }

      const active = ref(true)
      const Host = defineComponent({
        components: { KeepAlive, AdvancedSettings },
        setup: () => ({ active }),
        template: '<KeepAlive><AdvancedSettings v-if="active" /></KeepAlive>'
      })
      const wrapper = mount(Host, {
        global: {
          stubs: {
            ScreenPermissionPanel: true,
            PluginHotkeyModal: PluginHotkeyModalStub,
            PluginFeatureHotkeyModal: PluginFeatureHotkeyModalStub,
            CustomQuickLaunchHotkeyModal: CustomQuickLaunchHotkeyModalStub,
            'a-switch': true,
            'a-select': true,
            'a-slider': true
          }
        }
      })
      try {
        await flushPromises()
        // loadTriggerWakePreferences + loadPluginHotkeyCount + loadPluginFeatureHotkeyCount 共享单次 trigger.list()
        expect(listMock).toHaveBeenCalledTimes(1)

        // 失活期间忽略 ztools-settings-changed 与 route.query 变化
        active.value = false
        await flushPromises()
        api.getHotkey.mockClear()
        window.dispatchEvent(new Event('ztools-settings-changed'))
        mocks.routeQuery.openPluginHotkey = 'true'
        await flushPromises()
        expect(api.getHotkey).not.toHaveBeenCalled()
        expect(mocks.pluginHotkeyShow).not.toHaveBeenCalled()

        // 重新激活后恢复刷新与深链消费，且同样只调一次 trigger.list()
        listMock.mockClear()
        active.value = true
        await flushPromises()
        expect(listMock).toHaveBeenCalledTimes(1)
        expect(mocks.pluginHotkeyShow).toHaveBeenCalledTimes(1)
      } finally {
        wrapper.unmount()
      }
    })

    it('常用快捷键：除 Esc 外 5 项均支持录制修改、清空与一键恢复默认，同组冲突被拦截', async () => {
      _resetShellShortcutsForTesting()
      const savedConfigs = new Map()
      const reloadHotkeysMock = vi.fn().mockResolvedValue({ success: true })
      window.ztools = {
        sys: {
          getInfo: vi.fn().mockResolvedValue({ platform: 'windows' }),
          reloadHotkeys: reloadHotkeysMock
        },
        config: {
          get: vi.fn(async (path, fallback) => (savedConfigs.has(path) ? savedConfigs.get(path) : fallback)),
          set: vi.fn(async (path, value) => {
            savedConfigs.set(path, value)
            return true
          })
        },
        trigger: { list: vi.fn().mockResolvedValue([]) }
      }

      const wrapper = mountPage({ attachTo: document.body })
      await flushPromises()
      await switchTab(wrapper, '快捷键')

      try {
        // 1. Esc（返回上一级 / 主页）保持只读，无录入框与清空按钮
        const backRow = wrapper.find('[data-testid="common-shortcut-row-back"]')
        expect(backRow.find('.hotkey-recorder').exists()).toBe(false)
        expect(backRow.find('.clear-btn').exists()).toBe(false)
        expect(backRow.findAll('kbd').map((k) => k.text())).toEqual(['Esc'])

        const restoreBtn = wrapper.find('[data-testid="restore-default-shell-shortcuts"]')
        expect(restoreBtn.attributes('disabled')).toBeDefined()

        // 2. 聚焦搜索录制为与动作面板冲突的 Ctrl+K：被拦截且值不变
        const focusRow = wrapper.find('[data-testid="common-shortcut-row-focus-search"]')
        await focusRow.find('.hotkey-recorder').trigger('click')
        await flushPromises()
        await focusRow.find('input.hotkey-hidden-input').trigger('keydown', { key: 'k', code: 'KeyK', ctrlKey: true })
        await flushPromises()
        expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('动作面板'))
        expect(SHELL_SHORTCUTS.FOCUS_SEARCH).toBe('Ctrl+F')

        // 3. 聚焦搜索修改为 Ctrl+J：写入 user_settings.json 且刷新宿主热键菜单
        await focusRow.find('.hotkey-recorder').trigger('click')
        await flushPromises()
        await focusRow.find('input.hotkey-hidden-input').trigger('keydown', { key: 'j', code: 'KeyJ', ctrlKey: true })
        await flushPromises()
        expect(SHELL_SHORTCUTS.FOCUS_SEARCH).toBe('Ctrl+J')
        expect(focusRow.findAll('kbd').map((k) => k.text())).toEqual(['Ctrl', 'J'])
        expect(restoreBtn.attributes('disabled')).toBeUndefined()
        expect(reloadHotkeysMock).toHaveBeenCalled()

        // 4. 点击清空按钮清空「打开设置」快捷键：显示「未设置」且值为空串
        const settingsRow = wrapper.find('[data-testid="common-shortcut-row-open-settings"]')
        await settingsRow.find('.clear-btn').trigger('click')
        await flushPromises()
        expect(SHELL_SHORTCUTS.OPEN_SETTINGS).toBe('')
        expect(settingsRow.findAll('kbd')).toHaveLength(0)
        expect(settingsRow.text()).toContain('未设置')

        // 5. 清空后可以重新录入默认逗号组合 Ctrl+,
        await settingsRow.find('.hotkey-recorder').trigger('click')
        await flushPromises()
        await settingsRow.find('input.hotkey-hidden-input').trigger('keydown', { key: ',', code: 'Comma', ctrlKey: true })
        await flushPromises()
        expect(SHELL_SHORTCUTS.OPEN_SETTINGS).toBe('Ctrl+,')
        expect(settingsRow.findAll('kbd').map((k) => k.text())).toEqual(['Ctrl', ','])

        // 6. 点击「恢复默认」还原全部常用快捷键
        await restoreBtn.trigger('click')
        await flushPromises()
        expect(SHELL_SHORTCUTS.FOCUS_SEARCH).toBe('Ctrl+F')
        expect(SHELL_SHORTCUTS.OPEN_SETTINGS).toBe('Ctrl+,')
        expect(restoreBtn.attributes('disabled')).toBeDefined()
      } finally {
        wrapper.unmount()
        _resetShellShortcutsForTesting()
      }
    })

    it('单次 trigger.list() 同步计算自定义快捷项已配置数量并在弹窗更新后同步', async () => {
      window.ztools = {
        config: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue(true) },
        sys: { getInfo: vi.fn().mockResolvedValue({ platform: 'windows' }) },
        trigger: {
          list: vi.fn().mockResolvedValue([
            {
              id: 'custom_pin:1111222233334444',
              pluginId: 'system',
              type: 'hotkey',
              enabled: true,
              effectiveEnabled: true,
              config: { key: 'Ctrl+Alt+V' },
              action: {
                mode: 'builtin',
                target: 'open_pinned_custom',
                params: { pinKey: 'file:c:\\code.exe', label: 'VS Code' }
              }
            }
          ])
        }
      }
      const wrapper = mountPage()
      try {
        await flushPromises()
        await switchTab(wrapper, '快捷键')
        const customBtn = wrapper.find('[data-testid="custom-quick-launch-shortcut-btn"]')
        expect(customBtn.exists()).toBe(true)
        expect(customBtn.text()).toContain('已配置 1 个快捷键')
        expect(window.ztools.trigger.list).toHaveBeenCalledTimes(1)

        wrapper.findComponent(CustomQuickLaunchHotkeyModalStub).vm.$emit('update:count', 3)
        await flushPromises()
        expect(customBtn.text()).toContain('已配置 3 个快捷键')
      } finally {
        wrapper.unmount()
      }
    })
  })
})
