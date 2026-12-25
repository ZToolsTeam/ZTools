import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { WindowRegistry } from '../../src/main/windows/window-registry.js'

class NativeWindow extends EventEmitter {
  static latest: NativeWindow
  visible = false
  focused = false
  destroyed = false
  occluded = false
  resizable = false
  resizableHistory: boolean[] = []
  shows = 0
  hides = 0
  workspaceConversions = 0
  bounds = { x: 0, y: 0, width: 750, height: 480 }
  webContents = Object.assign(new EventEmitter(), {
    id: 100,
    mainFrame: { frame: 'main-launcher' },
    isDestroyed: () => this.destroyed,
    setBackgroundThrottling: (_enabled: boolean) => undefined,
    setFrameRate: (_fps: number) => undefined,
    executeJavaScript: async () => true
  })
  constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
    super()
    this.resizable = Boolean(options.resizable)
    if (typeof options.height === 'number') {
      this.bounds = { ...this.bounds, height: options.height }
    }
    NativeWindow.latest = this
  }
  isVisible(): boolean { return this.visible && !this.occluded }
  isFocused(): boolean { return this.focused }
  isDestroyed(): boolean { return this.destroyed }
  isMinimized(): boolean { return false }
  isResizable(): boolean { return this.resizable }
  setResizable(flag: boolean): void { this.resizable = flag; this.resizableHistory.push(flag) }
  restore(): void { this.visible = true }
  show(): void { this.shows++; this.visible = true; this.emit('show') }
  focus(): void { this.focused = true; this.emit('focus') }
  hide(): void {
    this.hides++
    this.visible = false
    const wasFocused = this.focused
    this.focused = false
    if (wasFocused) this.emit('blur')
    this.emit('hide')
  }
  destroy(): void { this.destroyed = true; this.webContents.emit('destroyed'); this.emit('closed') }
  setVisibleOnAllWorkspaces(): void { this.workspaceConversions++ }
  getBounds(): typeof this.bounds { return this.bounds }
  setBounds(bounds: typeof this.bounds): void {
    // 模拟 Windows 下 resizable=false 时高度无法改变的场景，验证控制器临时开启再还原
    if (!this.resizable && bounds.height !== this.bounds.height) {
      this.bounds = { ...bounds, height: this.bounds.height }
      return
    }
    this.bounds = bounds
  }
  async loadURL(): Promise<void> {}
}

// 只替换原生 Electron 边界；真实 LauncherController、FrameSyncManager、WindowRegistry 串联运行。
let activeWorkArea = { x: 0, y: 0, width: 1920, height: 1080 }
const screen = Object.assign(new EventEmitter(), {
  getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  getDisplayNearestPoint: () => ({ workArea: activeWorkArea }),
  getDisplayMatching: () => ({ workArea: activeWorkArea }),
  getPrimaryDisplay: () => ({ workArea: activeWorkArea })
})
let dialogShowOpenHandler: (
  owner: unknown,
  options: Electron.OpenDialogOptions
) => Promise<Electron.OpenDialogReturnValue> = async () => ({ canceled: true, filePaths: [] })
const handlers = new Map<string, unknown>()
const electron = {
  BrowserWindow: NativeWindow,
  screen,
  nativeTheme: { shouldUseDarkColors: true },
  dialog: {
    showOpenDialog: (owner: unknown, options: Electron.OpenDialogOptions) =>
      dialogShowOpenHandler(owner, options)
  },
  ipcMain: { handle: (name: string, fn: unknown) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) }
}
const modules = require('node:module') as { _load: (name: string, ...args: unknown[]) => unknown }
const originalLoad = modules._load
let Controller: typeof import('../../src/main/windows/launcher-controller.js').LauncherController
let handleBeforeInput: typeof import('../../src/main/windows/launcher-controller.js').handleLauncherBeforeInputEvent
try {
  modules._load = function (name, ...args) { return name === 'electron' ? electron : originalLoad.call(this, name, ...args) }
  const launcherModule = require('../../src/main/windows/launcher-controller.js') as typeof import('../../src/main/windows/launcher-controller.js')
  Controller = launcherModule.LauncherController
  handleBeforeInput = launcherModule.handleLauncherBeforeInputEvent
} finally {
  modules._load = originalLoad
}

