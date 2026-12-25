import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { StoreCatalogManager } from '@/utils/storeCatalogManager'
import { isPluginSupportedOnCurrentPlatform } from '@/utils/platform'
import { getCurrentLocale, setI18nLocale } from '@/i18n'

function asMac() {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
}

const builtinCalculator = {
  id: 'calculator', pluginId: 'calculator', name: '综合计算器与色彩速查',
  description: '输入算式直接出结果', category: '办公效率', isBuiltin: true
}

// 服务器清单里的同名旧版 Windows 插件
const remoteCalculator = {
  id: 'calculator', name: '计算器', description: '标准、科学、程序员三种模式',
  category: '系统工具', platforms: ['windows'], downloads: 845, revoked: false
}

function createManager(remote, official = [builtinCalculator]) {
  return new StoreCatalogManager({
    apiBaseUrl: '',
    fetchRemote: async () => ({ plugins: remote }),
    getOfficialList: () => official,
    isPlatformSupported: isPluginSupportedOnCurrentPlatform
  })
}

describe('StoreCatalogManager 远程条目与内置插件同 ID 合并', () => {
  afterEach(() => vi.restoreAllMocks())

  it('Mac 上不会因为远程同名条目标了 windows 就把内置计算器隐藏', async () => {
    asMac()
    const { catalog } = await createManager([remoteCalculator]).ensureCatalog(true)
    const calc = catalog.find((p) => p.pluginId === 'calculator')
    expect(calc).toBeTruthy()
    expect(calc.platforms).toBeUndefined()
  })

  it('名称、描述、分类以实际会打开的内置插件为准，下载量等统计仍取远程', async () => {
    asMac()
    const { catalog } = await createManager([remoteCalculator]).ensureCatalog(true)
    const calc = catalog.find((p) => p.pluginId === 'calculator')
    expect(calc.name).toBe('综合计算器与色彩速查')
    expect(calc.description).toBe('输入算式直接出结果')
    expect(calc.category).toEqual(['办公效率'])
    expect(calc.downloads).toBe(845)
  })

  it('版本、平台声明、图标以内置为准；内置插件的条目不带下载地址和最低客户端版本', async () => {
    asMac()
    const builtin = {
      ...builtinCalculator, version: '2.1.2', icon: 'ztools://web/bundled-plugins/calculator/icon.svg',
      targets: [{ id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }, { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' }]
    }
    const remote = {
      ...remoteCalculator, platforms: undefined, version: '2.1.4', icon: 'https://cdn.example.com/plugins-v2/ztools-team/calculator/icon.svg',
      targets: [{ id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' }],
      downloadUrl: 'https://cdn.example.com/plugins-v2/ztools-team/calculator/calculator-2.1.4.zip', sha256: 'a'.repeat(64), size: 1024,
      minAppVersion: '9.9.9.9'
    }
    const { catalog } = await createManager([remote], [builtin]).ensureCatalog(true)
    const calc = catalog.find((p) => p.pluginId === 'calculator')
    expect(calc, '远程只声明 Windows 也不能在 Mac 上把内置插件隐藏').toBeTruthy()
    expect(calc.version).toBe('2.1.2')
    expect(calc.targets.map((t) => t.platform)).toEqual(['macos', 'windows'])
    expect(calc.icon).toBe(builtin.icon)
    for (const key of ['downloadUrl', 'sha256', 'size', 'minAppVersion']) expect(calc[key], key).toBeUndefined()
    expect(calc.downloads).toBe(845)
  })

  it('没有内置同名插件的远程条目保留下载地址、版本与最低客户端版本', async () => {
    const remote = { id: 'my-tool', name: 'My Tool', version: '1.2.0', downloadUrl: 'https://cdn.example.com/x.zip', sha256: 'b'.repeat(64), minAppVersion: '1.1.8.5' }
    const { catalog } = await createManager([remote], []).ensureCatalog(true)
    const item = catalog.find((p) => p.pluginId === 'my-tool')
    expect(item.downloadUrl).toBe(remote.downloadUrl)
    expect(item.version).toBe('1.2.0')
    expect(item.minAppVersion).toBe('1.1.8.5')
  })

  it('[破坏性] 远程条目照样能下架内置同名插件', async () => {
    asMac()
    const manager = createManager([{ ...remoteCalculator, revoked: true, revokedReason: '安全问题' }])
    await manager.ensureCatalog(true)
    expect(manager._revokedMap.calculator).toEqual({ revoked: true, reason: '安全问题' })
  })

  it('没有内置同名插件的远程条目，仍按自身平台声明过滤', async () => {
    asMac()
    const { catalog } = await createManager([{ id: 'hosts', name: 'Hosts', platforms: ['windows'] }], []).ensureCatalog(true)
    expect(catalog.find((p) => p.pluginId === 'hosts')).toBeUndefined()
  })

  it('[破坏性] 内置插件在不可用名单里时，远程同名条目也不能把它带回市场', async () => {
    asMac()
    const builtinUnavailable = { id: 'trial-nudges', pluginId: 'trial-nudges', name: '核心特权与技术方案' }
    const { catalog } = await createManager(
      [{ id: 'trial-nudges', name: '核心特权与技术方案', platforms: ['darwin', 'windows'] }],
      [builtinUnavailable]
    ).ensureCatalog(true)
    expect(catalog.find((p) => p.pluginId === 'trial-nudges')).toBeUndefined()
  })
})

describe('StoreCatalogManager 远程清单超时', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('[破坏性] 远程接口一直不返回时，超时后回退到内置清单，市场不会一直为空', async () => {
    vi.useFakeTimers()
    const manager = new StoreCatalogManager({
      apiBaseUrl: '',
      fetchRemote: () => new Promise(() => {}),
      getOfficialList: () => [builtinCalculator],
      remoteTimeoutMs: 1000
    })
    const pending = manager.ensureCatalog(true)
    await vi.advanceTimersByTimeAsync(1000)
    const result = await pending
    expect(result.isFallback).toBe(true)
    expect(result.catalog.map((p) => p.pluginId)).toEqual(['calculator'])
  })

  it('[破坏性] 静态清单也挂起时同样超时回退', async () => {
    vi.useFakeTimers()
    const manager = new StoreCatalogManager({
      apiBaseUrl: '',
      getStaticCatalog: () => new Promise(() => {}),
      getOfficialList: () => [builtinCalculator],
      remoteTimeoutMs: 1000
    })
    const pending = manager.ensureCatalog(true)
    await vi.advanceTimersByTimeAsync(3000)
    const result = await pending
    expect(result.catalog.map((p) => p.pluginId)).toEqual(['calculator'])
  })

  it('远程在超时前返回时正常使用远程结果', async () => {
    const manager = new StoreCatalogManager({
      apiBaseUrl: '',
      fetchRemote: async () => ({ plugins: [{ id: 'todo', name: '待办' }] }),
      getOfficialList: () => [],
      remoteTimeoutMs: 1000
    })
    const result = await manager.ensureCatalog(true)
    expect(result.isFallback).toBe(false)
    expect(result.catalog.map((p) => p.pluginId)).toEqual(['todo'])
  })
})

describe('StoreCatalogManager 作者署名与来源分类', () => {
  it('官方市场插件保留团队署名，社区独立插件保留作者的 GitHub 用户名', async () => {
    const rawPayload = {
      plugins: [
        { id: 'snippets', name: '快捷短语', author: 'ZTools Team', is_official: true },
        { id: 'alice-tool', name: '社区工具', author: 'octocat', is_official: false },
        { id: 'cleaner', name: '系统清理', author: 'ZTools Team', is_official: true }
      ]
    }
    const manager = new StoreCatalogManager({
      apiBaseUrl: '',
      getStaticCatalog: async () => rawPayload,
      getOfficialList: () => [builtinCalculator]
    })

    const communityRes = await manager.query({ sourceType: 'community' })
    expect(communityRes.list.map((p) => p.pluginId)).toEqual(['alice-tool'])
    expect(communityRes.list[0]).toMatchObject({ author: 'octocat', is_official: false })

    const officialRes = await manager.query({ sourceType: 'official' })
    expect(officialRes.list.map((p) => p.pluginId).sort()).toEqual(['calculator', 'cleaner', 'snippets'])
    expect(officialRes.list.find((p) => p.pluginId === 'snippets')).toMatchObject({
      author: 'ZTools Team', is_official: true, source_type: 'official'
    })
    expect(rawPayload.plugins[0].author).toBe('ZTools Team')
  })

  it('[集成] 远端 CDN 返回旧版冗长插件名称或英文分类时，自动对齐为 plugins 仓库最新精简名称与标准四字分类', async () => {
    const staleRemotePlugins = [
      { id: 'startup-manager', name: '开机加速与启动项管理', description: '旧描述', category: ['系统工具'], author: 'ZTools Team' },
      { id: 'cleaner', name: '系统垃圾深度清理', description: '旧描述', category: ['系统工具'], author: 'ZTools Team' },
      { id: 'context-menu', name: '系统右键菜单管理', description: '旧描述', category: ['系统工具'], author: 'ZTools Team' },
      { id: 'disk-analyzer', name: '磁盘空间透视分析器', description: '旧描述', category: ['系统工具'], author: 'ZTools Team' },
      { id: 'network-adapter', name: '网络适配器', description: '旧描述', category: 'system', author: 'ZTools Team' }
    ]
    const manager = new StoreCatalogManager({
      apiBaseUrl: '',
      fetchRemote: async () => ({ list: staleRemotePlugins }),
      getOfficialList: () => []
    })
    const res = await manager.query({ category: '系统工具', pageSize: 20 })
    const byId = Object.fromEntries(res.list.map((p) => [p.pluginId, p]))
    expect(byId['startup-manager'].name).toBe('启动管理')
    expect(byId.cleaner.name).toBe('垃圾清理')
    expect(byId['context-menu'].name).toBe('右键菜单管理')
    expect(byId['disk-analyzer'].name).toBe('磁盘空间分析')
    expect(byId['network-adapter'].name).toBe('网卡管理')
    expect(byId['network-adapter'].category).toEqual(['网络工具', '系统工具'])
  })
})


describe('StoreCatalogManager 搜索按匹配程度排序', () => {
  const catalog = [
    { id: 'ocr-pro', name: '图片识字增强', description: '截屏后识别文字', downloads: 9000, author: 'alice', is_official: false, source_type: 'community' },
    { id: 'screenshot', name: '截屏与贴图', description: '查看截图', downloads: 10, author: 'ZTools Team', is_official: true },
    { id: 'snip', name: '截屏标注', description: '', downloads: 500, author: 'bob', is_official: false, source_type: 'community' },
    { id: 'clipboard', name: '剪贴板', description: '', downloads: 99999, author: 'carol', is_official: false, source_type: 'community' },
    { id: 'pdf-tools', name: 'PDF 工具箱', description: '合并拆分', keywords: ['pdf', '合并'], downloads: 3, author: 'dave', is_official: false, source_type: 'community' }
  ]
  const manager = () => new StoreCatalogManager({
    apiBaseUrl: '',
    getStaticCatalog: async () => ({ plugins: catalog }),
    getOfficialList: () => []
  })

  it('有搜索词时先按匹配程度，同档官方在前、再按下载量；只在描述里出现的排最后', async () => {
    const res = await manager().query({ keyword: '截屏' })
    expect(res.list.map((p) => p.pluginId)).toEqual(['screenshot', 'snip', 'ocr-pro'])
    expect(res.total).toBe(3)
  })

  it('拼音、首字母与触发词都能搜到；没有搜索词时保持官方置顶 + 下载量排序', async () => {
    const m = manager()
    expect((await m.query({ keyword: 'jp' })).list[0].pluginId).toBe('screenshot')
    expect((await m.query({ keyword: 'jieping' })).list.map((p) => p.pluginId)).toEqual(['screenshot', 'snip'])
    expect((await m.query({ keyword: '合并' })).list.map((p) => p.pluginId)).toEqual(['pdf-tools'])
    expect((await m.query({ keyword: 'alice' })).list.map((p) => p.pluginId)).toEqual(['ocr-pro'])
    const all = await m.query({})
    expect(all.list[0].pluginId).toBe('screenshot')
    expect(all.list.slice(1).map((p) => p.pluginId)).toEqual(['clipboard', 'ocr-pro', 'snip', 'pdf-tools'])
  })

  it('[边界] 搜索词只有空白视为没有搜索词；匹配不到返回空页', async () => {
    const m = manager()
    expect((await m.query({ keyword: '   ' })).total).toBe(catalog.length)
    expect(await m.query({ keyword: '不存在的插件' })).toMatchObject({ list: [], total: 0, lastPage: 1 })
  })

  it('[国际化] 字符串排序透传 getCurrentLocale() 给 localeCompare', async () => {
    const originalLocale = getCurrentLocale()
    const localeCompareSpy = vi.spyOn(String.prototype, 'localeCompare')
    try {
      setI18nLocale('en-US')
      await manager().query({ sort: 'name', direction: 'asc' })
      expect(localeCompareSpy.mock.calls.some((args) => args[1] === 'en-US')).toBe(true)

      localeCompareSpy.mockClear()
      setI18nLocale('zh-CN')
      await manager().query({ sort: 'name', direction: 'asc' })
      expect(localeCompareSpy.mock.calls.some((args) => args[1] === 'zh-CN')).toBe(true)
    } finally {
      localeCompareSpy.mockRestore()
      setI18nLocale(originalLocale)
    }
  })

  it('[国际化] sort="name" 按当前生效语言的本地化名称排序，热切换语言后重排生效', async () => {
    const originalLocale = getCurrentLocale()
    const bilingualCatalog = [
      {
        id: 'tool-a',
        name: '竹子工具',
        i18n: { 'en-US': { name: 'Alpha Tool' } },
        author: 'alice',
        is_official: false,
        source_type: 'community'
      },
      {
        id: 'tool-b',
        name: '阿里工具',
        i18n: { 'en-US': { name: 'Zebra Tool' } },
        author: 'bob',
        is_official: false,
        source_type: 'community'
      }
    ]
    const bilingualManager = new StoreCatalogManager({
      apiBaseUrl: '',
      getStaticCatalog: async () => ({ plugins: bilingualCatalog }),
      getOfficialList: () => []
    })

    try {
      setI18nLocale('zh-CN')
      const zhRes = await bilingualManager.query({ sort: 'name', direction: 'asc' })
      expect(zhRes.list.map((p) => p.pluginId)).toEqual(['tool-b', 'tool-a'])

      setI18nLocale('en-US')
      const enRes = await bilingualManager.query({ sort: 'name', direction: 'asc' })
      expect(enRes.list.map((p) => p.pluginId)).toEqual(['tool-a', 'tool-b'])
    } finally {
      setI18nLocale(originalLocale)
    }
  })
})

describe('StoreCatalogManager O(1) 索引、TTL 状态、单趟来源计数与分类概览聚合', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('getById 命中 _catalogById O(1) 索引，且测试直接替换 _catalog 时自动回退线性查找', async () => {
    const manager = new StoreCatalogManager({
      fetchRemote: async () => ({
        plugins: [
          { id: 'alpha', name: 'Alpha', downloads: 10 },
          { id: 'beta', name: 'Beta', downloads: 20 }
        ]
      }),
      getOfficialList: () => []
    })

    expect(manager.hasFreshCatalog()).toBe(false)
    await manager.ensureCatalog(true)
    expect(manager.hasFreshCatalog()).toBe(true)
    expect(manager._catalogById.size).toBe(2)
    expect(manager.getById('ALPHA')).toMatchObject({ pluginId: 'alpha', name: 'Alpha' })
    expect(manager.getById('missing')).toBeNull()

    // 模拟单测直接手改 _catalog 数组
    manager._catalog = [{ id: 'manual-only', pluginId: 'manual-only', name: '手工注入' }]
    expect(manager.getById('manual-only')).toMatchObject({ pluginId: 'manual-only', name: '手工注入' })
  })

  it('hasFreshCatalog 在 TTL 过期后返回 false', async () => {
    vi.useFakeTimers()
    const manager = new StoreCatalogManager({
      fetchRemote: async () => ({ plugins: [{ id: 'a', name: 'A' }] }),
      getOfficialList: () => [],
      ttlMs: 1000
    })
    await manager.ensureCatalog(true)
    expect(manager.hasFreshCatalog()).toBe(true)
    vi.advanceTimersByTime(1001)
    expect(manager.hasFreshCatalog()).toBe(false)
  })

  it('countBySource 单趟统计全部/官方/社区，结果与三次 query 完全等价', async () => {
    const catalog = [
      { id: 'off-sys', name: '系统监控', author: 'ZTools Team', is_official: true, category: '系统工具', downloads: 100 },
      { id: 'com-sys', name: '社区系统工具', author: 'alice', source_type: 'community', category: '系统工具', downloads: 50 },
      { id: 'com-dev', name: '开发辅助', author: 'bob', source_type: 'community', category: '开发工具', downloads: 300 }
    ]
    const manager = new StoreCatalogManager({
      fetchRemote: async () => ({ plugins: catalog }),
      getOfficialList: () => []
    })

    expect(await manager.countBySource({})).toEqual({ all: 3, official: 1, community: 2 })
    expect(await manager.countBySource({ category: '系统工具' })).toEqual({ all: 2, official: 1, community: 1 })
    expect(await manager.countBySource({ keyword: '系统' })).toEqual({ all: 2, official: 1, community: 1 })
    expect(await manager.countBySource({ ids: ['off-sys', 'com-dev'] })).toEqual({ all: 2, official: 1, community: 1 })
    expect(await manager.countBySource({ keyword: '不存在' })).toEqual({ all: 0, official: 0, community: 0 })
  })

  it('queryCategoryOverview 单趟按 categoryId 分组排序切片，total 为去重目录总数', async () => {
    const catalog = [
      { id: 'com-high', name: '社区高下载', author: 'alice', source_type: 'community', category: '系统工具', downloads: 9999 },
      { id: 'off-low', name: '官方低下载', author: 'ZTools Team', is_official: true, category: ['系统工具', '网络工具'], downloads: 5 },
      { id: 'com-mid', name: '社区中下载', author: 'bob', source_type: 'community', category: '系统工具', downloads: 500 }
    ]
    const manager = new StoreCatalogManager({
      fetchRemote: async () => ({ plugins: catalog }),
      getOfficialList: () => []
    })

    const overview = await manager.queryCategoryOverview(
      [
        { id: 'system', name: '系统工具' },
        { id: 'network', name: '网络工具' },
        { id: 'ai', name: 'AI 工具' }
      ],
      2
    )
    expect(overview.total).toBe(3)
    expect(overview.groups.map((g) => g.id)).toEqual(['system', 'network'])
    // 系统工具共 3 项，切片 2 项：官方置顶，其后按下载量降序
    expect(overview.groups[0].total).toBe(3)
    expect(overview.groups[0].plugins.map((p) => p.pluginId)).toEqual(['off-low', 'com-high'])
    expect(overview.groups[1].total).toBe(1)
    expect(overview.groups[1].plugins.map((p) => p.pluginId)).toEqual(['off-low'])
    // 空分类列表时返回空 groups 但保留 total
    expect(await manager.queryCategoryOverview([], 8)).toEqual({ groups: [], total: 3 })
  })
})

describe('StoreCatalogManager 本地快照零延迟预热与并发保护', () => {
  afterEach(() => vi.restoreAllMocks())

  it('ensureLocalSnapshotLoaded 优先加载本地快照且不标记远程已同步，不阻断后续远程拉取', async () => {
    const fetchRemote = vi.fn().mockResolvedValue({
      plugins: [{ id: 'remote-fresh', name: '远程新插件', downloads: 99 }]
    })
    const manager = new StoreCatalogManager({
      fetchRemote,
      getLocalSnapshot: async () => [{ id: 'snap-tool', name: '快照插件', downloads: 10 }],
      getOfficialList: () => []
    })

    const snap = await manager.ensureLocalSnapshotLoaded()
    expect(snap.loaded).toBe(true)
    expect(snap.source).toBe('local_snapshot')
    expect(manager._catalog.map((p) => p.pluginId)).toEqual(['snap-tool'])
    expect(manager.hasFreshCatalog()).toBe(false)
    expect(fetchRemote).not.toHaveBeenCalled()

    const synced = await manager.ensureCatalog(false)
    expect(fetchRemote).toHaveBeenCalledOnce()
    expect(synced.source).toBe('remote')
    expect(manager._catalog.map((p) => p.pluginId)).toEqual(['remote-fresh'])
    expect(manager.hasFreshCatalog()).toBe(true)
  })

  it('[并发竞态] 慢磁盘本地快照晚于远程同步返回时，绝不覆盖刚拉取的新目录', async () => {
    let resolveSnapshot
    const manager = new StoreCatalogManager({
      fetchRemote: async () => ({ plugins: [{ id: 'remote-win', name: '远程胜出' }] }),
      getLocalSnapshot: () => new Promise((resolve) => { resolveSnapshot = resolve }),
      getOfficialList: () => []
    })

    const snapPromise = manager.ensureLocalSnapshotLoaded()
    await manager.ensureCatalog(true)
    expect(manager._catalog.map((p) => p.pluginId)).toEqual(['remote-win'])

    resolveSnapshot([{ id: 'stale-snap', name: '陈旧快照' }])
    const snapRes = await snapPromise
    expect(snapRes.loaded).toBe(false)
    expect(manager._catalog.map((p) => p.pluginId)).toEqual(['remote-win'])
  })
})

describe('StoreCatalogManager 展示用目录：有数据先显示，过期在后台补上', () => {
  const TTL_MS = 60_000
  const FALLBACK_MS = 15_000
  const TIMEOUT_MS = 8_000
  const OLD = [
    { id: 'old-system', name: '旧系统工具', author: 'alice', source_type: 'community', category: '系统工具', downloads: 9 },
    { id: 'old-revoked', name: '旧下架插件', author: 'bob', source_type: 'community', category: '系统工具', revoked: true, revoked_reason: '有安全问题' }
  ]
  const NEW = [{ id: 'new-dev', name: '新开发工具', author: 'carol', source_type: 'community', category: '开发工具', downloads: 3 }]
  const never = () => new Promise(() => {})

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const createDisplayManager = (options = {}) =>
    new StoreCatalogManager({
      getOfficialList: () => [builtinCalculator],
      ttlMs: TTL_MS,
      fallbackTtlMs: FALLBACK_MS,
      remoteTimeoutMs: TIMEOUT_MS,
      ...options
    })

  /** 先同步一份旧目录并让它过期，之后的远程请求由 next 决定 */
  const createExpiredManager = async (next, options = {}) => {
    const fetchRemote = vi.fn().mockResolvedValueOnce({ plugins: OLD }).mockImplementation(next)
    const manager = createDisplayManager({ fetchRemote, ...options })
    await manager.ensureCatalog()
    vi.advanceTimersByTime(TTL_MS + 1)
    expect(manager.hasFreshCatalog()).toBe(false)
    return { manager, fetchRemote }
  }

  /** 不推进时间，只看 Promise 是否已有结果 */
  const isSettled = async (promise) => {
    let settled = false
    const mark = () => { settled = true }
    promise.then(mark, mark)
    await vi.advanceTimersByTimeAsync(0)
    return settled
  }

  const ids = (list) => list.map((p) => p.pluginId)

  it('目录过期且远程一直不返回时，列表、来源统计和分类概览都直接用已有目录，也不会自己发请求', async () => {
    const { manager, fetchRemote } = await createExpiredManager(never)

    const page = await manager.query({ category: '系统工具' })
    expect(ids(page.list)).toEqual(['old-system'])
    expect(await manager.countBySource({ category: '系统工具' })).toEqual({ all: 1, official: 0, community: 1 })
    const overview = await manager.queryCategoryOverview([{ id: 'system', name: '系统工具' }], 8)
    expect(ids(overview.groups[0].plugins)).toEqual(['old-system'])
    expect(fetchRemote).toHaveBeenCalledTimes(1)
  })

  it('ensureCatalog 不受影响：目录过期后仍要等到最新目录才返回', async () => {
    let resolveRemote
    const { manager, fetchRemote } = await createExpiredManager(() => new Promise((resolve) => { resolveRemote = resolve }))
    expect(manager.hasDisplayableCatalog()).toBe(true)

    const pending = manager.ensureCatalog()
    expect(await isSettled(pending)).toBe(false)
    resolveRemote({ plugins: NEW })
    const result = await pending
    expect(result.source).toBe('remote')
    expect(ids(result.catalog)).toContain('new-dev')
    expect(fetchRemote).toHaveBeenCalledTimes(2)
  })

  it('冷启动有本地快照时先用快照，不等远程', async () => {
    const fetchRemote = vi.fn(never)
    const manager = createDisplayManager({ fetchRemote, getLocalSnapshot: async () => OLD })
    const page = await manager.query({ category: '系统工具' })
    expect(ids(page.list)).toEqual(['old-system'])
    expect(fetchRemote).not.toHaveBeenCalled()
  })

  it('冷启动没有快照时不拿内置清单充数，等到远程返回；远程超时才回退内置清单', async () => {
    let resolveRemote
    const manager = createDisplayManager({ fetchRemote: () => new Promise((resolve) => { resolveRemote = resolve }) })
    const pending = manager.query({})
    expect(await isSettled(pending)).toBe(false)
    expect(manager.hasDisplayableCatalog()).toBe(false)
    resolveRemote({ plugins: NEW })
    expect(ids((await pending).list)).toEqual(['calculator', 'new-dev'])

    const offline = createDisplayManager({ fetchRemote: never })
    const offlinePage = offline.query({})
    expect(await isSettled(offlinePage)).toBe(false)
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
    expect(ids((await offlinePage).list)).toEqual(['calculator'])
  })

  it('isBuiltinPreload 只在「预热放入内置清单、同步还没有结论」时为真', async () => {
    let settle
    const remote = () => new Promise((resolve, reject) => { settle = { resolve, reject } })
    const start = async () => {
      const manager = createDisplayManager({ fetchRemote: remote })
      expect(manager.isBuiltinPreload()).toBe(false)
      await manager.ensureLocalSnapshotLoaded()
      const syncing = manager.ensureCatalog()
      await vi.advanceTimersByTimeAsync(0)
      expect(manager.isBuiltinPreload()).toBe(true)
      return { manager, syncing }
    }

    const online = await start()
    settle.resolve({ plugins: NEW })
    await online.syncing
    expect(online.manager.isBuiltinPreload()).toBe(false)

    // 同步失败后仍是内置清单，但这时它就是离线用户真正能用的全部内容
    const offline = await start()
    settle.reject(new Error('离线'))
    await offline.syncing
    expect(offline.manager.lastSource).toBe('official_builtin')
    expect(offline.manager.isBuiltinPreload()).toBe(false)

    const withSnapshot = createDisplayManager({ fetchRemote: never, getLocalSnapshot: async () => OLD })
    await withSnapshot.ensureLocalSnapshotLoaded()
    expect(withSnapshot.isBuiltinPreload()).toBe(false)
  })

  it('isCatalogUnavailable 只在同步已经失败、手里只有内置清单时为真；重试成功后恢复', async () => {
    let settle
    const manager = createDisplayManager({ fetchRemote: () => new Promise((resolve, reject) => { settle = { resolve, reject } }) })
    expect(manager.isCatalogUnavailable()).toBe(false)
    await manager.ensureLocalSnapshotLoaded()
    let syncing = manager.ensureCatalog()
    await vi.advanceTimersByTimeAsync(0)
    expect(manager.isCatalogUnavailable()).toBe(false)
    settle.reject(new Error('离线'))
    await syncing
    expect(manager.isCatalogUnavailable()).toBe(true)

    syncing = manager.ensureCatalog(true)
    await vi.advanceTimersByTimeAsync(0)
    settle.resolve({ plugins: NEW })
    await syncing
    expect(manager.isCatalogUnavailable()).toBe(false)

    const withSnapshot = createDisplayManager({ fetchRemote: async () => { throw new Error('离线') }, getLocalSnapshot: async () => OLD })
    await withSnapshot.ensureCatalog()
    expect(withSnapshot.lastSource).toBe('local_snapshot')
    expect(withSnapshot.isCatalogUnavailable()).toBe(false)
  })

  it('过滤模式切换后不展示按旧模式过滤的目录，按新模式重新取', async () => {
    let devMode = false
    const fetchRemote = vi.fn(async () => ({ plugins: [...NEW, { id: 'win-only', name: '仅 Windows', platforms: ['windows'] }] }))
    const manager = createDisplayManager({
      fetchRemote,
      getOfficialList: () => [],
      getFilterMode: () => devMode,
      isPlatformSupported: (item, includeAll) => includeAll || !item.platforms
    })
    expect(ids((await manager.query({})).list)).toEqual(['new-dev'])

    devMode = true
    expect(manager.hasDisplayableCatalog()).toBe(false)
    expect(ids((await manager.query({})).list).sort()).toEqual(['new-dev', 'win-only'])
    expect(fetchRemote).toHaveBeenCalledTimes(2)
  })

  it('后台刷新成功后换成新目录', async () => {
    const { manager } = await createExpiredManager(async () => ({ plugins: NEW }))
    expect(await manager.refreshInBackground()).toBe(true)
    expect(ids(manager._catalog)).toContain('new-dev')
    expect(manager.getById('old-system')).toBeNull()
    expect(manager.hasFreshCatalog()).toBe(true)
  })

  it('[故障] 后台刷新失败时目录、索引和下架记录都保持原样，冷却期内不再请求，过后可以恢复', async () => {
    let online = false
    const { manager, fetchRemote } = await createExpiredManager(
      async () => {
        if (!online) throw new Error('离线')
        return { plugins: NEW }
      },
      // 磁盘快照比内存里的更旧：失败时不能换成它
      { getLocalSnapshot: async () => [{ id: 'older-snapshot', name: '更旧的快照' }] }
    )
    const before = manager._catalog

    expect(await manager.refreshInBackground()).toBe(false)
    expect(manager._catalog).toBe(before)
    expect(manager.lastSource).toBe('remote')
    expect(manager.getById('old-system')).toMatchObject({ pluginId: 'old-system' })
    expect(manager.getById('older-snapshot')).toBeNull()
    expect(manager.isRevoked('old-revoked')).toMatchObject({ revoked: true, reason: '有安全问题' })

    // 冷却期内再刷新不发请求
    expect(fetchRemote).toHaveBeenCalledTimes(2)
    await manager.refreshInBackground()
    expect(fetchRemote).toHaveBeenCalledTimes(2)

    online = true
    vi.advanceTimersByTime(FALLBACK_MS + 1)
    expect(await manager.refreshInBackground()).toBe(true)
    expect(fetchRemote).toHaveBeenCalledTimes(3)
    expect(ids(manager._catalog)).toContain('new-dev')
  })

  it('[故障] 后台刷新一直不返回时按超时处理，期间和之后都能正常查询', async () => {
    const { manager } = await createExpiredManager(never)
    const refresh = manager.refreshInBackground()
    expect(ids((await manager.query({ category: '系统工具' })).list)).toEqual(['old-system'])
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS)
    expect(await refresh).toBe(false)
    expect(ids((await manager.query({ category: '系统工具' })).list)).toEqual(['old-system'])
  })

  it('[并发] 同时触发多次后台刷新只发一次请求，失败后仍是原目录', async () => {
    let rejectRemote
    const { manager, fetchRemote } = await createExpiredManager(() => new Promise((_, reject) => { rejectRemote = reject }))
    const before = manager._catalog
    const refreshes = [manager.refreshInBackground(), manager.refreshInBackground(), manager.refreshInBackground()]
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchRemote).toHaveBeenCalledTimes(2)
    rejectRemote(new Error('离线'))
    expect(await Promise.all(refreshes)).toEqual([false, false, false])
    expect(manager._catalog).toBe(before)
  })

  it('[并发] 刷新期间切换过滤模式且失败时，不把旧模式的目录放回来', async () => {
    let devMode = false
    let rejectRemote
    const { manager } = await createExpiredManager(
      () => new Promise((_, reject) => { rejectRemote = reject }),
      { getFilterMode: () => devMode }
    )
    const before = manager._catalog
    const refresh = manager.refreshInBackground()
    await vi.advanceTimersByTimeAsync(0)
    devMode = true
    rejectRemote(new Error('离线'))
    await vi.advanceTimersByTimeAsync(0)
    rejectRemote(new Error('离线'))
    expect(await refresh).toBe(false)
    expect(manager._catalog).not.toBe(before)
    expect(manager._builtFilterMode).toBe(true)
  })

  it('[故障] 目录内容异常导致同步中断时保留原目录，并进入冷却，不会每次操作都重新请求', async () => {
    const { manager, fetchRemote } = await createExpiredManager(async () => ({ plugins: [null] }))
    const before = manager._catalog
    await expect(manager.refreshInBackground()).rejects.toThrow()
    expect(manager._catalog).toBe(before)
    expect(ids((await manager.query({ category: '系统工具' })).list)).toEqual(['old-system'])

    await manager.refreshInBackground()
    expect(fetchRemote).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(FALLBACK_MS + 1)
    await expect(manager.refreshInBackground()).rejects.toThrow()
    expect(fetchRemote).toHaveBeenCalledTimes(3)
  })
})
