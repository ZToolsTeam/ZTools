import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import { PNG } from 'pngjs'
import { createCanvas, DOMMatrix, ImageData, Path2D, type Canvas } from '@napi-rs/canvas'
import yauzl, { type Entry, type ZipFile } from 'yauzl'
import yazl from 'yazl'
import { TOOL_RUNTIME_ERROR_CODES } from '../../../contracts/tool-runtime/common.js'
import type {
  ArchiveEntryItem,
  ArchiveListResponse
} from '../../../contracts/tool-runtime/domains/archive.js'
import type {
  DocumentPdfInspectResponse,
  DocumentPdfPageInfo
} from '../../../contracts/tool-runtime/domains/document.js'
import type {
  ImageCropOption,
  ImageFlipDirection,
  ImageInspectItem,
  ImageOutputFormat,
  ImageRotateAngle
} from '../../../contracts/tool-runtime/domains/image.js'

/**
 * 横切约束 A：不受信文件解析独立进程入口（运行于 Electron utilityProcess 或 Node child_process.fork）
 *
 * 承担所有不受信外部文件的隔离解析与纯 JS 安全编解码：
 * 1. ZIP 流式列举、安全解压（彻底取消 16 MiB 限制、GBK/UTF-8 解码、防路径穿越/符号链接/解压炸弹、原子 rename）、流式创建；
 * 2. PDF 隔离解析（pdfjs-dist 压缩流与 CJK 文本提取）、多图真实像素嵌入合成 PDF、离屏渲染落盘；
 * 3. 图片文件头与 EXIF/GPS 隔离解析、真实 EXIF APP1/APP13/COM 段剥离及 PNG 几何/圆角/边距像素处理。
 */

const DEFAULT_MAX_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB
const DEFAULT_MAX_COMPRESSION_RATIO = 100
const RATIO_CHECK_MIN_BYTES = 64 * 1024 // 64 KiB 以上才做压缩比炸弹检查，避免极小空白文件误杀
const MAX_ZIP_ENTRIES = 100_000

interface ProcessParentPort {
  postMessage(data: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

interface WorkerRequestMessage {
  readonly type?: string
  readonly id?: string
  readonly action?: string
  readonly payload?: Record<string, unknown>
}

class WorkerCodedError extends Error {
  readonly toolCode: string
  readonly stage: string
  readonly detail?: string

  constructor(toolCode: string, message: string, stage = 'executing', detail?: string) {
    super(message)
    this.name = 'WorkerCodedError'
    this.toolCode = toolCode
    this.stage = stage
    if (detail) this.detail = detail
  }
}

function getParentChannel(): {
  send: (data: unknown) => void
  on: (fn: (data: unknown) => void) => void
} {
  const pp = (process as unknown as { parentPort?: ProcessParentPort }).parentPort
  if (pp && typeof pp.postMessage === 'function') {
    return {
      send: (data: unknown) => pp.postMessage(data),
      on: (fn: (data: unknown) => void) => pp.on('message', (e) => fn(e.data))
    }
  }
  return {
    send: (data: unknown) => {
      if (process.send) process.send(data)
    },
    on: (fn: (data: unknown) => void) => {
      process.on('message', fn)
    }
  }
}

// ======================= 通用原子写文件辅助 =======================

function buildWorkerTempPath(targetPath: string, suffix = ''): string {
  const dir = path.dirname(targetPath)
  const base = path.basename(targetPath)
  const ext = path.extname(base)
  const tag = randomUUID().slice(0, 8)
  const mid = suffix ? `.${suffix}.${tag}.ztools-tmp` : `.${tag}.ztools-tmp`
  return ext ? path.join(dir, `.${base}${mid}${ext}`) : path.join(dir, `.${base}${mid}`)
}

async function atomicWriteBuffer(
  targetPath: string,
  buffer: Buffer,
  overwrite: boolean
): Promise<number> {
  if (!overwrite) {
    const exists = await fs.lstat(targetPath).then(() => true).catch(() => false)
    if (exists) {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Output file "${path.basename(targetPath)}" already exists and overwrite is false`,
        'validation'
      )
    }
  }
  await fs.mkdir(path.dirname(targetPath), { recursive: true })
  const tmpPath = buildWorkerTempPath(targetPath)
  let committed = false
  try {
    await fs.writeFile(tmpPath, buffer)
    const stat = await fs.stat(tmpPath)
    if (!stat.isFile() || stat.size <= 0) {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.executionFailed,
        'Generated output file is empty',
        'finalizing'
      )
    }
    if (!overwrite) {
      const existsNow = await fs.lstat(targetPath).then(() => true).catch(() => false)
      if (existsNow) {
        throw new WorkerCodedError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `Output file "${path.basename(targetPath)}" already exists and overwrite is false`,
          'finalizing'
        )
      }
    }
    await fs.rename(tmpPath, targetPath)
    committed = true
    return stat.size
  } finally {
    if (!committed) {
      await fs.unlink(tmpPath).catch(() => undefined)
    }
  }
}

// ======================= 1. ZIP 流式处理（GBK/UTF-8、安全拦截、无 16MiB 限制） =======================

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })
let gbkDecoder: TextDecoder | null = null
try {
  gbkDecoder = new TextDecoder('gbk')
} catch {
  gbkDecoder = null
}

function decodeZipFileName(rawName: Buffer | string, generalPurposeBitFlag: number): string {
  if (typeof rawName === 'string') return rawName
  const isUtf8Flag = (generalPurposeBitFlag & 0x0800) !== 0
  if (isUtf8Flag) {
    return rawName.toString('utf8')
  }
  try {
    return utf8FatalDecoder.decode(rawName)
  } catch {
    if (gbkDecoder) {
      return gbkDecoder.decode(rawName)
    }
    return rawName.toString('latin1')
  }
}

function isZipEntrySymlink(entry: Entry): boolean {
  const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000
  return unixMode === 0o120000
}

function isZipEntryEncrypted(entry: Entry): boolean {
  return (entry.generalPurposeBitFlag & 0x0001) !== 0
}

function normalizeAndValidateArchiveEntryPath(rawPath: string): {
  readonly normalizedPath: string
  readonly segments: readonly string[]
  readonly isDirectory: boolean
} {
  if (rawPath.includes('\0') || /[\u0000-\u001f]/.test(rawPath)) {
    throw new WorkerCodedError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'Archive entry path contains illegal control or null bytes',
      'executing'
    )
  }
  const unified = rawPath.replace(/\\/g, '/')
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    throw new WorkerCodedError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `Archive entry path must not be absolute: "${rawPath}"`,
      'executing'
    )
  }
  const isDirectory = unified.endsWith('/')
  const rawSegments = unified.split('/')
  const segments: string[] = []
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!
    if (seg === '') {
      if (i === rawSegments.length - 1 && isDirectory) continue
      continue
    }
    if (seg === '.') continue
    if (seg === '..') {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Archive entry path traversal ("..") is forbidden: "${rawPath}"`,
        'executing'
      )
    }
    if (/[:*?"<>|]/.test(seg)) {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Archive entry contains illegal filename characters: "${rawPath}"`,
        'executing'
      )
    }
    segments.push(seg)
  }
  return {
    normalizedPath: isDirectory ? `${segments.join('/')}/` : segments.join('/'),
    segments,
    isDirectory
  }
}

function openYauzlFile(archivePath: string): Promise<ZipFile> {
  return new Promise<ZipFile>((resolve, reject) => {
    yauzl.open(
      archivePath,
      { lazyEntries: true, decodeStrings: false, autoClose: true },
      (err, zipfile) => {
        if (err || !zipfile) {
          reject(
            new WorkerCodedError(
              TOOL_RUNTIME_ERROR_CODES.executionFailed,
              `Failed to open ZIP archive: ${err?.message ?? 'unknown error'}`,
              'executing'
            )
          )
          return
        }
        resolve(zipfile)
      }
    )
  })
}

async function handleArchiveZipList(
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<ArchiveListResponse> {
  const archivePath = String(payload.archivePath ?? '')
  const zipfile = await openYauzlFile(archivePath)

  return new Promise<ArchiveListResponse>((resolve, reject) => {
    const entries: ArchiveEntryItem[] = []
    let totalUncompressedBytes = 0
    let encrypted = false
    let settled = false

    const finishErr = (err: Error): void => {
      if (settled) return
      settled = true
      try {
        zipfile.close()
      } catch {
        // 忽略重复关闭
      }
      reject(err)
    }

    const onAbort = (): void => {
      finishErr(
        new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Archive listing was cancelled')
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })

    zipfile.on('error', (err) => {
      signal.removeEventListener('abort', onAbort)
      finishErr(
        new WorkerCodedError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          `Failed to read ZIP entries: ${err.message}`
        )
      )
    })

    zipfile.on('entry', (entry: Entry) => {
      if (settled) return
      if (entries.length >= MAX_ZIP_ENTRIES) {
        signal.removeEventListener('abort', onAbort)
        finishErr(
          new WorkerCodedError(
            TOOL_RUNTIME_ERROR_CODES.policyViolation,
            `Archive exceeds maximum entry limit (${MAX_ZIP_ENTRIES})`
          )
        )
        return
      }
      const decodedName = decodeZipFileName(entry.fileName as unknown as Buffer, entry.generalPurposeBitFlag)
      const normalized = decodedName.replace(/\\/g, '/')
      const isDirectory = normalized.endsWith('/')
      const entryEncrypted = isZipEntryEncrypted(entry)
      if (entryEncrypted) encrypted = true
      const sizeBytes = Number.isFinite(entry.uncompressedSize) ? entry.uncompressedSize : 0
      const compressedBytes = Number.isFinite(entry.compressedSize) ? entry.compressedSize : 0
      totalUncompressedBytes += sizeBytes

      let mtimeMs: number | undefined
      try {
        const dt = entry.getLastModDate()
        if (dt instanceof Date && Number.isFinite(dt.getTime())) {
          mtimeMs = dt.getTime()
        }
      } catch {
        // 忽略畸形 DOS 时间戳
      }

      entries.push({
        path: normalized,
        sizeBytes,
        compressedBytes,
        isDirectory,
        encrypted: entryEncrypted,
        ...(mtimeMs !== undefined ? { mtimeMs } : {})
      })
      zipfile.readEntry()
    })

    zipfile.on('end', () => {
      signal.removeEventListener('abort', onAbort)
      if (settled) return
      settled = true
      resolve({
        format: 'zip',
        encrypted,
        totalEntries: entries.length,
        totalUncompressedBytes,
        entries
      })
    })

    zipfile.readEntry()
  })
}

async function handleArchiveZipExtract(
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<{ readonly extractedCount: number; readonly totalBytes: number; readonly outputDir: string }> {
  const archivePath = String(payload.archivePath ?? '')
  const outputDir = String(payload.outputDir ?? '')
  const overwrite = payload.overwrite === true
  const rawFilterEntries = Array.isArray(payload.entries)
    ? new Set(payload.entries.map((item) => String(item).replace(/\\/g, '/')))
    : null
  const maxTotalBytes =
    typeof payload.maxTotalBytes === 'number' && payload.maxTotalBytes > 0
      ? payload.maxTotalBytes
      : DEFAULT_MAX_EXTRACTED_BYTES
  const maxCompressionRatio =
    typeof payload.maxCompressionRatio === 'number' && payload.maxCompressionRatio > 0
      ? payload.maxCompressionRatio
      : DEFAULT_MAX_COMPRESSION_RATIO

  await fs.mkdir(outputDir, { recursive: true })
  await fs.mkdir(outputDir, { recursive: true })
  const canonicalOutDir = await fs.realpath(outputDir)
  const zipfile = await openYauzlFile(archivePath)

  return new Promise((resolve, reject) => {
    let extractedCount = 0
    let totalBytes = 0
    let entryCounter = 0
    let settled = false

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      try {
        zipfile.close()
      } catch {
        // 忽略关闭异常
      }
      reject(err)
    }

    const onAbort = (): void => {
      fail(new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Archive extraction cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    zipfile.on('error', (err) => {
      fail(
        new WorkerCodedError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          `Archive extraction failed: ${err.message}`
        )
      )
    })

    zipfile.on('entry', (entry: Entry) => {
      void (async () => {
        if (settled) return
        if (signal.aborted) {
          onAbort()
          return
        }
        entryCounter += 1
        if (entryCounter > MAX_ZIP_ENTRIES) {
          throw new WorkerCodedError(
            TOOL_RUNTIME_ERROR_CODES.policyViolation,
            `Archive exceeds maximum entry limit (${MAX_ZIP_ENTRIES})`
          )
        }

        const decodedName = decodeZipFileName(
          entry.fileName as unknown as Buffer,
          entry.generalPurposeBitFlag
        )
        const validated = normalizeAndValidateArchiveEntryPath(decodedName)

        if (isZipEntrySymlink(entry)) {
          throw new WorkerCodedError(
            TOOL_RUNTIME_ERROR_CODES.policyViolation,
            `Archive entry symbolic link is forbidden: "${decodedName}"`
          )
        }

        if (rawFilterEntries && !rawFilterEntries.has(validated.normalizedPath) && !rawFilterEntries.has(decodedName.replace(/\\/g, '/'))) {
          zipfile.readEntry()
          return
        }

        if (validated.segments.length === 0) {
          zipfile.readEntry()
          return
        }

        const destPath = path.resolve(canonicalOutDir, ...validated.segments)
        const relCheck = path.relative(canonicalOutDir, destPath)
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          throw new WorkerCodedError(
            TOOL_RUNTIME_ERROR_CODES.policyViolation,
            `Archive entry escapes destination directory: "${decodedName}"`
          )
        }

        if (validated.isDirectory) {
          await fs.mkdir(destPath, { recursive: true })
          zipfile.readEntry()
          return
        }

        if (isZipEntryEncrypted(entry)) {
          throw new WorkerCodedError(
            TOOL_RUNTIME_ERROR_CODES.toolBinaryUnavailable,
            `Encrypted ZIP entry "${decodedName}" requires extended 7z-family archive engine`,
            'executing'
          )
        }

        // 声明级压缩炸弹预拦截
        if (entry.uncompressedSize > maxTotalBytes || totalBytes + entry.uncompressedSize > maxTotalBytes) {
          throw new WorkerCodedError(
            TOOL_RUNTIME_ERROR_CODES.policyViolation,
            `Archive extraction exceeds maximum allowed total size (${maxTotalBytes} bytes)`
          )
        }
        if (
          entry.uncompressedSize >= RATIO_CHECK_MIN_BYTES &&
          entry.uncompressedSize / Math.max(1, entry.compressedSize) > maxCompressionRatio
        ) {
          throw new WorkerCodedError(
            TOOL_RUNTIME_ERROR_CODES.policyViolation,
            `Archive entry "${decodedName}" exceeds maximum compression ratio (${maxCompressionRatio}:1)`
          )
        }

        if (!overwrite) {
          const exists = await fs.lstat(destPath).then(() => true).catch(() => false)
          if (exists) {
            throw new WorkerCodedError(
              TOOL_RUNTIME_ERROR_CODES.policyViolation,
              `Destination file "${validated.normalizedPath}" already exists and overwrite is false`,
              'validation'
            )
          }
        }

        await fs.mkdir(path.dirname(destPath), { recursive: true })
        // 核验父目录链未通过已存在的符号链接逃逸出 outputDir
        const realParent = await fs.realpath(path.dirname(destPath))
        const parentRel = path.relative(canonicalOutDir, realParent)
        if (parentRel.startsWith('..') || path.isAbsolute(parentRel)) {
          throw new WorkerCodedError(
            TOOL_RUNTIME_ERROR_CODES.policyViolation,
            `Destination parent escapes target directory via symlink: "${decodedName}"`
          )
        }

        const readStream = await new Promise<NodeJS.ReadableStream>((resStream, rejStream) => {
          zipfile.openReadStream(entry, (err, stream) => {
            if (err || !stream) {
              rejStream(
                new WorkerCodedError(
                  TOOL_RUNTIME_ERROR_CODES.executionFailed,
                  `Failed to open archive stream for "${decodedName}": ${err?.message ?? 'unknown'}`
                )
              )
              return
            }
            resStream(stream)
          })
        })

        const tmpDestPath = buildWorkerTempPath(destPath)
        let entryBytes = 0
        let committed = false
        try {
          const bombGuard = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              if (signal.aborted) {
                callback(
                  new WorkerCodedError(
                    TOOL_RUNTIME_ERROR_CODES.taskCancelled,
                    'Archive extraction cancelled'
                  )
                )
                return
              }
              entryBytes += chunk.byteLength
              totalBytes += chunk.byteLength
              if (totalBytes > maxTotalBytes) {
                callback(
                  new WorkerCodedError(
                    TOOL_RUNTIME_ERROR_CODES.policyViolation,
                    `Archive extraction exceeded maximum uncompressed total bytes (${maxTotalBytes})`
                  )
                )
                return
              }
              if (
                entryBytes >= RATIO_CHECK_MIN_BYTES &&
                entryBytes / Math.max(1, entry.compressedSize) > maxCompressionRatio
              ) {
                callback(
                  new WorkerCodedError(
                    TOOL_RUNTIME_ERROR_CODES.policyViolation,
                    `Archive entry "${decodedName}" exceeded compression ratio bomb threshold (${maxCompressionRatio}:1)`
                  )
                )
                return
              }
              callback(null, chunk)
            }
          })

          await pipeline(readStream, bombGuard, createWriteStream(tmpDestPath))
          if (!overwrite) {
            const existsNow = await fs.lstat(destPath).then(() => true).catch(() => false)
            if (existsNow) {
              throw new WorkerCodedError(
                TOOL_RUNTIME_ERROR_CODES.policyViolation,
                `Destination file "${validated.normalizedPath}" already exists and overwrite is false`,
                'finalizing'
              )
            }
          }
          await fs.rename(tmpDestPath, destPath)
          committed = true
          extractedCount += 1
        } finally {
          if (!committed) {
            await fs.unlink(tmpDestPath).catch(() => undefined)
          }
        }

        zipfile.readEntry()
      })().catch((err: unknown) => {
        fail(err instanceof Error ? err : new Error(String(err)))
      })
    })

