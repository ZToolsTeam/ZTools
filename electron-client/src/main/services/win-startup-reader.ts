import { createHash } from 'node:crypto'
import type { StartupItem, StartupScan, WinStartupScope } from '../../contracts/startup-manager.js'
import { runWinPowerShellStdin } from '../platform/windows/win-powershell.js'

/** Windows FILETIME 纪元（1601-01-01）与 Unix 纪元（1970-01-01）之差（100 纳秒为单位） */
const WINDOWS_EPOCH_DIFF_100NS = 116444736000000000n

export const STARTUP_APPROVED_SUBKEYS = {
  run: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
  run32: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32',
  startupFolder: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder',
  wowRun: 'SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'
} as const

export const STARTUP_RUN_SUBKEYS = {
  run64: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run',
  runDisabled64: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunDisabled',
  run32: 'SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run',
  runDisabled32: 'SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\RunDisabled'
} as const

export interface ParsedStartupApproved {
  enabled: boolean
  statusByte: number
  filetime: bigint
}

/**
 * 解析 Windows StartupApproved 12 字节二进制标记：
 * 按 Windows Shell 规范，首字节为偶数（如 0x02、0x06）表示启用，奇数（如 0x03）表示禁用。
 */
export function parseStartupApprovedBinary(bytes: Uint8Array): ParsedStartupApproved {
  if (bytes.byteLength < 12) {
    throw new Error(`StartupApproved binary must be at least 12 bytes, got ${bytes.byteLength}`)
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const statusByte = buf[0]!
  const filetime = buf.readBigUInt64LE(4)
  return {
    enabled: (statusByte % 2) === 0,
    statusByte,
    filetime
  }
}

/**
 * 构造 Windows StartupApproved 12 字节二进制标记：
 * 字节 0 = 0x02（启用）/ 0x03（禁用），字节 1..3 = 0x00，字节 4..11 = 当前 FILETIME（小端）。
 */
export function buildStartupApprovedBinary(enabled: boolean, nowMs: number = Date.now()): Buffer {
  const buf = Buffer.alloc(12)
  buf[0] = enabled ? 0x02 : 0x03
  const filetime = enabled ? 0n : BigInt(Math.max(0, Math.floor(nowMs))) * 10000n + WINDOWS_EPOCH_DIFF_100NS
  buf.writeBigUInt64LE(filetime, 4)
  return buf
}

export interface WinStartupMetadata {
  hive: 'HKCU' | 'HKLM' | null
  runSubKey: string | null
  approvedSubKey: string | null
  valueName: string
  rawValueData: string
  valueType: 'REG_SZ' | 'REG_EXPAND_SZ' | null
  registryView: '64' | '32' | null
  legacyRunDisabled: boolean
  approvedBase64: string | null
  shortcutPath: string | null
  taskPath: string | null
  taskName: string | null
  serviceName: string | null
  serviceStartType: 'auto' | 'auto-delayed' | 'demand' | 'disabled' | 'unknown' | null
  delayedAutoStart: boolean
}

export interface WinStartupSnapshot {
  item: StartupItem
  meta: WinStartupMetadata
  revision: string
  isAdmin: boolean
}

export type WinPowerShellRunner = (script: string, signal: AbortSignal, timeoutMs?: number) => Promise<string>

export async function runWinPowerShell(script: string, signal: AbortSignal, timeoutMs = 20_000): Promise<string> {
  return runWinPowerShellStdin(script, signal, {
    timeoutMs,
    maxBufferBytes: 12 * 1024 * 1024
  })
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 从 Windows 命令行中提取可执行文件路径与参数（兼容带引号路径和环境变量） */
export function extractExecutableFromCommand(rawCommand: string): { program: string; args: string[] } {
  const trimmed = rawCommand.trim()
  if (!trimmed) return { program: '', args: [] }
  if (trimmed.startsWith('"')) {
    const endQuote = trimmed.indexOf('"', 1)
    if (endQuote > 1) {
      const program = trimmed.slice(1, endQuote)
      const rest = trimmed.slice(endQuote + 1).trim()
      return { program, args: rest ? [rest] : [] }
    }
  }
  // 无引号时优先识别 .exe / .bat / .cmd / .vbs / .ps1 / .lnk 边界
  const exeMatch = /^([^\r\n]+?\.(?:exe|bat|cmd|com|msc|vbs|ps1|lnk))(?:\s+(.*))?$/i.exec(trimmed)
  if (exeMatch) {
    return { program: exeMatch[1]!.trim(), args: exeMatch[2] ? [exeMatch[2].trim()] : [] }
  }
  const firstSpace = trimmed.indexOf(' ')
  if (firstSpace > 0) {
    return { program: trimmed.slice(0, firstSpace), args: [trimmed.slice(firstSpace + 1).trim()] }
  }
  return { program: trimmed, args: [] }
}

/**
 * 一次性只读扫描全部 Windows 启动项来源（绝不截断前 35 项）：
 * 1) HKCU / HKLM（64 位 + WOW6432Node）Run 与旧 RunDisabled（含精确 REG_SZ / REG_EXPAND_SZ 类型）；
 * 2) 用户与公共 StartupFolder 快捷方式（解析 .lnk 目标与缺失检测）；
 * 3) Explorer\StartupApproved\Run / Run32 / StartupFolder 12 字节二进制状态；
 * 4) 计划任务（开机/登录触发器的非核心任务）；
 * 5) 系统服务（第三方自动/延迟自动/已禁用服务，记录原始启动类型与 DelayedAutoStart）。
 */
export const SCAN_WIN_STARTUP_PS = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$items = New-Object System.Collections.Generic.List[object]
$warnings = New-Object System.Collections.Generic.List[string]

function Read-ApprovedMap([Microsoft.Win32.RegistryHive]$hive, [string]$subKey) {
  $map = @{}
  try {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Registry64)
    $key = $base.OpenSubKey($subKey)
    if ($null -ne $key) {
      foreach ($name in $key.GetValueNames()) {
        $raw = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($raw -is [byte[]] -and $raw.Length -ge 12) {
          $map[$name.ToLowerInvariant()] = [Convert]::ToBase64String($raw)
        }
      }
      $key.Close()
    }
    $base.Close()
  } catch {}
  return $map
}

function Test-ProgramExists([string]$rawPath) {
  if (-not $rawPath) { return 'unknown' }
  $expanded = [Environment]::ExpandEnvironmentVariables($rawPath.Trim('"'))
  if (-not ($expanded -match '^[A-Za-z]:\\\\' -or $expanded.StartsWith('\\\\'))) { return 'unknown' }
  if (Test-Path -LiteralPath $expanded -PathType Leaf) { return 'available' }
  return 'missing'
}

function Extract-ExePath([string]$cmd) {
  if (-not $cmd) { return '' }
  $t = $cmd.Trim()
  if ($t.StartsWith('"')) {
    $idx = $t.IndexOf('"', 1)
    if ($idx -gt 1) { return $t.Substring(1, $idx - 1) }
  }
  if ($t -match '^([^\\r\\n]+?\\.(?:exe|bat|cmd|com|msc|vbs|ps1|lnk))(?:\\s+|$)') {
    return $Matches[1].Trim()
  }
  $sp = $t.IndexOf(' ')
  if ($sp -gt 0) { return $t.Substring(0, $sp) }
  return $t
}

$hkcuApprovedRun = Read-ApprovedMap ([Microsoft.Win32.RegistryHive]::CurrentUser) 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'
$hkcuApprovedFolder = Read-ApprovedMap ([Microsoft.Win32.RegistryHive]::CurrentUser) 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder'
$hklmApprovedRun = Read-ApprovedMap ([Microsoft.Win32.RegistryHive]::LocalMachine) 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'
$hklmApprovedRun32 = Read-ApprovedMap ([Microsoft.Win32.RegistryHive]::LocalMachine) 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32'
$hklmApprovedFolder = Read-ApprovedMap ([Microsoft.Win32.RegistryHive]::LocalMachine) 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder'

# 1. Registry Run and legacy RunDisabled
$regSources = @(
  @{ hive = [Microsoft.Win32.RegistryHive]::CurrentUser; hiveName = 'HKCU'; scope = 'registry-hkcu'; subKey = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run'; approved = $hkcuApprovedRun; approvedSub = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'; view = '64'; legacy = $false; admin = $false },
  @{ hive = [Microsoft.Win32.RegistryHive]::CurrentUser; hiveName = 'HKCU'; scope = 'registry-hkcu'; subKey = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunDisabled'; approved = $hkcuApprovedRun; approvedSub = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'; view = '64'; legacy = $true; admin = $false },
  @{ hive = [Microsoft.Win32.RegistryHive]::LocalMachine; hiveName = 'HKLM'; scope = 'registry-hklm'; subKey = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run'; approved = $hklmApprovedRun; approvedSub = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'; view = '64'; legacy = $false; admin = $true },
  @{ hive = [Microsoft.Win32.RegistryHive]::LocalMachine; hiveName = 'HKLM'; scope = 'registry-hklm'; subKey = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunDisabled'; approved = $hklmApprovedRun; approvedSub = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'; view = '64'; legacy = $true; admin = $true },
  @{ hive = [Microsoft.Win32.RegistryHive]::LocalMachine; hiveName = 'HKLM'; scope = 'registry-hklm'; subKey = 'SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run'; approved = $hklmApprovedRun32; approvedSub = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32'; view = '32'; legacy = $false; admin = $true },
  @{ hive = [Microsoft.Win32.RegistryHive]::LocalMachine; hiveName = 'HKLM'; scope = 'registry-hklm'; subKey = 'SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\RunDisabled'; approved = $hklmApprovedRun32; approvedSub = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32'; view = '32'; legacy = $true; admin = $true }
)

foreach ($src in $regSources) {
  try {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($src.hive, [Microsoft.Win32.RegistryView]::Registry64)
    $key = $base.OpenSubKey($src.subKey)
    if ($null -ne $key) {
      foreach ($name in $key.GetValueNames()) {
        if (-not $name) { continue }
        $kind = $key.GetValueKind($name)
        $valType = if ($kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) { 'REG_EXPAND_SZ' } else { 'REG_SZ' }
        $rawVal = [string]$key.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $approvedB64 = $src.approved[$name.ToLowerInvariant()]
        $exePath = Extract-ExePath $rawVal
        $items.Add([PSCustomObject]@{
          scope = $src.scope
          label = $name
          file = "$($src.hiveName)\\$($src.subKey)"
          domain = "$($src.hiveName):$($src.view)"
          rawCommand = $rawVal
          program = $exePath
          programState = Test-ProgramExists $exePath
          requiresAdmin = $src.admin
          scheduled = $false
          loaded = $true
          running = $false
          pid = $null
          hive = $src.hiveName
          runSubKey = $src.subKey
          approvedSubKey = $src.approvedSub
          valueName = $name
          valueType = $valType
          registryView = $src.view
          legacyRunDisabled = $src.legacy
          approvedBase64 = $approvedB64
          shortcutPath = $null
          taskPath = $null
          taskName = $null
          serviceName = $null
          serviceStartType = $null
          delayedAutoStart = $false
        })
      }
      $key.Close()
    }
    $base.Close()
  } catch {
    $warnings.Add("Registry scan failed ($($src.hiveName)\\$($src.subKey)): $($_.Exception.Message)")
  }
}

# 2. User and Common StartupFolder shortcuts
$wsh = $null
try { $wsh = New-Object -ComObject WScript.Shell } catch {}
$folders = @(
  @{ dir = [Environment]::GetFolderPath('Startup'); hiveName = 'HKCU'; approved = $hkcuApprovedFolder; approvedSub = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder'; admin = $false },
  @{ dir = [Environment]::GetFolderPath('CommonStartup'); hiveName = 'HKLM'; approved = $hklmApprovedFolder; approvedSub = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder'; admin = $true }
)
foreach ($f in $folders) {
  if (-not $f.dir -or -not (Test-Path -LiteralPath $f.dir -PathType Container)) { continue }
  try {
    foreach ($entry in (Get-ChildItem -LiteralPath $f.dir -File)) {
      if ($entry.Name -ieq 'desktop.ini') { continue }
      $target = $entry.FullName
      $argsText = ''
      if ($entry.Extension -ieq '.lnk' -and $null -ne $wsh) {
        try {
          $sc = $wsh.CreateShortcut($entry.FullName)
          if ($sc.TargetPath) { $target = $sc.TargetPath }
          if ($sc.Arguments) { $argsText = $sc.Arguments }
        } catch {}
      }
      $approvedB64 = $f.approved[$entry.Name.ToLowerInvariant()]
      $items.Add([PSCustomObject]@{
        scope = 'startup-folder'
        label = [IO.Path]::GetFileNameWithoutExtension($entry.Name)
        file = $entry.FullName
        domain = "$($f.hiveName):StartupFolder"
        rawCommand = if ($argsText) { "$target $argsText" } else { $target }
        program = $target
        programState = Test-ProgramExists $target
        requiresAdmin = $f.admin
        scheduled = $false
        loaded = $true
        running = $false
        pid = $null
        hive = $f.hiveName
        runSubKey = $null
        approvedSubKey = $f.approvedSub
        valueName = $entry.Name
        valueType = $null
        registryView = '64'
        legacyRunDisabled = $false
        approvedBase64 = $approvedB64
        shortcutPath = $entry.FullName
        taskPath = $null
        taskName = $null
        serviceName = $null
        serviceStartType = $null
        delayedAutoStart = $false
      })
    }
  } catch {
    $warnings.Add("Startup folder scan failed ($($f.dir)): $($_.Exception.Message)")
  }
}

# 3. Scheduled tasks with boot/logon triggers (untruncated)
try {
  $tasks = Get-ScheduledTask
  foreach ($task in $tasks) {
    if ($task.TaskPath -like '\\Microsoft\\Windows\\*') { continue }
    $hasBootOrLogon = $false
    foreach ($trig in $task.Triggers) {
      $cimClass = $trig.CimClass.CimClassName
      if ($cimClass -eq 'MSFT_TaskBootTrigger' -or $cimClass -eq 'MSFT_TaskLogonTrigger') {
        $hasBootOrLogon = $true
        break
      }
    }
    if (-not $hasBootOrLogon) { continue }
    $actionExe = ''
    $actionArgs = ''
    if ($task.Actions -and $task.Actions.Count -gt 0) {
      $firstAct = $task.Actions[0]
      if ($firstAct.Execute) { $actionExe = [string]$firstAct.Execute }
      if ($firstAct.Arguments) { $actionArgs = [string]$firstAct.Arguments }
    }
    $stateStr = [string]$task.State
    $items.Add([PSCustomObject]@{
      scope = 'scheduled-task'
      label = $task.TaskName
      file = "$($task.TaskPath)$($task.TaskName)"
      domain = 'TaskScheduler'
      rawCommand = if ($actionArgs) { "$actionExe $actionArgs" } else { $actionExe }
      program = $actionExe
      programState = Test-ProgramExists $actionExe
      requiresAdmin = $true
      scheduled = $true
      loaded = ($stateStr -ne 'Disabled')
      running = ($stateStr -eq 'Running')
      pid = $null
      enabled = ($stateStr -ne 'Disabled')
      hive = $null
      runSubKey = $null
      approvedSubKey = $null
      valueName = $task.TaskName
      valueType = $null
      registryView = $null
      legacyRunDisabled = $false
      approvedBase64 = $null
      shortcutPath = $null
      taskPath = $task.TaskPath
      taskName = $task.TaskName
      serviceName = $null
      serviceStartType = $null
      delayedAutoStart = $false
    })
  }
} catch {
  $warnings.Add("Scheduled tasks scan warning: $($_.Exception.Message)")
}

# 4. Third-party Windows services (untruncated)
try {
  $services = Get-CimInstance Win32_Service
  foreach ($svc in $services) {
    $pathName = [string]$svc.PathName
    if (-not $pathName) { continue }
    $exePath = Extract-ExePath $pathName
    $expanded = [Environment]::ExpandEnvironmentVariables($exePath.Trim('"'))
    if ($expanded -like "$env:SystemRoot\\System32\\*" -or $expanded -like "$env:SystemRoot\\SysWOW64\\*") { continue }
    $startMode = [string]$svc.StartMode
    if ($startMode -ne 'Auto' -and $startMode -ne 'Disabled') { continue }
    $delayed = $false
    try {
      $svcReg = Get-ItemProperty -LiteralPath "Registry::HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\$($svc.Name)" -Name 'DelayedAutostart'
      if ($svcReg.DelayedAutostart -eq 1) { $delayed = $true }
    } catch {}
    $mappedStart = if ($startMode -eq 'Auto') { if ($delayed) { 'auto-delayed' } else { 'auto' } } elseif ($startMode -eq 'Disabled') { 'disabled' } else { 'demand' }
    $procId = if ($svc.ProcessId -and [int]$svc.ProcessId -gt 0) { [int]$svc.ProcessId } else { $null }
    $items.Add([PSCustomObject]@{
      scope = 'service'
      label = if ($svc.DisplayName) { "$($svc.DisplayName) ($($svc.Name))" } else { $svc.Name }
      file = "HKLM\\SYSTEM\\CurrentControlSet\\Services\\$($svc.Name)"
      domain = 'Win32Service'
      rawCommand = $pathName
      program = $exePath
      programState = Test-ProgramExists $exePath
      requiresAdmin = $true
      scheduled = $false
      loaded = ($startMode -ne 'Disabled')
      running = ($svc.State -eq 'Running')
      pid = $procId
      enabled = ($startMode -eq 'Auto')
      hive = 'HKLM'
      runSubKey = $null
      approvedSubKey = $null
      valueName = $svc.Name
      valueType = $null
      registryView = '64'
      legacyRunDisabled = $false
      approvedBase64 = $null
      shortcutPath = $null
      taskPath = $null
      taskName = $null
      serviceName = $svc.Name
      serviceStartType = $mappedStart
      delayedAutoStart = $delayed
    })
  }
} catch {
  $warnings.Add("Windows services scan warning: $($_.Exception.Message)")
}

[PSCustomObject]@{
  isAdmin = [bool]$isAdmin
  items = $items
  warnings = $warnings
} | ConvertTo-Json -Depth 6 -Compress
`

function normalizeWinScope(value: unknown): WinStartupScope {
  switch (value) {
    case 'registry-hkcu':
    case 'registry-hklm':
    case 'startup-folder':
    case 'scheduled-task':
    case 'service':
      return value
    default:
      return 'registry-hkcu'
  }
}

function normalizeProgramState(value: unknown): StartupItem['programState'] {
  if (value === 'available' || value === 'missing') return value
  return 'unknown'
}

export function parseWinStartupScanOutput(rawJson: string): {
  result: StartupScan
  snapshots: WinStartupSnapshot[]
  isAdmin: boolean
} {
  const trimmed = rawJson.trim()
  if (!trimmed) throw new Error('Windows startup scanner returned empty output')
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    throw new Error(`Failed to parse Windows startup scan JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Windows startup scan output is not an object')
  }
  const obj = parsed as Record<string, unknown>
  const isAdmin = obj.isAdmin === true
  const rawItems = Array.isArray(obj.items) ? obj.items : obj.items ? [obj.items] : []
  const rawWarnings = Array.isArray(obj.warnings) ? obj.warnings : obj.warnings ? [obj.warnings] : []
  const warnings = rawWarnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)

  const snapshots: WinStartupSnapshot[] = []
  const seenIds = new Set<string>()

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const scope = normalizeWinScope(rec.scope)
    const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : ''
    const file = typeof rec.file === 'string' ? rec.file : ''
    const domain = typeof rec.domain === 'string' ? rec.domain : 'Windows'
    const rawCommand = typeof rec.rawCommand === 'string' ? rec.rawCommand : ''
    const extracted = extractExecutableFromCommand(rawCommand)
    const program = (typeof rec.program === 'string' && rec.program.trim() ? rec.program.trim() : extracted.program) || rawCommand
    const valueName = typeof rec.valueName === 'string' ? rec.valueName : label
    const legacyRunDisabled = rec.legacyRunDisabled === true
    const approvedBase64 = typeof rec.approvedBase64 === 'string' && rec.approvedBase64 ? rec.approvedBase64 : null

    // 判定启用状态：Run / StartupFolder 优先依据 StartupApproved 12 字节二进制标记（偶数启用、奇数禁用）
    let enabled: boolean
    if (scope === 'registry-hkcu' || scope === 'registry-hklm' || scope === 'startup-folder') {
      if (legacyRunDisabled) {
        enabled = false
      } else if (approvedBase64) {
        try {
          enabled = parseStartupApprovedBinary(Buffer.from(approvedBase64, 'base64')).enabled
        } catch (error) {
          warnings.push(`${label}: invalid StartupApproved binary (${error instanceof Error ? error.message : String(error)})`)
          enabled = true
        }
      } else {
        enabled = true
      }
    } else {
      enabled = rec.enabled === true
    }

    const hive = rec.hive === 'HKCU' || rec.hive === 'HKLM' ? rec.hive : null
    const registryView = rec.registryView === '32' ? '32' : rec.registryView === '64' ? '64' : null
    const valueType = rec.valueType === 'REG_EXPAND_SZ' ? 'REG_EXPAND_SZ' : rec.valueType === 'REG_SZ' ? 'REG_SZ' : null
    const serviceStartType =
      rec.serviceStartType === 'auto' ||
      rec.serviceStartType === 'auto-delayed' ||
      rec.serviceStartType === 'demand' ||
      rec.serviceStartType === 'disabled'
        ? rec.serviceStartType
        : null

    const idSeed = `${scope}\0${domain}\0${file}\0${valueName}\0${legacyRunDisabled ? 'legacy' : 'active'}`
    const id = sha256Hex(idSeed)
    if (seenIds.has(id)) continue
    seenIds.add(id)

    const pid = typeof rec.pid === 'number' && Number.isSafeInteger(rec.pid) && rec.pid > 0 ? rec.pid : null
    const item: StartupItem = {
      id,
      label: label || valueName || id.slice(0, 12),
      file,
      domain,
      scope,
      program,
      args: extracted.args,
      scheduled: rec.scheduled === true || scope === 'scheduled-task',
      enabled,
      loaded: rec.loaded === true,
      running: rec.running === true,
      pid,
      programState: normalizeProgramState(rec.programState),
      requiresAdmin: rec.requiresAdmin === true,
      blockedReason: null,
      ...(registryView ? { registryView } : {}),
      ...(valueType ? { registryValueType: valueType } : {}),
      ...(serviceStartType ? { serviceStartType } : {}),
      ...(legacyRunDisabled ? { legacyRunDisabled: true } : {})
    }

    const meta: WinStartupMetadata = {
      hive,
      runSubKey: typeof rec.runSubKey === 'string' ? rec.runSubKey : null,
      approvedSubKey: typeof rec.approvedSubKey === 'string' ? rec.approvedSubKey : null,
      valueName,
      rawValueData: rawCommand,
      valueType,
      registryView,
      legacyRunDisabled,
      approvedBase64,
      shortcutPath: typeof rec.shortcutPath === 'string' ? rec.shortcutPath : null,
      taskPath: typeof rec.taskPath === 'string' ? rec.taskPath : null,
      taskName: typeof rec.taskName === 'string' ? rec.taskName : null,
      serviceName: typeof rec.serviceName === 'string' ? rec.serviceName : null,
      serviceStartType,
      delayedAutoStart: rec.delayedAutoStart === true
    }

    const revision = sha256Hex(JSON.stringify({ file, valueName, rawCommand, enabled, approvedBase64, serviceStartType }))
    snapshots.push({ item, meta, revision, isAdmin })
  }

  return {
    result: { success: true, items: snapshots.map((s) => s.item), warnings },
    snapshots,
    isAdmin
  }
}

export class WinStartupReader {
  readonly #runPowerShell: WinPowerShellRunner

  constructor(options: { runPowerShell?: WinPowerShellRunner } = {}) {
    this.#runPowerShell = options.runPowerShell ?? runWinPowerShell
  }

  async scan(signal: AbortSignal): Promise<{ result: StartupScan; snapshots: WinStartupSnapshot[]; isAdmin: boolean }> {
    const raw = await this.#runPowerShell(SCAN_WIN_STARTUP_PS, signal, 20_000)
    return parseWinStartupScanOutput(raw)
  }
}
