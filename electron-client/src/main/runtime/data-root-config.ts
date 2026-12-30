import fs from 'node:fs'
import path from 'node:path'
import { resolveRuntimePaths, type RuntimeMode, type RuntimePaths } from './runtime-paths.js'

export const DATA_ROOT_CONFIG_SCHEMA_VERSION = 1
export const DATA_ROOT_CONFIG_FILENAME = 'data-root.json'

export type DataRootSource = 'default' | 'custom' | 'portable' | 'cli'

export interface DataRootConfigFile {
  readonly schemaVersion: typeof DATA_ROOT_CONFIG_SCHEMA_VERSION
  readonly businessDataRoot: string
}

export interface DataRootInfo {
  readonly currentPath: string
  readonly configuredPath: string | null
  readonly defaultPath: string
  readonly source: DataRootSource
  readonly pendingRestart: boolean
  readonly fallbackWarning?: string | undefined
}

function normalizeComparablePath(value: string, platform = process.platform): string {
  const normalized = path.normalize(value).replace(/[\\/]+$/, '')
  const fallback = normalized || path.normalize(value)
  return platform === 'win32' ? fallback.toLowerCase() : fallback
}

function pathsEqual(a: string, b: string, platform = process.platform): boolean {
  return normalizeComparablePath(a, platform) === normalizeComparablePath(b, platform)
}

function pathsOverlap(a: string, b: string, platform = process.platform): boolean {
  const normA = normalizeComparablePath(a, platform)
  const normB = normalizeComparablePath(b, platform)
  if (normA === normB) return true
  const sep = platform === 'win32' ? '\\' : '/'
  const prefixA = normA.endsWith(sep) ? normA : `${normA}${sep}`
  const prefixB = normB.endsWith(sep) ? normB : `${normB}${sep}`
  return normA.startsWith(prefixB) || normB.startsWith(prefixA)
}

export function getDataRootConfigPath(appDataRoot: string): string {
  return path.join(appDataRoot, 'ZTools', DATA_ROOT_CONFIG_FILENAME)
}

export function getDefaultBusinessDataRoot(appDataRoot: string): string {
  return path.join(appDataRoot, 'ZTools', 'DataV2')
}

function isProtectedSystemDirectory(normalizedPath: string, platform = process.platform): boolean {
  if (platform === 'win32') {
    const lower = normalizedPath.toLowerCase().replace(/\//g, '\\')
    const protectedRoots = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
    ]
      .filter((item): item is string => Boolean(item && item.trim()))
      .map(item => path.win32.normalize(item).toLowerCase().replace(/\\+$/, ''))
    return protectedRoots.some(root => lower === root || lower.startsWith(`${root}\\`))
  }
  const lower = normalizedPath.toLowerCase().replace(/\/+$/, '')
  return (
    lower === '/system' || lower.startsWith('/system/') ||
    lower === '/usr' || lower.startsWith('/usr/') ||
    lower === '/bin' || lower.startsWith('/bin/') ||
    lower === '/sbin' || lower.startsWith('/sbin/') ||
    lower === '/library' || lower.startsWith('/library/')
  )
}

