import { TOOL_RUNTIME_ERROR_CODES } from '../../../../contracts/tool-runtime/common.js'
import type {
  ImageCropOption,
  ImageFlipDirection,
  ImageInspectRequest,
  ImageOutputFormat,
  ImageProcessRequest,
  ImageRotateAngle
} from '../../../../contracts/tool-runtime/domains/image.js'
import { createToolRuntimeError, isPlainObject } from '../../core/errors.js'
import { assertValidToolPathSlotStructure, DEFAULT_MAX_FILES_PER_TASK } from '../../core/path-slot-guard.js'
import { assertFiniteRange, rejectUnknownFields } from '../../core/policy-utils.js'

/**
 * 图像能力域第一层平台无关参数白名单（Fail-Closed）
 */

const INSPECT_ALLOWED_KEYS = new Set(['inputs'])
const PROCESS_ALLOWED_KEYS = new Set([
  'taskId',
  'input',
  'output',
  'overwrite',
  'format',
  'quality',
  'width',
  'height',
  'keepAspectRatio',
  'crop',
  'rotate',
  'flip',
  'stripExif',
  'borderRadiusPx',
  'paddingPx',
  'backgroundColor',
  'watermarkText',
  'watermarkOpacity',
  'toBase64'
])
const CROP_ALLOWED_KEYS = new Set(['x', 'y', 'width', 'height'])
const OUTPUT_FORMATS: ReadonlySet<ImageOutputFormat> = new Set([
  'png',
  'jpeg',
  'webp',
  'avif',
  'ico',
  'bmp'
])
const ROTATE_ANGLES: ReadonlySet<ImageRotateAngle> = new Set([90, 180, 270])
const FLIP_DIRECTIONS: ReadonlySet<ImageFlipDirection> = new Set(['horizontal', 'vertical', 'both'])
const TASK_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/
const SAFE_COLOR_REGEX = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/

/** 校验 image.inspect 请求参数 */
export function validateImageInspectRequest(raw: unknown): ImageInspectRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'image.inspect request must be an object'
    )
  }
  rejectUnknownFields(raw, INSPECT_ALLOWED_KEYS, 'image.inspect')
  if (!Array.isArray(raw.inputs) || raw.inputs.length === 0) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'image.inspect requires a non-empty inputs array',
      { fields: ['inputs'] }
    )
  }
  if (raw.inputs.length > DEFAULT_MAX_FILES_PER_TASK) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `image.inspect supports at most ${DEFAULT_MAX_FILES_PER_TASK} inputs`,
      { fields: ['inputs'] }
    )
  }
  for (let i = 0; i < raw.inputs.length; i += 1) {
    assertValidToolPathSlotStructure(raw.inputs[i], `inputs[${i}]`)
  }
  return { inputs: raw.inputs }
}

function validateImageCropOption(raw: unknown): ImageCropOption {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'crop must be an object',
      { fields: ['crop'] }
    )
  }
  rejectUnknownFields(raw, CROP_ALLOWED_KEYS, 'crop')
  // 注意：crop.x 与 crop.y 允许为 0，必须使用 !== undefined 判空
  if (raw.x === undefined || raw.y === undefined || raw.width === undefined || raw.height === undefined) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'crop requires integer x, y, width, and height',
      { fields: ['crop'] }
    )
  }
  return {
    x: assertFiniteRange(raw.x, 'crop.x', 0, 32_768, true),
    y: assertFiniteRange(raw.y, 'crop.y', 0, 32_768, true),
    width: assertFiniteRange(raw.width, 'crop.width', 1, 32_768, true),
    height: assertFiniteRange(raw.height, 'crop.height', 1, 32_768, true)
  }
}

