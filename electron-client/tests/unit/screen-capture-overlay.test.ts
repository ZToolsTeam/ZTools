import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import {
  ANNOTATION_TOOL_IDS,
  captureAllDisplaySnapshots,
  InteractiveScreenCapture,
  SCREEN_CAPTURE_CLEAR_SELECTION_CHANNEL,
  SCREEN_CAPTURE_INIT_CHANNEL,
  SCREEN_CAPTURE_OVERLAY_URL,
  type CaptureDisplaySnapshot,
  type CaptureImageLike,
  type InteractiveCaptureOptions,
  type ScreenCaptureOverlayEvent,
  type ScreenCaptureSubmitReply
} from '../../src/main/platform/screen-capture-overlay.js'
import { inspectCaptureImage } from '../../src/main/platform/common/capture-diagnostics.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import { MediaOcrHostPluginHandler } from '../../src/main/services/host-plugins/media-ocr-host.js'
import type { HostPluginContext } from '../../src/main/services/host-plugins/shared-utils.js'
import type { ScreenRectangle } from '../../src/main/services/screen-service.js'

const FAKE_PRELOAD = path.resolve(process.cwd(), 'preload-stub.js')

/** 构造带有效 PNG 8 字节魔数的测试字节流 */
function makePngBytes(extra: readonly number[] = [0, 0, 0, 1]): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, ...extra])
}

function createFakeImage(options: {
  width: number
  height: number
  empty?: boolean | undefined
  onCrop?: ((rect: ScreenRectangle) => void) | undefined
  croppedPng?: Buffer | undefined
  croppedEmpty?: boolean | undefined
}): CaptureImageLike {
  return {
    isEmpty: () => options.empty === true,
    getSize: () => ({ width: options.width, height: options.height }),
    crop: (rect: ScreenRectangle) => {
      options.onCrop?.(rect)
      return {
        isEmpty: () => options.croppedEmpty === true,
        getSize: () => ({ width: rect.width, height: rect.height }),
        crop: () => {
          throw new Error('unexpected nested crop')
        },
        toPNG: () => options.croppedPng ?? Buffer.from(makePngBytes([1, 2, 3, 4]))
      }
    },
    toPNG: () => Buffer.from(makePngBytes([9, 9, 9]))
  }
}

const DEFAULT_CAPTURE_OPTIONS: InteractiveCaptureOptions = {
  mode: 'capture',
  showToolbar: true,
  autoFinishOnSelect: false,
  allowResize: true,
  allowAnnotate: true,
  copyToClipboard: true,
  allowSaveAs: true
}

