import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { BrowserWindow, Session, WebContents } from 'electron'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import {
  buildDeclarativePopoutUrl,
  isDeclarativeManifest,
  isDeclarativeNoViewFeature,
  isPluginNotInstalled,
  resolveDeclarativeFeatureCode,
  resolvePluginOpenTarget,
  type PluginOpenTargetDeps
} from '../../src/main/services/declarative-launch.js'
import { parseLaunchIntent } from '../../src/main/runtime/launch-intent.js'
import { createBundledManifestReader } from '../../src/main/services/declarative-plugin-attribution-service.js'
import type { FileSystemService } from '../../src/main/services/file-system-service.js'
import { PluginInstallService } from '../../src/main/services/plugin-install-service.js'
import { PluginStateService } from '../../src/main/services/plugin-state-service.js'
import { TriggerService } from '../../src/main/services/trigger-service.js'
import { WindowService } from '../../src/main/services/window-service.js'
import { WindowRegistry } from '../../src/main/windows/window-registry.js'

const mainCaller: CallerIdentity = { type: 'main', webContentsId: 1 }

class FakePopoutWindow extends EventEmitter {
  #destroyed = false
  #minimized = false
  loadedUrls: string[] = []
  shownCount = 0
  focusedCount = 0
  readonly webContents: WebContents

  constructor(readonly id: number) {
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
    wc.getURL = () => this.loadedUrls.at(-1) ?? ''
    this.webContents = wc
  }

  isDestroyed(): boolean {
    return this.#destroyed
  }

  isMinimized(): boolean {
    return this.#minimized
  }

  isMaximized(): boolean {
    return false
  }

  isFullScreen(): boolean {
    return false
  }

  restore(): void {
    this.#minimized = false
  }

  show(): void {
    this.shownCount += 1
  }

  focus(): void {
    this.focusedCount += 1
  }

  getBounds() {
    return { x: 100, y: 100, width: 1140, height: 760 }
  }

  getNormalBounds() {
    return { x: 100, y: 100, width: 1140, height: 760 }
  }

  async loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url)
  }

  destroy(): void {
    if (this.#destroyed) return
    this.#destroyed = true
    this.emit('closed')
  }
}

test('declarative-launch 纯函数能准确识别声明式入口、featureCode、no-view 特征与 popout URL', () => {
  assert.equal(isDeclarativeManifest({ entry: 'dist/index.js' }, 'installed'), true)
  assert.equal(isDeclarativeManifest({ entry: 'dist/INDEX.JS' }, 'installed'), true)
  assert.equal(isDeclarativeManifest({ entry: 'index.html' }, 'installed'), false)
  assert.equal(isDeclarativeManifest({ entry: '' }, 'bundled'), true)

  assert.equal(resolveDeclarativeFeatureCode('archive-manager', { featureCode: ' archive-create ' }), 'archive-create')
  assert.equal(resolveDeclarativeFeatureCode('ocr', { source: 'ocr_capture_hotkey', autoCapture: true }), 'ocr-region')
  assert.equal(resolveDeclarativeFeatureCode('base64image', {}), '')
  // 旧版「截图工具 / 区域截图」热键兼容映射到截图历史插件的 capture-region
  assert.equal(
    resolveDeclarativeFeatureCode('screenshot', { source: 'screenshot_capture_hotkey', captureMode: 'region', outputFormat: 'png' }),
    'capture-region'
  )
  // 已废弃的全屏/窗口模式不映射，且非 screenshot 插件不串用该 source
  assert.equal(resolveDeclarativeFeatureCode('screenshot', { source: 'screenshot_capture_hotkey', captureMode: 'screen' }), '')
  assert.equal(resolveDeclarativeFeatureCode('ocr', { source: 'screenshot_capture_hotkey', captureMode: 'region' }), '')

  const ocrManifest = {
    id: 'ocr',
    entry: 'dist/index.js',
    features: [
      { code: 'ocr-region', mode: 'no-view' },
      { code: 'ocr-workbench', mode: 'view' }
    ]
  }
  assert.equal(isDeclarativeNoViewFeature(ocrManifest, 'ocr-region'), true)
  assert.equal(isDeclarativeNoViewFeature(ocrManifest, 'OCR-REGION'), true)
  assert.equal(isDeclarativeNoViewFeature(ocrManifest, 'ocr-workbench'), false)
  assert.equal(isDeclarativeNoViewFeature(ocrManifest, ''), false)

  assert.equal(buildDeclarativePopoutUrl('base64image'), 'ztools://web/index.html#/popout/base64image')
  assert.equal(
    buildDeclarativePopoutUrl('archive-manager', 'archive-create'),
    'ztools://web/index.html#/popout/archive-manager?feature=archive-create'
  )
})

