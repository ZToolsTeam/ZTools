import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import {
  MAX_PINNED_WINDOWS,
  PINNED_IMAGE_INIT_CHANNEL,
  PINNED_IMAGE_WINDOW_URL,
  PinnedImageWindowManager,
  type PinnedImageDisplayLike,
  type PinnedImageInvokeReply,
  type PinnedImageIpcEvent,
  type PinnedImageLike,
  type PinnedImageOcrResult
} from '../../src/main/platform/pinned-image-window.js'
import { parseRequest } from '../../src/contracts/ipc.js'
import { canCall, isAllowedMethod } from '../../src/contracts/capabilities.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import type { ScreenRectangle } from '../../src/main/services/screen-service.js'

const FAKE_PRELOAD = path.resolve(process.cwd(), 'preload-stub.js')

function makePngBuffer(extra: readonly number[] = [1, 2, 3, 4]): Buffer {
  return Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, ...extra])
}

interface FakePinnedWindow {
  nonce: string
  platform: NodeJS.Platform
  bounds: ScreenRectangle
  opacity: number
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
  setBounds: (rect: ScreenRectangle) => void
  setOpacity: (opacity: number) => void
  once: (event: string, listener: (...args: unknown[]) => void) => void
  removeListener: (event: string, listener: (...args: unknown[]) => void) => void
  emitClosed: () => void
}

