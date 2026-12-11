import { TOOL_RUNTIME_ERROR_CODES } from '../../../../contracts/tool-runtime/common.js'
import type {
  MediaAudioCodec,
  MediaAudioFadeOption,
  MediaCaptureContainer,
  MediaCaptureControls,
  MediaCaptureCursorEffects,
  MediaCaptureMode,
  MediaCapturePauseResumeRequest,
  MediaCaptureRegion,
  MediaCaptureSourcesRequest,
  MediaCaptureStartRequest,
  MediaCaptureStatusRequest,
  MediaCaptureStopRequest,
  MediaContainerFormat,
  MediaCropOption,
  MediaFlipDirection,
  MediaProbeRequest,
  MediaRotateAngle,
  MediaScaleOption,
  MediaTranscodeRequest,
  MediaTrimOption,
  MediaVideoCodec,
  MediaWatermarkOption,
  MediaWatermarkPosition
} from '../../../../contracts/tool-runtime/domains/media.js'
import { createToolRuntimeError, isPlainObject } from '../../core/errors.js'
import { assertValidToolPathSlotStructure, DEFAULT_MAX_FILES_PER_TASK } from '../../core/path-slot-guard.js'
import { assertFiniteRange, rejectUnknownFields } from '../../core/policy-utils.js'

/**
 * 媒体能力域第一层平台无关参数白名单（Fail-Closed）：
 * - 严格拦截任何未知字段与非法类型；
 * - 校验容器/编解码器枚举、码率/帧率/采样率/声道/分辨率/裁剪/水印范围；
 * - 严禁对允许 0 的数值字段（如 startSec、opacity、marginPx）使用 !val 判空；
 * - 拦截语义矛盾的参数组合（如 extractAudioOnly + stripAudio、videoCodec=copy + scale/watermark）。
 */

export const MEDIA_CONTAINERS: ReadonlySet<MediaContainerFormat> = new Set([
  'mp4',
  'mkv',
  'mov',
  'webm',
  'mp3',
  'aac',
  'flac',
  'wav',
  'ogg',
  'gif'
])

export const AUDIO_ONLY_CONTAINERS: ReadonlySet<MediaContainerFormat> = new Set([
  'mp3',
  'aac',
  'flac',
  'wav',
  'ogg'
])

export const MEDIA_VIDEO_CODECS: ReadonlySet<MediaVideoCodec> = new Set([
  'h264',
  'hevc',
  'vp9',
  'av1',
  'copy'
])

export const MEDIA_AUDIO_CODECS: ReadonlySet<MediaAudioCodec> = new Set([
  'aac',
  'mp3',
  'opus',
  'flac',
  'pcm',
  'copy'
])

export const MEDIA_WATERMARK_POSITIONS: ReadonlySet<MediaWatermarkPosition> = new Set([
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
  'center'
])

export const MEDIA_ROTATE_ANGLES: ReadonlySet<MediaRotateAngle> = new Set([90, 180, 270])

export const MEDIA_FLIP_DIRECTIONS: ReadonlySet<MediaFlipDirection> = new Set([
  'horizontal',
  'vertical',
  'both'
])

const PROBE_ALLOWED_KEYS = new Set(['inputs'])
const TRANSCODE_ALLOWED_KEYS = new Set([
  'taskId',
  'input',
  'output',
  'overwrite',
  'container',
  'videoCodec',
  'audioCodec',
  'videoBitrateKbps',
  'audioBitrateKbps',
  'frameRate',
  'audioSampleRateHz',
  'audioChannels',
  'extractAudioOnly',
  'stripAudio',
  'scale',
  'trim',
  'watermark',
  'crop',
  'rotate',
  'flip',
  'speedFactor',
  'audioGainDb',
  'audioFade'
])
const SCALE_ALLOWED_KEYS = new Set(['width', 'height', 'keepAspectRatio'])
const TRIM_ALLOWED_KEYS = new Set(['startSec', 'durationSec', 'endSec'])
const WATERMARK_ALLOWED_KEYS = new Set(['imageSlot', 'position', 'opacity', 'marginPx'])
const CROP_ALLOWED_KEYS = new Set(['x', 'y', 'width', 'height'])
const AUDIO_FADE_ALLOWED_KEYS = new Set(['fadeInSec', 'fadeOutSec', 'totalDurationSec'])
const TASK_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/

