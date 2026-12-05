import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { setI18nLocale } from '@/i18n'
import { ROUTES } from '@/router/routes'

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  route: null
}))

const loaderMocks = vi.hoisted(() => ({
  getCachedDeclarativePlugin: vi.fn(),
  loadInstalledDeclarativePlugin: vi.fn()
}))

const compatMocks = vi.hoisted(() => ({
  fetchVersions: vi.fn(),
  checkCompat: vi.fn()
}))

const platformMocks = vi.hoisted(() => ({
  isPluginSupportedOnCurrentPlatform: vi.fn(),
  isMacOS: vi.fn(() => false),
  isWindows: vi.fn(() => true),
  shortcutLabel: vi.fn((combo) => combo),
  resolvePlatformMinAppVersion: vi.fn((info) => info?.minAppVersion),
  resolveRawPlatformMinAppVersion: vi.fn((info) => info?.minAppVersion)
}))

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    useRoute: () => routerMocks.route,
    useRouter: () => ({ push: routerMocks.push })
  }
})

vi.mock('@/utils/declarativePluginLoader', () => ({
  getCachedDeclarativePlugin: loaderMocks.getCachedDeclarativePlugin,
  loadInstalledDeclarativePlugin: loaderMocks.loadInstalledDeclarativePlugin
}))

vi.mock('@/composables/useVersionCompat', () => ({
  fetchVersions: compatMocks.fetchVersions,
  checkCompat: compatMocks.checkCompat
}))

vi.mock('@/utils/platform', () => ({
  isPluginSupportedOnCurrentPlatform: platformMocks.isPluginSupportedOnCurrentPlatform,
  isMacOS: platformMocks.isMacOS,
  isWindows: platformMocks.isWindows,
  shortcutLabel: platformMocks.shortcutLabel,
  resolvePlatformMinAppVersion: platformMocks.resolvePlatformMinAppVersion,
  resolveRawPlatformMinAppVersion: platformMocks.resolveRawPlatformMinAppVersion
}))

vi.mock('@/utils/officialPlugins', () => ({
  getOfficialPlugin: vi.fn(() => null)
}))

vi.mock('@/utils/bundledPlugins', () => ({
  getBundledPluginEntry: vi.fn(() => null),
  getBundledPluginEntries: vi.fn(() => []),
  isBundledPlugin: vi.fn(() => false),
  OFFICIAL_BADGE_CODE: 'official'
}))

vi.mock('@/utils/pluginVisibility', () => ({
  isPluginVisible: vi.fn(() => true),
  isDevLocalPlugin: vi.fn(() => false),
  resolveTargetFeatureCode: vi.fn((_id, explicit) => explicit || ''),
  resolveTargetPluginId: vi.fn((id) => id),
  setDevAllowedDraftPluginIds: vi.fn(),
  setDevAllowedRevokedPluginIds: vi.fn(),
  setDevLocalPluginIds: vi.fn()
}))

vi.mock('@/declarative/composables/useDeclarativePluginSession', () => ({
  useDeclarativePluginSession: vi.fn()
}))

vi.mock('@/declarative/popoutHandoff', () => ({
  isHandoffId: vi.fn(() => false),
  requestPopoutWindow: vi.fn(),
  takePopoutHandoff: vi.fn()
}))

vi.mock('@edition', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    track: vi.fn()
  }
})

import DeclarativePage from '../DeclarativePage.vue'
import { usePluginsStore } from '@/stores/plugins'

let activePinia = null

function mountDeclarativePage(pluginId) {
  routerMocks.route = reactive({
    name: 'declarative',
    params: { pluginId },
    query: {}
  })
  return mount(DeclarativePage, {
    props: { pluginId },
    global: {
      plugins: activePinia ? [activePinia] : [],
      stubs: {
        DeclarativeView: {
          template: '<div data-test="stub-declarative-view">mounted</div>'
        },
        RcSquircle: true
      }
    }
  })
}