test('悬浮条跨窗口状态唤醒、失焦撤下及资源清理', async () => {
  let dashboardHides = 0
  const controller = new Controller({ icon: {} as Electron.NativeImage, registry: new WindowRegistry(),
    showMainWindow: () => undefined, hideMainWindow: () => { dashboardHides++ }
  })
  controller.register()
  try {
    controller.show()
    await new Promise(resolve => setImmediate(resolve))
    const window = NativeWindow.latest
    if (process.platform === 'darwin') {
      assert.equal(window.options.type, 'panel')
      assert.equal(window.options.fullscreenable, false, '跨桌面面板不能同时成为全屏主窗口')
      assert.equal(window.workspaceConversions, 0, 'panel 已支持跨桌面，不能再改变整个应用的激活策略')
    }
    assert.equal(controller.isFocused(), true)
    // 仍映射在别处但未聚焦：下一次快捷键应显示，而不能反向隐藏。
    window.focused = false
    const shows = window.shows
    controller.toggle()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(window.shows, shows + 1)
    assert.equal(controller.isFocused(), true)
    controller.toggle()
    assert.equal(window.visible, false)
    controller.show()
    await new Promise(resolve => setImmediate(resolve))
    window.occluded = true
    window.focused = false
    window.emit('blur')
    assert.equal(window.visible, false, 'isVisible=false 也必须实际 hide')
    window.occluded = false
    controller.toggle()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(controller.isFocused(), true)
    assert.ok(dashboardHides >= 3)
  } finally {
    controller.stop()
  }
  assert.equal(NativeWindow.latest.destroyed, true)
  assert.equal(handlers.size, 0)
  assert.equal(screen.listenerCount('display-metrics-changed'), 0)
  assert.equal(screen.listenerCount('display-removed'), 0)
})

