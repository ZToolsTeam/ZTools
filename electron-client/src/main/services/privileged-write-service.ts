import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Buffer } from 'node:buffer'
import { TextDecoder } from 'node:util'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'

const SERVICE_COMMAND_MAGIC = 0x31434d53
const SERVICE_COMMAND_VERSION = 1
const SERVICE_COMMAND_HEADER_BYTES = 24
const MAX_BUILTIN_PAYLOAD_BYTES = 256 * 1024

export const PRIVILEGED_COMMAND_TYPES = {
  registryWrite: 0x200,
  registryDelete: 0x201,
  fileWrite: 0x300,
  systemAction: 0x501
} as const

export const PRIVILEGED_WRITE_ERROR_CODES = {
  unavailable: 'PRIVILEGED_WRITE_UNAVAILABLE',
  adminRequired: 'ADMIN_PRIVILEGE_REQUIRED',
  targetNotAllowed: 'TARGET_NOT_ALLOWED',
  hostsVerifyMismatch: 'HOSTS_VERIFY_MISMATCH',
  verifyFailed: 'VERIFY_FAILED',
  invalidRequest: 'INVALID_REQUEST'
} as const

export type PrivilegedWriteTargetId =
  | 'hosts-file'
  | 'context-menu-blocked'
  | 'context-menu-legacy-disable'
  | 'startup-approved'
  | 'network-dns'

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const CLSID_BRACED_RE = /^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$/
const IPV4_SEGMENT_RE = /^(?:0|[1-9]\d{0,2})$/
const SHELL_META_RE = /[&|;><^%!"'`$\r\n\0]/

const ALLOWED_BLOCKED_KEYS = new Set([
  'software\\microsoft\\windows\\currentversion\\shell extensions\\blocked',
  'software\\wow6432node\\microsoft\\windows\\currentversion\\shell extensions\\blocked'
])

const ALLOWED_STARTUP_APPROVED_KEYS = new Set([
  'software\\microsoft\\windows\\currentversion\\explorer\\startupapproved\\run',
  'software\\microsoft\\windows\\currentversion\\explorer\\startupapproved\\run32',
  'software\\microsoft\\windows\\currentversion\\explorer\\startupapproved\\startupfolder',
  'software\\wow6432node\\microsoft\\windows\\currentversion\\explorer\\startupapproved\\run',
  'software\\wow6432node\\microsoft\\windows\\currentversion\\explorer\\startupapproved\\run32',
  'software\\wow6432node\\microsoft\\windows\\currentversion\\explorer\\startupapproved\\startupfolder'
])

const ALLOWED_STARTUP_RUN_KEYS = new Set([
  'software\\microsoft\\windows\\currentversion\\run',
  'software\\microsoft\\windows\\currentversion\\rundisabled',
  'software\\wow6432node\\microsoft\\windows\\currentversion\\run',
  'software\\wow6432node\\microsoft\\windows\\currentversion\\rundisabled'
])

/** 兼容 ZToolsService ServiceClient 的最小通信接口 */
export interface PrivilegedServiceTransport {
  readonly diagnostics: { readonly state: string }
  request(payload: Uint8Array, timeoutMs?: number): Promise<Buffer>
}

export interface PrivilegedWriteServiceOptions {
  serviceClient?: PrivilegedServiceTransport | null
  auditLogPath?: string
  defaultTimeoutMs?: number
}

export interface PrivilegedAuditEntry {
  timestamp: string
  pluginId: string
  targetId: string
  operation: string
  success: boolean
  errorCode: string | null
  detail: string
}

export interface WriteHostsParams {
  pluginId?: string
  content: string
  expectedPath?: string
  timeoutMs?: number
}

export interface WriteHostsResult {
  backupPath: string
  bytesWritten: number
}

export interface PrivilegedRegistryWriteParams {
  pluginId: string
  targetId: 'context-menu-blocked' | 'context-menu-legacy-disable' | 'startup-approved'
  hive?: 'HKLM' | 'HKCR'
  subKey?: string
  valueName?: string
  valueData?: string
  valueType?: 'REG_SZ' | 'REG_EXPAND_SZ' | 'REG_BINARY'
  binaryData?: Uint8Array
  view?: '64' | '32'
  operation?: 'set-approved' | 'run-value' | 'migrate-run' | 'service-start-type'
  serviceName?: string
  startType?: 'auto' | 'demand' | 'disabled'
  delayedAutoStart?: boolean
  timeoutMs?: number
}

export interface PrivilegedRegistryDeleteParams {
  pluginId: string
  targetId: 'context-menu-blocked' | 'context-menu-legacy-disable' | 'startup-approved'
  hive?: 'HKLM' | 'HKCR'
  subKey: string
  valueName: string
  view?: '64' | '32'
  operation?: 'delete-run'
  timeoutMs?: number
}

export interface PrivilegedNetworkDnsParams {
  pluginId?: string
  interfaceName: string
  mode: 'dhcp' | 'static'
  servers?: string[]
  timeoutMs?: number
}

export function isValidIpv4Address(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => IPV4_SEGMENT_RE.test(part) && Number(part) <= 255)
}

