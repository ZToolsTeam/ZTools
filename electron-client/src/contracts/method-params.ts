import { validateRecentProjectsRequest } from './recent-projects.js'
import { validateDownloadsManagerRequest } from './downloads-manager.js'
import { validateImageOcrRequest } from './image-ocr.js'
import { validateFormulaOcrRequest } from './formula-ocr.js'
import { validateStartupRequest } from './startup-manager.js'
import { validateLanRequest } from './lan-network.js'
import { validateSpeedtestRequest } from './network-speedtest.js'
import { parseHotkeyProbeRequest } from './hotkey-probe.js'
import { validateHostsRequest } from './hosts-manager.js'
import { validateFolderSyncRequest } from './folder-sync.js'
import { validateFontRequest } from './font-manager.js'
import { validateBookmarkMutateRequest, validateBookmarkRequest } from './browser-bookmarks.js'
import {
  validateBrowserHistoryCancel,
  validateBrowserHistoryMutate,
  validateBrowserHistoryQuery
} from './browser-history.js'
import { validateKeyboardLockRequest } from './keyboard-lock.js'
import { validateDockerRequest } from './docker-manager.js'
import { validateEnvironmentRequest } from './environment-manager.js'
import { validateFileUnlockRequest } from './file-unlock.js'
import { validateDnsRequest } from './dns-benchmark.js'
import { validateNetworkAdapterRequest } from './network-adapter.js'
import { validateContextMenuRequest } from './context-menu.js'
import { validateMediaMetadataParams } from './media-metadata.js'
import { validateOfficeParams } from './office-document.js'
import { validateMarkdownParams } from './markdown-document.js'
import { validateMonitorRequest } from './monitor-control.js'
import { validateSshProxyRequest } from './ssh-proxy.js'
import { validateTlsInspectRequest } from './tls-inspect.js'
import type { AllowedMethod } from './capabilities.js'
import { errorCodes, ZToolsError } from './errors.js'
import { normalizeDialogFilters, type DialogFiltersInput } from './dialog-filters.js'
import { isRuntimeCapabilityId } from './runtime-capability.js'
import { MAX_TIMEOUT_MS } from './ipc.js'

export interface ConfigGetParams {
  file: string
  path: string
  default: unknown
}

export interface ConfigSetParams {
  file: string
  path: string
  value: string
  sync_enabled: boolean
}

export interface SettingsGetParams {
  key: string
}

export interface SettingsSetParams {
  key: string
  value: unknown
}

export interface UserSetTokenParams {
  token: string
  refresh_token: string
  user_id: string
  username?: string
  email?: string
  expires_at?: string
}

export interface AnalyticsReportParams {
  event: string
  plugin_id: string
  web_version: string
  client?: string
  data?: unknown
  user_id?: string | null
}

export interface DiagnosticsGetParams {
  readonly requestIds?: readonly string[]
}

export interface WindowUrlParams {
  url: string
}

/**
 * 弹出独立窗口时交给新窗口的插件状态（usePopoutState）。
 * - id：渲染层生成的一次性编号，必须与 URL 里的 handoff 参数一致（非机密，取走仍按新窗口 webContentsId 绑定）；
 * - state：JSON 文本（顶层对象），主进程只校验可解析与大小，不解读内容；
 * - paths：值里引用的本地路径，主进程只转交源窗口已有的授权。
 */
export interface PopoutHandoffParams {
  id: string
  pluginId: string
  featureCode?: string
  state: string
  paths?: string[]
}

export interface WindowOpenParams extends WindowUrlParams {
  handoff?: PopoutHandoffParams
}

export interface WindowPopoutHandoffTakeParams {
  handoffId: string
}

export const POPOUT_HANDOFF_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/
export const POPOUT_HANDOFF_MAX_STATE_BYTES = 256 * 1024
export const POPOUT_HANDOFF_MAX_PATHS = 2000
export const POPOUT_HANDOFF_MAX_PATH_LENGTH = 4096
/** paths 合计上限：与 state 一起保证整个请求在普通 1 MiB 上限内，window_open 不进入大请求名单 */
export const POPOUT_HANDOFF_MAX_PATHS_BYTES = 512 * 1024

export interface WindowSetHeightParams {
  height: number
}

export interface WindowSetSizeParams {
  width: number
  height: number
  animate: boolean
}

export interface WindowSetOpacityParams {
  opacity: number
}

export interface WindowSetAlwaysOnTopParams {
  alwaysOnTop: boolean
}

export interface WindowDialogParams {
  title?: string
  defaultPath?: string
  defaultName?: string
  filters?: DialogFiltersInput
  properties?: string[]
  timeout?: number
}

export interface WindowCloseConfirmParams {
  confirmed: boolean
  doNotAskAgain: boolean
  action: 'exit' | 'minimize' | 'cancel'
}

export interface EventKeyParams {
  key: string
}

export interface EventEnvelope {
  envelopeId: string
  version: 'v1'
  timestamp: number
  type: string
  scope: string
  channel?: string
  source: { kind: string }
  target: { broadcast: true }
  payload: unknown
  correlationId?: string
  replyTo?: string
  timeout?: number
}

export interface EventEnvelopeParams {
  envelope: EventEnvelope
}

export interface NetworkHttpRequestParams {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE'
  url: string
  headers?: Record<string, string>
  body?: string
  timeout: number
}

export interface NetworkTransferParams {
  url: string
  headers?: Record<string, string>
  savePath?: string
  filePath?: string
  fieldName?: string
  timeout?: number
}

export interface NetworkSetCookieParams {
  name: string
  value: string
  url?: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  expirationDate?: number
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict'
}

export interface NetworkGetCookieParams {
  url: string
}

export interface NetworkSetProxyParams {
  host: string
  port: number
  username?: string
  password?: string
}

export interface FilePathParams {
  path: string
}

export interface FileCopyParams {
  sourcePath: string
  destPath: string
}

export interface FileFindParams extends FilePathParams {
  pattern: string
}

export interface FileCombineParams {
  path1: string
  path2: string
}

export interface FileReadParams extends FilePathParams {
  encoding: 'utf8' | 'base64'
}

export interface FileWriteParams extends FileReadParams {
  content: string
  overwrite?: boolean
}

export interface FileReadChunkParams extends FilePathParams {
  offset: number
  length: number
}

export interface FileWriteStartParams extends FilePathParams {
  totalSize: number
}

export interface FileWriteChunkParams {
  handle: string
  offset: number
  content: string
}

export interface FileWriteHandleParams {
  handle: string
}

export interface FileCacheReadChunkParams {
  relativePath: string
  offset: number
  length: number
}

export interface FileCacheWriteStartParams {
  relativePath: string
  totalSize: number
}

export interface FileCacheParams {
  relativePath: string
  encoding: 'utf8' | 'base64'
  content?: string
}

export interface PluginFilesDroppedParams {
  dropId: string
  paths: string[]
}

export interface ShellPathParams {
  fullPath: string
}

export interface ShellOpenExternalParams {
  url: string
}

export interface ShellExecParams {
  command: string
}

export interface ProcessPidParams {
  pid: number
}

export interface ProcessExistsParams {
  nameOrPid: string
}

export interface ProcessFindParams {
  name: string
}

export interface ProcessStartParams {
  path: string
  args: string[]
  workingDir: string
  show: boolean
}

export interface ProcessKillParams extends ProcessPidParams {
  force: boolean
}

export interface ProcessKillByNameParams {
  name: string
  force: boolean
}

/** 结束本机任意进程（需要插件声明 process 权限，见 requirePluginPermission） */
export interface ProcessTerminatePidParams {
  pid: number
  mode: 'graceful' | 'force'
  tree?: boolean
  timeoutMs?: number
  expectedName?: string
}

export interface DeclarativeSessionOpenParams {
  pluginId: string
  featureCode?: string
}

export interface DeclarativeSessionCloseParams {
  sessionId: string
}

export interface DatabaseCompactParams {
  plugin_id: string
}

/** declarative_session_open 返回的会话编号格式（同时满足凭据存储的实例 ID 规则） */
export const DECLARATIVE_SESSION_ID_PATTERN = /^ds_[A-Za-z0-9_-]{16}$/
export const PROCESS_TERMINATE_MIN_TIMEOUT_MS = 100
export const PROCESS_TERMINATE_MAX_TIMEOUT_MS = 10_000

export interface ProcessWaitParams extends ProcessPidParams {
  timeout: number
}

export interface ProcessRunFFmpegParams {
  args: string[]
}

export interface ScreenPointParams {
  point: { x: number; y: number }
}

export interface ScreenRectParams {
  rect: { x: number; y: number; width: number; height: number }
}

export const SCREEN_CAPTURE_ANNOTATION_TOOL_IDS = [
  'rect',
  'ellipse',
  'arrow',
  'line',
  'brush',
  'highlighter',
  'mosaic',
  'text',
  'step',
  'eraser'
] as const

export type AnnotationToolId = (typeof SCREEN_CAPTURE_ANNOTATION_TOOL_IDS)[number]

export interface ScreenCaptureParams {
  rect?: ScreenRectParams['rect']
}

export interface ClipboardCopyTextParams {
  text?: string
  tempFile?: string
  /** 不进入本客户端历史或订阅广播，30 秒后仍为本次内容时清除。 */
  sensitive?: boolean
}

export interface ClipboardImageParams {
  image: string
}

export interface ClipboardFileParams {
  filePath: string
}

export interface ClipboardFilesParams {
  filePaths: string[]
}

export interface DatabaseKeyParams {
  plugin_id: string
  key: string
}

export interface DatabaseGetParams extends DatabaseKeyParams {
  is_base64?: boolean
}

export interface DatabasePutParams extends DatabaseGetParams {
  value: unknown
}

export interface DatabaseCompareAndSetParams extends DatabaseKeyParams {
  expectedValue: string | null;
  value: string;
}

export interface DatabaseQueryParams {
  plugin_id: string
  prefix: string
  limit: number
}

export type DatabaseBatchOperation =
  | { op: 'put'; key: string; value: unknown }
  | { op: 'delete'; key: string }

export interface DatabaseBatchParams {
  plugin_id: string
  operations: DatabaseBatchOperation[]
}

export interface DatabaseSecurePutParams extends DatabaseKeyParams {
  value: string
}

/** Plugin ID and instance identity are always derived from the registered Main caller. */
export interface CredentialV1KeyParams {
  key: string
}

export interface CredentialV1SetParams extends CredentialV1KeyParams {
  value: string
}

export interface PluginKeyParams {
  pluginId: string
}

export interface PluginDataRestoreParams extends PluginKeyParams {
  preservationId: string
  assets: string[]
}

export interface PluginWindowCloseParams extends PluginKeyParams {
  instanceId?: string
}

export interface PluginLifecycleAckParams {
  lifecycleId: string
}

export interface PluginIconRefreshParams extends PluginKeyParams {
  iconUrl: string
}

export interface PluginOpenParams extends PluginKeyParams {
  payload?: Record<string, unknown>
}

export interface PluginWindowCloseParams extends PluginKeyParams {
  instanceId?: string
}

export interface PluginRevokeParams extends PluginKeyParams {
  revoked: boolean
  reason?: string
}

export interface PluginInstallParams extends PluginKeyParams {
  url: string
  version: string
  checksum?: string
  fileSize: number
  minAppVersion?: string
  revoked?: boolean
  revoked_reason?: string
}

export interface PluginInstallStatusParams extends PluginKeyParams {
  operationId: string
}

export interface UpdateCheckParams {
  source: 'startup' | 'manual'
}

export interface UpdatePackageParams {
  type?: 'app' | 'web'
  version: string
  downloadUrl: string
  checksum: string
  fileSize: number
  minAppVersion?: string
  maxAppVersion?: string
  signature?: string
  publishedAt?: string
  urgency?: 'normal' | 'urgent'
  mode?: 'deferred' | 'immediate'
}

export interface PrivilegedExecuteParams {
  cmd: string
  args?: string[]
  cwd?: string
  timeout?: number
  show?: boolean
}

export interface PrivilegedRegistryParams {
  path: string
  name: string
  value?: string
  view: 32 | 64
}

export interface PrivilegedFileWriteParams {
  path: string
  content: string
}

export interface TriggerAction {
  mode: 'builtin' | 'dll' | 'script' | 'window'
  target: string
  params: Record<string, unknown>
}

export interface TriggerRegisterParams {
  id?: string
  pluginId: string
  type: 'hotkey' | 'timer' | 'hook' | 'clipboard' | 'network'
  enabled: boolean
  config: Record<string, unknown>
  action?: TriggerAction
  actionMode?: TriggerAction['mode']
  actionTarget?: string
  actionParams?: Record<string, unknown>
  priority?: number
}

export interface TriggerKeyParams {
  triggerId: string
}

export interface TriggerListParams {
  pluginId: string
}

export interface TriggerSetEnabledParams extends TriggerKeyParams {
  enabled: boolean
}

export interface TriggerConflictParams {
  key: string
  pluginId: string
  excludeTriggerId?: string
}

export interface SystemNotifyParams {
  title: string
  message: string
  modal: boolean
}

export interface SystemDarkModeParams {
  dark: boolean
}

export interface SystemAutostartParams {
  enabled: boolean
}

export type SystemPathName =
  | 'app'
  | 'home'
  | 'appData'
  | 'userData'
  | 'temp'
  | 'desktop'
  | 'documents'
  | 'downloads'
  | 'music'
  | 'pictures'
  | 'videos'
  | 'cache'

export interface SystemPathParams {
  name: SystemPathName
}

export interface SystemFileIconParams {
  filePath: string
}

/**
 * all：文件与程序（默认）；files：只要文件（程序已在界面本地匹配）；
 * applications：全部可启动的程序（忽略 query 与 limit）
 */
export type SystemSearchFilesScope = 'all' | 'files' | 'applications'
const SYSTEM_SEARCH_FILES_SCOPES: readonly string[] = ['all', 'files', 'applications']
export type SystemSearchFilesSortBy = 'size-desc' | 'mtime-desc'
const SYSTEM_SEARCH_FILES_SORT_BY: readonly string[] = ['size-desc', 'mtime-desc']

export interface SystemSearchFilesParams {
  query: string
  limit?: number
  scope?: SystemSearchFilesScope
  sortBy?: SystemSearchFilesSortBy
}

export interface SystemShutdownParams {
  force: boolean
  timeout: number
}

export interface SystemForceParams {
  force: boolean
}

export interface SystemPreventSleepParams {
  enable: boolean
}

/** 防休眠会话归属范围：plugin 按插件归属（默认）；global 为全局共享的同一个会话（防止熄屏统一状态） */
export type PowerSessionScope = 'plugin' | 'global'

export interface SystemPowerSessionParams {
  action: 'status' | 'start' | 'stop' | 'toggle'
  mode?: 'display' | 'system'
  durationMinutes?: number
  scope?: PowerSessionScope
}

export type ScheduledPowerAction = 'shutdown' | 'restart' | 'lock' | 'sleep' | 'hibernate'

/** 定时电源计划的时间设定方式：countdown 倒计时、clock 指定时刻（仅回显给插件界面，调度统一按 delaySeconds） */
export type PowerScheduleTimeMode = 'countdown' | 'clock'

export interface SystemPowerScheduleParams {
  op: 'status' | 'schedule' | 'cancel'
  action?: ScheduledPowerAction
  delaySeconds?: number
  force?: boolean
  timeMode?: PowerScheduleTimeMode
}

export interface RuntimeCapabilityQueryParams {
  capability: string
}

export interface RuntimeCapabilityGrantRevokeParams {
  grantId: string
}

export interface SystemKeyParams {
  key: string
}

export interface SystemKeyComboParams {
  keys: string
}

export interface SystemTextParams {
  text: string
}

export interface SystemMouseMoveParams {
  x: number
  y: number
}

export interface SystemMouseClickParams {
  button: 'left' | 'right' | 'middle'
  x?: number
  y?: number
}

export interface SystemMouseWheelParams {
  delta: number
}

