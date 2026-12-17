import { describe, it, expect } from 'vitest'
import { StoreCatalogManager, normalizeCatalogSort } from '../storeCatalogManager'

describe('StoreCatalogManager 分类概览与分类列表/来源筛选统一排序逻辑', () => {
  const sortFixtures = [
    {
      id: 'installed-fav-low',
      name: 'Zulu 工具',
      category: '开发工具',
      categoryId: 'developer',
      author: 'ZTools Team',
      is_official: true,
      publishedAt: '2026-01-01T00:00:00Z'
    },
    {
      id: 'uninstalled-hot-dl',
      name: 'Beta 下载王',
      category: '开发工具',
      categoryId: 'developer',
      author: 'CommunityDev',
      is_official: false,
      publishedAt: '2026-06-01T00:00:00Z'
    },
    {
      id: 'uninstalled-hot-users',
      name: 'Alpha 人气王',
      category: '开发工具',
      categoryId: 'developer',
      author: 'CommunityDev',
      is_official: false,
      publishedAt: '2026-10-01T00:00:00Z'
    },
    {
      id: 'revoked-giant',
      name: 'AAA 已下架巨无霸',
      category: '开发工具',
      categoryId: 'developer',
      author: 'ZTools Team',
      is_official: true,
      revoked: true,
      revokedReason: '已合并下线',
      publishedAt: '2026-12-01T00:00:00Z'
    },
    {
      id: 'draft-hidden',
      name: 'AAA 草稿插件',
      category: '开发工具',
      categoryId: 'developer',
      author: 'ZTools Team',
      is_official: true,
      draft: true,
      publishedAt: '2026-12-10T00:00:00Z'
    }
  ]

  const stats = {
    'installed-fav-low': { downloads: 10, users: 5 },
    'uninstalled-hot-dl': { downloads: 500, users: 80 },
    'uninstalled-hot-users': { downloads: 200, users: 900 },
    'revoked-giant': { downloads: 99999, users: 99999 }
  }

  const priorityContext = {
    // 故意把已下架插件也放进 installedSet，验证市场对已安装用户同样隐藏，不影响「已安装」页独立展示
    installedSet: new Set(['installed-fav-low', 'revoked-giant']),
    favoritesSet: new Set(['installed-fav-low']),
    favoriteAddedAt: { 'installed-fav-low': 1700000000000 },
    isRevoked: (pid) => pid === 'revoked-giant'
  }

  it('normalizeCatalogSort 规范化合法维度与别名，非法值回退 default', () => {
    expect(normalizeCatalogSort('downloads')).toBe('downloads')
    expect(normalizeCatalogSort('users')).toBe('users')
    expect(normalizeCatalogSort('name')).toBe('name')
    expect(normalizeCatalogSort('date')).toBe('date')
    expect(normalizeCatalogSort('created_at')).toBe('date')
    expect(normalizeCatalogSort('default')).toBe('default')
    expect(normalizeCatalogSort('')).toBe('default')
    expect(normalizeCatalogSort('unknown')).toBe('default')
  })

  it('default / downloads / users / name / date 五种维度下，分类概览与分类列表排序结果逐项一致', async () => {
    const manager = new StoreCatalogManager({
      fetchRemote: async () => ({ list: sortFixtures }),
      getOfficialList: () => []
    })

    const expectedBySort = {
      // 默认排序：已安装且收藏置顶 > 未安装（官方优先 + 统计下载量降序）；已下架与草稿一律不出现在市场
      default: ['installed-fav-low', 'uninstalled-hot-dl', 'uninstalled-hot-users'],
      // 按下载次数：直接按 downloads 降序（不强行置顶已安装/收藏）
      downloads: ['uninstalled-hot-dl', 'uninstalled-hot-users', 'installed-fav-low'],
      // 按使用人数：直接按 users 降序
      users: ['uninstalled-hot-users', 'uninstalled-hot-dl', 'installed-fav-low'],
      // 按名称：默认 A→Z 升序
      name: ['uninstalled-hot-users', 'uninstalled-hot-dl', 'installed-fav-low'],
      // 按最近发布：按 publishedAt 降序
      date: ['uninstalled-hot-users', 'uninstalled-hot-dl', 'installed-fav-low']
    }

    for (const [sort, expectedIds] of Object.entries(expectedBySort)) {
      const listRes = await manager.query({
        category: 'developer',
        sort,
        stats,
        priorityContext,
        pageSize: 20
      })
      const overviewRes = await manager.queryCategoryOverview(
        [{ id: 'developer', name: '开发工具' }],
        8,
        priorityContext,
        { sort, stats }
      )

      const listIds = listRes.list.map((item) => item.pluginId)
      const overviewIds = overviewRes.groups[0].plugins.map((item) => item.pluginId)

      expect(listIds, `分类列表 sort=${sort}`).toEqual(expectedIds)
      expect(listRes.total, `分类列表 total sort=${sort} 不应计入已下架/草稿`).toBe(3)
      expect(overviewIds, `分类概览 sort=${sort} 应与分类列表完全一致`).toEqual(listIds)
      expect(overviewRes.total, `分类概览 total sort=${sort} 不应计入已下架/草稿`).toBe(3)
      expect(overviewRes.groups[0].total, `分类分组 total sort=${sort} 不应计入已下架/草稿`).toBe(3)
    }
  })

  it('市场一律隐藏已下架与草稿插件（含来源计数与运行时下架），同时保留 Kill-Switch 状态供已安装页使用', async () => {
    const manager = new StoreCatalogManager({
      fetchRemote: async () => ({ list: sortFixtures }),
      getOfficialList: () => []
    })

    const countsBefore = await manager.countBySource({ category: 'developer', priorityContext })
    expect(countsBefore).toEqual({ all: 3, official: 1, community: 2 })

    // Kill-Switch 与目录索引仍保留已下架元数据，确保已安装插件可同步禁用并提示卸载
    expect(manager.isRevoked('revoked-giant')).toEqual({ revoked: true, reason: '已合并下线' })
    expect(manager.getById('revoked-giant')?.revoked).toBe(true)

    // 运行时熔断 markRevoked 后，市场列表、概览、来源计数均立即隐藏
    manager.markRevoked('uninstalled-hot-dl', '紧急安全下架')
    const listAfter = await manager.query({ category: 'developer', sort: 'downloads', stats, priorityContext })
    expect(listAfter.list.map((p) => p.pluginId)).toEqual(['uninstalled-hot-users', 'installed-fav-low'])
    expect(listAfter.total).toBe(2)

    const overviewAfter = await manager.queryCategoryOverview(
      [{ id: 'developer', name: '开发工具' }],
      8,
      priorityContext,
      { sort: 'downloads', stats }
    )
    expect(overviewAfter.total).toBe(2)
    expect(overviewAfter.groups[0].plugins.map((p) => p.pluginId)).toEqual(['uninstalled-hot-users', 'installed-fav-low'])

    const countsAfter = await manager.countBySource({ category: 'developer', priorityContext })
    expect(countsAfter).toEqual({ all: 2, official: 1, community: 1 })
  })

  it('测试态/研发态（includeHidden: true）下，市场列表、分类概览与来源计数全部显示（含已下架与草稿，已下架沉底）', async () => {
    const manager = new StoreCatalogManager({
      fetchRemote: async () => ({ list: sortFixtures }),
      getOfficialList: () => []
    })
    const devPriorityContext = {
      ...priorityContext,
      includeHidden: true
    }

    const byDownloads = await manager.query({
      category: 'developer',
      sort: 'downloads',
      stats,
      priorityContext: devPriorityContext
    })
    expect(byDownloads.total).toBe(5)
    expect(byDownloads.list.map((p) => p.pluginId)).toEqual([
      'uninstalled-hot-dl',
      'uninstalled-hot-users',
      'installed-fav-low',
      'draft-hidden',
      'revoked-giant'
    ])

    const overview = await manager.queryCategoryOverview(
      [{ id: 'developer', name: '开发工具' }],
      8,
      devPriorityContext,
      { sort: 'downloads', stats }
    )
    expect(overview.total).toBe(5)
    expect(overview.groups[0].total).toBe(5)
    expect(overview.groups[0].plugins.map((p) => p.pluginId)).toEqual(byDownloads.list.map((p) => p.pluginId))

    const counts = await manager.countBySource({ category: 'developer', priorityContext: devPriorityContext })
    expect(counts).toEqual({ all: 5, official: 3, community: 2 })
  })

  it('来源筛选（community）同样遵循所选排序维度', async () => {
    const manager = new StoreCatalogManager({
      fetchRemote: async () => ({ list: sortFixtures }),
      getOfficialList: () => []
    })

    const byDownloads = await manager.query({
      category: 'developer',
      sourceType: 'community',
      sort: 'downloads',
      stats,
      priorityContext
    })
    expect(byDownloads.list.map((p) => p.pluginId)).toEqual(['uninstalled-hot-dl', 'uninstalled-hot-users'])

    const byUsers = await manager.query({
      category: 'developer',
      sourceType: 'community',
      sort: 'users',
      stats,
      priorityContext
    })
    expect(byUsers.list.map((p) => p.pluginId)).toEqual(['uninstalled-hot-users', 'uninstalled-hot-dl'])
  })
})
