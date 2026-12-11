import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { BrowserWindow, Session, WebContents } from 'electron'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import type { ZToolsResponse } from '../../src/contracts/ipc.js'
import type { IpcRouterOptions } from '../../src/main/ipc/router.js'
import type { CoreServices } from '../../src/main/services/core-services.js'
import type { FileSystemService } from '../../src/main/services/file-system-service.js'
import { WindowService } from '../../src/main/services/window-service.js'
import {
  DEFAULT_ACCENT_THEME,
  DEFAULT_THEME_SCHEME,
  getTitleBarOverlayOptions,
  getWindowBackgroundColor,
  getWindowThemePalette,
  isAccentTheme,
  isThemeScheme,
  MAIN_TITLE_BAR_HEIGHT,
  normalizeAccentTheme,
  normalizeThemeScheme,
  POPOUT_TITLE_BAR_HEIGHT,
  TRANSPARENT_TITLE_BAR_OVERLAY_COLOR,
  updateMainWindowTheme,
  updateWindowTheme,
  WINDOW_SCHEME_PALETTES,
  type AccentTheme,
  type ThemeScheme,
  type WindowThemePaletteEntry
} from '../../src/main/windows/main-window.js'
import { WindowRegistry } from '../../src/main/windows/window-registry.js'

const ALL_SCHEMES: readonly ThemeScheme[] = ['solid', 'high-contrast']
const ALL_ACCENTS: readonly AccentTheme[] = ['ember', 'glacier', 'jade', 'iris', 'crimson', 'mono']

const EXPECTED_PALETTES: Record<ThemeScheme, Record<AccentTheme, WindowThemePaletteEntry>> = {
  solid: {
    ember: { lightCanvas: '#f4f3f0', darkCanvas: '#0b0b0c', lightSymbol: '#55555c', darkSymbol: '#a0a0a8' },
    glacier: { lightCanvas: '#f2f5f8', darkCanvas: '#0a0d12', lightSymbol: '#475569', darkSymbol: '#94a3b8' },
    jade: { lightCanvas: '#f1f5f3', darkCanvas: '#090e0c', lightSymbol: '#495a52', darkSymbol: '#9ab0a5' },
    iris: { lightCanvas: '#f4f3f8', darkCanvas: '#0b0a10', lightSymbol: '#534d69', darkSymbol: '#a59fbd' },
    crimson: { lightCanvas: '#f5f3f4', darkCanvas: '#0c0a0b', lightSymbol: '#574f53', darkSymbol: '#aba0a5' },
    mono: { lightCanvas: '#f4f4f5', darkCanvas: '#09090b', lightSymbol: '#52525b', darkSymbol: '#a1a1aa' }
  },
  'high-contrast': {
    ember: { lightCanvas: '#f1ece6', darkCanvas: '#141210', lightSymbol: '#3f352e', darkSymbol: '#dcd4cc' },
    glacier: { lightCanvas: '#eaf0f8', darkCanvas: '#0c111a', lightSymbol: '#263854', darkSymbol: '#d4e2f5' },
    jade: { lightCanvas: '#eaf2ee', darkCanvas: '#0c1411', lightSymbol: '#1c4a39', darkSymbol: '#d2ece0' },
    iris: { lightCanvas: '#efecf8', darkCanvas: '#100e18', lightSymbol: '#382a63', darkSymbol: '#ddd6f7' },
    crimson: { lightCanvas: '#f4ecee', darkCanvas: '#150e11', lightSymbol: '#542435', darkSymbol: '#f0d4de' },
    mono: { lightCanvas: '#eceef1', darkCanvas: '#0d0e11', lightSymbol: '#18181b', darkSymbol: '#e4e4e7' }
  }
}

/** 从前端 scheme 源码文件中解析导出常量（纯文本正则解析，不依赖打包器） */
function parseFrontendWindowPalettes(source: string, constName: string): Record<string, WindowThemePaletteEntry> {
  const blockPattern = new RegExp(
    `export\\s+const\\s+${constName}\\s*=\\s*Object\\.freeze\\(\\{([\\s\\S]*?)\\n\\}\\)`,
    'm'
  )
  const blockMatch = blockPattern.exec(source)
  assert.ok(blockMatch?.[1], `未能在前端 scheme 文件中找到 ${constName}`)
  const result: Record<string, WindowThemePaletteEntry> = {}
  const entryPattern =
    /(\w+)\s*:\s*\{\s*lightCanvas\s*:\s*'([^']+)'\s*,\s*darkCanvas\s*:\s*'([^']+)'\s*,\s*lightSymbol\s*:\s*'([^']+)'\s*,\s*darkSymbol\s*:\s*'([^']+)'\s*\}/g
  for (const match of blockMatch[1].matchAll(entryPattern)) {
    const [, accent, lightCanvas, darkCanvas, lightSymbol, darkSymbol] = match
    if (accent && lightCanvas && darkCanvas && lightSymbol && darkSymbol) {
      result[accent] = { lightCanvas, darkCanvas, lightSymbol, darkSymbol }
    }
  }
  return result
}

