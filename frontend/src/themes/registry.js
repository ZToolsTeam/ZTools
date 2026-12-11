/**
 * ZTools 可扩展 UI & 配色方案注册中心（单一信源）
 * 后续新增任意 UI 方案，只需调用 registerThemeScheme(definition) 注册即可被全站自动发现。
 */

import { validateThemeScheme } from './types'
import { SOLID_SCHEME } from './schemes/solid'
import { HIGH_CONTRAST_SCHEME } from './schemes/high-contrast'

/** 默认 UI 方案：新装与老用户升级默认保持纯色方案（零视觉突变） */
export const DEFAULT_SCHEME = 'solid'

/** @type {Map<string, Readonly<import('./types').ThemeSchemeDefinition>>} */
const schemeMap = new Map()

/**
 * 注册一套 UI & 配色方案（重复注册同名 ID 时默认禁止覆盖以防冲突，除非显式传 replace: true）
 * @param {import('./types').ThemeSchemeDefinition} definition
 * @param {{ replace?: boolean }} [options]
 * @returns {Readonly<import('./types').ThemeSchemeDefinition>}
 */
export function registerThemeScheme(definition, options = {}) {
  const validated = validateThemeScheme(definition)
  if (schemeMap.has(validated.id) && options.replace !== true) {
    throw new Error(`[ThemeSchemeRegistry] scheme "${validated.id}" already exists`)
  }
  schemeMap.set(validated.id, validated)
  return validated
}

/**
 * 注销非内置扩展方案（用于测试清理或动态卸载）
 * @param {string} id
 * @returns {boolean}
 */
export function unregisterThemeScheme(id) {
  if (id === DEFAULT_SCHEME) return false
  return schemeMap.delete(id)
}

/**
 * 检查是否为已注册的合法方案 ID
 * @param {unknown} value
 * @returns {boolean}
 */
export function isThemeScheme(value) {
  return typeof value === 'string' && schemeMap.has(value)
}

/**
 * 归一化方案 ID，非法值回退为默认纯色方案
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeScheme(value) {
  return isThemeScheme(value) ? value : DEFAULT_SCHEME
}

/**
 * 获取方案定义，不存在时回退默认方案
 * @param {unknown} id
 * @returns {Readonly<import('./types').ThemeSchemeDefinition>}
 */
export function getThemeScheme(id) {
  return schemeMap.get(normalizeScheme(id)) || schemeMap.get(DEFAULT_SCHEME)
}

/**
 * 按 order 升序列出全部已注册方案（供设置页与校验工具消费）
 * @returns {Readonly<import('./types').ThemeSchemeDefinition>[]}
 */
export function listThemeSchemes() {
  return Array.from(schemeMap.values()).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

/**
 * 获取全部已注册方案 ID 列表
 * @returns {string[]}
 */
export function getThemeSchemeIds() {
  return listThemeSchemes().map((item) => item.id)
}

/** Ant Design 默认语义状态色回退（供自定义扩展方案未显式返回状态色时兜底） */
const DEFAULT_ANTD_STATUS_TOKENS = Object.freeze({
  light: Object.freeze({
    colorSuccess: '#4b6a30',
    colorWarning: '#8f5b00',
    colorError: '#b42318',
    colorInfo: '#38556f'
  }),
  dark: Object.freeze({
    colorSuccess: '#a3c783',
    colorWarning: '#f0b955',
    colorError: '#f97066',
    colorInfo: '#93b4d6'
  })
})

/**
 * 按方案 + 深浅态 + 主题色解析整套背景与表面层级色板
 * @param {string} schemeId
 * @param {boolean} isDark
 * @param {string} accent
 * @returns {import('./types').SurfacePalette}
 */
export function resolveSurfacePalette(schemeId, isDark, accent) {
  const scheme = getThemeScheme(schemeId)
  const effectiveAccent = scheme.accentPolicy === 'locked' && scheme.lockedAccent
    ? scheme.lockedAccent
    : accent
  return scheme.getSurfacePalette(Boolean(isDark), effectiveAccent)
}

/**
 * 按方案 + 深浅态 + 主题色解析 Ant Design Vue ConfigProvider Token
 * @param {string} schemeId
 * @param {boolean} isDark
 * @param {string} accent
 * @returns {Record<string, string | number>}
 */
export function resolveAntdThemeTokens(schemeId, isDark, accent) {
  const scheme = getThemeScheme(schemeId)
  const effectiveAccent = scheme.accentPolicy === 'locked' && scheme.lockedAccent
    ? scheme.lockedAccent
    : accent
  const darkFlag = Boolean(isDark)
  const fallbackStatus = darkFlag ? DEFAULT_ANTD_STATUS_TOKENS.dark : DEFAULT_ANTD_STATUS_TOKENS.light
  return {
    ...fallbackStatus,
    ...scheme.getAntdTokens(darkFlag, effectiveAccent)
  }
}

/**
 * 按方案 + 深浅态 + 主题色解析 Electron 原生窗口背景色与标题栏图标色
 * @param {string} schemeId
 * @param {boolean} isDark
 * @param {string} accent
 * @returns {{ canvas: string, symbol: string }}
 */
export function resolveWindowPalette(schemeId, isDark, accent) {
  const scheme = getThemeScheme(schemeId)
  const effectiveAccent = scheme.accentPolicy === 'locked' && scheme.lockedAccent
    ? scheme.lockedAccent
    : accent
  return scheme.getWindowPalette(Boolean(isDark), effectiveAccent)
}

// 预注册内置双方案：纯色方案（默认） + 高对比度方案
registerThemeScheme(SOLID_SCHEME)
registerThemeScheme(HIGH_CONTRAST_SCHEME)