test('悬浮条：支持跟随鼠标位置弹出与面板数据/全类型固定/排序/打开 IPC 桥接', async () => {
  const pinCalls: Array<{ id: string; itemType: string }> = []
  const setPinCalls: Array<{ entry: unknown; pinned: unknown; caller?: CallerIdentity | undefined }> = []
  const reorderCalls: unknown[] = []
  const openCalls: Array<{ id: string; itemType: string; query?: string | undefined; action?: unknown }> = []
  const registry = new WindowRegistry()

  const mainWebContents = Object.assign(new EventEmitter(), {
    id: 50,
    mainFrame: { frame: 'main-dashboard' },
    isDestroyed: () => false
  }) as unknown as Electron.WebContents
  registry.registerMain(mainWebContents)

  const popoutWebContents = Object.assign(new EventEmitter(), {
    id: 51,
    mainFrame: { frame: 'popout' },
    isDestroyed: () => false
  }) as unknown as Electron.WebContents
  registry.registerMain(popoutWebContents)

  const pluginWebContents = Object.assign(new EventEmitter(), {
    id: 52,
    mainFrame: { frame: 'plugin' },
    isDestroyed: () => false
  }) as unknown as Electron.WebContents
  registry.registerPlugin(pluginWebContents, 'third-party-plugin', 'inst-1')

  const controller = new Controller({
    icon: {} as Electron.NativeImage,
    registry,
    isAuthorizedCaller: ({ senderId }) => senderId === mainWebContents.id || senderId === NativeWindow.latest?.webContents.id,
    showMainWindow: () => undefined,
    hideMainWindow: () => undefined,
    panelBridge: {
      getData: async () => ({ success: true, data: { items: [{ id: 'json-format', type: 'plugin', pinned: true }] } }),
      togglePin: async (id, itemType) => {
        pinCalls.push({ id, itemType })
        return { success: true }
      },
      setPin: async (entry, pinned, caller) => {
        setPinCalls.push({ entry, pinned, caller })
        return { success: true, pinned: Boolean(pinned), pinKey: 'builtin:system:lock', pinnedEntries: [] }
      },
      reorderPins: async (order) => {
        reorderCalls.push(order)
        return { success: true, pinnedEntries: [] }
      },
      openItem: async (id, itemType, query, action) => {
        openCalls.push({ id, itemType, query, action })
        if (id === 'file:missing') {
          throw new Error('固定项目标不存在或已失效')
        }
        if (id === 'file:soft-fail') {
          return { success: false, error: '目标打开失败' }
        }
        return { success: true }
      }
    }
  })

  controller.register()
  try {
    controller.show({ position: 'cursor' })
    await new Promise(resolve => setImmediate(resolve))
    const window = NativeWindow.latest
    assert.equal(window.visible, true)
    assert.equal(controller.webContentsId, window.webContents.id)
    // 鼠标在 (100, 100)，窗口应当按光标相对位置定位而非屏幕正中心 (585, 194)
    assert.notEqual(window.bounds.x, 585)

    // 与 launcher-controller 中 ipcMain.handle 的真实签名一致：(event, action, payload)
    const callHandler = handlers.get('ztools:launcher_call') as (
      event: unknown,
      action: string,
      payload?: Record<string, unknown>
    ) => Promise<Record<string, unknown>>
    assert.equal(typeof callHandler, 'function')

    const validLauncherEvent = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
    const validMainEvent = { sender: mainWebContents, senderFrame: (mainWebContents as unknown as { mainFrame: unknown }).mainFrame }

    const panelDataRes = await callHandler(validLauncherEvent, 'get_panel_data')
    assert.equal(panelDataRes.success, true)
    assert.equal((panelDataRes.data as { items: unknown[] }).items.length, 1)

    const pinRes = await callHandler(validLauncherEvent, 'toggle_pin', { id: 'json-format', itemType: 'plugin' })
    assert.equal(pinRes.success, true)
    assert.deepEqual(pinCalls, [{ id: 'json-format', itemType: 'plugin' }])

    const setPinRes = await callHandler(validMainEvent, 'set_pin', {
      entry: { kind: 'builtin', commandKey: 'system:lock' },
      pinned: true
    })
    assert.equal(setPinRes.success, true)
    assert.equal(setPinCalls.length, 1)
    assert.equal(setPinCalls[0]?.caller?.webContentsId, mainWebContents.id)

    const reorderRes = await callHandler(validLauncherEvent, 'reorder_pins', { order: ['builtin:system:lock'] })
    assert.equal(reorderRes.success, true)
    assert.deepEqual(reorderCalls, [['builtin:system:lock']])

    // 已下线的 add_local_app 动作必须明确拒绝
    const addRes = await callHandler(validLauncherEvent, 'add_local_app')
    assert.deepEqual(addRes, { success: false, error: '未知动作' })

    // 打开已失效固定项失败（抛错或返回 success: false）时保持悬浮条可见以显示错误提示
    const missingOpenRes = await callHandler(validLauncherEvent, 'open_panel_item', {
      id: 'file:missing',
      itemType: 'pinned',
      action: 'open'
    })
    assert.equal(missingOpenRes.success, false)
    assert.match(String(missingOpenRes.error), /不存在或已失效/)
    assert.equal(window.visible, true)

    const softFailRes = await callHandler(validLauncherEvent, 'open_panel_item', {
      id: 'file:soft-fail',
      itemType: 'pinned',
      action: 'reveal'
    })
    assert.equal(softFailRes.success, false)
    assert.equal(window.visible, true)

    // 成功打开后应自动隐藏悬浮条
    const openRes = await callHandler(validLauncherEvent, 'open_panel_item', {
      id: 'sys-calc',
      itemType: 'system_tool',
      query: 'calc',
      action: 'reveal'
    })
    assert.equal(openRes.success, true)
    assert.equal(window.visible, false)
    assert.deepEqual(openCalls.at(-1), { id: 'sys-calc', itemType: 'system_tool', query: 'calc', action: 'reveal' })

    // 破坏性安全断言：拒绝插件窗口、popout 窗口、未注册发送方、iframe 与 null frame，且绝不执行任何动作
    const beforeSetPinCount = setPinCalls.length
    const badEvents: unknown[] = [
      undefined,
      {},
      { sender: { id: 9999, mainFrame: { frame: 'unknown' } }, senderFrame: { frame: 'unknown' } },
      { sender: pluginWebContents, senderFrame: (pluginWebContents as unknown as { mainFrame: unknown }).mainFrame },
      { sender: popoutWebContents, senderFrame: (popoutWebContents as unknown as { mainFrame: unknown }).mainFrame },
      { sender: window.webContents, senderFrame: { frame: 'iframe-child' } },
      { sender: window.webContents, senderFrame: null }
    ]
    for (const badEvent of badEvents) {
      for (const action of ['get_panel_data', 'set_pin', 'reorder_pins', 'show', 'hide', 'toggle', 'expand_to_dashboard']) {
        const denied = await callHandler(badEvent, action, {
          entry: { kind: 'builtin', commandKey: 'hack' },
          pinned: true
        })
        assert.equal(denied.success, false)
        assert.equal(denied.error, '无权调用悬浮条宿主接口')
      }
    }
    assert.equal(setPinCalls.length, beforeSetPinCount)

    // payload 伪造 attributedPlugin 同样被拒
    const spoofedPayloadRes = await callHandler(validLauncherEvent, 'set_pin', {
      entry: { kind: 'builtin', commandKey: 'hack' },
      pinned: true,
      attributedPlugin: { pluginId: 'evil' }
    })
    assert.equal(spoofedPayloadRes.success, false)
    assert.equal(spoofedPayloadRes.error, '无权调用悬浮条宿主接口')
    assert.equal(setPinCalls.length, beforeSetPinCount)
  } finally {
    controller.stop()
  }
})

