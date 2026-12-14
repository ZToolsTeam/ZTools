import { OFFICIAL_BADGE_CODE, getStoreOfficialPluginMeta } from './bundledPlugins'
import {
  getPluginCategories,
  getPluginCategoryIds,
  isAllCategory,
  normalizeCategoryIds,
  normalizeCategoryNames
} from './pluginCategories'
import { compareMatches, matchItemWithQuery } from './pinyinSearch'
import {
  normalizeCatalogI18nScreenshots,
  normalizeCatalogScreenshots,
  resolveCatalogScreenshotBaseUrl,
  stripI18nScreenshots
} from './pluginScreenshots'
import {
  getLocalizedPluginAltNames,
  getLocalizedPluginDescription,
  getLocalizedPluginField,
  getLocalizedPluginKeywords,
  getLocalizedPluginName,
  mergePluginI18n
} from './pluginI18n'
import { getCurrentLocale, t } from '@/i18n'
import { comparePluginsByPriority } from './pluginPrioritySort'
/**
 * storeCatalogManager.js
 * ZTools 对齐 Raycast 标杆体系的 Local-First 扩展商店数据管理器
 * 
 * 核心设计：
 * 1. 本地优先 (Local-First)：全量索引在内存常驻，毫秒级本地过滤与拼音检索 (SLA < 10ms)；
 * 2. 离线韧性 (Offline Resilience)：网络中断、API 5xx 或超时时自动降级到本地持久化快照与内置标杆应用；
 * 3. 5 分钟短缓存 (5min TTL)：保障官方下架开关 (Kill-Switch) 与紧急安全修复即时生效；
 * 4. 纯净解耦：无 DOM 依赖，完全可测试。
 */

const DEFAULT_TTL_MS = 5 * 60 * 1000 // 5 分钟短缓存
// 远程失败降级到本地快照/内置清单时的重试冷却期：避免一次冷启动超时把残缺目录锁死 5 分钟，同时防止离线高频重试风暴
const FALLBACK_TTL_MS = 15 * 1000
// 远程清单请求的最长等待时间；超时按失败处理，走本地快照 / 内置清单，市场不会一直空着
export const REMOTE_FETCH_TIMEOUT_MS = 8000

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(t('pluginCatalog.remoteTimeout', { ms }))), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * 规范化插件 ID
 */
export function normalizePluginId(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    const nested = value.pluginId || value.id
    return nested === null || nested === undefined ? '' : String(nested).trim()
  }
  return String(value).trim()
}

const OFFICIAL_AUTHORS = new Set([
  'ztools',
  'ztools team',
  'ztools-team',
  'ztools official',
  'ztools official team',
  'official'
])

/**
 * 判断作者名称是否属于官方团队
 * @param {string} [author]
 * @returns {boolean}
 */
export function isOfficialAuthor(author) {
  if (!author || typeof author !== 'string') return false
  const normalized = author.trim().toLowerCase()
  if (!normalized) return false
  return OFFICIAL_AUTHORS.has(normalized) || normalized.includes('official')
}

/**
 * 统一判定插件条目是否为官方
 * 修复 `item.is_official ?? ...` 在后端返回默认布尔值 `false` 时直接短路、
 * 从而忽略 builtinMatch 与官方作者（如 'ZTools Team'）的缺陷
 * @param {object} item
 * @param {object|null} [builtinMatch]
 * @returns {boolean}
 */
export function isOfficialPluginItem(item, builtinMatch = null) {
  if (!item || typeof item !== 'object') return false
  if (
    item.isBuiltin === true ||
    builtinMatch?.is_official === true ||
    builtinMatch?.isOfficial === true ||
    builtinMatch?.isBuiltin === true
  ) {
    return true
  }
  if (isCommunityPluginItem(item)) return false
  if (item.is_official === true || item.isOfficial === true) return true
  if (item.source_type === 'official' || item.sourceType === 'official') return true
  if (isOfficialAuthor(item.author) || isOfficialAuthor(builtinMatch?.author)) {
    return true
  }
  return false
}

/**
 * 目录里明确署名为社区插件（source_type 为 community 且没有标官方）。
 * 界面上的官方标记以目录署名为准：这类插件即使在内部官方名单里也不显示为官方。
 * @param {object} item
 * @returns {boolean}
 */
export function isCommunityPluginItem(item) {
  if (!item || typeof item !== 'object') return false
  return (
    (item.source_type === 'community' || item.sourceType === 'community') &&
    item.is_official !== true &&
    item.isOfficial !== true
  )
}

/**
 * 插件市场搜索与悬浮条共用同一套匹配规则（名称、多语言名、拼音、首字母、触发词、标识、多语言描述与作者）
 * @param {object} plugin - 插件对象
 * @param {string} keyword - 搜索关键词
 * @returns {object} 匹配结果（见 matchItemWithQuery）；keyword 为空时视为命中
 */