/** 校验 media.probe 请求参数 */
export function validateMediaProbeRequest(raw: unknown): MediaProbeRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.probe request must be an object'
    )
  }
  rejectUnknownFields(raw, PROBE_ALLOWED_KEYS, 'media.probe')
  if (!Array.isArray(raw.inputs) || raw.inputs.length === 0) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.probe requires a non-empty inputs array',
      { fields: ['inputs'] }
    )
  }
  if (raw.inputs.length > DEFAULT_MAX_FILES_PER_TASK) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `media.probe supports at most ${DEFAULT_MAX_FILES_PER_TASK} inputs`,
      { fields: ['inputs'] }
    )
  }
  for (let i = 0; i < raw.inputs.length; i += 1) {
    assertValidToolPathSlotStructure(raw.inputs[i], `inputs[${i}]`)
  }
  return {
    inputs: raw.inputs
  }
}

function validateScaleOption(raw: unknown): MediaScaleOption {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'scale must be an object',
      { fields: ['scale'] }
    )
  }
  rejectUnknownFields(raw, SCALE_ALLOWED_KEYS, 'scale')
  const width = raw.width !== undefined ? assertFiniteRange(raw.width, 'scale.width', 16, 16_384, true) : undefined
  const height = raw.height !== undefined ? assertFiniteRange(raw.height, 'scale.height', 16, 16_384, true) : undefined
  if (width === undefined && height === undefined) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'scale requires at least width or height',
      { fields: ['scale'] }
    )
  }
  if (raw.keepAspectRatio !== undefined && typeof raw.keepAspectRatio !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'scale.keepAspectRatio must be a boolean',
      { fields: ['scale.keepAspectRatio'] }
    )
  }
  return {
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(raw.keepAspectRatio !== undefined ? { keepAspectRatio: raw.keepAspectRatio } : {})
  }
}

function validateTrimOption(raw: unknown): MediaTrimOption {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'trim must be an object',
      { fields: ['trim'] }
    )
  }
  rejectUnknownFields(raw, TRIM_ALLOWED_KEYS, 'trim')
  // 注意：startSec 允许为 0，必须严格使用 !== undefined 判空
  const startSec =
    raw.startSec !== undefined ? assertFiniteRange(raw.startSec, 'trim.startSec', 0, 86_400 * 7) : undefined
  const durationSec =
    raw.durationSec !== undefined
      ? assertFiniteRange(raw.durationSec, 'trim.durationSec', 0.001, 86_400 * 7)
      : undefined
  const endSec =
    raw.endSec !== undefined ? assertFiniteRange(raw.endSec, 'trim.endSec', 0.001, 86_400 * 7) : undefined

  if (startSec === undefined && durationSec === undefined && endSec === undefined) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'trim requires at least one of startSec, durationSec, or endSec',
      { fields: ['trim'] }
    )
  }
  if (durationSec !== undefined && endSec !== undefined) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'trim must not specify both durationSec and endSec',
      { fields: ['trim.durationSec', 'trim.endSec'] }
    )
  }
  if (startSec !== undefined && endSec !== undefined && endSec <= startSec) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'trim.endSec must be strictly greater than trim.startSec',
      { fields: ['trim.startSec', 'trim.endSec'] }
    )
  }
  return {
    ...(startSec !== undefined ? { startSec } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(endSec !== undefined ? { endSec } : {})
  }
}