async function resolveRepoRoot(): Promise<string | null> {
  let cursor = __dirname
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(cursor, 'frontend', 'src', 'themes', 'schemes', 'solid.js')
    try {
      await fs.access(candidate)
      return cursor
    } catch {
      const parent = path.dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  }
  return null
}

test('window-theme-palettes 覆盖全部方案与主题色组合，并严格防御非法与原型污染输入', () => {
  assert.equal(DEFAULT_THEME_SCHEME, 'solid')
  assert.equal(DEFAULT_ACCENT_THEME, 'ember')

  for (const scheme of ALL_SCHEMES) {
    assert.equal(isThemeScheme(scheme), true)
    assert.equal(normalizeThemeScheme(scheme), scheme)
  }
  for (const invalid of ['', 'glass', 'SOLID', null, undefined, 0, 123, {}, '__proto__', 'constructor', 'toString']) {
    assert.equal(isThemeScheme(invalid), false)
    assert.equal(normalizeThemeScheme(invalid), 'solid')
  }

  for (const accent of ALL_ACCENTS) {
    assert.equal(isAccentTheme(accent), true)
    assert.equal(normalizeAccentTheme(accent), accent)
  }
  for (const invalid of ['', 'blue', null, undefined, '__proto__', 'constructor']) {
    assert.equal(isAccentTheme(invalid), false)
    assert.equal(normalizeAccentTheme(invalid), 'ember')
  }

  for (const scheme of ALL_SCHEMES) {
    for (const accent of ALL_ACCENTS) {
      const expected = EXPECTED_PALETTES[scheme][accent]
      assert.deepEqual(WINDOW_SCHEME_PALETTES[scheme][accent], expected)

      assert.deepEqual(getWindowThemePalette(false, accent, scheme), {
        canvas: expected.lightCanvas,
        symbol: expected.lightSymbol
      })
      assert.deepEqual(getWindowThemePalette(true, accent, scheme), {
        canvas: expected.darkCanvas,
        symbol: expected.darkSymbol
      })

      assert.equal(getWindowBackgroundColor(false, accent, scheme), expected.lightCanvas)
      assert.equal(getWindowBackgroundColor(true, accent, scheme), expected.darkCanvas)
      assert.deepEqual(getTitleBarOverlayOptions(false, MAIN_TITLE_BAR_HEIGHT, accent, scheme), {
        color: TRANSPARENT_TITLE_BAR_OVERLAY_COLOR,
        symbolColor: expected.lightSymbol,
        height: MAIN_TITLE_BAR_HEIGHT
      })
      assert.deepEqual(getTitleBarOverlayOptions(true, POPOUT_TITLE_BAR_HEIGHT, accent, scheme), {
        color: TRANSPARENT_TITLE_BAR_OVERLAY_COLOR,
        symbolColor: expected.darkSymbol,
        height: POPOUT_TITLE_BAR_HEIGHT
      })
    }
  }

  // 默认参数向后兼容：省略 scheme 默认回落 solid
  assert.equal(getWindowBackgroundColor(false, 'glacier'), EXPECTED_PALETTES.solid.glacier.lightCanvas)
  assert.equal(getWindowBackgroundColor(true, 'jade'), EXPECTED_PALETTES.solid.jade.darkCanvas)
})