function matchCatalogPlugin(plugin, keyword) {
  if (!plugin || typeof plugin !== 'object') {
    return matchItemWithQuery(plugin, keyword)
  }
  const locale = getCurrentLocale()
  const localizedName = getLocalizedPluginName(plugin, locale) || plugin.name || plugin.title || ''
  const localizedDescription = getLocalizedPluginDescription(plugin, locale) || plugin.description || ''
  const altNames = getLocalizedPluginAltNames(plugin, localizedName)
  const keywords = getLocalizedPluginKeywords(plugin, locale)

  const descParts = []
  const addDesc = (val) => {
    if (typeof val !== 'string') return
    const trimmed = val.trim()
    if (trimmed && !descParts.includes(trimmed)) descParts.push(trimmed)
  }
  addDesc(localizedDescription)
  addDesc(plugin.description)
  if (plugin.i18n && typeof plugin.i18n === 'object') {
    for (const entry of Object.values(plugin.i18n)) {
      if (entry && typeof entry === 'object') addDesc(entry.description)
    }
  }

  return matchItemWithQuery(
    {
      ...plugin,
      name: localizedName,
      title: localizedName,
      altNames,
      description: descParts.join(' '),
      keyword: undefined,
      keywords
    },
    keyword
  )
}

/**
 * @param {object} plugin - 插件对象
 * @param {string} keyword - 搜索关键词
 * @returns {boolean} 是否命中
 */
export function matchPlugin(plugin, keyword) {
  if (!keyword || !String(keyword).trim()) return true
  return matchCatalogPlugin(plugin, keyword).matched
}

export class StoreCatalogManager {
  /**
   * @param {object} options
   * @param {string} [options.staticCatalogUrl] - 开源静态 Catalog 地址
   * @param {() => Promise<Array|{ list: Array }>} [options.getStaticCatalog] - 静态 Catalog 获取器
   * @param {() => Promise<{ list: Array, total?: number } | Array>} [options.fetchRemote] - 拉取 CDN 静态目录
   * @param {() => Promise<Array|null>} [options.getLocalSnapshot]
   * @param {(catalog: Array) => Promise<void>} [options.saveLocalSnapshot]
   * @param {() => Array} [options.getOfficialList]
   * @param {(plugin: object) => boolean} [options.isPlatformSupported]
   * @param {number} [options.ttlMs]
   */
  constructor(options = {}) {
    this.hasCustomFetchRemote = typeof options.fetchRemote === 'function'
    this.staticCatalogUrl = options.staticCatalogUrl || ''
    this.getStaticCatalog = options.getStaticCatalog || null
    this.fetchRemote = options.fetchRemote || null
    this.getLocalSnapshot = options.getLocalSnapshot || (async () => null)
    this.saveLocalSnapshot = options.saveLocalSnapshot || (async () => {})
    this.getOfficialList = options.getOfficialList || (() => [])
    this.isPlatformSupported = options.isPlatformSupported || (() => true)
    this.ttlMs = options.ttlMs || DEFAULT_TTL_MS
    this.fallbackTtlMs = options.fallbackTtlMs || FALLBACK_TTL_MS
    this.remoteTimeoutMs = options.remoteTimeoutMs || REMOTE_FETCH_TIMEOUT_MS

    this._catalog = [] // 内存中全量有效插件条目
    this._catalogById = new Map() // pluginId(小写) -> 插件条目，O(1) 查找索引
    this._catalogIndexSource = this._catalog
    this._lastSyncTime = 0
    this._lastFallback = false
    this.lastSource = '' // 最近一次目录数据的来源，见 _doSync
    this._revokedMap = {} // { [pluginId]: { revoked: true, reason: string } }
    this._inFlightPromise = null
    this._snapshotPromise = null
  }

  /**
   * 仅从本地快照与内置清单做零网络预热（不更新 _lastSyncTime，不阻塞后续远程同步）
   * @returns {Promise<{ catalog: Array, source: string, loaded: boolean }>}
   */
  async ensureLocalSnapshotLoaded() {
    if (this._catalog.length > 0 || this._lastSyncTime > 0) {
      return { catalog: this._catalog, source: this.lastSource || 'memory', loaded: false }
    }
    if (this._snapshotPromise) {
      return this._snapshotPromise
    }

    this._snapshotPromise = (async () => {
      let rawList = null
      let source = 'official_builtin'

      try {
        const local = await this.getLocalSnapshot()
        if (Array.isArray(local) && local.length > 0) {
          rawList = local
          source = 'local_snapshot'
        }
      } catch (err) {
        console.debug('[StoreCatalogManager] 本地快照预热读取失败，回退内置/静态清单:', err)
      }

      if ((!rawList || rawList.length === 0) && this.getStaticCatalog) {
        try {
          const staticRes = await Promise.resolve().then(() => this.getStaticCatalog())
          if (Array.isArray(staticRes) && staticRes.length > 0) {
            rawList = staticRes
            source = 'decentralized_static'
          } else if (staticRes && Array.isArray(staticRes.list) && staticRes.list.length > 0) {
            rawList = staticRes.list
            source = 'decentralized_static'
          } else if (staticRes && Array.isArray(staticRes.plugins) && staticRes.plugins.length > 0) {
            rawList = staticRes.plugins
            source = 'decentralized_static'
          }
        } catch (err) {
          console.debug('[StoreCatalogManager] 静态目录预热读取失败，回退内置清单:', err)
        }
      }

      if (!rawList || rawList.length === 0) {
        const official = this.getOfficialList()
        rawList = Array.isArray(official) ? official : []
        source = 'official_builtin'
      }

      // 并发保护：若磁盘读取期间远程同步已率先完成，绝不用旧快照反覆盖新目录
      if (this._catalog.length > 0 || this._lastSyncTime > 0) {
        return { catalog: this._catalog, source: this.lastSource || 'memory', loaded: false }
      }

      this._applyNormalizedCatalog(rawList, { source, isFallback: true, markSynced: false })
      return { catalog: this._catalog, source, loaded: true }
    })().finally(() => {
      this._snapshotPromise = null
    })

    return this._snapshotPromise
  }

