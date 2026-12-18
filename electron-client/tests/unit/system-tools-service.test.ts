import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { sep } from 'node:path'
import test from 'node:test'
import {
  buildWindowsConsoleStartCommandLine,
  launchWindowsConsoleProcess
} from '../../src/main/platform/windows/console-launcher.js'
import {
  isWow64Process,
  resolveWindowsTerminalIconSource,
  SystemToolsService,
  type SystemToolsLaunchOptions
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

// 在非 Windows 主机模拟 win32 时，只转换宿主 path.join 产生的分隔符。
const windowsTestPath = (file: string) => file.split(sep).join('\\')

test('64 位架构下修正 registry_editor、optional_features 与 windows_security 路径与候选', async () => {
  assert.equal(isWow64Process('x64', { PROCESSOR_ARCHITEW6432: 'AMD64' }), false)
  assert.equal(isWow64Process('ia32', { PROCESSOR_ARCHITEW6432: 'AMD64' }), true)
  assert.equal(isWow64Process('ia32', {}), false)

  const launches: Array<{ file: string; args: readonly string[] }> = []
  const service = new SystemToolsService({
    openExternal: async () => undefined,
    launchProcess: async (file, args) => {
      launches.push({ file: windowsTestPath(file), args })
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

test('交互式控制台目标（powershell / command_prompt / powershell_fallback）必须传递 consoleWindow 标记，GUI 目标不传', async () => {
  const calls: Array<{ file: string; args: readonly string[]; options: SystemToolsLaunchOptions | undefined }> = []
  let failWt = false
  const service = new SystemToolsService({
    openExternal: async () => undefined,
    launchProcess: async (file, args, options) => {
      calls.push({ file: windowsTestPath(file), args, options })
      if (failWt && file === 'wt.exe') {
        return 'ENOENT: wt.exe not found'
      }
      return ''
    }
  }, 'win32')

  await service.openTarget('powershell')
  assert.match(calls[0]?.file ?? '', /powershell\.exe$/i)
  assert.deepEqual(calls[0]?.args, ['-NoLogo'])
  assert.deepEqual(calls[0]?.options, { consoleWindow: true })

  await service.openTarget('command_prompt')
  assert.match(calls[1]?.file ?? '', /\\System32\\cmd\.exe$/i)
  assert.deepEqual(calls[1]?.args, [])
  assert.deepEqual(calls[1]?.options, { consoleWindow: true })

  await service.openTarget('control_panel')
  assert.match(calls[2]?.file ?? '', /\\control\.exe$/i)
  assert.equal(calls[2]?.options, undefined)

  failWt = true
  const wtFallback = await service.openTarget('windows_terminal')
  assert.equal(wtFallback.launcher, 'powershell_fallback')
  assert.equal(calls[3]?.file, 'wt.exe')
  assert.equal(calls[3]?.options, undefined)
  assert.match(calls[4]?.file ?? '', /powershell\.exe$/i)
  assert.deepEqual(calls[4]?.options, { consoleWindow: true })
})

test('Windows 控制台启动器命令行构造与全类非法参数/故障注入拦截', async () => {
  assert.equal(
    buildWindowsConsoleStartCommandLine('C:\\Program Files\\Tool\\my & tool.exe', ['-NoLogo', 'hello world', '']),
    '/d /s /c "start "" "C:\\Program Files\\Tool\\my & tool.exe" -NoLogo "hello world" """'
  )

  for (const badFile of ['', '   ', 'a\0b.exe', 'a\nb.exe', 'a\rb.exe', 'a"b.exe', '%SystemRoot%\\cmd.exe']) {
    assert.throws(() => buildWindowsConsoleStartCommandLine(badFile), /cannot be empty|unsupported/)
  }
  for (const badArg of ['a\0b', 'a\nb', 'a\rb', 'a"b', '%PATH%']) {
    assert.throws(() => buildWindowsConsoleStartCommandLine('C:\\Windows\\System32\\cmd.exe', [badArg]), /unsupported/)
  }

  let spawnCount = 0
  const neverSpawn = (() => {
    spawnCount += 1
    throw new Error('should not spawn')
  }) as unknown as typeof import('node:child_process').spawn

  // 1. 目标可执行文件不存在 -> 前置拒绝，不调用 spawn
  await assert.rejects(
    launchWindowsConsoleProcess('C:\\Missing\\powershell.exe', ['-NoLogo'], {
      isFile: async () => false,
      spawnImpl: neverSpawn
    }),
    /Target executable does not exist/
  )
  assert.equal(spawnCount, 0)

  // 2. cmd.exe 不存在 -> 前置拒绝，不调用 spawn
  await assert.rejects(
    launchWindowsConsoleProcess('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo'], {
      isFile: async (target) => !target.toLowerCase().endsWith('\\cmd.exe'),
      spawnImpl: neverSpawn
    }),
    /Windows command processor does not exist/
  )
  assert.equal(spawnCount, 0)

  // 3. 中转 cmd.exe 非零退出码 -> 严禁假成功，必须抛出异常
  const fakeSpawnExit1 = (() => {
    const emitter = new EventEmitter() as EventEmitter & { unref: () => void }
    emitter.unref = () => undefined
    queueMicrotask(() => emitter.emit('exit', 1, null))
    return emitter
  }) as unknown as typeof import('node:child_process').spawn

  await assert.rejects(
    launchWindowsConsoleProcess('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo'], {
      isFile: async () => true,
      spawnImpl: fakeSpawnExit1
    }),
    /exited abnormally \(code=1/
  )

  // 4. 中转 cmd.exe 触发 error 事件 -> 透传错误
  const fakeSpawnError = (() => {
    const emitter = new EventEmitter() as EventEmitter & { unref: () => void }
    emitter.unref = () => undefined
    queueMicrotask(() => emitter.emit('error', new Error('spawn ENOENT')))
    return emitter
  }) as unknown as typeof import('node:child_process').spawn

  await assert.rejects(
    launchWindowsConsoleProcess('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo'], {
      isFile: async () => true,
      spawnImpl: fakeSpawnError
    }),
    /spawn ENOENT/
  )
})

function listWindowsProcessesByName(processName: string): Array<{ ProcessId: number; CommandLine: string }> {
  const out = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq '${processName}' } | Select-Object ProcessId,CommandLine) | ConvertTo-Json -Compress`
    ],
    { encoding: 'utf8' }
  ).trim()
  if (!out) return []
  const parsed = JSON.parse(out) as unknown
  return Array.isArray(parsed) ? parsed : [parsed as { ProcessId: number; CommandLine: string }]
}

function killWindowsPidQuietly(pid: number): void {
  try {
    execFileSync('taskkill.exe', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' })
  } catch {
    try {
      process.kill(pid)
    } catch {
      // 进程已退出时忽略
    }
  }
}

test('Windows 真实装配集成测试：SystemToolsService 打开 powershell 后子进程分配独立控制台并持续存活', {
  skip: process.platform !== 'win32'
}, async () => {
  const beforePids = new Set(listWindowsProcessesByName('powershell.exe').map((p) => p.ProcessId))
  const spawnedPids: number[] = []
  try {
    const service = new SystemToolsService(undefined, 'win32')
    const result = await service.openTarget('powershell')
    assert.equal(result.success, true)
    assert.equal(result.target, 'powershell')
    assert.equal(result.launcher, 'primary')

    // 等待足够时间，确认不会重现旧版 stdio='ignore' 约 100ms 读到 EOF 秒退的缺陷
    await new Promise((resolve) => setTimeout(resolve, 900))
    const alive = listWindowsProcessesByName('powershell.exe').filter(
      (p) => !beforePids.has(p.ProcessId) && /-NoLogo\b/i.test(p.CommandLine || '')
    )
    for (const p of alive) {
      spawnedPids.push(p.ProcessId)
    }
    assert.ok(alive.length >= 1, '预期新拉起的 powershell.exe -NoLogo 在 900ms 后仍应存活')
  } finally {
    for (const pid of spawnedPids) {
      killWindowsPidQuietly(pid)
    }
  }
})

test('Windows 真实装配集成测试：SystemToolsService 打开 command_prompt 与控制台环境变量透传稳定存活', {
  skip: process.platform !== 'win32'
}, async () => {
  const marker = `ZTOOLS_CMD_MARKER_${Date.now()}`
  const beforeCmdPids = new Set(listWindowsProcessesByName('cmd.exe').map((p) => p.ProcessId))
  const spawnedCmdPids: number[] = []
  try {
    const service = new SystemToolsService(undefined, 'win32')
    const cmdResult = await service.openTarget('command_prompt')
    assert.equal(cmdResult.success, true)
    assert.equal(cmdResult.target, 'command_prompt')

    await launchWindowsConsoleProcess('C:\\Windows\\System32\\cmd.exe', ['/d', '/k', 'title', marker], {
      env: { ...process.env, ZTOOLS_CONSOLE_PROBE: marker }
    })

    await new Promise((resolve) => setTimeout(resolve, 900))
    const newCmds = listWindowsProcessesByName('cmd.exe').filter((p) => !beforeCmdPids.has(p.ProcessId))
    const markerCmds = newCmds.filter((p) => (p.CommandLine || '').includes(marker))
    const bareCmds = newCmds.filter((p) => /\\System32\\cmd\.exe"?\s*$/i.test(p.CommandLine || ''))
    for (const p of [...markerCmds, ...bareCmds]) {
      spawnedCmdPids.push(p.ProcessId)
    }
    assert.ok(markerCmds.length >= 1, '预期带参数启动的 cmd.exe 窗口应真实存活')
    assert.ok(bareCmds.length >= 1, '预期 SystemToolsService.openTarget(command_prompt) 启动的 cmd.exe 应真实存活')
  } finally {
    for (const pid of spawnedCmdPids) {
      killWindowsPidQuietly(pid)
    }
  }
})