test('Electron 主进程 WINDOW_SCHEME_PALETTES 与前端 solid.js / high-contrast.js 色板 100% 字节一致', async () => {
  const repoRoot = await resolveRepoRoot()
  assert.ok(repoRoot, '未能定位仓库根目录下的 frontend/src/themes/schemes/')

  const solidSource = await fs.readFile(
    path.join(repoRoot, 'frontend', 'src', 'themes', 'schemes', 'solid.js'),
    'utf8'
  )
  const highContrastSource = await fs.readFile(
    path.join(repoRoot, 'frontend', 'src', 'themes', 'schemes', 'high-contrast.js'),
    'utf8'
  )

  const frontendSolid = parseFrontendWindowPalettes(solidSource, 'SOLID_WINDOW_PALETTES')
  const frontendHighContrast = parseFrontendWindowPalettes(highContrastSource, 'HIGH_CONTRAST_WINDOW_PALETTES')

  assert.deepEqual(frontendSolid, WINDOW_SCHEME_PALETTES.solid)
  assert.deepEqual(frontendHighContrast, WINDOW_SCHEME_PALETTES['high-contrast'])
})

test('updateMainWindowTheme 与 updateWindowTheme 正确透传 scheme 并隔离底层异常', () => {
  const overlays: Electron.TitleBarOverlayOptions[] = []
  const backgrounds: string[] = []
  let destroyed = false
  let throwOverlayError = false

  const win = {
    isDestroyed: () => destroyed,
    setTitleBarOverlay: (opts: Electron.TitleBarOverlayOptions) => {
      if (throwOverlayError) throw new Error('OVERLAY_FAILED')
      overlays.push(opts)
    },
    setBackgroundColor: (bg: string) => {
      backgrounds.push(bg)
    }
  }

  updateMainWindowTheme(win, false, 'jade', 'win32', 'high-contrast')
  assert.deepEqual(overlays.at(-1), {
    color: TRANSPARENT_TITLE_BAR_OVERLAY_COLOR,
    symbolColor: '#1c4a39',
    height: MAIN_TITLE_BAR_HEIGHT
  })
  assert.equal(backgrounds.at(-1), '#eaf2ee')

  updateWindowTheme(win, true, 'iris', POPOUT_TITLE_BAR_HEIGHT, 'darwin', 'high-contrast')
  assert.equal(overlays.length, 1)
  assert.equal(backgrounds.at(-1), '#100e18')

  throwOverlayError = true
  updateWindowTheme(win, true, 'mono', POPOUT_TITLE_BAR_HEIGHT, 'win32', 'high-contrast')
  assert.equal(overlays.length, 1)
  assert.equal(backgrounds.at(-1), '#0d0e11')

  destroyed = true
  updateMainWindowTheme(win, false, 'ember', 'win32', 'solid')
  assert.equal(backgrounds.length, 3)
})

