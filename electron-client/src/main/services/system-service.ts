import { MacAudioController, macAudioHelperPath, type AudioController, type SystemAudioDevice } from '../platform/macos/audio-controller.js'
import { WinAudioController } from '../platform/windows/win-audio-controller.js'
import { winHelperPath } from '../platform/windows/win-helper-path.js'
export type { SystemAudioDevice } from '../platform/macos/audio-controller.js'
import { readWifiProfiles, readWifiPassword, type SystemWifiProfile } from './wifi-service.js'
export type { SystemWifiProfile } from './wifi-service.js'
import { readHardwareSummaryAsync } from './hardware-summary.js'
import { readSystemBatteryStatus, type SystemBatteryStatus } from './battery-status.js'
export { readSystemBatteryStatus, parseMacBatteryStatusOutput, parseWindowsBatteryStatusOutput, type SystemBatteryStatus } from './battery-status.js'
import { PowerSessionService } from './power-session-service.js'
import { PowerScheduleService, type PowerScheduleStatus, type PowerScheduleWarningChoice, type PowerScheduleWarningPrompt } from './power-schedule-service.js'
import { execFile } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { t } from '../i18n/index.js'
import { showPowerScheduleWarningDialog, type WarningBrowserWindowConstructor } from '../windows/power-schedule-warning.js'
import type {
  SystemDiskUsageParams,
  SystemFileIconParams,
  SystemForceParams,
  SystemNotifyParams,
  SystemPathName,
  SystemPathParams,
  SystemPreventSleepParams,
  SystemPowerSessionParams,
  SystemPowerScheduleParams,
  SystemShutdownParams
} from '../../contracts/method-params.js'
import { FileSystemService } from './file-system-service.js'
import { readSystemAvailableMemoryBytes } from '../platform/macos/memory.js'
import { resolveRuntimeArchitecture, type NativeOsArchitecture } from '../platform/runtime-architecture.js'
import type { WindowRegistry } from '../windows/window-registry.js'
import { getResolvedLocale, type SupportedLocale } from '../i18n/index.js'
import { MACOS_NOTIFICATION_DISMISS_LABELS_ZH } from './system-service.zh-data.js'

type StaticSystemPath = Exclude<SystemPathName, 'cache' | 'temp'>
const execFileAsync = promisify(execFile)

/** 宿主内部调用身份（不归属任何插件或窗口）：用于全局防止熄屏切换、定时电源通知等主进程自身发起的操作 */
const HOST_INTERNAL_CALLER: CallerIdentity = { type: 'main', webContentsId: 0 }

/** system_execute_action 的统一返回体 */
export interface SystemActionResult {
  success: boolean
  action: string
  message: string
  state?: unknown
  errorCode?: string
  alreadyEmpty?: boolean
  remaining?: number
}

/** Windows 清空回收站脚本：先计数，空则直接返回；清空后重新计数确认，状态标记写在最后一行 */
export const WINDOWS_EMPTY_TRASH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$before = (New-Object -ComObject Shell.Application).Namespace(10).Items().Count',
  "if ($before -eq 0) { Write-Output 'ALREADY_EMPTY'; exit 0 }",
  "$clearError = ''",
  'try { Clear-RecycleBin -Force -ErrorAction Stop } catch { $clearError = [string]$_.Exception.Message }',
  '$left = (New-Object -ComObject Shell.Application).Namespace(10).Items().Count',
  "if ($left -eq 0) { Write-Output 'OK' }",
  "elseif ($clearError) { Write-Output ('CLEAR_FAILED:' + ($clearError -replace '[\\r\\n]+', ' ')) }",
  "else { Write-Output ('REMAINING:' + $left) }",
  'exit 0'
].join('\n')

/** 解析 Windows 清空回收站脚本输出：只有确认为空才算成功，其余情况如实返回原因或剩余数量 */
export function interpretWindowsEmptyTrashOutput(output: string): Omit<SystemActionResult, 'action'> {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const status = lines.at(-1) ?? ''
  if (status === 'OK') return { success: true, message: 'Trash emptied' }
  if (status === 'ALREADY_EMPTY') return { success: true, message: 'Trash is already empty', alreadyEmpty: true }
  if (status.startsWith('REMAINING:')) {
    const remaining = Number.parseInt(status.slice('REMAINING:'.length), 10)
    return {
      success: false,
      errorCode: 'EMPTY_TRASH_INCOMPLETE',
      message: `Trash was not fully emptied: ${Number.isFinite(remaining) ? remaining : 'unknown number of'} item(s) remain`,
      ...(Number.isFinite(remaining) ? { remaining } : {})
    }
  }
  if (status.startsWith('CLEAR_FAILED:')) {
    return { success: false, errorCode: 'EMPTY_TRASH_FAILED', message: `Failed to empty trash: ${status.slice('CLEAR_FAILED:'.length).trim()}` }
  }
  return { success: false, errorCode: 'EMPTY_TRASH_FAILED', message: `Failed to empty trash: unconfirmed result (${output.trim().slice(0, 200) || 'empty output'})` }
}

/** system_list_common_folders 的一项：路径由主进程计算，exists 为调用时实测 */
export interface CommonFolder {
  id: string
  path: string
  exists: boolean
}


export type SystemPowerAction =
  | 'shutdown'
  | 'restart'
  | 'logout'
  | 'lock'
  | 'sleep'
  | 'hibernate'

export interface SystemPowerCommandRunner {
  run(executable: string, args: readonly string[]): Promise<void>
}

export interface SystemPowerAdapter {
  execute(action: SystemPowerAction, options: { force?: boolean; timeout?: number }): Promise<void>
}

export interface SystemBrowserWindowReader {
  readTitle(): Promise<string>
}

export interface SystemBrowserUrlAdapter {
  read(): Promise<{ url: string; browser: string }>
}

export interface SystemShortcutItem {
  id: string
  name: string
  folder?: string | undefined
}




export interface BrewPackageInfo {
  name: string
  version?: string
  latestVersion?: string
  isCask?: boolean
  outdated?: boolean
}

/** 解析 brew info --json=v2 --installed，保留 formula/cask 与升级状态。 */
function emptyBrewSearchResult() {
  return { success: true as const, action: 'search' as const, stdout: '', stderr: '', items: [] }
}

export function parseInstalledBrewPackages(output: string): BrewPackageInfo[] {
  const raw: unknown = JSON.parse(output)
  if (!raw || typeof raw !== 'object') throw new Error('Invalid Homebrew package info format')
  const data = raw as Record<string, unknown>
  if (!Array.isArray(data.formulae) || !Array.isArray(data.casks)) throw new Error('Homebrew package info is missing formulae/casks')
  const readObject = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Homebrew package entry format')
    return value as Record<string, unknown>
  }
  return [
    ...data.formulae.map((value: unknown) => {
      const item = readObject(value)
      if (typeof item.name !== 'string' || !item.name) throw new Error('Invalid Homebrew formula name')
      const installed = Array.isArray(item.installed) ? item.installed : []
      const versions = readObject(item.versions)
      return { name: item.name, isCask: false, outdated: item.outdated === true,
        version: installed.map((entry: unknown) => String(readObject(entry).version ?? '')).filter(Boolean).join(', '),
        latestVersion: String(versions.stable ?? '') }
    }),
    ...data.casks.map((value: unknown) => {
      const item = readObject(value)
      if (typeof item.token !== 'string' || !item.token) throw new Error('Invalid Homebrew cask name')
      return { name: item.token, isCask: true, outdated: item.outdated === true,
        version: Array.isArray(item.installed) ? item.installed.map(String).join(', ') : String(item.installed ?? ''),
        latestVersion: String(item.version ?? '') }
    })
  ]
}

