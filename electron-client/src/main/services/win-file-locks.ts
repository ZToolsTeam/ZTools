import { spawn } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { FileLockProcess, FileLockScanCoverage } from '../../contracts/file-unlock.js'
import { isUsableWinBinary, resolveExistingWinHelperPath } from '../platform/windows/win-helper-path.js'
import {
  buildPowerShellArgs,
  decodeCommandOutput,
  formatBytes,
  isProtectedSystemPath,
  PowerShellError,
  PROTECTED_PROCESS_NAMES,
  runCommand,
  runPowerShell
} from './host-plugins/shared-utils.js'
import { buildRestartManagerQueryPsScript } from './win-restart-manager-script.js'

/** Windows 内核与会话关键进程黑名单（绝不允许经文件解锁误杀） */
const KERNEL_PROTECTED_PROCESSES = new Set([
  'system',
  'idle',
  'registry',
  'smss',
  'smss.exe',
  'csrss',
  'csrss.exe',
  'wininit',
  'wininit.exe',
  'services',
  'services.exe',
  'lsass',
  'lsass.exe',
  'svchost',
  'svchost.exe',
  'winlogon',
  'winlogon.exe',
  'dwm',
  'dwm.exe',
  'fontdrvhost',
  'fontdrvhost.exe',
  'memory compression',
  'spoolsv',
  'spoolsv.exe'
])

export interface WinProcessIdentity {
  pid: number
  name: string
  executablePath: string
  started?: string
}

export interface WinInspectedLock extends FileLockProcess {
  identity?: WinProcessIdentity
}

export interface WinScanResult {
  processes: WinInspectedLock[]
  scanCoverage: FileLockScanCoverage
  partial: boolean
}

export interface WinRemovableDrive {
  path: string
  mount: string
  label: string
  totalBytes: number
  freeBytes: number
  totalText: string
  freeText: string
}

export interface WinDrivesResult {
  drives: WinRemovableDrive[]
  warning?: string
}

export type WinPowerShellStdinRunner = (
  script: string,
  stdinText: string,
  timeoutMs?: number,
  signal?: AbortSignal
) => Promise<string>

export type WinHelperQueryRunner = (
  executable: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<string>

export interface WinFileLocksOptions {
  runCommand?: typeof runCommand
  runPowerShell?: typeof runPowerShell
  runPowerShellWithStdin?: WinPowerShellStdinRunner
  /** Wave 2 预留：指向 ztools-win-helper.exe 时优先走 `rm-query` 子命令替代 PowerShell Add-Type */
  helperExecutable?: string
  runHelper?: WinHelperQueryRunner
  protectedPids?: () => Promise<Iterable<number>> | Iterable<number>
  spawnExplorer?: () => Promise<{ ok: boolean; error?: string }>
  maxCandidateFiles?: number
  maxScanDepth?: number
}

export function normalizeWinProcessBaseName(name: string): string {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.exe$/i, '')
}

export function isWinKernelProtectedProcess(pid: number, name: string): boolean {
  if (Number.isInteger(pid) && pid >= 0 && pid <= 4) {
    return true
  }
  const lower = String(name ?? '').trim().toLowerCase()
  if (!lower) return false
  const base = normalizeWinProcessBaseName(lower)
  return (
    KERNEL_PROTECTED_PROCESSES.has(lower) ||
    KERNEL_PROTECTED_PROCESSES.has(base) ||
    (PROTECTED_PROCESS_NAMES.has(lower) && base !== 'explorer')
  )
}

export function sameWinProcess(a: WinProcessIdentity, b: WinProcessIdentity): boolean {
  if (a.pid !== b.pid) return false
  if (normalizeWinProcessBaseName(a.name) !== normalizeWinProcessBaseName(b.name)) return false
  if (a.started && b.started && a.started !== b.started) return false
  return true
}

