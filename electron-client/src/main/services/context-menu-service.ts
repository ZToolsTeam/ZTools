import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { runWinPowerShellStdin } from '../platform/windows/win-powershell.js'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import {
  validateContextMenuRequest,
  type ContextMenuEntry,
  type ContextMenuHive,
  type ContextMenuRegistryView,
  type ContextMenuRequest,
  type ContextMenuScanResult,
  type ContextMenuScope,
  type ContextMenuSourceKind
} from '../../contracts/context-menu.js'
import {
  isValidClsidBraced,
  PRIVILEGED_WRITE_ERROR_CODES,
  type PrivilegedWriteService
} from './privileged-write-service.js'

export type PowerShellRunner = (script: string, signal: AbortSignal, timeoutMs?: number) => Promise<string>
export type RegCommandRunner = (args: string[], signal: AbortSignal, timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>

export interface ContextMenuServiceOptions {
  privilegedWrite?: PrivilegedWriteService | null
  restartExplorer?: () => Promise<void>
  runPowerShell?: PowerShellRunner
  runReg?: RegCommandRunner
  platform?: NodeJS.Platform
}

const WIN11_CLASSIC_REG_KEY = 'HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}\\InprocServer32'
const WIN11_CLASSIC_CLSID_KEY = 'HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}'
const SHELL_EXT_BLOCKED_64 = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked'
const SHELL_EXT_BLOCKED_32 = 'SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked'

const ownerKey = (caller: CallerIdentity) =>
  JSON.stringify([caller.webContentsId, caller.pluginId, caller.pluginInstanceId, caller.attributedPlugin?.sessionId])

function hashId(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 32)
}

async function defaultRunPowerShell(script: string, signal: AbortSignal, timeoutMs = 25_000): Promise<string> {
  return runWinPowerShellStdin(script, signal, {
    timeoutMs,
    maxBufferBytes: 8 * 1024 * 1024
  })
}

async function defaultRunReg(
  args: string[],
  signal: AbortSignal,
  timeoutMs = 10_000
): Promise<{ code: number; stdout: string; stderr: string }> {
  signal.throwIfAborted()
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const regExe = path.join(systemRoot, 'System32', 'reg.exe')
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    // 由 execFile 回调在进程退出并收齐输出后统一收口，避免与 child.once('close') 发生竞态
    execFile(
      regExe,
      args,
      { encoding: 'utf8', timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (signal.aborted) {
          reject(signal.reason ?? new Error('Registry command aborted'))
          return
        }
        const stdoutText = stdout ?? ''
        const stderrText = stderr ?? ''
        if (error) {
          const numericCode = typeof error.code === 'number' ? error.code : 1
          resolve({ code: numericCode, stdout: stdoutText, stderr: stderrText })
          return
        }
        resolve({ code: 0, stdout: stdoutText, stderr: stderrText })
      }
    )
  })
}

/**
 * 一次性只读枚举三类右键菜单来源：
 * 1) 64/WOW6432Node 双视图静态 shell 动词；
 * 2) 64/WOW6432Node 双视图 shellex\ContextMenuHandlers + CLSID InprocServer32 真实 DLL/厂商信息；
 * 3) Win11 打包应用（AppX/MSIX）FileExplorerContextMenus 扩展 CLSID；
 * 同时返回当前管理员状态与 Win11 经典菜单模式状态。
 */
const SCAN_CONTEXT_MENU_PS = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$win11Classic = Test-Path -LiteralPath 'Registry::HKEY_CURRENT_USER\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}\\InprocServer32'