function createHarness(config: {
  platform?: NodeJS.Platform
  snapshots?: CaptureDisplaySnapshot[]
  timeoutMs?: number
  cursorPoint?: { x: number; y: number }
  screenPermission?: string
  decodeImage?: (buf: Buffer) => { isEmpty(): boolean; getSize(): { width: number; height: number } }
  onCaptureSnapshots?: () => void
  onCrop?: (rect: ScreenRectangle) => void
  loadUrlThrows?: boolean
} = {}) {
  const screenEvents = new EventEmitter()
  let readyHandler: ((event: ScreenCaptureOverlayEvent, value: unknown) => void) | null = null
  let activeDisplayHandler: ((event: ScreenCaptureOverlayEvent, value: unknown) => void) | null = null
  let cancelHandler: ((event: ScreenCaptureOverlayEvent, value: unknown) => void) | null = null
  let diagHandler: ((event: ScreenCaptureOverlayEvent, value: unknown) => void) | null = null
  let submitHandler: ((event: ScreenCaptureOverlayEvent, value: unknown) => Promise<ScreenCaptureSubmitReply> | ScreenCaptureSubmitReply) | null = null

  const createdWindows: Array<{
    nonce: string
    bounds: ScreenRectangle
    destroyed: boolean
    shown: boolean
    focused: boolean
    url: string
    sent: Array<{ channel: string; payload: unknown }>
    webContents: {
      id: number
      mainFrame: object
      getURL: () => string
      setZoomFactor: (v: number) => void
      send: (channel: string, payload: unknown) => void
    }
    loadURL: () => Promise<void>
    show: () => void
    focus: () => void
    destroy: () => void
    isDestroyed: () => boolean
    getBounds: () => ScreenRectangle
    once: (event: string, listener: (...args: unknown[]) => void) => void
    removeListener: (event: string, listener: (...args: unknown[]) => void) => void
  }> = []

  const snapshots: CaptureDisplaySnapshot[] = config.snapshots ?? [
    {
      displayId: 101,
      bounds: { x: 100, y: 50, width: 1920, height: 1080 },
      scaleFactor: 1.5,
      pixelWidth: 2880,
      pixelHeight: 1620,
      image: createFakeImage({ width: 2880, height: 1620, onCrop: config.onCrop }),
      pngBytes: makePngBytes([10, 20])
    }
  ]

  const engine = new InteractiveScreenCapture(FAKE_PRELOAD, {
    platform: config.platform ?? 'win32',
    timeoutMs: config.timeoutMs ?? 5000,
    closeTimeoutMs: 200,
    screenEvents: screenEvents as unknown as typeof import('electron').screen,
    getCursorPoint: () => config.cursorPoint ?? { x: 300, y: 200 },
    getScreenPermission: () => config.screenPermission ?? 'granted',
    createNativeImage: config.decodeImage ?? (() => ({
      isEmpty: () => false,
      getSize: () => ({ width: 300, height: 180 })
    })),
    captureSnapshots: async () => {
      config.onCaptureSnapshots?.()
      return snapshots
    },
    listenReady: cb => {
      readyHandler = cb
      return () => { readyHandler = null }
    },
    listenActiveDisplay: cb => {
      activeDisplayHandler = cb
      return () => { activeDisplayHandler = null }
    },
    listenCancel: cb => {
      cancelHandler = cb
      return () => { cancelHandler = null }
    },
    listenDiag: cb => {
      diagHandler = cb
      return () => { diagHandler = null }
    },
    handleSubmit: cb => {
      submitHandler = cb
      return () => { submitHandler = null }
    },
    createWindow: (bounds, nonce) => {
      const emitter = new EventEmitter()
      const mainFrame = {}
      const sent: Array<{ channel: string; payload: unknown }> = []
      const win = {
        nonce,
        bounds: { ...bounds },
        destroyed: false,
        shown: false,
        focused: false,
        url: SCREEN_CAPTURE_OVERLAY_URL,
        sent,
        webContents: {
          id: createdWindows.length + 1,
          mainFrame,
          getURL: () => win.url,
          setZoomFactor: () => {},
          send: (channel: string, payload: unknown) => { sent.push({ channel, payload }) }
        },
        loadURL: async () => {
          if (config.loadUrlThrows) throw new Error('load failed')
        },
        show: () => { win.shown = true },
        focus: () => { win.focused = true },
        destroy: () => {
          if (!win.destroyed) {
            win.destroyed = true
            emitter.emit('closed')
          }
        },
        isDestroyed: () => win.destroyed,
        getBounds: () => ({ ...win.bounds }),
        once: (event: string, listener: (...args: unknown[]) => void) => { emitter.once(event, listener) },
        removeListener: (event: string, listener: (...args: unknown[]) => void) => { emitter.removeListener(event, listener) }
      }
      createdWindows.push(win)
      return win
    }
  })

  return {
    engine,
    screenEvents,
    createdWindows,
    emitReady: (winIndex = 0, nonceOverride?: string, eventOverride?: Partial<ScreenCaptureOverlayEvent>) => {
      const win = createdWindows[winIndex]!
      readyHandler?.(
        {
          sender: eventOverride?.sender ?? win.webContents,
          senderFrame: eventOverride?.senderFrame ?? win.webContents.mainFrame
        },
        { nonce: nonceOverride ?? win.nonce }
      )
    },
    emitActiveDisplay: (winIndex = 0, nonceOverride?: string) => {
      const win = createdWindows[winIndex]!
      activeDisplayHandler?.(
        { sender: win.webContents, senderFrame: win.webContents.mainFrame },
        { nonce: nonceOverride ?? win.nonce }
      )
    },
    emitCancel: (winIndex = 0, nonceOverride?: string) => {
      const win = createdWindows[winIndex]!
      cancelHandler?.(
        { sender: win.webContents, senderFrame: win.webContents.mainFrame },
        { nonce: nonceOverride ?? win.nonce }
      )
    },
    emitDiag: (payload: Record<string, unknown>, winIndex = 0, nonceOverride?: string) => {
      const win = createdWindows[winIndex]!
      diagHandler?.(
        { sender: win.webContents, senderFrame: win.webContents.mainFrame },
        { nonce: nonceOverride ?? win.nonce, ...payload }
      )
    },
    invokeSubmit: async (
      value: unknown,
      winIndex = 0,
      eventOverride?: Partial<ScreenCaptureOverlayEvent>
    ): Promise<ScreenCaptureSubmitReply> => {
      const win = createdWindows[winIndex]!
      assert.ok(submitHandler, 'submit handler must be registered')
      return await submitHandler(
        {
          sender: eventOverride?.sender ?? win.webContents,
          senderFrame: eventOverride?.senderFrame ?? win.webContents.mainFrame
        },
        value
      )
    }
  }
}