  /**
   * 内存目录是否已加载且仍在 TTL 有效期内（降级态使用更短重试冷却期）
   * @returns {boolean}
   */
  hasFreshCatalog() {
    if (this._catalog.length === 0) return false
    const activeTtlMs = this._lastFallback ? Math.min(this.ttlMs, this.fallbackTtlMs) : this.ttlMs
    return Date.now() - this._lastSyncTime < activeTtlMs
  }

  /**
   * 获取当前全量插件缓存（若过期或未加载则触发同步）
   * @param {boolean} [forceRefresh=false]
   * @returns {Promise<{ catalog: Array, isFallback: boolean, source: 'memory'|'remote'|'decentralized_static'|'local_snapshot'|'official_builtin' }>}
   */
  async ensureCatalog(forceRefresh = false) {
    if (!forceRefresh && this.hasFreshCatalog()) {
      return { catalog: this._catalog, isFallback: this._lastFallback, source: 'memory' }
    }

    if (this._inFlightPromise) {
      return this._inFlightPromise
    }

    this._inFlightPromise = this._doSync(forceRefresh)
    try {
      return await this._inFlightPromise
    } finally {
      this._inFlightPromise = null
    }
  }

  async _doSync(forceRefresh) {
    let rawList = null
    let source = 'remote'
    let isFallback = false
    let remoteFailed = false

    // 1. 插件目录只有 CDN 静态目录一个来源（后台不再提供目录接口）：调用方给了 fetchRemote 时由它拉取 CDN 目录
    if (this.hasCustomFetchRemote) {
      // 兼容显式传入 fetchRemote 的调用方与单元测试
      try {
        const res = await withTimeout(this.fetchRemote(), this.remoteTimeoutMs)
        if (res && Array.isArray(res.list)) {
          rawList = res.list
        } else if (Array.isArray(res)) {
          rawList = res
        } else if (res && Array.isArray(res.plugins)) {
          rawList = res.plugins
        } else {
          remoteFailed = true
        }
      } catch (remoteErr) {
        remoteFailed = true
        console.warn('[StoreCatalogManager] 远程拉取失败，尝试本地容灾降级:', remoteErr)
      }
    } else {
      // 2. 没有 fetchRemote 时直接读静态 Catalog（getStaticCatalog），绝不报错
      source = 'decentralized_static'
      if (this.getStaticCatalog) {
        try {
          const staticRes = await withTimeout(Promise.resolve().then(() => this.getStaticCatalog()), this.remoteTimeoutMs)
          if (Array.isArray(staticRes)) {
            rawList = staticRes
          } else if (staticRes && Array.isArray(staticRes.list)) {
            rawList = staticRes.list
          } else if (staticRes && Array.isArray(staticRes.plugins)) {
            rawList = staticRes.plugins
          }
        } catch {
          // 去中心化模式下静默处理，绝不抛错
        }
      }
    }

    if (remoteFailed) {
      isFallback = true
    }

    // 3. 远程/静态失败时，降级到本地持久化快照
    if (!rawList || rawList.length === 0) {
      try {
        const local = await this.getLocalSnapshot()
        if (Array.isArray(local) && local.length > 0) {
          rawList = local
          source = 'local_snapshot'
          isFallback = true
        }
      } catch (snapshotErr) {
        if (this.hasCustomFetchRemote) {
          console.warn('[StoreCatalogManager] 本地快照读取失败:', snapshotErr)
        }
      }
    }

    // 4. 本地快照亦无时，降级至开源静态 Catalog 或 内置标杆清单
    if ((!rawList || rawList.length === 0) && this.getStaticCatalog) {
      try {
        const staticRes = await withTimeout(Promise.resolve().then(() => this.getStaticCatalog()), this.remoteTimeoutMs)
        if (Array.isArray(staticRes) && staticRes.length > 0) {
          rawList = staticRes
          source = 'decentralized_static'
          isFallback = true
        } else if (staticRes && Array.isArray(staticRes.list) && staticRes.list.length > 0) {
          rawList = staticRes.list
          source = 'decentralized_static'
          isFallback = true
        } else if (staticRes && Array.isArray(staticRes.plugins) && staticRes.plugins.length > 0) {
          rawList = staticRes.plugins
          source = 'decentralized_static'
          isFallback = true
        }
      } catch (error) {
        console.warn('[StoreCatalogManager] 静态目录读取失败，尝试内置插件:', error)
      }
    }

    // 5. 最终使用随包内置官方标杆应用保底（保证开源极客开箱即用，绝不崩溃）
    if (!rawList || rawList.length === 0) {
      const official = this.getOfficialList()
      rawList = Array.isArray(official) ? official : []
      if (source !== 'decentralized_static') {
        source = 'official_builtin'
      }
      if (this.hasCustomFetchRemote || remoteFailed) {
        isFallback = true
      }
    }

    // 5. 规范化并写入内存目录
    this._applyNormalizedCatalog(rawList, { source, isFallback, markSynced: true })

    // 若本次成功从远程拉取，异步持久化到本地存储
    if (source === 'remote' && this._catalog.length > 0) {
      this.saveLocalSnapshot(this._catalog).catch((err) => {
        console.warn('[StoreCatalogManager] 保存本地快照失败:', err)
      })
    }

    return {
      catalog: this._catalog,
      list: this._catalog,
      isFallback,
      source
    }
  }

