(() => {
  'use strict'

  const core = window.__ZToolsCaptureCore
  if (!core) {
    return
  }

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
      title: '屏幕截图',
      hintIdle: '拖动选择区域 · Esc / 右键取消',
      hintSelectOnly: '拖动框选区域 · Enter 确认 · Esc / 右键取消',
      unavailable: '屏幕截图通道不可用',
      submitting: '正在处理截图...',
      submitError: '提交截图失败，请重试或按 Esc 取消',
      confirmCopy: '复制',
      confirmDone: '完成',
      confirmCopyTip: '完成并复制到剪贴板 (Enter)',
      confirmDoneTip: '完成截图 (Enter)',
      miniConfirm: '确认 · Enter',
      cancel: '取消',
      cancelTip: '取消 (Esc)',
      saveTip: `另存为 (${modKey}S)`,
      pinTip: `贴图到屏幕 (${modKey}P)`,
      ocrTip: `识别文字并复制 (${modKey}O)`,
      reselectTip: '重新选择区域',
      undoTip: `撤销 (${modKey}Z)`,
      redoTip: `重做 (${redoKey})`,
      stroke: '描边',
      fill: '填充',
      mosaicPixel: '马赛克',
      mosaicBlur: '模糊',
      mosaicRect: '框选',
      mosaicBrush: '涂抹',
      textPlaceholder: '输入文字...',
      recordTitle: '屏幕录制',
      recordHintSelecting: '拖动选择录制区域 · Esc / 右键取消',
      recordWindowBadge: '窗口录制',
      recordSysAudioOn: '系统声音：开',
      recordSysAudioOff: '系统声音：关',
      recordMicOn: '麦克风：开',
      recordMicOff: '麦克风：关',
      recordStart: '开始录制',
      recordStarting: '启动中…',
      recordStartTip: '开始录制 (Enter)',
      recordPause: '暂停',
      recordResume: '继续',
      recordPauseTip: isMac ? '暂停 / 继续 (⌘⌥P)' : '暂停 / 继续 (Ctrl+Alt+P)',
      recordFinish: '完成',
      recordFinishTip: isMac ? '完成并保存 (⌘⌥S)' : '完成并保存 (Ctrl+Alt+S)',
      recordCancel: '取消',
      recordCancelConfirm: '再点一次放弃',
      recordCancelTip: '取消 (Esc)',
      recordSaving: '正在保存…',
      recordDragTip: '拖动移动控制条',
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
      }
    },
    'en-US': {
      title: 'Screen Capture',
      hintIdle: 'Drag to select area · Esc / Right-click to cancel',
      hintSelectOnly: 'Drag to select area · Enter to confirm · Esc / Right-click to cancel',
      unavailable: 'Screen capture bridge is unavailable',
      submitting: 'Processing capture...',
      submitError: 'Failed to submit capture. Retry or press Esc to cancel.',
      confirmCopy: 'Copy',
      confirmDone: 'Done',
      confirmCopyTip: 'Finish and copy to clipboard (Enter)',
      confirmDoneTip: 'Finish capture (Enter)',
      miniConfirm: 'Confirm · Enter',
      cancel: 'Cancel',
      cancelTip: 'Cancel (Esc)',
      saveTip: `Save As (${modKey}S)`,
      pinTip: `Pin to Screen (${modKey}P)`,
      ocrTip: `Extract Text (OCR) (${modKey}O)`,
      reselectTip: 'Reselect area',
      undoTip: `Undo (${modKey}Z)`,
      redoTip: `Redo (${redoKey})`,
      stroke: 'Stroke',
      fill: 'Fill',
      mosaicPixel: 'Mosaic',
      mosaicBlur: 'Blur',
      mosaicRect: 'Box',
      mosaicBrush: 'Brush',
      textPlaceholder: 'Type text...',
      recordTitle: 'Screen Recording',
      recordHintSelecting: 'Drag to select recording area · Esc / Right-click to cancel',
      recordWindowBadge: 'Window',
      recordSysAudioOn: 'System Audio: On',
      recordSysAudioOff: 'System Audio: Off',
      recordMicOn: 'Microphone: On',
      recordMicOff: 'Microphone: Off',
      recordStart: 'Start',
      recordStarting: 'Starting…',
      recordStartTip: 'Start Recording (Enter)',
      recordPause: 'Pause',
      recordResume: 'Resume',
      recordPauseTip: isMac ? 'Pause / Resume (⌘⌥P)' : 'Pause / Resume (Ctrl+Alt+P)',
      recordFinish: 'Finish',
      recordFinishTip: isMac ? 'Finish & Save (⌘⌥S)' : 'Finish & Save (Ctrl+Alt+S)',
      recordCancel: 'Cancel',
      recordCancelConfirm: 'Click again to discard',
      recordCancelTip: 'Cancel (Esc)',
      recordSaving: 'Saving…',
      recordDragTip: 'Drag to move toolbar',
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
      }
    }
  }

  const locale = resolveLocale()
  const copy = MESSAGES[locale] || MESSAGES['en-US']
  if (document.documentElement) document.documentElement.lang = locale
  document.title = copy.title

  // DOM 元素索引
  const backdrop = document.getElementById('backdrop')
  const stage = document.getElementById('stage')
  const brushCursor = document.getElementById('brush-cursor')
  const sizeBadge = document.getElementById('size-badge')
  const loupe = document.getElementById('loupe')
  const loupeGrid = document.getElementById('loupe-grid')
  const loupeCoord = document.getElementById('loupe-coord')
  const loupeSize = document.getElementById('loupe-size')
  const textEditor = document.getElementById('text-editor')
  const toolbar = document.getElementById('toolbar')
  const toolGroup = document.getElementById('tool-group')
  const divTools = document.getElementById('div-tools')
  const historyGroup = document.getElementById('history-group')
  const divHistory = document.getElementById('div-history')
  const btnUndo = document.getElementById('btn-undo')
  const btnRedo = document.getElementById('btn-redo')
  const btnReselect = document.getElementById('btn-reselect')
  const btnSave = document.getElementById('btn-save')
  const btnPin = document.getElementById('btn-pin')
  const btnOcr = document.getElementById('btn-ocr')
  const btnCancel = document.getElementById('btn-cancel')
  const btnConfirm = document.getElementById('btn-confirm')
  const btnConfirmLabel = document.getElementById('btn-confirm-label')
  const subToolbar = document.getElementById('sub-toolbar')
  const subVariantGroup = document.getElementById('sub-variant-group')
  const subDivVariant = document.getElementById('sub-div-variant')
  const subMosaicGroup = document.getElementById('sub-mosaic-group')
  const subDivMosaicShape = document.getElementById('sub-div-mosaic-shape')
  const subMosaicShapeGroup = document.getElementById('sub-mosaic-shape-group')
  const subDivSize = document.getElementById('sub-div-size')
  const subColorGroup = document.getElementById('sub-color-group')
  const subDivColor = document.getElementById('sub-div-color')
  const subDivMode = document.getElementById('sub-div-mode')
  const subFillGroup = document.getElementById('sub-fill-group')
  const miniToolbar = document.getElementById('mini-toolbar')
  const miniSize = document.getElementById('mini-size')
  const miniCancel = document.getElementById('mini-cancel')
  const miniConfirm = document.getElementById('mini-confirm')
  const hintEl = document.getElementById('hint')
  const statusToast = document.getElementById('status-toast')

  // ==================== 屏幕录制遮罩与独立控制浮窗模式 ====================
  const recordApi = window.__ztoolsScreenRecordOverlay
  if (
    recordApi &&
    typeof recordApi.onInit === 'function' &&
    typeof recordApi.recordAction === 'function'
  ) {
    const recordToolbar = document.getElementById('record-toolbar')
    const recDragHandle = document.getElementById('rec-drag-handle')
    const recMeta = document.getElementById('rec-meta')
    const recDivMeta = document.getElementById('rec-div-meta')
    const recAudioGroup = document.getElementById('rec-audio-group')
    const recDivAudio = document.getElementById('rec-div-audio')
    const recBtnSysAudio = document.getElementById('rec-btn-sys-audio')
    const recBtnMic = document.getElementById('rec-btn-mic')
    const recDot = document.getElementById('rec-dot')
    const recTimer = document.getElementById('rec-timer')
    const recBtnStart = document.getElementById('rec-btn-start')
    const recBtnStartLabel = document.getElementById('rec-btn-start-label')
    const recBtnPause = document.getElementById('rec-btn-pause')
    const recIconPause = document.getElementById('rec-icon-pause')
    const recIconResume = document.getElementById('rec-icon-resume')
    const recBtnPauseLabel = document.getElementById('rec-btn-pause-label')
    const recBtnFinish = document.getElementById('rec-btn-finish')
    const recBtnFinishLabel = document.getElementById('rec-btn-finish-label')
    const recBtnCancel = document.getElementById('rec-btn-cancel')
    const recBtnCancelLabel = document.getElementById('rec-btn-cancel-label')

    const bgCtx = backdrop.getContext('2d')
    const stageCtx = stage.getContext('2d')
    const loupeCtx = loupeGrid.getContext('2d')

    let activeCopy = copy
    let recReady = false
    let recordMode = 'region' // 'region' | 'fullscreen' | 'window'
    let recordVariant = 'overlay' // 'overlay' | 'toolbar-only'
    let recordPhase = 'selecting' // 'selecting' | 'armed' | 'countdown' | 'recording' | 'paused' | 'finalizing'
    let displayId = ''
    let displayBounds = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
    let windowBounds = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
    let scaleFactor = window.devicePixelRatio || 1
    let pixelWidth = 0
    let pixelHeight = 0
    let backdropLoaded = false

    let selection = null
    let includeSystemAudio = true
    let includeMicrophone = false
    let countdownValue = 0
    let currentDurationSec = 0
    let durationBaseSec = 0
    let durationBaseAt = 0
    let durationTimer = null
    let confirmDiscardActive = false
    let confirmDiscardTimer = null
    let startPending = false

    let dragMode = null // null | 'selecting' | 'moving' | 'resizing'
    let activePointerId = null
    let dragStart = null
    let dragOriginRect = null
    let resizeHandle = null
    let isPointerDragging = false
    let lastPassthrough = null
    let cursorPoint = { x: -1, y: -1 }
    let pointerInside = false
    let toolbarDragState = null

    const getViewportBounds = () => ({
      x: 0,
      y: 0,
      width: Math.max(1, window.innerWidth || displayBounds.width),
      height: Math.max(1, window.innerHeight || displayBounds.height)
    })

    const getWindowOffset = () => ({
      x: windowBounds.x - displayBounds.x,
      y: windowBounds.y - displayBounds.y
    })

    const getPixelScale = () => ({
      scaleX: pixelWidth > 0 ? pixelWidth / Math.max(1, displayBounds.width) : scaleFactor,
      scaleY: pixelHeight > 0 ? pixelHeight / Math.max(1, displayBounds.height) : scaleFactor
    })

    const hasValidSelection = () => Boolean(selection && selection.width >= 2 && selection.height >= 2)

    const formatDuration = seconds => {
      const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
      const mins = String(Math.floor(safe / 60)).padStart(2, '0')
      const secs = String(safe % 60).padStart(2, '0')
      return `${mins}:${secs}`
    }

    const applyRecordLocale = nextLocale => {
      const normalized = String(nextLocale || '').trim().split(/[.@]/)[0].replace(/_/g, '-').toLowerCase()
      const resolved = normalized === 'zh' || normalized.startsWith('zh-') ? 'zh-CN' : 'en-US'
      activeCopy = MESSAGES[resolved] || MESSAGES['en-US']
      if (document.documentElement) document.documentElement.lang = resolved
      document.title = activeCopy.recordTitle
      if (recDragHandle) recDragHandle.setAttribute('title', activeCopy.recordDragTip)
      if (recBtnStart) recBtnStart.setAttribute('title', activeCopy.recordStartTip)
      if (recBtnStartLabel) {
        recBtnStartLabel.textContent = startPending && recordPhase === 'armed'
          ? activeCopy.recordStarting
          : activeCopy.recordStart
      }
      if (recBtnPause) recBtnPause.setAttribute('title', activeCopy.recordPauseTip)
      if (recBtnFinish) recBtnFinish.setAttribute('title', activeCopy.recordFinishTip)
      if (recBtnFinishLabel) recBtnFinishLabel.textContent = activeCopy.recordFinish
      if (recBtnCancel) recBtnCancel.setAttribute('title', activeCopy.recordCancelTip)
      if (hintEl) hintEl.textContent = activeCopy.recordHintSelecting
    }

    const releaseBackdropMemory = () => {
      backdropLoaded = false
      document.documentElement.classList.remove('has-backdrop')
      document.body.classList.remove('has-backdrop')
      backdrop.width = 0
      backdrop.height = 0
      backdrop.style.display = 'none'
      loupe.style.display = 'none'
    }

    const syncBackdropGeometry = () => {
      if (!backdropLoaded) return
      const offset = getWindowOffset()
      backdrop.style.left = `${-offset.x}px`
      backdrop.style.top = `${-offset.y}px`
      backdrop.style.width = `${displayBounds.width}px`
      backdrop.style.height = `${displayBounds.height}px`
    }

    const syncStageGeometry = () => {
      const dpr = Math.max(1, window.devicePixelRatio || scaleFactor || 1)
      const w = Math.max(1, window.innerWidth)
      const h = Math.max(1, window.innerHeight)
      if (stage.width !== Math.round(w * dpr) || stage.height !== Math.round(h * dpr)) {
        stage.width = Math.round(w * dpr)
        stage.height = Math.round(h * dpr)
      }
      stageCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    const setRecordPassthrough = ignoreMouse => {
      if (recordVariant !== 'overlay' || recordPhase !== 'armed') return
      if (lastPassthrough === ignoreMouse) return
      lastPassthrough = ignoreMouse
      if (typeof recordApi.setPassthrough === 'function') {
        recordApi.setPassthrough(ignoreMouse)
      }
    }

    const isPointInToolbarBuffer = (pt, padding) => {
      if (!recordToolbar || recordToolbar.style.display === 'none') return false
      const rect = recordToolbar.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      return (
        pt.x >= rect.left - padding &&
        pt.x <= rect.right + padding &&
        pt.y >= rect.top - padding &&
        pt.y <= rect.bottom + padding
      )
    }

    /** 待命态全屏遮罩穿透判定：选区严格内部穿透，边框/8把手(+12px)/工具栏(+12px)/选区外保持可交互 */
    const evaluateArmedPassthrough = pt => {
      if (recordVariant !== 'overlay' || recordPhase !== 'armed' || recordMode === 'window') return
      if (isPointerDragging || dragMode) {
        setRecordPassthrough(false)
        return
      }
      if (!pt || !hasValidSelection()) {
        setRecordPassthrough(false)
        return
      }
      if (isPointInToolbarBuffer(pt, 12)) {
        setRecordPassthrough(false)
        return
      }
      const hit = core.hitTestSelection(selection, pt, 12)
      if (core.HIT_HANDLES.indexOf(hit) !== -1) {
        setRecordPassthrough(false)
        return
      }
      const edgePad = 8
      const strictlyInside =
        pt.x > selection.x + edgePad &&
        pt.x < selection.x + selection.width - edgePad &&
        pt.y > selection.y + edgePad &&
        pt.y < selection.y + selection.height - edgePad
      setRecordPassthrough(strictlyInside)
    }

    const resetConfirmDiscard = () => {
      if (confirmDiscardTimer) {
        clearTimeout(confirmDiscardTimer)
        confirmDiscardTimer = null
      }
      confirmDiscardActive = false
      if (recBtnCancel) recBtnCancel.classList.remove('confirm-discard')
      if (recBtnCancelLabel) recBtnCancelLabel.textContent = activeCopy.recordCancel
    }

    const stopDurationTimer = () => {
      if (durationTimer) {
        clearInterval(durationTimer)
        durationTimer = null
      }
    }

    const updateTimerText = () => {
      if (!recTimer) return
      if (recordPhase === 'finalizing') {
        recTimer.textContent = activeCopy.recordSaving
        return
      }
      if (recordPhase === 'countdown') {
        recTimer.textContent = countdownValue > 0 ? `${countdownValue}s` : '00:00'
        return
      }
      if (recordPhase === 'recording') {
        const elapsed = durationBaseSec + Math.max(0, Math.floor((Date.now() - durationBaseAt) / 1000))
        currentDurationSec = elapsed
        recTimer.textContent = formatDuration(elapsed)
        return
      }
      if (recordPhase === 'paused') {
        recTimer.textContent = formatDuration(currentDurationSec)
        return
      }
      recTimer.textContent = '00:00'
    }

    const syncDurationTimer = () => {
      stopDurationTimer()
      updateTimerText()
      if (recordPhase === 'recording') {
        durationTimer = setInterval(updateTimerText, 250)
      }
    }

    const updateAudioButtons = () => {
      if (recBtnSysAudio) {
        recBtnSysAudio.classList.toggle('active', includeSystemAudio)
        recBtnSysAudio.classList.toggle('audio-off', !includeSystemAudio)
        const tip = includeSystemAudio ? activeCopy.recordSysAudioOn : activeCopy.recordSysAudioOff
        recBtnSysAudio.setAttribute('title', tip)
        recBtnSysAudio.setAttribute('aria-label', tip)
        recBtnSysAudio.setAttribute('aria-pressed', String(includeSystemAudio))
      }
      if (recBtnMic) {
        recBtnMic.classList.toggle('active', includeMicrophone)
        recBtnMic.classList.toggle('audio-off', !includeMicrophone)
        const tip = includeMicrophone ? activeCopy.recordMicOn : activeCopy.recordMicOff
        recBtnMic.setAttribute('title', tip)
        recBtnMic.setAttribute('aria-label', tip)
        recBtnMic.setAttribute('aria-pressed', String(includeMicrophone))
      }
    }

    const getRecordToolbarAnchor = () => {
      if (!recordToolbar || recordToolbar.style.display === 'none') return undefined
      const rect = recordToolbar.getBoundingClientRect()
      if (rect.width < 1 || rect.height < 1) return undefined
      return {
        x: Math.round(windowBounds.x + rect.left),
        y: Math.round(windowBounds.y + rect.top),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height))
      }
    }

    const buildRegionActionPayload = action => {
      if (!hasValidSelection()) return null
      const localRect = core.toDisplayDipRect(selection, windowBounds, displayBounds)
      if (localRect.width < 1 || localRect.height < 1) return null
      const globalRect = {
        x: Math.round(displayBounds.x) + localRect.x,
        y: Math.round(displayBounds.y) + localRect.y,
        width: localRect.width,
        height: localRect.height
      }
      const anchor = getRecordToolbarAnchor()
      return {
        action,
        displayId,
        scaleFactor,
        localRect,
        globalRect,
        ...(anchor ? { toolbarAnchor: anchor } : {})
      }
    }

    const renderRecordToolbar = () => {
      if (!recordToolbar) return
      const isToolbarOnly = recordVariant === 'toolbar-only'
      // 窗口录制模式由独立小浮窗承载控制条，全屏边框窗只负责绘制状态边框与倒计时
      const shouldShow = isToolbarOnly || (recordMode !== 'window' && recordPhase === 'armed' && hasValidSelection())
      if (!shouldShow) {
        recordToolbar.style.display = 'none'
        return
      }

      const isArmed = recordPhase === 'armed'
      const isStarting = isArmed && startPending
      const isRecording = recordPhase === 'recording'
      const isPaused = recordPhase === 'paused'
      const isFinalizing = recordPhase === 'finalizing'
      const isCountdown = recordPhase === 'countdown'

      if (recDragHandle) recDragHandle.classList.toggle('hidden', !isToolbarOnly)

      // 尺寸或窗口角标：待命态显示，进入录制/暂停/保存中自动隐藏保持紧凑
      const showMeta = isArmed
      if (recMeta) {
        recMeta.classList.toggle('hidden', !showMeta)
        if (showMeta) {
          if (recordMode === 'window') {
            recMeta.textContent = activeCopy.recordWindowBadge
          } else if (hasValidSelection()) {
            const { scaleX, scaleY } = getPixelScale()
            const pw = Math.max(1, Math.round(selection.width * scaleX))
            const ph = Math.max(1, Math.round(selection.height * scaleY))
            recMeta.textContent = `${pw} × ${ph}`
          } else {
            recMeta.textContent = `${Math.round(displayBounds.width * scaleFactor)} × ${Math.round(displayBounds.height * scaleFactor)}`
          }
        }
      }
      if (recDivMeta) recDivMeta.classList.toggle('hidden', !showMeta)

      // 音频切换仅在待命态可见
      if (recAudioGroup) recAudioGroup.classList.toggle('hidden', !isArmed)
      if (recDivAudio) recDivAudio.classList.toggle('hidden', !isArmed)
      updateAudioButtons()

      // 状态圆点样式
      if (recDot) {
        recDot.className = `rec-dot ${recordPhase}`
      }
      updateTimerText()

      // 按钮显隐与禁用态
      if (recBtnStart) {
        recBtnStart.classList.toggle('hidden', !isArmed)
        recBtnStart.disabled = isFinalizing || isStarting
        if (recBtnStartLabel) {
          recBtnStartLabel.textContent = isStarting ? activeCopy.recordStarting : activeCopy.recordStart
        }
      }
      if (recBtnPause) {
        recBtnPause.classList.toggle('hidden', !(isRecording || isPaused))
        recBtnPause.disabled = isFinalizing
        if (recIconPause) recIconPause.classList.toggle('hidden', isPaused)
        if (recIconResume) recIconResume.classList.toggle('hidden', !isPaused)
        if (recBtnPauseLabel) {
          recBtnPauseLabel.textContent = isPaused ? activeCopy.recordResume : activeCopy.recordPause
        }
      }
      if (recBtnFinish) {
        recBtnFinish.classList.toggle('hidden', !(isRecording || isPaused))
        recBtnFinish.disabled = isFinalizing
      }
      if (recBtnCancel) {
        recBtnCancel.classList.toggle('hidden', isFinalizing)
        recBtnCancel.disabled = isFinalizing
        if (!confirmDiscardActive && recBtnCancelLabel) {
          recBtnCancelLabel.textContent = activeCopy.recordCancel
        }
      }
      if (recBtnSysAudio) recBtnSysAudio.disabled = isFinalizing || isStarting
      if (recBtnMic) recBtnMic.disabled = isFinalizing || isStarting

      // 倒计时态小浮窗仅保留倒计时与取消按钮
      if (isCountdown) {
        if (recBtnStart) recBtnStart.classList.add('hidden')
        if (recBtnPause) recBtnPause.classList.add('hidden')
        if (recBtnFinish) recBtnFinish.classList.add('hidden')
      }

      recordToolbar.style.display = 'inline-flex'

      if (!isToolbarOnly && hasValidSelection()) {
        const vp = getViewportBounds()
        const tbRect = recordToolbar.getBoundingClientRect()
        const tbW = Math.max(240, tbRect.width || 380)
        const tbH = Math.max(40, tbRect.height || 42)
        const isFullSelection =
          selection.width >= vp.width - 4 &&
          selection.height >= vp.height - 4
        if (isFullSelection) {
          const left = Math.round(core.clamp((vp.width - tbW) / 2, 12, Math.max(12, vp.width - tbW - 12)))
          const top = Math.round(core.clamp(vp.height - tbH - 28, 12, Math.max(12, vp.height - tbH - 12)))
          recordToolbar.style.left = `${left}px`
          recordToolbar.style.top = `${top}px`
        } else {
          const pos = core.computeToolbarPosition(selection, { width: tbW, height: tbH }, null, vp, 10)
          recordToolbar.style.left = `${pos.left}px`
          recordToolbar.style.top = `${pos.top}px`
        }
      }
    }

    const renderRecordLoupe = (localX, localY) => {
      // 仅 region 模式 selecting 态且冻屏未释放时渲染放大镜；进入 armed 后彻底禁用
      const shouldShow =
        recordVariant === 'overlay' &&
        recordPhase === 'selecting' &&
        backdropLoaded &&
        recReady &&
        pointerInside &&
        (dragMode === 'selecting' || !hasValidSelection())

      if (!shouldShow) {
        loupe.style.display = 'none'
        return
      }

      const vp = getViewportBounds()
      const cx = core.clamp(Math.round(localX), 0, Math.max(0, vp.width - 1))
      const cy = core.clamp(Math.round(localY), 0, Math.max(0, vp.height - 1))
      const offset = getWindowOffset()
      const { scaleX, scaleY } = getPixelScale()
      const screenDipX = offset.x + cx
      const screenDipY = offset.y + cy
      const centerPx = core.clamp(Math.floor(screenDipX * scaleX), 0, Math.max(0, pixelWidth - 1))
      const centerPy = core.clamp(Math.floor(screenDipY * scaleY), 0, Math.max(0, pixelHeight - 1))

      const cols = 15
      const rows = 15
      const half = 7
      const cellW = loupeGrid.width / cols
      const cellH = loupeGrid.height / rows

      loupeCtx.fillStyle = '#0f172a'
      loupeCtx.fillRect(0, 0, loupeGrid.width, loupeGrid.height)

      const srcX0 = centerPx - half
      const srcY0 = centerPy - half
      const clampedSrcX = Math.max(0, srcX0)
      const clampedSrcY = Math.max(0, srcY0)
      const clampedSrcRight = Math.min(pixelWidth, srcX0 + cols)
      const clampedSrcBottom = Math.min(pixelHeight, srcY0 + rows)
      if (clampedSrcRight > clampedSrcX && clampedSrcBottom > clampedSrcY) {
        loupeCtx.imageSmoothingEnabled = false
        loupeCtx.drawImage(
          backdrop,
          clampedSrcX,
          clampedSrcY,
          clampedSrcRight - clampedSrcX,
          clampedSrcBottom - clampedSrcY,
          (clampedSrcX - srcX0) * cellW,
          (clampedSrcY - srcY0) * cellH,
          (clampedSrcRight - clampedSrcX) * cellW,
          (clampedSrcBottom - clampedSrcY) * cellH
        )
      }

      loupeCtx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
      loupeCtx.lineWidth = 1
      for (let c = 1; c < cols; c++) {
        const x = Math.round(c * cellW) + 0.5
        loupeCtx.beginPath()
        loupeCtx.moveTo(x, 0)
        loupeCtx.lineTo(x, loupeGrid.height)
        loupeCtx.stroke()
      }
      for (let r = 1; r < rows; r++) {
        const y = Math.round(r * cellH) + 0.5
        loupeCtx.beginPath()
        loupeCtx.moveTo(0, y)
        loupeCtx.lineTo(loupeGrid.width, y)
        loupeCtx.stroke()
      }

      const targetX = half * cellW
      const targetY = half * cellH
      loupeCtx.strokeStyle = 'rgba(59, 130, 246, 0.85)'
      loupeCtx.beginPath()
      loupeCtx.moveTo(targetX + cellW / 2, 0)
      loupeCtx.lineTo(targetX + cellW / 2, loupeGrid.height)
      loupeCtx.moveTo(0, targetY + cellH / 2)
      loupeCtx.lineTo(loupeGrid.width, targetY + cellH / 2)
      loupeCtx.stroke()

      loupeCtx.strokeStyle = '#000000'
      loupeCtx.lineWidth = 2.5
      loupeCtx.strokeRect(targetX, targetY, cellW, cellH)
      loupeCtx.strokeStyle = '#ffffff'
      loupeCtx.lineWidth = 1.25
      loupeCtx.strokeRect(targetX, targetY, cellW, cellH)

      loupeCoord.textContent = `POS ${displayBounds.x + screenDipX}, ${displayBounds.y + screenDipY}`
      if (selection && selection.width > 0 && selection.height > 0) {
        loupeSize.textContent = `${Math.max(1, Math.round(selection.width * scaleX))} × ${Math.max(1, Math.round(selection.height * scaleY))} px`
      } else {
        loupeSize.textContent = `${pixelWidth} × ${pixelHeight} px`
      }

      const cardW = 168
      const cardH = 178
      const gap = 18
      let left = cx + gap
      let top = cy + gap
      if (left + cardW > vp.width - 8) left = cx - cardW - gap
      if (top + cardH > vp.height - 8) top = cy - cardH - gap
      left = core.clamp(left, 8, Math.max(8, vp.width - cardW - 8))
      top = core.clamp(top, 8, Math.max(8, vp.height - cardH - 8))

      loupe.style.display = 'block'
      loupe.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`
    }

    const updateRecordSizeBadge = () => {
      if (recordVariant !== 'overlay' || recordPhase !== 'selecting' || !hasValidSelection()) {
        sizeBadge.style.display = 'none'
        return
      }
      const { scaleX, scaleY } = getPixelScale()
      const pw = Math.max(1, Math.round(selection.width * scaleX))
      const ph = Math.max(1, Math.round(selection.height * scaleY))
      sizeBadge.textContent = `${pw} × ${ph} px`
      sizeBadge.style.display = 'inline-flex'

      const badgeRect = sizeBadge.getBoundingClientRect()
      const bw = Math.max(84, badgeRect.width || 96)
      const bh = Math.max(24, badgeRect.height || 24)
      const vp = getViewportBounds()

      let left = selection.x
      let top = selection.y - bh - 6
      if (top < 8) {
        left = selection.x + 8
        top = selection.y + 8
      }
      left = core.clamp(Math.round(left), 8, Math.max(8, vp.width - bw - 8))
      top = core.clamp(Math.round(top), 8, Math.max(8, vp.height - bh - 8))
      sizeBadge.style.left = `${left}px`
      sizeBadge.style.top = `${top}px`
    }

    const renderRecordStage = () => {
      if (recordVariant === 'toolbar-only') {
        renderRecordToolbar()
        return
      }
      syncStageGeometry()
      const vp = getViewportBounds()
      stageCtx.clearRect(0, 0, vp.width, vp.height)

      // 1. 选区框选态：沿用暗化冻屏挖空视觉
      if (recordPhase === 'selecting') {
        stageCtx.save()
        stageCtx.fillStyle = 'rgba(0, 0, 0, 0.45)'
        stageCtx.beginPath()
        stageCtx.rect(0, 0, vp.width, vp.height)
        if (selection && selection.width > 0 && selection.height > 0) {
          stageCtx.rect(selection.x, selection.y, selection.width, selection.height)
          stageCtx.fill('evenodd')
        } else {
          stageCtx.fill()
        }
        stageCtx.restore()

        if (selection && selection.width > 0 && selection.height > 0) {
          stageCtx.save()
          stageCtx.strokeStyle = '#3B82F6'
          stageCtx.lineWidth = 1.5
          stageCtx.strokeRect(
            selection.x + 0.5,
            selection.y + 0.5,
            Math.max(0, selection.width - 1),
            Math.max(0, selection.height - 1)
          )
          stageCtx.restore()
        }
        if (hintEl) hintEl.style.display = selection ? 'none' : 'block'
        updateRecordSizeBadge()
        renderRecordToolbar()
        return
      }

      if (hintEl) hintEl.style.display = 'none'
      sizeBadge.style.display = 'none'

      // 2. 保存中：隐藏边框，等待会话关闭
      if (recordPhase === 'finalizing') {
        renderRecordToolbar()
        return
      }

      // 3. armed / countdown / recording / paused：在选区外侧外扩 2px 绘制状态边框（紧贴视口边自动内缩防裁切）
      if (hasValidSelection()) {
        const pad = 2
        const lineWidth = 2
        const halfStroke = lineWidth / 2
        const left = selection.x - pad < halfStroke ? halfStroke : selection.x - pad
        const top = selection.y - pad < halfStroke ? halfStroke : selection.y - pad
        const right = selection.x + selection.width + pad > vp.width - halfStroke
          ? vp.width - halfStroke
          : selection.x + selection.width + pad
        const bottom = selection.y + selection.height + pad > vp.height - halfStroke
          ? vp.height - halfStroke
          : selection.y + selection.height + pad

        let strokeColor = '#3B82F6'
        if (recordPhase === 'recording') strokeColor = '#EF4444'
        else if (recordPhase === 'paused') strokeColor = '#F59E0B'

        stageCtx.save()
        stageCtx.strokeStyle = strokeColor
        stageCtx.lineWidth = lineWidth
        stageCtx.strokeRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top))

        // 待命态绘制 8 个缩放控制把手（窗口录制模式仅展示窗口外框，不可拖拽裁剪）
        if (recordPhase === 'armed' && recordMode !== 'window') {
          const handles = core.getSelectionHandles(selection)
          for (let i = 0; i < core.HIT_HANDLES.length; i++) {
            const pt = handles[core.HIT_HANDLES[i]]
            const hx = core.clamp(pt.x, 5, Math.max(5, vp.width - 5))
            const hy = core.clamp(pt.y, 5, Math.max(5, vp.height - 5))
            stageCtx.beginPath()
            stageCtx.arc(hx, hy, 4.4, 0, Math.PI * 2)
            stageCtx.fillStyle = '#FFFFFF'
            stageCtx.fill()
            stageCtx.lineWidth = 1.6
            stageCtx.strokeStyle = '#3B82F6'
            stageCtx.stroke()
          }
        }

        // 倒计时态在选区中央绘制醒目倒计时数字
        if (recordPhase === 'countdown' && countdownValue > 0) {
          const cx = selection.x + selection.width / 2
          const cy = selection.y + selection.height / 2
          const radius = Math.min(54, Math.max(32, Math.min(selection.width, selection.height) * 0.22))
          stageCtx.beginPath()
          stageCtx.arc(cx, cy, radius, 0, Math.PI * 2)
          stageCtx.fillStyle = 'rgba(15, 23, 42, 0.82)'
          stageCtx.fill()
          stageCtx.lineWidth = 3
          stageCtx.strokeStyle = '#3B82F6'
          stageCtx.stroke()

          stageCtx.fillStyle = '#FFFFFF'
          stageCtx.font = `700 ${Math.round(radius * 1.1)}px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`
          stageCtx.textAlign = 'center'
          stageCtx.textBaseline = 'middle'
          stageCtx.fillText(String(countdownValue), cx, cy + 2)
        }
        stageCtx.restore()
      }

      renderRecordToolbar()
    }

    const updateRecordCursor = pt => {
      if (recordVariant === 'toolbar-only') {
        document.body.style.cursor = 'default'
        return
      }
      if (recordPhase === 'selecting') {
        document.body.style.cursor = 'crosshair'
        return
      }
      if (recordPhase !== 'armed' || recordMode === 'window') {
        document.body.style.cursor = 'default'
        return
      }
      if (!pt || !hasValidSelection()) {
        document.body.style.cursor = 'default'
        return
      }
      if (isPointInToolbarBuffer(pt, 0)) {
        document.body.style.cursor = 'default'
        return
      }
      const hit = core.hitTestSelection(selection, pt, 12)
      if (hit === 'nw' || hit === 'se') {
        document.body.style.cursor = 'nwse-resize'
        return
      }
      if (hit === 'ne' || hit === 'sw') {
        document.body.style.cursor = 'nesw-resize'
        return
      }
      if (hit === 'n' || hit === 's') {
        document.body.style.cursor = 'ns-resize'
        return
      }
      if (hit === 'e' || hit === 'w') {
        document.body.style.cursor = 'ew-resize'
        return
      }
      document.body.style.cursor = 'default'
    }

    const applyRecordStateUpdate = payload => {
      if (!payload || typeof payload !== 'object') return
      const nextPhase = typeof payload.state === 'string' ? payload.state : recordPhase
      const prevPhase = recordPhase
      recordPhase = nextPhase

      if (typeof payload.displayId === 'string') {
        displayId = payload.displayId
      }
      if (payload.bounds && typeof payload.bounds === 'object') {
        displayBounds = payload.bounds
      }
      if (payload.windowBounds && typeof payload.windowBounds === 'object') {
        windowBounds = payload.windowBounds
      }
      if (typeof payload.scaleFactor === 'number' && payload.scaleFactor > 0) {
        scaleFactor = payload.scaleFactor
      }
      if (payload.selection && typeof payload.selection === 'object' && recordVariant === 'overlay') {
        const offset = getWindowOffset()
        selection = {
          x: Math.round(payload.selection.x - offset.x),
          y: Math.round(payload.selection.y - offset.y),
          width: Math.round(payload.selection.width),
          height: Math.round(payload.selection.height)
        }
      }
      if (typeof payload.includeSystemAudio === 'boolean') {
        includeSystemAudio = payload.includeSystemAudio
      }
      if (typeof payload.includeMicrophone === 'boolean') {
        includeMicrophone = payload.includeMicrophone
      }
      if (typeof payload.countdown === 'number' && Number.isFinite(payload.countdown)) {
        countdownValue = Math.max(0, Math.round(payload.countdown))
      } else if (nextPhase !== 'countdown') {
        countdownValue = 0
      }
      if (typeof payload.durationSec === 'number' && Number.isFinite(payload.durationSec)) {
        currentDurationSec = Math.max(0, Math.floor(payload.durationSec))
        durationBaseSec = currentDurationSec
        durationBaseAt = Date.now()
      } else if (nextPhase === 'recording' && prevPhase !== 'recording') {
        durationBaseSec = currentDurationSec
        durationBaseAt = Date.now()
      }

      if (nextPhase !== 'recording' && nextPhase !== 'paused') {
        resetConfirmDiscard()
      }
      if (nextPhase === 'armed' && prevPhase === 'selecting') {
        // 进入待命态立即撤掉冻屏底图并释放显存
        releaseBackdropMemory()
      }
      if (nextPhase !== 'armed' || !payload.selection) {
        startPending = false
      }
      if (nextPhase !== 'armed') {
        lastPassthrough = null
        dragMode = null
        isPointerDragging = false
      }

      syncDurationTimer()
      renderRecordStage()
      if (recordVariant === 'overlay' && recordPhase === 'armed' && pointerInside) {
        evaluateArmedPassthrough(cursorPoint)
      }
    }

    // 绑定宿主 init / state / clearSelection
    recordApi.onInit(async payload => {
      if (!payload) return
      if (payload.locale) applyRecordLocale(payload.locale)
      if (payload.recordMode) recordMode = payload.recordMode
      if (payload.variant) recordVariant = payload.variant
      if (payload.initialPhase) recordPhase = payload.initialPhase
      if (typeof payload.displayId === 'string') displayId = payload.displayId
      if (payload.bounds) displayBounds = payload.bounds
      windowBounds = payload.windowBounds || displayBounds
      if (typeof payload.scaleFactor === 'number' && payload.scaleFactor > 0) {
        scaleFactor = payload.scaleFactor
      }
      if (typeof payload.includeSystemAudio === 'boolean') {
        includeSystemAudio = payload.includeSystemAudio
      }
      if (typeof payload.includeMicrophone === 'boolean') {
        includeMicrophone = payload.includeMicrophone
      }

      const isToolbarOnly = recordVariant === 'toolbar-only'
      document.body.classList.toggle('record-toolbar-only', isToolbarOnly)

      if (isToolbarOnly) {
        releaseBackdropMemory()
        recReady = true
        syncDurationTimer()
        renderRecordToolbar()
        return
      }

      if (payload.initialSelection && typeof payload.initialSelection === 'object') {
        const offset = getWindowOffset()
        selection = {
          x: Math.round(payload.initialSelection.x - offset.x),
          y: Math.round(payload.initialSelection.y - offset.y),
          width: Math.round(payload.initialSelection.width),
          height: Math.round(payload.initialSelection.height)
        }
      }

      syncStageGeometry()

      const rawBytes = payload.pngBytes
      if (
        recordPhase === 'selecting' &&
        rawBytes &&
        (rawBytes instanceof Uint8Array || ArrayBuffer.isView(rawBytes) || rawBytes instanceof ArrayBuffer)
      ) {
        const bytes = rawBytes instanceof Uint8Array
          ? rawBytes
          : rawBytes instanceof ArrayBuffer
            ? new Uint8Array(rawBytes)
            : new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
        try {
          const blob = new Blob([bytes], { type: 'image/png' })
          const bitmap = await createImageBitmap(blob)
          try {
            pixelWidth = bitmap.width || payload.pixelWidth || Math.round(displayBounds.width * scaleFactor)
            pixelHeight = bitmap.height || payload.pixelHeight || Math.round(displayBounds.height * scaleFactor)
            backdrop.width = pixelWidth
            backdrop.height = pixelHeight
            backdrop.style.display = 'block'
            bgCtx.clearRect(0, 0, pixelWidth, pixelHeight)
            bgCtx.drawImage(bitmap, 0, 0, pixelWidth, pixelHeight)
            backdropLoaded = true
            document.documentElement.classList.add('has-backdrop')
            document.body.classList.add('has-backdrop')
          } finally {
            bitmap.close()
          }
        } catch (err) {
          console.warn('[ScreenRecordOverlay] 解码冻屏快照失败:', err)
        }
      } else {
        pixelWidth = payload.pixelWidth || Math.round(displayBounds.width * scaleFactor)
        pixelHeight = payload.pixelHeight || Math.round(displayBounds.height * scaleFactor)
        releaseBackdropMemory()
      }

      recReady = true
      syncBackdropGeometry()
      syncDurationTimer()
      renderRecordStage()

      const initCursor = payload.initialCursor
      if (
        initCursor &&
        typeof initCursor.x === 'number' &&
        typeof initCursor.y === 'number' &&
        initCursor.x >= 0 &&
        initCursor.x < window.innerWidth &&
        initCursor.y >= 0 &&
        initCursor.y < window.innerHeight
      ) {
        pointerInside = true
        cursorPoint = { x: initCursor.x, y: initCursor.y }
        if (recordPhase === 'selecting') {
          renderRecordLoupe(initCursor.x, initCursor.y)
        } else if (recordPhase === 'armed') {
          evaluateArmedPassthrough(cursorPoint)
        }
      }
    })

    if (typeof recordApi.onState === 'function') {
      recordApi.onState(applyRecordStateUpdate)
    }

    if (typeof recordApi.onClearSelection === 'function') {
      recordApi.onClearSelection(() => {
        if (recordPhase !== 'selecting') return
        selection = null
        dragMode = null
        activePointerId = null
        dragStart = null
        renderRecordStage()
        renderRecordLoupe(cursorPoint.x, cursorPoint.y)
      })
    }

    // 工具栏按钮点击绑定
    if (recBtnSysAudio) {
      recBtnSysAudio.addEventListener('click', () => {
        if (recordPhase !== 'armed') return
        includeSystemAudio = !includeSystemAudio
        updateAudioButtons()
        recordApi.recordAction({
          action: 'audio',
          systemAudio: includeSystemAudio,
          microphone: includeMicrophone
        })
      })
    }

    if (recBtnMic) {
      recBtnMic.addEventListener('click', () => {
        if (recordPhase !== 'armed') return
        includeMicrophone = !includeMicrophone
        updateAudioButtons()
        recordApi.recordAction({
          action: 'audio',
          systemAudio: includeSystemAudio,
          microphone: includeMicrophone
        })
      })
    }

    const triggerStartRecording = () => {
      if (recordPhase !== 'armed' || startPending) return
      startPending = true
      renderRecordToolbar()
      const anchor = getRecordToolbarAnchor()
      recordApi.recordAction({
        action: 'start',
        ...(anchor ? { toolbarAnchor: anchor } : {})
      })
    }

    if (recBtnStart) {
      recBtnStart.addEventListener('click', triggerStartRecording)
    }

    if (recBtnPause) {
      recBtnPause.addEventListener('click', () => {
        if (recordPhase !== 'recording' && recordPhase !== 'paused') return
        recordApi.recordAction({ action: 'pause-toggle' })
      })
    }

    if (recBtnFinish) {
      recBtnFinish.addEventListener('click', () => {
        if (recordPhase !== 'recording' && recordPhase !== 'paused') return
        resetConfirmDiscard()
        recordApi.recordAction({ action: 'finish' })
      })
    }

    if (recBtnCancel) {
      recBtnCancel.addEventListener('click', () => {
        if (recordPhase === 'finalizing') return
        if ((recordPhase === 'recording' || recordPhase === 'paused') && currentDurationSec > 3) {
          if (!confirmDiscardActive) {
            confirmDiscardActive = true
            recBtnCancel.classList.add('confirm-discard')
            if (recBtnCancelLabel) recBtnCancelLabel.textContent = activeCopy.recordCancelConfirm
            confirmDiscardTimer = setTimeout(resetConfirmDiscard, 3000)
            return
          }
          resetConfirmDiscard()
        }
        recordApi.recordAction({ action: 'cancel' })
      })
    }

    // 独立控制条小浮窗拖拽移动（支持拖拽把手或空白处拖动，按 screenX/screenY 增量发 moveWindow）
    if (recordToolbar) {
      recordToolbar.addEventListener('pointerdown', event => {
        if (recordVariant !== 'toolbar-only' || event.button !== 0) return
        if (event.target && typeof event.target.closest === 'function' && event.target.closest('button')) {
          return
        }
        event.preventDefault()
        toolbarDragState = {
          pointerId: event.pointerId,
          lastScreenX: event.screenX,
          lastScreenY: event.screenY
        }
        recordToolbar.classList.add('dragging')
        try { recordToolbar.setPointerCapture(event.pointerId) } catch { /* 忽略非活动指针捕获异常 */ }
      })

      recordToolbar.addEventListener('pointermove', event => {
        if (!toolbarDragState || event.pointerId !== toolbarDragState.pointerId) return
        const dx = event.screenX - toolbarDragState.lastScreenX
        const dy = event.screenY - toolbarDragState.lastScreenY
        if (dx !== 0 || dy !== 0) {
          toolbarDragState.lastScreenX = event.screenX
          toolbarDragState.lastScreenY = event.screenY
          if (typeof recordApi.moveWindow === 'function') {
            recordApi.moveWindow(dx, dy)
          }
        }
      })

      const finishToolbarDrag = event => {
        if (!toolbarDragState || (event && event.pointerId !== toolbarDragState.pointerId)) return
        try { recordToolbar.releasePointerCapture(toolbarDragState.pointerId) } catch { /* 忽略释放捕获异常 */ }
        toolbarDragState = null
        recordToolbar.classList.remove('dragging')
      }
      recordToolbar.addEventListener('pointerup', finishToolbarDrag)
      recordToolbar.addEventListener('pointercancel', finishToolbarDrag)
    }

    // 全屏遮罩指针交互（仅 overlay 变体，selecting 框选 + armed 调整选区与穿透）
    const clampPointToViewport = event => {
      const vp = getViewportBounds()
      return {
        x: core.clamp(event.clientX, 0, vp.width),
        y: core.clamp(event.clientY, 0, vp.height)
      }
    }

    document.addEventListener('mousemove', event => {
      if (recordVariant !== 'overlay' || recordPhase !== 'armed') return
      const pt = clampPointToViewport(event)
      cursorPoint = pt
      pointerInside = true
      evaluateArmedPassthrough(pt)
    })

    document.addEventListener('pointerdown', event => {
      if (recordVariant !== 'overlay') return
      if (event.target && typeof event.target.closest === 'function' && event.target.closest('#record-toolbar')) {
        return
      }

      if (event.button === 2) {
        event.preventDefault()
        if (recordPhase === 'selecting' || recordPhase === 'armed') {
          recordApi.recordAction({ action: 'cancel' })
        }
        return
      }
      if (event.button !== 0) return

      const pt = clampPointToViewport(event)
      cursorPoint = pt
      pointerInside = true

      if (recordPhase === 'selecting') {
        if (typeof recordApi.notifySelectionStarted === 'function') {
          recordApi.notifySelectionStarted()
        }
        isPointerDragging = true
        dragMode = 'selecting'
        activePointerId = event.pointerId
        dragStart = pt
        selection = { x: Math.round(pt.x), y: Math.round(pt.y), width: 0, height: 0 }
        try { document.documentElement.setPointerCapture(activePointerId) } catch { /* 忽略捕获异常 */ }
        renderRecordStage()
        renderRecordLoupe(pt.x, pt.y)
        return
      }

      if (recordPhase === 'armed' && recordMode !== 'window' && hasValidSelection()) {
        const hit = core.hitTestSelection(selection, pt, 12)
        if (core.HIT_HANDLES.indexOf(hit) !== -1) {
          isPointerDragging = true
          setRecordPassthrough(false)
          dragMode = 'resizing'
          resizeHandle = hit
          activePointerId = event.pointerId
          dragStart = pt
          dragOriginRect = { x: selection.x, y: selection.y, width: selection.width, height: selection.height }
          try { document.documentElement.setPointerCapture(activePointerId) } catch { /* 忽略捕获异常 */ }
        }
      }
    })

    document.addEventListener('pointermove', event => {
      if (recordVariant !== 'overlay') return
      const pt = clampPointToViewport(event)
      cursorPoint = pt
      pointerInside = true

      if (recordPhase === 'armed') {
        evaluateArmedPassthrough(pt)
      }

      if (!dragMode) {
        updateRecordCursor(pt)
        if (recordPhase === 'selecting') {
          renderRecordLoupe(pt.x, pt.y)
        }
        return
      }

      if (event.pointerId !== activePointerId) return
      const vp = getViewportBounds()

      if (dragMode === 'selecting' && dragStart) {
        selection = core.normalizeRect(dragStart.x, dragStart.y, pt.x, pt.y, vp)
        renderRecordStage()
        renderRecordLoupe(pt.x, pt.y)
        return
      }

      if (dragMode === 'resizing' && dragOriginRect && dragStart && resizeHandle) {
        selection = core.resizeSelectionRect(
          dragOriginRect,
          resizeHandle,
          pt.x - dragStart.x,
          pt.y - dragStart.y,
          vp,
          event.shiftKey
        )
        renderRecordStage()
      }
    })

    const finishRecordPointer = event => {
      if (recordVariant !== 'overlay') return
      if (activePointerId !== null && event && event.pointerId !== activePointerId) return
      if (activePointerId !== null) {
        try { document.documentElement.releasePointerCapture(activePointerId) } catch { /* 忽略释放捕获异常 */ }
      }
      const prevMode = dragMode
      dragMode = null
      activePointerId = null
      isPointerDragging = false

      if (prevMode === 'selecting') {
        dragStart = null
        if (!hasValidSelection()) {
          selection = null
          renderRecordStage()
          renderRecordLoupe(cursorPoint.x, cursorPoint.y)
          return
        }
        loupe.style.display = 'none'
        const payload = buildRegionActionPayload('arm')
        if (payload) {
          recordApi.recordAction(payload)
        }
        return
      }

      if (prevMode === 'resizing') {
        dragStart = null
        dragOriginRect = null
        resizeHandle = null
        renderRecordStage()
        const payload = buildRegionActionPayload('region')
        if (payload) {
          recordApi.recordAction(payload)
        }
        evaluateArmedPassthrough(cursorPoint)
      }
    }

    document.addEventListener('pointerup', finishRecordPointer)
    document.addEventListener('pointercancel', finishRecordPointer)

    document.addEventListener('pointerleave', () => {
      pointerInside = false
      if (!dragMode) {
        loupe.style.display = 'none'
      }
    })

    document.addEventListener('contextmenu', event => {
      event.preventDefault()
    })

    // 录屏待命与选区态快捷键（Enter 开始录制 / Esc 取消 / 方向键微调选区）
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        if (recordPhase === 'selecting' || recordPhase === 'armed') {
          event.preventDefault()
          recordApi.recordAction({ action: 'cancel' })
        }
        return
      }
      if (event.key === 'Enter' && !event.isComposing) {
        if (recordPhase === 'armed') {
          event.preventDefault()
          triggerStartRecording()
        }
        return
      }
      if (
        recordVariant === 'overlay' &&
        recordPhase === 'armed' &&
        recordMode !== 'window' &&
        hasValidSelection() &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'ArrowLeft' || event.key === 'ArrowRight')
      ) {
        event.preventDefault()
        const step = event.shiftKey ? 10 : 1
        const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
        const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
        selection = core.nudgeSelectionRect(selection, dx, dy, event.altKey, getViewportBounds())
        renderRecordStage()
        const payload = buildRegionActionPayload('region')
        if (payload) {
          recordApi.recordAction(payload)
        }
      }
    })

    // 混合 DPI 修复：record 模式在 resize 中严禁用 window.screenX/screenY 覆盖 windowBounds
    window.addEventListener('resize', () => {
      if (recordVariant === 'overlay') {
        syncBackdropGeometry()
        renderRecordStage()
      } else {
        renderRecordToolbar()
      }
    })

    applyRecordLocale(locale)
    if (typeof recordApi.ready === 'function') {
      recordApi.ready()
    }
    return
  }

  // ==================== 屏幕截图遮罩模式（100% 保持原行为不变） ====================
  document.documentElement.classList.add('has-backdrop')
  document.body.classList.add('has-backdrop')
  const recordToolbarEl = document.getElementById('record-toolbar')
  if (recordToolbarEl) recordToolbarEl.style.display = 'none'

  const api = window.__ztoolsScreenCapture
  if (!api || typeof api.onInit !== 'function' || typeof api.submit !== 'function' || typeof api.cancel !== 'function') {
    if (hintEl) hintEl.textContent = copy.unavailable
    return
  }

  const bgCtx = backdrop.getContext('2d')
  const stageCtx = stage.getContext('2d')
  const loupeCtx = loupeGrid.getContext('2d')

  // 显示器与冻屏几何信息
  let ready = false
  let pixelWidth = 0
  let pixelHeight = 0
  let displayBounds = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
  let windowBounds = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
  let scaleFactor = window.devicePixelRatio || 1

  // 宿主下发配置项
  let options = {
    mode: 'capture',
    showToolbar: true,
    autoFinishOnSelect: false,
    allowResize: true,
    allowAnnotate: true,
    tools: core.TOOL_IDS.slice(),
    copyToClipboard: true,
    allowSaveAs: true,
    allowPin: false,
    allowOcr: false
  }

  // 工具分组与子形态元数据（将同类工具收敛到一级栏，子形态在二级栏切换，兼容外部 10 个 TOOL_IDS 契约）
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

  // 交互状态机
  const store = new core.AnnotationStore({ maxHistory: 100 })
  let selection = null // { x, y, width, height } 窗口 DIP 坐标
  let activeVariant = null // null 表示处于选区调整态
  let activeTool = null // 当前底层工具 ID（由 activeVariant 映射）
  let selectedAnnotationId = null
  let draftAnnotation = null

  // 各工具组当前记住的子形态（切换回该组时自动恢复）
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

  // 属性条当前设置
  let currentSizeKey = 'm' // 's' | 'm' | 'l'
  let currentColor = core.PRESET_COLORS[0] // 默认醒目红 #EF4444
  let currentFilled = false
  let currentMosaicMode = 'mosaic' // 'mosaic' | 'blur'
  let currentMosaicShape = 'rect' // 'rect' | 'brush'

  // 指针交互上下文
  let dragMode = null // null | 'selecting' | 'moving' | 'resizing' | 'annotating' | 'moving-annotation' | 'erasing'
  let activePointerId = null
  let dragStart = null
  let dragOriginRect = null
  let resizeHandle = null
  let movingAnnOrigin = null
  let movingAnnOffset = { dx: 0, dy: 0 }
  let lastClickInfo = { time: 0, x: 0, y: 0 }

  // 文本编辑器与中文输入法状态
  let textEditState = null // { x, y, editingId: string | null }
  let imeComposing = false

  // 提交流程防重入状态
  let submitting = false
  let finished = false
  let cursorPoint = { x: -1, y: -1 }
  let pointerInside = false
  let toastTimer = null

  const getViewportBounds = () => ({
    x: 0,
    y: 0,
    width: Math.max(1, window.innerWidth || displayBounds.width),
    height: Math.max(1, window.innerHeight || displayBounds.height)
  })

  const getWindowOffset = () => ({
    x: windowBounds.x - displayBounds.x,
    y: windowBounds.y - displayBounds.y
  })

  const getPixelScale = () => ({
    scaleX: pixelWidth > 0 ? pixelWidth / Math.max(1, displayBounds.width) : scaleFactor,
    scaleY: pixelHeight > 0 ? pixelHeight / Math.max(1, displayBounds.height) : scaleFactor
  })

  const syncBackdropGeometry = () => {
    // 严格按真实显示器 DIP 尺寸 1:1 渲染底图，绝不随任务栏等窗口裁切被压扁拉伸
    const offset = getWindowOffset()
    backdrop.style.left = `${-offset.x}px`
    backdrop.style.top = `${-offset.y}px`
    backdrop.style.width = `${displayBounds.width}px`
    backdrop.style.height = `${displayBounds.height}px`
  }

  const syncStageGeometry = () => {
    const dpr = Math.max(1, window.devicePixelRatio || scaleFactor || 1)
    const w = Math.max(1, window.innerWidth)
    const h = Math.max(1, window.innerHeight)
    if (stage.width !== Math.round(w * dpr) || stage.height !== Math.round(h * dpr)) {
      stage.width = Math.round(w * dpr)
      stage.height = Math.round(h * dpr)
    }
    stageCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  const showToast = (message, isError, autoHideMs) => {
    if (!statusToast) return
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    if (!message) {
      statusToast.style.display = 'none'
      statusToast.classList.remove('error')
      return
    }
    statusToast.textContent = message
    statusToast.classList.toggle('error', Boolean(isError))
    statusToast.style.display = 'inline-flex'
    if (autoHideMs && autoHideMs > 0) {
      toastTimer = setTimeout(() => {
        statusToast.style.display = 'none'
        statusToast.classList.remove('error')
      }, autoHideMs)
    }
  }

  const getAllowedToolSet = () =>
    new Set(Array.isArray(options.tools) && options.tools.length > 0 ? options.tools : core.TOOL_IDS)

  const getAllowedVariantsForGroup = group => {
    const list = TOOL_GROUPS[group] || []
    const allowed = getAllowedToolSet()
    return list.filter(variantId => {
      const meta = VARIANT_META[variantId]
      return Boolean(meta && allowed.has(meta.toolId))
    })
  }

  /** 将主工具栏对应组按钮的图标与 tooltip 同步为当前选中的子形态 */
  const syncGroupButtonVisual = group => {
    const groupBtn = toolGroup.querySelector(`button[data-tool-group="${group}"]`)
    if (!groupBtn) return
    const variantId = groupSelectedVariant[group] || (TOOL_GROUPS[group] && TOOL_GROUPS[group][0])
    if (!variantId) return

    const label = (copy.variants && copy.variants[variantId]) || variantId
    groupBtn.setAttribute('data-tooltip', label)
    groupBtn.setAttribute('aria-label', label)

    // 含子形态组的按钮：直接从二级栏同源 SVG 克隆图标，保证主/副栏图标绝对一致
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

  // 初始化静态文本与色板按钮
  const initStaticUI = () => {
    subVariantGroup.querySelectorAll('button[data-variant]').forEach(btn => {
      const variantId = btn.getAttribute('data-variant')
      if (variantId && copy.variants[variantId]) {
        btn.setAttribute('data-tooltip', copy.variants[variantId])
        btn.setAttribute('aria-label', copy.variants[variantId])
      }
    })
    Object.keys(TOOL_GROUPS).forEach(syncGroupButtonVisual)

    btnUndo.setAttribute('data-tooltip', copy.undoTip)
    btnRedo.setAttribute('data-tooltip', copy.redoTip)
    btnReselect.setAttribute('data-tooltip', copy.reselectTip)
    btnSave.setAttribute('data-tooltip', copy.saveTip)
    btnPin.setAttribute('data-tooltip', copy.pinTip)
    btnPin.setAttribute('aria-label', copy.pinTip)
    btnOcr.setAttribute('data-tooltip', copy.ocrTip)
    btnOcr.setAttribute('aria-label', copy.ocrTip)
    btnCancel.setAttribute('data-tooltip', copy.cancelTip)
    miniConfirm.textContent = copy.miniConfirm
    miniCancel.textContent = copy.cancel
    textEditor.placeholder = copy.textPlaceholder

    const fillButtons = subFillGroup.querySelectorAll('button[data-fill]')
    fillButtons.forEach(btn => {
      const kind = btn.getAttribute('data-fill')
      btn.textContent = kind === 'fill' ? copy.fill : copy.stroke
    })
    const mosaicButtons = subMosaicGroup.querySelectorAll('button[data-mosaic]')
    mosaicButtons.forEach(btn => {
      const kind = btn.getAttribute('data-mosaic')
      btn.textContent = kind === 'blur' ? copy.mosaicBlur : copy.mosaicPixel
    })
    const mosaicShapeButtons = subMosaicShapeGroup.querySelectorAll('button[data-mosaic-shape]')
    mosaicShapeButtons.forEach(btn => {
      const shape = btn.getAttribute('data-mosaic-shape')
      const labelEl = btn.querySelector('span[data-label]')
      if (labelEl) {
        labelEl.textContent = shape === 'brush' ? copy.mosaicBrush : copy.mosaicRect
      }
    })

    // 渲染 8 色预设色板
    subColorGroup.innerHTML = ''
    core.PRESET_COLORS.forEach(hex => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'color-btn' + (hex === currentColor ? ' active' : '')
      btn.style.backgroundColor = hex
      btn.setAttribute('data-color', hex)
      btn.setAttribute('aria-label', hex)
      subColorGroup.appendChild(btn)
    })
  }

  /** 按宿主 options 配置工具栏可见按钮与语义文案 */
  const applyOptionsToUI = () => {
    const isSelectOnly = options.mode === 'select-only'
    const allowAnnotate = !isSelectOnly && Boolean(options.allowAnnotate)

    if (hintEl) {
      hintEl.textContent = isSelectOnly ? copy.hintSelectOnly : copy.hintIdle
    }

    let visibleGroupCount = 0
    toolGroup.querySelectorAll('button[data-tool-group]').forEach(btn => {
      const group = btn.getAttribute('data-tool-group')
      const allowedVariants = allowAnnotate ? getAllowedVariantsForGroup(group) : []
      const visible = allowedVariants.length > 0
      btn.classList.toggle('hidden', !visible)
      if (visible) {
        visibleGroupCount++
        if (allowedVariants.indexOf(groupSelectedVariant[group]) === -1) {
          groupSelectedVariant[group] = allowedVariants[0]
        }
        const hasSub = group === 'mosaic' || allowedVariants.length > 1
        btn.classList.toggle('has-submenu', hasSub)
        syncGroupButtonVisual(group)
      }
    })

    if (activeVariant) {
      const activeMeta = VARIANT_META[activeVariant]
      if (!allowAnnotate || !activeMeta || !getAllowedToolSet().has(activeMeta.toolId)) {
        activeVariant = null
        activeTool = null
      }
    }

    const showTools = allowAnnotate && visibleGroupCount > 0
    toolGroup.classList.toggle('hidden', !showTools)
    divTools.classList.toggle('hidden', !showTools)
    historyGroup.classList.toggle('hidden', !showTools)
    divHistory.classList.toggle('hidden', !showTools)

    // showToolbar === true && allowAnnotate === false 时提供「重选」快捷按钮
    btnReselect.classList.toggle('hidden', showTools)

    // 另存为、贴图与 OCR 按钮控制（select-only 或隐藏主工具栏时一律隐藏）
    const showSave = !isSelectOnly && Boolean(options.showToolbar) && Boolean(options.allowSaveAs)
    btnSave.classList.toggle('hidden', !showSave)
    const showPin = !isSelectOnly && Boolean(options.showToolbar) && Boolean(options.allowPin)
    btnPin.classList.toggle('hidden', !showPin)
    const showOcr = !isSelectOnly && Boolean(options.showToolbar) && Boolean(options.allowOcr)
    btnOcr.classList.toggle('hidden', !showOcr)

    // 主确认按钮语义（复制 vs 完成）
    const isCopyPrimary = !isSelectOnly && Boolean(options.copyToClipboard)
    btnConfirmLabel.textContent = isCopyPrimary ? copy.confirmCopy : copy.confirmDone
    btnConfirm.setAttribute('data-tooltip', isCopyPrimary ? copy.confirmCopyTip : copy.confirmDoneTip)
  }

  const hasValidSelection = () => Boolean(selection && selection.width >= 2 && selection.height >= 2)

  const getPhysicalDimensions = rect => {
    const { scaleX, scaleY } = getPixelScale()
    return {
      pw: Math.max(1, Math.round(rect.width * scaleX)),
      ph: Math.max(1, Math.round(rect.height * scaleY))
    }
  }

  const updateHistoryButtons = () => {
    btnUndo.disabled = !store.canUndo() || submitting
    btnRedo.disabled = !store.canRedo() || submitting
    btnReselect.disabled = submitting
    btnSave.disabled = submitting
    btnPin.disabled = submitting
    btnOcr.disabled = submitting
    btnCancel.disabled = submitting
    btnConfirm.disabled = submitting
    miniCancel.disabled = submitting
    miniConfirm.disabled = submitting
  }

  const updateSubToolbarVisibility = () => {
    if (!options.showToolbar || !options.allowAnnotate || options.mode === 'select-only' || !activeVariant || !activeTool || activeTool === 'eraser' || !hasValidSelection() || dragMode === 'selecting') {
      subToolbar.style.display = 'none'
      return false
    }

    const meta = VARIANT_META[activeVariant]
    const group = meta ? meta.group : null
    const isMultiVariantGroup = group === 'shape' || group === 'line' || group === 'pen'
    const allowedInGroup = isMultiVariantGroup ? getAllowedVariantsForGroup(group) : []
    const showVariants = isMultiVariantGroup && allowedInGroup.length > 1

    subVariantGroup.classList.toggle('hidden', !showVariants)
    subDivVariant.classList.toggle('hidden', !showVariants)
    if (showVariants) {
      subVariantGroup.querySelectorAll('button[data-variant]').forEach(btn => {
        const btnGroup = btn.getAttribute('data-group')
        const btnVariant = btn.getAttribute('data-variant')
        const visible = btnGroup === group && allowedInGroup.indexOf(btnVariant) !== -1
        btn.classList.toggle('hidden', !visible)
        btn.classList.toggle('active', visible && btnVariant === activeVariant)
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

    subToolbar.style.display = 'flex'
    return true
  }

  const updateToolButtonActiveState = () => {
    const activeGroup = activeVariant && VARIANT_META[activeVariant] ? VARIANT_META[activeVariant].group : null
    toolGroup.querySelectorAll('button[data-tool-group]').forEach(btn => {
      const group = btn.getAttribute('data-tool-group')
      btn.classList.toggle('active', Boolean(activeGroup && group === activeGroup))
    })
  }

  const updateSizeBadge = () => {
    if (!hasValidSelection()) {
      sizeBadge.style.display = 'none'
      return
    }
    const { pw, ph } = getPhysicalDimensions(selection)
    sizeBadge.textContent = `${pw} × ${ph} px`
    sizeBadge.style.display = 'inline-flex'

    const badgeRect = sizeBadge.getBoundingClientRect()
    const bw = Math.max(84, badgeRect.width || 96)
    const bh = Math.max(24, badgeRect.height || 24)
    const vp = getViewportBounds()

    let left = selection.x
    let top = selection.y - bh - 6
    if (top < 8) {
      // 选区靠顶时自动内嵌左上角
      left = selection.x + 8
      top = selection.y + 8
    }
    left = core.clamp(Math.round(left), 8, Math.max(8, vp.width - bw - 8))
    top = core.clamp(Math.round(top), 8, Math.max(8, vp.height - bh - 8))
    sizeBadge.style.left = `${left}px`
    sizeBadge.style.top = `${top}px`
  }

  const positionFloatingBars = () => {
    updateHistoryButtons()
    updateToolButtonActiveState()

    if (!hasValidSelection() || dragMode === 'selecting') {
      toolbar.style.display = 'none'
      subToolbar.style.display = 'none'
      miniToolbar.style.display = 'none'
      if (hintEl) hintEl.style.display = selection ? 'none' : 'block'
      return
    }

    if (hintEl) hintEl.style.display = 'none'

    // 模式 4：自动提交态，不显示工具栏
    if (!options.showToolbar && options.autoFinishOnSelect) {
      toolbar.style.display = 'none'
      subToolbar.style.display = 'none'
      miniToolbar.style.display = 'none'
      return
    }

    const vp = getViewportBounds()

    // 模式 3：极简微型条（select-only）
    if (!options.showToolbar && !options.autoFinishOnSelect) {
      toolbar.style.display = 'none'
      subToolbar.style.display = 'none'
      const { pw, ph } = getPhysicalDimensions(selection)
      miniSize.textContent = `${pw} × ${ph} px (${selection.width} × ${selection.height})`
      miniToolbar.style.display = 'flex'
      const mRect = miniToolbar.getBoundingClientRect()
      const pos = core.computeToolbarPosition(
        selection,
        { width: mRect.width || 240, height: mRect.height || 38 },
        null,
        vp,
        8
      )
      miniToolbar.style.left = `${pos.left}px`
      miniToolbar.style.top = `${pos.top}px`
      return
    }

    // 模式 1 & 2：完整工具栏或精简动作条
    miniToolbar.style.display = 'none'
    toolbar.style.display = 'flex'
    const subVisible = updateSubToolbarVisibility()

    const tbRect = toolbar.getBoundingClientRect()
    const subRect = subVisible ? subToolbar.getBoundingClientRect() : null
    const pos = core.computeToolbarPosition(
      selection,
      { width: tbRect.width || 360, height: tbRect.height || 40 },
      subVisible ? { width: subRect.width || 280, height: subRect.height || 36 } : null,
      vp,
      8
    )

    toolbar.style.left = `${pos.left}px`
    toolbar.style.top = `${pos.top}px`
    toolbar.classList.toggle('tooltip-below', pos.top < 54)

    if (subVisible) {
      subToolbar.style.left = `${pos.subToolbarLeft}px`
      subToolbar.style.top = `${pos.subToolbarTop}px`
      subToolbar.classList.toggle('tooltip-below', pos.subToolbarTop < 54)
    }
  }

  /** 渲染 15×15 局部像素放大镜（仅在瞄准、框选或调边时显示，进入标注态自动隐藏） */
  const renderLoupe = (localX, localY) => {
    const shouldShow =
      ready &&
      pointerInside &&
      !submitting &&
      !textEditState &&
      !activeTool &&
      (dragMode === 'selecting' || dragMode === 'resizing' || !hasValidSelection())

    if (!shouldShow) {
      loupe.style.display = 'none'
      return
    }

    const vp = getViewportBounds()
    const cx = core.clamp(Math.round(localX), 0, Math.max(0, vp.width - 1))
    const cy = core.clamp(Math.round(localY), 0, Math.max(0, vp.height - 1))
    const offset = getWindowOffset()
    const { scaleX, scaleY } = getPixelScale()
    const screenDipX = offset.x + cx
    const screenDipY = offset.y + cy
    const centerPx = core.clamp(Math.floor(screenDipX * scaleX), 0, Math.max(0, pixelWidth - 1))
    const centerPy = core.clamp(Math.floor(screenDipY * scaleY), 0, Math.max(0, pixelHeight - 1))

    const cols = 15
    const rows = 15
    const half = 7
    const cellW = loupeGrid.width / cols
    const cellH = loupeGrid.height / rows

    loupeCtx.fillStyle = '#0f172a'
    loupeCtx.fillRect(0, 0, loupeGrid.width, loupeGrid.height)

    // 计算合法采样源区域并直接从物理底图 1:1 像素放大绘制
    const srcX0 = centerPx - half
    const srcY0 = centerPy - half
    const clampedSrcX = Math.max(0, srcX0)
    const clampedSrcY = Math.max(0, srcY0)
    const clampedSrcRight = Math.min(pixelWidth, srcX0 + cols)
    const clampedSrcBottom = Math.min(pixelHeight, srcY0 + rows)
    if (clampedSrcRight > clampedSrcX && clampedSrcBottom > clampedSrcY) {
      const dstX = (clampedSrcX - srcX0) * cellW
      const dstY = (clampedSrcY - srcY0) * cellH
      const dstW = (clampedSrcRight - clampedSrcX) * cellW
      const dstH = (clampedSrcBottom - clampedSrcY) * cellH
      loupeCtx.imageSmoothingEnabled = false
      loupeCtx.drawImage(
        backdrop,
        clampedSrcX,
        clampedSrcY,
        clampedSrcRight - clampedSrcX,
        clampedSrcBottom - clampedSrcY,
        dstX,
        dstY,
        dstW,
        dstH
      )
    }

    // 极细像素网格线
    loupeCtx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
    loupeCtx.lineWidth = 1
    for (let c = 1; c < cols; c++) {
      const x = Math.round(c * cellW) + 0.5
      loupeCtx.beginPath()
      loupeCtx.moveTo(x, 0)
      loupeCtx.lineTo(x, loupeGrid.height)
      loupeCtx.stroke()
    }
    for (let r = 1; r < rows; r++) {
      const y = Math.round(r * cellH) + 0.5
      loupeCtx.beginPath()
      loupeCtx.moveTo(0, y)
      loupeCtx.lineTo(loupeGrid.width, y)
      loupeCtx.stroke()
    }

    // 高亮中心目标像素（十字蓝线 + 反差中心框）
    const targetX = half * cellW
    const targetY = half * cellH
    loupeCtx.strokeStyle = 'rgba(59, 130, 246, 0.85)'
    loupeCtx.lineWidth = 1
    loupeCtx.beginPath()
    loupeCtx.moveTo(targetX + cellW / 2, 0)
    loupeCtx.lineTo(targetX + cellW / 2, loupeGrid.height)
    loupeCtx.moveTo(0, targetY + cellH / 2)
    loupeCtx.lineTo(loupeGrid.width, targetY + cellH / 2)
    loupeCtx.stroke()

    loupeCtx.strokeStyle = '#000000'
    loupeCtx.lineWidth = 2.5
    loupeCtx.strokeRect(targetX, targetY, cellW, cellH)
    loupeCtx.strokeStyle = '#ffffff'
    loupeCtx.lineWidth = 1.25
    loupeCtx.strokeRect(targetX, targetY, cellW, cellH)

    loupeCoord.textContent = `POS ${displayBounds.x + screenDipX}, ${displayBounds.y + screenDipY}`
    if (selection && selection.width > 0 && selection.height > 0) {
      const { pw, ph } = getPhysicalDimensions(selection)
      loupeSize.textContent = `${pw} × ${ph} px`
    } else {
      loupeSize.textContent = `${pixelWidth} × ${pixelHeight} px`
    }

    const cardW = 168
    const cardH = 178
    const gap = 18
    let left = cx + gap
    let top = cy + gap
    if (left + cardW > vp.width - 8) left = cx - cardW - gap
    if (top + cardH > vp.height - 8) top = cy - cardH - gap
    left = core.clamp(left, 8, Math.max(8, vp.width - cardW - 8))
    top = core.clamp(top, 8, Math.max(8, vp.height - cardH - 8))

    loupe.style.display = 'block'
    loupe.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`
  }

  /** 主舞台整帧绘制：暗化遮罩 + 选区透出 + 矢量标注 + 高亮边框 + 8 向控制点 */
  const renderStage = () => {
    syncStageGeometry()
    const vp = getViewportBounds()
    stageCtx.clearRect(0, 0, vp.width, vp.height)

    // 1. 绘制全屏半透明暗色遮罩，若存在有效选区则使用 evenodd 规则挖空清晰透出冻屏
    stageCtx.save()
    stageCtx.fillStyle = 'rgba(0, 0, 0, 0.45)'
    stageCtx.beginPath()
    stageCtx.rect(0, 0, vp.width, vp.height)
    if (selection && selection.width > 0 && selection.height > 0) {
      stageCtx.rect(selection.x, selection.y, selection.width, selection.height)
      stageCtx.fill('evenodd')
    } else {
      stageCtx.fill()
    }
    stageCtx.restore()

    if (!selection || selection.width <= 0 || selection.height <= 0) {
      updateSizeBadge()
      positionFloatingBars()
      return
    }

    // 2. 坐标解耦绘制已提交矢量标注 + 正在绘制的草稿标注（严格裁剪在当前选区内）
    const items = store.getItems().map(it => {
      if (dragMode === 'moving-annotation' && movingAnnOrigin && it.id === movingAnnOrigin.id) {
        return core.translateAnnotation(movingAnnOrigin, movingAnnOffset.dx, movingAnnOffset.dy)
      }
      return it
    })
    if (draftAnnotation) {
      items.push(draftAnnotation)
    }
    if (items.length > 0) {
      const { scaleX, scaleY } = getPixelScale()
      core.renderAnnotations(stageCtx, items, {
        clipRect: selection,
        selectedId: activeTool ? null : selectedAnnotationId,
        backdropCanvas: backdrop,
        windowOffset: getWindowOffset(),
        scaleX,
        scaleY,
        isExport: false
      })
    }

    // 2.5 马赛克草稿框选虚线参考框（仅交互拖拽态显示，落笔后消失且绝不参与导出）
    if (draftAnnotation && draftAnnotation.type === 'mosaic' && draftAnnotation.shape !== 'brush' && draftAnnotation.width > 0 && draftAnnotation.height > 0) {
      stageCtx.save()
      stageCtx.beginPath()
      stageCtx.rect(selection.x, selection.y, selection.width, selection.height)
      stageCtx.clip()
      stageCtx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
      stageCtx.lineWidth = 1
      stageCtx.setLineDash([4, 3])
      stageCtx.strokeRect(
        draftAnnotation.x + 0.5,
        draftAnnotation.y + 0.5,
        Math.max(0, draftAnnotation.width - 1),
        Math.max(0, draftAnnotation.height - 1)
      )
      stageCtx.restore()
    }

    // 3. 绘制 1.5px 亮蓝高亮选区边框
    stageCtx.save()
    stageCtx.strokeStyle = '#3B82F6'
    stageCtx.lineWidth = 1.5
    stageCtx.strokeRect(
      selection.x + 0.5,
      selection.y + 0.5,
      Math.max(0, selection.width - 1),
      Math.max(0, selection.height - 1)
    )

    // 4. 仅在 allowResize && !activeTool 时突出显示 8 个白底蓝边圆形控制点
    if (options.allowResize && !activeTool && selection.width >= 2 && selection.height >= 2) {
      const handles = core.getSelectionHandles(selection)
      for (let i = 0; i < core.HIT_HANDLES.length; i++) {
        const pt = handles[core.HIT_HANDLES[i]]
        stageCtx.beginPath()
        stageCtx.arc(pt.x, pt.y, 4.2, 0, Math.PI * 2)
        stageCtx.fillStyle = '#FFFFFF'
        stageCtx.fill()
        stageCtx.lineWidth = 1.6
        stageCtx.strokeStyle = '#3B82F6'
        stageCtx.stroke()
      }
    }
    stageCtx.restore()

    updateSizeBadge()
    positionFloatingBars()
  }

  /** 更新马赛克涂抹模式的圆形笔刷预览浮层（独立合成层，不触发 Canvas 重绘） */
  const updateBrushCursor = point => {
    if (!brushCursor) return
    const pt = point || cursorPoint
    const shouldShow =
      ready &&
      pointerInside &&
      !submitting &&
      !textEditState &&
      activeTool === 'mosaic' &&
      currentMosaicShape === 'brush' &&
      hasValidSelection() &&
      pt.x >= selection.x &&
      pt.x <= selection.x + selection.width &&
      pt.y >= selection.y &&
      pt.y <= selection.y + selection.height

    if (!shouldShow) {
      brushCursor.style.display = 'none'
      return
    }
    const diameter = core.SIZE_PRESETS.mosaicBrush[currentSizeKey] || 28
    const half = diameter / 2
    brushCursor.style.width = `${diameter}px`
    brushCursor.style.height = `${diameter}px`
    brushCursor.style.display = 'block'
    brushCursor.style.transform = `translate3d(${Math.round(pt.x - half)}px, ${Math.round(pt.y - half)}px, 0)`
  }

  /** 按当前状态更新鼠标指针样式 */
  const updateCursorStyle = point => {
    updateBrushCursor(point)
    if (submitting) {
      document.body.style.cursor = 'progress'
      return
    }
    if (textEditState) {
      document.body.style.cursor = 'text'
      return
    }
    if (!hasValidSelection()) {
      document.body.style.cursor = 'crosshair'
      return
    }
    if (activeTool) {
      if (activeTool === 'text') {
        document.body.style.cursor = 'text'
      } else {
        document.body.style.cursor = 'crosshair'
      }
      return
    }
    if (!point) {
      document.body.style.cursor = 'default'
      return
    }
    const hit = core.hitTestSelection(selection, point, 8)
    if (options.allowResize) {
      if (hit === 'nw' || hit === 'se') {
        document.body.style.cursor = 'nwse-resize'
        return
      }
      if (hit === 'ne' || hit === 'sw') {
        document.body.style.cursor = 'nesw-resize'
        return
      }
      if (hit === 'n' || hit === 's') {
        document.body.style.cursor = 'ns-resize'
        return
      }
      if (hit === 'e' || hit === 'w') {
        document.body.style.cursor = 'ew-resize'
        return
      }
    }
    if (hit === 'move') {
      document.body.style.cursor = 'move'
      return
    }
    document.body.style.cursor = 'default'
  }

  /** 根据内容动态自适应内联文本编辑框宽高 */
  const resizeTextEditor = () => {
    textEditor.style.width = '120px'
    textEditor.style.height = 'auto'
    const vp = getViewportBounds()
    const left = parseFloat(textEditor.style.left) || 0
    const top = parseFloat(textEditor.style.top) || 0
    const maxW = Math.max(120, vp.width - left - 12)
    const maxH = Math.max(36, vp.height - top - 12)
    textEditor.style.width = `${Math.min(maxW, Math.max(120, textEditor.scrollWidth + 14))}px`
    textEditor.style.height = `${Math.min(maxH, Math.max(32, textEditor.scrollHeight + 4))}px`
  }

  const openTextEditor = (x, y) => {
    const fontSize = core.SIZE_PRESETS.font[currentSizeKey] || 20
    const vp = getViewportBounds()
    const safeX = core.clamp(Math.round(x), 8, Math.max(8, vp.width - 130))
    const safeY = core.clamp(Math.round(y), 8, Math.max(8, vp.height - 44))

    textEditState = { x: safeX, y: safeY }
    imeComposing = false
    textEditor.value = ''
    textEditor.style.left = `${safeX}px`
    textEditor.style.top = `${safeY}px`
    textEditor.style.fontSize = `${fontSize}px`
    textEditor.style.color = currentColor
    textEditor.style.display = 'block'
    resizeTextEditor()
    loupe.style.display = 'none'
    setTimeout(() => {
      if (textEditState) textEditor.focus()
    }, 0)
  }

  const commitTextEditor = () => {
    if (!textEditState) return
    const raw = textEditor.value
    const pos = textEditState
    textEditState = null
    imeComposing = false
    textEditor.style.display = 'none'
    textEditor.value = ''

    if (raw && raw.trim()) {
      const created = store.add({
        type: 'text',
        x: pos.x + 6,
        y: pos.y + 3,
        text: raw,
        color: currentColor,
        fontSize: core.SIZE_PRESETS.font[currentSizeKey] || 20
      })
      if (created) {
        selectedAnnotationId = created.id
      }
    }
    renderStage()
  }

  const cancelTextEditor = () => {
    if (!textEditState) return
    textEditState = null
    imeComposing = false
    textEditor.style.display = 'none'
    textEditor.value = ''
    renderStage()
  }

  /** 清空本屏当前选区与标注并回到 idle 态 */
  const resetToIdle = () => {
    cancelTextEditor()
    selection = null
    activeVariant = null
    activeTool = null
    selectedAnnotationId = null
    draftAnnotation = null
    dragMode = null
    activePointerId = null
    dragStart = null
    dragOriginRect = null
    resizeHandle = null
    movingAnnOrigin = null
    store.clear(false)
    renderStage()
    updateCursorStyle(cursorPoint)
    renderLoupe(cursorPoint.x, cursorPoint.y)
  }

  /** 直接激活指定子形态（用于二级栏切换或快捷键直达；若 allowToggle 且已选中则取消激活） */
  const setActiveVariant = (variantId, allowToggle) => {
    if (!options.allowAnnotate || options.mode === 'select-only') return
    commitTextEditor()
    if (!variantId) {
      activeVariant = null
      activeTool = null
    } else {
      const meta = VARIANT_META[variantId]
      if (!meta || !getAllowedToolSet().has(meta.toolId)) return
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
    loupe.style.display = 'none'
    renderStage()
    updateCursorStyle(cursorPoint)
  }

  /** 点击一级工具栏分组按钮：若该组已激活则退出标注态，否则恢复该组上次选中的子形态 */
  const toggleToolGroup = group => {
    if (!options.allowAnnotate || options.mode === 'select-only') return
    const allowedVariants = getAllowedVariantsForGroup(group)
    if (allowedVariants.length === 0) return

    const currentGroup = activeVariant && VARIANT_META[activeVariant] ? VARIANT_META[activeVariant].group : null
    if (currentGroup === group) {
      setActiveVariant(null, false)
      return
    }
    const targetVariant = allowedVariants.indexOf(groupSelectedVariant[group]) !== -1
      ? groupSelectedVariant[group]
      : allowedVariants[0]
    setActiveVariant(targetVariant, false)
  }

  const getPrimaryAction = () => {
    if (options.mode === 'select-only' || !options.copyToClipboard) return 'confirm'
    return 'copy'
  }

  /** 提交最终选区结果（无标注零拷贝不传 pngBytes，有标注导出物理分辨率合成 PNG） */
  const submitSelection = async action => {
    if (submitting || finished) return
    commitTextEditor()
    if (!hasValidSelection()) return

    const finalAction = action || getPrimaryAction()
    const displayDipRect = core.toDisplayDipRect(selection, windowBounds, displayBounds)
    if (displayDipRect.width < 1 || displayDipRect.height < 1) return

    submitting = true
    loupe.style.display = 'none'
    updateHistoryButtons()
    updateCursorStyle(cursorPoint)
    showToast(copy.submitting, false, 0)

    try {
      const annotated = options.mode === 'capture' && store.hasAnnotations()
      const payload = {
        rect: displayDipRect,
        action: finalAction,
        annotated
      }

      if (annotated) {
        const { scaleX, scaleY } = getPixelScale()
        payload.pngBytes = await core.exportCompositePng(
          backdrop,
          store.getItems(),
          displayDipRect,
          getWindowOffset(),
          scaleX,
          scaleY
        )
      }

      const result = await Promise.resolve(api.submit(payload))
      if (result && result.ok === false) {
        throw new Error(result.error || copy.submitError)
      }
      finished = true
    } catch (err) {
      submitting = false
      updateHistoryButtons()
      updateCursorStyle(cursorPoint)
      const detail = err && typeof err.message === 'string' && err.message.trim()
        ? `${copy.submitError} (${err.message.trim()})`
        : copy.submitError
      showToast(detail, true, 4000)
    }
  }

  const cancelCapture = () => {
    if (finished || submitting) return
    finished = true
    cancelTextEditor()
    api.cancel()
  }

  const buildDraftAnnotation = (variantId, start, curr, shiftKey) => {
    const meta = VARIANT_META[variantId]
    if (!meta) return null
    const tool = meta.toolId
    const strokeWidth = tool === 'highlighter'
      ? (core.SIZE_PRESETS.highlighter[currentSizeKey] || 22)
      : (core.SIZE_PRESETS.stroke[currentSizeKey] || 4)

    if (tool === 'rect' || tool === 'ellipse') {
      const end = shiftKey ? core.constrainShapeEndpoint(start.x, start.y, curr.x, curr.y) : curr
      const rect = core.normalizeRect(start.x, start.y, end.x, end.y)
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
      const rect = core.normalizeRect(start.x, start.y, curr.x, curr.y)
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

  const isEventOnUI = target => {
    if (!target || typeof target.closest !== 'function') return false
    return Boolean(
      target.closest('#toolbar') ||
      target.closest('#sub-toolbar') ||
      target.closest('#mini-toolbar') ||
      target.closest('#text-editor')
    )
  }

  const clampPointToViewport = event => {
    const vp = getViewportBounds()
    return {
      x: core.clamp(event.clientX, 0, vp.width),
      y: core.clamp(event.clientY, 0, vp.height)
    }
  }

  // ==================== 宿主 IPC 生命周期监听 ====================

  api.onInit(async payload => {
    if (!payload) return
    if (payload.bounds) displayBounds = payload.bounds
    windowBounds = payload.windowBounds || displayBounds
    if (typeof payload.scaleFactor === 'number' && payload.scaleFactor > 0) {
      scaleFactor = payload.scaleFactor
    }
    if (payload.options && typeof payload.options === 'object') {
      options = Object.assign({}, options, payload.options)
    }

    applyOptionsToUI()
    syncBackdropGeometry()
    syncStageGeometry()

    // 将主进程传来的 PNG 二进制冻屏高效解码绘制到 backdrop
    const initStart = performance.now()
    const rawBytes = payload.pngBytes
    if (rawBytes && (rawBytes instanceof Uint8Array || ArrayBuffer.isView(rawBytes) || rawBytes instanceof ArrayBuffer)) {
      const bytes = rawBytes instanceof Uint8Array
        ? rawBytes
        : rawBytes instanceof ArrayBuffer
          ? new Uint8Array(rawBytes)
          : new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
      try {
        const blob = new Blob([bytes], { type: 'image/png' })
        const bitmap = await createImageBitmap(blob)
        try {
          pixelWidth = bitmap.width || payload.pixelWidth || Math.round(displayBounds.width * scaleFactor)
          pixelHeight = bitmap.height || payload.pixelHeight || Math.round(displayBounds.height * scaleFactor)
          backdrop.width = pixelWidth
          backdrop.height = pixelHeight
          bgCtx.clearRect(0, 0, pixelWidth, pixelHeight)
          bgCtx.drawImage(bitmap, 0, 0, pixelWidth, pixelHeight)
        } finally {
          bitmap.close()
        }

        // 抽样 5x5 网格核验 Canvas 实际渲染像素，排查极端硬件加速下解码后黑屏问题
        if (typeof api.reportDiag === 'function' && pixelWidth > 0 && pixelHeight > 0) {
          let sampledMaxChannel = 0
          let nonZeroSamples = 0
          const grid = 5
          for (let gy = 0; gy < grid; gy++) {
            const sy = Math.min(pixelHeight - 1, Math.floor(((gy + 0.5) * pixelHeight) / grid))
            for (let gx = 0; gx < grid; gx++) {
              const sx = Math.min(pixelWidth - 1, Math.floor(((gx + 0.5) * pixelWidth) / grid))
              const pxData = bgCtx.getImageData(sx, sy, 1, 1).data
              const localMax = Math.max(pxData[0] || 0, pxData[1] || 0, pxData[2] || 0)
              if (localMax > sampledMaxChannel) sampledMaxChannel = localMax
              if (localMax > 0) nonZeroSamples += 1
            }
          }
          const allBlackSample = nonZeroSamples === 0
          api.reportDiag(
            'init-rendered',
            {
              pixelWidth,
              pixelHeight,
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              dpr: window.devicePixelRatio || 1,
              pngBytes: bytes.byteLength,
              decodeMs: Math.round(performance.now() - initStart),
              sampledMaxChannel,
              nonZeroSamples,
              allBlackSample
            },
            allBlackSample ? 'warn' : 'info'
          )
        }
      } catch (err) {
        if (typeof api.reportDiag === 'function') {
          api.reportDiag('init-decode-error', {
            error: err && err.message ? err.message : String(err),
            pngBytes: bytes.byteLength
          }, 'warn')
        }
        showToast(err && err.message ? err.message : copy.unavailable, true, 5000)
      }
    } else {
      pixelWidth = payload.pixelWidth || Math.round(displayBounds.width * scaleFactor)
      pixelHeight = payload.pixelHeight || Math.round(displayBounds.height * scaleFactor)
      backdrop.width = pixelWidth
      backdrop.height = pixelHeight
      if (typeof api.reportDiag === 'function') {
        api.reportDiag('init-missing-png', {
          mode: options.mode,
          pixelWidth,
          pixelHeight,
          hasRawBytes: Boolean(rawBytes)
        }, options.mode === 'select-only' ? 'info' : 'warn')
      }
    }

    ready = true
    syncBackdropGeometry()
    renderStage()

    const initCursor = payload.initialCursor
    if (
      initCursor &&
      typeof initCursor.x === 'number' &&
      typeof initCursor.y === 'number' &&
      initCursor.x >= 0 &&
      initCursor.x < window.innerWidth &&
      initCursor.y >= 0 &&
      initCursor.y < window.innerHeight
    ) {
      pointerInside = true
      cursorPoint = { x: initCursor.x, y: initCursor.y }
      renderLoupe(initCursor.x, initCursor.y)
    }
  })

  if (typeof api.onClearSelection === 'function') {
    api.onClearSelection(() => {
      if (submitting || finished) return
      resetToIdle()
    })
  }

  // ==================== 按钮与属性条交互绑定 ====================

  toolGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-tool-group]')
    if (!btn || submitting) return
    toggleToolGroup(btn.getAttribute('data-tool-group'))
  })

  subVariantGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-variant]')
    if (!btn || submitting) return
    setActiveVariant(btn.getAttribute('data-variant'), false)
  })

  btnUndo.addEventListener('click', () => {
    if (submitting) return
    commitTextEditor()
    if (store.undo()) {
      selectedAnnotationId = null
      renderStage()
    }
  })

  btnRedo.addEventListener('click', () => {
    if (submitting) return
    commitTextEditor()
    if (store.redo()) {
      selectedAnnotationId = null
      renderStage()
    }
  })

  btnReselect.addEventListener('click', () => {
    if (submitting) return
    resetToIdle()
  })

  btnSave.addEventListener('click', () => {
    if (submitting || !options.allowSaveAs || options.mode === 'select-only') return
    submitSelection('save-as')
  })

  btnPin.addEventListener('click', () => {
    if (submitting || !options.allowPin || !options.showToolbar || options.mode === 'select-only') return
    submitSelection('pin')
  })

  btnOcr.addEventListener('click', () => {
    if (submitting || !options.allowOcr || !options.showToolbar || options.mode === 'select-only') return
    submitSelection('ocr')
  })

  btnCancel.addEventListener('click', cancelCapture)
  btnConfirm.addEventListener('click', () => {
    submitSelection(getPrimaryAction())
  })

  miniCancel.addEventListener('click', cancelCapture)
  miniConfirm.addEventListener('click', () => {
    submitSelection('confirm')
  })

  // 二级属性条事件委托
  document.getElementById('sub-size-group').addEventListener('click', event => {
    const btn = event.target.closest('button[data-size]')
    if (!btn) return
    currentSizeKey = btn.getAttribute('data-size') || 'm'
    document.querySelectorAll('#sub-size-group .size-btn').forEach(el => {
      el.classList.toggle('active', el === btn)
    })
    if (textEditState) {
      textEditor.style.fontSize = `${core.SIZE_PRESETS.font[currentSizeKey] || 20}px`
      resizeTextEditor()
    }
    if (activeTool === 'mosaic' && currentMosaicShape === 'brush') {
      updateBrushCursor(cursorPoint)
    }
  })

  subColorGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-color]')
    if (!btn) return
    currentColor = btn.getAttribute('data-color') || core.PRESET_COLORS[0]
    subColorGroup.querySelectorAll('.color-btn').forEach(el => {
      el.classList.toggle('active', el === btn)
    })
    if (textEditState) {
      textEditor.style.color = currentColor
    }
  })

  subFillGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-fill]')
    if (!btn) return
    currentFilled = btn.getAttribute('data-fill') === 'fill'
    subFillGroup.querySelectorAll('.mode-pill').forEach(el => {
      el.classList.toggle('active', el === btn)
    })
  })

  subMosaicGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-mosaic]')
    if (!btn) return
    currentMosaicMode = btn.getAttribute('data-mosaic') === 'blur' ? 'blur' : 'mosaic'
    subMosaicGroup.querySelectorAll('.mode-pill').forEach(el => {
      el.classList.toggle('active', el === btn)
    })
  })

  subMosaicShapeGroup.addEventListener('click', event => {
    const btn = event.target.closest('button[data-mosaic-shape]')
    if (!btn) return
    currentMosaicShape = btn.getAttribute('data-mosaic-shape') === 'brush' ? 'brush' : 'rect'
    subMosaicShapeGroup.querySelectorAll('.mode-pill').forEach(el => {
      el.classList.toggle('active', el === btn)
    })
    updateBrushCursor(cursorPoint)
  })

  // 内联文本编辑器 IME 安全监听
  textEditor.addEventListener('compositionstart', () => {
    imeComposing = true
  })
  textEditor.addEventListener('compositionend', () => {
    imeComposing = false
    resizeTextEditor()
  })
  textEditor.addEventListener('input', resizeTextEditor)
  textEditor.addEventListener('keydown', event => {
    if (event.isComposing || imeComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancelTextEditor()
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      event.stopPropagation()
      commitTextEditor()
    }
  })

  // ==================== 画布指针交互 ====================

  document.addEventListener('pointerdown', event => {
    if (finished || submitting) return

    // 悬停在浮动工具栏上时不触发画布手势，若正在文本编辑且点了按钮则先提交文字
    if (isEventOnUI(event.target)) {
      if (textEditState && !event.target.closest('#text-editor')) {
        commitTextEditor()
      }
      return
    }

    // 右键逻辑：文本编辑态取消文字；有选区且无标注退回 idle 重画；idle 态直接取消退出
    if (event.button === 2) {
      event.preventDefault()
      if (textEditState) {
        cancelTextEditor()
        return
      }
      if (hasValidSelection()) {
        if (!store.hasAnnotations()) {
          resetToIdle()
        } else if (activeTool) {
          setActiveVariant(null, false)
        }
      } else {
        cancelCapture()
      }
      return
    }

    if (event.button !== 0) return

    const pt = clampPointToViewport(event)
    cursorPoint = pt
    pointerInside = true

    if (textEditState) {
      commitTextEditor()
      return
    }

    // 情况 1：尚未建立选区 -> 开始拖拽新选区，并广播清空其他屏幕的旧选区
    if (!hasValidSelection()) {
      if (typeof api.notifySelectionStarted === 'function') {
        api.notifySelectionStarted()
      }
      dragMode = 'selecting'
      activePointerId = event.pointerId
      dragStart = pt
      selection = { x: Math.round(pt.x), y: Math.round(pt.y), width: 0, height: 0 }
      try { document.documentElement.setPointerCapture(activePointerId) } catch { /* 忽略非活动指针捕获异常 */ }
      renderStage()
      renderLoupe(pt.x, pt.y)
      return
    }

    // 情况 2：已激活标注工具
    if (activeTool) {
      const inSel =
        pt.x >= selection.x &&
        pt.x <= selection.x + selection.width &&
        pt.y >= selection.y &&
        pt.y <= selection.y + selection.height

      if (!inSel) return

      if (activeTool === 'text') {
        openTextEditor(pt.x, pt.y)
        return
      }

      if (activeTool === 'step') {
        const created = store.add({
          type: 'step',
          x: pt.x,
          y: pt.y,
          color: currentColor,
          radius: core.SIZE_PRESETS.step[currentSizeKey] || 15
        })
        if (created) selectedAnnotationId = created.id
        renderStage()
        return
      }

      if (activeTool === 'eraser') {
        dragMode = 'erasing'
        activePointerId = event.pointerId
        try { document.documentElement.setPointerCapture(activePointerId) } catch { /* 忽略非活动指针捕获异常 */ }
        if (store.eraseAt(pt, 8)) {
          selectedAnnotationId = null
          renderStage()
        }
        return
      }

      dragMode = 'annotating'
      activePointerId = event.pointerId
      dragStart = pt
      try { document.documentElement.setPointerCapture(activePointerId) } catch { /* 忽略非活动指针捕获异常 */ }

      if (activeTool === 'brush' || activeTool === 'highlighter') {
        const sw = activeTool === 'highlighter'
          ? (core.SIZE_PRESETS.highlighter[currentSizeKey] || 22)
          : (core.SIZE_PRESETS.stroke[currentSizeKey] || 4)
        draftAnnotation = {
          type: activeTool,
          points: [{ x: pt.x, y: pt.y }],
          color: currentColor,
          strokeWidth: sw,
          opacity: activeTool === 'highlighter' ? 0.35 : 1
        }
      } else if (activeTool === 'mosaic' && currentMosaicShape === 'brush') {
        draftAnnotation = {
          type: 'mosaic',
          shape: 'brush',
          mode: currentMosaicMode,
          points: [{ x: pt.x, y: pt.y }],
          strokeWidth: core.SIZE_PRESETS.mosaicBrush[currentSizeKey] || 28,
          blockSize: core.SIZE_PRESETS.mosaic[currentSizeKey] || 14
        }
      } else {
        draftAnnotation = buildDraftAnnotation(activeVariant, pt, pt, event.shiftKey)
      }
      renderStage()
      return
    }

    // 情况 3：选区调整态（无激活绘图工具）
    const hit = core.hitTestSelection(selection, pt, 8)
    if (options.allowResize && core.HIT_HANDLES.indexOf(hit) !== -1) {
      dragMode = 'resizing'
      resizeHandle = hit
      activePointerId = event.pointerId
      dragStart = pt
      dragOriginRect = { x: selection.x, y: selection.y, width: selection.width, height: selection.height }
      try { document.documentElement.setPointerCapture(activePointerId) } catch { /* 忽略非活动指针捕获异常 */ }
      renderLoupe(pt.x, pt.y)
      return
    }

    if (hit === 'move') {
      // 检测双击选区内部快速提交（避免误双击标注对象）
      const now = Date.now()
      const isDoubleClick =
        now - lastClickInfo.time <= 320 &&
        Math.hypot(pt.x - lastClickInfo.x, pt.y - lastClickInfo.y) <= 8
      lastClickInfo = { time: now, x: pt.x, y: pt.y }

      const hitAnn = core.hitTestAnnotation(store.getItems(), pt, 8)
      if (isDoubleClick && !hitAnn) {
        submitSelection(getPrimaryAction())
        return
      }

      if (hitAnn) {
        selectedAnnotationId = hitAnn.id
        dragMode = 'moving-annotation'
        activePointerId = event.pointerId
        dragStart = pt
        movingAnnOrigin = hitAnn
        movingAnnOffset = { dx: 0, dy: 0 }
        try { document.documentElement.setPointerCapture(activePointerId) } catch { /* 忽略非活动指针捕获异常 */ }
        renderStage()
        return
      }

      selectedAnnotationId = null
      if (options.allowResize) {
        dragMode = 'moving'
        activePointerId = event.pointerId
        dragStart = pt
        dragOriginRect = { x: selection.x, y: selection.y, width: selection.width, height: selection.height }
        try { document.documentElement.setPointerCapture(activePointerId) } catch { /* 忽略非活动指针捕获异常 */ }
      }
      renderStage()
      return
    }

    // 点击选区外部空白处取消标注选中态
    if (selectedAnnotationId) {
      selectedAnnotationId = null
      renderStage()
    }
  })

  document.addEventListener('pointermove', event => {
    if (finished || submitting) return
    const pt = clampPointToViewport(event)
    cursorPoint = pt
    pointerInside = true

    if (isEventOnUI(event.target) && !dragMode) {
      loupe.style.display = 'none'
      if (brushCursor) brushCursor.style.display = 'none'
      document.body.style.cursor = 'default'
      return
    }

    if (!dragMode) {
      updateCursorStyle(pt)
      renderLoupe(pt.x, pt.y)
      return
    }

    if (event.pointerId !== activePointerId) return

    const vp = getViewportBounds()

    if (dragMode === 'selecting' && dragStart) {
      selection = core.normalizeRect(dragStart.x, dragStart.y, pt.x, pt.y, vp)
      renderStage()
      renderLoupe(pt.x, pt.y)
      return
    }

    if (dragMode === 'moving' && dragOriginRect && dragStart) {
      selection = core.moveSelectionRect(dragOriginRect, pt.x - dragStart.x, pt.y - dragStart.y, vp)
      renderStage()
      return
    }

    if (dragMode === 'resizing' && dragOriginRect && dragStart && resizeHandle) {
      selection = core.resizeSelectionRect(
        dragOriginRect,
        resizeHandle,
        pt.x - dragStart.x,
        pt.y - dragStart.y,
        vp,
        event.shiftKey
      )
      renderStage()
      renderLoupe(pt.x, pt.y)
      return
    }

    if (dragMode === 'moving-annotation' && movingAnnOrigin && dragStart) {
      movingAnnOffset = { dx: pt.x - dragStart.x, dy: pt.y - dragStart.y }
      renderStage()
      return
    }

    if (dragMode === 'erasing') {
      if (store.eraseAt(pt, 8)) {
        selectedAnnotationId = null
        renderStage()
      }
      return
    }

    if (dragMode === 'annotating' && dragStart && activeTool) {
      if (
        activeTool === 'brush' ||
        activeTool === 'highlighter' ||
        (activeTool === 'mosaic' && currentMosaicShape === 'brush')
      ) {
        if (activeTool === 'mosaic' && currentMosaicShape === 'brush') {
          updateBrushCursor(pt)
        }
        if (draftAnnotation && Array.isArray(draftAnnotation.points)) {
          const last = draftAnnotation.points[draftAnnotation.points.length - 1]
          if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
            draftAnnotation.points.push({ x: pt.x, y: pt.y })
          }
        }
      } else {
        draftAnnotation = buildDraftAnnotation(activeVariant, dragStart, pt, event.shiftKey)
      }
      renderStage()
    }
  })

  const finishPointerGesture = event => {
    if (activePointerId !== null && event && event.pointerId !== activePointerId) return
    if (activePointerId !== null) {
      try { document.documentElement.releasePointerCapture(activePointerId) } catch { /* 忽略释放指针捕获异常 */ }
    }

    const prevMode = dragMode
    dragMode = null
    activePointerId = null

    if (prevMode === 'selecting') {
      dragStart = null
      if (!hasValidSelection()) {
        selection = null
        renderStage()
        renderLoupe(cursorPoint.x, cursorPoint.y)
        return
      }
      loupe.style.display = 'none'
      renderStage()
      // 选区完成后若为 autoFinishOnSelect 模式则立即提交
      if (!options.showToolbar && options.autoFinishOnSelect) {
        submitSelection('confirm')
      }
      return
    }

    if (prevMode === 'moving' || prevMode === 'resizing') {
      dragStart = null
      dragOriginRect = null
      resizeHandle = null
      loupe.style.display = 'none'
      renderStage()
      return
    }

    if (prevMode === 'moving-annotation') {
      if (movingAnnOrigin && (movingAnnOffset.dx !== 0 || movingAnnOffset.dy !== 0)) {
        store.moveAnnotation(movingAnnOrigin.id, movingAnnOffset.dx, movingAnnOffset.dy)
      }
      movingAnnOrigin = null
      movingAnnOffset = { dx: 0, dy: 0 }
      dragStart = null
      renderStage()
      return
    }

    if (prevMode === 'annotating') {
      if (draftAnnotation) {
        const added = store.add(draftAnnotation)
        if (added) selectedAnnotationId = added.id
      }
      draftAnnotation = null
      dragStart = null
      renderStage()
      return
    }

    if (prevMode === 'erasing') {
      renderStage()
    }
  }

  document.addEventListener('pointerup', finishPointerGesture)
  document.addEventListener('pointercancel', finishPointerGesture)

  document.addEventListener('pointerleave', () => {
    pointerInside = false
    if (brushCursor) brushCursor.style.display = 'none'
    if (!dragMode) {
      loupe.style.display = 'none'
    }
  })

  document.addEventListener('contextmenu', event => {
    event.preventDefault()
  })

  // ==================== 键盘快捷键监听 ====================

  const KEY_GROUP_MAP = {
    '1': 'shape',
    '2': 'line',
    '3': 'pen',
    '4': 'mosaic',
    '5': 'text',
    '6': 'step',
    '7': 'eraser'
  }

  const KEY_VARIANT_MAP = {
    r: () => 'rect',
    o: () => 'ellipse',
    a: () => lastArrowVariant,
    l: () => lastLineVariant,
    p: () => 'brush',
    h: () => 'highlighter',
    m: () => 'mosaic',
    t: () => 'text',
    n: () => 'step',
    e: () => 'eraser'
  }

  document.addEventListener('keydown', event => {
    if (finished || submitting) return
    if (textEditState) return // 文本编辑态交由 textarea 独占处理

    const ctrlOrMeta = event.ctrlKey || event.metaKey
    const keyLower = String(event.key || '').toLowerCase()

    if (event.key === 'Escape') {
      event.preventDefault()
      cancelCapture()
      return
    }

    if (event.key === 'Enter' && !event.isComposing && !imeComposing) {
      if (hasValidSelection()) {
        event.preventDefault()
        submitSelection(getPrimaryAction())
      }
      return
    }

    // 撤销 / 重做
    if (ctrlOrMeta && keyLower === 'z') {
      event.preventDefault()
      if (event.shiftKey) {
        if (store.redo()) {
          selectedAnnotationId = null
          renderStage()
        }
      } else {
        if (store.undo()) {
          selectedAnnotationId = null
          renderStage()
        }
      }
      return
    }
    if (ctrlOrMeta && keyLower === 'y') {
      event.preventDefault()
      if (store.redo()) {
        selectedAnnotationId = null
        renderStage()
      }
      return
    }

    // 另存为 Ctrl/⌘+S
    if (ctrlOrMeta && keyLower === 's') {
      if (hasValidSelection() && options.mode === 'capture' && options.allowSaveAs) {
        event.preventDefault()
        submitSelection('save-as')
      }
      return
    }

    // 贴图到屏幕 Ctrl/⌘+P
    if (ctrlOrMeta && keyLower === 'p') {
      if (hasValidSelection() && options.mode === 'capture' && options.showToolbar && options.allowPin) {
        event.preventDefault()
        submitSelection('pin')
      }
      return
    }

    // 识别文字并复制 Ctrl/⌘+O
    if (ctrlOrMeta && keyLower === 'o') {
      if (hasValidSelection() && options.mode === 'capture' && options.showToolbar && options.allowOcr) {
        event.preventDefault()
        submitSelection('ocr')
      }
      return
    }

    // Delete / Backspace 删除选中标注
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (selectedAnnotationId && store.deleteAnnotation(selectedAnnotationId)) {
        event.preventDefault()
        selectedAnnotationId = null
        renderStage()
      }
      return
    }

    // 方向键微调：有选中标注时微调标注；否则微调选区（Shift 10px，Alt 调右下边界）
    if (
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight'
    ) {
      const step = event.shiftKey ? 10 : 1
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0

      if (selectedAnnotationId && !event.altKey) {
        event.preventDefault()
        store.moveAnnotation(selectedAnnotationId, dx, dy)
        renderStage()
        return
      }
      if (hasValidSelection() && options.allowResize) {
        event.preventDefault()
        selection = core.nudgeSelectionRect(selection, dx, dy, event.altKey, getViewportBounds())
        renderStage()
      }
      return
    }

    // 单键工具切换（无修饰键且存在选区且允许标注）
    if (!ctrlOrMeta && !event.altKey && hasValidSelection() && options.allowAnnotate && options.mode === 'capture') {
      const mappedGroup = KEY_GROUP_MAP[keyLower]
      if (mappedGroup && getAllowedVariantsForGroup(mappedGroup).length > 0) {
        event.preventDefault()
        toggleToolGroup(mappedGroup)
        return
      }
      const variantResolver = KEY_VARIANT_MAP[keyLower]
      if (variantResolver) {
        const targetVariant = variantResolver()
        const meta = VARIANT_META[targetVariant]
        if (meta && getAllowedToolSet().has(meta.toolId)) {
          event.preventDefault()
          setActiveVariant(targetVariant, true)
        }
      }
    }
  })

  window.addEventListener('resize', () => {
    windowBounds = {
      x: Number.isFinite(window.screenX) ? window.screenX : displayBounds.x,
      y: Number.isFinite(window.screenY) ? window.screenY : displayBounds.y,
      width: window.innerWidth || displayBounds.width,
      height: window.innerHeight || displayBounds.height
    }
    syncBackdropGeometry()
    renderStage()
  })

  // 启动初始化并通知宿主就绪
  initStaticUI()
  applyOptionsToUI()
  syncStageGeometry()
  renderStage()

  if (typeof api.ready === 'function') {
    api.ready()
  }
})()
