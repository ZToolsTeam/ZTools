import { readFileSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useThemeStore } from '../theme'
import { useEventsStore } from '../events'
import { ACCENT_THEMES } from '@/constants/themes'
import ConfigAPI from '../../../public/js/cef-ipc/src/api/config.js'

describe('useThemeStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    // 重置 DOM
    document.documentElement.classList.remove('dark')
    delete document.documentElement.dataset.accent
    delete document.documentElement.dataset.scheme
    // 重置 window.ztools
    global.window.ztools = undefined
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('初始状态 isDark 为 false，默认主题色为 ember，默认 UI 方案为 solid', () => {
    const store = useThemeStore()
    expect(store.isDark).toBe(false)
    expect(store.accent).toBe('ember')
    expect(store.scheme).toBe('solid')
    expect(store.currentScheme.id).toBe('solid')
    expect(store.iconStyle).toBe('earth-tinted')
    expect(store.accentPolicy).toBe('inherit')
  })

  it('toggle 切换暗色模式', async () => {
    const store = useThemeStore()
    await store.toggle()
    expect(store.isDark).toBe(true)
    expect(document.documentElement.classList.contains('dark')).toBe(true)

    await store.toggle()
    expect(store.isDark).toBe(false)
    expect(document.documentElement.classList.contains('dark')).toBe(false)
  })

  it('setTheme("dark") 应用暗色', async () => {
    const store = useThemeStore()
    await store.setTheme('dark')
    expect(store.isDark).toBe(true)
    expect(document.documentElement.classList.contains('dark')).toBe(true)
  })

  it('setTheme("light") 应用亮色', async () => {
    const store = useThemeStore()
    await store.setTheme('dark')
    await store.setTheme('light')
    expect(store.isDark).toBe(false)
    expect(document.documentElement.classList.contains('dark')).toBe(false)
  })

  it('handleSystemThemeChange 响应系统主题变化', () => {
    const store = useThemeStore()
    store.handleSystemThemeChange(true)
    expect(store.isDark).toBe(true)
    store.handleSystemThemeChange(false)
    expect(store.isDark).toBe(false)
  })

  it('init 从 ztools.config 读取明暗主题与固定主题色', async () => {
    global.window.ztools = {
      config: {
        get: vi.fn(async (key) => {
          if (key === 'ui.theme') return 'dark'
          if (key === 'ui.accent') return 'glacier'
          return null
        })
      }
    }
    const store = useThemeStore()
    await store.init()
    expect(store.isDark).toBe(true)
    expect(store.accent).toBe('glacier')
    expect(document.documentElement.dataset.accent).toBe('glacier')
  })

  it('只有旧版本地缓存时同步明暗主题与主题色到宿主，保持原来的选择', async () => {
    localStorage.setItem('ztools_theme', 'dark')
    localStorage.setItem('ztools_accent', 'jade')
    const set = vi.fn().mockResolvedValue(true)
    global.window.ztools = { config: { get: vi.fn().mockResolvedValue(null), set } }
    const store = useThemeStore()
    await store.init()
    expect(set).toHaveBeenCalledWith('ui.theme', 'dark', true, 'user_settings.json')
    expect(set).toHaveBeenCalledWith('ui.accent', 'jade', true, 'user_settings.json')
    expect(store.mode).toBe('dark')
    expect(store.isDark).toBe(true)
    expect(store.accent).toBe('jade')
    expect(document.documentElement.dataset.accent).toBe('jade')
  })

  it('init 从 ztools.sys.getInfo 读取主题（config 无值时），非法主题色安全降级为 ember', async () => {
    const setDarkMode = vi.fn().mockResolvedValue(true)
    global.window.ztools = {
      config: {
        get: vi.fn(async (key) => (key === 'ui.accent' ? 'invalid-custom-hex' : null))
      },
      sys: { getInfo: vi.fn().mockResolvedValue({ darkMode: true }), setDarkMode }
    }
    const store = useThemeStore()
    await store.init()
    expect(store.isDark).toBe(true)
    expect(store.mode).toBe('system')
    expect(store.accent).toBe('ember')
    expect(document.documentElement.dataset.accent).toBe('ember')
    expect(setDarkMode).not.toHaveBeenCalled()
  })

  it('选择跟随系统后使用宿主当前颜色，并响应后续主题变化', async () => {
    const set = vi.fn().mockResolvedValue(true)
    const setDarkMode = vi.fn().mockResolvedValue(true)
    global.window.ztools = {
      config: { get: vi.fn().mockResolvedValue('dark'), set },
      sys: { getInfo: vi.fn().mockResolvedValue({ darkMode: false }), setDarkMode }
    }
    const store = useThemeStore()
    await store.init()
    expect(store.mode).toBe('dark')
    await store.setTheme('system')
    expect(set).toHaveBeenCalledWith('ui.theme', 'system', true, 'user_settings.json')
    expect(setDarkMode).not.toHaveBeenCalled()
    expect(store.mode).toBe('system')
    expect(store.isDark).toBe(false)
    store.handleSystemThemeChange(true, 'system')
    expect(store.mode).toBe('system')
    expect(store.isDark).toBe(true)
    store.handleSystemThemeChange(false, 'system')
    expect(store.isDark).toBe(false)
  })

  it('宿主通知颜色未改变但模式已变时，仍同步选中的模式', async () => {
    const store = useThemeStore()
    await store.setTheme('light')
    store.handleSystemThemeChange(false, 'system')
    expect(store.mode).toBe('system')
    expect(store.isDark).toBe(false)
  })

  it('浏览器中跟随系统变化，固定主题不受系统变化影响', async () => {
    let listener
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      addEventListener: (_type, callback) => { listener = callback }
    })))
    const store = useThemeStore()
    await store.init()
    listener({ matches: true })
    expect(store.isDark).toBe(true)
    await store.setTheme('light')
    listener({ matches: true })
    expect(store.mode).toBe('light')
    expect(store.isDark).toBe(false)
  })

  it('读取系统颜色期间收到更新时，不让旧结果覆盖新颜色', async () => {
    let resolveInfo
    global.window.ztools = {
      config: { set: vi.fn().mockResolvedValue(true) },
      sys: { getInfo: () => new Promise(resolve => { resolveInfo = resolve }) }
    }
    const store = useThemeStore()
    const saving = store.setTheme('system')
    await vi.waitFor(() => expect(resolveInfo).toBeTypeOf('function'))
    store.handleSystemThemeChange(true, 'system')
    resolveInfo({ darkMode: false })
    await saving
    expect(store.isDark).toBe(true)
  })

  it('保存失败时保留原有主题选择', async () => {
    global.window.ztools = { config: { set: vi.fn().mockResolvedValue(false) } }
    const store = useThemeStore()
    await expect(store.setTheme('dark')).rejects.toThrow('主题设置未保存')
    expect(store.mode).toBe('system')
    expect(store.isDark).toBe(false)
  })

  it('init 防重入：多次并发调用只执行一轮配置读取', async () => {
    const configGet = vi.fn().mockResolvedValue('light')
    global.window.ztools = { config: { get: configGet } }
    const store = useThemeStore()
    await Promise.all([store.init(), store.init(), store.init()])
    // 单轮初始化仅读取 ui.theme、ui.accent 与 ui.scheme 各 1 次
    expect(configGet).toHaveBeenCalledTimes(3)
  })

  it('toggle 调用 ztools.config.set 保存主题', async () => {
    const configSet = vi.fn().mockResolvedValue(true)
    global.window.ztools = { config: { set: configSet } }
    const store = useThemeStore()
    await store.toggle()
    expect(configSet).toHaveBeenCalledWith('ui.theme', 'dark', true, 'user_settings.json')
  })

  describe('6 款固定主题色（无自定义色值）全链路与异常边界', () => {
    it('逐一切换全部 6 款固定主题色均同步写入宿主配置、localStorage 与 DOM data-accent', async () => {
      expect(ACCENT_THEMES).toEqual(['ember', 'glacier', 'jade', 'iris', 'crimson', 'mono'])
      const configSet = vi.fn().mockResolvedValue(true)
      global.window.ztools = { config: { set: configSet } }
      const store = useThemeStore()

      for (const accent of ACCENT_THEMES) {
        await store.setAccent(accent)
        expect(store.accent).toBe(accent)
        expect(document.documentElement.dataset.accent).toBe(accent)
        expect(localStorage.getItem('ztools_accent')).toBe(accent)
        expect(configSet).toHaveBeenLastCalledWith('ui.accent', accent, true, 'user_settings.json')
      }
    })

    it('[边界防御] 拒绝任意非固定预设或自定义色值，保持当前状态不变', async () => {
      const store = useThemeStore()
      await store.setAccent('iris')

      for (const badInput of ['#ff0000', 'rgb(0,0,0)', 'purple', '', null, undefined, 123]) {
        await expect(store.setAccent(badInput)).rejects.toThrow('不支持的主题色')
      }
      expect(store.accent).toBe('iris')
      expect(document.documentElement.dataset.accent).toBe('iris')
    })

    it('[故障注入] 宿主保存主题色返回 false 或抛出 IPC 错误时回滚拒绝且不污染 DOM', async () => {
      const configSet = vi.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error('磁盘只读'))
      global.window.ztools = { config: { set: configSet } }
      const store = useThemeStore()

      await store.setAccent('crimson')
      await expect(store.setAccent('mono')).rejects.toThrow('主题色设置未保存')
      expect(store.accent).toBe('crimson')
      expect(document.documentElement.dataset.accent).toBe('crimson')

      await expect(store.setAccent('glacier')).rejects.toThrow('磁盘只读')
      expect(store.accent).toBe('crimson')
      expect(document.documentElement.dataset.accent).toBe('crimson')
    })

    it('[并发竞态] 慢速 setAccent 挂起期间收到更新选择或跨窗口广播时，旧结果不覆盖新主题色', async () => {
      let resolveFirstSave
      const configSet = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstSave = resolve }))
        .mockResolvedValueOnce(true)
      global.window.ztools = { config: { set: configSet } }
      const store = useThemeStore()

      const firstTask = store.setAccent('glacier')
      await vi.waitFor(() => expect(resolveFirstSave).toBeTypeOf('function'))
      await store.setAccent('mono')
      expect(store.accent).toBe('mono')

      resolveFirstSave(true)
      await firstTask
      expect(store.accent).toBe('mono')
      expect(document.documentElement.dataset.accent).toBe('mono')
    })

    it('[跨模块与成对清理] EventsStore 订阅 system.AccentColorChange 同步更新主题色，destroy 后解除监听', async () => {
      const handlers = new Map()
      const subscribe = vi.fn().mockResolvedValue(true)
      const on = vi.fn((event, fn) => handlers.set(event, fn))
      const off = vi.fn((event, fn) => {
        if (handlers.get(event) === fn) handlers.delete(event)
      })
      global.window.ztools = { events: { subscribe, on, off } }

      const themeStore = useThemeStore()
      const eventsStore = useEventsStore()
      await eventsStore.init()

      expect(subscribe).toHaveBeenCalledWith('system.AccentColorChange')
      const handler = handlers.get('system.AccentColorChange')
      expect(handler).toBeTypeOf('function')

      handler({ payload: { accent: 'jade' } })
      expect(themeStore.accent).toBe('jade')
      expect(document.documentElement.dataset.accent).toBe('jade')

      // 非法负载不破坏现有主题色
      handler({ payload: { accent: '#00ff00' } })
      expect(themeStore.accent).toBe('jade')

      eventsStore.destroy()
      expect(off).toHaveBeenCalledWith('system.AccentColorChange', handler)
      expect(handlers.has('system.AccentColorChange')).toBe(false)
    })
  })

  describe('UI 方案（Scheme）全链路、首屏防闪烁与异常边界', () => {
    it('theme-init.js 首屏脚本同步将合法 ztools_scheme 写入 html[data-scheme]，非法或缺失时回退 solid', () => {
      const initScriptPath = path.resolve(process.cwd(), 'public/theme-init.js')
      const scriptCode = readFileSync(initScriptPath, 'utf8')

      const runInitWith = (storedScheme) => {
        const storage = new Map()
        if (storedScheme !== undefined) storage.set('ztools_scheme', storedScheme)
        const docEl = {
          classList: { toggle: vi.fn() },
          dataset: {},
          lang: ''
        }
        const sandbox = {
          window: {},
          document: { documentElement: docEl, title: '' },
          navigator: { language: 'zh-CN' },
          localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null) }
        }
        vm.runInNewContext(scriptCode, sandbox, { timeout: 2000, filename: initScriptPath })
        return docEl.dataset.scheme
      }

      expect(runInitWith('high-contrast')).toBe('high-contrast')
      expect(runInitWith('solid')).toBe('solid')
      expect(runInitWith('invalid-scheme')).toBe('solid')
      expect(runInitWith(undefined)).toBe('solid')
    })

    it('theme-init.js 跟随系统时首帧即按系统深浅色渲染；明确选过浅色/深色时不看系统；没有 matchMedia 时按浅色且不影响其余初始化', () => {
      const initScriptPath = path.resolve(process.cwd(), 'public/theme-init.js')
      const scriptCode = readFileSync(initScriptPath, 'utf8')

      const firstFrame = (storedTheme, systemDark) => {
        const classes = new Set()
        const docEl = {
          classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
          dataset: {},
          lang: ''
        }
        const matchMedia = vi.fn((query) => ({ matches: query === '(prefers-color-scheme: dark)' && systemDark }))
        const sandbox = {
          window: systemDark === undefined ? {} : { matchMedia },
          document: { documentElement: docEl, title: '' },
          navigator: { language: 'zh-CN' },
          localStorage: { getItem: (k) => (k === 'ztools_theme' && storedTheme !== undefined ? storedTheme : null) }
        }
        vm.runInNewContext(scriptCode, sandbox, { timeout: 2000, filename: initScriptPath })
        return { dark: classes.has('dark'), scheme: docEl.dataset.scheme, lang: docEl.lang }
      }

      // 默认（从未存过）与存了 'system' 都跟随系统
      expect(firstFrame(undefined, true).dark).toBe(true)
      expect(firstFrame('system', true).dark).toBe(true)
      expect(firstFrame('system', false).dark).toBe(false)
      // 明确选过的不受系统影响
      expect(firstFrame('light', true).dark).toBe(false)
      expect(firstFrame('dark', false).dark).toBe(true)
      // 存了无效值按跟随系统处理
      expect(firstFrame('invalid', true).dark).toBe(true)
      // 没有 matchMedia 的环境：按浅色，方案与语言照常初始化
      expect(firstFrame(undefined, undefined)).toEqual({ dark: false, scheme: 'solid', lang: 'zh-CN' })
    })

    it('init 从宿主读取 ui.scheme 并迁移仅存在于 localStorage 的旧方案缓存', async () => {
      global.window.ztools = {
        config: {
          get: vi.fn(async (key) => {
            if (key === 'ui.scheme') return 'high-contrast'
            return null
          })
        }
      }
      const store = useThemeStore()
      await store.init()
      expect(store.scheme).toBe('high-contrast')
      expect(store.iconStyle).toBe('vivid-badge')
      expect(store.accentPolicy).toBe('override')
      expect(document.documentElement.dataset.scheme).toBe('high-contrast')

      // 旧缓存迁移场景
      setActivePinia(createPinia())
      localStorage.clear()
      localStorage.setItem('ztools_scheme', 'high-contrast')
      const set = vi.fn().mockResolvedValue(true)
      global.window.ztools = { config: { get: vi.fn().mockResolvedValue(null), set } }
      const migratedStore = useThemeStore()
      await migratedStore.init()
      expect(set).toHaveBeenCalledWith('ui.scheme', 'high-contrast', true, 'user_settings.json')
      expect(migratedStore.scheme).toBe('high-contrast')
      expect(document.documentElement.dataset.scheme).toBe('high-contrast')
    })

    it('setScheme 切换方案后同步写入宿主配置、localStorage、DOM data-scheme 并联动 getters', async () => {
      const configSet = vi.fn().mockResolvedValue(true)
      global.window.ztools = { config: { set: configSet } }
      const store = useThemeStore()

      await store.setScheme('high-contrast')
      expect(store.scheme).toBe('high-contrast')
      expect(store.currentScheme.id).toBe('high-contrast')
      expect(store.iconStyle).toBe('vivid-badge')
      expect(store.accentPolicy).toBe('override')
      expect(document.documentElement.dataset.scheme).toBe('high-contrast')
      expect(localStorage.getItem('ztools_scheme')).toBe('high-contrast')
      expect(configSet).toHaveBeenLastCalledWith('ui.scheme', 'high-contrast', true, 'user_settings.json')

      await store.setScheme('solid')
      expect(store.scheme).toBe('solid')
      expect(store.iconStyle).toBe('earth-tinted')
      expect(document.documentElement.dataset.scheme).toBe('solid')
      expect(localStorage.getItem('ztools_scheme')).toBe('solid')
    })

    it('[边界防御] setScheme 拒绝非法方案标识且保持当前状态与 DOM 不变', async () => {
      const store = useThemeStore()
      await store.setScheme('high-contrast')

      for (const badInput of ['glass', '', null, undefined, 42]) {
        await expect(store.setScheme(badInput)).rejects.toThrow('不支持的界面方案')
      }
      expect(store.scheme).toBe('high-contrast')
      expect(document.documentElement.dataset.scheme).toBe('high-contrast')
    })

    it('[故障注入] 宿主保存 UI 方案失败或抛错时拒绝更新并不污染 DOM', async () => {
      const configSet = vi.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error('权限不足'))
      global.window.ztools = { config: { set: configSet } }
      const store = useThemeStore()

      await store.setScheme('high-contrast')
      await expect(store.setScheme('solid')).rejects.toThrow('界面方案未保存')
      expect(store.scheme).toBe('high-contrast')
      expect(document.documentElement.dataset.scheme).toBe('high-contrast')

      await expect(store.setScheme('solid')).rejects.toThrow('权限不足')
      expect(store.scheme).toBe('high-contrast')
      expect(document.documentElement.dataset.scheme).toBe('high-contrast')
    })

    it('[并发竞态] 慢速 setScheme 挂起期间收到更新方案时，旧请求不覆盖新方案', async () => {
      let resolveFirst
      const configSet = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
        .mockResolvedValueOnce(true)
      global.window.ztools = { config: { set: configSet } }
      const store = useThemeStore()

      const firstTask = store.setScheme('high-contrast')
      await vi.waitFor(() => expect(resolveFirst).toBeTypeOf('function'))
      await store.setScheme('solid')
      expect(store.scheme).toBe('solid')

      resolveFirst(true)
      await firstTask
      expect(store.scheme).toBe('solid')
      expect(document.documentElement.dataset.scheme).toBe('solid')
    })

    it('window storage 事件跨窗口同步 ztools_scheme', async () => {
      const store = useThemeStore()
      await store.init()
      expect(store.scheme).toBe('solid')

      window.dispatchEvent(new StorageEvent('storage', {
        key: 'ztools_scheme',
        newValue: 'high-contrast'
      }))
      expect(store.scheme).toBe('high-contrast')
      expect(document.documentElement.dataset.scheme).toBe('high-contrast')
    })

    it('[跨模块与成对清理] EventsStore 订阅 system.ThemeSchemeChange（支持字符串与对象负载），destroy 后解除监听', async () => {
      const handlers = new Map()
      const subscribe = vi.fn().mockResolvedValue(true)
      const on = vi.fn((event, fn) => handlers.set(event, fn))
      const off = vi.fn((event, fn) => {
        if (handlers.get(event) === fn) handlers.delete(event)
      })
      global.window.ztools = { events: { subscribe, on, off } }

      const themeStore = useThemeStore()
      const eventsStore = useEventsStore()
      await eventsStore.init()

      expect(subscribe).toHaveBeenCalledWith('system.ThemeSchemeChange')
      const handler = handlers.get('system.ThemeSchemeChange')
      expect(handler).toBeTypeOf('function')

      // 对象 payload
      handler({ payload: { scheme: 'high-contrast' } })
      expect(themeStore.scheme).toBe('high-contrast')
      expect(document.documentElement.dataset.scheme).toBe('high-contrast')

      // 字符串 payload
      handler({ payload: 'solid' })
      expect(themeStore.scheme).toBe('solid')
      expect(document.documentElement.dataset.scheme).toBe('solid')

      // 非法负载不破坏现有状态
      handler({ payload: { scheme: 'not-registered' } })
      expect(themeStore.scheme).toBe('solid')

      eventsStore.destroy()
      expect(off).toHaveBeenCalledWith('system.ThemeSchemeChange', handler)
      expect(handlers.has('system.ThemeSchemeChange')).toBe(false)
    })
  })

  describe('[P0-#1 集成回归] 真实 ES Class 原型与打包后 ztools-api.js 的 this 绑定与主题初始化', () => {
    function loadRealBundledSdk(handlers = {}) {
      const sdkBundlePath = path.resolve(process.cwd(), 'public/sdk/ztools-api.js')
      const code = readFileSync(sdkBundlePath, 'utf8')
      const calls = []

      const methods = {}
      const supportedMethods = [
        'app_ready',
        'config_get',
        'config_set',
        'get_system_info',
        'event_subscribe',
        'event_unsubscribe'
      ]
      for (const method of supportedMethods) {
        methods[method] = async (request) => {
          calls.push({ method, params: request.params })
          const customHandler = handlers[method]
          const data = customHandler ? await customHandler(request.params) : { success: true }
          return { messageId: request.messageId, success: true, data }
        }
      }

      const sandboxWindow = {
        __ztoolsElectron: {
          contractVersion: 1,
          transport: { methods, cancellations: {}, setMessageCallback() {} }
        },
        localStorage: null,
        addEventListener() {}
      }

      const context = {
        window: sandboxWindow,
        document: { addEventListener() {}, removeEventListener() {} },
        navigator: { userAgent: 'vitest', platform: 'Win32' },
        localStorage: { getItem() { return null }, setItem() {} },
        console,
        Date,
        Math,
        Promise,
        Map,
        Set,
        Object,
        Array,
        JSON,
        String,
        Number,
        Boolean,
        Error,
        TypeError,
        RangeError,
        RegExp,
        TextEncoder,
        TextDecoder,
        setTimeout,
        clearTimeout,
        encodeURIComponent
      }

      vm.runInNewContext(code, context, { timeout: 3000, filename: sdkBundlePath })
      return { sdk: sandboxWindow.ztools, calls }
    }

    it('挂接未额外 bind 的真实 ConfigAPI 与依赖 this.transport 的 SystemAPI 原型类时，themeStore.init() 完整读取配置、迁移旧缓存并读取 sys.getInfo 不报错', async () => {
      class PrototypeSystemAPI {
        constructor(transport) {
          this.transport = transport
        }
        async getInfo() {
          return this.transport.call('get_system_info', {})
        }
      }

      // 1. 场景 A：宿主配置已保存明暗主题与主题色
      const transportA = {
        call: vi.fn(async (method, params) => {
          if (method === 'config_get' && params.path === 'ui.theme') return { value: 'dark' }
          if (method === 'config_get' && params.path === 'ui.accent') return { value: 'iris' }
          if (method === 'get_system_info') return { darkMode: false }
          return { success: true }
        })
      }
      global.window.ztools = {
        config: new ConfigAPI(transportA),
        sys: new PrototypeSystemAPI(transportA)
      }

      const storeA = useThemeStore()
      await storeA.init()
      expect(storeA.mode).toBe('dark')
      expect(storeA.isDark).toBe(true)
      expect(storeA.accent).toBe('iris')
      expect(document.documentElement.classList.contains('dark')).toBe(true)
      expect(document.documentElement.dataset.accent).toBe('iris')

      // 2. 场景 B：仅存在旧 localStorage 主题色且主题为 system，验证旧缓存迁移与 sys.getInfo() 原型调用
      setActivePinia(createPinia())
      localStorage.clear()
      localStorage.setItem('ztools_accent', 'jade')
      const transportB = {
        call: vi.fn(async (method) => {
          if (method === 'config_get') return { value: null }
          if (method === 'config_set') return { success: true }
          if (method === 'get_system_info') return { darkMode: true }
          return { success: true }
        })
      }
      global.window.ztools = {
        config: new ConfigAPI(transportB),
        sys: new PrototypeSystemAPI(transportB)
      }

      const storeB = useThemeStore()
      await storeB.init()
      expect(storeB.mode).toBe('system')
      expect(storeB.isDark).toBe(true)
      expect(storeB.accent).toBe('jade')
      expect(transportB.call).toHaveBeenCalledWith('config_set', {
        file: 'user_settings.json',
        path: 'ui.accent',
        value: 'jade',
        sync_enabled: true
      })
      expect(transportB.call).toHaveBeenCalledWith('get_system_info', {})

      // 3. 场景 C：存在旧 localStorage 主题偏好时同步写入宿主配置
      setActivePinia(createPinia())
      localStorage.clear()
      localStorage.setItem('ztools_theme', 'dark')
      const storeC = useThemeStore()
      await storeC.init()
      expect(storeC.mode).toBe('dark')
      expect(storeC.isDark).toBe(true)
      expect(transportB.call).toHaveBeenCalledWith('config_set', {
        file: 'user_settings.json',
        path: 'ui.theme',
        value: 'dark',
        sync_enabled: true
      })
    })

    it('打包后的 ztools-api.js 已自动绑定全部模块方法：解构 config.get / sys.getInfo / protocol.fileUrl 均不丢失 this，并可完整驱动 themeStore.init()', async () => {
      const configStore = new Map()
      const { sdk, calls } = loadRealBundledSdk({
        config_get: (params) => ({
          value: configStore.has(params.path) ? configStore.get(params.path) : params.default
        }),
        config_set: (params) => {
          configStore.set(params.path, params.value)
          return { success: true }
        },
        get_system_info: () => ({ success: true, darkMode: true })
      })

      try {
        // 裸解构方法脱离对象直接调用：若未 bind 会直接抛 TypeError (Cannot read properties of undefined)
        const { get, set } = sdk.config
        const { getInfo } = sdk.sys
        const { fileUrl } = sdk.protocol

        expect(await set('ui.accent', 'crimson', true, 'user_settings.json')).toBe(true)
        expect(await get('ui.accent', null, 'user_settings.json')).toBe('crimson')
        expect(await getInfo()).toMatchObject({ success: true, darkMode: true })
        expect(fileUrl('C:\\test\\demo.txt')).toBe('ztools://file/C%3A/test/demo.txt')

        // 将打包产出的真实 sdk 挂载到 window.ztools，模拟旧 localStorage 主题迁移 + 宿主读值 + sys.getInfo
        localStorage.setItem('ztools_theme', 'light')
        configStore.delete('ui.theme')
        global.window.ztools = sdk

        const store = useThemeStore()
        await store.init()
        expect(store.mode).toBe('light')
        expect(store.isDark).toBe(false)
        expect(store.accent).toBe('crimson')
        expect(configStore.get('ui.theme')).toBe('light')
        expect(calls.some((item) => item.method === 'config_get')).toBe(true)
        expect(calls.some((item) => item.method === 'config_set')).toBe(true)

        // 切换回 system 模式触发真实 sdk.sys.getInfo() 读取
        await store.setTheme('system')
        expect(store.isDark).toBe(true)
        expect(calls.some((item) => item.method === 'get_system_info')).toBe(true)
      } finally {
        await sdk.destroy()
      }
    })
  })
})
