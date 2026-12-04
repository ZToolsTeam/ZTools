import fs from 'node:fs'
import path from 'node:path'

const FOUR_SEGMENT_VERSION_RE = /^\d+\.\d+\.\d+\.\d+$/
const RELEASE_VERSIONS_FILE = 'release-versions.json'

export interface ResolveRuntimeAppVersionOptions {
  /** 是否为打包态运行（打包态始终返回 packageVersion，绝不读取外部文件） */
  isPackaged: boolean
  /** 默认包版本号（通常来自 Electron app.getVersion()） */
  packageVersion: string
  /** 当前平台，默认 process.platform */
  platform?: NodeJS.Platform
  /** 应用目录路径（非打包态通常为 electron-client/，其上级为仓库根目录） */
  appPath?: string
  /** 显式指定 release-versions.json 路径（主要用于测试注入） */
  releaseVersionsPath?: string
}

function platformVersionKey(platform: NodeJS.Platform): 'windows' | 'macos' | null {
  if (platform === 'win32') return 'windows'
  if (platform === 'darwin') return 'macos'
  return null
}

function candidateReleaseVersionPaths(options: ResolveRuntimeAppVersionOptions): string[] {
  if (options.releaseVersionsPath) {
    return [path.resolve(options.releaseVersionsPath)]
  }
  const baseAppPath = options.appPath
    ? path.resolve(options.appPath)
    : path.resolve(__dirname, '../../..')
  return [
    path.resolve(baseAppPath, '..', RELEASE_VERSIONS_FILE),
    path.resolve(baseAppPath, RELEASE_VERSIONS_FILE)
  ]
}

/**
 * 解析客户端运行时版本号：
 * - 打包态（isPackaged === true）：始终返回 app.getVersion()，保持与安装包清单一致；
 * - 非打包开发态（!isPackaged）：优先读取仓库根目录 release-versions.json 中当前平台
 *   （win32 -> windows、darwin -> macos）的四段式版本号，文件缺失/损坏/字段非法时安全回退 packageVersion。
 */
export function resolveRuntimeAppVersion(options: ResolveRuntimeAppVersionOptions): string {
  const fallback = String(options.packageVersion ?? '').trim()
  if (options.isPackaged) {
    return fallback
  }
  const key = platformVersionKey(options.platform ?? process.platform)
  if (!key) {
    return fallback
  }
  for (const filePath of candidateReleaseVersionPaths(options)) {
    try {
      if (!fs.existsSync(filePath)) continue
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fallback
      }
      const value = (parsed as Record<string, unknown>)[key]
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (FOUR_SEGMENT_VERSION_RE.test(trimmed)) {
          return trimmed
        }
      }
      return fallback
    } catch {
      return fallback
    }
  }
  return fallback
}