function validateWatermarkOption(raw: unknown): MediaWatermarkOption {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'watermark must be an object',
      { fields: ['watermark'] }
    )
  }
  rejectUnknownFields(raw, WATERMARK_ALLOWED_KEYS, 'watermark')
  assertValidToolPathSlotStructure(raw.imageSlot, 'watermark.imageSlot')
  if (
    typeof raw.position !== 'string' ||
    !MEDIA_WATERMARK_POSITIONS.has(raw.position as MediaWatermarkPosition)
  ) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `Unsupported watermark position: ${String(raw.position)}`,
      { fields: ['watermark.position'] }
    )
  }
  const opacity =
    raw.opacity !== undefined ? assertFiniteRange(raw.opacity, 'watermark.opacity', 0, 1) : undefined
  const marginPx =
    raw.marginPx !== undefined ? assertFiniteRange(raw.marginPx, 'watermark.marginPx', 0, 4096, true) : undefined
  return {
    imageSlot: raw.imageSlot,
    position: raw.position as MediaWatermarkPosition,
    ...(opacity !== undefined ? { opacity } : {}),
    ...(marginPx !== undefined ? { marginPx } : {})
  }
}

function validateCropOption(raw: unknown): MediaCropOption {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'crop must be an object',
      { fields: ['crop'] }
    )
  }
  rejectUnknownFields(raw, CROP_ALLOWED_KEYS, 'crop')
  // 注意：crop.x 与 crop.y 允许为 0，必须严格使用 !== undefined 判空
  if (raw.x === undefined || raw.y === undefined || raw.width === undefined || raw.height === undefined) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'crop requires integer x, y, width, and height',
      { fields: ['crop'] }
    )
  }
  const x = assertFiniteRange(raw.x, 'crop.x', 0, 16_384, true)
  const y = assertFiniteRange(raw.y, 'crop.y', 0, 16_384, true)
  const width = assertFiniteRange(raw.width, 'crop.width', 1, 16_384, true)
  const height = assertFiniteRange(raw.height, 'crop.height', 1, 16_384, true)
  return { x, y, width, height }
}

function validateAudioFadeOption(raw: unknown): MediaAudioFadeOption {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'audioFade must be an object',
      { fields: ['audioFade'] }
    )
  }
  rejectUnknownFields(raw, AUDIO_FADE_ALLOWED_KEYS, 'audioFade')
  // 注意：fadeInSec 与 fadeOutSec 允许为 0，必须严格使用 !== undefined 判空
  const fadeInSec =
    raw.fadeInSec !== undefined
      ? assertFiniteRange(raw.fadeInSec, 'audioFade.fadeInSec', 0, 3_600)
      : undefined
  const fadeOutSec =
    raw.fadeOutSec !== undefined
      ? assertFiniteRange(raw.fadeOutSec, 'audioFade.fadeOutSec', 0, 3_600)
      : undefined
  const totalDurationSec =
    raw.totalDurationSec !== undefined
      ? assertFiniteRange(raw.totalDurationSec, 'audioFade.totalDurationSec', 0.001, 86_400 * 7)
      : undefined

  if (fadeInSec === undefined && fadeOutSec === undefined) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'audioFade requires at least fadeInSec or fadeOutSec',
      { fields: ['audioFade'] }
    )
  }
  if (fadeOutSec !== undefined && fadeOutSec > 0 && totalDurationSec === undefined) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'audioFade.fadeOutSec > 0 requires audioFade.totalDurationSec',
      { fields: ['audioFade.fadeOutSec', 'audioFade.totalDurationSec'] }
    )
  }
  return {
    ...(fadeInSec !== undefined ? { fadeInSec } : {}),
    ...(fadeOutSec !== undefined ? { fadeOutSec } : {}),
    ...(totalDurationSec !== undefined ? { totalDurationSec } : {})
  }
}