$blocked64 = @{}
$blocked32 = @{}
function Read-BlockedSet([Microsoft.Win32.RegistryHive]$hive, [Microsoft.Win32.RegistryView]$view, [string]$subKey, [hashtable]$dest) {
  try {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
    $key = $base.OpenSubKey($subKey)
    if ($null -ne $key) {
      foreach ($name in $key.GetValueNames()) {
        if ($name -match '^\\{[0-9A-Fa-f-]{36}\\}$') { $dest[$name.ToLowerInvariant()] = $true }
      }
      $key.Close()
    }
    $base.Close()
  } catch {}
}
Read-BlockedSet ([Microsoft.Win32.RegistryHive]::LocalMachine) ([Microsoft.Win32.RegistryView]::Registry64) 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked' $blocked64
Read-BlockedSet ([Microsoft.Win32.RegistryHive]::CurrentUser) ([Microsoft.Win32.RegistryView]::Registry64) 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked' $blocked64
Read-BlockedSet ([Microsoft.Win32.RegistryHive]::LocalMachine) ([Microsoft.Win32.RegistryView]::Registry32) 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked' $blocked32

$entries = New-Object System.Collections.Generic.List[object]
$warnings = New-Object System.Collections.Generic.List[string]
$seenKeys = New-Object System.Collections.Generic.HashSet[string]

