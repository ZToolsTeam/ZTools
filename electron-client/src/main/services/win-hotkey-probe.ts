import { spawn } from 'node:child_process'
import type { HotkeyProbeResult } from '../../contracts/hotkey-probe.js'
import type { HotkeyNativeProbe } from './hotkey-probe-service.js'
import { buildPowerShellArgs, decodeCommandOutput, PowerShellError } from './host-plugins/shared-utils.js'
import { isUsableWinBinary, resolveExistingWinHelperPath } from '../platform/windows/win-helper-path.js'

/** Windows 内核强制保留的全局热键（规范化格式：Command 对应 Win 键，Control+Alt+Delete 对应安全注意序列） */
const WINDOWS_SYSTEM_RESERVED_COMBOS = new Set([
  'Command+L',
  'Control+Alt+Delete'
])

/** 修饰键位掩码（Win32 RegisterHotKey） */
const MOD_ALT = 0x0001
const MOD_CONTROL = 0x0002
const MOD_SHIFT = 0x0004
const MOD_WIN = 0x0008
const MOD_NOREPEAT = 0x4000

/** 规范化主键到 Win32 Virtual-Key 码的映射表（不依赖 PowerShell 端正则解析） */
const NAMED_VK_MAP: Record<string, number> = {
  Space: 0x20,
  Tab: 0x09,
  Return: 0x0d,
  Escape: 0x1b,
  Backspace: 0x08,
  Delete: 0x2e,
  Home: 0x24,
  End: 0x23,
  PageUp: 0x21,
  PageDown: 0x22,
  Up: 0x26,
  Down: 0x28,
  Left: 0x25,
  Right: 0x27,
  Plus: 0xbb,
  '-': 0xbd,
  '=': 0xbb,
  '[': 0xdb,
  ']': 0xdd,
  ';': 0xba,
  "'": 0xde,
  ',': 0xbc,
  '.': 0xbe,
  '/': 0xbf,
  '`': 0xc0,
  '\\': 0xdc
}

export interface WinHotkeyProbeSpec {
  combo: string
  mods: number
  vk: number
}