test('WindowService 缓存并向既有与新建独立弹出窗口同步 theme scheme', async () => {
  class FakePopoutWindow extends EventEmitter {
    #destroyed = false
    overlays: Electron.TitleBarOverlayOptions[] = []
    backgrounds: string[] = []
    readonly webContents: WebContents

    constructor(id: number) {
      super()
      const wc = new EventEmitter() as unknown as WebContents & {
        id: number
        session: Session
        isDestroyed(): boolean
        getURL(): string
      }
      wc.id = id
      wc.session = {} as Session
      wc.isDestroyed = () => this.#destroyed
      wc.getURL = () => 'ztools://web/index.html#/popout/json-formatter'
      this.webContents = wc
    }

    isDestroyed(): boolean { return this.#destroyed }
    isMinimized(): boolean { return false }
    isMaximized(): boolean { return false }
    isFullScreen(): boolean { return false }
    restore(): void {}
    show(): void {}
    focus(): void {}
    getBounds() { return { x: 0, y: 0, width: 900, height: 640 } }
    getNormalBounds() { return { x: 0, y: 0, width: 900, height: 640 } }
    async loadURL(): Promise<void> {}
    setTitleBarOverlay(opts: Electron.TitleBarOverlayOptions): void { this.overlays.push(opts) }
    setBackgroundColor(color: string): void { this.backgrounds.push(color) }
    destroy(): void {
      if (this.#destroyed) return
      this.#destroyed = true
      this.emit('closed')
      this.webContents.emit('destroyed')
    }
  }

  const registry = new WindowRegistry()
  const createdWindows: FakePopoutWindow[] = []
  const constructorOptionsList: Electron.BrowserWindowConstructorOptions[] = []
  let nextId = 700
  const mainCaller: CallerIdentity = { type: 'main', webContentsId: 1 }

  const service = new WindowService(
    {} as FileSystemService,
    registry,
    registry,
    (opts) => {
      constructorOptionsList.push(opts)
      const win = new FakePopoutWindow(nextId++)
      createdWindows.push(win)
      return win as unknown as BrowserWindow
    }
  )

  try {
    // 先切至高对比度 + 翠玉深色，再新建独立窗：建窗首帧即命中高对比度色板
    service.updateTheme({ isDark: true, accent: 'jade', scheme: 'high-contrast' }, 'win32')
    await service.open({ url: 'index.html#/popout/json-formatter' }, mainCaller)
    assert.equal(constructorOptionsList[0]?.backgroundColor, '#0c1411')
    if (process.platform === 'win32') {
      assert.deepEqual(constructorOptionsList[0]?.titleBarOverlay, {
        color: TRANSPARENT_TITLE_BAR_OVERLAY_COLOR,
        symbolColor: '#d2ece0',
        height: POPOUT_TITLE_BAR_HEIGHT
      })
    }

    // 热切换回 solid + crimson 浅色，已打开窗口立即同步
    service.updateTheme({ isDark: false, accent: 'crimson', scheme: 'solid' }, 'win32')
    assert.equal(createdWindows[0]?.backgrounds.at(-1), '#f5f3f4')
    assert.deepEqual(createdWindows[0]?.overlays.at(-1), {
      color: TRANSPARENT_TITLE_BAR_OVERLAY_COLOR,
      symbolColor: '#574f53',
      height: POPOUT_TITLE_BAR_HEIGHT
    })

    // 传入非法 scheme 回退为 solid，且保留先前有效 accent/isDark
    service.updateTheme({ isDark: true, accent: 'crimson', scheme: 'high-contrast' }, 'win32')
    assert.equal(createdWindows[0]?.backgrounds.at(-1), '#150e11')
    service.updateTheme({ scheme: '__invalid__' }, 'win32')
    assert.equal(createdWindows[0]?.backgrounds.at(-1), '#0c0a0b')
  } finally {
    service.stop()
  }
})

test('LauncherController 建窗与 updateTheme 在 Win11 非透明模式下同步高对比度背景色', async () => {
  class FakeLauncherWindow extends EventEmitter {
    static latest: FakeLauncherWindow | undefined
    destroyed = false
    backgrounds: string[] = []
    webContents = Object.assign(new EventEmitter(), {
      id: 301,
      mainFrame: { frame: 'launcher' },
      isDestroyed: () => this.destroyed,
      setBackgroundThrottling: (_enabled: boolean) => undefined,
      setFrameRate: (_fps: number) => undefined,
      executeJavaScript: async () => true
    })

    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
      super()
      FakeLauncherWindow.latest = this
    }

    isVisible(): boolean { return false }
    isFocused(): boolean { return false }
    isDestroyed(): boolean { return this.destroyed }
    isMinimized(): boolean { return false }
    restore(): void {}
    show(): void {}
    focus(): void {}
    hide(): void {}
    getBounds() { return { x: 0, y: 0, width: 750, height: 480 } }
    setBounds(): void {}
    setBackgroundColor(color: string): void { this.backgrounds.push(color) }
    async loadURL(): Promise<void> {}
    destroy(): void {
      this.destroyed = true
      this.webContents.emit('destroyed')
      this.emit('closed')
    }
  }

  const fakeNativeTheme = { shouldUseDarkColors: false }
  const electronMock = {
    BrowserWindow: FakeLauncherWindow,
    screen: Object.assign(new EventEmitter(), {
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })
    }),
    nativeTheme: fakeNativeTheme,
    ipcMain: { handle: () => undefined, removeHandler: () => undefined }
  }

  const Module = require('node:module') as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown
  }
  const originalLoad = Module._load
  const launcherModulePath = require.resolve('../../src/main/windows/launcher-controller.js')
  const mainWindowModulePath = require.resolve('../../src/main/windows/main-window.js')
  const cachedLauncher = require.cache[launcherModulePath]
  const cachedMainWindow = require.cache[mainWindowModulePath]
  delete require.cache[launcherModulePath]
  delete require.cache[mainWindowModulePath]

  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') return electronMock
    return originalLoad.call(this, request, parent, isMain)
  }

  try {
    const { LauncherController } = require(launcherModulePath) as typeof import('../../src/main/windows/launcher-controller.js')
    const { isWindows11OrLater } = require(mainWindowModulePath) as typeof import('../../src/main/windows/main-window.js')
    const controller = new LauncherController({
      icon: {} as Electron.NativeImage,
      registry: new WindowRegistry(),
      darkMode: false,
      accent: 'iris',
      scheme: 'high-contrast',
      showMainWindow: () => undefined,
      hideMainWindow: () => undefined
    })

    try {
      controller.prewarm()
      const win = FakeLauncherWindow.latest
      assert.ok(win, 'prewarm 必须创建悬浮窗')
      if (isWindows11OrLater()) {
        assert.equal(win.options.transparent, false)
        assert.equal(win.options.backgroundColor, '#efecf8')

        fakeNativeTheme.shouldUseDarkColors = true
        controller.updateTheme({ isDark: true, accent: 'mono', scheme: 'high-contrast' })
        assert.equal(win.backgrounds.at(-1), '#0d0e11')

        controller.updateTheme({ isDark: false, accent: 'ember', scheme: 'solid' })
        assert.equal(win.backgrounds.at(-1), '#f4f3f0')
      } else {
        assert.equal(win.options.transparent, true)
        assert.equal(win.options.backgroundColor, '#00000000')
        controller.updateTheme({ isDark: true, accent: 'mono', scheme: 'high-contrast' })
        assert.equal(win.backgrounds.length, 0)
      }
    } finally {
      controller.stop()
    }
  } finally {
    Module._load = originalLoad
    if (cachedLauncher) require.cache[launcherModulePath] = cachedLauncher
    else delete require.cache[launcherModulePath]
    if (cachedMainWindow) require.cache[mainWindowModulePath] = cachedMainWindow
    else delete require.cache[mainWindowModulePath]
  }
})