describe('DeclarativePage 版本门禁与平台不兼容空态（SYS-01 / P3-#9）', () => {
  beforeEach(() => {
    activePinia = createPinia()
    setActivePinia(activePinia)
    setI18nLocale('zh-CN')
    vi.clearAllMocks()
    platformMocks.isPluginSupportedOnCurrentPlatform.mockReturnValue(true)
    platformMocks.resolvePlatformMinAppVersion.mockImplementation((info) => info?.minAppVersion)
    platformMocks.resolveRawPlatformMinAppVersion.mockImplementation((info) => info?.minAppVersion)
    loaderMocks.getCachedDeclarativePlugin.mockReturnValue(null)
    compatMocks.fetchVersions.mockResolvedValue({ appVersion: '1.2.0', webVersion: '1.0.0' })
    compatMocks.checkCompat.mockReturnValue({ compatible: true, reason: '' })
  })

  it('SYS-01: 动态加载插件 minAppVersion 高于当前版本时阻断挂载，展示双语升级提示并支持跳转检查更新', async () => {
    loaderMocks.loadInstalledDeclarativePlugin.mockResolvedValue({
      pluginId: 'ocr-pro',
      manifest: {
        id: 'ocr-pro',
        name: '高级识别',
        minAppVersion: '2.0.0'
      },
      command: () => null
    })
    compatMocks.fetchVersions.mockResolvedValue({ appVersion: '1.2.0', webVersion: '1.0.0' })
    compatMocks.checkCompat.mockReturnValue({
      compatible: false,
      reason: '该插件需要 App >= 2.0.0，当前 1.2.0，请先升级客户端'
    })

    const wrapper = mountDeclarativePage('ocr-pro')
    await flushPromises()

    expect(wrapper.find('[data-test="stub-declarative-view"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('需要升级 ZTools')
    expect(wrapper.text()).toContain('当前客户端版本 1.2.0 低于插件要求 2.0.0')

    const updateBtn = wrapper.find('[data-decl-error-update]')
    expect(updateBtn.exists()).toBe(true)
    expect(updateBtn.text()).toBe('前往检查更新')
    await updateBtn.trigger('click')
    expect(routerMocks.push).toHaveBeenCalledWith(ROUTES.ABOUT)

    // 热切换英文后标题、描述与按钮即时响应
    setI18nLocale('en-US')
    await flushPromises()
    expect(wrapper.text()).toContain('ZTools Update Required')
    expect(wrapper.text()).toContain('Current ZTools version 1.2.0 is lower than the required 2.0.0')
    expect(wrapper.find('[data-decl-error-update]').text()).toBe('Check for Updates')
  })

  it('SYS-01: 缓存命中插件同样执行 minAppVersion 门禁拦截', async () => {
    loaderMocks.getCachedDeclarativePlugin.mockReturnValue({
      pluginId: 'cached-future',
      manifest: {
        id: 'cached-future',
        name: '缓存插件',
        minAppVersion: '3.0.0'
      },
      command: () => null
    })
    compatMocks.fetchVersions.mockResolvedValue({ appVersion: '1.5.0', webVersion: '1.0.0' })
    compatMocks.checkCompat.mockReturnValue({
      compatible: false,
      reason: 'App version too low'
    })

    const wrapper = mountDeclarativePage('cached-future')
    await flushPromises()

    expect(wrapper.find('[data-test="stub-declarative-view"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('需要升级 ZTools')
    expect(wrapper.text()).toContain('当前客户端版本 1.5.0 低于插件要求 3.0.0')
  })

  it('P3-#9: 平台不兼容空态优先从 manifest 展示本地化插件名，而非原始 ID', async () => {
    platformMocks.isPluginSupportedOnCurrentPlatform.mockReturnValue(false)
    loaderMocks.loadInstalledDeclarativePlugin.mockResolvedValue({
      pluginId: 'formula-ocr',
      manifest: {
        id: 'formula-ocr',
        name: '公式识别',
        i18n: {
          'en-US': { name: 'Formula OCR' }
        },
        platforms: ['macos']
      },
      command: () => null
    })

    const wrapper = mountDeclarativePage('formula-ocr')
    await flushPromises()

    expect(wrapper.find('[data-test="stub-declarative-view"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('「公式识别」在当前系统上暂不可用')
    expect(wrapper.text()).not.toContain('formula-ocr')

    setI18nLocale('en-US')
    await flushPromises()
    expect(wrapper.text()).toContain('"Formula OCR" is not available on this OS')
  })

  it('P3-#9: manifest 缺失名称时可回退从 pluginsStore.installedPlugins 解析本地化插件名', async () => {
    const pluginsStore = usePluginsStore()
    pluginsStore.installedPlugins = [
      {
        pluginId: 'win-registry-tool',
        name: '注册表工具',
        i18n: {
          'en-US': { name: 'Registry Tool' }
        }
      }
    ]
    platformMocks.isPluginSupportedOnCurrentPlatform.mockReturnValue(false)
    loaderMocks.getCachedDeclarativePlugin.mockReturnValue({
      pluginId: 'win-registry-tool',
      command: () => null
    })

    const wrapper = mountDeclarativePage('win-registry-tool')
    await flushPromises()

    // cached 无 manifest.name 时，验证回退解析不丢失本地化名称
    expect(wrapper.text()).toContain('「注册表工具」在当前系统上暂不可用')
    expect(wrapper.text()).not.toContain('win-registry-tool')
  })
})
