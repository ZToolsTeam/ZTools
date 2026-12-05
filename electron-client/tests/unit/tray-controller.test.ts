import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { MenuItemConstructorOptions } from 'electron'
import { ConfigService } from '../../src/main/services/config-service.js'
import { JsonFileStore } from '../../src/main/services/json-file-store.js'
import { resolveOpenSettingsShortcut, SHELL_SHORTCUTS } from '../../src/contracts/hotkey-rules.js'
import { decideCloseAction, readClosePreferences } from '../../src/main/windows/close-behavior.js'
import {
  buildTrayMenuTemplate,
  DEFAULT_TRAY_WAKE_ACCELERATOR,
  normalizeTrayAccelerator,
  TrayController,
  type TrayAdapter
} from '../../src/main/windows/tray-controller.js'
import { TrayWindowRestoreCoordinator } from '../../src/main/windows/tray-window-restore.js'

class FakeTray implements TrayAdapter {
  toolTip = ''
  menus: MenuItemConstructorOptions[][] = []
  destroyed = false
  readonly listeners = new Map<'click' | 'double-click', () => void>()

  setToolTip(toolTip: string): void {
    this.toolTip = toolTip
  }

  setContextMenu(menu: Electron.Menu | null): void {
    if (menu) {
      this.menus.push((menu as unknown as { items: MenuItemConstructorOptions[] }).items)
    }
  }

  on(event: 'click' | 'double-click', listener: () => void): unknown {
    this.listeners.set(event, listener)
    return this
  }

  destroy(): void {
    this.destroyed = true
  }

  get latestMenu(): MenuItemConstructorOptions[] {
    return this.menus.at(-1) ?? []
  }

  findItem(id: string): MenuItemConstructorOptions {
    const found = this.latestMenu.find((item) => item.id === id)
    assert.ok(found, `Expected tray menu item "${id}" to exist`)
    return found
  }
}

function createFakeIcon(empty = false): Electron.NativeImage {
  return {
    isEmpty: () => empty
  } as unknown as Electron.NativeImage
}

function createTrayHarness() {
  const trays: FakeTray[] = []
  const deps = {
    createTray: () => {
      const tray = new FakeTray()
      trays.push(tray)
      return tray
    },
    buildMenu: (template: MenuItemConstructorOptions[]) =>
      ({ items: template }) as unknown as Electron.Menu
  }
  return { trays, deps }
}

test('normalizeTrayAccelerator handles empty, non-string, control-char, and oversized inputs safely', () => {
  assert.equal(normalizeTrayAccelerator(undefined), DEFAULT_TRAY_WAKE_ACCELERATOR)
  assert.equal(normalizeTrayAccelerator(null), DEFAULT_TRAY_WAKE_ACCELERATOR)
  assert.equal(normalizeTrayAccelerator(12345), DEFAULT_TRAY_WAKE_ACCELERATOR)
  // 空串是用户关闭了全局唤醒，不能退回默认值
  assert.equal(normalizeTrayAccelerator(''), '')
  assert.equal(normalizeTrayAccelerator('   '), '')
  assert.equal(normalizeTrayAccelerator('Alt+Space\nInjected'), DEFAULT_TRAY_WAKE_ACCELERATOR)
  assert.equal(normalizeTrayAccelerator('Alt+\0Space'), DEFAULT_TRAY_WAKE_ACCELERATOR)
  assert.equal(normalizeTrayAccelerator('A'.repeat(65)), DEFAULT_TRAY_WAKE_ACCELERATOR)
  assert.equal(normalizeTrayAccelerator('  Ctrl+Shift+Space  '), 'Ctrl+Shift+Space')
})