export interface SystemDiskUsageParams {
  drive?: string
}

export interface SystemListRecycleBinParams {
  drives?: string[]
}

export interface SystemRestoreRecycleItemParams {
  restoreToken: string
  targetDir: string
  fileName?: string
}

export interface DllPluginCallParams {
  plugin: string
  func: string
  params: Record<string, unknown>
}

export interface DllPluginTaskParams {
  plugin: string
  taskId: string
}

export interface DllPluginClearTaskParams {
  taskId: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const fields = Object.keys(value).filter((key) => !allowed.includes(key))
  if (fields.length > 0) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Method parameters contain unknown fields', {
      path: 'params',
      fields: fields.slice(0, 8)
    })
  }
}

function requireString(
  value: Record<string, unknown>,
  key: string,
  options: { min?: number; max: number }
): string {
  const item = value[key]
  const min = options.min ?? 0
  if (typeof item !== 'string' || item.length < min || item.length > options.max) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`, { path: key })
  }
  return item
}

function optionalString(value: Record<string, unknown>, key: string, max: number): void {
  const item = value[key]
  if (item !== undefined && (typeof item !== 'string' || item.length > max)) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`, { path: key })
  }
}

function requireBoolean(value: Record<string, unknown>, key: string): void {
  if (typeof value[key] !== 'boolean') {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`, { path: key })
  }
}

function requireInteger(
  value: Record<string, unknown>,
  key: string,
  options: { min: number; max: number }
): void {
  const item = value[key]
  if (!Number.isInteger(item) || (item as number) < options.min || (item as number) > options.max) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is out of range`, { path: key })
  }
}

function validateDialogParams(params: Record<string, unknown>, kind: 'open' | 'save' | 'folder'): void {
  const allowed = ['title', 'defaultPath']
  if (kind !== 'folder') allowed.push('filters')
  if (kind === 'open') allowed.push('properties')
  if (kind === 'save') allowed.push('defaultName')
  allowed.push('timeout')
  rejectUnknownKeys(params, allowed)
  optionalString(params, 'title', 256)
  optionalString(params, 'defaultPath', 32 * 1024)
  if (kind !== 'folder') normalizeDialogFilters(params.filters)
  if (kind === 'save') optionalString(params, 'defaultName', 1024)
  if (params.timeout !== undefined) requireInteger(params, 'timeout', { min: 1, max: MAX_TIMEOUT_MS })
  if (kind === 'open' && params.properties !== undefined) {
    const allowedProperties = new Set([
      'openFile',
      'openDirectory',
      'multiSelections',
      'showHiddenFiles',
      'createDirectory',
      'promptToCreate',
      'noResolveAliases',
      'treatPackageAsDirectory',
      'dontAddToRecent'
    ])
    if (
      !Array.isArray(params.properties) ||
      params.properties.length > allowedProperties.size ||
      params.properties.some((item) => typeof item !== 'string' || !allowedProperties.has(item))
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid properties')
    }
  }
}

function requireSerializable(value: unknown, key: string, max: number): void {
  let encoded: string | undefined
  try {
    encoded = JSON.stringify(value)
  } catch {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} must be JSON-serializable`)
  }
  if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > max) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} exceeds maximum size limit`)
  }
}

function requireDatabasePluginId(value: Record<string, unknown>): void {
  requirePluginIdentifier(value, 'plugin_id')
}

function requirePluginIdentifier(value: Record<string, unknown>, key: string): string {
  const pluginId = requireString(value, key, { min: 1, max: 128 })
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(pluginId) ||
    pluginId.endsWith('.') ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(pluginId)
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} has invalid format`)
  }
  return pluginId
}

function requirePluginInstanceId(value: Record<string, unknown>, key: string): string {
  const instanceId = requireString(value, key, { min: 36, max: 36 })
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(instanceId)) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} must be a valid UUID`)
  }
  return instanceId
}

function requireDllFunction(value: Record<string, unknown>): void {
  const func = requireString(value, 'func', { min: 1, max: 128 })
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(func)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid func format')
  }
}

function requireDllTaskId(value: Record<string, unknown>): void {
  const taskId = requireString(value, 'taskId', { min: 1, max: 256 })
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(taskId)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid taskId format')
  }
}

function validateDllPluginCall(params: Record<string, unknown>): void {
  if (typeof params.pluginName === 'string' && params.plugin === undefined) {
    params.plugin = params.pluginName
  }
  if (typeof params.method === 'string' && params.func === undefined) {
    params.func = params.method
  }
  if (params.pluginName !== undefined && params.pluginName === params.plugin) {
    delete params.pluginName
  }
  if (params.method !== undefined && params.method === params.func) {
    delete params.method
  }
  rejectUnknownKeys(params, ['plugin', 'func', 'params'])
  requirePluginIdentifier(params, 'plugin')
  requireDllFunction(params)
  if (!isRecord(params.params)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'params must be an object')
  }
  requireSerializable(params.params, 'params', 768 * 1024)
}

function requireDatabaseKey(value: Record<string, unknown>, key = 'key'): void {
  const databaseKey = requireString(value, key, { min: 1, max: 8192 })
  if (databaseKey.includes('\0')) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} contains null characters`)
  }
}

function requireCredentialKey(value: Record<string, unknown>): void {
  const key = requireString(value, 'key', { min: 1, max: 128 })
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(key)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid credential key format')
  }
}

function validateDatabasePut(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['plugin_id', 'key', 'value', 'is_base64'])
  requireDatabasePluginId(params)
  requireDatabaseKey(params)
  if (!Object.hasOwn(params, 'value')) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Missing required value field')
  }
  if (params.is_base64 !== undefined && typeof params.is_base64 !== 'boolean') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid is_base64')
  }
  if (params.is_base64 === true) {
    const encoded = requireString(params, 'value', { max: 24 * 1024 * 1024 })
    if (!isValidFileBase64(encoded)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'value is not valid Base64')
    }
    return
  }
  requireSerializable(params.value, 'value', 16 * 1024 * 1024)
}

function validateDatabaseBatch(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['plugin_id', 'operations'])
  requireDatabasePluginId(params)
  if (!Array.isArray(params.operations) || params.operations.length < 1 || params.operations.length > 1024) {
    throw new ZToolsError(errorCodes.invalidRequest, 'operations count is out of range')
  }
  requireSerializable(params.operations, 'operations', 16 * 1024 * 1024)
  for (const operation of params.operations) {
    if (!isRecord(operation)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'operation must be an object')
    }
    if (operation.op === 'put') {
      rejectUnknownKeys(operation, ['op', 'key', 'value'])
      requireDatabaseKey(operation)
      if (!Object.hasOwn(operation, 'value')) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Missing required operation.value field')
      }
    } else if (operation.op === 'delete') {
      rejectUnknownKeys(operation, ['op', 'key'])
      requireDatabaseKey(operation)
    } else {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid operation.op')
    }
  }
}

function requireConfigPath(value: Record<string, unknown>, key: string): void {
  const path = requireString(value, key, { min: 1, max: 256 })
  const segments = path.split('.')
  if (
    segments.some(
      (segment) =>
        !/^[A-Za-z0-9_-]{1,64}$/.test(segment) ||
        segment === '__proto__' ||
        segment === 'prototype' ||
        segment === 'constructor'
    )
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} contains invalid segments`)
  }
}

function requireEventKey(value: Record<string, unknown>, key: string): string {
  const item = requireString(value, key, { min: 1, max: 136 })
  if (item === '*') return item
  const normalized = item.startsWith('channel:') ? item.slice('channel:'.length) : item
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(normalized)) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`)
  }
  return item
}

const forbiddenNetworkHeaders = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])

function requireHttpUrl(value: Record<string, unknown>, key: string): URL {
  const source = requireString(value, key, { min: 1, max: 8192 })
  let parsed: URL
  try {
    parsed = new URL(source)
  } catch {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`)
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} only allows credential-free HTTP/HTTPS URLs`)
  }
  return parsed
}

function validateNetworkHeaders(value: Record<string, unknown>, key: string): void {
  const headers = value[key]
  if (headers === undefined) return
  if (!isRecord(headers) || Object.keys(headers).length > 64) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`)
  }
  let totalBytes = 0
  for (const [name, item] of Object.entries(headers)) {
    if (
      !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(name) ||
      forbiddenNetworkHeaders.has(name.toLowerCase()) ||
      typeof item !== 'string' ||
      item.length > 16 * 1024 ||
      /[\r\n\0]/.test(item)
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, `${key} contains invalid HTTP headers`)
    }
    totalBytes += Buffer.byteLength(name, 'utf8') + Buffer.byteLength(item, 'utf8')
  }
  if (totalBytes > 64 * 1024) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} exceeds maximum size limit`)
  }
}

function validateNetworkRequest(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['method', 'url', 'headers', 'body', 'timeout'])
  if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE'].includes(String(params.method))) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid method')
  }
  requireHttpUrl(params, 'url')
  validateNetworkHeaders(params, 'headers')
  optionalString(params, 'body', 768 * 1024)
  requireInteger(params, 'timeout', { min: 1, max: MAX_TIMEOUT_MS })
}

function validateNetworkTransfer(params: Record<string, unknown>, upload: boolean): void {
  rejectUnknownKeys(
    params,
    upload ? ['url', 'filePath', 'fieldName', 'headers', 'timeout'] : ['url', 'savePath', 'headers', 'timeout']
  )
  requireHttpUrl(params, 'url')
  const transferPath = requireString(params, upload ? 'filePath' : 'savePath', { min: 1, max: 32 * 1024 })
  if (transferPath.includes('\0')) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid file path')
  validateNetworkHeaders(params, 'headers')
  if (params.timeout !== undefined) requireInteger(params, 'timeout', { min: 1, max: MAX_TIMEOUT_MS })
  if (upload && params.fieldName !== undefined) {
    const fieldName = requireString(params, 'fieldName', { min: 1, max: 128 })
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(fieldName)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid fieldName')
    }
  }
}

function validateNetworkCookie(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, [
    'name',
    'value',
    'url',
    'domain',
    'path',
    'secure',
    'httpOnly',
    'expirationDate',
    'sameSite'
  ])
  const name = requireString(params, 'name', { min: 1, max: 256 })
  const cookieValue = requireString(params, 'value', { max: 4096 })
  if (/[^!#$%&'*+.^_`|~0-9A-Za-z-]/.test(name) || /[\u0000-\u001F\u007F;]/.test(cookieValue)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid Cookie name or value')
  }
  if (params.url !== undefined) requireHttpUrl(params, 'url')
  optionalString(params, 'domain', 253)
  if (typeof params.domain === 'string') {
    const hostname = params.domain.startsWith('.') ? params.domain.slice(1) : params.domain
    const labels = hostname.split('.')
    if (
      hostname.length === 0 ||
      labels.some((label) => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label))
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid domain')
    }
  }
  if (params.url === undefined && params.domain === undefined) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Cookie must specify either url or domain')
  }
  optionalString(params, 'path', 4096)
  if (typeof params.path === 'string' && !params.path.startsWith('/')) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid path')
  }
  if (params.secure !== undefined) requireBoolean(params, 'secure')
  if (params.httpOnly !== undefined) requireBoolean(params, 'httpOnly')
  if (
    params.expirationDate !== undefined &&
    (typeof params.expirationDate !== 'number' ||
      !Number.isFinite(params.expirationDate) ||
      params.expirationDate < 0 ||
      params.expirationDate > 253_402_300_799)
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid expirationDate')
  }
  if (
    params.sameSite !== undefined &&
    !['unspecified', 'no_restriction', 'lax', 'strict'].includes(String(params.sameSite))
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid sameSite')
  }
}

function validateNetworkProxy(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['host', 'port', 'username', 'password'])
  const host = requireString(params, 'host', { min: 1, max: 253 })
  requireInteger(params, 'port', { min: 1, max: 65_535 })
  optionalString(params, 'username', 1024)
  optionalString(params, 'password', 1024)
  let parsed: URL
  try {
    parsed = new URL(`http://${host}/`)
  } catch {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid host')
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.hostname === '' ||
    parsed.port !== ''
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid host')
  }
}

function requireFilePath(value: Record<string, unknown>, key: string): void {
  const item = requireString(value, key, { min: 1, max: 32 * 1024 })
  if (item.includes('\0')) throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`)
}

function requireScreenshotPath(value: Record<string, unknown>): void {
  const item = requireString(value, 'filePath', { min: 1, max: 4096 })
  if (item.includes('\0')) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid filePath', { path: 'filePath' })
}

function validateCalendarQuery(value: Record<string, unknown>): void {
  optionalString(value, 'search', 256)
  for (const key of ['startTime', 'endTime']) {
    if (value[key] !== undefined) requireInteger(value, key, { min: 0, max: 8_640_000_000_000_000 })
  }
}

function requireFileEncoding(value: Record<string, unknown>): void {
  if (value.encoding !== 'utf8' && value.encoding !== 'base64') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid encoding')
  }
}

function validateFileRead(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['path', 'encoding'])
  requireFilePath(params, 'path')
  requireFileEncoding(params)
}

/**
 * 逐字符校验标准 Base64（长度为 4 的倍数、仅末尾 1~2 个 '=' 填充）。
 * 不用 /^(?:[A-Za-z0-9+/]{4})*...$/ 正则：V8 在约 450 万字符时回溯栈溢出，抛出的 RangeError 会变成宿主内部错误。
 */
export function isValidFileBase64(content: string): boolean {
  if (content.length % 4 !== 0) return false
  const padding = content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0
  const dataEnd = content.length - padding
  for (let index = 0; index < dataEnd; index += 1) {
    const code = content.charCodeAt(index)
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) || code === 43 || code === 47) continue
    return false
  }
  return padding === 0 || dataEnd >= 2
}

function validateFileWrite(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['path', 'encoding', 'content', 'overwrite'])
  if (params.overwrite !== undefined && typeof params.overwrite !== 'boolean') {
    throw new ZToolsError(errorCodes.invalidRequest, 'overwrite must be a boolean')
  }
  requireFilePath(params, 'path')
  requireFileEncoding(params)
  const content = requireString(params, 'content', { max: 23 * 1024 * 1024 })
  if (params.encoding === 'base64' && !isValidFileBase64(content)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'content is not valid Base64')
  }
}

function validateFileCache(params: Record<string, unknown>, write: boolean): void {
  rejectUnknownKeys(params, write ? ['relativePath', 'encoding', 'content'] : ['relativePath', 'encoding'])
  const relativePath = requireString(params, 'relativePath', { min: 1, max: 4096 })
  if (
    /^[\\/]/.test(relativePath) ||
    /^[A-Za-z]:/.test(relativePath) ||
    relativePath.split(/[\\/]+/).some((part) => part === '..' || part === '')
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, 'relativePath must be a safe relative path')
  }
  requireFileEncoding(params)
  if (write) validateFileWrite({ path: relativePath, encoding: params.encoding, content: params.content })
}

const MAX_FILE_CHUNK_BYTES = 2 * 1024 * 1024
const MAX_STREAM_FILE_BYTES = 4 * 1024 * 1024 * 1024

function requireFileOffset(value: Record<string, unknown>, key: string): void {
  requireInteger(value, key, { min: 0, max: MAX_STREAM_FILE_BYTES })
}

function requireBase64Content(value: Record<string, unknown>, key: string): void {
  const content = requireString(value, key, { max: Math.ceil(MAX_FILE_CHUNK_BYTES / 3) * 4 + 4 })
  if (!isValidFileBase64(content)) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is not valid Base64`)
  }
  if (Buffer.byteLength(content, 'base64') > MAX_FILE_CHUNK_BYTES) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} exceeds chunk size limit`)
  }
}

function validateFileReadChunk(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['path', 'offset', 'length'])
  requireFilePath(params, 'path')
  requireFileOffset(params, 'offset')
  requireInteger(params, 'length', { min: 1, max: MAX_FILE_CHUNK_BYTES })
}

function validateFileWriteStart(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['path', 'totalSize'])
  requireFilePath(params, 'path')
  requireInteger(params, 'totalSize', { min: 0, max: MAX_STREAM_FILE_BYTES })
}

function validateFileWriteChunk(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['handle', 'offset', 'content'])
  const handle = requireString(params, 'handle', { min: 1, max: 128 })
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(handle)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid handle format')
  }
  requireFileOffset(params, 'offset')
  requireBase64Content(params, 'content')
}

function validateFileWriteHandle(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['handle'])
  const handle = requireString(params, 'handle', { min: 1, max: 128 })
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(handle)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid handle format')
  }
}

function validateFileCacheReadChunk(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['relativePath', 'offset', 'length'])
  validateFileCache({ relativePath: params.relativePath, encoding: 'base64' }, false)
  requireFileOffset(params, 'offset')
  requireInteger(params, 'length', { min: 1, max: MAX_FILE_CHUNK_BYTES })
}

function validateFileCacheWriteStart(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['relativePath', 'totalSize'])
  validateFileCache({ relativePath: params.relativePath, encoding: 'base64' }, false)
  requireInteger(params, 'totalSize', { min: 0, max: MAX_STREAM_FILE_BYTES })
}

function requirePopoutHandoffId(value: Record<string, unknown>, key: string): void {
  const id = requireString(value, key, { min: 16, max: 64 })
  if (!POPOUT_HANDOFF_ID_PATTERN.test(id)) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} has invalid format`, { path: key })
  }
}