export function validateWritableDataRoot(
  rawPath: string,
  platform = process.platform,
  installRoot?: string | undefined
): { ok: true; normalizedPath: string } | { ok: false; reason: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, reason: 'Path must not be empty' }
  }
  if (rawPath.includes('\0')) {
    return { ok: false, reason: 'Path contains invalid characters' }
  }
  const trimmed = rawPath.trim()
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, reason: 'Path must be an absolute directory path' }
  }
  const normalized = path.normalize(trimmed)
  if (isProtectedSystemDirectory(normalized, platform)) {
    return { ok: false, reason: 'System protected directory is not allowed for plugin data storage' }
  }
  if (installRoot && path.isAbsolute(installRoot) && pathsOverlap(normalized, installRoot, platform)) {
    return { ok: false, reason: 'Custom data directory cannot overlap with the application install directory' }
  }
  let probeFile: string | undefined
  let createdTargetDir = false
  try {
    const existedBefore = fs.existsSync(normalized)
    if (!existedBefore) {
      fs.mkdirSync(normalized, { recursive: true })
      createdTargetDir = true
    } else {
      const lstat = fs.lstatSync(normalized)
      if (lstat.isSymbolicLink()) {
        return { ok: false, reason: 'Symbolic link directory is not allowed for plugin data storage' }
      }
    }
    const stat = fs.statSync(normalized)
    if (!stat.isDirectory()) {
      return { ok: false, reason: 'Target path is not a directory' }
    }
    if (installRoot && path.isAbsolute(installRoot) && fs.existsSync(installRoot)) {
      const realTarget = fs.realpathSync(normalized)
      const realInstall = fs.realpathSync(installRoot)
      if (pathsOverlap(realTarget, realInstall, platform)) {
        return { ok: false, reason: 'Custom data directory cannot overlap with the application install directory' }
      }
    }
    probeFile = path.join(normalized, `.ztools-write-probe-${process.pid}-${Date.now()}`)
    fs.writeFileSync(probeFile, 'ok', 'utf8')
    fs.unlinkSync(probeFile)
    return { ok: true, normalizedPath: normalized }
  } catch (error) {
    if (probeFile) {
      try { fs.unlinkSync(probeFile) } catch { /* ignore cleanup errors */ }
    }
    if (createdTargetDir) {
      try { fs.rmdirSync(normalized) } catch { /* ignore cleanup errors */ }
    }
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error)
    }
  }
}

export function readConfiguredDataRoot(appDataRoot: string, platform = process.platform): string | null {
  const configPath = getDataRootConfigPath(appDataRoot)
  try {
    if (!fs.existsSync(configPath)) return null
    if (fs.lstatSync(configPath).isSymbolicLink()) return null
    const raw = fs.readFileSync(configPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DataRootConfigFile>
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== DATA_ROOT_CONFIG_SCHEMA_VERSION ||
      typeof parsed.businessDataRoot !== 'string' ||
      !path.isAbsolute(parsed.businessDataRoot.trim())
    ) {
      return null
    }
    const normalized = path.normalize(parsed.businessDataRoot.trim())
    if (pathsEqual(normalized, getDefaultBusinessDataRoot(appDataRoot), platform)) {
      return null
    }
    return normalized
  } catch {
    return null
  }
}

export function resolveStartupCustomDataRoot(
  appDataRoot: string,
  platform = process.platform,
  installRoot?: string | undefined
): { businessDataRoot: string | null; fallbackWarning?: string } {
  const configured = readConfiguredDataRoot(appDataRoot, platform)
  if (!configured) return { businessDataRoot: null }
  const check = validateWritableDataRoot(configured, platform, installRoot)
  if (!check.ok) {
    return {
      businessDataRoot: null,
      fallbackWarning: `Configured custom data root "${configured}" is unavailable (${check.reason}); falling back to default directory`
    }
  }
  return { businessDataRoot: check.normalizedPath }
}

