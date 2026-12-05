import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import {
  computeToolbarWindowBounds,
  InteractiveScreenRecordOverlay,
  normalizeAndClampRecordRegion,
  SCREEN_RECORD_OVERLAY_CLEAR_SELECTION_CHANNEL,
  SCREEN_RECORD_OVERLAY_INIT_CHANNEL,
  SCREEN_RECORD_OVERLAY_STATE_CHANNEL,
  type RecordDisplayRegion,
  type RecordOverlayCreateWindowOptions,
  type RecordOverlayDisplayLike,
  type RecordOverlayHandlers,
  type RecordOverlayOpenOptions,
  type ScreenRecordOverlayEvent,
  type ScreenRecordOverlayWindow
} from '../../src/main/platform/screen-record-overlay.js'
import {
  SCREEN_CAPTURE_OVERLAY_URL,
  type CaptureDisplaySnapshot,
  type CaptureImageLike
} from '../../src/main/platform/screen-capture-overlay.js'
import type { ScreenRectangle } from '../../src/main/services/screen-service.js'

const FAKE_PRELOAD = path.resolve(process.cwd(), 'preload-stub.js')

function makePngBytes(extra: readonly number[] = [1, 2, 3]): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, ...extra])
}

function createFakeImage(width: number, height: number): CaptureImageLike {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    crop: () => {
      throw new Error('record overlay should not crop snapshot')
    },
    toPNG: () => Buffer.from(makePngBytes())
  }
}

interface FakeRecordWindow extends ScreenRecordOverlayWindow {
  role: 'overlay' | 'toolbar'
  nonce: string
  bounds: ScreenRectangle
  focusable: boolean
  destroyed: boolean
  shown: boolean
  shownInactive: boolean
  focused: boolean
  blurred: boolean
  blurCalls: number
  setFocusableCalls: boolean[]
  contentProtectionCalls: boolean[]
  alwaysOnTopCalls: Array<{ flag: boolean; level?: string | undefined; relativeLevel?: number | undefined }>
  setBoundsCalls: Array<{ bounds: ScreenRectangle; animate?: boolean | undefined }>
  ignoreMouseCalls: Array<{ ignore: boolean; options?: { forward?: boolean } | undefined }>
  url: string
  sent: Array<{ channel: string; payload: unknown }>
}

