/**
 * ZTools Screenshots Service (M1.5-14)
 * 
 * 本地化工程改造：
 * - 深度适配 Windows 默认截图存储路径（`Pictures/Screenshots`、`OneDrive/Pictures/Screenshots` 以及微信/QQ截图目录）；
 * - 极速流式扫描、文件排序与元数据提取；
 * - 支持最新截图一键回贴到当前活动应用（Paste to Active App）；
 * - 置顶标记、搜索过滤与废纸篓安全移除。
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { shell } from 'electron'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { getResolvedLocale } from '../i18n/index.js'

function _screenshotText(zh: string, en: string): string {
  return getResolvedLocale() === 'zh-CN' ? zh : en
}

export interface ScreenshotRecord {
  readonly id: string
  readonly filename: string
  readonly path: string
  readonly size: number
  readonly createdAt: number
  readonly modifiedAt: number
  readonly pinned: boolean
  readonly isOnlineOnly?: boolean
}

export interface ScreenshotSearchOptions {
  query?: string
  limit?: number
  pinnedFirst?: boolean
  dateStart?: number
  dateEnd?: number
}

export type ScreenshotThumbnailer = (
  filePath: string,
  maxSize: number
) => Promise<string | null> | string | null

export interface ScreenshotsServiceOptions {
  searchDirectories?: readonly string[]
  /** ZTools 自身持久化截图目录（如 <dataRoot>/Screenshots），自动纳入默认扫描目录 */
  appScreenshotsDir?: string
  maxScanLimit?: number
  /** 移入废纸篓 / 回收站；默认用 Electron shell.trashItem（测试可注入） */
  trashItem?: (filePath: string) => Promise<void>
  /** 图片缩略图生成器（依赖 Electron nativeImage，由路由层或测试注入） */
  thumbnailer?: ScreenshotThumbnailer
}

/** 扫描时跳过的目录（无权限、不是文件夹等），message 为给用户看的中文原因 */
export interface ScreenshotScanFailure {
  readonly path: string
  readonly code: string
  readonly hostCode?: string
  readonly message: string
}

/** screenshots_scan 的返回：screenshots 为截图列表；failedDirs 为跳过的目录及原因（全部成功时为空数组） */
export interface ScreenshotScanReport {
  readonly screenshots: readonly ScreenshotRecord[]
  readonly failedDirs: readonly ScreenshotScanFailure[]
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.webp', '.heic', '.tiff'])
const MACOS_DESKTOP_SCREENSHOT_NAME_RE = /^(screen\s*shot|screenshot|截屏|屏幕截图|cleanshot|ishot|xnip|snipaste)/i
const DEFAULT_THUMBNAIL_MAX_SIZE = 128
const MIN_THUMBNAIL_MAX_SIZE = 32
const MAX_THUMBNAIL_MAX_SIZE = 256
const MAX_THUMBNAIL_CACHE_ENTRIES = 300

function screenshotReadError(error: unknown, target: string, kind: 'directory' | 'file'): ZToolsError {
  if (error instanceof ZToolsError) return error
  const hostCode = (error as NodeJS.ErrnoException)?.code
  const denied = hostCode === 'EACCES' || hostCode === 'EPERM'
  const kindZh = kind === 'directory' ? _screenshotText('目录', 'directory') : _screenshotText('文件', 'file')
  const reason = denied
    ? _screenshotText('没有访问权限', 'permission denied')
    : hostCode === 'ENOTDIR'
      ? _screenshotText('路径不是文件夹', 'path is not a directory')
      : _screenshotText('读取失败，请重试', 'read failed, please retry')
  const name = path.basename(target)
  return new ZToolsError(
    denied ? errorCodes.permissionDenied : errorCodes.fileError,
    _screenshotText(
      `无法读取截图${kindZh}“${name}”：${reason}`,
      `Failed to read screenshot ${kind} "${name}": ${reason}`
    ),
    { ...(hostCode ? { hostCode } : {}), path: target }
  )
}

/** 截图 id：完整路径的 SHA-256 前 24 位十六进制，同目录不同文件不会撞 id */
export function screenshotIdForPath(fullPath: string): string {
  return `screenshot-${createHash('sha256').update(fullPath).digest('hex').slice(0, 24)}`
}

export interface PasteLatestCallbackResult {
  /** 是否已自动粘贴到前台应用；false 表示只复制到了剪贴板 */
  pasted: boolean
}

export interface PasteLatestResult {
  success: boolean
  screenshot?: ScreenshotRecord
  copied?: boolean
  pasted?: boolean
  code?: string
  message?: string
}

export class ScreenshotsService {
  private customSearchDirs: string[] = []
  private readonly appScreenshotsDir: string | undefined
  private readonly pinnedPaths = new Set<string>()
  private cache: ScreenshotRecord[] = []
  private cacheFailures: ScreenshotScanFailure[] = []
  private lastScanTime = 0
  private readonly trashItemImpl: ((filePath: string) => Promise<void>) | undefined
  private thumbnailer: ScreenshotThumbnailer | undefined
  private readonly thumbnailCache = new Map<string, string>()
  private readonly cacheTtlMs = 5000 // 5秒轻量缓存