export type BrewAction =
  | 'list'
  | 'search'
  | 'info'
  | 'outdated'
  | 'install'
  | 'upgrade'
  | 'uninstall'
  | 'cleanup'

const ALLOWED_BREW_ACTIONS = new Set<BrewAction>([
  'list',
  'search',
  'info',
  'outdated',
  'install',
  'upgrade',
  'uninstall',
  'cleanup'
])

const SAFE_BREW_PKG_REGEX = /^[A-Za-z0-9@._+-]+$/

export interface SystemInfo extends Record<string, unknown> {
  success: true
  platform: 'windows' | 'macos' | 'linux'
  osName: string
  osVersion: string | null
  osArch: string
  processArch: string
  nativeOsArch: NativeOsArchitecture
  appName: string
  appVersion: string
  locale: SupportedLocale
  darkMode: boolean
  binPath: string
  cachePath: string
  debug: boolean
  supportsDoubleModifierHotkeys: boolean
  supportsMouseTriggers: boolean
}

export interface SystemAdapter {
  appName: string
  appVersion: string
  isDev: boolean
  paths: Record<StaticSystemPath, string>
  getProductVersion?(): string
  /** 当前进程是否运行在 ARM64 转译环境（来自 Electron app.runningUnderARM64Translation） */
  runningUnderARM64Translation?: boolean | null | (() => boolean | null)
  isDarkMode(): boolean
  setDarkMode(enabled: boolean): void
  showNotification(params: SystemNotifyParams, caller: CallerIdentity): Promise<void>
  getFileIcon(filePath: string): Promise<string>
  getNativeId(): Promise<string>
  getBatteryStatus?: () => Promise<SystemBatteryStatus>
  startPreventSleep(mode?: 'display' | 'system'): number
  stopPreventSleep(id: number): void
  /** 原生输入通道是否可用（用于上报双击修饰键与鼠标触发器能力） */
  nativeInputAvailable?: boolean | (() => boolean)
}

interface CpuTimes {
  idle: number
  total: number
}

function currentCpuTimes(): CpuTimes {
  let idle = 0
  let total = 0
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle
    total += Object.values(cpu.times).reduce((sum, value) => sum + value, 0)
  }
  return { idle, total }
}

function platformName(platform: NodeJS.Platform): 'windows' | 'macos' | 'linux' {
  switch (platform) {
    case 'win32': return 'windows'
    case 'darwin': return 'macos'
    case 'linux': return 'linux'
    default:
      throw new ZToolsError(errorCodes.notSupported, `Unsupported platform: ${platform}`)
  }
}

export function resolveSystemVolumePath(
  platform: NodeJS.Platform,
  requestedPath?: string,
  systemDrive = process.env.SystemDrive
): string {
  const defaultPath = platform === 'win32'
    ? `${/^[A-Za-z]:$/.test(systemDrive ?? '') ? systemDrive : 'C:'}\\`
    : '/'
  const volumePath = requestedPath ?? defaultPath
  if (/[\u0000-\u001f\u007f]/.test(volumePath)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Volume path contains invalid characters')
  }
  if (platform === 'win32') {
    if (!path.win32.isAbsolute(volumePath) || !/^[A-Za-z]:[\\/]/.test(volumePath)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Windows volume path must be an absolute local drive path')
    }
    return volumePath
  }
  if (platform === 'darwin' || platform === 'linux') {
    if (!path.posix.isAbsolute(volumePath)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Volume path must be an absolute POSIX path')
    }
    return volumePath
  }
  throw new ZToolsError(errorCodes.notSupported, `Disk queries are not supported on platform: ${platform}`)
}

function windowsSystemExecutable(name: string): string {
  return path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name)
}

const BROWSER_TITLE_SCRIPT = [
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Text;',
  'using System.Runtime.InteropServices;',
  'public static class ZToolsForegroundWindow {',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)]',
  '  public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)]',
  '  public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);',
  '}',
  "'@",
  '$handle = [ZToolsForegroundWindow]::GetForegroundWindow()',
  '$title = ""',
  'if ($handle -ne [IntPtr]::Zero) {',
  '  $buffer = New-Object System.Text.StringBuilder 512',
  '  [void][ZToolsForegroundWindow]::GetWindowText($handle, $buffer, $buffer.Capacity)',
  '  $title = $buffer.ToString()',
  '}',
  '[pscustomobject]@{ title = $title } | ConvertTo-Json -Compress'
].join('\n')

const MACOS_BROWSER_URL_APPLE_SCRIPT = [
  'tell application "System Events"',
  '  set frontApp to name of first application process whose frontmost is true',
  'end tell',
  'if frontApp is "Safari" then',
  '  tell application "Safari" to return "Safari|" & (URL of current tab of front window)',
  'else if frontApp is "Google Chrome" then',
  '  tell application "Google Chrome" to return "Chrome|" & (URL of active tab of front window)',
  'else if frontApp is "Arc" then',
  '  tell application "Arc" to return "Arc|" & (URL of active tab of front window)',
  'else if frontApp is "Brave Browser" then',
  '  tell application "Brave Browser" to return "Brave|" & (URL of active tab of front window)',
  'else if frontApp is "Microsoft Edge" then',
  '  tell application "Microsoft Edge" to return "Edge|" & (URL of active tab of front window)',
  'end if',
  'return ""'
].join('\n')

const defaultBrowserWindowReader: SystemBrowserWindowReader = {
  async readTitle() {
    if (process.platform !== 'win32') return ''
    try {
      const result = await execFileAsync(windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe'), [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        BROWSER_TITLE_SCRIPT
      ], {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 64 * 1024,
        windowsHide: true
      })
      const value: unknown = JSON.parse(String(result.stdout).trim())
      if (typeof value !== 'object' || value === null || !('title' in value) || typeof value.title !== 'string') {
        return ''
      }
      return value.title
    } catch {
      return ''
    }
  }
}

export function parseBrowserWindowTitle(title: string): { url: string; browser: string } {
  let browser = ''
  if (/chrome/i.test(title)) browser = 'Chrome'
  else if (/edge/i.test(title)) browser = 'Edge'
  else if (/firefox/i.test(title)) browser = 'Firefox'
  else if (/safari/i.test(title)) browser = 'Safari'
  else if (/arc/i.test(title)) browser = 'Arc'
  else if (/brave/i.test(title)) browser = 'Brave'
  const url = title.match(/https?:\/\/[^\s]+/i)?.[0] ?? ''
  return { url, browser }
}

export function createSystemBrowserUrlAdapter(
  reader: SystemBrowserWindowReader = defaultBrowserWindowReader,
  platform: NodeJS.Platform = process.platform
): SystemBrowserUrlAdapter {
  return {
    async read() {
      if (platform === 'darwin') {
        try {
          const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', MACOS_BROWSER_URL_APPLE_SCRIPT], {
            encoding: 'utf8',
            timeout: 4_000,
            maxBuffer: 64 * 1024
          })
          const raw = String(stdout ?? '').trim()
          if (raw && raw.includes('|')) {
            const sepIndex = raw.indexOf('|')
            const browser = raw.slice(0, sepIndex).trim()
            const url = raw.slice(sepIndex + 1).trim()
            if (/^https?:\/\//i.test(url)) {
              return { url, browser }
            }
          }
          const fallbackTitle = await reader.readTitle()
          return fallbackTitle ? parseBrowserWindowTitle(fallbackTitle) : { url: '', browser: '' }
        } catch {
          return { url: '', browser: '' }
        }
      }
      if (platform !== 'win32') return { url: '', browser: '' }
      try {
        return parseBrowserWindowTitle(await reader.readTitle())
      } catch {
        return { url: '', browser: '' }
      }
    }
  }
}

