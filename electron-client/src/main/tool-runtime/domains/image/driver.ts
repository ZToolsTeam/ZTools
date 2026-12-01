import type { ToolCapabilityStatus } from '../../../../contracts/tool-runtime/common.js'
import type {
  ImageCropOption,
  ImageFlipDirection,
  ImageInspectItem,
  ImageOutputFormat,
  ImagePrimitiveId,
  ImageProcessResponse,
  ImageRotateAngle
} from '../../../../contracts/tool-runtime/domains/image.js'
import type { ToolTaskProgressPayload } from '../../core/task-manager.js'

export interface ResolvedImageInspectFile {
  readonly path: string
  readonly displayName: string
  readonly sizeBytes: number
}

export interface ResolvedImageProcessJob {
  readonly taskId: string
  readonly inputPath: string
  readonly outputPath: string
  readonly overwrite: boolean
  readonly format?: ImageOutputFormat
  readonly quality?: number
  readonly width?: number
  readonly height?: number
  readonly keepAspectRatio?: boolean
  readonly crop?: ImageCropOption
  readonly rotate?: ImageRotateAngle
  readonly flip?: ImageFlipDirection
  readonly stripExif: boolean
  readonly borderRadiusPx?: number
  readonly paddingPx?: number
  readonly backgroundColor?: string
  readonly watermarkText?: string
  readonly watermarkOpacity?: number
  readonly toBase64: boolean
}

export interface ImageDriverExecutionContext {
  readonly signal: AbortSignal
  readonly onProgress?: (payload: ToolTaskProgressPayload) => void
  readonly onToolUsed?: (toolId: string) => void
}

/** 图像能力域统一驱动接口（隔离进程解析/EXIF剥离/PNG像素处理 + media-toolkit 多格式引擎） */
export interface ImageDomainDriver {
  getCapabilityStatus(primitiveId: ImagePrimitiveId): Promise<ToolCapabilityStatus>
  ensureCapability(
    primitiveId: ImagePrimitiveId,
    signal?: AbortSignal,
    onProgress?: (payload: ToolTaskProgressPayload) => void
  ): Promise<{ readonly status: ToolCapabilityStatus; readonly provisioned: boolean }>
  getStaticToolIds(primitiveId: ImagePrimitiveId): readonly string[]
  getOptionalExtensions(primitiveId: ImagePrimitiveId): readonly string[]
  inspect(
    files: readonly ResolvedImageInspectFile[],
    context: ImageDriverExecutionContext
  ): Promise<readonly ImageInspectItem[]>
  process(
    job: ResolvedImageProcessJob,
    context: ImageDriverExecutionContext
  ): Promise<ImageProcessResponse>
  stop?(): Promise<void> | void
}
