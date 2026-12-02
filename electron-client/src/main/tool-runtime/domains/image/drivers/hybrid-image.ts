import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  TOOL_RUNTIME_ERROR_CODES,
  type ToolCapabilityStatus
} from '../../../../../contracts/tool-runtime/common.js'
import type {
  ImageInspectItem,
  ImageOutputFormat,
  ImagePrimitiveId,
  ImageProcessResponse
} from '../../../../../contracts/tool-runtime/domains/image.js'
import {
  ensureCommonLibExecutable,
  type CommonLibsManager
} from '../../../core/commonlibs-manager.js'
import { createToolRuntimeError } from '../../../core/errors.js'
import type { GuardedProcessRunner } from '../../../core/guarded-process.js'
import type { ToolTaskProgressPayload } from '../../../core/task-manager.js'
import type { UntrustedWorkerHost } from '../../../core/untrusted-worker-host.js'
import {
  DEFAULT_DARWIN_MEDIA_TOOL_ID,
  DEFAULT_DARWIN_MEDIA_TRANSCODE_REL
} from '../../media/drivers/darwin-media.js'
import {
  DEFAULT_WIN32_MEDIA_TOOL_ID,
  DEFAULT_WIN32_MEDIA_TRANSCODE_REL
} from '../../media/drivers/win32-media.js'
import type {
  ImageDomainDriver,
  ImageDriverExecutionContext,
  ResolvedImageInspectFile,
  ResolvedImageProcessJob
} from '../driver.js'

/**
 * 双层图像能力驱动（HybridImageDriver）：
 * 1. 不受信图片头/EXIF/GPS 解析 100% 在 UntrustedWorkerHost 隔离进程中完成，严禁在主进程解析；
 * 2. 纯 PNG 变换与 JPEG 真实 EXIF APP1/APP13/COM 段剥离在隔离进程零外部依赖即可完成；
 * 3. 多格式转码（WebP/AVIF/ICO/JPEG缩放等）复用 CommonLibs `media-toolkit`（Lanczos3 `-sws_flags lanczos` + `-map_metadata -1` 剥离 EXIF + 原子临时文件落盘）。
 */

export interface HybridImageDriverOptions {
  readonly platform: NodeJS.Platform
  readonly commonLibs: CommonLibsManager
  readonly processRunner: GuardedProcessRunner
  readonly workerHost: UntrustedWorkerHost
  readonly ownsWorkerHost?: boolean
  readonly mediaToolId?: string
  readonly mediaExecRelPath?: string
}

const IMAGE_MIME_MAP: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp'
}

function inferFormatFromPath(filePath: string, fallback: string): ImageOutputFormat {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, '')
  if (ext === 'jpg' || ext === 'jpeg') return 'jpeg'
  if (ext === 'png' || ext === 'webp' || ext === 'avif' || ext === 'ico' || ext === 'bmp') {
    return ext
  }
  if (
    fallback === 'png' ||
    fallback === 'jpeg' ||
    fallback === 'webp' ||
    fallback === 'avif' ||
    fallback === 'ico' ||
    fallback === 'bmp'
  ) {
    return fallback
  }
  return 'png'
}

export class HybridImageDriver implements ImageDomainDriver {
  readonly #platform: NodeJS.Platform
  readonly #commonLibs: CommonLibsManager
  readonly #processRunner: GuardedProcessRunner
  readonly #workerHost: UntrustedWorkerHost
  readonly #ownsWorkerHost: boolean
  readonly #mediaToolId: string
  readonly #mediaExecRelPath: string
  #mediaToolkitReady = false

  constructor(options: HybridImageDriverOptions) {
    this.#platform = options.platform
    this.#commonLibs = options.commonLibs
    this.#processRunner = options.processRunner
    this.#workerHost = options.workerHost
    this.#ownsWorkerHost = options.ownsWorkerHost === true
    this.#mediaToolId =
      options.mediaToolId ??
      (options.platform === 'darwin' ? DEFAULT_DARWIN_MEDIA_TOOL_ID : DEFAULT_WIN32_MEDIA_TOOL_ID)
    this.#mediaExecRelPath =
      options.mediaExecRelPath ??
      (options.platform === 'darwin'
        ? DEFAULT_DARWIN_MEDIA_TRANSCODE_REL
        : DEFAULT_WIN32_MEDIA_TRANSCODE_REL)
  }