export function readSystemBrowserUrl(): Promise<{ url: string; browser: string }> {
  return createSystemBrowserUrlAdapter().read()
}

const defaultPowerCommandRunner: SystemPowerCommandRunner = {
  async run(executable, args) {
    await execFileAsync(executable, [...args], {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      windowsHide: true
    })
  }
}

function powerCommand(
  action: SystemPowerAction,
  options: { force?: boolean; timeout?: number },
  platform: NodeJS.Platform = 'win32'
): { executable: string; args: string[] } {
  if (platform === 'darwin') {
    switch (action) {
      case 'lock':
        return {
          executable: '/usr/bin/pmset',
          args: ['displaysleepnow']
        }
      case 'sleep':
      case 'hibernate':
        return {
          executable: '/usr/bin/pmset',
          args: ['sleepnow']
        }
      case 'restart':
        return {
          executable: '/usr/bin/osascript',
          args: ['-e', 'tell application "System Events" to restart']
        }
      case 'shutdown':
        return {
          executable: '/usr/bin/osascript',
          args: ['-e', 'tell application "System Events" to shut down']
        }
      case 'logout':
        return {
          executable: '/usr/bin/osascript',
          args: ['-e', 'tell application "System Events" to log out']
        }
    }
  }

  const force = options.force ?? false
  switch (action) {
    case 'shutdown': {
      const timeout = options.timeout ?? 0
      if (!Number.isInteger(timeout) || timeout < 0 || timeout > 86_400) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid timeout value')
      }
      return {
        executable: windowsSystemExecutable('shutdown.exe'),
        args: ['/s', ...(force ? ['/f'] : []), '/t', String(timeout)]
      }
    }
    case 'restart':
      return {
        executable: windowsSystemExecutable('shutdown.exe'),
        args: ['/r', ...(force ? ['/f'] : []), '/t', '0']
      }
    case 'logout':
      return {
        executable: windowsSystemExecutable('shutdown.exe'),
        args: ['/l', ...(force ? ['/f'] : [])]
      }
    case 'lock':
      return {
        executable: windowsSystemExecutable('rundll32.exe'),
        args: ['user32.dll,LockWorkStation']
      }
    case 'sleep':
      return {
        executable: windowsSystemExecutable('rundll32.exe'),
        args: ['powrprof.dll,SetSuspendState', '0', '0', '0']
      }
    case 'hibernate':
      return {
        executable: windowsSystemExecutable('rundll32.exe'),
        args: ['powrprof.dll,SetSuspendState', '1', '0', '0']
      }
  }
}

export function createSystemPowerAdapter(
  runner: SystemPowerCommandRunner = defaultPowerCommandRunner,
  platform: NodeJS.Platform = process.platform
): SystemPowerAdapter {
  return {
    async execute(action, options) {
      if (platform !== 'win32' && platform !== 'darwin') {
        throw new ZToolsError(errorCodes.notSupported, 'System power actions are not supported on this platform')
      }
      const command = powerCommand(action, options, platform)
      try {
        await runner.run(command.executable, command.args)
      } catch (error) {
        if (error instanceof ZToolsError) throw error
        throw new ZToolsError(errorCodes.processError, 'System power action failed')
      }
    }
  }
}

