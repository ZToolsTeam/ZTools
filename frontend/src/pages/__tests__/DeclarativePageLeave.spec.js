import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { h } from 'vue'

const loader = vi.hoisted(() => ({ load: vi.fn() }))
const popout = vi.hoisted(() => ({ request: vi.fn() }))
const hostWindow = vi.hoisted(() => ({ standalone: false }))

vi.mock('@/utils/declarativePluginLoader', () => ({
  getCachedDeclarativePlugin: () => null,
  loadInstalledDeclarativePlugin: loader.load
}))
vi.mock('@/declarative/composables/useDeclarativePluginSession', () => ({ useDeclarativePluginSession: vi.fn() }))
vi.mock('@/declarative/popoutHandoff', () => ({
  isHandoffId: () => false,
  requestPopoutWindow: popout.request,
  takePopoutHandoff: vi.fn()
}))
vi.mock('@/utils/windowContext', async (importOriginal) => ({
  ...(await importOriginal()),
  isStandalonePopoutWindow: () => hostWindow.standalone
}))

import DeclarativePage from '../DeclarativePage.vue'
import { useNavStore } from '@/stores/nav'

const Empty = { template: '<div />' }
/** 插件视图：是否允许离开由用例决定，真实规则见 unsaved-form-guard.test.js */
const confirmLeave = vi.fn()
const ViewStub = {
  name: 'DeclarativeView',
  props: {
    isLauncher: { type: Boolean, default: false }
  },
  emits: ['exit', 'title-change'],
  setup(props, { expose }) {
    expose({ confirmLeave: () => confirmLeave(), getViewStateSnapshot: () => ({}), getPopoutState: () => null })
    return () => h('div', { 'data-test': 'plugin-view', 'data-is-launcher': String(props.isLauncher) })
  }
}
const stay = () => Promise.resolve(false)
const discard = () => Promise.resolve(true)

let wrapper, router

async function openPluginPage(path = '/declarative/note-probe') {
  const pinia = createPinia()
  setActivePinia(pinia)
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'my', component: Empty },
      { path: '/advanced-settings', name: 'advanced-settings', component: Empty },
      { path: '/declarative/:pluginId', name: 'declarative', component: DeclarativePage, props: true },
      { path: '/popout/:pluginId', name: 'popout', component: DeclarativePage, props: true }
    ]
  })
  await router.push('/')
  useNavStore().markEnteredDeclarative(true)
  await router.push(path)
  wrapper = mount({ template: '<router-view />' }, {
    global: { plugins: [pinia, router], stubs: { DeclarativeView: ViewStub, RcSquircle: true } },
    attachTo: document.body
  })
  await flushPromises()
  expect(wrapper.find('[data-test="plugin-view"]').exists()).toBe(true)
}
const here = () => router.currentRoute.value.name
const address = () => router.currentRoute.value.fullPath

beforeEach(() => {
  hostWindow.standalone = false
  confirmLeave.mockReset().mockReturnValue(true)
  popout.request.mockReset().mockResolvedValue({ outcome: 'opened' })
  loader.load.mockReset().mockResolvedValue({ pluginId: 'note-probe', manifest: { id: 'note-probe', name: '便签' }, command: () => null })
})
afterEach(() => {
  wrapper.unmount()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('离开插件页前先问表单里没保存的内容', () => {
  beforeEach(() => openPluginPage())

  it('页头「返回工作台」：选继续编辑留在插件页，之后再返回仍是后退而不是新开一页', async () => {
    const back = vi.spyOn(router, 'back')
    const headerBack = wrapper.find('[data-decl-header-back]')
    confirmLeave.mockImplementationOnce(stay)
    await headerBack.trigger('click')
    await flushPromises()
    expect(here()).toBe('declarative')
    expect(back).not.toHaveBeenCalled()

    confirmLeave.mockImplementationOnce(discard)
    await headerBack.trigger('click')
    await flushPromises()
    expect(back).toHaveBeenCalledTimes(1)
    expect(here()).toBe('my')
  })

  it('弹出独立窗口：先问再开窗；选继续编辑不开窗，之后还能再弹', async () => {
    const button = wrapper.find('.declarative-popout-btn')
    confirmLeave.mockImplementationOnce(stay)
    await button.trigger('click')
    await flushPromises()
    expect(popout.request).not.toHaveBeenCalled()
    expect(here()).toBe('declarative')

    confirmLeave.mockImplementationOnce(discard)
    await button.trigger('click')
    await flushPromises()
    expect(popout.request).toHaveBeenCalledTimes(1)
    expect(here()).toBe('my')
  })

  it('快捷键、托盘等跳到别的页面同样先问', async () => {
    confirmLeave.mockImplementationOnce(stay)
    await router.push('/advanced-settings')
    expect(here()).toBe('declarative')
    expect(wrapper.find('[data-test="plugin-view"]').exists()).toBe(true)

    confirmLeave.mockImplementationOnce(discard)
    await router.push('/advanced-settings')
    expect(here()).toBe('advanced-settings')
  })
})

describe('独立窗口里的表单被顶掉或直接关窗前先问', () => {
  beforeEach(async () => {
    hostWindow.standalone = true
    await openPluginPage('/popout/note-probe')
  })

  /** 相当于点关闭按钮或按 ⌘W；返回这次关闭有没有被拦下 */
  const closeWindow = () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }

  it('热键换到另一个功能、又弹出一次同一个插件，都先问；选继续编辑地址和画面都不变', async () => {
    for (const target of ['/popout/note-probe?feature=new', '/popout/note-probe?handoff=h2', '/popout/other-probe']) {
      confirmLeave.mockClear()
      confirmLeave.mockImplementationOnce(stay)
      await router.push(target)
      expect(confirmLeave).toHaveBeenCalledTimes(1)
      expect(address()).toBe('/popout/note-probe')
    }
    confirmLeave.mockImplementationOnce(discard)
    await router.push('/popout/note-probe?feature=new')
    expect(address()).toBe('/popout/note-probe?feature=new')
  })

  it('只改搜索词之类的地址参数不会重建视图，不问', async () => {
    await router.push('/popout/note-probe?q=发票')
    expect(router.currentRoute.value.query.q).toBe('发票')
    expect(confirmLeave).not.toHaveBeenCalled()
  })

  it('直接关窗：先拦下来问，选继续编辑不关；同意放弃才关；没有要问的直接放行', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {})
    confirmLeave.mockImplementationOnce(stay)
    expect(closeWindow()).toBe(true)
    await flushPromises()
    expect(close).not.toHaveBeenCalled()

    confirmLeave.mockImplementationOnce(discard)
    expect(closeWindow()).toBe(true)
    await flushPromises()
    expect(close).toHaveBeenCalledTimes(1)

    expect(closeWindow()).toBe(false)
  })

  it('主窗口不拦：它的关闭按钮只是收进托盘，拦了会让退出应用失败', async () => {
    wrapper.unmount()
    hostWindow.standalone = false
    await openPluginPage('/popout/note-probe')
    confirmLeave.mockImplementation(stay)
    expect(closeWindow()).toBe(false)
  })
})

