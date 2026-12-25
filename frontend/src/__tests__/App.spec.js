/**
 * App 外壳接线：窗口身份识别与快捷键命令的结果报告。
 * 只替换与本用例无关的启动检查和子组件，状态仓库、事件订阅与命令执行链路都用真实代码。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/composables/useAppUpdate', () => ({
  useAppUpdate: () => ({ checkVersion: vi.fn().mockResolvedValue(null), silentWebUpdate: vi.fn() }),
  isUpdateUnsupported: () => false
}))

import App from '../App.vue'
import LauncherBar from '@/components/LauncherBar.vue'
import CloseConfirmModal from '@/components/CloseConfirmModal.vue'
import { usePluginsStore } from '@/stores/plugins'
import * as declarativeLoader from '@/utils/declarativePluginLoader'

describe('App 外壳', () => {
  let wrapper
  let handlers
  let hud
  let toast
  const previousZtools = window.ztools

  async function mountApp(address) {
    window.history.replaceState(null, '', address)
    const pinia = createPinia()
    setActivePinia(pinia)
    const store = usePluginsStore()
    store.installedPlugins = [{ pluginId: 'ocr', name: '文字识别' }]
    store.markRecent = vi.fn().mockResolvedValue()
    wrapper = shallowMount(App, {
      global: {
        plugins: [pinia],
        renderStubDefaultSlot: true,
        stubs: { RouterView: { template: '<main />' }, transition: false }
      }
    })
    await flushPromises()
    return store
  }

  beforeEach(() => {
    handlers = new Map()
    hud = vi.fn().mockResolvedValue({ success: true, data: {} })
    toast = vi.fn()
    window.ztools = {
      events: {
        subscribe: vi.fn().mockResolvedValue(),
        on: (name, handler) => handlers.set(name, handler),
        off: (name) => handlers.delete(name)
      }
    }
    window.__ztoolsElectron = { transport: { methods: { hud_show: hud } } }
    window.__ztoolsToast = toast
  })
  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    window.ztools = previousZtools
    delete window.__ztoolsElectron
    delete window.__ztoolsToast
    window.history.replaceState(null, '', '/')
    document.documentElement.classList.remove('is-launcher-window')
    vi.restoreAllMocks()
  })

  it('主窗口停在搜索 launcher 的市场页时重新加载，显示的仍是工作台', async () => {
    await mountApp('/#/list?q=launcher')
    expect(wrapper.findComponent(LauncherBar).exists()).toBe(false)
    expect(wrapper.findComponent(CloseConfirmModal).exists()).toBe(true)
    expect(document.documentElement.classList.contains('is-launcher-window')).toBe(false)
    expect(handlers.has('declarative_noview_hotkey')).toBe(true)
  })

  it('宿主按真实地址打开悬浮条时只显示悬浮条，不订阅主窗口的快捷键事件', async () => {
    await mountApp('/?mode=launcher&nativeCorners=1#/launcher')
    expect(wrapper.findComponent(LauncherBar).exists()).toBe(true)
    expect(wrapper.findComponent(CloseConfirmModal).exists()).toBe(false)
    expect(document.documentElement.classList.contains('is-launcher-window')).toBe(true)
    expect(handlers.has('declarative_noview_hotkey')).toBe(false)
  })

  it('快捷键命令的成功与失败都走系统 HUD，并写上插件名称；卸载后不再接收事件', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const execute = vi.spyOn(declarativeLoader, 'executeDeclarativeNoViewCommand')
      .mockResolvedValueOnce({ success: true, message: '已复制 12 个字符', result: '已复制 12 个字符' })
      .mockRejectedValueOnce(Object.assign(new Error('外层说明'), { code: 'NO_VIEW_EXECUTION_ERROR', cause: new Error('剪贴板里没有图片') }))
    const store = await mountApp('/#/')
    const envelope = { type: 'declarative_noview_hotkey', payload: { pluginId: 'ocr', featureCode: 'ocr-clipboard' } }

    handlers.get('declarative_noview_hotkey')(envelope)
    await flushPromises()
    handlers.get('declarative_noview_hotkey')(envelope)
    await flushPromises()

    expect(execute).toHaveBeenCalledWith('ocr', { featureCode: 'ocr-clipboard' })
    expect(store.markRecent).toHaveBeenCalledWith('ocr')
    expect(hud.mock.calls.map(([request]) => request.params.message)).toEqual([
      '已复制 12 个字符',
      '执行「文字识别」快捷键命令失败: 剪贴板里没有图片'
    ])
    expect(toast).not.toHaveBeenCalled()

    wrapper.unmount()
    wrapper = null
    expect(handlers.has('declarative_noview_hotkey')).toBe(false)
  })
})