function createHarness(config: {
  platform?: NodeJS.Platform
  maxWindows?: number
  imageSize?: { width: number; height: number }
  imageEmpty?: boolean
  cursorPoint?: { x: number; y: number }
  display?: PinnedImageDisplayLike
  loadUrlThrows?: boolean
  recognizeImage?: (buf: Buffer) => Promise<PinnedImageOcrResult>
  saveDialogResult?: { canceled: boolean; filePath?: string }
  writeFileThrows?: boolean
  writeClipboardThrows?: boolean
} = {}) {
  let readyHandler: ((event: PinnedImageIpcEvent, value: unknown) => void) | null = null
  let actionHandler: ((event: PinnedImageIpcEvent, value: unknown) => void) | null = null
  let invokeHandler: ((event: PinnedImageIpcEvent, value: unknown) => Promise<PinnedImageInvokeReply> | PinnedImageInvokeReply) | null = null
  let listenersDetachedCount = 0

  const createdWindows: FakePinnedWindow[] = []
  const hudMessages: string[] = []
  const copiedImages: PinnedImageLike[] = []
  const copiedTexts: string[] = []
  const savedFiles: Array<{ filePath: string; data: Buffer }> = []

  const defaultDisplay: PinnedImageDisplayLike = config.display ?? {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    scaleFactor: 2
  }

  const manager = new PinnedImageWindowManager(FAKE_PRELOAD, {
    platform: config.platform ?? 'win32',
    ...(config.maxWindows !== undefined ? { maxWindows: config.maxWindows } : {}),
    ...(config.recognizeImage ? { recognizeImage: config.recognizeImage } : {}),
    onHud: msg => hudMessages.push(msg),
    getCursorPoint: () => config.cursorPoint ?? { x: 400, y: 300 },
    getDisplayNearestPoint: () => defaultDisplay,
    getDisplayMatching: () => defaultDisplay,
    createNativeImage: () => ({
      isEmpty: () => config.imageEmpty === true,
      getSize: () => config.imageSize ?? { width: 800, height: 600 }
    }),
    writeClipboardImage: img => {
      if (config.writeClipboardThrows) throw new Error('clipboard locked')
      copiedImages.push(img)
    },
    writeClipboardText: text => {
      copiedTexts.push(text)
    },
    showSaveDialog: async () => config.saveDialogResult ?? { canceled: false, filePath: 'D:\\shots\\pin.png' },
    writeFile: async (filePath, data) => {
      if (config.writeFileThrows) throw new Error('disk full')
      savedFiles.push({ filePath, data })
    },
    listenReady: cb => {
      readyHandler = cb
      return () => {
        readyHandler = null
        listenersDetachedCount++
      }
    },
    listenAction: cb => {
      actionHandler = cb
      return () => {
        actionHandler = null
        listenersDetachedCount++
      }
    },
    handleInvoke: cb => {
      invokeHandler = cb
      return () => {
        invokeHandler = null
        listenersDetachedCount++
      }
    },
    createWindow: (bounds, nonce, opts) => {
      const emitter = new EventEmitter()
      const mainFrame = {}
      const sent: Array<{ channel: string; payload: unknown }> = []
      const win: FakePinnedWindow = {
        nonce,
        platform: opts.platform,
        bounds: { ...bounds },
        opacity: opts.opacity,
        destroyed: false,
        shown: false,
        focused: false,
        url: PINNED_IMAGE_WINDOW_URL,
        sent,
        webContents: {
          id: createdWindows.length + 1,
          mainFrame,
          getURL: () => win.url,
          setZoomFactor: () => {},
          send: (channel: string, payload: unknown) => { sent.push({ channel, payload }) }
        },
        loadURL: async () => {
          if (config.loadUrlThrows) throw new Error('load url error')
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
        setBounds: rect => { win.bounds = { ...rect } },
        setOpacity: opacity => { win.opacity = opacity },
        once: (event, listener) => { emitter.once(event, listener) },
        removeListener: (event, listener) => { emitter.removeListener(event, listener) },
        emitClosed: () => {
          win.destroyed = true
          emitter.emit('closed')
        }
      }
      createdWindows.push(win)
      return win
    }
  })

  return {
    manager,
    createdWindows,
    hudMessages,
    copiedImages,
    copiedTexts,
    savedFiles,
    getListenersDetachedCount: () => listenersDetachedCount,
    emitReady: (winIndex = 0, nonceOverride?: string, eventOverride?: Partial<PinnedImageIpcEvent>) => {
      const win = createdWindows[winIndex]!
      readyHandler?.(
        {
          sender: eventOverride?.sender ?? win.webContents,
          senderFrame: eventOverride?.senderFrame ?? win.webContents.mainFrame
        },
        { nonce: nonceOverride ?? win.nonce }
      )
    },
    emitAction: (value: unknown, winIndex = 0, eventOverride?: Partial<PinnedImageIpcEvent>) => {
      const win = createdWindows[winIndex]!
      actionHandler?.(
        {
          sender: eventOverride?.sender ?? win.webContents,
          senderFrame: eventOverride?.senderFrame ?? win.webContents.mainFrame
        },
        value
      )
    },
    invoke: async (
      value: unknown,
      winIndex = 0,
      eventOverride?: Partial<PinnedImageIpcEvent>
    ): Promise<PinnedImageInvokeReply> => {
      const win = createdWindows[winIndex]!
      assert.ok(invokeHandler, 'invoke handler must be registered')
      return await invokeHandler(
        {
          sender: eventOverride?.sender ?? win.webContents,
          senderFrame: eventOverride?.senderFrame ?? win.webContents.mainFrame
        },
        value
      )
    }
  }
}

describe('PinnedImageWindowManager 贴图置顶窗管理器', () => {
  it('1:1 选区贴图：保留选区坐标与尺寸，对极小选区钳制至 80×60 并按显示器上限限幅', async () => {
    const h = createHarness({
      imageSize: { width: 600, height: 400 },
      display: {
        bounds: { x: 100, y: 50, width: 1920, height: 1080 },
        workArea: { x: 100, y: 50, width: 1920, height: 1040 },
        scaleFactor: 1.5
      }
    })

    // 正常选区 1:1 停靠
    const res1 = await h.manager.pin({
      pngBuffer: makePngBuffer(),
      rect: { x: 240, y: 180, width: 320, height: 220 },
      scaleFactor: 1.5,
      opacity: 0.85
    })
    assert.equal(h.manager.count(), 1)
    assert.equal(res1.x, 240)
    assert.equal(res1.y, 180)
    assert.equal(res1.width, 320)
    assert.equal(res1.height, 220)
    assert.equal(res1.opacity, 0.85)
    assert.equal(h.createdWindows[0]!.shown, true)
    assert.deepEqual(h.createdWindows[0]!.bounds, { x: 240, y: 180, width: 320, height: 220 })

    // 极小选区应钳制到 80×60
    const res2 = await h.manager.pin({
      pngBuffer: makePngBuffer(),
      rect: { x: 120, y: 90, width: 20, height: 15 }
    })
    assert.equal(res2.width, 80)
    assert.equal(res2.height, 60)

    // 超出显示器尺寸的选区应限幅到显示器 bounds
    const res3 = await h.manager.pin({
      pngBuffer: makePngBuffer(),
      rect: { x: 100, y: 50, width: 4000, height: 3000 }
    })
    assert.equal(res3.width, 1920)
    assert.equal(res3.height, 1080)
    assert.equal(h.manager.count(), 3)
  })

  it('无 rect 默认贴图：按光标所在显示器 scaleFactor 折算 DIP，超工作区 75% 等比缩小并居中停靠', async () => {
    // 1. 未超工作区 75%（800×600 @ 2x -> 400×300 DIP，居中在 1920×1040）
    const hSmall = createHarness({
      imageSize: { width: 800, height: 600 },
      display: {
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 40, width: 1920, height: 1040 },
        scaleFactor: 2
      }
    })
    const rSmall = await hSmall.manager.pin({ pngBuffer: makePngBuffer() })
    assert.equal(rSmall.width, 400)
    assert.equal(rSmall.height, 300)
    assert.equal(rSmall.x, Math.round((1920 - 400) / 2))
    assert.equal(rSmall.y, Math.round(40 + (1040 - 300) / 2))

    // 2. 超出工作区 75%（3840×2160 @ 1x，工作区 1920×1000，75% 上限为 1440×750 -> 等比缩放至 1333×750）
    const hLarge = createHarness({
      imageSize: { width: 3840, height: 2160 },
      display: {
        bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
        workArea: { x: 1920, y: 0, width: 1920, height: 1000 },
        scaleFactor: 1
      }
    })
    const rLarge = await hLarge.manager.pin({ pngBuffer: makePngBuffer() })
    assert.equal(rLarge.height, 750)
    assert.equal(rLarge.width, 1333)
    assert.equal(rLarge.x, Math.round(1920 + (1920 - 1333) / 2))
    assert.equal(rLarge.y, Math.round((1000 - 750) / 2))
  })

  it('校验超上限拒绝、非法 PNG/字节/像素、非法透明度与 loadURL 失败的 Fail-Fast 回收', async () => {
    assert.equal(MAX_PINNED_WINDOWS, 20)

    // 超上限拒绝
    const hLimit = createHarness({ maxWindows: 2 })
    await hLimit.manager.pin({ pngBuffer: makePngBuffer() })
    await hLimit.manager.pin({ pngBuffer: makePngBuffer() })
    await assert.rejects(() => hLimit.manager.pin({ pngBuffer: makePngBuffer() }), { code: 'PLUGIN_BUSY' })
    assert.equal(hLimit.manager.count(), 2)

    // 空 Buffer / 错误魔数 / 超 32 MiB / 解码为空 / 像素超 32M / 非法 opacity
    const hBad = createHarness()
    await assert.rejects(() => hBad.manager.pin({ pngBuffer: Buffer.alloc(0) }), { code: 'INVALID_REQUEST' })
    await assert.rejects(
      () => hBad.manager.pin({ pngBuffer: Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 1, 2, 3]) }),
      { code: 'INVALID_REQUEST' }
    )
    const oversized = Buffer.alloc(32 * 1024 * 1024 + 1)
    makePngBuffer().copy(oversized)
    await assert.rejects(() => hBad.manager.pin({ pngBuffer: oversized }), { code: 'FILE_TOO_LARGE' })
    await assert.rejects(() => hBad.manager.pin({ pngBuffer: makePngBuffer(), opacity: Number.NaN }), {
      code: 'INVALID_REQUEST'
    })

    const hEmptyImg = createHarness({ imageEmpty: true })
    await assert.rejects(() => hEmptyImg.manager.pin({ pngBuffer: makePngBuffer() }), { code: 'INVALID_REQUEST' })

    const hHugePixels = createHarness({ imageSize: { width: 10000, height: 4000 } })
    await assert.rejects(() => hHugePixels.manager.pin({ pngBuffer: makePngBuffer() }), { code: 'INVALID_REQUEST' })

    // loadURL 失败必须销毁窗口并清空计数
    const hLoadFail = createHarness({ loadUrlThrows: true })
    await assert.rejects(() => hLoadFail.manager.pin({ pngBuffer: makePngBuffer() }), { code: 'SCREEN_ERROR' })
    assert.equal(hLoadFail.manager.count(), 0)
    assert.equal(hLoadFail.createdWindows[0]!.destroyed, true)
  })

  it('ready 握手与 move-by / set-scale / set-opacity 安全动作校验', async () => {
    const h = createHarness({
      imageSize: { width: 600, height: 400 },
      recognizeImage: async () => ({ ok: true, text: 'hello' })
    })
    const pinned = await h.manager.pin({
      pngBuffer: makePngBuffer([7, 8, 9]),
      rect: { x: 200, y: 100, width: 300, height: 200 },
      scaleFactor: 2,
      opacity: 0.9
    })
    const win = h.createdWindows[0]!

    // ready 下发完整 init payload
    h.emitReady(0)
    assert.equal(win.sent.length, 1)
    assert.equal(win.sent[0]!.channel, PINNED_IMAGE_INIT_CHANNEL)
    const init = win.sent[0]!.payload as Record<string, unknown>
    assert.equal(init.nonce, win.nonce)
    assert.equal(init.pinId, pinned.pinId)
    assert.equal(init.width, 300)
    assert.equal(init.height, 200)
    assert.equal(init.pixelWidth, 600)
    assert.equal(init.pixelHeight, 400)
    assert.equal(init.scaleFactor, 2)
    assert.equal(init.opacity, 0.9)
    assert.equal(init.ocrAvailable, true)
    assert.ok(init.pngBytes instanceof Uint8Array)

    // move-by 合法移动
    h.emitAction({ nonce: win.nonce, type: 'move-by', dx: 45, dy: -20 })
    assert.deepEqual(win.bounds, { x: 245, y: 80, width: 300, height: 200 })

    // move-by 越界（> 10000）与 NaN 必须被忽略
    h.emitAction({ nonce: win.nonce, type: 'move-by', dx: 10001, dy: 0 })
    h.emitAction({ nonce: win.nonce, type: 'move-by', dx: Number.NaN, dy: 10 })
    assert.deepEqual(win.bounds, { x: 245, y: 80, width: 300, height: 200 })

    // set-scale 围绕中心点缩放（中心点 (245+150, 80+100) = (395, 180)，2x -> 600×400，左上角 (95, -20)）
    h.emitAction({ nonce: win.nonce, type: 'set-scale', scale: 2 })
    assert.deepEqual(win.bounds, { x: 95, y: -20, width: 600, height: 400 })

    // set-scale 超出 [0.2, 4.0] 钳制，极小值同时不低于 80×60
    h.emitAction({ nonce: win.nonce, type: 'set-scale', scale: 10 })
    assert.equal(win.bounds.width, 1200)
    assert.equal(win.bounds.height, 800)
    h.emitAction({ nonce: win.nonce, type: 'set-scale', scale: 0.05 })
    assert.equal(win.bounds.width, 80)
    assert.equal(win.bounds.height, 60)
    h.emitAction({ nonce: win.nonce, type: 'set-scale', scale: -1 })
    assert.equal(win.bounds.width, 80)

    // set-opacity 钳制 [0.25, 1]
    h.emitAction({ nonce: win.nonce, type: 'set-opacity', opacity: 0.1 })
    assert.equal(win.opacity, 0.25)
    h.emitAction({ nonce: win.nonce, type: 'set-opacity', opacity: 1.5 })
    assert.equal(win.opacity, 1)
    h.emitAction({ nonce: win.nonce, type: 'set-opacity', opacity: 0.65 })
    assert.equal(win.opacity, 0.65)
    h.emitAction({ nonce: win.nonce, type: 'set-opacity', opacity: Number.POSITIVE_INFINITY })
    assert.equal(win.opacity, 0.65)
  })

  it('invoke 通道：copy / save-as / ocr / close / close-all 完整闭环', async () => {
    let ocrMode: 'ok' | 'empty' | 'error' | 'throw' = 'ok'
    const h = createHarness({
      recognizeImage: async () => {
        if (ocrMode === 'ok') return { ok: true, text: '识别到的文本' }
        if (ocrMode === 'empty') return { ok: true, text: '', empty: true }
        if (ocrMode === 'error') return { ok: false, error: 'OCR 引擎异常' }
        throw new Error('ocr crashed')
      }
    })
    await h.manager.pin({ pngBuffer: makePngBuffer([11, 22]) })
    await h.manager.pin({ pngBuffer: makePngBuffer([33, 44]) })
    const win0 = h.createdWindows[0]!
    const win1 = h.createdWindows[1]!

    // copy
    const copyRes = await h.invoke({ nonce: win0.nonce, type: 'copy' }, 0)
    assert.deepEqual(copyRes, { ok: true })
    assert.equal(h.copiedImages.length, 1)

    // save-as 成功
    const saveRes = await h.invoke({ nonce: win0.nonce, type: 'save-as' }, 0)
    assert.deepEqual(saveRes, { ok: true, savedAsPath: 'D:\\shots\\pin.png' })
    assert.equal(h.savedFiles.length, 1)

    // ocr 成功 -> 写入剪贴板 + HUD
    const ocrOk = await h.invoke({ nonce: win0.nonce, type: 'ocr' }, 0)
    assert.deepEqual(ocrOk, { ok: true, text: '识别到的文本' })
    assert.deepEqual(h.copiedTexts, ['识别到的文本'])

    // ocr 空文本 -> 返回 empty: true，不写入剪贴板
    ocrMode = 'empty'
    const ocrEmpty = await h.invoke({ nonce: win0.nonce, type: 'ocr' }, 0)
    assert.deepEqual(ocrEmpty, { ok: true, text: '', empty: true })
    assert.equal(h.copiedTexts.length, 1)

    // ocr 失败与抛异常 -> 返回 ok: false 且不崩溃
    ocrMode = 'error'
    const ocrErr = await h.invoke({ nonce: win0.nonce, type: 'ocr' }, 0)
    assert.equal(ocrErr.ok, false)
    assert.equal(ocrErr.error, 'OCR 引擎异常')

    ocrMode = 'throw'
    const ocrThrow = await h.invoke({ nonce: win0.nonce, type: 'ocr' }, 0)
    assert.equal(ocrThrow.ok, false)
    assert.ok(typeof ocrThrow.error === 'string' && ocrThrow.error.length > 0)

    // 未知指令
    const badType = await h.invoke({ nonce: win0.nonce, type: 'unknown-cmd' }, 0)
    assert.equal(badType.ok, false)

    // close 单个窗口
    const closeOne = await h.invoke({ nonce: win0.nonce, type: 'close' }, 0)
    assert.deepEqual(closeOne, { ok: true })
    assert.equal(win0.destroyed, true)
    assert.equal(h.manager.count(), 1)

    // close-all 关闭剩余全部窗口
    const closeAll = await h.invoke({ nonce: win1.nonce, type: 'close-all' }, 1)
    assert.deepEqual(closeAll, { ok: true, closedCount: 1 })
    assert.equal(win1.destroyed, true)
    assert.equal(h.manager.count(), 0)
  })

  it('save-as 取消、copy 异常与未配置 OCR 时的异常分支闭环', async () => {
    const hCancel = createHarness({ saveDialogResult: { canceled: true }, writeClipboardThrows: true })
    await hCancel.manager.pin({ pngBuffer: makePngBuffer() })
    const win = hCancel.createdWindows[0]!

    const copyFail = await hCancel.invoke({ nonce: win.nonce, type: 'copy' })
    assert.equal(copyFail.ok, false)

    const saveCancel = await hCancel.invoke({ nonce: win.nonce, type: 'save-as' })
    assert.deepEqual(saveCancel, { ok: true, canceled: true })
    assert.equal(hCancel.savedFiles.length, 0)

    const ocrUnavailable = await hCancel.invoke({ nonce: win.nonce, type: 'ocr' })
    assert.equal(ocrUnavailable.ok, false)
  })

  it('安全隔离：拦截伪造 sender、子 frame、非预期 URL 与伪造 nonce', async () => {
    const h = createHarness()
    await h.manager.pin({ pngBuffer: makePngBuffer(), rect: { x: 100, y: 100, width: 200, height: 150 } })
    const win = h.createdWindows[0]!

    // 伪造 sender / senderFrame / URL / nonce 触发 ready 均不发 init
    h.emitReady(0, win.nonce, { sender: {} })
    h.emitReady(0, win.nonce, { senderFrame: {} })
    h.emitReady(0, 'wrong-nonce')
    win.url = 'https://evil.example/pin.html'
    h.emitReady(0, win.nonce)
    assert.equal(win.sent.length, 0)
    win.url = PINNED_IMAGE_WINDOW_URL

    // 伪造 sender / frame / URL / nonce 触发 action 不得改变窗口几何
    h.emitAction({ nonce: win.nonce, type: 'move-by', dx: 50, dy: 50 }, 0, { sender: {} })
    h.emitAction({ nonce: win.nonce, type: 'move-by', dx: 50, dy: 50 }, 0, { senderFrame: {} })
    h.emitAction({ nonce: 'forged-nonce', type: 'move-by', dx: 50, dy: 50 }, 0)
    win.url = 'https://evil.example/'
    h.emitAction({ nonce: win.nonce, type: 'move-by', dx: 50, dy: 50 }, 0)
    assert.deepEqual(win.bounds, { x: 100, y: 100, width: 200, height: 150 })
    win.url = PINNED_IMAGE_WINDOW_URL

    // invoke 安全拦截
    const badSender = await h.invoke({ nonce: win.nonce, type: 'copy' }, 0, { sender: {} })
    const badFrame = await h.invoke({ nonce: win.nonce, type: 'copy' }, 0, { senderFrame: {} })
    const badNonce = await h.invoke({ nonce: 'forged', type: 'copy' }, 0)
    win.url = 'https://evil.example/'
    const badUrl = await h.invoke({ nonce: win.nonce, type: 'copy' }, 0)
    assert.equal(badSender.ok, false)
    assert.equal(badFrame.ok, false)
    assert.equal(badNonce.ok, false)
    assert.equal(badUrl.ok, false)
    assert.equal(h.copiedImages.length, 0)
  })

  it('窗口外部 closed 事件自动释放 Map 条目，stop() 销毁全部窗口并卸载全局 IPC 监听', async () => {
    const h = createHarness()
    const p1 = await h.manager.pin({ pngBuffer: makePngBuffer() })
    await h.manager.pin({ pngBuffer: makePngBuffer() })
    assert.equal(h.manager.count(), 2)

    // 模拟用户或系统关闭第一个窗口
    h.createdWindows[0]!.emitClosed()
    assert.equal(h.manager.count(), 1)
    assert.equal(h.manager.close(p1.pinId), false)

    // stop() 销毁剩余窗口并卸载 3 个全局 IPC 监听，且后续 pin Fail-Fast
    h.manager.stop()
    assert.equal(h.manager.count(), 0)
    assert.equal(h.createdWindows[1]!.destroyed, true)
    assert.equal(h.getListenersDetachedCount(), 3)
    await assert.rejects(() => h.manager.pin({ pngBuffer: makePngBuffer() }), { code: 'APP_STOPPING' })
  })
})

