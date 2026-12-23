import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { FileRecord } from '../../services/sidecar-manager.js'

import { createApplicationListCache } from '../common/application-list-cache.js'

const execFileAsync = promisify(execFile)

const START_MENU_CACHE_TTL_MS = 5 * 60_000
const MAX_START_MENU_DEPTH = 4
const MAX_START_MENU_ENTRIES = 5000
const MAX_INSTALL_DIR_SCAN_ENTRIES = 120
const STORE_APPS_TIMEOUT_MS = 8_000
const STORE_APPS_MAX_BUFFER = 8 * 1024 * 1024
/** 卸载、帮助、官网之类的快捷方式不是用户要打开的程序 */
const NON_APPLICATION_SHORTCUT_RE = /uninstall|卸载|readme|帮助|\bhelp\b|website|官网|release notes/i
/** 注册表 Uninstall 里的运行库、驱动、补丁、SDK 等非桌面软件条目 */
const NON_APPLICATION_REGISTRY_NAME_RE = /uninstall|卸载|readme|帮助|\bhelp\b|website|官网|release notes|redistributable|驱动程序包|\bdriver\b|\bhotfix\b|\bsecurity update\b|\bupdate for\b|\bkb\d{5,}\b|\bwindows sdk\b|\b\.net\b.*(?:runtime|sdk|hosting|targeting)|application compatibility/i
/** 安装缓存、系统安装器与 UWP 受保护目录中的可执行文件不可直接作为桌面应用启动 */
const NON_APPLICATION_EXE_PATH_RE = /[\\/](?:package cache|windows[\\/]installer|difx|windowsapps)[\\/]/i
/** 明确的卸载/安装/维护/驱动/崩溃上报辅助程序名 */
const NON_APPLICATION_EXE_STRONG_RE = /(?:unins\d+|uninstall|uninst|maintenancetool|dpinst|msiexec|vcredist|crashreport|crashhandler)/i
/** 词边界或驼峰尾部的 Setup / Install / Installer / Updater（如 setup.exe、OneDriveSetup.exe、NPFInstall.exe） */
const NON_APPLICATION_EXE_CAMEL_RE = /(?:[A-Za-z])(?:Setup|Install|Installer|Updater)(?:$|[_\-\s.\d])/
const NON_APPLICATION_EXE_BOUNDARY_RE = /(?:^|[_\-\s.])(?:setup|install|installer|update|updater)(?:$|[_\-\s.\d])/i
/** 注册表 ReleaseType 中代表系统补丁/更新的类型 */
const REGISTRY_UPDATE_RELEASE_TYPE_RE = /update|hotfix|security/i
/** 合法的 Windows 商店 / UWP / MSIX AppUserModelID 白名单（必须含 ! 且仅含安全字符） */
const WINDOWS_STORE_APP_ID_RE = /^[A-Za-z0-9._\-!]+$/
/** Windows Shell Link (.lnk) 固定 20 字节魔数头：HeaderSize=0x4C + CLSID {00021401-0000-0000-C000-000000000046} */
const LNK_HEADER_MAGIC = Buffer.from([
  0x4c, 0x00, 0x00, 0x00,
  0x01, 0x14, 0x02, 0x00,
  0x00, 0x00, 0x00, 0x00,
  0xc0, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x46
])

export interface WindowsStoreAppEntry {
  readonly name: string
  readonly appId: string
}

export interface WindowsRegistryAppEntry {
  readonly displayName: string
  readonly displayIcon?: string
  readonly installLocation?: string
  readonly uninstallString?: string
  readonly systemComponent?: boolean
  readonly parentKeyName?: string
  readonly releaseType?: string
}

export interface ScanStartMenuOptions {
  /** 是否一并扫描桌面根目录中的程序快捷方式（默认 false 以保证单测与目录扫描隔离） */
  readonly includeDesktopApps?: boolean
  /** 桌面快捷方式目录列表（仅在 includeDesktopApps 为 true 时生效，默认取当前用户与公共桌面） */
  readonly desktopDirs?: readonly string[]
  /** 是否一并扫描 Windows 商店 / UWP / MSIX 应用（默认 false 以保证单测与目录扫描隔离） */
  readonly includeStoreApps?: boolean
  /** 是否一并扫描注册表 Uninstall 中的有效桌面应用作为兜底（默认 false 以保证单测隔离） */
  readonly includeRegistryApps?: boolean
  /** 可选注入的商店应用扫描实现（测试替身） */
  readonly listStoreApps?: () => Promise<readonly WindowsStoreAppEntry[]>
  /** 可选注入的注册表应用扫描实现（测试替身） */
  readonly listRegistryApps?: () => Promise<readonly WindowsRegistryAppEntry[]>
  /** 可选注入的 .lnk 目标解析实现（测试替身） */
  readonly readShortcutTarget?: (lnkPath: string) => Promise<string | null>
  /** 可选注入的文件存在性检测（测试替身） */
  readonly fileExists?: (targetPath: string) => boolean
  /** 可选注入的目录直属文件名列表读取（测试替身） */
  readonly listDirFiles?: (dirPath: string) => Promise<readonly string[]>
}

