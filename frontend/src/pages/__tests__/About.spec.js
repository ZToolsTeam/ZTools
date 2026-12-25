import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import UpdateAPI from '../../../public/js/cef-ipc/src/api/update'
import { AUTO_WEB_OTA_STORAGE_KEY } from '@/composables/useAppUpdate'
import About from '../About.vue'

vi.mock('@edition', () => ({ EDITION: 'commercial', isOnline: true }))

describe('关于页热更新能力', () => {
  const toggle = '[role="switch"]'
  const status = { success: true, version: '1.3.3.2', isBundled: true }
  const app = { version: '1.3.3.3' }
  let wrapper
  let call

  beforeEach(() => {
    call = vi.fn()
    vi.stubGlobal('ztools', { update: new UpdateAPI({ call }) })
    vi.stubGlobal('__showUpdateNotification', vi.fn())
  })

  afterEach(() => {
    wrapper?.unmount()
    localStorage.removeItem(AUTO_WEB_OTA_STORAGE_KEY)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it.each([
    ['未配置', { ...status, enabled: false }],
    ['未上报', status],
    ['类型错误', { ...status, enabled: 'true' }],
    ['查询失败', { success: false, enabled: true }]
  ])('%s时隐藏开关并保留整包更新', async (_scenario, response) => {
    call.mockResolvedValueOnce(response).mockResolvedValueOnce({ success: true, app, web: null })
    wrapper = mount(About)
    await flushPromises()
    expect(wrapper.find(toggle).exists()).toBe(false)
    await wrapper.findAll('button').find(button => button.text() === '检查更新').trigger('click')
    await flushPromises()
    expect(call).toHaveBeenCalledWith('update_check', { source: 'manual' })
    expect(window.__showUpdateNotification).toHaveBeenCalledWith('app', app)
  })

  it('仅在主进程确认可用后显示开关，用户可以关闭自动热更新', async () => {
    call.mockResolvedValueOnce({ ...status, enabled: true })
    wrapper = mount(About)
    expect(wrapper.find(toggle).exists()).toBe(false)
    await flushPromises()
    expect(wrapper.get(toggle).attributes('aria-checked')).toBe('true')
    expect(wrapper.get(toggle).attributes('aria-label')).toBe('界面自动热更新')
    await wrapper.get(toggle).trigger('click')
    expect(wrapper.get(toggle).attributes('aria-checked')).toBe('false')
    expect(wrapper.text()).toContain('已关闭（仅手动）')
    expect(localStorage.getItem(AUTO_WEB_OTA_STORAGE_KEY)).toBe('false')
  })

  it('点开关旁边的状态文字也只切换一次', async () => {
    call.mockResolvedValueOnce({ ...status, enabled: true })
    wrapper = mount(About, { attachTo: document.body })
    await flushPromises()
    await wrapper.get('label').trigger('click')
    expect(wrapper.get(toggle).attributes('aria-checked')).toBe('false')
    expect(localStorage.getItem(AUTO_WEB_OTA_STORAGE_KEY)).toBe('false')
  })

  it('无热更新能力时仍能从已激活的版本恢复内置版', async () => {
    call.mockResolvedValueOnce({ ...status, enabled: false, isBundled: false, pendingVersion: '1.3.3.3' })
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ ...status, enabled: false })
    wrapper = mount(About)
    await flushPromises()
    expect(wrapper.text()).not.toContain('刷新生效')
    await wrapper.findAll('button').find(button => button.text() === '重置内置版').trigger('click')
    await flushPromises()
    expect(call).toHaveBeenCalledWith('update_web_reset_bundled', {})
    expect(wrapper.text()).not.toContain('重置内置版')
  })

  it('状态刷新异常时隐藏之前可用的开关', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = new Error('服务不可用')
    call.mockResolvedValueOnce({ ...status, enabled: true, isBundled: false })
      .mockResolvedValueOnce({ success: true })
      .mockRejectedValueOnce(error)
    wrapper = mount(About)
    await flushPromises()
    expect(wrapper.find(toggle).exists()).toBe(true)
    await wrapper.findAll('button').find(button => button.text() === '重置内置版').trigger('click')
    await flushPromises()
    expect(warning).toHaveBeenCalledWith(expect.any(String), error)
    expect(wrapper.find(toggle).exists()).toBe(false)
  })

  it('恢复被拒绝时提示失败，保留恢复入口', async () => {
    vi.stubGlobal('__ztoolsToast', vi.fn())
    call.mockResolvedValueOnce({ ...status, enabled: false, isBundled: false })
      .mockResolvedValueOnce({ success: false, message: '恢复失败' })
    wrapper = mount(About)
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === '重置内置版').trigger('click')
    await flushPromises()
    expect(window.__ztoolsToast).toHaveBeenCalledExactlyOnceWith('error', '恢复失败')
    expect(wrapper.text()).toContain('重置内置版')
  })
})