/** 校验 media.transcode 请求参数（全字段白名单 + 数值范围 + 互斥冲突拦截） */
export function validateMediaTranscodeRequest(raw: unknown): MediaTranscodeRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.transcode request must be an object'
    )
  }
  rejectUnknownFields(raw, TRANSCODE_ALLOWED_KEYS, 'media.transcode')

  if (raw.taskId !== undefined && (typeof raw.taskId !== 'string' || !TASK_ID_REGEX.test(raw.taskId))) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'Invalid media.transcode taskId',
      { fields: ['taskId'] }
    )
  }
  assertValidToolPathSlotStructure(raw.input, 'input')
  assertValidToolPathSlotStructure(raw.output, 'output')

  if (raw.overwrite !== undefined && typeof raw.overwrite !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'overwrite must be a boolean',
      { fields: ['overwrite'] }
    )
  }

  if (typeof raw.container !== 'string' || !MEDIA_CONTAINERS.has(raw.container as MediaContainerFormat)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `Unsupported media container: ${String(raw.container)}`,
      { fields: ['container'] }
    )
  }
  const container = raw.container as MediaContainerFormat

  let videoCodec: MediaVideoCodec | undefined
  if (raw.videoCodec !== undefined) {
    if (typeof raw.videoCodec !== 'string' || !MEDIA_VIDEO_CODECS.has(raw.videoCodec as MediaVideoCodec)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported videoCodec: ${String(raw.videoCodec)}`,
        { fields: ['videoCodec'] }
      )
    }
    videoCodec = raw.videoCodec as MediaVideoCodec
  }

  let audioCodec: MediaAudioCodec | undefined
  if (raw.audioCodec !== undefined) {
    if (typeof raw.audioCodec !== 'string' || !MEDIA_AUDIO_CODECS.has(raw.audioCodec as MediaAudioCodec)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported audioCodec: ${String(raw.audioCodec)}`,
        { fields: ['audioCodec'] }
      )
    }
    audioCodec = raw.audioCodec as MediaAudioCodec
  }

  const videoBitrateKbps =
    raw.videoBitrateKbps !== undefined
      ? assertFiniteRange(raw.videoBitrateKbps, 'videoBitrateKbps', 32, 200_000, true)
      : undefined
  const audioBitrateKbps =
    raw.audioBitrateKbps !== undefined
      ? assertFiniteRange(raw.audioBitrateKbps, 'audioBitrateKbps', 16, 2_048, true)
      : undefined
  const frameRate =
    raw.frameRate !== undefined ? assertFiniteRange(raw.frameRate, 'frameRate', 1, 240) : undefined
  const audioSampleRateHz =
    raw.audioSampleRateHz !== undefined
      ? assertFiniteRange(raw.audioSampleRateHz, 'audioSampleRateHz', 8_000, 192_000, true)
      : undefined
  const audioChannels =
    raw.audioChannels !== undefined
      ? assertFiniteRange(raw.audioChannels, 'audioChannels', 1, 8, true)
      : undefined

  if (raw.extractAudioOnly !== undefined && typeof raw.extractAudioOnly !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'extractAudioOnly must be a boolean',
      { fields: ['extractAudioOnly'] }
    )
  }
  if (raw.stripAudio !== undefined && typeof raw.stripAudio !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'stripAudio must be a boolean',
      { fields: ['stripAudio'] }
    )
  }

  const extractAudioOnly = raw.extractAudioOnly === true
  const stripAudio = raw.stripAudio === true
  const scale = raw.scale !== undefined ? validateScaleOption(raw.scale) : undefined
  const trim = raw.trim !== undefined ? validateTrimOption(raw.trim) : undefined
  const watermark = raw.watermark !== undefined ? validateWatermarkOption(raw.watermark) : undefined
  const crop = raw.crop !== undefined ? validateCropOption(raw.crop) : undefined

  let rotate: MediaRotateAngle | undefined
  if (raw.rotate !== undefined) {
    if (typeof raw.rotate !== 'number' || !MEDIA_ROTATE_ANGLES.has(raw.rotate as MediaRotateAngle)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported rotate angle: ${String(raw.rotate)} (allowed: 90, 180, 270)`,
        { fields: ['rotate'] }
      )
    }
    rotate = raw.rotate as MediaRotateAngle
  }

  let flip: MediaFlipDirection | undefined
  if (raw.flip !== undefined) {
    if (typeof raw.flip !== 'string' || !MEDIA_FLIP_DIRECTIONS.has(raw.flip as MediaFlipDirection)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported flip direction: ${String(raw.flip)}`,
        { fields: ['flip'] }
      )
    }
    flip = raw.flip as MediaFlipDirection
  }

  const speedFactor =
    raw.speedFactor !== undefined
      ? assertFiniteRange(raw.speedFactor, 'speedFactor', 0.25, 4.0)
      : undefined
  // 注意：audioGainDb 允许为 0，必须严格使用 !== undefined 判空
  const audioGainDb =
    raw.audioGainDb !== undefined
      ? assertFiniteRange(raw.audioGainDb, 'audioGainDb', -30, 30)
      : undefined
  const audioFade = raw.audioFade !== undefined ? validateAudioFadeOption(raw.audioFade) : undefined

  // 互斥冲突组合拦截
  if (extractAudioOnly && stripAudio) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'extractAudioOnly and stripAudio cannot both be true',
      { fields: ['extractAudioOnly', 'stripAudio'] }
    )
  }
  if (AUDIO_ONLY_CONTAINERS.has(container) && stripAudio) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `Audio-only container "${container}" cannot be combined with stripAudio`,
      { fields: ['container', 'stripAudio'] }
    )
  }
  if (
    (extractAudioOnly || AUDIO_ONLY_CONTAINERS.has(container)) &&
    (videoCodec !== undefined ||
      videoBitrateKbps !== undefined ||
      frameRate !== undefined ||
      scale !== undefined ||
      watermark !== undefined ||
      crop !== undefined ||
      rotate !== undefined ||
      flip !== undefined)
  ) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'Video encoding/filter options cannot be combined with audio-only output',
      { fields: ['extractAudioOnly'] }
    )
  }
  if (
    stripAudio &&
    (audioCodec !== undefined ||
      audioBitrateKbps !== undefined ||
      audioSampleRateHz !== undefined ||
      audioChannels !== undefined ||
      audioGainDb !== undefined ||
      audioFade !== undefined)
  ) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'Audio encoding/filter options cannot be combined with stripAudio',
      { fields: ['stripAudio'] }
    )
  }
  if (
    videoCodec === 'copy' &&
    (scale !== undefined ||
      watermark !== undefined ||
      videoBitrateKbps !== undefined ||
      frameRate !== undefined ||
      crop !== undefined ||
      rotate !== undefined ||
      flip !== undefined ||
      speedFactor !== undefined)
  ) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'videoCodec="copy" cannot be combined with video filters, geometry, speed, bitrate, or frameRate',
      { fields: ['videoCodec'] }
    )
  }
  if (
    audioCodec === 'copy' &&
    (audioGainDb !== undefined || audioFade !== undefined || speedFactor !== undefined)
  ) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'audioCodec="copy" cannot be combined with audioGainDb, audioFade, or speedFactor',
      { fields: ['audioCodec'] }
    )
  }

  return {
    ...(raw.taskId !== undefined ? { taskId: raw.taskId } : {}),
    input: raw.input,
    output: raw.output,
    ...(raw.overwrite !== undefined ? { overwrite: raw.overwrite } : {}),
    container,
    ...(videoCodec !== undefined ? { videoCodec } : {}),
    ...(audioCodec !== undefined ? { audioCodec } : {}),
    ...(videoBitrateKbps !== undefined ? { videoBitrateKbps } : {}),
    ...(audioBitrateKbps !== undefined ? { audioBitrateKbps } : {}),
    ...(frameRate !== undefined ? { frameRate } : {}),
    ...(audioSampleRateHz !== undefined ? { audioSampleRateHz } : {}),
    ...(audioChannels !== undefined ? { audioChannels } : {}),
    ...(raw.extractAudioOnly !== undefined ? { extractAudioOnly: raw.extractAudioOnly } : {}),
    ...(raw.stripAudio !== undefined ? { stripAudio: raw.stripAudio } : {}),
    ...(scale !== undefined ? { scale } : {}),
    ...(trim !== undefined ? { trim } : {}),
    ...(watermark !== undefined ? { watermark } : {}),
    ...(crop !== undefined ? { crop } : {}),
    ...(rotate !== undefined ? { rotate } : {}),
    ...(flip !== undefined ? { flip } : {}),
    ...(speedFactor !== undefined ? { speedFactor } : {}),
    ...(audioGainDb !== undefined ? { audioGainDb } : {}),
    ...(audioFade !== undefined ? { audioFade } : {})
  }
}