/** 校验 image.process 请求参数 */
export function validateImageProcessRequest(raw: unknown): ImageProcessRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'image.process request must be an object'
    )
  }
  rejectUnknownFields(raw, PROCESS_ALLOWED_KEYS, 'image.process')

  if (raw.taskId !== undefined && (typeof raw.taskId !== 'string' || !TASK_ID_REGEX.test(raw.taskId))) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'Invalid image.process taskId',
      { fields: ['taskId'] }
    )
  }
  assertValidToolPathSlotStructure(raw.input, 'input')
  assertValidToolPathSlotStructure(raw.output, 'output')

  if (raw.overwrite !== undefined && typeof raw.overwrite !== 'boolean') {
    throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.policyViolation, 'overwrite must be a boolean', {
      fields: ['overwrite']
    })
  }

  let format: ImageOutputFormat | undefined
  if (raw.format !== undefined) {
    if (typeof raw.format !== 'string' || !OUTPUT_FORMATS.has(raw.format as ImageOutputFormat)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported image output format: ${String(raw.format)}`,
        { fields: ['format'] }
      )
    }
    format = raw.format as ImageOutputFormat
  }

  const quality =
    raw.quality !== undefined ? assertFiniteRange(raw.quality, 'quality', 1, 100, true) : undefined
  const width =
    raw.width !== undefined ? assertFiniteRange(raw.width, 'width', 1, 32_768, true) : undefined
  const height =
    raw.height !== undefined ? assertFiniteRange(raw.height, 'height', 1, 32_768, true) : undefined

  if (raw.keepAspectRatio !== undefined && typeof raw.keepAspectRatio !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'keepAspectRatio must be a boolean',
      { fields: ['keepAspectRatio'] }
    )
  }
  const crop = raw.crop !== undefined ? validateImageCropOption(raw.crop) : undefined

  let rotate: ImageRotateAngle | undefined
  if (raw.rotate !== undefined) {
    if (typeof raw.rotate !== 'number' || !ROTATE_ANGLES.has(raw.rotate as ImageRotateAngle)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported rotate angle: ${String(raw.rotate)} (allowed: 90, 180, 270)`,
        { fields: ['rotate'] }
      )
    }
    rotate = raw.rotate as ImageRotateAngle
  }

  let flip: ImageFlipDirection | undefined
  if (raw.flip !== undefined) {
    if (typeof raw.flip !== 'string' || !FLIP_DIRECTIONS.has(raw.flip as ImageFlipDirection)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported flip direction: ${String(raw.flip)}`,
        { fields: ['flip'] }
      )
    }
    flip = raw.flip as ImageFlipDirection
  }

  if (raw.stripExif !== undefined && typeof raw.stripExif !== 'boolean') {
    throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.policyViolation, 'stripExif must be a boolean', {
      fields: ['stripExif']
    })
  }
  // borderRadiusPx / paddingPx / watermarkOpacity 均允许 0，必须严格使用 !== undefined 判空
  const borderRadiusPx =
    raw.borderRadiusPx !== undefined
      ? assertFiniteRange(raw.borderRadiusPx, 'borderRadiusPx', 0, 4096, true)
      : undefined
  const paddingPx =
    raw.paddingPx !== undefined ? assertFiniteRange(raw.paddingPx, 'paddingPx', 0, 4096, true) : undefined

  let backgroundColor: string | undefined
  if (raw.backgroundColor !== undefined) {
    if (typeof raw.backgroundColor !== 'string' || !SAFE_COLOR_REGEX.test(raw.backgroundColor.trim())) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'backgroundColor must be a #RRGGBB or #RRGGBBAA color string',
        { fields: ['backgroundColor'] }
      )
    }
    backgroundColor = raw.backgroundColor.trim()
  }

  let watermarkText: string | undefined
  if (raw.watermarkText !== undefined) {
    if (
      typeof raw.watermarkText !== 'string' ||
      raw.watermarkText.trim().length === 0 ||
      raw.watermarkText.length > 256 ||
      raw.watermarkText.includes('\0')
    ) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'watermarkText must be a non-empty string up to 256 characters',
        { fields: ['watermarkText'] }
      )
    }
    watermarkText = raw.watermarkText
  }

  const watermarkOpacity =
    raw.watermarkOpacity !== undefined
      ? assertFiniteRange(raw.watermarkOpacity, 'watermarkOpacity', 0, 1)
      : undefined

  if (raw.toBase64 !== undefined && typeof raw.toBase64 !== 'boolean') {
    throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.policyViolation, 'toBase64 must be a boolean', {
      fields: ['toBase64']
    })
  }

  return {
    ...(raw.taskId !== undefined ? { taskId: raw.taskId } : {}),
    input: raw.input,
    output: raw.output,
    ...(raw.overwrite !== undefined ? { overwrite: raw.overwrite } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(quality !== undefined ? { quality } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(raw.keepAspectRatio !== undefined ? { keepAspectRatio: raw.keepAspectRatio } : {}),
    ...(crop !== undefined ? { crop } : {}),
    ...(rotate !== undefined ? { rotate } : {}),
    ...(flip !== undefined ? { flip } : {}),
    ...(raw.stripExif !== undefined ? { stripExif: raw.stripExif } : {}),
    ...(borderRadiusPx !== undefined ? { borderRadiusPx } : {}),
    ...(paddingPx !== undefined ? { paddingPx } : {}),
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    ...(watermarkText !== undefined ? { watermarkText } : {}),
    ...(watermarkOpacity !== undefined ? { watermarkOpacity } : {}),
    ...(raw.toBase64 !== undefined ? { toBase64: raw.toBase64 } : {})
  }
}