  constructor(options: ScreenshotsServiceOptions = {}) {
    if (options.searchDirectories) {
      this.customSearchDirs = [...options.searchDirectories]
    }
    this.appScreenshotsDir = typeof options.appScreenshotsDir === 'string' && options.appScreenshotsDir.trim()
      ? path.resolve(options.appScreenshotsDir.trim())
      : undefined
    this.trashItemImpl = options.trashItem
    this.thumbnailer = options.thumbnailer
  }

  /**
   * 注入图片缩略图生成器（依赖 Electron nativeImage，由路由层提供）。
   */
  public useThumbnailer(thumbnailer: ScreenshotThumbnailer | undefined): void {
    this.thumbnailer = thumbnailer
    if (!thumbnailer) {
      this.thumbnailCache.clear()
    }
  }

  /**
   * 生成单张截图的轻量缩略图 DataURL；文件不存在、非常规文件或缩略图生成失败时返回 null。
   */
  public async getThumbnail(filePath: string, maxSize = DEFAULT_THUMBNAIL_MAX_SIZE): Promise<string | null> {
    if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
      return null
    }
    if (!this.thumbnailer) return null

    const clampedSize = Math.min(
      MAX_THUMBNAIL_MAX_SIZE,
      Math.max(MIN_THUMBNAIL_MAX_SIZE, Math.round(Number(maxSize) || DEFAULT_THUMBNAIL_MAX_SIZE))
    )
    const resolvedPath = path.resolve(filePath)

    let stat: fs.Stats
    try {
      stat = await fs.promises.lstat(resolvedPath)
    } catch {
      this.evictThumbnailCacheForPath(resolvedPath)
      return null
    }
    if (!stat.isFile() || stat.size <= 0) {
      this.evictThumbnailCacheForPath(resolvedPath)
      return null
    }

    const cacheKey = `${resolvedPath}|${stat.mtimeMs}|${stat.size}|${clampedSize}`
    const cached = this.thumbnailCache.get(cacheKey)
    if (cached) {
      // 刷新 LRU 顺序
      this.thumbnailCache.delete(cacheKey)
      this.thumbnailCache.set(cacheKey, cached)
      return cached
    }