test('TrayController rejects empty or invalid tray icons and guarantees start() idempotency', async () => {
  const { trays, deps } = createTrayHarness()

  const emptyController = new TrayController({
    icon: createFakeIcon(true),
    showMainWindow: () => undefined,
    requestExit: () => undefined,
    deps
  })
  await assert.rejects(() => emptyController.start(), /Failed to load ZTools tray icon/)

  const nullIconController = new TrayController({
    icon: null as unknown as Electron.NativeImage,
    showMainWindow: () => undefined,
    requestExit: () => undefined,
    deps
  })
  await assert.rejects(() => nullIconController.start(), /Failed to load ZTools tray icon/)
  assert.equal(trays.length, 0)

  const validController = new TrayController({
    icon: createFakeIcon(false),
    showMainWindow: () => undefined,
    requestExit: () => undefined,
    deps
  })
  await validController.start()
  await validController.start()
  assert.equal(trays.length, 1)
  validController.stop()
  assert.equal(trays[0]?.destroyed, true)
})

test('TrayController builds Raycast-aligned menu items and dispatches actions across platforms', async () => {
  const { trays, deps } = createTrayHarness()
  const events: string[] = []

  const controller = new TrayController({
    icon: createFakeIcon(false),
    wakeAccelerator: 'Option+Space',
    platform: 'darwin',
    showMainWindow: () => { events.push('showMainWindow') },
    togglePrimaryWindow: () => { events.push('togglePrimaryWindow') },
    openLauncher: () => { events.push('openLauncher') },
    openSettings: () => { events.push('openSettings') },
    openAbout: () => { events.push('openAbout') },
    relaunchApp: () => { events.push('relaunchApp') },
    requestExit: () => { events.push('requestExit') },
    deps
  })

  await controller.start()
  const tray = trays[0]!
  assert.equal(tray.toolTip, 'ZTools')

  const launcherItem = tray.findItem('open-launcher')
  assert.equal(launcherItem.label, '打开极客搜索')
  assert.equal(launcherItem.accelerator, 'Option+Space')

  const settingsItem = tray.findItem('open-settings')
  assert.equal(settingsItem.label, '偏好设置...')
  assert.equal(settingsItem.accelerator, 'Command+,')

  // 旧“启用超级面板”菜单项已移除
  assert.equal(tray.latestMenu.some((item) => item.id === 'toggle-super-panel'), false)

  launcherItem.click?.({} as never, undefined, {} as never)
  tray.findItem('open-dashboard').click?.({} as never, undefined, {} as never)
  settingsItem.click?.({} as never, undefined, {} as never)
  tray.findItem('open-about').click?.({} as never, undefined, {} as never)
  tray.findItem('relaunch').click?.({} as never, undefined, {} as never)
  tray.findItem('quit').click?.({} as never, undefined, {} as never)
  tray.listeners.get('click')?.()
  tray.listeners.get('double-click')?.()

  assert.deepEqual(events, [
    'openLauncher',
    'showMainWindow',
    'openSettings',
    'openAbout',
    'relaunchApp',
    'requestExit',
    'togglePrimaryWindow',
    'showMainWindow'
  ])
})

test('TrayController falls back to showMainWindow when optional callbacks are omitted and isolates callback errors', async () => {
  const { trays, deps } = createTrayHarness()
  let showCalls = 0

  const controller = new TrayController({
    icon: createFakeIcon(false),
    platform: 'win32',
    showMainWindow: () => {
      showCalls += 1
      if (showCalls === 2) throw new Error('simulated window error')
    },
    requestExit: () => {
      throw new Error('simulated exit error')
    },
    deps
  })

  await controller.start()
  const tray = trays[0]!
  assert.equal(tray.findItem('open-settings').accelerator, 'Ctrl+,')
  assert.equal(tray.latestMenu.some((item) => item.id === 'relaunch'), false)

  // Omitted optional callbacks safely fall back to showMainWindow and do not throw out of click handlers
  assert.doesNotThrow(() => {
    tray.findItem('open-launcher').click?.({} as never, undefined, {} as never)
    tray.findItem('open-settings').click?.({} as never, undefined, {} as never)
    tray.findItem('open-about').click?.({} as never, undefined, {} as never)
    tray.findItem('quit').click?.({} as never, undefined, {} as never)
    tray.listeners.get('click')?.()
  })
  assert.equal(showCalls, 4)
})