test('launcher_call 拒绝带 attributedPlugin 或 stalePluginSession 的伪装调用方', async () => {
  const spoofedMainFrame = { frame: 'main' }
  const fakeRegistry = {
    get: (id: number): CallerIdentity | undefined => {
      if (id === 201) {
        return {
          type: 'main',
          webContentsId: 201,
          attributedPlugin: {
            pluginId: 'declarative-plugin',
            sessionId: 'sess-1',
            permissions: new Set(),
            source: 'installed'
          }
        }
      }
      if (id === 202) {
        return {
          type: 'main',
          webContentsId: 202,
          stalePluginSession: true
        }
      }
      return undefined
    }
  } as unknown as WindowRegistry

  let called = false
  const controller = new Controller({
    icon: {} as Electron.NativeImage,
    registry: fakeRegistry,
    showMainWindow: () => { called = true },
    hideMainWindow: () => undefined,
    panelBridge: {
      getData: async () => { called = true; return { success: true } },
      togglePin: async () => { called = true; return { success: true } },
      setPin: async () => { called = true; return { success: true } },
      openItem: async () => { called = true; return { success: true } }
    }
  })

  controller.register()
  try {
    const callHandler = handlers.get('ztools:launcher_call') as (
      event: unknown,
      action: string,
      payload?: Record<string, unknown>
    ) => Promise<Record<string, unknown>>

    for (const senderId of [201, 202]) {
      for (const action of ['get_panel_data', 'set_pin', 'show', 'expand_to_dashboard']) {
        const res = await callHandler({ sender: { id: senderId, mainFrame: spoofedMainFrame }, senderFrame: spoofedMainFrame }, action, {})
        assert.equal(res.success, false)
        assert.equal(res.error, '无权调用悬浮条宿主接口')
      }
    }
    assert.equal(called, false)
  } finally {
    controller.stop()
  }
})

test('悬浮窗 before-input 仅拦截纯 Alt+Space，不误拦其它带修饰键的 Space 组合', () => {
  let hideCalls = 0
  let prevented = 0
  const fakeEvent = { preventDefault: () => { prevented += 1 } }
  const fakeTarget = { hide: () => { hideCalls += 1 } }
  // Alt+Shift+Space / Ctrl+Alt+Space 不得被纯 Alt+Space 逻辑误拦
  assert.equal(
    handleBeforeInput(fakeEvent, { alt: true, shift: true, code: 'Space', key: ' ', type: 'keyDown' }, fakeTarget),
    false
  )
  assert.equal(
    handleBeforeInput(fakeEvent, { alt: true, control: true, code: 'Space', key: ' ', type: 'keyDown' }, fakeTarget),
    false
  )
  assert.equal(hideCalls, 0)
  assert.equal(prevented, 0)

  // 纯 Alt+Space 仍照常拦截并隐藏
  assert.equal(
    handleBeforeInput(fakeEvent, { alt: true, code: 'Space', key: ' ', type: 'keyDown' }, fakeTarget),
    true
  )
  assert.equal(hideCalls, 1)
  assert.equal(prevented, 1)
})