/** 校验 UWP / MSIX AppID 是否符合安全白名单（防命令注入） */
export function isValidWindowsStoreAppId(appId: string): boolean {
  return (
    appId.length > 0 &&
    appId.length <= 256 &&
    appId.includes('!') &&
    !appId.includes('..') &&
    WINDOWS_STORE_APP_ID_RE.test(appId)
  )
}

/**
 * 轻量解析二进制 Windows .lnk 中的 LinkInfo.LocalBasePath。
 * 非标准二进制头（如测试占位文件）或无本地路径（如网络路径 / MSI Advertised 快捷方式）返回 null。
 */
export function parseLnkLocalTarget(buf: Buffer): string | null {
  if (buf.length < 76) return null
  if (!buf.subarray(0, 20).equals(LNK_HEADER_MAGIC)) return null
  const linkFlags = buf.readUInt32LE(20)
  const hasLinkTargetIdList = (linkFlags & 0x01) !== 0
  const hasLinkInfo = (linkFlags & 0x02) !== 0
  if (!hasLinkInfo) return null

  let offset = 76
  if (hasLinkTargetIdList) {
    if (offset + 2 > buf.length) return null
    const idListSize = buf.readUInt16LE(offset)
    offset += 2 + idListSize
  }
  if (offset + 28 > buf.length) return null

  const linkInfoSize = buf.readUInt32LE(offset)
  const linkInfoHeaderSize = buf.readUInt32LE(offset + 4)
  const linkInfoFlags = buf.readUInt32LE(offset + 8)
  if (linkInfoSize < 28 || offset + linkInfoSize > buf.length) return null
  // VolumeIDAndLocalBasePath = 0x01
  if ((linkInfoFlags & 0x01) === 0) return null

  const readCStringAscii = (start: number, end: number): string | null => {
    if (start < 0 || start >= end) return ''
    let cursor = start
    while (cursor < end && buf[cursor] !== 0) {
      // ANSI LocalBasePath 使用系统本地代码页（如中文 Windows 的 GBK/CP936、日文 Shift-JIS），并非 UTF-8。
      // 遇到非 ASCII 字节时无法可靠猜解代码页，返回 null 让上层放行，避免把真实应用误判为断链。
      if (buf[cursor]! >= 0x80) return null
      cursor += 1
    }
    return buf.subarray(start, cursor).toString('ascii').trim()
  }

  const readCStringUtf16 = (start: number, end: number): string => {
    if (start < 0 || start + 2 > end) return ''
    let cursor = start
    while (cursor + 1 < end && (buf[cursor] !== 0 || buf[cursor + 1] !== 0)) cursor += 2
    return buf.subarray(start, cursor).toString('utf16le').trim()
  }

  const infoEnd = offset + linkInfoSize
  // 优先读取 Unicode 路径（LinkInfoHeaderSize >= 0x24 时包含 LocalBasePathOffsetUnicode）
  if (linkInfoHeaderSize >= 0x24 && offset + 36 <= infoEnd) {
    const localBaseUnicodeOffset = buf.readUInt32LE(offset + 28)
    if (localBaseUnicodeOffset > 0 && offset + localBaseUnicodeOffset < infoEnd) {
      const unicodePath = readCStringUtf16(offset + localBaseUnicodeOffset, infoEnd)
      if (unicodePath) return unicodePath
    }
  }

  const localBaseOffset = buf.readUInt32LE(offset + 16)
  if (localBaseOffset > 0 && offset + localBaseOffset < infoEnd) {
    const asciiPath = readCStringAscii(offset + localBaseOffset, infoEnd)
    if (asciiPath) return asciiPath
  }
  return null
}