function Resolve-ClsidInfo([string]$clsid, [Microsoft.Win32.RegistryView]$view) {
  $dllPath = $null; $desc = $null; $pub = $null
  foreach ($hive in @([Microsoft.Win32.RegistryHive]::ClassesRoot, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
    try {
      $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
      $sub = if ($hive -eq [Microsoft.Win32.RegistryHive]::ClassesRoot) { "CLSID\\$clsid\\InprocServer32" } else { "SOFTWARE\\Classes\\CLSID\\$clsid\\InprocServer32" }
      $k = $base.OpenSubKey($sub)
      if ($null -ne $k) {
        $rawPath = [string]$k.GetValue('')
        $k.Close(); $base.Close()
        if ($rawPath) {
          $expanded = [Environment]::ExpandEnvironmentVariables($rawPath.Trim('"'))
          $dllPath = $expanded
          if (Test-Path -LiteralPath $expanded -PathType Leaf) {
            try {
              $vi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($expanded)
              if ($vi.FileDescription) { $desc = $vi.FileDescription.Trim() }
              if ($vi.CompanyName) { $pub = $vi.CompanyName.Trim() }
            } catch {}
          }
          break
        }
      } else {
        $base.Close()
      }
    } catch {}
  }
  return @{ dllPath = $dllPath; description = $desc; publisher = $pub }
}

$scopes = @(
  @{ scope = 'file'; rel = '*\\shell'; shellex = '*\\shellex\\ContextMenuHandlers' },
  @{ scope = 'directory'; rel = 'Directory\\shell'; shellex = 'Directory\\shellex\\ContextMenuHandlers' },
  @{ scope = 'background'; rel = 'Directory\\Background\\shell'; shellex = 'Directory\\Background\\shellex\\ContextMenuHandlers' }
)

$roots = @(
  @{ hive = [Microsoft.Win32.RegistryHive]::CurrentUser; hiveName = 'HKCU'; prefix = 'HKEY_CURRENT_USER\\Software\\Classes'; baseSub = 'Software\\Classes'; view = [Microsoft.Win32.RegistryView]::Registry64; viewLabel = '64'; admin = $false },
  @{ hive = [Microsoft.Win32.RegistryHive]::LocalMachine; hiveName = 'HKLM'; prefix = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Classes'; baseSub = 'SOFTWARE\\Classes'; view = [Microsoft.Win32.RegistryView]::Registry64; viewLabel = '64'; admin = $true },
  @{ hive = [Microsoft.Win32.RegistryHive]::LocalMachine; hiveName = 'HKLM'; prefix = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Classes'; baseSub = 'SOFTWARE\\Classes'; view = [Microsoft.Win32.RegistryView]::Registry32; viewLabel = '32'; admin = $true }
)

foreach ($r in $roots) {
  try {
    $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey($r.hive, $r.view)
  } catch { continue }
  foreach ($s in $scopes) {
    # 1. Static shell verbs
    try {
      $shellKey = $baseKey.OpenSubKey("$($r.baseSub)\\$($s.rel)")
      if ($null -ne $shellKey) {
        foreach ($verb in $shellKey.GetSubKeyNames()) {
          $fullKey = "$($r.prefix)\\$($s.rel)\\$verb"
          $dedup = "shell|$($r.viewLabel)|$($fullKey.ToLowerInvariant())"
          if (-not $seenKeys.Add($dedup)) { continue }
          $sub = $shellKey.OpenSubKey($verb)
          if ($null -eq $sub) { continue }
          $title = [string]$sub.GetValue('MUIVerb')
          if (-not $title) { $title = [string]$sub.GetValue('') }
          if (-not $title) { $title = $verb }
          $legacyVal = $sub.GetValue('LegacyDisable', $null)
          $enabled = ($null -eq $legacyVal)
          $cmdStr = ''
          $cmdKey = $sub.OpenSubKey('command')
          if ($null -ne $cmdKey) {
            $cmdStr = [string]$cmdKey.GetValue('')
            $cmdKey.Close()
          }
          $sub.Close()
          $entries.Add([PSCustomObject]@{
            sourceKind = 'shell'
            title = $title.Trim()
            scope = $s.scope
            registryKey = $fullKey
            command = if ($cmdStr) { $cmdStr.Trim() } else { '' }
            clsid = $null
            dllPath = $null
            publisher = $null
            description = $null
            packageFamilyName = $null
            registryView = $r.viewLabel
            hive = $r.hiveName
            requiresAdmin = $r.admin
            enabled = $enabled
            canToggle = $true
          })
        }
        $shellKey.Close()
      }
    } catch {
      $warnings.Add("shell scan error ($($r.prefix)\\$($s.rel)): $($_.Exception.Message)")
    }

    # 2. Shell extensions (shellex\ContextMenuHandlers)
    try {
      $sxKey = $baseKey.OpenSubKey("$($r.baseSub)\\$($s.shellex)")
      if ($null -ne $sxKey) {
        foreach ($handler in $sxKey.GetSubKeyNames()) {
          $sub = $sxKey.OpenSubKey($handler)
          if ($null -eq $sub) { continue }
          $clsid = [string]$sub.GetValue('')
          if (-not $clsid -and $handler -match '^\\{[0-9A-Fa-f-]{36}\\}$') { $clsid = $handler }
          $sub.Close()
          if (-not ($clsid -match '^\\{[0-9A-Fa-f-]{36}\\}$')) { continue }
          $fullKey = "$($r.prefix)\\$($s.shellex)\\$handler"
          $dedup = "shellex|$($r.viewLabel)|$($s.scope)|$($clsid.ToLowerInvariant())"
          if (-not $seenKeys.Add($dedup)) { continue }
          $info = Resolve-ClsidInfo $clsid $r.view
          $isBlocked = if ($r.viewLabel -eq '32') { $blocked32.ContainsKey($clsid.ToLowerInvariant()) -or $blocked64.ContainsKey($clsid.ToLowerInvariant()) } else { $blocked64.ContainsKey($clsid.ToLowerInvariant()) }
          $displayTitle = if ($info.description) { $info.description } elseif ($handler -notmatch '^\\{') { $handler } else { $clsid }
          $entries.Add([PSCustomObject]@{
            sourceKind = 'shellex'
            title = $displayTitle
            scope = $s.scope
            registryKey = $fullKey
            command = if ($info.dllPath) { $info.dllPath } else { '' }
            clsid = $clsid
            dllPath = $info.dllPath
            publisher = $info.publisher
            description = $info.description
            packageFamilyName = $null
            registryView = $r.viewLabel
            hive = 'HKLM'
            requiresAdmin = $true
            enabled = (-not $isBlocked)
            canToggle = $true
          })
        }
        $sxKey.Close()
      }
    } catch {
      $warnings.Add("shellex scan error ($($r.prefix)\\$($s.shellex)): $($_.Exception.Message)")
    }
  }
  $baseKey.Close()
}

# 3. Win11 packaged app (AppX / MSIX) FileExplorerContextMenus extensions
try {
  $pkgs = Get-AppxPackage
  foreach ($pkg in $pkgs) {
    if (-not $pkg.InstallLocation) { continue }
    $manifestPath = Join-Path $pkg.InstallLocation 'AppxManifest.xml'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { continue }
    try {
      [xml]$xml = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8
      $nsNodes = $xml.SelectNodes("//*[local-name()='FileExplorerContextMenus']//*[local-name()='Verb']")
      if ($null -eq $nsNodes -or $nsNodes.Count -eq 0) { continue }
      $pubName = $xml.Package.Properties.PublisherDisplayName
      $pkgDisplay = $xml.Package.Properties.DisplayName
      if ($pkgDisplay -match '^ms-resource:') { $pkgDisplay = $pkg.Name }
      foreach ($verbNode in $nsNodes) {
        $rawClsid = $verbNode.GetAttribute('Clsid')
        if (-not $rawClsid) { continue }
        $normClsid = if ($rawClsid.StartsWith('{')) { $rawClsid } else { "{$rawClsid}" }
        if (-not ($normClsid -match '^\\{[0-9A-Fa-f-]{36}\\}$')) { continue }
        $dedup = "packaged|$($normClsid.ToLowerInvariant())"
        if (-not $seenKeys.Add($dedup)) { continue }
        $verbId = $verbNode.GetAttribute('Id')
        $isBlocked = $blocked64.ContainsKey($normClsid.ToLowerInvariant())
        $entries.Add([PSCustomObject]@{
          sourceKind = 'packaged'
          title = if ($verbId) { "$pkgDisplay ($verbId)" } else { $pkgDisplay }
          scope = 'file'
          registryKey = "AppxPackage\\$($pkg.PackageFamilyName)\\$normClsid"
          command = $pkg.InstallLocation
          clsid = $normClsid
          dllPath = $pkg.InstallLocation
          publisher = if ($pubName -and ($pubName -notmatch '^ms-resource:')) { $pubName } else { $pkg.Publisher }
          description = $pkg.Name
          packageFamilyName = $pkg.PackageFamilyName
          registryView = 'package'
          hive = 'HKLM'
          requiresAdmin = $true
          enabled = (-not $isBlocked)
          canToggle = $true
        })
      }
    } catch {}
  }
} catch {
  $warnings.Add("Appx context menu scan warning: $($_.Exception.Message)")
}

$result = [PSCustomObject]@{
  isAdmin = [bool]$isAdmin
  win11ClassicEnabled = [bool]$win11Classic
  entries = $entries
  warnings = $warnings
}
$result | ConvertTo-Json -Depth 6 -Compress
`

function normalizeSourceKind(value: unknown): ContextMenuSourceKind {
  if (value === 'shellex' || value === 'packaged') return value
  return 'shell'
}

function normalizeScope(value: unknown): ContextMenuScope | null {
  if (value === 'file' || value === 'directory' || value === 'background') return value
  return null
}

function normalizeView(value: unknown): ContextMenuRegistryView {
  if (value === '32' || value === 'package') return value
  return '64'
}

function normalizeHive(value: unknown): ContextMenuHive | null {
  if (value === 'HKCU' || value === 'HKLM' || value === 'HKCR') return value
  return null
}

function toNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function parseContextMenuScanOutput(rawJson: string): Omit<ContextMenuScanResult, 'success' | 'privilegedServiceReady'> {
  const trimmed = rawJson.trim()
  if (!trimmed) throw new Error('SCAN_FAILED: Context menu scanner returned empty output')
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    throw new Error(`SCAN_FAILED: Failed to parse context menu scan JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('SCAN_FAILED: Context menu scan output is not an object')
  }
  const obj = parsed as Record<string, unknown>
  const rawEntries = Array.isArray(obj.entries) ? obj.entries : obj.entries ? [obj.entries] : []
  const rawWarnings = Array.isArray(obj.warnings) ? obj.warnings : obj.warnings ? [obj.warnings] : []
  const warnings = rawWarnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)

  const entries: ContextMenuEntry[] = []
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, unknown>
    const sourceKind = normalizeSourceKind(rec.sourceKind)
    const registryKey = typeof rec.registryKey === 'string' ? rec.registryKey.trim() : ''
    const clsid = toNullableString(rec.clsid)
    const registryView = normalizeView(rec.registryView)
    const hive = normalizeHive(rec.hive)
    const idSeed = `${sourceKind}|${registryView}|${registryKey}|${clsid ?? ''}`
    const id = hashId(idSeed)
    const title = toNullableString(rec.title) ?? registryKey.split('\\').pop() ?? id
    const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : null
    const canToggle =
      enabled !== null &&
      (sourceKind === 'shell' ? Boolean(registryKey) : Boolean(clsid && isValidClsidBraced(clsid)))
    entries.push({
      id,
      title,
      sourceKind,
      scope: normalizeScope(rec.scope),
      registryKey,
      command: typeof rec.command === 'string' ? rec.command.trim() : '',
      clsid,
      dllPath: toNullableString(rec.dllPath),
      publisher: toNullableString(rec.publisher),
      description: toNullableString(rec.description),
      packageFamilyName: toNullableString(rec.packageFamilyName),
      registryView,
      hive,
      requiresAdmin: typeof rec.requiresAdmin === 'boolean' ? rec.requiresAdmin : hive !== 'HKCU',
      enabled,
      canToggle
    })
  }

  return {
    entries,
    win11ClassicEnabled: typeof obj.win11ClassicEnabled === 'boolean' ? obj.win11ClassicEnabled : null,
    warnings,
    isAdmin: obj.isAdmin === true
  }
}

