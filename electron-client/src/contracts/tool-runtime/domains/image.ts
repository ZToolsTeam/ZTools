import type { ToolPathSlot, ToolTaskId } from '../common.js'

/**
 * 图像能力域平台无关原语契约（image.inspect / image.process）
 * 严禁暴露任何具体第三方引擎名称、可执行文件名或 CLI 方言参数。
 */

export const IMAGE_DOMAIN_ID = 'image' as const

export const IMAGE_PRIMITIVE_IDS = {
  inspect: 'image.inspect',
  process: 'image.process'
} as const

export type ImagePrimitiveId = (typeof IMAGE_PRIMITIVE_IDS)[keyof typeof IMAGE_PRIMITIVE_IDS]

export const IMAGE_IPC_METHODS = [
  'tool_image_inspect',
  'tool_image_process'
] as const

export type ImageIpcMethod = (typeof IMAGE_IPC_METHODS)[number]

export type ImageOutputFormat = 'png' | 'jpeg' | 'webp' | 'avif' | 'ico' | 'bmp'
export type ImageRotateAngle = 90 | 180 | 270
export type ImageFlipDirection = 'horizontal' | 'vertical' | 'both'

export interface ImageCropOption {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface ImageInspectRequest {
  readonly inputs: readonly ToolPathSlot[]
}

export interface ImageInspectItem {
  readonly displayName: string
  readonly format: string
  readonly width: number
  readonly height: number
  readonly sizeBytes: number
  readonly colorSpace?: string
  readonly hasAlpha?: boolean
  readonly hasExif: boolean
  readonly exif?: Readonly<Record<string, string | number | boolean>>
}

export interface ImageInspectResponse {
  readonly items: readonly ImageInspectItem[]
}

export interface ImageProcessRequest {
  readonly taskId?: ToolTaskId
  readonly input: ToolPathSlot
  readonly output: ToolPathSlot
  readonly overwrite?: boolean
  readonly format?: ImageOutputFormat
  readonly quality?: number
  readonly width?: number
  readonly height?: number
  readonly keepAspectRatio?: boolean
  readonly crop?: ImageCropOption
  readonly rotate?: ImageRotateAngle
  readonly flip?: ImageFlipDirection
  readonly stripExif?: boolean
  readonly borderRadiusPx?: number
  readonly paddingPx?: number
  readonly backgroundColor?: string
  readonly watermarkText?: string
  readonly watermarkOpacity?: number
  readonly toBase64?: boolean
}

export interface ImageProcessResponse {
  readonly taskId: ToolTaskId
  readonly outputBytes: number
  readonly width: number
  readonly height: number
  readonly format: string
  readonly exifStripped: boolean
  readonly base64DataUrl?: string
}