export function writeConfiguredDataRoot(
  appDataRoot: string,
  nextPath: string | null,
  platform = process.platform,
  installRoot?: string | undefined
): { ok: true; configuredPath: string | null } | { ok: false; reason: string } {
  const configPath = getDataRootConfigPath(appDataRoot)
  if (nextPath === null) {
    try {
      if (fs.existsSync(configPath)) fs.unlinkSync(configPath)
      return { ok: true, configuredPath: null }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }
  const check = validateWritableDataRoot(nextPath, platform, installRoot)
  if (!check.ok) return check
  // 如果用户选择的路径就是默认数据目录，等价于恢复默认，避免写入冗余 custom 配置
  const defaultPath = getDefaultBusinessDataRoot(appDataRoot)
  if (pathsEqual(check.normalizedPath, defaultPath, platform)) {
    try {
      if (fs.existsSync(configPath)) fs.unlinkSync(configPath)
      return { ok: true, configuredPath: null }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    const payload: DataRootConfigFile = {
      schemaVersion: DATA_ROOT_CONFIG_SCHEMA_VERSION,
      businessDataRoot: check.normalizedPath
    }
    const tmpPath = `${configPath}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8')
    fs.renameSync(tmpPath, configPath)
    return { ok: true, configuredPath: check.normalizedPath }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

export function buildDataRootInfo(params: {
  appDataRoot: string
  currentPath: string
  source: DataRootSource
  platform?: NodeJS.Platform | undefined
  fallbackWarning?: string | undefined
}): DataRootInfo {
  const platform = params.platform ?? process.platform
  const defaultPath = getDefaultBusinessDataRoot(params.appDataRoot)
  const configuredPath = readConfiguredDataRoot(params.appDataRoot, platform)
  const normalizedCurrent = path.normalize(params.currentPath)
  const expectedPath = params.source === 'portable' || params.source === 'cli'
    ? normalizedCurrent
    : path.normalize(configuredPath ?? defaultPath)
  return {
    currentPath: normalizedCurrent,
    configuredPath,
    defaultPath: path.normalize(defaultPath),
    source: params.source,
    pendingRestart: params.source !== 'portable' && params.source !== 'cli' && !pathsEqual(normalizedCurrent, expectedPath, platform),
    ...(params.fallbackWarning ? { fallbackWarning: params.fallbackWarning } : {})
  }
}

/**
 * 统一解析启动期运行时路径（方案 A 契约）：
 * - CLI `--data-root` 显式覆写：视为隔离测试/调试实例，`productRoot` 跟随父目录实现完全隔离；
 * - `data-root.json` 自定义目录：仅迁移 `businessDataRoot`，`productRoot` 固定在默认产品目录（`%APPDATA%/ZTools`），
 *   防止 `ElectronProfile`/`Cache`/`Logs`/`Migration` 溢出污染用户所选目录的上一级父目录，并与安装/更新/卸载器保持一致；
 * - 默认模式：使用默认 `DataV2` 与默认 `productRoot`。
 */
export function resolveStartupRuntimePaths(params: {
  mode: RuntimeMode
  appDataRoot: string
  installRoot: string
  requestedDataRoot?: string | undefined
  customBusinessDataRoot?: string | null | undefined
  ownerId?: string | undefined
}): { runtimePaths: RuntimePaths; dataRootSource: DataRootSource } {
  const defaultProductRoot = path.join(params.appDataRoot, 'ZTools')
  const defaultBusinessDataRoot = getDefaultBusinessDataRoot(params.appDataRoot)
  if (params.requestedDataRoot) {
    return {
      dataRootSource: 'cli',
      runtimePaths: resolveRuntimePaths({
        mode: params.mode,
        appDataRoot: params.appDataRoot,
        installRoot: params.installRoot,
        businessDataRoot: params.requestedDataRoot,
        productRoot: path.dirname(params.requestedDataRoot),
        ...(params.ownerId ? { ownerId: params.ownerId } : {})
      })
    }
  }
  if (params.customBusinessDataRoot) {
    return {
      dataRootSource: 'custom',
      runtimePaths: resolveRuntimePaths({
        mode: params.mode,
        appDataRoot: params.appDataRoot,
        installRoot: params.installRoot,
        businessDataRoot: params.customBusinessDataRoot,
        productRoot: defaultProductRoot,
        ...(params.ownerId ? { ownerId: params.ownerId } : {})
      })
    }
  }
  return {
    dataRootSource: 'default',
    runtimePaths: resolveRuntimePaths({
      mode: params.mode,
      appDataRoot: params.appDataRoot,
      installRoot: params.installRoot,
      businessDataRoot: defaultBusinessDataRoot,
      productRoot: defaultProductRoot,
      ...(params.ownerId ? { ownerId: params.ownerId } : {})
    })
  }
}
