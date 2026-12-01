import { TOOL_RUNTIME_ERROR_CODES } from '../../../../contracts/tool-runtime/common.js'
import type {
  DocumentPdfInspectRequest,
  DocumentPdfRenderFormat,
  DocumentPdfRenderRequest,
  DocumentPdfRotateDegrees,
  DocumentPdfTransformOperation,
  DocumentPdfTransformRequest
} from '../../../../contracts/tool-runtime/domains/document.js'
import { createToolRuntimeError, isPlainObject } from '../../core/errors.js'
import { assertValidToolPathSlotStructure, DEFAULT_MAX_FILES_PER_TASK } from '../../core/path-slot-guard.js'
import { rejectUnknownFields, validateOptionalPassword, validateOptionalTaskId } from '../../core/policy-utils.js'

/**
 * 文档能力域第一层平台无关参数白名单（Fail-Closed）
 */

const INSPECT_ALLOWED_KEYS = new Set(['input', 'password', 'extractText', 'maxTextPages'])
const TRANSFORM_ALLOWED_KEYS = new Set([
  'taskId',
  'operation',
  'inputs',
  'output',
  'overwrite',
  'pageRanges',
  'pageOrder',
  'rotateDegrees',
  'userPassword',
  'ownerPassword',
  'password',
  'watermarkText',
  'watermarkOpacity'
])
const RENDER_ALLOWED_KEYS = new Set(['taskId', 'input', 'outputDir', 'pages', 'dpi', 'format', 'password'])

const TRANSFORM_OPERATIONS: ReadonlySet<DocumentPdfTransformOperation> = new Set([
  'merge',
  'split',
  'reorder',
  'rotate',
  'compress',
  'encrypt',
  'decrypt',
  'watermark',
  'images-to-pdf'
])
const ROTATE_DEGREES: ReadonlySet<DocumentPdfRotateDegrees> = new Set([90, 180, 270])
const RENDER_FORMATS: ReadonlySet<DocumentPdfRenderFormat> = new Set(['png', 'jpeg'])
const PAGE_RANGE_REGEX = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/

/** 校验 document.pdf.inspect 请求参数 */
export function validateDocumentPdfInspectRequest(raw: unknown): DocumentPdfInspectRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'document.pdf.inspect request must be an object'
    )
  }
  rejectUnknownFields(raw, INSPECT_ALLOWED_KEYS, 'document.pdf.inspect')
  assertValidToolPathSlotStructure(raw.input, 'input')
  const password = validateOptionalPassword(raw.password, 'password')

  if (raw.extractText !== undefined && typeof raw.extractText !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'extractText must be a boolean',
      { fields: ['extractText'] }
    )
  }
  let maxTextPages: number | undefined
  if (raw.maxTextPages !== undefined) {
    if (
      typeof raw.maxTextPages !== 'number' ||
      !Number.isInteger(raw.maxTextPages) ||
      raw.maxTextPages < 1 ||
      raw.maxTextPages > 2000
    ) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'maxTextPages must be an integer within [1, 2000]',
        { fields: ['maxTextPages'] }
      )
    }
    maxTextPages = raw.maxTextPages
  }

  return {
    input: raw.input,
    ...(password !== undefined ? { password } : {}),
    ...(raw.extractText !== undefined ? { extractText: raw.extractText } : {}),
    ...(maxTextPages !== undefined ? { maxTextPages } : {})
  }
}