    zipfile.on('end', () => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve({
        extractedCount,
        totalBytes,
        outputDir: canonicalOutDir
      })
    })

    zipfile.readEntry()
  })
}

async function collectFilesForArchive(
  inputPath: string,
  basePrefix: string,
  collected: Array<{ readonly filePath: string; readonly archiveName: string }>,
  signal: AbortSignal,
  excludeSensitive: boolean
): Promise<void> {
  if (signal.aborted) {
    throw new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Archive creation cancelled')
  }
  const lstat = await fs.lstat(inputPath)
  if (lstat.isSymbolicLink()) {
    throw new WorkerCodedError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `Symbolic link input is forbidden when creating archive: "${path.basename(inputPath)}"`
    )
  }
  if (lstat.isFile()) {
    if (excludeSensitive && /(?:^|[/\\])(?:\.env(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa)|[^/\\]*\.(?:pem|key|p12|pfx)|[^/\\]*(?:credentials|token)[^/\\]*)$/i.test(basePrefix)) return
    collected.push({ filePath: inputPath, archiveName: basePrefix })
    return
  }
  if (lstat.isDirectory()) {
    const dirents = await fs.readdir(inputPath, { withFileTypes: true })
    for (const dirent of dirents) {
      const childPath = path.join(inputPath, dirent.name)
      const childArchiveName = basePrefix ? `${basePrefix}/${dirent.name}` : dirent.name
      await collectFilesForArchive(childPath, childArchiveName, collected, signal, excludeSensitive)
    }
  }
}

