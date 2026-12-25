import path from 'node:path'
import { errorCodes, ZToolsError } from '../../../contracts/errors.js'
import { buildStartupApprovedBinary, parseStartupApprovedBinary } from '../../services/win-startup-reader.js'
import { runWinPowerShellStdin } from './win-powershell.js'

export const WINDOWS_RUN_SUBKEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run'
export const WINDOWS_STARTUP_APPROVED_RUN_SUBKEY =
  'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'

export const DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME = 'electron.app.ZTools'
export const LEGACY_WINDOWS_AUTOSTART_VALUE_NAMES = ['ZTools'] as const
export const DEFAULT_WINDOWS_AUTOSTART_ARGS = ['--autostart', '--source=autostart'] as const

const PS_REGISTRY_TIMEOUT_MS = 8000
const PS_REGISTRY_MAX_BUFFER_BYTES = 2 * 1024 * 1024

export type RegistryHive = 'HKCU' | 'HKLM'
export type WindowsLoginItemStatus = 'enabled' | 'disabled-by-system' | 'not-registered'

export interface WindowsLoginItemState {
  readonly openAtLogin: boolean
  readonly status: WindowsLoginItemStatus
  readonly hasUserEntry: boolean
  readonly hasMachineEntry: boolean
}

export interface RegistryValueEntry {
  readonly name: string
  readonly type: string
  readonly data: string
}

export interface WindowsRegistrySnapshot {
  readonly hkcuRun: ReadonlyMap<string, RegistryValueEntry>
  readonly hkcuApproved: ReadonlyMap<string, RegistryValueEntry>
  readonly hklmRun: ReadonlyMap<string, RegistryValueEntry>
  readonly hklmApproved: ReadonlyMap<string, RegistryValueEntry>
}

export interface WindowsRegistryBackend {
  readSnapshot(): Promise<WindowsRegistrySnapshot>
  writeString(hive: RegistryHive, subKey: string, name: string, value: string): Promise<void>
  writeBinary(hive: RegistryHive, subKey: string, name: string, bytes: Uint8Array): Promise<void>
  deleteValue(hive: RegistryHive, subKey: string, name: string): Promise<void>
}

export interface WindowsLoginItemAdapter {
  get(): Promise<WindowsLoginItemState>
  setEnabled(enabled: boolean): Promise<WindowsLoginItemState>
}

export interface WindowsLoginItemAdapterOptions {
  readonly executablePath: string
  readonly arguments?: readonly string[]
  readonly valueName?: string
  readonly legacyValueNames?: readonly string[]
  readonly platform?: NodeJS.Platform
  readonly isPackaged?: boolean
  readonly registry?: WindowsRegistryBackend
}

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function assertValidCommandPart(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new ZToolsError(errorCodes.invalidRequest, `${label} contains invalid characters or is empty`)
  }
  return trimmed
}