/** 校验 document.pdf.transform 请求参数 */
export function validateDocumentPdfTransformRequest(raw: unknown): DocumentPdfTransformRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'document.pdf.transform request must be an object'
    )
  }
  rejectUnknownFields(raw, TRANSFORM_ALLOWED_KEYS, 'document.pdf.transform')
  const taskId = validateOptionalTaskId(raw.taskId, 'document.pdf.transform')

  if (
    typeof raw.operation !== 'string' ||
    !TRANSFORM_OPERATIONS.has(raw.operation as DocumentPdfTransformOperation)
  ) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `Unsupported PDF transform operation: ${String(raw.operation)}`,
      { fields: ['operation'] }
    )
  }
  const operation = raw.operation as DocumentPdfTransformOperation

  if (!Array.isArray(raw.inputs) || raw.inputs.length === 0) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'document.pdf.transform requires a non-empty inputs array',
      { fields: ['inputs'] }
    )
  }
  if (raw.inputs.length > DEFAULT_MAX_FILES_PER_TASK) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `document.pdf.transform supports at most ${DEFAULT_MAX_FILES_PER_TASK} inputs`,
      { fields: ['inputs'] }
    )
  }
  for (let i = 0; i < raw.inputs.length; i += 1) {
    assertValidToolPathSlotStructure(raw.inputs[i], `inputs[${i}]`)
  }
  assertValidToolPathSlotStructure(raw.output, 'output')

  if (raw.overwrite !== undefined && typeof raw.overwrite !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'overwrite must be a boolean',
      { fields: ['overwrite'] }
    )
  }

  let pageRanges: string[] | undefined
  if (raw.pageRanges !== undefined) {
    if (!Array.isArray(raw.pageRanges) || raw.pageRanges.length === 0 || raw.pageRanges.length > 512) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'pageRanges must be a non-empty array of valid page range expressions',
        { fields: ['pageRanges'] }
      )
    }
    pageRanges = []
    for (let i = 0; i < raw.pageRanges.length; i += 1) {
      const expr = raw.pageRanges[i]
      if (typeof expr !== 'string' || !PAGE_RANGE_REGEX.test(expr.trim())) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `pageRanges[${i}] has invalid range syntax: "${String(expr)}"`,
          { fields: [`pageRanges[${i}]`] }
        )
      }
      pageRanges.push(expr.trim())
    }
  }

  let pageOrder: number[] | undefined
  if (raw.pageOrder !== undefined) {
    if (!Array.isArray(raw.pageOrder) || raw.pageOrder.length === 0 || raw.pageOrder.length > 5000) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'pageOrder must be a non-empty array of positive page integers',
        { fields: ['pageOrder'] }
      )
    }
    pageOrder = []
    for (let i = 0; i < raw.pageOrder.length; i += 1) {
      const p = raw.pageOrder[i]
      if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 100_000) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `pageOrder[${i}] must be a positive integer`,
          { fields: [`pageOrder[${i}]`] }
        )
      }
      pageOrder.push(p)
    }
  }

  let rotateDegrees: DocumentPdfRotateDegrees | undefined
  if (raw.rotateDegrees !== undefined) {
    if (
      typeof raw.rotateDegrees !== 'number' ||
      !ROTATE_DEGREES.has(raw.rotateDegrees as DocumentPdfRotateDegrees)
    ) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'rotateDegrees must be 90, 180, or 270',
        { fields: ['rotateDegrees'] }
      )
    }
    rotateDegrees = raw.rotateDegrees as DocumentPdfRotateDegrees
  }

  const userPassword = validateOptionalPassword(raw.userPassword, 'userPassword')
  const ownerPassword = validateOptionalPassword(raw.ownerPassword, 'ownerPassword')
  const password = validateOptionalPassword(raw.password, 'password')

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

  // watermarkOpacity 允许 0，严禁用 !val 判空
  let watermarkOpacity: number | undefined
  if (raw.watermarkOpacity !== undefined) {
    if (
      typeof raw.watermarkOpacity !== 'number' ||
      !Number.isFinite(raw.watermarkOpacity) ||
      raw.watermarkOpacity < 0 ||
      raw.watermarkOpacity > 1
    ) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'watermarkOpacity must be a finite number within [0, 1]',
        { fields: ['watermarkOpacity'] }
      )
    }
    watermarkOpacity = raw.watermarkOpacity
  }

  return {
    ...(taskId !== undefined ? { taskId } : {}),
    operation,
    inputs: raw.inputs,
    output: raw.output,
    ...(raw.overwrite !== undefined ? { overwrite: raw.overwrite } : {}),
    ...(pageRanges !== undefined ? { pageRanges } : {}),
    ...(pageOrder !== undefined ? { pageOrder } : {}),
    ...(rotateDegrees !== undefined ? { rotateDegrees } : {}),
    ...(userPassword !== undefined ? { userPassword } : {}),
    ...(ownerPassword !== undefined ? { ownerPassword } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(watermarkText !== undefined ? { watermarkText } : {}),
    ...(watermarkOpacity !== undefined ? { watermarkOpacity } : {})
  }
}

/** 校验 document.pdf.render 请求参数 */
export function validateDocumentPdfRenderRequest(raw: unknown): DocumentPdfRenderRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'document.pdf.render request must be an object'
    )
  }
  rejectUnknownFields(raw, RENDER_ALLOWED_KEYS, 'document.pdf.render')
  const taskId = validateOptionalTaskId(raw.taskId, 'document.pdf.render')
  assertValidToolPathSlotStructure(raw.input, 'input')
  assertValidToolPathSlotStructure(raw.outputDir, 'outputDir')
  const password = validateOptionalPassword(raw.password, 'password')

  let pages: number[] | undefined
  if (raw.pages !== undefined) {
    if (!Array.isArray(raw.pages) || raw.pages.length === 0 || raw.pages.length > 500) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'pages must be a non-empty array of positive page integers (max 500)',
        { fields: ['pages'] }
      )
    }
    pages = []
    for (let i = 0; i < raw.pages.length; i += 1) {
      const p = raw.pages[i]
      if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 100_000) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `pages[${i}] must be a positive integer`,
          { fields: [`pages[${i}]`] }
        )
      }
      pages.push(p)
    }
  }

  let dpi: number | undefined
  if (raw.dpi !== undefined) {
    if (typeof raw.dpi !== 'number' || !Number.isFinite(raw.dpi) || raw.dpi < 36 || raw.dpi > 600) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'dpi must be a finite number within [36, 600]',
        { fields: ['dpi'] }
      )
    }
    dpi = raw.dpi
  }

  let format: DocumentPdfRenderFormat | undefined
  if (raw.format !== undefined) {
    if (typeof raw.format !== 'string' || !RENDER_FORMATS.has(raw.format as DocumentPdfRenderFormat)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported PDF render format: ${String(raw.format)} (allowed: png, jpeg)`,
        { fields: ['format'] }
      )
    }
    format = raw.format as DocumentPdfRenderFormat
  }

  return {
    ...(taskId !== undefined ? { taskId } : {}),
    input: raw.input,
    outputDir: raw.outputDir,
    ...(pages !== undefined ? { pages } : {}),
    ...(dpi !== undefined ? { dpi } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(password !== undefined ? { password } : {})
  }
}