test('IpcRouter 冷启动读取 ui.scheme 并在 config_set 切换时触发 onSchemeChanged 与 system.ThemeSchemeChange 广播', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-theme-scheme-router-'))
  const dataRoot = path.join(tempRoot, 'data')
  const webRoot = path.join(tempRoot, 'web')
  const pluginRoot = path.join(dataRoot, 'Plugins')
  const cacheRoot = path.join(tempRoot, 'cache')
  const transactionRoot = path.join(tempRoot, 'tx')
  await fs.mkdir(pluginRoot, { recursive: true })
  await fs.mkdir(webRoot, { recursive: true })
  await fs.mkdir(cacheRoot, { recursive: true })
  await fs.mkdir(transactionRoot, { recursive: true })

  const Module = require('node:module') as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown
  }
  const originalLoad = Module._load
  const ipcHandlers = new Map<string, (event: unknown, value: unknown) => unknown>()
  const createdPopoutOptions: Electron.BrowserWindowConstructorOptions[] = []

  class FakeRouterBrowserWindow extends EventEmitter {
    static fromWebContents(): null { return null }
    #destroyed = false
    readonly webContents = Object.assign(new EventEmitter(), {
      id: 901,
      session: {},
      isDestroyed: () => this.#destroyed,
      getURL: () => 'ztools://web/index.html#/popout/demo'
    })
    constructor(opts: Electron.BrowserWindowConstructorOptions) {
      super()
      createdPopoutOptions.push(opts)
    }
    isDestroyed(): boolean { return this.#destroyed }
    isMinimized(): boolean { return false }
    isMaximized(): boolean { return false }
    isFullScreen(): boolean { return false }
    show(): void {}
    focus(): void {}
    getBounds() { return { x: 0, y: 0, width: 900, height: 640 } }
    getNormalBounds() { return { x: 0, y: 0, width: 900, height: 640 } }
    setTitleBarOverlay(): void {}
    setBackgroundColor(): void {}
    async loadURL(): Promise<void> {}
    destroy(): void { this.#destroyed = true; this.emit('closed') }
  }

  const electronMock = {
    app: {
      getPath: () => tempRoot,
      getAppPath: () => tempRoot,
      isPackaged: false,
      runningUnderARM64Translation: false,
      getFileIcon: async () => ({ toDataURL: () => '' }),
      getLocale: () => 'zh-CN',
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings: () => undefined
    },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, value: unknown) => unknown) => {
        ipcHandlers.set(channel, handler)
      },
      removeHandler: (channel: string) => {
        ipcHandlers.delete(channel)
      },
      on: () => undefined,
      removeListener: () => undefined
    },
    nativeTheme: Object.assign(new EventEmitter(), {
      themeSource: 'system',
      shouldUseDarkColors: false
    }),
    globalShortcut: {
      register: () => true,
      unregister: () => undefined,
      isRegistered: () => false
    },
    BrowserWindow: FakeRouterBrowserWindow,
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    clipboard: {},
    desktopCapturer: {},
    nativeImage: {},
    net: {},
    powerSaveBlocker: { start: () => 1, stop: () => undefined },
    screen: {},
    shell: {},
    systemPreferences: {},
    utilityProcess: {}
  }

  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') return electronMock
    try {
      return originalLoad.call(this, request, parent, isMain)
    } catch (error) {
      if (request === 'ini') {
        return { parse: () => ({}), stringify: () => '' }
      }
      throw error
    }
  }

  const routerModulePath = require.resolve('../../src/main/ipc/router.js')
  const windowServiceModulePath = require.resolve('../../src/main/services/window-service.js')
  const mainWindowModulePath = require.resolve('../../src/main/windows/main-window.js')
  const cachedRouter = require.cache[routerModulePath]
  const cachedWindowService = require.cache[windowServiceModulePath]
  const cachedMainWindow = require.cache[mainWindowModulePath]
  delete require.cache[routerModulePath]
  delete require.cache[windowServiceModulePath]
  delete require.cache[mainWindowModulePath]

  try {
    const { IpcRouter } = require(routerModulePath) as typeof import('../../src/main/ipc/router.js')
    const { WindowRegistry: LoadedRegistry } = require('../../src/main/windows/window-registry.js') as typeof import('../../src/main/windows/window-registry.js')

    const registry = new LoadedRegistry()
    const sentEvents: Array<{ channel: string; payload: unknown }> = []
    class FakeContents extends EventEmitter {
      readonly session = {}
      constructor(readonly id: number) { super() }
      getURL(): string { return 'ztools://web/index.html' }
      isDestroyed(): boolean { return false }
      send(channel: string, payload: unknown): void {
        sentEvents.push({ channel, payload })
      }
    }
    const mainContents = new FakeContents(101)
    registry.registerMain(mainContents as unknown as WebContents)

    const schemeCallbacks: ThemeScheme[] = []
    const configStore = new Map<string, unknown>([
      ['user_settings.json:ui.accent', 'jade'],
      ['user_settings.json:ui.scheme', 'high-contrast']
    ])

    const fakeServices = {
      dataRoot,
      runtimePaths: {
        mode: 'development',
        installRoot: tempRoot,
        productRoot: tempRoot,
        businessDataRoot: dataRoot,
        browserProfileRoot: path.join(tempRoot, 'profile'),
        cacheRoot,
        logRoot: path.join(tempRoot, 'logs'),
        transactionRoot
      },
      appVersion: '1.0.0',
      webVersion: '1.0.0',
      config: {
        get: async (file: string, key: string, fallback: unknown) =>
          configStore.has(`${file}:${key}`) ? configStore.get(`${file}:${key}`) : fallback,
        set: async (file: string, key: string, value: unknown) => {
          configStore.set(`${file}:${key}`, value)
        },
        getSetting: async () => undefined,
        setSetting: async (_key: string, value: unknown) => value,
        getFeature: async () => false,
        getFeatures: async () => ({}),
        setFeature: async (_k: string, v: boolean) => v,
        setFeatures: async (v: Record<string, boolean>) => v
      },
      user: { getInfo: async () => ({ logged_in: false }), setToken: async () => false, logout: async () => undefined },
      analytics: { report: () => undefined, reportStartup: () => undefined, reportLaunch: () => undefined, stop: () => undefined },
      clipboardHistory: { useImageThumbnailer: () => undefined },
      nativeHost: {
        state: 'ready',
        onDllEvent: () => () => undefined,
        onInputEvent: () => () => undefined,
        onLifecycleEvent: () => () => undefined
      },
      serviceClient: null,
      update: {
        onProgress: () => () => undefined,
        check: async () => ({ success: true, source: 'manual', app: null, web: null }),
        getVersion: () => ({ appVersion: '1.0.0', webVersion: '1.0.0' }),
        download: async () => ({}),
        install: async () => ({}),
        cancel: () => ({ success: true })
      },
      sidecars: {
        searchFiles: async () => ({ files: [], subdirs: [] }),
        getStatus: () => ({})
      },
      focus: {},
      stop: async () => undefined
    } as unknown as CoreServices

    const router = await IpcRouter.create(registry, fakeServices, {
      pluginResources: { webRoot: () => webRoot, pluginRoot },
      toggleMainWindow: () => undefined,
      closeConfirmationResolved: () => undefined,
      screenClipboardAdapters: {
        screen: {
          capture: async () => ({}),
          getCursorPos: () => ({ x: 0, y: 0 }),
          getPrimaryDisplay: () => ({}),
          getAllDisplays: () => [],
          getDisplayNearest: () => ({}),
          getDisplayMatching: () => ({})
        },
        clipboard: {
          readText: () => '',
          writeText: () => undefined,
          readImage: () => '',
          writeImage: () => undefined,
          readFiles: () => [],
          writeFiles: () => undefined,
          clear: () => undefined
        }
      } as unknown as IpcRouterOptions['screenClipboardAdapters'],
      systemPlatformAdapter: {
        userDataPath: dataRoot,
        getRuntimeTarget: () => ({ platform: process.platform, runtime: 'electron', arch: process.arch }),
        getNativeId: async () => '12345678',
        readCurrentFolder: async () => '',
        readCurrentBrowserUrl: async () => ({ url: '', browser: '' })
      } as unknown as IpcRouterOptions['systemPlatformAdapter'],
      processDiscoveryAdapter: {
        listProcesses: async () => [],
        listPorts: async () => []
      } as unknown as IpcRouterOptions['processDiscoveryAdapter'],
      onSchemeChanged: (scheme) => { schemeCallbacks.push(scheme) }
    })
    router.register()

    const invoke = ipcHandlers.get('ztools:call')
    assert.ok(invoke, 'ztools:call handler 必须已注册')

    let seq = 0
    const call = async (method: string, params: unknown) =>
      await invoke({ sender: mainContents }, { messageId: `scheme-${++seq}`, method, params }) as ZToolsResponse

    // 1. 验证冷启动读取的 ui.scheme='high-contrast' + ui.accent='jade' 已写入 WindowService，新开 popout 直接采用高对比度底色
    const openPopout = await call('window_open', { url: 'index.html#/popout/demo' })
    assert.equal(openPopout.success, true)
    assert.equal(createdPopoutOptions[0]?.backgroundColor, '#eaf2ee')

    // 2. 订阅 system.ThemeSchemeChange，切换 scheme 验证回调与广播
    const subRes = await call('event_subscribe', { key: 'system.ThemeSchemeChange' })
    assert.equal(subRes.success, true)

    const setHc = await call('config_set', {
      file: 'user_settings.json',
      path: 'ui.scheme',
      value: 'high-contrast',
      sync_enabled: true
    })
    assert.equal(setHc.success, true)
    assert.equal(configStore.get('user_settings.json:ui.scheme'), 'high-contrast')

    const setSolid = await call('config_set', {
      file: 'user_settings.json',
      path: 'ui.scheme',
      value: 'solid',
      sync_enabled: true
    })
    assert.equal(setSolid.success, true)

    // 3. 破坏性异常输入：非法 scheme 值或非 user_settings.json 文件不得触发回调或广播
    await call('config_set', { file: 'user_settings.json', path: 'ui.scheme', value: 'invalid-scheme', sync_enabled: true })
    await call('config_set', { file: 'user_settings.json', path: 'ui.scheme', value: '__proto__', sync_enabled: true })
    await call('config_set', { file: 'other.json', path: 'ui.scheme', value: 'high-contrast', sync_enabled: true })

    assert.deepEqual(schemeCallbacks, ['high-contrast', 'solid'])

    const schemeEvents = sentEvents
      .map((entry) => entry.payload as {
        msgType?: string
        msgData?: { envelope?: { type?: string; payload?: { scheme?: string } } }
      })
      .filter((payload) => payload.msgType === 'event_envelope' && payload.msgData?.envelope?.type === 'system.ThemeSchemeChange')

    assert.equal(schemeEvents.length, 2)
    assert.deepEqual(schemeEvents[0]?.msgData?.envelope?.payload, { scheme: 'high-contrast' })
    assert.deepEqual(schemeEvents[1]?.msgData?.envelope?.payload, { scheme: 'solid' })

    await router.stop()
  } finally {
    Module._load = originalLoad
    if (cachedRouter) require.cache[routerModulePath] = cachedRouter
    else delete require.cache[routerModulePath]
    if (cachedWindowService) require.cache[windowServiceModulePath] = cachedWindowService
    else delete require.cache[windowServiceModulePath]
    if (cachedMainWindow) require.cache[mainWindowModulePath] = cachedMainWindow
    else delete require.cache[mainWindowModulePath]
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