function quoteWindowsArg(value: string, forceQuotes: boolean): string {
  const clean = stripSurroundingQuotes(value)
  if (!forceQuotes && !/[\s"]/.test(clean)) return clean
  // Windows CreateProcess/CommandLineToArgvW 转义规则：引号前的连续反斜杠需倍增
  const escaped = clean
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')
  return `"${escaped}"`
}

/** 构造写入 Windows Run 注册表值的标准命令行字符串（可执行路径始终使用双引号包裹）。 */
export function formatWindowsAutostartCommand(
  executablePath: string,
  args: readonly string[] = DEFAULT_WINDOWS_AUTOSTART_ARGS
): string {
  const normalizedExe = assertValidCommandPart(stripSurroundingQuotes(executablePath), 'Executable path')
  const parts = [quoteWindowsArg(normalizedExe, true)]
  for (const rawArg of args) {
    const arg = assertValidCommandPart(rawArg, 'Autostart argument')
    parts.push(quoteWindowsArg(arg, false))
  }
  return parts.join(' ')
}

/** 从 Windows Run 注册表命令行中提取目标可执行文件路径，兼容带引号、无引号含空格及任意 Unicode 路径。 */
export function extractWindowsCommandExecutable(commandLine: string): string {
  const trimmed = commandLine.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"')) {
    const closingQuote = trimmed.indexOf('"', 1)
    if (closingQuote > 1) return trimmed.slice(1, closingQuote).trim()
    return trimmed.slice(1).trim()
  }
  const exeMatch = /^(.*?\.exe)(?=\s|$)/i.exec(trimmed)
  if (exeMatch?.[1]) return exeMatch[1].trim()
  const firstWhitespace = trimmed.search(/\s/)
  return firstWhitespace === -1 ? trimmed : trimmed.slice(0, firstWhitespace)
}

/** 归一化比较两个 Windows 文件路径是否指向同一可执行文件（忽略大小写、引号与斜杠差异）。 */
export function sameWindowsPath(left: string, right: string): boolean {
  const cleanLeft = stripSurroundingQuotes(left)
  const cleanRight = stripSurroundingQuotes(right)
  if (!cleanLeft || !cleanRight) return false
  return path.win32.normalize(cleanLeft).toLowerCase() === path.win32.normalize(cleanRight).toLowerCase()
}

/**
 * 解析 StartupApproved\Run 中对应值名的审批状态：
 * - 无对应值时 Windows 默认视为已启用（true）；
 * - 存在 REG_BINARY 值时按 12 字节规范判定（首字节偶数启用、奇数禁用）；
 * - 格式异常或损坏时保守返回 false，避免假启用。
 */
export function isWindowsStartupApproved(
  approvedEntries: ReadonlyMap<string, RegistryValueEntry>,
  valueName: string
): boolean {
  const matched = findEntryCaseInsensitive(approvedEntries, valueName)
  if (!matched) return true
  if (matched.type !== 'REG_BINARY') return false
  const hex = matched.data.replace(/\s+/g, '')
  if (hex.length < 24 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return false
  try {
    return parseStartupApprovedBinary(Buffer.from(hex, 'hex')).enabled
  } catch {
    return false
  }
}

function findEntryCaseInsensitive(
  entries: ReadonlyMap<string, RegistryValueEntry>,
  valueName: string
): RegistryValueEntry | undefined {
  const target = valueName.toLowerCase()
  for (const [key, entry] of entries) {
    if (key.toLowerCase() === target) return entry
  }
  return undefined
}

function isLegacyZToolsEntry(entry: RegistryValueEntry, executablePath: string): boolean {
  const targetExe = extractWindowsCommandExecutable(entry.data)
  if (!targetExe) return false
  if (sameWindowsPath(targetExe, executablePath)) return true
  return path.win32.basename(targetExe).toLowerCase() === 'ztools.exe'
}

interface RawPowerShellEntry {
  name?: unknown
  type?: unknown
  data?: unknown
}

interface RawPowerShellResponse {
  ok?: unknown
  errorCode?: unknown
  message?: unknown
  hkcuRun?: unknown
  hkcuApproved?: unknown
  hklmRun?: unknown
  hklmApproved?: unknown
}

function toEntryMap(raw: unknown): Map<string, RegistryValueEntry> {
  const map = new Map<string, RegistryValueEntry>()
  if (!Array.isArray(raw)) return map
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as RawPowerShellEntry
    if (typeof rec.name !== 'string' || !rec.name || typeof rec.type !== 'string') continue
    const data = typeof rec.data === 'string' ? rec.data : ''
    map.set(rec.name, { name: rec.name, type: rec.type, data })
  }
  return map
}

function parsePowerShellJson(stdout: string): RawPowerShellResponse {
  const trimmed = stdout.trim()
  if (!trimmed) {
    throw new ZToolsError(errorCodes.storageError, 'Windows registry operation returned empty output')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new ZToolsError(errorCodes.storageError, 'Windows registry operation returned invalid JSON output')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ZToolsError(errorCodes.storageError, 'Windows registry operation returned malformed response')
  }
  const response = parsed as RawPowerShellResponse
  if (response.ok !== true) {
    const code = response.errorCode === 'ACCESS_DENIED'
      ? errorCodes.permissionDenied
      : errorCodes.storageError
    const detail = typeof response.message === 'string' && response.message.trim()
      ? response.message.trim()
      : 'Windows registry operation failed'
    throw new ZToolsError(code, detail)
  }
  return response
}

async function runRegistryPowerShellPayload(
  payload: Record<string, unknown>,
  scriptBody: string
): Promise<RawPowerShellResponse> {
  // 所有参数统一以 UTF-8 JSON Base64 传入，彻底避免中文路径乱码与 PowerShell 特殊字符注入
  const payloadBase64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$payloadJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payloadBase64}'))`,
    '$payload = ConvertFrom-Json -InputObject $payloadJson',
    'function Open-ZToolsHive([string]$hiveName) {',
    "  if ($hiveName -eq 'HKCU') { return [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Default) }",
    "  if ($hiveName -eq 'HKLM') { return [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Default) }",
    "  throw ('Unsupported hive: ' + $hiveName)",
    '}',
    'try {',
    scriptBody,
    '} catch [System.UnauthorizedAccessException], [System.Security.SecurityException] {',
    "  @{ ok = $false; errorCode = 'ACCESS_DENIED'; message = $_.Exception.Message } | ConvertTo-Json -Compress",
    '} catch {',
    "  @{ ok = $false; errorCode = 'STORAGE_ERROR'; message = $_.Exception.Message } | ConvertTo-Json -Compress",
    '}'
  ].join('\n')

  const stdout = await runWinPowerShellStdin(
    script,
    AbortSignal.timeout(PS_REGISTRY_TIMEOUT_MS),
    {
      timeoutMs: PS_REGISTRY_TIMEOUT_MS,
      maxBufferBytes: PS_REGISTRY_MAX_BUFFER_BYTES
    }
  )
  return parsePowerShellJson(stdout)
}