/** 从完整注册表路径提取 HKLM 相对子键，用于送入 ZToolsService 受控提权原语 */
function extractLegacyDisableTarget(entry: ContextMenuEntry): { hive: 'HKLM' | 'HKCR'; subKey: string; view: '64' | '32' } {
  const key = entry.registryKey
  const hklmPrefix = 'HKEY_LOCAL_MACHINE\\'
  const hkcrPrefix = 'HKEY_CLASSES_ROOT\\'
  if (key.toUpperCase().startsWith(hklmPrefix)) {
    let subKey = key.slice(hklmPrefix.length)
    // 32 位视图下 reg.exe / RegOpenKeyExW(KEY_WOW64_32KEY) 使用不含 WOW6432Node 的逻辑路径
    if (entry.registryView === '32' && subKey.toLowerCase().startsWith('software\\wow6432node\\classes\\')) {
      subKey = 'SOFTWARE\\Classes\\' + subKey.slice('software\\wow6432node\\classes\\'.length)
    }
    return { hive: 'HKLM', subKey, view: entry.registryView === '32' ? '32' : '64' }
  }
  if (key.toUpperCase().startsWith(hkcrPrefix)) {
    return { hive: 'HKCR', subKey: key.slice(hkcrPrefix.length), view: entry.registryView === '32' ? '32' : '64' }
  }
  throw new Error(`Unsupported HKLM/HKCR registry path for legacy disable: ${key}`)
}

