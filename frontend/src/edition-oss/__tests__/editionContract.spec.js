/**
 * @edition 接口契约：开源版与官方版必须导出同一套名字与类型，公共代码才能无差别使用。
 * 开源版直接导入本目录校验；当前构建实际使用的版本经 @edition 别名动态加载（带有官方版扩展时是官方版，开源仓库是开源版），
 * 两边用同一套断言比对。公共代码不能直接写闭源组件目录的路径（开源导出会拦截），所以这里也只通过别名加载。
 */
import { describe, it, expect, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import * as oss from '../index.js'

const EXPECTED_EXPORTS = {
  EDITION: 'string',
  isOnline: 'boolean',
  nativeCatalogUrl: 'string',
  localeMessages: 'object',
  rootRoutes: 'array',
  layoutRoutes: 'array',
  preloadRouteLoaders: 'array',
  headerExtraComponents: 'array',
  topBarExtraComponents: 'array',
  layoutExtraComponents: 'array',
  feedbackEntry: 'object',
  useFeedbackIndicator: 'function',
  pluginDetailSections: 'array',
  auth: 'object',
  useUserStore: 'function',
  onAuthRequired: 'function',
  track: 'function',
  setTrackingWebVersion: 'function',
  onAppStart: 'function',
  cloudSync: 'object',
  pluginLifecycle: 'object',
  pluginRatings: 'object',
  pluginStats: 'object'
}

function typeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function assertContract(mod) {
  expect(Object.keys(mod).sort()).toEqual(Object.keys(EXPECTED_EXPORTS).sort())
  for (const [name, expected] of Object.entries(EXPECTED_EXPORTS)) {
    expect(expected.split('|'), `${name} 的类型`).toContain(typeOf(mod[name]))
  }
  // 反馈入口二选一：要么站内路由，要么外部链接
  const entry = mod.feedbackEntry
  expect(typeof entry.title).toBe('string')
  expect(Boolean(entry.routeName) !== Boolean(entry.externalUrl)).toBe(true)
  expect(typeof mod.auth.isAuthenticated).toBe('function')
  expect(typeof mod.auth.ensureCanInstall).toBe('function')
  // 云同步：公共代码直接调用，两边都必须提供同样的方法
  expect(typeof mod.cloudSync.enabled).toBe('boolean')
  for (const name of ['pullFavorites', 'pullHomeLayout', 'push']) {
    expect(typeof mod.cloudSync[name], `cloudSync.${name}`).toBe('function')
  }
  // 安装上报与评分：公共代码直接调用，两边都必须提供同样的方法
  expect(typeof mod.pluginLifecycle.enabled).toBe('boolean')
  for (const name of ['onInstalled', 'onUninstalled']) {
    expect(typeof mod.pluginLifecycle[name], `pluginLifecycle.${name}`).toBe('function')
  }
  expect(typeof mod.pluginRatings.enabled).toBe('boolean')
  expect(typeOf(mod.pluginRatings.summaries)).toBe('object')
  for (const name of ['loadAll', 'load']) {
    expect(typeof mod.pluginRatings[name], `pluginRatings.${name}`).toBe('function')
  }
  expect(typeof mod.pluginStats.enabled).toBe('boolean')
  expect(typeOf(mod.pluginStats.summaries)).toBe('object')
  expect(typeof mod.pluginStats.loadAll, 'pluginStats.loadAll').toBe('function')
  for (const name of ['cloudSync', 'pluginLifecycle', 'pluginRatings', 'pluginStats']) {
    expect(Object.isFrozen(mod[name]), `${name} 只读`).toBe(true)
  }
  // 详情页附加区块：'detail' 放进「插件详情」卡片底部，'card' 作为独立卡片
  for (const section of mod.pluginDetailSections) {
    expect(typeof section.key).toBe('string')
    expect(['detail', 'card']).toContain(section.placement)
    expect(typeof section.props).toBe('function')
    expect(section.component).toBeTruthy()
  }
  // 附加路由与组件都是只读列表，公共代码不能改动版本提供的内容
  for (const name of ['rootRoutes', 'layoutRoutes', 'preloadRouteLoaders', 'headerExtraComponents', 'topBarExtraComponents', 'layoutExtraComponents', 'pluginDetailSections']) {
    expect(Object.isFrozen(mod[name]), `${name} 只读`).toBe(true)
  }

}

describe('@edition 接口契约', () => {
  it('开源版导出完整，且默认离线：不提供后台、云同步、附加页面与详情页附加区块', async () => {
    assertContract(oss)
    expect(oss.EDITION).toBe('oss')
    expect(oss.isOnline).toBe(false)
    expect(oss.nativeCatalogUrl).toBe('')
    expect(oss).not.toHaveProperty('marketBackend')
    expect(oss.cloudSync.enabled).toBe(false)
    expect(oss.rootRoutes).toHaveLength(0)
    expect(oss.layoutRoutes).toHaveLength(0)
    expect(oss.pluginDetailSections).toHaveLength(0)
    expect(oss.headerExtraComponents).toHaveLength(0)
    expect(oss.topBarExtraComponents).toHaveLength(0)
    expect(oss.layoutExtraComponents).toHaveLength(0)
    expect(await oss.auth.isAuthenticated()).toBe(false)
    const onUnauthenticated = vi.fn()
    expect(await oss.auth.ensureCanInstall()).toBe(true)
    expect(await oss.auth.ensureCanInstall({ onUnauthenticated })).toBe(true)
    expect(onUnauthenticated).not.toHaveBeenCalled()
    expect(oss.onAppStart()).toBeUndefined()
    expect(oss.feedbackEntry.externalUrl).toBe('https://github.com/ZToolsTeam/ZTools/issues')
    expect(oss.useFeedbackIndicator().hasUnread.value).toBe(false)
    expect(oss.pluginLifecycle.enabled).toBe(false)
    expect(oss.pluginRatings.enabled).toBe(false)
    expect(Object.keys(oss.pluginRatings.summaries)).toHaveLength(0)
    expect(Object.isFrozen(oss.pluginRatings.summaries)).toBe(true)
    expect(oss.pluginStats.enabled).toBe(false)
    expect(Object.keys(oss.pluginStats.summaries)).toHaveLength(0)
    expect(Object.isFrozen(oss.pluginStats.summaries)).toBe(true)
  })

  it('[故障] 开源版的安装上报与评分不发任何请求、不读已安装列表、不碰 window.ztools', async () => {
    const fetchSpy = vi.fn()
    const originalFetch = globalThis.fetch
    globalThis.fetch = fetchSpy
    const isLoggedIn = vi.fn().mockResolvedValue(true)
    window.ztools = { user: { isLoggedIn, getToken: vi.fn() } }
    const getInstalledPluginIds = vi.fn().mockResolvedValue(['memo'])
    try {
      expect(oss.onAppStart({ getInstalledPluginIds })).toBeUndefined()
      expect(oss.pluginLifecycle.onInstalled('memo')).toBeUndefined()
      expect(oss.pluginLifecycle.onUninstalled('memo')).toBeUndefined()
      expect(oss.pluginLifecycle.onInstalled(undefined)).toBeUndefined()
      await expect(oss.pluginRatings.loadAll()).resolves.toBeUndefined()
      await expect(oss.pluginRatings.load('memo')).resolves.toBeUndefined()
      await expect(oss.pluginStats.loadAll({ throwOnError: true })).resolves.toBeNull()
      await new Promise((r) => setTimeout(r, 0))
      expect(oss.pluginRatings.summaries.memo).toBeUndefined()
      expect(oss.pluginStats.summaries.memo).toBeUndefined()
      expect(getInstalledPluginIds).not.toHaveBeenCalled()
      expect(isLoggedIn).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
      delete window.ztools
    }
  })

  it('[故障] 开源版的登录、统计与云同步钩子全部为空操作：不碰 window.ztools，不抛错', async () => {
    const report = vi.fn()
    const setWebVersion = vi.fn()
    const isLoggedIn = vi.fn().mockResolvedValue(true)
    window.ztools = { analytics: { report, setWebVersion }, user: { isLoggedIn } }
    try {
      // 需要登录的错误也不处理，交给调用方按普通错误提示
      for (const err of [{ status: 401 }, { need_login: true }, new Error('x'), null, undefined]) {
        expect(oss.onAuthRequired(err)).toBe(false)
        expect(oss.onAuthRequired(err, { message: 'm', level: 'error' })).toBe(false)
      }
      expect(oss.track('page_view', '', { page: 'x' })).toBeUndefined()
      expect(oss.setTrackingWebVersion('1.0.0')).toBeUndefined()

      const pluginsStore = { replaceFavorites: vi.fn(), pushToCloud: vi.fn(), installedPlugins: [], favorites: new Set() }
      await expect(oss.cloudSync.pullFavorites(pluginsStore)).resolves.toBeUndefined()
      await expect(oss.cloudSync.pullHomeLayout({ pluginsStore })).resolves.toBeUndefined()
      await expect(oss.cloudSync.push({ favorites: ['a'] })).resolves.toBeUndefined()

      expect(report).not.toHaveBeenCalled()
      expect(setWebVersion).not.toHaveBeenCalled()
      expect(isLoggedIn).not.toHaveBeenCalled()
      expect(pluginsStore.replaceFavorites).not.toHaveBeenCalled()
      expect(pluginsStore.pushToCloud).not.toHaveBeenCalled()
    } finally {
      delete window.ztools
    }
  })

  it('开源版用户状态始终未登录，外部强行写入登录态也不生效', async () => {
    setActivePinia(createPinia())
    const store = oss.useUserStore()
    expect(store.isLoggedIn).toBe(false)
    expect(store.isGuest).toBe(true)
    store.setLoginStatus(true, { id: 1, nickname: 'x' })
    expect(store.isLoggedIn).toBe(false)
    expect(store.userInfo).toBe(null)
    await store.checkLoginStatus()
    expect(store.isCheckingAuth).toBe(false)
    // 成对的监听方法可重复调用，不抛错
    store.initEventListeners()
    store.initEventListeners()
    store.cleanupEventListeners()
    store.cleanupEventListeners()
    await expect(store.logout()).resolves.toBeUndefined()
  })

  it('当前构建使用的版本（@edition）与开源版导出同一套接口', async () => {
    // 动态加载：官方版入口只在这条用例里加载，不影响上面只测开源版的用例
    const current = await import('@edition')
    assertContract(current)
    expect(['oss', 'commercial']).toContain(current.EDITION)
    expect(Object.keys(current).sort()).toEqual(Object.keys(oss).sort())
    expect(current).not.toHaveProperty('marketBackend')
    if (current.EDITION === 'oss') {
      expect(current.nativeCatalogUrl).toBe('')
    } else {
      const parsed = new URL(current.nativeCatalogUrl)
      expect(parsed.protocol).toBe('https:')
    }
  })
})