/**
 * 基于 .NET `[Microsoft.Win32.RegistryKey]` 与 UTF-8 JSON 协议的 Windows 注册表后端：
 * 原生支持全 Unicode 路径（含中文用户名/安装目录），直接捕获 .NET 权限异常而不依赖系统语言文案。
 */
export function createPowerShellRegistryBackend(): WindowsRegistryBackend {
  return {
    async readSnapshot(): Promise<WindowsRegistrySnapshot> {
      const response = await runRegistryPowerShellPayload(
        {
          runSubKey: WINDOWS_RUN_SUBKEY,
          approvedSubKey: WINDOWS_STARTUP_APPROVED_RUN_SUBKEY
        },
        [
          '  function Read-ZToolsKey([string]$hiveName, [string]$subKey) {',
          '    $items = New-Object System.Collections.ArrayList',
          '    $base = Open-ZToolsHive $hiveName',
          '    $key = $null',
          '    try {',
          '      $key = $base.OpenSubKey($subKey, $false)',
          '      if ($null -eq $key) { return ,@() }',
          '      foreach ($valName in $key.GetValueNames()) {',
          '        if ([string]::IsNullOrEmpty($valName)) { continue }',
          '        $kind = $key.GetValueKind($valName)',
          '        $rawVal = $key.GetValue($valName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)',
          '        if ($kind -eq [Microsoft.Win32.RegistryValueKind]::Binary -and $rawVal -is [byte[]]) {',
          "          $hex = ([System.BitConverter]::ToString($rawVal) -replace '-', '')",
          "          [void]$items.Add(@{ name = [string]$valName; type = 'REG_BINARY'; data = $hex })",
          '        } elseif ($kind -eq [Microsoft.Win32.RegistryValueKind]::String -or $kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {',
          "          $typeName = if ($kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) { 'REG_EXPAND_SZ' } else { 'REG_SZ' }",
          '          [void]$items.Add(@{ name = [string]$valName; type = $typeName; data = [string]$rawVal })',
          '        } else {',
          '          [void]$items.Add(@{ name = [string]$valName; type = [string]$kind; data = [string]$rawVal })',
          '        }',
          '      }',
          '      return ,$items.ToArray()',
          '    } finally {',
          '      if ($null -ne $key) { $key.Dispose() }',
          '      if ($null -ne $base) { $base.Dispose() }',
          '    }',
          '  }',
          '  @{',
          '    ok = $true',
          "    hkcuRun = Read-ZToolsKey 'HKCU' $payload.runSubKey",
          "    hkcuApproved = Read-ZToolsKey 'HKCU' $payload.approvedSubKey",
          "    hklmRun = Read-ZToolsKey 'HKLM' $payload.runSubKey",
          "    hklmApproved = Read-ZToolsKey 'HKLM' $payload.approvedSubKey",
          '  } | ConvertTo-Json -Depth 5 -Compress'
        ].join('\n')
      )

      return {
        hkcuRun: toEntryMap(response.hkcuRun),
        hkcuApproved: toEntryMap(response.hkcuApproved),
        hklmRun: toEntryMap(response.hklmRun),
        hklmApproved: toEntryMap(response.hklmApproved)
      }
    },

    async writeString(hive, subKey, name, value): Promise<void> {
      await runRegistryPowerShellPayload(
        { hive, subKey, name, value },
        [
          '  $base = Open-ZToolsHive $payload.hive',
          '  $key = $null',
          '  try {',
          '    $key = $base.CreateSubKey($payload.subKey, $true)',
          '    if ($null -eq $key) { throw "Unable to open registry key for writing" }',
          '    $key.SetValue([string]$payload.name, [string]$payload.value, [Microsoft.Win32.RegistryValueKind]::String)',
          '    @{ ok = $true } | ConvertTo-Json -Compress',
          '  } finally {',
          '    if ($null -ne $key) { $key.Dispose() }',
          '    if ($null -ne $base) { $base.Dispose() }',
          '  }'
        ].join('\n')
      )
    },

    async writeBinary(hive, subKey, name, bytes): Promise<void> {
      await runRegistryPowerShellPayload(
        { hive, subKey, name, bytesBase64: Buffer.from(bytes).toString('base64') },
        [
          '  $base = Open-ZToolsHive $payload.hive',
          '  $key = $null',
          '  try {',
          '    $key = $base.CreateSubKey($payload.subKey, $true)',
          '    if ($null -eq $key) { throw "Unable to open registry key for writing" }',
          '    $raw = [System.Convert]::FromBase64String([string]$payload.bytesBase64)',
          '    $key.SetValue([string]$payload.name, $raw, [Microsoft.Win32.RegistryValueKind]::Binary)',
          '    @{ ok = $true } | ConvertTo-Json -Compress',
          '  } finally {',
          '    if ($null -ne $key) { $key.Dispose() }',
          '    if ($null -ne $base) { $base.Dispose() }',
          '  }'
        ].join('\n')
      )
    },

    async deleteValue(hive, subKey, name): Promise<void> {
      await runRegistryPowerShellPayload(
        { hive, subKey, name },
        [
          '  $base = Open-ZToolsHive $payload.hive',
          '  $key = $null',
          '  try {',
          '    $key = $base.OpenSubKey($payload.subKey, $true)',
          '    if ($null -ne $key) {',
          '      $key.DeleteValue([string]$payload.name, $false)',
          '    }',
          '    @{ ok = $true } | ConvertTo-Json -Compress',
          '  } finally {',
          '    if ($null -ne $key) { $key.Dispose() }',
          '    if ($null -ne $base) { $base.Dispose() }',
          '  }'
        ].join('\n')
      )
    }
  }
}

