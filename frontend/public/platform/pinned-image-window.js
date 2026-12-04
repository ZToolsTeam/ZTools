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

  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '')
  const modKey = isMac ? '⌘' : 'Ctrl+'

  const MESSAGES = {
    'zh-CN': {
      title: '贴图',
      unavailable: '贴图窗口桥接不可用',
      copyTip: `复制图片 (${modKey}C)`,
      ocrTip: `识别文字 (${modKey}O)`,
      saveTip: `另存为 (${modKey}S)`,
      resetTip: '重置 100% (1 / 0)',
      closeTip: '关闭贴图 (Esc / 双击)',
      menuCopy: '复制图片',
      menuOcr: '识别文字 (OCR)',
      menuSave: '另存为',
      menuReset: '重置大小与透明度',
      menuOpacity: '透明度',
      menuClose: '关闭当前贴图',
      menuCloseHint: 'Esc / 双击',
      menuCloseAll: '关闭全部贴图',
      opacityPill: pct => `透明度 ${pct}%`,
      copied: '已复制到剪贴板',
      copyFailed: '复制失败',
      saved: '已保存图片',
      saveFailed: '保存失败',
      ocrRunning: '正在识别文字...',
      ocrCopied: count => `已识别并复制 ${count} 字`,
      ocrEmpty: '未识别到文字',
      ocrFailed: '文字识别失败',
      decodeFailed: '贴图解码失败'
    },
    'en-US': {
      title: 'Pinned Image',
      unavailable: 'Pinned image bridge is unavailable',
      copyTip: `Copy Image (${modKey}C)`,
      ocrTip: `Extract Text (${modKey}O)`,
      saveTip: `Save As (${modKey}S)`,
      resetTip: 'Reset 100% (1 / 0)',
      closeTip: 'Close Pin (Esc / Double-click)',
      menuCopy: 'Copy Image',
      menuOcr: 'Extract Text (OCR)',
      menuSave: 'Save As',
      menuReset: 'Reset Size & Opacity',
      menuOpacity: 'Opacity',
      menuClose: 'Close This Pin',
      menuCloseHint: 'Esc / Dbl-click',
      menuCloseAll: 'Close All Pins',
      opacityPill: pct => `Opacity ${pct}%`,
      copied: 'Copied to clipboard',
      copyFailed: 'Failed to copy image',
      saved: 'Image saved',
      saveFailed: 'Failed to save image',
      ocrRunning: 'Extracting text...',
      ocrCopied: count => `Copied ${count} chars`,
      ocrEmpty: 'No text detected',
      ocrFailed: 'Text extraction failed',
      decodeFailed: 'Failed to decode pinned image'
    }
  }

  const locale = resolveLocale()
  const copy = MESSAGES[locale] || MESSAGES['en-US']
  if (document.documentElement) document.documentElement.lang = locale
  document.title = copy.title

  // DOM 索引
  const canvas = document.getElementById('canvas')
  const ctx = canvas.getContext('2d')
  const statusPill = document.getElementById('status-pill')
  const floatingBar = document.getElementById('floating-bar')
  const btnCopy = document.getElementById('btn-copy')
  const btnOcr = document.getElementById('btn-ocr')
  const btnSave = document.getElementById('btn-save')
  const btnReset = document.getElementById('btn-reset')
  const btnClose = document.getElementById('btn-close')
  const contextMenu = document.getElementById('context-menu')
  const menuOcr = document.getElementById('menu-ocr')
  const toastEl = document.getElementById('toast')

  const api = window.__ztoolsPinnedImage

  // 状态管理
  const MIN_SCALE = 0.2
  const MAX_SCALE = 4.0
  const SCALE_STEP = 0.1
  const MIN_OPACITY = 0.25
  const MAX_OPACITY = 1.0
  const OPACITY_STEP = 0.1

  let currentScale = 1.0
  let currentOpacity = 1.0
  let ocrAvailable = false
  let ocrBusy = false
  let actionBusy = false
  let closing = false
  let activeObjectUrl = null

  // 拖拽状态
  let dragging = false
  let activePointerId = null
  let lastScreenX = 0
  let lastScreenY = 0
  let movedDistance = 0
  let suppressNextDblClick = false

  // 定时器句柄
  let statusPillTimer = null
  let toastTimer = null

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
  const round2 = value => Math.round(value * 100) / 100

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
      try { URL.revokeObjectURL(activeObjectUrl) } catch { /* 忽略清理异常 */ }
      activeObjectUrl = null
    }
  }

  const updateCompactLayout = () => {
    const w = window.innerWidth || 0
    const h = window.innerHeight || 0
    floatingBar.classList.toggle('compact', w < 190 || h < 90)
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

    contextMenu.querySelectorAll('[data-i18n]').forEach(el => {
      const key = el.getAttribute('data-i18n')
      if (key && typeof copy[key] === 'string') {
        el.textContent = copy[key]
      }
    })
    const copyShortcut = contextMenu.querySelector('[data-shortcut="copy"]')
    const ocrShortcut = contextMenu.querySelector('[data-shortcut="ocr"]')
    const saveShortcut = contextMenu.querySelector('[data-shortcut="save"]')
    if (copyShortcut) copyShortcut.textContent = `${modKey}C`
    if (ocrShortcut) ocrShortcut.textContent = `${modKey}O`
    if (saveShortcut) saveShortcut.textContent = `${modKey}S`

    updateCompactLayout()
    updateOcrVisibility()
    syncOpacityPills()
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

  /** 高清解码主进程下发的 PNG 字节流并绘制到画布 */
  const renderPngBytes = async (rawBytes, fallbackWidth, fallbackHeight) => {
    const bytes = toUint8Array(rawBytes)
    if (!bytes || bytes.byteLength === 0) return

    const blob = new Blob([bytes], { type: 'image/png' })
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob)
      try {
        const w = bitmap.width || fallbackWidth || 1
        const h = bitmap.height || fallbackHeight || 1
        canvas.width = w
        canvas.height = h
        ctx.clearRect(0, 0, w, h)
        ctx.drawImage(bitmap, 0, 0, w, h)
      } finally {
        bitmap.close()
      }
      return
    }

    // 回退路径：ObjectURL + Image，并在绘制完成或卸载时释放
    revokeActiveObjectUrl()
    const url = URL.createObjectURL(blob)
    activeObjectUrl = url
    await new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => {
        const w = img.naturalWidth || fallbackWidth || 1
        const h = img.naturalHeight || fallbackHeight || 1
        canvas.width = w
        canvas.height = h
        ctx.clearRect(0, 0, w, h)
        ctx.drawImage(img, 0, 0, w, h)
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

  // ==================== 缩放与透明度控制 ====================

  const applyScale = async nextScale => {
    const clamped = round2(clamp(nextScale, MIN_SCALE, MAX_SCALE))
    currentScale = clamped
    showStatusPill(`${Math.round(clamped * 100)}%`)
    if (typeof api.setScale === 'function') {
      try {
        await Promise.resolve(api.setScale(clamped))
      } catch {
        // 缩放失败不阻断交互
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
      } catch {
        // 透明度调整失败不阻断交互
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
    } catch {
      // 忽略单次重置异常
    }
  }

  // ==================== 业务动作（复制 / 另存 / OCR / 关闭） ====================

  const handleCopy = async () => {
    if (actionBusy || closing || typeof api.copy !== 'function') return
    actionBusy = true
    try {
      const res = await Promise.resolve(api.copy())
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
      const res = await Promise.resolve(api.saveAs())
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
      const res = await Promise.resolve(api.ocr())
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

  const isMenuOpen = () => contextMenu.classList.contains('open')

  const closeContextMenu = () => {
    if (!isMenuOpen()) return
    contextMenu.classList.remove('open')
    document.body.classList.remove('menu-open')
  }

  const openContextMenu = (clientX, clientY) => {
    syncOpacityPills()
    const vpW = Math.max(1, window.innerWidth)
    const vpH = Math.max(1, window.innerHeight)
    const compact = vpW < 216 || vpH < 245
    contextMenu.classList.toggle('compact', compact)
    contextMenu.classList.add('open')
    document.body.classList.add('menu-open')

    const rect = contextMenu.getBoundingClientRect()
    const menuW = rect.width || (compact ? 150 : 200)
    const menuH = rect.height || (compact ? 180 : 230)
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
    return Boolean(target.closest('#floating-bar') || target.closest('#context-menu'))
  }

  // ==================== 宿主初始化监听 ====================

  api.onInit(async payload => {
    if (!payload) return
    ocrAvailable = Boolean(payload.ocrAvailable)
    if (typeof payload.opacity === 'number' && Number.isFinite(payload.opacity)) {
      currentOpacity = round2(clamp(payload.opacity, MIN_OPACITY, MAX_OPACITY))
    }
    currentScale = 1.0
    updateOcrVisibility()
    syncOpacityPills()
    updateCompactLayout()

    try {
      await renderPngBytes(payload.pngBytes, payload.pixelWidth || payload.width, payload.pixelHeight || payload.height)
    } catch (err) {
      showToast((err && err.message) || copy.decodeFailed, true, 3600)
    }
  })

  // ==================== 悬浮条与菜单事件绑定 ====================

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
  btnReset.addEventListener('click', event => {
    event.stopPropagation()
    handleReset()
  })
  btnClose.addEventListener('click', event => {
    event.stopPropagation()
    handleClose()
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
    else if (action === 'reset') handleReset()
    else if (action === 'close') handleClose()
    else if (action === 'close-all') handleCloseAll()
  })

  // ==================== 拖拽移动 / 双击关闭 / 滚轮 / 右键 ====================

  document.addEventListener('pointerenter', () => {
    document.body.classList.add('hovered')
  })

  document.addEventListener('pointerleave', () => {
    if (!dragging) {
      document.body.classList.remove('hovered')
    }
  })

  document.addEventListener('pointerdown', event => {
    if (closing) return

    if (isEventOnUI(event.target)) {
      return
    }

    // 菜单打开时左键点击画布区域先收起菜单，避免误拖或误触关闭
    if (isMenuOpen()) {
      closeContextMenu()
      suppressNextDblClick = true
      return
    }

    if (event.button !== 0) return

    suppressNextDblClick = false
    dragging = true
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
    if (!dragging || event.pointerId !== activePointerId) return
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
  })

  const endDrag = event => {
    if (!dragging) return
    if (activePointerId !== null && event && event.pointerId !== activePointerId) return
    if (activePointerId !== null) {
      try {
        document.documentElement.releasePointerCapture(activePointerId)
      } catch {
        // 忽略释放指针捕获异常
      }
    }
    dragging = false
    activePointerId = null
    document.body.classList.remove('dragging')
  }

  document.addEventListener('pointerup', endDrag)
  document.addEventListener('pointercancel', endDrag)

  // 双击空白区关闭贴图（对齐 Snipaste 经典肌肉记忆）
  document.addEventListener('dblclick', event => {
    if (closing || isEventOnUI(event.target) || isMenuOpen()) return
    if (suppressNextDblClick || movedDistance > 4) {
      suppressNextDblClick = false
      return
    }
    event.preventDefault()
    handleClose()
  })

  // 右键菜单
  document.addEventListener('contextmenu', event => {
    event.preventDefault()
    if (closing) return
    openContextMenu(event.clientX, event.clientY)
  })

  // 滚轮缩放与 Ctrl/⌘+滚轮 调透明度
  document.addEventListener('wheel', event => {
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

    const ctrlOrMeta = event.ctrlKey || event.metaKey
    const keyLower = String(event.key || '').toLowerCase()

    if (event.key === 'Escape') {
      event.preventDefault()
      if (isMenuOpen()) {
        closeContextMenu()
      } else {
        handleClose()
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

    if ((event.key === '0' || event.key === '1') && !event.altKey) {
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
    closeContextMenu()
  })

  window.addEventListener('blur', () => {
    closeContextMenu()
    document.body.classList.remove('hovered')
  })

  window.addEventListener('pagehide', revokeActiveObjectUrl)
  window.addEventListener('beforeunload', revokeActiveObjectUrl)

  // 初始化界面并通知主进程就绪
  initStaticUI()
  if (typeof api.ready === 'function') {
    api.ready()
  }
})()