function validatePopoutHandoff(value: unknown): void {
  if (!isRecord(value)) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid handoff', { path: 'handoff' })
  rejectUnknownKeys(value, ['id', 'pluginId', 'featureCode', 'state', 'paths'])
  requirePopoutHandoffId(value, 'id')
  requirePluginIdentifier(value, 'pluginId')
  optionalString(value, 'featureCode', 128)
  const state = requireString(value, 'state', { min: 2, max: POPOUT_HANDOFF_MAX_STATE_BYTES })
  if (Buffer.byteLength(state, 'utf8') > POPOUT_HANDOFF_MAX_STATE_BYTES) {
    throw new ZToolsError(errorCodes.invalidRequest, 'state exceeds maximum size limit', { path: 'state' })
  }
  if (value.paths !== undefined) {
    requireStringArray(value, 'paths', {
      maxItems: POPOUT_HANDOFF_MAX_PATHS,
      maxItemLength: POPOUT_HANDOFF_MAX_PATH_LENGTH,
      maxBytes: POPOUT_HANDOFF_MAX_PATHS_BYTES
    })
    if ((value.paths as string[]).some((item) => item.length === 0)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'paths contains an empty path', { path: 'paths' })
    }
  }
}

function requireStringArray(
  value: Record<string, unknown>,
  key: string,
  options: { maxItems: number; maxItemLength: number; maxBytes: number }
): void {
  const items = value[key]
  if (!Array.isArray(items) || items.length > options.maxItems) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`)
  }
  let totalBytes = 0
  for (const item of items) {
    if (typeof item !== 'string' || item.length > options.maxItemLength || item.includes('\0')) {
      throw new ZToolsError(errorCodes.invalidRequest, `${key} contains invalid arguments`)
    }
    totalBytes += Buffer.byteLength(item, 'utf8')
  }
  if (totalBytes > options.maxBytes) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} exceeds maximum size limit`)
  }
}

function validateProcessStart(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['path', 'args', 'workingDir', 'show'])
  requireFilePath(params, 'path')
  requireStringArray(params, 'args', {
    maxItems: 128,
    maxItemLength: 32 * 1024,
    maxBytes: 64 * 1024
  })
  const workingDir = requireString(params, 'workingDir', { max: 32 * 1024 })
  if (workingDir.includes('\0')) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid workingDir')
  requireBoolean(params, 'show')
}

function validateScreenPoint(value: unknown, key: string): void {
  if (!isRecord(value)) throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`)
  rejectUnknownKeys(value, ['x', 'y'])
  requireInteger(value, 'x', { min: -1_000_000, max: 1_000_000 })
  requireInteger(value, 'y', { min: -1_000_000, max: 1_000_000 })
}

function validateScreenRect(value: unknown, key: string): void {
  if (!isRecord(value)) throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`)
  rejectUnknownKeys(value, ['x', 'y', 'width', 'height'])
  requireInteger(value, 'x', { min: -1_000_000, max: 1_000_000 })
  requireInteger(value, 'y', { min: -1_000_000, max: 1_000_000 })
  requireInteger(value, 'width', { min: 1, max: 16_384 })
  requireInteger(value, 'height', { min: 1, max: 16_384 })
}

/** 剪贴板文本写入上限（UTF-8 字节），与 ClipboardService 保持一致 */
export const MAX_CLIPBOARD_TEXT_BYTES = 8 * 1024 * 1024

function validateClipboardText(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['text', 'tempFile', 'sensitive'])
  if (params.sensitive !== undefined) requireBoolean(params, 'sensitive')
  const hasText = Object.hasOwn(params, 'text')
  const hasTempFile = Object.hasOwn(params, 'tempFile')
  if (hasText === hasTempFile) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Exactly one of text or tempFile must be provided')
  }
  if (hasText) {
    // 与 ClipboardService 的 8 MiB（UTF-8 字节）上限一致；超限明确报 RESPONSE_TOO_LARGE（字符数超限时不必再算字节）
    const text = requireString(params, 'text', { min: 1, max: Number.MAX_SAFE_INTEGER })
    if (text.length > MAX_CLIPBOARD_TEXT_BYTES || Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_TEXT_BYTES) {
      throw new ZToolsError(errorCodes.responseTooLarge, 'Clipboard text exceeds the 8 MiB limit', { path: 'text' })
    }
  }
  if (hasTempFile) requireFilePath(params, 'tempFile')
}

function validateClipboardImage(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['image'])
  const image = requireString(params, 'image', { min: 1, max: 23 * 1024 * 1024 })
  const comma = image.indexOf(',')
  const encoded = image.startsWith('data:') ? image.slice(comma + 1) : image
  if (
    (image.startsWith('data:') && (comma < 0 || !/^data:image\/(?:bmp|jpeg|jpg|png);base64$/i.test(image.slice(0, comma)))) ||
    !isValidFileBase64(encoded)
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, 'image is not a supported Base64 image')
  }
}

function requireEnvelopeId(value: Record<string, unknown>, key: string, optional = false): void {
  const item = value[key]
  if (optional && item === undefined) return
  if (typeof item !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(item)) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} is invalid`)
  }
}

function validateEventEnvelope(value: unknown, request: boolean): void {
  if (!isRecord(value)) throw new ZToolsError(errorCodes.invalidRequest, 'envelope must be an object')
  rejectUnknownKeys(value, [
    'envelopeId',
    'version',
    'timestamp',
    'type',
    'scope',
    'channel',
    'source',
    'target',
    'payload',
    'correlationId',
    'replyTo',
    'timeout'
  ])
  requireEnvelopeId(value, 'envelopeId')
  if (value.version !== 'v1') throw new ZToolsError(errorCodes.invalidRequest, 'Invalid version')
  if (!Number.isSafeInteger(value.timestamp) || (value.timestamp as number) < 0) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid timestamp')
  }
  requireEventKey(value, 'type')
  const scope = requireString(value, 'scope', { min: 1, max: 64 })
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(scope)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid scope')
  }
  if (value.channel !== undefined) {
    const channel = { channel: value.channel }
    requireEventKey(channel, 'channel')
  }
  if (!isRecord(value.source)) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid source')
  rejectUnknownKeys(value.source, ['kind'])
  requireString(value.source, 'kind', { min: 1, max: 32 })
  if (!isRecord(value.target)) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid target')
  rejectUnknownKeys(value.target, ['broadcast'])
  if (value.target.broadcast !== true) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Only broadcast events are currently supported')
  }
  if (!Object.hasOwn(value, 'payload')) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Missing required payload field')
  }
  requireSerializable(value.payload, 'payload', 256 * 1024)
  requireEnvelopeId(value, 'correlationId', true)
  requireEnvelopeId(value, 'replyTo', true)
  if (value.timeout !== undefined) {
    requireInteger(value, 'timeout', { min: 1, max: MAX_TIMEOUT_MS })
  }
  if (request && value.replyTo !== undefined) {
    throw new ZToolsError(errorCodes.invalidRequest, 'event_request does not allow replyTo')
  }
}

function validateUserSetToken(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, [
    'token',
    'refresh_token',
    'user_id',
    'username',
    'email',
    'expires_at'
  ])
  requireString(params, 'token', { min: 1, max: 16 * 1024 })
  requireString(params, 'refresh_token', { max: 16 * 1024 })
  requireString(params, 'user_id', { min: 1, max: 128 })
  optionalString(params, 'username', 256)
  optionalString(params, 'email', 320)
  optionalString(params, 'expires_at', 64)
  if (typeof params.expires_at === 'string' && params.expires_at !== '' && !Number.isFinite(Date.parse(params.expires_at))) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid expires_at')
  }
}

function validateAnalyticsReport(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['event', 'plugin_id', 'web_version', 'client', 'data', 'user_id'])
  requireString(params, 'event', { min: 1, max: 100 })
  requireString(params, 'plugin_id', { max: 100 })
  requireString(params, 'web_version', { max: 32 })
  optionalString(params, 'client', 32)
  if (Object.hasOwn(params, 'data')) {
    requireSerializable(params.data, 'data', 8 * 1024)
  }
  if (params.user_id !== undefined && params.user_id !== null) {
    if (typeof params.user_id !== 'string' || params.user_id.length > 64) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid user_id', { path: 'user_id' })
    }
  }
}

function validateUpdatePackage(params: Record<string, unknown>, requirePackage: boolean): void {
  rejectUnknownKeys(params, [
    'type', 'version', 'downloadUrl', 'checksum', 'fileSize',
    'minAppVersion', 'maxAppVersion', 'signature', 'publishedAt', 'urgency', 'mode'
  ])
  if (params.type !== undefined && params.type !== 'app' && params.type !== 'web') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid type')
  }
  if (params.urgency !== undefined && params.urgency !== 'normal' && params.urgency !== 'urgent') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid urgency')
  }
  if (params.mode !== undefined && params.mode !== 'deferred' && params.mode !== 'immediate') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid mode')
  }
  const packageKeys = ['version', 'downloadUrl', 'checksum', 'fileSize'] as const
  const suppliedPackageKeys = packageKeys.filter((key) => params[key] !== undefined)
  if (!requirePackage && suppliedPackageKeys.length === 0) return
  if (suppliedPackageKeys.length !== packageKeys.length) {
    throw new ZToolsError(errorCodes.invalidRequest, 'All update package fields must be provided')
  }
  const version = requireString(params, 'version', { min: 1, max: 64 })
  if (!/^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid version format')
  }
  requireHttpUrl(params, 'downloadUrl')
  const checksum = requireString(params, 'checksum', { max: 128 })
  if (checksum !== '' && !/^(?:sha256:)?[a-f0-9]{64}$/i.test(checksum)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'checksum must be empty or a valid SHA-256 hash')
  }
  requireInteger(params, 'fileSize', { min: 0, max: 2 * 1024 * 1024 * 1024 })
  if (params.minAppVersion !== undefined) {
    const minAppVersion = requireString(params, 'minAppVersion', { min: 1, max: 64 })
    if (!/^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(minAppVersion)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid minAppVersion format')
    }
  }
  if (params.maxAppVersion !== undefined) {
    const maxAppVersion = requireString(params, 'maxAppVersion', { min: 1, max: 64 })
    if (!/^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(maxAppVersion)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid maxAppVersion format')
    }
  }
  if (params.signature !== undefined) {
    requireString(params, 'signature', { min: 1, max: 512 })
  }
  if (params.publishedAt !== undefined) {
    requireString(params, 'publishedAt', { min: 1, max: 64 })
  }
}

function validatePrivilegedExecute(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, ['cmd', 'args', 'cwd', 'timeout', 'show'])
  requireString(params, 'cmd', { min: 1, max: 1024 })
  if (params.args !== undefined) {
    requireStringArray(params, 'args', {
      maxItems: 128,
      maxItemLength: 32 * 1024,
      maxBytes: 128 * 1024
    })
  }
  optionalString(params, 'cwd', 32 * 1024)
  if (params.timeout !== undefined) {
    requireInteger(params, 'timeout', { min: 1, max: 120_000 })
  }
  if (params.show !== undefined) requireBoolean(params, 'show')
}

function requireTriggerIdentifier(value: Record<string, unknown>, key: string): string {
  const identifier = requireString(value, key, { min: 1, max: 128 })
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(identifier)) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} has invalid format`)
  }
  return identifier
}

import {
  doubleModifierOf,
  getGlobalHotkeyBlacklistReason,
  isDoubleModifier
} from './hotkey-rules.js'

const ELECTRON_ACCELERATOR_MODIFIERS = new Set([
  'command', 'cmd',
  'control', 'ctrl',
  'commandorcontrol', 'cmdorctrl',
  'alt', 'option', 'altgr', 'shift',
  'super', 'meta'
])

const ELECTRON_ACCELERATOR_KEY_CODES = new Set([
  'plus', 'space', 'tab', 'capslock', 'numlock', 'scrolllock',
  'backspace', 'delete', 'insert', 'return', 'enter',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
  'escape', 'esc', 'volumeup', 'volumedown', 'volumemute',
  'medianexttrack', 'mediaprevioustrack', 'mediastop', 'mediaplaypause',
  'printscreen', 'numdec', 'numadd', 'numsub', 'nummult', 'numdiv'
])

const ELECTRON_ACCELERATOR_PUNCTUATION = new Set([
  ')', '!', '@', '#', '$', '%', '^', '&', '*', '(', ':', ';', '=', '<',
  ',', '_', '-', '>', '.', '?', '/', '~', '`', '{', '}', ']', '[', '|',
  '\\', '"', "'"
])

function isElectronAcceleratorKeyCode(token: string): boolean {
  const keyCode = token.toLowerCase()
  return /^[0-9]$/.test(keyCode) ||
    /^[a-z]$/.test(keyCode) ||
    /^f(?:[1-9]|1[0-9]|2[0-4])$/.test(keyCode) ||
    /^num[0-9]$/.test(keyCode) ||
    ELECTRON_ACCELERATOR_KEY_CODES.has(keyCode) ||
    ELECTRON_ACCELERATOR_PUNCTUATION.has(token)
}

function isStandaloneFunctionKeyToken(token: string): boolean {
  return /^f(?:[1-9]|1[0-9]|2[0-4])$/i.test(token)
}

function canonicalModifierGroup(token: string): string {
  const lower = token.toLowerCase()
  if (lower === 'alt' || lower === 'option' || lower === 'altgr') return 'alt'
  if (lower === 'shift') return 'shift'
  if (lower === 'cmd' || lower === 'command' || lower === 'meta' || lower === 'super') return 'meta'
  if (lower === 'commandorcontrol' || lower === 'cmdorctrl') return 'cmdorctrl'
  if (lower === 'ctrl' || lower === 'control') return 'ctrl'
  return lower
}

/**
 * Checks Electron 43.4.1's accelerator tokens without relying on
 * globalShortcut.register() exceptions, whose wording is not a stable API.
 * 禁止裸单键（仅 F1-F24 豁免）与重复修饰键。
 */
export function isValidElectronAccelerator(value: string): boolean {
  if (value.length === 0 || /[\0-\x20\x7f]/.test(value.replace(/[\t ]/g, ''))) return false

  const tokens = value.split('+').map((token) => token.trim())
  if (tokens.some((token) => token === '')) return false

  let keyCode = ''
  const seenModifiers = new Set<string>()
  for (const token of tokens) {
    if (!token) return false
    const normalized = token.toLowerCase()
    if (ELECTRON_ACCELERATOR_MODIFIERS.has(normalized)) {
      const group = canonicalModifierGroup(normalized)
      if (seenModifiers.has(group)) return false
      seenModifiers.add(group)
      continue
    }
    if (keyCode || !isElectronAcceleratorKeyCode(token)) {
      return false
    }
    keyCode = token
  }
  if (!keyCode) return false
  if (seenModifiers.size === 0 && !isStandaloneFunctionKeyToken(keyCode)) {
    return false
  }
  return true
}