const CAPTURE_SOURCES_ALLOWED_KEYS = new Set(['includeScreens', 'includeWindows'])
const CAPTURE_START_ALLOWED_KEYS = new Set([
  'taskId',
  'sourceId',
  'mode',
  'output',
  'overwrite',
  'container',
  'frameRate',
  'includeSystemAudio',
  'includeMicrophone',
  'showCursor',
  'region',
  'controls',
  'cursorEffects'
])
const CAPTURE_CURSOR_FX_ALLOWED_KEYS = new Set(['highlight', 'clicks'])
const CAPTURE_REGION_ALLOWED_KEYS = new Set(['x', 'y', 'width', 'height', 'scaleFactor'])
const CAPTURE_CONTROLS_ALLOWED_KEYS = new Set(['interactive', 'hideCallerWindow', 'countdownSec'])
const CAPTURE_COUNTDOWN_SECONDS: ReadonlySet<0 | 3 | 5> = new Set([0, 3, 5])
const CAPTURE_STOP_ALLOWED_KEYS = new Set(['taskId'])
const CAPTURE_PAUSE_RESUME_ALLOWED_KEYS = new Set(['taskId'])
const CAPTURE_STATUS_ALLOWED_KEYS = new Set(['taskId'])
const CAPTURE_MODES: ReadonlySet<MediaCaptureMode> = new Set(['fullscreen', 'window', 'region'])
const CAPTURE_CONTAINERS: ReadonlySet<MediaCaptureContainer> = new Set(['mp4', 'webm', 'gif'])

