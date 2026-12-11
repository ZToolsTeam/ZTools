import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  DEFAULT_SCHEME,
  registerThemeScheme,
  unregisterThemeScheme,
  isThemeScheme,
  normalizeScheme,
  getThemeScheme,
  listThemeSchemes,
  getThemeSchemeIds,
  resolveAntdThemeTokens,
  resolveSurfacePalette,
  resolveWindowPalette
} from '../registry'

function createCustomScheme(overrides = {}) {
  const getAntdTokens = vi.fn((isDark, accent) => ({
    colorPrimary: isDark ? '#ff00aa' : '#aa00ff',
    colorLink: isDark ? '#ff66cc' : '#8800cc',
    colorTextLightSolid: '#ffffff',
    colorBgBase: isDark ? '#101018' : '#f8f8ff',
    colorBgContainer: isDark ? '#1a1a28' : '#ffffff',
    colorBgElevated: isDark ? '#222236' : '#ffffff',
    colorBorder: '#666688',
    colorBorderSecondary: '#444466',
    colorTextBase: isDark ? '#ffffff' : '#111122',
    colorSuccess: '#16a34a',
    colorWarning: '#d97706',
    colorError: '#dc2626',
    colorInfo: '#0284c7',
    resolvedAccent: accent
  }))

  const getSurfacePalette = vi.fn((isDark, accent) => ({
    canvas: isDark ? '#101018' : '#f8f8ff',
    side: isDark ? '#14141f' : '#eef0fa',
    head: isDark ? '#161622' : '#fafbff',
    surface: isDark ? '#1a1a28' : '#ffffff',
    surfaceSubtle: isDark ? '#222236' : '#f2f3fa',
    border: '#444466',
    borderHighlight: '#666688',
    resolvedAccent: accent
  }))

  const getWindowPalette = vi.fn((isDark, accent) => ({
    canvas: isDark ? '#101018' : '#f8f8ff',
    symbol: `${isDark ? 'dark' : 'light'}:${accent}`
  }))

  return {
    id: 'neon-lab',
    nameKey: 'settings.appearance.schemes.solid.name',
    descKey: 'settings.appearance.schemes.solid.desc',
    order: 30,
    accentPolicy: 'inherit',
    supportedModes: ['light', 'dark'],
    iconStyle: 'outlined',
    supportsPerPluginColor: false,
    previewMeta: { badges: ['orange', 'olive', 'slate'] },
    getSurfacePalette,
    getAntdTokens,
    getWindowPalette,
    ...overrides
  }
}

