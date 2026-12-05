import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import {
  COLOR_PICKER_OVERLAY_URL,
  CrossPlatformScreenColorPicker,
  rgbToHsl,
  type DisplaySnapshot
} from '../../src/main/platform/screen-color-picker.js'
import { hideOverlayCallerWindowForCaller } from '../../src/main/ipc/overlay-caller-window.js'

const FAKE_PRELOAD = path.resolve(process.cwd(), 'preload-stub.js')

function createHarness(options: {
  platform?: NodeJS.Platform
  snapshots?: DisplaySnapshot[]
  timeoutMs?: number
  captureThrows?: Error
} = {}) {
  const screenEvents = new EventEmitter()
  let resultHandler: ((event: { sender: unknown; senderFrame: unknown }, value: unknown) => void) | null = null
  let readyHandler: ((event: { sender: unknown; senderFrame: unknown }, value: unknown) => void) | null = null
  const createdWindows: Array<{
    nonce: string
    destroyed: boolean
    shown: boolean
    focused: boolean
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
    once: (event: string, listener: (...args: unknown[]) => void) => void
    removeListener: (event: string, listener: (...args: unknown[]) => void) => void
  }> = []

  const snapshots: DisplaySnapshot[] = options.snapshots ?? [
    {
      displayId: 101,
      bounds: { x: 100, y: 50, width: 1920, height: 1080 },
      scaleFactor: 1.5,
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      pixelWidth: 2880,
      pixelHeight: 1620
    }
  ]

  const picker = new CrossPlatformScreenColorPicker(FAKE_PRELOAD, {
    platform: options.platform ?? 'win32',
    timeoutMs: options.timeoutMs ?? 5000,
    closeTimeoutMs: 200,
    screenEvents: screenEvents as unknown as typeof import('electron').screen,
    getCursorPoint: () => ({ x: 300, y: 200 }),
    captureSnapshots: async () => {
      if (options.captureThrows) throw options.captureThrows
      return snapshots
    },
    listenResult: cb => {
      resultHandler = cb
      return () => { resultHandler = null }
    },
    listenReady: cb => {
      readyHandler = cb
      return () => { readyHandler = null }
    },
    createWindow: (_bounds, nonce) => {
      const emitter = new EventEmitter()
      const mainFrame = {}
      const sent: Array<{ channel: string; payload: unknown }> = []
      const win = {
        nonce,
        destroyed: false,
        shown: false,
        focused: false,
        sent,
        webContents: {
          id: createdWindows.length + 1,
          mainFrame,
          getURL: () => COLOR_PICKER_OVERLAY_URL,
          setZoomFactor: () => {},
          send: (channel: string, payload: unknown) => { sent.push({ channel, payload }) }
        },
        loadURL: async () => {},
        show: () => { win.shown = true },
        focus: () => { win.focused = true },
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

  return {
    picker,
    screenEvents,
    createdWindows,
    emitReady: (winIndex = 0, nonceOverride?: string) => {
      const win = createdWindows[winIndex]!
      readyHandler?.(
        { sender: win.webContents, senderFrame: win.webContents.mainFrame },
        { nonce: nonceOverride ?? win.nonce }
      )
    },
    emitResult: (value: unknown, winIndex = 0) => {
      const win = createdWindows[winIndex]!
      resultHandler?.(
        { sender: win.webContents, senderFrame: win.webContents.mainFrame },
        value
      )
    }
  }
}

describe('CrossPlatformScreenColorPicker', () => {
  it('rgbToHsl 正确换算基准色', () => {
    assert.deepEqual(rgbToHsl(255, 0, 0), { h: 0, s: 100, l: 50 })
    assert.deepEqual(rgbToHsl(10, 132, 255), { h: 210, s: 100, l: 52 })
    assert.deepEqual(rgbToHsl(255, 255, 255), { h: 0, s: 0, l: 100 })
  })

  it('正常完成多屏快照下发、全局坐标换算并返回精确 HEX/RGB/HSL', async () => {
    const h = createHarness()
    const pickPromise = h.picker.pick()
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(h.createdWindows.length, 1)
    const win = h.createdWindows[0]!
    h.emitReady(0)
    assert.equal(win.sent.length, 1)

    // 伪造错误 nonce 必须被忽略
    h.emitResult({ nonce: 'wrong-nonce', picked: { hex: '#FF0000', r: 255, g: 0, b: 0, x: 1, y: 1 } })
    // 合法提交：显示器偏移 (100, 50) + 局部 (20, 30) => 全局 (120, 80)
    h.emitResult({ nonce: win.nonce, picked: { hex: '#0a84ff', r: 10, g: 132, b: 255, x: 20, y: 30 } })

    const res = await pickPromise
    assert.ok(res)
    assert.equal(res.hex, '#0A84FF')
    assert.deepEqual(res.rgb, { r: 10, g: 132, b: 255 })
    assert.deepEqual(res.hsl, { h: 210, s: 100, l: 52 })
    assert.equal(res.x, 120)
    assert.equal(res.y, 80)
    assert.equal(res.displayId, 101)
    assert.equal(win.destroyed, true)
  })

  it('用户按 Esc / 右键取消时返回 undefined 并销毁所有遮罩窗', async () => {
    const h = createHarness({ platform: 'darwin' })
    const pickPromise = h.picker.pick()
    await new Promise(resolve => setImmediate(resolve))

    const win = h.createdWindows[0]!
    h.emitResult({ nonce: win.nonce, cancel: true })

    const res = await pickPromise
    assert.equal(res, undefined)
    assert.equal(win.destroyed, true)
  })

  it('重复并发调用必须抛出 PLUGIN_BUSY 拒绝', async () => {
    const h = createHarness()
    const first = h.picker.pick()
    await new Promise(resolve => setImmediate(resolve))

    await assert.rejects(() => h.picker.pick(), (err: Error & { code?: string }) => {
      assert.equal(err.code, 'PLUGIN_BUSY')
      return true
    })

    h.emitResult({ nonce: h.createdWindows[0]!.nonce, cancel: true })
    await first
  })

  it('显示器热插拔变更时立即中止并回收遮罩', async () => {
    const h = createHarness()
    const pickPromise = h.picker.pick()
    await new Promise(resolve => setImmediate(resolve))

    h.screenEvents.emit('display-metrics-changed')
    await assert.rejects(() => pickPromise, (err: Error & { code?: string }) => {
      assert.equal(err.code, 'SCREEN_ERROR')
      return true
    })
    assert.equal(h.createdWindows[0]!.destroyed, true)
  })

  it('不支持的平台直接 Fail-Fast 拒绝', async () => {
    const h = createHarness({ platform: 'linux' })
    await assert.rejects(() => h.picker.pick(), (err: Error & { code?: string }) => {
      assert.equal(err.code, 'NOT_SUPPORTED')
      return true
    })
  })
})

describe('hideOverlayCallerWindowForCaller (悬浮条与普通窗口遮罩隐窗恢复)', () => {
  it('悬浮条可见时通过 LauncherController 隐藏，并在取色结束后幂等恢复显示', () => {
    let launcherVisible = true
    let hideCalls = 0
    let showCalls = 0
    let rawWindowHideCalls = 0
    const launcherWebContents = { id: 88 }

    const restore = hideOverlayCallerWindowForCaller(
      { type: 'main', webContentsId: 88 },
      {
        getWebContents: (id) => (id === 88 ? launcherWebContents : undefined),
        fromWebContents: () => ({
          isDestroyed: () => false,
          isVisible: () => true,
          hide: () => { rawWindowHideCalls++ },
          show: () => {},
          focus: () => {}
        }),
        launcherWindow: {
          isLauncherWebContents: (id) => id === 88,
          isVisible: () => launcherVisible,
          hide: () => {
            hideCalls++
            launcherVisible = false
          },
          show: () => {
            showCalls++
            launcherVisible = true
          }
        }
      }
    )

    assert.equal(hideCalls, 1)
    assert.equal(rawWindowHideCalls, 0, '悬浮条必须经由 LauncherController 隐藏，不得绕过帧同步状态机')
    assert.equal(launcherVisible, false)
    assert.equal(typeof restore, 'function')

    restore?.()
    restore?.()
    assert.equal(showCalls, 1, '恢复回调必须幂等，重复调用只触发一次 show')
    assert.equal(launcherVisible, true)
  })

  it('悬浮条原本隐藏时不隐藏也不返回恢复回调', () => {
    let hideCalls = 0
    let showCalls = 0

    const restore = hideOverlayCallerWindowForCaller(
      { type: 'main', webContentsId: 88 },
      {
        getWebContents: () => undefined,
        fromWebContents: () => null,
        launcherWindow: {
          isLauncherWebContents: (id) => id === 88,
          isVisible: () => false,
          hide: () => { hideCalls++ },
          show: () => { showCalls++ }
        }
      }
    )

    assert.equal(restore, undefined)
    assert.equal(hideCalls, 0)
    assert.equal(showCalls, 0)
  })

  it('普通主窗口可见时隐藏并在结束后显示聚焦；窗口销毁时恢复回调安全无操作', () => {
    let visible = true
    let destroyed = false
    let showCalls = 0
    let focusCalls = 0
    const mainContents = { id: 1 }

    const restore = hideOverlayCallerWindowForCaller(
      { type: 'main', webContentsId: 1 },
      {
        getWebContents: (id) => (id === 1 ? mainContents : undefined),
        fromWebContents: () => ({
          isDestroyed: () => destroyed,
          isVisible: () => visible,
          hide: () => { visible = false },
          show: () => { showCalls++; visible = true },
          focus: () => { focusCalls++ }
        }),
        launcherWindow: {
          isLauncherWebContents: (id) => id === 88,
          isVisible: () => false,
          hide: () => {},
          show: () => {}
        }
      }
    )

    assert.equal(visible, false)
    assert.equal(typeof restore, 'function')
    restore?.()
    restore?.()
    assert.equal(showCalls, 1)
    assert.equal(focusCalls, 1)

    // 边界：取色期间窗口被销毁时，恢复回调不得抛错或操作已销毁窗口
    visible = true
    const restoreDestroyed = hideOverlayCallerWindowForCaller(
      { type: 'main', webContentsId: 1 },
      {
        getWebContents: () => mainContents,
        fromWebContents: () => ({
          isDestroyed: () => destroyed,
          isVisible: () => visible,
          hide: () => { visible = false },
          show: () => { showCalls++ },
          focus: () => { focusCalls++ }
        })
      }
    )
    destroyed = true
    restoreDestroyed?.()
    assert.equal(showCalls, 1)
    assert.equal(focusCalls, 1)
  })
})
