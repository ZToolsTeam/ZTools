import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'

vi.mock('@edition', () => import('@/edition-oss/index.js'))

describe('工作台接收启动导航', () => {
  let router, navigate, fetchCatalog

  beforeEach(async () => {
    vi.resetModules()
    const { createHostNavigation } = await import('../hostNavigation')
    const component = { template: '<div />' }
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'my', component },
        { path: '/details/:pluginId', name: 'details', component },
        { path: '/advanced-settings', name: 'advanced-settings', component }
      ]
    })
    navigate = createHostNavigation(router)
    fetchCatalog = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ list: [
        { id: 'base64image' },
        { id: 'second-plugin' },
        { id: 'revoked-plugin', revoked: true },
        { id: 'draft-plugin', draft: true }
      ] })
    })
    vi.stubGlobal('fetch', fetchCatalog)
  })

  afterEach(() => vi.unstubAllGlobals())

  it('冷启动等待路由就绪后按市场 ID 进入详情，详情读取复用同一次目录请求', async () => {
    const pending = navigate({ marketPluginId: 'Base64Image' })
    await router.push('/')
    await pending
    expect(router.currentRoute.value.fullPath).toBe('/details/base64image')
    const { getPluginDetails } = await import('@/api/plugins')
    expect(await getPluginDetails('base64image')).toMatchObject({ pluginId: 'base64image' })
    expect(fetchCatalog).toHaveBeenCalledTimes(1)
  })

  it('未知、下架、草稿和非法导航均留在原页面', async () => {
    await router.push('/')
    for (const marketPluginId of ['unknown', 'revoked-plugin', 'draft-plugin', '', null]) {
      await navigate({ marketPluginId })
      expect(router.currentRoute.value.fullPath).toBe('/')
    }
    await navigate({ route: '//example.org' })
    expect(router.currentRoute.value.fullPath).toBe('/')
  })

  it('目录不可用时保留原页面并报告错误', async () => {
    await router.push('/')
    fetchCatalog.mockResolvedValueOnce({ ok: false, status: 503 })
    await expect(navigate({ marketPluginId: 'base64image' }))
      .rejects.toMatchObject({ code: 'PLUGIN_CATALOG_UNAVAILABLE' })
    expect(router.currentRoute.value.fullPath).toBe('/')
  })

  it('连续启动只采用最后一次请求，普通工作台导航也能取消旧请求', async () => {
    await router.push('/')
    await Promise.all([navigate({ marketPluginId: 'base64image' }), navigate({ marketPluginId: 'second-plugin' })])
    expect(router.currentRoute.value.fullPath).toBe('/details/second-plugin')
    await Promise.all([navigate({ marketPluginId: 'base64image' }), navigate({ route: '/advanced-settings' })])
    expect(router.currentRoute.value.fullPath).toBe('/advanced-settings')
  })

  it('等待目录时用户已经切换页面，旧结果不会覆盖用户操作', async () => {
    await router.push('/')
    const response = Promise.withResolvers()
    fetchCatalog.mockReturnValueOnce(response.promise)
    const pending = navigate({ marketPluginId: 'base64image' })
    await vi.waitFor(() => expect(fetchCatalog).toHaveBeenCalledOnce())
    await router.push('/advanced-settings')
    response.resolve({ ok: true, json: async () => [{ id: 'base64image' }] })
    await pending
    expect(router.currentRoute.value.fullPath).toBe('/advanced-settings')
  })
})
