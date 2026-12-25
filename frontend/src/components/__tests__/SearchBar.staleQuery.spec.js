/**
 * 工作台搜索框里留着旧词时的行为：真实检索内核 + 真实输入框，只替换宿主接口
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createPinia, setActivePinia } from 'pinia'
import Antd from 'ant-design-vue'
import SearchBar from '../SearchBar.vue'
import { usePluginsStore } from '@/stores/plugins'
import { useUIStore } from '@/stores/ui'
import { _resetKeymapForTesting } from '@/utils/keymap'

const Empty = { template: '<div />' }
const rows = () => [...document.querySelectorAll('.launcher-row')].map((row) => row.textContent.replace(/\s+/g, ' ').trim())
const input = () => document.querySelector('input')
const selection = () => [input().selectionStart, input().selectionEnd]

function press(target, key, init = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}
async function type(text) {
  input().value = text
  input().dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
}

describe('工作台搜索框留着旧词', () => {
  let pinia
  let wrapper
  let searchFiles

  async function mountBar(modelValue = '') {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'my', component: Empty },
        { path: '/list/:category?', name: 'list', component: Empty },
        { path: '/details/:pluginId', name: 'details', component: Empty },
        { path: '/declarative/:pluginId', name: 'declarative', component: Empty }
      ]
    })
    await router.push('/')
    wrapper = mount(SearchBar, {
      props: { modelValue, 'onUpdate:modelValue': (value) => wrapper.setProps({ modelValue: value }) },
      global: { plugins: [router, pinia, Antd] },
      attachTo: document.body
    })
    await flushPromises()
  }

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
    const store = usePluginsStore()
    store.installedPlugins = [
      { pluginId: 'calculator', id: 'calculator', name: '计算器', isDeclarative: true, features: [] },
      { pluginId: 'memo', id: 'memo', name: '便签', isDeclarative: true, features: [] }
    ]
    store.warmCatalogForSearch = vi.fn().mockResolvedValue()
    searchFiles = vi.fn().mockResolvedValue({ success: true, data: { files: [] } })
    window.__ztoolsLauncher = { searchFiles }
  })
  afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    _resetKeymapForTesting()
    delete window.__ztoolsLauncher
    document.body.replaceChildren()
    vi.useRealTimers()
  })

  it('从插件页返回后聚焦，下拉与重新输入同一个词的结果相同；没聚焦时不去查文件', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mountBar('计算')
    await vi.advanceTimersByTimeAsync(1000)
    const filesFor = (word) => searchFiles.mock.calls.filter(([text]) => text === word)
    expect(filesFor('计算')).toHaveLength(0)

    input().focus()
    await flushPromises()
    const afterReturn = rows()
    expect(afterReturn[0]).toContain('计算器')
    expect(afterReturn.join()).not.toContain('便签')
    await vi.advanceTimersByTimeAsync(1000)
    expect(filesFor('计算')).toHaveLength(1)

    await type('')
    await type('计算')
    expect(rows()).toEqual(afterReturn)
  })

  it('同一个词失焦再聚焦，不重复查文件', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await mountBar()
    input().focus()
    await type('计算')
    await vi.advanceTimersByTimeAsync(1000)
    const before = searchFiles.mock.calls.length
    input().blur()
    await vi.advanceTimersByTimeAsync(300)
    input().focus()
    await vi.advanceTimersByTimeAsync(1000)
    expect(rows()[0]).toContain('计算器')
    expect(searchFiles.mock.calls).toHaveLength(before)
  })

  it('从动作面板拿回焦点时，刚恢复的旧词也不弹下拉；接着打字正常出结果', async () => {
    await mountBar('计算')
    const panel = document.createElement('div')
    panel.className = 'action-panel'
    panel.append(document.createElement('button'))
    document.body.append(panel)
    panel.firstElementChild.focus()
    input().focus()
    await flushPromises()
    expect(document.activeElement).toBe(input())
    expect(rows()).toEqual([])
    await type('便签')
    expect(rows()[0]).toContain('便签')
  })

  it('有字时第一次 Esc 清空并留住焦点，接着能直接输入；没有字时再按才离开搜索框', async () => {
    await mountBar()
    const ui = useUIStore()
    input().focus()
    await type('计算')
    expect(rows().length).toBeGreaterThan(0)

    expect(press(input(), 'Escape').defaultPrevented).toBe(true)
    await flushPromises()
    expect(input().value).toBe('')
    expect(wrapper.emitted('update:modelValue').at(-1)).toEqual([''])
    expect(rows()).toEqual([])
    expect(document.activeElement).toBe(input())
    expect(ui.isSearchInputActive).toBe(true)

    await type('便签')
    expect(rows()[0]).toContain('便签')
    press(input(), 'Escape')
    await flushPromises()
    expect(press(input(), 'Escape').defaultPrevented).toBe(true)
    expect(document.activeElement).not.toBe(input())
    expect(ui.isGridFocused).toBe(true)
  })

  it('下拉已经收起、框里还有字时按 Esc 同样先清空', async () => {
    await mountBar('计算')
    input().focus()
    await flushPromises()
    wrapper.vm.closeDropdown()
    await flushPromises()
    expect(rows()).toEqual([])
    press(input(), 'Escape')
    await flushPromises()
    expect(input().value).toBe('')
    expect(document.activeElement).toBe(input())
  })

  it('快捷键和 focusInput 聚焦时选中整段旧词，用户自己点进去时不改光标', async () => {
    await mountBar('计算')
    input().setSelectionRange(1, 1)
    input().focus()
    await flushPromises()
    expect(selection()).toEqual([1, 1])
    input().blur()

    wrapper.vm.focusInput()
    expect(document.activeElement).toBe(input())
    expect(selection()).toEqual([0, 2])

    // 已经聚焦、光标在中间时按快捷键，同样选中整段
    input().setSelectionRange(1, 1)
    press(input(), 'f', { ctrlKey: true })
    expect(selection()).toEqual([0, 2])
  })
})
