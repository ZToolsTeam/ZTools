import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  TOOL_RUNTIME_ERROR_CODES,
  type ToolCapabilityStatus
} from '../../../../../contracts/tool-runtime/common.js'
import type {
  DocumentPdfInspectResponse,
  DocumentPdfRenderResponse,
  DocumentPdfTransformResponse,
  DocumentPrimitiveId
} from '../../../../../contracts/tool-runtime/domains/document.js'
import { ensureCommonLibExecutable, type CommonLibsManager } from '../../../core/commonlibs-manager.js'
import { createToolRuntimeError } from '../../../core/errors.js'
import type { GuardedProcessRunner } from '../../../core/guarded-process.js'
import type { ToolTaskProgressPayload } from '../../../core/task-manager.js'
import type { UntrustedWorkerHost } from '../../../core/untrusted-worker-host.js'
import type {
  DocumentDomainDriver,
  DocumentDriverExecutionContext,
  ResolvedDocumentPdfInspectJob,
  ResolvedDocumentPdfRenderJob,
  ResolvedDocumentPdfTransformJob
} from '../driver.js'

/**
 * 双层文档能力驱动（HybridDocumentDriver）：
 * 1. 隔离进程层（UntrustedWorkerHost）：
 *    - document.pdf.inspect：pdfjs-dist 压缩流与 CJK 文本提取（零 AGPL 依赖）；
 *    - document.pdf.transform (images-to-pdf)：真实嵌入 PNG/JPEG 像素流并经 inspect 校验页数非零后原子 rename；
 *    - document.pdf.render：隔离解析与原子输出；
 * 2. 可选 qpdf-11.9.1（Apache-2.0）层：经 GuardedProcessRunner 执行 merge / split / reorder / rotate / compress / encrypt / decrypt / watermark；
 *    未就绪时明确抛出 CAPABILITY_NOT_READY / needs_provisioning，绝不伪造成功。
 */

export const DEFAULT_DOCUMENT_QPDF_TOOL_ID = 'qpdf-11.9.1'
export const DEFAULT_WIN32_QPDF_REL = 'bin/qpdf.exe'
export const DEFAULT_DARWIN_QPDF_REL = 'bin/qpdf'

export interface HybridDocumentDriverOptions {
  readonly platform: NodeJS.Platform
  readonly commonLibs: CommonLibsManager
  readonly processRunner: GuardedProcessRunner
  readonly workerHost: UntrustedWorkerHost
  readonly ownsWorkerHost?: boolean
  readonly qpdfToolId?: string
  readonly qpdfRelPath?: string
}

function createQpdfNeedsProvisioningError(operation: string, toolId: string) {
  return createToolRuntimeError(
    TOOL_RUNTIME_ERROR_CODES.toolBinaryUnavailable,
    `PDF operation "${operation}" requires CommonLibs "${toolId}" (CAPABILITY_NOT_READY, status=needs_provisioning)`,
    {
      primitiveId: 'document.pdf.transform',
      stage: 'provisioning',
      retryable: true,
      userAction: 'reinstall_tool',
      publicExtras: {
        status: 'needs_provisioning',
        reason: 'CAPABILITY_NOT_READY',
        requiredExtension: 'qpdf'
      }
    }
  )
}

export class HybridDocumentDriver implements DocumentDomainDriver {
  readonly #platform: NodeJS.Platform
  readonly #commonLibs: CommonLibsManager
  readonly #processRunner: GuardedProcessRunner
  readonly #workerHost: UntrustedWorkerHost
  readonly #ownsWorkerHost: boolean
  readonly #qpdfToolId: string
  readonly #qpdfRelPath: string
  #qpdfReady = false