/** 校验 media.capture 列举录制源请求 */
export function validateMediaCaptureSourcesRequest(raw: unknown): MediaCaptureSourcesRequest {
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.capture sources request must be an object'
    )
  }
  rejectUnknownFields(raw, CAPTURE_SOURCES_ALLOWED_KEYS, 'media.capture.sources')
  if (raw.includeScreens !== undefined && typeof raw.includeScreens !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'includeScreens must be a boolean',
      { fields: ['includeScreens'] }
    )
  }
  if (raw.includeWindows !== undefined && typeof raw.includeWindows !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'includeWindows must be a boolean',
      { fields: ['includeWindows'] }
    )
  }
  return {
    ...(raw.includeScreens !== undefined ? { includeScreens: raw.includeScreens } : {}),
    ...(raw.includeWindows !== undefined ? { includeWindows: raw.includeWindows } : {})
  }
}

function validateCaptureRegion(raw: unknown): MediaCaptureRegion {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'region must be an object',
      { fields: ['region'] }
    )
  }
  rejectUnknownFields(raw, CAPTURE_REGION_ALLOWED_KEYS, 'region')
  // region.x 与 region.y 允许为 0，必须严格使用 !== undefined 判空
  if (raw.x === undefined || raw.y === undefined || raw.width === undefined || raw.height === undefined) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'region requires numeric x, y, width, and height',
      { fields: ['region'] }
    )
  }
  const x = assertFiniteRange(raw.x, 'region.x', 0, 32_768)
  const y = assertFiniteRange(raw.y, 'region.y', 0, 32_768)
  const width = assertFiniteRange(raw.width, 'region.width', 2, 32_768)
  const height = assertFiniteRange(raw.height, 'region.height', 2, 32_768)
  const scaleFactor =
    raw.scaleFactor !== undefined ? assertFiniteRange(raw.scaleFactor, 'region.scaleFactor', 0.5, 4) : undefined
  return {
    x,
    y,
    width,
    height,
    ...(scaleFactor !== undefined ? { scaleFactor } : {})
  }
}