type ElectronReadShortcutLink = (shortcutPath: string) => { target?: string }

let cachedElectronReadShortcutLink: ElectronReadShortcutLink | null | undefined

function getElectronReadShortcutLink(): ElectronReadShortcutLink | null {
  if (cachedElectronReadShortcutLink !== undefined) return cachedElectronReadShortcutLink
  if (process.platform !== 'win32' || !process.versions.electron) {
    cachedElectronReadShortcutLink = null
    return null
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronModule = require('electron') as { shell?: { readShortcutLink?: ElectronReadShortcutLink } }
    cachedElectronReadShortcutLink = typeof electronModule?.shell?.readShortcutLink === 'function'
      ? electronModule.shell.readShortcutLink.bind(electronModule.shell)
      : null
  } catch {
    cachedElectronReadShortcutLink = null
  }
  return cachedElectronReadShortcutLink
}

async function defaultReadShortcutTarget(lnkPath: string): Promise<string | null> {
  // Electron 主进程内优先调用原生 Shell API（IShellLinkW），直接获得完整 Unicode 目标路径，
  // 兼容 GBK/Shift-JIS/EUC-KR 等任意系统代码页及 >4KB 的 LinkInfo。
  const readLink = getElectronReadShortcutLink()
  if (readLink) {
    try {
      const target = readLink(lnkPath)?.target?.trim()
      return target || null
    } catch {
      // Shell API 失败时回退到安全的二进制解析
    }
  }
  try {
    const fh = await fs.promises.open(lnkPath, 'r')
    try {
      const buf = Buffer.alloc(4096)
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
      return parseLnkLocalTarget(buf.subarray(0, bytesRead))
    } finally {
      await fh.close()
    }
  } catch {
    return null
  }
}

/** 检查原始 Windows 路径中是否包含 `..` 路径穿越段（须在 normalize 折叠之前执行） */
function hasParentTraversalSegment(rawPath: string): boolean {
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath)
}