describe('ThemeSchemeRegistry 可扩展 UI 方案注册中心', () => {
  const registeredTempIds = new Set()

  afterEach(() => {
    for (const id of registeredTempIds) {
      unregisterThemeScheme(id)
    }
    registeredTempIds.clear()
  })

  it('默认预注册 solid 与 high-contrast 双方案并按 order 升序排列', () => {
    expect(DEFAULT_SCHEME).toBe('solid')
    expect(getThemeSchemeIds()).toEqual(['solid', 'high-contrast'])
    expect(listThemeSchemes().map((s) => s.id)).toEqual(['solid', 'high-contrast'])
    expect(isThemeScheme('solid')).toBe(true)
    expect(isThemeScheme('high-contrast')).toBe(true)
    expect(isThemeScheme('unknown-scheme')).toBe(false)
    expect(normalizeScheme('unknown-scheme')).toBe('solid')
    expect(normalizeScheme(null)).toBe('solid')
    expect(getThemeScheme('unknown-scheme').id).toBe('solid')
  })

  it('resolveAntdThemeTokens 与 resolveWindowPalette 按方案、明暗态与主题色返回差异化配置', () => {
    const solidLight = resolveAntdThemeTokens('solid', false, 'ember')
    const hcLight = resolveAntdThemeTokens('high-contrast', false, 'ember')
    const hcDark = resolveAntdThemeTokens('high-contrast', true, 'ember')

    expect(solidLight.colorPrimary).toBe('#f0582a')
    expect(hcLight.colorPrimary).toBe('#e34c1c')
    expect(hcLight.colorBgBase).toBe('#f1ece6')
    expect(hcDark.colorPrimary).toBe('#ff5d2a')
    expect(hcDark.colorBgBase).toBe('#141210')

    const solidSurface = resolveSurfacePalette('solid', false, 'ember')
    const hcSurfaceLight = resolveSurfacePalette('high-contrast', false, 'ember')
    const hcSurfaceDark = resolveSurfacePalette('high-contrast', true, 'ember')
    expect(solidSurface.canvas).toBe('#f4f3f0')
    expect(hcSurfaceLight.canvas).toBe('#f1ece6')
    expect(hcSurfaceLight.surface).toBe('#fffdfb')
    expect(hcSurfaceDark.canvas).toBe('#141210')
    expect(hcSurfaceDark.surface).toBe('#23201d')

    const solidWindow = resolveWindowPalette('solid', false, 'ember')
    const hcWindow = resolveWindowPalette('high-contrast', false, 'ember')
    expect(solidWindow.canvas).toBe('#f4f3f0')
    expect(hcWindow.canvas).toBe('#f1ece6')
  })

  it('支持运行时动态注册新方案并可被全站自动枚举，注销后彻底移除', () => {
    const scheme = createCustomScheme({ id: 'cyber-grid', order: 15 })
    const frozen = registerThemeScheme(scheme)
    registeredTempIds.add('cyber-grid')

    expect(Object.isFrozen(frozen)).toBe(true)
    expect(isThemeScheme('cyber-grid')).toBe(true)
    expect(getThemeSchemeIds()).toEqual(['solid', 'cyber-grid', 'high-contrast'])
    expect(getThemeScheme('cyber-grid').iconStyle).toBe('outlined')

    expect(unregisterThemeScheme('cyber-grid')).toBe(true)
    registeredTempIds.delete('cyber-grid')
    expect(isThemeScheme('cyber-grid')).toBe(false)
    expect(getThemeSchemeIds()).toEqual(['solid', 'high-contrast'])

    // 默认方案 solid 禁止卸载
    expect(unregisterThemeScheme('solid')).toBe(false)
    expect(isThemeScheme('solid')).toBe(true)
  })

  it('[Fail-Fast] 重复注册同名方案默认抛错，显式 replace: true 才允许覆盖', () => {
    const first = createCustomScheme({ id: 'dup-scheme', order: 50, iconStyle: 'solid-fill' })
    registerThemeScheme(first)
    registeredTempIds.add('dup-scheme')

    expect(() => registerThemeScheme(createCustomScheme({ id: 'dup-scheme', order: 60 })))
      .toThrow('already exists')

    const replaced = registerThemeScheme(
      createCustomScheme({ id: 'dup-scheme', order: 5, iconStyle: 'vivid-badge' }),
      { replace: true }
    )
    expect(replaced.iconStyle).toBe('vivid-badge')
    expect(getThemeScheme('dup-scheme').order).toBe(5)
    expect(getThemeSchemeIds()[0]).toBe('dup-scheme')
  })

  it('[Fail-Fast] 非法方案定义在注册阶段立即抛错拒绝', () => {
    expect(() => registerThemeScheme(null)).toThrow('plain object')
    expect(() => registerThemeScheme(createCustomScheme({ id: 'Invalid_ID!' }))).toThrow('invalid scheme id')
    expect(() => registerThemeScheme(createCustomScheme({ nameKey: '  ' }))).toThrow('missing valid nameKey')
    expect(() => registerThemeScheme(createCustomScheme({ descKey: '' }))).toThrow('missing valid descKey')
    expect(() => registerThemeScheme(createCustomScheme({ order: Number.NaN }))).toThrow('numeric order')
    expect(() => registerThemeScheme(createCustomScheme({ accentPolicy: 'custom' }))).toThrow('unsupported accentPolicy')
    expect(() => registerThemeScheme(createCustomScheme({ accentPolicy: 'locked', lockedAccent: '' }))).toThrow('lockedAccent is required')
    expect(() => registerThemeScheme(createCustomScheme({ supportedModes: [] }))).toThrow('supportedModes')
    expect(() => registerThemeScheme(createCustomScheme({ supportedModes: ['sepia'] }))).toThrow('supportedModes')
    expect(() => registerThemeScheme(createCustomScheme({ iconStyle: 'pixel' }))).toThrow('unsupported iconStyle')
    expect(() => registerThemeScheme(createCustomScheme({ supportsPerPluginColor: 'yes' }))).toThrow('must be a boolean')
    expect(() => registerThemeScheme(createCustomScheme({ getSurfacePalette: null }))).toThrow('missing getSurfacePalette')
    expect(() => registerThemeScheme(createCustomScheme({ getAntdTokens: null }))).toThrow('missing getAntdTokens')
    expect(() => registerThemeScheme(createCustomScheme({ getWindowPalette: null }))).toThrow('missing getWindowPalette')
  })

  it('accentPolicy 为 locked 时强制使用 lockedAccent 解析 Antd Token 与窗口调色板', () => {
    const lockedScheme = createCustomScheme({
      id: 'mono-focus',
      accentPolicy: 'locked',
      lockedAccent: 'mono'
    })
    registerThemeScheme(lockedScheme)
    registeredTempIds.add('mono-focus')

    const tokens = resolveAntdThemeTokens('mono-focus', true, 'crimson')
    expect(lockedScheme.getAntdTokens).toHaveBeenCalledWith(true, 'mono')
    expect(tokens.resolvedAccent).toBe('mono')

    const palette = resolveWindowPalette('mono-focus', false, 'glacier')
    expect(lockedScheme.getWindowPalette).toHaveBeenCalledWith(false, 'mono')
    expect(palette.symbol).toBe('light:mono')
  })
})
