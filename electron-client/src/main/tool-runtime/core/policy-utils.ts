import { TOOL_RUNTIME_ERROR_CODES } from '../../../contracts/tool-runtime/common.js'
import { createToolRuntimeError } from './errors.js'

/**
 * Tool Runtime 第一层平台无关策略公共校验辅助（Fail-Closed）：
 * 统一收口未知字段拒绝、有限数值区间校验、可选 taskId 与密码字段基础校验，
 * 供 image / media / archive / document / download 等能力域 policy.ts 共享复用。
 */

const SHARED_TASK_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/
const DEFAULT_MAX_PASSWORD_LENGTH = 512

/** 严格拒绝不在白名单集合内的多余字段 */
export function rejectUnknownFields(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string
): void {
  const unknown = Object.keys(record).filter((key) => !allowed.has(key))
  if (unknown.length > 0) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `${label} contains unsupported fields: ${unknown.join(', ')}`,
      { fields: unknown }
    )
  }
}

/** 校验有限数值处于闭区间 [min, max] 内（可选要求整数） */
export function assertFiniteRange(
  value: unknown,
  field: string,
  min: number,
  max: number,
  requireInteger = false
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `${field} must be a finite number`,
      { fields: [field] }
    )
  }
  if (requireInteger && !Number.isInteger(value)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `${field} must be an integer`,
      { fields: [field] }
    )
  }
  if (value < min || value > max) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `${field} must be within [${min}, ${max}]`,
      { fields: [field] }
    )
  }
  return value
}

/** 校验可选 taskId 字符串符合安全标识符格式 */
export function validateOptionalTaskId(raw: unknown, label: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !SHARED_TASK_ID_REGEX.test(raw)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      `Invalid ${label} taskId`,
      { fields: ['taskId'] }
    )
  }
  return raw
}

/** 校验可选密码字符串不包含空字节且不超过最大长度 */
export function validateOptionalPassword(
  raw: unknown,
  field = 'password',
  maxLength = DEFAULT_MAX_PASSWORD_LENGTH
): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.length > maxLength || raw.includes('\0')) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `${field} must be a valid string without null bytes`,
      { fields: [field] }
    )
  }
  return raw
}