function toShortRegPath(fullKey: string): string {
  if (fullKey.toUpperCase().startsWith('HKEY_CURRENT_USER\\')) {
    return 'HKCU\\' + fullKey.slice('HKEY_CURRENT_USER\\'.length)
  }
  if (fullKey.toUpperCase().startsWith('HKEY_LOCAL_MACHINE\\')) {
    return 'HKLM\\' + fullKey.slice('HKEY_LOCAL_MACHINE\\'.length)
  }
  return fullKey
}

/**
 * Windows 右键菜单原生宿主服务（彻底去 DLL 化）：
 * - 枚举 64/WOW6432Node 静态 shell、shellex\ContextMenuHandlers（解析 CLSID DLL 与厂商）、Win11 AppX/MSIX 打包菜单；
 * - 无损可逆启停：HKCU 静态动词直写 LegacyDisable；HKLM/HKCR 静态动词与 Blocked CLSID 统一走 PrivilegedWriteService 受控提权原语；
 * - 权限不足或服务不可用时 Fail-Fast 返回明确错误，绝不静默假装成功。
 */
export class ContextMenuService {
  readonly #privilegedWrite: PrivilegedWriteService | null
  readonly #restartExplorer: (() => Promise<void>) | null
  readonly #runPowerShell: PowerShellRunner
  readonly #runReg: RegCommandRunner
  readonly #platform: NodeJS.Platform
  readonly #snapshots = new Map<string, { windowId: number; entries: Map<string, ContextMenuEntry>; isAdmin: boolean }>()
  #active: { windowId: number; controller: AbortController; done: Promise<unknown> } | null = null
  #stopped = false