describe('InteractiveScreenCapture 冻屏交互式截图引擎', () => {
  it('无标注直裁：按物理缩放比例精确裁剪并转换全局坐标，完成后销毁全部窗口', async () => {
    const croppedRects: ScreenRectangle[] = []
    const h = createHarness({ onCrop: rect => croppedRects.push(rect) })
    const promise = h.engine.capture({ ...DEFAULT_CAPTURE_OPTIONS, tools: ['rect', 'arrow'] })
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(h.createdWindows.length, 1)
    const win = h.createdWindows[0]!
    assert.equal(win.shown, true)
    assert.equal(win.focused, true)

    // 校验 ready 握手下发 init payload
    h.emitReady(0)
    assert.equal(win.sent.length, 1)
    assert.equal(win.sent[0]!.channel, SCREEN_CAPTURE_INIT_CHANNEL)
    const initPayload = win.sent[0]!.payload as Record<string, unknown>
    assert.equal(initPayload.nonce, win.nonce)
    assert.equal(initPayload.displayId, 101)
    assert.equal(initPayload.scaleFactor, 1.5)
    assert.equal(initPayload.pixelWidth, 2880)
    assert.equal(initPayload.pixelHeight, 1620)
    assert.ok(initPayload.pngBytes instanceof Uint8Array)
    assert.deepEqual(initPayload.initialCursor, { x: 200, y: 150 })
    assert.deepEqual((initPayload.options as Record<string, unknown>).tools, ['rect', 'arrow'])

    // 提交局部选区 (10, 20, 200, 100)，在 1.5x 下物理裁剪应为 (15, 30, 300, 150)
    const reply = await h.invokeSubmit({
      nonce: win.nonce,
      rect: { x: 10, y: 20, width: 200, height: 100 },
      action: 'copy',
      annotated: false
    })
    assert.deepEqual(reply, { ok: true })

    const outcome = await promise
    assert.ok(outcome)
    assert.deepEqual(outcome.rect, { x: 110, y: 70, width: 200, height: 100 })
    assert.equal(outcome.displayId, 101)
    assert.equal(outcome.scaleFactor, 1.5)
    assert.equal(outcome.action, 'copy')
    assert.equal(outcome.annotated, false)
    assert.equal(outcome.pixelWidth, 300)
    assert.equal(outcome.pixelHeight, 150)
    assert.ok(Buffer.isBuffer(outcome.pngBuffer) && outcome.pngBuffer.length > 0)
    assert.deepEqual(croppedRects, [{ x: 15, y: 30, width: 300, height: 150 }])
    assert.equal(win.destroyed, true)
  })

  it('有标注 PNG 回传：校验魔数与解码尺寸后原样返回，且不调用原始快照 crop', async () => {
    let cropCalled = 0
    const h = createHarness({
      onCrop: () => { cropCalled++ },
      decodeImage: () => ({ isEmpty: () => false, getSize: () => ({ width: 420, height: 240 }) })
    })
    const promise = h.engine.capture(DEFAULT_CAPTURE_OPTIONS)
    await new Promise(resolve => setImmediate(resolve))

    const win = h.createdWindows[0]!
    const annotatedPng = makePngBytes([0x11, 0x22, 0x33, 0x44])
    const reply = await h.invokeSubmit({
      nonce: win.nonce,
      rect: { x: 0, y: 0, width: 210, height: 120 },
      action: 'save-as',
      annotated: true,
      pngBytes: annotatedPng
    })
    assert.deepEqual(reply, { ok: true })

    const outcome = await promise
    assert.ok(outcome)
    assert.equal(cropCalled, 0)
    assert.equal(outcome.annotated, true)
    assert.equal(outcome.action, 'save-as')
    assert.equal(outcome.pixelWidth, 420)
    assert.equal(outcome.pixelHeight, 240)
    assert.deepEqual(outcome.pngBuffer, Buffer.from(annotatedPng))
    assert.equal(win.destroyed, true)
  })

  it('拦截非法标注 PNG（错误魔数、超 32 MiB、解码为空、像素超 32M），返回 ok:false 且不静默结束会话', async () => {
    let decodeMode: 'ok' | 'empty' | 'oversize' = 'ok'
    const h = createHarness({
      decodeImage: () => {
        if (decodeMode === 'empty') return { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }
        if (decodeMode === 'oversize') return { isEmpty: () => false, getSize: () => ({ width: 10000, height: 4000 }) }
        return { isEmpty: () => false, getSize: () => ({ width: 100, height: 100 }) }
      }
    })
    const promise = h.engine.capture(DEFAULT_CAPTURE_OPTIONS)
    await new Promise(resolve => setImmediate(resolve))
    const win = h.createdWindows[0]!
    const validRect = { x: 10, y: 10, width: 100, height: 80 }

    // 1. 缺少 pngBytes
    const r1 = await h.invokeSubmit({ nonce: win.nonce, rect: validRect, action: 'confirm', annotated: true })
    assert.equal(r1.ok, false)

    // 2. 非法 PNG 魔数（伪装 JPEG 头）
    const r2 = await h.invokeSubmit({
      nonce: win.nonce,
      rect: validRect,
      action: 'confirm',
      annotated: true,
      pngBytes: new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46])
    })
    assert.equal(r2.ok, false)

    // 3. 长度超过 32 MiB
    const oversized = new Uint8Array(32 * 1024 * 1024 + 1)
    oversized.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    const r3 = await h.invokeSubmit({
      nonce: win.nonce,
      rect: validRect,
      action: 'confirm',
      annotated: true,
      pngBytes: oversized
    })
    assert.equal(r3.ok, false)

    // 4. nativeImage 解码为空
    decodeMode = 'empty'
    const r4 = await h.invokeSubmit({
      nonce: win.nonce,
      rect: validRect,
      action: 'confirm',
      annotated: true,
      pngBytes: makePngBytes([1, 2])
    })
    assert.equal(r4.ok, false)

    // 5. 像素总数 > 32 * 1024 * 1024 (10000 * 4000 = 40M)
    decodeMode = 'oversize'
    const r5 = await h.invokeSubmit({
      nonce: win.nonce,
      rect: validRect,
      action: 'confirm',
      annotated: true,
      pngBytes: makePngBytes([1, 2])
    })
    assert.equal(r5.ok, false)

    // 会话必须仍然存活，最后正常取消
    assert.equal(win.destroyed, false)
    h.emitCancel(0)
    assert.equal(await promise, undefined)
    assert.equal(win.destroyed, true)
  })

  it('拦截非法 sender、伪造 nonce、非法 URL、非法 action 与越界/非整数选区', async () => {
    const h = createHarness()
    const promise = h.engine.capture(DEFAULT_CAPTURE_OPTIONS)
    await new Promise(resolve => setImmediate(resolve))
    const win = h.createdWindows[0]!
    const validRect = { x: 0, y: 0, width: 100, height: 100 }

    // 伪造 sender
    const badSender = await h.invokeSubmit(
      { nonce: win.nonce, rect: validRect, action: 'confirm', annotated: false },
      0,
      { sender: {} }
    )
    assert.equal(badSender.ok, false)

    // 伪造 senderFrame（子 frame 注入）
    const badFrame = await h.invokeSubmit(
      { nonce: win.nonce, rect: validRect, action: 'confirm', annotated: false },
      0,
      { senderFrame: {} }
    )
    assert.equal(badFrame.ok, false)

    // 导航到非预期 URL
    win.url = 'https://evil.example/'
    const badUrl = await h.invokeSubmit({ nonce: win.nonce, rect: validRect, action: 'confirm', annotated: false })
    assert.equal(badUrl.ok, false)
    win.url = SCREEN_CAPTURE_OVERLAY_URL

    // 伪造 nonce
    const badNonce = await h.invokeSubmit({ nonce: 'forged-nonce', rect: validRect, action: 'confirm', annotated: false })
    assert.equal(badNonce.ok, false)

    // 非法 action
    const badAction = await h.invokeSubmit({ nonce: win.nonce, rect: validRect, action: 'delete', annotated: false })
    assert.equal(badAction.ok, false)

    // 越界、负坐标、零尺寸、浮点选区
    for (const badRect of [
      { x: -1, y: 0, width: 100, height: 100 },
      { x: 0, y: 0, width: 0, height: 100 },
      { x: 1900, y: 0, width: 30, height: 100 },
      { x: 0, y: 1000, width: 100, height: 100 },
      { x: 1.5, y: 0, width: 100, height: 100 }
    ]) {
      const res = await h.invokeSubmit({ nonce: win.nonce, rect: badRect, action: 'confirm', annotated: false })
      assert.equal(res.ok, false)
    }

    // 伪造 nonce 的 cancel 必须被忽略
    h.emitCancel(0, 'wrong-nonce')
    assert.equal(win.destroyed, false)

    // 合法取消
    h.emitCancel(0)
    assert.equal(await promise, undefined)
  })

  it('select-only 模式不裁剪图片，直接返回全局坐标与显示器元数据', async () => {
    let cropCalled = 0
    const h = createHarness({ onCrop: () => { cropCalled++ } })
    const promise = h.engine.capture({
      mode: 'select-only',
      showToolbar: false,
      autoFinishOnSelect: true,
      allowResize: true,
      allowAnnotate: false,
      copyToClipboard: false,
      allowSaveAs: false
    })
    await new Promise(resolve => setImmediate(resolve))
    const win = h.createdWindows[0]!

    const reply = await h.invokeSubmit({
      nonce: win.nonce,
      rect: { x: 50, y: 60, width: 320, height: 180 },
      action: 'copy',
      annotated: false
    })
    assert.deepEqual(reply, { ok: true })

    const outcome = await promise
    assert.ok(outcome)
    assert.equal(cropCalled, 0)
    assert.deepEqual(outcome.rect, { x: 150, y: 110, width: 320, height: 180 })
    assert.equal(outcome.displayId, 101)
    assert.equal(outcome.scaleFactor, 1.5)
    assert.equal(outcome.action, 'confirm')
    assert.equal(outcome.annotated, false)
    assert.equal(outcome.pngBuffer, undefined)
  })

  it('多屏单活动选区：某屏开始框选时向其余屏发送 clear-selection，且光标所在屏获得聚焦', async () => {
    const snapshots: CaptureDisplaySnapshot[] = [
      {
        displayId: 1,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1,
        pixelWidth: 1920,
        pixelHeight: 1080,
        image: createFakeImage({ width: 1920, height: 1080 }),
        pngBytes: makePngBytes([1])
      },
      {
        displayId: 2,
        bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
        scaleFactor: 2,
        pixelWidth: 5120,
        pixelHeight: 2880,
        image: createFakeImage({ width: 5120, height: 2880 }),
        pngBytes: makePngBytes([2])
      }
    ]
    const h = createHarness({ snapshots, cursorPoint: { x: 2200, y: 300 } })
    const promise = h.engine.capture(DEFAULT_CAPTURE_OPTIONS)
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(h.createdWindows.length, 2)
    const [win0, win1] = h.createdWindows
    assert.equal(win0!.focused, false)
    assert.equal(win1!.focused, true, '光标所在的副屏必须获得聚焦')

    // 副屏开始框选 -> 主屏必须收到 clear-selection，副屏自身不收
    h.emitActiveDisplay(1)
    assert.deepEqual(win0!.sent, [
      { channel: SCREEN_CAPTURE_CLEAR_SELECTION_CHANNEL, payload: { nonce: win0!.nonce } }
    ])
    assert.deepEqual(win1!.sent, [])

    h.emitCancel(1)
    assert.equal(await promise, undefined)
    assert.equal(win0!.destroyed, true)
    assert.equal(win1!.destroyed, true)
  })

  it('AbortSignal、超时、显示器变更、并发 busy、stop() 与非支持平台均按契约 Fail-Fast 并回收窗口', async () => {
    // 1. 不支持的平台
    const linux = createHarness({ platform: 'linux' })
    await assert.rejects(() => linux.engine.capture(DEFAULT_CAPTURE_OPTIONS), { code: 'NOT_SUPPORTED' })

    // 2. AbortSignal 中止
    const abortHarness = createHarness()
    const ac = new AbortController()
    const abortPromise = abortHarness.engine.capture(DEFAULT_CAPTURE_OPTIONS, ac.signal)
    await new Promise(resolve => setImmediate(resolve))
    ac.abort()
    await assert.rejects(() => abortPromise, { code: 'CALLER_DESTROYED' })
    assert.equal(abortHarness.createdWindows[0]!.destroyed, true)

    // 3. 超时
    const timeoutHarness = createHarness({ timeoutMs: 30 })
    const timeoutPromise = timeoutHarness.engine.capture(DEFAULT_CAPTURE_OPTIONS)
    await assert.rejects(() => timeoutPromise, { code: 'REQUEST_TIMEOUT' })
    assert.equal(timeoutHarness.createdWindows[0]!.destroyed, true)

    // 4. 显示器热插拔/缩放变化
    const displayHarness = createHarness()
    const displayPromise = displayHarness.engine.capture(DEFAULT_CAPTURE_OPTIONS)
    await new Promise(resolve => setImmediate(resolve))
    displayHarness.screenEvents.emit('display-metrics-changed')
    await assert.rejects(() => displayPromise, { code: 'SCREEN_ERROR' })
    assert.equal(displayHarness.createdWindows[0]!.destroyed, true)

    // 5. 并发 busy 保护与 stop() 排空
    const busyHarness = createHarness()
    const first = busyHarness.engine.capture(DEFAULT_CAPTURE_OPTIONS)
    await new Promise(resolve => setImmediate(resolve))
    await assert.rejects(() => busyHarness.engine.capture(DEFAULT_CAPTURE_OPTIONS), { code: 'PLUGIN_BUSY' })
    await busyHarness.engine.stop()
    await assert.rejects(() => first, { code: 'CALLER_DESTROYED' })
    assert.equal(busyHarness.createdWindows[0]!.destroyed, true)
    await assert.rejects(() => busyHarness.engine.capture(DEFAULT_CAPTURE_OPTIONS), { code: 'CALLER_DESTROYED' })
  })

  it('macOS TCC 屏幕录制权限为 denied / restricted / not-determined 时 Fail-Fast 抛 PERMISSION_DENIED', async () => {
    for (const status of ['denied', 'restricted', 'not-determined']) {
      let captureCalled = 0
      const h = createHarness({
        platform: 'darwin',
        screenPermission: status,
        onCaptureSnapshots: () => { captureCalled++ }
      })
      await assert.rejects(() => h.engine.capture(DEFAULT_CAPTURE_OPTIONS), { code: 'PERMISSION_DENIED' })
      assert.equal(captureCalled, 0, `权限为 ${status} 时不得抓屏`)
    }

    const granted = createHarness({ platform: 'darwin', screenPermission: 'granted' })
    const promise = granted.engine.capture(DEFAULT_CAPTURE_OPTIONS)
    await new Promise(resolve => setImmediate(resolve))
    granted.emitCancel(0)
    assert.equal(await promise, undefined)
  })

  it('支持 pin / ocr 提交动作并透传 allowPin / allowOcr 选项到覆盖层 init payload', async () => {
    for (const action of ['pin', 'ocr'] as const) {
      const h = createHarness()
      const promise = h.engine.capture({
        ...DEFAULT_CAPTURE_OPTIONS,
        allowPin: true,
        allowOcr: action === 'ocr'
      })
      await new Promise(resolve => setImmediate(resolve))
      const win = h.createdWindows[0]!

      h.emitReady(0)
      const initPayload = win.sent[0]!.payload as Record<string, unknown>
      const opts = initPayload.options as Record<string, unknown>
      assert.equal(opts.allowPin, true)
      assert.equal(opts.allowOcr, action === 'ocr')

      const reply = await h.invokeSubmit({
        nonce: win.nonce,
        rect: { x: 20, y: 30, width: 160, height: 100 },
        action,
        annotated: false
      })
      assert.deepEqual(reply, { ok: true })
      const outcome = await promise
      assert.ok(outcome)
      assert.equal(outcome.action, action)
      assert.equal(outcome.annotated, false)
      assert.ok(Buffer.isBuffer(outcome.pngBuffer) && outcome.pngBuffer.length > 0)
      assert.equal(win.destroyed, true)
    }

    // 有标注模式下同样支持 pin 提交
    const hAnnotated = createHarness({
      decodeImage: () => ({ isEmpty: () => false, getSize: () => ({ width: 200, height: 120 }) })
    })
    const annotatedPromise = hAnnotated.engine.capture({ ...DEFAULT_CAPTURE_OPTIONS, allowPin: true, allowOcr: true })
    await new Promise(resolve => setImmediate(resolve))
    const winAnnotated = hAnnotated.createdWindows[0]!
    const annotatedPng = makePngBytes([0xAA, 0xBB])
    const reply = await hAnnotated.invokeSubmit({
      nonce: winAnnotated.nonce,
      rect: { x: 0, y: 0, width: 100, height: 60 },
      action: 'pin',
      annotated: true,
      pngBytes: annotatedPng
    })
    assert.deepEqual(reply, { ok: true })
    const outcome = await annotatedPromise
    assert.ok(outcome)
    assert.equal(outcome.action, 'pin')
    assert.equal(outcome.annotated, true)
    assert.deepEqual(outcome.pngBuffer, Buffer.from(annotatedPng))
  })
})