function evaluateSnapshotState(
  snapshot: WindowsRegistrySnapshot,
  executablePath: string
): WindowsLoginItemState {
  let hasUserEntry = false
  let userEnabled = false
  for (const entry of snapshot.hkcuRun.values()) {
    const targetExe = extractWindowsCommandExecutable(entry.data)
    if (!sameWindowsPath(targetExe, executablePath)) continue
    hasUserEntry = true
    if (isWindowsStartupApproved(snapshot.hkcuApproved, entry.name)) {
      userEnabled = true
    }
  }

  let hasMachineEntry = false
  let machineEnabled = false
  for (const entry of snapshot.hklmRun.values()) {
    const targetExe = extractWindowsCommandExecutable(entry.data)
    if (!sameWindowsPath(targetExe, executablePath)) continue
    hasMachineEntry = true
    if (isWindowsStartupApproved(snapshot.hklmApproved, entry.name)) {
      machineEnabled = true
    }
  }

  const openAtLogin = userEnabled || machineEnabled
  const status: WindowsLoginItemStatus = openAtLogin
    ? 'enabled'
    : (hasUserEntry || hasMachineEntry ? 'disabled-by-system' : 'not-registered')

  return Object.freeze({
    openAtLogin,
    status,
    hasUserEntry,
    hasMachineEntry
  })
}