/** 规范化本地盘符路径键（小写、统一反斜杠），非法或含路径穿越时返回 null */
function normalizeWindowsLocalPathKey(rawPath: string | null | undefined): string | null {
  if (typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0') || hasParentTraversalSegment(trimmed)) return null
  if (!/^[A-Za-z]:[\\/]/.test(trimmed)) return null
  const normalized = path.win32.normalize(trimmed.replace(/\//g, '\\'))
  if (hasParentTraversalSegment(normalized)) return null
  return normalized.toLowerCase()
}

/**
 * 从注册表 DisplayIcon / UninstallString 中安全提取本地 .exe 绝对路径。
 * 支持带引号路径、末尾图标索引（如 `app.exe,0` / `"app.exe",-1`）及附带命令行参数的形式。
 */
export function extractExePathFromRegistryValue(rawValue: string | undefined): string | null {
  if (typeof rawValue !== 'string') return null
  let value = rawValue.trim()
  if (!value || value.includes('\0')) return null

  // 1. 优先提取首对引号内的路径（如 `"D:\Program Files\Weixin\Weixin.exe",0` 或 `"C:\App\uninst.exe" /S`）
  if (value.startsWith('"')) {
    const closeIdx = value.indexOf('"', 1)
    if (closeIdx > 1) {
      value = value.slice(1, closeIdx).trim()
    } else {
      value = value.slice(1).trim()
    }
  } else {
    // 去掉无引号时的图标索引后缀（如 `C:\App\foo.exe,0`）
    value = value.replace(/,\s*-?\d+\s*$/, '').trim()
    // 若后接命令行参数（如 `C:\App\uninst.exe /quiet`），截断到首个 .exe 边界
    const exeMatch = /^([A-Za-z]:[\\/][^"*?<>|\r\n]*?\.exe)(?:$|\s|,)/i.exec(value)
    if (exeMatch?.[1]) {
      value = exeMatch[1].trim()
    }
  }

  if (!/^[A-Za-z]:[\\/].+\.exe$/i.test(value) || hasParentTraversalSegment(value)) return null
  const normalized = path.win32.normalize(value.replace(/\//g, '\\'))
  if (hasParentTraversalSegment(normalized)) return null
  return normalized
}

/** 判断本地 .exe 路径是否属于安装器、卸载器、系统补丁缓存或 UWP 受保护目录 */
export function isExcludedApplicationExePath(exePath: string): boolean {
  const normalized = exePath.replace(/\//g, '\\')
  if (NON_APPLICATION_EXE_PATH_RE.test(normalized)) return true
  const baseName = path.win32.basename(normalized).replace(/\.exe$/i, '')
  if (!baseName) return true
  if (NON_APPLICATION_EXE_STRONG_RE.test(baseName)) return true
  if (NON_APPLICATION_EXE_CAMEL_RE.test(baseName)) return true
  if (NON_APPLICATION_EXE_BOUNDARY_RE.test(baseName)) return true
  return false
}

/** 将应用名或目录名归一为去掉版本号/括号修饰后的紧凑匹配串，用于 InstallLocation 匹配与注册表兜底去重 */
function compactMatchToken(raw: string): string {
  return raw
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/版本/g, ' ')
    .replace(/\b(?:v?\d+(?:\.\d+)+(?:[+-][0-9A-Za-z._-]+)?|x64|x86|64-?bit|32-?bit|version)\b/gi, ' ')
    .replace(/[^A-Za-z0-9\u4e00-\u9fff]+/g, '')
    .toLowerCase()
}

function normalizeInstallLocation(rawLocation: string | undefined): string | null {
  if (typeof rawLocation !== 'string') return null
  let cleaned = rawLocation.trim()
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1).trim()
  }
  if (!cleaned || cleaned.includes('\0') || hasParentTraversalSegment(cleaned) || !/^[A-Za-z]:[\\/]/.test(cleaned)) return null
  const normalized = path.win32.normalize(cleaned.replace(/\//g, '\\')).replace(/\\+$/, '')
  // 拒绝盘符根目录（如 `C:`），避免把整盘当成软件安装目录
  if (/^[A-Za-z]:$/.test(normalized) || hasParentTraversalSegment(normalized)) return null
  if (NON_APPLICATION_EXE_PATH_RE.test(`${normalized}\\`)) return null
  return normalized
}

async function defaultListDirFiles(dirPath: string): Promise<readonly string[]> {
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
    const files: string[] = []
    for (const ent of entries) {
      if (files.length >= MAX_INSTALL_DIR_SCAN_ENTRIES) break
      if (ent.isFile()) files.push(ent.name)
    }
    return files
  } catch {
    return []
  }
}

/** 在软件安装根目录（0 深度）中精确查找主程序 .exe，避免盲猜辅助工具 */
async function resolveExeFromInstallLocation(
  installLocation: string | undefined,
  displayName: string,
  uninstallExeKey: string | null,
  listDirFiles: (dirPath: string) => Promise<readonly string[]>
): Promise<string | null> {
  const dir = normalizeInstallLocation(installLocation)
  if (!dir) return null
  const fileNames = await listDirFiles(dir)
  if (fileNames.length === 0) return null

  const candidates: Array<{ readonly fullPath: string; readonly stemCompact: string }> = []
  for (const name of fileNames.slice(0, MAX_INSTALL_DIR_SCAN_ENTRIES)) {
    if (!/\.exe$/i.test(name)) continue
    const fullPath = path.win32.join(dir, name)
    if (isExcludedApplicationExePath(fullPath)) continue
    const key = normalizeWindowsLocalPathKey(fullPath)
    if (!key || (uninstallExeKey && key === uninstallExeKey)) continue
    candidates.push({
      fullPath,
      stemCompact: compactMatchToken(name.replace(/\.exe$/i, ''))
    })
  }
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]!.fullPath

  const dirToken = compactMatchToken(path.win32.basename(dir))
  const nameToken = compactMatchToken(displayName)
  for (const candidate of candidates) {
    if (!candidate.stemCompact) continue
    if (
      (dirToken && candidate.stemCompact === dirToken) ||
      (nameToken && candidate.stemCompact === nameToken)
    ) {
      return candidate.fullPath
    }
  }
  return null
}

function parseStoreAppsArray(raw: unknown): WindowsStoreAppEntry[] {
  if (!raw) return []
  const list = Array.isArray(raw) ? raw : [raw]
  const results: WindowsStoreAppEntry[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const name = typeof rec.Name === 'string' ? rec.Name.trim() : ''
    const appId = typeof rec.AppID === 'string' ? rec.AppID.trim() : ''
    if (name && isValidWindowsStoreAppId(appId)) {
      results.push({ name, appId })
    }
  }
  return results
}

function parseRegistryAppsArray(raw: unknown): WindowsRegistryAppEntry[] {
  if (!raw) return []
  const list = Array.isArray(raw) ? raw : [raw]
  const results: WindowsRegistryAppEntry[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const displayName = typeof rec.DisplayName === 'string' ? rec.DisplayName.trim() : ''
    if (!displayName) continue
    results.push({
      displayName,
      ...(typeof rec.DisplayIcon === 'string' && rec.DisplayIcon.trim() ? { displayIcon: rec.DisplayIcon.trim() } : {}),
      ...(typeof rec.InstallLocation === 'string' && rec.InstallLocation.trim() ? { installLocation: rec.InstallLocation.trim() } : {}),
      ...(typeof rec.UninstallString === 'string' && rec.UninstallString.trim() ? { uninstallString: rec.UninstallString.trim() } : {}),
      ...(Number(rec.SystemComponent) === 1 || rec.SystemComponent === true ? { systemComponent: true } : {}),
      ...(typeof rec.ParentKeyName === 'string' && rec.ParentKeyName.trim() ? { parentKeyName: rec.ParentKeyName.trim() } : {}),
      ...(typeof rec.ReleaseType === 'string' && rec.ReleaseType.trim() ? { releaseType: rec.ReleaseType.trim() } : {})
    })
  }
  return results
}

const REGISTRY_UNINSTALL_PS_FRAGMENT = `
  $regPaths = @(
    'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
    'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
  )
  $regApps = @(Get-ItemProperty $regPaths | Where-Object {
    $_.DisplayName -and -not $_.ParentKeyName -and $_.SystemComponent -ne 1 -and
    -not ($_.ReleaseType -match 'Update|Hotfix|Security')
  } | Select-Object DisplayName, DisplayIcon, InstallLocation, UninstallString, ReleaseType)
`

/** 通过单次轻量 PowerShell `Get-StartApps` 枚举 Windows 商店 / UWP / MSIX 应用 */
export async function listWindowsStoreApps(timeoutMs = STORE_APPS_TIMEOUT_MS): Promise<WindowsStoreAppEntry[]> {
  if (process.platform !== 'win32') return []
  const psScript = `
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $ErrorActionPreference = 'SilentlyContinue'
    $apps = @(Get-StartApps | Where-Object { $_.Name -and $_.AppID -and $_.AppID.Contains('!') } | Select-Object Name, AppID)
    ConvertTo-Json -InputObject $apps -Depth 3 -Compress
  `
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: STORE_APPS_MAX_BUFFER,
        windowsHide: true
      }
    )
    const trimmed = stdout.trim()
    if (!trimmed) return []
    return parseStoreAppsArray(JSON.parse(trimmed) as unknown)
  } catch (err) {
    console.warn('[start-menu-apps] Get-StartApps failed or timed out:', err instanceof Error ? err.message : String(err))
    return []
  }
}

/** 通过单次轻量 PowerShell 枚举 Windows 注册表 Uninstall 中的已安装桌面软件 */
export async function listWindowsRegistryApps(timeoutMs = STORE_APPS_TIMEOUT_MS): Promise<WindowsRegistryAppEntry[]> {
  if (process.platform !== 'win32') return []
  const psScript = `
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $ErrorActionPreference = 'SilentlyContinue'
    ${REGISTRY_UNINSTALL_PS_FRAGMENT}
    ConvertTo-Json -InputObject $regApps -Depth 3 -Compress
  `
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: STORE_APPS_MAX_BUFFER,
        windowsHide: true
      }
    )
    const trimmed = stdout.trim()
    if (!trimmed) return []
    return parseRegistryAppsArray(JSON.parse(trimmed) as unknown)
  } catch (err) {
    console.warn('[start-menu-apps] Registry Uninstall scan failed or timed out:', err instanceof Error ? err.message : String(err))
    return []
  }
}