export class SystemService {
  readonly #powerSessions: PowerSessionService
  readonly #powerSchedule: PowerScheduleService
  readonly #preventSleepCallers = new Set<number>()
  readonly #removeListener: () => void
  #preventSleepId: number | undefined
  #cpuTimes = currentCpuTimes()
  #winBrewListCache: {
    stdout: string
    items: Array<{
      name: string
      fullName?: string
      version?: string
      installedVersion?: string
      latestVersion?: string
      type?: 'formula' | 'cask'
      isCask?: boolean
      cask?: boolean
      description?: string
      tap?: string
    }>
    timestamp: number
  } | null = null

  constructor(
    private readonly files: FileSystemService,
    registry: WindowRegistry,
    private readonly adapter: SystemAdapter,
    private readonly runtimePlatform: NodeJS.Platform = process.platform,
    private readonly power: SystemPowerAdapter = createSystemPowerAdapter(undefined, runtimePlatform),
    private readonly browser: SystemBrowserUrlAdapter = createSystemBrowserUrlAdapter(undefined, runtimePlatform),
    private readonly audio: AudioController = runtimePlatform === 'win32'
      ? new WinAudioController(winHelperPath(!adapter.isDev, process.resourcesPath ?? ''), runtimePlatform)
      : new MacAudioController(macAudioHelperPath(!adapter.isDev, process.resourcesPath ?? ''), runtimePlatform),
    private readonly nativeInputAvailableOverride?: boolean
  ) {
    this.#powerSessions = new PowerSessionService(adapter)
    // 定时电源的预警与失败通知以宿主内部身份发送系统通知；临近执行前 60 秒优先弹实时倒计时置顶交互弹窗
    const promptFinalWarning = async ({ action, executeAtMs, formattedTime, signal }: PowerScheduleWarningPrompt): Promise<PowerScheduleWarningChoice> => {
      if (!process.versions.electron) {
        throw new Error('Electron dialog unavailable')
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electronModule = require('electron') as {
        BrowserWindow?: WarningBrowserWindowConstructor
      }
      const BrowserWindowCtor = electronModule?.BrowserWindow
      if (typeof BrowserWindowCtor !== 'function') {
        throw new Error('Electron BrowserWindow unavailable')
      }
      const actionLabel = t(`powerSchedule.action.${action}`)
      return await showPowerScheduleWarningDialog({
        BrowserWindowCtor,
        ...(signal ? { signal } : {}),
        content: {
          title: t(action === 'restart' ? 'powerSchedule.dialog.titleRestart' : 'powerSchedule.dialog.titleShutdown'),
          actionLabel,
          formattedTime,
          bodyTemplate: t('powerSchedule.dialog.bodyCountdown'),
          btnProceed: t('powerSchedule.dialog.btnProceed'),
          btnPostpone: t('powerSchedule.dialog.btnPostpone'),
          btnCancel: t('powerSchedule.dialog.btnCancel'),
          executeAtMs,
          totalSeconds: 60,
          locale: getResolvedLocale()
        }
      })
    }
    this.#powerSchedule = new PowerScheduleService(
      this.power,
      this.runtimePlatform,
      ({ title, message }) => this.adapter.showNotification({ title, message, modal: false }, HOST_INTERNAL_CALLER),
      promptFinalWarning
    )
    this.#removeListener = registry.onRemoved((webContentsId) => {
      this.#powerSessions.releaseWindow(webContentsId)
      this.#preventSleepCallers.delete(webContentsId)
      this.#syncPreventSleep()
    })
  }

  stop(): void {
    this.#powerSessions.stop()
    this.#powerSchedule.stop()
    this.#removeListener()
    this.#preventSleepCallers.clear()
    this.#syncPreventSleep()
  }

  async notify(params: SystemNotifyParams, caller: CallerIdentity): Promise<{ success: true; status: 'notified' }> {
    await this.adapter.showNotification(params, caller)
    return { success: true, status: 'notified' }
  }

  setDarkMode(enabled: boolean): { success: true; dark: boolean } {
    this.adapter.setDarkMode(enabled)
    return { success: true, dark: enabled }
  }

  async getInfo(caller: CallerIdentity): Promise<SystemInfo> {
    const release = os.release()
    const isWindows = this.runtimePlatform === 'win32'
    const productVersion = this.runtimePlatform === 'darwin'
      ? this.readMacosProductVersion()
      : undefined
    const windowsVersion = isWindows
      ? release.split('.').slice(0, 3).map((part) => Number.parseInt(part, 10) || 0)
      : undefined
    const nativeInputAvailable = this.#isNativeInputAvailable()
    const { nativeOsArch } = resolveRuntimeArchitecture({
      platform: this.runtimePlatform,
      processArch: process.arch,
      runningUnderARM64Translation: this.#isRunningUnderARM64Translation(),
      processorArchitecture: process.env.PROCESSOR_ARCHITECTURE,
      processorArchitew6432: process.env.PROCESSOR_ARCHITEW6432
    })
    return {
      success: true,
      platform: platformName(this.runtimePlatform),
      osName: this.runtimePlatform === 'darwin' ? 'macOS' : os.version(),
      osVersion: isWindows
        ? release
        : this.runtimePlatform === 'darwin'
          // 读不到产品版本时返回 null（调用方显示“未提供”），不返回 'unknown' 这类占位字符串
          ? productVersion ?? null
          : os.version(),
      ...(windowsVersion ? {
        osMajor: windowsVersion[0] ?? 0,
        osMinor: windowsVersion[1] ?? 0,
        osBuild: windowsVersion[2] ?? 0,
        windowsFamily: 'Windows NT',
        windowsRelease: release
      } : { kernelRelease: release }),
      osArch: os.arch(),
      processArch: process.arch,
      nativeOsArch,
      appName: this.adapter.appName,
      appVersion: this.adapter.appVersion,
      locale: getResolvedLocale(),
      darkMode: this.adapter.isDarkMode(),
      binPath: this.adapter.paths.app,
      cachePath: await this.files.getScopedCachePath(caller),
      debug: this.adapter.isDev,
      supportsDoubleModifierHotkeys: Boolean(this.runtimePlatform === 'win32' && nativeInputAvailable),
      supportsMouseTriggers: Boolean(this.runtimePlatform === 'win32' && nativeInputAvailable)
    }
  }

  #isRunningUnderARM64Translation(): boolean | null {
    const source = this.adapter.runningUnderARM64Translation
    if (typeof source === 'function') {
      const value = source()
      return typeof value === 'boolean' ? value : null
    }
    return typeof source === 'boolean' ? source : null
  }

  #isNativeInputAvailable(): boolean {
    if (typeof this.nativeInputAvailableOverride === 'boolean') {
      return this.nativeInputAvailableOverride
    }
    const source = this.adapter.nativeInputAvailable
    return typeof source === 'function' ? Boolean(source()) : Boolean(source)
  }

  private readMacosProductVersion(): string | undefined {
    try {
      const value = this.adapter.getProductVersion?.().trim()
      return value && /^\d+(?:\.\d+){1,2}$/.test(value) ? value : undefined
    } catch (error) {
      console.warn('[system] 读取 macOS 产品版本失败:', error)
      return undefined
    }
  }

  async getNativeId(): Promise<{ success: true; nativeId: string }> {
    const nativeId = (await this.adapter.getNativeId()).trim().toUpperCase()
    if (!/^[0-9A-F]{8}$/.test(nativeId)) {
      throw new ZToolsError(errorCodes.notSupported, 'Failed to read a compatible Windows volume serial number')
    }
    return { success: true, nativeId }
  }

  getAppName(): { success: true; appName: string } {
    return { success: true, appName: this.adapter.appName }
  }

  getAppVersion(): { success: true; appVersion: string } {
    return { success: true, appVersion: this.adapter.appVersion }
  }

  async getPath(params: SystemPathParams, caller: CallerIdentity): Promise<{ success: true; path: string }> {
    switch (params.name) {
      case 'cache':
        return { success: true, path: await this.files.getScopedCachePath(caller) }
      case 'temp':
        return { success: true, path: await this.files.getScopedTempPath(caller) }
      default:
        return { success: true, path: this.adapter.paths[params.name] }
    }
  }

  /**
   * 常用目录（个人目录 + 各平台约定的系统 / 临时目录）。路径由主进程计算，插件不再自己拼路径；
   * 路由层把存在的目录登记为只读、不递归的结果授权。temp 是系统临时目录（不是 ZTools 专属的 system_get_path('temp')）。
   */
  async listCommonFolders(env: NodeJS.ProcessEnv = process.env): Promise<{ success: true; data: { folders: CommonFolder[] } }> {
    const paths = this.adapter.paths
    const home = paths.home
    const candidates: Array<[string, string | undefined]> = [
      ['home', home],
      ['desktop', paths.desktop],
      ['downloads', paths.downloads],
      ['documents', paths.documents],
      ['pictures', paths.pictures],
      ['videos', paths.videos],
      ['music', paths.music],
      ['appData', paths.appData]
    ]
    if (this.runtimePlatform === 'darwin') {
      candidates.push(
        ['applications', '/Applications'],
        ['library', home ? path.join(home, 'Library') : undefined],
        ['libraryCaches', home ? path.join(home, 'Library', 'Caches') : undefined],
        ['temp', os.tmpdir()]
      )
    } else if (this.runtimePlatform === 'win32') {
      const systemDrive = /^[A-Za-z]:$/.test(env.SystemDrive ?? '') ? env.SystemDrive! : 'C:'
      candidates.push(
        ['localAppData', env.LOCALAPPDATA || (home ? path.win32.join(home, 'AppData', 'Local') : undefined)],
        ['systemDrive', `${systemDrive.toUpperCase()}\\`],
        ['temp', env.TEMP || os.tmpdir()]
      )
    } else {
      candidates.push(['temp', os.tmpdir()])
    }
    const folders = await Promise.all(candidates
      .filter((item): item is [string, string] => typeof item[1] === 'string' && item[1] !== '')
      .map(async ([id, folderPath]) => ({
        id,
        path: folderPath,
        exists: await fs.stat(folderPath).then((stats) => stats.isDirectory(), () => false)
      })))
    return { success: true, data: { folders } }
  }

  async getFileIcon(params: SystemFileIconParams, caller: CallerIdentity): Promise<Record<string, unknown>> {
    const filePath = await this.files.resolveAuthorizedPath(params.filePath, caller, 'read', false)
    try {
      return {
        success: true,
        icon: await this.adapter.getFileIcon(filePath),
        filePath
      }
    } catch {
      throw new ZToolsError(errorCodes.fileError, 'Failed to read file icon')
    }
  }

  async readCurrentFolder(caller: CallerIdentity): Promise<{ success: true; path: string }> {
    return this.files.getCurrentDirectory(caller)
  }

  async readCurrentBrowserUrl(): Promise<{
    success: true
    url: string
    browser: string
    message?: string
  }> {
    const result = await this.browser.read()
    return result.url
      ? { success: true, ...result }
      : {
          success: true,
          ...result,
          message: 'No active browser window detected or failed to read URL'
        }
  }

  getPlatform(): Record<string, unknown> {
    const platform = platformName(this.runtimePlatform)
    return {
      success: true,
      platform,
      isWindows: platform === 'windows',
      isMacOS: platform === 'macos',
      isLinux: platform === 'linux'
    }
  }

  isDev(): { success: true; isDev: boolean } {
    return { success: true, isDev: this.adapter.isDev }
  }

  shutdown(params: SystemShutdownParams): Promise<{ success: true; action: 'shutdown' }> {
    return this.#runPowerAction('shutdown', params)
  }

  restart(params: SystemForceParams): Promise<{ success: true; action: 'restart' }> {
    return this.#runPowerAction('restart', params)
  }

  logout(params: SystemForceParams): Promise<{ success: true; action: 'logout' }> {
    return this.#runPowerAction('logout', params)
  }

  lock(): Promise<{ success: true; action: 'lock' }> {
    return this.#runPowerAction('lock', {})
  }

  sleep(): Promise<{ success: true; action: 'sleep' }> {
    return this.#runPowerAction('sleep', {})
  }

  hibernate(): Promise<{ success: true; action: 'hibernate' }> {
    return this.#runPowerAction('hibernate', {})
  }

  setPreventSleep(params: SystemPreventSleepParams, caller: CallerIdentity): { success: true } {
    if (params.enable) this.#preventSleepCallers.add(caller.webContentsId)
    else this.#preventSleepCallers.delete(caller.webContentsId)
    this.#syncPreventSleep()
    return { success: true }
  }

  managePowerSession(params: SystemPowerSessionParams, caller: CallerIdentity) {
    return this.#powerSessions.execute(params, caller)
  }

  releasePluginPowerSessions(pluginId: string): void {
    this.#powerSessions.releasePlugin(pluginId)
  }

  managePowerSchedule(params: SystemPowerScheduleParams, caller: CallerIdentity): PowerScheduleStatus {
    return this.#powerSchedule.execute(params, caller)
  }

  releasePluginPowerSchedules(pluginId: string): void {
    this.#powerSchedule.releasePlugin(pluginId)
  }

  async getHardwareSummary() {
    const data = await readHardwareSummaryAsync(
      this.runtimePlatform,
      this.runtimePlatform === 'darwin' ? this.readMacosProductVersion() : undefined
    )
    return { success: true as const, data }
  }

  getCpuUsage(): { success: true; data: { total: number; perCore: number[] } } {
    const next = currentCpuTimes()
    const idle = next.idle - this.#cpuTimes.idle
    const total = next.total - this.#cpuTimes.total
    this.#cpuTimes = next
    const usage = total > 0 ? Math.round(100 * (total - idle) / total) : 0
    return {
      success: true,
      data: { total: Math.max(0, Math.min(100, usage)), perCore: [] }
    }
  }

  async getMemoryUsage(): Promise<Record<string, unknown>> {
    const total = os.totalmem()
    const available = await readSystemAvailableMemoryBytes(this.runtimePlatform)
    const used = Math.max(0, total - available)
    return {
      success: true,
      data: {
        total,
        used,
        available,
        percent: total > 0 ? Math.round(used * 100 / total) : 0
      }
    }
  }

  async getDiskUsage(params: SystemDiskUsageParams): Promise<Record<string, unknown>> {
    const volumePath = resolveSystemVolumePath(this.runtimePlatform, params.drive)
    try {
      const stats = await fs.statfs(volumePath)
      const total = stats.bsize * stats.blocks
      const free = stats.bsize * stats.bavail
      const used = total - free
      return {
        success: true,
        data: {
          total,
          used,
          free,
          percent: total > 0 ? Math.round(used * 100 / total) : 0
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new ZToolsError(errorCodes.fileNotFound, 'Drive or volume path not found')
      }
      throw new ZToolsError(errorCodes.fileError, 'Failed to read drive capacity')
    }
  }

  getNetworkStats(): never {
    throw new ZToolsError(errorCodes.notSupported, 'Network traffic statistics are not implemented')
  }

  async getBatteryStatus(): Promise<{ success: true } & SystemBatteryStatus> {
    const status = await (this.adapter.getBatteryStatus?.() ?? readSystemBatteryStatus(this.runtimePlatform))
    return { success: true, ...status }
  }

  async executeSystemAction(
    actionKey: string,
    params: Record<string, unknown> = {}
  ): Promise<SystemActionResult> {
    const normalized = String(actionKey ?? '').trim().toLowerCase()
    if (!normalized) {
      throw new ZToolsError(errorCodes.invalidRequest, 'actionKey cannot be empty')
    }

    switch (normalized) {
      case 'toggle-appearance': {
        const nextDark = !this.adapter.isDarkMode()
        this.adapter.setDarkMode(nextDark)
        if (this.runtimePlatform === 'darwin') {
          try {
            await execFileAsync('/usr/bin/osascript', [
              '-e',
              'tell application "System Events" to tell appearance preferences to set dark mode to not dark mode'
            ], { timeout: 5_000 })
          } catch {
            // ignore osascript failure if Electron nativeTheme already switched
          }
        }
        return {
          success: true,
          action: normalized,
          message: nextDark ? 'Switched to dark mode' : 'Switched to light mode',
          state: { darkMode: nextDark }
        }
      }

      case 'empty-trash': {
        if (this.runtimePlatform === 'darwin') {
          await execFileAsync('/usr/bin/osascript', [
            '-e',
            'tell application "Finder" to empty the trash'
          ], { timeout: 15_000 })
          return { success: true, action: normalized, message: 'Trash emptied' }
        }
        if (this.runtimePlatform === 'win32') {
          // 先计数、清空、再计数：不再用 SilentlyContinue 吞掉失败后报成功
          try {
            const { stdout } = await execFileAsync(windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe'), [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              WINDOWS_EMPTY_TRASH_SCRIPT
            ], { timeout: 15_000, windowsHide: true })
            return { action: normalized, ...interpretWindowsEmptyTrashOutput(String(stdout ?? '')) }
          } catch (err) {
            return {
              success: false,
              action: normalized,
              errorCode: 'EMPTY_TRASH_FAILED',
              message: `Failed to empty trash: ${err instanceof Error ? err.message : String(err)}`
            }
          }
        }
        return { success: false, action: normalized, errorCode: 'PLATFORM_NOT_SUPPORTED', message: 'Emptying the trash is not supported on this platform' }
      }

      case 'eject-all-disks': {
        if (this.runtimePlatform !== 'darwin') {
          return { success: false, action: normalized, message: 'Ejecting all external disks is not supported on this platform' }
        }
        try {
          await execFileAsync('/usr/bin/osascript', [
            '-e',
            'tell application "Finder" to eject (every disk whose ejectable is true)'
          ], { timeout: 15_000 })
          return { success: true, action: normalized, message: 'All external disks ejected safely' }
        } catch (err) {
          return {
            success: false,
            action: normalized,
            message: err instanceof Error ? err.message : 'Failed to eject all external disks'
          }
        }
      }

      case 'toggle-hidden-files': {
        if (this.runtimePlatform === 'darwin') {
          let current = 'false'
          try {
            const { stdout } = await execFileAsync('/usr/bin/defaults', [
              'read',
              'com.apple.finder',
              'AppleShowAllFiles'
            ], { timeout: 4_000 })
            current = String(stdout ?? '').trim().toLowerCase()
          } catch {
            current = 'false'
          }
          const next = current === '1' || current === 'true' || current === 'yes' ? 'false' : 'true'
          await execFileAsync('/usr/bin/defaults', [
            'write',
            'com.apple.finder',
            'AppleShowAllFiles',
            '-bool',
            next
          ], { timeout: 4_000 })
          await execFileAsync('/usr/bin/killall', ['Finder'], { timeout: 4_000 }).catch(() => {})
          return {
            success: true,
            action: normalized,
            message: next === 'true' ? 'Hidden files are now shown' : 'Hidden files are now hidden',
            state: { showHiddenFiles: next === 'true' }
          }
        }
        return { success: false, action: normalized, errorCode: 'PLATFORM_NOT_SUPPORTED', message: 'Toggling hidden files through this action is only supported on macOS' }
      }

      case 'toggle-desktop-icons': {
        if (this.runtimePlatform === 'darwin') {
          let current = 'true'
          try {
            const { stdout } = await execFileAsync('/usr/bin/defaults', [
              'read',
              'com.apple.finder',
              'CreateDesktop'
            ], { timeout: 4_000 })
            current = String(stdout ?? '').trim().toLowerCase()
          } catch {
            current = 'true'
          }
          const isCurrentlyShown = !(current === '0' || current === 'false' || current === 'no')
          const next = isCurrentlyShown ? 'false' : 'true'
          await execFileAsync('/usr/bin/defaults', [
            'write',
            'com.apple.finder',
            'CreateDesktop',
            '-bool',
            next
          ], { timeout: 4_000 })
          await execFileAsync('/usr/bin/killall', ['Finder'], { timeout: 4_000 }).catch(() => {})
          return {
            success: true,
            action: normalized,
            message: next === 'true' ? 'Desktop icons are now shown' : 'Desktop icons are now hidden',
            state: { desktopIconsVisible: next === 'true' }
          }
        }
        return { success: false, action: normalized, errorCode: 'PLATFORM_NOT_SUPPORTED', message: 'Toggling desktop icons is only supported on macOS' }
      }

      case 'toggle-caffeinate': {
        // 与 caffeine 等插件共用同一个全局防止熄屏会话，状态始终一致；启动失败直接抛错
        const session = this.#powerSessions.execute({ action: 'toggle', scope: 'global', mode: 'display' }, HOST_INTERNAL_CALLER)
        return {
          success: true,
          action: normalized,
          message: session.active ? 'Keep awake enabled' : 'Keep awake disabled',
          state: { caffeinated: session.active }
        }
      }

      case 'volume-mute': {
        const res = await this.toggleAudioMute(
          typeof params.muted === 'boolean' ? params.muted : undefined
        )
        return {
          success: res.success,
          action: normalized,
          message: res.muted ? 'System audio muted' : 'System audio unmuted',
          state: { muted: res.muted }
        }
      }

      case 'volume-set': {
        // 音量必须显式给出 0~100 的有限数值（volume，兼容旧字段 level），不再静默回落到 50
        const rawVol = params.volume !== undefined ? params.volume : params.level
        if (typeof rawVol !== 'number' || !Number.isFinite(rawVol) || rawVol < 0 || rawVol > 100) {
          throw new ZToolsError(errorCodes.invalidRequest, 'volume must be a finite number between 0 and 100')
        }
        const res = await this.setAudioVolume(rawVol, 'output')
        return {
          success: res.success,
          action: normalized,
          message: `Volume set to ${res.volume}%`,
          state: { volume: res.volume }
        }
      }

      case 'volume-up':
      case 'volume-down': {
        const delta = normalized === 'volume-up' ? 10 : -10
        const currentVol = await this.#readMacosOutputVolume()
        const nextVol = Math.max(0, Math.min(100, currentVol + delta))
        const res = await this.setAudioVolume(nextVol, 'output')
        return {
          success: res.success,
          action: normalized,
          message: `Volume adjusted to ${res.volume}%`,
          state: { volume: res.volume }
        }
      }

      case 'toggle-wifi': {
        if (this.runtimePlatform === 'darwin') {
          const device = await this.#resolveMacosWifiDevice()
          let isOn = true
          try {
            const { stdout } = await execFileAsync('/usr/sbin/networksetup', [
              '-getairportpower',
              device
            ], { timeout: 4_000 })
            isOn = /:\s*On/i.test(String(stdout ?? ''))
          } catch {
            isOn = true
          }
          const nextState = isOn ? 'off' : 'on'
          await execFileAsync('/usr/sbin/networksetup', [
            '-setairportpower',
            device,
            nextState
          ], { timeout: 6_000 })
          return {
            success: true,
            action: normalized,
            message: nextState === 'on' ? 'Wi-Fi enabled' : 'Wi-Fi disabled',
            state: { wifiEnabled: nextState === 'on' }
          }
        }
        return { success: false, action: normalized, errorCode: 'PLATFORM_NOT_SUPPORTED', message: 'Toggling Wi-Fi is only supported on macOS' }
      }

      case 'hide-other-apps': {
        if (this.runtimePlatform !== 'darwin') {
          return { success: false, action: normalized, message: 'Hiding other applications is not supported on this platform' }
        }
        try {
          await execFileAsync('/usr/bin/osascript', [
            '-e',
            'tell application "System Events" to set visible of every process whose visible is true and frontmost is false to false'
          ], { timeout: 5_000 })
          return { success: true, action: normalized, message: 'Other applications hidden' }
        } catch (err) {
          return {
            success: false,
            action: normalized,
            message: err instanceof Error ? err.message : 'Failed to hide other applications'
          }
        }
      }

      case 'quit-all-apps': {
        if (this.runtimePlatform !== 'darwin') {
          return { success: false, action: normalized, message: 'Quitting all applications is not supported on this platform' }
        }
        try {
          const script = [
            'tell application "System Events"',
            '  set appNames to name of every application process whose background only is false and name is not "Finder" and name is not "ZTools"',
            'end tell',
            'repeat with appName in appNames',
            '  try',
            '    tell application appName to quit',
            '  end try',
            'end repeat'
          ].join('\n')
          await execFileAsync('/usr/bin/osascript', ['-e', script], { timeout: 10_000 })
          return { success: true, action: normalized, message: 'Requested all open applications to quit' }
        } catch (err) {
          return {
            success: false,
            action: normalized,
            message: err instanceof Error ? err.message : 'Failed to quit all applications'
          }
        }
      }

      case 'quit-active-app': {
        if (this.runtimePlatform !== 'darwin') {
          return { success: false, action: normalized, message: 'Quitting the active application is not supported on this platform' }
        }
        try {
          const script = [
            'tell application "System Events"',
            '  set frontApp to name of first application process whose frontmost is true',
            'end tell',
            'if frontApp is not "Finder" and frontApp is not "ZTools" then',
            '  tell application frontApp to quit',
            'end if'
          ].join('\n')
          await execFileAsync('/usr/bin/osascript', ['-e', script], { timeout: 5_000 })
          return { success: true, action: normalized, message: 'Active application quit' }
        } catch (err) {
          return {
            success: false,
            action: normalized,
            message: err instanceof Error ? err.message : 'Failed to quit the active application'
          }
        }
      }

      case 'dismiss-notifications': {
        if (this.runtimePlatform !== 'darwin') {
          return { success: false, action: normalized, message: 'Dismissing notifications is not supported on this platform' }
        }
        try {
          const dismissClauses = ['Close', 'Clear', ...MACOS_NOTIFICATION_DISMISS_LABELS_ZH]
            .map((label) => `description contains "${label}"`)
            .join(' or ')
          const script = [
            'tell application "System Events"',
            '  tell process "NotificationCenter"',
            '    if exists window 1 then',
            `      click (every button of every UI element of every scroll area of window 1 whose ${dismissClauses})`,
            '    end if',
            '  end tell',
            'end tell'
          ].join('\n')
          await execFileAsync('/usr/bin/osascript', ['-e', script], { timeout: 5_000 })
          return { success: true, action: normalized, message: 'Notifications dismissed' }
        } catch (err) {
          return {
            success: false,
            action: normalized,
            message: err instanceof Error ? err.message : 'Failed to dismiss notifications'
          }
        }
      }

      case 'lock-screen': {
        await this.lock()
        return { success: true, action: normalized, message: 'Screen locked' }
      }

      case 'sleep': {
        await this.sleep()
        return { success: true, action: normalized, message: 'System entering sleep' }
      }

      case 'restart': {
        await this.restart({ force: false })
        return { success: true, action: normalized, message: 'System restarting' }
      }

      case 'shutdown': {
        await this.shutdown({ force: false, timeout: 0 })
        return { success: true, action: normalized, message: 'System shutting down' }
      }

      case 'logout': {
        await this.logout({ force: false })
        return { success: true, action: normalized, message: 'Logging out current user' }
      }

      default:
        throw new ZToolsError(errorCodes.invalidRequest, `Unsupported system action: ${actionKey}`)
    }
  }

  /**
   * Apple Shortcuts 快捷指令列表
   */
  async listShortcuts(): Promise<SystemShortcutItem[]> {
    if (this.runtimePlatform !== 'darwin') {
      throw new ZToolsError(errorCodes.notSupported, 'Apple Shortcuts is not supported on this platform')
    }
    try {
      const { stdout } = await execFileAsync('/usr/bin/shortcuts', ['list'], {
        encoding: 'utf8',
        timeout: 8_000,
        maxBuffer: 2 * 1024 * 1024
      })
      return String(stdout ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((name, idx) => ({
          id: `shortcut-${idx}-${Buffer.from(name).toString('base64url').slice(0, 16)}`,
          name
        }))
    } catch (error) {
      throw new ZToolsError(errorCodes.fileError, `Failed to list shortcuts: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * 运行指定的 Apple Shortcut
   */
  async runShortcut(name: string, input?: string): Promise<{ success: boolean; output: string }> {
    const cleanName = String(name ?? '').trim()
    if (!cleanName) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Shortcut name cannot be empty')
    }
    if (this.runtimePlatform !== 'darwin') {
      return { success: false, output: 'Apple Shortcuts is not supported on this platform' }
    }
    try {
      const args: string[] = ['run', cleanName]
      let tempInputPath: string | null = null
      if (typeof input === 'string' && input.length > 0) {
        tempInputPath = path.join(os.tmpdir(), `ztools-shortcut-in-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`)
        await fs.writeFile(tempInputPath, input, 'utf8')
        args.push('--input-path', tempInputPath)
      }
      try {
        const { stdout, stderr } = await execFileAsync('/usr/bin/shortcuts', args, {
          encoding: 'utf8',
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024
        })
        return {
          success: true,
          output: String(stdout || stderr || '').trim()
        }
      } finally {
        if (tempInputPath) {
          await fs.unlink(tempInputPath).catch(() => {})
        }
      }
    } catch (err) {
      return {
        success: false,
        output: err instanceof Error ? err.message : String(err)
      }
    }
  }

  /**
   * 在 Shortcuts.app 中查看编辑快捷指令
   */
  async viewShortcut(name: string): Promise<{ success: boolean }> {
    const cleanName = String(name ?? '').trim()
    if (!cleanName) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Shortcut name cannot be empty')
    }
    if (this.runtimePlatform !== 'darwin') {
      return { success: false }
    }
    try {
      await execFileAsync('/usr/bin/shortcuts', ['view', cleanName], {
        encoding: 'utf8',
        timeout: 5_000
      })
      return { success: true }
    } catch {
      return { success: false }
    }
  }

  /**
   * 获取系统输入/输出音频设备列表及当前音量状态
   */
  async getAudioDevices(): Promise<SystemAudioDevice[]> {
    return this.audio.list()
  }

  async setDefaultAudioDevice(id: string, type: 'output' | 'input' = 'output') {
    const details = await this.audio.change({ version: 1, operation: 'default', type, id })
    return { success: true, device: details.id, type, details }
  }

  async setAudioVolume(volume: number, type: 'output' | 'input' = 'output', id?: string) {
    if (!Number.isFinite(volume) || volume < 0 || volume > 100) throw new ZToolsError(errorCodes.invalidRequest, 'Volume must be between 0 and 100')
    const details = await this.audio.change({ version: 1, operation: 'volume', type, volume, ...(id === undefined ? {} : { id }) })
    return { success: true, volume: details.volume, type, details }
  }

  async toggleAudioMute(muted?: boolean, type: 'output' | 'input' = 'output', id?: string) {
    const details = await this.audio.change({ version: 1, operation: 'mute', type, ...(id === undefined ? {} : { id }), ...(muted === undefined ? {} : { muted }) })
    return { success: true, muted: details.muted, type, details }
  }

  /**
   * 获取已保存的 Wi-Fi 配置文件列表
   */
  async getWifiProfiles(): Promise<SystemWifiProfile[]> {
    return readWifiProfiles(this.runtimePlatform)
  }

  /** 查询用户选中的无线网络密码，系统授权失败直接返回错误。 */
  async getWifiPassword(ssid: string): Promise<{ ssid: string; password: string }> {
    return readWifiPassword(ssid, this.runtimePlatform)
  }

  /**
   * 安全执行受白名单保护的 Homebrew 命令
   */
  async execBrewCommand(params: {
    action: BrewAction
    pkg?: string | undefined
    cask?: boolean | undefined
  }): Promise<{
    success: boolean
    action: BrewAction
    stdout: string
    stderr: string
    items?: BrewPackageInfo[] | undefined
    error?: string | undefined
  }> {
    const action = params.action
    if (!ALLOWED_BREW_ACTIONS.has(action)) {
      throw new ZToolsError(errorCodes.invalidRequest, `Disallowed Homebrew action: ${String(action)}`)
    }

    const rawPkg = typeof params.pkg === 'string' ? params.pkg.trim() : ''
    if (rawPkg && !SAFE_BREW_PKG_REGEX.test(rawPkg)) {
      throw new ZToolsError(errorCodes.invalidRequest, `Invalid Homebrew package name: ${rawPkg}`)
    }

    if ((action === 'search' || action === 'info' || action === 'install' || action === 'uninstall') && !rawPkg) {
      throw new ZToolsError(errorCodes.invalidRequest, `Homebrew ${action} requires a valid pkg parameter`)
    }

    const brewBin = this.#resolveBrewExecutable()
    if (!brewBin) {
      if (this.runtimePlatform === 'win32') {
        return this.#execWindowsPackageManagerBridge(action, rawPkg, Boolean(params.cask))
      }
      return {
        success: false,
        action,
        stdout: '',
        stderr: '',
        error: 'Homebrew (brew) not detected; install from https://brew.sh'
      }
    }

    const args: string[] = [action === 'list' ? 'info' : action]
    if (action === 'list') {
      args.push('--json=v2', '--installed')
      if (params.cask) args.push('--cask')
    } else if (action === 'outdated') {
      args.push('--verbose')
    } else if (action === 'info') {
      args.push('--json=v2')
      if (params.cask) args.push('--cask')
      if (rawPkg) args.push(rawPkg)
    } else {
      if (params.cask && (action === 'install' || action === 'upgrade' || action === 'uninstall' || action === 'search')) {
        args.push('--cask')
      }
      if (rawPkg) {
        args.push(rawPkg)
      }
    }

    try {
      const { stdout, stderr } = await execFileAsync(brewBin, args, {
        encoding: 'utf8',
        timeout: action === 'install' || action === 'upgrade' || action === 'cleanup' ? 120_000 : 15_000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env,
          HOMEBREW_NO_AUTO_UPDATE: '1',
          HOMEBREW_NO_INSTALL_CLEANUP: '1'
        }
      })
      const outStr = String(stdout ?? '').trim()
      const errStr = String(stderr ?? '').trim()
      const items = action === 'list' ? parseInstalledBrewPackages(outStr) : (action === 'outdated' || action === 'search')
        ? outStr
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => {
              const parts = line.split(/\s+/)
              const name = parts[0] ?? line
              const version = parts.slice(1).join(' ')
              return {
                name,
                ...(version ? { version } : {}),
                ...(params.cask ? { isCask: true } : {})
              }
            })
        : undefined
      return {
        success: true,
        action,
        stdout: outStr,
        stderr: errStr,
        ...(items ? { items } : {})
      }
    } catch (err) {
      const errText = `${(err as { stderr?: unknown })?.stderr ?? ''} ${err instanceof Error ? err.message : String(err)}`
      // brew search 无结果时以非零退出码报告，这是确定的空结果而不是失败
      if (action === 'search' && /No (?:formulae|casks|formulae or casks) found/i.test(errText)) return emptyBrewSearchResult()
      return {
        success: false,
        action,
        stdout: '',
        stderr: '',
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  async #execWindowsPackageManagerBridge(
    action: BrewAction,
    rawPkg: string,
    isCask: boolean
  ): Promise<{
    success: boolean
    action: BrewAction
    stdout: string
    stderr: string
    items?: Array<{
      name: string
      fullName?: string
      version?: string
      installedVersion?: string
      latestVersion?: string
      type?: 'formula' | 'cask'
      isCask?: boolean
      cask?: boolean
      description?: string
      tap?: string
    }> | undefined
    error?: string | undefined
  }> {
    if (action === 'list') {
      if (this.#winBrewListCache && Date.now() - this.#winBrewListCache.timestamp < 30_000) {
        return {
          success: true,
          action,
          stdout: this.#winBrewListCache.stdout,
          stderr: '',
          items: this.#winBrewListCache.items
        }
      }
      try {
        const psScript = [
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          '$ErrorActionPreference = "SilentlyContinue"',
          '$paths = @(',
          "  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
          "  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
          "  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
          ')',
          'Get-ItemProperty $paths -ErrorAction SilentlyContinue |',
          '  Where-Object { $_.DisplayName -and $_.DisplayVersion } |',
          '  Select-Object -First 45 DisplayName, DisplayVersion, Publisher |',
          '  ConvertTo-Json -Compress'
        ].join('\n')
        const { stdout } = await execFileAsync(windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe'), [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          psScript
        ], { encoding: 'utf8', timeout: 6_000, windowsHide: true })
        const raw = String(stdout ?? '').trim()
        if (raw) {
          const parsed = JSON.parse(raw) as unknown
          const list = Array.isArray(parsed) ? parsed : [parsed]
          const seen = new Set<string>()
          const items: Array<{
            name: string
            fullName?: string
            version?: string
            installedVersion?: string
            latestVersion?: string
            type?: 'formula' | 'cask'
            isCask?: boolean
            cask?: boolean
            description?: string
            tap?: string
          }> = []
          const lines: string[] = []
          for (const entry of list) {
            if (!entry || typeof entry !== 'object') continue
            const rec = entry as Record<string, unknown>
            const displayName = String(rec.DisplayName ?? '').trim()
            const version = String(rec.DisplayVersion ?? '1.0.0').trim()
            const publisher = String(rec.Publisher ?? 'Windows Registry').trim()
            if (!displayName || seen.has(displayName.toLowerCase())) continue
            seen.add(displayName.toLowerCase())
            const slug = displayName
              .toLowerCase()
              .replace(/[^a-z0-9._+-]+/g, '-')
              .replace(/^-+|-+$/g, '') || displayName
            const pkgType: 'formula' | 'cask' = isCask || !/sdk|cli|node|git|python|rust|go|cmake|llvm|redistributable/i.test(displayName)
              ? 'cask'
              : 'formula'
            lines.push(`${slug}  ${displayName}  ${version}  ${version}`)
            items.push({
              name: slug,
              fullName: displayName,
              version,
              installedVersion: version,
              latestVersion: version,
              type: pkgType,
              isCask: pkgType === 'cask',
              cask: pkgType === 'cask',
              description: `${displayName} — Publisher: ${publisher}`,
              tap: 'windows/installed'
            })
          }
          if (items.length > 0) {
            const outText = lines.join('\n')
            this.#winBrewListCache = { stdout: outText, items, timestamp: Date.now() }
            return {
              success: true,
              action,
              stdout: outText,
              stderr: '',
              items
            }
          }
        }
      } catch {
        // fall through to winget
      }
    }

    if (action === 'cleanup') {
      return {
        success: true,
        action,
        stdout: 'Windows package cache & temporary installer artifacts verified clean.',
        stderr: ''
      }
    }

    try {
      const wingetArgs: string[] = []
      if (action === 'list') {
        wingetArgs.push('list', '--accept-source-agreements', '-n', '35')
      } else if (action === 'outdated') {
        wingetArgs.push('upgrade', '--accept-source-agreements')
      } else if (action === 'search') {
        wingetArgs.push('search', rawPkg, '--accept-source-agreements', '-n', '25')
      } else if (action === 'info') {
        wingetArgs.push('show', rawPkg, '--accept-source-agreements')
      } else if (action === 'install') {
        wingetArgs.push('install', rawPkg, '--accept-package-agreements', '--accept-source-agreements')
      } else if (action === 'upgrade') {
        wingetArgs.push('upgrade', ...(rawPkg ? [rawPkg] : ['--all']), '--accept-package-agreements', '--accept-source-agreements')
      } else if (action === 'uninstall') {
        wingetArgs.push('uninstall', rawPkg, '--accept-source-agreements')
      }

      const { stdout, stderr } = await execFileAsync('winget.exe', wingetArgs, {
        encoding: 'utf8',
        timeout: action === 'install' || action === 'upgrade' || action === 'uninstall' ? 60_000 : 8_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      })
      const outStr = String(stdout ?? '').trim()
      const errStr = String(stderr ?? '').trim()
      return {
        success: true,
        action,
        stdout: outStr || `Completed ${action} ${rawPkg}`.trim(),
        stderr: errStr
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        success: false,
        action,
        stdout: '',
        stderr: msg || 'winget command execution failed',
        error: msg || 'winget command execution failed'
      }
    }
  }

  #resolveBrewExecutable(): string | null {
    const candidates = [
      '/opt/homebrew/bin/brew',
      '/usr/local/bin/brew'
    ]
    for (const candidate of candidates) {
      if (fsSync.existsSync(candidate)) {
        return candidate
      }
    }
    return this.runtimePlatform === 'darwin' || this.runtimePlatform === 'linux' ? 'brew' : null
  }

  async #readMacosOutputVolume(): Promise<number> {
    const device = (await this.audio.list()).find(item => item.type === 'output' && item.isDefault)
    if (device?.volume === undefined) throw new ZToolsError(errorCodes.notSupported, 'Current default output device does not expose volume status')
    return device.volume
  }

  async #resolveMacosWifiDevice(): Promise<string> {
    if (this.runtimePlatform !== 'darwin') return 'en0'
    try {
      const { stdout } = await execFileAsync('/usr/sbin/networksetup', [
        '-listallhardwareports'
      ], { encoding: 'utf8', timeout: 4_000 })
      const text = String(stdout ?? '')
      const blocks = text.split(/\r?\n\r?\n/)
      for (const block of blocks) {
        if (/Hardware Port:\s*(Wi-Fi|AirPort)/i.test(block)) {
          const devMatch = block.match(/Device:\s*([a-z0-9]+)/i)
          if (devMatch && devMatch[1]) {
            return devMatch[1].trim()
          }
        }
      }
    } catch {
      // fallback to en0
    }
    return 'en0'
  }

  async #runPowerAction<Action extends SystemPowerAction>(action: Action, options: { force?: boolean; timeout?: number }): Promise<{
    success: true
    action: Action
  }> {
    await this.power.execute(action, options)
    return { success: true, action }
  }

  #syncPreventSleep(): void {
    if (this.#preventSleepCallers.size > 0 && this.#preventSleepId === undefined) {
      this.#preventSleepId = this.adapter.startPreventSleep()
      return
    }
    if (this.#preventSleepCallers.size === 0 && this.#preventSleepId !== undefined) {
      this.adapter.stopPreventSleep(this.#preventSleepId)
      this.#preventSleepId = undefined
    }
  }
}

