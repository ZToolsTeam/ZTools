import fs from 'node:fs/promises'
import path from 'node:path'
import { isProtectedSystemPath } from './host-plugins/shared-utils.js'

const STORE_VERSION = 1

function normalizeForCompare(value: string, pathApi: path.PlatformPath = path): string {
  const normalized = pathApi.normalize(value)
  return normalized === pathApi.parse(normalized).root ? normalized : normalized.replace(/[\\/]+$/, '')
}
const MAX_GRANTS_PER_PLUGIN = 50
const MAX_TOTAL_PLUGINS = 256

export interface PersistedPathGrantRecord {
  readonly pluginId: string
  readonly path: string
  readonly recursive: boolean
  readonly read: boolean
  readonly write: boolean
  readonly grantedAt: number
  readonly lastUsedAt: number
}

interface PersistedStorePayload {
  version: number
  plugins: Record<string, PersistedPathGrantRecord[]>
}

export interface PersistedPathGrantStoreOptions {
  /** 持久化书签文件路径（通常位于 <dataRoot>/persisted-path-grants.json） */
  readonly filePath: string
  /** 禁止持久化授权的宿主敏感根目录（userData / dataRoot / browserProfile / installRoot） */
  readonly protectedRoots?: readonly string[]
  readonly platform?: NodeJS.Platform
  readonly maxPerPlugin?: number
  readonly now?: () => number
}

function normalizePluginId(pluginId: string): string {
  return pluginId.trim().toLowerCase()
}