  /**
   * 统一规范化原始插件目录并更新内存状态与 O(1) ID 索引
   * @private
   */
  _applyNormalizedCatalog(rawList, { source, isFallback, markSynced = true }) {
    const officialList = this.getOfficialList() || []
    const officialMap = new Map()
    for (const off of officialList) {
      const opid = normalizePluginId(off.pluginId || off.id)
      if (opid) {
        officialMap.set(opid.toLowerCase(), off)
      }
    }
    const seenIds = new Set()
    const mergedList = []
    const newRevokedMap = {}

    // 处理主要列表
    for (const item of rawList) {
      const pid = normalizePluginId(item.pluginId || item.id)
      if (!pid || seenIds.has(pid.toLowerCase())) continue
      seenIds.add(pid.toLowerCase())

      const builtinMatch = officialMap.get(pid.toLowerCase())
      const storeMeta = getStoreOfficialPluginMeta(pid)

      const isOfficial = isOfficialPluginItem(item, builtinMatch)
      const officialBadge =
        item.official_badge ||
        item.officialBadge ||
        builtinMatch?.official_badge ||
        builtinMatch?.officialBadge ||
        (isOfficial ? OFFICIAL_BADGE_CODE : null)
      const homepageUrl =
        item.homepage_url ||
        item.homepageUrl ||
        item.homepage ||
        builtinMatch?.homepage_url ||
        builtinMatch?.homepageUrl ||
        builtinMatch?.homepage ||
        ''

      const sourceType = isOfficial
        ? 'official'
        : item.source_type || item.sourceType || 'community'

      const catalogScreenshotBaseUrl = resolveCatalogScreenshotBaseUrl(item)
      const normalizedItemI18n = normalizeCatalogI18nScreenshots(item.i18n, {
        baseUrl: catalogScreenshotBaseUrl
      })
      const mergedI18n = mergePluginI18n(builtinMatch?.i18n, normalizedItemI18n, storeMeta?.i18n)
      const defaultLocale = storeMeta?.defaultLocale || item.defaultLocale || builtinMatch?.defaultLocale
      const categoryId = storeMeta?.categoryId || item.categoryId || builtinMatch?.categoryId

      const normalizedItem = {
        ...(builtinMatch || {}),
        ...item,
        id: pid,
        pluginId: pid,
        name: storeMeta?.name || item.name || builtinMatch?.name || pid,
        title: storeMeta?.title || item.title || item.name || builtinMatch?.title || pid,
        version: item.version || builtinMatch?.version || '1.0.0',
        description: storeMeta?.description || item.description || builtinMatch?.description || '',
        category: getPluginCategories(storeMeta?.category || item.category),
        ...(categoryId ? { categoryId } : {}),
        ...(defaultLocale ? { defaultLocale } : {}),
        ...(mergedI18n ? { i18n: mergedI18n } : {}),
        isBuiltin: Boolean(item.isBuiltin || builtinMatch?.isBuiltin),
        downloads: Number(item.downloads || item.downloadsCount || 0),
        is_official: isOfficial,
        isOfficial: isOfficial,
        official_badge: officialBadge,
        officialBadge: officialBadge,
        source_type: sourceType,
        sourceType: sourceType,
        homepage_url: homepageUrl,
        homepageUrl: homepageUrl,
        // 截图只接受 https 地址（发布脚本写入的 CDN 地址，可信 https 基准下允许安全相对路径兜底），其它协议与格式不对的条目丢弃
        screenshots: normalizeCatalogScreenshots(item.screenshots, { baseUrl: catalogScreenshotBaseUrl })
      }

      // 与内置插件同 ID 时，实际打开的是内置插件（openPlugin 优先走内置）。
      // 名称、描述、多语言元数据与平台限制以内置为准，避免显示另一个插件的介绍，或被远程条目的平台声明误隐藏
      if (builtinMatch) {
        normalizedItem.name = builtinMatch.name || normalizedItem.name
        normalizedItem.title = builtinMatch.title || builtinMatch.name || normalizedItem.title
        normalizedItem.description = builtinMatch.description || normalizedItem.description
        if (normalizeCategoryNames(builtinMatch.category).length) normalizedItem.category = getPluginCategories(builtinMatch.category)
        if (builtinMatch.categoryId) normalizedItem.categoryId = builtinMatch.categoryId
        if (builtinMatch.defaultLocale) normalizedItem.defaultLocale = builtinMatch.defaultLocale
        // 内置插件的多语言截图同样只用随客户端分发的本地副本，先剔除远程网络截图再合并内置 i18n
        const mergedBuiltinI18n = mergePluginI18n(
          stripI18nScreenshots(normalizedItem.i18n),
          builtinMatch.i18n
        )
        if (mergedBuiltinI18n) {
          normalizedItem.i18n = mergedBuiltinI18n
        } else {
          delete normalizedItem.i18n
        }
        if (Array.isArray(builtinMatch.platforms)) normalizedItem.platforms = builtinMatch.platforms
        else delete normalizedItem.platforms
        // 版本、平台声明与图标同样以内置为准；内置插件不从插件市场下载，也不受目录里最低客户端版本的限制。
        // 下架标记照常保留：目录里的下架记录仍可作为紧急开关禁用同 ID 的内置插件
        normalizedItem.version = builtinMatch.version || normalizedItem.version
        if (Array.isArray(builtinMatch.targets)) normalizedItem.targets = builtinMatch.targets
        else delete normalizedItem.targets
        if (builtinMatch.icon) {
          normalizedItem.icon = builtinMatch.icon
          normalizedItem.logo = builtinMatch.logo || builtinMatch.icon
        }
        // 内置插件的截图随客户端分发，只用本地副本；没有就不显示，不用目录里的网络地址
        normalizedItem.screenshots = Array.isArray(builtinMatch.screenshots) ? builtinMatch.screenshots : []
        for (const key of ['downloadUrl', 'download_url', 'sha256', 'size', 'minAppVersion', 'min_app_version']) {
          delete normalizedItem[key]
        }
      }

      // 提取下架标记（暴露 { revoked: true, reason } 动态 getter，兼顾既有契约与语言热切换实时响应）
      if (item.revoked) {
        const rawReason = item.revoked_reason || item.revokedReason || ''
        const mergedI18nEntry = normalizedItem.i18n && typeof normalizedItem.i18n === 'object' ? normalizedItem.i18n : null
        newRevokedMap[pid.toLowerCase()] = this._createRevocationEntry({
          rawReason,
          i18n: mergedI18nEntry,
          isDefault: !rawReason && !mergedI18nEntry
        })
      }

      if (this.isPlatformSupported(normalizedItem)) {
        mergedList.push(normalizedItem)
      }
    }

    // 补充未在列表中出现的内置官方标杆应用（自动赋予官方金标与官方技术支持属性）
    for (const official of officialList) {
      const pid = normalizePluginId(official.pluginId || official.id)
      if (pid && !seenIds.has(pid.toLowerCase())) {
        seenIds.add(pid.toLowerCase())
        if (this.isPlatformSupported(official)) {
          mergedList.push({
            ...official,
            category: getPluginCategories(official.category),
            categoryId: official.categoryId || getPluginCategoryIds(official.category),
            id: pid,
            pluginId: pid,
            is_official: true,
            isOfficial: true,
            official_badge: official.official_badge || official.officialBadge || OFFICIAL_BADGE_CODE,
            officialBadge: official.official_badge || official.officialBadge || OFFICIAL_BADGE_CODE,
            source_type: 'official',
            sourceType: 'official',
            homepage_url: official.homepage_url || official.homepageUrl || official.homepage || '',
            homepageUrl: official.homepage_url || official.homepageUrl || official.homepage || ''
          })
        }
      }
    }

    // 更新内存状态与 O(1) ID 索引
    const nextById = new Map()
    for (const entry of mergedList) {
      const key = String(entry.pluginId || entry.id || '').toLowerCase()
      if (key) nextById.set(key, entry)
    }
    this._catalog = mergedList
    this._catalogById = nextById
    this._catalogIndexSource = mergedList
    this._revokedMap = newRevokedMap
    if (markSynced) {
      this._lastSyncTime = Date.now()
    }
    this._lastFallback = Boolean(isFallback)
    // 最近一次目录数据的来源（remote / local_snapshot / decentralized_static / official_builtin），内存缓存命中时沿用
    this.lastSource = source
  }