function validateCaptureControls(raw: unknown): MediaCaptureControls {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'controls must be an object',
      { fields: ['controls'] }
    )
  }
  rejectUnknownFields(raw, CAPTURE_CONTROLS_ALLOWED_KEYS, 'controls')
  if (raw.interactive !== true) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'controls.interactive must be true',
      { fields: ['controls.interactive'] }
    )
  }
  if (raw.hideCallerWindow !== undefined && typeof raw.hideCallerWindow !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'controls.hideCallerWindow must be a boolean',
      { fields: ['controls.hideCallerWindow'] }
    )
  }
  // 注意：countdownSec 允许为 0，必须严格使用 !== undefined 判空
  let countdownSec: 0 | 3 | 5 | undefined
  if (raw.countdownSec !== undefined) {
    if (
      typeof raw.countdownSec !== 'number' ||
      !CAPTURE_COUNTDOWN_SECONDS.has(raw.countdownSec as 0 | 3 | 5)
    ) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported controls.countdownSec: ${String(raw.countdownSec)} (allowed: 0, 3, 5)`,
        { fields: ['controls.countdownSec'] }
      )
    }
    countdownSec = raw.countdownSec as 0 | 3 | 5
  }
  return {
    interactive: true,
    ...(raw.hideCallerWindow !== undefined ? { hideCallerWindow: raw.hideCallerWindow } : {}),
    ...(countdownSec !== undefined ? { countdownSec } : {})
  }
}

/**
 * 校验光标特效选项：两字段均必须为 boolean，未知字段拒绝；
 * 两项都为 false 时规范化为 undefined（视为未开启）。
 */
function validateCaptureCursorEffects(raw: unknown): MediaCaptureCursorEffects | undefined {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'cursorEffects must be an object',
      { fields: ['cursorEffects'] }
    )
  }
  rejectUnknownFields(raw, CAPTURE_CURSOR_FX_ALLOWED_KEYS, 'cursorEffects')
  for (const field of ['highlight', 'clicks'] as const) {
    if (typeof raw[field] !== 'boolean') {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `cursorEffects.${field} must be a boolean`,
        { fields: [`cursorEffects.${field}`] }
      )
    }
  }
  const highlight = raw.highlight as boolean
  const clicks = raw.clicks as boolean
  if (!highlight && !clicks) return undefined
  return { highlight, clicks }
}

/** 校验 media.capture 开始录制请求 */
export function validateMediaCaptureStartRequest(raw: unknown): MediaCaptureStartRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.capture start request must be an object'
    )
  }
  rejectUnknownFields(raw, CAPTURE_START_ALLOWED_KEYS, 'media.capture.start')
  if (raw.taskId !== undefined && (typeof raw.taskId !== 'string' || !TASK_ID_REGEX.test(raw.taskId))) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'Invalid media.capture taskId',
      { fields: ['taskId'] }
    )
  }
  if (typeof raw.mode !== 'string' || !CAPTURE_MODES.has(raw.mode as MediaCaptureMode)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `Unsupported capture mode: ${String(raw.mode)} (allowed: fullscreen, window, region)`,
      { fields: ['mode'] }
    )
  }
  const mode = raw.mode as MediaCaptureMode
  const controls = raw.controls !== undefined ? validateCaptureControls(raw.controls) : undefined
  const isInteractive = controls?.interactive === true

  let sourceId: string | undefined
  if (raw.sourceId !== undefined) {
    if (typeof raw.sourceId !== 'string' || raw.sourceId.trim().length === 0 || raw.sourceId.length > 256) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        'sourceId must be a non-empty string',
        { fields: ['sourceId'] }
      )
    }
    sourceId = raw.sourceId.trim()
  } else if (!isInteractive || mode === 'window') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'sourceId must be a non-empty string',
      { fields: ['sourceId'] }
    )
  }

  assertValidToolPathSlotStructure(raw.output, 'output')

  if (raw.overwrite !== undefined && typeof raw.overwrite !== 'boolean') {
    throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.policyViolation, 'overwrite must be a boolean', {
      fields: ['overwrite']
    })
  }
  let container: MediaCaptureContainer | undefined
  if (raw.container !== undefined) {
    if (typeof raw.container !== 'string' || !CAPTURE_CONTAINERS.has(raw.container as MediaCaptureContainer)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported capture container: ${String(raw.container)} (allowed: mp4, webm, gif)`,
        { fields: ['container'] }
      )
    }
    container = raw.container as MediaCaptureContainer
  }
  const frameRate =
    raw.frameRate !== undefined ? assertFiniteRange(raw.frameRate, 'frameRate', 1, 120) : undefined
  for (const boolField of ['includeSystemAudio', 'includeMicrophone', 'showCursor'] as const) {
    if (raw[boolField] !== undefined && typeof raw[boolField] !== 'boolean') {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `${boolField} must be a boolean`,
        { fields: [boolField] }
      )
    }
  }
  const region = raw.region !== undefined ? validateCaptureRegion(raw.region) : undefined
  const cursorEffects =
    raw.cursorEffects !== undefined ? validateCaptureCursorEffects(raw.cursorEffects) : undefined
  if (mode === 'region' && region === undefined && !isInteractive) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'mode="region" requires a valid region object',
      { fields: ['region'] }
    )
  }

  return {
    ...(raw.taskId !== undefined ? { taskId: raw.taskId } : {}),
    ...(sourceId !== undefined ? { sourceId } : {}),
    mode,
    output: raw.output,
    ...(raw.overwrite !== undefined ? { overwrite: raw.overwrite } : {}),
    ...(container !== undefined ? { container } : {}),
    ...(frameRate !== undefined ? { frameRate } : {}),
    ...(raw.includeSystemAudio !== undefined ? { includeSystemAudio: raw.includeSystemAudio as boolean } : {}),
    ...(raw.includeMicrophone !== undefined ? { includeMicrophone: raw.includeMicrophone as boolean } : {}),
    ...(raw.showCursor !== undefined ? { showCursor: raw.showCursor as boolean } : {}),
    ...(region !== undefined ? { region } : {}),
    ...(controls !== undefined ? { controls } : {}),
    ...(cursorEffects !== undefined ? { cursorEffects } : {})
  }
}

