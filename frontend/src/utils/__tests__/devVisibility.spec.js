import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  isDevAllowedDraftPlugin,
  isDevAllowedRevokedPlugin,
  isDevLocalPlugin,
  isPluginVisible,
  resolveTargetFeatureCode,
  resolveTargetPluginId,
  setDevAllowedDraftPluginIds,
  setDevAllowedRevokedPluginIds,
  setDevLocalPluginIds
} from '../pluginVisibility.js'
import { usePluginsStore } from '@/stores/plugins'

const DRAFT_PLUGINS = [
  'ai-video'
]

describe('dev 模式草稿/下架插件可见性、本地覆盖标记与访问放行边界', () => {
  afterEach(() => {
    setDevAllowedDraftPluginIds([])
    setDevAllowedRevokedPluginIds([])
    setDevLocalPluginIds([])
  })

  it('默认（生产态）未发布与已下架插件均保持隐藏，且不可信对象伪造字段无法绕过', () => {
    for (const id of [...DRAFT_PLUGINS, 'batch-text-convert', 'hosts']) {
      expect(isDevAllowedDraftPlugin(id)).toBe(false)
      expect(isDevAllowedRevokedPlugin(id)).toBe(false)
      expect(isPluginVisible(id)).toBe(false)
      expect(isPluginVisible({ pluginId: id, devDraftAllowed: true, devRevokedAllowed: true })).toBe(false)
    }
    expect(resolveTargetPluginId('batch-text-convert')).toBe('crypto-tool')
    expect(resolveTargetFeatureCode('batch-text-convert')).toBe('codec-base64')
  })

  it('dev 模式由宿主登记后，放行本地草稿与已下架插件且不重定向合并插件，未登记的占位下架插件仍隐藏', () => {
    setDevAllowedDraftPluginIds(DRAFT_PLUGINS)
    setDevAllowedRevokedPluginIds(['ai-video', 'batch-text-convert', 'port-manager'])

    expect(isDevAllowedDraftPlugin('ai-video')).toBe(true)
    expect(isDevAllowedRevokedPlugin('batch-text-convert')).toBe(true)
    expect(isPluginVisible({ pluginId: 'ai-video', revoked: true })).toBe(true)
    expect(isPluginVisible({ pluginId: 'batch-text-convert', revoked: true })).toBe(true)
    expect(isPluginVisible({ pluginId: 'port-manager', revoked: true })).toBe(true)
    // 本地沙盒已部署的合并下架插件直开自身，不重定向至替代插件
    expect(resolveTargetPluginId('batch-text-convert')).toBe('batch-text-convert')
    expect(resolveTargetFeatureCode('batch-text-convert')).toBe('')
    // 未在本地沙盒登记的旧别名仍照常重定向，纯占位下架目录仍隐藏
    expect(resolveTargetPluginId('notes')).toBe('memo')
    expect(isPluginVisible({ pluginId: 'hosts', devDraftAllowed: true, revoked: true })).toBe(false)
  })

  it('devLocalInstalled 仅采信宿主登记集合，拒绝不可信对象属性伪造，并覆盖本地已下架插件', () => {
    expect(isDevLocalPlugin('calculator')).toBe(false)
    expect(isDevLocalPlugin({ pluginId: 'calculator', devLocalInstalled: true })).toBe(false)
    setDevLocalPluginIds(['calculator', 'json-format', 'port-manager'])
    expect(isDevLocalPlugin('calculator')).toBe(true)
    expect(isDevLocalPlugin({ pluginId: 'json-format' })).toBe(true)
    expect(isDevLocalPlugin({ pluginId: 'port-manager', revoked: true })).toBe(true)
  })

  it('pluginsStore 在测试模式下保留下架标识但放行官方下架访问，系统不支持仍严格拦截', () => {
    setActivePinia(createPinia())
    const store = usePluginsStore()
    store.revokedMap = {
      'port-manager': { revoked: true, kind: 'revoked', reason: '已合并至进程监控' },
      'macos-only': { revoked: true, kind: 'platform', reason: '仅支持 macOS' }
    }

    // 生产模式：两者均显示下架/不支持标识且均被禁止访问
    store.devAllowRevoked = false
    expect(store.isRevoked('port-manager')).toBe(true)
    expect(store.isRevokedAccessBlocked('port-manager')).toBe(true)
    expect(store.isRevoked('macos-only')).toBe(true)
    expect(store.isRevokedAccessBlocked('macos-only')).toBe(true)

    // 测试模式：官方下架保留下架标识但放行访问；系统不支持（含既下架又系统不支持）仍严格拦截
    store.devAllowRevoked = true
    expect(store.isRevoked('port-manager')).toBe(true)
    expect(store.isRevokedAccessBlocked('port-manager')).toBe(false)
    expect(store.isRevoked('macos-only')).toBe(true)
    expect(store.isRevokedAccessBlocked('macos-only')).toBe(true)

    // 既下架又系统不支持：测试模式下仍保留下架标识且严格禁止访问
    store.revokedMap = {
      ...store.revokedMap,
      'revoked-other-os': {
        revoked: true,
        kind: 'revoked',
        platformUnsupported: true,
        reason: '已下架且不支持当前系统'
      }
    }
    expect(store.isRevoked('revoked-other-os')).toBe(true)
    expect(store.isRevokedAccessBlocked('revoked-other-os')).toBe(true)
    expect(
      store.isRevokedAccessBlocked({
        pluginId: 'port-manager',
        revoked: true,
        platforms: ['linux']
      })
    ).toBe(true)
  })

  it('研发/测试态客户端（window.ztools.sys.isDev() === true）市场全部显示，正式态（false）市场隐藏已下架与草稿', async () => {
    const prevZtools = globalThis.window?.ztools
    const restoreZtools = () => {
      if (globalThis.window) {
        if (prevZtools === undefined) delete globalThis.window.ztools
        else globalThis.window.ztools = prevZtools
      }
    }

    const catalogFixtures = [
      { id: 'normal-tool', name: '普通工具', category: '开发工具', categoryId: 'developer', author: 'CommunityDev' },
      { id: 'revoked-tool', name: '已下架工具', category: '开发工具', categoryId: 'developer', author: 'CommunityDev', revoked: true },
      { id: 'ai-video', name: '草稿官方插件', category: '开发工具', categoryId: 'developer', author: 'ZTools Team', draft: true }
    ]

    try {
      // 1. 正式打包态：isDev() === false → 市场列表、分类概览、来源计数与分类计数均隐藏已下架和草稿
      globalThis.window.ztools = { ...(prevZtools || {}), sys: { isDev: vi.fn().mockResolvedValue(false) } }
      setActivePinia(createPinia())
      const prodStore = usePluginsStore()
      const prodManager = prodStore._getCatalogManager()
      prodManager.fetchRemote = vi.fn().mockResolvedValue({ list: catalogFixtures })
      prodManager.hasCustomFetchRemote = true
      prodManager.getOfficialList = () => []

      const prodList = await prodStore.loadWithCache({ category: 'developer', pageSize: 20 })
      const prodOverview = await prodStore.loadCategoryOverview([{ id: 'developer', name: '开发工具' }], 8)
      const prodCounts = await prodStore.countPluginsBySource({ category: 'developer' })

      expect(prodStore.isDevMarketMode).toBe(false)
      expect(prodList.list.map((p) => p.pluginId)).toEqual(['normal-tool'])
      expect(prodOverview.groups[0].plugins.map((p) => p.pluginId)).toEqual(['normal-tool'])
      expect(prodCounts).toEqual({ all: 1, official: 0, community: 1 })
      expect(prodStore.categoryCounts.developer).toBe(1)

      // 2. 研发/测试态：isDev() === true → 市场列表、分类概览、来源计数与分类计数全部显示（含已下架与草稿）
      globalThis.window.ztools = { ...(prevZtools || {}), sys: { isDev: vi.fn().mockResolvedValue(true) } }
      setActivePinia(createPinia())
      const devStore = usePluginsStore()
      const devManager = devStore._getCatalogManager()
      devManager.fetchRemote = vi.fn().mockResolvedValue({ list: catalogFixtures })
      devManager.hasCustomFetchRemote = true
      devManager.getOfficialList = () => []

      const devList = await devStore.loadWithCache({ category: 'developer', pageSize: 20 })
      const devOverview = await devStore.loadCategoryOverview([{ id: 'developer', name: '开发工具' }], 8)
      const devCounts = await devStore.countPluginsBySource({ category: 'developer' })

      expect(devStore.isDevMarketMode).toBe(true)
      expect(devList.list.map((p) => p.pluginId)).toEqual(['ai-video', 'normal-tool', 'revoked-tool'])
      expect(devOverview.groups[0].plugins.map((p) => p.pluginId)).toEqual(['ai-video', 'normal-tool', 'revoked-tool'])
      expect(devCounts).toEqual({ all: 3, official: 1, community: 2 })
      expect(devStore.categoryCounts.developer).toBe(3)

      // 3. 破坏性回归断言：研发态仍坚决排除旧示例数据；正式态外部传 includeHidden: true 不可绕过
      expect(isPluginVisible({ pluginId: 'google-translate', isDeclarative: true, version: '1.0.0' }, { allowUnreleased: true })).toBe(false)
      expect(isPluginVisible({ pluginId: 'dictionary', isDeclarative: true, version: '1.0.0' }, { allowUnreleased: true })).toBe(false)
      const spoofedProd = await prodStore.loadWithCache({ category: 'developer', includeHidden: true, pageSize: 20 })
      expect(spoofedProd.list.map((p) => p.pluginId)).toEqual(['normal-tool'])

      // 4. 飞行中切换模式（正式态请求未返时切到研发态）：严禁复用旧模式结果污染研发态缓存
      globalThis.window.ztools = { ...(prevZtools || {}), sys: { isDev: vi.fn().mockResolvedValue(false) } }
      setActivePinia(createPinia())
      const raceStore = usePluginsStore()
      let resolveFirstFetch
      let markFirstFetchStarted
      const firstFetchStarted = new Promise((resolve) => {
        markFirstFetchStarted = resolve
      })
      let fetchCount = 0
      const raceManager = raceStore._getCatalogManager()
      raceManager.hasCustomFetchRemote = true
      raceManager.getOfficialList = () => []
      raceManager.fetchRemote = vi.fn(() => {
        fetchCount += 1
        if (fetchCount === 1) {
          markFirstFetchStarted()
          return new Promise((resolve) => {
            resolveFirstFetch = () => resolve({ list: catalogFixtures })
          })
        }
        return Promise.resolve({ list: catalogFixtures })
      })

      const firstPromise = raceStore.loadWithCache({ category: 'developer', pageSize: 20 })
      await firstFetchStarted
      raceStore.devAllowRevoked = true
      const secondPromise = raceStore.loadWithCache({ category: 'developer', pageSize: 20 })
      resolveFirstFetch()
      const [, secondRes] = await Promise.all([firstPromise, secondPromise])
      expect(secondRes.list.map((p) => p.pluginId)).toEqual(['ai-video', 'normal-tool', 'revoked-tool'])
      expect(fetchCount).toBe(2)
    } finally {
      restoreZtools()
    }
  })
})