  /**
   * 极速本地查询（SLA < 10ms）
   * @param {object} params
   * @param {string} [params.category]
   * @param {string} [params.sourceType] - 'all' | 'official' (官方) | 'community' (社区)
   * @param {string} [params.keyword]
   * @param {string|string[]} [params.ids]
   * @param {'downloads'|'created_at'|'name'} [params.sort='downloads']
   * @param {'asc'|'desc'} [params.direction='desc']
   * @param {number} [params.page=1]
   * @param {number} [params.pageSize=20]
   * @returns {Promise<{ list: Array, total: number, page: number, pageSize: number, lastPage: number }>}
   */
  async query(params = {}) {
    const { catalog } = await this.ensureCatalog()

    const targetCategory = String(params.category || '').trim()
    const keyword = String(params.keyword || params.search || '').trim()
    const sortField = params.sort || 'downloads'
    const direction = params.direction === 'asc' ? 1 : -1
    const rawPage = Number(params.page)
    const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1
    const rawPageSize = Number(params.pageSize || params.per_page)
    const pageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.floor(rawPageSize) : 20

    // 分类筛选适配：all、official（官方）、community（社区），兼容旧中文来源筛选别名
    const rawFilter = String(
      params.sourceType || params.filterType || params.sourceFilter || params.filter || ''
    ).trim().toLowerCase()
    const normalizedTarget = targetCategory.toLowerCase()
    // i18n-allow: legacy-category-alias
    const isOfficialAlias = normalizedTarget === 'official' || targetCategory === '官方自营'
    // i18n-allow: legacy-category-alias
    const isCommunityAlias = normalizedTarget === 'community' || targetCategory === '社区精选'
    const filterType = (isOfficialAlias || rawFilter === 'official')
      ? 'official'
      : (isCommunityAlias || rawFilter === 'community')
        ? 'community'
        : 'all'

    let targetIds = null
    if (params.ids) {
      const arr = Array.isArray(params.ids) ? params.ids : String(params.ids).split(',')
      targetIds = new Set(arr.map((id) => normalizePluginId(id).toLowerCase()).filter(Boolean))
    }

    // 1. 本地极速过滤（有搜索词时顺带记下每个插件的匹配档，排序先看匹配程度）
    const relevance = keyword ? new Map() : null
    const officialFlags = new WeakMap()
    const selectedCategoryIds =
      targetCategory && !isAllCategory(targetCategory) && !isOfficialAlias && !isCommunityAlias
        ? normalizeCategoryIds(targetCategory)
        : null
    let filtered = catalog.filter((item) => {
      // ID 限制（如收藏夹/指定插件批量查询）
      if (targetIds && !targetIds.has(String(item.pluginId).toLowerCase())) {
        return false
      }

      // 来源类型过滤 (all / official / community)
      const itemIsOfficial = isOfficialPluginItem(item)
      officialFlags.set(item, itemIsOfficial)
      if (filterType === 'official' && !itemIsOfficial) {
        return false
      }
      if (filterType === 'community' && itemIsOfficial) {
        return false
      }

      // 常规分类过滤：统一按标准 categoryId 主键比对（兼容旧中文分类名与多分类数组）
      if (selectedCategoryIds) {
        const itemCategoryIds = getPluginCategoryIds(item.categoryId || item.category)
        if (!itemCategoryIds.some((id) => selectedCategoryIds.includes(id))) {
          return false
        }
      }

      // 关键词搜索
      if (relevance) {
        const match = matchCatalogPlugin(item, keyword)
        if (!match.matched) return false
        relevance.set(item, match)
      }

      return true
    })

    // 2. 本地排序：有搜索词时匹配程度高的在前；再按收藏/安装优先级（已安装且收藏 > 未安装且收藏 > 已安装 > 未安装 > 已下架），同档按官方/排序字段
    // 预提取 locale、官方标记与本地化名称，避免在 O(N log N) 比较器内重复求值
    const currentLocale = getCurrentLocale()
    const priorityContext = params.priorityContext
      ? { ...params.priorityContext, locale: currentLocale, sortInstalledByName: !relevance }
      : null
    let localizedNames = null
    if (sortField === 'name') {
      localizedNames = new WeakMap()
      for (const item of filtered) {
        localizedNames.set(item, getLocalizedPluginName(item, currentLocale))
      }
    }
    filtered.sort((a, b) => {
      if (relevance) {
        const byRelevance = compareMatches(relevance.get(a), relevance.get(b))
        if (byRelevance !== 0) return byRelevance
      }
      if (priorityContext) {
        const byPriority = comparePluginsByPriority(a, b, priorityContext)
        if (byPriority !== 0) return byPriority
      }
      const aOfficial = officialFlags.get(a) ? 1 : 0
      const bOfficial = officialFlags.get(b) ? 1 : 0
      if (aOfficial !== bOfficial) {
        return bOfficial - aOfficial // 官方置顶
      }

      const valA = sortField === 'name' ? localizedNames.get(a) : a[sortField]
      const valB = sortField === 'name' ? localizedNames.get(b) : b[sortField]

      if (typeof valA === 'string') {
        return direction * valA.localeCompare(String(valB || ''), currentLocale)
      }
      const numDiff = direction * ((Number(valA) || 0) - (Number(valB) || 0))
      if (numDiff !== 0) {
        return numDiff
      }
      const aBuiltin = Boolean(a.isBuiltin) ? 1 : 0
      const bBuiltin = Boolean(b.isBuiltin) ? 1 : 0
      if (aBuiltin !== bBuiltin) {
        return bBuiltin - aBuiltin
      }
      return 0
    })

    // 3. 本地分页
    const total = filtered.length
    const lastPage = Math.max(1, Math.ceil(total / pageSize))
    const offset = (page - 1) * pageSize
    const pageList = filtered.slice(offset, offset + pageSize)

    return {
      list: pageList,
      total,
      page,
      pageSize,
      lastPage
    }
  }