/** 通过子进程 stdin 传入 UTF-8 数据并收集 stdout/stderr；彻底规避 32767 字符命令行长度限制与输出 OOM */
function runProcessWithStdin(
  command: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  signal?: AbortSignal,
  maxBufferBytes = 12 * 1024 * 1024
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof spawn> | undefined

    const finish = (exitCode: number, extraError = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const outText = decodeCommandOutput(Buffer.concat(stdout)).trim()
      const errText = [decodeCommandOutput(Buffer.concat(stderr)).trim(), extraError].filter(Boolean).join('\n')
      resolve({ stdout: outText, stderr: errText, exitCode })
    }

    const terminateChild = () => {
      try {
        child?.kill()
      } catch (err: unknown) {
        // 进程可能已退出，忽略终止异常
        void err
      }
    }

    const onAbort = () => {
      if (settled) return
      finish(130, 'Operation cancelled')
      terminateChild()
    }

    if (signal?.aborted) {
      onAbort()
      return
    }

    try {
      child = spawn(command, [...args], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (err) {
      finish(1, err instanceof Error ? err.message : String(err))
      return
    }

    timer = setTimeout(() => {
      finish(124, `Command timed out after ${timeoutMs}ms`)
      terminateChild()
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      const buf = Buffer.from(chunk)
      stdoutBytes += buf.byteLength
      if (stdoutBytes + stderrBytes > maxBufferBytes) {
        finish(1, `Command output exceeded maxBuffer (${maxBufferBytes} bytes)`)
        terminateChild()
        return
      }
      stdout.push(buf)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const buf = Buffer.from(chunk)
      stderrBytes += buf.byteLength
      if (stdoutBytes + stderrBytes > maxBufferBytes) {
        finish(1, `Command output exceeded maxBuffer (${maxBufferBytes} bytes)`)
        terminateChild()
        return
      }
      stderr.push(buf)
    })
    child.on('error', (err) => { finish(1, err.message) })
    child.on('close', (code) => { finish(code ?? 0) })
    signal?.addEventListener('abort', onAbort, { once: true })

    if (child.stdin) {
      child.stdin.on('error', () => {
        // 子进程提前退出时写入管道触发 EPIPE，交给 close 事件处理退出码
      })
      child.stdin.end(Buffer.from(stdinText, 'utf8'))
    }
    if (signal?.aborted) onAbort()
  })
}

export const defaultRunPowerShellWithStdin: WinPowerShellStdinRunner = async (
  script,
  stdinText,
  timeoutMs = 20_000,
  signal
) => {
  if (signal?.aborted) throw new PowerShellError(130, 'Operation cancelled')
  const { stdout, stderr, exitCode } = await runProcessWithStdin(
    'powershell.exe',
    buildPowerShellArgs(script),
    stdinText,
    timeoutMs,
    signal
  )
  if (exitCode !== 0) throw new PowerShellError(exitCode, stderr)
  return stdout
}

export const defaultRunWinHelper: WinHelperQueryRunner = async (
  executable,
  args,
  stdinText,
  timeoutMs,
  signal
) => {
  if (signal?.aborted) throw new Error('Operation cancelled')
  const { stdout, stderr, exitCode } = await runProcessWithStdin(executable, args, stdinText, timeoutMs, signal)
  if (exitCode !== 0) {
    throw new Error(stderr || `Helper exited with code ${exitCode}`)
  }
  return stdout
}

async function defaultSpawnExplorer(): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    try {
      const child = spawn('explorer.exe', [], { detached: true, stdio: 'ignore', windowsHide: false })
      child.once('error', (err) => resolve({ ok: false, error: err.message }))
      child.once('spawn', () => {
        child.unref()
        resolve({ ok: true })
      })
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })
}

/**
 * Restart Manager 检测脚本：
 * 通过 stdin 接收 UTF-8 JSON 字符串数组（而非拼入 -EncodedCommand），彻底消除 32767 字符命令行长度限制与转义注入。
 */
const RM_QUERY_PS_SCRIPT = buildRestartManagerQueryPsScript({
  filesPreamble: String.raw`
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
$rawInput = [Console]::In.ReadToEnd()
$parsed = if ([string]::IsNullOrWhiteSpace($rawInput)) { @() } else { $rawInput | ConvertFrom-Json }
$files = [string[]]@($parsed | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
`,
  includeStartTime: true
})