function requireHotkey(value: Record<string, unknown>, key: string): string {
  const hotkey = requireString(value, key, { min: 1, max: 128 }).trim()
  if (isDoubleModifier(hotkey)) {
    if (!doubleModifierOf(hotkey)) {
      throw new ZToolsError(errorCodes.invalidRequest, `${key} has invalid double-tap modifier format`)
    }
    return hotkey
  }
  if (!isValidElectronAccelerator(hotkey)) {
    throw new ZToolsError(errorCodes.invalidRequest, `${key} has invalid Electron accelerator format`)
  }
  const blacklistReason = getGlobalHotkeyBlacklistReason(hotkey)
  if (blacklistReason) {
    throw new ZToolsError(errorCodes.invalidRequest, blacklistReason)
  }
  return hotkey
}

const VALID_MOUSE_HOOK_BUTTONS = new Set(['middle', 'right', 'forward', 'backward'])
const VALID_MOUSE_HOOK_ACTIONS = new Set(['press', 'long'])

function validateMouseHookTriggerConfig(config: Record<string, unknown>): void {
  rejectUnknownKeys(config, ['kind', 'button', 'action', 'longPressMs', 'fullscreenDnd'])
  if (config.kind !== 'mouse') {
    throw new ZToolsError(errorCodes.invalidRequest, 'hook.config.kind must be mouse')
  }
  const button = String(config.button ?? '')
  const action = String(config.action ?? '')
  if (!VALID_MOUSE_HOOK_BUTTONS.has(button)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid mouse trigger button')
  }
  if (!VALID_MOUSE_HOOK_ACTIONS.has(action)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid mouse trigger action')
  }
  if (button === 'right' && action === 'press') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Right mouse button only supports long press to avoid interfering with the system context menu')
  }
  requireInteger(config, 'longPressMs', { min: 200, max: 500 })
  if (config.fullscreenDnd !== undefined) {
    requireBoolean(config, 'fullscreenDnd')
  }
}

function validateTriggerAction(value: unknown): void {
  if (!isRecord(value)) throw new ZToolsError(errorCodes.invalidRequest, 'action must be an object')
  rejectUnknownKeys(value, ['mode', 'target', 'params'])
  if (!['builtin', 'dll', 'script', 'window'].includes(String(value.mode))) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid action.mode')
  }
  requireString(value, 'target', { min: 1, max: 256 })
  if (!isRecord(value.params)) throw new ZToolsError(errorCodes.invalidRequest, 'action.params must be an object')
  requireSerializable(value.params, 'action.params', 64 * 1024)
}

function requireTriggerOwnerIdentifier(params: Record<string, unknown>, key: string): void {
  requirePluginIdentifier(params, key)
}

export const OPEN_PINNED_CUSTOM_TARGET = 'open_pinned_custom' as const
const MAX_PINNED_CUSTOM_KEY_LENGTH = 32_800
const MAX_PINNED_CUSTOM_LABEL_LENGTH = 256

/**
 * 校验 open_pinned_custom 触发器的 pinKey 格式：
 * 仅允许非空、无空字节、长度不超限且以 file: 或 system-tool: 开头并带非空后缀的受控键。
 */
export function isValidPinnedCustomKey(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_PINNED_CUSTOM_KEY_LENGTH ||
    value.includes('\0')
  ) {
    return false
  }
  if (value.startsWith('file:')) {
    return value.slice('file:'.length).trim().length > 0
  }
  if (value.startsWith('system-tool:')) {
    return value.slice('system-tool:'.length).trim().length > 0
  }
  return false
}

function validateTriggerRegister(params: Record<string, unknown>): void {
  rejectUnknownKeys(params, [
    'id',
    'pluginId',
    'type',
    'enabled',
    'config',
    'action',
    'actionMode',
    'actionTarget',
    'actionParams',
    'priority'
  ])
  if (params.id !== undefined) requireTriggerIdentifier(params, 'id')
  if (!['hotkey', 'timer', 'hook', 'clipboard', 'network'].includes(String(params.type))) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid type')
  }
  requireBoolean(params, 'enabled')
  if (!isRecord(params.config)) throw new ZToolsError(errorCodes.invalidRequest, 'config must be an object')
  requireSerializable(params.config, 'config', 64 * 1024)
  if (params.type === 'hotkey') {
    rejectUnknownKeys(params.config, ['key', 'fullscreenDnd'])
    requireHotkey(params.config, 'key')
    if (params.config.fullscreenDnd !== undefined) {
      requireBoolean(params.config, 'fullscreenDnd')
    }
  } else if (params.type === 'hook') {
    validateMouseHookTriggerConfig(params.config)
  }

  const hasNestedAction = params.action !== undefined
  const hasFlatAction = ['actionMode', 'actionTarget', 'actionParams'].some((key) => params[key] !== undefined)
  if (hasNestedAction === hasFlatAction) {
    throw new ZToolsError(errorCodes.invalidRequest, 'action must use either nested or flat format')
  }
  if (hasNestedAction) {
    validateTriggerAction(params.action)
  } else {
    validateTriggerAction({
      mode: params.actionMode,
      target: params.actionTarget,
      params: params.actionParams
    })
  }
  const action = hasNestedAction ? params.action as Record<string, unknown> : {
    mode: params.actionMode, target: params.actionTarget, params: params.actionParams
  }
  if (action.mode === 'builtin') {
    if (action.target === OPEN_PINNED_CUSTOM_TARGET) {
      const actionParams = action.params
      if (!isRecord(actionParams)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'action.params must be an object')
      }
      rejectUnknownKeys(actionParams, ['pinKey', 'label'])
      if (!isValidPinnedCustomKey(actionParams.pinKey)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid open_pinned_custom pinKey', {
          path: 'action.params.pinKey'
        })
      }
      if (actionParams.label !== undefined) {
        if (
          typeof actionParams.label !== 'string' ||
          actionParams.label.length > MAX_PINNED_CUSTOM_LABEL_LENGTH ||
          actionParams.label.includes('\0')
        ) {
          throw new ZToolsError(errorCodes.invalidRequest, 'Invalid open_pinned_custom label', {
            path: 'action.params.label'
          })
        }
      }
    } else if (action.target !== 'toggle_main_window') {
      throw new ZToolsError(errorCodes.invalidRequest, 'Unsupported built-in trigger action')
    }
  }
  requirePluginIdentifier(params, 'pluginId')
  if (params.priority !== undefined) {
    requireInteger(params, 'priority', { min: -1_000_000, max: 1_000_000 })
  }
}

