/**
 * Electron 宿主多窗口主题方案与主题色调色板（单一信源）。
 * 色值与前端 frontend/src/themes/schemes/solid.js、high-contrast.js 保持 100% 字节一致，
 * 确保主窗口、独立弹出窗口与 Win11 极客悬浮窗首帧底色及标题栏按钮符号色无闪烁对齐。
 */

export type ThemeScheme = 'solid' | 'high-contrast'

export type AccentTheme = 'ember' | 'glacier' | 'jade' | 'iris' | 'crimson' | 'mono'

export const DEFAULT_THEME_SCHEME: ThemeScheme = 'solid'

export const DEFAULT_ACCENT_THEME: AccentTheme = 'ember'

export interface WindowThemePaletteEntry {
  readonly lightCanvas: string
  readonly darkCanvas: string
  readonly lightSymbol: string
  readonly darkSymbol: string
}

export type AccentThemePaletteMap = Readonly<Record<AccentTheme, WindowThemePaletteEntry>>

export const WINDOW_SCHEME_PALETTES: Readonly<Record<ThemeScheme, AccentThemePaletteMap>> = Object.freeze({
  solid: Object.freeze({
    ember: Object.freeze({
      lightCanvas: '#f4f3f0',
      darkCanvas: '#0b0b0c',
      lightSymbol: '#55555c',
      darkSymbol: '#a0a0a8'
    }),
    glacier: Object.freeze({
      lightCanvas: '#f2f5f8',
      darkCanvas: '#0a0d12',
      lightSymbol: '#475569',
      darkSymbol: '#94a3b8'
    }),
    jade: Object.freeze({
      lightCanvas: '#f1f5f3',
      darkCanvas: '#090e0c',
      lightSymbol: '#495a52',
      darkSymbol: '#9ab0a5'
    }),
    iris: Object.freeze({
      lightCanvas: '#f4f3f8',
      darkCanvas: '#0b0a10',
      lightSymbol: '#534d69',
      darkSymbol: '#a59fbd'
    }),
    crimson: Object.freeze({
      lightCanvas: '#f5f3f4',
      darkCanvas: '#0c0a0b',
      lightSymbol: '#574f53',
      darkSymbol: '#aba0a5'
    }),
    mono: Object.freeze({
      lightCanvas: '#f4f4f5',
      darkCanvas: '#09090b',
      lightSymbol: '#52525b',
      darkSymbol: '#a1a1aa'
    })
  }),
  'high-contrast': Object.freeze({
    ember: Object.freeze({
      lightCanvas: '#f1ece6',
      darkCanvas: '#141210',
      lightSymbol: '#3f352e',
      darkSymbol: '#dcd4cc'
    }),
    glacier: Object.freeze({
      lightCanvas: '#eaf0f8',
      darkCanvas: '#0c111a',
      lightSymbol: '#263854',
      darkSymbol: '#d4e2f5'
    }),
    jade: Object.freeze({
      lightCanvas: '#eaf2ee',
      darkCanvas: '#0c1411',
      lightSymbol: '#1c4a39',
      darkSymbol: '#d2ece0'
    }),
    iris: Object.freeze({
      lightCanvas: '#efecf8',
      darkCanvas: '#100e18',
      lightSymbol: '#382a63',
      darkSymbol: '#ddd6f7'
    }),
    crimson: Object.freeze({
      lightCanvas: '#f4ecee',
      darkCanvas: '#150e11',
      lightSymbol: '#542435',
      darkSymbol: '#f0d4de'
    }),
    mono: Object.freeze({
      lightCanvas: '#eceef1',
      darkCanvas: '#0d0e11',
      lightSymbol: '#18181b',
      darkSymbol: '#e4e4e7'
    })
  })
})

export function isThemeScheme(value: unknown): value is ThemeScheme {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(WINDOW_SCHEME_PALETTES, value)
}

export function normalizeThemeScheme(value: unknown): ThemeScheme {
  return isThemeScheme(value) ? value : DEFAULT_THEME_SCHEME
}

export function isAccentTheme(value: unknown): value is AccentTheme {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(WINDOW_SCHEME_PALETTES[DEFAULT_THEME_SCHEME], value)
  )
}

export function normalizeAccentTheme(value: unknown): AccentTheme {
  return isAccentTheme(value) ? value : DEFAULT_ACCENT_THEME
}

/** 按亮暗模式、主题色与主题方案解析窗口首帧底色和标题栏覆盖层按钮符号色 */
export function getWindowThemePalette(
  isDark: boolean,
  accent: AccentTheme = DEFAULT_ACCENT_THEME,
  scheme: ThemeScheme = DEFAULT_THEME_SCHEME
): { canvas: string; symbol: string } {
  const normalizedScheme = normalizeThemeScheme(scheme)
  const normalizedAccent = normalizeAccentTheme(accent)
  const entry = WINDOW_SCHEME_PALETTES[normalizedScheme][normalizedAccent]
  return {
    canvas: isDark ? entry.darkCanvas : entry.lightCanvas,
    symbol: isDark ? entry.darkSymbol : entry.lightSymbol
  }
}