function collectNamesToDeleteOnDisable(
  snapshot: WindowsRegistrySnapshot,
  executablePath: string,
  primaryValueName: string,
  legacyLowerSet: ReadonlySet<string>
): string[] {
  const primaryLower = primaryValueName.toLowerCase()
  const names = new Map<string, string>()
  names.set(primaryLower, primaryValueName)

  for (const entry of snapshot.hkcuRun.values()) {
    const lower = entry.name.toLowerCase()
    const targetExe = extractWindowsCommandExecutable(entry.data)
    if (
      lower === primaryLower ||
      sameWindowsPath(targetExe, executablePath) ||
      (legacyLowerSet.has(lower) && isLegacyZToolsEntry(entry, executablePath))
    ) {
      names.set(lower, entry.name)
    }
  }
  for (const entry of snapshot.hkcuApproved.values()) {
    const lower = entry.name.toLowerCase()
    if (lower === primaryLower) {
      names.set(lower, entry.name)
    } else if (legacyLowerSet.has(lower) && !findEntryCaseInsensitive(snapshot.hkcuRun, entry.name)) {
      names.set(lower, entry.name)
    }
  }
  return [...names.values()]
}

async function applyEnableAutostart(
  registry: WindowsRegistryBackend,
  before: WindowsRegistrySnapshot,
  executablePath: string,
  valueName: string,
  expectedCommand: string,
  legacyLowerSet: ReadonlySet<string>
): Promise<WindowsLoginItemState> {
  const primaryLower = valueName.toLowerCase()

  // 1. 写入主自启动项
  await registry.writeString('HKCU', WINDOWS_RUN_SUBKEY, valueName, expectedCommand)

  // 2. 清除旧的 StartupApproved 禁用标记；若删除后仍为禁用态，则显式写入 0x02 启用标记
  await registry.deleteValue('HKCU', WINDOWS_STARTUP_APPROVED_RUN_SUBKEY, valueName)
  const postDeleteSnapshot = await registry.readSnapshot()
  if (!isWindowsStartupApproved(postDeleteSnapshot.hkcuApproved, valueName)) {
    await registry.writeBinary(
      'HKCU',
      WINDOWS_STARTUP_APPROVED_RUN_SUBKEY,
      valueName,
      buildStartupApprovedBinary(true)
    )
  }

  // 3. 清理同可执行文件或旧值名的重复条目，避免任务管理器出现双项或旧禁用项干扰
  for (const entry of before.hkcuRun.values()) {
    const lower = entry.name.toLowerCase()
    if (lower === primaryLower) continue
    const targetExe = extractWindowsCommandExecutable(entry.data)
    const matchesCurrentExe = sameWindowsPath(targetExe, executablePath)
    const matchesLegacy = legacyLowerSet.has(lower) && isLegacyZToolsEntry(entry, executablePath)
    if (matchesCurrentExe || matchesLegacy) {
      await registry.deleteValue('HKCU', WINDOWS_RUN_SUBKEY, entry.name)
      await registry.deleteValue('HKCU', WINDOWS_STARTUP_APPROVED_RUN_SUBKEY, entry.name)
    }
  }

  // 4. 写后强制回读校验，杜绝安全软件静默拦截造成的假成功
  const after = await registry.readSnapshot()
  const state = evaluateSnapshotState(after, executablePath)
  const writtenEntry = findEntryCaseInsensitive(after.hkcuRun, valueName)
  if (
    !state.openAtLogin ||
    state.status !== 'enabled' ||
    !writtenEntry ||
    writtenEntry.data.trim() !== expectedCommand
  ) {
    throw new ZToolsError(
      errorCodes.permissionDenied,
      'Windows did not confirm launch-at-login is enabled; security software or registry permissions may have blocked the change'
    )
  }
  return state
}

