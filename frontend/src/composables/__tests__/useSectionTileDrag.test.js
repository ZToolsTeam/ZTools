import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { effectScope } from 'vue'
import { useSectionTileDrag } from '../useSectionTileDrag.js'

function createMockGrid(keys, rect = { left: 0, top: 0, right: 300, bottom: 120, width: 300, height: 120 }) {
  const grid = document.createElement('div')
  grid.getBoundingClientRect = () => rect
  keys.forEach((key, idx) => {
    const tile = document.createElement('div')
    tile.setAttribute('data-pin-key', key)
    const left = idx * 100
    tile.getBoundingClientRect = () => ({
      left,
      top: 0,
      right: left + 90,
      bottom: 58,
      width: 90,
      height: 58
    })
    grid.appendChild(tile)
  })
  return grid
}

describe('useSectionTileDrag Pointer Events 栏内拖拽引擎', () => {
  let scope

  beforeEach(() => {
    scope = effectScope()
  })

  afterEach(() => {
    scope?.stop()
    vi.restoreAllMocks()
  })

  it('移动距离 <= 4px 不激活拖拽、不触发提交、不拦截普通点击', () => {
    const onCommit = vi.fn()
    const keys = ['plugin:a', 'plugin:b', 'plugin:c']
    const grid = createMockGrid(keys)

    const drag = scope.run(() =>
      useSectionTileDrag({
        getSectionKeys: () => keys,
        getSectionGridEl: () => grid,
        onCommit
      })
    )

    drag.startPointerDown(
      { button: 0, pointerId: 1, clientX: 20, clientY: 20, currentTarget: grid.children[0], target: grid.children[0] },
      { sectionId: 'plugins', pinKey: 'plugin:a', item: { pinKey: 'plugin:a', name: 'A' } }
    )

    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 23, clientY: 22 }))
    expect(drag.isDragging.value).toBe(false)
    expect(drag.isSectionLocked('custom')).toBe(false)

    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 23, clientY: 22 }))
    expect(drag.isDragging.value).toBe(false)
    expect(onCommit).not.toHaveBeenCalled()
    expect(drag.shouldSuppressClick()).toBe(false)
  })

  it('移动距离 > 4px 激活拖拽、锁定其余两栏，栏内重排并提交新顺序', () => {
    const onCommit = vi.fn()
    const keys = ['plugin:a', 'plugin:b', 'plugin:c']
    const grid = createMockGrid(keys)

    const drag = scope.run(() =>
      useSectionTileDrag({
        getSectionKeys: () => keys,
        getSectionGridEl: () => grid,
        onCommit
      })
    )

    drag.startPointerDown(
      { button: 0, pointerId: 1, clientX: 20, clientY: 20, currentTarget: grid.children[0], target: grid.children[0] },
      { sectionId: 'plugins', pinKey: 'plugin:a', item: { pinKey: 'plugin:a', name: 'A' } }
    )

    // 拖动到第 3 项中心附近（x = 245, y = 25）
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 245, clientY: 25 }))
    expect(drag.isDragging.value).toBe(true)
    expect(drag.draggingSectionId.value).toBe('plugins')
    expect(drag.isSectionLocked('custom')).toBe(true)
    expect(drag.isSectionLocked('actions')).toBe(true)
    expect(drag.isSectionLocked('plugins')).toBe(false)
    expect(drag.ghost.value?.outOfBounds).toBe(false)
    expect(drag.previewOrderKeys.value).toEqual(['plugin:b', 'plugin:c', 'plugin:a'])

    const reorderedItems = drag.getOrderedItems('plugins', [
      { pinKey: 'plugin:a' },
      { pinKey: 'plugin:b' },
      { pinKey: 'plugin:c' }
    ])
    expect(reorderedItems.map((it) => it.pinKey)).toEqual(['plugin:b', 'plugin:c', 'plugin:a'])

    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 245, clientY: 25 }))
    expect(drag.isDragging.value).toBe(false)
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith({
      sectionId: 'plugins',
      initialKeys: ['plugin:a', 'plugin:b', 'plugin:c'],
      nextKeys: ['plugin:b', 'plugin:c', 'plugin:a']
    })
    expect(drag.shouldSuppressClick()).toBe(true)
  })

  it('指针移出源栏网格边界时标记 outOfBounds，松手拒绝跨栏落位', () => {
    const onCommit = vi.fn()
    const keys = ['plugin:a', 'plugin:b']
    const grid = createMockGrid(keys, { left: 0, top: 100, right: 200, bottom: 160, width: 200, height: 60 })

    const drag = scope.run(() =>
      useSectionTileDrag({
        getSectionKeys: () => keys,
        getSectionGridEl: () => grid,
        onCommit
      })
    )

    drag.startPointerDown(
      { button: 0, pointerId: 1, clientX: 20, clientY: 120, currentTarget: grid.children[0], target: grid.children[0] },
      { sectionId: 'plugins', pinKey: 'plugin:a', item: { pinKey: 'plugin:a', name: 'A' } }
    )

    // 先在栏内拖动触发预览变更，再拖到另一栏区域（y = 30 < top: 100）
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 140, clientY: 120 }))
    expect(drag.previewOrderKeys.value).toEqual(['plugin:b', 'plugin:a'])

    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 140, clientY: 30 }))
    expect(drag.ghost.value?.outOfBounds).toBe(true)

    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 140, clientY: 30 }))
    expect(drag.isDragging.value).toBe(false)
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('cancelDrag、window.blur 与作用域销毁时成对清理所有监听和状态', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const onCommit = vi.fn()
    const keys = ['plugin:a', 'plugin:b']
    const grid = createMockGrid(keys)

    const drag = scope.run(() =>
      useSectionTileDrag({
        getSectionKeys: () => keys,
        getSectionGridEl: () => grid,
        onCommit
      })
    )

    // 1. Esc / cancelDrag 取消
    drag.startPointerDown(
      { button: 0, pointerId: 1, clientX: 10, clientY: 10, currentTarget: grid.children[0], target: grid.children[0] },
      { sectionId: 'plugins', pinKey: 'plugin:a', item: { pinKey: 'plugin:a' } }
    )
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 120, clientY: 10 }))
    expect(drag.isDragging.value).toBe(true)
    expect(drag.cancelDrag()).toBe(true)
    expect(drag.isDragging.value).toBe(false)
    expect(drag.ghost.value).toBeNull()
    expect(onCommit).not.toHaveBeenCalled()

    // 2. window.blur 取消
    drag.startPointerDown(
      { button: 0, pointerId: 2, clientX: 10, clientY: 10, currentTarget: grid.children[0], target: grid.children[0] },
      { sectionId: 'plugins', pinKey: 'plugin:a', item: { pinKey: 'plugin:a' } }
    )
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 120, clientY: 10 }))
    expect(drag.isDragging.value).toBe(true)
    window.dispatchEvent(new Event('blur'))
    expect(drag.isDragging.value).toBe(false)
    expect(drag.ghost.value).toBeNull()

    // 3. 作用域卸载成对解绑
    drag.startPointerDown(
      { button: 0, pointerId: 3, clientX: 10, clientY: 10, currentTarget: grid.children[0], target: grid.children[0] },
      { sectionId: 'plugins', pinKey: 'plugin:a', item: { pinKey: 'plugin:a' } }
    )
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 120, clientY: 10 }))
    scope.stop()
    scope = null

    expect(drag.isDragging.value).toBe(false)
    expect(removeSpy.mock.calls.length).toBeGreaterThanOrEqual(addSpy.mock.calls.length)
  })
})