export function validateMethodParams(method: AllowedMethod, params: unknown): void {
  if (!isRecord(params)) throw new ZToolsError(errorCodes.invalidRequest, 'Method parameters must be an object')
  switch (method) {
    case 'app_ready':
      rejectUnknownKeys(params, ['status'])
      if (params.status !== 'initialized') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid app_ready.status')
      }
      return
    case 'diagnostics_get':
      rejectUnknownKeys(params, ['requestIds'])
      if (params.requestIds !== undefined) {
        if (!Array.isArray(params.requestIds) || params.requestIds.length > 64 ||
            params.requestIds.some(value => typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(value))) {
          throw new ZToolsError(errorCodes.invalidRequest, 'Invalid diagnostics_get.requestIds')
        }
      }
      return
    case 'config_get':
      rejectUnknownKeys(params, ['file', 'path', 'default'])
      requireString(params, 'file', { min: 1, max: 64 })
      requireConfigPath(params, 'path')
      requireSerializable(params.default, 'default', 512 * 1024)
      return
    case 'config_set':
      rejectUnknownKeys(params, ['file', 'path', 'value', 'sync_enabled'])
      requireString(params, 'file', { min: 1, max: 64 })
      requireConfigPath(params, 'path')
      requireString(params, 'value', { max: 512 * 1024 })
      if (typeof params.sync_enabled !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid sync_enabled')
      }
      return
    case 'settings_get':
      rejectUnknownKeys(params, ['key'])
      requireConfigPath(params, 'key')
      return
    case 'settings_set':
      rejectUnknownKeys(params, ['key', 'value'])
      requireConfigPath(params, 'key')
      if (!Object.hasOwn(params, 'value') || params.value === undefined) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Missing required value field')
      }
      return
    case 'features_get':
      rejectUnknownKeys(params, ['key'])
      if (params.key !== undefined) {
        requireString(params, 'key', { min: 1, max: 64 })
      }
      return
    case 'features_set':
      rejectUnknownKeys(params, ['key', 'enabled', 'features'])
      if (params.key !== undefined) {
        requireString(params, 'key', { min: 1, max: 64 })
        if (typeof params.enabled !== 'boolean') {
          throw new ZToolsError(errorCodes.invalidRequest, 'enabled must be a boolean')
        }
      }
      if (params.features !== undefined) {
        if (typeof params.features !== 'object' || params.features === null || Array.isArray(params.features)) {
          throw new ZToolsError(errorCodes.invalidRequest, 'features must be an object')
        }
      }
      return
    case 'user_get_info':
    case 'user_logout':
      rejectUnknownKeys(params, [])
      return
    case 'user_set_token':
      validateUserSetToken(params)
      return
    case 'analytics_report':
      validateAnalyticsReport(params)
      return
    case 'plugin_list_get':
      rejectUnknownKeys(params, [])
      return
    case 'plugin_refresh':
      rejectUnknownKeys(params, [])
      return
    case 'plugin_toggle':
      rejectUnknownKeys(params, ['pluginId'])
      requirePluginIdentifier(params, 'pluginId')
      return
    case 'plugin_create_shortcut':
      rejectUnknownKeys(params, ['pluginId'])
      requirePluginIdentifier(params, 'pluginId')
      return
    case 'plugin_refresh_icon':
      rejectUnknownKeys(params, ['pluginId', 'iconUrl'])
      requirePluginIdentifier(params, 'pluginId')
      requireString(params, 'iconUrl', { min: 1, max: 32 * 1024 })
      return
    case 'plugin_open':
      rejectUnknownKeys(params, ['pluginId', 'payload'])
      requirePluginIdentifier(params, 'pluginId')
      if (params.payload !== undefined) {
        if (!isRecord(params.payload)) {
          throw new ZToolsError(errorCodes.invalidRequest, 'payload must be an object')
        }
        requireSerializable(params.payload, 'payload', 64 * 1024)
      }
      return
    case 'plugin_window_close':
      rejectUnknownKeys(params, ['pluginId', 'instanceId'])
      requirePluginIdentifier(params, 'pluginId')
      if (params.instanceId !== undefined) requirePluginInstanceId(params, 'instanceId')
      return
    case 'plugin_uninstall':
      rejectUnknownKeys(params, ['pluginId'])
      requirePluginIdentifier(params, 'pluginId')
      return
    case 'plugin_data_list':
      rejectUnknownKeys(params, ['pluginId'])
      requirePluginIdentifier(params, 'pluginId')
      return
    case 'plugin_data_restore':
      rejectUnknownKeys(params, ['pluginId', 'preservationId', 'assets'])
      requirePluginIdentifier(params, 'pluginId')
      requireString(params, 'preservationId', { min: 1, max: 256 })
      if (!Array.isArray(params.assets) || params.assets.length === 0 || params.assets.length > 256) {
        throw new ZToolsError(errorCodes.invalidRequest, 'assets must contain between 1 and 256 items')
      }
      requireStringArray(params, 'assets', {
        maxItems: 256,
        maxItemLength: 4096,
        maxBytes: 1024 * 1024
      })
      return
    case 'plugin_install_status':
      rejectUnknownKeys(params, ['pluginId', 'operationId'])
      requirePluginIdentifier(params, 'pluginId')
      requireString(params, 'operationId', { min: 1, max: 128 })
      return
    case 'plugin_install':
    case 'plugin_update': {
      rejectUnknownKeys(params, ['pluginId', 'url', 'version', 'checksum', 'fileSize', 'minAppVersion'])
      requirePluginIdentifier(params, 'pluginId')
      requireHttpUrl(params, 'url')
      const version = requireString(params, 'version', { min: 1, max: 64 })
      if (!/^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid version format')
      }
      optionalString(params, 'checksum', 128)
      if (typeof params.checksum === 'string' && params.checksum !== '' && !/^(?:sha256:)?[a-f0-9]{64}$/i.test(params.checksum)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'checksum must be a valid SHA-256 hash')
      }
      optionalString(params, 'minAppVersion', 64)
      if (typeof params.minAppVersion === 'string' && params.minAppVersion !== '' && !/^\d+(?:\.\d+){1,3}$/.test(params.minAppVersion)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'minAppVersion must be a valid 2-to-4-part numeric version')
      }
      requireInteger(params, 'fileSize', { min: 0, max: 100 * 1024 * 1024 })
      return
    }
    case 'update_check':
      rejectUnknownKeys(params, ['source'])
      if (params.source !== 'startup' && params.source !== 'manual') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid source')
      }
      return
    case 'update_get_version':
    case 'system_get_data_root_info':
    case 'system_open_data_root':
    case 'system_relaunch_app':
    case 'update_cancel':
    case 'update_web_status':
    case 'update_web_apply_pending':
    case 'update_web_reset_bundled':
    case 'update_web_confirm_health':
    case 'builtin_restart_explorer':
      rejectUnknownKeys(params, [])
      return
    case 'system_set_data_root':
      rejectUnknownKeys(params, ['path', 'pick'])
      if (params.path !== undefined && params.path !== null && typeof params.path !== 'string') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid path')
      }
      if (params.pick !== undefined && typeof params.pick !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid pick flag')
      }
      return
    case 'update_download_start':
      validateUpdatePackage(params, true)
      return
    case 'update_install_start':
      validateUpdatePackage(params, false)
      return
    case 'privileged_execute':
      validatePrivilegedExecute(params)
      return
    case 'builtin_reg_write':
      rejectUnknownKeys(params, ['path', 'name', 'value', 'view'])
      requireString(params, 'path', { min: 1, max: 4096 })
      requireString(params, 'name', { max: 1024 })
      requireString(params, 'value', { max: 768 * 1024 })
      if (params.view !== 32 && params.view !== 64) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid view')
      }
      return
    case 'builtin_reg_delete':
      rejectUnknownKeys(params, ['path', 'name', 'view'])
      requireString(params, 'path', { min: 1, max: 4096 })
      requireString(params, 'name', { max: 1024 })
      if (params.view !== 32 && params.view !== 64) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid view')
      }
      return
    case 'builtin_file_write':
      rejectUnknownKeys(params, ['path', 'content'])
      requireFilePath(params, 'path')
      requireString(params, 'content', { max: 768 * 1024 })
      return
    case 'trigger_register':
      validateTriggerRegister(params)
      return
    case 'trigger_unregister':
      rejectUnknownKeys(params, ['triggerId'])
      requireTriggerIdentifier(params, 'triggerId')
      return
    case 'trigger_list':
      rejectUnknownKeys(params, ['pluginId'])
      if (params.pluginId !== '') requireTriggerOwnerIdentifier(params, 'pluginId')
      return
    case 'trigger_set_enabled':
      rejectUnknownKeys(params, ['triggerId', 'enabled'])
      requireTriggerIdentifier(params, 'triggerId')
      requireBoolean(params, 'enabled')
      return
    case 'trigger_check_conflict':
      rejectUnknownKeys(params, ['key', 'pluginId', 'excludeTriggerId'])
      requireHotkey(params, 'key')
      if (params.pluginId !== '') requireTriggerOwnerIdentifier(params, 'pluginId')
      if (params.excludeTriggerId !== undefined) requireTriggerIdentifier(params, 'excludeTriggerId')
      return
    case 'system_notify':
      rejectUnknownKeys(params, ['title', 'message', 'modal'])
      requireString(params, 'title', { max: 256 })
      requireString(params, 'message', { min: 1, max: 16 * 1024 })
      requireBoolean(params, 'modal')
      return
    case 'system_set_dark_mode':
      rejectUnknownKeys(params, ['dark'])
      requireBoolean(params, 'dark')
      return
    case 'get_system_info':
    case 'system_get_native_id':
    case 'system_get_app_name':
    case 'system_get_app_version':
    case 'system_get_autostart':
    case 'system_read_current_folder':
    case 'system_read_current_browser_url':
    case 'system_is_dev':
    case 'system_get_platform':
    case 'system_get_runtime_identity':
    case 'system_lock':
    case 'system_sleep':
    case 'system_hibernate':
    case 'system_get_hardware_summary':
    case 'system_get_cpu_usage':
    case 'system_get_memory_usage':
    case 'system_list_volumes':
    case 'system_get_network_stats':
    case 'system_get_battery_status':
    case 'system_reload_hotkeys':
      rejectUnknownKeys(params, [])
      return
    case 'runtime_capability_get': {
      rejectUnknownKeys(params, ['capability'])
      const capability = requireString(params, 'capability', { min: 1, max: 128 })
      if (!isRuntimeCapabilityId(capability)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Unknown runtime capability')
      }
      return
    }
    case 'runtime_capability_request':
    case 'runtime_capability_revoke': {
      rejectUnknownKeys(params, ['capability'])
      const capability = requireString(params, 'capability', { min: 1, max: 128 })
      if (!isRuntimeCapabilityId(capability)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Unknown runtime capability')
      }
      return
    }
    case 'runtime_capability_grants_list':
      rejectUnknownKeys(params, [])
      return
    case 'runtime_capability_grant_revoke':
      rejectUnknownKeys(params, ['grantId'])
      requireString(params, 'grantId', { min: 32, max: 128 })
      return
    case 'system_get_path':
      rejectUnknownKeys(params, ['name'])
      if (![
        'app', 'home', 'appData', 'userData', 'temp', 'desktop',
        'documents', 'downloads', 'music', 'pictures', 'videos', 'cache'
      ].includes(String(params.name))) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid name')
      }
      return
    case 'system_list_common_folders':
      rejectUnknownKeys(params, [])
      return
    case 'system_collect_diagnostic_logs':
      rejectUnknownKeys(params, ['referenceTime'])
      if (params.referenceTime !== undefined) {
        if (typeof params.referenceTime !== 'number' || !Number.isFinite(params.referenceTime) || params.referenceTime < 0) {
          throw new ZToolsError(errorCodes.invalidRequest, 'Invalid referenceTime', { path: 'referenceTime' })
        }
      }
      return
    case 'filesystem_list_persisted_grants':
      rejectUnknownKeys(params, ['pluginId'])
      if (params.pluginId !== undefined) {
        requireString(params, 'pluginId', { min: 1, max: 128 })
      }
      return
    case 'filesystem_clear_persisted_grants':
      rejectUnknownKeys(params, ['pluginId', 'path'])
      if (params.pluginId !== undefined) {
        requireString(params, 'pluginId', { min: 1, max: 128 })
      }
      if (params.path !== undefined) {
        requireFilePath(params, 'path')
      }
      return
    case 'system_get_file_icon':
      rejectUnknownKeys(params, ['filePath'])
      requireFilePath(params, 'filePath')
      return
    case 'system_search_files':
      rejectUnknownKeys(params, ['query', 'limit', 'scope', 'sortBy'])
      requireString(params, 'query', { min: 0, max: 512 })
      if (params.limit !== undefined) {
        requireInteger(params, 'limit', { min: 1, max: 200 })
      }
      if (params.scope !== undefined && (typeof params.scope !== 'string' || !SYSTEM_SEARCH_FILES_SCOPES.includes(params.scope))) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid scope', { path: 'scope' })
      }
      if (params.sortBy !== undefined && (typeof params.sortBy !== 'string' || !SYSTEM_SEARCH_FILES_SORT_BY.includes(params.sortBy))) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid sortBy', { path: 'sortBy' })
      }
      return
    case 'system_shutdown':
      rejectUnknownKeys(params, ['force', 'timeout'])
      requireBoolean(params, 'force')
      requireInteger(params, 'timeout', { min: 0, max: 86_400 })
      return
    case 'system_restart':
    case 'system_logout':
      rejectUnknownKeys(params, ['force'])
      requireBoolean(params, 'force')
      return
    case 'system_prevent_sleep':
      rejectUnknownKeys(params, ['enable'])
      requireBoolean(params, 'enable')
      return
    case 'system_power_session':
      rejectUnknownKeys(params, ['action', 'mode', 'durationMinutes', 'scope'])
      requireString(params, 'action', { min: 1, max: 16 })
      if (!['status', 'start', 'stop', 'toggle'].includes(String(params.action))) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid power session action')
      if (params.mode !== undefined && params.mode !== 'display' && params.mode !== 'system') throw new ZToolsError(errorCodes.invalidRequest, 'Invalid power session mode')
      if (params.scope !== undefined && params.scope !== 'plugin' && params.scope !== 'global') throw new ZToolsError(errorCodes.invalidRequest, 'Invalid power session scope', { path: 'scope' })
      if (params.durationMinutes !== undefined) requireInteger(params, 'durationMinutes', { min: 0, max: 10080 })
      return
    case 'system_power_schedule':
      rejectUnknownKeys(params, ['op', 'action', 'delaySeconds', 'force', 'timeMode'])
      requireString(params, 'op', { min: 1, max: 16 })
      if (!['status', 'schedule', 'cancel'].includes(String(params.op))) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid power schedule operation')
      }
      if (params.op === 'schedule') {
        requireString(params, 'action', { min: 1, max: 16 })
        if (!['shutdown', 'restart', 'lock', 'sleep', 'hibernate'].includes(String(params.action))) {
          throw new ZToolsError(errorCodes.invalidRequest, 'Invalid scheduled power action')
        }
        requireInteger(params, 'delaySeconds', { min: 1, max: 86_400 })
        if (params.force !== undefined) requireBoolean(params, 'force')
        if (params.timeMode !== undefined && params.timeMode !== 'countdown' && params.timeMode !== 'clock') {
          throw new ZToolsError(errorCodes.invalidRequest, 'Invalid power schedule timeMode', { path: 'timeMode' })
        }
      } else {
        if (params.action !== undefined || params.delaySeconds !== undefined || params.force !== undefined || params.timeMode !== undefined) {
          throw new ZToolsError(errorCodes.invalidRequest, 'status and cancel operations do not accept schedule fields')
        }
      }
      return
    case 'system_simulate_key_press':
      rejectUnknownKeys(params, ['key'])
      requireString(params, 'key', { min: 1, max: 64 })
      return
    case 'system_simulate_key_combo':
      rejectUnknownKeys(params, ['keys'])
      requireString(params, 'keys', { min: 1, max: 256 })
      return
    case 'system_simulate_text':
      rejectUnknownKeys(params, ['text'])
      requireString(params, 'text', { min: 1, max: 64 * 1024 })
      return
    case 'system_simulate_mouse_move':
      rejectUnknownKeys(params, ['x', 'y'])
      requireInteger(params, 'x', { min: -1_000_000, max: 1_000_000 })
      requireInteger(params, 'y', { min: -1_000_000, max: 1_000_000 })
      return
    case 'system_simulate_mouse_click': {
      rejectUnknownKeys(params, ['button', 'x', 'y'])
      if (!['left', 'right', 'middle'].includes(String(params.button))) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid button')
      }
      const hasX = params.x !== undefined
      const hasY = params.y !== undefined
      if (hasX !== hasY) throw new ZToolsError(errorCodes.invalidRequest, 'x and y must be provided together')
      if (hasX) {
        requireInteger(params, 'x', { min: -1_000_000, max: 1_000_000 })
        requireInteger(params, 'y', { min: -1_000_000, max: 1_000_000 })
      }
      return
    }
    case 'system_simulate_mouse_wheel':
      rejectUnknownKeys(params, ['delta'])
      requireInteger(params, 'delta', { min: -1_000_000, max: 1_000_000 })
      return
    case 'system_get_disk_usage':
      rejectUnknownKeys(params, ['drive'])
      if (params.drive !== undefined) {
        const drive = requireString(params, 'drive', { min: 1, max: 4096 })
        if (/[\u0000-\u001f\u007f]/.test(drive) || !(/^[A-Za-z]:[\\/]/.test(drive) || drive.startsWith('/'))) {
          throw new ZToolsError(errorCodes.invalidRequest, 'drive must be an absolute volume path')
        }
      }
      return
    case 'system_list_recycle_bin':
      rejectUnknownKeys(params, ['drives'])
      if (params.drives !== undefined) {
        if (!Array.isArray(params.drives) || params.drives.length > 26) {
          throw new ZToolsError(errorCodes.invalidRequest, 'drives must be an array of at most 26 drive letters')
        }
        for (const item of params.drives) {
          if (
            typeof item !== 'string' ||
            item.length < 1 ||
            item.length > 16 ||
            /[\u0000-\u001f\u007f]/.test(item) ||
            !/^(?:\\\\[.?]\\)?[A-Za-z](?::[\\/]?)?$/.test(item.trim())
          ) {
            throw new ZToolsError(errorCodes.invalidRequest, 'drives contains an invalid drive identifier')
          }
        }
      }
      return
    case 'system_restore_recycle_item': {
      rejectUnknownKeys(params, ['restoreToken', 'targetDir', 'fileName'])
      const token = requireString(params, 'restoreToken', { min: 16, max: 128 })
      if (!/^[A-Za-z0-9_-]+$/.test(token)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'restoreToken has invalid format')
      }
      const targetDir = requireString(params, 'targetDir', { min: 1, max: 4096 })
      if (/[\u0000-\u001f\u007f]/.test(targetDir) || targetDir.trim().length === 0) {
        throw new ZToolsError(errorCodes.invalidRequest, 'targetDir is invalid')
      }
      optionalString(params, 'fileName', 255)
      if (typeof params.fileName === 'string' && /[\u0000-\u001f\u007f]/.test(params.fileName)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'fileName contains invalid control characters')
      }
      return
    }
    case 'dllplugin_list':
      rejectUnknownKeys(params, [])
      return
    case 'dllplugin_call':
    case 'dllplugin_call_async':
    case 'dllplugin_call_with_callback':
      validateDllPluginCall(params)
      return
    case 'dllplugin_query_task':
    case 'dllplugin_cancel_task':
      rejectUnknownKeys(params, ['plugin', 'taskId'])
      requirePluginIdentifier(params, 'plugin')
      requireDllTaskId(params)
      return
    case 'dllplugin_clear_callback_task':
      rejectUnknownKeys(params, ['taskId'])
      requireDllTaskId(params)
      return
    case 'window_open':
      rejectUnknownKeys(params, ['url', 'handoff'])
      requireString(params, 'url', { min: 1, max: 2048 })
      if (params.handoff !== undefined) validatePopoutHandoff(params.handoff)
      return
    case 'window_redirect':
      rejectUnknownKeys(params, ['url'])
      requireString(params, 'url', { min: 1, max: 2048 })
      return
    case 'window_popout_handoff_take':
      rejectUnknownKeys(params, ['handoffId'])
      requirePopoutHandoffId(params, 'handoffId')
      return
    case 'window_close':
    case 'window_minimize':
    case 'window_maximize':
    case 'window_fullscreen_toggle':
    case 'window_drag':
    case 'window_hide':
    case 'window_show':
    case 'pluginwin_hide':
    case 'pluginwin_show':
    case 'pluginwin_minimize':
    case 'pluginwin_restore':
    case 'window_out_plugin':
    case 'window_get_bounds':
    case 'window_hide_tooltip':
    case 'window_toggle_devtools':
      rejectUnknownKeys(params, [])
      return
    case 'window_set_height':
      rejectUnknownKeys(params, ['height'])
      requireInteger(params, 'height', { min: 1, max: 8192 })
      return
    case 'window_show_open_dialog':
      validateDialogParams(params, 'open')
      return
    case 'window_show_save_dialog':
      validateDialogParams(params, 'save')
      return
    case 'window_show_select_folder_dialog':
      validateDialogParams(params, 'folder')
      return
    case 'window_set_size':
      rejectUnknownKeys(params, ['width', 'height', 'animate'])
      requireInteger(params, 'width', { min: 1, max: 8192 })
      requireInteger(params, 'height', { min: 1, max: 8192 })
      requireBoolean(params, 'animate')
      return
    case 'window_set_opacity':
      rejectUnknownKeys(params, ['opacity'])
      if (typeof params.opacity !== 'number' || !Number.isFinite(params.opacity) || params.opacity < 0 || params.opacity > 1) {
        throw new ZToolsError(errorCodes.invalidRequest, 'opacity is out of range')
      }
      return
    case 'window_set_always_on_top':
      rejectUnknownKeys(params, ['alwaysOnTop'])
      requireBoolean(params, 'alwaysOnTop')
      return
    case 'window_show_tooltip':
      rejectUnknownKeys(params, ['text'])
      requireString(params, 'text', { min: 1, max: 1024 })
      return
    case 'window_show_record_bar':
      rejectUnknownKeys(params, ['duration', 'taskId'])
      if (params.duration !== undefined && (typeof params.duration !== 'number' || !Number.isFinite(params.duration) || params.duration < 0)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'duration must be a non-negative number')
      }
      if (params.taskId !== undefined && (typeof params.taskId !== 'string' || params.taskId.length > 256)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid taskId')
      }
      return
    case 'window_update_record_bar':
      rejectUnknownKeys(params, ['duration', 'status'])
      if (params.duration !== undefined && (typeof params.duration !== 'number' || !Number.isFinite(params.duration) || params.duration < 0)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'duration must be a non-negative number')
      }
      if (params.status !== undefined && typeof params.status !== 'string') {
        throw new ZToolsError(errorCodes.invalidRequest, 'status must be a string')
      }
      return
    case 'window_hide_record_bar':
      rejectUnknownKeys(params, [])
      return
    case 'ui_close_confirm_result':
      rejectUnknownKeys(params, ['confirmed', 'doNotAskAgain', 'action'])
      requireBoolean(params, 'confirmed')
      requireBoolean(params, 'doNotAskAgain')
      if (params.action !== 'exit' && params.action !== 'minimize' && params.action !== 'cancel') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid action')
      }
      return
    case 'event_subscribe':
    case 'event_unsubscribe':
      rejectUnknownKeys(params, ['key'])
      requireEventKey(params, 'key')
      return
    case 'event_publish':
    case 'event_request':
      rejectUnknownKeys(params, ['envelope'])
      validateEventEnvelope(params.envelope, method === 'event_request')
      return
    case 'network_http_request':
      validateNetworkRequest(params)
      return
    case 'network_http_download':
      validateNetworkTransfer(params, false)
      return
    case 'network_http_upload':
      validateNetworkTransfer(params, true)
      return
    case 'network_set_cookie':
      validateNetworkCookie(params)
      return
    case 'network_get_cookie':
      rejectUnknownKeys(params, ['url'])
      requireHttpUrl(params, 'url')
      return
    case 'network_clear_cookies':
      rejectUnknownKeys(params, [])
      return
    case 'network_set_proxy':
      validateNetworkProxy(params)
      return
    case 'filesystem_read_file':
      validateFileRead(params)
      return
    case 'filesystem_write_file':
      validateFileWrite(params)
      return
    case 'filesystem_read_cache':
      validateFileCache(params, false)
      return
    case 'filesystem_write_cache':
      validateFileCache(params, true)
      return
    case 'filesystem_read_file_chunk':
      validateFileReadChunk(params)
      return
    case 'filesystem_read_cache_chunk':
      validateFileCacheReadChunk(params)
      return
    case 'filesystem_write_file_start':
      validateFileWriteStart(params)
      return
    case 'filesystem_write_cache_start':
      validateFileCacheWriteStart(params)
      return
    case 'filesystem_write_file_chunk':
    case 'filesystem_write_cache_chunk':
      validateFileWriteChunk(params)
      return
    case 'filesystem_write_file_end':
    case 'filesystem_write_cache_end':
    case 'filesystem_write_file_cancel':
    case 'filesystem_write_cache_cancel':
      validateFileWriteHandle(params)
      return
    case 'filesystem_delete_file':
    case 'filesystem_file_exists':
    case 'filesystem_get_file_size':
    case 'filesystem_create_directory':
    case 'filesystem_delete_directory':
    case 'filesystem_directory_exists':
    case 'filesystem_get_directory_contents':
    case 'filesystem_set_current_directory':
    case 'filesystem_get_full_path':
    case 'filesystem_get_file_name':
    case 'filesystem_get_extension':
    case 'filesystem_get_parent_directory':
      rejectUnknownKeys(params, ['path'])
      requireFilePath(params, 'path')
      return
    case 'filesystem_copy_file':
    case 'filesystem_move_file':
    case 'filesystem_move_file_no_replace':
      rejectUnknownKeys(params, ['sourcePath', 'destPath'])
      requireFilePath(params, 'sourcePath')
      requireFilePath(params, 'destPath')
      return
    case 'filesystem_get_current_directory':
      rejectUnknownKeys(params, [])
      return
    case 'filesystem_find_files':
    case 'filesystem_find_directories':
      rejectUnknownKeys(params, ['path', 'pattern'])
      requireFilePath(params, 'path')
      requireString(params, 'pattern', { min: 1, max: 256 })
      if (/[\\/\0]/.test(String(params.pattern))) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid pattern')
      }
      return
    case 'filesystem_combine_path':
      rejectUnknownKeys(params, ['path1', 'path2'])
      requireFilePath(params, 'path1')
      requireFilePath(params, 'path2')
      return
    case 'shell_open_path':
    case 'shell_trash_item':
    case 'shell_show_item_in_folder':
      rejectUnknownKeys(params, ['fullPath'])
      requireFilePath(params, 'fullPath')
      return
    case 'shell_open_external':
      rejectUnknownKeys(params, ['url'])
      requireHttpUrl(params, 'url')
      return
    case 'shell_beep':
    case 'process_list_ports':
      rejectUnknownKeys(params, [])
      return
    case 'process_list':
      rejectUnknownKeys(params, ['limit'])
      return
    case 'shell_exec':
      rejectUnknownKeys(params, ['command'])
      requireString(params, 'command', { min: 1, max: 32 * 1024 })
      return
    case 'process_info':
    case 'process_get_window':
      rejectUnknownKeys(params, ['pid'])
      requireInteger(params, 'pid', { min: 1, max: 0xffff_ffff })
      return
    case 'process_exists':
      rejectUnknownKeys(params, ['nameOrPid'])
      requireString(params, 'nameOrPid', { min: 1, max: 260 })
      return
    case 'process_find':
      rejectUnknownKeys(params, ['name'])
      requireString(params, 'name', { min: 1, max: 260 })
      return
    case 'process_start':
      validateProcessStart(params)
      return
    case 'process_kill':
      rejectUnknownKeys(params, ['pid', 'force'])
      requireInteger(params, 'pid', { min: 1, max: 0xffff_ffff })
      requireBoolean(params, 'force')
      return
    case 'process_terminate_pid':
      rejectUnknownKeys(params, ['pid', 'mode', 'tree', 'timeoutMs', 'expectedName'])
      // 0/1（launchd/init）与负数（进程组）一律拒绝
      requireInteger(params, 'pid', { min: 2, max: 0xffff_ffff })
      if (params.mode !== 'graceful' && params.mode !== 'force') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid mode', { path: 'mode' })
      }
      if (params.tree !== undefined) requireBoolean(params, 'tree')
      if (params.timeoutMs !== undefined) {
        requireInteger(params, 'timeoutMs', {
          min: PROCESS_TERMINATE_MIN_TIMEOUT_MS,
          max: PROCESS_TERMINATE_MAX_TIMEOUT_MS
        })
      }
      if (params.expectedName !== undefined) {
        const expectedName = requireString(params, 'expectedName', { min: 1, max: 260 })
        if (expectedName.includes('\0')) {
          throw new ZToolsError(errorCodes.invalidRequest, 'Invalid expectedName', { path: 'expectedName' })
        }
      }
      return
    case 'declarative_session_open':
      rejectUnknownKeys(params, ['pluginId', 'featureCode'])
      requireString(params, 'pluginId', { min: 1, max: 128 })
      optionalString(params, 'featureCode', 128)
      return
    case 'declarative_session_close':
      rejectUnknownKeys(params, ['sessionId'])
      if (!DECLARATIVE_SESSION_ID_PATTERN.test(requireString(params, 'sessionId', { min: 1, max: 64 }))) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid sessionId', { path: 'sessionId' })
      }
      return
    case 'process_kill_by_name':
      rejectUnknownKeys(params, ['name', 'force'])
      const processName = requireString(params, 'name', { min: 1, max: 260 })
      if (/[\\/\0]/.test(processName)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'name must be a process name')
      }
      requireBoolean(params, 'force')
      return
    case 'system_set_autostart':
      rejectUnknownKeys(params, ['enabled'])
      requireBoolean(params, 'enabled')
      return
    case 'process_wait':
      rejectUnknownKeys(params, ['pid', 'timeout'])
      requireInteger(params, 'pid', { min: 1, max: 0xffff_ffff })
      requireInteger(params, 'timeout', { min: 0, max: 120_000 })
      return
    case 'process_run_ffmpeg':
      rejectUnknownKeys(params, ['args'])
      requireStringArray(params, 'args', {
        maxItems: 256,
        maxItemLength: 32 * 1024,
        maxBytes: 128 * 1024
      })
      return
    case 'screen_capture':
      rejectUnknownKeys(params, ['rect'])
      if (params.rect !== undefined) validateScreenRect(params.rect, 'rect')
      return
    case 'screen_get_cursor_pos':
    case 'screen_get_primary_display':
    case 'screen_get_all_displays':
    case 'clipboard_read_text':
    case 'clipboard_read_image':
    case 'clipboard_read_files':
    case 'clipboard_clear':
      rejectUnknownKeys(params, [])
      return
    case 'db_put':
      validateDatabasePut(params)
      return
    case 'db_compare_and_set':
      rejectUnknownKeys(params, ['plugin_id', 'key', 'expectedValue', 'value'])
      requireDatabasePluginId(params)
      requireDatabaseKey(params)
      if (params.expectedValue !== null) requireString(params, 'expectedValue', { max: 4 * 1024 * 1024 })
      requireString(params, 'value', { max: 4 * 1024 * 1024 })
      return
    case 'db_get':
      rejectUnknownKeys(params, ['plugin_id', 'key', 'is_base64'])
      requireDatabasePluginId(params)
      requireDatabaseKey(params)
      if (params.is_base64 !== undefined && typeof params.is_base64 !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid is_base64')
      }
      return
    case 'db_delete':
    case 'db_exists':
    case 'db_get_secure':
      rejectUnknownKeys(params, ['plugin_id', 'key'])
      requireDatabasePluginId(params)
      requireDatabaseKey(params)
      return
    case 'db_query':
      rejectUnknownKeys(params, ['plugin_id', 'prefix', 'limit'])
      requireDatabasePluginId(params)
      if (requireString(params, 'prefix', { max: 8192 }).includes('\0')) {
        throw new ZToolsError(errorCodes.invalidRequest, 'prefix contains null characters')
      }
      requireInteger(params, 'limit', { min: 0, max: 10_000 })
      return
    case 'db_batch':
      validateDatabaseBatch(params)
      return
    case 'db_put_secure':
      rejectUnknownKeys(params, ['plugin_id', 'key', 'value'])
      requireDatabasePluginId(params)
      requireDatabaseKey(params)
      requireString(params, 'value', { max: 1024 * 1024 })
      return
    case 'credential_v1_status':
      rejectUnknownKeys(params, [])
      return
    case 'credential_v1_get':
    case 'credential_v1_delete':
      rejectUnknownKeys(params, ['key'])
      requireCredentialKey(params)
      return
    case 'credential_v1_compare_and_set':
      rejectUnknownKeys(params, ['key', 'value', 'expectedValue'])
      requireCredentialKey(params)
      requireString(params, 'value', { max: 64 * 1024 })
      if (params.expectedValue !== null) requireString(params, 'expectedValue', { max: 64 * 1024 })
      return
    case 'credential_v1_set':
      rejectUnknownKeys(params, ['key', 'value', 'ifAbsent'])
      requireCredentialKey(params)
      requireString(params, 'value', { max: 64 * 1024 })
      if (params.ifAbsent !== undefined) requireBoolean(params, 'ifAbsent')
      return
    case 'db_compact':
      rejectUnknownKeys(params, ['plugin_id'])
      requireDatabasePluginId(params)
      return
    case 'screen_get_display_nearest':
      rejectUnknownKeys(params, ['point'])
      validateScreenPoint(params.point, 'point')
      return
    case 'screen_get_display_matching':
      rejectUnknownKeys(params, ['rect'])
      validateScreenRect(params.rect, 'rect')
      return
    case 'clipboard_copy_text':
    case 'clipboard_hide_and_paste_text':
      validateClipboardText(params)
      return
    case 'clipboard_copy_image':
    case 'clipboard_hide_and_paste_image':
      validateClipboardImage(params)
      return
    case 'clipboard_copy_file':
    case 'clipboard_hide_and_paste_file':
      rejectUnknownKeys(params, ['filePath'])
      requireFilePath(params, 'filePath')
      return
    case 'clipboard_copy_files':
      rejectUnknownKeys(params, ['filePaths'])
      requireStringArray(params, 'filePaths', {
        maxItems: 256,
        maxItemLength: 32 * 1024,
        maxBytes: 128 * 1024
      })
      if ((params.filePaths as string[]).length === 0) {
        throw new ZToolsError(errorCodes.invalidRequest, 'filePaths cannot be empty')
      }
      return
    case 'clipboard_hide_and_type':
      rejectUnknownKeys(params, ['text'])
      requireString(params, 'text', { min: 1, max: 256 * 1024 })
      return
    case 'plugin_revoke':
      rejectUnknownKeys(params, ['pluginId', 'revoked', 'reason'])
      requireString(params, 'pluginId', { min: 1, max: 64 })
      if (typeof params.revoked !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'revoked must be a boolean')
      }
      if (params.reason !== undefined) {
        requireString(params, 'reason', { min: 1, max: 512 })
      }
      return
    case 'clipboard_history_query':
      rejectUnknownKeys(params, ['search', 'format', 'pinnedOnly', 'limit', 'offset'])
      optionalString(params, 'search', 1024)
      optionalString(params, 'format', 64)
      if (params.pinnedOnly !== undefined && typeof params.pinnedOnly !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'pinnedOnly must be a boolean', { path: 'pinnedOnly' })
      }
      if (params.limit !== undefined) {
        requireInteger(params, 'limit', { min: 0, max: 1000 })
      }
      if (params.offset !== undefined) {
        requireInteger(params, 'offset', { min: 0, max: 1_000_000 })
      }
      return
    case 'clipboard_history_restore':
      rejectUnknownKeys(params, ['id', 'paste'])
      requireString(params, 'id', { min: 1, max: 64 })
      if (params.paste !== undefined && typeof params.paste !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'paste must be a boolean')
      }
      return
    case 'clipboard_history_toggle_pin':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 64 })
      return
    case 'clipboard_history_delete':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 64 })
      return
    case 'clipboard_history_clear_unpinned':
    case 'clipboard_history_paste_sequential':
    case 'clipboard_history_reset_sequence':
      rejectUnknownKeys(params, [])
      return
    case 'snippets_list':
      rejectUnknownKeys(params, ['query'])
      return
    case 'snippets_create':
    case 'snippets_update':
      return
    case 'snippets_delete':
    case 'snippets_toggle':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 64 })
      return
    case 'snippets_match_and_expand':
      rejectUnknownKeys(params, ['typedText', 'clipboardContent'])
      requireString(params, 'typedText', { min: 1, max: 1024 })
      optionalString(params, 'clipboardContent', 64 * 1024)
      return
    case 'snippets_import':
      rejectUnknownKeys(params, ['snippets'])
      if (typeof params.snippets === 'string') {
        if (Buffer.byteLength(params.snippets, 'utf8') > 2 * 1024 * 1024) {
          throw new ZToolsError(errorCodes.invalidRequest, 'snippets exceeds size limit', { path: 'snippets' })
        }
      } else if (Array.isArray(params.snippets)) {
        if (params.snippets.length > 5000) {
          throw new ZToolsError(errorCodes.invalidRequest, 'snippets exceeds item limit', { path: 'snippets' })
        }
      } else {
        throw new ZToolsError(errorCodes.invalidRequest, 'snippets must be a JSON string or array', { path: 'snippets' })
      }
      return
    case 'snippets_export':
      rejectUnknownKeys(params, [])
      return
    case 'filesearch_query': {
      rejectUnknownKeys(params, ['query', 'limit', 'offset', 'contentType', 'typeFilter', 'kind', 'sortBy', 'includeHidden', 'pathPrefix'])
      const obj = typeof params === 'object' && params !== null
        ? (params as Record<string, unknown>)
        : {}
      if ('query' in obj && obj.query !== undefined) {
        requireString(params, 'query', { min: 0, max: 1024 })
      }
      if ('limit' in obj && obj.limit !== undefined) {
        requireInteger(params, 'limit', { min: 1, max: 500 })
      }
      if ('offset' in obj && obj.offset !== undefined) {
        requireInteger(params, 'offset', { min: 0, max: 5000 })
      }
      if ('contentType' in obj && obj.contentType !== undefined) {
        if (typeof obj.contentType === 'number') {
          requireInteger(params, 'contentType', { min: 0, max: 65535 })
        } else {
          requireString(params, 'contentType', { min: 1, max: 32 })
        }
      }
      if ('typeFilter' in obj && obj.typeFilter !== undefined) {
        requireString(params, 'typeFilter', { min: 1, max: 32 })
      }
      if ('kind' in obj && obj.kind !== undefined) {
        requireString(params, 'kind', { min: 1, max: 16 })
      }
      if ('sortBy' in obj && obj.sortBy !== undefined) {
        requireString(params, 'sortBy', { min: 1, max: 32 })
      }
      if ('includeHidden' in obj && obj.includeHidden !== undefined) {
        requireBoolean(params, 'includeHidden')
      }
      if ('pathPrefix' in obj && obj.pathPrefix !== undefined) {
        requireString(params, 'pathPrefix', { min: 0, max: 1024 })
      }
      return
    }
    case 'filesearch_open':
    case 'filesearch_reveal':
    case 'filesearch_sha256':
    case 'filesearch_quick_look': {
      rejectUnknownKeys(params, ['path', 'fullPath'])
      const obj = typeof params === 'object' && params !== null
        ? (params as Record<string, unknown>)
        : {}
      if ('path' in obj && obj.path !== undefined) {
        requireString(params, 'path', { min: 1, max: 4096 })
      } else {
        requireString(params, 'fullPath', { min: 1, max: 4096 })
      }
      return
    }
    case 'window_manage_action':
      rejectUnknownKeys(params, ['action'])
      requireString(params, 'action', { min: 1, max: 64 })
      return
    case 'window_manage_list_actions':
      rejectUnknownKeys(params, [])
      return
    case 'developer_create_extension':
      return
    case 'developer_import_extension':
      rejectUnknownKeys(params, ['path'])
      requireString(params, 'path', { min: 1, max: 4096 })
      return
    case 'developer_list_extensions':
      rejectUnknownKeys(params, ['search'])
      return
    case 'developer_toggle_extension':
      rejectUnknownKeys(params, ['id', 'enabled'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'developer_remove_extension':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'developer_diagnostics':
      rejectUnknownKeys(params, [])
      return
    case 'mcp_install_server': {
      rejectUnknownKeys(params, [
        'name',
        'title',
        'description',
        'mentionName',
        'icon',
        'transportType',
        'command',
        'args',
        'env',
        'url',
        'apiKey',
        'headers'
      ])
      requireString(params, 'name', { min: 1, max: 128 })
      optionalString(params, 'title', 256)
      optionalString(params, 'description', 1024)
      optionalString(params, 'mentionName', 128)
      optionalString(params, 'icon', 256)
      optionalString(params, 'command', 1024)
      optionalString(params, 'url', 2048)
      optionalString(params, 'apiKey', 4096)
      if (
        params.transportType !== undefined &&
        params.transportType !== 'stdio' &&
        params.transportType !== 'sse' &&
        params.transportType !== 'in-memory'
      ) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid transportType', { path: 'transportType' })
      }
      if (params.args !== undefined) {
        if (
          !Array.isArray(params.args) ||
          params.args.length > 64 ||
          params.args.some((item) => typeof item !== 'string' || item.length > 4096)
        ) {
          throw new ZToolsError(errorCodes.invalidRequest, 'Invalid args', { path: 'args' })
        }
      }
      for (const mapKey of ['env', 'headers'] as const) {
        const rawMap = params[mapKey]
        if (rawMap === undefined) continue
        if (!isRecord(rawMap)) {
          throw new ZToolsError(errorCodes.invalidRequest, `${mapKey} must be a string record`, { path: mapKey })
        }
        const entries = Object.entries(rawMap)
        if (
          entries.length > 64 ||
          entries.some(([k, v]) => k.length < 1 || k.length > 128 || typeof v !== 'string' || v.length > 8192)
        ) {
          throw new ZToolsError(errorCodes.invalidRequest, `${mapKey} contains invalid entries`, { path: mapKey })
        }
      }
      if (typeof params.url === 'string' && params.url.trim() !== '') {
        let parsed: URL
        try {
          parsed = new URL(params.url.trim())
        } catch {
          throw new ZToolsError(errorCodes.invalidRequest, 'Invalid url', { path: 'url' })
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new ZToolsError(errorCodes.invalidRequest, 'url must use http or https protocol', { path: 'url' })
        }
      }
      return
    }
    case 'mcp_manage_servers':
      rejectUnknownKeys(params, ['search'])
      return
    case 'mcp_toggle_server':
      rejectUnknownKeys(params, ['id', 'enabled'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'mcp_remove_server':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'focus_start':
      rejectUnknownKeys(params, ['title', 'categoryId', 'durationMinutes', 'mode'])
      if (params.title !== undefined) requireString(params, 'title', { min: 1, max: 300 })
      if (params.categoryId !== undefined) requireString(params, 'categoryId', { min: 1, max: 128 })
      if (params.durationMinutes !== undefined && (typeof params.durationMinutes !== 'number' || !Number.isFinite(params.durationMinutes) || params.durationMinutes < 1 || params.durationMinutes > 1440)) throw new ZToolsError(errorCodes.invalidRequest, 'durationMinutes must be between 1 and 1440 minutes')
      if (params.mode !== undefined && params.mode !== 'single' && params.mode !== 'pomodoro') throw new ZToolsError(errorCodes.invalidRequest, 'Invalid mode')
      return
    case 'focus_toggle':
    case 'focus_pause':
    case 'focus_resume':
    case 'focus_complete':
    case 'focus_cancel':
    case 'focus_get_current':
    case 'focus_get_stats':
      rejectUnknownKeys(params, [])
      return
    case 'focus_list_categories':
      rejectUnknownKeys(params, ['search'])
      return
    case 'focus_create_category':
      return
    case 'screen_awareness_selected_text':
    case 'screen_awareness_screen':
    case 'screen_awareness_focused_window':
      rejectUnknownKeys(params, [])
      return
    case 'screen_awareness_screen_area':
      rejectUnknownKeys(params, ['rect'])
      return
    case 'dictation_start':
    case 'dictation_finish':
      return
    case 'dictation_cancel':
    case 'dictation_get_last':
    case 'dictation_list_words':
      rejectUnknownKeys(params, [])
      return
    case 'dictation_search':
      rejectUnknownKeys(params, ['query', 'limit'])
      return
    case 'dictation_add_word':
      rejectUnknownKeys(params, ['word'])
      requireString(params, 'word', { min: 1, max: 128 })
      return
    case 'calendar_create_event':
      optionalString(params, 'calendarName', 64)
      optionalString(params, 'conferenceUrl', 2048)
      return
    case 'calendar_upcoming_events':
      rejectUnknownKeys(params, ['withinHours', 'scope'])
      return
    case 'calendar_list_events':
      // scope 是旧版插件会带的字段，宿主忽略
      rejectUnknownKeys(params, ['scope', 'search', 'startTime', 'endTime', 'limit', 'order'])
      validateCalendarQuery(params)
      if (params.limit !== undefined) requireInteger(params, 'limit', { min: 1, max: 1000 })
      if (params.order !== undefined && params.order !== 'asc' && params.order !== 'desc') {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid order', { path: 'order' })
      }
      return
    case 'calendar_count_events':
      rejectUnknownKeys(params, ['scope', 'search', 'startTime', 'endTime'])
      validateCalendarQuery(params)
      return
    case 'calendar_delete_event':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'calendar_export_ics':
      rejectUnknownKeys(params, ['events', 'eventIds'])
      if (params.eventIds !== undefined) {
        requireStringArray(params, 'eventIds', { maxItems: 1000, maxItemLength: 128, maxBytes: 128 * 1000 })
      }
      return
    case 'navigation_list_windows':
      rejectUnknownKeys(params, ['search', 'query'])
      return
    case 'navigation_activate_window':
    case 'navigation_close_window':
      rejectUnknownKeys(params, ['hwnd', 'handle', 'id', 'windowId'])
      return
    case 'navigation_search_menu_items':
      rejectUnknownKeys(params, ['search', 'query'])
      return
    case 'navigation_click_menu_item':
      rejectUnknownKeys(params, ['id', 'appName', 'path'])
      return
    case 'web_search':
      rejectUnknownKeys(params, ['engine', 'query', 'url'])
      if (params.query !== undefined) {
        requireString(params, 'query', { min: 0, max: 4096 })
      }
      return
    case 'url_quick_open':
      rejectUnknownKeys(params, ['url'])
      requireString(params, 'url', { min: 1, max: 4096 })
      return
    case 'browser_get_active_tab':
      rejectUnknownKeys(params, [])
      return
    case 'contacts_list':
      rejectUnknownKeys(params, ['search', 'query', 'limit'])
      return
    case 'contacts_create':
      return
    case 'contacts_delete':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'games_list':
      rejectUnknownKeys(params, ['search'])
      return
    case 'games_launch':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'typing_get_challenges':
      rejectUnknownKeys(params, [])
      return
    case 'typing_evaluate':
      rejectUnknownKeys(params, ['challengeId', 'typedText', 'elapsedSeconds'])
      return
    case 'game_2048_create':
      rejectUnknownKeys(params, [])
      return
    case 'game_2048_move':
      rejectUnknownKeys(params, ['state', 'direction'])
      return
    case 'debug_sample_memory':
      rejectUnknownKeys(params, [])
      return
    case 'debug_create_clipboard_history':
      rejectUnknownKeys(params, ['count'])
      return
    case 'emoji_search':
      rejectUnknownKeys(params, ['query', 'category', 'skinTone', 'limit'])
      return
    case 'emoji_record_usage':
      rejectUnknownKeys(params, ['char'])
      requireString(params, 'char', { min: 1, max: 32 })
      return
    case 'emoji_toggle_favorite':
      rejectUnknownKeys(params, ['char'])
      requireString(params, 'char', { min: 1, max: 32 })
      return
    case 'emoji_get_recents':
      rejectUnknownKeys(params, [])
      return
    case 'emoji_get_favorites':
      rejectUnknownKeys(params, [])
      return
    case 'translator_translate':
      rejectUnknownKeys(params, ['text', 'sourceLanguage', 'targetLanguage'])
      requireString(params, 'text', { min: 1, max: 65536 })
      return
    case 'translator_detect_language':
      rejectUnknownKeys(params, ['text'])
      requireString(params, 'text', { min: 1, max: 65536 })
      return
    case 'translator_get_history':
      rejectUnknownKeys(params, [])
      return
    case 'notes_list':
      rejectUnknownKeys(params, ['search', 'includeTrash', 'onlyTrash', 'tag', 'pinnedFirst', 'limit'])
      return
    case 'notes_get':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'notes_save':
      rejectUnknownKeys(params, ['id', 'title', 'content', 'pinned', 'color', 'tags'])
      return
    case 'notes_delete':
      rejectUnknownKeys(params, ['id', 'permanent'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'notes_restore':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'notes_toggle_pin':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'notes_count':
      rejectUnknownKeys(params, [])
      return
    case 'windows_run_search':
      rejectUnknownKeys(params, ['query'])
      return
    case 'windows_run_execute':
      rejectUnknownKeys(params, ['command', 'args', 'runAsAdmin', 'shell', 'workingDirectory'])
      requireString(params, 'command', { min: 1, max: 2048 })
      return
    case 'windows_run_register_alias':
      rejectUnknownKeys(params, ['alias', 'command', 'description', 'descriptionZh', 'runAsAdminByDefault'])
      requireString(params, 'alias', { min: 1, max: 64 })
      requireString(params, 'command', { min: 1, max: 2048 })
      return
    case 'windows_run_remove_alias':
      rejectUnknownKeys(params, ['alias'])
      requireString(params, 'alias', { min: 1, max: 64 })
      return
    case 'taskbar_toggle':
      rejectUnknownKeys(params, [])
      return
    case 'taskbar_show':
      rejectUnknownKeys(params, [])
      return
    case 'taskbar_hide':
      rejectUnknownKeys(params, [])
      return
    case 'taskbar_status':
      rejectUnknownKeys(params, [])
      return
    case 'taskbar_set_dock_position':
      rejectUnknownKeys(params, ['edge', 'position'])
      return
    case 'taskbar_restart_dock':
      rejectUnknownKeys(params, [])
      return
    case 'screenshots_scan':
      rejectUnknownKeys(params, ['query', 'limit', 'pinnedFirst', 'forceRefresh'])
      return
    case 'screenshots_thumbnail':
      rejectUnknownKeys(params, ['filePaths', 'maxSize'])
      requireStringArray(params, 'filePaths', {
        maxItems: 50,
        maxItemLength: 4096,
        maxBytes: 256 * 1024
      })
      if (params.maxSize !== undefined) {
        requireInteger(params, 'maxSize', { min: 32, max: 256 })
      }
      return
    case 'screenshots_paste_latest':
      rejectUnknownKeys(params, [])
      return
    case 'screenshots_toggle_pin':
      rejectUnknownKeys(params, ['filePath'])
      requireScreenshotPath(params)
      return
    case 'screenshots_delete':
      rejectUnknownKeys(params, ['filePath', 'permanent'])
      requireScreenshotPath(params)
      return
    case 'applications_list':
      rejectUnknownKeys(params, ['query', 'includeSystemComponents', 'forceRefresh'])
      return
    case 'applications_uninstall':
      rejectUnknownKeys(params, ['command', 'id', 'appId', 'bundleId', 'path', 'leftoverPaths'])
      requireString(params, 'command', { min: 1, max: 4096 })
      return
    case 'dictionary_lookup':
      rejectUnknownKeys(params, ['word'])
      requireString(params, 'word', { min: 1, max: 256 })
      return
    case 'dictionary_suggestions':
      rejectUnknownKeys(params, ['prefix', 'limit'])
      requireString(params, 'prefix', { min: 1, max: 256 })
      return
    case 'dictionary_toggle_favorite':
      rejectUnknownKeys(params, ['word'])
      requireString(params, 'word', { min: 1, max: 256 })
      return
    case 'dictionary_get_favorites':
      rejectUnknownKeys(params, [])
      return
    case 'dictionary_get_history':
      rejectUnknownKeys(params, [])
      return
    case 'dictionary_speak':
      rejectUnknownKeys(params, ['word', 'language', 'text'])
      requireString(params, 'word', { min: 1, max: 4096 })
      return
    case 'system_execute_action':
      rejectUnknownKeys(params, ['actionKey', 'action', 'volume', 'level', 'muted', 'params'])
      return
    case 'shortcuts_list':
      rejectUnknownKeys(params, [])
      return
    case 'shortcuts_run':
      rejectUnknownKeys(params, ['name', 'input'])
      requireString(params, 'name', { min: 1, max: 512 })
      return
    case 'shortcuts_view':
      rejectUnknownKeys(params, ['name'])
      requireString(params, 'name', { min: 1, max: 512 })
      return
    case 'folder_sync':
      validateFolderSyncRequest(params)
      return
    case 'folder_sync_cancel':
      rejectUnknownKeys(params, ['operationId'])
      requireString(params, 'operationId', { min: 1, max: 100 })
      return
    case 'recent_projects':
      validateRecentProjectsRequest(params)
      return
    case 'startup_manager':
      validateStartupRequest(params)
      return
    case 'browser_bookmarks_scan':
    case 'browser_bookmarks_cancel':
      validateBookmarkRequest(params)
      return
    case 'browser_bookmarks_mutate':
      validateBookmarkMutateRequest(params)
      return
    case 'downloads_manager':
      validateDownloadsManagerRequest(params)
      return
    case 'image_ocr':
      validateImageOcrRequest(params)
      return
    case 'formula_ocr':
      validateFormulaOcrRequest(params)
      return
    case 'docker_manager':
      validateDockerRequest(params)
      return
    case 'environment_manager':
      validateEnvironmentRequest(params)
      return
    case 'network_speedtest':
      validateSpeedtestRequest(params)
      return
    case 'lan_network':
      validateLanRequest(params)
      return
    case 'hotkey_probe':
      parseHotkeyProbeRequest(params)
      return
    case 'hosts_manager':
      validateHostsRequest(params)
      return
    case 'file_unlock':
      validateFileUnlockRequest(params)
      return
    case 'dns_benchmark':
      validateDnsRequest(params)
      return
    case 'network_adapter':
      validateNetworkAdapterRequest(params)
      return
    case 'context_menu':
      validateContextMenuRequest(params)
      return
    case 'keyboard_lock':
      validateKeyboardLockRequest(params)
      return
    case 'font_manager':
      validateFontRequest(params)
      return
    case 'font_manager_cancel':
      rejectUnknownKeys(params, ['operationId'])
      requireString(params, 'operationId', { min: 1, max: 100 })
      return
    case 'media_metadata':
      validateMediaMetadataParams(params)
      return
    case 'media_metadata_cancel':
      rejectUnknownKeys(params, ['operationId'])
      requireString(params, 'operationId', { min: 1, max: 100 })
      return
    case 'office_document':
      validateOfficeParams(params)
      return
    case 'markdown_document':
      validateMarkdownParams(params)
      return
    case 'monitor_control':
      validateMonitorRequest(params)
      return
    case 'ssh_proxy':
      validateSshProxyRequest(params)
      return
    case 'tls_inspect':
      validateTlsInspectRequest(params)
      return
    case 'office_cancel':
      rejectUnknownKeys(params, ['operationId'])
      requireString(params, 'operationId', { min: 1, max: 100 })
      return
    case 'audio_get_devices':
      rejectUnknownKeys(params, [])
      return
    case 'audio_set_default_device':
    case 'audio_set_volume':
    case 'audio_toggle_mute': {
      const allowed = method === 'audio_set_default_device' ? ['id', 'name', 'idOrName', 'type'] : method === 'audio_set_volume' ? ['id', 'volume', 'type'] : ['id', 'muted', 'type']
      rejectUnknownKeys(params, allowed)
      for (const key of ['id', 'name', 'idOrName']) {
        if (params[key] !== undefined) {
          const identity = requireString(params, key, { min: 1, max: 1024 })
          if (identity.includes('\0')) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid audio device identifier')
        }
      }
      if (params.type !== undefined && params.type !== 'input' && params.type !== 'output') throw new ZToolsError(errorCodes.invalidRequest, 'Invalid audio direction')
      if (method === 'audio_set_default_device' && params.id === undefined && params.name === undefined && params.idOrName === undefined) throw new ZToolsError(errorCodes.invalidRequest, 'Missing audio device identifier')
      if (method === 'audio_set_volume' && (typeof params.volume !== 'number' || !Number.isFinite(params.volume) || params.volume < 0 || params.volume > 100)) throw new ZToolsError(errorCodes.invalidRequest, 'volume must be between 0 and 100')
      if (params.muted !== undefined) requireBoolean(params, 'muted')
      return
    }
    case 'wifi_get_profiles':
      rejectUnknownKeys(params, ['interfaceName', 'forceRefresh'])
      return
    case 'wifi_get_password':
      rejectUnknownKeys(params, ['ssid'])
      requireString(params, 'ssid', { min: 1, max: 256 })
      return
    case 'brew_exec':
      rejectUnknownKeys(params, ['action', 'pkg', 'cask', 'query'])
      requireString(params, 'action', { min: 1, max: 32 })
      return
    case 'script_commands_list':
      rejectUnknownKeys(params, ['query', 'search'])
      return
    case 'script_commands_execute':
      rejectUnknownKeys(params, ['id', 'commandId', 'scriptPath', 'filePath', 'args', 'timeoutMs'])
      return
    case 'script_commands_create':
      rejectUnknownKeys(params, ['title', 'mode', 'template', 'language', 'packageName', 'description', 'sourceCode'])
      requireString(params, 'title', { min: 1, max: 256 })
      return
    case 'script_commands_reload':
      rejectUnknownKeys(params, [])
      return
    case 'tool_runtime_capabilities':
      rejectUnknownKeys(params, [])
      return
    case 'tool_runtime_ensure':
      rejectUnknownKeys(params, ['primitiveId'])
      requireString(params, 'primitiveId', { min: 1, max: 128 })
      return
    case 'tool_task_cancel':
      rejectUnknownKeys(params, ['taskId'])
      requireString(params, 'taskId', { min: 1, max: 128 })
      return
    case 'tool_commonlibs_list':
      rejectUnknownKeys(params, [])
      return
    case 'tool_commonlibs_clean':
      rejectUnknownKeys(params, ['toolId', 'runGc'])
      if (params.toolId !== undefined) requireString(params, 'toolId', { min: 1, max: 128 })
      if (params.runGc !== undefined) requireBoolean(params, 'runGc')
      return
    case 'browser_history_query':
      validateBrowserHistoryQuery(params)
      return
    case 'browser_history_cancel':
      validateBrowserHistoryCancel(params)
      return
    case 'browser_history_mutate':
      validateBrowserHistoryMutate(params)
      return
    case 'tool_media_probe':
      rejectUnknownKeys(params, ['inputs'])
      return
    case 'tool_media_transcode_run':
      rejectUnknownKeys(params, [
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
      return
    case 'tool_media_capture_sources':
      rejectUnknownKeys(params, ['includeScreens', 'includeWindows'])
      return
    case 'tool_media_capture_start':
      rejectUnknownKeys(params, [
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
      return
    case 'tool_media_capture_stop':
      rejectUnknownKeys(params, ['taskId'])
      requireString(params, 'taskId', { min: 1, max: 128 })
      return
    case 'tool_media_capture_pause':
    case 'tool_media_capture_resume':
      rejectUnknownKeys(params, ['taskId'])
      requireString(params, 'taskId', { min: 1, max: 128 })
      return
    case 'tool_media_capture_status':
      rejectUnknownKeys(params, ['taskId'])
      if (params.taskId !== undefined) requireString(params, 'taskId', { min: 1, max: 128 })
      return
    case 'tool_archive_list':
      rejectUnknownKeys(params, ['archive', 'password'])
      return
    case 'tool_archive_extract':
      rejectUnknownKeys(params, ['taskId', 'archive', 'outputDir', 'password', 'overwrite', 'entries'])
      return
    case 'tool_archive_create':
      rejectUnknownKeys(params, [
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
      if (params.excludeSensitive !== undefined && typeof params.excludeSensitive !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'excludeSensitive must be a boolean', { path: 'excludeSensitive' })
      }
      return
    case 'tool_document_pdf_inspect':
      rejectUnknownKeys(params, ['input', 'password', 'extractText', 'maxTextPages'])
      return
    case 'tool_document_pdf_transform':
      rejectUnknownKeys(params, [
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
      return
    case 'tool_document_pdf_render':
      rejectUnknownKeys(params, ['taskId', 'input', 'outputDir', 'pages', 'dpi', 'format', 'password'])
      return
    case 'tool_image_inspect':
      rejectUnknownKeys(params, ['inputs'])
      return
    case 'tool_image_process':
      rejectUnknownKeys(params, [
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
      return
    case 'tool_download_stream_probe':
      rejectUnknownKeys(params, ['url', 'timeoutMs'])
      requireString(params, 'url', { min: 1, max: 4096 })
      return
    case 'tool_download_stream_run':
      rejectUnknownKeys(params, [
        'taskId',
        'url',
        'outputDir',
        'fileName',
        'trackId',
        'preferAudioOnly',
        'audioFormat',
        'mergeContainer',
        'maxRateBytesPerSec',
        'timeoutMs',
        'overwrite'
      ])
      requireString(params, 'url', { min: 1, max: 4096 })
      return
    case 'tool_download_transfer_add':
      rejectUnknownKeys(params, [
        'taskId',
        'url',
        'outputDir',
        'fileName',
        'maxConnections',
        'maxRateBytesPerSec',
        'overwrite',
        'expectedSha256'
      ])
      requireString(params, 'url', { min: 1, max: 4096 })
      return
    case 'tool_download_transfer_pause':
    case 'tool_download_transfer_resume':
    case 'tool_download_transfer_cancel':
      rejectUnknownKeys(params, ['taskId'])
      requireString(params, 'taskId', { min: 1, max: 128 })
      return
    case 'tool_download_transfer_status':
      rejectUnknownKeys(params, ['taskId'])
      if (params.taskId !== undefined) requireString(params, 'taskId', { min: 1, max: 128 })
      return
    case 'screen_pick_color':
      rejectUnknownKeys(params, ['restoreWindow'])
      if (params.restoreWindow !== undefined && typeof params.restoreWindow !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'restoreWindow must be a boolean')
      }
      return
    case 'screen_select_region':
      rejectUnknownKeys(params, ['restoreWindow', 'autoFinishOnSelect'])
      if (params.restoreWindow !== undefined && typeof params.restoreWindow !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'restoreWindow must be a boolean', { path: 'restoreWindow' })
      }
      if (params.autoFinishOnSelect !== undefined && typeof params.autoFinishOnSelect !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'autoFinishOnSelect must be a boolean', { path: 'autoFinishOnSelect' })
      }
      return
    case 'screen_capture_region': {
      rejectUnknownKeys(params, [
        'restoreWindow',
        'saveToFile',
        'copyToClipboard',
        'showToolbar',
        'autoFinishOnSelect',
        'allowResize',
        'allowAnnotate',
        'allowPin',
        'allowOcr',
        'tools',
        'returnDataUrl'
      ])
      const booleanKeys = [
        'restoreWindow',
        'saveToFile',
        'copyToClipboard',
        'showToolbar',
        'autoFinishOnSelect',
        'allowResize',
        'allowAnnotate',
        'allowPin',
        'allowOcr',
        'returnDataUrl'
      ] as const
      for (const key of booleanKeys) {
        if (params[key] !== undefined && typeof params[key] !== 'boolean') {
          throw new ZToolsError(errorCodes.invalidRequest, `${key} must be a boolean`, { path: key })
        }
      }
      if (params.tools !== undefined) {
        const allowedTools = new Set<string>(SCREEN_CAPTURE_ANNOTATION_TOOL_IDS)
        if (
          !Array.isArray(params.tools) ||
          params.tools.length === 0 ||
          params.tools.length > 16 ||
          params.tools.some((item) => typeof item !== 'string' || !allowedTools.has(item))
        ) {
          throw new ZToolsError(
            errorCodes.invalidRequest,
            'tools must be a non-empty array (<= 16) of valid annotation tool IDs',
            { path: 'tools' }
          )
        }
      }
      return
    }
    case 'screen_pin_image': {
      rejectUnknownKeys(params, ['path', 'dataUrl', 'rect', 'opacity'])
      const hasPath = params.path !== undefined
      const hasDataUrl = params.dataUrl !== undefined
      if (hasPath === hasDataUrl) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Exactly one of path or dataUrl must be provided')
      }
      if (hasPath) {
        const rawPath = requireString(params, 'path', { min: 1, max: 32 * 1024 })
        if (!rawPath.trim() || rawPath.includes('\0')) {
          throw new ZToolsError(errorCodes.invalidRequest, 'path is invalid', { path: 'path' })
        }
      }
      if (hasDataUrl) {
        const rawDataUrl = requireString(params, 'dataUrl', { min: 1, max: 24 * 1024 * 1024 })
        if (!rawDataUrl.trim()) {
          throw new ZToolsError(errorCodes.invalidRequest, 'dataUrl is invalid', { path: 'dataUrl' })
        }
      }
      if (params.rect !== undefined) {
        validateScreenRect(params.rect, 'rect')
      }
      if (
        params.opacity !== undefined &&
        (typeof params.opacity !== 'number' || !Number.isFinite(params.opacity) || params.opacity < 0.25 || params.opacity > 1)
      ) {
        throw new ZToolsError(errorCodes.invalidRequest, 'opacity must be a finite number in [0.25, 1]', { path: 'opacity' })
      }
      return
    }
    case 'screen_close_pinned_images': {
      rejectUnknownKeys(params, ['pinId'])
      if (params.pinId !== undefined) {
        const pinId = requireString(params, 'pinId', { min: 1, max: 128 })
        if (!pinId.trim()) {
          throw new ZToolsError(errorCodes.invalidRequest, 'pinId is invalid', { path: 'pinId' })
        }
      }
      return
    }
    case 'hud_show':
      rejectUnknownKeys(params, ['message', 'icon', 'durationMs'])
      requireString(params, 'message', { min: 1, max: 1000 })
      if (params.icon !== undefined) requireString(params, 'icon', { min: 1, max: 128 })
      if (params.durationMs !== undefined && (typeof params.durationMs !== 'number' || !Number.isFinite(params.durationMs) || params.durationMs <= 0 || params.durationMs > 10_000)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'durationMs must be a positive number <= 10000')
      }
      return
    case 'translator_translate_selected':
      rejectUnknownKeys(params, ['selectedText', 'sourceLanguage', 'targetLanguage', 'engine', 'interactive', 'hideWindow', 'restoreWindow', 'timeoutMs'])
      if (params.selectedText !== undefined) requireString(params, 'selectedText', { min: 0, max: 50_000 })
      if (params.sourceLanguage !== undefined) requireString(params, 'sourceLanguage', { min: 1, max: 32 })
      if (params.targetLanguage !== undefined) requireString(params, 'targetLanguage', { min: 1, max: 32 })
      if (params.engine !== undefined) requireString(params, 'engine', { min: 1, max: 16 })
      if (params.interactive !== undefined && typeof params.interactive !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'interactive must be a boolean')
      }
      if (params.hideWindow !== undefined && typeof params.hideWindow !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'hideWindow must be a boolean')
      }
      if (params.restoreWindow !== undefined && typeof params.restoreWindow !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'restoreWindow must be a boolean')
      }
      if (params.timeoutMs !== undefined && (typeof params.timeoutMs !== 'number' || !Number.isFinite(params.timeoutMs) || params.timeoutMs < 500 || params.timeoutMs > 180_000)) {
        throw new ZToolsError(errorCodes.invalidRequest, 'timeoutMs must be a finite number between 500 and 180000')
      }
      return
    case 'translator_get_config':
      rejectUnknownKeys(params, [])
      return
    case 'translator_set_config': {
      rejectUnknownKeys(params, ['mode', 'enableOnline', 'onlineEndpoint', 'ai'])
      if (params.mode !== undefined) {
        if (!['auto', 'online', 'ai', 'offline'].includes(String(params.mode))) {
          throw new ZToolsError(errorCodes.invalidRequest, 'mode must be auto, online, ai, or offline')
        }
      }
      if (params.enableOnline !== undefined && typeof params.enableOnline !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'enableOnline must be a boolean')
      }
      if (params.onlineEndpoint !== undefined) {
        requireString(params, 'onlineEndpoint', { min: 1, max: 1024 })
        if (!/^https?:\/\//i.test(String(params.onlineEndpoint))) {
          throw new ZToolsError(errorCodes.invalidRequest, 'onlineEndpoint must start with http:// or https://')
        }
      }
      if (params.ai !== undefined && params.ai !== null) {
        if (typeof params.ai !== 'object' || Array.isArray(params.ai)) {
          throw new ZToolsError(errorCodes.invalidRequest, 'ai must be an object or null')
        }
        const aiObj = params.ai as Record<string, unknown>
        rejectUnknownKeys(aiObj, ['baseUrl', 'apiKey', 'model'])
        if (aiObj.baseUrl !== undefined) {
          requireString(aiObj, 'baseUrl', { min: 1, max: 1024 })
          if (!/^https?:\/\//i.test(String(aiObj.baseUrl))) {
            throw new ZToolsError(errorCodes.invalidRequest, 'ai.baseUrl must start with http:// or https://')
          }
        }
        if (aiObj.model !== undefined) {
          requireString(aiObj, 'model', { min: 1, max: 256 })
        }
        if (aiObj.apiKey !== undefined) {
          requireString(aiObj, 'apiKey', { min: 0, max: 1024 })
        }
      }
      return
    }
    case 'translator_show_quick_popup':
      rejectUnknownKeys(params, ['selectedText', 'targetLanguage', 'sourceLanguage', 'engine'])
      if (params.selectedText !== undefined) requireString(params, 'selectedText', { min: 0, max: 50_000 })
      if (params.targetLanguage !== undefined) requireString(params, 'targetLanguage', { min: 1, max: 32 })
      if (params.sourceLanguage !== undefined) requireString(params, 'sourceLanguage', { min: 1, max: 32 })
      if (params.engine !== undefined) requireString(params, 'engine', { min: 1, max: 16 })
      return
    case 'clipboard_stack_status':
    case 'clipboard_stack_list':
    case 'clipboard_stack_pop_and_paste':
    case 'clipboard_stack_clear':
    case 'system_cancel_shutdown':
    case 'system_toggle_dark_mode':
      rejectUnknownKeys(params, [])
      return
    case 'clipboard_stack_toggle_recording':
      rejectUnknownKeys(params, ['enabled'])
      if (params.enabled !== undefined && typeof params.enabled !== 'boolean') {
        throw new ZToolsError(errorCodes.invalidRequest, 'enabled must be a boolean')
      }
      return
    case 'clipboard_stack_push':
      rejectUnknownKeys(params, ['text', 'source'])
      requireString(params, 'text', { min: 1, max: 100_000 })
      if (params.source !== undefined) requireString(params, 'source', { min: 1, max: 32 })
      return
    case 'clipboard_stack_remove':
      rejectUnknownKeys(params, ['id'])
      requireString(params, 'id', { min: 1, max: 128 })
      return
    case 'clipboard_stack_set_order':
      rejectUnknownKeys(params, ['order'])
      if (params.order !== 'fifo' && params.order !== 'lifo') {
        throw new ZToolsError(errorCodes.invalidRequest, 'order must be fifo or lifo')
      }
      return
    case 'shell_open_terminal':
      rejectUnknownKeys(params, ['path', 'cwd', 'fullPath'])
      if (params.path !== undefined) requireString(params, 'path', { min: 1, max: 4096 })
      if (params.cwd !== undefined) requireString(params, 'cwd', { min: 1, max: 4096 })
      if (params.fullPath !== undefined) requireString(params, 'fullPath', { min: 1, max: 4096 })
      return
    default: {
      const exhaustive: never = method
      throw new ZToolsError(errorCodes.methodNotFound, `Unknown method: ${String(exhaustive)}`)
    }
  }
}