function createDisplay(overrides: Partial<RecordOverlayDisplayLike> = {}): RecordOverlayDisplayLike {
  return {
    id: overrides.id ?? 1,
    bounds: overrides.bounds ?? { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: overrides.workArea ?? { x: 0, y: 0, width: 1920, height: 1040 },
    scaleFactor: overrides.scaleFactor ?? 1.25
  }
}

function createSnapshotFromDisplay(display: RecordOverlayDisplayLike): CaptureDisplaySnapshot {
  const pw = Math.round(display.bounds.width * display.scaleFactor)
  const ph = Math.round(display.bounds.height * display.scaleFactor)
  return {
    displayId: display.id,
    bounds: { ...display.bounds },
    scaleFactor: display.scaleFactor,
    pixelWidth: pw,
    pixelHeight: ph,
    image: createFakeImage(pw, ph),
    pngBytes: makePngBytes([display.id & 0xff])
  }
}

function createHarness(config: {
  platform?: NodeJS.Platform
  displays?: RecordOverlayDisplayLike[]
  cursorPoint?: { x: number; y: number }
  selectTimeoutMs?: number
  screenPermission?: string
  onCaptureSnapshots?: () => void
} = {}) {
  const screenEvents = new EventEmitter()
  const displays = config.displays ?? [
    createDisplay({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }),
    createDisplay({ id: 2, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, workArea: { x: 1920, y: 0, width: 2560, height: 1400 }, scaleFactor: 1.5 })
  ]

  let readyHandler: ((event: ScreenRecordOverlayEvent, value: unknown) => void) | null = null
  let activeDisplayHandler: ((event: ScreenRecordOverlayEvent, value: unknown) => void) | null = null
  let passthroughHandler: ((event: ScreenRecordOverlayEvent, value: unknown) => void) | null = null
  let moveHandler: ((event: ScreenRecordOverlayEvent, value: unknown) => void) | null = null
  let actionHandler: ((event: ScreenRecordOverlayEvent, value: unknown) => void) | null = null

  const createdWindows: FakeRecordWindow[] = []
  let captureCount = 0

  const events: {
    armed: RecordDisplayRegion[]
    regions: RecordDisplayRegion[]
    audios: Array<{ systemAudio: boolean; microphone: boolean }>
    starts: number
    pauseToggles: number
    finishes: number
    cancels: number
    invalidated: string[]
  } = {
    armed: [],
    regions: [],
    audios: [],
    starts: 0,
    pauseToggles: 0,
    finishes: 0,
    cancels: 0,
    invalidated: []
  }

  const handlers: RecordOverlayHandlers = {
    onArm: region => { events.armed.push(region) },
    onRegion: region => { events.regions.push(region) },
    onAudio: audio => { events.audios.push(audio) },
    onStart: () => { events.starts++ },
    onPauseToggle: () => { events.pauseToggles++ },
    onFinish: () => { events.finishes++ },
    onCancel: () => { events.cancels++ },
    onDisplayInvalidated: reason => { events.invalidated.push(reason) }
  }

  const engine = new InteractiveScreenRecordOverlay(FAKE_PRELOAD, {
    platform: config.platform ?? 'win32',
    selectTimeoutMs: config.selectTimeoutMs ?? 5000,
    closeTimeoutMs: 100,
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0]!,
    getCursorPoint: () => config.cursorPoint ?? { x: 300, y: 200 },
    getScreenPermission: () => config.screenPermission ?? 'granted',
    screenEvents: screenEvents as unknown as typeof import('electron').screen,
    captureSnapshots: async () => {
      captureCount++
      config.onCaptureSnapshots?.()
      return displays.map(createSnapshotFromDisplay)
    },
    listenReady: cb => {
      readyHandler = cb
      return () => { readyHandler = null }
    },
    listenActiveDisplay: cb => {
      activeDisplayHandler = cb
      return () => { activeDisplayHandler = null }
    },
    listenPassthrough: cb => {
      passthroughHandler = cb
      return () => { passthroughHandler = null }
    },
    listenMove: cb => {
      moveHandler = cb
      return () => { moveHandler = null }
    },
    listenAction: cb => {
      actionHandler = cb
      return () => { actionHandler = null }
    },
    createWindow: (opts: RecordOverlayCreateWindowOptions) => {
      const emitter = new EventEmitter()
      const mainFrame = {}
      const sent: Array<{ channel: string; payload: unknown }> = []
      const win: FakeRecordWindow = {
        role: opts.role,
        nonce: opts.nonce,
        bounds: { ...opts.bounds },
        focusable: opts.focusable,
        destroyed: false,
        shown: false,
        shownInactive: false,
        focused: false,
        blurred: false,
        blurCalls: 0,
        setFocusableCalls: [],
        contentProtectionCalls: [],
        alwaysOnTopCalls: [],
        setBoundsCalls: [],
        ignoreMouseCalls: [],
        url: SCREEN_CAPTURE_OVERLAY_URL,
        sent,
        webContents: {
          id: createdWindows.length + 1,
          mainFrame,
          getURL: () => win.url,
          setZoomFactor: () => {},
          send: (channel: string, payload: unknown) => { sent.push({ channel, payload }) }
        },
        loadURL: async () => {},
        show: () => { win.shown = true },
        showInactive: () => { win.shownInactive = true },
        focus: () => { win.focused = true },
        blur: () => {
          win.blurred = true
          win.focused = false
          win.blurCalls++
        },
        isFocused: () => win.focused,
        setFocusable: (flag: boolean) => {
          win.focusable = flag
          win.setFocusableCalls.push(flag)
        },
        setIgnoreMouseEvents: (ignore: boolean, options?: { forward?: boolean }) => {
          win.ignoreMouseCalls.push({ ignore, options })
        },
        setContentProtection: (enable: boolean) => {
          win.contentProtectionCalls.push(enable)
        },
        setAlwaysOnTop: (flag: boolean, level?: string, relativeLevel?: number) => {
          win.alwaysOnTopCalls.push({ flag, level, relativeLevel })
        },
        setBounds: (bounds: ScreenRectangle, animate?: boolean) => {
          win.bounds = { ...bounds }
          win.setBoundsCalls.push({ bounds: { ...bounds }, animate })
        },
        getBounds: () => ({ ...win.bounds }),
        destroy: () => {
          if (!win.destroyed) {
            win.destroyed = true
            emitter.emit('closed')
          }
        },
        isDestroyed: () => win.destroyed,
        once: (event: string, listener: (...args: unknown[]) => void) => { emitter.once(event, listener) },
        removeListener: (event: string, listener: (...args: unknown[]) => void) => { emitter.removeListener(event, listener) }
      }
      createdWindows.push(win)
      return win
    }
  })

  const makeEvent = (win: FakeRecordWindow, override?: Partial<ScreenRecordOverlayEvent>): ScreenRecordOverlayEvent => ({
    sender: override?.sender ?? win.webContents,
    senderFrame: override?.senderFrame ?? win.webContents.mainFrame
  })

  return {
    engine,
    handlers,
    events,
    displays,
    screenEvents,
    createdWindows,
    getCaptureCount: () => captureCount,
    emitReady: (win: FakeRecordWindow, nonceOverride?: string) => {
      readyHandler?.(makeEvent(win), { nonce: nonceOverride ?? win.nonce })
    },
    emitActiveDisplay: (win: FakeRecordWindow, nonceOverride?: string) => {
      activeDisplayHandler?.(makeEvent(win), { nonce: nonceOverride ?? win.nonce })
    },
    emitPassthrough: (win: FakeRecordWindow, ignoreMouse: boolean, nonceOverride?: string) => {
      passthroughHandler?.(makeEvent(win), { nonce: nonceOverride ?? win.nonce, ignoreMouse })
    },
    emitMove: (win: FakeRecordWindow, dx: unknown, dy: unknown, nonceOverride?: string) => {
      moveHandler?.(makeEvent(win), { nonce: nonceOverride ?? win.nonce, dx, dy })
    },
    emitAction: (
      win: FakeRecordWindow,
      payload: Record<string, unknown>,
      eventOverride?: Partial<ScreenRecordOverlayEvent>
    ) => {
      actionHandler?.(makeEvent(win, eventOverride), { nonce: win.nonce, ...payload })
    }
  }
}

const BASE_OPTIONS: RecordOverlayOpenOptions = {
  mode: 'region',
  includeSystemAudio: true,
  includeMicrophone: false,
  locale: 'zh-CN'
}