  constructor(options: HybridDocumentDriverOptions) {
    this.#platform = options.platform
    this.#commonLibs = options.commonLibs
    this.#processRunner = options.processRunner
    this.#workerHost = options.workerHost
    this.#ownsWorkerHost = options.ownsWorkerHost === true
    this.#qpdfToolId = options.qpdfToolId ?? DEFAULT_DOCUMENT_QPDF_TOOL_ID
    this.#qpdfRelPath =
      options.qpdfRelPath ?? (this.#platform === 'win32' ? DEFAULT_WIN32_QPDF_REL : DEFAULT_DARWIN_QPDF_REL)
  }

  getStaticToolIds(primitiveId: DocumentPrimitiveId): readonly string[] {
    if (primitiveId !== 'document.pdf.transform') return []
    if (this.#platform !== 'win32' && this.#platform !== 'darwin') return []
    return [this.#qpdfToolId]
  }

  getOptionalExtensions(primitiveId: DocumentPrimitiveId): readonly string[] {
    if (primitiveId === 'document.pdf.transform') {
      return this.#qpdfReady ? ['images-to-pdf', 'qpdf'] : ['images-to-pdf']
    }
    return []
  }

  async getCapabilityStatus(primitiveId: DocumentPrimitiveId): Promise<ToolCapabilityStatus> {
    if (primitiveId !== 'document.pdf.transform') return 'ready'
    if (this.#platform !== 'win32' && this.#platform !== 'darwin') return 'unsupported'
    this.#qpdfReady = await this.#commonLibs.isToolReadyOffline(this.#qpdfToolId, this.#qpdfRelPath)
    return this.#qpdfReady ? 'ready' : 'needs_provisioning'
  }

  async ensureCapability(
    primitiveId: DocumentPrimitiveId,
    signal?: AbortSignal,
    onProgress?: (payload: ToolTaskProgressPayload) => void
  ): Promise<{ readonly status: ToolCapabilityStatus; readonly provisioned: boolean }> {
    if (primitiveId !== 'document.pdf.transform') {
      return { status: 'ready', provisioned: false }
    }
    if (this.#platform !== 'win32' && this.#platform !== 'darwin') {
      return { status: 'unsupported', provisioned: false }
    }
    const result = await ensureCommonLibExecutable(
      this.#commonLibs,
      this.#qpdfToolId,
      this.#qpdfRelPath,
      signal,
      onProgress
    )
    this.#qpdfReady = await this.#commonLibs.isToolReadyOffline(this.#qpdfToolId, this.#qpdfRelPath)
    if (!this.#qpdfReady) {
      throw createQpdfNeedsProvisioningError('qpdf', this.#qpdfToolId)
    }
    return result
  }

  async inspectPdf(
    job: ResolvedDocumentPdfInspectJob,
    context: DocumentDriverExecutionContext
  ): Promise<DocumentPdfInspectResponse> {
    return this.#workerHost.invoke<DocumentPdfInspectResponse>(
      'document.pdf.inspect',
      {
        inputPath: job.inputPath,
        ...(job.password !== undefined ? { password: job.password } : {}),
        extractText: job.extractText,
        ...(job.maxTextPages !== undefined ? { maxTextPages: job.maxTextPages } : {})
      },
      { signal: context.signal, primitiveId: 'document.pdf.inspect', timeoutMs: 120_000 }
    )
  }

  async transformPdf(
    job: ResolvedDocumentPdfTransformJob,
    context: DocumentDriverExecutionContext
  ): Promise<DocumentPdfTransformResponse> {
    if (job.operation === 'images-to-pdf') {
      context.onProgress?.({ phase: 'running', percent: 0 })
      const built = await this.#workerHost.invoke<{
        readonly outputBytes: number
        readonly pageCount: number
      }>(
        'document.pdf.imagesToPdf',
        {
          inputPaths: job.inputPaths,
          outputPath: job.outputPath,
          overwrite: job.overwrite
        },
        { signal: context.signal, primitiveId: 'document.pdf.transform', timeoutMs: 300_000 }
      )
      context.onProgress?.({ phase: 'completed', percent: 100 })
      return {
        taskId: job.taskId,
        outputBytes: built.outputBytes,
        pageCount: built.pageCount
      }
    }

    // 其余 PDF 结构变换依赖 qpdf-11.9.1
    const qpdfReady = await this.#commonLibs.isToolReadyOffline(this.#qpdfToolId, this.#qpdfRelPath)
    this.#qpdfReady = qpdfReady
    if (!qpdfReady) {
      throw createQpdfNeedsProvisioningError(job.operation, this.#qpdfToolId)
    }

    const resolved = await this.#commonLibs.resolveExecutable(this.#qpdfToolId, this.#qpdfRelPath)
    context.onToolUsed?.(this.#qpdfToolId)
    const release = this.#commonLibs.acquireActiveProcess(this.#qpdfToolId)

    try {
      if (job.operation === 'split') {
        return await this.#runQpdfSplit(resolved.executablePath, job, context)
      }
      return await this.#runQpdfSingleOutput(resolved.executablePath, job, context)
    } finally {
      release()
    }
  }

  async renderPdf(
    job: ResolvedDocumentPdfRenderJob,
    context: DocumentDriverExecutionContext
  ): Promise<DocumentPdfRenderResponse> {
    context.onProgress?.({ phase: 'running', percent: 0 })
    const rendered = await this.#workerHost.invoke<{
      readonly files: readonly string[]
      readonly pageCount: number
    }>(
      'document.pdf.render',
      {
        inputPath: job.inputPath,
        outputDir: job.outputDir,
        ...(job.pages !== undefined ? { pages: job.pages } : {}),
        dpi: job.dpi,
        format: job.format,
        ...(job.password !== undefined ? { password: job.password } : {})
      },
      { signal: context.signal, primitiveId: 'document.pdf.render', timeoutMs: 300_000 }
    )
    context.onProgress?.({ phase: 'completed', percent: 100 })
    return {
      taskId: job.taskId,
      files: rendered.files,
      pageCount: rendered.pageCount
    }
  }

  async stop(): Promise<void> {
    if (this.#ownsWorkerHost) {
      await this.#workerHost.stop()
    }
  }

  async #runQpdfSingleOutput(
    exePath: string,
    job: ResolvedDocumentPdfTransformJob,
    context: DocumentDriverExecutionContext
  ): Promise<DocumentPdfTransformResponse> {
    if (!job.overwrite) {
      const exists = await fs.lstat(job.outputPath).then(() => true).catch(() => false)
      if (exists) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `Output PDF "${path.basename(job.outputPath)}" already exists and overwrite is false`,
          { primitiveId: 'document.pdf.transform', stage: 'validation' }
        )
      }
    }

    await fs.mkdir(path.dirname(job.outputPath), { recursive: true })
    const tmpOut = path.join(
      path.dirname(job.outputPath),
      `.${path.basename(job.outputPath)}.${randomUUID().slice(0, 8)}.ztools-tmp.pdf`
    )
    let committed = false
    try {
      context.onProgress?.({ phase: 'running', percent: 10 })
      const argv = this.#buildQpdfArgv(job, tmpOut)
      const res = await this.#processRunner.run({
        exePath,
        argv,
        signal: context.signal,
        timeoutMs: 300_000,
        tag: `document.pdf.transform:${job.operation}:${job.taskId}`
      })
      if (res.cancelled) {
        throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, 'PDF transform cancelled', {
          primitiveId: 'document.pdf.transform'
        })
      }
      // qpdf 退出码 0 表示成功，3 表示带警告成功
      if (res.exitCode !== 0 && res.exitCode !== 3) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          `PDF transform (${job.operation}) failed (exitCode=${String(res.exitCode)})`,
          { primitiveId: 'document.pdf.transform', exitCode: res.exitCode, detail: res.stderr }
        )
      }
      const stat = await fs.stat(tmpOut).catch(() => null)
      if (!stat || !stat.isFile() || stat.size <= 0) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          'PDF transform produced an empty output file',
          { primitiveId: 'document.pdf.transform', stage: 'finalizing' }
        )
      }
      // 落盘后统计输出页数（加密文档无法无密码 inspect 时按用户密码传入）
      const inspectPwd = job.operation === 'encrypt' ? (job.userPassword ?? job.ownerPassword) : undefined
      const inspected = await this.inspectPdf(
        {
          inputPath: tmpOut,
          ...(inspectPwd !== undefined ? { password: inspectPwd } : {}),
          extractText: false
        },
        context
      )
      await fs.rename(tmpOut, job.outputPath)
      committed = true
      context.onProgress?.({ phase: 'completed', percent: 100 })
      return {
        taskId: job.taskId,
        outputBytes: stat.size,
        pageCount: inspected.pageCount
      }
    } finally {
      if (!committed) {
        await fs.unlink(tmpOut).catch(() => undefined)
      }
    }
  }

  async #runQpdfSplit(
    exePath: string,
    job: ResolvedDocumentPdfTransformJob,
    context: DocumentDriverExecutionContext
  ): Promise<DocumentPdfTransformResponse> {
    const primaryInput = job.inputPaths[0]!
    const ranges = job.pageRanges && job.pageRanges.length > 0 ? job.pageRanges : ['1-z']
    const outputBaseDir = path.dirname(job.outputPath)
    const ext = path.extname(job.outputPath) || '.pdf'
    const stem = path.basename(job.outputPath, ext)
    await fs.mkdir(outputBaseDir, { recursive: true })

    const outputFiles: string[] = []
    let totalBytes = 0
    let totalPages = 0

    for (let i = 0; i < ranges.length; i += 1) {
      const rangeExpr = ranges[i]!
      const targetFile =
        ranges.length === 1
          ? job.outputPath
          : path.join(outputBaseDir, `${stem}-part-${i + 1}${ext}`)
      const partJob: ResolvedDocumentPdfTransformJob = {
        ...job,
        operation: 'reorder',
        outputPath: targetFile,
        pageRanges: [rangeExpr],
        inputPaths: [primaryInput]
      }
      const res = await this.#runQpdfSingleOutput(exePath, partJob, context)
      outputFiles.push(targetFile)
      totalBytes += res.outputBytes
      totalPages += res.pageCount
    }

    return {
      taskId: job.taskId,
      outputBytes: totalBytes,
      pageCount: totalPages,
      outputFiles
    }
  }

  #buildQpdfArgv(job: ResolvedDocumentPdfTransformJob, tmpOutputPath: string): readonly string[] {
    const primaryInput = job.inputPaths[0]!
    const pwdArgs = job.password !== undefined ? [`--password=${job.password}`] : []

    switch (job.operation) {
      case 'merge': {
        const args: string[] = ['--empty', '--pages']
        for (const inputPath of job.inputPaths) {
          args.push(inputPath, '1-z')
        }
        args.push('--', tmpOutputPath)
        return args
      }
      case 'reorder': {
        const rangeSpec =
          job.pageOrder && job.pageOrder.length > 0
            ? job.pageOrder.join(',')
            : job.pageRanges?.[0] ?? '1-z'
        return [...pwdArgs, '--empty', '--pages', primaryInput, rangeSpec, '--', tmpOutputPath]
      }
      case 'rotate': {
        const deg = job.rotateDegrees ?? 90
        const range = job.pageRanges?.join(',') ?? '1-z'
        return [...pwdArgs, primaryInput, `--rotate=+${deg}:${range}`, '--', tmpOutputPath]
      }
      case 'compress':
        return [
          ...pwdArgs,
          primaryInput,
          '--object-streams=generate',
          '--compress-streams=y',
          '--recompress-flate',
          '--linearize',
          '--',
          tmpOutputPath
        ]
      case 'encrypt': {
        const userPwd = job.userPassword ?? ''
        const ownerPwd = job.ownerPassword ?? (userPwd || 'ztools-owner')
        return [
          ...pwdArgs,
          primaryInput,
          '--encrypt',
          userPwd,
          ownerPwd,
          '256',
          '--',
          tmpOutputPath
        ]
      }
      case 'decrypt':
        return [...pwdArgs, '--decrypt', primaryInput, '--', tmpOutputPath]
      case 'watermark':
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
          'Text watermark overlay requires an overlay PDF template or watermark renderer',
          { primitiveId: 'document.pdf.transform', stage: 'validation' }
        )
      default:
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.invalidRequest,
          `Unsupported qpdf operation: ${job.operation}`,
          { primitiveId: 'document.pdf.transform' }
        )
    }
  }
}