async function applyDisableAutostart(
  registry: WindowsRegistryBackend,
  before: WindowsRegistrySnapshot,
  executablePath: string,
  valueName: string,
  legacyLowerSet: ReadonlySet<string>
): Promise<WindowsLoginItemState> {
  const namesToDelete = collectNamesToDeleteOnDisable(
    before,
    executablePath,
    valueName,
    legacyLowerSet
  )
  for (const name of namesToDelete) {
    await registry.deleteValue('HKCU', WINDOWS_STARTUP_APPROVED_RUN_SUBKEY, name)
    await registry.deleteValue('HKCU', WINDOWS_RUN_SUBKEY, name)
  }

  // 写后强制回读校验：确认系统真实状态已关闭
  const after = await registry.readSnapshot()
  const state = evaluateSnapshotState(after, executablePath)
  const remainingPrimary = findEntryCaseInsensitive(after.hkcuRun, valueName)
  if (state.hasMachineEntry && state.openAtLogin) {
    throw new ZToolsError(
      errorCodes.permissionDenied,
      'A machine-wide (HKLM) autostart entry still enables launch at login; administrator privileges are required to remove it'
    )
  }
  if (state.openAtLogin || state.hasUserEntry || remainingPrimary) {
    throw new ZToolsError(
      errorCodes.permissionDenied,
      'Windows did not confirm launch-at-login was disabled; security software or registry permissions may have blocked the change'
    )
  }
  return state
}

/**
 * Windows 注册表登录项适配器：
 * 通过 .NET RegistryKey + UTF-8 JSON 协议读写并校验 HKCU Run 与 StartupApproved\Run，同时只读感知 HKLM 机器级启动项，
 * 彻底规避 Electron v43.4.1 的含空格路径截断、StartupApproved 误判、写删吞错以及 reg.exe 中文代码页乱码缺陷。
 */
export function createWindowsLoginItemAdapter(
  options: WindowsLoginItemAdapterOptions
): WindowsLoginItemAdapter {
  const platform = options.platform ?? process.platform
  const isPackaged = options.isPackaged ?? true
  const valueName = assertValidCommandPart(
    options.valueName ?? DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME,
    'Autostart registry value name'
  )
  const legacyLowerSet = new Set(
    (options.legacyValueNames ?? LEGACY_WINDOWS_AUTOSTART_VALUE_NAMES).map((item) => item.toLowerCase())
  )
  const args = options.arguments ?? DEFAULT_WINDOWS_AUTOSTART_ARGS
  const registry = options.registry ?? createPowerShellRegistryBackend()
  const expectedCommand = formatWindowsAutostartCommand(options.executablePath, args)
  let writeTail: Promise<void> = Promise.resolve()

  const requireSupported = (mode: 'read' | 'write'): void => {
    if (platform !== 'win32') {
      throw new ZToolsError(errorCodes.notSupported, 'Windows autostart is not supported on this platform')
    }
    if (!isPackaged) {
      throw new ZToolsError(
        errorCodes.notSupported,
        mode === 'write'
          ? 'Windows autostart is not modified in development mode'
          : 'Windows autostart is not available in development mode'
      )
    }
  }

  const enqueueWrite = <T>(operation: () => Promise<T>): Promise<T> => {
    const task = writeTail.then(operation)
    writeTail = task.then(() => undefined, () => undefined)
    return task
  }

  return {
    async get(): Promise<WindowsLoginItemState> {
      requireSupported('read')
      const snapshot = await registry.readSnapshot()
      return evaluateSnapshotState(snapshot, options.executablePath)
    },

    async setEnabled(enabled: boolean): Promise<WindowsLoginItemState> {
      if (typeof enabled !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Autostart enabled state must be a boolean')
      }
      requireSupported('write')
      return enqueueWrite(async () => {
        const before = await registry.readSnapshot()
        if (enabled) {
          return applyEnableAutostart(
            registry,
            before,
            options.executablePath,
            valueName,
            expectedCommand,
            legacyLowerSet
          )
        }
        return applyDisableAutostart(
          registry,
          before,
          options.executablePath,
          valueName,
          legacyLowerSet
        )
      })
    }
  }
}