describe('InteractiveScreenRecordOverlay 录屏遮罩与独立控制浮窗引擎', () => {
  it('region 模式：抓全屏快照、多屏单活动选区、arm 清除超时并关闭副屏、录制态主窗纯穿透(无 forward) + 独立不可聚焦小浮窗', async () => {
    const h = createHarness({ selectTimeoutMs: 60 })
    const session = await h.engine.openRecordOverlay(BASE_OPTIONS, h.handlers)
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(h.getCaptureCount(), 1, 'region 模式必须抓一次全屏冻屏')
    assert.equal(h.createdWindows.length, 2, '两块显示器各建一个全屏透明遮罩窗')

    const [win0, win1] = h.createdWindows as [FakeRecordWindow, FakeRecordWindow]
    assert.equal(win0.role, 'overlay')
    assert.equal(win1.role, 'overlay')
    // 建窗即开启内容保护，并在 show 前后两次 setBounds + screen-saver 置顶
    assert.deepEqual(win0.contentProtectionCalls, [true])
    assert.equal(win0.setBoundsCalls.length, 2)
    assert.equal(win0.alwaysOnTopCalls.length, 2)
    assert.equal(win0.alwaysOnTopCalls[0]!.level, 'screen-saver')
    assert.equal(win0.focused, true, '光标位于主屏时主屏获焦')
    assert.equal(win1.focused, false)

    // ready 握手校验 init payload
    h.emitReady(win0)
    assert.equal(win0.sent.length, 1)
    assert.equal(win0.sent[0]!.channel, SCREEN_RECORD_OVERLAY_INIT_CHANNEL)
    const init0 = win0.sent[0]!.payload as Record<string, unknown>
    assert.equal(init0.mode, 'record')
    assert.equal(init0.recordMode, 'region')
    assert.equal(init0.variant, 'overlay')
    assert.equal(init0.initialPhase, 'selecting')
    assert.ok(init0.pngBytes instanceof Uint8Array)

    // 多屏单活动选区：主屏开始框选 -> 副屏收到 clear-selection
    h.emitActiveDisplay(win0)
    assert.deepEqual(win1.sent, [
      { channel: SCREEN_RECORD_OVERLAY_CLEAR_SELECTION_CHANNEL, payload: { nonce: win1.nonce } }
    ])

    // selecting 态穿透请求必须被忽略
    h.emitPassthrough(win0, true)
    assert.equal(win0.ignoreMouseCalls.length, 0)

    // 用户框选完成上报 arm（附带略微越界宽度验证 clamp 与非法 scaleFactor 限幅）
    h.emitAction(win0, {
      action: 'arm',
      displayId: '1',
      scaleFactor: 9,
      localRect: { x: 100, y: 120, width: 800, height: 500 },
      globalRect: { x: 9999, y: 9999, width: 800, height: 500 }
    })

    // arm 必须立即关闭副屏、向主屏推送 armed 状态并回调 onArm
    assert.equal(win1.destroyed, true, 'arm 后必须关闭非选区屏遮罩')
    assert.equal(win0.destroyed, false)
    assert.equal(h.events.armed.length, 1)
    assert.deepEqual(h.events.armed[0], {
      displayId: '1',
      scaleFactor: 4,
      localRect: { x: 100, y: 120, width: 800, height: 500 },
      globalRect: { x: 100, y: 120, width: 800, height: 500 }
    })
    assert.equal(win0.sent.at(-1)?.channel, SCREEN_RECORD_OVERLAY_STATE_CHANNEL)
    assert.equal((win0.sent.at(-1)?.payload as Record<string, unknown>).state, 'armed')

    // 等待超过 selectTimeoutMs(60ms)，确认 arm 已清除超时不会误触发 onCancel
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(h.events.cancels, 0, 'arm 后 180s 超时必须被清除')

    // armed 态允许动态穿透（true 带 { forward: true }，false 取消穿透）
    h.emitPassthrough(win0, true)
    h.emitPassthrough(win0, false)
    assert.deepEqual(win0.ignoreMouseCalls, [
      { ignore: true, options: { forward: true } },
      { ignore: false, options: undefined }
    ])

    // armed 态调整选区与音频开关
    h.emitAction(win0, {
      action: 'region',
      displayId: '1',
      scaleFactor: 1,
      localRect: { x: 200, y: 150, width: 640, height: 360 },
      globalRect: { x: 200, y: 150, width: 640, height: 360 }
    })
    assert.equal(h.events.regions.length, 1)
    assert.deepEqual(h.events.regions[0]!.localRect, { x: 200, y: 150, width: 640, height: 360 })

    h.emitAction(win0, { action: 'audio', systemAudio: false, microphone: true })
    assert.deepEqual(h.events.audios, [{ systemAudio: false, microphone: true }])

    // 点击开始录制并上报工具栏锚点
    h.emitAction(win0, {
      action: 'start',
      toolbarAnchor: { x: 420, y: 520, width: 380, height: 42 }
    })
    assert.equal(h.events.starts, 1)

    // 主进程切入 countdown -> 全屏边框窗切纯穿透（零 forward），并创建独立不可聚焦控制浮窗
    session.setState({ state: 'countdown', countdown: 3 })
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(win0.blurred, true)
    assert.equal(win0.focusable, false)
    const lastIgnore = win0.ignoreMouseCalls.at(-1)
    assert.deepEqual(lastIgnore, { ignore: true, options: undefined }, '录制态边框窗必须纯穿透，严禁传 { forward: true }')

    // 录制态下渲染层若误发 passthrough: false 必须被主进程忽略
    const ignoreCountBefore = win0.ignoreMouseCalls.length
    h.emitPassthrough(win0, false)
    assert.equal(win0.ignoreMouseCalls.length, ignoreCountBefore)

    // 校验独立控制条小浮窗已创建且不可聚焦、开启内容保护、位置衔接 toolbarAnchor
    assert.equal(h.createdWindows.length, 3)
    const toolbarWin = h.createdWindows[2]!
    assert.equal(toolbarWin.role, 'toolbar')
    assert.equal(toolbarWin.focusable, false)
    assert.equal(toolbarWin.shownInactive, true)
    assert.deepEqual(toolbarWin.contentProtectionCalls, [true])

    // 独立小浮窗 ready 后下发 toolbar-only init 并补发当前状态
    h.emitReady(toolbarWin)
    assert.equal(toolbarWin.sent.length, 2)
    const toolbarInit = toolbarWin.sent[0]!.payload as Record<string, unknown>
    assert.equal(toolbarInit.variant, 'toolbar-only')
    assert.equal(toolbarInit.initialPhase, 'countdown')
    assert.equal(toolbarWin.sent[1]!.channel, SCREEN_RECORD_OVERLAY_STATE_CHANNEL)
    assert.equal((toolbarWin.sent[1]!.payload as Record<string, unknown>).countdown, 3)

    // 切入 recording / paused / finalizing
    session.setState({ state: 'recording', durationSec: 5 })
    h.emitAction(toolbarWin, { action: 'pause-toggle' })
    assert.equal(h.events.pauseToggles, 1)

    session.setState({ state: 'paused', durationSec: 5 })
    h.emitAction(toolbarWin, { action: 'finish' })
    assert.equal(h.events.finishes, 1)

    // finalizing 态忽略 cancel
    session.setState({ state: 'finalizing' })
    h.emitAction(toolbarWin, { action: 'cancel' })
    assert.equal(h.events.cancels, 0)

    await session.close()
    assert.equal(win0.destroyed, true)
    assert.equal(toolbarWin.destroyed, true)
  })

  it('fullscreen 模式：跳过冻屏，在 targetDisplayId 建单透明遮罩并直接进入 armed', async () => {
    const h = createHarness()
    const session = await h.engine.openRecordOverlay(
      { ...BASE_OPTIONS, mode: 'fullscreen', targetDisplayId: '2' },
      h.handlers
    )
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(h.getCaptureCount(), 0, 'fullscreen 模式严禁抓冻屏')
    assert.equal(h.createdWindows.length, 1)
    const win = h.createdWindows[0]!
    assert.equal(win.role, 'overlay')
    assert.deepEqual(win.bounds, { x: 1920, y: 0, width: 2560, height: 1440 })

    // 立即回调 onArm 返回整屏区域
    assert.equal(h.events.armed.length, 1)
    assert.deepEqual(h.events.armed[0], {
      displayId: '2',
      scaleFactor: 1.5,
      localRect: { x: 0, y: 0, width: 2560, height: 1440 },
      globalRect: { x: 1920, y: 0, width: 2560, height: 1440 }
    })

    // ready 下发 initialPhase: 'armed' 且不含 pngBytes
    h.emitReady(win)
    const initPayload = win.sent[0]!.payload as Record<string, unknown>
    assert.equal(initPayload.initialPhase, 'armed')
    assert.equal(initPayload.pngBytes, undefined)
    assert.deepEqual(initPayload.initialSelection, { x: 0, y: 0, width: 2560, height: 1440 })

    await session.close()
    assert.equal(win.destroyed, true)
  })

  it('window 模式：不抓冻屏、不建全屏遮罩，直接建独立控制浮窗进入 armed，开录后无缝切 focusable: false', async () => {
    const h = createHarness()
    const session = await h.engine.openRecordOverlay(
      { ...BASE_OPTIONS, mode: 'window', targetDisplayId: '1', avoidStealingFocus: false },
      h.handlers
    )
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(h.getCaptureCount(), 0, 'window 模式严禁抓冻屏')
    assert.equal(h.createdWindows.length, 1)
    const toolbarWin = h.createdWindows[0]!
    assert.equal(toolbarWin.role, 'toolbar')
    assert.equal(toolbarWin.focusable, true, 'armed 态且未设 avoidStealingFocus 时可聚焦支持 Enter/Esc')
    assert.equal(h.events.armed.length, 1)

    h.emitReady(toolbarWin)
    const initPayload = toolbarWin.sent[0]!.payload as Record<string, unknown>
    assert.equal(initPayload.variant, 'toolbar-only')
    assert.equal(initPayload.recordMode, 'window')
    assert.equal(initPayload.initialPhase, 'armed')

    // 开录后复用同一小浮窗并立刻 blur + focusable: false，不新建第二个窗口
    session.setState({ state: 'recording', durationSec: 0 })
    assert.equal(h.createdWindows.length, 1)
    assert.equal(toolbarWin.blurred, true)
    assert.equal(toolbarWin.focusable, false)
    assert.equal(toolbarWin.sent.at(-1)?.channel, SCREEN_RECORD_OVERLAY_STATE_CHANNEL)

    await session.close()
    assert.equal(toolbarWin.destroyed, true)

    // avoidStealingFocus: true 时连 armed 态也不聚焦
    const h2 = createHarness()
    const session2 = await h2.engine.openRecordOverlay(
      { ...BASE_OPTIONS, mode: 'window', avoidStealingFocus: true },
      h2.handlers
    )
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h2.createdWindows[0]!.focusable, false)
    assert.equal(h2.createdWindows[0]!.shownInactive, true)
    await session2.close()
  })

  it('window 模式携带 initialRegion：创建纯穿透不可聚焦边框窗 + 贴边独立控制条，并支持同屏与跨屏 updateRegion 刷新边框', async () => {
    const h = createHarness()
    const initialWindowRegion = {
      displayId: '1',
      scaleFactor: 1,
      localRect: { x: 200, y: 120, width: 960, height: 640 },
      globalRect: { x: 200, y: 120, width: 960, height: 640 }
    }
    const session = await h.engine.openRecordOverlay(
      {
        ...BASE_OPTIONS,
        mode: 'window',
        targetDisplayId: '1',
        initialRegion: initialWindowRegion,
        avoidStealingFocus: true
      },
      h.handlers
    )
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(h.getCaptureCount(), 0, 'window 模式严禁抓冻屏')
    assert.equal(h.createdWindows.length, 2, '应创建 1 个边框窗 + 1 个独立控制浮窗')
    const borderWin = h.createdWindows.find(w => w.role === 'overlay')!
    const toolbarWin = h.createdWindows.find(w => w.role === 'toolbar')!
    assert.ok(borderWin)
    assert.ok(toolbarWin)

    // 边框窗从创建起即纯穿透不可聚焦，且独立控制条遵循 avoidStealingFocus 不抢占目标窗口焦点
    assert.equal(borderWin.focusable, false)
    assert.equal(borderWin.shownInactive, true)
    assert.equal(borderWin.ignoreMouseCalls.at(-1)?.ignore, true)
    assert.equal(borderWin.ignoreMouseCalls.at(-1)?.options?.forward, undefined)
    assert.equal(toolbarWin.focusable, false)
    assert.equal(toolbarWin.shownInactive, true)
    // 控制条应定位在窗口下方外侧（y = 120 + 640 + 12 = 772）而非屏幕底端居中
    assert.equal(toolbarWin.getBounds().y, 772)

    // 边框窗就绪后收到 initialSelection 且 recordMode 为 window
    h.emitReady(borderWin)
    h.emitReady(toolbarWin)
    const borderInit = borderWin.sent[0]!.payload as Record<string, unknown>
    assert.equal(borderInit.variant, 'overlay')
    assert.equal(borderInit.recordMode, 'window')
    assert.deepEqual(borderInit.initialSelection, initialWindowRegion.localRect)

    // 待命态即使误发 passthrough=false 也不得取消 window 边框窗的纯穿透属性
    const ignoreCallsBefore = borderWin.ignoreMouseCalls.length
    h.emitPassthrough(borderWin, false)
    assert.equal(borderWin.ignoreMouseCalls.length, ignoreCallsBefore)

    // 同屏窗口移动：updateRegion 刷新边框选区并同步重定位尚未手动拖拽的控制条
    const movedSameDisplay = {
      displayId: '1',
      scaleFactor: 1,
      localRect: { x: 300, y: 150, width: 800, height: 500 },
      globalRect: { x: 300, y: 150, width: 800, height: 500 }
    }
    session.updateRegion?.(movedSameDisplay)
    const sameScreenUpdate = borderWin.sent.at(-1)!.payload as Record<string, unknown>
    assert.equal(borderWin.sent.at(-1)!.channel, SCREEN_RECORD_OVERLAY_STATE_CHANNEL)
    assert.deepEqual(sameScreenUpdate.selection, movedSameDisplay.localRect)
    assert.equal(toolbarWin.getBounds().y, 150 + 500 + 12)

    // 跨屏移动至副屏（display 2）：边框窗同步迁移 bounds 并推送新 displayId 与选区
    const movedToSecondDisplay = {
      displayId: '2',
      scaleFactor: 1.5,
      localRect: { x: 100, y: 80, width: 1000, height: 700 },
      globalRect: { x: 2020, y: 80, width: 1000, height: 700 }
    }
    session.updateRegion?.(movedToSecondDisplay)
    assert.deepEqual(borderWin.getBounds(), { x: 1920, y: 0, width: 2560, height: 1440 })
    const crossScreenUpdate = borderWin.sent.at(-1)!.payload as Record<string, unknown>
    assert.equal(crossScreenUpdate.displayId, '2')
    assert.deepEqual(crossScreenUpdate.selection, movedToSecondDisplay.localRect)

    // 进入录制再回退 armed：边框窗保持纯穿透且独立小浮窗不被销毁
    session.setState({ state: 'recording', durationSec: 0 })
    assert.equal(borderWin.ignoreMouseCalls.at(-1)?.ignore, true)
    assert.equal(toolbarWin.destroyed, false)
    session.setState({ state: 'armed' })
    assert.equal(borderWin.ignoreMouseCalls.at(-1)?.ignore, true)
    assert.equal(borderWin.focusable, false)
    assert.equal(toolbarWin.destroyed, false)

    await session.close()
    assert.equal(borderWin.destroyed, true)
    assert.equal(toolbarWin.destroyed, true)
  })

  it('录制态防焦点抖动：每秒推送 durationSec 不得重复触发 blur / setFocusable / setIgnoreMouseEvents / setAlwaysOnTop，且无焦点窗绝不调用 blur', async () => {
    // 1. window 模式携带 initialRegion + avoidStealingFocus：边框窗与工具条从始至终不聚焦、不调 blur
    const hWin = createHarness()
    const windowRegion: RecordDisplayRegion = {
      displayId: '1',
      scaleFactor: 1,
      localRect: { x: 200, y: 120, width: 960, height: 640 },
      globalRect: { x: 200, y: 120, width: 960, height: 640 }
    }
    const winSession = await hWin.engine.openRecordOverlay(
      {
        ...BASE_OPTIONS,
        mode: 'window',
        targetDisplayId: '1',
        initialRegion: windowRegion,
        avoidStealingFocus: true
      },
      hWin.handlers
    )
    await new Promise(resolve => setImmediate(resolve))
    const borderWin = hWin.createdWindows.find(w => w.role === 'overlay')!
    const toolbarWin = hWin.createdWindows.find(w => w.role === 'toolbar')!
    hWin.emitReady(borderWin)
    hWin.emitReady(toolbarWin)

    const borderTopBefore = borderWin.alwaysOnTopCalls.length
    const borderIgnoreBefore = borderWin.ignoreMouseCalls.length
    const toolbarTopBefore = toolbarWin.alwaysOnTopCalls.length

    // 模拟每秒 durationTimer 推送录制时长，并经历 paused -> recording -> finalizing
    for (let sec = 0; sec <= 5; sec++) {
      winSession.setState({ state: 'recording', durationSec: sec })
    }
    winSession.setState({ state: 'paused', durationSec: 5 })
    winSession.setState({ state: 'recording', durationSec: 6 })
    winSession.setState({ state: 'finalizing', durationSec: 6 })

    assert.equal(borderWin.blurCalls, 0, '纯穿透边框窗从未获焦，绝不能调用 blur 干扰目标窗口')
    assert.deepEqual(borderWin.setFocusableCalls, [], '纯穿透边框窗无需重复 setFocusable')
    assert.equal(borderWin.ignoreMouseCalls.length, borderIgnoreBefore, '纯穿透边框窗无需每秒重设 setIgnoreMouseEvents')
    assert.equal(borderWin.alwaysOnTopCalls.length, borderTopBefore, '纯穿透边框窗无需每秒重设 setAlwaysOnTop')

    assert.equal(toolbarWin.blurCalls, 0, 'avoidStealingFocus 控制条从未获焦，绝不能调用 blur 干扰目标窗口')
    assert.deepEqual(toolbarWin.setFocusableCalls, [], '不可聚焦控制条无需重复 setFocusable')
    assert.equal(toolbarWin.alwaysOnTopCalls.length, toolbarTopBefore, '不可聚焦控制条无需每秒重设 setAlwaysOnTop')
    // 仍必须正常把最新时长推送到渲染层
    assert.equal((toolbarWin.sent.at(-1)?.payload as Record<string, unknown>).state, 'finalizing')
    assert.equal((toolbarWin.sent.at(-1)?.payload as Record<string, unknown>).durationSec, 6)
    await winSession.close()

    // 2. fullscreen / region 模式：仅首次进入录制态切一次纯穿透，后续每秒刷时长零原生窗口调用；若遮罩已失焦则不调 blur
    const hFs = createHarness()
    const fsSession = await hFs.engine.openRecordOverlay(
      { ...BASE_OPTIONS, mode: 'fullscreen', targetDisplayId: '1' },
      hFs.handlers
    )
    await new Promise(resolve => setImmediate(resolve))
    const fsOverlay = hFs.createdWindows[0]!
    hFs.emitReady(fsOverlay)

    // 模拟用户先点击了外部窗口导致全屏遮罩已失去焦点，随后开始录制
    fsOverlay.focused = false
    fsSession.setState({ state: 'recording', durationSec: 0 })
    await new Promise(resolve => setImmediate(resolve))
    const fsToolbar = hFs.createdWindows[1]!
    hFs.emitReady(fsToolbar)

    assert.equal(fsOverlay.blurCalls, 0, '遮罩已无焦点时不应再调用 blur 误伤外部前台窗口')
    assert.deepEqual(fsOverlay.setFocusableCalls, [false], '首次切录制态仅调用一次 setFocusable(false)')
    const fsOverlayIgnoreAfterStart = fsOverlay.ignoreMouseCalls.length
    const fsOverlayTopAfterStart = fsOverlay.alwaysOnTopCalls.length
    const fsToolbarTopAfterStart = fsToolbar.alwaysOnTopCalls.length

    for (let sec = 1; sec <= 5; sec++) {
      fsSession.setState({ state: 'recording', durationSec: sec })
    }
    assert.equal(fsOverlay.blurCalls, 0)
    assert.deepEqual(fsOverlay.setFocusableCalls, [false])
    assert.equal(fsOverlay.ignoreMouseCalls.length, fsOverlayIgnoreAfterStart)
    assert.equal(fsOverlay.alwaysOnTopCalls.length, fsOverlayTopAfterStart)
    assert.equal(fsToolbar.blurCalls, 0)
    assert.deepEqual(fsToolbar.setFocusableCalls, [])
    assert.equal(fsToolbar.alwaysOnTopCalls.length, fsToolbarTopAfterStart)
    await fsSession.close()
  })

  it('moveWindow 拖拽独立控制浮窗并严格 clamp 在显示器范围内，拒绝非浮窗与非法增量', async () => {
    const h = createHarness()
    const session = await h.engine.openRecordOverlay(
      { ...BASE_OPTIONS, mode: 'window', targetDisplayId: '1' },
      h.handlers
    )
    await new Promise(resolve => setImmediate(resolve))
    const toolbarWin = h.createdWindows[0]!
    const initial = toolbarWin.getBounds()

    // 正常微移
    h.emitMove(toolbarWin, 40, -30)
    assert.deepEqual(toolbarWin.getBounds(), {
      x: initial.x + 40,
      y: initial.y - 30,
      width: initial.width,
      height: initial.height
    })

    // 极大正向超界 -> clamp 至右下角
    h.emitMove(toolbarWin, 5000, 5000)
    assert.deepEqual(toolbarWin.getBounds(), {
      x: 1920 - initial.width,
      y: 1080 - initial.height,
      width: initial.width,
      height: initial.height
    })

    // 极大负向超界 -> clamp 至左上角
    h.emitMove(toolbarWin, -5000, -5000)
    assert.deepEqual(toolbarWin.getBounds(), {
      x: 0,
      y: 0,
      width: initial.width,
      height: initial.height
    })

    // 非法 nonce 与超阈值增量（> 8192 / NaN）均忽略
    h.emitMove(toolbarWin, 100, 100, 'wrong-nonce')
    h.emitMove(toolbarWin, 9000, 10)
    h.emitMove(toolbarWin, Number.NaN, 10)
    assert.deepEqual(toolbarWin.getBounds(), { x: 0, y: 0, width: initial.width, height: initial.height })

    await session.close()
  })

  it('精细化显示器变更监听：忽略仅 workArea 变更与非目标屏变更，仅目标屏移除或 bounds/scaleFactor 改变时回调', async () => {
    const h = createHarness()
    const session = await h.engine.openRecordOverlay(
      { ...BASE_OPTIONS, mode: 'fullscreen', targetDisplayId: '1' },
      h.handlers
    )
    await new Promise(resolve => setImmediate(resolve))

    // 1. 目标屏仅 workArea 变更（如任务栏自动隐藏/弹出）-> 绝不误杀
    h.screenEvents.emit('display-metrics-changed', {}, {
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1
    }, ['workArea'])
    assert.deepEqual(h.events.invalidated, [])

    // 2. 非目标屏被移除或缩放变化 -> 不影响目标屏录制
    h.screenEvents.emit('display-removed', {}, { id: 2 })
    h.screenEvents.emit('display-metrics-changed', {}, {
      id: 2,
      bounds: { x: 1920, y: 0, width: 1280, height: 720 },
      scaleFactor: 2
    }, ['bounds', 'scaleFactor'])
    assert.deepEqual(h.events.invalidated, [])

    // 3. 目标屏 metrics 含 bounds 但实际值未变 -> 不误触发
    h.screenEvents.emit('display-metrics-changed', {}, {
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1
    }, ['bounds'])
    assert.deepEqual(h.events.invalidated, [])

    // 4. 目标屏分辨率实际变化 -> 精确触发 onDisplayInvalidated
    h.screenEvents.emit('display-metrics-changed', {}, {
      id: 1,
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
      scaleFactor: 1
    }, ['bounds'])
    assert.deepEqual(h.events.invalidated, ['display-metrics-changed'])
    await session.close()

    // 5. 目标屏被拔出 -> 触发 display-removed
    const h2 = createHarness()
    const session2 = await h2.engine.openRecordOverlay(
      { ...BASE_OPTIONS, mode: 'fullscreen', targetDisplayId: '2' },
      h2.handlers
    )
    h2.screenEvents.emit('display-removed', {}, { id: 2 })
    assert.deepEqual(h2.events.invalidated, ['display-removed'])
    await session2.close()
  })

  it('安全校验与容错：拒绝伪造 nonce/sender/senderFrame/URL、非法 rect、超时自动取消、平台/权限/busy/stop/AbortSignal', async () => {
    const h = createHarness({ selectTimeoutMs: 40 })
    const session = await h.engine.openRecordOverlay(BASE_OPTIONS, h.handlers)
    await new Promise(resolve => setImmediate(resolve))
    const win0 = h.createdWindows[0]!

    // 伪造 sender / senderFrame / URL / nonce 均被拒绝
    h.emitAction(win0, { action: 'arm', localRect: { x: 10, y: 10, width: 100, height: 100 } }, { sender: {} })
    h.emitAction(win0, { action: 'arm', localRect: { x: 10, y: 10, width: 100, height: 100 } }, { senderFrame: {} })
    win0.url = 'https://evil.example/'
    h.emitAction(win0, { action: 'arm', localRect: { x: 10, y: 10, width: 100, height: 100 } })
    win0.url = SCREEN_CAPTURE_OVERLAY_URL
    h.emitAction(win0, { nonce: 'forged-nonce', action: 'arm', localRect: { x: 10, y: 10, width: 100, height: 100 } })

    // 非法 rect（负值、零宽高、浮点、起点越界）全部拒绝
    for (const badRect of [
      { x: -1, y: 0, width: 100, height: 100 },
      { x: 0, y: 0, width: 0, height: 100 },
      { x: 1.5, y: 0, width: 100, height: 100 },
      { x: 1920, y: 0, width: 100, height: 100 }
    ]) {
      h.emitAction(win0, { action: 'arm', localRect: badRect })
    }
    assert.equal(h.events.armed.length, 0)

    // 并发 busy 拦截
    await assert.rejects(() => h.engine.openRecordOverlay(BASE_OPTIONS, h.handlers), { code: 'PLUGIN_BUSY' })

    // selecting 超时后自动关闭并触发 onCancel
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(h.events.cancels, 1)
    assert.equal(win0.destroyed, true)
    await session.close()

    // 平台与 macOS 权限校验
    const linux = createHarness({ platform: 'linux' })
    await assert.rejects(() => linux.engine.openRecordOverlay(BASE_OPTIONS, linux.handlers), { code: 'NOT_SUPPORTED' })

    for (const status of ['denied', 'restricted', 'not-determined']) {
      const mac = createHarness({ platform: 'darwin', screenPermission: status })
      await assert.rejects(() => mac.engine.openRecordOverlay(BASE_OPTIONS, mac.handlers), { code: 'PERMISSION_DENIED' })
      assert.equal(mac.getCaptureCount(), 0)
    }

    // AbortSignal 与 stop() 清理
    const ac = new AbortController()
    const abortH = createHarness()
    const abortSession = await abortH.engine.openRecordOverlay({ ...BASE_OPTIONS, mode: 'fullscreen' }, abortH.handlers, ac.signal)
    await new Promise(resolve => setImmediate(resolve))
    ac.abort()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(abortH.createdWindows[0]!.destroyed, true)
    await abortSession.close()

    const stopH = createHarness()
    await stopH.engine.openRecordOverlay({ ...BASE_OPTIONS, mode: 'fullscreen' }, stopH.handlers)
    await new Promise(resolve => setImmediate(resolve))
    await stopH.engine.stop()
    assert.equal(stopH.createdWindows[0]!.destroyed, true)
    await assert.rejects(() => stopH.engine.openRecordOverlay(BASE_OPTIONS, stopH.handlers), { code: 'CALLER_DESTROYED' })
  })

  it('纯函数校验：normalizeAndClampRecordRegion 与 computeToolbarWindowBounds 严格执行边界 clamp', () => {
    const display = createDisplay({
      id: 7,
      bounds: { x: 100, y: 50, width: 1920, height: 1080 },
      workArea: { x: 100, y: 50, width: 1920, height: 1040 },
      scaleFactor: 1.5
    })

    // 宽高略超右/下边时安全 clamp 到显示器内部
    const clamped = normalizeAndClampRecordRegion({ x: 1900, y: 1060, width: 50, height: 40 }, display, 0.2)
    assert.deepEqual(clamped, {
      displayId: '7',
      scaleFactor: 0.5,
      localRect: { x: 1900, y: 1060, width: 20, height: 20 },
      globalRect: { x: 2000, y: 1110, width: 20, height: 20 }
    })

    assert.equal(normalizeAndClampRecordRegion({ x: -1, y: 0, width: 10, height: 10 }, display), null)
    assert.equal(normalizeAndClampRecordRegion({ x: 1920, y: 0, width: 10, height: 10 }, display), null)

    // 工具栏锚点越界时严格 clamp 至 workArea 内
    const tbBounds = computeToolbarWindowBounds(display, clamped!, { x: -500, y: 5000, width: 380, height: 42 })
    assert.ok(tbBounds.x >= display.workArea.x)
    assert.ok(tbBounds.y >= display.workArea.y)
    assert.ok(tbBounds.x + tbBounds.width <= display.workArea.x + display.workArea.width)
    assert.ok(tbBounds.y + tbBounds.height <= display.workArea.y + display.workArea.height)
  })

  it('硬规则静态检查：screen-record-overlay.ts 透明建窗禁 backgroundColor 与 setFullScreen(true)，且前端无原生 select/input', () => {
    const overlayTsPath = [
      path.resolve(__dirname, '../../../src/main/platform/screen-record-overlay.ts'),
      path.resolve(__dirname, '../../src/main/platform/screen-record-overlay.ts'),
      path.resolve(process.cwd(), 'src/main/platform/screen-record-overlay.ts'),
      path.resolve(process.cwd(), 'electron-client/src/main/platform/screen-record-overlay.ts')
    ].find(candidate => fs.existsSync(candidate))
    assert.ok(overlayTsPath, '应能定位到 screen-record-overlay.ts')
    const tsSource = fs.readFileSync(overlayTsPath, 'utf8')
    assert.match(tsSource, /transparent:\s*true/)
    assert.doesNotMatch(tsSource, /backgroundColor\s*:/)
    assert.doesNotMatch(tsSource, /\.setFullScreen\s*\(/)

    const htmlPath = [
      path.resolve(__dirname, '../../../../frontend/public/platform/screen-capture-overlay.html'),
      path.resolve(__dirname, '../../../frontend/public/platform/screen-capture-overlay.html'),
      path.resolve(process.cwd(), '../frontend/public/platform/screen-capture-overlay.html'),
      path.resolve(process.cwd(), 'frontend/public/platform/screen-capture-overlay.html')
    ].find(candidate => fs.existsSync(candidate))
    assert.ok(htmlPath, '应能定位到 screen-capture-overlay.html')
    const htmlSource = fs.readFileSync(htmlPath, 'utf8')
    assert.match(htmlSource, /background:\s*transparent/)
    assert.match(htmlSource, /\.has-backdrop/)
    assert.match(htmlSource, /record-toolbar-only/)
    assert.match(htmlSource, /id="record-toolbar"/)
    assert.doesNotMatch(htmlSource, /<select[\s>]/i)
    assert.doesNotMatch(htmlSource, /<input[\s>]/i)
  })

  it('preload/main.ts 仅为合法 UUID 暴露冻结的 __ztoolsScreenRecordOverlay 桥并过滤非法参数', () => {
    const preloadPath = [
      path.resolve(__dirname, '../../../src/preload/main.ts'),
      path.resolve(__dirname, '../../src/preload/main.ts'),
      path.resolve(process.cwd(), 'src/preload/main.ts'),
      path.resolve(process.cwd(), 'electron-client/src/preload/main.ts')
    ].find(candidate => fs.existsSync(candidate))
    assert.ok(preloadPath, '应能定位到 electron-client/src/preload/main.ts')
    const fullSource = fs.readFileSync(preloadPath, 'utf8')
    const source = fullSource.slice(
      fullSource.indexOf('const screenRecordOverlayToken ='),
      fullSource.indexOf('// 跨平台贴图置顶窗（Pin to Screen）安全通道')
    )
    const code = ts.transpile(source, { target: ts.ScriptTarget.ES2022 })

    function runBridge(argv: string[]) {
      const exposed: Record<string, Record<string, (...args: unknown[]) => unknown>> = {}
      const sent: unknown[][] = []
      const listeners = new Map<string, Array<(event: unknown, payload: unknown) => void>>()
      vm.runInNewContext(code, {
        process: { argv },
        Number,
        Math,
        Array,
        Object,
        contextBridge: {
          exposeInMainWorld: (name: string, value: Record<string, (...args: unknown[]) => unknown>) => {
            exposed[name] = value
          }
        },
        ipcRenderer: {
          send: (...args: unknown[]) => { sent.push(args) },
          on: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
            const list = listeners.get(channel) ?? []
            list.push(listener)
            listeners.set(channel, list)
          },
          removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
            const list = listeners.get(channel) ?? []
            listeners.set(channel, list.filter(item => item !== listener))
          }
        }
      })
      return { exposed, sent, listeners }
    }

    assert.deepEqual(Object.keys(runBridge(['--ztools-screen-record-overlay=not-a-uuid']).exposed), [])

    const nonce = '12345678-abcd-1234-abcd-123456789abc'
    const env = runBridge([`--ztools-screen-record-overlay=${nonce}`])
    const api = env.exposed.__ztoolsScreenRecordOverlay!
    assert.ok(api)
    assert.ok(Object.isFrozen(api))
    assert.deepEqual(Object.keys(api), [
      'ready',
      'onInit',
      'onState',
      'onClearSelection',
      'notifySelectionStarted',
      'setPassthrough',
      'moveWindow',
      'recordAction'
    ])

    api.setPassthrough!(true)
    api.setPassthrough!('bad')
    api.moveWindow!(12.6, -8.4)
    api.moveWindow!(99999, 0)
    api.recordAction!({ action: 'start', toolbarAnchor: { x: 100, y: 200, width: 320, height: 42 } })
    api.recordAction!({ action: 'arm', localRect: { x: -5, y: 0, width: 10, height: 10 }, globalRect: { x: 0, y: 0, width: 10, height: 10 } })

    assert.deepEqual(JSON.parse(JSON.stringify(env.sent)), [
      ['ztools:screen-record-overlay-passthrough', { nonce, ignoreMouse: true }],
      ['ztools:screen-record-overlay-move', { nonce, dx: 13, dy: -8 }],
      ['ztools:screen-record-overlay-action', {
        nonce,
        action: 'start',
        toolbarAnchor: { x: 100, y: 200, width: 320, height: 42 }
      }]
    ])
  })
})
