import type { ToolCapabilityStatus } from '../../../../contracts/tool-runtime/common.js'
import type {
  DocumentPdfInspectResponse,
  DocumentPdfRenderFormat,
  DocumentPdfRenderResponse,
  DocumentPdfRotateDegrees,
  DocumentPdfTransformOperation,
  DocumentPdfTransformResponse,
  DocumentPrimitiveId
} from '../../../../contracts/tool-runtime/domains/document.js'
import type { ToolTaskProgressPayload } from '../../core/task-manager.js'

export interface ResolvedDocumentPdfInspectJob {
  readonly inputPath: string
  readonly password?: string
  readonly extractText: boolean
  readonly maxTextPages?: number
}

export interface ResolvedDocumentPdfTransformJob {
  readonly taskId: string
  readonly operation: DocumentPdfTransformOperation
  readonly inputPaths: readonly string[]
  readonly outputPath: string
  readonly overwrite: boolean
  readonly pageRanges?: readonly string[]
  readonly pageOrder?: readonly number[]
  readonly rotateDegrees?: DocumentPdfRotateDegrees
  readonly userPassword?: string
  readonly ownerPassword?: string
  readonly password?: string
  readonly watermarkText?: string
  readonly watermarkOpacity?: number
}

export interface ResolvedDocumentPdfRenderJob {
  readonly taskId: string
  readonly inputPath: string
  readonly outputDir: string
  readonly pages?: readonly number[]
  readonly dpi: number
  readonly format: DocumentPdfRenderFormat
  readonly password?: string
}

export interface DocumentDriverExecutionContext {
  readonly signal: AbortSignal
  readonly onProgress?: (payload: ToolTaskProgressPayload) => void
  readonly onToolUsed?: (toolId: string) => void
}

/** 文档能力域统一驱动接口（隔离进程解析/多图合成 + 可选 qpdf 变换扩展） */
export interface DocumentDomainDriver {
  getCapabilityStatus(primitiveId: DocumentPrimitiveId): Promise<ToolCapabilityStatus>
  ensureCapability(
    primitiveId: DocumentPrimitiveId,
    signal?: AbortSignal,
    onProgress?: (payload: ToolTaskProgressPayload) => void
  ): Promise<{ readonly status: ToolCapabilityStatus; readonly provisioned: boolean }>
  getStaticToolIds(primitiveId: DocumentPrimitiveId): readonly string[]
  getOptionalExtensions(primitiveId: DocumentPrimitiveId): readonly string[]
  inspectPdf(
    job: ResolvedDocumentPdfInspectJob,
    context: DocumentDriverExecutionContext
  ): Promise<DocumentPdfInspectResponse>
  transformPdf(
    job: ResolvedDocumentPdfTransformJob,
    context: DocumentDriverExecutionContext
  ): Promise<DocumentPdfTransformResponse>
  renderPdf(
    job: ResolvedDocumentPdfRenderJob,
    context: DocumentDriverExecutionContext
  ): Promise<DocumentPdfRenderResponse>
  stop?(): Promise<void> | void
}
