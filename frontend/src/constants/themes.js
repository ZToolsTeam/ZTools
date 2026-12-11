/**
 * ZTools 固定主题色、明暗模式与 UI 方案入口常量（单一信源，兼容旧引用）
 * 方案注册中心位于 @/themes/registry，新增 UI 方案无需修改本文件。
 */

import {
  DEFAULT_SCHEME,
  getThemeScheme,
  getThemeSchemeIds,
  isThemeScheme,
  listThemeSchemes,
  normalizeScheme,
  registerThemeScheme,
  resolveAntdThemeTokens,
  resolveSurfacePalette,
  resolveWindowPalette
} from '@/themes/registry'
import { SOLID_ANTD_TOKENS } from '@/themes/schemes/solid'

export const THEME_MODES = ['system', 'light', 'dark']

export const DEFAULT_ACCENT = 'ember'

export const ACCENT_OPTIONS = [
  { value: 'ember', labelKey: 'settings.appearance.accents.ember' },
  { value: 'glacier', labelKey: 'settings.appearance.accents.glacier' },
  { value: 'jade', labelKey: 'settings.appearance.accents.jade' },
  { value: 'iris', labelKey: 'settings.appearance.accents.iris' },
  { value: 'crimson', labelKey: 'settings.appearance.accents.crimson' },
  { value: 'mono', labelKey: 'settings.appearance.accents.mono' }
]

export const ACCENT_THEMES = ACCENT_OPTIONS.map((item) => item.value)

/**
 * 校验并归一化主题色标识，非法值回退为默认「余烬橙」
 * @param {unknown} value
 * @returns {'ember' | 'glacier' | 'jade' | 'iris' | 'crimson' | 'mono'}
 */
export function normalizeAccent(value) {
  return typeof value === 'string' && ACCENT_THEMES.includes(value) ? value : DEFAULT_ACCENT
}

/** 向后兼容：纯色方案的 Ant Design Vue 色值映射 */
export const ANTD_THEME_TOKENS = SOLID_ANTD_TOKENS

export {
  DEFAULT_SCHEME,
  getThemeScheme,
  getThemeSchemeIds,
  isThemeScheme,
  listThemeSchemes,
  normalizeScheme,
  registerThemeScheme,
  resolveAntdThemeTokens,
  resolveSurfacePalette,
  resolveWindowPalette
}
