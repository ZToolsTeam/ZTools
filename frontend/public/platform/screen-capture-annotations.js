;(function (root, factory) {
  'use strict'
  const api = factory()
  if (typeof module === 'object' && module && typeof module.exports === 'object') {
    module.exports = api
  }
  if (root) {
    root.__ZToolsCaptureCore = api
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict'

  /** 8 向缩放控制点顺序（四角优先于四边中点，避免小选区时角点被遮挡） */
  const CORNER_HANDLES = ['nw', 'ne', 'se', 'sw']
  const EDGE_HANDLES = ['n', 'e', 's', 'w']
  const HIT_HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

  /** 支持的 10 类标注工具标识 */
  const TOOL_IDS = ['rect', 'ellipse', 'arrow', 'line', 'brush', 'highlighter', 'mosaic', 'text', 'step', 'eraser']

  /** 预设 8 色板 */
  const PRESET_COLORS = [
    '#EF4444',
    '#F97316',
    '#EAB308',
    '#22C55E',
    '#3B82F6',
    '#A855F7',
    '#FFFFFF',
    '#111827'
  ]

  /** S / M / L 三档尺寸预设 */
  const SIZE_PRESETS = {
    stroke: { s: 2, m: 4, l: 7 },
    highlighter: { s: 14, m: 22, l: 32 },
    font: { s: 14, m: 20, l: 28 },
    step: { s: 12, m: 15, l: 19 },
    mosaic: { s: 8, m: 14, l: 22 },
    mosaicBrush: { s: 16, m: 28, l: 44 }
  }

  const DEFAULT_MAX_HISTORY = 100

  function clamp(value, min, max) {
    if (!Number.isFinite(value)) return min
    if (max < min) return min
    return Math.min(max, Math.max(min, value))
  }

  function safeNumber(value, fallback = 0) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
  }

  function resolveBounds(bounds) {
    if (!bounds) {
      return { x: 0, y: 0, width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER }
    }
    return {
      x: safeNumber(bounds.x, 0),
      y: safeNumber(bounds.y, 0),
      width: Math.max(0, safeNumber(bounds.width, 0)),
      height: Math.max(0, safeNumber(bounds.height, 0))
    }
  }

  function deepClone(value) {
    if (value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(deepClone)
    const out = {}
    const keys = Object.keys(value)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      out[k] = deepClone(value[k])
    }
    return out
  }

  /** 将任意两点规范化为合法矩形，并可选钳制在边界内 */
  function normalizeRect(x1, y1, x2, y2, bounds) {
    let left = Math.min(safeNumber(x1), safeNumber(x2))
    let top = Math.min(safeNumber(y1), safeNumber(y2))
    let right = Math.max(safeNumber(x1), safeNumber(x2))
    let bottom = Math.max(safeNumber(y1), safeNumber(y2))

    if (bounds) {
      const b = resolveBounds(bounds)
      const maxX = b.x + b.width
      const maxY = b.y + b.height
      left = clamp(left, b.x, maxX)
      right = clamp(right, b.x, maxX)
      top = clamp(top, b.y, maxY)
      bottom = clamp(bottom, b.y, maxY)
    }

    const rx = Math.round(left)
    const ry = Math.round(top)
    const rw = Math.max(0, Math.round(right) - rx)
    const rh = Math.max(0, Math.round(bottom) - ry)
    return { x: rx, y: ry, width: rw, height: rh }
  }

  /** 将矩形钳制在给定边界内（保持有效宽高） */
  function clampRectToBounds(rect, bounds) {
    const b = resolveBounds(bounds)
    const maxX = b.x + b.width
    const maxY = b.y + b.height
    const left = clamp(Math.round(safeNumber(rect.x)), b.x, maxX)
    const top = clamp(Math.round(safeNumber(rect.y)), b.y, maxY)
    const right = clamp(Math.round(safeNumber(rect.x) + Math.max(0, safeNumber(rect.width))), left, maxX)
    const bottom = clamp(Math.round(safeNumber(rect.y) + Math.max(0, safeNumber(rect.height))), top, maxY)
    return {
      x: left,
      y: top,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top)
    }
  }

  /** 计算选区 8 向控制点中心坐标 */
  function getSelectionHandles(rect) {
    const x1 = rect.x
    const y1 = rect.y
    const x2 = rect.x + rect.width
    const y2 = rect.y + rect.height
    const mx = x1 + rect.width / 2
    const my = y1 + rect.height / 2
    return {
      nw: { x: x1, y: y1 },
      n: { x: mx, y: y1 },
      ne: { x: x2, y: y1 },
      e: { x: x2, y: my },
      se: { x: x2, y: y2 },
      s: { x: mx, y: y2 },
      sw: { x: x1, y: y2 },
      w: { x: x1, y: my }
    }
  }

  /**
   * 选区 8 向手柄与内部移动区精准命中测试
   * @returns {'nw'|'n'|'ne'|'e'|'se'|'s'|'sw'|'w'|'move'|'none'}
   */
  function hitTestSelection(rect, point, handleRadius) {
    if (!rect || rect.width <= 0 || rect.height <= 0 || !point) return 'none'
    const r = typeof handleRadius === 'number' && handleRadius > 0 ? handleRadius : 8
    const px = safeNumber(point.x)
    const py = safeNumber(point.y)
    const handles = getSelectionHandles(rect)

    // 先检测四角，再检测四边中点，确保小选区时角点优先级最高
    const ordered = CORNER_HANDLES.concat(EDGE_HANDLES)
    for (let i = 0; i < ordered.length; i++) {
      const name = ordered[i]
      const h = handles[name]
      if (Math.hypot(px - h.x, py - h.y) <= r) {
        return name
      }
    }

    // 边界容差：紧贴四边但不在中点时也允许直接拖拽对应边
    const edgeTol = Math.min(4, r / 2)
    const inX = px >= rect.x - edgeTol && px <= rect.x + rect.width + edgeTol
    const inY = py >= rect.y - edgeTol && py <= rect.y + rect.height + edgeTol
    if (inX && Math.abs(py - rect.y) <= edgeTol) return 'n'
    if (inX && Math.abs(py - (rect.y + rect.height)) <= edgeTol) return 's'
    if (inY && Math.abs(px - rect.x) <= edgeTol) return 'w'
    if (inY && Math.abs(px - (rect.x + rect.width)) <= edgeTol) return 'e'

    if (px >= rect.x && px <= rect.x + rect.width && py >= rect.y && py <= rect.y + rect.height) {
      return 'move'
    }
    return 'none'
  }

  /**
   * 8 向选区拖拽缩放（支持拖穿对边自动翻转、Shift 等比缩放、边界严格钳制）
   */
  function resizeSelectionRect(originRect, handle, deltaX, deltaY, bounds, keepAspect) {
    const b = resolveBounds(bounds)
    const maxX = b.x + b.width
    const maxY = b.y + b.height
    const dx = safeNumber(deltaX)
    const dy = safeNumber(deltaY)

    const x1 = safeNumber(originRect.x)
    const y1 = safeNumber(originRect.y)
    const x2 = x1 + Math.max(0, safeNumber(originRect.width))
    const y2 = y1 + Math.max(0, safeNumber(originRect.height))

    if (HIT_HANDLES.indexOf(handle) === -1) {
      return clampRectToBounds(originRect, b)
    }

    if (!keepAspect) {
      let nx1 = x1
      let ny1 = y1
      let nx2 = x2
      let ny2 = y2
      if (handle.indexOf('w') !== -1) nx1 += dx
      if (handle.indexOf('e') !== -1) nx2 += dx
      if (handle.indexOf('n') !== -1) ny1 += dy
      if (handle.indexOf('s') !== -1) ny2 += dy
      return normalizeRect(nx1, ny1, nx2, ny2, b)
    }

    // 等比缩放模式：计算原始比例（退化时默认 1:1）
    const origW = Math.max(1, originRect.width)
    const origH = Math.max(1, originRect.height)
    const aspect = origW / origH

    // 四角手柄：以对角点为固定锚点，按比例约束并尊重翻转方向与边界钳制
    if (CORNER_HANDLES.indexOf(handle) !== -1) {
      const anchorX = handle.indexOf('w') !== -1 ? x2 : x1
      const anchorY = handle.indexOf('n') !== -1 ? y2 : y1
      const movedX = (handle.indexOf('w') !== -1 ? x1 : x2) + dx
      const movedY = (handle.indexOf('n') !== -1 ? y1 : y2) + dy

      const rawVx = movedX - anchorX
      const rawVy = movedY - anchorY
      const signX = rawVx === 0 ? (handle.indexOf('w') !== -1 ? -1 : 1) : (rawVx > 0 ? 1 : -1)
      const signY = rawVy === 0 ? (handle.indexOf('n') !== -1 ? -1 : 1) : (rawVy > 0 ? 1 : -1)

      let absW = Math.abs(rawVx)
      let absH = Math.abs(rawVy)
      if (absW / aspect >= absH) {
        absH = absW / aspect
      } else {
        absW = absH * aspect
      }

      // 沿当前象限方向的最大可用边界空间，同时等比缩回以防越界
      const availW = signX > 0 ? (maxX - anchorX) : (anchorX - b.x)
      const availH = signY > 0 ? (maxY - anchorY) : (anchorY - b.y)
      if (absW > availW) {
        absW = Math.max(0, availW)
        absH = absW / aspect
      }
      if (absH > availH) {
        absH = Math.max(0, availH)
        absW = absH * aspect
      }

      return normalizeRect(anchorX, anchorY, anchorX + signX * absW, anchorY + signY * absH, b)
    }

    // 四边中点手柄等比缩放：固定对边中点，副轴对称缩放
    if (handle === 'e' || handle === 'w') {
      const anchorX = handle === 'w' ? x2 : x1
      const movedX = (handle === 'w' ? x1 : x2) + dx
      const rawVx = movedX - anchorX
      const signX = rawVx === 0 ? (handle === 'w' ? -1 : 1) : (rawVx > 0 ? 1 : -1)
      const centerY = (y1 + y2) / 2
      const availW = signX > 0 ? (maxX - anchorX) : (anchorX - b.x)
      const availHalfH = Math.min(centerY - b.y, maxY - centerY)

      let absW = Math.min(Math.abs(rawVx), Math.max(0, availW))
      let absH = absW / aspect
      if (absH / 2 > availHalfH) {
        absH = Math.max(0, availHalfH * 2)
        absW = absH * aspect
      }
      return normalizeRect(anchorX, centerY - absH / 2, anchorX + signX * absW, centerY + absH / 2, b)
    }

    // handle === 'n' || handle === 's'
    const anchorY = handle === 'n' ? y2 : y1
    const movedY = (handle === 'n' ? y1 : y2) + dy
    const rawVy = movedY - anchorY
    const signY = rawVy === 0 ? (handle === 'n' ? -1 : 1) : (rawVy > 0 ? 1 : -1)
    const centerX = (x1 + x2) / 2
    const availH = signY > 0 ? (maxY - anchorY) : (anchorY - b.y)
    const availHalfW = Math.min(centerX - b.x, maxX - centerX)

    let absH = Math.min(Math.abs(rawVy), Math.max(0, availH))
    let absW = absH * aspect
    if (absW / 2 > availHalfW) {
      absW = Math.max(0, availHalfW * 2)
      absH = absW / aspect
    }
    return normalizeRect(centerX - absW / 2, anchorY, centerX + absW / 2, anchorY + signY * absH, b)
  }

  /** 平移选区且不移出屏幕边界 */
  function moveSelectionRect(originRect, deltaX, deltaY, bounds) {
    const b = resolveBounds(bounds)
    const w = clamp(Math.round(safeNumber(originRect.width)), 0, b.width)
    const h = clamp(Math.round(safeNumber(originRect.height)), 0, b.height)
    const maxLeft = b.x + b.width - w
    const maxTop = b.y + b.height - h
    return {
      x: clamp(Math.round(safeNumber(originRect.x) + safeNumber(deltaX)), b.x, maxLeft),
      y: clamp(Math.round(safeNumber(originRect.y) + safeNumber(deltaY)), b.y, maxTop),
      width: w,
      height: h
    }
  }

  /** 键盘方向键微调（普通移动位置，Alt 调整右下边界） */
  function nudgeSelectionRect(rect, dx, dy, resizeBottomRight, bounds) {
    const b = resolveBounds(bounds)
    if (!resizeBottomRight) {
      return moveSelectionRect(rect, dx, dy, b)
    }
    const base = clampRectToBounds(rect, b)
    const maxW = Math.max(1, b.x + b.width - base.x)
    const maxH = Math.max(1, b.y + b.height - base.y)
    return {
      x: base.x,
      y: base.y,
      width: clamp(Math.round(base.width + safeNumber(dx)), 1, maxW),
      height: clamp(Math.round(base.height + safeNumber(dy)), 1, maxH)
    }
  }

  /** 将窗口内 DIP 选区转换为相对于 displayBounds 的本地安全整数 DIP 坐标 */
  function toDisplayDipRect(windowRect, windowBounds, displayBounds) {
    const dBounds = resolveBounds(displayBounds)
    const wBounds = windowBounds || dBounds
    const offsetX = safeNumber(wBounds.x, dBounds.x) - dBounds.x
    const offsetY = safeNumber(wBounds.y, dBounds.y) - dBounds.y
    const shifted = {
      x: safeNumber(windowRect.x) + offsetX,
      y: safeNumber(windowRect.y) + offsetY,
      width: Math.max(0, safeNumber(windowRect.width)),
      height: Math.max(0, safeNumber(windowRect.height))
    }
    return clampRectToBounds(shifted, { x: 0, y: 0, width: dBounds.width, height: dBounds.height })
  }

  /**
   * 底部悬浮工具栏四向自适应避让定位算法
   * 优先紧贴选区底边右对齐 -> 下方不足翻选区顶边 -> 上下均不足内嵌选区底部内侧
   */
  function computeToolbarPosition(rect, toolbarSize, subToolbarSize, viewport, margin) {
    const m = typeof margin === 'number' && margin >= 0 ? margin : 8
    const subGap = 6
    const vpW = Math.max(1, safeNumber(viewport && viewport.width, 0))
    const vpH = Math.max(1, safeNumber(viewport && viewport.height, 0))

    const tbW = Math.max(0, safeNumber(toolbarSize && toolbarSize.width, 0))
    const tbH = Math.max(0, safeNumber(toolbarSize && toolbarSize.height, 0))
    const subW = Math.max(0, safeNumber(subToolbarSize && subToolbarSize.width, 0))
    const subH = Math.max(0, safeNumber(subToolbarSize && subToolbarSize.height, 0))
    const hasSub = subH > 0

    const selRight = safeNumber(rect.x) + Math.max(0, safeNumber(rect.width))
    const selBottom = safeNumber(rect.y) + Math.max(0, safeNumber(rect.height))
    const selTop = safeNumber(rect.y)

    const maxMainLeft = Math.max(m, vpW - tbW - m)
    const left = Math.round(clamp(selRight - tbW, m, maxMainLeft))

    const maxSubLeft = Math.max(m, vpW - subW - m)
    const subToolbarLeft = Math.round(clamp(selRight - subW, m, maxSubLeft))

    const totalH = tbH + (hasSub ? subGap + subH : 0)

    // 1. 首选：选区底部外侧（主栏在上、二级属性条在下）
    const bottomMainTop = selBottom + m
    if (bottomMainTop + totalH <= vpH - m) {
      return {
        placement: 'bottom',
        left,
        top: Math.round(bottomMainTop),
        subToolbarLeft,
        subToolbarTop: Math.round(hasSub ? bottomMainTop + tbH + subGap : bottomMainTop)
      }
    }

    // 2. 次选：选区顶部外侧（主栏紧贴选区顶边，二级属性条在主栏上方）
    const topMainTop = selTop - m - tbH
    const topRequiredTop = hasSub ? topMainTop - subGap - subH : topMainTop
    if (topRequiredTop >= m) {
      return {
        placement: 'top',
        left,
        top: Math.round(topMainTop),
        subToolbarLeft,
        subToolbarTop: Math.round(hasSub ? topMainTop - subGap - subH : topMainTop)
      }
    }

    // 3. 兜底：上下均空间不足（如全屏选区），内嵌在选区底部内侧
    const visibleBottom = Math.min(selBottom, vpH)
    const maxMainTop = Math.max(m, vpH - tbH - m)
    const insetMainTop = clamp(visibleBottom - m - tbH, m, maxMainTop)
    const insetSubTop = hasSub
      ? clamp(insetMainTop - subGap - subH, m, Math.max(m, vpH - subH - m))
      : insetMainTop

    return {
      placement: 'inset',
      left,
      top: Math.round(insetMainTop),
      subToolbarLeft,
      subToolbarTop: Math.round(insetSubTop)
    }
  }

  /** Shift 约束矩形/椭圆终点为正方形/正圆 */
  function constrainShapeEndpoint(x1, y1, x2, y2) {
    const dx = x2 - x1
    const dy = y2 - y1
    const size = Math.max(Math.abs(dx), Math.abs(dy))
    return {
      x: x1 + (dx >= 0 ? size : -size),
      y: y1 + (dy >= 0 ? size : -size)
    }
  }

  /** Shift 将直线终点吸附到 0° / 45° / 90° 等 45° 倍角 */
  function snapLineEndpoint(x1, y1, x2, y2) {
    const dx = x2 - x1
    const dy = y2 - y1
    const dist = Math.hypot(dx, dy)
    if (dist === 0) return { x: x2, y: y2 }
    const angle = Math.atan2(dy, dx)
    const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4)
    return {
      x: x1 + Math.cos(snapped) * dist,
      y: y1 + Math.sin(snapped) * dist
    }
  }

  /** 笔迹点抽稀（按最小欧氏距离过滤过密采样点，始终保留首尾点） */
  function simplifyPoints(points, minDist) {
    if (!Array.isArray(points) || points.length <= 2) {
      return Array.isArray(points) ? points.map(p => ({ x: p.x, y: p.y })) : []
    }
    const threshold = typeof minDist === 'number' && minDist > 0 ? minDist : 2.5
    const result = [{ x: points[0].x, y: points[0].y }]
    let prev = points[0]
    for (let i = 1; i < points.length - 1; i++) {
      const curr = points[i]
      if (Math.hypot(curr.x - prev.x, curr.y - prev.y) >= threshold) {
        result.push({ x: curr.x, y: curr.y })
        prev = curr
      }
    }
    const last = points[points.length - 1]
    result.push({ x: last.x, y: last.y })
    return result
  }

  /** 点到线段最短距离 */
  function pointToSegmentDistance(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1
    const dy = y2 - y1
    const lenSq = dx * dx + dy * dy
    if (lenSq === 0) return Math.hypot(px - x1, py - y1)
    const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1)
    const projX = x1 + t * dx
    const projY = y1 + t * dy
    return Math.hypot(px - projX, py - projY)
  }

  /** 估算多行文本的外接尺寸（无 Canvas 文本测量器时使用跨平台启发式宽度） */
  function measureMultilineText(item, measureTextFn) {
    const fontSize = Math.max(10, safeNumber(item.fontSize, 20))
    const lineHeight = Math.round(fontSize * (safeNumber(item.lineHeight, 1.35)))
    const lines = String(item.text || '').split('\n')
    let maxWidth = 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      let lineWidth = 0
      if (typeof measureTextFn === 'function') {
        lineWidth = measureTextFn(line, fontSize)
      } else {
        for (let c = 0; c < line.length; c++) {
          const code = line.charCodeAt(c)
          // CJK 字符按全宽估算，ASCII 按 0.6 倍字号估算
          lineWidth += code > 255 ? fontSize : fontSize * 0.6
        }
      }
      if (lineWidth > maxWidth) maxWidth = lineWidth
    }
    return {
      width: Math.max(fontSize, Math.ceil(maxWidth)),
      height: Math.max(lineHeight, lines.length * lineHeight),
      lineHeight,
      lines
    }
  }

  /** 计算渐宽箭头（由小变大楔形箭头）的 7 顶点闭合几何轮廓 */
  function computeTaperedArrowGeometry(x1, y1, x2, y2, strokeWidth) {
    const dx = safeNumber(x2) - safeNumber(x1)
    const dy = safeNumber(y2) - safeNumber(y1)
    const dist = Math.hypot(dx, dy)
    if (dist < 0.5) return null

    const sw = Math.max(1, safeNumber(strokeWidth, 4))
    const ux = dx / dist
    const uy = dy / dist
    const px = -uy
    const py = ux

    const baseHeadLen = Math.max(14, sw * 4.2)
    const headLen = Math.min(dist * 0.58, baseHeadLen)
    const scale = headLen / baseHeadLen

    // 尾部保持细尖，沿箭身线性增宽至颈部，再向两侧展开锋利箭翼
    const tailHalfW = Math.max(0.7, sw * 0.24) * Math.max(0.55, scale)
    const neckHalfW = Math.max(2.4, sw * 1.05) * scale
    const headHalfW = Math.max(6.8, sw * 2.45) * scale
    const neckBack = headLen * 0.78
    const wingBack = headLen

    const neckCenterX = x2 - ux * neckBack
    const neckCenterY = y2 - uy * neckBack
    const wingCenterX = x2 - ux * wingBack
    const wingCenterY = y2 - uy * wingBack

    return {
      angle: Math.atan2(dy, dx),
      dist,
      headLen,
      tailHalfW,
      neckHalfW,
      headHalfW,
      tailLeft: { x: x1 + px * tailHalfW, y: y1 + py * tailHalfW },
      neckLeft: { x: neckCenterX + px * neckHalfW, y: neckCenterY + py * neckHalfW },
      wingLeft: { x: wingCenterX + px * headHalfW, y: wingCenterY + py * headHalfW },
      tip: { x: x2, y: y2 },
      wingRight: { x: wingCenterX - px * headHalfW, y: wingCenterY - py * headHalfW },
      neckRight: { x: neckCenterX - px * neckHalfW, y: neckCenterY - py * neckHalfW },
      tailRight: { x: x1 - px * tailHalfW, y: y1 - py * tailHalfW }
    }
  }

  /** 获取单个标注对象的外接包围盒 */
  function getAnnotationBounds(item, measureTextFn) {
    if (!item) return { x: 0, y: 0, width: 0, height: 0 }
    switch (item.type) {
      case 'rect':
      case 'ellipse':
        return {
          x: safeNumber(item.x),
          y: safeNumber(item.y),
          width: Math.max(0, safeNumber(item.width)),
          height: Math.max(0, safeNumber(item.height))
        }
      case 'mosaic': {
        if (item.shape === 'brush') {
          const pts = Array.isArray(item.points) ? item.points : []
          if (pts.length === 0) return { x: 0, y: 0, width: 0, height: 0 }
          const halfW = Math.max(4, safeNumber(item.strokeWidth, 28) / 2)
          let minX = pts[0].x
          let minY = pts[0].y
          let maxX = pts[0].x
          let maxY = pts[0].y
          for (let i = 1; i < pts.length; i++) {
            if (pts[i].x < minX) minX = pts[i].x
            if (pts[i].y < minY) minY = pts[i].y
            if (pts[i].x > maxX) maxX = pts[i].x
            if (pts[i].y > maxY) maxY = pts[i].y
          }
          return {
            x: minX - halfW,
            y: minY - halfW,
            width: maxX - minX + halfW * 2,
            height: maxY - minY + halfW * 2
          }
        }
        return {
          x: safeNumber(item.x),
          y: safeNumber(item.y),
          width: Math.max(0, safeNumber(item.width)),
          height: Math.max(0, safeNumber(item.height))
        }
      }
      case 'arrow': {
        if (item.arrowStyle === 'tapered') {
          const geom = computeTaperedArrowGeometry(item.x1, item.y1, item.x2, item.y2, item.strokeWidth)
          if (geom) {
            const xs = [
              geom.tailLeft.x, geom.tailRight.x,
              geom.neckLeft.x, geom.neckRight.x,
              geom.wingLeft.x, geom.wingRight.x,
              geom.tip.x
            ]
            const ys = [
              geom.tailLeft.y, geom.tailRight.y,
              geom.neckLeft.y, geom.neckRight.y,
              geom.wingLeft.y, geom.wingRight.y,
              geom.tip.y
            ]
            const minX = Math.min.apply(null, xs)
            const maxX = Math.max.apply(null, xs)
            const minY = Math.min.apply(null, ys)
            const maxY = Math.max.apply(null, ys)
            return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
          }
        }
        const minX = Math.min(safeNumber(item.x1), safeNumber(item.x2))
        const minY = Math.min(safeNumber(item.y1), safeNumber(item.y2))
        const maxX = Math.max(safeNumber(item.x1), safeNumber(item.x2))
        const maxY = Math.max(safeNumber(item.y1), safeNumber(item.y2))
        return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      }
      case 'line': {
        const minX = Math.min(safeNumber(item.x1), safeNumber(item.x2))
        const minY = Math.min(safeNumber(item.y1), safeNumber(item.y2))
        const maxX = Math.max(safeNumber(item.x1), safeNumber(item.x2))
        const maxY = Math.max(safeNumber(item.y1), safeNumber(item.y2))
        return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      }
      case 'brush':
      case 'highlighter': {
        const pts = Array.isArray(item.points) ? item.points : []
        if (pts.length === 0) return { x: 0, y: 0, width: 0, height: 0 }
        let minX = pts[0].x
        let minY = pts[0].y
        let maxX = pts[0].x
        let maxY = pts[0].y
        for (let i = 1; i < pts.length; i++) {
          if (pts[i].x < minX) minX = pts[i].x
          if (pts[i].y < minY) minY = pts[i].y
          if (pts[i].x > maxX) maxX = pts[i].x
          if (pts[i].y > maxY) maxY = pts[i].y
        }
        return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      }
      case 'text': {
        const m = measureMultilineText(item, measureTextFn)
        return { x: safeNumber(item.x), y: safeNumber(item.y), width: m.width, height: m.height }
      }
      case 'step': {
        const r = Math.max(8, safeNumber(item.radius, 15))
        return {
          x: safeNumber(item.x) - r,
          y: safeNumber(item.y) - r,
          width: r * 2,
          height: r * 2
        }
      }
      default:
        return { x: 0, y: 0, width: 0, height: 0 }
    }
  }

  /** 判断单点是否命中指定标注对象 */
  function isPointOnAnnotation(item, point, tolerance, measureTextFn) {
    if (!item || !point) return false
    const px = safeNumber(point.x)
    const py = safeNumber(point.y)
    const tol = typeof tolerance === 'number' && tolerance >= 0 ? tolerance : 8
    const strokePad = Math.max(tol, safeNumber(item.strokeWidth, 4) / 2 + 4)

    switch (item.type) {
      case 'rect': {
        const x1 = item.x
        const y1 = item.y
        const x2 = item.x + item.width
        const y2 = item.y + item.height
        if (item.filled) {
          return px >= x1 - 4 && px <= x2 + 4 && py >= y1 - 4 && py <= y2 + 4
        }
        return (
          pointToSegmentDistance(px, py, x1, y1, x2, y1) <= strokePad ||
          pointToSegmentDistance(px, py, x2, y1, x2, y2) <= strokePad ||
          pointToSegmentDistance(px, py, x2, y2, x1, y2) <= strokePad ||
          pointToSegmentDistance(px, py, x1, y2, x1, y1) <= strokePad
        )
      }
      case 'ellipse': {
        const rx = item.width / 2
        const ry = item.height / 2
        if (rx <= 0 || ry <= 0) return false
        const cx = item.x + rx
        const cy = item.y + ry
        const dx = px - cx
        const dy = py - cy
        if (item.filled) {
          const rxi = rx + 4
          const ryi = ry + 4
          return (dx * dx) / (rxi * rxi) + (dy * dy) / (ryi * ryi) <= 1
        }
        const rxOut = rx + strokePad
        const ryOut = ry + strokePad
        const rxIn = Math.max(0.5, rx - strokePad)
        const ryIn = Math.max(0.5, ry - strokePad)
        const dOut = (dx * dx) / (rxOut * rxOut) + (dy * dy) / (ryOut * ryOut)
        if (dOut > 1) return false
        if (rx <= strokePad || ry <= strokePad) return true
        const dIn = (dx * dx) / (rxIn * rxIn) + (dy * dy) / (ryIn * ryIn)
        return dIn >= 1
      }
      case 'arrow': {
        if (item.arrowStyle === 'tapered') {
          const geom = computeTaperedArrowGeometry(item.x1, item.y1, item.x2, item.y2, item.strokeWidth)
          if (geom) {
            const dx = item.x2 - item.x1
            const dy = item.y2 - item.y1
            const lenSq = dx * dx + dy * dy
            if (lenSq > 0) {
              const t = clamp(((px - item.x1) * dx + (py - item.y1) * dy) / lenSq, 0, 1)
              const projX = item.x1 + t * dx
              const projY = item.y1 + t * dy
              const dist = Math.hypot(px - projX, py - projY)
              const headStartT = clamp(1 - geom.headLen / geom.dist, 0.25, 0.92)
              const localHalfW = t <= headStartT
                ? geom.tailHalfW + (t / Math.max(0.01, headStartT)) * (geom.neckHalfW - geom.tailHalfW)
                : geom.headHalfW * (1 - (t - headStartT) / Math.max(0.01, 1 - headStartT))
              return dist <= Math.max(strokePad + 2, localHalfW + 3)
            }
          }
        }
        return pointToSegmentDistance(px, py, item.x1, item.y1, item.x2, item.y2) <= strokePad + 2
      }
      case 'line': {
        return pointToSegmentDistance(px, py, item.x1, item.y1, item.x2, item.y2) <= strokePad + 2
      }
      case 'brush':
      case 'highlighter': {
        const pts = Array.isArray(item.points) ? item.points : []
        if (pts.length === 0) return false
        if (pts.length === 1) {
          return Math.hypot(px - pts[0].x, py - pts[0].y) <= strokePad
        }
        for (let i = 1; i < pts.length; i++) {
          if (pointToSegmentDistance(px, py, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= strokePad) {
            return true
          }
        }
        return false
      }
      case 'mosaic': {
        if (item.shape === 'brush') {
          const pts = Array.isArray(item.points) ? item.points : []
          if (pts.length === 0) return false
          const brushPad = Math.max(tol, safeNumber(item.strokeWidth, 28) / 2 + 2)
          if (pts.length === 1) {
            return Math.hypot(px - pts[0].x, py - pts[0].y) <= brushPad
          }
          for (let i = 1; i < pts.length; i++) {
            if (pointToSegmentDistance(px, py, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= brushPad) {
              return true
            }
          }
          return false
        }
        return (
          px >= item.x - 2 &&
          px <= item.x + item.width + 2 &&
          py >= item.y - 2 &&
          py <= item.y + item.height + 2
        )
      }
      case 'text': {
        const b = getAnnotationBounds(item, measureTextFn)
        return px >= b.x - 4 && px <= b.x + b.width + 4 && py >= b.y - 4 && py <= b.y + b.height + 4
      }
      case 'step': {
        const r = Math.max(8, safeNumber(item.radius, 15))
        return Math.hypot(px - item.x, py - item.y) <= r + 4
      }
      default:
        return false
    }
  }

  /** 从顶层向下命中测试，返回最上层命中的标注对象（未命中返回 null） */
  function hitTestAnnotation(items, point, tolerance, measureTextFn) {
    if (!Array.isArray(items) || items.length === 0 || !point) return null
    for (let i = items.length - 1; i >= 0; i--) {
      if (isPointOnAnnotation(items[i], point, tolerance, measureTextFn)) {
        return items[i]
      }
    }
    return null
  }

  /** 不可变平移标注对象 */
  function translateAnnotation(item, dx, dy) {
    const copy = deepClone(item)
    const ox = safeNumber(dx)
    const oy = safeNumber(dy)
    switch (copy.type) {
      case 'rect':
      case 'ellipse':
      case 'text':
      case 'step':
        copy.x = safeNumber(copy.x) + ox
        copy.y = safeNumber(copy.y) + oy
        break
      case 'mosaic':
        if (copy.shape === 'brush') {
          if (Array.isArray(copy.points)) {
            copy.points = copy.points.map(p => ({ x: p.x + ox, y: p.y + oy }))
          }
        } else {
          copy.x = safeNumber(copy.x) + ox
          copy.y = safeNumber(copy.y) + oy
        }
        break
      case 'arrow':
      case 'line':
        copy.x1 = safeNumber(copy.x1) + ox
        copy.y1 = safeNumber(copy.y1) + oy
        copy.x2 = safeNumber(copy.x2) + ox
        copy.y2 = safeNumber(copy.y2) + oy
        break
      case 'brush':
      case 'highlighter':
        if (Array.isArray(copy.points)) {
          copy.points = copy.points.map(p => ({ x: p.x + ox, y: p.y + oy }))
        }
        break
      default:
        break
    }
    return copy
  }

  /** 规范化并校验新标注对象，不合法返回 null */
  function normalizeAnnotationInput(input, nextId, nextStepNumber) {
    if (!input || typeof input !== 'object') return null
    const type = input.type
    if (TOOL_IDS.indexOf(type) === -1 || type === 'eraser') return null

    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : nextId
    const color = typeof input.color === 'string' && input.color.trim() ? input.color.trim() : '#EF4444'
    const strokeWidth = Math.max(1, safeNumber(input.strokeWidth, type === 'highlighter' ? 22 : 4))

    switch (type) {
      case 'rect':
      case 'ellipse': {
        const w = Math.max(0, safeNumber(input.width))
        const h = Math.max(0, safeNumber(input.height))
        if (w < 1 && h < 1) return null
        return {
          id,
          type,
          x: safeNumber(input.x),
          y: safeNumber(input.y),
          width: w,
          height: h,
          color,
          strokeWidth,
          filled: Boolean(input.filled)
        }
      }
      case 'arrow': {
        const x1 = safeNumber(input.x1)
        const y1 = safeNumber(input.y1)
        const x2 = safeNumber(input.x2)
        const y2 = safeNumber(input.y2)
        if (Math.hypot(x2 - x1, y2 - y1) < 1) return null
        return {
          id,
          type,
          x1,
          y1,
          x2,
          y2,
          color,
          strokeWidth,
          arrowStyle: input.arrowStyle === 'tapered' ? 'tapered' : 'classic'
        }
      }
      case 'line': {
        const x1 = safeNumber(input.x1)
        const y1 = safeNumber(input.y1)
        const x2 = safeNumber(input.x2)
        const y2 = safeNumber(input.y2)
        if (Math.hypot(x2 - x1, y2 - y1) < 1) return null
        return {
          id,
          type,
          x1,
          y1,
          x2,
          y2,
          color,
          strokeWidth,
          lineStyle: input.lineStyle === 'dashed' ? 'dashed' : 'solid'
        }
      }
      case 'brush':
      case 'highlighter': {
        const rawPoints = Array.isArray(input.points) ? input.points : []
        const pts = rawPoints
          .filter(p => p && typeof p.x === 'number' && typeof p.y === 'number')
          .map(p => ({ x: p.x, y: p.y }))
        if (pts.length === 0) return null
        return {
          id,
          type,
          points: simplifyPoints(pts, type === 'highlighter' ? 3 : 2),
          color,
          strokeWidth,
          opacity: type === 'highlighter' ? clamp(safeNumber(input.opacity, 0.35), 0.1, 0.8) : 1
        }
      }
      case 'mosaic': {
        const mode = input.mode === 'blur' ? 'blur' : 'mosaic'
        const blockSize = Math.max(4, Math.round(safeNumber(input.blockSize, 14)))
        if (input.shape === 'brush') {
          const rawPoints = Array.isArray(input.points) ? input.points : []
          const pts = rawPoints
            .filter(p => p && typeof p.x === 'number' && typeof p.y === 'number')
            .map(p => ({ x: p.x, y: p.y }))
          if (pts.length === 0) return null
          const brushWidth = clamp(Math.round(safeNumber(input.strokeWidth, 28)), 6, 96)
          return {
            id,
            type,
            shape: 'brush',
            mode,
            points: simplifyPoints(pts, 2.5),
            strokeWidth: brushWidth,
            blockSize
          }
        }
        const w = Math.max(0, safeNumber(input.width))
        const h = Math.max(0, safeNumber(input.height))
        if (w < 2 || h < 2) return null
        return {
          id,
          type,
          shape: 'rect',
          x: safeNumber(input.x),
          y: safeNumber(input.y),
          width: w,
          height: h,
          mode,
          blockSize
        }
      }
      case 'text': {
        const text = typeof input.text === 'string' ? input.text.replace(/\r\n/g, '\n') : ''
        if (!text.trim()) return null
        return {
          id,
          type,
          x: safeNumber(input.x),
          y: safeNumber(input.y),
          text,
          color,
          fontSize: clamp(Math.round(safeNumber(input.fontSize, 20)), 10, 72),
          lineHeight: safeNumber(input.lineHeight, 1.35)
        }
      }
      case 'step': {
        const num = typeof input.number === 'number' && Number.isInteger(input.number) && input.number > 0
          ? input.number
          : nextStepNumber
        return {
          id,
          type,
          x: safeNumber(input.x),
          y: safeNumber(input.y),
          number: num,
          color,
          radius: clamp(Math.round(safeNumber(input.radius, 15)), 10, 32)
        }
      }
      default:
        return null
    }
  }

  /**
   * 分层矢量标注状态机（不可变快照 Undo / Redo，上限默认 100 步）
   */
  class AnnotationStore {
    constructor(options) {
      const opts = options || {}
      this.maxHistory = typeof opts.maxHistory === 'number' && opts.maxHistory > 0
        ? Math.floor(opts.maxHistory)
        : DEFAULT_MAX_HISTORY
      this._past = []
      this._present = []
      this._future = []
      this._idSeq = 1
    }

    _pushState(nextItems) {
      this._past.push(deepClone(this._present))
      if (this._past.length > this.maxHistory) {
        this._past.shift()
      }
      this._present = deepClone(nextItems)
      this._future = []
    }

    getItems() {
      return deepClone(this._present)
    }

    getById(id) {
      const found = this._present.find(item => item.id === id)
      return found ? deepClone(found) : null
    }

    hasAnnotations() {
      return this._present.length > 0
    }

    canUndo() {
      return this._past.length > 0
    }

    canRedo() {
      return this._future.length > 0
    }

    getHistoryStats() {
      return {
        undoCount: this._past.length,
        redoCount: this._future.length,
        itemCount: this._present.length
      }
    }

    /** 计算下一个可用步骤编号（删除后自动复用最小可用正整数，连续新增则自然递增） */
    getNextStepNumber() {
      const used = new Set()
      for (let i = 0; i < this._present.length; i++) {
        const item = this._present[i]
        if (item.type === 'step' && Number.isInteger(item.number) && item.number > 0) {
          used.add(item.number)
        }
      }
      let candidate = 1
      while (used.has(candidate)) candidate++
      return candidate
    }

    add(input) {
      const nextId = `ann-${this._idSeq++}`
      const normalized = normalizeAnnotationInput(input, nextId, this.getNextStepNumber())
      if (!normalized) return null
      const next = this._present.concat([normalized])
      this._pushState(next)
      return deepClone(normalized)
    }

    update(id, patchOrFn) {
      const index = this._present.findIndex(item => item.id === id)
      if (index === -1) return null
      const current = deepClone(this._present[index])
      const updated = typeof patchOrFn === 'function'
        ? patchOrFn(current)
        : Object.assign({}, current, patchOrFn)
      if (!updated) return null
      updated.id = current.id
      updated.type = current.type
      const next = this._present.slice()
      next[index] = updated
      this._pushState(next)
      return deepClone(updated)
    }

    moveAnnotation(id, dx, dy) {
      if (safeNumber(dx) === 0 && safeNumber(dy) === 0) return this.getById(id)
      return this.update(id, item => translateAnnotation(item, dx, dy))
    }

    deleteAnnotation(id) {
      const index = this._present.findIndex(item => item.id === id)
      if (index === -1) return false
      const next = this._present.filter(item => item.id !== id)
      this._pushState(next)
      return true
    }

    /** 橡皮擦按对象几何命中删除最上层对象（可撤销） */
    eraseAt(point, tolerance, measureTextFn) {
      const hit = hitTestAnnotation(this._present, point, tolerance, measureTextFn)
      if (!hit) return null
      this.deleteAnnotation(hit.id)
      return deepClone(hit)
    }

    undo() {
      if (this._past.length === 0) return false
      this._future.push(deepClone(this._present))
      this._present = this._past.pop()
      return true
    }

    redo() {
      if (this._future.length === 0) return false
      this._past.push(deepClone(this._present))
      if (this._past.length > this.maxHistory) {
        this._past.shift()
      }
      this._present = this._future.pop()
      return true
    }

    clear(recordHistory) {
      if (recordHistory) {
        if (this._present.length === 0) return
        this._pushState([])
      } else {
        this._past = []
        this._present = []
        this._future = []
      }
    }
  }

  /** 绘制单个平滑笔迹路径 */
  function traceSmoothPath(ctx, points) {
    if (!points || points.length === 0) return
    ctx.beginPath()
    if (points.length === 1) {
      ctx.moveTo(points[0].x, points[0].y)
      ctx.lineTo(points[0].x + 0.1, points[0].y + 0.1)
      return
    }
    ctx.moveTo(points[0].x, points[0].y)
    for (let i = 1; i < points.length - 1; i++) {
      const midX = (points[i].x + points[i + 1].x) / 2
      const midY = (points[i].y + points[i + 1].y) / 2
      ctx.quadraticCurveTo(points[i].x, points[i].y, midX, midY)
    }
    const last = points[points.length - 1]
    ctx.lineTo(last.x, last.y)
  }

  /** 将十六进制色转换为带透明度的 rgba（供矩形/椭圆半透明填充使用） */
  function colorWithAlpha(hex, alpha) {
    if (typeof hex !== 'string') return `rgba(239, 68, 68, ${alpha})`
    const m = /^#([0-9a-f]{6})$/i.exec(hex.trim())
    if (!m) return hex
    const n = parseInt(m[1], 16)
    const r = (n >> 16) & 255
    const g = (n >> 8) & 255
    const b = n & 255
    return `rgba(${r}, ${g}, ${b}, ${alpha})`
  }

  /** 创建离屏辅助画布（兼容浏览器 Canvas 与自定义工厂） */
  function createOffscreenCanvas(width, height, createCanvasFn) {
    const w = Math.max(1, Math.round(width))
    const h = Math.max(1, Math.round(height))
    if (typeof createCanvasFn === 'function') {
      return createCanvasFn(w, h)
    }
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      return c
    }
    throw new Error('当前环境缺少离屏 Canvas 构造能力')
  }

  /** 绘制涂抹式马赛克或高斯模糊（离屏 source-in 笔迹蒙版 + 网格对齐防抖） */
  function drawMosaicBrushItem(ctx, item, renderCtx) {
    const backdrop = renderCtx && renderCtx.backdropCanvas
    const pts = Array.isArray(item.points) ? item.points : []
    if (!backdrop || pts.length === 0) return

    const offsetX = safeNumber(renderCtx.windowOffset && renderCtx.windowOffset.x, 0)
    const offsetY = safeNumber(renderCtx.windowOffset && renderCtx.windowOffset.y, 0)
    const scaleX = safeNumber(renderCtx.scaleX, 1) > 0 ? safeNumber(renderCtx.scaleX, 1) : 1
    const scaleY = safeNumber(renderCtx.scaleY, 1) > 0 ? safeNumber(renderCtx.scaleY, 1) : 1

    const strokeWidth = clamp(safeNumber(item.strokeWidth, 28), 6, 96)
    const padDip = Math.ceil(strokeWidth / 2) + 2
    let minX = pts[0].x
    let minY = pts[0].y
    let maxX = pts[0].x
    let maxY = pts[0].y
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].x < minX) minX = pts[i].x
      if (pts[i].y < minY) minY = pts[i].y
      if (pts[i].x > maxX) maxX = pts[i].x
      if (pts[i].y > maxY) maxY = pts[i].y
    }

    const bx = minX - padDip
    const by = minY - padDip
    const bw = Math.max(1, maxX - minX + padDip * 2)
    const bh = Math.max(1, maxY - minY + padDip * 2)

    const srcX = clamp(Math.floor((bx + offsetX) * scaleX), 0, Math.max(0, backdrop.width - 1))
    const srcY = clamp(Math.floor((by + offsetY) * scaleY), 0, Math.max(0, backdrop.height - 1))
    const srcRight = clamp(Math.ceil((bx + bw + offsetX) * scaleX), srcX + 1, backdrop.width)
    const srcBottom = clamp(Math.ceil((by + bh + offsetY) * scaleY), srcY + 1, backdrop.height)
    const srcW = Math.max(1, srcRight - srcX)
    const srcH = Math.max(1, srcBottom - srcY)

    // 反算与物理采样区严格对应的窗口 DIP 目标矩形，避免越界裁切时出现偏移
    const drawX = srcX / scaleX - offsetX
    const drawY = srcY / scaleY - offsetY
    const drawW = srcW / scaleX
    const drawH = srcH / scaleY
    if (drawW <= 0 || drawH <= 0) return

    const blockPx = Math.max(3, Math.round(safeNumber(item.blockSize, 14) * ((scaleX + scaleY) / 2)))
    const maskCanvas = createOffscreenCanvas(srcW, srcH, renderCtx.createCanvas)
    const mctx = maskCanvas.getContext('2d')
    if (!mctx) return

    // 1. 先绘制圆头笔迹蒙版（映射 DIP -> 局部物理像素坐标系）
    mctx.save()
    if (typeof mctx.scale === 'function') mctx.scale(scaleX, scaleY)
    if (typeof mctx.translate === 'function') mctx.translate(-drawX, -drawY)
    traceSmoothPath(mctx, pts)
    mctx.lineCap = 'round'
    mctx.lineJoin = 'round'
    mctx.lineWidth = strokeWidth
    mctx.strokeStyle = '#000000'
    mctx.stroke()
    mctx.restore()

    // 2. 使用 source-in 将马赛克/模糊纹理精准约束在笔迹范围内
    mctx.save()
    mctx.globalCompositeOperation = 'source-in'
    if (typeof mctx.setTransform === 'function') {
      mctx.setTransform(1, 0, 0, 1, 0, 0)
    }

    if (item.mode === 'blur') {
      const pad = Math.min(36, Math.max(8, blockPx))
      const exX = clamp(srcX - pad, 0, backdrop.width - 1)
      const exY = clamp(srcY - pad, 0, backdrop.height - 1)
      const exRight = clamp(srcRight + pad, exX + 1, backdrop.width)
      const exBottom = clamp(srcBottom + pad, exY + 1, backdrop.height)
      const exW = Math.max(1, exRight - exX)
      const exH = Math.max(1, exBottom - exY)

      const tmp = createOffscreenCanvas(exW, exH, renderCtx.createCanvas)
      const tctx = tmp.getContext('2d')
      if (tctx) {
        const blurRadius = Math.max(4, Math.round(blockPx * 0.75))
        tctx.filter = `blur(${blurRadius}px)`
        tctx.drawImage(backdrop, exX, exY, exW, exH, 0, 0, exW, exH)
        tctx.filter = 'none'
        mctx.imageSmoothingEnabled = true
        mctx.drawImage(tmp, srcX - exX, srcY - exY, srcW, srcH, 0, 0, srcW, srcH)
      }
    } else {
      // 按 blockPx 像素网格对齐采样原点，确保连续涂抹时已涂区域的像素格子绝不抖动闪烁
      const alignedX = Math.floor(srcX / blockPx) * blockPx
      const alignedY = Math.floor(srcY / blockPx) * blockPx
      const alignedRight = Math.min(backdrop.width, Math.ceil(srcRight / blockPx) * blockPx)
      const alignedBottom = Math.min(backdrop.height, Math.ceil(srcBottom / blockPx) * blockPx)
      const alignedW = Math.max(1, alignedRight - alignedX)
      const alignedH = Math.max(1, alignedBottom - alignedY)
      const smallW = Math.max(1, Math.round(alignedW / blockPx))
      const smallH = Math.max(1, Math.round(alignedH / blockPx))

      const tiny = createOffscreenCanvas(smallW, smallH, renderCtx.createCanvas)
      const tctx = tiny.getContext('2d')
      if (tctx) {
        tctx.imageSmoothingEnabled = true
        tctx.drawImage(backdrop, alignedX, alignedY, alignedW, alignedH, 0, 0, smallW, smallH)
        mctx.imageSmoothingEnabled = false
        mctx.drawImage(tiny, 0, 0, smallW, smallH, alignedX - srcX, alignedY - srcY, alignedW, alignedH)
        mctx.imageSmoothingEnabled = true
      }
    }
    mctx.restore()

    // 3. 合成回主画布
    ctx.drawImage(maskCanvas, 0, 0, srcW, srcH, drawX, drawY, drawW, drawH)
  }

  /** 绘制马赛克方块或高斯模糊区域（支持框选与涂抹，从原始物理冻屏底图精准采样） */
  function drawMosaicItem(ctx, item, renderCtx) {
    if (item.shape === 'brush') {
      drawMosaicBrushItem(ctx, item, renderCtx)
      return
    }

    const backdrop = renderCtx && renderCtx.backdropCanvas
    if (!backdrop || item.width < 1 || item.height < 1) return

    const offsetX = safeNumber(renderCtx.windowOffset && renderCtx.windowOffset.x, 0)
    const offsetY = safeNumber(renderCtx.windowOffset && renderCtx.windowOffset.y, 0)
    const scaleX = safeNumber(renderCtx.scaleX, 1)
    const scaleY = safeNumber(renderCtx.scaleY, 1)

    const srcX = clamp(Math.floor((item.x + offsetX) * scaleX), 0, Math.max(0, backdrop.width - 1))
    const srcY = clamp(Math.floor((item.y + offsetY) * scaleY), 0, Math.max(0, backdrop.height - 1))
    const srcRight = clamp(Math.ceil((item.x + item.width + offsetX) * scaleX), srcX + 1, backdrop.width)
    const srcBottom = clamp(Math.ceil((item.y + item.height + offsetY) * scaleY), srcY + 1, backdrop.height)
    const srcW = Math.max(1, srcRight - srcX)
    const srcH = Math.max(1, srcBottom - srcY)
    const blockPx = Math.max(3, Math.round(safeNumber(item.blockSize, 14) * ((scaleX + scaleY) / 2)))

    ctx.save()
    ctx.beginPath()
    ctx.rect(item.x, item.y, item.width, item.height)
    ctx.clip()

    if (item.mode === 'blur') {
      const pad = Math.min(36, Math.max(8, blockPx))
      const exX = clamp(srcX - pad, 0, backdrop.width - 1)
      const exY = clamp(srcY - pad, 0, backdrop.height - 1)
      const exRight = clamp(srcRight + pad, exX + 1, backdrop.width)
      const exBottom = clamp(srcBottom + pad, exY + 1, backdrop.height)
      const exW = Math.max(1, exRight - exX)
      const exH = Math.max(1, exBottom - exY)

      const tmp = createOffscreenCanvas(exW, exH, renderCtx.createCanvas)
      const tctx = tmp.getContext('2d')
      if (tctx) {
        const blurRadius = Math.max(4, Math.round(blockPx * 0.75))
        tctx.filter = `blur(${blurRadius}px)`
        tctx.drawImage(backdrop, exX, exY, exW, exH, 0, 0, exW, exH)
        tctx.filter = 'none'
        const cropX = srcX - exX
        const cropY = srcY - exY
        ctx.imageSmoothingEnabled = true
        ctx.drawImage(tmp, cropX, cropY, srcW, srcH, item.x, item.y, item.width, item.height)
      }
    } else {
      const smallW = Math.max(1, Math.round(srcW / blockPx))
      const smallH = Math.max(1, Math.round(srcH / blockPx))
      const tiny = createOffscreenCanvas(smallW, smallH, renderCtx.createCanvas)
      const tctx = tiny.getContext('2d')
      if (tctx) {
        tctx.imageSmoothingEnabled = true
        tctx.drawImage(backdrop, srcX, srcY, srcW, srcH, 0, 0, smallW, smallH)
        ctx.imageSmoothingEnabled = false
        ctx.drawImage(tiny, 0, 0, smallW, smallH, item.x, item.y, item.width, item.height)
        ctx.imageSmoothingEnabled = true
      }
    }
    ctx.restore()
  }

  /** 绘制单个矢量标注对象 */
  function drawSingleAnnotation(ctx, item, renderCtx) {
    if (!item) return
    ctx.save()

    switch (item.type) {
      case 'mosaic': {
        drawMosaicItem(ctx, item, renderCtx)
        break
      }
      case 'rect': {
        ctx.lineJoin = 'miter'
        ctx.lineWidth = item.strokeWidth
        ctx.strokeStyle = item.color
        if (item.filled) {
          ctx.fillStyle = colorWithAlpha(item.color, 0.28)
          ctx.fillRect(item.x, item.y, item.width, item.height)
        }
        ctx.strokeRect(item.x, item.y, item.width, item.height)
        break
      }
      case 'ellipse': {
        const rx = item.width / 2
        const ry = item.height / 2
        if (rx > 0 && ry > 0) {
          ctx.beginPath()
          ctx.ellipse(item.x + rx, item.y + ry, rx, ry, 0, 0, Math.PI * 2)
          if (item.filled) {
            ctx.fillStyle = colorWithAlpha(item.color, 0.28)
            ctx.fill()
          }
          ctx.lineWidth = item.strokeWidth
          ctx.strokeStyle = item.color
          ctx.stroke()
        }
        break
      }
      case 'line': {
        ctx.beginPath()
        ctx.moveTo(item.x1, item.y1)
        ctx.lineTo(item.x2, item.y2)
        ctx.lineCap = 'round'
        ctx.lineWidth = item.strokeWidth
        ctx.strokeStyle = item.color
        if (item.lineStyle === 'dashed' && typeof ctx.setLineDash === 'function') {
          ctx.setLineDash([Math.max(6, item.strokeWidth * 3), Math.max(4, item.strokeWidth * 2)])
        }
        ctx.stroke()
        break
      }
      case 'arrow': {
        if (item.arrowStyle === 'tapered') {
          const geom = computeTaperedArrowGeometry(item.x1, item.y1, item.x2, item.y2, item.strokeWidth)
          if (geom) {
            ctx.beginPath()
            ctx.moveTo(geom.tailLeft.x, geom.tailLeft.y)
            ctx.lineTo(geom.neckLeft.x, geom.neckLeft.y)
            ctx.lineTo(geom.wingLeft.x, geom.wingLeft.y)
            ctx.lineTo(geom.tip.x, geom.tip.y)
            ctx.lineTo(geom.wingRight.x, geom.wingRight.y)
            ctx.lineTo(geom.neckRight.x, geom.neckRight.y)
            ctx.lineTo(geom.tailRight.x, geom.tailRight.y)
            if (typeof ctx.arc === 'function') {
              ctx.arc(item.x1, item.y1, geom.tailHalfW, geom.angle - Math.PI / 2, geom.angle + Math.PI / 2, true)
            }
            ctx.closePath()
            ctx.fillStyle = item.color
            ctx.fill()
          }
          break
        }

        const dx = item.x2 - item.x1
        const dy = item.y2 - item.y1
        const dist = Math.hypot(dx, dy)
        if (dist > 0.5) {
          const angle = Math.atan2(dy, dx)
          const headLen = Math.min(dist * 0.65, Math.max(12, item.strokeWidth * 3.8))
          const headWidth = headLen * 0.62
          const shaftEndX = item.x2 - Math.cos(angle) * (headLen * 0.72)
          const shaftEndY = item.y2 - Math.sin(angle) * (headLen * 0.72)

          ctx.beginPath()
          ctx.moveTo(item.x1, item.y1)
          ctx.lineTo(shaftEndX, shaftEndY)
          ctx.lineCap = 'round'
          ctx.lineWidth = item.strokeWidth
          ctx.strokeStyle = item.color
          ctx.stroke()

          // 实心三角箭头
          const baseX = item.x2 - Math.cos(angle) * headLen
          const baseY = item.y2 - Math.sin(angle) * headLen
          const perpX = -Math.sin(angle) * (headWidth / 2)
          const perpY = Math.cos(angle) * (headWidth / 2)

          ctx.beginPath()
          ctx.moveTo(item.x2, item.y2)
          ctx.lineTo(baseX + perpX, baseY + perpY)
          ctx.lineTo(baseX - perpX, baseY - perpY)
          ctx.closePath()
          ctx.fillStyle = item.color
          ctx.fill()
        }
        break
      }
      case 'brush': {
        traceSmoothPath(ctx, item.points)
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        ctx.lineWidth = item.strokeWidth
        ctx.strokeStyle = item.color
        ctx.stroke()
        break
      }
      case 'highlighter': {
        traceSmoothPath(ctx, item.points)
        ctx.globalAlpha = clamp(safeNumber(item.opacity, 0.35), 0.1, 0.8)
        ctx.lineCap = 'square'
        ctx.lineJoin = 'round'
        ctx.lineWidth = item.strokeWidth
        ctx.strokeStyle = item.color
        ctx.stroke()
        break
      }
      case 'text': {
        const fontSize = Math.max(10, safeNumber(item.fontSize, 20))
        const lineHeight = Math.round(fontSize * safeNumber(item.lineHeight, 1.35))
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`
        ctx.textBaseline = 'top'
        ctx.fillStyle = item.color
        ctx.shadowColor = 'rgba(0, 0, 0, 0.45)'
        ctx.shadowBlur = 3
        ctx.shadowOffsetX = 0
        ctx.shadowOffsetY = 1
        const lines = String(item.text || '').split('\n')
        for (let i = 0; i < lines.length; i++) {
          ctx.fillText(lines[i], item.x, item.y + i * lineHeight)
        }
        break
      }
      case 'step': {
        const r = Math.max(10, safeNumber(item.radius, 15))
        ctx.beginPath()
        ctx.arc(item.x, item.y, r, 0, Math.PI * 2)
        ctx.fillStyle = item.color
        ctx.shadowColor = 'rgba(0, 0, 0, 0.35)'
        ctx.shadowBlur = 4
        ctx.shadowOffsetY = 1
        ctx.fill()
        ctx.shadowColor = 'transparent'
        ctx.lineWidth = 2
        ctx.strokeStyle = '#FFFFFF'
        ctx.stroke()

        const label = String(item.number || 1)
        const fontPx = Math.round(r * (label.length >= 2 ? 0.95 : 1.15))
        ctx.font = `700 ${fontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        // 浅色背景自动切深色文字保证可读性
        const isLight = item.color && item.color.toUpperCase() === '#FFFFFF'
        ctx.fillStyle = isLight ? '#111827' : '#FFFFFF'
        ctx.fillText(label, item.x, item.y + 0.5)
        break
      }
      default:
        break
    }

    ctx.restore()
  }

  /**
   * 坐标解耦渲染全部矢量标注（支持选区裁剪与选中虚线框）
   */
  function renderAnnotations(ctx, items, options) {
    const opts = options || {}
    const list = Array.isArray(items) ? items : []
    ctx.save()

    if (opts.clipRect) {
      ctx.beginPath()
      ctx.rect(opts.clipRect.x, opts.clipRect.y, opts.clipRect.width, opts.clipRect.height)
      ctx.clip()
    }

    // 先绘制马赛克/模糊层，再绘制矢量图形与文字，避免马赛克盖掉后加的文字标注时出现视觉错乱（仍严格遵循图层顺序）
    for (let i = 0; i < list.length; i++) {
      drawSingleAnnotation(ctx, list[i], opts)
    }

    if (!opts.isExport && opts.selectedId) {
      const selected = list.find(it => it.id === opts.selectedId)
      if (selected) {
        const measureTextFn = (text, fontSize) => {
          ctx.save()
          ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`
          const w = ctx.measureText(text).width
          ctx.restore()
          return w
        }
        const b = getAnnotationBounds(selected, measureTextFn)
        const pad = 6
        ctx.save()
        ctx.strokeStyle = '#38BDF8'
        ctx.lineWidth = 1.5
        ctx.setLineDash([4, 3])
        ctx.strokeRect(b.x - pad, b.y - pad, Math.max(8, b.width + pad * 2), Math.max(8, b.height + pad * 2))
        ctx.restore()
      }
    }

    ctx.restore()
  }

  /**
   * 高分物理分辨率离屏合成：1:1 裁切冻屏底图 + 物理缩放绘制全部矢量标注
   */
  function renderCompositeToCanvas(backdropCanvas, items, displayDipRect, windowOffset, scaleX, scaleY, createCanvasFn) {
    if (!backdropCanvas) {
      throw new Error('缺少冻屏底图 Canvas，无法合成导出')
    }
    const sx = safeNumber(scaleX, 1) > 0 ? safeNumber(scaleX, 1) : 1
    const sy = safeNumber(scaleY, 1) > 0 ? safeNumber(scaleY, 1) : 1
    const offX = safeNumber(windowOffset && windowOffset.x, 0)
    const offY = safeNumber(windowOffset && windowOffset.y, 0)

    const srcX = clamp(Math.round(safeNumber(displayDipRect.x) * sx), 0, Math.max(0, backdropCanvas.width - 1))
    const srcY = clamp(Math.round(safeNumber(displayDipRect.y) * sy), 0, Math.max(0, backdropCanvas.height - 1))
    const maxW = Math.max(1, backdropCanvas.width - srcX)
    const maxH = Math.max(1, backdropCanvas.height - srcY)
    const outW = clamp(Math.round(safeNumber(displayDipRect.width) * sx), 1, maxW)
    const outH = clamp(Math.round(safeNumber(displayDipRect.height) * sy), 1, maxH)

    const outCanvas = createOffscreenCanvas(outW, outH, createCanvasFn)
    const ctx = outCanvas.getContext('2d')
    if (!ctx) {
      throw new Error('无法初始化导出 Canvas 2D 上下文')
    }

    // 1. 1:1 物理像素裁切冻屏底图
    ctx.drawImage(backdropCanvas, srcX, srcY, outW, outH, 0, 0, outW, outH)

    // 2. 将窗口 DIP 坐标映射至导出物理像素坐标系
    const winSelX = safeNumber(displayDipRect.x) - offX
    const winSelY = safeNumber(displayDipRect.y) - offY
    ctx.save()
    ctx.scale(sx, sy)
    ctx.translate(-winSelX, -winSelY)
    renderAnnotations(ctx, items, {
      backdropCanvas,
      windowOffset: { x: offX, y: offY },
      scaleX: sx,
      scaleY: sy,
      isExport: true,
      createCanvas: createCanvasFn
    })
    ctx.restore()

    return outCanvas
  }

  /** 将合成结果导出为物理分辨率 PNG Uint8Array */
  async function exportCompositePng(backdropCanvas, items, displayDipRect, windowOffset, scaleX, scaleY, createCanvasFn) {
    const outCanvas = renderCompositeToCanvas(
      backdropCanvas,
      items,
      displayDipRect,
      windowOffset,
      scaleX,
      scaleY,
      createCanvasFn
    )
    if (typeof outCanvas.toBlob === 'function') {
      const blob = await new Promise((resolve, reject) => {
        outCanvas.toBlob(b => {
          if (b) resolve(b)
          else reject(new Error('Canvas PNG 编码失败'))
        }, 'image/png')
      })
      const buffer = await blob.arrayBuffer()
      return new Uint8Array(buffer)
    }
    if (typeof outCanvas.toBuffer === 'function') {
      const buf = outCanvas.toBuffer('image/png')
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
    throw new Error('当前 Canvas 不支持 PNG 二进制导出')
  }

  return {
    HIT_HANDLES,
    CORNER_HANDLES,
    EDGE_HANDLES,
    TOOL_IDS,
    PRESET_COLORS,
    SIZE_PRESETS,
    DEFAULT_MAX_HISTORY,
    clamp,
    normalizeRect,
    clampRectToBounds,
    getSelectionHandles,
    hitTestSelection,
    resizeSelectionRect,
    moveSelectionRect,
    nudgeSelectionRect,
    toDisplayDipRect,
    computeToolbarPosition,
    constrainShapeEndpoint,
    snapLineEndpoint,
    simplifyPoints,
    pointToSegmentDistance,
    computeTaperedArrowGeometry,
    getAnnotationBounds,
    hitTestAnnotation,
    translateAnnotation,
    AnnotationStore,
    renderAnnotations,
    renderCompositeToCanvas,
    exportCompositePng
  }
})