/**
 * 安全回收站脚本（路径经 stdin JSON 传入）：
 * 仅允许本地固定卷，严格拦截 UNC / 网络盘 / U 盘 / 挂载卷 / 符号链接 / 目录联接点 / NoRecycleFiles / NukeOnDelete / 超容；
 * 任何一项未确认绝不降级为永久删除。
 */
const SAFE_TRASH_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
$req = ([Console]::In.ReadToEnd()) | ConvertFrom-Json
$p = [string]$req.targetPath
$isDir = [bool]$req.isDirectory
if ([string]::IsNullOrWhiteSpace($p) -or -not (Test-Path -LiteralPath $p)) { Write-Output 'TRASH_NOT_FOUND'; exit 0 }
$full = [System.IO.Path]::GetFullPath($p)
$root = [System.IO.Path]::GetPathRoot($full)
if (-not $root -or $root.StartsWith('\\') -or $root -notmatch '^[A-Za-z]:\\$') { Write-Output 'TRASH_UNSUPPORTED:UNC'; exit 0 }
# Reject symlinks, junctions, and reparse points to prevent cross-volume or capacity-check bypass
$probe = $full
while ($probe -and $probe.Length -gt $root.Length) {
  $item = Get-Item -LiteralPath $probe -Force
  $linkType = $item.LinkType
  $isReparse = ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
  if ($linkType -eq 'Junction' -or $linkType -eq 'SymbolicLink' -or $isReparse) { Write-Output 'TRASH_UNSUPPORTED:REPARSE'; exit 0 }
  $probe = [System.IO.Path]::GetDirectoryName($probe)
}
$drive = New-Object System.IO.DriveInfo($root)
if ($drive.DriveType -ne [System.IO.DriveType]::Fixed) { Write-Output ('TRASH_UNSUPPORTED:' + $drive.DriveType); exit 0 }
foreach ($policyKey in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer')) {
  $policy = Get-ItemProperty -LiteralPath $policyKey -Name 'NoRecycleFiles' -ErrorAction SilentlyContinue
  if ($policy -and [int]$policy.NoRecycleFiles -eq 1) { Write-Output 'TRASH_UNSUPPORTED:POLICY'; exit 0 }
}
$letter = $root.Substring(0, 2)
$volume = Get-CimInstance Win32_Volume -Filter "DriveLetter='$letter'"
if (-not $volume -or -not ([string]$volume.DeviceID -match '\{[0-9A-Fa-f-]+\}')) { Write-Output 'TRASH_UNSUPPORTED:VOLUME_UNKNOWN'; exit 0 }
$bitBucket = Get-ItemProperty -LiteralPath ('HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\' + $Matches[0]) -ErrorAction SilentlyContinue
if ($bitBucket -and $null -ne $bitBucket.NukeOnDelete -and [int]$bitBucket.NukeOnDelete -eq 1) { Write-Output 'TRASH_UNSUPPORTED:NUKE_ON_DELETE'; exit 0 }
$limit = if ($bitBucket -and $null -ne $bitBucket.MaxCapacity -and [int64]$bitBucket.MaxCapacity -gt 0) { [int64]$bitBucket.MaxCapacity * 1MB } else { [int64]($drive.TotalSize * 0.05) }
$size = if ($isDir) {
  $sum = (Get-ChildItem -LiteralPath $p -Recurse -Force -File | Measure-Object -Property Length -Sum).Sum
  if ($null -eq $sum) { [int64]0 } else { [int64]$sum }
} else {
  [int64](Get-Item -LiteralPath $p -Force).Length
}
if ($size -gt $limit) { Write-Output ('TRASH_TOO_LARGE:' + $size + ':' + $limit); exit 0 }
Add-Type -AssemblyName Microsoft.VisualBasic
if ($isDir) {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
} else {
  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
}
Write-Output 'TRASH_OK'
`

const LIST_REMOVABLE_DRIVES_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$found = @{}
Get-CimInstance Win32_LogicalDisk -Filter "DriveType=2" | ForEach-Object { $found[$_.DeviceID] = $_ }
$busWarning = ''
try {
  Get-Disk | Where-Object { $_.BusType -in 'USB', 'SD', 'MMC' } | Get-Partition | Where-Object { $_.DriveLetter } | ForEach-Object {
    $id = "$($_.DriveLetter):"
    if (-not $found.ContainsKey($id)) {
      $disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$id'"
      if ($disk) { $found[$id] = $disk }
    }
  }
} catch { $busWarning = $_.Exception.Message }
$drives = @($found.Values | ForEach-Object {
  [PSCustomObject]@{
    mount = "$($_.DeviceID)\"
    label = if ($_.VolumeName) { $_.VolumeName } else { '' }
    totalBytes = [int64]($_.Size)
    freeBytes = [int64]($_.FreeSpace)
  }
})
@{ drives = $drives; warning = $busWarning } | ConvertTo-Json -Compress -Depth 4
`

const EJECT_DRIVE_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
$drive = ([Console]::In.ReadToEnd()).Trim()
if ($drive -notmatch '^[A-Z]:$') { Write-Output 'EJECT_INVALID'; exit 0 }
$sh = New-Object -ComObject Shell.Application
$item = $sh.Namespace(17).ParseName($drive)
if (-not $item) { Write-Output 'EJECT_NOT_FOUND'; exit 0 }
$item.InvokeVerb('Eject')
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 250
  if (-not (Test-Path -LiteralPath ($drive + '\'))) { Write-Output 'EJECT_OK'; exit 0 }
}
Write-Output 'EJECT_UNCONFIRMED'
`

function lastStatusLine(output: string): string {
  const lines = String(output ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  return lines.at(-1) ?? ''
}

export class WinFileLocks {
  readonly #runCmd: typeof runCommand
  readonly #runPs: typeof runPowerShell
  readonly #runPsStdin: WinPowerShellStdinRunner
  readonly #runHelper: WinHelperQueryRunner
  readonly #helperExecutable: string | undefined
  readonly #protectedPids: () => Promise<Iterable<number>> | Iterable<number>
  readonly #spawnExplorer: () => Promise<{ ok: boolean; error?: string }>
  readonly #maxCandidateFiles: number
  readonly #maxScanDepth: number

  constructor(options: WinFileLocksOptions = {}) {
    this.#runCmd = options.runCommand ?? runCommand
    this.#runPs = options.runPowerShell ?? runPowerShell
    this.#runPsStdin = options.runPowerShellWithStdin ?? defaultRunPowerShellWithStdin
    this.#runHelper = options.runHelper ?? defaultRunWinHelper
    // 若未显式指定 helperExecutable 且未注入自定义 PowerShell runner，则自动探测已编译的 ztools-win-helper.exe
    this.#helperExecutable = options.helperExecutable !== undefined
      ? options.helperExecutable
      : (!options.runPowerShellWithStdin && process.platform === 'win32'
          ? resolveExistingWinHelperPath()
          : undefined)
    this.#protectedPids = options.protectedPids ?? (() => [process.pid, process.ppid])
    this.#spawnExplorer = options.spawnExplorer ?? defaultSpawnExplorer
    this.#maxCandidateFiles = options.maxCandidateFiles ?? 256
    this.#maxScanDepth = options.maxScanDepth ?? 3
  }

  /** 判断原生 ztools-win-helper.exe 是否可用（仅接受绝对路径普通文件，拒绝符号链接） */
  #hasUsableHelper(): boolean {
    return isUsableWinBinary(this.#helperExecutable)
  }

  /** 收集目录候选文件：不跟随符号链接，记录截断与不可读子目录数量，绝不把抽样当成完整无锁结论 */
  async collectCandidateFiles(
    targetPath: string,
    isDirectory: boolean,
    signal?: AbortSignal
  ): Promise<{ files: string[]; truncated: boolean; unreadableDirs: number }> {
    if (!isDirectory) {
      return { files: [targetPath], truncated: false, unreadableDirs: 0 }
    }
    const collected: string[] = []
    let truncated = false
    let unreadableDirs = 0

    const walk = async (dir: string, depth: number): Promise<void> => {
      signal?.throwIfAborted()
      if (collected.length >= this.#maxCandidateFiles) {
        truncated = true
        return
      }
      let entries: fsSync.Dirent[]
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        unreadableDirs += 1
        return
      }
      for (const entry of entries) {
        signal?.throwIfAborted()
        if (collected.length >= this.#maxCandidateFiles) {
          truncated = true
          break
        }
        if (entry.isSymbolicLink()) continue
        const full = path.join(dir, entry.name)
        if (entry.isFile()) {
          collected.push(full)
        } else if (entry.isDirectory()) {
          if (depth < this.#maxScanDepth) {
            await walk(full, depth + 1)
          } else {
            truncated = true
          }
        }
      }
    }

    await walk(targetPath, 0)
    return { files: collected, truncated, unreadableDirs }
  }

  /** 实时查询单个 PID 身份；查询本身失败时抛错，绝不误判为进程不存在 */
  async identity(pid: number, signal: AbortSignal): Promise<WinProcessIdentity | undefined> {
    signal.throwIfAborted()
    if (!Number.isInteger(pid) || pid <= 0) return undefined
    if (pid === 4) return { pid: 4, name: 'System', executablePath: 'System' }
    const res = await this.#runCmd('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], 5_000, signal)
    if (res.exitCode !== 0) {
      throw new Error(res.stderr || `tasklist exited with code ${res.exitCode}`)
    }
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^"([^"]+)","(\d+)"/)
      if (m?.[1] && Number(m[2]) === pid) {
        return { pid, name: m[1], executablePath: m[1] }
      }
    }
    return undefined
  }

  /** 检测目标文件/目录占用进程：候选路径经 stdin UTF-8 JSON 传入，彻底突破 32767 字符上限 */
  async scan(
    targetPath: string,
    isDirectory: boolean,
    signal: AbortSignal,
    onlyPid?: number
  ): Promise<WinScanResult> {
    signal.throwIfAborted()
    const candidates = await this.collectCandidateFiles(targetPath, isDirectory, signal)
    const scanCoverage: FileLockScanCoverage = {
      checkedFiles: candidates.files.length,
      truncated: candidates.truncated,
      unreadableDirs: candidates.unreadableDirs
    }
    const partial = candidates.truncated || candidates.unreadableDirs > 0

    if (candidates.files.length === 0) {
      return { processes: [], scanCoverage, partial }
    }

    let rawOut: string
    try {
      if (this.#hasUsableHelper()) {
        const helperPayload = JSON.stringify({ paths: candidates.files })
        rawOut = await this.#runHelper(this.#helperExecutable!, ['rm-query'], helperPayload, 20_000, signal)
      } else {
        const payload = JSON.stringify(candidates.files)
        rawOut = await this.#runPsStdin(RM_QUERY_PS_SCRIPT, payload, 20_000, signal)
      }
    } catch (err) {
      if (signal.aborted) throw new Error('File lock inspection cancelled')
      if (err instanceof PowerShellError && err.exitCode === 124) {
        throw new Error(`DETECT_TIMEOUT: ${err.message}`)
      }
      throw new Error(`DETECT_FAILED: ${err instanceof Error ? err.message : String(err)}`)
    }

    let parsed: { processes?: unknown }
    try {
      parsed = JSON.parse(rawOut) as { processes?: unknown }
    } catch {
      throw new Error('DETECT_FAILED: Invalid lock detection JSON output')
    }
    if (!parsed || !Array.isArray(parsed.processes)) {
      throw new Error('DETECT_FAILED: Incomplete lock detection output')
    }

    const hostProtectedPids = new Set<number>([process.pid, process.ppid, ...(await this.#protectedPids())])
    const seen = new Set<number>()
    const username = os.userInfo().username || 'User'
    const processes: WinInspectedLock[] = []

    for (const rawEntry of parsed.processes as unknown[]) {
      if (!rawEntry || typeof rawEntry !== 'object') continue
      const rec = rawEntry as Record<string, unknown>
      const pid = Number(rec.pid ?? 0)
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || seen.has(pid)) continue
      if (onlyPid !== undefined && pid !== onlyPid) continue
      seen.add(pid)

      const name = String(rec.name || `PID-${pid}`).trim()
      const executablePath = String(rec.executablePath || name).trim()
      const started = typeof rec.started === 'string' && rec.started ? rec.started : undefined
      const serviceType = typeof rec.serviceType === 'string' ? rec.serviceType : undefined
      const kernelProtected = isWinKernelProtectedProcess(pid, name)
      const hostProtected = hostProtectedPids.has(pid)
      const isProtected = kernelProtected || hostProtected
      const reason = kernelProtected
        ? 'Protected Windows system process'
        : hostProtected
          ? 'Protected ZTools host process'
          : ''

      processes.push({
        pid,
        name,
        executablePath,
        userId: 0,
        paths: [targetPath],
        protected: isProtected,
        reason,
        ...(serviceType ? { serviceType } : {}),
        user: username,
        identity: { pid, name, executablePath, ...(started ? { started } : {}) }
      })
    }

    return { processes, scanCoverage, partial }
  }

  /** 枚举可移动驱动器（DriveType=2 以及 USB/SD/MMC 总线移动硬盘分区） */
  async drives(signal: AbortSignal): Promise<WinDrivesResult> {
    signal.throwIfAborted()
    let parsed: { drives?: unknown; warning?: unknown }
    try {
      parsed = JSON.parse(await this.#runPs(LIST_REMOVABLE_DRIVES_PS_SCRIPT, 10_000, signal)) as {
        drives?: unknown
        warning?: unknown
      }
    } catch (err) {
      throw new Error(`DRIVE_LIST_FAILED: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!parsed || !Array.isArray(parsed.drives)) {
      throw new Error('DRIVE_LIST_FAILED: Invalid removable drive list output')
    }
    const drives: WinRemovableDrive[] = []
    for (const item of parsed.drives as unknown[]) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const mount = String(rec.mount ?? '').trim()
      if (!mount) continue
      const totalBytes = Number(rec.totalBytes ?? 0)
      const freeBytes = Number(rec.freeBytes ?? 0)
      const label = String(rec.label || '').trim() || 'Removable Disk'
      drives.push({
        path: mount,
        mount,
        label,
        totalBytes,
        freeBytes,
        totalText: formatBytes(totalBytes),
        freeText: formatBytes(freeBytes)
      })
    }
    const warning = typeof parsed.warning === 'string' && parsed.warning.trim() ? parsed.warning.trim() : undefined
    return { drives, ...(warning ? { warning } : {}) }
  }

  /** 仅针对 explorer.exe：结束该指定 PID 后重新拉起资源管理器 */
  async restartExplorerPid(pid: number, signal: AbortSignal): Promise<{ explorerRestarted: boolean }> {
    signal.throwIfAborted()
    const killed = await this.#runCmd('taskkill', ['/F', '/PID', String(pid)], 6_000, signal)
    if (killed.exitCode !== 0) {
      throw new Error(`TERMINATE_FAILED: ${killed.stderr || `taskkill exited with code ${killed.exitCode}`}`)
    }
    const started = await this.#spawnExplorer()
    if (!started.ok) {
      throw new Error(`EXPLORER_RESTART_FAILED: ${started.error || 'Failed to restart explorer.exe'}`)
    }
    return { explorerRestarted: true }
  }

  /** 安全移入 Windows 回收站：仅本地固定卷、拦截 UNC/网络盘/U盘/符号链接/禁用策略/超容，失败绝不永久删除 */
  async moveToTrash(resolvedTarget: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (isProtectedSystemPath(resolvedTarget)) {
      throw new Error('PROTECTED_PATH: System critical path cannot be moved to Recycle Bin')
    }
    if (/^[\\/]{2}/.test(resolvedTarget)) {
      throw new Error('TRASH_UNSUPPORTED: UNC network paths do not support Recycle Bin; original file preserved')
    }
    const stat = await fs.lstat(resolvedTarget)
    if (stat.isSymbolicLink()) {
      throw new Error('TRASH_UNSUPPORTED: Symbolic links cannot be safely moved to Recycle Bin; original preserved')
    }

    const payload = JSON.stringify({ targetPath: resolvedTarget, isDirectory: stat.isDirectory() })
    let out: string
    try {
      out = await this.#runPsStdin(SAFE_TRASH_PS_SCRIPT, payload, 30_000, signal)
    } catch (err) {
      throw new Error(`TRASH_FAILED: ${err instanceof Error ? err.message : String(err)}`)
    }
    const status = lastStatusLine(out)
    if (status === 'TRASH_OK' && !fsSync.existsSync(resolvedTarget)) {
      return
    }
    if (status.startsWith('TRASH_UNSUPPORTED:')) {
      const reason = status.slice('TRASH_UNSUPPORTED:'.length)
      throw new Error(`TRASH_UNSUPPORTED: Recycle Bin unavailable for target (${reason}); original file preserved`)
    }
    if (status.startsWith('TRASH_TOO_LARGE:')) {
      const [, size, limit] = status.split(':')
      throw new Error(`TRASH_TOO_LARGE: Target size (${formatBytes(Number(size))}) exceeds Recycle Bin limit (${formatBytes(Number(limit))}); original file preserved`)
    }
    if (status === 'TRASH_NOT_FOUND') {
      throw new Error('TRASH_FAILED: Target file no longer exists')
    }
    throw new Error('TRASH_FAILED: Could not confirm target was moved to Recycle Bin')
  }

  /** 不覆盖已有同名文件的安全重命名 */
  async renameTarget(resolvedTarget: string, newName: string): Promise<string> {
    if (!newName || /[\0/\\:*?"<>|\r\n]/.test(newName) || newName === '.' || newName === '..') {
      throw new Error('INVALID_RENAME_TARGET: Invalid target file name')
    }
    const nextPath = path.join(path.dirname(resolvedTarget), newName)
    if (nextPath.toLowerCase() === resolvedTarget.toLowerCase()) {
      throw new Error('INVALID_RENAME_TARGET: New name must differ from the current name')
    }
    const existing = fsSync.lstatSync(nextPath, { throwIfNoEntry: false })
    if (existing) {
      throw new Error('RENAME_TARGET_EXISTS: A file or directory with the same name already exists; original preserved')
    }
    await fs.rename(resolvedTarget, nextPath)
    return nextPath
  }

  /** 安全弹出可移动磁盘：轮询确认盘符消失才判定成功 */
  async ejectDrive(drive: string, signal: AbortSignal): Promise<{ drive: string; ejected: true }> {
    signal.throwIfAborted()
    const driveRoot = drive.trim().slice(0, 2).toUpperCase()
    if (!/^[A-Z]:$/.test(driveRoot)) {
      throw new Error('INVALID_DRIVE: Invalid Windows drive letter')
    }
    let out: string
    try {
      out = await this.#runPsStdin(EJECT_DRIVE_PS_SCRIPT, driveRoot, 10_000, signal)
    } catch (err) {
      throw new Error(`EJECT_FAILED: ${err instanceof Error ? err.message : String(err)}`)
    }
    const status = lastStatusLine(out)
    if (status === 'EJECT_OK') return { drive: driveRoot, ejected: true }
    if (status === 'EJECT_NOT_FOUND') throw new Error(`DRIVE_NOT_FOUND: Drive ${driveRoot} was not found`)
    if (status === 'EJECT_INVALID') throw new Error(`INVALID_DRIVE: Invalid drive ${driveRoot}`)
    throw new Error(`EJECT_UNCONFIRMED: Could not confirm safe ejection of drive ${driveRoot}`)
  }
}
