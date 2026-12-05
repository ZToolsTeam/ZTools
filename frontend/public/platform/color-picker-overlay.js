(() => {
  'use strict'

  const resolveLocale = () => {
    const raw =
      window.__ztoolsElectron?.initialLocale ||
      (typeof navigator !== 'undefined' ? navigator.language : '') ||
      ''
    const normalized = String(raw).trim().split(/[.@]/)[0].replace(/_/g, '-').toLowerCase()
    return normalized === 'zh' || normalized.startsWith('zh-') ? 'zh-CN' : 'en-US'
  }

  const MESSAGES = {
    'zh-CN': {
      title: '屏幕取色',
      hint: '左键 / Enter 拾取颜色 · 方向键 1px 微调 · Esc / 右键取消',
      unavailable: '屏幕取色通道不可用'
    },
    'en-US': {
      title: 'Screen Color Picker',
      hint: 'Click / Enter to pick · Arrow keys 1px nudge · Esc / Right-click to cancel',
      unavailable: 'Screen color picker bridge is unavailable'
    }
  }

  const locale = resolveLocale()
  const copy = MESSAGES[locale] || MESSAGES['en-US']
  if (document.documentElement) document.documentElement.lang = locale
  document.title = copy.title

  const backdrop = document.getElementById('backdrop')
  const crosshair = document.getElementById('crosshair')
  const grid = document.getElementById('grid')
  const loupe = document.getElementById('loupe')
  const swatch = document.getElementById('swatch')
  const hexEl = document.getElementById('hex')
  const rgbEl = document.getElementById('rgb')
  const coordEl = document.getElementById('coord')
  const hintEl = document.getElementById('hint')

  if (hintEl) hintEl.textContent = copy.hint

  const api = window.__ztoolsColorPicker
  if (!api || typeof api.onInit !== 'function' || typeof api.submit !== 'function' || typeof api.cancel !== 'function') {
    if (hintEl) hintEl.textContent = copy.unavailable
    return
  }

  const bgCtx = backdrop.getContext('2d', { willReadFrequently: true })
  const gridCtx = grid.getContext('2d')

  let pixelWidth = 0
  let pixelHeight = 0
  let imageData = null
  let displayBounds = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
  let windowBounds = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
  let cursorX = Math.floor(window.innerWidth / 2)
  let cursorY = Math.floor(window.innerHeight / 2)
  let currentColor = { hex: '#000000', r: 0, g: 0, b: 0 }
  let finished = false
  let ready = false

  const clamp = (val, min, max) => Math.min(max, Math.max(min, val))
  const toHexByte = v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0').toUpperCase()

  const syncBackdropGeometry = () => {
    // 严格按真实显示器 DIP 尺寸 1:1 渲染底图，绝不随窗口裁切（如任务栏避让）被压扁拉伸
    const offsetX = windowBounds.x - displayBounds.x
    const offsetY = windowBounds.y - displayBounds.y
    backdrop.style.left = `${-offsetX}px`
    backdrop.style.top = `${-offsetY}px`
    backdrop.style.width = `${displayBounds.width}px`
    backdrop.style.height = `${displayBounds.height}px`
  }

  const readPixel = (px, py) => {
    if (!imageData || pixelWidth <= 0 || pixelHeight <= 0) {
      return { r: 0, g: 0, b: 0 }
    }
    const cx = clamp(px, 0, pixelWidth - 1)
    const cy = clamp(py, 0, pixelHeight - 1)
    const offset = (cy * pixelWidth + cx) * 4
    return {
      r: imageData.data[offset] ?? 0,
      g: imageData.data[offset + 1] ?? 0,
      b: imageData.data[offset + 2] ?? 0
    }
  }

  const renderLoupe = (localX, localY) => {
    if (!ready || !imageData) return
    cursorX = clamp(Math.round(localX), 0, Math.max(0, window.innerWidth - 1))
    cursorY = clamp(Math.round(localY), 0, Math.max(0, window.innerHeight - 1))

    // 将窗口内 DIP 坐标转换为显示器完整 DIP 坐标，再按整屏物理像素比例 1:1 映射
    const offsetX = windowBounds.x - displayBounds.x
    const offsetY = windowBounds.y - displayBounds.y
    const screenDipX = offsetX + cursorX
    const screenDipY = offsetY + cursorY
    const scaleX = pixelWidth / Math.max(1, displayBounds.width)
    const scaleY = pixelHeight / Math.max(1, displayBounds.height)
    const centerPx = clamp(Math.floor(screenDipX * scaleX), 0, Math.max(0, pixelWidth - 1))
    const centerPy = clamp(Math.floor(screenDipY * scaleY), 0, Math.max(0, pixelHeight - 1))

    if (crosshair) {
      crosshair.style.display = 'block'
      crosshair.style.transform = `translate3d(${cursorX}px, ${cursorY}px, 0)`
    }

    const cols = 19
    const rows = 15
    const halfCols = Math.floor(cols / 2)
    const halfRows = Math.floor(rows / 2)
    const cellW = grid.width / cols
    const cellH = grid.height / rows

    gridCtx.clearRect(0, 0, grid.width, grid.height)

    for (let dy = -halfRows; dy <= halfRows; dy++) {
      for (let dx = -halfCols; dx <= halfCols; dx++) {
        const px = centerPx + dx
        const py = centerPy + dy
        if (px < 0 || py < 0 || px >= pixelWidth || py >= pixelHeight) {
          gridCtx.fillStyle = '#111827'
        } else {
          const p = readPixel(px, py)
          gridCtx.fillStyle = `rgb(${p.r},${p.g},${p.b})`
        }
        const gx = Math.floor((dx + halfCols) * cellW)
        const gy = Math.floor((dy + halfRows) * cellH)
        gridCtx.fillRect(gx, gy, Math.ceil(cellW), Math.ceil(cellH))
      }
    }

    // 绘制极细像素网格线
    gridCtx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
    gridCtx.lineWidth = 1
    for (let c = 1; c < cols; c++) {
      const x = Math.round(c * cellW) + 0.5
      gridCtx.beginPath()
      gridCtx.moveTo(x, 0)
      gridCtx.lineTo(x, grid.height)
      gridCtx.stroke()
    }
    for (let r = 1; r < rows; r++) {
      const y = Math.round(r * cellH) + 0.5
      gridCtx.beginPath()
      gridCtx.moveTo(0, y)
      gridCtx.lineTo(grid.width, y)
      gridCtx.stroke()
    }

    // 高亮中心目标像素框（双色反差描边，深浅背景都清晰）
    const targetX = Math.floor(halfCols * cellW)
    const targetY = Math.floor(halfRows * cellH)
    const targetW = Math.ceil(cellW)
    const targetH = Math.ceil(cellH)
    gridCtx.strokeStyle = '#000000'
    gridCtx.lineWidth = 3
    gridCtx.strokeRect(targetX - 0.5, targetY - 0.5, targetW + 1, targetH + 1)
    gridCtx.strokeStyle = '#ffffff'
    gridCtx.lineWidth = 1.5
    gridCtx.strokeRect(targetX - 0.5, targetY - 0.5, targetW + 1, targetH + 1)

    const center = readPixel(centerPx, centerPy)
    const hex = `#${toHexByte(center.r)}${toHexByte(center.g)}${toHexByte(center.b)}`
    currentColor = { hex, r: center.r, g: center.g, b: center.b }

    swatch.style.backgroundColor = hex
    hexEl.textContent = hex
    rgbEl.textContent = `RGB(${center.r}, ${center.g}, ${center.b})`
    coordEl.textContent = `${displayBounds.x + screenDipX}, ${displayBounds.y + screenDipY}`

    // 智能避让屏幕边缘放置放大镜浮卡
    const cardW = 176
    const cardH = 214
    const gap = 18
    let left = cursorX + gap
    let top = cursorY + gap
    if (left + cardW > window.innerWidth - 8) left = cursorX - cardW - gap
    if (top + cardH > window.innerHeight - 8) top = cursorY - cardH - gap
    left = clamp(left, 8, Math.max(8, window.innerWidth - cardW - 8))
    top = clamp(top, 8, Math.max(8, window.innerHeight - cardH - 8))

    loupe.style.display = 'block'
    loupe.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`
  }

  const submit = () => {
    if (finished || !ready) return
    finished = true
    const offsetX = windowBounds.x - displayBounds.x
    const offsetY = windowBounds.y - displayBounds.y
    api.submit({
      hex: currentColor.hex,
      r: currentColor.r,
      g: currentColor.g,
      b: currentColor.b,
      x: offsetX + cursorX,
      y: offsetY + cursorY
    })
  }

  const dismiss = () => {
    if (finished) return
    finished = true
    api.cancel()
  }

  api.onInit(payload => {
    if (!payload || typeof payload.dataUrl !== 'string') return
    if (payload.bounds) displayBounds = payload.bounds
    windowBounds = payload.windowBounds || displayBounds
    syncBackdropGeometry()
    const img = new Image()
    img.onload = () => {
      pixelWidth = img.naturalWidth || payload.pixelWidth || displayBounds.width
      pixelHeight = img.naturalHeight || payload.pixelHeight || displayBounds.height
      backdrop.width = pixelWidth
      backdrop.height = pixelHeight
      bgCtx.drawImage(img, 0, 0, pixelWidth, pixelHeight)
      imageData = bgCtx.getImageData(0, 0, pixelWidth, pixelHeight)
      ready = true
      syncBackdropGeometry()
      const initX = payload.initialCursor?.x
      const initY = payload.initialCursor?.y
      if (
        typeof initX === 'number' &&
        typeof initY === 'number' &&
        initX >= 0 &&
        initX < window.innerWidth &&
        initY >= 0 &&
        initY < window.innerHeight
      ) {
        renderLoupe(initX, initY)
      }
    }
    img.src = payload.dataUrl
  })

  window.addEventListener('resize', () => {
    windowBounds = {
      x: Number.isFinite(window.screenX) ? window.screenX : displayBounds.x,
      y: Number.isFinite(window.screenY) ? window.screenY : displayBounds.y,
      width: window.innerWidth || displayBounds.width,
      height: window.innerHeight || displayBounds.height
    }
    syncBackdropGeometry()
  })

  document.addEventListener('pointermove', event => {
    if (finished) return
    renderLoupe(event.clientX, event.clientY)
  })

  document.addEventListener('pointerleave', () => {
    if (!finished) {
      loupe.style.display = 'none'
      if (crosshair) crosshair.style.display = 'none'
    }
  })

  document.addEventListener('pointerdown', event => {
    if (finished) return
    if (event.button === 0) {
      renderLoupe(event.clientX, event.clientY)
      submit()
    } else if (event.button === 2) {
      dismiss()
    }
  })

  document.addEventListener('contextmenu', event => {
    event.preventDefault()
    dismiss()
  })

  document.addEventListener('keydown', event => {
    if (finished) return
    if (event.key === 'Escape') {
      event.preventDefault()
      dismiss()
    } else if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      submit()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      renderLoupe(cursorX, cursorY - 1)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      renderLoupe(cursorX, cursorY + 1)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      renderLoupe(cursorX - 1, cursorY)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      renderLoupe(cursorX + 1, cursorY)
    }
  })

  if (typeof api.ready === 'function') {
    api.ready()
  }
})()