export function isSafeInterfaceName(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && !SHELL_META_RE.test(value)
}

export function isValidClsidBraced(value: string): boolean {
  return CLSID_BRACED_RE.test(value)
}

/** 按 ZToolsService v1 二进制命令格式编码内置提权命令 */
export function encodePrivilegedBuiltinCommand(
  type: number,
  pluginId: string,
  targetId: string,
  payloadJson: string
): Buffer {
  if (!SAFE_IDENTIFIER.test(pluginId) || !SAFE_IDENTIFIER.test(targetId)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid privileged command pluginId or targetId', {
      hostCode: PRIVILEGED_WRITE_ERROR_CODES.invalidRequest
    })
  }
  const pluginBuf = Buffer.from(pluginId, 'ascii')
  const targetBuf = Buffer.from(targetId, 'ascii')
  const payloadBuf = Buffer.from(payloadJson, 'utf8')
  if (payloadBuf.length === 0 || payloadBuf.length > MAX_BUILTIN_PAYLOAD_BYTES) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Privileged command payload size out of bounds', {
      hostCode: PRIVILEGED_WRITE_ERROR_CODES.invalidRequest
    })
  }
  const frame = Buffer.alloc(
    SERVICE_COMMAND_HEADER_BYTES + pluginBuf.length + targetBuf.length + payloadBuf.length
  )
  frame.writeUInt32LE(SERVICE_COMMAND_MAGIC, 0)
  frame.writeUInt16LE(SERVICE_COMMAND_VERSION, 4)
  frame.writeUInt16LE(type, 6)
  frame.writeUInt32LE(0, 8)
  frame.writeUInt16LE(pluginBuf.length, 12)
  frame.writeUInt16LE(targetBuf.length, 14)
  frame.writeUInt16LE(0, 16)
  frame.writeUInt16LE(0, 18)
  frame.writeUInt32LE(payloadBuf.length, 20)
  let offset = SERVICE_COMMAND_HEADER_BYTES
  pluginBuf.copy(frame, offset)
  offset += pluginBuf.length
  targetBuf.copy(frame, offset)
  offset += targetBuf.length
  payloadBuf.copy(frame, offset)
  return frame
}