export type WinPowerShellProbeRunner = (
  script: string,
  stdinText: string,
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<string>

export type WinHotkeyHelperRunner = (
  executable: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<string>

export interface WinHotkeyProbeOptions {
  /** 指向 ztools-win-helper.exe 时调用 `hotkey-probe` 子命令替代 PowerShell；未传时在 Windows 上自动探测 */
  helperExecutable?: string
  runPowerShellWithStdin?: WinPowerShellProbeRunner
  runHelper?: WinHotkeyHelperRunner
}

/** 在 TypeScript 侧把规范化热键组合转为 Win32 RegisterHotKey 所需的纯整数 (mods, vk)，彻底杜绝脚本字符串注入 */
export function resolveWinHotkeySpec(normalizedCombo: string): WinHotkeyProbeSpec | null {
  const parts = normalizedCombo.split('+').map(part => part.trim()).filter(Boolean)
  if (!parts.length) return null
  let mods = MOD_NOREPEAT
  let vk = 0
  for (const part of parts) {
    if (part === 'Control') { mods |= MOD_CONTROL; continue }
    if (part === 'Alt') { mods |= MOD_ALT; continue }
    if (part === 'Shift') { mods |= MOD_SHIFT; continue }
    if (part === 'Command') { mods |= MOD_WIN; continue }
    if (vk !== 0) return null
    if (Object.hasOwn(NAMED_VK_MAP, part)) {
      vk = NAMED_VK_MAP[part]!
    } else if (/^[A-Z0-9]$/.test(part)) {
      vk = part.charCodeAt(0)
    } else {
      const fMatch = /^F(\d{1,2})$/.exec(part)
      if (fMatch) {
        const num = Number(fMatch[1])
        if (num >= 1 && num <= 24) vk = 0x6f + num
      }
    }
    if (vk === 0) return null
  }
  if (vk === 0) return null
  return { combo: normalizedCombo, mods, vk }
}

/** 通过 stdin 传纯数值数组 (index/mods/vk) 给 PowerShell RegisterHotKey，无任何字符串拼接风险 */
const HOTKEY_PROBE_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
$raw = [Console]::In.ReadToEnd()
$specs = @($raw | ConvertFrom-Json)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ZToolsWinHotkeyProbe {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
}
"@
$results = @()
$id = 9100
foreach ($item in $specs) {
  $id++
  [uint32]$mods = [uint32]$item.mods
  [uint32]$vk = [uint32]$item.vk
  $ok = [ZToolsWinHotkeyProbe]::RegisterHotKey([IntPtr]::Zero, $id, $mods, $vk)
  if ($ok) {
    [ZToolsWinHotkeyProbe]::UnregisterHotKey([IntPtr]::Zero, $id) | Out-Null
    $results += [PSCustomObject]@{ index = [int]$item.index; status = 'registered' }
  } else {
    $results += [PSCustomObject]@{ index = [int]$item.index; status = 'occupied' }
  }
}
@{ results = @($results) } | ConvertTo-Json -Compress -Depth 4
`

const defaultRunPowerShellWithStdin: WinPowerShellProbeRunner = (script, stdinText, timeoutMs, signal) => {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PowerShellError(130, 'Hotkey probe cancelled'))
      return
    }
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof spawn> | undefined

    const finish = (exitCode: number, extraError = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const out = decodeCommandOutput(Buffer.concat(stdout)).trim()
      const err = [decodeCommandOutput(Buffer.concat(stderr)).trim(), extraError].filter(Boolean).join('\n')
      if (exitCode !== 0) reject(new PowerShellError(exitCode, err))
      else resolve(out)
    }

    const onAbort = () => {
      if (settled) return
      finish(130, 'Hotkey probe cancelled')
      try { child?.kill() } catch { /* 进程可能已退出 */ }
    }

    try {
      child = spawn('powershell.exe', buildPowerShellArgs(script), {
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (error) {
      finish(1, error instanceof Error ? error.message : String(error))
      return
    }

    timer = setTimeout(() => {
      finish(124, `Hotkey probe timed out after ${timeoutMs}ms`)
      try { child?.kill() } catch { /* 进程可能已退出 */ }
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => { stdout.push(Buffer.from(chunk)) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr.push(Buffer.from(chunk)) })
    child.on('error', (error) => { finish(1, error.message) })
    child.on('close', (code) => { finish(code ?? 0) })
    signal?.addEventListener('abort', onAbort, { once: true })

    if (child.stdin) {
      child.stdin.on('error', () => { /* 子进程提前退出时忽略 EPIPE */ })
      child.stdin.end(Buffer.from(stdinText, 'utf8'))
    }
    if (signal?.aborted) onAbort()
  })
}

const defaultRunHelper: WinHotkeyHelperRunner = (executable, args, stdinText, timeoutMs, signal) => {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Hotkey probe cancelled'))
      return
    }
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof spawn> | undefined

    const finish = (exitCode: number, extraError = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const out = decodeCommandOutput(Buffer.concat(stdout)).trim()
      const err = [decodeCommandOutput(Buffer.concat(stderr)).trim(), extraError].filter(Boolean).join('\n')
      if (exitCode !== 0) reject(new Error(err || `Windows hotkey helper exited with code ${exitCode}`))
      else resolve(out)
    }

    const onAbort = () => {
      if (settled) return
      finish(130, 'Hotkey probe cancelled')
      try { child?.kill() } catch { /* 进程可能已退出 */ }
    }

    try {
      child = spawn(executable, [...args], {
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (error) {
      finish(1, error instanceof Error ? error.message : String(error))
      return
    }

    timer = setTimeout(() => {
      finish(124, `Hotkey helper timed out after ${timeoutMs}ms`)
      try { child?.kill() } catch { /* 进程可能已退出 */ }
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => { stdout.push(Buffer.from(chunk)) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr.push(Buffer.from(chunk)) })
    child.on('error', (error) => { finish(1, error.message) })
    child.on('close', (code) => { finish(code ?? 0) })
    signal?.addEventListener('abort', onAbort, { once: true })

    if (child.stdin) {
      child.stdin.on('error', () => { /* 子进程提前退出时忽略 EPIPE */ })
      child.stdin.end(Buffer.from(stdinText, 'utf8'))
    }
    if (signal?.aborted) onAbort()
  })
}

/**
 * Windows 平台全局热键探测器（满足 HotkeyNativeProbe 契约）：
 * - 优先使用编译好的原生助手 `ztools-win-helper.exe hotkey-probe`（stdin UTF-8 JSON，无 PowerShell 启动开销）；
 * - 原生助手不可用时自动回退至安全转义的 PowerShell RegisterHotKey（stdin 传纯数值数组）。
 */
export function winHotkeyProbe(options: WinHotkeyProbeOptions = {}): HotkeyNativeProbe {
  const runPs = options.runPowerShellWithStdin ?? defaultRunPowerShellWithStdin
  const runHelper = options.runHelper ?? defaultRunHelper

  return async (combos, signal) => {
    signal?.throwIfAborted()
    if (combos.length === 0) return []

    const finalResults: Array<HotkeyProbeResult | undefined> = new Array(combos.length)
    const pendingSpecs: Array<{ index: number; combo: string; mods: number; vk: number }> = []

    for (let i = 0; i < combos.length; i++) {
      const combo = combos[i]!
      if (WINDOWS_SYSTEM_RESERVED_COMBOS.has(combo)) {
        finalResults[i] = { combo, status: 'system' }
        continue
      }
      const spec = resolveWinHotkeySpec(combo)
      if (!spec) {
        throw new Error(`Unsupported Windows hotkey combination: ${combo}`)
      }
      pendingSpecs.push({ index: i, combo, mods: spec.mods, vk: spec.vk })
    }

    if (pendingSpecs.length > 0) {
      const helperPath = options.helperExecutable !== undefined
        ? options.helperExecutable
        : (!options.runPowerShellWithStdin && process.platform === 'win32'
            ? resolveExistingWinHelperPath()
            : undefined)

      if (isUsableWinBinary(helperPath)) {
        const stdinJson = JSON.stringify({
          items: pendingSpecs.map(spec => ({ combo: spec.combo, mods: spec.mods, vk: spec.vk }))
        })
        const rawOut = await runHelper(helperPath, ['hotkey-probe'], stdinJson, 8_000, signal)
        const parsed = JSON.parse(rawOut) as { success?: boolean; error?: string; results?: HotkeyProbeResult[] }
        if (parsed?.success !== true) {
          throw new Error(parsed?.error || 'Invalid Windows hotkey helper result')
        }
        if (
          !Array.isArray(parsed.results) ||
          parsed.results.length !== pendingSpecs.length ||
          parsed.results.some((r, i) => !r || r.combo !== pendingSpecs[i]!.combo || !['registered', 'occupied', 'system'].includes(r.status))
        ) {
          throw new Error('Incomplete Windows hotkey helper receipt')
        }
        for (let i = 0; i < pendingSpecs.length; i++) {
          finalResults[pendingSpecs[i]!.index] = parsed.results[i]!
        }
      } else {
        const rawOut = await runPs(
          HOTKEY_PROBE_PS_SCRIPT,
          JSON.stringify(pendingSpecs.map(({ index, mods, vk }) => ({ index, mods, vk }))),
          15_000,
          signal
        )
        const parsed = JSON.parse(rawOut) as { results?: unknown }
        if (!parsed || !Array.isArray(parsed.results)) {
          throw new Error('Invalid Windows hotkey probe output')
        }
        for (const entry of parsed.results as unknown[]) {
          if (!entry || typeof entry !== 'object') continue
          const rec = entry as Record<string, unknown>
          const index = Number(rec.index)
          const status = String(rec.status ?? '')
          if (!Number.isInteger(index) || index < 0 || index >= combos.length) continue
          if (status === 'registered' || status === 'occupied' || status === 'system') {
            finalResults[index] = { combo: combos[index]!, status }
          }
        }
      }
    }

    if (finalResults.some(item => !item)) {
      throw new Error('Incomplete Windows hotkey probe receipt')
    }
    return finalResults as HotkeyProbeResult[]
  }
}
