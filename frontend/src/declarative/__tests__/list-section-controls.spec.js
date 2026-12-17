import { mount } from '@vue/test-utils'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { nextTick } from 'vue'
import { createPinia } from 'pinia'
import ListRenderer from '../components/ListRenderer.vue'
import { List } from '@ztools/declarative-ui'

const mounted = []

function mountList(descriptor) {
  const wrapper = mount(ListRenderer, {
    props: { descriptor },
    attachTo: document.body,
    global: {
      plugins: [createPinia()]
    }
  })
  mounted.push(wrapper)
  return wrapper
}

function createDataTransfer() {
  const store = new Map()
  return {
    effectAllowed: 'none',
    dropEffect: 'none',
    setData: (type, val) => store.set(type, String(val)),
    getData: (type) => store.get(type) ?? ''
  }
}

describe('ListRenderer 分组折叠、排序与分组头轻量操作单元测试', () => {
  afterEach(() => {
    while (mounted.length) mounted.pop().unmount()
    document.body.innerHTML = ''
  })

  it('1. 折叠/展开触发 onCollapseChange，折叠后隐藏条目且 focusNextItem 跳过已折叠分组条目', async () => {
    const onCollapseA = vi.fn()
    const onCollapseB = vi.fn()

    const descriptor = List({}, [
      List.Section(
        {
          id: 'sec-a',
          title: '分组 A',
          collapsible: true,
          collapsed: false,
          onCollapseChange: onCollapseA
        },
        [List.Item({ id: 'a1', title: '条目 A1' })]
      ),
      List.Section(
        {
          id: 'sec-b',
          title: '分组 B',
          collapsible: true,
          collapsed: true,
          onCollapseChange: onCollapseB
        },
        [
          List.Item({ id: 'b1', title: '隐藏条目 B1' }),
          List.Item({ id: 'b2', title: '隐藏条目 B2' })
        ]
      ),
      List.Section(
        {
          id: 'sec-c',
          title: '分组 C',
          collapsible: true,
          collapsed: false
        },
        [List.Item({ id: 'c1', title: '条目 C1' })]
      )
    ])

    const wrapper = mountList(descriptor)
    await nextTick()

    // 折叠分组 B 的条目不渲染在 DOM 中
    const rows = wrapper.findAll('.decl-row')
    expect(rows).toHaveLength(2)
    expect(wrapper.text()).toContain('条目 A1')
    expect(wrapper.text()).toContain('条目 C1')
    expect(wrapper.text()).not.toContain('隐藏条目 B1')

    // 折叠按钮携带 aria-expanded 与 data-decl-section-toggle，点击触发对应目标状态
    const toggleA = wrapper.find('[data-decl-section-id="sec-a"] [data-decl-section-toggle]')
    const toggleB = wrapper.find('[data-decl-section-id="sec-b"] [data-decl-section-toggle]')
    expect(toggleA.attributes('aria-expanded')).toBe('true')
    expect(toggleB.attributes('aria-expanded')).toBe('false')

    await toggleA.trigger('click')
    expect(onCollapseA).toHaveBeenCalledTimes(1)
    expect(onCollapseA).toHaveBeenCalledWith(true)

    await toggleB.trigger('click')
    expect(onCollapseB).toHaveBeenCalledTimes(1)
    expect(onCollapseB).toHaveBeenCalledWith(false)

    // 键盘 focusNextItem 从 A1 直接跳到 C1，跳过已折叠分组 B
    expect(wrapper.vm.getSelectedItem()?.props?.id).toBe('a1')
    wrapper.vm.focusNextItem()
    await nextTick()
    expect(wrapper.vm.getSelectedItem()?.props?.id).toBe('c1')
  })

  it('2. keepWhenEmpty: true 与已折叠的空分组保留标题，默认空分组仍被隐藏', async () => {
    const descriptor = List({}, [
      List.Section({ id: 'empty-default', title: '默认空分组' }, []),
      List.Section({ id: 'empty-keep', title: '保留空分组', keepWhenEmpty: true }, []),
      List.Section(
        {
          id: 'empty-collapsed',
          title: '折叠空分组',
          collapsible: true,
          collapsed: true
        },
        []
      ),
      List.Section({ id: 'non-empty', title: '有数据分组' }, [
        List.Item({ id: 'x1', title: '条目 X1' })
      ])
    ])

    const wrapper = mountList(descriptor)
    await nextTick()

    expect(wrapper.find('[data-decl-section-id="empty-default"]').exists()).toBe(false)
    expect(wrapper.find('[data-decl-section-id="empty-keep"]').exists()).toBe(true)
    expect(wrapper.find('[data-decl-section-id="empty-collapsed"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('默认空分组')
    expect(wrapper.text()).toContain('保留空分组')
    expect(wrapper.text()).toContain('折叠空分组')
  })

  it('3. 上移/下移按钮触发 onMoveUp/onMoveDown，边界禁用时不触发，且点击不误触折叠', async () => {
    const onCollapseFirst = vi.fn()
    const onMoveUpFirst = vi.fn()
    const onMoveDownFirst = vi.fn()
    const onCollapseLast = vi.fn()
    const onMoveUpLast = vi.fn()
    const onMoveDownLast = vi.fn()

    const descriptor = List({}, [
      List.Section(
        {
          id: 'first',
          title: '第一组',
          collapsible: true,
          collapsed: false,
          onCollapseChange: onCollapseFirst,
          canMoveUp: false,
          canMoveDown: true,
          onMoveUp: onMoveUpFirst,
          onMoveDown: onMoveDownFirst
        },
        [List.Item({ id: 'i1', title: '条目 1' })]
      ),
      List.Section(
        {
          id: 'last',
          title: '最后一组',
          collapsible: true,
          collapsed: false,
          onCollapseChange: onCollapseLast,
          canMoveUp: true,
          canMoveDown: false,
          onMoveUp: onMoveUpLast,
          onMoveDown: onMoveDownLast
        },
        [List.Item({ id: 'i2', title: '条目 2' })]
      )
    ])

    const wrapper = mountList(descriptor)
    await nextTick()

    const firstUp = wrapper.find('[data-decl-section-id="first"] [data-decl-section-move="up"]')
    const firstDown = wrapper.find('[data-decl-section-id="first"] [data-decl-section-move="down"]')
    const lastUp = wrapper.find('[data-decl-section-id="last"] [data-decl-section-move="up"]')
    const lastDown = wrapper.find('[data-decl-section-id="last"] [data-decl-section-move="down"]')

    expect(firstUp.attributes('disabled')).toBeDefined()
    expect(firstDown.attributes('disabled')).toBeUndefined()
    expect(lastUp.attributes('disabled')).toBeUndefined()
    expect(lastDown.attributes('disabled')).toBeDefined()

    // 禁用边界按钮点击不应触发回调，也不误触折叠
    await firstUp.trigger('click')
    await lastDown.trigger('click')
    expect(onMoveUpFirst).not.toHaveBeenCalled()
    expect(onMoveDownLast).not.toHaveBeenCalled()

    // 可用按钮点击正常触发且不误触折叠
    await firstDown.trigger('click')
    await lastUp.trigger('click')
    expect(onMoveDownFirst).toHaveBeenCalledTimes(1)
    expect(onMoveUpLast).toHaveBeenCalledTimes(1)
    expect(onCollapseFirst).not.toHaveBeenCalled()
    expect(onCollapseLast).not.toHaveBeenCalled()
  })

  it('4. headerActions 按钮点击触发回调、不误触折叠，异常时触发 action-error', async () => {
    const onCollapse = vi.fn()
    const onAdd = vi.fn()
    const boomError = new Error('分组操作失败')
    const onFail = vi.fn(async () => {
      throw boomError
    })
    const onThird = vi.fn()
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const descriptor = List({}, [
        List.Section(
          {
            id: 'grp-1',
            title: '常用工具',
            collapsible: true,
            collapsed: false,
            onCollapseChange: onCollapse,
            headerActions: [
              { id: 'add-item', title: '新建', icon: 'plus', onAction: onAdd },
              { id: 'sync-group', title: '同步', onAction: onFail },
              { id: 'extra-ignored', title: '超出上限', onAction: onThird }
            ]
          },
          [List.Item({ id: 't1', title: '工具 1' })]
        )
      ])

      const wrapper = mountList(descriptor)
      await nextTick()

      // 最多渲染 2 个 headerActions
      const actionBtns = wrapper.findAll('[data-decl-section-id="grp-1"] [data-decl-section-action]')
      expect(actionBtns).toHaveLength(2)
      expect(wrapper.find('[data-decl-section-action="extra-ignored"]').exists()).toBe(false)

      // 点击第一个按钮触发回调且不误触折叠
      await wrapper.find('[data-decl-section-action="add-item"]').trigger('click')
      await nextTick()
      expect(onAdd).toHaveBeenCalledTimes(1)
      expect(onCollapse).not.toHaveBeenCalled()

      // 点击第二个按钮抛错时触发 action-error 事件，同样不误触折叠
      await wrapper.find('[data-decl-section-action="sync-group"]').trigger('click')
      await nextTick()
      await Promise.resolve()
      expect(onFail).toHaveBeenCalledTimes(1)
      expect(onCollapse).not.toHaveBeenCalled()
      const emitted = wrapper.emitted('action-error')
      expect(emitted).toBeTruthy()
      expect(emitted[0][0]).toBe(boomError)
    } finally {
      consoleErrSpy.mockRestore()
    }
  })

  it('5. 仅在拖动手柄处支持拖拽排序并触发 onSectionReorder(fromId, toId, position)，标题本身不可拖拽且拖到自身不触发', async () => {
    const onSectionReorder = vi.fn()
    const onCollapse = vi.fn()

    const descriptor = List(
      { onSectionReorder },
      [
        List.Section({ id: 'sec-1', title: '分组一', collapsible: true, collapsed: false, onCollapseChange: onCollapse, reorderable: true }, [
          List.Item({ id: 'item-1', title: '条目 1' })
        ]),
        List.Section({ id: 'sec-2', title: '分组二', reorderable: true }, [
          List.Item({ id: 'item-2', title: '条目 2' })
        ]),
        List.Section({ id: 'sec-3', title: '分组三', reorderable: true }, [
          List.Item({ id: 'item-3', title: '条目 3' })
        ])
      ]
    )

    const wrapper = mountList(descriptor)
    await nextTick()

    const sec1El = wrapper.find('[data-decl-section-id="sec-1"]')
    const sec1Head = sec1El.find('.decl-section-title')
    const sec1Handle = sec1El.find('[data-decl-section-drag-handle]')
    const sec2El = wrapper.find('[data-decl-section-id="sec-2"]')
    const sec3El = wrapper.find('[data-decl-section-id="sec-3"]')

    // 仅拖动手柄开启 draggable，整个标题区域不可拖拽；点击手柄不误触折叠
    expect(sec1Head.attributes('draggable')).toBeUndefined()
    expect(sec1Handle.attributes('draggable')).toBe('true')
    await sec1Handle.trigger('click')
    expect(onCollapse).not.toHaveBeenCalled()

    // 模拟目标分组边界盒用于判定 before / after
    vi.spyOn(sec2El.element, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 160,
      height: 60,
      left: 0,
      right: 300,
      width: 300,
      x: 0,
      y: 100,
      toJSON: () => ({})
    })
    vi.spyOn(sec3El.element, 'getBoundingClientRect').mockReturnValue({
      top: 200,
      bottom: 260,
      height: 60,
      left: 0,
      right: 300,
      width: 300,
      x: 0,
      y: 200,
      toJSON: () => ({})
    })

    // 场景 A：从 sec-1 手柄拖到 sec-3 下半区（after）
    const dt1 = createDataTransfer()
    await sec1Handle.trigger('dragstart', { dataTransfer: dt1 })
    expect(sec1El.classes()).toContain('is-section-dragging')

    await sec3El.trigger('dragover', { clientY: 250, dataTransfer: dt1 })
    expect(sec3El.classes()).toContain('is-drop-after')

    await sec3El.trigger('drop', { clientY: 250, dataTransfer: dt1 })
    expect(onSectionReorder).toHaveBeenCalledTimes(1)
    expect(onSectionReorder).toHaveBeenLastCalledWith('sec-1', 'sec-3', 'after')
    expect(sec3El.classes()).not.toContain('is-drop-after')
    expect(sec1El.classes()).not.toContain('is-section-dragging')

    // 场景 B：从 sec-3 手柄拖到 sec-2 上半区（before）
    const sec3Handle = sec3El.find('[data-decl-section-drag-handle]')
    const dt2 = createDataTransfer()
    await sec3Handle.trigger('dragstart', { dataTransfer: dt2 })
    await sec2El.trigger('dragover', { clientY: 110, dataTransfer: dt2 })
    expect(sec2El.classes()).toContain('is-drop-before')

    await sec2El.trigger('drop', { clientY: 110, dataTransfer: dt2 })
    expect(onSectionReorder).toHaveBeenCalledTimes(2)
    expect(onSectionReorder).toHaveBeenLastCalledWith('sec-3', 'sec-2', 'before')

    // 场景 C：自拖到自身，不显示指示线也不触发 onSectionReorder
    const dt3 = createDataTransfer()
    await sec1Handle.trigger('dragstart', { dataTransfer: dt3 })
    await sec1El.trigger('dragover', { clientY: 50, dataTransfer: dt3 })
    expect(sec1El.classes()).not.toContain('is-drop-before')
    expect(sec1El.classes()).not.toContain('is-drop-after')

    await sec1El.trigger('drop', { clientY: 50, dataTransfer: dt3 })
    await sec1Handle.trigger('dragend')
    expect(onSectionReorder).toHaveBeenCalledTimes(2)
    expect(sec1El.classes()).not.toContain('is-section-dragging')
  })

  it('6. sectionLayout="cards" 渲染独立平台卡片网格、钳制单卡视口高度并支持左右跨卡片导航', async () => {
    const descriptor = List(
      {
        sectionLayout: 'cards',
        sectionCardVisibleItems: 10
      },
      [
        List.Section({ id: 'weibo', title: '微博热搜', subtitle: '前 20 条' }, [
          List.Item({ id: 'w-1', title: '1. 微博热搜一' }),
          List.Item({ id: 'w-2', title: '2. 微博热搜二' })
        ]),
        List.Section({ id: 'zhihu', title: '知乎热榜', subtitle: '前 20 条' }, [
          List.Item({ id: 'z-1', title: '1. 知乎热榜一' }),
          List.Item({ id: 'z-2', title: '2. 知乎热榜二' })
        ]),
        List.Section({ id: 'failed', title: '失败平台', subtitle: '刷新失败：网络超时', keepWhenEmpty: true }, [])
      ]
    )

    const wrapper = mountList(descriptor)
    await nextTick()

    const listbox = wrapper.find('[data-decl-listbox]')
    expect(listbox.attributes('data-decl-section-layout')).toBe('cards')
    expect(listbox.classes()).toContain('decl-section-cards-grid')

    const weiboCard = wrapper.find('[data-decl-section-id="weibo"]')
    const zhihuCard = wrapper.find('[data-decl-section-id="zhihu"]')
    const failedCard = wrapper.find('[data-decl-section-id="failed"]')
    expect(weiboCard.classes()).toContain('is-card')
    expect(weiboCard.classes()).toContain('is-card-active')
    expect(zhihuCard.classes()).toContain('is-card')
    expect(zhihuCard.classes()).not.toContain('is-card-active')
    expect(failedCard.find('[data-decl-section-card-empty]').text()).toContain('刷新失败：网络超时')

    // 10 条 × 34px + 8px padding = 348px max-height
    const cardBody = weiboCard.find('[data-decl-section-card-body]')
    expect(cardBody.attributes('style')).toContain('max-height: 348px')

    // 向下移到微博第 2 条，再向右跨卡片应跳到知乎第 2 条并切换激活卡片边框
    wrapper.vm.focusNextItem()
    await nextTick()
    expect(wrapper.vm.getSelectedItem()?.props?.id).toBe('w-2')

    expect(wrapper.vm.focusAdjacentSection(1)).toBe(true)
    await nextTick()
    expect(wrapper.vm.getSelectedItem()?.props?.id).toBe('z-2')
    expect(zhihuCard.classes()).toContain('is-card-active')
    expect(weiboCard.classes()).not.toContain('is-card-active')

    // 向左跨卡片回到微博第 2 条
    expect(wrapper.vm.focusAdjacentSection(-1)).toBe(true)
    await nextTick()
    expect(wrapper.vm.getSelectedItem()?.props?.id).toBe('w-2')
  })

  it('7. sectionLayout="cards" 与 subList 互斥时自动回退列表模式，且非法 visibleItems 自动钳制', async () => {
    const clampedDesc = List({ sectionLayout: 'cards', sectionCardVisibleItems: 99 }, [
      List.Section({ id: 's1', title: '分组一' }, [List.Item({ id: 'i1', title: '条目 1' })])
    ])
    const wClamped = mountList(clampedDesc)
    await nextTick()
    // 上限钳制到 20 条：20 * 34 + 8 = 688px
    expect(wClamped.find('[data-decl-section-card-body]').attributes('style')).toContain('max-height: 688px')

    const subListDesc = List(
      {
        sectionLayout: 'cards',
        subList: { title: '右栏', items: [List.Item({ id: 'sub-1', title: '右栏条目' })] }
      },
      [List.Section({ id: 'nav-1', title: '左栏' }, [List.Item({ id: 'n1', title: '导航 1' })])]
    )
    const wSub = mountList(subListDesc)
    await nextTick()
    expect(wSub.find('[data-decl-listbox]').attributes('data-decl-section-layout')).toBe('list')
    expect(wSub.find('[data-decl-section-id="nav-1"]').classes()).not.toContain('is-card')
  })
})
