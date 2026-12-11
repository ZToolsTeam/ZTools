import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn()
}))

let capturedAntdTheme = null

vi.mock('ant-design-vue', () => ({
  ConfigProvider: defineComponent({
    name: 'ConfigProvider',
    props: {
      locale: { type: Object, default: null },
      theme: { type: Object, default: null }
    },
    setup(props, { slots }) {
      return () => {
        capturedAntdTheme = props.theme
        return h('div', { 'data-testid': 'antd-config-provider' }, slots.default?.())
      }
    }
  }),
  theme: {
    darkAlgorithm: 'dark-algo',
    defaultAlgorithm: 'light-algo'
  }
}))

vi.mock('@/composables/useToast', () => ({
  useToast: () => toastMocks
}))

import ThemeProvider from '@/components/ThemeProvider.vue'
import AppearanceSettings from '../AppearanceSettings.vue'
import { useThemeStore } from '@/stores/theme'
import { registerThemeScheme, unregisterThemeScheme } from '@/themes/registry'
import { setI18nLocale } from '@/i18n'

beforeEach(() => {
  setI18nLocale('zh-CN')
})

function mountAppearanceIntegration() {
  const Root = defineComponent({
    components: { ThemeProvider, AppearanceSettings },
    template: '<ThemeProvider><AppearanceSettings /></ThemeProvider>'
  })
  return mount(Root)
}