/** 校验 media.capture 停止录制请求 */
export function validateMediaCaptureStopRequest(raw: unknown): MediaCaptureStopRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.capture stop request must be an object'
    )
  }
  rejectUnknownFields(raw, CAPTURE_STOP_ALLOWED_KEYS, 'media.capture.stop')
  if (typeof raw.taskId !== 'string' || !TASK_ID_REGEX.test(raw.taskId)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.capture stop requires a valid taskId',
      { fields: ['taskId'] }
    )
  }
  return { taskId: raw.taskId }
}

/** 校验 media.capture 暂停/恢复录制请求 */
export function validateMediaCapturePauseResumeRequest(raw: unknown): MediaCapturePauseResumeRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.capture pause/resume request must be an object'
    )
  }
  rejectUnknownFields(raw, CAPTURE_PAUSE_RESUME_ALLOWED_KEYS, 'media.capture.pauseResume')
  if (typeof raw.taskId !== 'string' || !TASK_ID_REGEX.test(raw.taskId)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.capture pause/resume requires a valid taskId',
      { fields: ['taskId'] }
    )
  }
  return { taskId: raw.taskId }
}

/** 校验 media.capture 状态查询请求 */
export function validateMediaCaptureStatusRequest(raw: unknown): MediaCaptureStatusRequest {
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'media.capture status request must be an object'
    )
  }
  rejectUnknownFields(raw, CAPTURE_STATUS_ALLOWED_KEYS, 'media.capture.status')
  if (raw.taskId !== undefined && (typeof raw.taskId !== 'string' || !TASK_ID_REGEX.test(raw.taskId))) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'Invalid taskId',
      { fields: ['taskId'] }
    )
  }
  return {
    ...(raw.taskId !== undefined ? { taskId: raw.taskId } : {})
  }
}