describe('IPC 契约与预加载桥校验', () => {
  it('method-params 正确校验 screen_select_region 与 screen_capture_region 全部参数与 tools 枚举', () => {
    validateMethodParams('screen_select_region', {})
    validateMethodParams('screen_select_region', { restoreWindow: false, autoFinishOnSelect: true })
    assert.throws(() => validateMethodParams('screen_select_region', { autoFinishOnSelect: 'yes' }), { code: 'INVALID_REQUEST' })
    assert.throws(() => validateMethodParams('screen_select_region', { unknownKey: true }), { code: 'INVALID_REQUEST' })

    validateMethodParams('screen_capture_region', {
      restoreWindow: true,
      saveToFile: false,
      copyToClipboard: true,
      showToolbar: true,
      autoFinishOnSelect: false,
      allowResize: true,
      allowAnnotate: true,
      allowPin: true,
      allowOcr: false,
      tools: [...ANNOTATION_TOOL_IDS],
      returnDataUrl: true
    })
    for (const bad of [
      { showToolbar: 1 },
      { allowAnnotate: 'true' },
      { allowPin: 'yes' },
      { allowOcr: 0 },
      { returnDataUrl: null },
      { tools: [] },
      { tools: ['rect', 'invalid-tool'] },
      { tools: Array.from({ length: 17 }, () => 'rect') },
      { extraField: 123 }
    ]) {
      assert.throws(() => validateMethodParams('screen_capture_region', bad as Record<string, unknown>), {
        code: 'INVALID_REQUEST'
      })
    }
  })

  it('preload/main.ts 仅为合法 UUID token 暴露冻结的 __ztoolsScreenCapture 桥并校验 submit 参数', async () => {
    const preloadPath = [
      path.resolve(__dirname, '../../../src/preload/main.ts'),
      path.resolve(__dirname, '../../src/preload/main.ts'),
      path.resolve(process.cwd(), 'src/preload/main.ts'),
      path.resolve(process.cwd(), 'electron-client/src/preload/main.ts')
    ].find(candidate => fs.existsSync(candidate))
    assert.ok(preloadPath, '应能定位到 electron-client/src/preload/main.ts')
    const fullSource = fs.readFileSync(preloadPath, 'utf8')
    const source = fullSource.slice(fullSource.indexOf('const screenCaptureToken ='), fullSource.indexOf('// 跨平台贴图置顶窗（Pin to Screen）安全通道'))
    const code = ts.transpile(source, { target: ts.ScriptTarget.ES2022 })

    function runBridge(argv: string[]) {
      const exposed: Record<string, Record<string, (...args: unknown[]) => unknown>> = {}
      const sent: unknown[][] = []
      const invoked: unknown[][] = []
      const listeners = new Map<string, Array<(event: unknown, payload: unknown) => void>>()
      vm.runInNewContext(code, {
        process: { argv },
        Uint8Array,
        ArrayBuffer,
        Promise,
        Number,
        Array,
        Object,
        contextBridge: {
          exposeInMainWorld: (name: string, value: Record<string, (...args: unknown[]) => unknown>) => {
            exposed[name] = value
          }
        },
        ipcRenderer: {
          send: (...args: unknown[]) => { sent.push(args) },
          invoke: (...args: unknown[]) => {
            invoked.push(args)
            return Promise.resolve({ ok: true })
          },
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
      return { exposed, sent, invoked, listeners }
    }

    for (const args of [[], ['--ztools-screen-capture=bad'], ['--ztools-screen-capture=']]) {
      assert.deepEqual(Object.keys(runBridge(args).exposed), [])
    }

    const nonce = '12345678-abcd-1234-abcd-123456789abc'
    const env = runBridge([`--ztools-screen-capture=${nonce}`])
    const api = env.exposed.__ztoolsScreenCapture!
    assert.ok(api)
    assert.ok(Object.isFrozen(api))
    assert.deepEqual(Object.keys(api), ['ready', 'onInit', 'onClearSelection', 'notifySelectionStarted', 'submit', 'reportDiag', 'cancel'])

    api.ready!()
    api.notifySelectionStarted!()
    api.reportDiag!('', { ignored: true })
    api.reportDiag!('init-rendered', { allBlackSample: false }, 'info')
    api.cancel!()
    assert.deepEqual(JSON.parse(JSON.stringify(env.sent)), [
      ['ztools:screen-capture-ready', { nonce }],
      ['ztools:screen-capture-active-display', { nonce }],
      ['ztools:screen-capture-diag', { nonce, stage: 'init-rendered', level: 'info', detail: { allBlackSample: false } }],
      ['ztools:screen-capture-cancel', { nonce }]
    ])

    // 校验 onInit / onClearSelection 按 nonce 过滤
    const receivedInit: unknown[] = []
    const receivedClear: unknown[] = []
    api.onInit!((p: unknown) => receivedInit.push(p))
    api.onClearSelection!((p: unknown) => receivedClear.push(p))
    for (const fn of env.listeners.get('ztools:screen-capture-init') ?? []) {
      fn({}, { nonce: 'foreign' })
      fn({}, { nonce, displayId: 7 })
    }
    for (const fn of env.listeners.get('ztools:screen-capture-clear-selection') ?? []) {
      fn({}, { nonce: 'foreign' })
      fn({}, { nonce })
    }
    assert.deepEqual(JSON.parse(JSON.stringify(receivedInit)), [{ nonce, displayId: 7 }])
    assert.deepEqual(JSON.parse(JSON.stringify(receivedClear)), [{ nonce }])

    // 校验 submit 非法输入被拦截，合法输入注入 nonce
    const badSubmit = await api.submit!({ rect: { x: -1, y: 0, width: 10, height: 10 }, action: 'confirm' }) as { ok: boolean }
    assert.equal(badSubmit.ok, false)
    assert.equal(env.invoked.length, 0)

    const goodSubmit = await api.submit!({
      rect: { x: 5, y: 6, width: 100, height: 80 },
      action: 'copy',
      annotated: false
    }) as { ok: boolean }
    assert.equal(goodSubmit.ok, true)
    const pinSubmit = await api.submit!({
      rect: { x: 5, y: 6, width: 100, height: 80 },
      action: 'pin',
      annotated: false
    }) as { ok: boolean }
    assert.equal(pinSubmit.ok, true)
    const ocrSubmit = await api.submit!({
      rect: { x: 5, y: 6, width: 100, height: 80 },
      action: 'ocr',
      annotated: false
    }) as { ok: boolean }
    assert.equal(ocrSubmit.ok, true)
    assert.deepEqual(JSON.parse(JSON.stringify(env.invoked)), [
      ['ztools:screen-capture-submit', { nonce, rect: { x: 5, y: 6, width: 100, height: 80 }, action: 'copy', annotated: false }],
      ['ztools:screen-capture-submit', { nonce, rect: { x: 5, y: 6, width: 100, height: 80 }, action: 'pin', annotated: false }],
      ['ztools:screen-capture-submit', { nonce, rect: { x: 5, y: 6, width: 100, height: 80 }, action: 'ocr', annotated: false }]
    ])
  })

  it('MediaOcrHostPluginHandler 注入 captureScreenRegionDirect 后直接走冻屏直出 PNG 识别', async () => {
    const events: string[] = []
    const ctx: HostPluginContext = {
      clipboard: null,
      processService: null,
      windowControl: null,
      authorizeExistingPath: async v => v,
      authorizeOutputPath: async v => v
    }
    const handler = new MediaOcrHostPluginHandler(ctx, {
      macOcr: {
        recognizeLocal: async (bytes) => {
          events.push(`recognize:${bytes.length}`)
          return { text: 'OCR OK' }
        }
      },
      localOcr: {
        recognizeImage: async () => {
          events.push('recognize:paddle')
          return ['OCR OK']
        },
        stop: () => undefined
      },
      regionSelector: undefined,
      captureScreenRegionDirect: async () => {
        events.push('direct-capture')
        return {
          pngBuffer: Buffer.from(makePngBytes([5, 6, 7])),
          rect: { x: 0, y: 0, width: 80, height: 40 }
        }
      },
      hideCallerWindow: () => {
        events.push('hide')
        return () => { events.push('restore') }
      }
    })

    const status = await handler.handleOcr('status', {}) as { regionCapture?: boolean }
    assert.equal(status.regionCapture, true)

    const result = await handler.handleOcr('captureRegionAndRecognize', { restoreWindow: true }) as { ok: boolean; text?: string }
    assert.equal(result.ok, true)
    assert.equal(result.text, 'OCR OK')
    assert.equal(events[0], 'hide')
    assert.equal(events[1], 'direct-capture')
    assert.equal(events[2], 'restore')
    assert.ok(events[3]?.startsWith('recognize:'))
  })

  it('desktopCapturer 首次返回全黑帧时自动重试并恢复非黑画面；原生黑帧触发交叉验证替换', async () => {
    const blackBitmap = Buffer.alloc(64 * 64 * 4, 0)
    const brightBitmap = Buffer.alloc(64 * 64 * 4, 0)
    brightBitmap[0] = 200
    brightBitmap[1] = 180
    brightBitmap[2] = 160
    brightBitmap[3] = 255

    const makeBitmapThumb = (bitmap: Buffer, tag: number) => ({
      isEmpty: () => false,
      getSize: () => ({ width: 64, height: 64 }),
      toBitmap: () => bitmap,
      crop: () => {
        throw new Error('unused')
      },
      toPNG: () => Buffer.from(makePngBytes([tag]))
    })

    // 1. desktopCapturer 首次黑帧、第 2 次恢复正常
    let desktopCalls = 0
    const retriedSnaps = await captureAllDisplaySnapshots(undefined, {
      platform: 'win32',
      retryDelayMs: 10,
      captureNative: async () => undefined,
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 64, height: 64 }, scaleFactor: 1 }],
      getDesktopSources: async () => {
        desktopCalls += 1
        return [{
          display_id: '1',
          thumbnail: desktopCalls === 1 ? makeBitmapThumb(blackBitmap, 1) : makeBitmapThumb(brightBitmap, 2)
        }]
      }
    })
    assert.equal(desktopCalls, 2)
    assert.equal(retriedSnaps.length, 1)
    assert.equal(retriedSnaps[0]!.pngBytes[8], 2)

    // 2. 原生侧车疑似全黑时自动经 desktopCapturer 交叉验证并替换为非黑画面
    let crossChecks = 0
    const replacedSnaps = await captureAllDisplaySnapshots(undefined, {
      platform: 'win32',
      retryDelayMs: 10,
      captureNative: async () => [{
        displayId: 1,
        bounds: { x: 0, y: 0, width: 64, height: 64 },
        scaleFactor: 1,
        pixelWidth: 64,
        pixelHeight: 64,
        image: {
          ...makeBitmapThumb(blackBitmap, 9),
          resize: () => {
            throw new Error('unused')
          },
          toDataURL: () => ''
        },
        pngBytes: makePngBytes([9]),
        colorMode: 'hdr',
        sdrWhiteNits: 240,
        iccConverted: false,
        captureMethod: 'dxgi-fp16',
        allBlack: true,
        maxChannel: 0
      }],
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 64, height: 64 }, scaleFactor: 1 }],
      getDesktopSources: async () => {
        crossChecks += 1
        return [{ display_id: '1', thumbnail: makeBitmapThumb(brightBitmap, 3) }]
      }
    })
    assert.equal(crossChecks, 1)
    assert.equal(replacedSnaps[0]!.pngBytes[8], 3)

    // 3. 真实纯黑桌面（原生和 desktopCapturer 均全黑）不报错阻塞，保留原生快照
    const pureBlackDesktop = await captureAllDisplaySnapshots(undefined, {
      platform: 'win32',
      retryDelayMs: 10,
      captureNative: async () => [{
        displayId: 1,
        bounds: { x: 0, y: 0, width: 64, height: 64 },
        scaleFactor: 1,
        pixelWidth: 64,
        pixelHeight: 64,
        image: {
          ...makeBitmapThumb(blackBitmap, 8),
          resize: () => {
            throw new Error('unused')
          },
          toDataURL: () => ''
        },
        pngBytes: makePngBytes([8]),
        colorMode: 'sdr',
        sdrWhiteNits: 80,
        iccConverted: false,
        captureMethod: 'gdi-bgra8',
        allBlack: true,
        maxChannel: 0
      }],
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 64, height: 64 }, scaleFactor: 1 }],
      getDesktopSources: async () => [{ display_id: '1', thumbnail: makeBitmapThumb(blackBitmap, 4) }]
    })
    assert.equal(pureBlackDesktop.length, 1)
    assert.equal(pureBlackDesktop[0]!.pngBytes[8], 8)

    // 4. 空图与异常读取兜底不抛异常
    assert.equal(inspectCaptureImage(undefined).allBlack, true)
    assert.equal(inspectCaptureImage({
      isEmpty: () => false,
      getSize: () => ({ width: 10, height: 10 }),
      toBitmap: () => {
        throw new Error('boom')
      }
    }).allBlack, false)
  })
})
