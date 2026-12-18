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
const STORE_APPS_TIMEOUT_MS = 6_000
const STORE_APPS_MAX_BUFFER = 4 * 1024 * 1024
/** 卸载、帮助、官网之类的快捷方式不是用户要打开的程序 */
const NON_APPLICATION_SHORTCUT_RE = /uninstall|卸载|readme|帮助|\bhelp\b|website|官网|release notes/i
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

export interface ScanStartMenuOptions {
  /** 是否一并扫描 Windows 商店 / UWP / MSIX 应用（默认 false 以保证单测与目录扫描隔离） */
  readonly includeStoreApps?: boolean
  /** 可选注入的商店应用扫描实现（测试替身） */
  readonly listStoreApps?: () => Promise<readonly WindowsStoreAppEntry[]>
  /** 可选注入的 .lnk 目标解析实现（测试替身） */
  readonly readShortcutTarget?: (lnkPath: string) => Promise<string | null>
  /** 可选注入的文件存在性检测（测试替身） */
  readonly fileExists?: (targetPath: string) => boolean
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

  const readCStringAscii = (start: number, end: number): string => {
    if (start < 0 || start >= end) return ''
    let cursor = start
    while (cursor < end && buf[cursor] !== 0) cursor += 1
    return buf.subarray(start, cursor).toString('utf8').trim()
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

async function defaultReadShortcutTarget(lnkPath: string): Promise<string | null> {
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

/** 通过单次轻量 PowerShell `Get-StartApps` 枚举 Windows 商店 / UWP / MSIX 应用 */
export async function listWindowsStoreApps(timeoutMs = STORE_APPS_TIMEOUT_MS): Promise<WindowsStoreAppEntry[]> {
  if (process.platform !== 'win32') return []
  const psScript = `
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $ErrorActionPreference = 'SilentlyContinue'
    $apps = @(Get-StartApps | Where-Object { $_.Name -and $_.AppID -and $_.AppID.Contains('!') } | Select-Object Name, AppID)
    ConvertTo-Json -InputObject $apps -Compress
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
    const parsed: unknown = JSON.parse(trimmed)
    const list = Array.isArray(parsed) ? parsed : [parsed]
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
  } catch (err) {
    console.warn('[start-menu-apps] Get-StartApps failed or timed out:', err instanceof Error ? err.message : String(err))
    return []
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

/**
 * 扫描开始菜单里的程序快捷方式（.lnk），过滤明显损坏或目标已失效的 .lnk；
 * 开启 includeStoreApps 时额外合并 Windows 商店（UWP / MSIX）应用（路径为 `shell:AppsFolder\<AppID>`）。
 * 显示名取快捷方式文件名或商店应用名，同名的只保留先找到的一个。
 */
export async function scanStartMenuApplications(
  roots: readonly string[],
  options: ScanStartMenuOptions = {}
): Promise<FileRecord[]> {
  const apps: FileRecord[] = []
  const seenNames = new Set<string>()
  const readTarget = options.readShortcutTarget ?? defaultReadShortcutTarget
  const checkExists = options.fileExists ?? fs.existsSync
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

  if (options.includeStoreApps && apps.length < MAX_START_MENU_ENTRIES) {
    const storeFetcher = options.listStoreApps ?? listWindowsStoreApps
    let storeApps: readonly WindowsStoreAppEntry[] = []
    try {
      storeApps = await storeFetcher()
    } catch (err) {
      console.warn('[start-menu-apps] listStoreApps failed:', err instanceof Error ? err.message : String(err))
    }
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
  }
  return apps
}

const startMenuApplications = createApplicationListCache({
  build: () => scanStartMenuApplications(windowsStartMenuDirectories(), { includeStoreApps: true }),
  ttlMs: START_MENU_CACHE_TTL_MS,
  watchDirs: windowsStartMenuDirectories,
  recursiveWatch: true
})

export async function getCachedStartMenuApplications(): Promise<FileRecord[]> {
  if (process.platform !== 'win32') return []
  return startMenuApplications.get()
}