test('悬浮条动态高度 resize_height：顶锚定、resizable 临时解锁恢复、矮屏 75% 钳制与底部越界收敛', async () => {
  activeWorkArea = { x: 0, y: 0, width: 1920, height: 1080 }
  const registry = new WindowRegistry()
  const controller = new Controller({
    icon: {} as Electron.NativeImage,
    registry,
    showMainWindow: () => undefined,
    hideMainWindow: () => undefined
  })
  controller.register()
  try {
    controller.show()
    await new Promise(resolve => setImmediate(resolve))
    const window = NativeWindow.latest
    const callHandler = handlers.get('ztools:launcher_call') as (
      event: unknown,
      action: string,
      payload?: unknown
    ) => Promise<Record<string, unknown>>
    const validEvent = { sender: window.webContents, senderFrame: window.webContents.mainFrame }

    const initialX = window.bounds.x
    const initialY = window.bounds.y
    window.resizableHistory = []

    // 正常拉伸到 601px：保持 x / y 顶锚定不变，并在 resizable=false 期间临时开启后恢复
    const growRes = await callHandler(validEvent, 'resize_height', { height: 601 })
    assert.deepEqual(growRes, { success: true, height: 601, maxHeight: 620 })
    assert.equal(window.bounds.x, initialX)
    assert.equal(window.bounds.y, initialY)
    assert.equal(window.bounds.height, 601)
    assert.equal(window.isResizable(), false)
    assert.deepEqual(window.resizableHistory, [true, false])

    // 低于下限 400px 钳制至 400px
    const minRes = await callHandler(validEvent, 'resize_height', { height: 220 })
    assert.deepEqual(minRes, { success: true, height: 400, maxHeight: 620 })
    assert.equal(window.bounds.height, 400)
    assert.equal(window.bounds.y, initialY)

    // 矮屏 720px：上限为 floor(720 * 0.75) = 540；且窗口 y 靠下时底部不越出 workArea
    activeWorkArea = { x: 0, y: 0, width: 1280, height: 720 }
    window.bounds = { x: 265, y: 300, width: 750, height: 400 }
    const shortRes = await callHandler(validEvent, 'resize_height', { height: 601 })
    assert.deepEqual(shortRes, { success: true, height: 540, maxHeight: 540 })
    assert.equal(window.bounds.height, 540)
    assert.equal(window.bounds.y, 180, '底部越出 720px 工作区时应由 clampBoundsToWorkArea 安全上移')

    // 非法载荷拒绝，不改窗口 bounds
    const beforeBounds = { ...window.bounds }
    for (const bad of [undefined, null, '500', {}, { height: NaN }, { height: Infinity }, { height: 0 }, { height: -10 }]) {
      const badRes = await callHandler(validEvent, 'resize_height', bad)
      assert.equal(badRes.success, false)
      assert.deepEqual(window.bounds, beforeBounds)
    }
  } finally {
    activeWorkArea = { x: 0, y: 0, width: 1920, height: 1080 }
    controller.stop()
  }
})

