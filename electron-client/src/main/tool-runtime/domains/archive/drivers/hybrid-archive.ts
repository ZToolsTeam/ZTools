import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  TOOL_RUNTIME_ERROR_CODES,
  type ToolCapabilityStatus
} from '../../../../../contracts/tool-runtime/common.js'
import type {
  ArchiveCreateResponse,
  ArchiveEntryItem,
  ArchiveExtractResponse,
  ArchiveFormat,
  ArchiveListResponse,
  ArchivePrimitiveId
} from '../../../../../contracts/tool-runtime/domains/archive.js'
import { ensureCommonLibExecutable, type CommonLibsManager } from '../../../core/commonlibs-manager.js'
import { createToolRuntimeError } from '../../../core/errors.js'
import type { GuardedProcessRunner } from '../../../core/guarded-process.js'
import type { ToolTaskProgressPayload } from '../../../core/task-manager.js'
import type { UntrustedWorkerHost } from '../../../core/untrusted-worker-host.js'
import type {
  ArchiveDomainDriver,
  ArchiveDriverExecutionContext,
  ResolvedArchiveCreateJob,
  ResolvedArchiveExtractJob,
  ResolvedArchiveListJob
} from '../driver.js'

/**
 * 双层归档能力驱动（HybridArchiveDriver）：
 * 1. 内置标准未加密 ZIP 层：全程委托 UntrustedWorkerHost 独立隔离进程使用 yauzl / yazl 流式处理，
 *    跨端零外部依赖处理标准 ZIP（无 16 MiB 限制、GBK/UTF-8 解码、路径穿越/符号链接/解压炸弹硬拦截、原子 rename）；
 * 2. 扩展 7z 家族层：按需检测 CommonLibs `archive-7z-24.9.0`（7zz），经 GuardedProcessRunner 受控处理加密 ZIP / 7z / RAR / tar；
 *    未就绪时明确返回 needs_provisioning，绝不伪造成功。
 */

export const DEFAULT_ARCHIVE_7Z_TOOL_ID = 'archive-7z-24.9.0'
export const DEFAULT_WIN32_7Z_REL = 'bin/7zz.exe'
export const DEFAULT_DARWIN_7Z_REL = 'bin/7zz'

export interface HybridArchiveDriverOptions {
  readonly platform: NodeJS.Platform
  readonly commonLibs: CommonLibsManager
  readonly processRunner: GuardedProcessRunner
  readonly workerHost: UntrustedWorkerHost
  readonly ownsWorkerHost?: boolean
  readonly sevenZipToolId?: string
  readonly sevenZipRelPath?: string
}