  getStaticToolIds(primitiveId: ImagePrimitiveId): readonly string[] {
    if (primitiveId !== 'image.process') return []
    if (this.#platform !== 'win32' && this.#platform !== 'darwin') return []
    return [this.#mediaToolId]
  }

  getOptionalExtensions(primitiveId: ImagePrimitiveId): readonly string[] {
    if (primitiveId === 'image.process') {
      return this.#mediaToolkitReady ? ['local-codec', 'media-toolkit'] : ['local-codec']
    }
    return []
  }

  async getCapabilityStatus(_primitiveId: ImagePrimitiveId): Promise<ToolCapabilityStatus> {
    this.#mediaToolkitReady = await this.#commonLibs.isToolReadyOffline(
      this.#mediaToolId,
      this.#mediaExecRelPath
    )
    return 'ready'
  }

  async ensureCapability(
    primitiveId: ImagePrimitiveId,
    signal?: AbortSignal,
    onProgress?: (payload: ToolTaskProgressPayload) => void
  ): Promise<{ readonly status: ToolCapabilityStatus; readonly provisioned: boolean }> {
    this.#mediaToolkitReady = await this.#commonLibs.isToolReadyOffline(
      this.#mediaToolId,
      this.#mediaExecRelPath
    )
    if (primitiveId === 'image.process' && !this.#mediaToolkitReady) {
      // 按需确保扩展工具包就绪，不阻塞内置隔离编解码能力
      try {
        await ensureCommonLibExecutable(
          this.#commonLibs,
          this.#mediaToolId,
          this.#mediaExecRelPath,
          signal,
          onProgress
        )
        this.#mediaToolkitReady = true
        return { status: 'ready', provisioned: true }
      } catch {
        return { status: 'ready', provisioned: false }
      }
    }
    return { status: 'ready', provisioned: false }
  }

