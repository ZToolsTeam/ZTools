import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isWow64Process,
  resolveWindowsTerminalIconSource,
  SystemToolsService
} from '../../src/main/services/system-tools-service.js'

test('lists the legacy allowlisted system tool targets', async () => {
  const service = new SystemToolsService({
    openExternal: async () => undefined,
    launchProcess: async () => ''
  }, 'win32')

  const result = await service.listTargets()
  assert.equal(result.success, true)
  assert.equal(result.os.isWindows11, result.os.build >= 22000)
  assert.ok(result.targets.length >= 40)
  assert.equal(result.targets.find((target) => target.id === 'this_pc')?.name, '此电脑')
  assert.equal(result.targets.find((target) => target.id === 'settings')?.category, 'core')
})

test('opens only fixed system tool candidates without shell arguments', async () => {
  const externalUrls: string[] = []
  const launches: Array<{ file: string; args: readonly string[] }> = []
  const service = new SystemToolsService({
    openExternal: async (url) => { externalUrls.push(url) },
    launchProcess: async (file, args) => {
      launches.push({ file, args })
      return ''
    }
  }, 'win32')

  const settings = await service.openTarget('settings')
  assert.equal(settings.launcher, 'settings_uri')
  assert.deepEqual(externalUrls, ['ms-settings:'])

  const thisPc = await service.openTarget('this_pc')
  assert.equal(thisPc.launcher, 'primary')
  assert.equal(launches[0]?.args[0], 'shell:MyComputerFolder')
  assert.equal(launches[0]?.file.toLowerCase().endsWith('explorer.exe'), true)

  await assert.rejects(service.openTarget('not-a-real-target'), /未知系统工具/)
})

test('reads and caches icons only for fixed system tool ids', async () => {
  const iconSources: string[] = []
  const service = new SystemToolsService({
    openExternal: async () => undefined,
    launchProcess: async () => ''
  }, 'win32', async (source) => {
    iconSources.push(source)
    return 'data:image/png;base64,AA=='
  })

  assert.equal(await service.getIcon('not-a-real-target'), '')
  assert.equal(await service.getIcon('this_pc'), 'data:image/png;base64,AA==')
  assert.equal(await service.getIcon('this_pc'), 'data:image/png;base64,AA==')
  assert.equal(iconSources.length, 1)
  assert.match(iconSources[0] ?? '', /shell:MyComputerFolder/)
})

test('resolveWindowsTerminalIconSource 动态探测 UWP 正式版、预览版并在未安装时回退 PowerShell', () => {
  const env: NodeJS.ProcessEnv = { LOCALAPPDATA: 'C:\\Users\\Tester\\AppData\\Local' }
  const releaseDir = 'C:\\Users\\Tester\\AppData\\Local\\Microsoft\\WindowsApps\\Microsoft.WindowsTerminal_8wekyb3d8bbwe'
  const releasePath = `${releaseDir}\\wt.exe`
  const previewDir = 'C:\\Users\\Tester\\AppData\\Local\\Microsoft\\WindowsApps\\Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe'
  const previewPath = `${previewDir}\\wt.exe`

  assert.equal(
    resolveWindowsTerminalIconSource(env, (candidate) => candidate === releasePath),
    'shell:AppsFolder\\Microsoft.WindowsTerminal_8wekyb3d8bbwe!App'
  )
  assert.equal(
    resolveWindowsTerminalIconSource(env, (candidate) => candidate === releaseDir),
    'shell:AppsFolder\\Microsoft.WindowsTerminal_8wekyb3d8bbwe!App'
  )
  assert.equal(
    resolveWindowsTerminalIconSource(env, (candidate) => candidate === previewPath || candidate === previewDir),
    'shell:AppsFolder\\Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe!App'
  )
  assert.equal(
    resolveWindowsTerminalIconSource(env, () => false),
    '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  )
  assert.equal(
    resolveWindowsTerminalIconSource({}, () => true),
    '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  )
})

test('64 位架构下修正 registry_editor、optional_features 与 windows_security 路径与候选', async () => {
  assert.equal(isWow64Process('x64', { PROCESSOR_ARCHITEW6432: 'AMD64' }), false)
  assert.equal(isWow64Process('ia32', { PROCESSOR_ARCHITEW6432: 'AMD64' }), true)
  assert.equal(isWow64Process('ia32', {}), false)

  const launches: Array<{ file: string; args: readonly string[] }> = []
  const service = new SystemToolsService({
    openExternal: async () => undefined,
    launchProcess: async (file, args) => {
      launches.push({ file, args })
      return ''
    }
  }, 'win32')

  const list = await service.listTargets()
  const byId = new Map(list.targets.map((target) => [target.id, target]))
  assert.equal(byId.get('registry_editor')?.iconSource, '%SystemRoot%\\regedit.exe')

  const expectedNativeDir = isWow64Process() ? 'Sysnative' : 'System32'
  assert.equal(
    byId.get('optional_features')?.iconSource,
    `%SystemRoot%\\${expectedNativeDir}\\OptionalFeatures.exe`
  )
  assert.equal(
    byId.get('windows_security')?.iconSource,
    `%SystemRoot%\\${expectedNativeDir}\\SecurityHealthSystray.exe`
  )

  // 启动 registry_editor 应优先使用 %SystemRoot%\regedit.exe，失败时回退 System32\regedt32.exe
  await service.openTarget('registry_editor')
  assert.match(launches[0]?.file ?? '', /\\regedit\.exe$/i)
  assert.doesNotMatch(launches[0]?.file ?? '', /\\System32\\regedit\.exe$/i)

  await service.openTarget('optional_features')
  assert.match(launches[1]?.file ?? '', new RegExp(`\\\\${expectedNativeDir}\\\\OptionalFeatures\\.exe$`, 'i'))
})

test('支持 getCachedIcons / warmMissingIcons 批量补齐且单次提取失败不永久负缓存', async () => {
  let attempts = 0
  let shouldFail = true
  const service = new SystemToolsService({
    openExternal: async () => undefined,
    launchProcess: async () => ''
  }, 'win32', async (source) => {
    attempts += 1
    if (shouldFail) return ''
    return `data:image/png;base64,${Buffer.from(source).toString('base64')}`
  })

  // 初始缓存为空
  assert.deepEqual(await service.getCachedIcons(['this_pc', 'control_panel']), {})

  // 首次提取失败返回空串，不应写入永久负缓存
  assert.equal(await service.getIcon('this_pc'), '')
  assert.equal(attempts, 1)

  // 恢复后可重新提取并被 getCachedIcons 命中
  shouldFail = false
  const warmed = await service.warmMissingIcons(['this_pc', 'control_panel', 'unknown_tool'])
  assert.equal(warmed, true)
  const cached = await service.getCachedIcons(['this_pc', 'control_panel'])
  assert.ok(cached.this_pc?.startsWith('data:image/png;base64,'))
  assert.ok(cached.control_panel?.startsWith('data:image/png;base64,'))

  // 已全部命中时再次 warmMissingIcons 返回 false 且不再重复调用 readIcon
  const attemptsBefore = attempts
  assert.equal(await service.warmMissingIcons(['this_pc', 'control_panel']), false)
  assert.equal(attempts, attemptsBefore)
})
