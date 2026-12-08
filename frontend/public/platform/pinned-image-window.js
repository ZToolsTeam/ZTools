(() => {
  'use strict'

  const core = window.__ZToolsCaptureCore || null

  const resolveLocale = () => {
    const raw =
      window.__ztoolsElectron?.initialLocale ||
      (typeof navigator !== 'undefined' ? navigator.language : '') ||
      ''
    const normalized = String(raw).trim().split(/[.@]/)[0].replace(/_/g, '-').toLowerCase()
    return normalized === 'zh' || normalized.startsWith('zh-') ? 'zh-CN' : 'en-US'
  }

  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '')
  const modKey = isMac ? '⌘' : 'Ctrl+'
  const redoKey = isMac ? '⌘⇧Z' : 'Ctrl+Shift+Z'

  const MESSAGES = {
    'zh-CN': {
      title: '贴图',
      unavailable: '贴图窗口桥接不可用',
      copyTip: `复制图片 (${modKey}C)`,
      ocrTip: `识别文字 (${modKey}O)`,
      saveTip: `另存为 (${modKey}S)`,
      editShowTip: `显示编辑工具栏 (${modKey}E)`,
      editHideTip: `隐藏编辑工具栏 (${modKey}E)`,
      resetTip: '重置 100% (1 / 0)',
      closeTip: '关闭贴图 (Esc / 双击)',
      menuCopy: '复制图片',
      menuOcr: '识别文字 (OCR)',
      menuSave: '另存为',
      menuEditToolbar: '显示编辑工具栏',
      menuReset: '重置大小与透明度',
      menuOpacity: '透明度',
      menuClose: '关闭当前贴图',
      menuCloseHint: 'Esc / 双击',
      menuCloseAll: '关闭全部贴图',
      undoTip: `撤销 (${modKey}Z)`,
      redoTip: `重做 (${redoKey})`,
      stroke: '描边',
      fill: '填充',
      mosaicPixel: '马赛克',
      mosaicBlur: '模糊',
      mosaicRect: '框选',
      mosaicBrush: '涂抹',
      textPlaceholder: '输入文字...',
      variants: {
        rect: '矩形 (R)',
        ellipse: '椭圆 (O)',
        arrow: '普通箭头 (A)',
        'tapered-arrow': '渐宽箭头 (A)',
        line: '直线 (L)',
        'dashed-line': '虚线 (L)',
        brush: '画笔 (P)',
        highlighter: '荧光笔 (H)',
        mosaic: '马赛克 / 模糊 (M)',
        text: '文字 (T)',
        step: '编号 (N)',
        eraser: '橡皮擦 (E)'
      },
      opacityPill: pct => `透明度 ${pct}%`,
      copied: '已复制到剪贴板',
      copyFailed: '复制失败',
      saved: '已保存图片',
      saveFailed: '保存失败',
      saveSettingFailed: '保存编辑工具栏偏好失败',
      ocrRunning: '正在识别文字...',
      ocrCopied: count => `已识别并复制 ${count} 字`,
      ocrEmpty: '未识别到文字',
      ocrFailed: '文字识别失败',
      decodeFailed: '贴图解码失败',
      exportFailed: '合成标注图片失败'
    },
    'en-US': {
      title: 'Pinned Image',
      unavailable: 'Pinned image bridge is unavailable',
      copyTip: `Copy Image (${modKey}C)`,
      ocrTip: `Extract Text (${modKey}O)`,
      saveTip: `Save As (${modKey}S)`,
      editShowTip: `Show Edit Toolbar (${modKey}E)`,
      editHideTip: `Hide Edit Toolbar (${modKey}E)`,
      resetTip: 'Reset 100% (1 / 0)',
      closeTip: 'Close Pin (Esc / Double-click)',
      menuCopy: 'Copy Image',
      menuOcr: 'Extract Text (OCR)',
      menuSave: 'Save As',
      menuEditToolbar: 'Show Edit Toolbar',
      menuReset: 'Reset Size & Opacity',
      menuOpacity: 'Opacity',
      menuClose: 'Close This Pin',
      menuCloseHint: 'Esc / Dbl-click',
      menuCloseAll: 'Close All Pins',
      undoTip: `Undo (${modKey}Z)`,
      redoTip: `Redo (${redoKey})`,
      stroke: 'Stroke',
      fill: 'Fill',
      mosaicPixel: 'Mosaic',
      mosaicBlur: 'Blur',
      mosaicRect: 'Box',
      mosaicBrush: 'Brush',
      textPlaceholder: 'Type text...',
      variants: {
        rect: 'Rectangle (R)',
        ellipse: 'Ellipse (O)',
        arrow: 'Arrow (A)',
        'tapered-arrow': 'Tapered Arrow (A)',
        line: 'Line (L)',
        'dashed-line': 'Dashed Line (L)',
        brush: 'Brush (P)',
        highlighter: 'Highlighter (H)',
        mosaic: 'Mosaic / Blur (M)',
        text: 'Text (T)',
        step: 'Step Number (N)',
        eraser: 'Eraser (E)'
      },
      opacityPill: pct => `Opacity ${pct}%`,
      copied: 'Copied to clipboard',
      copyFailed: 'Failed to copy image',
      saved: 'Image saved',
      saveFailed: 'Failed to save image',
      saveSettingFailed: 'Failed to save edit toolbar preference',
      ocrRunning: 'Extracting text...',
      ocrCopied: count => `Copied ${count} chars`,
      ocrEmpty: 'No text detected',
      ocrFailed: 'Text extraction failed',
      decodeFailed: 'Failed to decode pinned image',
      exportFailed: 'Failed to compose annotated image'
    }
  }

  const locale = resolveLocale()
  const copy = MESSAGES[locale] || MESSAGES['en-US']
  if (document.documentElement) document.documentElement.lang = locale
  document.title = copy.title

  // DOM 索引
  const imageStage = document.getElementById('image-stage')
  const canvas = document.getElementById('canvas')
  const ctx = canvas.getContext('2d')
  const annotationCanvas = document.getElementById('annotation-stage')
  const annotationCtx = annotationCanvas.getContext('2d')
  const brushCursor = document.getElementById('brush-cursor')
  const textEditor = document.getElementById('text-editor')
  const statusPill = document.getElementById('status-pill')
  const floatingBar = document.getElementById('floating-bar')
  const btnCopy = document.getElementById('btn-copy')
  const btnOcr = document.getElementById('btn-ocr')
  const btnSave = document.getElementById('btn-save')
  const btnEditToggle = document.getElementById('btn-edit-toggle')
  const btnReset = document.getElementById('btn-reset')
  const btnClose = document.getElementById('btn-close')
  const editToolbar = document.getElementById('edit-toolbar')
  const editToolGroup = document.getElementById('edit-tool-group')
  const btnUndo = document.getElementById('btn-undo')
  const btnRedo = document.getElementById('btn-redo')
  const editSubToolbar = document.getElementById('edit-sub-toolbar')
  const subVariantGroup = document.getElementById('sub-variant-group')
  const subDivVariant = document.getElementById('sub-div-variant')
  const subMosaicGroup = document.getElementById('sub-mosaic-group')
  const subDivMosaicShape = document.getElementById('sub-div-mosaic-shape')
  const subMosaicShapeGroup = document.getElementById('sub-mosaic-shape-group')
  const subDivSize = document.getElementById('sub-div-size')
  const subSizeGroup = document.getElementById('sub-size-group')
  const subDivColor = document.getElementById('sub-div-color')
  const subColorGroup = document.getElementById('sub-color-group')
  const subDivMode = document.getElementById('sub-div-mode')
  const subFillGroup = document.getElementById('sub-fill-group')
  const contextMenu = document.getElementById('context-menu')
  const menuOcr = document.getElementById('menu-ocr')
  const menuEditToggle = document.getElementById('menu-edit-toggle')
  const toastEl = document.getElementById('toast')

  const api = window.__ztoolsPinnedImage

  // 离屏高清底图（专供马赛克/模糊采样与最终无损合成导出，永不被标注污染）
  const offscreenBackdrop = document.createElement('canvas')
  const offscreenBackdropCtx = offscreenBackdrop.getContext('2d')

  // 工具分组与子形态元数据（与截屏浮层 100% 对齐）
  const TOOL_GROUPS = {
    shape: ['rect', 'ellipse'],
    line: ['arrow', 'tapered-arrow', 'line', 'dashed-line'],
    pen: ['brush', 'highlighter'],
    mosaic: ['mosaic'],
    text: ['text'],
    step: ['step'],
    eraser: ['eraser']
  }

  const VARIANT_META = {
    rect: { group: 'shape', toolId: 'rect' },
    ellipse: { group: 'shape', toolId: 'ellipse' },
    arrow: { group: 'line', toolId: 'arrow', arrowStyle: 'classic' },
    'tapered-arrow': { group: 'line', toolId: 'arrow', arrowStyle: 'tapered' },
    line: { group: 'line', toolId: 'line', lineStyle: 'solid' },
    'dashed-line': { group: 'line', toolId: 'line', lineStyle: 'dashed' },
    brush: { group: 'pen', toolId: 'brush' },
    highlighter: { group: 'pen', toolId: 'highlighter' },
    mosaic: { group: 'mosaic', toolId: 'mosaic' },
    text: { group: 'text', toolId: 'text' },
    step: { group: 'step', toolId: 'step' },
    eraser: { group: 'eraser', toolId: 'eraser' }
  }

  // 基础状态管理
  const MIN_SCALE = 0.2
  const MAX_SCALE = 4.0
  const SCALE_STEP = 0.1
  const MIN_OPACITY = 0.25
  const MAX_OPACITY = 1.0
  const OPACITY_STEP = 0.1

  let baseWidth = Math.max(1, window.innerWidth || 1)
  let baseHeight = Math.max(1, window.innerHeight || 1)
  let pixelWidth = baseWidth
  let pixelHeight = baseHeight
  let currentScale = 1.0
  let currentOpacity = 1.0
  let ocrAvailable = false
  let ocrBusy = false
  let actionBusy = false
  let closing = false
  let activeObjectUrl = null
  let imageDecoded = false

  // 外置工具栏布局状态（与主进程 PINNED_IMAGE_LAYOUT_CHANNEL 同步）
  let editToolbarVisible = false
  let layoutPlacement = 'bottom' // 'bottom' | 'top' | 'inset'
  let imageOffset = { x: 0, y: 0 }
  let imageSize = { width: baseWidth, height: baseHeight }
  let chromePadding = { top: 0, right: 0, bottom: 0, left: 0 }
  let lastReportedChromeKey = ''
  let lastPassthrough = false

  // 矢量标注状态机（统一存储于贴图逻辑基准坐标系 0..baseWidth × 0..baseHeight）
  const store = core ? new core.AnnotationStore({ maxHistory: 100 }) : null
  let activeVariant = null
  let activeTool = null
  let selectedAnnotationId = null
  let draftAnnotation = null

  const groupSelectedVariant = {
    shape: 'rect',
    line: 'arrow',
    pen: 'brush',
    mosaic: 'mosaic',
    text: 'text',
    step: 'step',
    eraser: 'eraser'
  }
  let lastArrowVariant = 'arrow'
  let lastLineVariant = 'line'

  let currentSizeKey = 'm'
  let currentColor = core ? core.PRESET_COLORS[0] : '#EF4444'
  let currentFilled = false
  let currentMosaicMode = 'mosaic'
  let currentMosaicShape = 'rect'

  // 指针交互状态
  let dragging = false
  let dragMode = null // null | 'window' | 'annotating' | 'moving-annotation' | 'erasing'
  let activePointerId = null
  let lastScreenX = 0
  let lastScreenY = 0
  let movedDistance = 0
  let suppressNextDblClick = false
  let dragStartLogical = null
  let movingAnnOrigin = null
  let movingAnnOffset = { dx: 0, dy: 0 }
  let cursorClientPoint = { x: -9999, y: -9999 }
  let pointerInsideStage = false

  // 内联文本编辑状态
  let textEditState = null // { lx, ly }
  let imeComposing = false

  // 定时器与监听卸载句柄
  let statusPillTimer = null
  let toastTimer = null
  let unsubInit = null
  let unsubLayout = null

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
  const round2 = value => Math.round(value * 100) / 100

  const hasChromePadding = () =>
    chromePadding.top > 0 || chromePadding.right > 0 || chromePadding.bottom > 0 || chromePadding.left > 0

  const getStageDisplayScale = () => ({
    sx: Math.max(0.01, imageSize.width / Math.max(1, baseWidth)),
    sy: Math.max(0.01, imageSize.height / Math.max(1, baseHeight))
  })

  const getPixelToLogicalScale = () => ({
    scaleX: pixelWidth > 0 ? pixelWidth / Math.max(1, baseWidth) : 1,
    scaleY: pixelHeight > 0 ? pixelHeight / Math.max(1, baseHeight) : 1
  })

  const clientToLogicalPoint = (clientX, clientY) => {
    const rect = imageStage.getBoundingClientRect()
    const { sx, sy } = getStageDisplayScale()
    return {
      x: clamp((clientX - rect.left) / sx, 0, baseWidth),
      y: clamp((clientY - rect.top) / sy, 0, baseHeight)
    }
  }

  const isPointInRect = (x, y, rect, pad) => {
    if (!rect || rect.width <= 0 || rect.height <= 0) return false
    const p = pad || 0
    return x >= rect.left - p && x <= rect.right + p && y >= rect.top - p && y <= rect.bottom + p
  }

  const isPointInElement = (el, x, y, pad) => {
    if (!el || el.classList.contains('hidden')) return false
    if (el === contextMenu && !el.classList.contains('open')) return false
    return isPointInRect(x, y, el.getBoundingClientRect(), pad)
  }

  const showStatusPill = text => {
    if (!statusPill) return
    if (statusPillTimer) {
      clearTimeout(statusPillTimer)
      statusPillTimer = null
    }
    statusPill.textContent = text
    statusPill.classList.add('visible')
    statusPillTimer = setTimeout(() => {
      statusPill.classList.remove('visible')
      statusPillTimer = null
    }, 1200)
  }

  const showToast = (message, isError, durationMs) => {
    if (!toastEl) return
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    if (!message) {
      toastEl.classList.remove('visible', 'error')
      return
    }
    toastEl.textContent = message
    toastEl.classList.toggle('error', Boolean(isError))
    toastEl.classList.add('visible')
    if (durationMs && durationMs > 0) {
      toastTimer = setTimeout(() => {
        toastEl.classList.remove('visible', 'error')
        toastTimer = null
      }, durationMs)
    }
  }

  const revokeActiveObjectUrl = () => {
    if (activeObjectUrl) {
      try {
        URL.revokeObjectURL(activeObjectUrl)
      } catch (err) {
        console.warn('[PinnedImageWindow] 释放临时 ObjectURL 失败:', err)
      }
      activeObjectUrl = null
    }
  }

  const setPassthrough = ignore => {
    const next = Boolean(ignore) && hasChromePadding()
    if (lastPassthrough === next) return
    lastPassthrough = next
    if (api && typeof api.setPassthrough === 'function') {
      api.setPassthrough(next)
    }
  }

  const isMenuOpen = () => contextMenu.classList.contains('open')

  /** 透明扩展空白区动态鼠标穿透检测 */
  const evaluatePassthrough = (clientX, clientY) => {
    if (!hasChromePadding()) {
      setPassthrough(false)
      return
    }
    if (dragging || dragMode !== null || isMenuOpen() || textEditState !== null) {
      setPassthrough(false)
      return
    }
    const overInteractive =
      isPointInElement(imageStage, clientX, clientY, 2) ||
      isPointInElement(floatingBar, clientX, clientY, 6) ||
      isPointInElement(editToolbar, clientX, clientY, 6) ||
      isPointInElement(editSubToolbar, clientX, clientY, 6) ||
      isPointInElement(contextMenu, clientX, clientY, 6)
    setPassthrough(!overInteractive)
  }

  const updateCompactLayout = () => {
    const w = imageSize.width || window.innerWidth || 0
    const h = imageSize.height || window.innerHeight || 0
    floatingBar.classList.toggle('compact', w < 220 || h < 90)
  }

  const updateOcrVisibility = () => {
    btnOcr.classList.toggle('hidden', !ocrAvailable)
    menuOcr.classList.toggle('hidden', !ocrAvailable)
  }

  const updateOcrBusyState = busy => {
    ocrBusy = Boolean(busy)
    btnOcr.disabled = ocrBusy
    btnOcr.classList.toggle('loading', ocrBusy)
    menuOcr.disabled = ocrBusy
  }

  const syncOpacityPills = () => {
    contextMenu.querySelectorAll('.opacity-pill').forEach(btn => {
      const target = parseFloat(btn.getAttribute('data-opacity') || '1')
      const matched = Math.abs(target - currentOpacity) <= 0.055
      btn.classList.toggle('active', matched)
    })
  }

  const syncEditToggleVisual = () => {
    const enabled = Boolean(core)
    btnEditToggle.classList.toggle('hidden', !enabled)
    menuEditToggle.classList.toggle('hidden', !enabled)
    if (!enabled) return

    const tip = editToolbarVisible ? copy.editHideTip : copy.editShowTip
    btnEditToggle.classList.toggle('active', editToolbarVisible)
    btnEditToggle.setAttribute('aria-pressed', String(editToolbarVisible))
    btnEditToggle.setAttribute('data-tooltip', tip)
    btnEditToggle.setAttribute('aria-label', tip)

    menuEditToggle.classList.toggle('checked', editToolbarVisible)
    menuEditToggle.setAttribute('aria-checked', String(editToolbarVisible))
  }

  const syncGroupButtonVisual = group => {
    const groupBtn = editToolGroup.querySelector(`button[data-tool-group="${group}"]`)
    if (!groupBtn) return
    const variantId = groupSelectedVariant[group] || (TOOL_GROUPS[group] && TOOL_GROUPS[group][0])
    if (!variantId) return
    const label = (copy.variants && copy.variants[variantId]) || variantId
    groupBtn.setAttribute('data-tooltip', label)
    groupBtn.setAttribute('aria-label', label)

    if (group === 'shape' || group === 'line' || group === 'pen') {
      const subBtn = subVariantGroup.querySelector(`button[data-variant="${variantId}"]`)
      const subSvg = subBtn && subBtn.querySelector('svg')
      if (subSvg) {
        const oldSvg = groupBtn.querySelector('svg')
        const cloned = subSvg.cloneNode(true)
        if (oldSvg) {
          groupBtn.replaceChild(cloned, oldSvg)
        } else {
          groupBtn.appendChild(cloned)
        }
      }
    }
  }

  const updateHistoryButtons = () => {
    const canUndo = Boolean(store && store.canUndo())
    const canRedo = Boolean(store && store.canRedo())
    btnUndo.disabled = !canUndo
    btnRedo.disabled = !canRedo
  }

  const updateToolButtonActiveState = () => {
    const activeGroup = activeVariant && VARIANT_META[activeVariant] ? VARIANT_META[activeVariant].group : null
    editToolGroup.querySelectorAll('button[data-tool-group]').forEach(btn => {
      const group = btn.getAttribute('data-tool-group')
      btn.classList.toggle('active', Boolean(activeGroup && group === activeGroup))
    })
  }

  const updateBrushCursor = (clientX, clientY) => {
    if (!brushCursor || !core) return
    const shouldShow =
      imageDecoded &&
      editToolbarVisible &&
      pointerInsideStage &&
      !textEditState &&
      activeTool === 'mosaic' &&
      currentMosaicShape === 'brush'
    if (!shouldShow) {
      brushCursor.style.display = 'none'
      return
    }
    const rect = imageStage.getBoundingClientRect()
    const localX = clientX - rect.left
    const localY = clientY - rect.top
    if (localX < 0 || localX > rect.width || localY < 0 || localY > rect.height) {
      brushCursor.style.display = 'none'
      return
    }
    const { sx, sy } = getStageDisplayScale()
    const diameter = Math.max(8, (core.SIZE_PRESETS.mosaicBrush[currentSizeKey] || 28) * ((sx + sy) / 2))
    const half = diameter / 2
    brushCursor.style.width = `${Math.round(diameter)}px`
    brushCursor.style.height = `${Math.round(diameter)}px`
    brushCursor.style.display = 'block'
    brushCursor.style.transform = `translate3d(${Math.round(localX - half)}px, ${Math.round(localY - half)}px, 0)`
  }

  const updateCursorClasses = () => {
    document.body.classList.toggle('annotating', Boolean(activeTool && activeTool !== 'text'))
    document.body.classList.toggle('annotating-text', Boolean(activeTool === 'text' || textEditState))
    document.body.classList.toggle('annotating-move', dragMode === 'moving-annotation')
    document.body.classList.toggle('drawing', dragMode === 'annotating' || dragMode === 'erasing' || dragMode === 'moving-annotation')
  }

  const shouldShowSubToolbar = () =>
    Boolean(core && editToolbarVisible && activeVariant && activeTool && activeTool !== 'eraser')

  const syncSubToolbarContent = () => {
    const visible = shouldShowSubToolbar()
    editSubToolbar.classList.toggle('hidden', !visible)
    document.body.classList.toggle('edit-sub-open', visible)
    if (!visible) return false

    const meta = VARIANT_META[activeVariant]
    const group = meta ? meta.group : null
    const isMultiVariantGroup = group === 'shape' || group === 'line' || group === 'pen'
    const variantsInGroup = isMultiVariantGroup ? (TOOL_GROUPS[group] || []) : []
    const showVariants = isMultiVariantGroup && variantsInGroup.length > 1

    subVariantGroup.classList.toggle('hidden', !showVariants)
    subDivVariant.classList.toggle('hidden', !showVariants)
    if (showVariants) {
      subVariantGroup.querySelectorAll('button[data-variant]').forEach(btn => {
        const btnGroup = btn.getAttribute('data-group')
        const btnVariant = btn.getAttribute('data-variant')
        const match = btnGroup === group && variantsInGroup.indexOf(btnVariant) !== -1
        btn.classList.toggle('hidden', !match)
        btn.classList.toggle('active', match && btnVariant === activeVariant)
      })
    }

    const showMosaic = activeTool === 'mosaic'
    subMosaicGroup.classList.toggle('hidden', !showMosaic)
    subDivMosaicShape.classList.toggle('hidden', !showMosaic)
    subMosaicShapeGroup.classList.toggle('hidden', !showMosaic)
    subDivSize.classList.toggle('hidden', !showMosaic)

    const showColor = !showMosaic
    subColorGroup.classList.toggle('hidden', !showColor)
    subDivColor.classList.toggle('hidden', !showColor)

    const showFill = activeTool === 'rect' || activeTool === 'ellipse'
    subFillGroup.classList.toggle('hidden', !showFill)
    subDivMode.classList.toggle('hidden', !showFill)

    return true
  }

  const measureBarSize = el => {
    if (!el || el.classList.contains('hidden')) return { width: 0, height: 0 }
    // 测量自然宽高，避免处于 inset-compact 时受限于当前窄窗宽度
    const hadCompact = el.classList.contains('inset-compact')
    if (hadCompact) el.classList.remove('inset-compact')
    const rect = el.getBoundingClientRect()
    const width = Math.ceil(Math.max(rect.width || 0, el.scrollWidth || 0))
    const height = Math.ceil(rect.height || el.offsetHeight || 0)
    if (hadCompact) el.classList.add('inset-compact')
    return { width, height }
  }

  /** 将当前底部编辑栏与二级属性条的真实测量尺寸上报给主进程以调整透明承载区 */
  const reportChromeLayout = force => {
    if (!api || typeof api.setChromeLayout !== 'function') return
    if (!editToolbarVisible || !core) {
      if (force || lastReportedChromeKey !== 'null') {
        lastReportedChromeKey = 'null'
        api.setChromeLayout(null)
      }
      return
    }
    const barSize = measureBarSize(editToolbar)
    const subSize = shouldShowSubToolbar() ? measureBarSize(editSubToolbar) : { width: 0, height: 0 }
    const spec = {
      barWidth: Math.max(260, barSize.width || 336),
      barHeight: Math.max(36, barSize.height || 40),
      subBarWidth: subSize.height > 0 ? Math.max(180, subSize.width || 280) : 0,
      subBarHeight: subSize.height > 0 ? Math.max(32, subSize.height || 36) : 0
    }
    const key = `${spec.barWidth}x${spec.barHeight}|${spec.subBarWidth}x${spec.subBarHeight}`
    if (!force && key === lastReportedChromeKey) return
    lastReportedChromeKey = key
    api.setChromeLayout(spec)
  }

  /** 根据主进程回推的 imageOffset / imageSize / placement 精确定位贴图本体与外置编辑栏 */
  const positionEditToolbars = () => {
    const isInset = editToolbarVisible && layoutPlacement === 'inset'
    document.body.classList.toggle('edit-inset', isInset)
    document.body.classList.toggle('has-chrome', hasChromePadding())

    if (!editToolbarVisible || !core) {
      editToolbar.classList.add('hidden')
      editSubToolbar.classList.add('hidden')
      return
    }

    editToolbar.classList.remove('hidden')
    const subVisible = syncSubToolbarContent()

    editToolbar.classList.toggle('inset-compact', isInset)
    editSubToolbar.classList.toggle('inset-compact', isInset)

    const vpW = Math.max(1, window.innerWidth || (imageOffset.x + imageSize.width))
    const vpH = Math.max(1, window.innerHeight || (imageOffset.y + imageSize.height))
    const imgCenterX = imageOffset.x + imageSize.width / 2

    const barRect = editToolbar.getBoundingClientRect()
    const barW = barRect.width || 336
    const barH = barRect.height || 40
    const barLeft = clamp(Math.round(imgCenterX - barW / 2), 8, Math.max(8, vpW - barW - 8))

    const subRect = subVisible ? editSubToolbar.getBoundingClientRect() : null
    const subW = subRect ? (subRect.width || 280) : 0
    const subH = subRect ? (subRect.height || 36) : 0
    const subLeft = clamp(Math.round(imgCenterX - subW / 2), 8, Math.max(8, vpW - subW - 8))

    let barTop = 8
    let subTop = 8
    let barTooltipBelow = false
    let subTooltipBelow = false

    if (layoutPlacement === 'bottom') {
      barTop = Math.round(imageOffset.y + imageSize.height + 8)
      subTop = Math.round(barTop + barH + 6)
      barTooltipBelow = false
      subTooltipBelow = false
    } else if (layoutPlacement === 'top') {
      barTop = Math.max(8, Math.round(imageOffset.y - 8 - barH))
      subTop = Math.max(8, Math.round(barTop - 6 - subH))
      barTooltipBelow = true
      subTooltipBelow = true
    } else {
      // inset 兜底：内嵌贴图底部内侧，二级栏叠在主栏上方
      barTop = clamp(Math.round(imageOffset.y + imageSize.height - 8 - barH), 8, Math.max(8, vpH - barH - 8))
      subTop = clamp(Math.round(barTop - 6 - subH), 8, Math.max(8, vpH - subH - 8))
      barTooltipBelow = false
      subTooltipBelow = false
    }

    editToolbar.style.left = `${barLeft}px`
    editToolbar.style.top = `${barTop}px`
    editToolbar.classList.toggle('tooltip-below', barTooltipBelow)

    if (subVisible) {
      editSubToolbar.style.left = `${subLeft}px`
      editSubToolbar.style.top = `${subTop}px`
      editSubToolbar.classList.toggle('tooltip-below', subTooltipBelow)
    }
  }

  /** 应用主进程布局快照，确保图片本体严格定位且同步重绘标注画布 */
  const applyLayoutSnapshot = layout => {
    if (!layout || typeof layout !== 'object') return
    if (layout.imageOffset && typeof layout.imageOffset.x === 'number' && typeof layout.imageOffset.y === 'number') {
      imageOffset = { x: layout.imageOffset.x, y: layout.imageOffset.y }
    }
    if (layout.imageSize && typeof layout.imageSize.width === 'number' && typeof layout.imageSize.height === 'number') {
      imageSize = {
        width: Math.max(1, layout.imageSize.width),
        height: Math.max(1, layout.imageSize.height)
      }
    }
    if (layout.placement === 'bottom' || layout.placement === 'top' || layout.placement === 'inset') {
      layoutPlacement = layout.placement
    }
    if (layout.chromePadding && typeof layout.chromePadding === 'object') {
      chromePadding = {
        top: Math.max(0, Number(layout.chromePadding.top) || 0),
        right: Math.max(0, Number(layout.chromePadding.right) || 0),
        bottom: Math.max(0, Number(layout.chromePadding.bottom) || 0),
        left: Math.max(0, Number(layout.chromePadding.left) || 0)
      }
    }

    imageStage.style.left = `${imageOffset.x}px`
    imageStage.style.top = `${imageOffset.y}px`
    imageStage.style.width = `${imageSize.width}px`
    imageStage.style.height = `${imageSize.height}px`

    updateCompactLayout()
    positionEditToolbars()
    renderAnnotationsLayer()
    if (!hasChromePadding()) {
      setPassthrough(false)
    }
  }

  // ==================== 矢量标注画布渲染 ====================

  const renderAnnotationsLayer = () => {
    if (!annotationCtx) return
    const dpr = Math.max(1, window.devicePixelRatio || 1)
    const targetW = Math.max(1, Math.round(imageSize.width * dpr))
    const targetH = Math.max(1, Math.round(imageSize.height * dpr))
    if (annotationCanvas.width !== targetW || annotationCanvas.height !== targetH) {
      annotationCanvas.width = targetW
      annotationCanvas.height = targetH
    }
    annotationCtx.setTransform(1, 0, 0, 1, 0, 0)
    annotationCtx.clearRect(0, 0, targetW, targetH)

    if (!core || !store) return

    const items = store.getItems().map(it => {
      if (dragMode === 'moving-annotation' && movingAnnOrigin && it.id === movingAnnOrigin.id) {
        return core.translateAnnotation(movingAnnOrigin, movingAnnOffset.dx, movingAnnOffset.dy)
      }
      return it
    })
    if (draftAnnotation) {
      items.push(draftAnnotation)
    }

    updateHistoryButtons()
    updateToolButtonActiveState()
    updateCursorClasses()

    if (items.length === 0) return

    const { sx, sy } = getStageDisplayScale()
    const { scaleX, scaleY } = getPixelToLogicalScale()

    annotationCtx.save()
    annotationCtx.setTransform(dpr * sx, 0, 0, dpr * sy, 0, 0)
    core.renderAnnotations(annotationCtx, items, {
      clipRect: { x: 0, y: 0, width: baseWidth, height: baseHeight },
      selectedId: activeTool ? null : selectedAnnotationId,
      backdropCanvas: imageDecoded ? offscreenBackdrop : null,
      windowOffset: { x: 0, y: 0 },
      scaleX,
      scaleY,
      isExport: false
    })

    // 马赛克框选草稿态虚线参考框（仅拖拽预览）
    if (
      draftAnnotation &&
      draftAnnotation.type === 'mosaic' &&
      draftAnnotation.shape !== 'brush' &&
      draftAnnotation.width > 0 &&
      draftAnnotation.height > 0
    ) {
      annotationCtx.save()
      annotationCtx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
      annotationCtx.lineWidth = 1 / Math.max(0.5, (sx + sy) / 2)
      annotationCtx.setLineDash([4, 3])
      annotationCtx.strokeRect(
        draftAnnotation.x + 0.5,
        draftAnnotation.y + 0.5,
        Math.max(0, draftAnnotation.width - 1),
        Math.max(0, draftAnnotation.height - 1)
      )
      annotationCtx.restore()
    }
    annotationCtx.restore()
  }

  // ==================== 内联文本标注编辑 ====================

  const resizeTextEditor = () => {
    textEditor.style.width = '96px'
    textEditor.style.height = 'auto'
    const left = parseFloat(textEditor.style.left) || 0
    const top = parseFloat(textEditor.style.top) || 0
    const maxW = Math.max(96, imageSize.width - left - 8)
    const maxH = Math.max(28, imageSize.height - top - 8)
    textEditor.style.width = `${Math.min(maxW, Math.max(96, textEditor.scrollWidth + 14))}px`
    textEditor.style.height = `${Math.min(maxH, Math.max(28, textEditor.scrollHeight + 4))}px`
  }

  const openTextEditor = logicalPt => {
    if (!core || !store) return
    const { sx, sy } = getStageDisplayScale()
    const baseFontSize = core.SIZE_PRESETS.font[currentSizeKey] || 20
    const displayFontSize = Math.max(10, Math.round(baseFontSize * ((sx + sy) / 2)))
    const safeX = clamp(Math.round(logicalPt.x * sx), 6, Math.max(6, imageSize.width - 104))
    const safeY = clamp(Math.round(logicalPt.y * sy), 6, Math.max(6, imageSize.height - 34))

    textEditState = {
      lx: (safeX + 6) / sx,
      ly: (safeY + 3) / sy
    }
    imeComposing = false
    textEditor.value = ''
    textEditor.style.left = `${safeX}px`
    textEditor.style.top = `${safeY}px`
    textEditor.style.fontSize = `${displayFontSize}px`
    textEditor.style.color = currentColor
    textEditor.style.display = 'block'
    resizeTextEditor()
    updateCursorClasses()
    setPassthrough(false)
    setTimeout(() => {
      if (textEditState) textEditor.focus()
    }, 0)
  }

  const commitTextEditor = () => {
    if (!textEditState || !core || !store) return
    const raw = textEditor.value
    const pos = textEditState
    textEditState = null
    imeComposing = false
    textEditor.style.display = 'none'
    textEditor.value = ''

    if (raw && raw.trim()) {
      const created = store.add({
        type: 'text',
        x: pos.lx,
        y: pos.ly,
        text: raw,
        color: currentColor,
        fontSize: core.SIZE_PRESETS.font[currentSizeKey] || 20
      })
      if (created) {
        selectedAnnotationId = created.id
      }
    }
    renderAnnotationsLayer()
  }

  const cancelTextEditor = () => {
    if (!textEditState) return
    textEditState = null
    imeComposing = false
    textEditor.style.display = 'none'
    textEditor.value = ''
    updateCursorClasses()
  }

  // ==================== 工具切换与编辑栏显隐开关 ====================

  const setActiveVariant = (variantId, allowToggle) => {
    if (!core || !editToolbarVisible) return
    commitTextEditor()
    if (!variantId) {
      activeVariant = null
      activeTool = null
    } else {
      const meta = VARIANT_META[variantId]
      if (!meta) return
      if (allowToggle && activeVariant === variantId) {
        activeVariant = null
        activeTool = null
      } else {
        activeVariant = variantId
        activeTool = meta.toolId
        groupSelectedVariant[meta.group] = variantId
        if (meta.toolId === 'arrow') lastArrowVariant = variantId
        if (meta.toolId === 'line') lastLineVariant = variantId
        syncGroupButtonVisual(meta.group)
      }
    }
    selectedAnnotationId = null
    draftAnnotation = null
    syncSubToolbarContent()
    positionEditToolbars()
    reportChromeLayout(false)
    updateBrushCursor(cursorClientPoint.x, cursorClientPoint.y)
    renderAnnotationsLayer()
  }

  const toggleToolGroup = group => {
    if (!core || !editToolbarVisible) return
    const variants = TOOL_GROUPS[group] || []
    if (variants.length === 0) return
    const currentGroup = activeVariant && VARIANT_META[activeVariant] ? VARIANT_META[activeVariant].group : null
    if (currentGroup === group) {
      setActiveVariant(null, false)
      return
    }
    const targetVariant = variants.indexOf(groupSelectedVariant[group]) !== -1
      ? groupSelectedVariant[group]
      : variants[0]
    setActiveVariant(targetVariant, false)
  }

  /** 切换底部编辑工具栏显示状态，并按需持久化到 user_settings.json */
  const setEditToolbarVisible = async (nextVisible, persist) => {
    if (!core) return
    const visible = Boolean(nextVisible)
    if (!visible) {
      commitTextEditor()
      activeVariant = null
      activeTool = null
      selectedAnnotationId = null
      draftAnnotation = null
      if (brushCursor) brushCursor.style.display = 'none'
    }

    editToolbarVisible = visible
    syncEditToggleVisual()
    editToolbar.classList.toggle('hidden', !editToolbarVisible)
    syncSubToolbarContent()
    positionEditToolbars()
    reportChromeLayout(true)
    renderAnnotationsLayer()

    if (persist && api && typeof api.setEditToolbarVisible === 'function') {
      try {
        const res = await Promise.resolve(api.setEditToolbarVisible(visible))
        if (res && res.ok === false) {
          showToast(res.error || copy.saveSettingFailed, true, 2600)
        }
      } catch (err) {
        showToast((err && err.message) || copy.saveSettingFailed, true, 2600)
      }
    }
  }

  const buildDraftAnnotation = (variantId, start, curr, shiftKey) => {
    if (!core) return null
    const meta = VARIANT_META[variantId]
    if (!meta) return null
    const tool = meta.toolId
    const strokeWidth = tool === 'highlighter'
      ? (core.SIZE_PRESETS.highlighter[currentSizeKey] || 22)
      : (core.SIZE_PRESETS.stroke[currentSizeKey] || 4)

    if (tool === 'rect' || tool === 'ellipse') {
      const end = shiftKey ? core.constrainShapeEndpoint(start.x, start.y, curr.x, curr.y) : curr
      const rect = core.normalizeRect(start.x, start.y, end.x, end.y, { x: 0, y: 0, width: baseWidth, height: baseHeight })
      return {
        type: tool,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        color: currentColor,
        strokeWidth,
        filled: currentFilled
      }
    }
    if (tool === 'mosaic') {
      const rect = core.normalizeRect(start.x, start.y, curr.x, curr.y, { x: 0, y: 0, width: baseWidth, height: baseHeight })
      return {
        type: 'mosaic',
        shape: 'rect',
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        mode: currentMosaicMode,
        blockSize: core.SIZE_PRESETS.mosaic[currentSizeKey] || 14
      }
    }
    if (tool === 'arrow') {
      const end = shiftKey ? core.snapLineEndpoint(start.x, start.y, curr.x, curr.y) : curr
      return {
        type: 'arrow',
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        color: currentColor,
        strokeWidth,
        arrowStyle: meta.arrowStyle || 'classic'
      }
    }
    if (tool === 'line') {
      const end = shiftKey ? core.snapLineEndpoint(start.x, start.y, curr.x, curr.y) : curr
      return {
        type: 'line',
        x1: start.x,
        y1: start.y,
        x2: end.x,
        y2: end.y,
        color: currentColor,
        strokeWidth,
        lineStyle: meta.lineStyle || 'solid'
      }
    }
    return null
  }

  // ==================== 静态 UI 初始化 ====================

  const initStaticUI = () => {
    btnCopy.setAttribute('data-tooltip', copy.copyTip)
    btnCopy.setAttribute('aria-label', copy.copyTip)
    btnOcr.setAttribute('data-tooltip', copy.ocrTip)
    btnOcr.setAttribute('aria-label', copy.ocrTip)
    btnSave.setAttribute('data-tooltip', copy.saveTip)
    btnSave.setAttribute('aria-label', copy.saveTip)
    btnReset.setAttribute('data-tooltip', copy.resetTip)
    btnReset.setAttribute('aria-label', copy.resetTip)
    btnClose.setAttribute('data-tooltip', copy.closeTip)
    btnClose.setAttribute('aria-label', copy.closeTip)

    btnUndo.setAttribute('data-tooltip', copy.undoTip)
    btnUndo.setAttribute('aria-label', copy.undoTip)
    btnRedo.setAttribute('data-tooltip', copy.redoTip)
    btnRedo.setAttribute('aria-label', copy.redoTip)
    textEditor.placeholder = copy.textPlaceholder

    subVariantGroup.querySelectorAll('button[data-variant]').forEach(btn => {
      const variantId = btn.getAttribute('data-variant')
      if (variantId && copy.variants[variantId]) {
        btn.setAttribute('data-tooltip', copy.variants[variantId])
        btn.setAttribute('aria-label', copy.variants[variantId])
      }
    })
    Object.keys(TOOL_GROUPS).forEach(syncGroupButtonVisual)

    subFillGroup.querySelectorAll('button[data-fill]').forEach(btn => {
      const kind = btn.getAttribute('data-fill')
      btn.textContent = kind === 'fill' ? copy.fill : copy.stroke
    })
    subMosaicGroup.querySelectorAll('button[data-mosaic]').forEach(btn => {
      const kind = btn.getAttribute('data-mosaic')
      btn.textContent = kind === 'blur' ? copy.mosaicBlur : copy.mosaicPixel
    })
    subMosaicShapeGroup.querySelectorAll('button[data-mosaic-shape]').forEach(btn => {
      const shape = btn.getAttribute('data-mosaic-shape')
      const labelEl = btn.querySelector('span[data-label]')
      if (labelEl) {
        labelEl.textContent = shape === 'brush' ? copy.mosaicBrush : copy.mosaicRect
      }
    })

    // 渲染 8 色预设色板
    subColorGroup.innerHTML = ''
    const colors = core ? core.PRESET_COLORS : ['#EF4444']
    colors.forEach(hex => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'color-btn' + (hex === currentColor ? ' active' : '')
      btn.style.backgroundColor = hex
      btn.setAttribute('data-color', hex)
      btn.setAttribute('aria-label', hex)
      subColorGroup.appendChild(btn)
    })

    contextMenu.querySelectorAll('[data-i18n]').forEach(el => {
      const key = el.getAttribute('data-i18n')
      if (key && typeof copy[key] === 'string') {
        el.textContent = copy[key]
      }
    })
    const copyShortcut = contextMenu.querySelector('[data-shortcut="copy"]')
    const ocrShortcut = contextMenu.querySelector('[data-shortcut="ocr"]')
    const saveShortcut = contextMenu.querySelector('[data-shortcut="save"]')
    const editShortcut = contextMenu.querySelector('[data-shortcut="edit"]')
    if (copyShortcut) copyShortcut.textContent = `${modKey}C`
    if (ocrShortcut) ocrShortcut.textContent = `${modKey}O`
    if (saveShortcut) saveShortcut.textContent = `${modKey}S`
    if (editShortcut) editShortcut.textContent = `${modKey}E`

    updateCompactLayout()
    updateOcrVisibility()
    syncOpacityPills()
    syncEditToggleVisual()
    updateHistoryButtons()
  }

  if (!api || typeof api.onInit !== 'function') {
    initStaticUI()
    showToast(copy.unavailable, true, 0)
    return
  }

  const toUint8Array = rawBytes => {
    if (!rawBytes) return null
    if (rawBytes instanceof Uint8Array) return rawBytes
    if (rawBytes instanceof ArrayBuffer) return new Uint8Array(rawBytes)
    if (ArrayBuffer.isView(rawBytes)) {
      return new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
    }
    return null
  }

  /** 高清解码主进程下发的 PNG 字节流并同步绘制到显示画布与离屏原图画布 */
  const renderPngBytes = async (rawBytes, fallbackWidth, fallbackHeight) => {
    const bytes = toUint8Array(rawBytes)
    if (!bytes || bytes.byteLength === 0) return

    const drawSource = (source, w, h) => {
      pixelWidth = w
      pixelHeight = h
      canvas.width = w
      canvas.height = h
      ctx.clearRect(0, 0, w, h)
      ctx.drawImage(source, 0, 0, w, h)

      offscreenBackdrop.width = w
      offscreenBackdrop.height = h
      if (offscreenBackdropCtx) {
        offscreenBackdropCtx.clearRect(0, 0, w, h)
        offscreenBackdropCtx.drawImage(source, 0, 0, w, h)
      }
      imageDecoded = true
    }

    const blob = new Blob([bytes], { type: 'image/png' })
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob)
      try {
        const w = bitmap.width || fallbackWidth || 1
        const h = bitmap.height || fallbackHeight || 1
        drawSource(bitmap, w, h)
      } finally {
        bitmap.close()
      }
      return
    }

    revokeActiveObjectUrl()
    const url = URL.createObjectURL(blob)
    activeObjectUrl = url
    await new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => {
        const w = img.naturalWidth || fallbackWidth || 1
        const h = img.naturalHeight || fallbackHeight || 1
        drawSource(img, w, h)
        revokeActiveObjectUrl()
        resolve()
      }
      img.onerror = () => {
        revokeActiveObjectUrl()
        reject(new Error(copy.decodeFailed))
      }
      img.src = url
    })
  }

  /** 有标注时合成物理全分辨率 PNG 供复制/另存/OCR；无标注返回 undefined 走零拷贝 */
  const exportAnnotatedPngIfNeeded = async () => {
    commitTextEditor()
    if (!core || !store || !store.hasAnnotations() || !imageDecoded) {
      return undefined
    }
    const { scaleX, scaleY } = getPixelToLogicalScale()
    return await core.exportCompositePng(
      offscreenBackdrop,
      store.getItems(),
      { x: 0, y: 0, width: baseWidth, height: baseHeight },
      { x: 0, y: 0 },
      scaleX,
      scaleY
    )
  }

  // ==================== 缩放与透明度控制 ====================

  const applyScale = async nextScale => {
    const clamped = round2(clamp(nextScale, MIN_SCALE, MAX_SCALE))
    currentScale = clamped
    showStatusPill(`${Math.round(clamped * 100)}%`)
    if (typeof api.setScale === 'function') {
      try {
        await Promise.resolve(api.setScale(clamped))
      } catch (err) {
        console.warn('[PinnedImageWindow] 缩放贴图失败:', err)
      }
    }
  }

  const applyOpacity = async (nextOpacity, showBadge) => {
    const clamped = round2(clamp(nextOpacity, MIN_OPACITY, MAX_OPACITY))
    currentOpacity = clamped
    syncOpacityPills()
    if (showBadge !== false) {
      showStatusPill(copy.opacityPill(Math.round(clamped * 100)))
    }
    if (typeof api.setOpacity === 'function') {
      try {
        await Promise.resolve(api.setOpacity(clamped))
      } catch (err) {
        console.warn('[PinnedImageWindow] 调整贴图透明度失败:', err)
      }
    }
  }

  const handleReset = async () => {
    currentScale = 1.0
    currentOpacity = 1.0
    syncOpacityPills()
    showStatusPill('100%')
    try {
      if (typeof api.setScale === 'function') {
        await Promise.resolve(api.setScale(1.0))
      }
      if (typeof api.setOpacity === 'function') {
        await Promise.resolve(api.setOpacity(1.0))
      }
    } catch (err) {
      console.warn('[PinnedImageWindow] 重置贴图状态失败:', err)
    }
  }

  // ==================== 业务动作（复制 / 另存 / OCR / 关闭） ====================

  const handleCopy = async () => {
    if (actionBusy || closing || typeof api.copy !== 'function') return
    actionBusy = true
    try {
      const composed = await exportAnnotatedPngIfNeeded()
      const res = await Promise.resolve(composed ? api.copy(composed) : api.copy())
      if (res && res.ok === false) {
        showToast(res.error || copy.copyFailed, true, 2600)
      } else {
        showToast(copy.copied, false, 1600)
      }
    } catch (err) {
      showToast((err && err.message) || copy.copyFailed, true, 2600)
    } finally {
      actionBusy = false
    }
  }

  const handleSaveAs = async () => {
    if (actionBusy || closing || typeof api.saveAs !== 'function') return
    actionBusy = true
    try {
      const composed = await exportAnnotatedPngIfNeeded()
      const res = await Promise.resolve(composed ? api.saveAs(composed) : api.saveAs())
      if (!res || res.canceled) return
      if (res.ok === false) {
        showToast(res.error || copy.saveFailed, true, 2800)
      } else {
        showToast(copy.saved, false, 1800)
      }
    } catch (err) {
      showToast((err && err.message) || copy.saveFailed, true, 2800)
    } finally {
      actionBusy = false
    }
  }

  const handleOcr = async () => {
    if (!ocrAvailable || ocrBusy || closing || typeof api.ocr !== 'function') return
    updateOcrBusyState(true)
    showToast(copy.ocrRunning, false, 0)
    try {
      const composed = await exportAnnotatedPngIfNeeded()
      const res = await Promise.resolve(composed ? api.ocr(composed) : api.ocr())
      if (res && res.ok === false) {
        showToast(res.error || copy.ocrFailed, true, 3000)
        return
      }
      const trimmed = res && typeof res.text === 'string' ? res.text.trim() : ''
      if ((res && res.empty) || !trimmed) {
        showToast(copy.ocrEmpty, false, 2200)
        return
      }
      showToast(copy.ocrCopied(trimmed.length), false, 2200)
    } catch (err) {
      showToast((err && err.message) || copy.ocrFailed, true, 3000)
    } finally {
      updateOcrBusyState(false)
    }
  }

  const handleClose = async () => {
    if (closing || typeof api.close !== 'function') return
    closing = true
    try {
      await Promise.resolve(api.close())
    } catch {
      closing = false
    }
  }

  const handleCloseAll = async () => {
    if (closing || typeof api.closeAll !== 'function') return
    closing = true
    try {
      await Promise.resolve(api.closeAll())
    } catch {
      closing = false
    }
  }

  // ==================== 右键上下文菜单 ====================

  const closeContextMenu = () => {
    if (!isMenuOpen()) return
    contextMenu.classList.remove('open')
    document.body.classList.remove('menu-open')
    evaluatePassthrough(cursorClientPoint.x, cursorClientPoint.y)
  }

  const openContextMenu = (clientX, clientY) => {
    commitTextEditor()
    syncOpacityPills()
    syncEditToggleVisual()
    setPassthrough(false)
    const vpW = Math.max(1, window.innerWidth)
    const vpH = Math.max(1, window.innerHeight)
    const compact = vpW < 224 || vpH < 260
    contextMenu.classList.toggle('compact', compact)
    contextMenu.classList.add('open')
    document.body.classList.add('menu-open')

    const rect = contextMenu.getBoundingClientRect()
    const menuW = rect.width || (compact ? 156 : 210)
    const menuH = rect.height || (compact ? 200 : 260)
    const pad = 6

    let left = clientX
    let top = clientY
    if (left + menuW > vpW - pad) {
      left = clientX - menuW
    }
    if (top + menuH > vpH - pad) {
      top = clientY - menuH
    }
    left = clamp(Math.round(left), pad, Math.max(pad, vpW - menuW - pad))
    top = clamp(Math.round(top), pad, Math.max(pad, vpH - menuH - pad))

    contextMenu.style.left = `${left}px`
    contextMenu.style.top = `${top}px`
  }

  const isEventOnUI = target => {
    if (!target || typeof target.closest !== 'function') return false
    return Boolean(
      target.closest('#floating-bar') ||
      target.closest('#edit-toolbar') ||
      target.closest('#edit-sub-toolbar') ||
      target.closest('#context-menu') ||
      target.closest('#text-editor')
    )
  }

  // ==================== 宿主初始化与布局监听 ====================

  unsubInit = api.onInit(async payload => {
    if (!payload) return
    ocrAvailable = Boolean(payload.ocrAvailable)
    if (typeof payload.width === 'number' && payload.width > 0) {
      baseWidth = Math.round(payload.width)
    }
    if (typeof payload.height === 'number' && payload.height > 0) {
      baseHeight = Math.round(payload.height)
    }
    if (typeof payload.opacity === 'number' && Number.isFinite(payload.opacity)) {
      currentOpacity = round2(clamp(payload.opacity, MIN_OPACITY, MAX_OPACITY))
    }
    currentScale = 1.0
    updateOcrVisibility()
    syncOpacityPills()

    if (payload.layout) {
      applyLayoutSnapshot(payload.layout)
    } else {
      applyLayoutSnapshot({
        imageOffset: { x: 0, y: 0 },
        imageSize: { width: baseWidth, height: baseHeight },
        placement: 'bottom',
        chromePadding: { top: 0, right: 0, bottom: 0, left: 0 }
      })
    }

    try {
      await renderPngBytes(payload.pngBytes, payload.pixelWidth || baseWidth, payload.pixelHeight || baseHeight)
      renderAnnotationsLayer()
    } catch (err) {
      showToast((err && err.message) || copy.decodeFailed, true, 3600)
    }

    // 恢复持久化的编辑工具栏显示状态（初始恢复不重复写盘）
    const persistedShow = Boolean(payload.showEditToolbar)
    if (persistedShow && core) {
      void setEditToolbarVisible(true, false)
    } else {
      editToolbarVisible = false
      syncEditToggleVisual()
    }
  })

  if (typeof api.onLayout === 'function') {
    unsubLayout = api.onLayout(layout => {
      applyLayoutSnapshot(layout)
    })
  }

  // ==================== 顶部条、底部编辑栏、二级栏与菜单事件绑定 ====================

  btnCopy.addEventListener('click', event => {
    event.stopPropagation()
    handleCopy()
  })
  btnOcr.addEventListener('click', event => {
    event.stopPropagation()
    handleOcr()
  })
  btnSave.addEventListener('click', event => {
    event.stopPropagation()
    handleSaveAs()
  })
  btnEditToggle.addEventListener('click', event => {
    event.stopPropagation()
    void setEditToolbarVisible(!editToolbarVisible, true)
  })
  btnReset.addEventListener('click', event => {
    event.stopPropagation()
    handleReset()
  })
  btnClose.addEventListener('click', event => {
    event.stopPropagation()
    handleClose()
  })

  editToolGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-tool-group]')
    if (!btn) return
    event.stopPropagation()
    toggleToolGroup(btn.getAttribute('data-tool-group'))
  })

  btnUndo.addEventListener('click', event => {
    event.stopPropagation()
    if (!store) return
    commitTextEditor()
    if (store.undo()) {
      selectedAnnotationId = null
      renderAnnotationsLayer()
    }
  })

  btnRedo.addEventListener('click', event => {
    event.stopPropagation()
    if (!store) return
    commitTextEditor()
    if (store.redo()) {
      selectedAnnotationId = null
      renderAnnotationsLayer()
    }
  })

  subVariantGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-variant]')
    if (!btn) return
    event.stopPropagation()
    setActiveVariant(btn.getAttribute('data-variant'), false)
  })

  subSizeGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-size]')
    if (!btn) return
    event.stopPropagation()
    const size = btn.getAttribute('data-size')
    if (!size) return
    currentSizeKey = size
    subSizeGroup.querySelectorAll('button[data-size]').forEach(item => {
      item.classList.toggle('active', item.getAttribute('data-size') === size)
    })
    if (textEditState && core) {
      const { sx, sy } = getStageDisplayScale()
      const baseFontSize = core.SIZE_PRESETS.font[currentSizeKey] || 20
      textEditor.style.fontSize = `${Math.max(10, Math.round(baseFontSize * ((sx + sy) / 2)))}px`
      resizeTextEditor()
    }
    updateBrushCursor(cursorClientPoint.x, cursorClientPoint.y)
  })

  subColorGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-color]')
    if (!btn) return
    event.stopPropagation()
    const color = btn.getAttribute('data-color')
    if (!color) return
    currentColor = color
    subColorGroup.querySelectorAll('button[data-color]').forEach(item => {
      item.classList.toggle('active', item.getAttribute('data-color') === color)
    })
    if (textEditState) {
      textEditor.style.color = color
    }
  })

  subFillGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-fill]')
    if (!btn) return
    event.stopPropagation()
    currentFilled = btn.getAttribute('data-fill') === 'fill'
    subFillGroup.querySelectorAll('button[data-fill]').forEach(item => {
      item.classList.toggle('active', (item.getAttribute('data-fill') === 'fill') === currentFilled)
    })
  })

  subMosaicGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-mosaic]')
    if (!btn) return
    event.stopPropagation()
    currentMosaicMode = btn.getAttribute('data-mosaic') === 'blur' ? 'blur' : 'mosaic'
    subMosaicGroup.querySelectorAll('button[data-mosaic]').forEach(item => {
      item.classList.toggle('active', item.getAttribute('data-mosaic') === currentMosaicMode)
    })
  })

  subMosaicShapeGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-mosaic-shape]')
    if (!btn) return
    event.stopPropagation()
    currentMosaicShape = btn.getAttribute('data-mosaic-shape') === 'brush' ? 'brush' : 'rect'
    subMosaicShapeGroup.querySelectorAll('button[data-mosaic-shape]').forEach(item => {
      item.classList.toggle('active', item.getAttribute('data-mosaic-shape') === currentMosaicShape)
    })
    updateBrushCursor(cursorClientPoint.x, cursorClientPoint.y)
  })

  contextMenu.addEventListener('click', event => {
    const opacityBtn = event.target.closest('button[data-opacity]')
    if (opacityBtn) {
      const val = parseFloat(opacityBtn.getAttribute('data-opacity') || '1')
      closeContextMenu()
      if (Number.isFinite(val)) {
        applyOpacity(val, true)
      }
      return
    }

    const actionBtn = event.target.closest('button[data-action]')
    if (!actionBtn || actionBtn.disabled) return
    const action = actionBtn.getAttribute('data-action')
    closeContextMenu()

    if (action === 'copy') handleCopy()
    else if (action === 'ocr') handleOcr()
    else if (action === 'save-as') handleSaveAs()
    else if (action === 'toggle-edit-toolbar') void setEditToolbarVisible(!editToolbarVisible, true)
    else if (action === 'reset') handleReset()
    else if (action === 'close') handleClose()
    else if (action === 'close-all') handleCloseAll()
  })

  // 内联文本编辑器事件
  textEditor.addEventListener('input', resizeTextEditor)
  textEditor.addEventListener('compositionstart', () => { imeComposing = true })
  textEditor.addEventListener('compositionend', () => {
    imeComposing = false
    resizeTextEditor()
  })
  textEditor.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancelTextEditor()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !imeComposing) {
      event.preventDefault()
      event.stopPropagation()
      commitTextEditor()
    }
  })

  // ==================== 拖拽移动 / 标注绘制 / 双击关闭 / 滚轮 / 右键 ====================

  imageStage.addEventListener('pointerenter', () => {
    pointerInsideStage = true
    document.body.classList.add('hovered')
  })

  imageStage.addEventListener('pointerleave', () => {
    pointerInsideStage = false
    if (brushCursor) brushCursor.style.display = 'none'
    if (!dragging && dragMode === null) {
      document.body.classList.remove('hovered')
    }
  })

  document.addEventListener('pointerdown', event => {
    if (closing) return
    cursorClientPoint = { x: event.clientX, y: event.clientY }

    if (isEventOnUI(event.target)) {
      return
    }

    // 点击文本编辑器之外时先提交文字
    if (textEditState) {
      commitTextEditor()
      suppressNextDblClick = true
      return
    }

    // 菜单打开时左键点击先收起菜单
    if (isMenuOpen()) {
      closeContextMenu()
      suppressNextDblClick = true
      return
    }

    if (event.button !== 0) return

    // 仅当指针落在贴图本体内时触发交互（透明空白区忽略）
    if (!isPointInElement(imageStage, event.clientX, event.clientY, 0)) {
      return
    }

    const logicalPt = clientToLogicalPoint(event.clientX, event.clientY)

    // 1. 激活了具体标注工具 -> 执行绘制 / 落点 / 擦除
    if (editToolbarVisible && activeTool && core && store) {
      suppressNextDblClick = true

      if (activeTool === 'text') {
        openTextEditor(logicalPt)
        return
      }

      if (activeTool === 'step') {
        const created = store.add({
          type: 'step',
          x: logicalPt.x,
          y: logicalPt.y,
          color: currentColor,
          radius: core.SIZE_PRESETS.step[currentSizeKey] || 15
        })
        if (created) {
          selectedAnnotationId = created.id
        }
        renderAnnotationsLayer()
        return
      }

      if (activeTool === 'eraser') {
        dragMode = 'erasing'
        activePointerId = event.pointerId
        store.eraseAt(logicalPt, 10)
        renderAnnotationsLayer()
        try {
          imageStage.setPointerCapture(activePointerId)
        } catch {
          // 忽略非活动指针捕获异常
        }
        return
      }

      dragMode = 'annotating'
      activePointerId = event.pointerId
      dragStartLogical = logicalPt

      if (activeTool === 'brush' || activeTool === 'highlighter') {
        const strokeWidth = activeTool === 'highlighter'
          ? (core.SIZE_PRESETS.highlighter[currentSizeKey] || 22)
          : (core.SIZE_PRESETS.stroke[currentSizeKey] || 4)
        draftAnnotation = {
          type: activeTool,
          points: [logicalPt],
          color: currentColor,
          strokeWidth,
          opacity: activeTool === 'highlighter' ? 0.35 : 1
        }
      } else if (activeTool === 'mosaic' && currentMosaicShape === 'brush') {
        draftAnnotation = {
          type: 'mosaic',
          shape: 'brush',
          mode: currentMosaicMode,
          points: [logicalPt],
          strokeWidth: core.SIZE_PRESETS.mosaicBrush[currentSizeKey] || 28,
          blockSize: core.SIZE_PRESETS.mosaic[currentSizeKey] || 14
        }
      } else {
        draftAnnotation = buildDraftAnnotation(activeVariant, logicalPt, logicalPt, event.shiftKey)
      }

      renderAnnotationsLayer()
      try {
        imageStage.setPointerCapture(activePointerId)
      } catch {
        // 忽略非活动指针捕获异常
      }
      return
    }

    // 2. 编辑栏开启且未选工具（指针态）-> 若点中已有标注则选中并支持拖拽平移
    if (editToolbarVisible && core && store && store.hasAnnotations()) {
      const hit = core.hitTestAnnotation(store.getItems(), logicalPt, 8)
      if (hit) {
        selectedAnnotationId = hit.id
        movingAnnOrigin = hit
        movingAnnOffset = { dx: 0, dy: 0 }
        dragStartLogical = logicalPt
        dragMode = 'moving-annotation'
        activePointerId = event.pointerId
        suppressNextDblClick = true
        renderAnnotationsLayer()
        try {
          imageStage.setPointerCapture(activePointerId)
        } catch {
          // 忽略非活动指针捕获异常
        }
        return
      }
      if (selectedAnnotationId) {
        selectedAnnotationId = null
        renderAnnotationsLayer()
      }
    }

    // 3. 常规拖拽移动贴图窗口
    suppressNextDblClick = false
    dragging = true
    dragMode = 'window'
    activePointerId = event.pointerId
    lastScreenX = event.screenX
    lastScreenY = event.screenY
    movedDistance = 0
    document.body.classList.add('dragging')
    try {
      document.documentElement.setPointerCapture(activePointerId)
    } catch {
      // 忽略非活动指针捕获异常
    }
  })

  document.addEventListener('pointermove', event => {
    cursorClientPoint = { x: event.clientX, y: event.clientY }
    evaluatePassthrough(event.clientX, event.clientY)
    updateBrushCursor(event.clientX, event.clientY)

    if (dragMode === 'window' && dragging && event.pointerId === activePointerId) {
      const dx = Math.round(event.screenX - lastScreenX)
      const dy = Math.round(event.screenY - lastScreenY)
      if (dx === 0 && dy === 0) return

      lastScreenX += dx
      lastScreenY += dy
      movedDistance += Math.hypot(dx, dy)
      if (movedDistance > 4) {
        suppressNextDblClick = true
      }
      if (typeof api.moveBy === 'function') {
        api.moveBy(dx, dy)
      }
      return
    }

    if (dragMode === 'erasing' && event.pointerId === activePointerId && store) {
      const pt = clientToLogicalPoint(event.clientX, event.clientY)
      if (store.eraseAt(pt, 10)) {
        renderAnnotationsLayer()
      }
      return
    }

    if (dragMode === 'moving-annotation' && event.pointerId === activePointerId && dragStartLogical) {
      const pt = clientToLogicalPoint(event.clientX, event.clientY)
      movingAnnOffset = {
        dx: pt.x - dragStartLogical.x,
        dy: pt.y - dragStartLogical.y
      }
      renderAnnotationsLayer()
      return
    }

    if (dragMode === 'annotating' && event.pointerId === activePointerId && dragStartLogical && draftAnnotation) {
      const pt = clientToLogicalPoint(event.clientX, event.clientY)
      if (
        draftAnnotation.type === 'brush' ||
        draftAnnotation.type === 'highlighter' ||
        (draftAnnotation.type === 'mosaic' && draftAnnotation.shape === 'brush')
      ) {
        const pts = draftAnnotation.points
        const last = pts[pts.length - 1]
        if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
          pts.push(pt)
        }
      } else {
        draftAnnotation = buildDraftAnnotation(activeVariant, dragStartLogical, pt, event.shiftKey)
      }
      renderAnnotationsLayer()
    }
  })

  const endInteraction = event => {
    if (dragMode === null && !dragging) return
    if (activePointerId !== null && event && event.pointerId !== activePointerId) return

    const finishedMode = dragMode
    const hadWindowMove = finishedMode === 'window' && movedDistance > 0

    if (activePointerId !== null) {
      try {
        document.documentElement.releasePointerCapture(activePointerId)
      } catch {
        // 忽略释放指针捕获异常
      }
      try {
        imageStage.releasePointerCapture(activePointerId)
      } catch {
        // 忽略释放指针捕获异常
      }
    }

    if (finishedMode === 'annotating' && draftAnnotation && store) {
      const created = store.add(draftAnnotation)
      if (created) {
        selectedAnnotationId = created.id
      }
      draftAnnotation = null
    } else if (finishedMode === 'moving-annotation' && movingAnnOrigin && store) {
      if (Math.abs(movingAnnOffset.dx) >= 0.5 || Math.abs(movingAnnOffset.dy) >= 0.5) {
        store.moveAnnotation(movingAnnOrigin.id, movingAnnOffset.dx, movingAnnOffset.dy)
      }
      movingAnnOrigin = null
      movingAnnOffset = { dx: 0, dy: 0 }
    }

    dragging = false
    dragMode = null
    activePointerId = null
    dragStartLogical = null
    document.body.classList.remove('dragging')
    renderAnnotationsLayer()

    // 拖拽移动结束后若开启了编辑栏，通知主进程按最新屏幕坐标复算避让方向
    if (hadWindowMove && editToolbarVisible && typeof api.syncLayout === 'function') {
      api.syncLayout()
    }
    evaluatePassthrough(cursorClientPoint.x, cursorClientPoint.y)
  }

  document.addEventListener('pointerup', endInteraction)
  document.addEventListener('pointercancel', endInteraction)

  // 双击空白区关闭贴图（绘制工具激活时禁用，防止误触关闭）
  document.addEventListener('dblclick', event => {
    if (closing || isEventOnUI(event.target) || isMenuOpen() || activeTool || textEditState) return
    if (!isPointInElement(imageStage, event.clientX, event.clientY, 0)) return
    if (suppressNextDblClick || movedDistance > 4) {
      suppressNextDblClick = false
      return
    }
    event.preventDefault()
    handleClose()
  })

  // 右键菜单（仅贴图区及顶部条触发，避免透明空白区误弹）
  document.addEventListener('contextmenu', event => {
    event.preventDefault()
    if (closing) return
    if (!isPointInElement(imageStage, event.clientX, event.clientY, 4) && !isPointInElement(editToolbar, event.clientX, event.clientY, 4)) {
      return
    }
    openContextMenu(event.clientX, event.clientY)
  })

  // 滚轮缩放与 Ctrl/⌘+滚轮 调透明度（文本输入态不拦截）
  document.addEventListener('wheel', event => {
    if (textEditState) return
    if (!isPointInElement(imageStage, event.clientX, event.clientY, 2)) return
    event.preventDefault()
    if (closing) return
    if (isMenuOpen()) closeContextMenu()

    const delta = event.deltaY !== 0 ? event.deltaY : event.deltaX
    if (!delta) return
    const dir = delta < 0 ? 1 : -1

    if (event.ctrlKey || event.metaKey) {
      applyOpacity(currentOpacity + dir * OPACITY_STEP, true)
    } else {
      applyScale(currentScale + dir * SCALE_STEP)
    }
  }, { passive: false })

  // ==================== 快捷键盘闭环 ====================

  document.addEventListener('keydown', event => {
    if (closing) return

    // 文本输入态下仅由 textarea 自身消费键盘事件
    if (textEditState) return

    const ctrlOrMeta = event.ctrlKey || event.metaKey
    const keyLower = String(event.key || '').toLowerCase()

    if (event.key === 'Escape') {
      event.preventDefault()
      if (isMenuOpen()) {
        closeContextMenu()
      } else if (activeTool) {
        setActiveVariant(null, false)
      } else if (selectedAnnotationId) {
        selectedAnnotationId = null
        renderAnnotationsLayer()
      } else {
        handleClose()
      }
      return
    }

    if (ctrlOrMeta && keyLower === 'e') {
      if (core) {
        event.preventDefault()
        closeContextMenu()
        void setEditToolbarVisible(!editToolbarVisible, true)
      }
      return
    }

    if (ctrlOrMeta && keyLower === 'z') {
      if (store) {
        event.preventDefault()
        closeContextMenu()
        const changed = event.shiftKey ? store.redo() : store.undo()
        if (changed) {
          selectedAnnotationId = null
          renderAnnotationsLayer()
        }
      }
      return
    }

    if (ctrlOrMeta && keyLower === 'y' && !isMac) {
      if (store) {
        event.preventDefault()
        closeContextMenu()
        if (store.redo()) {
          selectedAnnotationId = null
          renderAnnotationsLayer()
        }
      }
      return
    }

    if (ctrlOrMeta && keyLower === 'c') {
      event.preventDefault()
      closeContextMenu()
      handleCopy()
      return
    }

    if (ctrlOrMeta && keyLower === 's') {
      event.preventDefault()
      closeContextMenu()
      handleSaveAs()
      return
    }

    if (ctrlOrMeta && keyLower === 'o') {
      if (ocrAvailable) {
        event.preventDefault()
        closeContextMenu()
        handleOcr()
      }
      return
    }

    if ((event.key === 'Delete' || event.key === 'Backspace') && selectedAnnotationId && store) {
      event.preventDefault()
      store.deleteAnnotation(selectedAnnotationId)
      selectedAnnotationId = null
      renderAnnotationsLayer()
      return
    }

    // 编辑栏展开时的单键工具切换（与截屏浮层快捷键保持一致）
    if (editToolbarVisible && core && !ctrlOrMeta && !event.altKey) {
      if (keyLower === 'r') {
        event.preventDefault()
        setActiveVariant('rect', true)
        return
      }
      if (keyLower === 'o') {
        event.preventDefault()
        setActiveVariant('ellipse', true)
        return
      }
      if (keyLower === 'a') {
        event.preventDefault()
        const nextArrow = activeTool === 'arrow'
          ? (activeVariant === 'arrow' ? 'tapered-arrow' : 'arrow')
          : lastArrowVariant
        setActiveVariant(nextArrow, false)
        return
      }
      if (keyLower === 'l') {
        event.preventDefault()
        const nextLine = activeTool === 'line'
          ? (activeVariant === 'line' ? 'dashed-line' : 'line')
          : lastLineVariant
        setActiveVariant(nextLine, false)
        return
      }
      if (keyLower === 'p') {
        event.preventDefault()
        setActiveVariant('brush', true)
        return
      }
      if (keyLower === 'h') {
        event.preventDefault()
        setActiveVariant('highlighter', true)
        return
      }
      if (keyLower === 'm') {
        event.preventDefault()
        setActiveVariant('mosaic', true)
        return
      }
      if (keyLower === 't') {
        event.preventDefault()
        setActiveVariant('text', true)
        return
      }
      if (keyLower === 'n') {
        event.preventDefault()
        setActiveVariant('step', true)
        return
      }
      if (keyLower === 'e') {
        event.preventDefault()
        setActiveVariant('eraser', true)
        return
      }
    }

    if ((event.key === '0' || event.key === '1') && !event.altKey && !ctrlOrMeta) {
      event.preventDefault()
      closeContextMenu()
      handleReset()
      return
    }

    if (event.key === '+' || event.key === '=' || event.code === 'NumpadAdd') {
      event.preventDefault()
      closeContextMenu()
      applyScale(currentScale + SCALE_STEP)
      return
    }

    if (event.key === '-' || event.key === '_' || event.code === 'NumpadSubtract') {
      event.preventDefault()
      closeContextMenu()
      applyScale(currentScale - SCALE_STEP)
    }
  })

  window.addEventListener('resize', () => {
    updateCompactLayout()
    positionEditToolbars()
    renderAnnotationsLayer()
    closeContextMenu()
  })

  window.addEventListener('blur', () => {
    commitTextEditor()
    closeContextMenu()
    pointerInsideStage = false
    if (brushCursor) brushCursor.style.display = 'none'
    document.body.classList.remove('hovered')
  })

  const cleanupResources = () => {
    revokeActiveObjectUrl()
    if (statusPillTimer) {
      clearTimeout(statusPillTimer)
      statusPillTimer = null
    }
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    if (typeof unsubInit === 'function') {
      unsubInit()
      unsubInit = null
    }
    if (typeof unsubLayout === 'function') {
      unsubLayout()
      unsubLayout = null
    }
    offscreenBackdrop.width = 0
    offscreenBackdrop.height = 0
  }

  window.addEventListener('pagehide', cleanupResources)
  window.addEventListener('beforeunload', cleanupResources)

  // 初始化界面并通知主进程就绪
  initStaticUI()
  if (typeof api.ready === 'function') {
    api.ready()
  }
})()