  /**
   * 单趟遍历统计「全部 / 官方 / 社区」插件数，完全跳过排序与分页拷贝
   * @param {object} [params]
   * @param {string} [params.category]
   * @param {string} [params.keyword]
   * @param {string|string[]} [params.ids]
   * @returns {Promise<{ all: number, official: number, community: number }>}
   */
  async countBySource(params = {}) {
    const { catalog } = await this.ensureCatalog()

    const targetCategory = String(params.category || '').trim()
    const keyword = String(params.keyword || params.search || '').trim()
    const normalizedTarget = targetCategory.toLowerCase()
    // i18n-allow: legacy-category-alias
    const isOfficialAlias = normalizedTarget === 'official' || targetCategory === '官方自营'
    // i18n-allow: legacy-category-alias
    const isCommunityAlias = normalizedTarget === 'community' || targetCategory === '社区精选'

    let targetIds = null
    if (params.ids) {
      const arr = Array.isArray(params.ids) ? params.ids : String(params.ids).split(',')
      targetIds = new Set(arr.map((id) => normalizePluginId(id).toLowerCase()).filter(Boolean))
    }

    const selectedCategoryIds =
      targetCategory && !isAllCategory(targetCategory) && !isOfficialAlias && !isCommunityAlias
        ? normalizeCategoryIds(targetCategory)
        : null

    let all = 0
    let official = 0
    let community = 0

    for (const item of catalog) {
      if (targetIds && !targetIds.has(String(item.pluginId).toLowerCase())) {
        continue
      }

      if (selectedCategoryIds) {
        const itemCategoryIds = getPluginCategoryIds(item.categoryId || item.category)
        if (!itemCategoryIds.some((id) => selectedCategoryIds.includes(id))) {
          continue
        }
      }

      if (keyword && !matchCatalogPlugin(item, keyword).matched) {
        continue
      }

      const itemIsOfficial = isOfficialPluginItem(item)
      if (isOfficialAlias && !itemIsOfficial) continue
      if (isCommunityAlias && itemIsOfficial) continue

      all += 1
      if (itemIsOfficial) {
        official += 1
      } else {
        community += 1
      }
    }

    return { all, official, community }
  }