describe('AppearanceSettings × ThemeProvider × useThemeStore 多主题色集成测试', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    capturedAntdTheme = null
    document.documentElement.classList.remove('dark')
    delete document.documentElement.dataset.accent
    delete document.documentElement.dataset.scheme
    Object.values(toastMocks).forEach((fn) => fn.mockReset())
    global.window.ztools = undefined
  })

  afterEach(() => {
    vi.clearAllMocks()
    global.window.ztools = undefined
  })

  it('固定渲染 6 款预设主题色且不提供自定义取色器，切换后打通持久化、DOM 属性与 Ant Design Token', async () => {
    const configSet = vi.fn().mockResolvedValue(true)
    const configGet = vi.fn().mockResolvedValue(null)
    global.window.ztools = {
      config: { get: configGet, set: configSet },
      sys: { getInfo: vi.fn().mockResolvedValue({ darkMode: false }) }
    }

    const themeStore = useThemeStore()
    await themeStore.init()

    const wrapper = mountAppearanceIntegration()
    await flushPromises()

    // 验证仅渲染固定 6 款主题色且无任何取色器控件
    const accentButtons = wrapper.findAll('.accent-btn')
    expect(accentButtons.map((b) => b.text())).toEqual([
      '余烬橙', '冰川蓝', '松石翠', '星云紫', '绯樱红', '钛金灰'
    ])
    expect(wrapper.find('input[type="color"]').exists()).toBe(false)
    expect(capturedAntdTheme?.token?.colorPrimary).toBe('#f0582a')

    // 重复点击当前已选中的余烬橙，不触发冗余 IPC 写入
    await wrapper.find('[data-testid="accent-option-ember"]').trigger('click')
    await flushPromises()
    expect(configSet).not.toHaveBeenCalled()

    // 点击切换到冰川蓝：持久化 + DOM 属性 + Ant Design Token 联动更新
    await wrapper.find('[data-testid="accent-option-glacier"]').trigger('click')
    await flushPromises()
    expect(configSet).toHaveBeenCalledWith('ui.accent', 'glacier', true, 'user_settings.json')
    expect(themeStore.accent).toBe('glacier')
    expect(document.documentElement.dataset.accent).toBe('glacier')
    expect(wrapper.find('[data-testid="accent-option-glacier"]').attributes('aria-checked')).toBe('true')
    await vi.waitFor(() => {
      expect(capturedAntdTheme?.token?.colorPrimary).toBe('#2563eb')
      expect(capturedAntdTheme?.token?.colorBgBase).toBe('#f2f5f8')
    })

    // 切换到深色 + 钛金灰：验证实心主按钮填充色与反白深墨文字对比度联动
    await wrapper.findAll('.theme-btn').find((b) => b.text() === '深色').trigger('click')
    await wrapper.find('[data-testid="accent-option-mono"]').trigger('click')
    await flushPromises()
    await vi.waitFor(() => {
      expect(capturedAntdTheme?.token?.colorPrimary).toBe('#f4f4f5')
      expect(capturedAntdTheme?.token?.colorTextLightSolid).toBe('#09090b')
      expect(capturedAntdTheme?.token?.colorBgBase).toBe('#09090b')
    })

    wrapper.unmount()
  })

  it('[故障注入] 宿主保存主题色失败时提示错误并保持原有选中状态与配色不变', async () => {
    const configSet = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
    global.window.ztools = {
      config: { get: vi.fn().mockResolvedValue(null), set: configSet }
    }

    const wrapper = mountAppearanceIntegration()
    await flushPromises()

    // 先成功切换到星云紫
    await wrapper.find('[data-testid="accent-option-iris"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="accent-option-iris"]').classes()).toContain('active')

    // 再切换到绯樱红时宿主返回 false 保存失败
    await wrapper.find('[data-testid="accent-option-crimson"]').trigger('click')
    await flushPromises()

    expect(toastMocks.error).toHaveBeenCalledWith('主题色设置保存失败：主题色设置未保存')
    expect(wrapper.find('[data-testid="accent-option-iris"]').classes()).toContain('active')
    expect(wrapper.find('[data-testid="accent-option-crimson"]').classes()).not.toContain('active')
    expect(document.documentElement.dataset.accent).toBe('iris')

    wrapper.unmount()
  })

  it('动态渲染注册方案预览卡，切换高对比度方案后同步持久化、DOM data-scheme、明暗预览与 Antd Token', async () => {
    const configSet = vi.fn().mockResolvedValue(true)
    global.window.ztools = {
      config: { get: vi.fn().mockResolvedValue(null), set: configSet },
      sys: { getInfo: vi.fn().mockResolvedValue({ darkMode: false }) }
    }

    const themeStore = useThemeStore()
    await themeStore.init()

    const wrapper = mountAppearanceIntegration()
    await flushPromises()

    // 验证方案卡片动态渲染且包含隔离预览画布与 3 枚小图标块
    const solidBtn = wrapper.find('[data-testid="scheme-option-solid"]')
    const hcBtn = wrapper.find('[data-testid="scheme-option-high-contrast"]')
    expect(solidBtn.exists()).toBe(true)
    expect(hcBtn.exists()).toBe(true)
    expect(solidBtn.attributes('aria-checked')).toBe('true')
    expect(solidBtn.find('.scheme-preview').attributes('data-scheme')).toBe('solid')
    expect(hcBtn.find('.scheme-preview').attributes('data-scheme')).toBe('high-contrast')
    expect(hcBtn.findAll('.scheme-preview-badge')).toHaveLength(3)

    // 重复点击当前方案不触发冗余保存
    await solidBtn.trigger('click')
    await flushPromises()
    expect(configSet).not.toHaveBeenCalled()

    // 切换到高对比度方案（浅色）
    await hcBtn.trigger('click')
    await flushPromises()
    expect(configSet).toHaveBeenCalledWith('ui.scheme', 'high-contrast', true, 'user_settings.json')
    expect(themeStore.scheme).toBe('high-contrast')
    expect(document.documentElement.dataset.scheme).toBe('high-contrast')
    expect(hcBtn.attributes('aria-checked')).toBe('true')
    // 明暗预览卡实时同步当前方案
    expect(wrapper.find('.theme-preview').attributes('data-scheme')).toBe('high-contrast')
    await vi.waitFor(() => {
      expect(capturedAntdTheme?.token?.colorPrimary).toBe('#e34c1c')
      expect(capturedAntdTheme?.token?.colorBgBase).toBe('#f1ece6')
      expect(capturedAntdTheme?.token?.colorBorder).toBe('#b7a898')
      expect(capturedAntdTheme?.token?.colorSuccess).toBe('#047857')
    })

    // 再切到深色模式，验证高对比度深色 Antd Token 同步生效
    await wrapper.findAll('.theme-btn').find((b) => b.text() === '深色').trigger('click')
    await flushPromises()
    await vi.waitFor(() => {
      expect(capturedAntdTheme?.token?.colorPrimary).toBe('#ff5d2a')
      expect(capturedAntdTheme?.token?.colorBgBase).toBe('#141210')
      expect(capturedAntdTheme?.token?.colorSuccess).toBe('#22c55e')
    })

    wrapper.unmount()
  })

  it('界面方案单选组支持 WAI-ARIA 键盘方向键与 Home/End 循环切换', async () => {
    const configSet = vi.fn().mockResolvedValue(true)
    global.window.ztools = {
      config: { get: vi.fn().mockResolvedValue(null), set: configSet }
    }

    const wrapper = mountAppearanceIntegration()
    await flushPromises()

    const schemeGroup = wrapper.find('.scheme-switcher')
    const solidBtn = wrapper.find('[data-testid="scheme-option-solid"]')
    const hcBtn = wrapper.find('[data-testid="scheme-option-high-contrast"]')

    // ArrowRight：纯色 -> 高对比度
    await solidBtn.trigger('keydown', { key: 'ArrowRight' })
    await flushPromises()
    expect(document.documentElement.dataset.scheme).toBe('high-contrast')
    expect(hcBtn.attributes('aria-checked')).toBe('true')

    // ArrowLeft：高对比度 -> 纯色
    await hcBtn.trigger('keydown', { key: 'ArrowLeft' })
    await flushPromises()
    expect(document.documentElement.dataset.scheme).toBe('solid')
    expect(solidBtn.attributes('aria-checked')).toBe('true')

    // End -> 切到末尾方案；Home -> 切回首个方案
    await schemeGroup.trigger('keydown', { key: 'End' })
    await flushPromises()
    expect(document.documentElement.dataset.scheme).toBe('high-contrast')

    await schemeGroup.trigger('keydown', { key: 'Home' })
    await flushPromises()
    expect(document.documentElement.dataset.scheme).toBe('solid')

    wrapper.unmount()
  })

  it('[故障注入] 宿主保存界面方案失败时弹出错误提示并保持原方案不变', async () => {
    const configSet = vi.fn().mockResolvedValue(false)
    global.window.ztools = {
      config: { get: vi.fn().mockResolvedValue(null), set: configSet }
    }

    const themeStore = useThemeStore()
    await themeStore.init()
    const wrapper = mountAppearanceIntegration()
    await flushPromises()

    await wrapper.find('[data-testid="scheme-option-high-contrast"]').trigger('click')
    await flushPromises()

    expect(toastMocks.error).toHaveBeenCalledWith('界面方案保存失败：界面方案未保存')
    expect(themeStore.scheme).toBe('solid')
    expect(document.documentElement.dataset.scheme).toBe('solid')
    expect(wrapper.find('[data-testid="scheme-option-solid"]').classes()).toContain('active')
    expect(wrapper.find('[data-testid="scheme-option-high-contrast"]').classes()).not.toContain('active')

    wrapper.unmount()
  })

  it('选中 accentPolicy 为 locked 的扩展方案时自动隐藏主题色选择器并显示锁定提示', async () => {
    registerThemeScheme({
      id: 'locked-test',
      nameKey: 'settings.appearance.schemes.solid.name',
      descKey: 'settings.appearance.schemes.solid.desc',
      order: 99,
      accentPolicy: 'locked',
      lockedAccent: 'mono',
      supportedModes: ['light', 'dark'],
      iconStyle: 'outlined',
      supportsPerPluginColor: false,
      getSurfacePalette: () => ({
        canvas: '#f4f4f5',
        side: '#ececee',
        head: '#f7f7f8',
        surface: '#ffffff',
        surfaceSubtle: '#fafafa',
        border: '#e4e4e7',
        borderHighlight: '#d4d4d8'
      }),
      getAntdTokens: () => ({
        colorPrimary: '#18181b',
        colorLink: '#18181b',
        colorTextLightSolid: '#ffffff',
        colorBgBase: '#f4f4f5',
        colorBgContainer: '#ffffff',
        colorBgElevated: '#ffffff',
        colorBorder: '#d4d4d8',
        colorBorderSecondary: '#e4e4e7',
        colorTextBase: '#09090b'
      }),
      getWindowPalette: () => ({ canvas: '#f4f4f5', symbol: '#18181b' })
    })

    try {
      const configSet = vi.fn().mockResolvedValue(true)
      global.window.ztools = {
        config: { get: vi.fn().mockResolvedValue(null), set: configSet }
      }

      const wrapper = mountAppearanceIntegration()
      await flushPromises()

      expect(wrapper.find('[data-testid="scheme-option-locked-test"]').exists()).toBe(true)
      expect(wrapper.find('.accent-switcher').exists()).toBe(true)

      await wrapper.find('[data-testid="scheme-option-locked-test"]').trigger('click')
      await flushPromises()

      expect(wrapper.find('.accent-switcher').exists()).toBe(false)
      expect(wrapper.find('[data-testid="accent-locked-hint"]').exists()).toBe(true)
      wrapper.unmount()
    } finally {
      unregisterThemeScheme('locked-test')
    }
  })
})
