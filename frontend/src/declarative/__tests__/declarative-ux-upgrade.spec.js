import { mount } from '@vue/test-utils'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick } from 'vue'
import { createPinia } from 'pinia'
import DeclarativeView from '../DeclarativeView.vue'
import ActionPanelModal from '../components/ActionPanelModal.vue'
import { List, ActionPanel, Action, useState } from '@ztools/declarative-ui'
import { _resetKeymapForTesting } from '@/utils/keymap'
import { setI18nLocale } from '@/i18n'

const mounted = []

function mountView(rootComponent, extraProps = {}) {
  const wrapper = mount(DeclarativeView, {
    props: { rootComponent, ...extraProps },
    attachTo: document.body,
    global: {
      plugins: [createPinia()]
    }
  })
  mounted.push(wrapper)
  return wrapper
}

async function flush(times = 3) {
  for (let i = 0; i < times; i++) {
    await nextTick()
    await Promise.resolve()
  }
}

function press(target, key, init = {}) {
  const { keyCode, ...rest } = init
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    composed: true,
    ...rest
  })
  if (keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: keyCode })
  target.dispatchEvent(event)
  return event
}

describe('声明式渲染器小白交互升级与 P0/P1 底座修复集成测试', () => {
  beforeEach(() => {
    _resetKeymapForTesting()
    setI18nLocale('zh-CN')
    globalThis.__ZTOOLS_PLATFORM_OVERRIDE__ = 'win32'
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true })
  })

  afterEach(() => {
    while (mounted.length) mounted.pop().unmount()
    delete globalThis.__ZTOOLS_PLATFORM_OVERRIDE__
    _resetKeymapForTesting()
    document.body.innerHTML = ''
  })

  it('1. 列表行尾 ⋯ 按钮与右键就地弹出 ActionPanel，Ctrl+K 保持右下角 corner 弹出', async () => {
    const log = []
    const wrapper = mountView(() =>
      List({}, [
        List.Item({
          id: 'item-1',
          title: '第一项',
          subtitle: '副标题提示',
          accessories: [{ tag: '标签A' }],
          actions: ActionPanel({}, [
            Action({ title: '主动作', onAction: () => log.push('primary') }),
            Action({ title: '次动作', onAction: () => log.push('secondary') }),
            Action({ title: '第三动作', onAction: () => log.push('tertiary') }),
            Action({ title: '第四动作', onAction: () => log.push('fourth') })
          ])
        })
      ])
    )
    await flush()

    // 截断 Tooltip 与 accessories 防挤扁校验
    const titleEl = wrapper.find('.decl-row span[title="第一项"]')
    expect(titleEl.exists()).toBe(true)
    expect(wrapper.find('.decl-row span[title="副标题提示"]').exists()).toBe(true)
    expect(wrapper.find('.decl-acc-tag').attributes('title')).toBe('标签A')

    // 点击行尾 ⋯ 按钮：就地固定定位弹出（is-anchored）
    const moreBtn = wrapper.find('[data-decl-row-more]')
    expect(moreBtn.exists()).toBe(true)
    moreBtn.element.getBoundingClientRect = () => ({ left: 200, right: 224, top: 100, bottom: 124, width: 24, height: 24 })
    await moreBtn.trigger('click')
    await flush()

    expect(wrapper.find('.action-panel-scrim').classes()).toContain('is-anchored')
    expect(wrapper.find('.action-panel').attributes('style')).toContain('position: fixed')

    // 关闭后通过底栏按钮打开：保持 corner 模式
    await wrapper.find('.action-panel-scrim').trigger('click')
    await flush()
    await wrapper.find('[data-decl-action-panel]').trigger('click')
    await flush()
    expect(wrapper.find('.action-panel-scrim').classes()).toContain('is-corner')
  })

  it('2. ActionPanelModal 就地弹出超出视口右/下边界时自动翻转贴边', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true })

    const wrapper = mount(ActionPanelModal, {
      props: {
        visible: true,
        actions: [{ type: 'Action', props: { title: '复制' } }],
        anchor: { x: 780, y: 580 }
      },
      attachTo: document.body
    })
    mounted.push(wrapper)
    await flush()

    const style = wrapper.find('.action-panel').attributes('style') || ''
    const leftMatch = /left:\s*(\d+)px/.exec(style)
    const topMatch = /top:\s*(\d+)px/.exec(style)
    expect(leftMatch).not.toBeNull()
    expect(topMatch).not.toBeNull()
    expect(Number(leftMatch[1])).toBeLessThanOrEqual(800 - 400 - 12)
    expect(Number(topMatch[1])).toBeLessThanOrEqual(600 - 360 - 12)
    expect(Number(leftMatch[1])).toBeGreaterThanOrEqual(12)
    expect(Number(topMatch[1])).toBeGreaterThanOrEqual(12)
  })

  it('3. 底栏宽屏露出第 3 动作并扣除 3 项，窄屏收起第 3 动作扣除 2 项；文案为「更多操作」/「More」', async () => {
    const makeActions = () =>
      ActionPanel({}, [
        Action({ title: '主动作', onAction: () => {} }),
        Action({ title: '次动作', onAction: () => {} }),
        Action({ title: '第三动作', onAction: () => {} }),
        Action({ title: '第四动作', onAction: () => {} }),
        Action({ title: '第五动作', onAction: () => {} })
      ])

    // 宽屏 1024px：露出第 3 动作，剩余 5 - 3 = 2
    const wrapper = mountView(() => List({}, [List.Item({ id: 'a', title: '条目', actions: makeActions() })]))
    await flush()

    expect(wrapper.find('[data-decl-tertiary]').exists()).toBe(true)
    expect(wrapper.find('[data-decl-tertiary]').text()).toContain('第三动作')
    expect(wrapper.find('[data-decl-action-panel]').text()).toContain('更多操作 (2)')

    // 切换英文校验文案
    setI18nLocale('en-US')
    await flush()
    expect(wrapper.find('[data-decl-action-panel]').text()).toContain('More (2)')

    // 窄屏 580px：收起第 3 动作，剩余 5 - 2 = 3
    setI18nLocale('zh-CN')
    Object.defineProperty(window, 'innerWidth', { value: 580, configurable: true })
    window.dispatchEvent(new Event('resize'))
    await flush()
    expect(wrapper.find('[data-decl-tertiary]').exists()).toBe(false)
    expect(wrapper.find('[data-decl-action-panel]').text()).toContain('更多操作 (3)')
  })

  it('顶栏只合并底栏已显示的同一回调，保留同名异义、禁用状态与计数', async () => {
    const choose = vi.fn()
    const other = vi.fn()
    const wrapper = mountView(() =>
      List({
        filterBar: { actions: [
          { id: 'same', title: '选择文件', onAction: choose },
          { id: 'other', title: '选择文件', onAction: other },
          { id: 'pending', title: '等待授权', disabled: true, onAction: choose },
          { id: 'count', title: '队列', badge: 0, onAction: choose }
        ] },
        actions: ActionPanel({}, [Action({ title: '选择文件…', onAction: choose })])
      }, [List.EmptyView({ title: '没有文件' })])
    )
    await flush()
    const buttons = wrapper.findAll('.decl-global-action-btn')
    expect(buttons.map(btn => btn.text())).toEqual(['选择文件', '等待授权', '队列0'])
    expect(buttons[1].element.disabled).toBe(true)
    await buttons[0].trigger('click')
    expect(other).toHaveBeenCalledTimes(1)
    expect(choose).not.toHaveBeenCalled()
    const primary = wrapper.get('[data-decl-primary]')
    expect(primary.attributes('title')).toContain('选择文件…')
    await primary.trigger('click')
    expect(choose).toHaveBeenCalledTimes(1)
  })

  it('第三动作随窗口收起或选中项变化时，顶栏入口保持可用', async () => {
    const pick = vi.fn()
    const wrapper = mountView(() => List({
      filterBar: { actions: [{ id: 'pick', title: '选择文件', onAction: pick }] }
    }, [
      List.Item({ id: 'a', title: '首项', actions: ActionPanel({}, [
        Action({ title: '打开' }), Action({ title: '定位' }), Action({ title: '选择文件', onAction: pick })
      ]) }),
      List.Item({ id: 'b', title: '次项', actions: ActionPanel({}, [Action({ title: '查看' })]) })
    ]))
    await flush()
    expect(wrapper.get('[data-decl-tertiary]').text()).toContain('选择文件')
    expect(wrapper.find('.decl-global-action-btn').exists()).toBe(false)
    for (const width of [580, 1024]) {
      Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
      window.dispatchEvent(new Event('resize'))
      await flush()
      expect(wrapper.find('.decl-global-action-btn').exists()).toBe(width === 580)
    }
    press(wrapper.get('[data-decl-role="search-input"]').element, 'ArrowDown')
    await flush()
    expect(wrapper.get('[data-decl-primary]').text()).toContain('查看')
    await wrapper.get('.decl-global-action-btn').trigger('click')
    expect(pick).toHaveBeenCalledTimes(1)
  })

  it('4. 二级列表页 Esc 顺序：关动作面板 → 清空搜索 → 退回上一页 → 退出插件', async () => {
    const ChildList = () => {
      const [q, setQ] = useState('')
      return List(
        { searchText: q, onSearchTextChange: setQ, navigationTitle: '二级列表' },
        [
          List.Item({
            id: 'c1',
            title: '子项',
            actions: ActionPanel({}, [
              Action({ title: '子主动作', onAction: () => {} }),
              Action({ title: '子次动作', onAction: () => {} }),
              Action({ title: '子三动作', onAction: () => {} }),
              Action({ title: '子四动作', onAction: () => {} })
            ])
          })
        ]
      )
    }

    const RootList = () =>
      List({ navigationTitle: '一级列表' }, [
        List.Item({
          id: 'r1',
          title: '进入二级',
          actions: ActionPanel({}, [Action.Push({ title: '打开二级', target: ChildList })])
        })
      ])

    const wrapper = mountView(RootList)
    await flush()

    // Enter 进入二级列表
    press(wrapper.find('input[data-decl-role="search-input"]').element, 'Enter')
    await flush()
    expect(wrapper.vm.getStack()).toHaveLength(2)

    // 在二级列表输入搜索词
    const childInput = wrapper.find('input[data-decl-role="search-input"]')
    childInput.element.value = 'abc'
    await childInput.trigger('input')
    await flush()

    // 打开动作面板
    await wrapper.find('[data-decl-action-panel]').trigger('click')
    await flush()
    expect(wrapper.find('.action-panel').exists()).toBe(true)

    // 第 1 次 Esc：先关闭动作面板，仍在二级列表且搜索词保留
    press(wrapper.find('.action-panel').element, 'Escape')
    await flush()
    expect(wrapper.find('.action-panel').exists()).toBe(false)
    expect(wrapper.vm.getStack()).toHaveLength(2)
    expect(wrapper.find('input[data-decl-role="search-input"]').element.value).toBe('abc')

    // 第 2 次 Esc：先清空搜索词，仍在二级列表
    press(wrapper.find('input[data-decl-role="search-input"]').element, 'Escape')
    await flush()
    expect(wrapper.vm.getStack()).toHaveLength(2)
    expect(wrapper.find('input[data-decl-role="search-input"]').element.value).toBe('')

    // 第 3 次 Esc：退回一级列表
    press(wrapper.find('input[data-decl-role="search-input"]').element, 'Escape')
    await flush()
    expect(wrapper.vm.getStack()).toHaveLength(1)

    // 第 4 次 Esc：退出插件
    press(wrapper.find('input[data-decl-role="search-input"]').element, 'Escape')
    await flush()
    expect(wrapper.emitted('exit')).toHaveLength(1)
  })

  it('5. 搜索框中文 IME 组字期间不触发 onSearchTextChange，compositionend 后统一派发一次', async () => {
    const onSearch = vi.fn()
    const wrapper = mountView(() =>
      List({ onSearchTextChange: onSearch }, [
        List.Item({ id: '1', title: '第一项' }),
        List.Item({ id: '2', title: '第二项' })
      ])
    )
    await flush()

    const input = wrapper.find('input[data-decl-role="search-input"]')
    await input.trigger('compositionstart')
    input.element.value = 'zh'
    await input.trigger('input')
    input.element.value = 'zhong'
    await input.trigger('input')
    expect(onSearch).not.toHaveBeenCalled()

    input.element.value = '中文'
    await input.trigger('compositionend')
    await flush()
    expect(onSearch).toHaveBeenCalledTimes(1)
    expect(onSearch).toHaveBeenCalledWith('中文')
  })

  it('6. 搜索过滤后支持 Ctrl+Space / Alt+Space 勾选当前行，普通 Space 仅在空搜索框勾选', async () => {
    const toggled = []
    const wrapper = mountView(() =>
      List({}, [
        List.Item({
          id: 'chk1',
          title: '可勾选条目',
          checkable: true,
          checked: false,
          onCheckChange: (v) => toggled.push(v)
        })
      ])
    )
    await flush()

    const input = wrapper.find('input[data-decl-role="search-input"]').element
    input.focus()

    // 空搜索框按 Space：勾选
    press(input, ' ', { code: 'Space' })
    await flush()
    expect(toggled).toEqual([true])

    // 输入搜索词后按普通 Space：不勾选（让输入框输入空格）
    input.value = '可勾选'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    press(input, ' ', { code: 'Space' })
    await flush()
    expect(toggled).toEqual([true])

    // 有搜索词时按 Ctrl+Space：勾选
    press(input, ' ', { code: 'Space', ctrlKey: true })
    await flush()
    expect(toggled).toEqual([true, true])

    // 有搜索词时按 Alt+Space：也能勾选
    press(input, ' ', { code: 'Space', altKey: true })
    await flush()
    expect(toggled).toEqual([true, true, true])
  })

  it('7. 布局一右侧 Detail 支持 → 切入滚动容器，← 回到搜索框，切项重置 scrollTop 且列表重渲染不拽回视口', async () => {
    const scrollSpy = vi.fn()
    const wrapper = mountView(() => {
      const [tick, setTick] = useState(0)
      return List({ isShowingDetail: true }, [
        List.Item({
          id: 'd1',
          title: `条目一-${tick}`,
          detail: List.Item.Detail({ markdown: '# 第一项正文\n'.repeat(20) }),
          actions: ActionPanel({}, [Action({ title: '刷新', onAction: () => setTick((n) => n + 1) })])
        }),
        List.Item({
          id: 'd2',
          title: '条目二',
          detail: List.Item.Detail({ markdown: '# 第二项正文' })
        })
      ])
    })
    await flush()

    const input = wrapper.find('input[data-decl-role="search-input"]').element
    const detailScroll = wrapper.find('[data-decl-detail-scroll]').element
    input.focus()

    // 在搜索框末尾按 →：聚焦 Detail 滚动容器
    press(input, 'ArrowRight')
    await flush()
    expect(document.activeElement).toBe(detailScroll)

    // 模拟向下滚动后按 ← 回到搜索框
    detailScroll.scrollTop = 180
    press(detailScroll, 'ArrowLeft')
    await flush()
    expect(document.activeElement).toBe(input)

    // 切到第二项：Detail scrollTop 重置为 0
    press(input, 'ArrowDown')
    await flush()
    expect(detailScroll.scrollTop).toBe(0)

    // 切回第一项后原地刷新（key 未变）：不应调用 scrollIntoView 拽回视口
    press(input, 'ArrowUp')
    await flush()
    const firstRowEl = wrapper.findAll('.decl-row')[0].element
    firstRowEl.scrollIntoView = scrollSpy
    press(input, 'Enter')
    await flush()
    expect(scrollSpy).not.toHaveBeenCalled()
  })
})