/** 合并单次 PowerShell 同时读取 UWP/MSIX 与注册表 Uninstall，避免两次冷启动开销 */
async function listWindowsStoreAndRegistryApps(
  timeoutMs = STORE_APPS_TIMEOUT_MS
): Promise<{ storeApps: WindowsStoreAppEntry[]; registryApps: WindowsRegistryAppEntry[] }> {
  if (process.platform !== 'win32') return { storeApps: [], registryApps: [] }
  const psScript = `
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $ErrorActionPreference = 'SilentlyContinue'
    $storeApps = @(Get-StartApps | Where-Object { $_.Name -and $_.AppID -and $_.AppID.Contains('!') } | Select-Object Name, AppID)
    ${REGISTRY_UNINSTALL_PS_FRAGMENT}
    ConvertTo-Json -InputObject @{ storeApps = $storeApps; registryApps = $regApps } -Depth 4 -Compress
  `
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: STORE_APPS_MAX_BUFFER,
        windowsHide: true
      }
    )
    const trimmed = stdout.trim()
    if (!trimmed) return { storeApps: [], registryApps: [] }
    const parsed = JSON.parse(trimmed) as Record<string, unknown> | null
    return {
      storeApps: parseStoreAppsArray(parsed?.storeApps),
      registryApps: parseRegistryAppsArray(parsed?.registryApps)
    }
  } catch (err) {
    console.warn('[start-menu-apps] Combined store & registry scan failed or timed out:', err instanceof Error ? err.message : String(err))
    return { storeApps: [], registryApps: [] }
  }
}