test('Integration: TrayController + ConfigService + decideCloseAction 端到端同步唤醒快捷键与退出决策', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-tray-integration-'))
  try {
    const store = new JsonFileStore(tempDir, ConfigService.allowedStoreFiles)
    const configService = new ConfigService(store)
    let exitDecision: string | null = null
    const { trays, deps } = createTrayHarness()

    const trayController = new TrayController({
      icon: createFakeIcon(false),
      wakeAccelerator: await configService.get('user_settings.json', 'hotkey.global', 'Alt+Space'),
      showMainWindow: () => undefined,
      requestExit: () => {
        void (async () => {
          const prefs = await readClosePreferences(configService)
          exitDecision = decideCloseAction(prefs, 'trayMenu')
        })()
      },
      deps
    })

    await trayController.start()
    const tray = trays[0]!
    // 旧“启用超级面板”菜单项已移除
    assert.equal(tray.latestMenu.some((item) => item.id === 'toggle-super-panel'), false)

    // 1. 设置里修改全局唤醒快捷键 -> 同步到托盘菜单
    await configService.set('user_settings.json', 'hotkey.global', 'Ctrl+Space', true)
    trayController.updateState({
      wakeAccelerator: await configService.get('user_settings.json', 'hotkey.global', 'Alt+Space')
    })
    // 设置里的 Ctrl 与全局快捷键注册一致转成 CommandOrControl（macOS 显示 ⌘，Windows 显示 Ctrl）
    assert.equal(tray.findItem('open-launcher').accelerator, 'CommandOrControl+Space')

    // 2. 用户在设置里清除全局唤醒（存空串）-> 托盘菜单不再显示快捷键，也不退回默认的 Alt+Space
    await configService.set('user_settings.json', 'hotkey.global', '', true)
    trayController.updateState({
      wakeAccelerator: await configService.get('user_settings.json', 'hotkey.global', 'Alt+Space')
    })
    assert.equal(trayController.state.wakeAccelerator, '')
    assert.equal(tray.findItem('open-launcher').accelerator, undefined)

    // 3. 托盘菜单点击退出时，即使 closeConfirm 为 true 也直接退出
    await configService.setSetting('closeConfirm', true)
    await configService.setSetting('minimizeToTray', true)
    tray.findItem('quit').click?.({} as never, undefined, {} as never)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(exitDecision, 'quit')

    // 4. stop() 之后 updateState() 不再重建菜单
    const menuCountBeforeStop = tray.menus.length
    trayController.stop()
    trayController.updateState({ wakeAccelerator: 'Alt+F1' })
    assert.equal(tray.menus.length, menuCountBeforeStop)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('托盘菜单的唤醒快捷键与全局快捷键注册一致：设置里的 Ctrl 转为 CommandOrControl（macOS 显示 ⌘，不再显示成 Control）', () => {
  const noop = (): void => undefined
  const items = buildTrayMenuTemplate({
    wakeAccelerator: 'Ctrl+Shift+Z',
    platform: 'darwin',
    onOpenLauncher: noop,
    onShowMainWindow: noop,
    onOpenSettings: noop,
    onOpenAbout: noop,
    onRequestExit: noop
  })
  assert.equal(items.find((item) => item.id === 'open-launcher')?.accelerator, 'CommandOrControl+Shift+Z')
})

test('双击修饰键（DoubleCtrl / DoubleAlt）作为全局唤醒时不设置无效原生 accelerator', async () => {
  const { trays, deps } = createTrayHarness()
  const controller = new TrayController({
    icon: createFakeIcon(false),
    wakeAccelerator: 'DoubleCtrl',
    platform: 'win32',
    showMainWindow: () => undefined,
    requestExit: () => undefined,
    deps
  })
  await controller.start()
  const tray = trays[0]!
  assert.equal(tray.findItem('open-launcher').accelerator, undefined)
  assert.equal(tray.findItem('open-settings').accelerator, 'Ctrl+,')

  controller.updateState({ wakeAccelerator: 'DoubleAlt' })
  assert.equal(tray.findItem('open-launcher').accelerator, undefined)
  controller.stop()
})

test('TrayController 与 buildTrayMenuTemplate 支持修改与清空 open-settings 快捷键并动态重建菜单', async () => {
  const { trays, deps } = createTrayHarness()

  // 1. 初始自定义 settingsAccelerator：darwin 下 Ctrl 映射为 Command，Control 保持 Control
  const darwinController = new TrayController({
    icon: createFakeIcon(false),
    platform: 'darwin',
    settingsAccelerator: 'Ctrl+Shift+,',
    showMainWindow: () => undefined,
    requestExit: () => undefined,
    deps
  })
  await darwinController.start()
  const darwinTray = trays[0]!
  assert.equal(darwinController.state.settingsAccelerator, 'Ctrl+Shift+,')
  assert.equal(darwinTray.findItem('open-settings').accelerator, 'Command+Shift+,')

  // 2. 动态修改为 Control+, -> darwin 保持 Control+,
  darwinController.updateState({ settingsAccelerator: 'Control+,' })
  assert.equal(darwinController.state.settingsAccelerator, 'Control+,')
  assert.equal(darwinTray.findItem('open-settings').accelerator, 'Control+,')

  // 3. 动态清空为 "" -> 菜单项不再携带 accelerator 属性，也不回退默认 Ctrl+,
  darwinController.updateState({ settingsAccelerator: '' })
  assert.equal(darwinController.state.settingsAccelerator, '')
  const clearedDarwinItem = darwinTray.findItem('open-settings')
  assert.equal('accelerator' in clearedDarwinItem, false)
  assert.equal(clearedDarwinItem.accelerator, undefined)

  // 4. 重复设置相同空串不重复重建菜单
  const menuCountBeforeNoop = darwinTray.menus.length
  darwinController.updateState({ settingsAccelerator: '' })
  assert.equal(darwinTray.menus.length, menuCountBeforeNoop)

  // 5. 恢复为默认值
  darwinController.updateState({ settingsAccelerator: SHELL_SHORTCUTS.OPEN_SETTINGS })
  assert.equal(darwinTray.findItem('open-settings').accelerator, 'Command+,')
  darwinController.stop()

  // 6. buildTrayMenuTemplate 直接传空串与非法值（双击修饰键 / 控制字符）不设置 accelerator
  const noop = (): void => undefined
  for (const invalidOrEmpty of ['', 'DoubleCtrl', 'Ctrl+,\nBad']) {
    const items = buildTrayMenuTemplate({
      wakeAccelerator: 'Alt+Space',
      settingsAccelerator: invalidOrEmpty,
      platform: 'win32',
      onOpenLauncher: noop,
      onShowMainWindow: noop,
      onOpenSettings: noop,
      onOpenAbout: noop,
      onRequestExit: noop
    })
    const settingsItem = items.find((item) => item.id === 'open-settings')
    assert.ok(settingsItem)
    assert.equal('accelerator' in settingsItem, false)
    assert.equal(settingsItem.accelerator, undefined)
  }
})

test('Integration: ConfigService hotkey.shell 覆盖项端到端驱动 TrayController 偏好设置快捷键', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-tray-shell-shortcuts-'))
  try {
    const store = new JsonFileStore(tempDir, ConfigService.allowedStoreFiles)
    const configService = new ConfigService(store)
    const { trays, deps } = createTrayHarness()

    const readSettingsShortcut = async (): Promise<string> => {
      const raw = await configService.get('user_settings.json', 'hotkey.shell', '')
      return resolveOpenSettingsShortcut(raw)
    }

    const controller = new TrayController({
      icon: createFakeIcon(false),
      platform: 'win32',
      settingsAccelerator: await readSettingsShortcut(),
      showMainWindow: () => undefined,
      requestExit: () => undefined,
      deps
    })
    await controller.start()
    const tray = trays[0]!
    assert.equal(tray.findItem('open-settings').accelerator, 'Ctrl+,')

    // 修改 open-settings 为 Ctrl+Shift+S
    await configService.set(
      'user_settings.json',
      'hotkey.shell',
      JSON.stringify({ 'open-settings': 'Ctrl+Shift+S', 'focus-search': 'Ctrl+J' }),
      true
    )
    controller.updateState({ settingsAccelerator: await readSettingsShortcut() })
    assert.equal(tray.findItem('open-settings').accelerator, 'Ctrl+Shift+S')

    // 显式清空 open-settings
    await configService.set(
      'user_settings.json',
      'hotkey.shell',
      JSON.stringify({ 'open-settings': '' }),
      true
    )
    controller.updateState({ settingsAccelerator: await readSettingsShortcut() })
    assert.equal(controller.state.settingsAccelerator, '')
    assert.equal('accelerator' in tray.findItem('open-settings'), false)

    // 删除覆盖项（恢复默认）
    await configService.set('user_settings.json', 'hotkey.shell', '{}', true)
    controller.updateState({ settingsAccelerator: await readSettingsShortcut() })
    assert.equal(tray.findItem('open-settings').accelerator, 'Ctrl+,')

    controller.stop()
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('TrayController double-click dispatches restorePrimaryWindow when provided', async () => {
  const { trays, deps } = createTrayHarness()
  const events: string[] = []

  const controller = new TrayController({
    icon: createFakeIcon(false),
    showMainWindow: () => { events.push('showMainWindow') },
    togglePrimaryWindow: () => { events.push('togglePrimaryWindow') },
    restorePrimaryWindow: () => { events.push('restorePrimaryWindow') },
    requestExit: () => undefined,
    deps
  })

  await controller.start()
  const tray = trays[0]!
  tray.listeners.get('click')?.()
  tray.listeners.get('double-click')?.()

  assert.deepEqual(events, ['togglePrimaryWindow', 'restorePrimaryWindow'])
  controller.stop()
})

test('Integration: TrayController + TrayWindowRestoreCoordinator 按关闭时形态拉起工作台或悬浮条并处理失焦防回弹', async () => {
  const { trays, deps } = createTrayHarness()
  let nowMs = 1_000
  const coordinator = new TrayWindowRestoreCoordinator({
    now: () => nowMs
  })

  let mainVisible = true
  let mainFocused = true
  let launcherVisible = false
  let launcherFocused = false
  const actions: string[] = []

  const showMainWindow = (): void => {
    actions.push('showMainWindow')
    launcherVisible = false
    launcherFocused = false
    mainVisible = true
    mainFocused = true
    coordinator.recordSurfaceShown('dashboard')
  }

  const hideMainWindow = (): void => {
    actions.push('hideMainWindow')
    mainVisible = false
    mainFocused = false
  }

  const showLauncher = (): void => {
    actions.push('showLauncher')
    mainVisible = false
    mainFocused = false
    launcherVisible = true
    launcherFocused = true
    coordinator.recordSurfaceShown('launcher')
  }

  const hideLauncher = (): void => {
    actions.push('hideLauncher')
    launcherVisible = false
    launcherFocused = false
  }

  const targets = {
    isMainWindowFocused: () => mainFocused,
    showMainWindow,
    hideMainWindow,
    isLauncherFocused: () => launcherFocused,
    showLauncher,
    hideLauncher
  }

  const controller = new TrayController({
    icon: createFakeIcon(false),
    platform: 'win32',
    showMainWindow,
    openLauncher: showLauncher,
    togglePrimaryWindow: () => { coordinator.toggleFromTray(targets) },
    restorePrimaryWindow: () => { coordinator.restoreFromTray(targets) },
    requestExit: () => undefined,
    deps
  })

  await controller.start()
  const tray = trays[0]!

  // 1. 工作台形态关闭后 -> 单击托盘应拉起工作台（而非固定拉起悬浮条）
  showMainWindow()
  hideMainWindow()
  actions.length = 0
  tray.listeners.get('click')?.()
  assert.deepEqual(actions, ['showMainWindow'])
  assert.equal(mainVisible, true)
  assert.equal(launcherVisible, false)
  assert.equal(coordinator.lastSurface, 'dashboard')

  // 2. 切到悬浮条形态并按 Esc / 失焦关闭后 -> 过防抖窗口单击托盘应拉起悬浮条
  showLauncher()
  hideLauncher()
  coordinator.recordLauncherBlurHide()
  nowMs += 400
  actions.length = 0
  tray.listeners.get('click')?.()
  assert.deepEqual(actions, ['showLauncher'])
  assert.equal(launcherVisible, true)
  assert.equal(mainVisible, false)
  assert.equal(coordinator.lastSurface, 'launcher')

  // 3. Windows 下悬浮条显示时直接单击托盘：先触发 blur 隐藏，60ms 后触发 tray click -> 应保持收起不回弹
  hideLauncher()
  coordinator.recordLauncherBlurHide()
  nowMs += 60
  actions.length = 0
  tray.listeners.get('click')?.()
  assert.deepEqual(actions, [])
  assert.equal(launcherVisible, false)

  // 紧接着再次单击托盘 -> 正常拉起悬浮条
  nowMs += 50
  tray.listeners.get('click')?.()
  assert.deepEqual(actions, ['showLauncher'])
  assert.equal(launcherVisible, true)

  // 4. 悬浮条形态关闭后用户双击托盘：第 1 下 click 拉起悬浮条，第 2 下 blur + double-click -> 最终仍保持悬浮条
  hideLauncher()
  nowMs += 400
  actions.length = 0
  tray.listeners.get('click')?.()
  hideLauncher()
  coordinator.recordLauncherBlurHide()
  nowMs += 80
  tray.listeners.get('double-click')?.()
  assert.deepEqual(actions, ['showLauncher', 'hideLauncher', 'showLauncher'])
  assert.equal(launcherVisible, true)
  assert.equal(mainVisible, false)

  // 5. 从悬浮条切回工作台并关闭后 -> 单击与双击托盘均恢复工作台
  showMainWindow()
  hideMainWindow()
  actions.length = 0
  tray.listeners.get('click')?.()
  hideMainWindow()
  tray.listeners.get('double-click')?.()
  assert.deepEqual(actions, ['showMainWindow', 'hideMainWindow', 'showMainWindow'])
  assert.equal(mainVisible, true)

  // 6. 聚焦中单击托盘 -> 收起当前窗口并保留其形态
  actions.length = 0
  tray.listeners.get('click')?.()
  assert.deepEqual(actions, ['hideMainWindow'])
  assert.equal(coordinator.lastSurface, 'dashboard')

  showLauncher()
  actions.length = 0
  tray.listeners.get('click')?.()
  assert.deepEqual(actions, ['hideLauncher'])
  assert.equal(coordinator.lastSurface, 'launcher')

  controller.stop()
})

test('TrayWindowRestoreCoordinator 对非法防抖窗口参数（NaN / 负数）安全回退默认阈值', () => {
  let nowMs = 5_000
  const invalidSuppress = new TrayWindowRestoreCoordinator({
    initialSurface: 'launcher',
    launcherBlurSuppressMs: Number.NaN,
    now: () => nowMs
  })
  const negativeSuppress = new TrayWindowRestoreCoordinator({
    initialSurface: 'launcher',
    launcherBlurSuppressMs: -100,
    now: () => nowMs
  })

  let launcherShows = 0
  const targets = {
    isMainWindowFocused: () => false,
    showMainWindow: () => undefined,
    hideMainWindow: () => undefined,
    isLauncherFocused: () => false,
    showLauncher: () => { launcherShows += 1 },
    hideLauncher: () => undefined
  }

  invalidSuppress.recordLauncherBlurHide()
  negativeSuppress.recordLauncherBlurHide()
  nowMs += 100
  assert.equal(invalidSuppress.toggleFromTray(targets), 'hidden')
  assert.equal(negativeSuppress.toggleFromTray(targets), 'hidden')
  assert.equal(launcherShows, 0)

  nowMs += 300
  assert.equal(invalidSuppress.toggleFromTray(targets), 'launcher')
  assert.equal(launcherShows, 1)
})
