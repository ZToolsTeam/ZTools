/**
 * ZTools 可扩展 UI & 配色方案契约定义与运行时校验
 * 任何新方案只需实现 ThemeSchemeDefinition 并通过 registerThemeScheme() 注册即可全站生效。
 */

/**
 * @typedef {'earth-tinted' | 'vivid-badge' | 'solid-fill' | 'outlined'} SchemeIconStyle
 * @typedef {'inherit' | 'override' | 'locked'} SchemeAccentPolicy
 * @typedef {'light' | 'dark'} ResolvedThemeMode
 *
 * @typedef {Object} WindowThemePalette
 * @property {string} canvas - 原生窗口背景色（与 --rc-canvas 一致）
 * @property {string} symbol - Windows 标题栏控制按钮图标色
 *
 * @typedef {Object} SurfacePalette
 * @property {string} canvas - 主画布背景色（--rc-canvas）
 * @property {string} side - 侧边栏背景色（--rc-side）
 * @property {string} head - 顶/底栏背景色（--rc-head）
 * @property {string} surface - 卡片与主容器表面色（--rc-surface）
 * @property {string} surfaceSubtle - 次级弱表面色（--rc-surface-subtle）
 * @property {string} border - 主边框色（--rc-border）
 * @property {string} borderHighlight - 高亮轮廓边框色（--rc-border-highlight）
 *
 * @typedef {Object} ThemeSchemePreviewMeta
 * @property {readonly string[]} badges - 预览卡中展示的 3 枚小图标色调标识
 *
 * @typedef {Object} ThemeSchemeDefinition
 * @property {string} id - 方案唯一标识（小写字母/数字/连字符，挂载至 html[data-scheme]）
 * @property {string} nameKey - i18n 方案名称键（动态调用 t()，禁止静态求值）
 * @property {string} descKey - i18n 方案描述键
 * @property {number} order - 设置页展示排序权重（升序）
 * @property {SchemeAccentPolicy} accentPolicy - inherit 复用全局 6 色 / override 方案自映射 6 色 / locked 锁定固定色
 * @property {string} [lockedAccent] - 当 accentPolicy === 'locked' 时强制生效的 accent
 * @property {readonly ResolvedThemeMode[]} supportedModes - 支持的明暗形态
 * @property {SchemeIconStyle} iconStyle - 插件图标渲染模式（驱动 RcSquircle / BrandGlyph）
 * @property {boolean} supportsPerPluginColor - 是否启用单插件独立色彩身份
 * @property {(isDark: boolean, accent: string) => SurfacePalette} getSurfacePalette - 背景与表面层级色板解析器
 * @property {(isDark: boolean, accent: string) => Record<string, string | number>} getAntdTokens - Ant Design Vue Token 解析器
 * @property {(isDark: boolean, accent: string) => WindowThemePalette} getWindowPalette - Electron 窗口底色与标题栏按钮色解析器
 * @property {ThemeSchemePreviewMeta} [previewMeta] - 设置页迷你缩略图元数据
 */

export const SCHEME_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/

export const VALID_ICON_STYLES = Object.freeze([
  'earth-tinted',
  'vivid-badge',
  'solid-fill',
  'outlined'
])

export const VALID_ACCENT_POLICIES = Object.freeze([
  'inherit',
  'override',
  'locked'
])

export const VALID_RESOLVED_MODES = Object.freeze(['light', 'dark'])

/**
 * 校验并冻结主题方案定义（Fail-Fast，避免非法方案静默注册引发渲染异常）
 * @param {ThemeSchemeDefinition} definition
 * @returns {Readonly<ThemeSchemeDefinition>}
 */
export function validateThemeScheme(definition) {
  if (!definition || typeof definition !== 'object') {
    throw new Error('[ThemeScheme] definition must be a plain object')
  }
  if (typeof definition.id !== 'string' || !SCHEME_ID_PATTERN.test(definition.id)) {
    throw new Error(`[ThemeScheme] invalid scheme id: ${String(definition.id)}`)
  }
  if (typeof definition.nameKey !== 'string' || !definition.nameKey.trim()) {
    throw new Error(`[ThemeScheme:${definition.id}] missing valid nameKey`)
  }
  if (typeof definition.descKey !== 'string' || !definition.descKey.trim()) {
    throw new Error(`[ThemeScheme:${definition.id}] missing valid descKey`)
  }
  if (typeof definition.order !== 'number' || !Number.isFinite(definition.order)) {
    throw new Error(`[ThemeScheme:${definition.id}] missing finite numeric order`)
  }
  if (!VALID_ACCENT_POLICIES.includes(definition.accentPolicy)) {
    throw new Error(`[ThemeScheme:${definition.id}] unsupported accentPolicy: ${String(definition.accentPolicy)}`)
  }
  if (definition.accentPolicy === 'locked' && (typeof definition.lockedAccent !== 'string' || !definition.lockedAccent.trim())) {
    throw new Error(`[ThemeScheme:${definition.id}] lockedAccent is required when accentPolicy is locked`)
  }
  if (
    !Array.isArray(definition.supportedModes) ||
    definition.supportedModes.length === 0 ||
    definition.supportedModes.some((mode) => !VALID_RESOLVED_MODES.includes(mode))
  ) {
    throw new Error(`[ThemeScheme:${definition.id}] supportedModes must be a non-empty array of light/dark`)
  }
  if (!VALID_ICON_STYLES.includes(definition.iconStyle)) {
    throw new Error(`[ThemeScheme:${definition.id}] unsupported iconStyle: ${String(definition.iconStyle)}`)
  }
  if (typeof definition.supportsPerPluginColor !== 'boolean') {
    throw new Error(`[ThemeScheme:${definition.id}] supportsPerPluginColor must be a boolean`)
  }
  if (typeof definition.getSurfacePalette !== 'function') {
    throw new Error(`[ThemeScheme:${definition.id}] missing getSurfacePalette function`)
  }
  if (typeof definition.getAntdTokens !== 'function') {
    throw new Error(`[ThemeScheme:${definition.id}] missing getAntdTokens function`)
  }
  if (typeof definition.getWindowPalette !== 'function') {
    throw new Error(`[ThemeScheme:${definition.id}] missing getWindowPalette function`)
  }

  return Object.freeze({
    ...definition,
    supportedModes: Object.freeze([...definition.supportedModes]),
    previewMeta: Object.freeze({
      badges: Object.freeze(
        Array.isArray(definition.previewMeta?.badges)
          ? [...definition.previewMeta.badges]
          : ['neutral', 'neutral', 'neutral']
      )
    })
  })
}