describe('贴图 IPC 契约、权限表与预加载安全桥校验', () => {
  it('ipc.ts / capabilities.ts / method-params.ts 正确放行与校验 screen_pin_image 和 screen_close_pinned_images', () => {
    assert.equal(isAllowedMethod('screen_pin_image'), true)
    assert.equal(isAllowedMethod('screen_close_pinned_images'), true)
    assert.equal(canCall('screen_pin_image', { type: 'main', webContentsId: 1 }), true)
    assert.equal(canCall('screen_pin_image', { type: 'plugin', webContentsId: 2, pluginId: 'demo' }), true)
    assert.equal(canCall('screen_close_pinned_images', { type: 'plugin', webContentsId: 2, pluginId: 'demo' }), true)

    // screen_pin_image 在 largeRequestMethods 白名单中（允许 > 1 MiB dataUrl，上限 24 MiB）
    const largeDataUrl = `data:image/png;base64,${'A'.repeat(1_500_000)}`
    const parsed = parseRequest({
      messageId: 'pin-large-1',
      method: 'screen_pin_image',
      params: { dataUrl: largeDataUrl }
    })
    assert.equal(parsed.method, 'screen_pin_image')

    // method-params 合法参数
    validateMethodParams('screen_pin_image', { path: 'C:\\shots\\a.png' })
    validateMethodParams('screen_pin_image', {
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      rect: { x: 10, y: 20, width: 300, height: 200 },
      opacity: 0.75
    })
    validateMethodParams('screen_close_pinned_images', {})
    validateMethodParams('screen_close_pinned_images', { pinId: 'pin-123' })

    // method-params 非法参数
    for (const bad of [
      {},
      { path: 'a.png', dataUrl: 'data:image/png;base64,AA==' },
      { path: '' },
      { path: '   ' },
      { path: 'a\0b.png' },
      { dataUrl: '' },
      { path: 'a.png', opacity: 0.2 },
      { path: 'a.png', opacity: 1.1 },
      { path: 'a.png', opacity: '0.5' },
      { path: 'a.png', rect: { x: 0, y: 0, width: 0, height: 100 } },
      { path: 'a.png', unknownKey: 1 }
    ]) {
      assert.throws(() => validateMethodParams('screen_pin_image', bad as Record<string, unknown>), {
        code: 'INVALID_REQUEST'
      })
    }

    for (const bad of [{ pinId: '' }, { pinId: '   ' }, { pinId: 'a'.repeat(129) }, { pinId: 123 }, { extra: true }]) {
      assert.throws(() => validateMethodParams('screen_close_pinned_images', bad as Record<string, unknown>), {
        code: 'INVALID_REQUEST'
      })
    }
  })

  it('preload/main.ts 仅为合法 UUID token 暴露冻结的 __ztoolsPinnedImage 桥并校验数值参数', async () => {
    const preloadPath = [
      path.resolve(__dirname, '../../../src/preload/main.ts'),
      path.resolve(__dirname, '../../src/preload/main.ts'),
      path.resolve(process.cwd(), 'src/preload/main.ts'),
      path.resolve(process.cwd(), 'electron-client/src/preload/main.ts')
    ].find(candidate => fs.existsSync(candidate))
    assert.ok(preloadPath, '应能定位到 electron-client/src/preload/main.ts')
    const fullSource = fs.readFileSync(preloadPath, 'utf8')
    const source = fullSource.slice(
      fullSource.indexOf('const pinnedImageToken ='),
      fullSource.indexOf('// 轻量划词译文浮窗安全通道')
    )
    const code = ts.transpile(source, { target: ts.ScriptTarget.ES2022 })

    function runBridge(argv: string[]) {
      const exposed: Record<string, Record<string, (...args: unknown[]) => unknown>> = {}
      const sent: unknown[][] = []
      const invoked: unknown[][] = []
      const listeners = new Map<string, Array<(event: unknown, payload: unknown) => void>>()
      vm.runInNewContext(code, {
        process: { argv },
        Math,
        Number,
        Object,
        Promise,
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

    for (const args of [[], ['--ztools-pinned-image=not-a-uuid'], ['--ztools-pinned-image=']]) {
      assert.deepEqual(Object.keys(runBridge(args).exposed), [])
    }

    const nonce = '12345678-abcd-1234-abcd-123456789abc'
    const env = runBridge([`--ztools-pinned-image=${nonce}`])
    const api = env.exposed.__ztoolsPinnedImage!
    assert.ok(api)
    assert.ok(Object.isFrozen(api))
    assert.deepEqual(Object.keys(api), [
      'ready',
      'onInit',
      'moveBy',
      'setScale',
      'setOpacity',
      'copy',
      'saveAs',
      'ocr',
      'close',
      'closeAll'
    ])

    // 校验 onInit 按 nonce 过滤
    const receivedInit: unknown[] = []
    api.onInit!((p: unknown) => receivedInit.push(p))
    for (const fn of env.listeners.get('ztools:pinned-image-init') ?? []) {
      fn({}, { nonce: 'foreign', pinId: 'x' })
      fn({}, { nonce, pinId: 'pin-1' })
    }
    assert.deepEqual(JSON.parse(JSON.stringify(receivedInit)), [{ nonce, pinId: 'pin-1' }])

    // 非法数值调用必须被静默过滤
    api.moveBy!(Number.NaN, 10)
    api.moveBy!(20000, 0)
    api.setScale!(0)
    api.setScale!(-2)
    api.setOpacity!(Number.POSITIVE_INFINITY)
    assert.equal(env.sent.length, 0)

    // 合法 send 调用自动附加 nonce
    api.ready!()
    api.moveBy!(12, -8)
    api.setScale!(1.5)
    api.setOpacity!(0.8)
    assert.deepEqual(JSON.parse(JSON.stringify(env.sent)), [
      ['ztools:pinned-image-ready', { nonce }],
      ['ztools:pinned-image-action', { nonce, type: 'move-by', dx: 12, dy: -8 }],
      ['ztools:pinned-image-action', { nonce, type: 'set-scale', scale: 1.5 }],
      ['ztools:pinned-image-action', { nonce, type: 'set-opacity', opacity: 0.8 }]
    ])

    // 合法 invoke 调用自动附加 nonce
    await api.copy!()
    await api.saveAs!()
    await api.ocr!()
    await api.close!()
    await api.closeAll!()
    assert.deepEqual(JSON.parse(JSON.stringify(env.invoked)), [
      ['ztools:pinned-image-invoke', { nonce, type: 'copy' }],
      ['ztools:pinned-image-invoke', { nonce, type: 'save-as' }],
      ['ztools:pinned-image-invoke', { nonce, type: 'ocr' }],
      ['ztools:pinned-image-invoke', { nonce, type: 'close' }],
      ['ztools:pinned-image-invoke', { nonce, type: 'close-all' }]
    ])
  })
})