/** 仅读取文件前 264 字节魔数识别容器格式，绝不在主进程解析归档结构 */
async function detectArchiveFormatByMagic(archivePath: string): Promise<ArchiveFormat> {
  const handle = await fs.open(archivePath, 'r')
  try {
    const header = Buffer.alloc(264)
    const { bytesRead } = await handle.read(header, 0, 264, 0)
    if (bytesRead >= 4) {
      // ZIP: PK\x03\x04 / PK\x05\x06 / PK\x07\x08
      if (
        header[0] === 0x50 &&
        header[1] === 0x4b &&
        ((header[2] === 0x03 && header[3] === 0x04) ||
          (header[2] === 0x05 && header[3] === 0x06) ||
          (header[2] === 0x07 && header[3] === 0x08))
      ) {
        return 'zip'
      }
      // 7z: 37 7A BC AF 27 1C
      if (
        bytesRead >= 6 &&
        header[0] === 0x37 &&
        header[1] === 0x7a &&
        header[2] === 0xbc &&
        header[3] === 0xaf &&
        header[4] === 0x27 &&
        header[5] === 0x1c
      ) {
        return '7z'
      }
      // RAR: Rar!\x1A\x07
      if (
        bytesRead >= 6 &&
        header[0] === 0x52 &&
        header[1] === 0x61 &&
        header[2] === 0x72 &&
        header[3] === 0x21 &&
        header[4] === 0x1a &&
        header[5] === 0x07
      ) {
        return 'rar'
      }
      // GZIP (tar.gz): 1F 8B
      if (header[0] === 0x1f && header[1] === 0x8b) {
        return 'tar'
      }
    }
    // POSIX tar ustar 位于偏移 257
    if (bytesRead >= 262 && header.toString('latin1', 257, 262) === 'ustar') {
      return 'tar'
    }
    const lower = archivePath.toLowerCase()
    if (lower.endsWith('.zip')) return 'zip'
    if (lower.endsWith('.7z')) return '7z'
    if (lower.endsWith('.rar')) return 'rar'
    if (lower.endsWith('.tar') || lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar'
    return 'unknown'
  } finally {
    await handle.close()
  }
}

function createNeedsProvisioning7zError(primitiveId: ArchivePrimitiveId, reason: string, toolId: string) {
  return createToolRuntimeError(
    TOOL_RUNTIME_ERROR_CODES.toolBinaryUnavailable,
    `${reason} (requires CommonLibs "${toolId}", status=needs_provisioning)`,
    {
      primitiveId,
      stage: 'provisioning',
      retryable: true,
      userAction: 'reinstall_tool',
      publicExtras: {
        status: 'needs_provisioning',
        reason: 'CAPABILITY_NOT_READY',
        requiredExtension: '7z-family'
      }
    }
  )
}

function parse7zSltOutput(stdout: string, fallbackFormat: ArchiveFormat): ArchiveListResponse {
  const blocks = stdout.split(/\r?\n\r?\n/)
  const entries: ArchiveEntryItem[] = []
  let encrypted = false
  let totalUncompressedBytes = 0

  for (const block of blocks) {
    const kv = new Map<string, string>()
    for (const rawLine of block.split(/\r?\n/)) {
      const idx = rawLine.indexOf(' = ')
      if (idx <= 0) continue
      kv.set(rawLine.slice(0, idx).trim(), rawLine.slice(idx + 3).trim())
    }
    const entryPath = kv.get('Path')
    if (!entryPath) continue
    const sizeBytes = Number(kv.get('Size') ?? '0')
    const compressedBytes = Number(kv.get('Packed Size') ?? '0')
    const isFolder = kv.get('Folder') === '+' || (kv.get('Attributes') ?? '').startsWith('D')
    const isEncrypted = kv.get('Encrypted') === '+'
    if (isEncrypted) encrypted = true
    const safeSize = Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : 0
    const safePacked = Number.isFinite(compressedBytes) && compressedBytes >= 0 ? compressedBytes : 0
    totalUncompressedBytes += safeSize
    const modifiedRaw = kv.get('Modified')
    const parsedTime = modifiedRaw ? Date.parse(modifiedRaw) : Number.NaN
    entries.push({
      path: entryPath.replace(/\\/g, '/'),
      sizeBytes: safeSize,
      compressedBytes: safePacked,
      isDirectory: isFolder,
      encrypted: isEncrypted,
      ...(Number.isFinite(parsedTime) ? { mtimeMs: parsedTime } : {})
    })
  }

  return {
    format: fallbackFormat,
    encrypted,
    totalEntries: entries.length,
    totalUncompressedBytes,
    entries
  }
}

export class HybridArchiveDriver implements ArchiveDomainDriver {
  readonly #platform: NodeJS.Platform
  readonly #commonLibs: CommonLibsManager
  readonly #processRunner: GuardedProcessRunner
  readonly #workerHost: UntrustedWorkerHost
  readonly #ownsWorkerHost: boolean
  readonly #sevenZipToolId: string
  readonly #sevenZipRelPath: string
  #sevenZipReady = false

  constructor(options: HybridArchiveDriverOptions) {
    this.#platform = options.platform
    this.#commonLibs = options.commonLibs
    this.#processRunner = options.processRunner
    this.#workerHost = options.workerHost
    this.#ownsWorkerHost = options.ownsWorkerHost === true
    this.#sevenZipToolId = options.sevenZipToolId ?? DEFAULT_ARCHIVE_7Z_TOOL_ID
    this.#sevenZipRelPath =
      options.sevenZipRelPath ?? (this.#platform === 'win32' ? DEFAULT_WIN32_7Z_REL : DEFAULT_DARWIN_7Z_REL)
  }

  getStaticToolIds(_primitiveId: ArchivePrimitiveId): readonly string[] {
    if (this.#platform !== 'win32' && this.#platform !== 'darwin') return []
    return [this.#sevenZipToolId]
  }

  getOptionalExtensions(_primitiveId: ArchivePrimitiveId): readonly string[] {
    return this.#sevenZipReady ? ['7z-family'] : []
  }

  async getCapabilityStatus(_primitiveId: ArchivePrimitiveId): Promise<ToolCapabilityStatus> {
    if (this.#platform !== 'win32' && this.#platform !== 'darwin') return 'unsupported'
    this.#sevenZipReady = await this.#commonLibs.isToolReadyOffline(
      this.#sevenZipToolId,
      this.#sevenZipRelPath
    )
    return this.#sevenZipReady ? 'ready' : 'needs_provisioning'
  }

  async ensureCapability(
    primitiveId: ArchivePrimitiveId,
    signal?: AbortSignal,
    onProgress?: (payload: ToolTaskProgressPayload) => void
  ): Promise<{ readonly status: ToolCapabilityStatus; readonly provisioned: boolean }> {
    if (this.#platform !== 'win32' && this.#platform !== 'darwin') {
      return { status: 'unsupported', provisioned: false }
    }
    const result = await ensureCommonLibExecutable(
      this.#commonLibs,
      this.#sevenZipToolId,
      this.#sevenZipRelPath,
      signal,
      onProgress
    )
    this.#sevenZipReady = await this.#commonLibs.isToolReadyOffline(
      this.#sevenZipToolId,
      this.#sevenZipRelPath
    )
    if (!this.#sevenZipReady) {
      throw createNeedsProvisioning7zError(primitiveId, '7z-family extension did not become ready', this.#sevenZipToolId)
    }
    return result
  }

  async list(
    job: ResolvedArchiveListJob,
    context: ArchiveDriverExecutionContext
  ): Promise<ArchiveListResponse> {
    const format = await detectArchiveFormatByMagic(job.archivePath)
    if (format === 'zip') {
      const result = await this.#workerHost.invoke<ArchiveListResponse>(
        'archive.zip.list',
        { archivePath: job.archivePath },
        { signal: context.signal, primitiveId: 'archive.list' }
      )
      return result
    }

    // 7z / rar / tar 需使用受控 7zz 扩展
    const exePath = await this.#resolveSevenZipOrThrow(
      'archive.list',
      `Listing "${format}" archives requires the optional 7z-family extension`
    )
    context.onToolUsed?.(this.#sevenZipToolId)
    const release = this.#commonLibs.acquireActiveProcess(this.#sevenZipToolId)
    try {
      const argv = ['l', '-slt', '-ba', job.password !== undefined ? `-p${job.password}` : '-p-', '--', job.archivePath]
      const res = await this.#processRunner.run({
        exePath,
        argv,
        signal: context.signal,
        timeoutMs: 60_000,
        tag: 'archive.list.7z'
      })
      if (res.cancelled) {
        throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Archive listing cancelled', {
          primitiveId: 'archive.list'
        })
      }
      if (res.exitCode !== 0) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          `7z list failed (exitCode=${String(res.exitCode)})`,
          { primitiveId: 'archive.list', exitCode: res.exitCode, detail: res.stderr }
        )
      }
      return parse7zSltOutput(res.stdout, format)
    } finally {
      release()
    }
  }

  async extract(
    job: ResolvedArchiveExtractJob,
    context: ArchiveDriverExecutionContext
  ): Promise<ArchiveExtractResponse> {
    const format = await detectArchiveFormatByMagic(job.archivePath)
    let useSevenZip = format !== 'zip' || job.password !== undefined

    if (!useSevenZip) {
      // 检查是否含加密条目（若有加密条目则切换 7zz）
      const listed = await this.#workerHost.invoke<ArchiveListResponse>(
        'archive.zip.list',
        { archivePath: job.archivePath },
        { signal: context.signal, primitiveId: 'archive.extract' }
      )
      if (listed.encrypted) {
        useSevenZip = true
      }
    }

    if (!useSevenZip) {
      context.onProgress?.({ phase: 'running', percent: 0 })
      const extracted = await this.#workerHost.invoke<{
        readonly extractedCount: number
        readonly totalBytes: number
        readonly outputDir: string
      }>(
        'archive.zip.extract',
        {
          archivePath: job.archivePath,
          outputDir: job.outputDir,
          overwrite: job.overwrite,
          ...(job.entries ? { entries: job.entries } : {})
        },
        { signal: context.signal, primitiveId: 'archive.extract', timeoutMs: 300_000 }
      )
      context.onProgress?.({ phase: 'completed', percent: 100 })
      return {
        taskId: job.taskId,
        extractedCount: extracted.extractedCount,
        totalBytes: extracted.totalBytes,
        outputDir: extracted.outputDir
      }
    }

    const exePath = await this.#resolveSevenZipOrThrow(
      'archive.extract',
      `Extracting "${format}" or encrypted archives requires the optional 7z-family extension`
    )
    context.onToolUsed?.(this.#sevenZipToolId)
    const release = this.#commonLibs.acquireActiveProcess(this.#sevenZipToolId)
    const stagingDir = path.join(path.dirname(job.outputDir), `.ztools-extract-${randomUUID().slice(0, 8)}`)
    try {
      await fs.mkdir(stagingDir, { recursive: true })
      await fs.mkdir(job.outputDir, { recursive: true })
      context.onProgress?.({ phase: 'running', percent: 10 })

      const argv = [
        'x',
        '-y',
        '-snl', // 禁止解压符号链接
        job.password !== undefined ? `-p${job.password}` : '-p-',
        `-o${stagingDir}`,
        '--',
        job.archivePath,
        ...(job.entries ?? [])
      ]
      const res = await this.#processRunner.run({
        exePath,
        argv,
        signal: context.signal,
        timeoutMs: 300_000,
        tag: `archive.extract.7z:${job.taskId}`
      })
      if (res.cancelled) {
        throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Archive extract cancelled', {
          primitiveId: 'archive.extract'
        })
      }
      if (res.exitCode !== 0) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          `7z extract failed (exitCode=${String(res.exitCode)})`,
          { primitiveId: 'archive.extract', exitCode: res.exitCode, detail: res.stderr }
        )
      }

      // 将暂存目录中的常规文件逐项安全原子移入目标目录
      const moved = await this.#commitStagingTree(stagingDir, job.outputDir, job.overwrite)
      context.onProgress?.({ phase: 'completed', percent: 100 })
      return {
        taskId: job.taskId,
        extractedCount: moved.fileCount,
        totalBytes: moved.totalBytes,
        outputDir: await fs.realpath(job.outputDir)
      }
    } finally {
      release()
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async create(
    job: ResolvedArchiveCreateJob,
    context: ArchiveDriverExecutionContext
  ): Promise<ArchiveCreateResponse> {
    if (job.format === 'zip' && job.password === undefined) {
      context.onProgress?.({ phase: 'running', percent: 0 })
      const created = await this.#workerHost.invoke<{
        readonly outputBytes: number
        readonly entryCount: number
        readonly format: string
      }>(
        'archive.zip.create',
        {
          inputPaths: job.inputPaths,
          outputPath: job.outputPath,
          overwrite: job.overwrite,
          excludeSensitive: job.excludeSensitive,
          ...(job.compressionLevel !== undefined ? { compressionLevel: job.compressionLevel } : {}),
          ...(job.manifestJson ? { manifestJson: job.manifestJson } : {})
        },
        { signal: context.signal, primitiveId: 'archive.create', timeoutMs: 300_000 }
      )
      context.onProgress?.({ phase: 'completed', percent: 100 })
      return {
        taskId: job.taskId,
        outputBytes: created.outputBytes,
        entryCount: created.entryCount,
        format: created.format
      }
    }

    const exePath = await this.#resolveSevenZipOrThrow(
      'archive.create',
      `Creating "${job.format}" or password-protected archives requires the optional 7z-family extension`
    )
    context.onToolUsed?.(this.#sevenZipToolId)
    const release = this.#commonLibs.acquireActiveProcess(this.#sevenZipToolId)
    if (!job.overwrite) {
      const exists = await fs.lstat(job.outputPath).then(() => true).catch(() => false)
      if (exists) {
        release()
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `Output archive "${path.basename(job.outputPath)}" already exists and overwrite is false`,
          { primitiveId: 'archive.create', stage: 'validation' }
        )
      }
    }

    await fs.mkdir(path.dirname(job.outputPath), { recursive: true })
    const tmpOut = path.join(
      path.dirname(job.outputPath),
      `.${path.basename(job.outputPath)}.${randomUUID().slice(0, 8)}.ztools-tmp.${job.format}`
    )
    let committed = false
    try {
      context.onProgress?.({ phase: 'running', percent: 10 })
      const argv: string[] = ['a', `-t${job.format}`]
      if (job.compressionLevel !== undefined) {
        argv.push(`-mx=${job.compressionLevel}`)
      }
      if (job.password !== undefined) {
        argv.push(`-p${job.password}`)
        if (job.format === '7z') argv.push('-mhe=on')
      }
      argv.push('--', tmpOut, ...job.inputPaths)
      const res = await this.#processRunner.run({
        exePath,
        argv,
        signal: context.signal,
        timeoutMs: 300_000,
        tag: `archive.create.7z:${job.taskId}`
      })
      if (res.cancelled) {
        throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Archive create cancelled', {
          primitiveId: 'archive.create'
        })
      }
      if (res.exitCode !== 0) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          `7z create failed (exitCode=${String(res.exitCode)})`,
          { primitiveId: 'archive.create', exitCode: res.exitCode, detail: res.stderr }
        )
      }
      const stat = await fs.stat(tmpOut)
      if (!stat.isFile() || stat.size <= 0) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          '7z created an empty archive file',
          { primitiveId: 'archive.create', stage: 'finalizing' }
        )
      }
      await fs.rename(tmpOut, job.outputPath)
      committed = true
      context.onProgress?.({ phase: 'completed', percent: 100 })
      return {
        taskId: job.taskId,
        outputBytes: stat.size,
        entryCount: job.inputPaths.length,
        format: job.format
      }
    } finally {
      release()
      if (!committed) {
        await fs.unlink(tmpOut).catch(() => undefined)
      }
    }
  }

  async stop(): Promise<void> {
    if (this.#ownsWorkerHost) {
      await this.#workerHost.stop()
    }
  }

  async #resolveSevenZipOrThrow(primitiveId: ArchivePrimitiveId, reason: string): Promise<string> {
    const ready = await this.#commonLibs.isToolReadyOffline(this.#sevenZipToolId, this.#sevenZipRelPath)
    this.#sevenZipReady = ready
    if (!ready) {
      throw createNeedsProvisioning7zError(primitiveId, reason, this.#sevenZipToolId)
    }
    const resolved = await this.#commonLibs.resolveExecutable(this.#sevenZipToolId, this.#sevenZipRelPath)
    return resolved.executablePath
  }

  async #commitStagingTree(
    stagingRoot: string,
    targetRoot: string,
    overwrite: boolean
  ): Promise<{ readonly fileCount: number; readonly totalBytes: number }> {
    let fileCount = 0
    let totalBytes = 0
    const walk = async (srcDir: string, relDir: string): Promise<void> => {
      const dirents = await fs.readdir(srcDir, { withFileTypes: true })
      for (const dirent of dirents) {
        const srcFull = path.join(srcDir, dirent.name)
        const lstat = await fs.lstat(srcFull)
        if (lstat.isSymbolicLink()) {
          throw createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.policyViolation,
            `Archive symbolic link entry is forbidden: "${dirent.name}"`,
            { primitiveId: 'archive.extract' }
          )
        }
        const nextRel = relDir ? path.join(relDir, dirent.name) : dirent.name
        const dstFull = path.join(targetRoot, nextRel)
        if (lstat.isDirectory()) {
          await fs.mkdir(dstFull, { recursive: true })
          await walk(srcFull, nextRel)
        } else if (lstat.isFile()) {
          if (!overwrite) {
            const exists = await fs.lstat(dstFull).then(() => true).catch(() => false)
            if (exists) {
              throw createToolRuntimeError(
                TOOL_RUNTIME_ERROR_CODES.policyViolation,
                `Destination file "${nextRel}" already exists and overwrite is false`,
                {
                  primitiveId: 'archive.extract',
                  i18nKey: 'error.FILE_ALREADY_EXISTS',
                  publicExtras: { reason: 'FILE_ALREADY_EXISTS' }
                }
              )
            }
          }
          await fs.mkdir(path.dirname(dstFull), { recursive: true })
          await fs.rename(srcFull, dstFull)
          fileCount += 1
          totalBytes += lstat.size
        }
      }
    }
    await walk(stagingRoot, '')
    return { fileCount, totalBytes }
  }
}
