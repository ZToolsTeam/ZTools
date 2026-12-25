/**
 * 悬浮条三栏快捷启动：栏内 Pointer Events 拖拽调序引擎
 *
 * 特性与安全边界：
 * 1. 仅响应左键按下且指针移动距离 > 4px 激活拖拽，低于阈值按普通点击放行；
 * 2. 跨栏物理锁定：拖拽开始时锁定其余两栏，指针移出源栏网格边界时标记 outOfBounds 并拒绝落位；
 * 3. 超 2 行可滚动栏距顶/底 <= 18px 时经 rAF 平滑自动滚屏；
 * 4. 支持 Esc 取消、window.blur 与组件卸载时 100% 成对清理监听与 rAF，杜绝内存泄漏。
 */

import { ref, getCurrentInstance, getCurrentScope, onUnmounted, onScopeDispose } from 'vue'

export const DRAG_ACTIVATION_THRESHOLD_PX = 4
export const DRAG_AUTOSCROLL_EDGE_PX = 18
const MAX_AUTOSCROLL_STEP_PX = 10
const CLICK_SUPPRESS_WINDOW_MS = 250

function isSameOrder(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 栏内磁贴拖拽排序 Composable
 * @param {object} options
 * @param {(sectionId: string) => string[]} options.getSectionKeys 获取某栏当前 pinKey 列表
 * @param {(sectionId: string) => HTMLElement | null} options.getSectionGridEl 获取某栏网格容器 DOM
 * @param {(sectionId: string) => boolean} [options.isSectionScrollable] 某栏当前是否可滚动
 * @param {(payload: { sectionId: string, initialKeys: string[], nextKeys: string[] }) => void | Promise<void>} [options.onCommit]
 */
export function useSectionTileDrag(options = {}) {
  const isDragging = ref(false)
  const draggingSectionId = ref('')
  const draggingPinKey = ref('')
  const previewOrderKeys = ref([])
  const ghost = ref(null)

  let pending = null
  let windowBound = false
  let rafId = null
  let autoScrollSpeed = 0
  let lastClientX = 0
  let lastClientY = 0
  let suppressClickUntil = 0

  function stopAutoScroll() {
    autoScrollSpeed = 0
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = null
  }

  function unbindWindowListeners() {
    if (!windowBound || typeof window === 'undefined') return
    windowBound = false
    window.removeEventListener('pointermove', handlePointerMove)
    window.removeEventListener('pointerup', handlePointerUp)
    window.removeEventListener('pointercancel', handlePointerCancel)
    window.removeEventListener('blur', handleWindowBlur)
  }

  function bindWindowListeners() {
    if (windowBound || typeof window === 'undefined') return
    windowBound = true
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerCancel)
    window.addEventListener('blur', handleWindowBlur)
  }

  function resetDragState() {
    stopAutoScroll()
    unbindWindowListeners()
    pending = null
    isDragging.value = false
    draggingSectionId.value = ''
    draggingPinKey.value = ''
    previewOrderKeys.value = []
    ghost.value = null
  }

  function reorderPreviewAtPoint(sectionId, clientX, clientY) {
    const gridEl = options.getSectionGridEl?.(sectionId)
    if (!gridEl || typeof gridEl.querySelectorAll !== 'function') return
    const tiles = Array.from(gridEl.querySelectorAll('[data-pin-key]'))
    if (tiles.length === 0) return

    let closestKey = ''
    let closestDist = Infinity
    for (const tile of tiles) {
      const key = tile.getAttribute('data-pin-key')
      if (!key) continue
      const rect = typeof tile.getBoundingClientRect === 'function'
        ? tile.getBoundingClientRect()
        : { left: 0, top: 0, width: 0, height: 0 }
      if (rect.width <= 0 && rect.height <= 0) continue
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const dist = Math.hypot(clientX - cx, clientY - cy)
      if (dist < closestDist) {
        closestDist = dist
        closestKey = key
      }
    }

    if (!closestKey || closestKey === draggingPinKey.value) return
    const current = [...previewOrderKeys.value]
    const fromIdx = current.indexOf(draggingPinKey.value)
    const toIdx = current.indexOf(closestKey)
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return

    current.splice(fromIdx, 1)
    current.splice(toIdx, 0, draggingPinKey.value)
    previewOrderKeys.value = current
  }

  function runAutoScrollStep() {
    rafId = null
    if (!isDragging.value || !autoScrollSpeed) return
    const sectionId = draggingSectionId.value
    const gridEl = options.getSectionGridEl?.(sectionId)
    if (!gridEl) {
      stopAutoScroll()
      return
    }
    const prevTop = gridEl.scrollTop
    gridEl.scrollTop = prevTop + autoScrollSpeed
    if (gridEl.scrollTop !== prevTop) {
      reorderPreviewAtPoint(sectionId, lastClientX, lastClientY)
    }
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(runAutoScrollStep)
    }
  }

  function updateAutoScroll(sectionId, gridEl, gridRect, clientY) {
    if (!options.isSectionScrollable?.(sectionId) || !gridEl) {
      stopAutoScroll()
      return
    }
    const topDist = clientY - gridRect.top
    const bottomDist = gridRect.bottom - clientY
    if (topDist <= DRAG_AUTOSCROLL_EDGE_PX) {
      const ratio = Math.max(0.25, 1 - Math.max(0, topDist) / DRAG_AUTOSCROLL_EDGE_PX)
      autoScrollSpeed = -Math.ceil(MAX_AUTOSCROLL_STEP_PX * ratio)
    } else if (bottomDist <= DRAG_AUTOSCROLL_EDGE_PX) {
      const ratio = Math.max(0.25, 1 - Math.max(0, bottomDist) / DRAG_AUTOSCROLL_EDGE_PX)
      autoScrollSpeed = Math.ceil(MAX_AUTOSCROLL_STEP_PX * ratio)
    } else {
      stopAutoScroll()
      return
    }
    if (rafId === null && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(runAutoScrollStep)
    }
  }

  function activateDrag(clientX, clientY) {
    if (!pending) return
    const initialKeys = [...pending.initialKeys]
    isDragging.value = true
    draggingSectionId.value = pending.sectionId
    draggingPinKey.value = pending.pinKey
    previewOrderKeys.value = initialKeys
    ghost.value = {
      x: clientX - pending.offsetX,
      y: clientY - pending.offsetY,
      width: pending.width,
      height: pending.height,
      item: pending.item,
      outOfBounds: false
    }
  }

  function handlePointerMove(event) {
    if (!pending) return
    if (pending.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== pending.pointerId) {
      return
    }
    const clientX = Number(event.clientX) || 0
    const clientY = Number(event.clientY) || 0
    lastClientX = clientX
    lastClientY = clientY

    if (!isDragging.value) {
      const dist = Math.hypot(clientX - pending.startX, clientY - pending.startY)
      if (dist <= DRAG_ACTIVATION_THRESHOLD_PX) return
      activateDrag(clientX, clientY)
    }

    const sectionId = pending.sectionId
    const gridEl = options.getSectionGridEl?.(sectionId)
    const gridRect = gridEl && typeof gridEl.getBoundingClientRect === 'function'
      ? gridEl.getBoundingClientRect()
      : { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }

    const hasBounds = gridRect.width > 0 && gridRect.height > 0
    const outOfBounds = hasBounds && (
      clientX < gridRect.left ||
      clientX > gridRect.right ||
      clientY < gridRect.top ||
      clientY > gridRect.bottom
    )

    ghost.value = {
      ...(ghost.value || {}),
      x: clientX - pending.offsetX,
      y: clientY - pending.offsetY,
      width: pending.width,
      height: pending.height,
      item: pending.item,
      outOfBounds
    }

    if (outOfBounds) {
      stopAutoScroll()
      return
    }

    updateAutoScroll(sectionId, gridEl, gridRect, clientY)
    reorderPreviewAtPoint(sectionId, clientX, clientY)
  }

  function handlePointerUp(event) {
    if (!pending) return
    if (pending.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== pending.pointerId) {
      return
    }

    const wasDragging = isDragging.value
    const sectionId = pending.sectionId
    const initialKeys = [...pending.initialKeys]
    const nextKeys = [...previewOrderKeys.value]
    const outOfBounds = Boolean(ghost.value?.outOfBounds)

    resetDragState()

    if (!wasDragging) return
    suppressClickUntil = Date.now() + CLICK_SUPPRESS_WINDOW_MS
    if (outOfBounds || isSameOrder(initialKeys, nextKeys)) return

    options.onCommit?.({
      sectionId,
      initialKeys,
      nextKeys
    })
  }

  function handlePointerCancel() {
    cancelDrag()
  }

  function handleWindowBlur() {
    cancelDrag()
  }

  function startPointerDown(event, payload) {
    if (!event || !payload || !payload.sectionId || !payload.pinKey) return
    if (event.button !== 0) return
    // 点击右上角取消固定按钮或其他内部按钮时不触发拖拽
    if (event.target?.closest?.('button')) return

    const keys = options.getSectionKeys?.(payload.sectionId) || []
    if (!Array.isArray(keys) || keys.length <= 1 || !keys.includes(payload.pinKey)) {
      return
    }

    const tileEl = event.currentTarget
    const rect = tileEl && typeof tileEl.getBoundingClientRect === 'function'
      ? tileEl.getBoundingClientRect()
      : { left: event.clientX || 0, top: event.clientY || 0, width: 84, height: 58 }

    const startX = Number(event.clientX) || 0
    const startY = Number(event.clientY) || 0
    const width = rect.width > 0 ? rect.width : 84
    const height = rect.height > 0 ? rect.height : 58
    const offsetX = rect.width > 0 ? startX - rect.left : width / 2
    const offsetY = rect.height > 0 ? startY - rect.top : height / 2

    pending = {
      pointerId: event.pointerId,
      sectionId: payload.sectionId,
      pinKey: payload.pinKey,
      item: payload.item,
      startX,
      startY,
      width,
      height,
      offsetX,
      offsetY,
      initialKeys: [...keys]
    }
    bindWindowListeners()
  }

  function cancelDrag() {
    const wasDragging = isDragging.value
    resetDragState()
    if (wasDragging) {
      suppressClickUntil = Date.now() + CLICK_SUPPRESS_WINDOW_MS
    }
    return wasDragging
  }

  function isSectionLocked(sectionId) {
    return isDragging.value && draggingSectionId.value !== sectionId
  }

  function getOrderedItems(sectionId, items) {
    if (!Array.isArray(items)) return []
    if (!isDragging.value || draggingSectionId.value !== sectionId || previewOrderKeys.value.length === 0) {
      return items
    }
    const byKey = new Map()
    for (const item of items) {
      const key = item?.pinKey || ''
      if (key && !byKey.has(key)) byKey.set(key, item)
    }
    const ordered = []
    const used = new Set()
    for (const key of previewOrderKeys.value) {
      const item = byKey.get(key)
      if (item && !used.has(key)) {
        used.add(key)
        ordered.push(item)
      }
    }
    for (const item of items) {
      const key = item?.pinKey || ''
      if (!key || !used.has(key)) {
        ordered.push(item)
      }
    }
    return ordered
  }

  function shouldSuppressClick() {
    return Date.now() < suppressClickUntil
  }

  if (getCurrentInstance()) {
    onUnmounted(() => {
      resetDragState()
    })
  } else if (getCurrentScope()) {
    onScopeDispose(() => {
      resetDragState()
    })
  }

  return {
    isDragging,
    draggingSectionId,
    draggingPinKey,
    previewOrderKeys,
    ghost,
    startPointerDown,
    cancelDrag,
    isSectionLocked,
    getOrderedItems,
    shouldSuppressClick
  }
}