test('resolvePluginOpenTarget 区分已安装声明式、传统网页插件与内置插件，并对禁用/下架/不存在执行 Fail-Fast', async () => {
  const installedTarget = await resolvePluginOpenTarget('base64image', {
    readInstalled: async () => ({ id: 'base64image', entry: 'dist/index.js' }),
    readBundled: async () => undefined,
    isEnabled: async () => true,
    isRevoked: async () => ({ revoked: false })
  })
  assert.equal(installedTarget.source, 'installed')
  assert.equal(installedTarget.isDeclarative, true)

  const webTarget = await resolvePluginOpenTarget('legacy-web', {
    readInstalled: async () => ({ id: 'legacy-web', entry: 'index.html' }),
    readBundled: async () => undefined,
    isEnabled: async () => true,
    isRevoked: async () => ({ revoked: false })
  })
  assert.equal(webTarget.source, 'installed')
  assert.equal(webTarget.isDeclarative, false)

  // 磁盘无安装目录时回退内置声明式清单
  const bundledTarget = await resolvePluginOpenTarget('calculator', {
    readInstalled: async () => {
      throw new ZToolsError(errorCodes.pluginNotFound, 'Plugin not found')
    },
    readBundled: async () => ({ id: 'calculator', entry: 'dist/index.js' }),
    isEnabled: async () => true,
    isRevoked: async () => ({ revoked: false })
  })
  assert.equal(bundledTarget.source, 'bundled')
  assert.equal(bundledTarget.isDeclarative, true)

  // 已安装插件处于禁用态时，绝不能绕过禁用检查去回退 bundled
  let bundledCalled = false
  await assert.rejects(
    () =>
      resolvePluginOpenTarget('calculator', {
        readInstalled: async () => {
          throw new ZToolsError(errorCodes.pluginNotFound, 'Plugin is disabled')
        },
        readBundled: async () => {
          bundledCalled = true
          return { id: 'calculator', entry: 'dist/index.js' }
        },
        isEnabled: async () => false,
        isRevoked: async () => ({ revoked: false })
      }),
    (err: unknown) => err instanceof ZToolsError && err.code === errorCodes.pluginNotFound
  )
  assert.equal(bundledCalled, false)

  // 已安装插件处于禁用态时，即使报错文案为本地化中文或结构化错误码，也绝不能回退 bundled
  let bundledCalledStructured = false
  await assert.rejects(
    () =>
      resolvePluginOpenTarget('calculator', {
        readInstalled: async () => {
          throw new ZToolsError(errorCodes.pluginNotFound, '该插件已被禁用', {
            hostCode: 'PLUGIN_DISABLED',
            errorCode: 'PLUGIN_DISABLED',
            i18nKey: 'pluginWindow.error.pluginDisabled'
          })
        },
        readBundled: async () => {
          bundledCalledStructured = true
          return { id: 'calculator', entry: 'dist/index.js' }
        },
        isEnabled: async () => true,
        isRevoked: async () => ({ revoked: false })
      }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.code === errorCodes.pluginNotFound &&
      err.details?.hostCode === 'PLUGIN_DISABLED'
  )
  assert.equal(bundledCalledStructured, false)

  // 内置插件已下架或被禁用时必须 Fail-Fast 拒绝
  await assert.rejects(
    () =>
      resolvePluginOpenTarget('calculator', {
        readInstalled: async () => {
          throw new ZToolsError(errorCodes.pluginNotFound, 'Plugin not found')
        },
        readBundled: async () => ({ id: 'calculator', entry: 'dist/index.js' }),
        isEnabled: async () => true,
        isRevoked: async () => ({ revoked: true, reason: '安全下架' })
      }),
    (err: unknown) => err instanceof ZToolsError && err.code === errorCodes.permissionDenied
  )

  await assert.rejects(
    () =>
      resolvePluginOpenTarget('calculator', {
        readInstalled: async () => {
          throw new ZToolsError(errorCodes.pluginNotFound, 'Plugin not found')
        },
        readBundled: async () => ({ id: 'calculator', entry: 'dist/index.js' }),
        isEnabled: async () => false,
        isRevoked: async () => ({ revoked: false })
      }),
    (err: unknown) => err instanceof ZToolsError && err.code === errorCodes.pluginNotFound
  )
})

test('启动插件仅在未安装且非内置时可跳转详情，禁用、下架和损坏的插件不能误判', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-launch-details-'))
  const state = new PluginStateService(root)
  const plugins = new PluginInstallService(root, {
    publishHostToMain: () => assert.fail('解析启动目标不应产生安装事件')
  }, { state, runtimeTarget: { platform: 'win32', runtime: 'electron', arch: 'x64' } })
  t.after(async () => {
    await plugins.stop()
    await fs.rm(root, { recursive: true, force: true })
  })
  const deps: PluginOpenTargetDeps = {
    readInstalled: id => plugins.withPluginManifest(id, async manifest => manifest),
    readBundled: createBundledManifestReader(root),
    isEnabled: (id, fallback) => state.isEnabled(id, fallback),
    isRevoked: id => plugins.isRevoked(id)
  }
  const id = parseLaunchIntent([], { ZTOOLS_PLUGIN_ID: 'base64image', ZTOOLS_SOURCE: 'test' })?.pluginId
  assert.ok(id)
  const resolve = () => resolvePluginOpenTarget(id, deps)
  const blocked = (error: unknown) => error instanceof ZToolsError &&
    error.code === errorCodes.pluginNotFound && !isPluginNotInstalled(error)
  await assert.rejects(resolve, isPluginNotInstalled)
  await assert.rejects(() => resolvePluginOpenTarget(id, {
    ...deps, isRevoked: async () => ({ revoked: true })
  }), blocked)
  await state.setRevoked(id, true)
  await assert.rejects(resolve, blocked)
  await state.remove(id)

  const bundled = path.join(root, 'bundled-plugins', id)
  await fs.mkdir(bundled, { recursive: true })
  await fs.writeFile(path.join(bundled, 'plugin.json'), 'null')
  await assert.rejects(resolve, blocked)
  const manifest = JSON.stringify({
    id, name: '图片 Base64', version: '1.0.0', entry: 'index.js',
    targets: [{ id: 'win-x64', platform: 'windows', runtime: 'electron', arch: 'x64' }],
    nativeComponents: []
  })
  await fs.writeFile(path.join(bundled, 'plugin.json'), manifest)
  assert.equal((await resolve()).source, 'bundled')

  const local = path.join(root, 'Plugins', id)
  await fs.mkdir(local)
  await assert.rejects(resolve, { code: errorCodes.pluginPackageInvalid })
  await fs.writeFile(path.join(local, 'plugin.json'), manifest)
  await fs.writeFile(path.join(local, 'index.js'), 'export default function main() {}')
  assert.equal((await resolve()).source, 'installed')
  await state.toggleEnabled(id, true)
  await assert.rejects(resolve, (error: unknown) =>
    error instanceof ZToolsError && error.details?.hostCode === 'PLUGIN_DISABLED' && !isPluginNotInstalled(error))
})

