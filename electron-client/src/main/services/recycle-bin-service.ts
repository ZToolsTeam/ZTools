import { randomBytes } from 'node:crypto'
import { constants as fsConstants, type Dirent, type Stats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type {
  SystemListRecycleBinParams,
  SystemRestoreRecycleItemParams
} from '../../contracts/method-params.js'
import type { WindowRegistry } from '../windows/window-registry.js'
import type { FileSystemService } from './file-system-service.js'
import { listSystemVolumes, type SystemVolumeSnapshot } from './volume-service.js'

/** Windows FILETIME 纪元（1601-01-01）与 Unix 纪元（1970-01-01）的 100ns 差值 */
const FILETIME_EPOCH_DIFF_100NS = 116444736000000000n
const TICKS_PER_MS = 10000n
/** 合理时间上限（2200-01-01 UTC） */
const MAX_REASONABLE_UNIX_MS = Date.UTC(2200, 0, 1)

/** v1 路径区固定最大 UTF-16 code unit 数量（MAX_PATH = 260，对应 520 字节） */
const V1_MAX_PATH_CHARS = 260
/** v2 变长路径最大允许 UTF-16 code unit 数量（NTFS 扩展路径上限 32768） */
const V2_MAX_PATH_CHARS = 32768

/** 单次扫描与单窗口保留的恢复令牌安全上限 */
const MAX_ITEMS_PER_SCAN = 5000
const MAX_TOKENS_PER_WINDOW = 5000
/** 恢复令牌有效期：30 分钟 */
const RESTORE_TOKEN_TTL_MS = 30 * 60 * 1000
/** 单个 $I 元数据文件最大读取字节数（128 KiB） */
const MAX_INFO_FILE_BYTES = 128 * 1024
/** 目录递归恢复安全上限，防止超深目录树或海量小文件耗尽资源 */
const MAX_RESTORE_DEPTH = 64
const MAX_RESTORE_ENTRIES = 20_000
/** 重名自动编号最大尝试次数 */
const MAX_COLLISION_ATTEMPTS = 10_000
/** 清洗后文件名最大长度 */
const MAX_SAFE_FILENAME_LENGTH = 200

const SID_DIR_PATTERN = /^S-1-/i
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export interface ParsedWindowsRecycleInfoSuccess {
  ok: true
  headerVersion: 1 | 2
  originalSizeBytes: number
  deletedAtMs: number
  originalPath: string
  originalName: string
}

export interface ParsedWindowsRecycleInfoFailure {
  ok: false
  errorCode:
    | 'INVALID_INPUT'
    | 'TRUNCATED_HEADER'
    | 'UNSUPPORTED_VERSION'
    | 'INVALID_PATH_LENGTH'
    | 'CORRUPT_PATH'
  error: string
}

export type ParsedWindowsRecycleInfo =
  | ParsedWindowsRecycleInfoSuccess
  | ParsedWindowsRecycleInfoFailure

export interface RecycleBinItem {
  id: string
  sourceDrive: string
  dataPath: string
  infoPath?: string
  name: string
  originalPath?: string
  sizeBytes: number
  deletedAtMs: number
  modifiedAtMs: number
  isDirectory: boolean
  metadataStatus: 'parsed' | 'raw'
  restoreToken: string
}

export interface RecycleBinListData {
  items: RecycleBinItem[]
  inaccessibleSids: string[]
  scannedDrives: string[]
  readSuccessDrives: string[]
}

export interface RecycleBinRestoreData {
  restoredPath: string
  sizeBytes: number
}

export interface RecycleBinServiceOptions {
  /** 卷枚举依赖（默认调用真实 listSystemVolumes('win32')） */
  listVolumes?: () => Promise<SystemVolumeSnapshot>
  /** 运行平台覆盖（仅用于测试） */
  platform?: NodeJS.Platform
  /** 时钟函数覆盖（仅用于测试） */
  now?: () => number
  /** 自定义盘符对应的 $Recycle.Bin 根目录路径（仅用于测试） */
  resolveRecycleRoot?: (drive: string) => string
}

interface RestoreTokenRecord {
  readonly token: string
  readonly webContentsId: number
  readonly ownerPluginId: string | undefined
  readonly dataPath: string
  readonly isDirectory: boolean
  readonly suggestedName: string
  readonly expiresAt: number
}

/**
 * 将 Windows FILETIME（自 1601-01-01 起的 100ns 计数）转换为 Unix 毫秒时间戳。
 * 非法或越界值返回 0，不编造伪时间。
 */
function filetimeToUnixMs(filetime: bigint): number {
  if (filetime <= FILETIME_EPOCH_DIFF_100NS) {
    return 0
  }
  const unixMsBig = (filetime - FILETIME_EPOCH_DIFF_100NS) / TICKS_PER_MS
  if (unixMsBig <= 0n || unixMsBig > BigInt(MAX_REASONABLE_UNIX_MS)) {
    return 0
  }
  return Number(unixMsBig)
}

/**
 * 从小端 UTF-16LE 缓冲区解码字符串，遇到首个 NUL（0x0000）停止。
 */
function decodeUtf16LeUntilNul(view: DataView, byteOffset: number, charCount: number): string {
  const units: number[] = []
  for (let index = 0; index < charCount; index += 1) {
    const codeUnit = view.getUint16(byteOffset + index * 2, true)
    if (codeUnit === 0) break
    units.push(codeUnit)
  }
  // 分块解码，防止超长路径触发参数栈溢出
  let result = ''
  const chunkSize = 4096
  for (let index = 0; index < units.length; index += chunkSize) {
    result += String.fromCharCode(...units.slice(index, index + chunkSize))
  }
  return result
}

/**
 * 解析 Windows `$Recycle.Bin\<SID>\$I*` 二进制元数据文件头。
 * 支持 v1（24 字节头 + 固定 520 字节 UTF-16LE 路径）与 v2（28 字节头含 pathLen + 动态 UTF-16LE 路径）。
 * 越界、版本不支持或路径损坏时返回 `{ ok: false }`。
 */
export function parseWindowsRecycleInfoBuffer(bytes: Uint8Array): ParsedWindowsRecycleInfo {
  if (!(bytes instanceof Uint8Array)) {
    return { ok: false, errorCode: 'INVALID_INPUT', error: 'Expected Uint8Array for $I metadata' }
  }
  if (bytes.byteLength < 26) {
    return {
      ok: false,
      errorCode: 'TRUNCATED_HEADER',
      error: `Recycle Bin $I header too short (${bytes.byteLength} bytes)`
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const version = view.getBigUint64(0, true)
  const rawSize = view.getBigUint64(8, true)
  const rawFiletime = view.getBigUint64(16, true)

  if (rawSize > BigInt(Number.MAX_SAFE_INTEGER)) {
    return {
      ok: false,
      errorCode: 'CORRUPT_PATH',
      error: 'Original file size in $I header exceeds safe integer range'
    }
  }

  const originalSizeBytes = Number(rawSize)
  const deletedAtMs = filetimeToUnixMs(rawFiletime)

  let headerVersion: 1 | 2
  let originalPath = ''

  if (version === 1n) {
    headerVersion = 1
    const availableChars = Math.floor((bytes.byteLength - 24) / 2)
    if (availableChars < 1) {
      return {
        ok: false,
        errorCode: 'TRUNCATED_HEADER',
        error: 'v1 $I file missing UTF-16LE path payload'
      }
    }
    const charsToRead = Math.min(V1_MAX_PATH_CHARS, availableChars)
    originalPath = decodeUtf16LeUntilNul(view, 24, charsToRead)
  } else if (version === 2n) {
    headerVersion = 2
    if (bytes.byteLength < 30) {
      return {
        ok: false,
        errorCode: 'TRUNCATED_HEADER',
        error: `v2 $I header truncated (${bytes.byteLength} bytes)`
      }
    }
    const pathCharLen = view.getUint32(24, true)
    if (pathCharLen < 1 || pathCharLen > V2_MAX_PATH_CHARS) {
      return {
        ok: false,
        errorCode: 'INVALID_PATH_LENGTH',
        error: `v2 $I path length out of range: ${pathCharLen}`
      }
    }
    const requiredBytes = 28 + pathCharLen * 2
    if (requiredBytes > bytes.byteLength) {
      return {
        ok: false,
        errorCode: 'TRUNCATED_HEADER',
        error: `v2 $I payload truncated: expected ${requiredBytes} bytes, got ${bytes.byteLength}`
      }
    }
    originalPath = decodeUtf16LeUntilNul(view, 28, pathCharLen)
  } else {
    return {
      ok: false,
      errorCode: 'UNSUPPORTED_VERSION',
      error: `Unsupported $I header version: ${version.toString()}`
    }
  }

  const normalizedPath = originalPath.trim()
  if (!normalizedPath || /[\u0000-\u001f]/.test(normalizedPath)) {
    return {
      ok: false,
      errorCode: 'CORRUPT_PATH',
      error: 'Decoded original path in $I metadata is empty or contains control characters'
    }
  }

  const segments = normalizedPath.split(/[\\/]+/).filter(Boolean)
  const originalName = segments.length > 0 ? segments[segments.length - 1]! : normalizedPath

  return {
    ok: true,
    headerVersion,
    originalSizeBytes,
    deletedAtMs,
    originalPath: normalizedPath,
    originalName
  }
}

/** 提取规范大写单字母盘符（A-Z） */
function extractDriveLetter(input: string): string | null {
  const raw = input.trim()
  if (!raw) return null
  const extended = raw.match(/^\\\\[.?]\\([A-Za-z]):(?:[\\/]|$)/)
  if (extended?.[1]) return extended[1].toUpperCase()
  const drivePath = raw.match(/^([A-Za-z]):(?:[\\/]|$)/)
  if (drivePath?.[1]) return drivePath[1].toUpperCase()
  const single = raw.match(/^([A-Za-z])$/)
  if (single?.[1]) return single[1].toUpperCase()
  return null
}

/** 获取调用方对应的结果归属插件 ID（仅主窗口会话归属生效，与 FileSystemService 保持一致） */
function resultOwnerOf(caller: CallerIdentity): string | undefined {
  return caller.type === 'main' ? caller.attributedPlugin?.pluginId : undefined
}

function ownerBucketKey(webContentsId: number, ownerPluginId: string | undefined): string {
  return `${webContentsId}\u0000${(ownerPluginId ?? '').toLowerCase()}`
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
}

function isAccessDeniedError(error: unknown): boolean {
  const code = errnoCode(error)
  return code === 'EACCES' || code === 'EPERM'
}

/**
 * 检查目标目录是否属于 Windows 受保护系统目录或卷根目录。
 * 拒绝 C:\Windows、C:\Program Files、C:\Program Files (x86)、C:\ProgramData、
 * 卷根目录、$Recycle.Bin 与 System Volume Information 及其任意子目录。
 */
function isProtectedWindowsRestoreDir(resolvedPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const normalized = path.win32.resolve(resolvedPath).replace(/[\\/]+$/, '').toLowerCase()
  // 禁止直接恢复到盘符根目录或空路径
  if (!normalized || /^[a-z]:$/.test(normalized)) {
    return true
  }
  const winDir = (env.WINDIR || 'C:\\Windows').replace(/[\\/]+$/, '').toLowerCase()
  const sysRoot = (env.SystemRoot || 'C:\\Windows').replace(/[\\/]+$/, '').toLowerCase()
  const progFiles = (env.ProgramFiles || 'C:\\Program Files').replace(/[\\/]+$/, '').toLowerCase()
  const progFilesX86 = (env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)').replace(/[\\/]+$/, '').toLowerCase()
  const progData = (env.ProgramData || 'C:\\ProgramData').replace(/[\\/]+$/, '').toLowerCase()

  const protectedPrefixes = [
    winDir,
    sysRoot,
    progFiles,
    progFilesX86,
    progData,
    'c:\\windows',
    'c:\\program files',
    'c:\\program files (x86)',
    'c:\\programdata'
  ]

  for (const prefix of protectedPrefixes) {
    if (normalized === prefix || normalized.startsWith(`${prefix}\\`)) {
      return true
    }
  }

  // 禁止恢复回任何分区的 $Recycle.Bin 或 System Volume Information
  if (/^[a-z]:\\(?:\$recycle\.bin|system volume information)(?:\\|$)/i.test(normalized)) {
    return true
  }

  return false
}

/**
 * 清洗恢复输出文件名：剔除路径分隔符、控制字符与 Windows 非法字符，拒绝 `.` / `..`。
 */
function sanitizeRestoreFileName(rawName: string): string {
  const trimmedRaw = rawName.trim()
  if (!trimmedRaw || trimmedRaw === '.' || trimmedRaw === '..') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid restore file name')
  }

  // 剔除路径分隔符、控制字符与 Windows 非法文件名字符
  let cleaned = trimmedRaw
    .replace(/[\\/\u0000-\u001f\u007f<>:"|?*]/g, '')
    .trim()
    .replace(/[. ]+$/, '')

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid restore file name')
  }

  if (WINDOWS_RESERVED_NAME_PATTERN.test(cleaned)) {
    cleaned = `_${cleaned}`
  }

  if (cleaned.length > MAX_SAFE_FILENAME_LENGTH) {
    const ext = path.win32.extname(cleaned)
    const safeExt = ext.length > 0 && ext.length <= 32 ? ext : ''
    const stemLimit = Math.max(1, MAX_SAFE_FILENAME_LENGTH - safeExt.length)
    cleaned = `${cleaned.slice(0, stemLimit)}${safeExt}`
  }

  return cleaned
}

/** 按重名序号拼接候选文件名（suffix=0 返回原名，suffix>=1 追加 _1、_2...） */
function buildCollisionCandidateName(baseName: string, suffix: number, isDirectory: boolean): string {
  if (suffix === 0) return baseName
  if (isDirectory) {
    return `${baseName}_${suffix}`
  }
  const dotIndex = baseName.lastIndexOf('.')
  if (dotIndex > 0 && dotIndex < baseName.length - 1) {
    return `${baseName.slice(0, dotIndex)}_${suffix}${baseName.slice(dotIndex)}`
  }
  return `${baseName}_${suffix}`
}

function mapRestoreFsError(error: unknown, fallbackMessage: string): ZToolsError {
  if (error instanceof ZToolsError) return error
  const code = errnoCode(error)
  if (code === 'ENOENT') return new ZToolsError(errorCodes.fileNotFound, 'Recycle bin source item not found')
  if (code === 'EACCES' || code === 'EPERM') {
    return new ZToolsError(errorCodes.permissionDenied, 'Insufficient permissions to restore recycle bin item')
  }
  if (code === 'ENOSPC') return new ZToolsError(errorCodes.diskFull, 'Insufficient disk space for restore')
  if (code === 'EEXIST') return new ZToolsError(errorCodes.fileAlreadyExists, 'Restore target already exists')
  return new ZToolsError(errorCodes.fileError, fallbackMessage)
}

/**
 * 受控 Windows 回收站枚举与恢复服务。
 * - 仅在主进程内受控读取 `$Recycle.Bin\<SID>` 的 `$I*` / `$R*` 元数据与实体；
 * - 扫描结果为每条记录签发绑定窗口与归属插件的不透明恢复令牌；
 * - 恢复时强校验令牌归属、目标目录显式写入授权与受保护系统目录护栏，并防符号链接逃逸与重名覆盖。
 */
export class RecycleBinService {
  readonly #files: FileSystemService
  readonly #listVolumes: () => Promise<SystemVolumeSnapshot>
  readonly #platform: NodeJS.Platform
  readonly #now: () => number
  readonly #resolveRecycleRoot: (drive: string) => string
  readonly #tokens = new Map<string, RestoreTokenRecord>()
  readonly #windowTokens = new Map<number, Set<string>>()
  readonly #ownerBuckets = new Map<string, Set<string>>()
  readonly #removeWindowListener: (() => void) | undefined

  constructor(
    files: FileSystemService,
    registry?: Pick<WindowRegistry, 'onRemoved'>,
    options: RecycleBinServiceOptions = {}
  ) {
    this.#files = files
    this.#listVolumes = options.listVolumes ?? (() => listSystemVolumes('win32'))
    this.#platform = options.platform ?? process.platform
    this.#now = options.now ?? Date.now
    this.#resolveRecycleRoot = options.resolveRecycleRoot ?? ((drive) => `${drive}:\\$Recycle.Bin`)
    this.#removeWindowListener = registry?.onRemoved((webContentsId) => {
      this.#clearWindowTokens(webContentsId)
    })
  }

  stop(): void {
    this.#removeWindowListener?.()
    this.#tokens.clear()
    this.#windowTokens.clear()
    this.#ownerBuckets.clear()
  }

  async list(
    params: SystemListRecycleBinParams,
    caller: CallerIdentity
  ): Promise<{ success: true; data: RecycleBinListData }> {
    if (this.#platform !== 'win32') {
      throw new ZToolsError(errorCodes.notSupported, 'Recycle Bin inspection is only supported on Windows')
    }

    const scannedDrives = await this.#resolveCandidateDrives(params.drives)
    const ownerPluginId = resultOwnerOf(caller)
    const now = this.#now()
    const expiresAt = now + RESTORE_TOKEN_TTL_MS

    const items: RecycleBinItem[] = []
    const inaccessibleSids: string[] = []
    const readSuccessDrives: string[] = []
    const seenDataPaths = new Set<string>()
    const issuedTokens: RestoreTokenRecord[] = []

    for (const drive of scannedDrives) {
      if (items.length >= MAX_ITEMS_PER_SCAN) break
      const recycleRoot = this.#resolveRecycleRoot(drive)

      let rootEntries: Dirent[]
      try {
        rootEntries = await fs.readdir(recycleRoot, { withFileTypes: true })
      } catch (error) {
        const code = errnoCode(error)
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          continue
        }
        if (isAccessDeniedError(error)) {
          inaccessibleSids.push(recycleRoot)
        }
        continue
      }

      readSuccessDrives.push(drive)

      for (const rootEntry of rootEntries) {
        if (items.length >= MAX_ITEMS_PER_SCAN) break
        if (!SID_DIR_PATTERN.test(rootEntry.name)) continue
        if (rootEntry.isSymbolicLink() || !rootEntry.isDirectory()) continue

        const sidPath = path.join(recycleRoot, rootEntry.name)
        // 二次 lstat 核实 SID 目录不是符号链接或联接点
        try {
          const sidStat = await fs.lstat(sidPath)
          if (sidStat.isSymbolicLink() || !sidStat.isDirectory()) continue
        } catch (error) {
          if (isAccessDeniedError(error)) {
            inaccessibleSids.push(sidPath)
          }
          continue
        }

        let sidEntries: Dirent[]
        try {
          sidEntries = await fs.readdir(sidPath, { withFileTypes: true })
        } catch (error) {
          if (isAccessDeniedError(error)) {
            inaccessibleSids.push(sidPath)
          }
          continue
        }

        const infoBySuffix = new Map<string, string>()
        const dataNames: string[] = []

        for (const entry of sidEntries) {
          if (entry.isSymbolicLink()) continue
          if (entry.name.startsWith('$I') && entry.isFile()) {
            infoBySuffix.set(entry.name.slice(2).toLowerCase(), path.join(sidPath, entry.name))
          } else if (entry.name.startsWith('$R')) {
            dataNames.push(entry.name)
          }
        }

        for (const dataName of dataNames) {
          if (items.length >= MAX_ITEMS_PER_SCAN) break
          const dataPath = path.join(sidPath, dataName)
          const dedupKey = dataPath.toLowerCase()
          if (seenDataPaths.has(dedupKey)) continue
          seenDataPaths.add(dedupKey)

          let dataStat: Stats
          try {
            dataStat = await fs.lstat(dataPath)
          } catch (error) {
            if (isAccessDeniedError(error)) {
              // 单条目无权访问时跳过，不影响其余有效记录
              continue
            }
            continue
          }

          // 严格跳过符号链接，防止目录逃逸
          if (dataStat.isSymbolicLink()) continue
          const isDirectory = dataStat.isDirectory()
          if (!isDirectory && !dataStat.isFile()) continue

          const modifiedAtMs = Number.isFinite(dataStat.mtimeMs) && dataStat.mtimeMs > 0
            ? Math.floor(dataStat.mtimeMs)
            : 0

          const suffixKey = dataName.slice(2).toLowerCase()
          const candidateInfoPath = infoBySuffix.get(suffixKey)

          let displayName = dataName
          let originalPath: string | undefined
          let infoPath: string | undefined
          let sizeBytes = dataStat.size
          let deletedAtMs = 0
          let metadataStatus: 'parsed' | 'raw' = 'raw'

          if (candidateInfoPath) {
            const parsed = await this.#tryReadAndParseInfo(candidateInfoPath)
            if (parsed) {
              infoPath = candidateInfoPath
              if (parsed.ok) {
                displayName = parsed.originalName
                originalPath = parsed.originalPath
                if (parsed.originalSizeBytes >= 0) {
                  sizeBytes = parsed.originalSizeBytes
                }
                deletedAtMs = parsed.deletedAtMs
                metadataStatus = 'parsed'
              }
            }
          }

          const restoreToken = randomBytes(24).toString('base64url')
          issuedTokens.push({
            token: restoreToken,
            webContentsId: caller.webContentsId,
            ownerPluginId,
            dataPath,
            isDirectory,
            suggestedName: displayName,
            expiresAt
          })

          items.push({
            id: `rb_${drive}_${items.length}`,
            sourceDrive: drive,
            dataPath,
            ...(infoPath ? { infoPath } : {}),
            name: displayName,
            ...(originalPath ? { originalPath } : {}),
            sizeBytes: Math.max(0, sizeBytes),
            deletedAtMs,
            modifiedAtMs,
            isDirectory,
            metadataStatus,
            restoreToken
          })
        }
      }
    }

    // 刷新当前窗口 + 归属插件的旧令牌表，避免多次重扫累积占用内存
    this.#replaceOwnerTokens(caller.webContentsId, ownerPluginId, issuedTokens)

    return {
      success: true,
      data: {
        items,
        inaccessibleSids,
        scannedDrives,
        readSuccessDrives
      }
    }
  }

  async restore(
    params: SystemRestoreRecycleItemParams,
    caller: CallerIdentity
  ): Promise<{ success: true; data: RecycleBinRestoreData }> {
    if (this.#platform !== 'win32') {
      throw new ZToolsError(errorCodes.notSupported, 'Recycle Bin restore is only supported on Windows')
    }

    const entry = this.#tokens.get(params.restoreToken)
    const now = this.#now()
    if (!entry) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Invalid recycle bin restore token')
    }
    if (entry.expiresAt <= now) {
      this.#deleteToken(entry.token)
      throw new ZToolsError(errorCodes.permissionDenied, 'Recycle bin restore token has expired')
    }
    if (entry.webContentsId !== caller.webContentsId || entry.ownerPluginId !== resultOwnerOf(caller)) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Recycle bin restore token does not match current caller')
    }

    // 必须经过 FileSystemService 写入授权校验，绝不绕过目录选择对话框沙箱
    const authorizedTargetDir = await this.#files.resolveAuthorizedPath(params.targetDir, caller, 'write', true)
    if (isProtectedWindowsRestoreDir(authorizedTargetDir)) {
      throw new ZToolsError(
        errorCodes.permissionDenied,
        'Cannot restore recycle bin item into a protected system directory'
      )
    }

    // 确认目标目录存在且不是符号链接或普通文件
    await this.#ensureSafeTargetDirectory(authorizedTargetDir)

    const rawFileName = params.fileName !== undefined && params.fileName.trim() !== ''
      ? params.fileName
      : entry.suggestedName
    const safeName = sanitizeRestoreFileName(rawFileName)

    // 恢复前复验源文件/目录真实状态，防止期间被删除或篡改为符号链接
    let sourceStat: Stats
    try {
      sourceStat = await fs.lstat(entry.dataPath)
    } catch (error) {
      throw mapRestoreFsError(error, 'Failed to access recycle bin source item')
    }
    if (sourceStat.isSymbolicLink()) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Refusing to restore symbolic link from recycle bin')
    }
    if (sourceStat.isDirectory() !== entry.isDirectory) {
      throw new ZToolsError(errorCodes.fileError, 'Recycle bin source entry type changed')
    }

    const restored = entry.isDirectory
      ? await this.#restoreDirectory(entry.dataPath, authorizedTargetDir, safeName)
      : await this.#restoreFile(entry.dataPath, authorizedTargetDir, safeName, sourceStat.size)

    // 将恢复产物登记为调用方只读结果授权（便于在资源管理器定位/打开）
    await this.#files.grantResultPaths(
      caller,
      [{ path: restored.restoredPath, isDir: entry.isDirectory }],
      'tool-output'
    )

    return {
      success: true,
      data: restored
    }
  }

  async #resolveCandidateDrives(requestedDrives?: readonly string[]): Promise<string[]> {
    if (Array.isArray(requestedDrives) && requestedDrives.length > 0) {
      const drives: string[] = []
      const seen = new Set<string>()
      for (const raw of requestedDrives) {
        const letter = extractDriveLetter(raw)
        if (letter && !seen.has(letter)) {
          seen.add(letter)
          drives.push(letter)
        }
      }
      return drives
    }

    const snapshot = await this.#listVolumes()
    const drives: string[] = []
    const seen = new Set<string>()
    for (const volume of snapshot.volumes) {
      const letter = extractDriveLetter(volume.path)
      if (letter && !seen.has(letter)) {
        seen.add(letter)
        drives.push(letter)
      }
    }
    return drives
  }

  async #tryReadAndParseInfo(infoPath: string): Promise<ParsedWindowsRecycleInfo | null> {
    try {
      const stat = await fs.lstat(infoPath)
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_INFO_FILE_BYTES) {
        return null
      }
      const buffer = await fs.readFile(infoPath)
      return parseWindowsRecycleInfoBuffer(buffer)
    } catch (error) {
      // 元数据文件在扫描期间被移除或不可读时降级为 raw 条目
      void error
      return null
    }
  }

  async #ensureSafeTargetDirectory(targetDir: string): Promise<void> {
    try {
      const targetStat = await fs.lstat(targetDir)
      if (targetStat.isSymbolicLink()) {
        throw new ZToolsError(errorCodes.permissionDenied, 'Target directory cannot be a symbolic link')
      }
      if (!targetStat.isDirectory()) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Restore target path is not a directory')
      }
    } catch (error) {
      if (error instanceof ZToolsError) throw error
      if (errnoCode(error) === 'ENOENT') {
        try {
          await fs.mkdir(targetDir, { recursive: true })
          return
        } catch (mkdirError) {
          throw mapRestoreFsError(mkdirError, 'Failed to create restore target directory')
        }
      }
      throw mapRestoreFsError(error, 'Failed to access restore target directory')
    }
  }

  async #restoreFile(
    sourcePath: string,
    targetDir: string,
    safeName: string,
    fallbackSize: number
  ): Promise<RecycleBinRestoreData> {
    for (let suffix = 0; suffix < MAX_COLLISION_ATTEMPTS; suffix += 1) {
      const candidateName = buildCollisionCandidateName(safeName, suffix, false)
      const destPath = path.join(targetDir, candidateName)
      try {
        await fs.copyFile(sourcePath, destPath, fsConstants.COPYFILE_EXCL)
        let sizeBytes = fallbackSize
        try {
          sizeBytes = (await fs.lstat(destPath)).size
        } catch (statError) {
          // 落盘后读取大小失败则回退复制前记录的文件大小
          void statError
        }
        return { restoredPath: destPath, sizeBytes }
      } catch (error) {
        if (errnoCode(error) === 'EEXIST') continue
        throw mapRestoreFsError(error, 'Failed to copy recycle bin file')
      }
    }
    throw new ZToolsError(errorCodes.fileAlreadyExists, 'Too many conflicting files in target directory')
  }

  async #restoreDirectory(
    sourceDir: string,
    targetDir: string,
    safeName: string
  ): Promise<RecycleBinRestoreData> {
    let destRoot: string | undefined
    for (let suffix = 0; suffix < MAX_COLLISION_ATTEMPTS; suffix += 1) {
      const candidateName = buildCollisionCandidateName(safeName, suffix, true)
      const candidatePath = path.join(targetDir, candidateName)
      try {
        await fs.mkdir(candidatePath)
        destRoot = candidatePath
        break
      } catch (error) {
        if (errnoCode(error) === 'EEXIST') continue
        throw mapRestoreFsError(error, 'Failed to create restore directory')
      }
    }

    if (!destRoot) {
      throw new ZToolsError(errorCodes.fileAlreadyExists, 'Too many conflicting directories in target directory')
    }

    const state = { entries: 0, totalBytes: 0 }
    await this.#copyDirectorySafe(sourceDir, destRoot, 0, state)
    return { restoredPath: destRoot, sizeBytes: state.totalBytes }
  }

  async #copyDirectorySafe(
    sourceDir: string,
    destDir: string,
    depth: number,
    state: { entries: number; totalBytes: number }
  ): Promise<void> {
    if (depth > MAX_RESTORE_DEPTH) return

    let entries: Dirent[]
    try {
      entries = await fs.readdir(sourceDir, { withFileTypes: true })
    } catch (error) {
      throw mapRestoreFsError(error, 'Failed to read recycle bin directory contents')
    }

    for (const entry of entries) {
      if (state.entries >= MAX_RESTORE_ENTRIES) break
      if (entry.isSymbolicLink()) continue

      const srcChild = path.join(sourceDir, entry.name)
      let childStat: Stats
      try {
        childStat = await fs.lstat(srcChild)
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') continue
        throw mapRestoreFsError(error, 'Failed to inspect recycle bin directory entry')
      }
      // 二次确认不是符号链接，防止目录遍历逃逸
      if (childStat.isSymbolicLink()) continue

      const destChild = path.join(destDir, entry.name)
      state.entries += 1

      if (childStat.isDirectory()) {
        try {
          await fs.mkdir(destChild)
        } catch (error) {
          throw mapRestoreFsError(error, 'Failed to create restored subdirectory')
        }
        await this.#copyDirectorySafe(srcChild, destChild, depth + 1, state)
      } else if (childStat.isFile()) {
        try {
          await fs.copyFile(srcChild, destChild, fsConstants.COPYFILE_EXCL)
          state.totalBytes += childStat.size
        } catch (error) {
          throw mapRestoreFsError(error, 'Failed to copy file inside recycle bin directory')
        }
      }
    }
  }

  #replaceOwnerTokens(
    webContentsId: number,
    ownerPluginId: string | undefined,
    nextRecords: readonly RestoreTokenRecord[]
  ): void {
    const bucketKey = ownerBucketKey(webContentsId, ownerPluginId)
    const oldBucket = this.#ownerBuckets.get(bucketKey)
    if (oldBucket) {
      for (const token of oldBucket) {
        this.#deleteToken(token)
      }
    }

    // 先淘汰该窗口下已过期的令牌
    this.#pruneExpiredWindowTokens(webContentsId)

    let windowSet = this.#windowTokens.get(webContentsId)
    if (!windowSet) {
      windowSet = new Set<string>()
      this.#windowTokens.set(webContentsId, windowSet)
    }

    const cappedRecords = nextRecords.slice(0, MAX_TOKENS_PER_WINDOW)
    // 若同窗口存在其他归属的令牌导致总数超出上限，淘汰最早加入的旧令牌
    const overflow = windowSet.size + cappedRecords.length - MAX_TOKENS_PER_WINDOW
    if (overflow > 0) {
      let evicted = 0
      for (const existingToken of [...windowSet]) {
        this.#deleteToken(existingToken)
        evicted += 1
        if (evicted >= overflow) break
      }
    }

    const nextBucket = new Set<string>()
    for (const record of cappedRecords) {
      this.#tokens.set(record.token, record)
      windowSet.add(record.token)
      nextBucket.add(record.token)
    }

    if (nextBucket.size > 0) {
      this.#ownerBuckets.set(bucketKey, nextBucket)
    } else {
      this.#ownerBuckets.delete(bucketKey)
    }
  }

  #pruneExpiredWindowTokens(webContentsId: number): void {
    const windowSet = this.#windowTokens.get(webContentsId)
    if (!windowSet) return
    const now = this.#now()
    for (const token of [...windowSet]) {
      const entry = this.#tokens.get(token)
      if (!entry || entry.expiresAt <= now) {
        this.#deleteToken(token)
      }
    }
  }

  #deleteToken(token: string): void {
    const entry = this.#tokens.get(token)
    this.#tokens.delete(token)
    if (!entry) return
    const windowSet = this.#windowTokens.get(entry.webContentsId)
    if (windowSet) {
      windowSet.delete(token)
      if (windowSet.size === 0) this.#windowTokens.delete(entry.webContentsId)
    }
    const bucketKey = ownerBucketKey(entry.webContentsId, entry.ownerPluginId)
    const bucket = this.#ownerBuckets.get(bucketKey)
    if (bucket) {
      bucket.delete(token)
      if (bucket.size === 0) this.#ownerBuckets.delete(bucketKey)
    }
  }

  #clearWindowTokens(webContentsId: number): void {
    const windowSet = this.#windowTokens.get(webContentsId)
    if (!windowSet) return
    for (const token of [...windowSet]) {
      this.#deleteToken(token)
    }
    this.#windowTokens.delete(webContentsId)
  }
}
