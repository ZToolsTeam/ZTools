import { TOOL_RUNTIME_ERROR_CODES } from '../../../../contracts/tool-runtime/common.js'
import type {
  ArchiveCreateFormat,
  ArchiveCreateRequest,
  ArchiveExtractRequest,
  ArchiveListRequest,
  ArchiveManifestJsonOption
} from '../../../../contracts/tool-runtime/domains/archive.js'
import { createToolRuntimeError, isPlainObject } from '../../core/errors.js'
import { assertValidToolPathSlotStructure, DEFAULT_MAX_FILES_PER_TASK } from '../../core/path-slot-guard.js'
import { rejectUnknownFields, validateOptionalPassword, validateOptionalTaskId } from '../../core/policy-utils.js'

/**
 * 归档能力域第一层平台无关参数白名单（Fail-Closed）
 */

const LIST_ALLOWED_KEYS = new Set(['archive', 'password'])
const EXTRACT_ALLOWED_KEYS = new Set(['taskId', 'archive', 'outputDir', 'password', 'overwrite', 'entries'])
const CREATE_ALLOWED_KEYS = new Set([
  'taskId',
  'inputs',
  'output',
  'format',
  'compressionLevel',
  'password',
  'overwrite',
  'excludeSensitive',
  'manifestJson'
])
const MANIFEST_JSON_ALLOWED_KEYS = new Set(['fileName', 'content'])
const CREATE_FORMATS: ReadonlySet<ArchiveCreateFormat> = new Set(['zip', '7z', 'tar'])
const MAX_EXTRACT_FILTER_ENTRIES = 4_096
const MAX_MANIFEST_CONTENT_BYTES = 4 * 1024 * 1024

/** 校验 archive.list 请求参数 */
export function validateArchiveListRequest(raw: unknown): ArchiveListRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'archive.list request must be an object'
    )
  }
  rejectUnknownFields(raw, LIST_ALLOWED_KEYS, 'archive.list')
  assertValidToolPathSlotStructure(raw.archive, 'archive')
  const password = validateOptionalPassword(raw.password)
  return {
    archive: raw.archive,
    ...(password !== undefined ? { password } : {})
  }
}

/** 校验 archive.extract 请求参数 */
export function validateArchiveExtractRequest(raw: unknown): ArchiveExtractRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'archive.extract request must be an object'
    )
  }
  rejectUnknownFields(raw, EXTRACT_ALLOWED_KEYS, 'archive.extract')
  const taskId = validateOptionalTaskId(raw.taskId, 'archive.extract')
  assertValidToolPathSlotStructure(raw.archive, 'archive')
  assertValidToolPathSlotStructure(raw.outputDir, 'outputDir')
  const password = validateOptionalPassword(raw.password)

  if (raw.overwrite !== undefined && typeof raw.overwrite !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'overwrite must be a boolean',
      { fields: ['overwrite'] }
    )
  }

  let entries: string[] | undefined
  if (raw.entries !== undefined) {
    if (!Array.isArray(raw.entries) || raw.entries.length > MAX_EXTRACT_FILTER_ENTRIES) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `entries must be an array with at most ${MAX_EXTRACT_FILTER_ENTRIES} items`,
        { fields: ['entries'] }
      )
    }
    entries = []
    for (let i = 0; i < raw.entries.length; i += 1) {
      const item = raw.entries[i]
      if (typeof item !== 'string' || item.length === 0 || item.includes('\0') || item.includes('..')) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.policyViolation,
          `entries[${i}] must be a safe non-empty relative path`,
          { fields: [`entries[${i}]`] }
        )
      }
      entries.push(item)
    }
  }

  return {
    ...(taskId !== undefined ? { taskId } : {}),
    archive: raw.archive,
    outputDir: raw.outputDir,
    ...(password !== undefined ? { password } : {}),
    ...(raw.overwrite !== undefined ? { overwrite: raw.overwrite } : {}),
    ...(entries !== undefined ? { entries } : {})
  }
}