  /**
   * 分类概览单趟聚合查询：一次遍历将目录按 categoryId 分组并在各分组内按默认规则排序切片
   * @param {Array<string|{ id?: string, name?: string }>} [categories=[]]
   * @param {number} [perCategoryLimit=8]
   * @returns {Promise<{ groups: Array<object>, total: number }>}
   */
  async queryCategoryOverview(categories = [], perCategoryLimit = 8, priorityContext = null) {
    const { catalog } = await this.ensureCatalog()
    const total = catalog.length
    const rawLimit = Number(perCategoryLimit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 8

    if (!Array.isArray(categories) || categories.length === 0) {
      return { groups: [], total }
    }

    const buckets = []
    const catIdToBucketIndices = new Map()
    for (const cat of categories) {
      const isObj = Boolean(cat) && typeof cat === 'object'
      const rawKey = String(isObj ? (cat.id || cat.name || '') : (cat || '')).trim()
      if (!rawKey) continue
      const targetIds = normalizeCategoryIds(rawKey)
      const canonicalId = targetIds[0] || (isObj ? (cat.id || rawKey) : rawKey)
      const bucketIdx = buckets.length
      buckets.push({
        base: isObj ? { ...cat, id: cat.id || canonicalId } : { id: canonicalId, name: rawKey },
        categoryId: canonicalId,
        items: [],
        lastItem: null
      })
      for (const cid of targetIds) {
        let list = catIdToBucketIndices.get(cid)
        if (!list) {
          list = []
          catIdToBucketIndices.set(cid, list)
        }
        list.push(bucketIdx)
      }
    }

    const officialFlags = new WeakMap()
    for (const item of catalog) {
      officialFlags.set(item, isOfficialPluginItem(item))
      const itemCategoryIds = getPluginCategoryIds(item.categoryId || item.category)
      for (const cid of itemCategoryIds) {
        const matchedIndices = catIdToBucketIndices.get(cid)
        if (!matchedIndices) continue
        for (const idx of matchedIndices) {
          const bucket = buckets[idx]
          if (bucket.lastItem !== item) {
            bucket.lastItem = item
            bucket.items.push(item)
          }
        }
      }
    }

    const currentLocale = getCurrentLocale()
    const resolvedPriorityCtx = priorityContext
      ? { ...priorityContext, locale: currentLocale, sortInstalledByName: true }
      : null
    const compareDefault = (a, b) => {
      if (resolvedPriorityCtx) {
        const byPriority = comparePluginsByPriority(a, b, resolvedPriorityCtx)
        if (byPriority !== 0) return byPriority
      }
      const aOfficial = officialFlags.get(a) ? 1 : 0
      const bOfficial = officialFlags.get(b) ? 1 : 0
      if (aOfficial !== bOfficial) return bOfficial - aOfficial
      const numDiff = (Number(b.downloads) || 0) - (Number(a.downloads) || 0)
      if (numDiff !== 0) return numDiff
      const aBuiltin = Boolean(a.isBuiltin) ? 1 : 0
      const bBuiltin = Boolean(b.isBuiltin) ? 1 : 0
      if (aBuiltin !== bBuiltin) return bBuiltin - aBuiltin
      return 0
    }

    const groups = []
    for (const bucket of buckets) {
      if (bucket.items.length === 0) continue
      bucket.items.sort(compareDefault)
      const sliced = bucket.items.slice(0, limit)
      groups.push({
        ...bucket.base,
        categoryId: bucket.categoryId,
        plugins: sliced,
        list: sliced,
        total: bucket.items.length
      })
    }

    return { groups, total }
  }

  /**
   * 构造响应式下架条目：对外仅暴露 `{ revoked: true, reason }`，其中 `reason` 为可枚举动态 getter，
   * 热切换语言时自动按当前 locale 重新求值，且与直接断言 `{ revoked: true, reason }` 的外部契约完全兼容。
   * @param {{ rawReason?: string, i18n?: object|null, isDefault?: boolean }} meta
   * @returns {{ revoked: true, reason: string }}
   */
  _createRevocationEntry(meta) {
    const resolveReason = () => {
      const localized = getLocalizedPluginField(
        {
          revokedReason: meta.rawReason || '',
          ...(meta.i18n ? { i18n: meta.i18n } : {})
        },
        'revokedReason'
      )
      if (localized) return localized
      if (meta.isDefault) return t('pluginCatalog.revokedDisabledReason')
      return meta.rawReason || t('pluginCatalog.revokedDisabledReason')
    }
    const entry = { revoked: true }
    Object.defineProperty(entry, 'reason', {
      enumerable: true,
      configurable: true,
      get: resolveReason
    })
    return entry
  }

  /**
   * 获取所有被标记下架的插件状态映射
   * @returns {{ [pluginId: string]: { revoked: boolean, reason: string } }}
   */
  getRevocations() {
    const result = {}
    for (const [pid, entry] of Object.entries(this._revokedMap)) {
      result[pid] = entry ? { revoked: Boolean(entry.revoked), reason: entry.reason || '' } : { revoked: false, reason: '' }
    }
    return result
  }

  /**
   * 查询指定插件是否下架
   * @param {string} pluginId
   * @returns {{ revoked: boolean, reason: string }}
   */
  isRevoked(pluginId) {
    const pid = normalizePluginId(pluginId).toLowerCase()
    const entry = this._revokedMap[pid]
    return entry ? { revoked: Boolean(entry.revoked), reason: entry.reason || '' } : { revoked: false, reason: '' }
  }

  /**
   * 手动标记插件下架（运行时熔断或测试注入）
   * @param {string} pluginId
   * @param {string} [reason]
   */
  markRevoked(pluginId, reason) {
    const pid = normalizePluginId(pluginId).toLowerCase()
    if (!pid) return
    const hasCustom = typeof reason === 'string' && reason.trim().length > 0
    this._revokedMap[pid] = this._createRevocationEntry({
      rawReason: hasCustom ? reason.trim() : '',
      i18n: null,
      isDefault: !hasCustom
    })
  }

  /**
   * 同步从内存缓存中按 ID 获取插件条目（O(1) 索引查找，测试手改 _catalog 时自动回退线性查找）
   * @param {string} pluginId
   * @returns {object|null}
   */
  getById(pluginId) {
    const pid = normalizePluginId(pluginId).toLowerCase()
    if (!pid || !Array.isArray(this._catalog)) return null
    let found = null
    if (
      this._catalogById instanceof Map &&
      this._catalogIndexSource === this._catalog &&
      this._catalogById.size === this._catalog.length
    ) {
      found = this._catalogById.get(pid) || null
    } else {
      found = this._catalog.find((p) => String(p.pluginId || p.id).toLowerCase() === pid) || null
    }
    return found ? { ...found } : null
  }

  /**
   * 获取特定插件详情
   * @param {string} pluginId
   * @returns {Promise<object|null>}
   */
  async getDetails(pluginId) {
    const pid = normalizePluginId(pluginId).toLowerCase()
    if (!pid) return null
    const { catalog } = await this.ensureCatalog()
    if (catalog === this._catalog) {
      return this.getById(pid)
    }
    const found = catalog.find((p) => String(p.pluginId).toLowerCase() === pid)
    return found ? { ...found } : null
  }
}