describe('从工作台与悬浮条进入插件时的来源记录与退出返回', () => {
  let originalLauncherBridge

  beforeEach(() => {
    originalLauncherBridge = window.__ztoolsLauncher
  })

  afterEach(() => {
    if (originalLauncherBridge === undefined) {
      delete window.__ztoolsLauncher
    } else {
      window.__ztoolsLauncher = originalLauncherBridge
    }
  })

  it('工作台进入：页头显示返回工作台、isLauncher=false，退出时返回工作台且不呼出悬浮条', async () => {
    const showLauncher = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { show: showLauncher }
    await openPluginPage('/declarative/note-probe')

    const headerBack = wrapper.find('[data-decl-header-back]')
    expect(headerBack.text()).toContain('返回工作台')
    expect(wrapper.find('[data-test="plugin-view"]').attributes('data-is-launcher')).toBe('false')

    await headerBack.trigger('click')
    await flushPromises()
    expect(showLauncher).not.toHaveBeenCalled()
    expect(here()).toBe('my')
  })

  it('悬浮条进入：页头显示返回悬浮条、isLauncher=true；未保存表单拦截时不呼出，确认离开后返回悬浮条并卸载插件', async () => {
    const showLauncher = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { show: showLauncher }
    await openPluginPage('/declarative/note-probe?source=launcher')

    const headerBack = wrapper.find('[data-decl-header-back]')
    expect(headerBack.text()).toContain('返回悬浮条')
    expect(wrapper.find('[data-test="plugin-view"]').attributes('data-is-launcher')).toBe('true')
    expect(useNavStore().declarativeEntrySource).toBe('launcher')

    // 未保存表单选继续编辑：不得呼出悬浮条，留在插件页
    confirmLeave.mockImplementationOnce(stay)
    await headerBack.trigger('click')
    await flushPromises()
    expect(showLauncher).not.toHaveBeenCalled()
    expect(here()).toBe('declarative')

    // 确认放弃后：先呼出悬浮条，同时主窗口路由卸载回到工作台
    confirmLeave.mockImplementationOnce(discard)
    await headerBack.trigger('click')
    await flushPromises()
    expect(showLauncher).toHaveBeenCalledTimes(1)
    expect(here()).toBe('my')
  })

  it('悬浮条进入后触发 DeclarativeView exit 事件同样返回悬浮条', async () => {
    const showLauncher = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { show: showLauncher }
    await openPluginPage('/declarative/note-probe?source=launcher')

    wrapper.findComponent(ViewStub).vm.$emit('exit')
    await flushPromises()
    expect(showLauncher).toHaveBeenCalledTimes(1)
    expect(here()).toBe('my')
  })

  it('悬浮条进入后点击弹出独立窗口：主窗口仅退回工作台清理实例，不呼出悬浮条抢占独立窗口焦点', async () => {
    const showLauncher = vi.fn().mockResolvedValue({ success: true })
    window.__ztoolsLauncher = { show: showLauncher }
    await openPluginPage('/declarative/note-probe?source=launcher')

    await wrapper.find('.declarative-popout-btn').trigger('click')
    await flushPromises()
    expect(popout.request).toHaveBeenCalledTimes(1)
    expect(showLauncher).not.toHaveBeenCalled()
    expect(here()).toBe('my')
  })
})