function validateManifestJson(raw: unknown): ArchiveManifestJsonOption {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'manifestJson must be an object',
      { fields: ['manifestJson'] }
    )
  }
  rejectUnknownFields(raw, MANIFEST_JSON_ALLOWED_KEYS, 'manifestJson')
  if (
    typeof raw.fileName !== 'string' ||
    raw.fileName.length === 0 ||
    raw.fileName.length > 256 ||
    raw.fileName.includes('\0') ||
    raw.fileName.includes('..') ||
    raw.fileName.startsWith('/') ||
    raw.fileName.startsWith('\\')
  ) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'manifestJson.fileName must be a safe relative file name',
      { fields: ['manifestJson.fileName'] }
    )
  }
  if (typeof raw.content !== 'string' || Buffer.byteLength(raw.content, 'utf8') > MAX_MANIFEST_CONTENT_BYTES) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'manifestJson.content must be a string within 4 MiB',
      { fields: ['manifestJson.content'] }
    )
  }
  return {
    fileName: raw.fileName,
    content: raw.content
  }
}

/** 校验 archive.create 请求参数 */
export function validateArchiveCreateRequest(raw: unknown): ArchiveCreateRequest {
  if (!isPlainObject(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'archive.create request must be an object'
    )
  }
  rejectUnknownFields(raw, CREATE_ALLOWED_KEYS, 'archive.create')
  const taskId = validateOptionalTaskId(raw.taskId, 'archive.create')

  if (!Array.isArray(raw.inputs) || raw.inputs.length === 0) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'archive.create requires a non-empty inputs array',
      { fields: ['inputs'] }
    )
  }
  if (raw.inputs.length > DEFAULT_MAX_FILES_PER_TASK) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `archive.create supports at most ${DEFAULT_MAX_FILES_PER_TASK} inputs`,
      { fields: ['inputs'] }
    )
  }
  for (let i = 0; i < raw.inputs.length; i += 1) {
    assertValidToolPathSlotStructure(raw.inputs[i], `inputs[${i}]`)
  }
  assertValidToolPathSlotStructure(raw.output, 'output')

  let format: ArchiveCreateFormat | undefined
  if (raw.format !== undefined) {
    if (typeof raw.format !== 'string' || !CREATE_FORMATS.has(raw.format as ArchiveCreateFormat)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Unsupported archive format: ${String(raw.format)} (allowed: zip, 7z, tar)`,
        { fields: ['format'] }
      )
    }
    format = raw.format as ArchiveCreateFormat
  }

  // compressionLevel 允许 0（仅存储），严禁用 !val 判空
  let compressionLevel: number | undefined
  if (raw.compressionLevel !== undefined) {
    if (
      typeof raw.compressionLevel !== 'number' ||
      !Number.isInteger(raw.compressionLevel) ||
      raw.compressionLevel < 0 ||
      raw.compressionLevel > 9
    ) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'compressionLevel must be an integer within [0, 9]',
        { fields: ['compressionLevel'] }
      )
    }
    compressionLevel = raw.compressionLevel
  }

  const password = validateOptionalPassword(raw.password)
  if (raw.overwrite !== undefined && typeof raw.overwrite !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'overwrite must be a boolean',
      { fields: ['overwrite'] }
    )
  }
  if (raw.excludeSensitive !== undefined && typeof raw.excludeSensitive !== 'boolean') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'excludeSensitive must be a boolean',
      { fields: ['excludeSensitive'] }
    )
  }
  const manifestJson = raw.manifestJson !== undefined ? validateManifestJson(raw.manifestJson) : undefined

  return {
    ...(taskId !== undefined ? { taskId } : {}),
    inputs: raw.inputs,
    output: raw.output,
    ...(format !== undefined ? { format } : {}),
    ...(compressionLevel !== undefined ? { compressionLevel } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(raw.overwrite !== undefined ? { overwrite: raw.overwrite } : {}),
    excludeSensitive: raw.excludeSensitive === true,
    ...(manifestJson !== undefined ? { manifestJson } : {})
  }
}
