/**
 * 客户端展示哪些插件
 *
 * 官方插件来自 plugins 仓库，展示两类：
 *   1. 随客户端内置的（bundledPlugins.json 的 ids）；
 *   2. 通过插件市场分发的（storeOfficialIds：plugins 仓库里非草稿的其余官方插件），用户安装后正常显示。
 * 以下一律隐藏，也不允许通过旧快捷方式、历史记录等入口打开：
 *   1. 草稿与已下架（unreleasedOfficialIds：plugin.json 写了 draft 或 revoked，功能没做完或已合并下线）；
 *   2. 已合并进内置插件的旧重复插件（BUNDLED_PLUGIN_REPLACEMENTS）；
 *   3. 旧的内置声明式实现（officialPlugins.js，大量为示例数据）；
 *   4. 作者为 ZTools 官方、但不在 plugins 仓库里的其他插件条目（例如旧插件市场里的官方条目）。
 * 社区插件不受影响。
 */
import bundledConfig from '../config/bundledPlugins.generated.js'
import {
  isBundledPlugin,
  isStoreOfficialPlugin,
  BUNDLED_PLUGIN_REPLACEMENTS,
  resolveBundledReplacement,
  resolveBundledReplacementFeature
} from './bundledPlugins.js'
import { OFFICIAL_PLUGINS_MAP, OFFICIAL_PLUGIN_ALIASES } from './officialPlugins.js'

const UNRELEASED_OFFICIAL_IDS = new Set((bundledConfig.unreleasedOfficialIds || []).map((id) => String(id).toLowerCase()))
const OFFICIAL_AUTHORS = new Set(['ztools', 'ztools team', 'ztools-team', 'ztools official', 'ztools official team', 'official'])
/** 仅非打包开发态由宿主下发：允许在开发沙盒中展示与调试的本地 draft 插件 ID 集合 */
const DEV_ALLOWED_DRAFT_IDS = new Set()
/** 仅非打包开发态由宿主下发：允许在开发沙盒中访问的本地已下架插件 ID 集合（下架标识仍继续展示） */
const DEV_ALLOWED_REVOKED_IDS = new Set()
/** 仅非打包开发态由宿主下发：本地数据目录已预置的插件 ID 集合（优先直读 ztools://plugins/<id>/） */
const DEV_LOCAL_PLUGIN_IDS = new Set()

function idOf(value) {
  if (!value) return ''
  if (typeof value === 'object') return String(value.pluginId || value.id || '').trim().toLowerCase()
  return String(value).trim().toLowerCase()
}

export function setDevAllowedDraftPluginIds(ids = []) {
  DEV_ALLOWED_DRAFT_IDS.clear()
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = idOf(raw)
    if (id) DEV_ALLOWED_DRAFT_IDS.add(id)
  }
}

export function isDevAllowedDraftPlugin(value) {
  const id = idOf(value)
  return Boolean(id && DEV_ALLOWED_DRAFT_IDS.has(id))
}

export function setDevAllowedRevokedPluginIds(ids = []) {
  DEV_ALLOWED_REVOKED_IDS.clear()
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = idOf(raw)
    if (id) DEV_ALLOWED_REVOKED_IDS.add(id)
  }
}

export function isDevAllowedRevokedPlugin(value) {
  const id = idOf(value)
  return Boolean(id && DEV_ALLOWED_REVOKED_IDS.has(id))
}

export function setDevLocalPluginIds(ids = []) {
  DEV_LOCAL_PLUGIN_IDS.clear()
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = idOf(raw)
    if (id) DEV_LOCAL_PLUGIN_IDS.add(id)
  }
}

export function isDevLocalPlugin(value) {
  const id = idOf(value)
  return Boolean(id && DEV_LOCAL_PLUGIN_IDS.has(id))
}

/**
 * 解析最终打开的目标插件 ID：
 * - 测试模式下若本地沙盒已部署该已下架插件，直接打开原插件便于测试；
 * - 其余场景沿用合并替换映射（如 notes → memo）。
 */
export function resolveTargetPluginId(pluginId) {
  const raw = typeof pluginId === 'string' ? pluginId.trim() : ''
  if (!raw) return ''
  if (isDevAllowedRevokedPlugin(raw)) return raw
  return resolveBundledReplacement(raw)
}

/** 解析最终打开的子功能编码（测试模式下直接打开本地下架插件本身时不套用替代插件的默认 featureCode） */
export function resolveTargetFeatureCode(pluginId, explicitFeatureCode = '') {
  const raw = typeof pluginId === 'string' ? pluginId.trim() : ''
  if (raw && isDevAllowedRevokedPlugin(raw)) {
    return typeof explicitFeatureCode === 'string' ? explicitFeatureCode.trim() : ''
  }
  return resolveBundledReplacementFeature(raw, explicitFeatureCode)
}

function isLegacyBuiltin(id) {
  // 只认对象自身的键，'constructor' 等原型链上的名字不算内置实现
  const resolved = Object.hasOwn(OFFICIAL_PLUGIN_ALIASES, id) ? OFFICIAL_PLUGIN_ALIASES[id] : id
  return Object.hasOwn(OFFICIAL_PLUGINS_MAP, resolved) || Object.hasOwn(OFFICIAL_PLUGINS_MAP, id)
}

function hasOfficialAuthor(item) {
  if (!item || typeof item !== 'object') return false
  const author = typeof item.author === 'string' ? item.author : item.author?.name
  return OFFICIAL_AUTHORS.has(String(author || '').trim().toLowerCase())
}

export function isPluginVisible(value, { allowUnreleased = false } = {}) {
  const id = idOf(value)
  if (!id) return false
  if (isBundledPlugin(id)) return true
  if (isDevAllowedRevokedPlugin(value)) return true
  if (isDevAllowedDraftPlugin(value)) return true
  // 真实存在于 plugins/ 仓库的草稿与下架官方插件：正式态隐藏，研发/测试态市场放行
  if (UNRELEASED_OFFICIAL_IDS.has(id)) return Boolean(allowUnreleased)
  if (Object.hasOwn(BUNDLED_PLUGIN_REPLACEMENTS, id)) return false
  if (isStoreOfficialPlugin(id)) return true
  // 旧内置声明式实现自带 isDeclarative 与 version，必须先于“已安装”判断排除，否则示例数据插件会重新出现
  if (isLegacyBuiltin(id)) return false
  const isInstalledOrDeclarative = Boolean(
    value &&
    typeof value === 'object' &&
    (value.isDeclarative || value.isInstalledDeclarative || value.entry || value.version)
  )
  if (isInstalledOrDeclarative) return true
  return !hasOfficialAuthor(value)
}