  async inspect(
    files: readonly ResolvedImageInspectFile[],
    context: ImageDriverExecutionContext
  ): Promise<readonly ImageInspectItem[]> {
    const res = await this.#workerHost.invoke<{ readonly items: readonly ImageInspectItem[] }>(
      'image.inspect',
      { files },
      { signal: context.signal, primitiveId: 'image.inspect', timeoutMs: 60_000 }
    )
    return res.items
  }

  async process(
    job: ResolvedImageProcessJob,
    context: ImageDriverExecutionContext
  ): Promise<ImageProcessResponse> {
    // 1. 先在隔离进程中探测源图格式，避免主进程读取不受信图片字节
    const inspectedList = await this.inspect(
      [{ path: job.inputPath, displayName: path.basename(job.inputPath), sizeBytes: 0 }],
      context
    )
    const srcInfo = inspectedList[0]!
    const targetFormat = job.format ?? inferFormatFromPath(job.outputPath, srcInfo.format)

    const hasPixelTransform =
      job.width !== undefined ||
      job.height !== undefined ||
      job.crop !== undefined ||
      job.rotate !== undefined ||
      job.flip !== undefined ||
      (job.borderRadiusPx !== undefined && job.borderRadiusPx > 0) ||
      (job.paddingPx !== undefined && job.paddingPx > 0)

    const canRunLocally =
      job.watermarkText === undefined &&
      ((srcInfo.format === 'png' && (targetFormat === 'png' || targetFormat === 'bmp')) ||
        (srcInfo.format === 'jpeg' && targetFormat === 'jpeg' && !hasPixelTransform))

    if (canRunLocally) {
      context.onProgress?.({ phase: 'running', percent: 0 })
      const localRes = await this.#workerHost.invoke<{
        readonly outputBytes: number
        readonly width: number
        readonly height: number
        readonly format: string
        readonly exifStripped: boolean
        readonly base64DataUrl?: string
      }>(
        'image.processLocal',
        {
          inputPath: job.inputPath,
          outputPath: job.outputPath,
          overwrite: job.overwrite,
          format: targetFormat,
          ...(job.quality !== undefined ? { quality: job.quality } : {}),
          ...(job.width !== undefined ? { width: job.width } : {}),
          ...(job.height !== undefined ? { height: job.height } : {}),
          ...(job.keepAspectRatio !== undefined ? { keepAspectRatio: job.keepAspectRatio } : {}),
          ...(job.crop !== undefined ? { crop: job.crop } : {}),
          ...(job.rotate !== undefined ? { rotate: job.rotate } : {}),
          ...(job.flip !== undefined ? { flip: job.flip } : {}),
          stripExif: job.stripExif,
          ...(job.borderRadiusPx !== undefined ? { borderRadiusPx: job.borderRadiusPx } : {}),
          ...(job.paddingPx !== undefined ? { paddingPx: job.paddingPx } : {}),
          ...(job.backgroundColor !== undefined ? { backgroundColor: job.backgroundColor } : {}),
          toBase64: job.toBase64
        },
        { signal: context.signal, primitiveId: 'image.process', timeoutMs: 180_000 }
      )
      context.onProgress?.({ phase: 'completed', percent: 100 })
      return {
        taskId: job.taskId,
        outputBytes: localRes.outputBytes,
        width: localRes.width,
        height: localRes.height,
        format: localRes.format,
        exifStripped: localRes.exifStripped,
        ...(localRes.base64DataUrl !== undefined ? { base64DataUrl: localRes.base64DataUrl } : {})
      }
    }

    // 2. 高级格式/变换：复用 CommonLibs media-toolkit（Lanczos3 + -map_metadata -1）
    const toolkitReady = await this.#commonLibs.isToolReadyOffline(
      this.#mediaToolId,
      this.#mediaExecRelPath
    )
    this.#mediaToolkitReady = toolkitReady
    if (!toolkitReady) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.toolBinaryUnavailable,
        `Image processing "${srcInfo.format}" -> "${targetFormat}" requires CommonLibs "${this.#mediaToolId}" (status=needs_provisioning)`,
        {
          primitiveId: 'image.process',
          stage: 'provisioning',
          retryable: true,
          userAction: 'reinstall_tool',
          publicExtras: {
            status: 'needs_provisioning',
            reason: 'CAPABILITY_NOT_READY',
            requiredExtension: 'media-toolkit'
          }
        }
      )
    }

    if (!job.overwrite) {
      const exists = await fs.lstat(job.outputPath).then(() => true).catch(() => false)
      if (exists) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `Output image "${path.basename(job.outputPath)}" already exists and overwrite is false`,
          { primitiveId: 'image.process', stage: 'validation' }
        )
      }
    }

    const resolved = await this.#commonLibs.resolveExecutable(this.#mediaToolId, this.#mediaExecRelPath)
    context.onToolUsed?.(this.#mediaToolId)
    const release = this.#commonLibs.acquireActiveProcess(this.#mediaToolId)
    await fs.mkdir(path.dirname(job.outputPath), { recursive: true })
    const ext = targetFormat === 'jpeg' ? '.jpg' : `.${targetFormat}`
    const tmpOut = path.join(
      path.dirname(job.outputPath),
      `.${path.basename(job.outputPath)}.${randomUUID().slice(0, 8)}.ztools-tmp${ext}`
    )
    let committed = false
    try {
      context.onProgress?.({ phase: 'running', percent: 10 })
      const argv = this.#buildFfmpegImageArgv(job, targetFormat, tmpOut)
      const res = await this.#processRunner.run({
        exePath: resolved.executablePath,
        argv,
        signal: context.signal,
        timeoutMs: 180_000,
        tag: `image.process:${job.taskId}`
      })
      if (res.cancelled) {
        throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'Image processing cancelled', {
          primitiveId: 'image.process'
        })
      }
      if (res.exitCode !== 0) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          `Image processing failed (exitCode=${String(res.exitCode)})`,
          { primitiveId: 'image.process', exitCode: res.exitCode, detail: res.stderr }
        )
      }
      const stat = await fs.stat(tmpOut).catch(() => null)
      if (!stat || !stat.isFile() || stat.size <= 0) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          'Image processing produced an empty output file',
          { primitiveId: 'image.process', stage: 'finalizing' }
        )
      }
      const outMeta = (
        await this.inspect([{ path: tmpOut, displayName: path.basename(job.outputPath), sizeBytes: stat.size }], context)
      )[0]!
      let base64DataUrl: string | undefined
      if (job.toBase64) {
        const bytes = await fs.readFile(tmpOut)
        const mime = IMAGE_MIME_MAP[targetFormat] ?? 'application/octet-stream'
        base64DataUrl = `data:${mime};base64,${bytes.toString('base64')}`
      }
      await fs.rename(tmpOut, job.outputPath)
      committed = true
      context.onProgress?.({ phase: 'completed', percent: 100 })
      return {
        taskId: job.taskId,
        outputBytes: stat.size,
        width: outMeta.width,
        height: outMeta.height,
        format: outMeta.format,
        exifStripped: job.stripExif ? !outMeta.hasExif : false,
        ...(base64DataUrl !== undefined ? { base64DataUrl } : {})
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

  #buildFfmpegImageArgv(
    job: ResolvedImageProcessJob,
    targetFormat: ImageOutputFormat,
    tmpOutputPath: string
  ): readonly string[] {
    const args: string[] = [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-protocol_whitelist',
      'file',
      '-i',
      job.inputPath
    ]

    const filters: string[] = []
    if (job.crop !== undefined) {
      filters.push(`crop=${job.crop.width}:${job.crop.height}:${job.crop.x}:${job.crop.y}`)
    }
    if (job.rotate === 90) {
      filters.push('transpose=1')
    } else if (job.rotate === 180) {
      filters.push('transpose=1,transpose=1')
    } else if (job.rotate === 270) {
      filters.push('transpose=2')
    }
    if (job.flip === 'horizontal') {
      filters.push('hflip')
    } else if (job.flip === 'vertical') {
      filters.push('vflip')
    } else if (job.flip === 'both') {
      filters.push('hflip,vflip')
    }
    if (job.width !== undefined || job.height !== undefined) {
      const keep = job.keepAspectRatio !== false
      const w = job.width ?? -1
      const h = job.height ?? -1
      if (keep && job.width !== undefined && job.height !== undefined) {
        filters.push(`scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos`)
      } else {
        filters.push(`scale=${w}:${h}:flags=lanczos`)
      }
    }
    if (job.paddingPx !== undefined && job.paddingPx > 0) {
      const color = job.backgroundColor ? `0x${job.backgroundColor.replace(/^#/, '')}` : 'black@0'
      const pad2 = job.paddingPx * 2
      filters.push(`pad=iw+${pad2}:ih+${pad2}:${job.paddingPx}:${job.paddingPx}:color=${color}`)
    }

    if (filters.length > 0) {
      args.push('-vf', filters.join(','))
    }

    args.push('-sws_flags', 'lanczos', '-frames:v', '1')
    if (job.stripExif) {
      args.push('-map_metadata', '-1')
    }
    if (job.quality !== undefined) {
      if (targetFormat === 'jpeg') {
        // JPEG quality 1..100 映射为 qscale 31..2
        const qscale = Math.max(2, Math.min(31, Math.round(31 - ((job.quality - 1) / 99) * 29)))
        args.push('-q:v', String(qscale))
      } else if (targetFormat === 'webp') {
        args.push('-quality', String(job.quality))
      } else if (targetFormat === 'avif') {
        const crf = Math.max(0, Math.min(63, Math.round(63 - (job.quality / 100) * 63)))
        args.push('-crf', String(crf))
      }
    }

    args.push('--', tmpOutputPath)
    return args
  }
}