async function handleArchiveZipCreate(
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<{ readonly outputBytes: number; readonly entryCount: number; readonly format: string }> {
  const inputPaths = Array.isArray(payload.inputPaths) ? payload.inputPaths.map(String) : []
  const outputPath = String(payload.outputPath ?? '')
  const overwrite = payload.overwrite === true
  const excludeSensitive = payload.excludeSensitive === true
  const compressionLevel =
    typeof payload.compressionLevel === 'number' && Number.isInteger(payload.compressionLevel)
      ? payload.compressionLevel
      : 6
  const manifestJson =
    payload.manifestJson && typeof payload.manifestJson === 'object'
      ? (payload.manifestJson as { fileName?: unknown; content?: unknown })
      : undefined

  if (!overwrite) {
    const exists = await fs.lstat(outputPath).then(() => true).catch(() => false)
    if (exists) {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Output archive "${path.basename(outputPath)}" already exists and overwrite is false`,
        'validation'
      )
    }
  }

  const files: Array<{ readonly filePath: string; readonly archiveName: string }> = []
  const usedNames = new Set<string>()
  for (const inputPath of inputPaths) {
    const baseName = path.basename(inputPath)
    const beforeLen = files.length
    await collectFilesForArchive(inputPath, baseName, files, signal, excludeSensitive)
    for (let i = beforeLen; i < files.length; i += 1) {
      const item = files[i]!
      if (usedNames.has(item.archiveName)) {
        throw new WorkerCodedError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `Duplicate archive entry name: "${item.archiveName}"`,
          'validation'
        )
      }
      usedNames.add(item.archiveName)
    }
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true })
  const tmpPath = buildWorkerTempPath(outputPath, 'zip')
  let committed = false
  try {
    const zipfile = new yazl.ZipFile()
    const compress = compressionLevel > 0

    for (const file of files) {
      if (signal.aborted) {
        throw new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Archive creation cancelled')
      }
      zipfile.addFile(file.filePath, file.archiveName, { compress })
    }

    let entryCount = files.length
    if (manifestJson && typeof manifestJson.fileName === 'string' && typeof manifestJson.content === 'string') {
      const validated = normalizeAndValidateArchiveEntryPath(manifestJson.fileName)
      if (validated.isDirectory || validated.segments.length === 0) {
        throw new WorkerCodedError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          'manifestJson.fileName must be a valid relative file path',
          'validation'
        )
      }
      zipfile.addBuffer(Buffer.from(manifestJson.content, 'utf8'), validated.normalizedPath, { compress })
      entryCount += 1
    }

    const writePromise = pipeline(zipfile.outputStream, createWriteStream(tmpPath))
    zipfile.end()
    await writePromise

    const stat = await fs.stat(tmpPath)
    if (!stat.isFile() || stat.size <= 0) {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.executionFailed,
        'Created archive file is empty',
        'finalizing'
      )
    }
    if (!overwrite) {
      const existsNow = await fs.lstat(outputPath).then(() => true).catch(() => false)
      if (existsNow) {
        throw new WorkerCodedError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `Output archive "${path.basename(outputPath)}" already exists and overwrite is false`,
          'finalizing'
        )
      }
    }
    await fs.rename(tmpPath, outputPath)
    committed = true
    return {
      outputBytes: stat.size,
      entryCount,
      format: 'zip'
    }
  } finally {
    if (!committed) {
      await fs.unlink(tmpPath).catch(() => undefined)
    }
  }
}

// ======================= 2. PDF 隔离解析、多图合成与渲染 =======================

interface PdfJsModuleLike {
  GlobalWorkerOptions?: {
    workerSrc?: string
    workerPort?: unknown
  }
  getDocument(params: Record<string, unknown>): {
    promise: Promise<{
      numPages: number
      getMetadata(): Promise<{ info?: Record<string, unknown> }>
      getPage(pageNumber: number): Promise<{
        getViewport(params: { scale: number }): { width: number; height: number }
        getTextContent(): Promise<{ items: Array<{ str?: string; hasEOL?: boolean }> }>
        getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[] }>
        render(params: { canvasContext: unknown; viewport: unknown; background?: string }): { promise: Promise<void> }
        objs: {
          has(name: string): boolean
          get(name: string): unknown
        }
        cleanup(): void
      }>
      destroy(): Promise<void>
    }>
    destroy(): Promise<void>
  }
  OPS?: Record<string, number>
}

type TopLevelCanvas = Canvas
type TopLevelCanvasContext = ReturnType<Canvas['getContext']>

interface PdfJsCanvasAndContext {
  canvas: TopLevelCanvas | null
  context: TopLevelCanvasContext | null
}

export interface WorkerCanvasFactoryOptions {
  readonly ownerDocument?: unknown
  readonly enableHWA?: boolean
}

/**
 * 统一绑定顶层 @napi-rs/canvas 的 PDF.js 画布工厂：
 * 阻止 pdfjs-dist 默认 NodeCanvasFactory 加载其内部嵌套的旧版 @napi-rs/canvas@0.1.x，
 * 避免两份不同 ABI 的 skia 原生库跨实例 drawImage 导致堆损坏或访问冲突崩溃；
 * 同时避免 Electron utilityProcess 下因 isNodeJS=false 回落至 DOMCanvasFactory 触发 document 未定义错误。
 */
export class WorkerCanvasFactory {
  constructor(_options: WorkerCanvasFactoryOptions = {}) {
    // 顶层 @napi-rs/canvas 离屏画布不依赖 DOM ownerDocument
  }

  create(width: number, height: number): { canvas: TopLevelCanvas; context: TopLevelCanvasContext } {
    if (width <= 0 || height <= 0) {
      throw new Error('Invalid canvas size')
    }
    const canvas = createCanvas(width, height)
    return {
      canvas,
      context: canvas.getContext('2d')
    }
  }

  reset(canvasAndContext: PdfJsCanvasAndContext, width: number, height: number): void {
    if (!canvasAndContext.canvas) {
      throw new Error('Canvas is not specified')
    }
    if (width <= 0 || height <= 0) {
      throw new Error('Invalid canvas size')
    }
    canvasAndContext.canvas.width = width
    canvasAndContext.canvas.height = height
  }

  destroy(canvasAndContext: PdfJsCanvasAndContext): void {
    if (!canvasAndContext.canvas) {
      throw new Error('Canvas is not specified')
    }
    canvasAndContext.canvas.width = 0
    canvasAndContext.canvas.height = 0
    canvasAndContext.canvas = null
    canvasAndContext.context = null
  }
}

export interface WorkerCMapReaderFactoryOptions {
  readonly baseUrl?: string | null
  readonly isCompressed?: boolean
}

export interface WorkerCMapFetchResult {
  readonly cMapData: Uint8Array
  readonly isCompressed: boolean
}

/**
 * 独立于 pdfjs-dist isNodeJS 判定的本地文件系统 CMap 读取工厂：
 * 在 Electron utilityProcess 下 pdfjs-dist 会将 isNodeJS 误判为 false 并回落至 DOMCMapReaderFactory，
 * 本工厂始终通过 Node fs.readFile 直接读取本地 CMap（.bcmap）文件并返回独立 Uint8Array。
 */
export class WorkerCMapReaderFactory {
  readonly baseUrl: string | null
  readonly isCompressed: boolean

  constructor(options: WorkerCMapReaderFactoryOptions = {}) {
    this.baseUrl = options.baseUrl ?? null
    this.isCompressed = options.isCompressed !== false
  }

  async fetch(params: { readonly name?: string }): Promise<WorkerCMapFetchResult> {
    const name = params?.name
    if (!this.baseUrl) {
      throw new Error('Ensure that the `cMapUrl` and `cMapPacked` API parameters are provided.')
    }
    if (!name) {
      throw new Error('CMap name must be specified.')
    }
    const fileName = `${name}${this.isCompressed ? '.bcmap' : ''}`
    const filePath = path.join(this.baseUrl, fileName)
    const buf = await fs.readFile(filePath)
    return {
      cMapData: new Uint8Array(buf),
      isCompressed: this.isCompressed
    }
  }
}

export interface WorkerStandardFontDataFactoryOptions {
  readonly baseUrl?: string | null
}

/**
 * 独立于 pdfjs-dist isNodeJS 判定的本地文件系统标准字体读取工厂：
 * 避免 Electron utilityProcess 下回落至 DOMStandardFontDataFactory 导致依赖浏览器 fetch/document 失败。
 */
export class WorkerStandardFontDataFactory {
  readonly baseUrl: string | null

  constructor(options: WorkerStandardFontDataFactoryOptions = {}) {
    this.baseUrl = options.baseUrl ?? null
  }

  async fetch(params: { readonly filename?: string }): Promise<Uint8Array> {
    const filename = params?.filename
    if (!this.baseUrl) {
      throw new Error('Ensure that the `standardFontDataUrl` API parameter is provided.')
    }
    if (!filename) {
      throw new Error('Font filename must be specified.')
    }
    const filePath = path.join(this.baseUrl, filename)
    const buf = await fs.readFile(filePath)
    return new Uint8Array(buf)
  }
}

export interface WorkerFilterFactoryOptions {
  readonly docId?: string
  readonly ownerDocument?: unknown
}

/**
 * 独立于 pdfjs-dist isNodeJS 判定的无 DOM 滤镜空实现工厂：
 * 匹配 pdfjs-dist BaseFilterFactory / NodeFilterFactory 接口，
 * 彻底阻断 Electron utilityProcess 下误实例化 DOMFilterFactory 访问 globalThis.document。
 */
export class WorkerFilterFactory {
  constructor(_options: WorkerFilterFactoryOptions = {}) {
    // 无 DOM 离屏环境无需创建 SVG 滤镜节点
  }

  addFilter(_maps?: unknown): string {
    return 'none'
  }

  addHCMFilter(_fgColor?: unknown, _bgColor?: unknown): string {
    return 'none'
  }

  addAlphaFilter(_map?: unknown): string {
    return 'none'
  }

  addLuminosityFilter(_map?: unknown): string {
    return 'none'
  }

  addHighlightHCMFilter(
    _filterName?: unknown,
    _fgColor?: unknown,
    _bgColor?: unknown,
    _newFgColor?: unknown,
    _newBgColor?: unknown
  ): string {
    return 'none'
  }

  destroy(_keepHCM = false): void {
    // 无 DOM 滤镜资源需要释放
  }
}

/** 在加载 pdfjs-dist 前预先以顶层 @napi-rs/canvas 对齐全局画布几何类，避免其内部回退加载嵌套旧版 polyfill */
function ensureTopLevelCanvasGlobals(): void {
  const g = globalThis as Record<string, unknown>
  if (!g.DOMMatrix) g.DOMMatrix = DOMMatrix
  if (!g.ImageData) g.ImageData = ImageData
  if (!g.Path2D) g.Path2D = Path2D
}

interface PdfJsResolvedPaths {
  readonly entryPath: string
  readonly workerEntryPath: string
  readonly cMapUrl: string
  readonly standardFontDataUrl: string
}

let cachedPdfJsPaths: PdfJsResolvedPaths | null = null

/** 解析 pdfjs-dist 本地精简入口、Worker 入口以及 CMap/标准字体的真实本地文件系统目录路径 */
function resolvePdfJsPaths(): PdfJsResolvedPaths {
  if (cachedPdfJsPaths) return cachedPdfJsPaths
  const entryPath = require.resolve('pdfjs-dist/legacy/build/pdf.min.mjs')
  const workerEntryPath = require.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs')
  const pkgRoot = path.resolve(path.dirname(entryPath), '..', '..')
  cachedPdfJsPaths = {
    entryPath,
    workerEntryPath,
    cMapUrl: path.join(pkgRoot, 'cmaps') + path.sep,
    standardFontDataUrl: path.join(pkgRoot, 'standard_fonts') + path.sep
  }
  return cachedPdfJsPaths
}

export interface BuildPdfJsDocumentOptionsParams {
  /** 待解析 PDF 二进制数据 */
  readonly data: Uint8Array
  /** 本地 CMap 目录路径（默认自动解析 pdfjs-dist/cmaps） */
  readonly cMapUrl?: string
  /** 本地标准字体目录路径（默认自动解析 pdfjs-dist/standard_fonts） */
  readonly standardFontDataUrl?: string
  /** 可选 PDF 密码 */
  readonly password?: string
}

/**
 * 统一构造 pdfjs-dist getDocument(...) 参数对象：
 * 显式注入自定义无 DOM 工厂并关闭浏览器专有特性，确保在 Electron utilityProcess（isNodeJS===false）与纯 Node 下行为完全一致。
 */
export function buildPdfJsDocumentOptions(
  params: BuildPdfJsDocumentOptionsParams
): Record<string, unknown> {
  ensureTopLevelCanvasGlobals()
  const resolvedPaths =
    params.cMapUrl && params.standardFontDataUrl ? null : resolvePdfJsPaths()
  const cMapUrl = params.cMapUrl ?? resolvedPaths!.cMapUrl
  const standardFontDataUrl = params.standardFontDataUrl ?? resolvedPaths!.standardFontDataUrl
  // pdfjs-dist 要求传入纯 Uint8Array 而非 Node Buffer 实例
  const normalizedData = Buffer.isBuffer(params.data)
    ? new Uint8Array(params.data.buffer, params.data.byteOffset, params.data.byteLength)
    : params.data

  return {
    data: normalizedData,
    ...(params.password !== undefined ? { password: params.password } : {}),
    cMapUrl,
    cMapPacked: true,
    standardFontDataUrl,
    useWorkerFetch: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    CanvasFactory: WorkerCanvasFactory,
    CMapReaderFactory: WorkerCMapReaderFactory,
    StandardFontDataFactory: WorkerStandardFontDataFactory,
    FilterFactory: WorkerFilterFactory,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0
  }
}

let cachedPdfJs: {
  readonly module: PdfJsModuleLike
  readonly cMapUrl: string
  readonly standardFontDataUrl: string
} | null = null

export async function loadPdfJs(): Promise<{
  readonly module: PdfJsModuleLike
  readonly cMapUrl: string
  readonly standardFontDataUrl: string
}> {
  if (cachedPdfJs) return cachedPdfJs
  ensureTopLevelCanvasGlobals()
  const { entryPath, workerEntryPath, cMapUrl, standardFontDataUrl } = resolvePdfJsPaths()
  const mod = (await import(pathToFileURL(entryPath).href)) as PdfJsModuleLike
  // 无论纯 Node 还是 Electron utilityProcess，pdf.min.mjs 可能默认预填 './pdf.worker.mjs' 或留空；
  // 打包裁剪后仅保留 pdf.worker.min.mjs，必须无条件覆写为本地 pdf.worker.min.mjs 的 file:// URL。
  if (mod.GlobalWorkerOptions) {
    mod.GlobalWorkerOptions.workerSrc = pathToFileURL(workerEntryPath).href
  }
  cachedPdfJs = {
    module: mod,
    cMapUrl,
    standardFontDataUrl
  }
  return cachedPdfJs
}

async function handleDocumentPdfInspect(
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<DocumentPdfInspectResponse> {
  const inputPath = String(payload.inputPath ?? '')
  const password = typeof payload.password === 'string' ? payload.password : undefined
  const extractText = payload.extractText === true
  const maxTextPages =
    typeof payload.maxTextPages === 'number' && Number.isInteger(payload.maxTextPages) && payload.maxTextPages > 0
      ? payload.maxTextPages
      : 100

  const stat = await fs.stat(inputPath)
  const fileBuffer = await fs.readFile(inputPath)
  if (signal.aborted) {
    throw new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'PDF inspection cancelled')
  }

  const { module: pdfjs, cMapUrl, standardFontDataUrl } = await loadPdfJs()
  const loadingTask = pdfjs.getDocument(
    buildPdfJsDocumentOptions({
      data: fileBuffer,
      cMapUrl,
      standardFontDataUrl,
      ...(password !== undefined ? { password } : {})
    })
  )

  let doc: Awaited<typeof loadingTask.promise> | null = null
  try {
    doc = await loadingTask.promise
    const metadata = await doc.getMetadata().catch(() => ({ info: undefined }))
    const info = metadata?.info ?? {}
    const title = typeof info.Title === 'string' && info.Title.trim() ? info.Title.trim() : undefined
    const author = typeof info.Author === 'string' && info.Author.trim() ? info.Author.trim() : undefined
    const encrypted = Boolean(info.IsEncrypted || info.EncryptFilterName || password !== undefined)

    const pages: DocumentPdfPageInfo[] = []
    const textParts: string[] = []
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      if (signal.aborted) {
        throw new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'PDF inspection cancelled')
      }
      const page = await doc.getPage(pageNumber)
      try {
        const viewport = page.getViewport({ scale: 1 })
        let pageText: string | undefined
        if (extractText && pageNumber <= maxTextPages) {
          const textContent = await page.getTextContent()
          const lines: string[] = []
          let currentLine = ''
          for (const item of textContent.items) {
            if (typeof item.str === 'string') {
              currentLine += item.str
            }
            if (item.hasEOL) {
              lines.push(currentLine)
              currentLine = ''
            }
          }
          if (currentLine) lines.push(currentLine)
          pageText = lines.join('\n').trim()
          textParts.push(pageText)
        }
        pages.push({
          pageNumber,
          widthPt: Number(viewport.width.toFixed(2)),
          heightPt: Number(viewport.height.toFixed(2)),
          ...(pageText !== undefined ? { text: pageText } : {})
        })
      } finally {
        page.cleanup()
      }
    }

    return {
      pageCount: doc.numPages,
      encrypted,
      sizeBytes: stat.size,
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      pages,
      ...(extractText ? { fullText: textParts.join('\n\n') } : {})
    }
  } catch (error) {
    if (error instanceof WorkerCodedError) throw error
    const errName = error instanceof Error ? error.name : ''
    if (errName === 'PasswordException') {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'PDF document is password-protected or password is incorrect',
        'validation'
      )
    }
    throw new WorkerCodedError(
      TOOL_RUNTIME_ERROR_CODES.executionFailed,
      `Failed to inspect PDF document: ${error instanceof Error ? error.message : String(error)}`,
      'executing'
    )
  } finally {
    if (doc) {
      await doc.destroy().catch(() => undefined)
    } else {
      await loadingTask.destroy().catch(() => undefined)
    }
  }
}

interface EmbeddedPdfImage {
  readonly width: number
  readonly height: number
  readonly colorSpace: '/DeviceRGB' | '/DeviceGray' | '/DeviceCMYK'
  readonly bitsPerComponent: number
  readonly filter: '/DCTDecode' | '/FlateDecode'
  readonly data: Buffer
  readonly alphaData?: Buffer
}

/** 遍历 JPEG 头部 Marker 段（SOI 之后直至 SOS/EOI），供 SOF 尺寸解析与 EXIF 读取复用 */
function scanJpegSegments(
  buffer: Buffer,
  visitor: (marker: number, lengthOffset: number, segLen: number) => boolean | void
): void {
  let offset = 2
  while (offset + 3 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    while (offset < buffer.length && buffer[offset] === 0xff) {
      offset += 1
    }
    if (offset >= buffer.length) break
    const marker = buffer[offset]!
    offset += 1
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > buffer.length) break
    const segLen = buffer.readUInt16BE(offset)
    if (segLen < 2 || offset + segLen > buffer.length) break
    if (visitor(marker, offset, segLen) === true) {
      break
    }
    offset += segLen
  }
}

function isJpegSofMarker(marker: number): boolean {
  return (
    marker === 0xc0 ||
    marker === 0xc1 ||
    marker === 0xc2 ||
    marker === 0xc3 ||
    marker === 0xc5 ||
    marker === 0xc6 ||
    marker === 0xc7 ||
    marker === 0xc9 ||
    marker === 0xca ||
    marker === 0xcb
  )
}

function parseJpegSof(buffer: Buffer): { width: number; height: number; components: number } {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    throw new WorkerCodedError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'Invalid JPEG file header'
    )
  }
  let found: { width: number; height: number; components: number } | null = null
  scanJpegSegments(buffer, (marker, offset) => {
    if (isJpegSofMarker(marker) && offset + 8 <= buffer.length) {
      const height = buffer.readUInt16BE(offset + 3)
      const width = buffer.readUInt16BE(offset + 5)
      const components = buffer[offset + 7]!
      if (width <= 0 || height <= 0) {
        throw new WorkerCodedError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          'JPEG image has zero dimensions'
        )
      }
      found = { width, height, components }
      return true
    }
    return false
  })
  if (found) return found
  throw new WorkerCodedError(
    TOOL_RUNTIME_ERROR_CODES.policyViolation,
    'Unable to locate JPEG SOF dimensions header'
  )
}

function decodeImageForPdfEmbedding(buffer: Buffer, fileName: string): EmbeddedPdfImage {
  // JPEG 原生 /DCTDecode 嵌入
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    const sof = parseJpegSof(buffer)
    const colorSpace: EmbeddedPdfImage['colorSpace'] =
      sof.components === 1
        ? '/DeviceGray'
        : sof.components === 4
          ? '/DeviceCMYK'
          : '/DeviceRGB'
    return {
      width: sof.width,
      height: sof.height,
      colorSpace,
      bitsPerComponent: 8,
      filter: '/DCTDecode',
      data: buffer
    }
  }

  // PNG 通过 pngjs 解码真实 RGBA 像素并压缩为 RGB + 可选 SMask
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    const png = PNG.sync.read(buffer)
    const pixelCount = png.width * png.height
    const rgb = Buffer.allocUnsafe(pixelCount * 3)
    const alpha = Buffer.allocUnsafe(pixelCount)
    let hasTransparency = false
    for (let i = 0; i < pixelCount; i += 1) {
      const srcIdx = i * 4
      const dstIdx = i * 3
      rgb[dstIdx] = png.data[srcIdx]!
      rgb[dstIdx + 1] = png.data[srcIdx + 1]!
      rgb[dstIdx + 2] = png.data[srcIdx + 2]!
      const a = png.data[srcIdx + 3]!
      alpha[i] = a
      if (a < 255) hasTransparency = true
    }
    return {
      width: png.width,
      height: png.height,
      colorSpace: '/DeviceRGB',
      bitsPerComponent: 8,
      filter: '/FlateDecode',
      data: zlib.deflateSync(rgb),
      ...(hasTransparency ? { alphaData: zlib.deflateSync(alpha) } : {})
    }
  }

  throw new WorkerCodedError(
    TOOL_RUNTIME_ERROR_CODES.policyViolation,
    `Unsupported image format for images-to-pdf: "${fileName}" (only PNG and JPEG are supported)`,
    'validation'
  )
}

function buildPdfFromEmbeddedImages(images: readonly EmbeddedPdfImage[]): Buffer {
  const chunks: Buffer[] = []
  const offsets: number[] = [0] // 索引 0 为空闲对象 0
  let currentOffset = 0

  const pushBytes = (buf: Buffer): void => {
    chunks.push(buf)
    currentOffset += buf.byteLength
  }

  const pushStr = (text: string): void => {
    pushBytes(Buffer.from(text, 'latin1'))
  }

  // PDF 1.4 文件头 + 二进制注释行
  pushBytes(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]))

  // 预分配对象编号：1=Catalog, 2=Pages
  let nextObjNum = 3
  interface PagePlan {
    readonly pageObj: number
    readonly contentObj: number
    readonly imageObj: number
    readonly smaskObj?: number
    readonly img: EmbeddedPdfImage
  }
  const pagePlans: PagePlan[] = []
  for (const img of images) {
    const pageObj = nextObjNum++
    const contentObj = nextObjNum++
    const imageObj = nextObjNum++
    const smaskObj = img.alphaData ? nextObjNum++ : undefined
    pagePlans.push({
      pageObj,
      contentObj,
      imageObj,
      ...(smaskObj !== undefined ? { smaskObj } : {}),
      img
    })
  }

  const startObj = (objNum: number): void => {
    offsets[objNum] = currentOffset
    pushStr(`${objNum} 0 obj\n`)
  }

  // 1 0 obj: Catalog
  startObj(1)
  pushStr('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')

  // 2 0 obj: Pages
  startObj(2)
  const kidsRefs = pagePlans.map((p) => `${p.pageObj} 0 R`).join(' ')
  pushStr(`<< /Type /Pages /Count ${pagePlans.length} /Kids [ ${kidsRefs} ] >>\nendobj\n`)

  for (const plan of pagePlans) {
    const { width, height } = plan.img
    // Page object（1px = 1pt 保持精确比例，避免缩放失真）
    startObj(plan.pageObj)
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im0 ${plan.imageObj} 0 R >> >> /Contents ${plan.contentObj} 0 R >>\nendobj\n`
    )

    // Content stream
    const contentStream = Buffer.from(`q\n${width} 0 0 ${height} 0 0 cm\n/Im0 Do\nQ\n`, 'latin1')
    startObj(plan.contentObj)
    pushStr(`<< /Length ${contentStream.byteLength} >>\nstream\n`)
    pushBytes(contentStream)
    pushStr('\nendstream\nendobj\n')

    // Image XObject
    startObj(plan.imageObj)
    const smaskEntry = plan.smaskObj !== undefined ? ` /SMask ${plan.smaskObj} 0 R` : ''
    pushStr(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${plan.img.colorSpace} /BitsPerComponent ${plan.img.bitsPerComponent} /Filter ${plan.img.filter}${smaskEntry} /Length ${plan.img.data.byteLength} >>\nstream\n`
    )
    pushBytes(plan.img.data)
    pushStr('\nendstream\nendobj\n')

    // Optional Alpha SMask
    if (plan.smaskObj !== undefined && plan.img.alphaData) {
      startObj(plan.smaskObj)
      pushStr(
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${plan.img.alphaData.byteLength} >>\nstream\n`
      )
      pushBytes(plan.img.alphaData)
      pushStr('\nendstream\nendobj\n')
    }
  }

  // xref table
  const xrefOffset = currentOffset
  pushStr(`xref\n0 ${nextObjNum}\n`)
  pushStr('0000000000 65535 f \n')
  for (let i = 1; i < nextObjNum; i += 1) {
    const off = String(offsets[i] ?? 0).padStart(10, '0')
    pushStr(`${off} 00000 n \n`)
  }
  pushStr(`trailer\n<< /Size ${nextObjNum} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`)

  return Buffer.concat(chunks)
}

