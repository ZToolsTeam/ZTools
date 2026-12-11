import { getCurrentLocale } from '@/i18n'
import { getLocalizedPluginName } from './pluginI18n'

function extractPluginId(pluginOrId) {
  if (pluginOrId === null || pluginOrId === undefined) return ''
  if (typeof pluginOrId === 'object') {
    const raw = pluginOrId.pluginId ?? pluginOrId.id ?? ''
    return String(raw).trim()
  }
  return String(pluginOrId).trim()
}

/**
 * 统一插件展示优先级档位（数值越高越靠前）：
 * 4: 已安装且收藏
 * 3: 未安装且收藏
 * 2: 已安装未收藏
 * 1: 未安装未收藏
 * 0: 已下架 / 当前系统不支持（沉底）
 */
export function getPluginPriorityTier(plugin, {
  installedSet = null,
  favoritesSet = null,
  isRevoked = null
} = {}) {
  const pid = extractPluginId(plugin)
  if (!pid) return 1
  if (plugin?.revoked === true || (typeof isRevoked === 'function' && isRevoked(pid))) {
    return 0
  }
  const installed = Boolean(installedSet?.has?.(pid))
  const favorite = Boolean(favoritesSet?.has?.(pid))
  if (installed && favorite) return 4
  if (!installed && favorite) return 3
  if (installed && !favorite) return 2
  return 1
}

/**
 * 收藏项组内排序：优先按收藏时间倒序（最新收藏在前），无时间戳时按本地化名称拼音/首字母 A→Z
 */
export function compareFavoritePlugins(a, b, { favoriteAddedAt = null, locale = getCurrentLocale() } = {}) {
  const idA = extractPluginId(a)
  const idB = extractPluginId(b)
  const tsA = Number(favoriteAddedAt?.[idA]) || 0
  const tsB = Number(favoriteAddedAt?.[idB]) || 0
  if (tsA !== tsB) return tsB - tsA

  const nameA = getLocalizedPluginName(a, locale) || idA
  const nameB = getLocalizedPluginName(b, locale) || idB
  return nameA.localeCompare(nameB, locale)
}

/**
 * 按名称拼音/首字母 A→Z 比较
 */
export function comparePluginsByLocalizedName(a, b, locale = getCurrentLocale()) {
  const nameA = getLocalizedPluginName(a, locale) || extractPluginId(a)
  const nameB = getLocalizedPluginName(b, locale) || extractPluginId(b)
  return nameA.localeCompare(nameB, locale)
}

/**
 * 跨页面统一优先级比较器：
 * 已安装且收藏 (4) > 未安装且收藏 (3) > 已安装未收藏 (2) > 未安装未收藏 (1) > 已下架 (0)
 * 同档内：收藏档位按收藏时间倒序 → 名称首字母 A→Z；已安装未收藏在市场/分类页按名称首字母 A→Z
 */
export function comparePluginsByPriority(a, b, ctx = {}) {
  const tierA = getPluginPriorityTier(a, ctx)
  const tierB = getPluginPriorityTier(b, ctx)
  if (tierA !== tierB) return tierB - tierA

  const locale = ctx.locale || getCurrentLocale()
  if (tierA === 4 || tierA === 3) {
    return compareFavoritePlugins(a, b, {
      favoriteAddedAt: ctx.favoriteAddedAt,
      locale
    })
  }
  if (tierA === 2 && ctx.sortInstalledByName) {
    return comparePluginsByLocalizedName(a, b, locale)
  }
  return 0
}
