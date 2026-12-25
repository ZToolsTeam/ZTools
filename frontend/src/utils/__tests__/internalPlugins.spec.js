import { beforeEach, describe, expect, it, vi } from 'vitest'
import router from '@/router'
import {
  INTERNAL_PLUGINS,
  INTERNAL_PLUGIN_DEFINITIONS,
  isPluginApiAvailable,
  openInternalPlugin,
  openSettings
} from '../internalPlugins'

describe('internalPlugins 门面', () => {
  beforeEach(() => {
    delete window.ztools
    delete window.__ztoolsToast
    delete window.__ztoolsLauncher
    delete window.__ztoolsWindowMode
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('常量定义完备且不可变', () => {
    expect(INTERNAL_PLUGINS.SETTINGS).toBe('internal-settings')
    // 调试控制台已删除，不再有 internal-developer 内置插件
    expect(Object.keys(INTERNAL_PLUGINS)).toEqual(['SETTINGS'])
    expect(INTERNAL_PLUGIN_DEFINITIONS[INTERNAL_PLUGINS.SETTINGS].fallbackRoute.name).toBe('advanced-settings')
  })

  it('isPluginApiAvailable 正确感知原生环境', () => {
    expect(isPluginApiAvailable()).toBe(false)

    window.ztools = { plugin: { open: vi.fn() } }
    expect(isPluginApiAvailable()).toBe(true)
  })

  it('原生环境下优先调用 window.ztools.plugin.open 并返回原生成功结果', async () => {
    const mockOpen = vi.fn().mockResolvedValue({ success: true, instanceId: 'inst-1' })
    window.ztools = { plugin: { open: mockOpen } }

    const res = await openInternalPlugin('internal-settings', { foo: 'bar' })
    expect(mockOpen).toHaveBeenCalledWith('internal-settings', { foo: 'bar' })
    expect(res).toEqual({
      success: true,
      native: true,
      type: 'native',
      data: { success: true, instanceId: 'inst-1' }
    })
  })

  it('校验 payload 参数类型与超限情况', async () => {
    await expect(openInternalPlugin('internal-settings', 'invalid-payload')).rejects.toThrow(TypeError)
    await expect(openInternalPlugin('internal-settings', [1, 2, 3])).rejects.toThrow(TypeError)

    const hugePayload = { big: 'x'.repeat(65 * 1024) }
    await expect(openInternalPlugin('internal-settings', hugePayload)).rejects.toThrow(RangeError)
  })

  it('纯 Web 环境或原生调用失败时，优雅降级导航到本地路由', async () => {
    const mockRouter = { push: vi.fn().mockResolvedValue(true) }

    // 纯 Web 环境：无 window.ztools
    const res = await openInternalPlugin('internal-settings', undefined, { router: mockRouter })
    expect(mockRouter.push).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'advanced-settings' })
    )
    expect(res.success).toBe(true)
    expect(res.fallback).toBe(true)
    expect(res.type).toBe('route')
  })

  it('openSettings 不携带启动参数，降级路由 query 为空', async () => {
    const mockOpen = vi.fn().mockResolvedValue({ success: true })
    window.ztools = { plugin: { open: mockOpen } }
    await openSettings({ preferRoute: false })
    expect(mockOpen).toHaveBeenCalledWith('internal-settings', undefined)

    const mockRouter = { push: vi.fn().mockResolvedValue(true) }
    await openSettings({ router: mockRouter })
    expect(mockRouter.push).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'advanced-settings', query: {} })
    )
  })


  it('无路由且无原生支持时给出友好提示', async () => {
    const mockToast = vi.fn()
    window.__ztoolsToast = mockToast

    const res = await openInternalPlugin('unknown-plugin', undefined, { router: null })
    expect(res.success).toBe(false)
    expect(res.fallback).toBe(true)
    expect(res.type).toBe('prompt')
    expect(mockToast).toHaveBeenCalledWith('info', expect.stringContaining('unknown-plugin'))
  })

  it('preferRoute 为 true 时跳过原生 plugin.open 直接走内部路由', async () => {
    const mockOpen = vi.fn().mockResolvedValue({ success: true })
    window.ztools = { plugin: { open: mockOpen } }
    const mockRouter = { push: vi.fn().mockResolvedValue(true) }

    const res = await openInternalPlugin('internal-settings', undefined, {
      preferRoute: true,
      router: mockRouter
    })

    expect(mockOpen).not.toHaveBeenCalled()
    expect(mockRouter.push).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'advanced-settings' })
    )
    expect(res.success).toBe(true)
    expect(res.fallback).toBe(true)
    expect(res.type).toBe('route')
  })

  it('openSettings 默认启用 preferRoute，在原生环境中直接极速导航', async () => {
    const mockOpen = vi.fn().mockResolvedValue({ success: true })
    window.ztools = { plugin: { open: mockOpen } }
    const mockRouter = { push: vi.fn().mockResolvedValue(true) }

    const res = await openSettings({ router: mockRouter })

    expect(mockOpen).not.toHaveBeenCalled()
    expect(mockRouter.push).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'advanced-settings' })
    )
    expect(res.success).toBe(true)
  })

  it('当降级路由 push 发生异常时，安全降级至兜底友好提示', async () => {
    const mockToast = vi.fn()
    window.__ztoolsToast = mockToast
    const mockRouter = {
      push: vi.fn().mockRejectedValue(new Error('Navigation cancelled'))
    }

    const res = await openInternalPlugin('internal-settings', undefined, {
      preferRoute: true,
      router: mockRouter
    })

    expect(res.success).toBe(false)
    expect(res.fallback).toBe(true)
    expect(res.type).toBe('prompt')
    expect(mockToast).toHaveBeenCalledWith('info', expect.stringContaining('系统设置'))
  })

  it('在悬浮条窗口或独立分离插件窗调用 openSettings 时，委托主窗口 expandToDashboard 打开设置页', async () => {
    const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { expandToDashboard }
    window.__ztoolsWindowMode = 'launcher'

    const resLauncher = await openSettings()
    expect(expandToDashboard).toHaveBeenCalledWith('/advanced-settings')
    expect(resLauncher).toEqual(
      expect.objectContaining({ success: true, fallback: true, type: 'route' })
    )

    expandToDashboard.mockClear()
    window.__ztoolsWindowMode = 'popout'
    const resPopout = await openSettings({ routeOptions: { query: { tab: 'hotkey' } } })
    expect(expandToDashboard).toHaveBeenCalledWith('/advanced-settings?tab=hotkey')
    expect(resPopout.success).toBe(true)
  })

  it.each(['/?mode=launcher&nativeCorners=1#/launcher', '/#/popout/json-format?feature=format'])(
    '没有窗口标记时按宿主的真实地址 %s 识别辅助窗口，设置页交给主窗口打开', async (address) => {
      const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
      window.__ztoolsLauncher = { expandToDashboard }
      window.history.replaceState(null, '', address)
      await openSettings()
      expect(expandToDashboard).toHaveBeenCalledWith('/advanced-settings')
    }
  )

  it.each(['/#/list?q=launcher', '/#/list?q=/popout/', '/#/details/launcher'])(
    '主窗口停在 %s 时不当成辅助窗口，设置页就在本窗口打开', async (address) => {
      const expandToDashboard = vi.fn().mockResolvedValue({ success: true })
      const push = vi.spyOn(router, 'push').mockResolvedValue()
      window.__ztoolsLauncher = { expandToDashboard }
      window.__ztoolsWindowMode = 'dashboard'
      window.history.replaceState(null, '', address)
      expect(await openSettings()).toMatchObject({ success: true, type: 'route' })
      expect(push).toHaveBeenCalledWith(expect.objectContaining({ name: 'advanced-settings' }))
      expect(expandToDashboard).not.toHaveBeenCalled()
    }
  )

  it('[破坏性] 辅助窗口下 expandToDashboard 返回失败或抛异常时不伪造成功，安全落入兜底提示', async () => {
    const mockToast = vi.fn()
    window.__ztoolsToast = mockToast
    window.__ztoolsWindowMode = 'launcher'

    const expandToDashboard = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: 'IPC 拒绝' })
      .mockRejectedValueOnce(new Error('IPC 通道已关闭'))
    window.__ztoolsLauncher = { expandToDashboard }

    const resFail = await openSettings()
    expect(resFail.success).toBe(false)
    expect(resFail.type).toBe('prompt')
    expect(mockToast).toHaveBeenCalledTimes(1)

    const resThrow = await openSettings()
    expect(resThrow.success).toBe(false)
    expect(resThrow.type).toBe('prompt')
    expect(mockToast).toHaveBeenCalledTimes(2)
  })
})