async function handleDocumentImagesToPdf(
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<{ readonly outputBytes: number; readonly pageCount: number }> {
  const inputPaths = Array.isArray(payload.inputPaths) ? payload.inputPaths.map(String) : []
  const outputPath = String(payload.outputPath ?? '')
  const overwrite = payload.overwrite === true

  if (inputPaths.length === 0) {
    throw new WorkerCodedError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'images-to-pdf requires at least one image input',
      'validation'
    )
  }

  if (!overwrite) {
    const exists = await fs.lstat(outputPath).then(() => true).catch(() => false)
    if (exists) {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Output PDF "${path.basename(outputPath)}" already exists and overwrite is false`,
        'validation'
      )
    }
  }

  const embeddedImages: EmbeddedPdfImage[] = []
  for (const imgPath of inputPaths) {
    if (signal.aborted) {
      throw new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'images-to-pdf cancelled')
    }
    const buf = await fs.readFile(imgPath)
    embeddedImages.push(decodeImageForPdfEmbedding(buf, path.basename(imgPath)))
  }

  const pdfBuffer = buildPdfFromEmbeddedImages(embeddedImages)
  await fs.mkdir(path.dirname(outputPath), { recursive: true })
  const tmpPath = buildWorkerTempPath(outputPath, 'pdf')
  let committed = false

  try {
    await fs.writeFile(tmpPath, pdfBuffer)
    // 落盘前通过 pdfjs-dist inspect 复验生成 PDF 合法且页数非零，杜绝空文件或损坏 PDF 覆盖目标
    const verified = await handleDocumentPdfInspect({ inputPath: tmpPath }, signal)
    if (verified.pageCount !== embeddedImages.length || verified.pageCount <= 0) {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.executionFailed,
        `Generated PDF failed verification (expected ${embeddedImages.length} pages, got ${verified.pageCount})`,
        'verifying'
      )
    }
    if (!overwrite) {
      const existsNow = await fs.lstat(outputPath).then(() => true).catch(() => false)
      if (existsNow) {
        throw new WorkerCodedError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `Output PDF "${path.basename(outputPath)}" already exists and overwrite is false`,
          'finalizing'
        )
      }
    }
    await fs.rename(tmpPath, outputPath)
    committed = true
    return {
      outputBytes: pdfBuffer.byteLength,
      pageCount: verified.pageCount
    }
  } finally {
    if (!committed) {
      await fs.unlink(tmpPath).catch(() => undefined)
    }
  }
}

async function handleDocumentPdfRender(
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<{ readonly files: readonly string[]; readonly pageCount: number }> {
  const inputPath = String(payload.inputPath ?? '')
  const outputDir = String(payload.outputDir ?? '')
  const dpi = typeof payload.dpi === 'number' && Number.isFinite(payload.dpi) ? payload.dpi : 150
  const format = payload.format === 'jpeg' ? 'jpeg' : 'png'
  const password = typeof payload.password === 'string' ? payload.password : undefined
  const requestedPages = Array.isArray(payload.pages)
    ? payload.pages.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1)
    : undefined

  if (format === 'jpeg') {
    throw new WorkerCodedError(
      TOOL_RUNTIME_ERROR_CODES.toolBinaryUnavailable,
      'JPEG PDF page rendering requires external image encoder; use format="png" for zero-dependency isolated rendering',
      'validation'
    )
  }

  const fileBuffer = await fs.readFile(inputPath)
  await fs.mkdir(outputDir, { recursive: true })
  const { module: pdfjs, cMapUrl, standardFontDataUrl } = await loadPdfJs()
  const loadingTask = pdfjs.getDocument(
    buildPdfJsDocumentOptions({
      data: fileBuffer,
      cMapUrl,
      standardFontDataUrl,
      ...(password !== undefined ? { password } : {})
    })
  )

  let doc: Awaited<typeof loadingTask.promise> | null = null
  try {
    doc = await loadingTask.promise
    const pageNumbers =
      requestedPages && requestedPages.length > 0
        ? Array.from(new Set(requestedPages)).filter((p) => p <= doc!.numPages)
        : Array.from({ length: doc.numPages }, (_, idx) => idx + 1)

    if (pageNumbers.length === 0) {
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        'No valid pages selected for PDF rendering',
        'validation'
      )
    }

    const scale = dpi / 72
    const files: string[] = []
    for (const pageNumber of pageNumbers) {
      if (signal.aborted) {
        throw new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'PDF rendering cancelled')
      }
      const page = await doc.getPage(pageNumber)
      try {
        const baseViewport = page.getViewport({ scale })
        const sizeScale = Math.min(1, 8192 / Math.max(baseViewport.width, baseViewport.height))
        const viewport = page.getViewport({ scale: scale * sizeScale })
        const width = Math.max(1, Math.min(8192, Math.round(viewport.width)))
        const height = Math.max(1, Math.min(8192, Math.round(viewport.height)))
        const canvas = createCanvas(width, height)
        const canvasContext = canvas.getContext('2d')
        canvasContext.fillStyle = '#ffffff'
        canvasContext.fillRect(0, 0, width, height)
        await page.render({ canvasContext, viewport, background: '#ffffff' }).promise

        const outFile = path.join(outputDir, `page-${String(pageNumber).padStart(4, '0')}.png`)
        const outBuf = canvas.toBuffer('image/png')
        await atomicWriteBuffer(outFile, outBuf, true)
        files.push(outFile)
      } finally {
        page.cleanup()
      }
    }

    return { files, pageCount: files.length }
  } catch (error) {
    if (error instanceof WorkerCodedError) throw error
    throw new WorkerCodedError(
      TOOL_RUNTIME_ERROR_CODES.executionFailed,
      `Failed to render PDF pages: ${error instanceof Error ? error.message : String(error)}`,
      'executing'
    )
  } finally {
    if (doc) {
      await doc.destroy().catch(() => undefined)
    } else {
      await loadingTask.destroy().catch(() => undefined)
    }
  }
}

// ======================= 3. 图片头、EXIF/GPS 解析与真实剥离/像素处理 =======================

const IFD0_TAG_NAMES: Readonly<Record<number, string>> = {
  0x010f: 'Make',
  0x0110: 'Model',
  0x0112: 'Orientation',
  0x0131: 'Software',
  0x0132: 'DateTime',
  0x013b: 'Artist',
  0x8298: 'Copyright'
}

const EXIF_TAG_NAMES: Readonly<Record<number, string>> = {
  0x829a: 'ExposureTime',
  0x829d: 'FNumber',
  0x8827: 'ISO',
  0x9003: 'DateTimeOriginal',
  0x9004: 'CreateDate',
  0x920a: 'FocalLength',
  0xa434: 'LensModel'
}

function readU16(buf: Buffer, off: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt16LE(off) : buf.readUInt16BE(off)
}

function readU32(buf: Buffer, off: number, littleEndian: boolean): number {
  return littleEndian ? buf.readUInt32LE(off) : buf.readUInt32BE(off)
}

function readTiffValue(
  tiff: Buffer,
  type: number,
  count: number,
  valueFieldOffset: number,
  littleEndian: boolean
): string | number | number[] | undefined {
  const typeSizeMap: Readonly<Record<number, number>> = {
    1: 1,
    2: 1,
    3: 2,
    4: 4,
    5: 8,
    7: 1,
    9: 4,
    10: 8
  }
  const unitSize = typeSizeMap[type]
  if (!unitSize || count <= 0 || count > 4096) return undefined
  const totalBytes = unitSize * count
  const dataOffset = totalBytes <= 4 ? valueFieldOffset : readU32(tiff, valueFieldOffset, littleEndian)
  if (dataOffset < 0 || dataOffset + totalBytes > tiff.length) return undefined

  if (type === 2) {
    return tiff
      .subarray(dataOffset, dataOffset + totalBytes)
      .toString('utf8')
      .replace(/\0+$/g, '')
      .trim()
  }
  if (type === 3) {
    if (count === 1) return readU16(tiff, dataOffset, littleEndian)
    const nums: number[] = []
    for (let i = 0; i < count; i += 1) nums.push(readU16(tiff, dataOffset + i * 2, littleEndian))
    return nums
  }
  if (type === 4) {
    if (count === 1) return readU32(tiff, dataOffset, littleEndian)
    const nums: number[] = []
    for (let i = 0; i < count; i += 1) nums.push(readU32(tiff, dataOffset + i * 4, littleEndian))
    return nums
  }
  if (type === 5) {
    const nums: number[] = []
    for (let i = 0; i < count; i += 1) {
      const num = readU32(tiff, dataOffset + i * 8, littleEndian)
      const den = readU32(tiff, dataOffset + i * 8 + 4, littleEndian)
      nums.push(den !== 0 ? Number((num / den).toFixed(6)) : 0)
    }
    return count === 1 ? nums[0] : nums
  }
  return undefined
}

function parseTiffExifPayload(tiff: Buffer): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {}
  if (tiff.length < 8) return result
  const byteOrder = tiff.toString('latin1', 0, 2)
  if (byteOrder !== 'II' && byteOrder !== 'MM') return result
  const littleEndian = byteOrder === 'II'
  if (readU16(tiff, 2, littleEndian) !== 42) return result

  const ifd0Offset = readU32(tiff, 4, littleEndian)
  let exifIfdOffset: number | undefined
  let gpsIfdOffset: number | undefined

  const readIfd = (
    offset: number,
    tagMap: Readonly<Record<number, string>>,
    onSpecial?: (tag: number, type: number, count: number, valOff: number) => void
  ): void => {
    if (offset < 8 || offset + 2 > tiff.length) return
    const entryCount = readU16(tiff, offset, littleEndian)
    for (let i = 0; i < entryCount; i += 1) {
      const entryOff = offset + 2 + i * 12
      if (entryOff + 12 > tiff.length) break
      const tag = readU16(tiff, entryOff, littleEndian)
      const type = readU16(tiff, entryOff + 2, littleEndian)
      const count = readU32(tiff, entryOff + 4, littleEndian)
      const valOff = entryOff + 8
      if (onSpecial) onSpecial(tag, type, count, valOff)
      const name = tagMap[tag]
      if (!name) continue
      const parsed = readTiffValue(tiff, type, count, valOff, littleEndian)
      if (typeof parsed === 'string' && parsed.length > 0) {
        result[name] = parsed
      } else if (typeof parsed === 'number' && Number.isFinite(parsed)) {
        result[name] = parsed
      }
    }
  }

  readIfd(ifd0Offset, IFD0_TAG_NAMES, (tag, type, count, valOff) => {
    if (tag === 0x8769) {
      const v = readTiffValue(tiff, type, count, valOff, littleEndian)
      if (typeof v === 'number') exifIfdOffset = v
    } else if (tag === 0x8825) {
      const v = readTiffValue(tiff, type, count, valOff, littleEndian)
      if (typeof v === 'number') gpsIfdOffset = v
    }
  })

  if (exifIfdOffset !== undefined) {
    readIfd(exifIfdOffset, EXIF_TAG_NAMES)
  }

  if (gpsIfdOffset !== undefined && gpsIfdOffset + 2 <= tiff.length) {
    let latRef = 'N'
    let lonRef = 'E'
    let latDms: number[] | undefined
    let lonDms: number[] | undefined
    const gpsCount = readU16(tiff, gpsIfdOffset, littleEndian)
    for (let i = 0; i < gpsCount; i += 1) {
      const entryOff = gpsIfdOffset + 2 + i * 12
      if (entryOff + 12 > tiff.length) break
      const tag = readU16(tiff, entryOff, littleEndian)
      const type = readU16(tiff, entryOff + 2, littleEndian)
      const count = readU32(tiff, entryOff + 4, littleEndian)
      const valOff = entryOff + 8
      const parsed = readTiffValue(tiff, type, count, valOff, littleEndian)
      if (tag === 0x0001 && typeof parsed === 'string') latRef = parsed
      else if (tag === 0x0002 && Array.isArray(parsed) && parsed.length >= 3) latDms = parsed
      else if (tag === 0x0003 && typeof parsed === 'string') lonRef = parsed
      else if (tag === 0x0004 && Array.isArray(parsed) && parsed.length >= 3) lonDms = parsed
      else if (tag === 0x0006 && typeof parsed === 'number') result.GPSAltitude = parsed
    }
    if (latDms) {
      const deg = (latDms[0] ?? 0) + (latDms[1] ?? 0) / 60 + (latDms[2] ?? 0) / 3600
      result.GPSLatitude = Number((latRef === 'S' ? -deg : deg).toFixed(6))
    }
    if (lonDms) {
      const deg = (lonDms[0] ?? 0) + (lonDms[1] ?? 0) / 60 + (lonDms[2] ?? 0) / 3600
      result.GPSLongitude = Number((lonRef === 'W' ? -deg : deg).toFixed(6))
    }
  }

  return result
}

function inspectImageBuffer(buffer: Buffer, displayName: string, sizeBytes: number): ImageInspectItem {
  // 1. PNG
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    const width = buffer.readUInt32BE(16)
    const height = buffer.readUInt32BE(20)
    const colorType = buffer[25] ?? 2
    const hasAlpha = colorType === 4 || colorType === 6
    const colorSpace = colorType === 0 || colorType === 4 ? 'grayscale' : colorType === 3 ? 'indexed' : 'srgb'
    let hasExif = false
    let exif: Record<string, string | number | boolean> | undefined

    let offset = 8
    while (offset + 12 <= buffer.length) {
      const len = buffer.readUInt32BE(offset)
      const type = buffer.toString('latin1', offset + 4, offset + 8)
      const dataStart = offset + 8
      if (dataStart + len + 4 > buffer.length) break
      if (type === 'eXIf') {
        hasExif = true
        exif = parseTiffExifPayload(buffer.subarray(dataStart, dataStart + len))
      }
      if (type === 'IEND') break
      offset = dataStart + len + 4
    }

    return {
      displayName,
      format: 'png',
      width,
      height,
      sizeBytes,
      colorSpace,
      hasAlpha,
      hasExif,
      ...(exif && Object.keys(exif).length > 0 ? { exif } : {})
    }
  }

  // 2. JPEG
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let width = 0
    let height = 0
    let components = 3
    let hasExif = false
    let exif: Record<string, string | number | boolean> | undefined

    scanJpegSegments(buffer, (marker, offset, segLen) => {
      if (isJpegSofMarker(marker) && offset + 8 <= buffer.length) {
        height = buffer.readUInt16BE(offset + 3)
        width = buffer.readUInt16BE(offset + 5)
        components = buffer[offset + 7]!
      } else if (marker === 0xe1 && segLen > 8) {
        const header = buffer.toString('latin1', offset + 2, offset + 8)
        if (header === 'Exif\0\0') {
          hasExif = true
          exif = parseTiffExifPayload(buffer.subarray(offset + 8, offset + segLen))
        }
      }
    })

    const colorSpace = components === 1 ? 'grayscale' : components === 4 ? 'cmyk' : 'srgb'
    return {
      displayName,
      format: 'jpeg',
      width,
      height,
      sizeBytes,
      colorSpace,
      hasAlpha: false,
      hasExif,
      ...(exif && Object.keys(exif).length > 0 ? { exif } : {})
    }
  }

  // 3. WebP
  if (
    buffer.length >= 30 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  ) {
    let width = 0
    let height = 0
    let hasAlpha = false
    let hasExif = false
    let exif: Record<string, string | number | boolean> | undefined

    let offset = 12
    while (offset + 8 <= buffer.length) {
      const chunkId = buffer.toString('latin1', offset, offset + 4)
      const chunkSize = buffer.readUInt32LE(offset + 4)
      const dataStart = offset + 8
      if (dataStart + chunkSize > buffer.length) break
      if (chunkId === 'VP8X' && chunkSize >= 10) {
        hasAlpha = ((buffer[dataStart] ?? 0) & 0x10) !== 0
        width = 1 + (buffer[dataStart + 4]! | (buffer[dataStart + 5]! << 8) | (buffer[dataStart + 6]! << 16))
        height = 1 + (buffer[dataStart + 7]! | (buffer[dataStart + 8]! << 8) | (buffer[dataStart + 9]! << 16))
      } else if (chunkId === 'VP8 ' && chunkSize >= 10 && width === 0) {
        width = buffer.readUInt16LE(dataStart + 6) & 0x3fff
        height = buffer.readUInt16LE(dataStart + 8) & 0x3fff
      } else if (chunkId === 'VP8L' && chunkSize >= 5 && width === 0) {
        const bits = buffer.readUInt32LE(dataStart + 1)
        width = (bits & 0x3fff) + 1
        height = ((bits >>> 14) & 0x3fff) + 1
        hasAlpha = ((bits >>> 28) & 1) === 1
      } else if (chunkId === 'EXIF') {
        hasExif = true
        const rawExif = buffer.subarray(dataStart, dataStart + chunkSize)
        const tiffSlice =
          rawExif.length >= 6 && rawExif.toString('latin1', 0, 6) === 'Exif\0\0'
            ? rawExif.subarray(6)
            : rawExif
        exif = parseTiffExifPayload(tiffSlice)
      }
      offset = dataStart + chunkSize + (chunkSize % 2)
    }

    return {
      displayName,
      format: 'webp',
      width,
      height,
      sizeBytes,
      colorSpace: 'srgb',
      hasAlpha,
      hasExif,
      ...(exif && Object.keys(exif).length > 0 ? { exif } : {})
    }
  }

  // 4. GIF
  if (
    buffer.length >= 10 &&
    (buffer.toString('latin1', 0, 6) === 'GIF87a' || buffer.toString('latin1', 0, 6) === 'GIF89a')
  ) {
    return {
      displayName,
      format: 'gif',
      width: buffer.readUInt16LE(6),
      height: buffer.readUInt16LE(8),
      sizeBytes,
      colorSpace: 'indexed',
      hasAlpha: true,
      hasExif: false
    }
  }

  // 5. BMP
  if (buffer.length >= 26 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    const width = Math.abs(buffer.readInt32LE(18))
    const height = Math.abs(buffer.readInt32LE(22))
    const bpp = buffer.length >= 30 ? buffer.readUInt16LE(28) : 24
    return {
      displayName,
      format: 'bmp',
      width,
      height,
      sizeBytes,
      colorSpace: 'srgb',
      hasAlpha: bpp === 32,
      hasExif: false
    }
  }

  // 6. ICO
  if (
    buffer.length >= 22 &&
    buffer.readUInt16LE(0) === 0 &&
    buffer.readUInt16LE(2) === 1
  ) {
    const count = buffer.readUInt16LE(4)
    let bestW = 0
    let bestH = 0
    for (let i = 0; i < count && 6 + (i + 1) * 16 <= buffer.length; i += 1) {
      const off = 6 + i * 16
      const w = buffer[off]! === 0 ? 256 : buffer[off]!
      const h = buffer[off + 1]! === 0 ? 256 : buffer[off + 1]!
      if (w * h > bestW * bestH) {
        bestW = w
        bestH = h
      }
    }
    return {
      displayName,
      format: 'ico',
      width: bestW,
      height: bestH,
      sizeBytes,
      colorSpace: 'srgb',
      hasAlpha: true,
      hasExif: false
    }
  }

  throw new WorkerCodedError(
    TOOL_RUNTIME_ERROR_CODES.policyViolation,
    `Unrecognized or corrupted image format for "${displayName}"`,
    'executing'
  )
}

async function handleImageInspect(
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<{ readonly items: readonly ImageInspectItem[] }> {
  const files = Array.isArray(payload.files)
    ? (payload.files as Array<{ path: string; displayName: string; sizeBytes: number }>)
    : []
  const items: ImageInspectItem[] = []
  for (const file of files) {
    if (signal.aborted) {
      throw new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Image inspection cancelled')
    }
    const buf = await fs.readFile(file.path)
    items.push(inspectImageBuffer(buf, file.displayName, file.sizeBytes || buf.byteLength))
  }
  return { items }
}

/** 真实剥离 JPEG 中所有 APP1(EXIF/XMP)、APP13(IPTC) 与 COM 段，完整保留图像编码流与 ICC Profile */
function stripJpegMetadataSegments(input: Buffer): Buffer {
  if (input.length < 4 || input[0] !== 0xff || input[1] !== 0xd8) {
    throw new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.policyViolation, 'Invalid JPEG input')
  }
  const outputChunks: Buffer[] = [input.subarray(0, 2)]
  let offset = 2

  while (offset + 1 < input.length) {
    if (input[offset] !== 0xff) {
      outputChunks.push(input.subarray(offset))
      break
    }
    const markerStart = offset
    while (offset < input.length && input[offset] === 0xff) {
      offset += 1
    }
    if (offset >= input.length) break
    const marker = input[offset]!
    offset += 1

    // SOS (Start of Scan): 后续直至文件末尾均为压缩图像扫描数据与 EOI，原样保留
    if (marker === 0xda) {
      outputChunks.push(input.subarray(markerStart))
      break
    }
    if (marker === 0xd9) {
      outputChunks.push(input.subarray(markerStart, offset))
      break
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      outputChunks.push(input.subarray(markerStart, offset))
      continue
    }
    if (offset + 2 > input.length) break
    const segLen = input.readUInt16BE(offset)
    if (segLen < 2 || offset + segLen > input.length) break
    const segEnd = offset + segLen

    // 剥离 APP1 (0xE1 EXIF/XMP)、APP13 (0xED Photoshop IPTC)、COM (0xFE 注释)
    const shouldStrip = marker === 0xe1 || marker === 0xed || marker === 0xfe
    if (!shouldStrip) {
      outputChunks.push(input.subarray(markerStart, segEnd))
    }
    offset = segEnd
  }

  return Buffer.concat(outputChunks)
}

function parseHexRgbaColor(raw: string | undefined): [number, number, number, number] {
  if (!raw) return [0, 0, 0, 0]
  const hex = raw.trim().replace(/^#/, '')
  if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
      255
    ]
  }
  if (/^[0-9a-fA-F]{8}$/.test(hex)) {
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
      Number.parseInt(hex.slice(6, 8), 16)
    ]
  }
  return [255, 255, 255, 255]
}

function cropRgba(
  src: { width: number; height: number; data: Buffer },
  crop: ImageCropOption
): { width: number; height: number; data: Buffer } {
  const x0 = Math.max(0, Math.min(src.width - 1, crop.x))
  const y0 = Math.max(0, Math.min(src.height - 1, crop.y))
  const w = Math.max(1, Math.min(src.width - x0, crop.width))
  const h = Math.max(1, Math.min(src.height - y0, crop.height))
  const out = Buffer.allocUnsafe(w * h * 4)
  for (let y = 0; y < h; y += 1) {
    const srcStart = ((y0 + y) * src.width + x0) * 4
    src.data.copy(out, y * w * 4, srcStart, srcStart + w * 4)
  }
  return { width: w, height: h, data: out }
}

function rotateRgba(
  src: { width: number; height: number; data: Buffer },
  angle: ImageRotateAngle
): { width: number; height: number; data: Buffer } {
  const dstW = angle === 180 ? src.width : src.height
  const dstH = angle === 180 ? src.height : src.width
  const out = Buffer.allocUnsafe(dstW * dstH * 4)
  for (let y = 0; y < src.height; y += 1) {
    for (let x = 0; x < src.width; x += 1) {
      let nx = x
      let ny = y
      if (angle === 90) {
        nx = src.height - 1 - y
        ny = x
      } else if (angle === 180) {
        nx = src.width - 1 - x
        ny = src.height - 1 - y
      } else {
        nx = y
        ny = src.width - 1 - x
      }
      const sOff = (y * src.width + x) * 4
      const dOff = (ny * dstW + nx) * 4
      out[dOff] = src.data[sOff]!
      out[dOff + 1] = src.data[sOff + 1]!
      out[dOff + 2] = src.data[sOff + 2]!
      out[dOff + 3] = src.data[sOff + 3]!
    }
  }
  return { width: dstW, height: dstH, data: out }
}

function flipRgba(
  src: { width: number; height: number; data: Buffer },
  flip: ImageFlipDirection
): { width: number; height: number; data: Buffer } {
  const out = Buffer.allocUnsafe(src.width * src.height * 4)
  const flipH = flip === 'horizontal' || flip === 'both'
  const flipV = flip === 'vertical' || flip === 'both'
  for (let y = 0; y < src.height; y += 1) {
    const ny = flipV ? src.height - 1 - y : y
    for (let x = 0; x < src.width; x += 1) {
      const nx = flipH ? src.width - 1 - x : x
      const sOff = (y * src.width + x) * 4
      const dOff = (ny * src.width + nx) * 4
      out[dOff] = src.data[sOff]!
      out[dOff + 1] = src.data[sOff + 1]!
      out[dOff + 2] = src.data[sOff + 2]!
      out[dOff + 3] = src.data[sOff + 3]!
    }
  }
  return { width: src.width, height: src.height, data: out }
}

function resizeRgbaBilinear(
  src: { width: number; height: number; data: Buffer },
  targetW: number,
  targetH: number
): { width: number; height: number; data: Buffer } {
  const out = Buffer.allocUnsafe(targetW * targetH * 4)
  const scaleX = src.width / targetW
  const scaleY = src.height / targetH
  for (let y = 0; y < targetH; y += 1) {
    const sy = Math.min(src.height - 1, (y + 0.5) * scaleY - 0.5)
    const y0 = Math.max(0, Math.floor(sy))
    const y1 = Math.min(src.height - 1, y0 + 1)
    const wy = Math.max(0, sy - y0)
    for (let x = 0; x < targetW; x += 1) {
      const sx = Math.min(src.width - 1, (x + 0.5) * scaleX - 0.5)
      const x0 = Math.max(0, Math.floor(sx))
      const x1 = Math.min(src.width - 1, x0 + 1)
      const wx = Math.max(0, sx - x0)

      const off00 = (y0 * src.width + x0) * 4
      const off10 = (y0 * src.width + x1) * 4
      const off01 = (y1 * src.width + x0) * 4
      const off11 = (y1 * src.width + x1) * 4
      const dOff = (y * targetW + x) * 4

      for (let c = 0; c < 4; c += 1) {
        const top = src.data[off00 + c]! * (1 - wx) + src.data[off10 + c]! * wx
        const bot = src.data[off01 + c]! * (1 - wx) + src.data[off11 + c]! * wx
        out[dOff + c] = Math.round(top * (1 - wy) + bot * wy)
      }
    }
  }
  return { width: targetW, height: targetH, data: out }
}

function applyBorderRadiusRgba(
  src: { width: number; height: number; data: Buffer },
  radiusPx: number
): { width: number; height: number; data: Buffer } {
  const r = Math.min(radiusPx, Math.floor(Math.min(src.width, src.height) / 2))
  if (r <= 0) return src
  const out = Buffer.from(src.data)
  for (let y = 0; y < src.height; y += 1) {
    for (let x = 0; x < src.width; x += 1) {
      let cx = -1
      let cy = -1
      if (x < r && y < r) {
        cx = r
        cy = r
      } else if (x >= src.width - r && y < r) {
        cx = src.width - r - 1
        cy = r
      } else if (x < r && y >= src.height - r) {
        cx = r
        cy = src.height - r - 1
      } else if (x >= src.width - r && y >= src.height - r) {
        cx = src.width - r - 1
        cy = src.height - r - 1
      }
      if (cx >= 0) {
        const dist = Math.hypot(x - cx, y - cy)
        if (dist > r) {
          out[(y * src.width + x) * 4 + 3] = 0
        }
      }
    }
  }
  return { width: src.width, height: src.height, data: out }
}

function applyPaddingRgba(
  src: { width: number; height: number; data: Buffer },
  paddingPx: number,
  bgColor: [number, number, number, number]
): { width: number; height: number; data: Buffer } {
  if (paddingPx <= 0) return src
  const dstW = src.width + paddingPx * 2
  const dstH = src.height + paddingPx * 2
  const out = Buffer.allocUnsafe(dstW * dstH * 4)
  for (let i = 0; i < dstW * dstH; i += 1) {
    out[i * 4] = bgColor[0]
    out[i * 4 + 1] = bgColor[1]
    out[i * 4 + 2] = bgColor[2]
    out[i * 4 + 3] = bgColor[3]
  }
  for (let y = 0; y < src.height; y += 1) {
    const sStart = y * src.width * 4
    const dStart = ((y + paddingPx) * dstW + paddingPx) * 4
    src.data.copy(out, dStart, sStart, sStart + src.width * 4)
  }
  return { width: dstW, height: dstH, data: out }
}

function encodeRgbaToBmp(img: { width: number; height: number; data: Buffer }): Buffer {
  const rowStride = img.width * 4
  const pixelBytes = rowStride * img.height
  const fileSize = 54 + pixelBytes
  const buf = Buffer.alloc(fileSize)
  buf.write('BM', 0, 'latin1')
  buf.writeUInt32LE(fileSize, 2)
  buf.writeUInt32LE(54, 10)
  buf.writeUInt32LE(40, 14) // BITMAPINFOHEADER
  buf.writeInt32LE(img.width, 18)
  buf.writeInt32LE(-img.height, 22) // top-down
  buf.writeUInt16LE(1, 26)
  buf.writeUInt16LE(32, 28)
  buf.writeUInt32LE(pixelBytes, 34)
  for (let i = 0; i < img.width * img.height; i += 1) {
    const s = i * 4
    const d = 54 + i * 4
    buf[d] = img.data[s + 2]! // B
    buf[d + 1] = img.data[s + 1]! // G
    buf[d + 2] = img.data[s]! // R
    buf[d + 3] = img.data[s + 3]! // A
  }
  return buf
}

async function handleImageProcessLocal(
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<{
  readonly outputBytes: number
  readonly width: number
  readonly height: number
  readonly format: string
  readonly exifStripped: boolean
  readonly base64DataUrl?: string
}> {
  if (signal.aborted) {
    throw new WorkerCodedError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Image processing cancelled')
  }
  const inputPath = String(payload.inputPath ?? '')
  const outputPath = String(payload.outputPath ?? '')
  const overwrite = payload.overwrite === true
  const requestedFormat = payload.format as ImageOutputFormat | undefined
  const width = typeof payload.width === 'number' ? payload.width : undefined
  const height = typeof payload.height === 'number' ? payload.height : undefined
  const keepAspectRatio = payload.keepAspectRatio !== false
  const crop = payload.crop as ImageCropOption | undefined
  const rotate = payload.rotate as ImageRotateAngle | undefined
  const flip = payload.flip as ImageFlipDirection | undefined
  const stripExif = payload.stripExif === true
  const borderRadiusPx = typeof payload.borderRadiusPx === 'number' ? payload.borderRadiusPx : undefined
  const paddingPx = typeof payload.paddingPx === 'number' ? payload.paddingPx : undefined
  const backgroundColor = typeof payload.backgroundColor === 'string' ? payload.backgroundColor : undefined
  const toBase64 = payload.toBase64 === true

  const inputBuffer = await fs.readFile(inputPath)
  const inspected = inspectImageBuffer(inputBuffer, path.basename(inputPath), inputBuffer.byteLength)
  const targetFormat = requestedFormat ?? (inspected.format as ImageOutputFormat)

  const hasPixelTransform =
    width !== undefined ||
    height !== undefined ||
    crop !== undefined ||
    rotate !== undefined ||
    flip !== undefined ||
    (borderRadiusPx !== undefined && borderRadiusPx > 0) ||
    (paddingPx !== undefined && paddingPx > 0)

  // 路径 1：JPEG 无像素变换的精准 EXIF 剥离或透传（零重编码损失）
  if (inspected.format === 'jpeg' && targetFormat === 'jpeg' && !hasPixelTransform) {
    const outBuffer = stripExif ? stripJpegMetadataSegments(inputBuffer) : inputBuffer
    const outputBytes = await atomicWriteBuffer(outputPath, outBuffer, overwrite)
    const outInspect = inspectImageBuffer(outBuffer, path.basename(outputPath), outputBytes)
    return {
      outputBytes,
      width: outInspect.width,
      height: outInspect.height,
      format: 'jpeg',
      exifStripped: stripExif ? !outInspect.hasExif : false,
      ...(toBase64 ? { base64DataUrl: `data:image/jpeg;base64,${outBuffer.toString('base64')}` } : {})
    }
  }

  // 路径 2：PNG 完整像素处理（pngjs 解码 -> 变换 -> 编码为 PNG / BMP，天然剥离全部 EXIF/文本元数据）
  if (inspected.format === 'png' && (targetFormat === 'png' || targetFormat === 'bmp')) {
    const decoded = PNG.sync.read(inputBuffer)
    let current: { width: number; height: number; data: Buffer } = {
      width: decoded.width,
      height: decoded.height,
      data: decoded.data
    }

    if (crop) {
      current = cropRgba(current, crop)
    }
    if (rotate) {
      current = rotateRgba(current, rotate)
    }
    if (flip) {
      current = flipRgba(current, flip)
    }
    if (width !== undefined || height !== undefined) {
      if (
        (width !== undefined && (!Number.isFinite(width) || width <= 0)) ||
        (height !== undefined && (!Number.isFinite(height) || height <= 0))
      ) {
        throw new WorkerCodedError(
          TOOL_RUNTIME_ERROR_CODES.invalidRequest,
          'Image resize width and height must be positive finite numbers',
          'validation'
        )
      }
      let dstW = width ?? current.width
      let dstH = height ?? current.height
      if (keepAspectRatio) {
        if (width !== undefined && height === undefined) {
          dstW = width
          dstH = Math.max(1, Math.round((current.height * width) / current.width))
        } else if (height !== undefined && width === undefined) {
          dstH = height
          dstW = Math.max(1, Math.round((current.width * height) / current.height))
        } else if (width !== undefined && height !== undefined) {
          const ratio = Math.min(width / current.width, height / current.height)
          dstW = Math.max(1, Math.round(current.width * ratio))
          dstH = Math.max(1, Math.round(current.height * ratio))
        }
      }
      current = resizeRgbaBilinear(current, dstW, dstH)
    }
    if (borderRadiusPx !== undefined && borderRadiusPx > 0) {
      current = applyBorderRadiusRgba(current, borderRadiusPx)
    }
    if (paddingPx !== undefined && paddingPx > 0) {
      current = applyPaddingRgba(current, paddingPx, parseHexRgbaColor(backgroundColor))
    }

    let outBuffer: Buffer
    if (targetFormat === 'bmp') {
      outBuffer = encodeRgbaToBmp(current)
    } else {
      const outPng = new PNG({ width: current.width, height: current.height })
      current.data.copy(outPng.data)
      outBuffer = PNG.sync.write(outPng)
    }

    const outputBytes = await atomicWriteBuffer(outputPath, outBuffer, overwrite)
    const mime = targetFormat === 'bmp' ? 'image/bmp' : 'image/png'
    return {
      outputBytes,
      width: current.width,
      height: current.height,
      format: targetFormat,
      exifStripped: true,
      ...(toBase64 ? { base64DataUrl: `data:${mime};base64,${outBuffer.toString('base64')}` } : {})
    }
  }

  throw new WorkerCodedError(
    TOOL_RUNTIME_ERROR_CODES.toolBinaryUnavailable,
    `Local isolated codec does not support transforming "${inspected.format}" -> "${targetFormat}" with the requested options; media-toolkit is required`,
    'executing'
  )
}

// ======================= 消息调度循环 =======================

async function dispatchAction(
  action: string,
  payload: Record<string, unknown>,
  signal: AbortSignal
): Promise<unknown> {
  switch (action) {
    case 'ping':
      return { pong: true, pid: process.pid }
    case 'archive.zip.list':
      return handleArchiveZipList(payload, signal)
    case 'archive.zip.extract':
      return handleArchiveZipExtract(payload, signal)
    case 'archive.zip.create':
      return handleArchiveZipCreate(payload, signal)
    case 'document.pdf.inspect':
      return handleDocumentPdfInspect(payload, signal)
    case 'document.pdf.imagesToPdf':
      return handleDocumentImagesToPdf(payload, signal)
    case 'document.pdf.render':
      return handleDocumentPdfRender(payload, signal)
    case 'image.inspect':
      return handleImageInspect(payload, signal)
    case 'image.processLocal':
      return handleImageProcessLocal(payload, signal)
    default:
      throw new WorkerCodedError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        `Unknown untrusted worker action: "${action}"`,
        'validation'
      )
  }
}

function startWorkerMessageLoop(): void {
  const parentChannel = getParentChannel()
  const activeControllers = new Map<string, AbortController>()

  parentChannel.on((rawMsg: unknown) => {
    if (!rawMsg || typeof rawMsg !== 'object') return
    const msg = rawMsg as WorkerRequestMessage

    if (msg.type === 'notify' && msg.action === 'terminate') {
      process.exit(0)
    }

    if (msg.type === 'cancel' && typeof msg.id === 'string') {
      const controller = activeControllers.get(msg.id)
      controller?.abort()
      return
    }

    if (msg.type === 'request' && typeof msg.id === 'string' && typeof msg.action === 'string') {
      const reqId = msg.id
      const action = msg.action
      const payload =
        msg.payload && typeof msg.payload === 'object' ? (msg.payload as Record<string, unknown>) : {}
      const controller = new AbortController()
      activeControllers.set(reqId, controller)

      void dispatchAction(action, payload, controller.signal)
        .then((data) => {
          activeControllers.delete(reqId)
          parentChannel.send({
            type: 'result',
            id: reqId,
            success: true,
            data
          })
        })
        .catch((error: unknown) => {
          activeControllers.delete(reqId)
          if (error instanceof WorkerCodedError) {
            parentChannel.send({
              type: 'result',
              id: reqId,
              success: false,
              error: {
                toolCode: error.toolCode,
                message: error.message,
                stage: error.stage,
                ...(error.detail ? { detail: error.detail } : {})
              }
            })
            return
          }
          parentChannel.send({
            type: 'result',
            id: reqId,
            success: false,
            error: {
              toolCode: TOOL_RUNTIME_ERROR_CODES.executionFailed,
              message: error instanceof Error ? error.message : String(error),
              stage: 'executing'
            }
          })
        })
    }
  })

  parentChannel.send({
    type: 'notify',
    action: 'ready',
    payload: { pid: process.pid }
  })
}

// 仅当作为隔离进程入口直接执行（Node child_process.fork 或 Electron utilityProcess.fork）时启动消息循环，
// 避免单元测试按需导入工厂类与配置构建函数时注册额外 IPC 监听器或向外发送 ready 消息。
const hasElectronParentPort = Boolean(
  (process as unknown as { parentPort?: ProcessParentPort }).parentPort
)
if (require.main === module || hasElectronParentPort) {
  startWorkerMessageLoop()
}