test('真实装配集成测试：TriggerService 触发声明式启动快捷键、视图功能快捷键与 no-view 快捷键全链路贯通', async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-decl-launch-'))
  const registeredCallbacks = new Map<string, () => void>()
  const publishedEvents: Array<{ type: string; payload: unknown }> = []
  let noViewDeliveredCount = 1

  const registry = new WindowRegistry()
  const createdWindows: FakePopoutWindow[] = []
  let nextWinId = 100
  const windowService = new WindowService(
    {} as FileSystemService,
    registry,
    undefined,
    () => {
      const win = new FakePopoutWindow(++nextWinId)
      createdWindows.push(win)
      return win as unknown as BrowserWindow
    }
  )

  const manifests: Record<string, Record<string, unknown>> = {
    base64image: { id: 'base64image', entry: 'dist/index.js' },
    'archive-manager': {
      id: 'archive-manager',
      entry: 'dist/index.js',
      features: [{ code: 'archive-create', mode: 'view' }]
    },
    ocr: {
      id: 'ocr',
      entry: 'dist/index.js',
      features: [{ code: 'ocr-region', mode: 'no-view' }]
    }
  }

  const triggerService = new TriggerService({
    dataRoot,
    platform: 'win32',
    shortcuts: {
      register(accelerator, callback) {
        registeredCallbacks.set(accelerator, callback)
        return true
      },
      unregister(accelerator) {
        registeredCallbacks.delete(accelerator)
      },
      isRegistered(accelerator) {
        return registeredCallbacks.has(accelerator)
      }
    },
    events: {
      publishHost(type, payload) {
        publishedEvents.push({ type, payload })
        return { success: true, delivered: 1 }
      }
    },
    toggleMainWindow() {},
    async openPlugin(params) {
      const target = await resolvePluginOpenTarget(params.pluginId, {
        readInstalled: async (pluginId) => {
          const item = manifests[pluginId]
          if (!item) throw new ZToolsError(errorCodes.pluginNotFound, 'Plugin not found')
          return item
        },
        readBundled: async () => undefined,
        isEnabled: async () => true,
        isRevoked: async () => ({ revoked: false })
      })
      const featureCode = resolveDeclarativeFeatureCode(target.pluginId, params.payload)
      if (isDeclarativeNoViewFeature(target.manifest, featureCode)) {
        if (noViewDeliveredCount <= 0) {
          throw new ZToolsError(errorCodes.callerDestroyed, 'Main host window not ready')
        }
        publishedEvents.push({
          type: 'declarative_noview_hotkey',
          payload: { pluginId: target.pluginId, featureCode }
        })
        return { success: true, isDeclarative: true, mode: 'no-view', featureCode }
      }
      return windowService.openHostPopout(buildDeclarativePopoutUrl(target.pluginId, featureCode))
    }
  })

  try {
    await triggerService.waitUntilReady()

    // 1. 注册并触发声明式插件启动快捷键 -> 打开独立 popout 窗口，二次触发复用且不重复 loadURL
    await triggerService.register(
      {
        pluginId: 'base64image',
        type: 'hotkey',
        enabled: true,
        config: { key: 'Ctrl+Alt+B' },
        actionMode: 'window',
        actionTarget: 'base64image',
        actionParams: {}
      },
      mainCaller
    )
    registeredCallbacks.get('Ctrl+Alt+B')?.()
    await new Promise((resolve) => setTimeout(resolve, 20))

    assert.equal(createdWindows.length, 1)
    assert.deepEqual(createdWindows[0]?.loadedUrls, ['ztools://web/index.html#/popout/base64image'])

    registeredCallbacks.get('Ctrl+Alt+B')?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(createdWindows.length, 1)
    assert.equal(createdWindows[0]?.loadedUrls.length, 1, '同 URL 复用不应重复 loadURL 导致表单状态丢失')
    assert.equal(createdWindows[0]?.focusedCount, 2)

    // 2. 注册并触发视图型功能快捷键 -> 带 feature 参数弹出独立窗口
    await triggerService.register(
      {
        id: 'plugin_feature:archive-manager:archive-create',
        pluginId: 'archive-manager',
        type: 'hotkey',
        enabled: true,
        config: { key: 'Ctrl+Alt+Z' },
        actionMode: 'window',
        actionTarget: 'archive-manager',
        actionParams: { source: 'plugin_feature_hotkey', featureCode: 'archive-create' }
      },
      mainCaller
    )
    registeredCallbacks.get('Ctrl+Alt+Z')?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(createdWindows.length, 2)
    assert.deepEqual(createdWindows[1]?.loadedUrls, [
      'ztools://web/index.html#/popout/archive-manager?feature=archive-create'
    ])

    // 3. 注册并触发 OCR no-view 功能快捷键 -> 派发 declarative_noview_hotkey，不建多余 popout 窗口
    await triggerService.register(
      {
        id: 'ocr_capture_hotkey',
        pluginId: 'ocr',
        type: 'hotkey',
        enabled: true,
        config: { key: 'Ctrl+Alt+O' },
        actionMode: 'window',
        actionTarget: 'ocr',
        actionParams: { source: 'ocr_capture_hotkey', autoCapture: true, autoRecognize: true }
      },
      mainCaller
    )
    registeredCallbacks.get('Ctrl+Alt+O')?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(createdWindows.length, 2, 'no-view 命令不应弹出独立空白窗口')
    assert.ok(
      publishedEvents.some(
        (evt) =>
          evt.type === 'declarative_noview_hotkey' &&
          (evt.payload as { pluginId?: string; featureCode?: string }).pluginId === 'ocr' &&
          (evt.payload as { pluginId?: string; featureCode?: string }).featureCode === 'ocr-region'
      )
    )

    // 4. 破坏性边界：主窗口未订阅 no-view 事件时（delivered=0）必须上报 hotkey_action_failed
    noViewDeliveredCount = 0
    registeredCallbacks.get('Ctrl+Alt+O')?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(
      publishedEvents.some(
        (evt) =>
          evt.type === 'hotkey_action_failed' &&
          (evt.payload as { target?: string }).target === 'ocr'
      )
    )
  } finally {
    await triggerService.stop()
    windowService.stop()
    await fs.rm(dataRoot, { recursive: true, force: true })
  }
})