/** 当前用户与所有用户的开始菜单「程序」目录（当前用户在前，同名快捷方式以它为准） */
export function windowsStartMenuDirectories(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = []
  if (env.APPDATA) dirs.push(path.win32.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
  const programData = env.ProgramData || env.PROGRAMDATA || path.win32.join(env.SystemDrive || 'C:', 'ProgramData')
  dirs.push(path.win32.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
  return dirs
}

/** 当前用户桌面（含常见 OneDrive 重定向桌面）与公共桌面目录，按优先级去重 */
export function windowsDesktopDirectories(env: NodeJS.ProcessEnv = process.env): string[] {
  const rawDirs: string[] = []
  const userProfile = env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : '')
  if (userProfile) rawDirs.push(path.win32.join(userProfile, 'Desktop'))
  if (env.OneDrive) rawDirs.push(path.win32.join(env.OneDrive, 'Desktop'))
  if (env.OneDriveConsumer) rawDirs.push(path.win32.join(env.OneDriveConsumer, 'Desktop'))
  const publicDir = env.PUBLIC || path.win32.join(env.SystemDrive || 'C:', 'Users', 'Public')
  rawDirs.push(path.win32.join(publicDir, 'Desktop'))

  const seen = new Set<string>()
  const unique: string[] = []
  for (const dir of rawDirs) {
    const normalized = path.win32.normalize(dir)
    const key = normalized.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(normalized)
    }
  }
  return unique
}

/**
 * 扫描 Windows 可启动应用：
 * 1. 开始菜单快捷方式（.lnk，递归深度 ≤ 4，当前用户优先）；
 * 2. 桌面根目录程序快捷方式（开启 includeDesktopApps 时，深度 0 且严格要求目标指向存在的非卸载 .exe）；
 * 3. Windows 商店 / UWP / MSIX 应用（开启 includeStoreApps 时，路径为 `shell:AppsFolder\<AppID>`）；
 * 4. 注册表 Uninstall 中的有效桌面应用（开启 includeRegistryApps 时，按名称 + 目标 .exe 双重去重兜底）。
 */
