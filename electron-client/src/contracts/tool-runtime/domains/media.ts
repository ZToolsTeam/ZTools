import type { ToolPathSlot, ToolTaskId } from '../common.js'

/**
 * 媒体能力域平台无关原语契约（media.probe / media.transcode / media.capture）
 * 严禁暴露任何具体第三方引擎名称、可执行文件名或 CLI 方言参数。
 */

export const MEDIA_DOMAIN_ID = 'media' as const

export const MEDIA_PRIMITIVE_IDS = {
  probe: 'media.probe',
  transcode: 'media.transcode',
  capture: 'media.capture'
} as const

export type MediaPrimitiveId = (typeof MEDIA_PRIMITIVE_IDS)[keyof typeof MEDIA_PRIMITIVE_IDS]

export const MEDIA_IPC_METHODS = [
  'tool_media_probe',
  'tool_media_transcode_run',
  'tool_media_capture_sources',
  'tool_media_capture_start',
  'tool_media_capture_stop',
  'tool_media_capture_status'
] as const

export type MediaIpcMethod = (typeof MEDIA_IPC_METHODS)[number]

export type MediaContainerFormat = 'mp4' | 'mkv' | 'mov' | 'webm' | 'mp3' | 'aac' | 'flac' | 'wav' | 'ogg' | 'gif'
export type MediaVideoCodec = 'h264' | 'hevc' | 'vp9' | 'av1' | 'copy'
export type MediaAudioCodec = 'aac' | 'mp3' | 'opus' | 'flac' | 'pcm' | 'copy'
export type MediaWatermarkPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'center'
export type MediaRotateAngle = 90 | 180 | 270
export type MediaFlipDirection = 'horizontal' | 'vertical' | 'both'

export interface MediaProbeRequest {
  readonly inputs: readonly ToolPathSlot[]
}

export interface MediaStreamInfo {
  readonly index: number
  readonly kind: 'video' | 'audio' | 'subtitle' | 'other'
  readonly codec?: string
  readonly width?: number
  readonly height?: number
  readonly frameRate?: number
  readonly bitrateBps?: number
  readonly sampleRateHz?: number
  readonly channels?: number
  readonly language?: string
}

export interface MediaProbeItem {
  readonly displayName: string
  readonly container?: string
  readonly durationSec?: number
  readonly sizeBytes: number
  readonly bitrateBps?: number
  readonly streams: readonly MediaStreamInfo[]
}

export interface MediaProbeResponse {
  readonly items: readonly MediaProbeItem[]
}

export interface MediaScaleOption {
  readonly width?: number
  readonly height?: number
  readonly keepAspectRatio?: boolean
}

export interface MediaTrimOption {
  readonly startSec?: number
  readonly durationSec?: number
  readonly endSec?: number
}

export interface MediaWatermarkOption {
  readonly imageSlot: ToolPathSlot
  readonly position: MediaWatermarkPosition
  readonly opacity?: number
  readonly marginPx?: number
}

export interface MediaCropOption {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface MediaAudioFadeOption {
  readonly fadeInSec?: number
  readonly fadeOutSec?: number
  readonly totalDurationSec?: number
}

export interface MediaTranscodeRequest {
  readonly taskId?: ToolTaskId
  readonly input: ToolPathSlot
  readonly output: ToolPathSlot
  readonly overwrite?: boolean
  readonly container: MediaContainerFormat
  readonly videoCodec?: MediaVideoCodec
  readonly audioCodec?: MediaAudioCodec
  readonly videoBitrateKbps?: number
  readonly audioBitrateKbps?: number
  readonly frameRate?: number
  readonly audioSampleRateHz?: number
  readonly audioChannels?: number
  readonly extractAudioOnly?: boolean
  readonly stripAudio?: boolean
  readonly scale?: MediaScaleOption
  readonly trim?: MediaTrimOption
  readonly watermark?: MediaWatermarkOption
  readonly crop?: MediaCropOption
  readonly rotate?: MediaRotateAngle
  readonly flip?: MediaFlipDirection
  readonly speedFactor?: number
  readonly audioGainDb?: number
  readonly audioFade?: MediaAudioFadeOption
}

export interface MediaTranscodeResponse {
  readonly taskId: ToolTaskId
  readonly outputBytes: number
  readonly durationMs: number
  readonly container: MediaContainerFormat
}

export type MediaCaptureSourceKind = 'screen' | 'window'
export type MediaCaptureMode = 'fullscreen' | 'window' | 'region'
export type MediaCaptureContainer = 'mp4' | 'webm' | 'gif'
export type MediaCaptureSessionState = 'recording' | 'finalizing' | 'completed' | 'cancelled' | 'failed'

export interface MediaCaptureSourcesRequest {
  readonly includeScreens?: boolean
  readonly includeWindows?: boolean
}

export interface MediaCaptureSourceItem {
  readonly id: string
  readonly name: string
  readonly kind: MediaCaptureSourceKind
  readonly width?: number
  readonly height?: number
  readonly displayId?: string
  readonly scaleFactor?: number
  readonly thumbnailDataUrl?: string
}

export interface MediaCaptureSourcesResponse {
  readonly sources: readonly MediaCaptureSourceItem[]
}

export interface MediaCaptureRegion {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly scaleFactor?: number
}

export interface MediaCaptureStartRequest {
  readonly taskId?: ToolTaskId
  readonly sourceId: string
  readonly mode: MediaCaptureMode
  readonly output: ToolPathSlot
  readonly overwrite?: boolean
  readonly container?: MediaCaptureContainer
  readonly frameRate?: number
  readonly includeSystemAudio?: boolean
  readonly includeMicrophone?: boolean
  readonly showCursor?: boolean
  readonly region?: MediaCaptureRegion
}

export interface MediaCaptureStartResponse {
  readonly taskId: ToolTaskId
  readonly state: 'recording'
  readonly startedAt: number
}

export interface MediaCaptureStopRequest {
  readonly taskId: ToolTaskId
}

export interface MediaCaptureStopResponse {
  readonly taskId: ToolTaskId
  readonly outputBytes: number
  readonly durationMs: number
  readonly container: string
}

export interface MediaCaptureStatusRequest {
  readonly taskId?: ToolTaskId
}

export interface MediaCaptureSessionStatusItem {
  readonly taskId: ToolTaskId
  readonly state: MediaCaptureSessionState
  readonly mode: string
  readonly durationMs: number
  readonly bytesWritten: number
  readonly errorMessage?: string
}

export interface MediaCaptureStatusResponse {
  readonly sessions: readonly MediaCaptureSessionStatusItem[]
}