function parseServiceJsonReply(payload: Uint8Array): Record<string, unknown> {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(payload)
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('non-object JSON reply')
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new ZToolsError(
      errorCodes.serviceProtocol,
      `Invalid ZToolsService privileged write reply: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

function defaultAuditLogPath(): string {
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir()
  return path.join(base, 'ZTools', 'logs', 'privileged-write-audit.jsonl')
}

function validateLegacyDisableSubKey(hive: string, subKey: string): void {
  if (!subKey || subKey.length > 512 || subKey.includes('..') || subKey.includes('/') || subKey.includes('\\\\')) {
    throw new ZToolsError(errorCodes.permissionDenied, 'TARGET_NOT_ALLOWED: Invalid legacy disable registry path', {
      hostCode: PRIVILEGED_WRITE_ERROR_CODES.targetNotAllowed
    })
  }
  const lower = subKey.toLowerCase()
  if (hive === 'HKLM' && !lower.startsWith('software\\classes\\') && !lower.startsWith('software\\wow6432node\\classes\\')) {
    throw new ZToolsError(errorCodes.permissionDenied, 'TARGET_NOT_ALLOWED: HKLM legacy disable path must stay under Software\\Classes', {
      hostCode: PRIVILEGED_WRITE_ERROR_CODES.targetNotAllowed
    })
  }
  const fullLower = hive === 'HKCR' ? `software\\classes\\${lower}` : lower
  const shellIdx = fullLower.lastIndexOf('\\shell\\')
  if (shellIdx < 0) {
    throw new ZToolsError(errorCodes.permissionDenied, 'TARGET_NOT_ALLOWED: LegacyDisable target must be a direct shell verb key', {
      hostCode: PRIVILEGED_WRITE_ERROR_CODES.targetNotAllowed
    })
  }
  const verb = fullLower.slice(shellIdx + 7)
  if (!verb || verb.includes('\\')) {
    throw new ZToolsError(errorCodes.permissionDenied, 'TARGET_NOT_ALLOWED: LegacyDisable verb segment is invalid', {
      hostCode: PRIVILEGED_WRITE_ERROR_CODES.targetNotAllowed
    })
  }
}

/**
 * 统一受控提权写客户端封装：
 * - 严格前置白名单校验，对接 ZToolsService 命名管道命令；
 * - 服务未就绪或非管理员时 Fail-Fast 抛出明确错误码，严禁静默降级；
 * - 每次操作均追加本地 JSONL 审计日志。
 */
export class PrivilegedWriteService {
  readonly #serviceClient: PrivilegedServiceTransport | null
  readonly #auditLogPath: string
  readonly #defaultTimeoutMs: number

  constructor(options: PrivilegedWriteServiceOptions = {}) {
    this.#serviceClient = options.serviceClient ?? null
    this.#auditLogPath = options.auditLogPath ?? defaultAuditLogPath()
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 20_000
  }

  get auditLogPath(): string {
    return this.#auditLogPath
  }

  isServiceReady(): boolean {
    return this.#serviceClient !== null && this.#serviceClient.diagnostics.state === 'ready'
  }

  async writeHosts(params: WriteHostsParams): Promise<WriteHostsResult> {
    const pluginId = params.pluginId ?? 'hosts-switcher'
    if (typeof params.content !== 'string' || params.content.includes('\0')) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid hosts content', {
        hostCode: PRIVILEGED_WRITE_ERROR_CODES.invalidRequest
      })
    }
    const contentBase64 = Buffer.from(params.content, 'utf8').toString('base64')
    const payloadObj: Record<string, unknown> = { contentBase64 }
    if (params.expectedPath) payloadObj.expectedPath = params.expectedPath

    const reply = await this.#sendAndAudit(
      PRIVILEGED_COMMAND_TYPES.fileWrite,
      pluginId,
      'hosts-file',
      'writeHosts',
      payloadObj,
      params.timeoutMs
    )
    const backupPath = typeof reply.backupPath === 'string' ? reply.backupPath : ''
    const bytesWritten = typeof reply.bytesWritten === 'number' ? reply.bytesWritten : Buffer.byteLength(params.content, 'utf8')
    return { backupPath, bytesWritten }
  }

  async writeRegistryValue(params: PrivilegedRegistryWriteParams): Promise<{ verified: boolean }> {
    const payload = this.#buildRegistryWritePayload(params)
    const reply = await this.#sendAndAudit(
      PRIVILEGED_COMMAND_TYPES.registryWrite,
      params.pluginId,
      params.targetId,
      params.operation ?? 'writeRegistryValue',
      payload,
      params.timeoutMs
    )
    return { verified: reply.verified === true }
  }

  async deleteRegistryValue(params: PrivilegedRegistryDeleteParams): Promise<{ verified: boolean }> {
    const payload = this.#buildRegistryDeletePayload(params)
    const reply = await this.#sendAndAudit(
      PRIVILEGED_COMMAND_TYPES.registryDelete,
      params.pluginId,
      params.targetId,
      params.operation ?? 'deleteRegistryValue',
      payload,
      params.timeoutMs
    )
    return { verified: reply.verified === true }
  }

  async setNetworkDns(params: PrivilegedNetworkDnsParams): Promise<{
    interfaceName: string
    mode: 'dhcp' | 'static'
    servers: string[]
  }> {
    const pluginId = params.pluginId ?? 'network'
    if (!isSafeInterfaceName(params.interfaceName)) {
      await this.#appendAudit({
        timestamp: new Date().toISOString(),
        pluginId,
        targetId: 'network-dns',
        operation: 'setNetworkDns',
        success: false,
        errorCode: PRIVILEGED_WRITE_ERROR_CODES.invalidRequest,
        detail: 'Unsafe interface name rejected'
      })
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid network interface name (contains disallowed characters)', {
        hostCode: PRIVILEGED_WRITE_ERROR_CODES.invalidRequest
      })
    }
    const servers = params.servers ?? []
    if (params.mode === 'static') {
      if (servers.length === 0 || servers.length > 4 || servers.some((ip) => !isValidIpv4Address(ip))) {
        await this.#appendAudit({
          timestamp: new Date().toISOString(),
          pluginId,
          targetId: 'network-dns',
          operation: 'setNetworkDns',
          success: false,
          errorCode: PRIVILEGED_WRITE_ERROR_CODES.invalidRequest,
          detail: 'Invalid IPv4 DNS server list'
        })
        throw new ZToolsError(errorCodes.invalidRequest, 'DNS servers must be 1..4 valid IPv4 addresses', {
          hostCode: PRIVILEGED_WRITE_ERROR_CODES.invalidRequest
        })
      }
    }

    const payload: Record<string, unknown> = {
      interfaceName: params.interfaceName,
      mode: params.mode,
      ...(params.mode === 'static' ? { servers } : {})
    }
    await this.#sendAndAudit(
      PRIVILEGED_COMMAND_TYPES.systemAction,
      pluginId,
      'network-dns',
      `setNetworkDns:${params.mode}`,
      payload,
      params.timeoutMs
    )
    return {
      interfaceName: params.interfaceName,
      mode: params.mode,
      servers: params.mode === 'static' ? [...servers] : []
    }
  }

  #buildRegistryWritePayload(params: PrivilegedRegistryWriteParams): Record<string, unknown> {
    if (params.targetId === 'context-menu-blocked') {
      const subKey = params.subKey ?? ''
      const valueName = params.valueName ?? ''
      if (!ALLOWED_BLOCKED_KEYS.has(subKey.toLowerCase()) || !isValidClsidBraced(valueName)) {
        throw new ZToolsError(errorCodes.permissionDenied, 'TARGET_NOT_ALLOWED: Only Shell Extensions\\Blocked CLSID entries are permitted', {
          hostCode: PRIVILEGED_WRITE_ERROR_CODES.targetNotAllowed
        })
      }
      return { subKey, valueName, valueData: params.valueData ?? '' }
    }

    if (params.targetId === 'context-menu-legacy-disable') {
      const hive = params.hive ?? 'HKLM'
      const subKey = params.subKey ?? ''
      validateLegacyDisableSubKey(hive, subKey)
      return {
        hive,
        subKey,
        valueName: 'LegacyDisable',
        ...(params.view ? { view: params.view } : {})
      }
    }

    // startup-approved 分支
    const operation = params.operation ?? 'set-approved'
    if (operation === 'service-start-type') {
      if (!params.serviceName || !/^[A-Za-z0-9_.\- ]{1,128}$/.test(params.serviceName) ||
          !params.startType || !['auto', 'demand', 'disabled'].includes(params.startType)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid Windows service start type request', {
          hostCode: PRIVILEGED_WRITE_ERROR_CODES.invalidRequest
        })
      }
      return {
        operation: 'service-start-type',
        serviceName: params.serviceName,
        startType: params.startType,
        ...(typeof params.delayedAutoStart === 'boolean' ? { delayedAutoStart: params.delayedAutoStart } : {})
      }
    }

    if (operation === 'run-value' || operation === 'migrate-run') {
      const subKey = params.subKey ?? ''
      const valueName = params.valueName ?? ''
      if (!ALLOWED_STARTUP_RUN_KEYS.has(subKey.toLowerCase()) || !valueName || typeof params.valueData !== 'string') {
        throw new ZToolsError(errorCodes.permissionDenied, 'TARGET_NOT_ALLOWED: Only HKLM Run/RunDisabled keys are permitted', {
          hostCode: PRIVILEGED_WRITE_ERROR_CODES.targetNotAllowed
        })
      }
      return {
        operation,
        subKey,
        valueName,
        valueData: params.valueData,
        valueType: params.valueType === 'REG_EXPAND_SZ' ? 'REG_EXPAND_SZ' : 'REG_SZ'
      }
    }

    const subKey = params.subKey ?? ''
    const valueName = params.valueName ?? ''
    if (!ALLOWED_STARTUP_APPROVED_KEYS.has(subKey.toLowerCase()) || !valueName) {
      throw new ZToolsError(errorCodes.permissionDenied, 'TARGET_NOT_ALLOWED: Only HKLM StartupApproved keys are permitted', {
        hostCode: PRIVILEGED_WRITE_ERROR_CODES.targetNotAllowed
      })
    }
    if (!params.binaryData || params.binaryData.byteLength !== 12) {
      throw new ZToolsError(errorCodes.invalidRequest, 'StartupApproved binary payload must be exactly 12 bytes', {
        hostCode: PRIVILEGED_WRITE_ERROR_CODES.invalidRequest
      })
    }
    return {
      operation: 'set-approved',
      subKey,
      valueName,
      binaryBase64: Buffer.from(params.binaryData).toString('base64')
    }
  }

  #buildRegistryDeletePayload(params: PrivilegedRegistryDeleteParams): Record<string, unknown> {
    if (params.targetId === 'context-menu-blocked') {
      if (!ALLOWED_BLOCKED_KEYS.has(params.subKey.toLowerCase()) || !isValidClsidBraced(params.valueName)) {
        throw new ZToolsError(errorCodes.permissionDenied, 'TARGET_NOT_ALLOWED: Only Shell Extensions\\Blocked CLSID entries are permitted', {
          hostCode: PRIVILEGED_WRITE_ERROR_CODES.targetNotAllowed
        })
      }
      return { subKey: params.subKey, valueName: params.valueName }
    }

    if (params.targetId === 'context-menu-legacy-disable') {
      const hive = params.hive ?? 'HKLM'
      validateLegacyDisableSubKey(hive, params.subKey)
      return {
        hive,
        subKey: params.subKey,
        valueName: 'LegacyDisable',
        ...(params.view ? { view: params.view } : {})
      }
    }

    if (!ALLOWED_STARTUP_RUN_KEYS.has(params.subKey.toLowerCase()) || !params.valueName) {
      throw new ZToolsError(errorCodes.permissionDenied, 'TARGET_NOT_ALLOWED: Only HKLM Run/RunDisabled delete is permitted', {
        hostCode: PRIVILEGED_WRITE_ERROR_CODES.targetNotAllowed
      })
    }
    return {
      operation: 'delete-run',
      subKey: params.subKey,
      valueName: params.valueName
    }
  }

  async #sendAndAudit(
    commandType: number,
    pluginId: string,
    targetId: PrivilegedWriteTargetId,
    operation: string,
    payloadObj: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<Record<string, unknown>> {
    if (!this.isServiceReady() || !this.#serviceClient) {
      const message =
        `${PRIVILEGED_WRITE_ERROR_CODES.unavailable}: ZTools privileged service is unavailable; ` +
        `${PRIVILEGED_WRITE_ERROR_CODES.adminRequired} to modify ${targetId}`
      await this.#appendAudit({
        timestamp: new Date().toISOString(),
        pluginId,
        targetId,
        operation,
        success: false,
        errorCode: PRIVILEGED_WRITE_ERROR_CODES.unavailable,
        detail: message
      })
      throw new ZToolsError(errorCodes.serviceUnavailable, message, {
        hostCode: PRIVILEGED_WRITE_ERROR_CODES.unavailable
      })
    }

    const encoded = encodePrivilegedBuiltinCommand(
      commandType,
      pluginId,
      targetId,
      JSON.stringify(payloadObj)
    )

    try {
      const rawReply = await this.#serviceClient.request(encoded, timeoutMs ?? this.#defaultTimeoutMs)
      const reply = parseServiceJsonReply(rawReply)
      if (reply.success !== true) {
        const remoteCode = typeof reply.code === 'string' && reply.code ? reply.code : 'PRIVILEGED_WRITE_FAILED'
        const remoteMessage = typeof reply.message === 'string' && reply.message
          ? `${remoteCode}: ${reply.message}`
          : `${remoteCode}: Privileged write failed for ${targetId}`
        await this.#appendAudit({
          timestamp: new Date().toISOString(),
          pluginId,
          targetId,
          operation,
          success: false,
          errorCode: remoteCode,
          detail: remoteMessage
        })
        throw new ZToolsError(errorCodes.nativeHostError, remoteMessage, {
          hostCode: remoteCode
        })
      }
      await this.#appendAudit({
        timestamp: new Date().toISOString(),
        pluginId,
        targetId,
        operation,
        success: true,
        errorCode: null,
        detail: 'OK'
      })
      return reply
    } catch (error) {
      if (error instanceof ZToolsError && error.details?.hostCode) {
        // 如果尚未记录过业务层审计（例如传输层/策略层抛错），补充记录
        if (error.code !== errorCodes.nativeHostError) {
          await this.#appendAudit({
            timestamp: new Date().toISOString(),
            pluginId,
            targetId,
            operation,
            success: false,
            errorCode: error.details.hostCode,
            detail: error.message
          })
        }
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      await this.#appendAudit({
        timestamp: new Date().toISOString(),
        pluginId,
        targetId,
        operation,
        success: false,
        errorCode: 'TRANSPORT_ERROR',
        detail: message
      })
      throw error
    }
  }

  async #appendAudit(entry: PrivilegedAuditEntry): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.#auditLogPath), { recursive: true })
      await fs.appendFile(this.#auditLogPath, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch (error) {
      console.warn('[privileged-write] 追加审计日志失败:', error instanceof Error ? error.message : String(error))
    }
  }
}