  constructor(options: ContextMenuServiceOptions = {}) {
    this.#privilegedWrite = options.privilegedWrite ?? null
    this.#restartExplorer = options.restartExplorer ?? null
    this.#runPowerShell = options.runPowerShell ?? defaultRunPowerShell
    this.#runReg = options.runReg ?? defaultRunReg
    this.#platform = options.platform ?? process.platform
  }

  closeOwner(windowId: number): void {
    if (this.#active?.windowId === windowId) {
      this.#active.controller.abort()
    }
    for (const [key, snap] of this.#snapshots) {
      if (snap.windowId === windowId) this.#snapshots.delete(key)
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true
    this.#snapshots.clear()
    if (this.#active) {
      this.#active.controller.abort()
      await Promise.allSettled([this.#active.done])
    }
  }

  async handle(value: unknown, caller: CallerIdentity, signal: AbortSignal): Promise<unknown> {
    try {
      validateContextMenuRequest(value)
      signal.throwIfAborted()
      if (this.#stopped) {
        throw new ZToolsError(errorCodes.appStopping, 'Context menu service has stopped')
      }
      if (this.#platform !== 'win32') {
        throw new ZToolsError(errorCodes.platformNotSupported, 'Context menu manager is only supported on Windows')
      }
      if (this.#active) {
        throw new ZToolsError(errorCodes.pluginBusy, 'Another context menu operation is in progress; please wait')
      }
      const controller = new AbortController()
      const combined = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(45_000)])
      const done = this.#execute(value, caller, combined)
      this.#active = { windowId: caller.webContentsId, controller, done }
      try {
        return await done
      } finally {
        if (this.#active?.done === done) this.#active = null
      }
    } catch (error) {
      if (error instanceof ZToolsError) throw error
      throw new ZToolsError(
        errorCodes.nativeHostError,
        (error instanceof Error ? error.message : String(error)).slice(0, 2000)
      )
    }
  }

  async #execute(req: ContextMenuRequest, caller: CallerIdentity, signal: AbortSignal): Promise<unknown> {
    const key = ownerKey(caller)
    if (req.action === 'scan') {
      const raw = await this.#runPowerShell(SCAN_CONTEXT_MENU_PS, signal, 25_000)
      const parsed = parseContextMenuScanOutput(raw)
      const map = new Map<string, ContextMenuEntry>()
      for (const entry of parsed.entries) map.set(entry.id, entry)
      if (this.#snapshots.size >= 16) {
        const oldest = this.#snapshots.keys().next().value
        if (oldest) this.#snapshots.delete(oldest)
      }
      this.#snapshots.set(key, { windowId: caller.webContentsId, entries: map, isAdmin: parsed.isAdmin })
      const result: ContextMenuScanResult = {
        success: true,
        ...parsed,
        privilegedServiceReady: this.#privilegedWrite?.isServiceReady() ?? false
      }
      return result
    }

    if (req.action === 'switch-win11-classic') {
      return this.#switchWin11Classic(req.classic, signal)
    }

    if (req.action === 'restart-explorer') {
      if (!this.#restartExplorer) {
        throw new ZToolsError(
          errorCodes.serviceUnavailable,
          `${PRIVILEGED_WRITE_ERROR_CODES.unavailable}: Explorer restart requires ZTools privileged service`,
          { hostCode: PRIVILEGED_WRITE_ERROR_CODES.unavailable }
        )
      }
      await this.#restartExplorer()
      return { success: true, restarted: true }
    }

    // toggle 操作
    const snapshot = this.#snapshots.get(key)
    const entry = snapshot?.entries.get(req.id)
    if (!snapshot || !entry) {
      throw new ZToolsError(
        errorCodes.invalidRequest,
        'ITEM_NOT_FOUND: Please scan context menu entries before toggling'
      )
    }
    if (!entry.canToggle) {
      throw new ZToolsError(
        errorCodes.notSupported,
        'This context menu entry cannot be toggled safely'
      )
    }

    await this.#toggleEntry(entry, req.enabled, snapshot.isAdmin, signal)
    entry.enabled = req.enabled
    return {
      success: true,
      id: entry.id,
      registryKey: entry.registryKey,
      enabled: req.enabled
    }
  }

  async #toggleEntry(
    entry: ContextMenuEntry,
    enabled: boolean,
    isAdmin: boolean,
    signal: AbortSignal
  ): Promise<void> {
    if (entry.sourceKind === 'shell') {
      if (entry.hive === 'HKCU') {
        await this.#toggleHkcuLegacyDisable(entry.registryKey, enabled, signal)
        return
      }
      const target = extractLegacyDisableTarget(entry)
      if (this.#privilegedWrite && this.#privilegedWrite.isServiceReady()) {
        if (enabled) {
          await this.#privilegedWrite.deleteRegistryValue({
            pluginId: 'context-menu',
            targetId: 'context-menu-legacy-disable',
            hive: target.hive,
            subKey: target.subKey,
            valueName: 'LegacyDisable',
            view: target.view
          })
        } else {
          await this.#privilegedWrite.writeRegistryValue({
            pluginId: 'context-menu',
            targetId: 'context-menu-legacy-disable',
            hive: target.hive,
            subKey: target.subKey,
            valueName: 'LegacyDisable',
            valueData: '',
            view: target.view
          })
        }
        return
      }
      if (!isAdmin) {
        throw new ZToolsError(
          errorCodes.permissionDenied,
          `${PRIVILEGED_WRITE_ERROR_CODES.adminRequired}: Modifying HKLM/HKCR shell menu item requires administrator elevation or ZTools privileged service (${PRIVILEGED_WRITE_ERROR_CODES.unavailable})`,
          { hostCode: PRIVILEGED_WRITE_ERROR_CODES.adminRequired }
        )
      }
      await this.#toggleDirectLegacyDisable(entry.registryKey, entry.registryView === '32', enabled, signal)
      return
    }

    // shellex 与 Win11 打包应用（packaged）：通过 HKLM Shell Extensions\Blocked 写入/删除 CLSID
    const clsid = entry.clsid
    if (!clsid || !isValidClsidBraced(clsid)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Entry does not have a valid CLSID')
    }
    const subKey = entry.registryView === '32' ? SHELL_EXT_BLOCKED_32 : SHELL_EXT_BLOCKED_64

    if (this.#privilegedWrite && this.#privilegedWrite.isServiceReady()) {
      if (enabled) {
        await this.#privilegedWrite.deleteRegistryValue({
          pluginId: 'context-menu',
          targetId: 'context-menu-blocked',
          subKey,
          valueName: clsid
        })
      } else {
        await this.#privilegedWrite.writeRegistryValue({
          pluginId: 'context-menu',
          targetId: 'context-menu-blocked',
          subKey,
          valueName: clsid,
          valueData: entry.title.slice(0, 200)
        })
      }
      return
    }

    if (!isAdmin) {
      throw new ZToolsError(
        errorCodes.permissionDenied,
        `${PRIVILEGED_WRITE_ERROR_CODES.adminRequired}: Blocking or unblocking shell extensions / packaged context menus requires administrator elevation or ZTools privileged service (${PRIVILEGED_WRITE_ERROR_CODES.unavailable})`,
        { hostCode: PRIVILEGED_WRITE_ERROR_CODES.adminRequired }
      )
    }

    const regPath = `HKLM\\${subKey}`
    if (enabled) {
      await this.#runReg(['delete', regPath, '/v', clsid, '/f', '/reg:64'], signal)
      const verify = await this.#runReg(['query', regPath, '/v', clsid, '/reg:64'], signal)
      if (verify.code === 0) {
        throw new Error('VERIFY_FAILED: CLSID remained in Shell Extensions\\Blocked after delete')
      }
    } else {
      const add = await this.#runReg(
        ['add', regPath, '/v', clsid, '/t', 'REG_SZ', '/d', entry.title.slice(0, 200), '/f', '/reg:64'],
        signal
      )
      if (add.code !== 0) {
        throw new Error(`REGISTRY_WRITE_FAILED: ${add.stderr || add.stdout}`)
      }
      const verify = await this.#runReg(['query', regPath, '/v', clsid, '/reg:64'], signal)
      if (verify.code !== 0) {
        throw new Error('VERIFY_FAILED: CLSID not found in Shell Extensions\\Blocked after write')
      }
    }
  }

  async #toggleHkcuLegacyDisable(fullKey: string, enabled: boolean, signal: AbortSignal): Promise<void> {
    await this.#toggleDirectLegacyDisable(fullKey, false, enabled, signal)
  }

  async #toggleDirectLegacyDisable(
    fullKey: string,
    is32BitView: boolean,
    enabled: boolean,
    signal: AbortSignal
  ): Promise<void> {
    let regPath = toShortRegPath(fullKey)
    if (is32BitView && regPath.toLowerCase().startsWith('hklm\\software\\wow6432node\\classes\\')) {
      regPath = 'HKLM\\SOFTWARE\\Classes\\' + regPath.slice('hklm\\software\\wow6432node\\classes\\'.length)
    }
    const viewArg = is32BitView ? '/reg:32' : '/reg:64'
    if (enabled) {
      await this.#runReg(['delete', regPath, '/v', 'LegacyDisable', '/f', viewArg], signal)
      const verify = await this.#runReg(['query', regPath, '/v', 'LegacyDisable', viewArg], signal)
      if (verify.code === 0) {
        throw new Error('VERIFY_FAILED: LegacyDisable remained present after enabling entry')
      }
    } else {
      const add = await this.#runReg(['add', regPath, '/v', 'LegacyDisable', '/t', 'REG_SZ', '/d', '', '/f', viewArg], signal)
      if (add.code !== 0) {
        throw new Error(`REGISTRY_WRITE_FAILED: ${add.stderr || add.stdout}`)
      }
      const verify = await this.#runReg(['query', regPath, '/v', 'LegacyDisable', viewArg], signal)
      if (verify.code !== 0) {
        throw new Error('VERIFY_FAILED: LegacyDisable not found after disabling entry')
      }
    }
  }

  async #switchWin11Classic(classic: boolean, signal: AbortSignal): Promise<{ success: true; classic: boolean }> {
    if (classic) {
      const add = await this.#runReg(['add', WIN11_CLASSIC_REG_KEY, '/ve', '/t', 'REG_SZ', '/d', '', '/f'], signal)
      if (add.code !== 0) {
        throw new Error(`REGISTRY_WRITE_FAILED: ${add.stderr || add.stdout}`)
      }
      const verify = await this.#runReg(['query', WIN11_CLASSIC_REG_KEY, '/ve'], signal)
      if (verify.code !== 0) {
        throw new Error('VERIFY_FAILED: Failed to confirm Win11 classic context menu registry key')
      }
      return { success: true, classic: true }
    }

    await this.#runReg(['delete', WIN11_CLASSIC_CLSID_KEY, '/f'], signal)
    const verify = await this.#runReg(['query', WIN11_CLASSIC_REG_KEY], signal)
    if (verify.code === 0) {
      throw new Error('VERIFY_FAILED: Win11 classic context menu key still exists after restore')
    }
    return { success: true, classic: false }
  }
}