test('悬浮条 pick_and_pin_files 与 pin_dropped_files：withNativeDialog 防 blur 隐藏、模式与非法输入校验', async () => {
  const pinnedBatches: string[][] = []
  const dialogOptionsSeen: Electron.OpenDialogOptions[] = []
  const registry = new WindowRegistry()
  const controller = new Controller({
    icon: {} as Electron.NativeImage,
    registry,
    showMainWindow: () => undefined,
    hideMainWindow: () => undefined,
    panelBridge: {
      getData: async () => ({ success: true }),
      togglePin: async () => ({ success: true }),
      openItem: async () => ({ success: true }),
      pinLocalPaths: async (paths) => {
        pinnedBatches.push([...paths])
        return { success: true, added: paths.map((p) => `file:${p}`), skipped: [], pinnedEntries: [] }
      }
    }
  })

  controller.register()
  try {
    controller.show()
    await new Promise(resolve => setImmediate(resolve))
    const window = NativeWindow.latest
    const callHandler = handlers.get('ztools:launcher_call') as (
      event: unknown,
      action: string,
      payload?: unknown
    ) => Promise<Record<string, unknown>>
    const validEvent = { sender: window.webContents, senderFrame: window.webContents.mainFrame }

    // 1. pick_and_pin_files 打开原生对话框期间触发 blur，不得隐藏悬浮条，关闭后自动 focus
    dialogShowOpenHandler = async (_owner, options) => {
      dialogOptionsSeen.push(options)
      window.focused = false
      window.emit('blur')
      assert.equal(window.visible, true, '原生对话框打开期间 blur 不得隐藏悬浮条')
      return { canceled: false, filePaths: ['C:\\Tools\\App.exe', 'C:\\Docs'] }
    }
    const pickedRes = await callHandler(validEvent, 'pick_and_pin_files', { mode: 'file' })
    assert.equal(pickedRes.success, true)
    assert.equal(pickedRes.canceled, false)
    assert.equal(window.visible, true)
    assert.equal(window.focused, true, '原生对话框关闭后应自动恢复悬浮条焦点')
    assert.deepEqual(dialogOptionsSeen.at(-1)?.properties, ['openFile', 'multiSelections'])
    assert.deepEqual(pinnedBatches, [['C:\\Tools\\App.exe', 'C:\\Docs']])

    // 2. mode === 'directory' 传 openDirectory；取消时不调用 pinLocalPaths
    dialogShowOpenHandler = async (_owner, options) => {
      dialogOptionsSeen.push(options)
      return { canceled: true, filePaths: [] }
    }
    const canceledRes = await callHandler(validEvent, 'pick_and_pin_files', { mode: 'directory' })
    assert.deepEqual(canceledRes, { success: true, canceled: true, added: [], skipped: [] })
    assert.deepEqual(dialogOptionsSeen.at(-1)?.properties, ['openDirectory', 'multiSelections'])
    assert.equal(pinnedBatches.length, 1)

    // 3. mode === 'any' 随平台映射
    await callHandler(validEvent, 'pick_and_pin_files', { mode: 'any' })
    assert.deepEqual(
      dialogOptionsSeen.at(-1)?.properties,
      process.platform === 'darwin'
        ? ['openFile', 'openDirectory', 'multiSelections']
        : ['openFile', 'multiSelections']
    )

    // 4. 非法 pick mode 一律拒绝
    for (const bad of [{ mode: 'all' }, { mode: 123 }, { mode: null }, 'file']) {
      const res = await callHandler(validEvent, 'pick_and_pin_files', bad)
      assert.equal(res.success, false)
    }

    // 5. pin_dropped_files 正常批量固定与非法入参拦截
    const dropRes = await callHandler(validEvent, 'pin_dropped_files', {
      paths: ['C:\\Projects\\ZTools']
    })
    assert.equal(dropRes.success, true)
    assert.deepEqual(pinnedBatches.at(-1), ['C:\\Projects\\ZTools'])

    const tooManyPaths = Array.from({ length: 51 }, (_, index) => `C:\\file-${index}.txt`)
    for (const badPayload of [
      undefined,
      null,
      {},
      { paths: [] },
      { paths: 'C:\\a.txt' },
      { paths: [''] },
      { paths: [123] },
      { paths: ['C:\\bad\0path.txt'] },
      { paths: tooManyPaths }
    ]) {
      const badRes = await callHandler(validEvent, 'pin_dropped_files', badPayload)
      assert.equal(badRes.success, false, JSON.stringify(badPayload))
    }

    // 6. 非宿主/iframe 调用新动作均被拦截
    const iframeEvent = { sender: window.webContents, senderFrame: { frame: 'child-iframe' } }
    for (const action of ['resize_height', 'pick_and_pin_files', 'pin_dropped_files']) {
      const denied = await callHandler(iframeEvent, action, { height: 500, paths: ['C:\\a.txt'] })
      assert.equal(denied.success, false)
      assert.equal(denied.error, '无权调用悬浮条宿主接口')
    }
  } finally {
    dialogShowOpenHandler = async () => ({ canceled: true, filePaths: [] })
    controller.stop()
  }
})
