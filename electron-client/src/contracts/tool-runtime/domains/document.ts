import type { ToolPathSlot, ToolTaskId } from '../common.js'

/**
 * 文档能力域平台无关原语契约（document.pdf.inspect / document.pdf.transform / document.pdf.render）
 * 严禁暴露任何具体第三方引擎名称、可执行文件名或 CLI 方言参数。
 */

export const DOCUMENT_DOMAIN_ID = 'document' as const

export const DOCUMENT_PRIMITIVE_IDS = {
  pdfInspect: 'document.pdf.inspect',
  pdfTransform: 'document.pdf.transform',
  pdfRender: 'document.pdf.render'
} as const

export type DocumentPrimitiveId = (typeof DOCUMENT_PRIMITIVE_IDS)[keyof typeof DOCUMENT_PRIMITIVE_IDS]

export const DOCUMENT_IPC_METHODS = [
  'tool_document_pdf_inspect',
  'tool_document_pdf_transform',
  'tool_document_pdf_render'
] as const

export type DocumentIpcMethod = (typeof DOCUMENT_IPC_METHODS)[number]

export type DocumentPdfTransformOperation =
  | 'merge'
  | 'split'
  | 'reorder'
  | 'rotate'
  | 'compress'
  | 'encrypt'
  | 'decrypt'
  | 'watermark'
  | 'images-to-pdf'

export type DocumentPdfRotateDegrees = 90 | 180 | 270
export type DocumentPdfRenderFormat = 'png' | 'jpeg'

export interface DocumentPdfInspectRequest {
  readonly input: ToolPathSlot
  readonly password?: string
  readonly extractText?: boolean
  readonly maxTextPages?: number
}

export interface DocumentPdfPageInfo {
  readonly pageNumber: number
  readonly widthPt: number
  readonly heightPt: number
  readonly text?: string
}

export interface DocumentPdfInspectResponse {
  readonly pageCount: number
  readonly encrypted: boolean
  readonly sizeBytes: number
  readonly title?: string
  readonly author?: string
  readonly pages: readonly DocumentPdfPageInfo[]
  readonly fullText?: string
}

export interface DocumentPdfTransformRequest {
  readonly taskId?: ToolTaskId
  readonly operation: DocumentPdfTransformOperation
  readonly inputs: readonly ToolPathSlot[]
  readonly output: ToolPathSlot
  readonly overwrite?: boolean
  readonly pageRanges?: readonly string[]
  readonly pageOrder?: readonly number[]
  readonly rotateDegrees?: DocumentPdfRotateDegrees
  readonly userPassword?: string
  readonly ownerPassword?: string
  readonly password?: string
  readonly watermarkText?: string
  readonly watermarkOpacity?: number
}

export interface DocumentPdfTransformResponse {
  readonly taskId: ToolTaskId
  readonly outputBytes: number
  readonly pageCount: number
  readonly outputFiles?: readonly string[]
}

export interface DocumentPdfRenderRequest {
  readonly taskId?: ToolTaskId
  readonly input: ToolPathSlot
  readonly outputDir: ToolPathSlot
  readonly pages?: readonly number[]
  readonly dpi?: number
  readonly format?: DocumentPdfRenderFormat
  readonly password?: string
}

export interface DocumentPdfRenderResponse {
  readonly taskId: ToolTaskId
  readonly files: readonly string[]
  readonly pageCount: number
}