    try {
      const dataUrl = await this.thumbnailer(resolvedPath, clampedSize)
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
        return null
      }
      if (this.thumbnailCache.size >= MAX_THUMBNAIL_CACHE_ENTRIES) {
        const oldestKey = this.thumbnailCache.keys().next().value
        if (oldestKey !== undefined) {
          this.thumbnailCache.delete(oldestKey)
        }
      }
      this.thumbnailCache.set(cacheKey, dataUrl)
      return dataUrl
    } catch {
      return null
    }
  }

  /**
   * 批量生成截图缩略图；单张失败只将该路径置为 null，不影响同批其它条目。
   */
  public async getThumbnails(
    filePaths: readonly string[],
    maxSize = DEFAULT_THUMBNAIL_MAX_SIZE
  ): Promise<Record<string, string | null>> {
    const result: Record<string, string | null> = {}
    for (const rawPath of filePaths) {
      if (typeof rawPath !== 'string' || !rawPath) continue
      if (rawPath in result) continue
      result[rawPath] = await this.getThumbnail(rawPath, maxSize)
    }
    return result
  }

  private evictThumbnailCacheForPath(resolvedPath: string): void {
    const prefix = `${resolvedPath}|`
    for (const key of this.thumbnailCache.keys()) {
      if (key.startsWith(prefix)) {
        this.thumbnailCache.delete(key)
      }
    }
  }

  /**
   * 立即失效扫描缓存（如刚完成区域截图落盘时调用，避免 5 秒缓存屏蔽新文件）
   */
  public invalidateCache(): void {
    this.cache = []
    this.cacheFailures = []
    this.lastScanTime = 0
  }

  /**
   * 获取默认截图探测目录
   */
  public getDefaultLocations(): readonly string[] {
    const locations: string[] = []
    const home = process.env.USERPROFILE || process.env.HOME || os.homedir() || ''

    // 优先纳入 ZTools 自身持久化截图目录（如 DataV2/Screenshots），确保区域截图刷新与重启后持续可查可删
    if (this.appScreenshotsDir && fs.existsSync(this.appScreenshotsDir)) {
      locations.push(this.appScreenshotsDir)
    }

    if (process.platform === 'darwin') {
      try {
        const customLoc = execFileSync('/usr/bin/defaults', [
          'read',
          'com.apple.screencapture',
          'location'
        ], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
        if (customLoc) {
          const resolved = customLoc.startsWith('~') && home
            ? path.join(home, customLoc.slice(1))
            : customLoc
          if (fs.existsSync(resolved) && !locations.includes(resolved)) {
            locations.push(resolved)
          }
        }
      } catch {
        // 未自定义 com.apple.screencapture location 时使用默认目录
      }

      if (home) {
        const desktopDir = path.join(home, 'Desktop')
        if (fs.existsSync(desktopDir) && !locations.includes(desktopDir)) {
          locations.push(desktopDir)
        }
        const macScreenshots = path.join(home, 'Pictures', 'Screenshots')
        if (fs.existsSync(macScreenshots) && !locations.includes(macScreenshots)) {
          locations.push(macScreenshots)
        }
      }
      return locations
    }

    if (home) {
      // 1. Windows 标准截图目录 Win + PrtScn
      const winScreenshots = path.join(home, 'Pictures', 'Screenshots')
      if (fs.existsSync(winScreenshots)) {
        locations.push(winScreenshots)
      }

      // 2. OneDrive 同步截图目录
      const oneDriveScreenshots = path.join(home, 'OneDrive', 'Pictures', 'Screenshots')
      if (fs.existsSync(oneDriveScreenshots)) {
        locations.push(oneDriveScreenshots)
      }

      // 3. 图片主目录
      const pictures = path.join(home, 'Pictures')
      if (fs.existsSync(pictures) && !locations.includes(pictures)) {
        locations.push(pictures)
      }
    }

    return locations
  }

  public setSearchDirectories(dirs: readonly string[]): void {
    this.customSearchDirs = [...dirs]
    this.cache = []
    this.cacheFailures = []
    this.lastScanTime = 0
  }

  /**
   * 扫描并返回截图列表与跳过的目录（screenshots_scan 使用）。
   * 某个目录不可读（如 macOS 未允许访问桌面）只跳过该目录并在 failedDirs 里说明原因；
   * 所有目录都失败且一张截图也没找到时整体失败（错误信息逐个列出目录与原因）。
   */
  public scanScreenshotsReport(forceRefresh = false): ScreenshotScanReport {
    const screenshots = this.scanScreenshots(forceRefresh)
    return { screenshots, failedDirs: [...this.cacheFailures] }
  }

  /**
   * 扫描目录获取所有截图文件；跳过的目录见 scanScreenshotsReport
   */
  public scanScreenshots(forceRefresh = false): readonly ScreenshotRecord[] {
    const now = Date.now()
    if (!forceRefresh && this.cache.length > 0 && now - this.lastScanTime < this.cacheTtlMs) {
      return this.cache
    }

    const usingCustomDirs = this.customSearchDirs.length > 0
    const dirsToScan = usingCustomDirs
      ? this.customSearchDirs
      : this.getDefaultLocations()

    const home = process.env.USERPROFILE || process.env.HOME || os.homedir() || ''
    const macDesktopDir = process.platform === 'darwin' && home ? path.resolve(home, 'Desktop') : ''

    const records: ScreenshotRecord[] = []
    const seenPaths = new Set<string>()
    const failures: ScreenshotScanFailure[] = []
    const failedPaths = new Set<string>()
    let readableDirs = 0
    let unreadableDirs = 0
    const recordFailure = (error: ZToolsError, target: string) => {
      if (failedPaths.has(target)) return
      failedPaths.add(target)
      const hostCode = error.details?.hostCode
      failures.push({
        path: target,
        code: error.code,
        ...(typeof hostCode === 'string' ? { hostCode } : {}),
        message: error.message
      })
    }

    const addFileRecord = (fullPath: string, filename: string) => {
      if (seenPaths.has(fullPath)) return
      seenPaths.add(fullPath)
      try {
        const stat = fs.statSync(fullPath)
        if (!stat.isFile()) return
        records.push({
          id: screenshotIdForPath(fullPath),
          filename,
          path: fullPath,
          size: stat.size,
          createdAt: stat.birthtimeMs || stat.mtimeMs,
          modifiedAt: stat.mtimeMs,
          pinned: this.pinnedPaths.has(fullPath)
        })
      } catch (error) {
        // 扫描期间被移走的文件可以跳过；其余读取失败记到所在目录的失败原因里，不能冒充不存在，也不拖垮其它目录。
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
        const dir = path.dirname(fullPath)
        recordFailure(screenshotReadError(error, dir, 'directory'), dir)
      }
    }

    for (const dir of dirsToScan) {
      try {
        const isMacDesktop = !usingCustomDirs && macDesktopDir && path.resolve(dir) === macDesktopDir
        const entries = fs.readdirSync(dir, { withFileTypes: true })
        readableDirs += 1
        for (const entry of entries) {
          if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase()
            if (IMAGE_EXTENSIONS.has(ext)) {
              if (isMacDesktop && !MACOS_DESKTOP_SCREENSHOT_NAME_RE.test(entry.name)) {
                continue
              }
              const fullPath = path.join(dir, entry.name)
              addFileRecord(fullPath, entry.name)
            }
          }
        }
      } catch (error) {
        // 尚未创建或已移除的可选目录不含截图；其余失败（无权限、不是文件夹等）跳过该目录并记下原因交给界面显示。
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          unreadableDirs += 1
          recordFailure(screenshotReadError(error, dir, 'directory'), dir)
        }
      }
    }

    // macOS Spotlight 元数据 kMDItemIsScreenCapture == 1 补充探测
    if (process.platform === 'darwin' && !usingCustomDirs) {
      try {
        const stdout = execFileSync('/usr/bin/mdfind', ['kMDItemIsScreenCapture == 1'], {
          encoding: 'utf8',
          timeout: 2000,
          maxBuffer: 2 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'ignore']
        })
        const lines = String(stdout ?? '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 150)
        for (const filePath of lines) {
          const ext = path.extname(filePath).toLowerCase()
          if (IMAGE_EXTENSIONS.has(ext)) {
            addFileRecord(filePath, path.basename(filePath))
          }
        }
      } catch (error) {
        // Spotlight 本身是可选来源；已找到文件的读取失败在 addFileRecord 里记入 failedDirs
        console.warn('[ScreenshotsService] Spotlight 查询不可用:', error)
      }
    }

    // 没有一个目录能读、也没有找到任何截图：整体失败（保留上次缓存），错误信息逐个列出目录与原因
    if (unreadableDirs > 0 && readableDirs === 0 && records.length === 0) {
      const allDenied = failures.every((failure) => failure.code === errorCodes.permissionDenied)
      throw new ZToolsError(
        allDenied ? errorCodes.permissionDenied : errorCodes.fileError,
        failures.length === 1
          ? failures[0]!.message
          : _screenshotText(
              `所有截图目录都无法读取：${failures.map((failure) => failure.message).join('；')}`,
              `Failed to read all screenshot directories: ${failures.map((failure) => failure.message).join('; ')}`
            )
      )
    }

    // 默认按修改时间降序排序
    records.sort((a, b) => b.modifiedAt - a.modifiedAt)
    this.cache = records
    this.cacheFailures = failures
    this.lastScanTime = now
    return this.cache
  }

  /**
   * 搜索截图记录
   */
  public searchScreenshots(options: ScreenshotSearchOptions = {}): readonly ScreenshotRecord[] {
    const all = this.scanScreenshots()
    const rawQuery = (options.query || '').trim().toLowerCase()
    const limit = options.limit && options.limit > 0 ? options.limit : 100
    const pinnedFirst = options.pinnedFirst !== false

    let filtered = all

    if (rawQuery) {
      filtered = filtered.filter(item => item.filename.toLowerCase().includes(rawQuery) || item.path.toLowerCase().includes(rawQuery))
    }

    if (options.dateStart) {
      filtered = filtered.filter(item => item.modifiedAt >= options.dateStart!)
    }

    if (options.dateEnd) {
      filtered = filtered.filter(item => item.modifiedAt <= options.dateEnd!)
    }

    if (pinnedFirst) {
      filtered = [...filtered].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return b.modifiedAt - a.modifiedAt
      })
    }

    return filtered.slice(0, limit)
  }

  /**
   * 获取最新拍摄的一张截图
   */
  public getLatestScreenshot(): ScreenshotRecord | null {
    const all = this.scanScreenshots(true)
    return all.length > 0 ? (all[0] ?? null) : null
  }

  /**
   * 校验调用方传入的路径必须是宿主扫描到的截图（先查缓存，未命中再强制重扫一次），
   * 返回扫描记录；其余路径（任意文件、../ 穿越、目录内的符号链接等）一律拒绝。
   */
  public async resolveScannedScreenshot(filePath: unknown): Promise<ScreenshotRecord> {
    if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid screenshot path')
    }
    const candidates = new Set<string>([path.resolve(filePath)])
    try {
      candidates.add(await fs.promises.realpath(filePath))
    } catch {
      // 文件不存在时只按规范化路径匹配
    }
    const find = (records: readonly ScreenshotRecord[]) =>
      records.find((item) => candidates.has(path.resolve(item.path)))
    const target = find(this.cache) ?? find(this.scanScreenshots(true))
    if (!target) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Only files from the scanned screenshots list can be accessed')
    }
    let isRegularFile = false
    try {
      isRegularFile = (await fs.promises.lstat(target.path)).isFile()
    } catch {
      this.cache = this.cache.filter((item) => item.path !== target.path)
      throw new ZToolsError(errorCodes.fileError, `File does not exist: ${target.path}`)
    }
    if (!isRegularFile) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Only regular files from the scanned screenshots list can be accessed')
    }
    return target
  }

  /**
   * 置顶/取消置顶截图
   */
  public pinScreenshot(filePath: string): boolean {
    if (!filePath) return false
    this.pinnedPaths.add(filePath)
    this.cache = this.cache.map(item => item.path === filePath ? { ...item, pinned: true } : item)
    return true
  }

  public unpinScreenshot(filePath: string): boolean {
    if (!filePath) return false
    this.pinnedPaths.delete(filePath)
    this.cache = this.cache.map(item => item.path === filePath ? { ...item, pinned: false } : item)
    return true
  }

  public togglePin(filePath: string): boolean {
    if (this.pinnedPaths.has(filePath)) {
      this.unpinScreenshot(filePath)
      return false
    } else {
      this.pinScreenshot(filePath)
      return true
    }
  }

  /**
   * 删除截图（移至废纸篓）
   */
  public async deleteScreenshot(filePath: string): Promise<boolean> {
    if (!filePath || !fs.existsSync(filePath)) {
      const displayTarget = filePath ? path.basename(filePath) : _screenshotText('（空路径）', '(empty path)')
      throw new ZToolsError(
        errorCodes.fileError,
        _screenshotText(`截图文件不存在：${displayTarget}`, `Screenshot file does not exist: ${displayTarget}`),
        { path: filePath }
      )
    }
    const name = path.basename(filePath)
    const trashName = process.platform === 'darwin'
      ? _screenshotText('废纸篓', 'Trash')
      : _screenshotText('回收站', 'Recycle Bin')
    const trash = this.trashItemImpl
      ?? (shell && typeof shell.trashItem === 'function' ? (target: string) => shell.trashItem(target) : undefined)

    try {
      if (trash) {
        await trash(filePath)
      } else {
        await fs.promises.unlink(filePath)
      }
    } catch (err) {
      const hostCode = (err as NodeJS.ErrnoException)?.code
      const denied = hostCode === 'EACCES' || hostCode === 'EPERM'
      const detail = err instanceof Error && err.message ? err.message : String(err)
      const reason = denied
        ? _screenshotText('没有访问权限', 'permission denied')
        : hostCode === 'EBUSY'
          ? _screenshotText('文件正被其它程序占用', 'file is in use by another process')
          : detail
      throw new ZToolsError(
        denied ? errorCodes.permissionDenied : errorCodes.fileError,
        trash
          ? _screenshotText(`无法将截图“${name}”移到${trashName}：${reason}`, `Failed to move screenshot "${name}" to ${trashName}: ${reason}`)
          : _screenshotText(`无法删除截图“${name}”：${reason}`, `Failed to delete screenshot "${name}": ${reason}`),
        { path: filePath, ...(typeof hostCode === 'string' ? { hostCode } : {}) }
      )
    }

    this.cache = this.cache.filter(item => item.path !== filePath)
    this.pinnedPaths.delete(filePath)
    this.evictThumbnailCacheForPath(path.resolve(filePath))
    return true
  }

  /**
   * 一键回贴最新截图 (Paste Latest Screenshot)
   * pasteCallback 负责把图片写入剪贴板并尽量粘贴到前台应用；没有回调时如实返回不支持。
   */
  public async pasteLatestScreenshot(
    pasteCallback?: (filePath: string) => Promise<PasteLatestCallbackResult> | PasteLatestCallbackResult
  ): Promise<PasteLatestResult> {
    const latest = this.getLatestScreenshot()
    if (!latest) {
      return {
        success: false,
        code: 'NO_SCREENSHOTS',
        message: _screenshotText('未找到近期截图', 'No recent screenshots found')
      }
    }

    if (!pasteCallback) {
      return {
        success: false,
        code: errorCodes.notSupported,
        screenshot: latest,
        message: _screenshotText('当前环境不支持回贴截图', 'Pasting screenshots is not supported in this environment')
      }
    }

    let pasted = false
    try {
      pasted = Boolean((await pasteCallback(latest.path))?.pasted)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      return {
        success: false,
        code: err instanceof ZToolsError ? err.code : errorCodes.clipboardError,
        screenshot: latest,
        copied: false,
        pasted: false,
        message: _screenshotText(`复制截图失败: ${detail}`, `Failed to copy screenshot: ${detail}`)
      }
    }

    const pasteKey = process.platform === 'darwin' ? '⌘V' : 'Ctrl+V'
    return {
      success: true,
      screenshot: latest,
      copied: true,
      pasted,
      message: pasted
        ? _screenshotText(`已粘贴最新截图: ${latest.filename}`, `Pasted latest screenshot: ${latest.filename}`)
        : _screenshotText(
            `已复制最新截图: ${latest.filename}，请按 ${pasteKey} 粘贴`,
            `Copied latest screenshot: ${latest.filename}. Press ${pasteKey} to paste`
          )
    }
  }
}