function compareKey(canonicalPath: string, platform: NodeJS.Platform): string {
  const normalized = normalizeForCompare(canonicalPath, platform === 'win32' ? path.win32 : path.posix)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function keyWithinRoot(targetKey: string, rootKey: string, platform: NodeJS.Platform): boolean {
  const sep = platform === 'win32' ? '\\' : '/'
  const prefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`
  return targetKey === rootKey || targetKey.startsWith(prefix)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isDriveOrFilesystemRoot(targetPath: string, platform: NodeJS.Platform): boolean {
  const parsed = (platform === 'win32' ? path.win32 : path.posix).parse(targetPath)
  return normalizeForCompare(targetPath, platform === 'win32' ? path.win32 : path.posix) ===
    normalizeForCompare(parsed.root, platform === 'win32' ? path.win32 : path.posix)
}

/**
 * 受控的用户显式对话框授权持久化书签存储（类似 macOS Security-Scoped Bookmarks）。
 *
 * 安全约束：
 * 1. 仅记录用户通过系统文件/目录对话框显式选定并放行的规范化绝对路径；
 * 2. 严格按 pluginId 分域隔离，跨插件不可互相使用；
 * 3. 禁止持久化系统核心目录、驱动器/文件系统根目录、宿主数据与安装根目录；
 * 4. 每插件条数有上限（默认 50 条，按最近使用时间 LRU 淘汰），支持列表查询与一键清除；
 * 5. 原子落盘（临时文件 + rename），损坏文件安全忽略并重建，不阻断主流程。
 */
export class PersistedPathGrantStore {
  readonly #filePath: string
  readonly #platform: NodeJS.Platform
  readonly #maxPerPlugin: number
  readonly #now: () => number
  readonly #protectedRoots: readonly string[]
  #protectedRootKeys?: Promise<readonly string[]>
  #loaded = false
  #loadPromise?: Promise<void>
  #flushTail: Promise<void> = Promise.resolve()
  #stopped = false
  readonly #grantsByPlugin = new Map<string, PersistedPathGrantRecord[]>()

  constructor(options: PersistedPathGrantStoreOptions) {
    this.#filePath = path.resolve(options.filePath)
    this.#platform = options.platform ?? process.platform
    this.#maxPerPlugin = Math.max(1, options.maxPerPlugin ?? MAX_GRANTS_PER_PLUGIN)
    this.#now = options.now ?? Date.now
    this.#protectedRoots = options.protectedRoots ?? []
  }

  async load(): Promise<void> {
    if (this.#loaded) return
    this.#loadPromise ??= this.#loadFromDisk()
    await this.#loadPromise
  }

  async stop(): Promise<void> {
    this.#stopped = true
    await this.#flushTail.catch(() => undefined)
  }

  /** 判断某规范化路径是否允许写入持久化书签（拦截系统核心目录、盘符根与宿主自身根目录） */
  async isPersistablePath(canonicalPath: string, recursive: boolean): Promise<boolean> {
    if (!canonicalPath || canonicalPath.includes('\0') || !path.isAbsolute(canonicalPath)) return false
    if (recursive && isDriveOrFilesystemRoot(canonicalPath, this.#platform)) return false
    if (isProtectedSystemPath(canonicalPath)) return false
    const key = compareKey(canonicalPath, this.#platform)
    const protectedKeys = await this.#resolveProtectedRootKeys()
    for (const rootKey of protectedKeys) {
      // 目标落入宿主受保护根目录，或递归目录授权反向包住了宿主受保护根目录，一律拒绝持久化
      if (keyWithinRoot(key, rootKey, this.#platform)) return false
      if (recursive && keyWithinRoot(rootKey, key, this.#platform)) return false
    }
    return true
  }

  /** 记录一条由用户对话框显式授予的持久化路径书签 */
  async recordGrant(input: {
    pluginId: string
    path: string
    recursive: boolean
    read: boolean
    write: boolean
  }): Promise<boolean> {
    if (this.#stopped) return false
    const pluginKey = normalizePluginId(input.pluginId)
    if (!pluginKey || (!input.read && !input.write)) return false
    if (!(await this.isPersistablePath(input.path, input.recursive))) return false
    await this.load()

    const now = this.#now()
    const targetKey = compareKey(input.path, this.#platform)
    const existing = [...(this.#grantsByPlugin.get(pluginKey) ?? [])]
    const matchIndex = existing.findIndex(
      (item) => item.recursive === input.recursive && compareKey(item.path, this.#platform) === targetKey
    )

    let nextRecord: PersistedPathGrantRecord
    if (matchIndex >= 0) {
      const prev = existing[matchIndex]!
      nextRecord = {
        pluginId: pluginKey,
        path: input.path,
        recursive: input.recursive,
        read: prev.read || input.read,
        write: prev.write || input.write,
        grantedAt: prev.grantedAt,
        lastUsedAt: now
      }
      existing.splice(matchIndex, 1)
    } else {
      nextRecord = {
        pluginId: pluginKey,
        path: input.path,
        recursive: input.recursive,
        read: input.read,
        write: input.write,
        grantedAt: now,
        lastUsedAt: now
      }
    }

    existing.unshift(nextRecord)
    if (existing.length > this.#maxPerPlugin) {
      existing.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      existing.length = this.#maxPerPlugin
    }

    if (!this.#grantsByPlugin.has(pluginKey) && this.#grantsByPlugin.size >= MAX_TOTAL_PLUGINS) {
      const oldestPlugin = this.#grantsByPlugin.keys().next().value
      if (oldestPlugin) this.#grantsByPlugin.delete(oldestPlugin)
    }
    this.#grantsByPlugin.set(pluginKey, existing)
    this.#scheduleFlush()
    return true
  }

  /** 校验某插件是否对目标规范化路径持有匹配级别的持久化书签 */
  async matchGrant(
    pluginId: string,
    canonicalTarget: string,
    access: 'read' | 'write' | 'trash'
  ): Promise<PersistedPathGrantRecord | undefined> {
    const pluginKey = normalizePluginId(pluginId)
    if (!pluginKey) return undefined
    await this.load()

    const list = this.#grantsByPlugin.get(pluginKey)
    if (!list || list.length === 0) return undefined

    // 二次纵深防御：即使磁盘文件曾被外部修改，运行时命中前仍强制复核受保护根目录
    if (isProtectedSystemPath(canonicalTarget)) return undefined
    const targetKey = compareKey(canonicalTarget, this.#platform)
    const protectedKeys = await this.#resolveProtectedRootKeys()
    if (protectedKeys.some((rootKey) => keyWithinRoot(targetKey, rootKey, this.#platform))) {
      return undefined
    }

    for (let i = 0; i < list.length; i += 1) {
      const grant = list[i]!
      if (access === 'read' ? !grant.read : !grant.write) continue
      const grantKey = compareKey(grant.path, this.#platform)
      const matched = grant.recursive
        ? keyWithinRoot(targetKey, grantKey, this.#platform)
        : targetKey === grantKey
      if (!matched) continue

      const now = this.#now()
      // 仅在距离上次记录超过 5 分钟时更新 lastUsedAt，避免高频读操作触发磁盘写放大
      if (now - grant.lastUsedAt >= 5 * 60 * 1000) {
        const updated: PersistedPathGrantRecord = { ...grant, lastUsedAt: now }
        list[i] = updated
        this.#scheduleFlush()
        return updated
      }
      return grant
    }
    return undefined
  }

  /** 列出持久化授权书签（可按 pluginId 过滤） */
  async listGrants(pluginId?: string): Promise<PersistedPathGrantRecord[]> {
    await this.load()
    if (pluginId && pluginId.trim()) {
      return [...(this.#grantsByPlugin.get(normalizePluginId(pluginId)) ?? [])]
    }
    const all: PersistedPathGrantRecord[] = []
    for (const records of this.#grantsByPlugin.values()) {
      all.push(...records)
    }
    return all.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
  }

  /** 清除持久化授权书签（支持全清、按插件清、或按插件+路径精准清除） */
  async clearGrants(filter?: { pluginId?: string; path?: string }): Promise<number> {
    await this.load()
    let removed = 0
    const pluginKey = filter?.pluginId?.trim() ? normalizePluginId(filter.pluginId) : undefined
    const targetKey = filter?.path?.trim() ? compareKey(path.resolve(filter.path.trim()), this.#platform) : undefined

    if (!pluginKey && !targetKey) {
      for (const records of this.#grantsByPlugin.values()) removed += records.length
      this.#grantsByPlugin.clear()
    } else if (pluginKey && !targetKey) {
      removed = this.#grantsByPlugin.get(pluginKey)?.length ?? 0
      this.#grantsByPlugin.delete(pluginKey)
    } else if (pluginKey && targetKey) {
      const records = this.#grantsByPlugin.get(pluginKey)
      if (records) {
        const kept = records.filter((item) => compareKey(item.path, this.#platform) !== targetKey)
        removed = records.length - kept.length
        if (kept.length > 0) this.#grantsByPlugin.set(pluginKey, kept)
        else this.#grantsByPlugin.delete(pluginKey)
      }
    } else if (targetKey) {
      for (const [key, records] of [...this.#grantsByPlugin.entries()]) {
        const kept = records.filter((item) => compareKey(item.path, this.#platform) !== targetKey)
        removed += records.length - kept.length
        if (kept.length > 0) this.#grantsByPlugin.set(key, kept)
        else this.#grantsByPlugin.delete(key)
      }
    }

    if (removed > 0) {
      this.#scheduleFlush()
      await this.#flushTail
    }
    return removed
  }

  /** 等待挂起的磁盘写入完成（主要供测试与优雅退出使用） */
  async flush(): Promise<void> {
    await this.#flushTail
  }

  async #resolveProtectedRootKeys(): Promise<readonly string[]> {
    this.#protectedRootKeys ??= Promise.all(
      this.#protectedRoots
        .filter((root) => typeof root === 'string' && path.isAbsolute(root))
        .map(async (root) => {
          const resolved = path.resolve(root)
          const real = await fs.realpath(resolved).catch(() => resolved)
          return [compareKey(resolved, this.#platform), compareKey(real, this.#platform)]
        })
    ).then((groups) => [...new Set(groups.flat())])
    return this.#protectedRootKeys
  }

  async #loadFromDisk(): Promise<void> {
    try {
      const raw = await fs.readFile(this.#filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isPlainRecord(parsed) || parsed.version !== STORE_VERSION || !isPlainRecord(parsed.plugins)) {
        this.#loaded = true
        return
      }
      for (const [rawPluginId, rawList] of Object.entries(parsed.plugins)) {
        const pluginKey = normalizePluginId(rawPluginId)
        if (!pluginKey || !Array.isArray(rawList)) continue
        const valid: PersistedPathGrantRecord[] = []
        for (const item of rawList) {
          if (!isPlainRecord(item)) continue
          if (
            typeof item.path !== 'string' ||
            !path.isAbsolute(item.path) ||
            typeof item.recursive !== 'boolean' ||
            typeof item.read !== 'boolean' ||
            typeof item.write !== 'boolean'
          ) {
            continue
          }
          if (!(await this.isPersistablePath(item.path, item.recursive))) continue
          valid.push({
            pluginId: pluginKey,
            path: item.path,
            recursive: item.recursive,
            read: item.read,
            write: item.write,
            grantedAt: typeof item.grantedAt === 'number' && Number.isFinite(item.grantedAt) ? item.grantedAt : this.#now(),
            lastUsedAt: typeof item.lastUsedAt === 'number' && Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : this.#now()
          })
          if (valid.length >= this.#maxPerPlugin) break
        }
        if (valid.length > 0) {
          this.#grantsByPlugin.set(pluginKey, valid)
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT') {
        console.warn('[persisted-path-grants] 加载持久化路径授权书签失败，已回落为空表:', error)
      }
    } finally {
      this.#loaded = true
    }
  }

  #scheduleFlush(): void {
    if (this.#stopped) return
    this.#flushTail = this.#flushTail
      .catch(() => undefined)
      .then(async () => {
        const payload: PersistedStorePayload = {
          version: STORE_VERSION,
          plugins: Object.fromEntries(this.#grantsByPlugin.entries())
        }
        const dir = path.dirname(this.#filePath)
        await fs.mkdir(dir, { recursive: true })
        const tempPath = `${this.#filePath}.${process.pid}.${Date.now()}.tmp`
        await fs.writeFile(tempPath, JSON.stringify(payload, null, 2), 'utf8')
        try {
          await fs.rename(tempPath, this.#filePath)
        } catch (error) {
          await fs.rm(tempPath, { force: true }).catch(() => undefined)
          throw error
        }
      })
      .catch((error) => {
        console.warn('[persisted-path-grants] 保存持久化路径授权书签失败:', error)
      })
  }
}