export async function scanStartMenuApplications(
  roots: readonly string[],
  options: ScanStartMenuOptions = {}
): Promise<FileRecord[]> {
  const apps: FileRecord[] = []
  const seenNames = new Set<string>()
  const seenCompactNames = new Set<string>()
  const seenTargets = new Set<string>()
  const readTarget = options.readShortcutTarget ?? defaultReadShortcutTarget
  const checkExists = options.fileExists ?? fs.existsSync
  const listDirFiles = options.listDirFiles ?? defaultListDirFiles

  const recordCompactName = (displayName: string): void => {
    const compact = compactMatchToken(displayName)
    if (compact) seenCompactNames.add(compact)
  }

  const recordTargetPath = (targetPath: string | null | undefined): void => {
    const key = normalizeWindowsLocalPathKey(targetPath)
    if (key && key.endsWith('.exe')) seenTargets.add(key)
  }

  // 1. 开始菜单「程序」目录（递归深度 ≤ 4）
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_START_MENU_DEPTH || apps.length >= MAX_START_MENU_ENTRIES) return
    let entries: fs.Dirent[] = []
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        await walk(fullPath, depth + 1)
        continue
      }
      if (!ent.isFile() || !/\.lnk$/i.test(ent.name)) continue
      const displayName = ent.name.replace(/\.lnk$/i, '').trim()
      const nameKey = displayName.toLowerCase()
      if (!displayName || NON_APPLICATION_SHORTCUT_RE.test(displayName) || seenNames.has(nameKey)) continue
      try {
        const stat = await fs.promises.stat(fullPath)
        // 0 字节的快捷方式必然已损坏，直接过滤
        if (stat.size <= 0) continue
        // 仅对解析出本地盘符路径的快捷方式校验目标存在性，避免误杀网络路径或 MSI 宣告式快捷方式
        const resolvedTarget = await readTarget(fullPath)
        if (resolvedTarget && /^[A-Za-z]:\\/.test(resolvedTarget) && !checkExists(resolvedTarget)) {
          continue
        }
        seenNames.add(nameKey)
        recordCompactName(displayName)
        recordTargetPath(resolvedTarget)
        apps.push({
          kind: 'application',
          display_name: displayName,
          name: ent.name,
          path: fullPath,
          is_dir: false,
          size: Number(stat.size || 0),
          mtime: Math.round(Number(stat.mtimeMs || 0)),
          acronym: '',
          pinyin: ''
        })
      } catch {
        // 快捷方式在扫描期间被删除或无权限
      }
      if (apps.length >= MAX_START_MENU_ENTRIES) return
    }
  }
  for (const root of roots) await walk(root, 0)

  // 2. 桌面根目录程序快捷方式（深度 0，严格要求目标为存在的非卸载 .exe）
  if (options.includeDesktopApps && apps.length < MAX_START_MENU_ENTRIES) {
    const desktopDirs = options.desktopDirs ?? windowsDesktopDirectories()
    for (const dir of desktopDirs) {
      if (apps.length >= MAX_START_MENU_ENTRIES) break
      let entries: fs.Dirent[] = []
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const ent of entries) {
        if (apps.length >= MAX_START_MENU_ENTRIES) break
        if (!ent.isFile() || !/\.lnk$/i.test(ent.name)) continue
        const displayName = ent.name.replace(/\.lnk$/i, '').trim()
        const nameKey = displayName.toLowerCase()
        if (!displayName || NON_APPLICATION_SHORTCUT_RE.test(displayName) || seenNames.has(nameKey)) continue
        const fullPath = path.join(dir, ent.name)
        try {
          const stat = await fs.promises.stat(fullPath)
          if (stat.size <= 0) continue
          const resolvedTarget = await readTarget(fullPath)
          // 桌面快捷方式仅收录明确指向本地 .exe 的程序，防止把桌面文档/文件夹/网址快捷方式混入应用列表
          if (
            !resolvedTarget ||
            !/^[A-Za-z]:\\.*\.exe$/i.test(resolvedTarget) ||
            isExcludedApplicationExePath(resolvedTarget) ||
            !checkExists(resolvedTarget)
          ) {
            continue
          }
          seenNames.add(nameKey)
          recordCompactName(displayName)
          recordTargetPath(resolvedTarget)
          apps.push({
            kind: 'application',
            display_name: displayName,
            name: ent.name,
            path: fullPath,
            is_dir: false,
            size: Number(stat.size || 0),
            mtime: Math.round(Number(stat.mtimeMs || 0)),
            acronym: '',
            pinyin: ''
          })
        } catch {
          // 快捷方式在扫描期间被删除或无权限
        }
      }
    }
  }

  // 3 & 4. 商店应用与注册表应用：同时开启且未注入测试替身时，合并为单次 PowerShell 调用
  let storeApps: readonly WindowsStoreAppEntry[] = []
  let registryApps: readonly WindowsRegistryAppEntry[] = []
  const needStore = Boolean(options.includeStoreApps && apps.length < MAX_START_MENU_ENTRIES)
  const needRegistry = Boolean(options.includeRegistryApps && apps.length < MAX_START_MENU_ENTRIES)

  if (needStore && needRegistry && !options.listStoreApps && !options.listRegistryApps) {
    const combined = await listWindowsStoreAndRegistryApps()
    storeApps = combined.storeApps
    registryApps = combined.registryApps
  } else {
    if (needStore) {
      const storeFetcher = options.listStoreApps ?? listWindowsStoreApps
      try {
        storeApps = await storeFetcher()
      } catch (err) {
        console.warn('[start-menu-apps] listStoreApps failed:', err instanceof Error ? err.message : String(err))
      }
    }
    if (needRegistry) {
      const registryFetcher = options.listRegistryApps ?? listWindowsRegistryApps
      try {
        registryApps = await registryFetcher()
      } catch (err) {
        console.warn('[start-menu-apps] listRegistryApps failed:', err instanceof Error ? err.message : String(err))
      }
    }
  }

  // 3. 合并 UWP / MSIX 商店应用
  for (const entry of storeApps) {
    if (apps.length >= MAX_START_MENU_ENTRIES) break
    const displayName = entry.name.trim()
    const appId = entry.appId.trim()
    const nameKey = displayName.toLowerCase()
    if (
      !displayName ||
      !isValidWindowsStoreAppId(appId) ||
      NON_APPLICATION_SHORTCUT_RE.test(displayName) ||
      seenNames.has(nameKey)
    ) {
      continue
    }
    seenNames.add(nameKey)
    recordCompactName(displayName)
    apps.push({
      kind: 'application',
      display_name: displayName,
      name: displayName,
      path: `shell:AppsFolder\\${appId}`,
      is_dir: false,
      size: 0,
      mtime: 0,
      acronym: '',
      pinyin: ''
    })
  }

  // 4. 合并注册表 Uninstall 兜底应用（名称 + 去版本号紧凑名 + 目标 .exe 路径三重去重）
  for (const entry of registryApps) {
    if (apps.length >= MAX_START_MENU_ENTRIES) break
    if (entry.systemComponent || entry.parentKeyName) continue
    if (entry.releaseType && REGISTRY_UPDATE_RELEASE_TYPE_RE.test(entry.releaseType)) continue

    const displayName = entry.displayName.trim()
    const nameKey = displayName.toLowerCase()
    const compactKey = compactMatchToken(displayName)
    if (
      !displayName ||
      NON_APPLICATION_REGISTRY_NAME_RE.test(displayName) ||
      seenNames.has(nameKey) ||
      (compactKey && seenCompactNames.has(compactKey))
    ) {
      continue
    }

    const uninstallExeKey = normalizeWindowsLocalPathKey(extractExePathFromRegistryValue(entry.uninstallString))
    let candidateExe = extractExePathFromRegistryValue(entry.displayIcon)
    if (candidateExe) {
      const iconExeKey = normalizeWindowsLocalPathKey(candidateExe)
      if (!iconExeKey || isExcludedApplicationExePath(candidateExe) || (uninstallExeKey && iconExeKey === uninstallExeKey)) {
        candidateExe = null
      }
    }
    if (!candidateExe) {
      candidateExe = await resolveExeFromInstallLocation(entry.installLocation, displayName, uninstallExeKey, listDirFiles)
    }
    if (!candidateExe || isExcludedApplicationExePath(candidateExe)) continue

    const targetKey = normalizeWindowsLocalPathKey(candidateExe)
    if (!targetKey || (uninstallExeKey && targetKey === uninstallExeKey) || seenTargets.has(targetKey)) {
      continue
    }
    if (!checkExists(candidateExe)) continue

    let size = 0
    let mtime = 0
    try {
      const stat = await fs.promises.stat(candidateExe)
      if (!stat.isFile()) continue
      size = Number(stat.size || 0)
      mtime = Math.round(Number(stat.mtimeMs || 0))
    } catch {
      // 仅在调用方显式注入了 fileExists 测试替身时放行虚拟路径；生产环境无法 stat 一律跳过
      if (!options.fileExists) continue
    }

    seenNames.add(nameKey)
    recordCompactName(displayName)
    seenTargets.add(targetKey)
    apps.push({
      kind: 'application',
      display_name: displayName,
      name: path.win32.basename(candidateExe),
      path: candidateExe,
      is_dir: false,
      size,
      mtime,
      acronym: '',
      pinyin: ''
    })
  }

  return apps
}

const startMenuApplications = createApplicationListCache({
  build: () => scanStartMenuApplications(windowsStartMenuDirectories(), {
    includeDesktopApps: true,
    desktopDirs: windowsDesktopDirectories(),
    includeStoreApps: true,
    includeRegistryApps: true
  }),
  ttlMs: START_MENU_CACHE_TTL_MS,
  watchDirs: () => [
    ...windowsStartMenuDirectories().map(dir => ({ dir, recursive: true })),
    ...windowsDesktopDirectories().map(dir => ({ dir, recursive: false }))
  ]
})

export async function getCachedStartMenuApplications(): Promise<FileRecord[]> {
  if (process.platform !== 'win32') return []
  return startMenuApplications.get()
}
