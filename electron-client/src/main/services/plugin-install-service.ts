import { pinnedLibraryMetadataSource, resolvePinnedLibraryChecksum, type LibraryMetadataSource } from './library-integrity-pins.js'
import { verifyWindowsPluginNativeFiles } from './plugin-native-file-integrity.js'
import {
  directoryHasPeOrTrustFiles,
  type WindowsNativeTrustInstallVerifier
} from './native-trust-verifier.js'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import yauzl, { type Entry } from 'yauzl'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type { PluginInstallParams, PluginKeyParams } from '../../contracts/method-params.js'
import { selectSdkApiLane, validateSdkApiHostMaximum, type SdkApiLane } from '../../contracts/sdk-api-lane.js'
import { SDK_HOST_MAXIMUM_CONTRACT_VERSION } from '../../contracts/protocol-versions.js'
import {
  resolvePluginRuntimeTarget,
  type PluginRuntimeIdentity,
  type PluginNativeComponent,
  type MacNativeCatalogLookup,
  type ResolvedPluginRuntimeTarget
} from './plugin-runtime-target-resolver.js'
import {
  PluginDataRecoveryService,
  type PluginDataRecoveryResult,
  type PreservedPluginDataSnapshot
} from './plugin-data-recovery-service.js'
import { isCommonPluginRoot } from './common-plugin-registry.js'
import { resolvePluginCategoryIds } from '../i18n/plugin-i18n.js'
import { PluginStateService } from './plugin-state-service.js'
import { resolveNormalizedRuntimePlatformAndArch } from '../platform/runtime-architecture.js'

const PLUGIN_ARCHIVE_LIMIT = 100 * 1024 * 1024
const LIBRARY_ARCHIVE_LIMIT = 500 * 1024 * 1024
const PLUGIN_EXPANDED_LIMIT = 512 * 1024 * 1024
const LIBRARY_EXPANDED_LIMIT = 2 * 1024 * 1024 * 1024
const ENTRY_EXPANDED_LIMIT = 1024 * 1024 * 1024
const MAX_ARCHIVE_ENTRIES = 20_000
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_METADATA_BYTES = 64 * 1024
const DOWNLOAD_TIMEOUT_MS = 120_000
const METADATA_TIMEOUT_MS = 15_000
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const VERSION_PATTERN = /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/
const SHA256_PATTERN = /^(?:sha256:)?([a-f0-9]{64})$/i
const WINDOWS_DEVICE_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

type InstallState = 'running' | 'stopping' | 'stopped'
type TransactionKind = 'plugin' | 'library'

interface EventPublisher {
  publishHostToMain(type: string, payload: unknown): { success: true; delivered: number }
}

interface TransactionJournal {
  version: 1
  kind: TransactionKind
  id: string
  backupName: string
}

export interface PluginManifest extends Record<string, unknown> {
  id: string
  name: string
  version: string
  entry: string
  dllloader: string
  requireAdmin: boolean
  commonLibs: string[]
}

export interface PluginManifestRuntimeMetadata {
  readonly sdkApiLane: SdkApiLane
  readonly macNativeComponents?: readonly PluginNativeComponent[]
  /** 仅 Windows 普通权限官方签名原生插件：经 native 公钥离线验签后的 CommonLibs 逻辑工具 ID 列表 */
  readonly signedCommonLibs?: readonly string[]
}

interface LibraryMetadata {
  libId: string
  downloadUrl: string
  fileSize: number
  checksum: string
}

type VerifiedPluginInstallParams = Omit<PluginInstallParams, 'checksum'> & { checksum: string }

interface ActiveOperation {
  operationId: string
  controller: AbortController
  promise: Promise<void>
}

interface InstallResult {
  pluginId: string
  operationId: string
  success: boolean
  isUpdate: boolean
  version?: string
  errorCode?: string
  error?: string
}

export interface SignedCommonLibProvisionProgress {
  readonly toolId: string
  readonly stage: string
  readonly transferredBytes?: number
  readonly totalBytes?: number
  readonly percent?: number
  readonly attempt?: number
  readonly maxAttempts?: number
}

export type EnsureSignedCommonLibFn = (
  toolId: string,
  signal?: AbortSignal,
  onProgress?: (progress: SignedCommonLibProvisionProgress) => void
) => Promise<void>

export interface PluginInstallServiceOptions {
  preparePluginReplace?: (manifest: PluginManifest, signal: AbortSignal) => Promise<() => void>
  fetchImpl?: typeof fetch
  /** 公共库元数据来源（由主进程版本提供）；不传时只用内置完整性锚点，不请求任何后台 */
  libraryMetadata?: LibraryMetadataSource
  /** 安装/更新 Windows 普通权限官方签名原生插件时，预拉取并离线验签 CommonLibs V2 工具池 */
  ensureSignedCommonLib?: EnsureSignedCommonLibFn
  renameImpl?: typeof fs.rename
  runtimeTarget?: PluginRuntimeIdentity
  /** 宿主版本号（用于构造请求 User-Agent） */
  appVersion?: string
  /** 当前进程是否运行在 ARM64 转译环境（来自 Electron app.runningUnderARM64Translation） */
  runningUnderARM64Translation?: boolean | null
  hostMaximumSdkContractVersion?: number
  referenceRuntimeReady?: () => boolean
  macNativeCatalogLookup?: MacNativeCatalogLookup
  /** Windows 安装期原生 DLL 签名信任校验器（生产主进程在 Windows 下强制注入） */
  nativeTrustVerifier?: WindowsNativeTrustInstallVerifier
  state?: PluginStateService
  analytics?: (event: 'plugin_install' | 'plugin_updatecomplete' | 'plugin_uninstall', pluginId: string, data?: unknown) => void
  /** 仅非打包开发态生效：允许展示并运行本地数据目录中已预置的 draft 草稿插件 */
  allowDevDrafts?: boolean
}

export interface PluginDirectoryProvider {
  withPluginDirectory<T>(
    pluginId: string,
    action: (manifest: PluginManifest, pluginRoot: string) => Promise<T>
  ): Promise<T>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

function validateIdentifier(value: string, label: string): void {
  if (
    !PLUGIN_ID_PATTERN.test(value) ||
    value.endsWith('.') ||
    WINDOWS_DEVICE_PATTERN.test(value)
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, `Invalid ${label} format`)
  }
}

function normalizeChecksum(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ZToolsError(errorCodes.pluginIntegrity, 'Package is missing a valid SHA-256 checksum')
  }
  const match = SHA256_PATTERN.exec(value.trim())
  if (!match?.[1]) {
    throw new ZToolsError(errorCodes.pluginIntegrity, 'Package is missing a valid SHA-256 checksum')
  }
  return match[1].toLowerCase()
}

export async function verifyArchiveSha256(
  archivePath: string,
  expectedChecksum: string,
  signal?: AbortSignal
): Promise<string> {
  const normalizedExpected = normalizeChecksum(expectedChecksum)
  const hash = createHash('sha256')
  let handle: fs.FileHandle | undefined
  try {
    handle = await fs.open(archivePath, 'r')
    const buffer = Buffer.alloc(64 * 1024)
    while (true) {
      if (signal) requireNotAborted(signal)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined)
    }
  }
  const digest = hash.digest('hex').toLowerCase()
  if (digest !== normalizedExpected) {
    await fs.rm(archivePath, { force: true }).catch(() => undefined)
    throw new ZToolsError(
      errorCodes.checksumMismatch,
      `CHECKSUM_MISMATCH: Package SHA-256 verification failed (expected: ${normalizedExpected}, actual: ${digest})`
    )
  }
  return digest
}

function requireNotAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  if (signal.reason === errorCodes.appStopping) {
    throw new ZToolsError(errorCodes.appStopping, 'Application is shutting down')
  }
  throw new ZToolsError(errorCodes.callerDestroyed, 'Plugin operation cancelled')
}

function operationError(error: unknown): { code: string; message: string } {
  if (error instanceof ZToolsError) {
    const code = typeof error.details?.errorCode === 'string' && error.details.errorCode !== ''
      ? error.details.errorCode
      : error.code
    return { code, message: error.message }
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return { code: errorCodes.callerDestroyed, message: 'Plugin operation cancelled' }
  }
  return { code: errorCodes.internalError, message: 'Plugin operation failed' }
}

function filesystemErrorCode(error: unknown): string {
  return isRecord(error) && typeof error.code === 'string' ? error.code : ''
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function validateRemoteUrl(source: string): URL {
  let url: URL
  try {
    url = new URL(source)
  } catch {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid download URL')
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1'
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new ZToolsError(errorCodes.permissionDenied, 'Plugin download only allows HTTPS or local test URLs')
  }
  return url
}

function validateArchivePath(fileName: string, reservedName?: string): string[] {
  if (fileName.length === 0 || fileName.length > 32 * 1024 || fileName.includes('\0') || fileName.includes('\\')) {
    throw new ZToolsError(errorCodes.pluginPackageInvalid, 'ZIP archive contains an invalid path')
  }
  const normalized = fileName.endsWith('/') ? fileName.slice(0, -1) : fileName
  const segments = normalized.split('/')
  if (
    normalized === '' ||
    path.posix.isAbsolute(normalized) ||
    segments.some((segment) =>
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      segment.includes(':') ||
      segment.endsWith('.') ||
      segment.endsWith(' ') ||
      WINDOWS_DEVICE_PATTERN.test(segment)
    ) ||
    (reservedName !== undefined && normalized.toLowerCase() === reservedName.toLowerCase())
  ) {
    throw new ZToolsError(errorCodes.pluginPackageInvalid, 'ZIP archive contains an unsafe path')
  }
  return segments
}

function isSymlink(entry: Entry): boolean {
  const hostSystem = entry.versionMadeBy >>> 8
  const unixMode = entry.externalFileAttributes >>> 16
  return hostSystem === 3 && (unixMode & 0o170000) === 0o120000
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

export class PluginInstallService implements PluginDirectoryProvider {
  readonly #pluginRoot: string
  readonly #pluginDataRoot: string
  readonly #libraryRoot: string
  readonly #workRoot: string
  readonly #dataRecovery: PluginDataRecoveryService
  readonly #fetch: typeof fetch
  readonly #libraryMetadata: LibraryMetadataSource
  readonly #ensureSignedCommonLib: EnsureSignedCommonLibFn | undefined
  readonly #rename: typeof fs.rename
  readonly #preparePluginReplace: PluginInstallServiceOptions['preparePluginReplace']
  readonly #runtimeTarget: PluginRuntimeIdentity
  readonly #appVersion: string
  readonly #userAgent: string
  readonly #hostMaximumSdkContractVersion: SdkApiLane
  readonly #referenceRuntimeReady: () => boolean
  readonly #macNativeCatalogLookup: MacNativeCatalogLookup | undefined
  readonly #nativeTrustVerifier: WindowsNativeTrustInstallVerifier | undefined
  readonly #pluginState: PluginStateService
  readonly #analytics: PluginInstallServiceOptions['analytics']
  readonly #allowDevDrafts: boolean
  readonly #operations = new Map<string, ActiveOperation>()
  readonly #installResults = new Map<string, { result: InstallResult; completedAt: number }>()
  readonly #pluginLocks = new Set<string>()
  readonly #pluginReaders = new Map<string, number>()
  readonly #maintenanceOperations = new Set<Promise<void>>()
  readonly #libraryOperations = new Map<string, Promise<void>>()
  readonly #ready: Promise<void>
  #state: InstallState = 'running'
  #stopPromise: Promise<void> | undefined

  constructor(
    dataRoot: string,
    private readonly events: EventPublisher,
    options: PluginInstallServiceOptions = {}
  ) {
    this.#pluginRoot = path.join(dataRoot, 'Plugins')
    this.#pluginDataRoot = path.join(dataRoot, 'PluginData')
    this.#libraryRoot = path.join(dataRoot, 'Libraries')
    this.#workRoot = path.join(dataRoot, '.electron-installer')
    this.#dataRecovery = new PluginDataRecoveryService(dataRoot)
    this.#fetch = options.fetchImpl ?? fetch
    this.#libraryMetadata = options.libraryMetadata ?? pinnedLibraryMetadataSource
    this.#ensureSignedCommonLib = options.ensureSignedCommonLib
    this.#rename = options.renameImpl ?? fs.rename
    this.#preparePluginReplace = options.preparePluginReplace
    this.#hostMaximumSdkContractVersion = validateSdkApiHostMaximum(
      options.hostMaximumSdkContractVersion ?? SDK_HOST_MAXIMUM_CONTRACT_VERSION
    )
    this.#referenceRuntimeReady = options.referenceRuntimeReady ?? (() => false)
    this.#macNativeCatalogLookup = options.macNativeCatalogLookup
    this.#nativeTrustVerifier = options.nativeTrustVerifier
    this.#runtimeTarget = options.runtimeTarget ?? {
      platform: process.platform,
      runtime: 'electron',
      arch: process.arch
    }
    this.#appVersion = (options.appVersion ?? '').trim().replace(/^v/i, '')
    const userAgentVersion = this.#appVersion || '0.0.0'
    const { platform, arch } = resolveNormalizedRuntimePlatformAndArch({
      platform: this.#runtimeTarget.platform,
      processArch: this.#runtimeTarget.arch,
      runningUnderARM64Translation: options.runningUnderARM64Translation ?? null,
      processorArchitecture: process.env.PROCESSOR_ARCHITECTURE,
      processorArchitew6432: process.env.PROCESSOR_ARCHITEW6432
    })
    this.#userAgent = `ZTools-Electron/${userAgentVersion} (${platform}; ${arch})`
    this.#pluginState = options.state ?? new PluginStateService(dataRoot)
    this.#analytics = options.analytics
    this.#allowDevDrafts = options.allowDevDrafts === true
    this.#ready = this.#initialize()
    void this.#ready.catch(() => undefined)
  }

  async list(): Promise<{ success: true; data: Record<string, unknown>[] }> {
    await this.#ready
    this.#requireRunning()
    const data: Record<string, unknown>[] = []
    const stateDocument = await this.#pluginState.readAll()
    const entries = await fs.readdir(this.#pluginRoot, { withFileTypes: true })
    for (const entry of entries.slice(0, 1000)) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      if (isCommonPluginRoot(entry.name)) continue
      try {
        const manifest = await this.#readManifest(path.join(this.#pluginRoot, entry.name), entry.name)
        const storedState = Object.keys(stateDocument)
          .find((key) => key.toLowerCase() === manifest.id.toLowerCase())
        const stateValue = storedState !== undefined && isRecord(stateDocument[storedState])
          ? stateDocument[storedState]
          : undefined
        const iconUrl = typeof stateValue?.icon_url === 'string' ? stateValue.icon_url : undefined
        const manifestRevoked = manifest.revoked === true
        const staleDevRevoked = this.#allowDevDrafts && !manifestRevoked && stateValue?.revoked === true
        if (staleDevRevoked) {
          await this.#clearStaleDevRevokedState(manifest.id, manifest.enabled !== false)
        }
        const isRevoked = this.#allowDevDrafts
          ? manifestRevoked
          : Boolean(stateValue?.revoked || manifestRevoked)
        const revokedReason = isRevoked
          ? (this.#allowDevDrafts
              ? (typeof manifest.revokedReason === 'string'
                  ? manifest.revokedReason
                  : (typeof manifest.revoked_reason === 'string' ? manifest.revoked_reason : undefined))
              : (typeof stateValue?.revoked_reason === 'string'
                  ? stateValue.revoked_reason
                  : (typeof stateValue?.revokedReason === 'string'
                      ? stateValue.revokedReason
                      : (typeof manifest.revokedReason === 'string'
                          ? manifest.revokedReason
                          : (typeof manifest.revoked_reason === 'string' ? manifest.revoked_reason : undefined)))))
          : undefined
        const normalizedCategoryIds = resolvePluginCategoryIds(manifest)
        const normalizedCategoryId = normalizedCategoryIds.length === 1
          ? normalizedCategoryIds[0]
          : normalizedCategoryIds.length > 1
            ? normalizedCategoryIds
            : undefined
        const {
          devLocalInstalled: _ignoredDevLocalInstalled,
          devDraftAllowed: _ignoredDevDraftAllowed,
          devRevokedAllowed: _ignoredDevRevokedAllowed,
          ...safeManifest
        } = manifest
        const manifestDefaultEnabled = manifest.enabled !== false
        const resolvedEnabled = this.#allowDevDrafts && (isRevoked || staleDevRevoked)
          ? manifestDefaultEnabled
          : (isRevoked ? false : (typeof stateValue?.enabled === 'boolean' ? stateValue.enabled : manifestDefaultEnabled))
        data.push({
          ...safeManifest,
          id: manifest.id,
          pluginId: manifest.id,
          entry: manifest.entry,
          ...(normalizedCategoryId !== undefined ? { categoryId: normalizedCategoryId } : {}),
          ...(iconUrl ? { icon: iconUrl, localIconUrl: iconUrl } : {}),
          revoked: isRevoked,
          ...(isRevoked && revokedReason ? { revoked_reason: revokedReason, revokedReason } : {}),
          // 仅非打包开发态输出保留字段；非开发态已通过上方解构剥离不可信 manifest 伪造字段，保持线上返回结构零新增字段
          ...(this.#allowDevDrafts
            ? {
                devLocalInstalled: true,
                devDraftAllowed: manifest.draft === true,
                devRevokedAllowed: isRevoked
              }
            : {}),
          enabled: resolvedEnabled
        })
      } catch (error) {
        const failure = operationError(error)
        data.push({
          id: entry.name,
          pluginId: entry.name,
          name: entry.name,
          version: '',
          entry: '',
          enabled: false,
          available: false,
          errorCode: failure.code,
          error: failure.message
        })
        this.#publish('plugin_manifest_invalid', {
          pluginId: entry.name,
          errorCode: failure.code,
          error: failure.message
        })
      }
    }
    return { success: true, data }
  }

  /**
   * 扫描已安装的 Windows 普通权限官方签名原生插件，返回经离线验签后的 CommonLibs 依赖列表。
   * 仅采信经 native 公钥验签通过的 native-trust.json.commonLibs，严禁读取未签名 plugin.json。
   */
  async listSignedCommonLibDependencies(): Promise<
    readonly { readonly pluginId: string; readonly toolIds: readonly string[] }[]
  > {
    await this.#ready
    this.#requireRunning()
    if (this.#runtimeTarget.platform !== 'win32' || !this.#nativeTrustVerifier?.resolveVerifiedCommonLibs) {
      return []
    }
    const entries = await fs.readdir(this.#pluginRoot, { withFileTypes: true })
    const results: Array<{ readonly pluginId: string; readonly toolIds: readonly string[] }> = []
    for (const entry of entries.slice(0, 1000)) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      if (isCommonPluginRoot(entry.name)) continue
      const pluginDir = path.join(this.#pluginRoot, entry.name)
      try {
        const manifest = await this.#readManifest(pluginDir, entry.name)
        if (!manifest.dllloader || manifest.requireAdmin) continue
        const toolIds = this.#nativeTrustVerifier.resolveVerifiedCommonLibs({
          pluginDir,
          pluginId: manifest.id,
          pluginVersion: manifest.version,
          requireAdmin: false
        })
        if (toolIds.length > 0) {
          results.push({ pluginId: manifest.id, toolIds: [...toolIds] })
        }
      } catch (error) {
        console.warn(`跳过无法验证签名 CommonLibs 依赖的插件目录 ${entry.name}:`, error)
      }
    }
    return results
  }

  async markRevoked(pluginId: string, revoked: boolean, reason?: string | undefined): Promise<void> {
    await this.#ready
    this.#requireRunning()
    validateIdentifier(pluginId, 'pluginId')
    if (this.#pluginState.setRevoked) {
      await this.#pluginState.setRevoked(pluginId, revoked, reason)
    }
    if (revoked) {
      this.#publish('plugin_revoked', {
        pluginId,
        reason: reason || 'This plugin has been revoked and disabled by the official registry'
      })
    }
  }

  async isRevoked(pluginId: string): Promise<{ revoked: boolean; reason?: string | undefined }> {
    await this.#ready
    this.#requireRunning()
    validateIdentifier(pluginId, 'pluginId')
    return this.#pluginState.isRevoked ? this.#pluginState.isRevoked(pluginId) : { revoked: false }
  }

  async verifyArchiveChecksum(
    archivePath: string,
    expectedChecksum: string,
    signal?: AbortSignal
  ): Promise<string> {
    return verifyArchiveSha256(archivePath, expectedChecksum, signal)
  }

  async listPreservedData(
    pluginId: string
  ): Promise<{ success: true; data: PreservedPluginDataSnapshot[] }> {
    await this.#ready
    this.#requireRunning()
    return this.#dataRecovery.list(pluginId)
  }

  async restorePreservedData(
    pluginId: string,
    preservationId: string,
    assets: readonly string[]
  ): Promise<PluginDataRecoveryResult> {
    await this.#ready
    this.#requireRunning()
    const key = pluginId.toLowerCase()
    if (this.#pluginLocks.has(key) || this.#pluginReaders.has(key)) {
      throw new ZToolsError(errorCodes.pluginBusy, 'Plugin is busy with another operation')
    }
    this.#pluginLocks.add(key)
    try {
      const result = await this.#dataRecovery.restore(pluginId, preservationId, assets)
      this.#publish('plugin_data_restored', {
        pluginId,
        preservationId,
        restorationId: result.restorationId,
        files: result.files,
        bytes: result.bytes
      })
      return result
    } finally {
      this.#pluginLocks.delete(key)
    }
  }

  /** 开发沙盒模式下，当本地源码 manifest 未标记下架但 plugin_state.json 残留历史下架态时同步清理 */
  async #clearStaleDevRevokedState(pluginId: string, manifestDefaultEnabled: boolean): Promise<void> {
    if (typeof this.#pluginState.update !== 'function') return
    try {
      await this.#pluginState.update(pluginId, (state) => {
        if (state.revoked !== true) return
        delete state.revoked
        delete state.revoked_reason
        delete state.revokedReason
        delete state.revoked_at
        if (state.enabled === false) {
          state.enabled = manifestDefaultEnabled
        }
      })
    } catch (error) {
      console.warn(`清理开发沙盒插件 ${pluginId} 历史下架状态失败:`, error)
    }
  }

  async withPluginManifest<T>(
    pluginId: string,
    action: (manifest: PluginManifest, runtimeMetadata?: PluginManifestRuntimeMetadata) => Promise<T>
  ): Promise<T> {
    return this.#withPluginDirectory(pluginId, async (manifest, _pluginRoot, runtimeMetadata) => {
      const manifestRevoked = manifest.revoked === true
      const rev = this.#pluginState.isRevoked ? await this.#pluginState.isRevoked(manifest.id) : { revoked: false }
      const staleDevRevoked = this.#allowDevDrafts && !manifestRevoked && rev.revoked
      if (staleDevRevoked) {
        await this.#clearStaleDevRevokedState(manifest.id, manifest.enabled !== false)
      }
      const isRevoked = this.#allowDevDrafts ? manifestRevoked : (rev.revoked || manifestRevoked)
      if (isRevoked && !this.#allowDevDrafts) {
        const reason = rev.reason
          || (typeof manifest.revokedReason === 'string' ? manifest.revokedReason : undefined)
          || 'security or compliance risk'
        throw new ZToolsError(errorCodes.permissionDenied, `This plugin has been revoked and disabled: ${reason}`)
      }
      if (
        !(this.#allowDevDrafts && (isRevoked || staleDevRevoked)) &&
        !(await this.#pluginState.isEnabled(manifest.id, manifest.enabled !== false))
      ) {
        throw new ZToolsError(errorCodes.pluginNotFound, 'Plugin is disabled', {
          hostCode: 'PLUGIN_DISABLED',
          errorCode: 'PLUGIN_DISABLED',
          i18nKey: 'pluginWindow.error.pluginDisabled'
        })
      }
      return action(manifest, runtimeMetadata)
    }, true)
  }

  async withPluginDirectory<T>(
    pluginId: string,
    action: (manifest: PluginManifest, pluginRoot: string) => Promise<T>
  ): Promise<T> {
    return this.#withPluginDirectory(pluginId, action, false)
  }

  async #withPluginDirectory<T>(
    pluginId: string,
    action: (
      manifest: PluginManifest,
      pluginRoot: string,
      runtimeMetadata: PluginManifestRuntimeMetadata
    ) => Promise<T>,
    shared: boolean
  ): Promise<T> {
    await this.#ready
    this.#requireRunning()
    validateIdentifier(pluginId, 'pluginId')
    const key = pluginId.toLowerCase()
    if (this.#pluginLocks.has(key) || (!shared && this.#pluginReaders.has(key))) {
      throw new ZToolsError(errorCodes.pluginBusy, 'Plugin is busy with another operation')
    }
    // Manifest consumers (window startup and DLL resolution) may overlap.
    // Keep the directory protected from maintenance until the last reader exits.
    if (shared) this.#pluginReaders.set(key, (this.#pluginReaders.get(key) ?? 0) + 1)
    else this.#pluginLocks.add(key)
    try {
      const target = this.#pluginPath(pluginId)
      if (!(await this.#isOrdinaryDirectory(target))) {
        throw new ZToolsError(errorCodes.pluginNotFound, 'Plugin not found')
      }
      const manifest = await this.#readManifest(target, pluginId)
      const resolvedTarget = await this.#assertRuntimeTarget(manifest, target)
      this.#requireRunning()
      let signedCommonLibs: readonly string[] | undefined
      if (
        this.#runtimeTarget.platform === 'win32' &&
        manifest.dllloader &&
        this.#nativeTrustVerifier?.resolveVerifiedCommonLibs
      ) {
        const verifiedLibs = this.#nativeTrustVerifier.resolveVerifiedCommonLibs({
          pluginDir: target,
          pluginId: manifest.id,
          pluginVersion: manifest.version,
          requireAdmin: manifest.requireAdmin
        })
        if (verifiedLibs.length > 0) {
          signedCommonLibs = verifiedLibs
        }
      }
      const runtimeMetadata: PluginManifestRuntimeMetadata = {
        sdkApiLane: selectSdkApiLane(
          resolvedTarget.target?.minSdkContractVersion,
          this.#hostMaximumSdkContractVersion
        ),
        ...(this.#runtimeTarget.platform === 'darwin' ? { macNativeComponents: resolvedTarget.nativeComponents } : {}),
        ...(signedCommonLibs !== undefined ? { signedCommonLibs } : {})
      }
      return await action(manifest, target, runtimeMetadata)
    } finally {
      if (shared) {
        const remaining = (this.#pluginReaders.get(key) ?? 1) - 1
        if (remaining === 0) this.#pluginReaders.delete(key)
        else this.#pluginReaders.set(key, remaining)
      } else {
        this.#pluginLocks.delete(key)
      }
    }
  }

  async startInstall(
    params: PluginInstallParams,
    requestedUpdate: boolean
  ): Promise<{ success: true; operationId: string; isUpdate: boolean }> {
    await this.#ready
    this.#requireRunning()
    validateIdentifier(params.pluginId, 'pluginId')
    if (isCommonPluginRoot(params.pluginId)) {
      throw new ZToolsError(errorCodes.permissionDenied, 'CommonPlugins is a reserved client directory')
    }
    if ((params as unknown as Record<string, unknown>).revoked === true) {
      throw new ZToolsError(errorCodes.permissionDenied, 'This plugin has been revoked and cannot be installed')
    }
    const revokedCheck = this.#pluginState.isRevoked ? await this.#pluginState.isRevoked(params.pluginId) : { revoked: false }
    if (revokedCheck.revoked) {
      throw new ZToolsError(errorCodes.permissionDenied, `This plugin has been revoked and cannot be installed: ${revokedCheck.reason || 'security or compliance policy'}`)
    }
    validateRemoteUrl(params.url)
    const installParams: VerifiedPluginInstallParams = {
      ...params,
      checksum: normalizeChecksum(params.checksum)
    }
    if (!VERSION_PATTERN.test(params.version)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid version format')
    }
    if (
      params.minAppVersion !== undefined &&
      params.minAppVersion !== '' &&
      (typeof params.minAppVersion !== 'string' || !/^\d+(?:\.\d+){1,3}$/.test(params.minAppVersion))
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid minAppVersion format')
    }
    const key = params.pluginId.toLowerCase()
    if (this.#pluginLocks.has(key) || this.#pluginReaders.has(key)) {
      throw new ZToolsError(errorCodes.pluginBusy, 'Plugin is busy with another operation')
    }
    this.#pluginLocks.add(key)
    try {
      const target = this.#pluginPath(params.pluginId)
      const installed = await this.#isOrdinaryDirectory(target)
      this.#requireRunning()
      if (requestedUpdate && !installed) {
        throw new ZToolsError(errorCodes.pluginNotFound, 'Plugin not found')
      }
      const isUpdate = requestedUpdate || installed
      const controller = new AbortController()
      const operationId = randomUUID()
      const promise = Promise.resolve()
        .then(() => this.#install(installParams, operationId, controller.signal))
        .then((version) => {
          // #install has completed its cleanup before this terminal notification.
          if (this.#operations.get(key)?.operationId === operationId) this.#pluginLocks.delete(key)
          this.#completeInstall({
            pluginId: params.pluginId, operationId, success: true, isUpdate, version
          })
          try {
            this.#analytics?.(isUpdate ? 'plugin_updatecomplete' : 'plugin_install', params.pluginId, { version, operationId })
          } catch (error) {
            console.warn('插件安装统计记录失败:', error)
          }
        }, (error: unknown) => {
          if (this.#operations.get(key)?.operationId === operationId) this.#pluginLocks.delete(key)
          console.error(`插件 ${params.pluginId} ${isUpdate ? '更新' : '安装'}失败:`, error)
          const failure = operationError(error)
          this.#completeInstall({
            pluginId: params.pluginId, operationId, success: false, isUpdate,
            errorCode: failure.code, error: failure.message
          })
        })
        .finally(() => {
          // A terminal listener may already have started a new operation or reader.
          if (this.#operations.get(key)?.operationId === operationId) this.#operations.delete(key)
        })
      this.#operations.set(key, { operationId, controller, promise })
      return { success: true, operationId, isUpdate }
    } catch (error) {
      this.#pluginLocks.delete(key)
      throw error
    }
  }

  #pruneInstallResults(): void {
    const cutoff = Date.now() - 10 * 60_000
    for (const [id, entry] of this.#installResults) {
      if (entry.completedAt < cutoff || this.#installResults.size > 128) this.#installResults.delete(id)
    }
  }

  #completeInstall(result: InstallResult): void {
    // 先记录终态再通知页面，支持通知早于安装响应以及漏收通知后的核对。
    this.#installResults.set(result.operationId, { result, completedAt: Date.now() })
    this.#pruneInstallResults()
    this.#publish('plugin_install_complete', result)
  }

  async getInstallStatus(pluginId: string, operationId: string): Promise<
    { status: 'running' | 'unknown'; pluginId: string; operationId: string } |
    (InstallResult & { status: 'completed' })
  > {
    await this.#ready
    this.#requireRunning()
    validateIdentifier(pluginId, 'pluginId')
    this.#pruneInstallResults()
    const completed = this.#installResults.get(operationId)?.result
    if (completed?.pluginId.toLowerCase() === pluginId.toLowerCase()) {
      return { ...completed, status: 'completed' }
    }
    const running = this.#operations.get(pluginId.toLowerCase())?.operationId === operationId
    return { status: running ? 'running' : 'unknown', pluginId, operationId }
  }

  async uninstall(params: PluginKeyParams): Promise<{ success: true }> {
    await this.#ready
    this.#requireRunning()
    validateIdentifier(params.pluginId, 'pluginId')
    if (isCommonPluginRoot(params.pluginId)) {
      throw new ZToolsError(errorCodes.permissionDenied, 'CommonPlugins is a reserved client directory')
    }
    const key = params.pluginId.toLowerCase()
    if (this.#pluginLocks.has(key) || this.#pluginReaders.has(key)) {
      throw new ZToolsError(errorCodes.pluginBusy, 'Plugin is busy with another operation')
    }
    this.#pluginLocks.add(key)
    const operation = this.#uninstall(params.pluginId)
    this.#maintenanceOperations.add(operation)
    try {
      await operation
      return { success: true }
    } catch (error) {
      throw error instanceof ZToolsError
        ? error
        : new ZToolsError(errorCodes.storageError, 'Failed to uninstall plugin; files may be in use')
    } finally {
      this.#maintenanceOperations.delete(operation)
      this.#pluginLocks.delete(key)
    }
  }

  waitForIdle(): Promise<void> {
    return Promise.all([
      ...[...this.#operations.values()].map((item) => item.promise),
      ...this.#maintenanceOperations,
      ...this.#libraryOperations.values()
    ]).then(() => undefined)
  }

  stop(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise
    this.#state = 'stopping'
    for (const operation of this.#operations.values()) {
      operation.controller.abort(errorCodes.appStopping)
    }
    this.#stopPromise = Promise.allSettled([
      this.#ready,
      ...[...this.#operations.values()].map((item) => item.promise),
      ...this.#maintenanceOperations,
      ...this.#libraryOperations.values()
    ]).then(() => {
      this.#state = 'stopped'
    })
    return this.#stopPromise
  }

  async #initialize(): Promise<void> {
    await Promise.all([
      this.#ensureOrdinaryRoot(this.#pluginRoot),
      this.#ensureOrdinaryRoot(this.#pluginDataRoot),
      this.#ensureOrdinaryRoot(this.#libraryRoot),
      this.#ensureOrdinaryRoot(this.#workRoot)
    ])
    await this.#recoverTransactions()
  }

  async #uninstall(pluginId: string): Promise<void> {
    const target = this.#pluginPath(pluginId)
    if (!(await this.#isOrdinaryDirectory(target))) {
      throw new ZToolsError(errorCodes.pluginNotFound, 'Plugin not found')
    }
    await this.#preservePluginTree(target, pluginId, 'uninstall')
    await this.#pluginState.remove(pluginId)
    this.#publish('plugin_uninstalled', { pluginId })
    this.#analytics?.('plugin_uninstall', pluginId)
  }

  async #install(
    params: VerifiedPluginInstallParams,
    operationId: string,
    signal: AbortSignal
  ): Promise<string> {
    const transaction = await this.#createTransaction('plugin', params.pluginId, operationId)
    const archive = path.join(transaction.root, 'plugin.zip')
    const staging = path.join(transaction.root, 'staging')
    const target = this.#pluginPath(params.pluginId)
    const backup = path.join(this.#pluginRoot, transaction.backupName)
    let backupCreated = false
    let committed = false
    let releaseNative: (() => void) | undefined
    try {
      this.#progress(params.pluginId, 0, 'download')
      await this.#download({
        url: params.url,
        target: archive,
        checksum: params.checksum,
        expectedSize: params.fileSize,
        maxBytes: PLUGIN_ARCHIVE_LIMIT,
        signal,
        onProgress: (percent) => this.#progress(params.pluginId, Math.min(70, Math.floor(percent * 0.7)), 'download')
      })
      requireNotAborted(signal)
      this.#progress(params.pluginId, 72, 'extract')
      // 解压插件 zip 包前，使用 Node crypto 流式计算并比对 sha256，不匹配立即抛出 CHECKSUM_MISMATCH 并安全清理回滚
      await verifyArchiveSha256(archive, params.checksum, signal)
      await this.#extractArchive(archive, staging, PLUGIN_EXPANDED_LIMIT, signal)
      const { manifest, sha256: manifestSha256 } = await this.#readManifestSnapshot(staging, params.pluginId)
      const resolvedTarget = await this.#assertRuntimeTarget(manifest, staging, signal, true, params.minAppVersion)
      if (manifest.version !== params.version) {
        throw new ZToolsError(errorCodes.pluginPackageInvalid, 'Plugin package version does not match authorized version')
      }
      this.#assertWindowsNativeTrust(manifest, resolvedTarget, staging, signal)
      this.#progress(params.pluginId, 80, 'validate')
      const signedCommonLibs = this.#resolveInstallSignedCommonLibs(manifest, staging)
      const legacyLibCount = manifest.commonLibs.length
      const totalLibCount = legacyLibCount + signedCommonLibs.length
      for (let index = 0; index < legacyLibCount; index += 1) {
        requireNotAborted(signal)
        const libId = manifest.commonLibs[index] as string
        this.#progress(params.pluginId, 82, 'library', index + 1, totalLibCount)
        await this.#ensureLibrary(libId, signal, (percent) => {
          this.#progress(params.pluginId, percent, 'library', index + 1, totalLibCount)
        })
      }
      if (signedCommonLibs.length > 0 && this.#ensureSignedCommonLib) {
        await this.#prefetchSignedCommonLibs(
          params.pluginId,
          signedCommonLibs,
          legacyLibCount,
          totalLibCount,
          signal
        )
      }
      requireNotAborted(signal)
      await this.#assertRuntimeTarget(manifest, staging, signal, true, params.minAppVersion)
      requireNotAborted(signal)
      this.#progress(params.pluginId, 95, 'commit')
      if (await exists(target)) {
        if (!(await this.#isOrdinaryDirectory(target))) {
          throw new ZToolsError(errorCodes.permissionDenied, 'Plugin target directory is not a regular directory')
        }
        if (this.#preparePluginReplace) {
          const installedManifest = await this.#readManifest(target, params.pluginId)
          releaseNative = await this.#preparePluginReplace(installedManifest, signal)
          requireNotAborted(signal)
        }
        await this.#renamePath(target, backup, signal)
        backupCreated = true
      }
      try {
        const finalManifest = await this.#readManifestSnapshot(staging, params.pluginId)
        if (finalManifest.sha256 !== manifestSha256) {
          throw new ZToolsError(errorCodes.pluginIntegrity, 'plugin.json bytes changed during installation')
        }
        const finalResolvedTarget = await this.#assertRuntimeTarget(finalManifest.manifest, staging, signal, true, params.minAppVersion)
        this.#assertWindowsNativeTrust(finalManifest.manifest, finalResolvedTarget, staging, signal)
        if ((await this.#readManifestSnapshot(staging, params.pluginId)).sha256 !== manifestSha256) {
          throw new ZToolsError(errorCodes.pluginIntegrity, 'plugin.json bytes changed during installation verification')
        }
        await this.#renamePath(staging, target, signal)
        committed = true
      } catch (error) {
        if (backupCreated) await this.#renamePath(backup, target)
        backupCreated = false
        throw error
      }
      if (backupCreated) {
        try {
          await this.#preservePluginTree(backup, params.pluginId, 'update')
          backupCreated = false
        } catch (error) {
          console.warn(`插件 ${params.pluginId} 旧版本数据暂无法转移，将在下次启动重试:`, error)
        }
      }
      this.#progress(params.pluginId, 100, 'complete')
      return manifest.version
    } finally {
      try {
        if (!committed && backupCreated && !(await exists(target)) && await exists(backup)) {
          await this.#renamePath(backup, target).catch((error: unknown) => {
            console.error(`插件 ${params.pluginId} 回滚失败:`, error)
          })
        }
        if (!(committed && backupCreated)) {
          await this.#removeTree(transaction.root, this.#workRoot).catch((error: unknown) => {
            console.warn('清理插件安装事务失败:', error)
          })
        }
      } finally { releaseNative?.() }
    }
  }

  #resolveInstallSignedCommonLibs(manifest: PluginManifest, staging: string): readonly string[] {
    if (
      this.#runtimeTarget.platform !== 'win32' ||
      manifest.requireAdmin ||
      manifest.dllloader === '' ||
      !this.#nativeTrustVerifier?.resolveVerifiedCommonLibs
    ) {
      return []
    }
    return this.#nativeTrustVerifier.resolveVerifiedCommonLibs({
      pluginDir: staging,
      pluginId: manifest.id,
      pluginVersion: manifest.version,
      requireAdmin: false
    })
  }

  async #prefetchSignedCommonLibs(
    pluginId: string,
    toolIds: readonly string[],
    legacyOffset: number,
    totalLibCount: number,
    signal: AbortSignal
  ): Promise<void> {
    const ensureTool = this.#ensureSignedCommonLib
    if (!ensureTool || toolIds.length === 0) return
    const batchController = new AbortController()
    const onOuterAbort = (): void => {
      if (!batchController.signal.aborted) {
        batchController.abort(signal.reason)
      }
    }
    if (signal.aborted) {
      batchController.abort(signal.reason)
    } else {
      signal.addEventListener('abort', onOuterAbort, { once: true })
    }

    const perToolPercent = new Array<number>(toolIds.length).fill(0)
    let completedCount = 0
    let lastEmittedPercent = -1
    let lastEmittedIndex = -1
    let settled = false
    const emitAggregatedProgress = (): void => {
      if (settled) return
      const sum = perToolPercent.reduce((acc, value) => acc + value, 0)
      const avgPercent = Math.min(100, Math.max(0, Math.floor(sum / toolIds.length)))
      const currentIndex = Math.min(totalLibCount, legacyOffset + completedCount + 1)
      if (avgPercent > lastEmittedPercent || currentIndex !== lastEmittedIndex) {
        lastEmittedPercent = Math.max(lastEmittedPercent, avgPercent)
        lastEmittedIndex = currentIndex
        this.#progress(pluginId, lastEmittedPercent, 'library', currentIndex, totalLibCount)
      }
    }

    try {
      emitAggregatedProgress()
      await Promise.all(
        toolIds.map(async (toolId, idx) => {
          requireNotAborted(signal)
          await ensureTool(toolId, batchController.signal, (progress) => {
            if (settled) return
            const reported =
              typeof progress.percent === 'number' && Number.isFinite(progress.percent)
                ? Math.min(99, Math.max(0, Math.floor(progress.percent)))
                : progress.stage === 'extracting' || progress.stage === 'verifying'
                  ? 99
                  : perToolPercent[idx] ?? 0
            if (reported > (perToolPercent[idx] ?? 0)) {
              perToolPercent[idx] = reported
              emitAggregatedProgress()
            }
          })
          if (settled) return
          perToolPercent[idx] = 100
          completedCount += 1
          emitAggregatedProgress()
        })
      )
      settled = true
    } catch (error) {
      settled = true
      if (!batchController.signal.aborted) {
        batchController.abort(errorCodes.callerDestroyed)
      }
      throw error
    } finally {
      settled = true
      signal.removeEventListener('abort', onOuterAbort)
    }
  }

  async #ensureLibrary(
    libId: string,
    signal: AbortSignal,
    onProgress: (percent: number) => void
  ): Promise<void> {
    validateIdentifier(libId, 'libId')
    const key = libId.toLowerCase()
    const active = this.#libraryOperations.get(key)
    if (active) return active
    const promise = this.#installLibrary(libId, signal, onProgress)
      .finally(() => this.#libraryOperations.delete(key))
    this.#libraryOperations.set(key, promise)
    return promise
  }

  async #installLibrary(
    libId: string,
    signal: AbortSignal,
    onProgress: (percent: number) => void
  ): Promise<void> {
    const metadata = await this.#getLibraryMetadata(libId, signal)
    const checksum = normalizeChecksum(metadata.checksum)
    const target = this.#libraryPath(libId)
    const marker = path.join(target, '.ztools-library.json')
    if (await this.#isOrdinaryDirectory(target)) {
      try {
        const current = JSON.parse(await fs.readFile(marker, 'utf8')) as Record<string, unknown>
        if (current.libId === libId && current.checksum === checksum) {
          onProgress(100)
          return
        }
      } catch {
        // 无可信 marker 的旧目录重新安装。
      }
    }
    const transaction = await this.#createTransaction('library', libId)
    const archive = path.join(transaction.root, 'library.zip')
    const staging = path.join(transaction.root, 'staging')
    const backup = path.join(this.#libraryRoot, transaction.backupName)
    let backupCreated = false
    let committed = false
    try {
      await this.#download({
        url: metadata.downloadUrl,
        target: archive,
        checksum,
        expectedSize: metadata.fileSize,
        maxBytes: LIBRARY_ARCHIVE_LIMIT,
        signal,
        onProgress
      })
      await verifyArchiveSha256(archive, checksum, signal)
      await this.#extractArchive(archive, staging, LIBRARY_EXPANDED_LIMIT, signal, '.ztools-library.json')
      await fs.writeFile(
        path.join(staging, '.ztools-library.json'),
        `${JSON.stringify({ version: 1, libId, checksum })}\n`,
        { encoding: 'utf8', flag: 'wx' }
      )
      if (await exists(target)) {
        if (!(await this.#isOrdinaryDirectory(target))) {
          throw new ZToolsError(errorCodes.permissionDenied, 'Dependency library target directory is not a regular directory')
        }
        await this.#renamePath(target, backup, signal)
        backupCreated = true
      }
      try {
        await this.#renamePath(staging, target, signal)
        committed = true
      } catch (error) {
        if (backupCreated) await this.#renamePath(backup, target)
        backupCreated = false
        throw error
      }
      if (backupCreated) {
        try {
          await this.#removeTree(backup, this.#libraryRoot)
          backupCreated = false
        } catch (error) {
          console.warn(`依赖库 ${libId} 旧版本备份将在下次启动清理:`, error)
        }
      }
      onProgress(100)
    } finally {
      if (!committed && backupCreated && !(await exists(target)) && await exists(backup)) {
        await this.#renamePath(backup, target).catch((error: unknown) => {
          console.error(`依赖库 ${libId} 回滚失败:`, error)
        })
      }
      if (!(committed && backupCreated)) {
        await this.#removeTree(transaction.root, this.#workRoot).catch((error: unknown) => {
          console.warn('清理依赖库事务失败:', error)
        })
      }
    }
  }

  async #getLibraryMetadata(libId: string, signal: AbortSignal): Promise<LibraryMetadata> {
    // 元数据来源由主进程版本决定（开源版只用内置完整性锚点）；无论来源是谁，下面的校验都在这里统一执行
    const data: unknown = await this.#libraryMetadata.resolve(libId, {
      signal,
      fetchText: async (url) => {
        const response = await this.#fetchFollowingRedirects(url, signal, METADATA_TIMEOUT_MS)
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          return { ok: false, status: response.status, text: '' }
        }
        return { ok: true, status: response.status, text: await this.#readBoundedText(response, MAX_METADATA_BYTES, signal) }
      }
    })
    requireNotAborted(signal)
    if (!isRecord(data)) {
      throw new ZToolsError(errorCodes.dataCorrupt, 'Common library integrity metadata is invalid')
    }
    if (
      data.libId !== libId ||
      typeof data.downloadUrl !== 'string' ||
      typeof data.checksum !== 'string' ||
      (data.fileSize !== null && data.fileSize !== undefined &&
        (!Number.isSafeInteger(data.fileSize) || (data.fileSize as number) < 0 || (data.fileSize as number) > LIBRARY_ARCHIVE_LIMIT))
    ) {
      throw new ZToolsError(errorCodes.dataCorrupt, 'Common library integrity metadata is invalid')
    }
    validateRemoteUrl(data.downloadUrl)
    const checksum = resolvePinnedLibraryChecksum({
      libId, downloadUrl: data.downloadUrl,
      fileSize: data.fileSize as number | null | undefined, checksum: data.checksum
    })
    normalizeChecksum(checksum)
    return {
      libId,
      downloadUrl: data.downloadUrl,
      fileSize: typeof data.fileSize === 'number' ? data.fileSize : 0,
      checksum
    }
  }

  async #download(options: {
    url: string
    target: string
    checksum: string
    expectedSize: number
    maxBytes: number
    signal: AbortSignal
    onProgress: (percent: number) => void
  }): Promise<void> {
    const expectedChecksum = normalizeChecksum(options.checksum)
    const response = await this.#fetchFollowingRedirects(options.url, options.signal, DOWNLOAD_TIMEOUT_MS)
    if (!response.ok || !response.body) {
      throw new ZToolsError(errorCodes.networkError, 'Failed to download package')
    }
    const contentLengthValue = response.headers.get('content-length')
    const contentLength = contentLengthValue === null ? 0 : Number(contentLengthValue)
    if (
      contentLengthValue !== null &&
      (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > options.maxBytes)
    ) {
      throw new ZToolsError(errorCodes.fileTooLarge, 'Package exceeds download size limit')
    }
    const handle = await fs.open(options.target, 'wx', 0o600)
    const reader = response.body.getReader()
    const hash = createHash('sha256')
    let downloaded = 0
    let lastPercent = -1
    try {
      while (true) {
        requireNotAborted(options.signal)
        const chunk = await reader.read()
        if (chunk.done) break
        downloaded += chunk.value.byteLength
        if (downloaded > options.maxBytes) {
          throw new ZToolsError(errorCodes.fileTooLarge, 'Package exceeds download size limit')
        }
        hash.update(chunk.value)
        let offset = 0
        while (offset < chunk.value.byteLength) {
          const written = await handle.write(chunk.value, offset, chunk.value.byteLength - offset)
          offset += written.bytesWritten
        }
        const total = contentLength > 0 ? contentLength : options.expectedSize
        const percent = total > 0 ? Math.min(99, Math.floor(downloaded * 100 / total)) : 0
        if (percent !== lastPercent) {
          lastPercent = percent
          options.onProgress(percent)
        }
      }
      await handle.sync()
    } catch (error) {
      await reader.cancel().catch(() => undefined)
      throw error
    } finally {
      await handle.close()
    }
    if (options.expectedSize > 0 && downloaded !== options.expectedSize) {
      await fs.rm(options.target, { force: true })
      throw new ZToolsError(errorCodes.pluginIntegrity, 'Package size does not match authorized metadata')
    }
    if (hash.digest('hex') !== expectedChecksum) {
      await fs.rm(options.target, { force: true })
      throw new ZToolsError(errorCodes.pluginIntegrity, 'Package SHA-256 verification failed')
    }
    options.onProgress(100)
  }

  async #fetchFollowingRedirects(source: string, signal: AbortSignal, timeoutMs: number): Promise<Response> {
    let url = validateRemoteUrl(source)
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = AbortSignal.any([signal, timeout])
    for (let redirect = 0; redirect <= 5; redirect += 1) {
      requireNotAborted(signal)
      let response: Response
      try {
        response = await this.#fetch(url, {
          method: 'GET',
          redirect: 'manual',
          signal: combined,
          headers: { 'User-Agent': this.#userAgent }
        })
      } catch (error) {
        requireNotAborted(signal)
        throw new ZToolsError(
          errorCodes.networkError,
          timeout.aborted ? 'Download request timed out' : 'Download request failed'
        )
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) return response
      const location = response.headers.get('location')
      if (!location || redirect === 5) {
        await response.body?.cancel().catch(() => undefined)
        throw new ZToolsError(errorCodes.networkError, 'Download redirect is invalid or exceeded limit')
      }
      await response.body?.cancel().catch(() => undefined)
      url = validateRemoteUrl(new URL(location, url).toString())
    }
    throw new ZToolsError(errorCodes.networkError, 'Download redirect limit exceeded')
  }

  async #readBoundedText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
    const declaredLength = Number(response.headers.get('content-length') ?? 0)
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new ZToolsError(errorCodes.responseTooLarge, 'Common library metadata exceeds size limit')
    }
    if (!response.body) return ''
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let size = 0
    try {
      while (true) {
        requireNotAborted(signal)
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > maxBytes) {
          throw new ZToolsError(errorCodes.responseTooLarge, 'Common library metadata exceeds size limit')
        }
        chunks.push(Buffer.from(chunk.value))
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined)
      throw error
    }
    return Buffer.concat(chunks, size).toString('utf8')
  }

  async #extractArchive(
    archive: string,
    destination: string,
    expandedLimit: number,
    signal: AbortSignal,
    reservedName?: string
  ): Promise<void> {
    await fs.mkdir(destination, { recursive: false, mode: 0o700 })
    const zip = await yauzl.openPromise(archive, {
      autoClose: false,
      decodeStrings: true,
      validateEntrySizes: true,
      strictFileNames: true
    })
    const names = new Set<string>()
    let entries = 0
    let expanded = 0
    try {
      for await (const entry of zip.eachEntry()) {
        requireNotAborted(signal)
        entries += 1
        expanded += entry.uncompressedSize
        if (entries > MAX_ARCHIVE_ENTRIES || expanded > expandedLimit || entry.uncompressedSize > ENTRY_EXPANDED_LIMIT) {
          throw new ZToolsError(errorCodes.fileTooLarge, 'ZIP extraction size exceeds limit')
        }
        if (entry.isEncrypted() || !entry.canDecodeFileData() || isSymlink(entry)) {
          throw new ZToolsError(errorCodes.pluginPackageInvalid, 'ZIP archive contains unsupported or unsafe entries')
        }
        const segments = validateArchivePath(entry.fileName, reservedName)
        const relative = segments.join(path.sep)
        const target = path.resolve(destination, relative)
        if (!isWithin(destination, target) || target === destination) {
          throw new ZToolsError(errorCodes.pluginPackageInvalid, 'ZIP entry path escapes extraction root')
        }
        const key = relative.toLowerCase()
        if (names.has(key)) {
          throw new ZToolsError(errorCodes.pluginPackageInvalid, 'ZIP archive contains case-conflicting or duplicate paths')
        }
        names.add(key)
        if (entry.fileName.endsWith('/')) {
          await fs.mkdir(target, { recursive: true, mode: 0o700 })
          continue
        }
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
        const input = await zip.openReadStreamPromise(entry)
        await pipeline(input, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal })
      }
    } catch (error) {
      requireNotAborted(signal)
      throw error instanceof ZToolsError
        ? error
        : new ZToolsError(errorCodes.pluginPackageInvalid, 'ZIP archive is corrupted or cannot be extracted')
    } finally {
      zip.close()
    }
  }

  async #readManifest(root: string, expectedId: string): Promise<PluginManifest> {
    return (await this.#readManifestSnapshot(root, expectedId)).manifest
  }

  async #readManifestSnapshot(root: string, expectedId: string): Promise<{ manifest: PluginManifest; sha256: string }> {
    const manifestPath = path.join(root, 'plugin.json')
    const stat = await fs.lstat(manifestPath).catch(() => undefined)
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_MANIFEST_BYTES) {
      throw new ZToolsError(errorCodes.pluginPackageInvalid, 'Plugin package is missing a valid plugin.json')
    }
    const handle = await fs.open(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW)
    let source: Buffer
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size ||
          opened.size > MAX_MANIFEST_BYTES) throw new ZToolsError(errorCodes.pluginIntegrity, 'plugin.json file object changed')
      source = Buffer.alloc(opened.size)
      let offset = 0
      while (offset < source.length) {
        this.#requireRunning()
        const { bytesRead } = await handle.read(source, offset, source.length - offset, offset)
        if (bytesRead === 0) throw new ZToolsError(errorCodes.pluginIntegrity, 'plugin.json was truncated while reading')
        offset += bytesRead
      }
      const after = await handle.stat(), namedAfter = await fs.lstat(manifestPath)
      if (!namedAfter.isFile() || namedAfter.isSymbolicLink() || namedAfter.dev !== opened.dev || namedAfter.ino !== opened.ino ||
          after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
          namedAfter.size !== opened.size || namedAfter.mtimeMs !== opened.mtimeMs || namedAfter.ctimeMs !== opened.ctimeMs) {
        throw new ZToolsError(errorCodes.pluginIntegrity, 'plugin.json file object changed while reading')
      }
    } finally { await handle.close() }
    let value: unknown
    try {
      value = JSON.parse(source.toString('utf8'))
    } catch {
      throw new ZToolsError(errorCodes.pluginPackageInvalid, 'plugin.json is not valid JSON')
    }
    if (!isRecord(value)) {
      throw new ZToolsError(errorCodes.pluginPackageInvalid, 'plugin.json must be an object')
    }
    const id = value.id
    const name = value.name
    const version = value.version
    const entry = value.entry ?? ''
    const dllloader = value.dllloader ?? ''
    const requireAdmin = value.requireAdmin ?? false
    const commonLibs = value.commonLibs ?? []
    if (
      typeof id !== 'string' || id !== expectedId ||
      typeof name !== 'string' || name.length < 1 || name.length > 256 ||
      typeof version !== 'string' || !VERSION_PATTERN.test(version) ||
      typeof entry !== 'string' || entry.length > 4096 ||
      typeof dllloader !== 'string' || dllloader.length > 4096 ||
      typeof requireAdmin !== 'boolean' ||
      (requireAdmin && dllloader === '') ||
      (entry === '' && dllloader === '') ||
      !Array.isArray(commonLibs) || commonLibs.length > 32
    ) {
      throw new ZToolsError(errorCodes.pluginPackageInvalid, 'plugin.json has invalid required fields')
    }
    validateIdentifier(id, 'pluginId')
    const checkedLibraries = commonLibs.map((item) => {
      if (typeof item !== 'string') {
        throw new ZToolsError(errorCodes.pluginPackageInvalid, 'commonLibs contains an invalid item')
      }
      validateIdentifier(item, 'libId')
      return item
    })
    if (new Set(checkedLibraries.map((item) => item.toLowerCase())).size !== checkedLibraries.length) {
      throw new ZToolsError(errorCodes.pluginPackageInvalid, 'commonLibs contains duplicate items')
    }
    for (const [label, relative] of [['entry', entry], ['dllloader', dllloader]] as const) {
      if (relative === '') continue
      const segments = validateArchivePath(relative.replaceAll('\\', '/'))
      const target = path.resolve(root, ...segments)
      if (!isWithin(root, target) || !(await fs.lstat(target).catch(() => undefined))?.isFile()) {
        throw new ZToolsError(errorCodes.pluginPackageInvalid, `${label} file does not exist or path is invalid`)
      }
    }
    return { sha256: createHash('sha256').update(source).digest('hex'), manifest: {
      ...value,
      id,
      name,
      version,
      entry,
      dllloader,
      requireAdmin,
      commonLibs: checkedLibraries
    } }
  }

  async #assertRuntimeTarget(
    manifest: PluginManifest,
    root: string,
    signal?: AbortSignal,
    verifyContents = false,
    catalogMinAppVersion?: string
  ): Promise<ResolvedPluginRuntimeTarget> {
    if (signal) requireNotAborted(signal)
    const resolved = resolvePluginRuntimeTarget(manifest, this.#runtimeTarget, {
      sdkContractVersion: this.#hostMaximumSdkContractVersion,
      appVersion: this.#appVersion,
      ...(catalogMinAppVersion !== undefined && catalogMinAppVersion !== '' ? { catalogMinAppVersion } : {}),
      ...(this.#macNativeCatalogLookup ? { macNativeCatalogLookup: this.#macNativeCatalogLookup } : {})
    })
    if (resolved.target?.minSdkContractVersion === 2 && !this.#isReferenceRuntimeReady()) {
      throw new ZToolsError(errorCodes.notSupported, 'SDK contract version 2 requires the reference file runtime to be ready')
    }
    const realRoot = await fs.realpath(root)
    if (this.#runtimeTarget.platform === 'win32') {
      await verifyWindowsPluginNativeFiles(root, [
        ...resolved.nativeComponents.map(component => ({
          entry: component.entry,
          ...(/\.(?:dll|exe)$/i.test(component.entry) ? { format: 'pe' as const, arch: component.arch } : {}),
          ...(component.sha256 !== undefined ? { sha256: component.sha256 } : {})
        })),
        ...(resolved.payloadFiles ?? [])
      ], { maxBytes: PLUGIN_EXPANDED_LIMIT, verifyContents,
        exactLibrary: resolved.nativeComponents.some(component => Object.hasOwn(component, 'payloadFiles')), checkActive: () => {
        this.#requireRunning()
        if (signal) requireNotAborted(signal)
      } })
    }
    for (const component of resolved.nativeComponents) {
      if (signal) requireNotAborted(signal)
      const segments = validateArchivePath(component.entry.replaceAll('\\', '/'))
      const target = path.resolve(root, ...segments)
      if (!isWithin(root, target) || target === root) {
        throw new ZToolsError(errorCodes.pluginPackageInvalid, `nativeComponents.${component.id}.entry path escapes plugin root`)
      }
      const stat = await fs.lstat(target).catch(() => undefined)
      if (!stat?.isFile() || stat.isSymbolicLink()) {
        throw new ZToolsError(
          errorCodes.pluginPackageInvalid,
          `Native component file for target ${component.targetId} does not exist or is not a regular file: ${component.entry}`
        )
      }
      const realTarget = await fs.realpath(target)
      if (!isWithin(realRoot, realTarget)) {
        throw new ZToolsError(errorCodes.pluginPackageInvalid, `nativeComponents.${component.id}.entry points outside the plugin directory`)
      }
      if (this.#runtimeTarget.platform === 'darwin') {
        const approved = this.#macNativeCatalogLookup?.(manifest.id, component.id)
        if (!approved || approved.relativePath !== component.entry) {
          throw new ZToolsError(errorCodes.notSupported, 'macOS native component trusted catalog is unavailable')
        }
        let directory = root
        for (const segment of segments.slice(0, -1)) {
          directory = path.join(directory, segment)
          const directoryStat = await fs.lstat(directory)
          if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
            throw new ZToolsError(errorCodes.pluginPackageInvalid, 'macOS native component directory must not contain symbolic links')
          }
        }
        const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const opened = await handle.stat()
          if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
              opened.size !== stat.size || opened.size > PLUGIN_EXPANDED_LIMIT) {
            throw new ZToolsError(errorCodes.pluginIntegrity, 'macOS native component file changed or exceeds size limit')
          }
          const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024)
          let total = 0
          while (true) {
            this.#requireRunning()
            if (signal) requireNotAborted(signal)
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
            if (bytesRead === 0) break
            total += bytesRead
            if (total > opened.size) throw new ZToolsError(errorCodes.pluginIntegrity, 'macOS native component changed while reading')
            hash.update(buffer.subarray(0, bytesRead))
          }
          const after = await handle.stat()
          if (total !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
              after.ctimeMs !== opened.ctimeMs || hash.digest('hex') !== approved.sha256) {
            throw new ZToolsError(errorCodes.pluginIntegrity, 'macOS native component does not match trusted SHA-256 for this app')
          }
        } finally { await handle.close() }
      }
    }
    return resolved
  }

  #assertWindowsNativeTrust(
    manifest: PluginManifest,
    resolved: ResolvedPluginRuntimeTarget,
    staging: string,
    signal: AbortSignal
  ): void {
    requireNotAborted(signal)
    if (this.#runtimeTarget.platform !== 'win32') {
      return
    }
    // 仅当命中 Windows 原生三大触发条件之一时校验：
    // 1) 当前 Windows 目标声明了 nativeComponents（避免误拒仅在 macOS 声明 nativeComponents 的跨平台纯 JS 插件）
    // 2) plugin.json 声明了非空 dllloader
    // 3) staging 目录内扫描到任意 PE 文件或存在 native-trust.json/.sig（防止未声明夹带 PE 绕过）
    const hasNativeTarget = resolved.nativeComponents.length > 0
    const hasDllLoader = manifest.dllloader !== ''
    const hasPeOrTrustFiles = hasNativeTarget || hasDllLoader ? true : directoryHasPeOrTrustFiles(staging)
    if (!hasPeOrTrustFiles) return

    // 命中原生插件条件但校验器未注入时必须 Fail-Fast，严禁静默跳过验签
    if (this.#nativeTrustVerifier === undefined) {
      throw new ZToolsError(
        errorCodes.permissionDenied,
        'Windows native trust verifier is not configured',
        { hostCode: 'MANIFEST_UNTRUSTED' }
      )
    }

    const declaredMainEntries: string[] = []
    if (hasDllLoader) declaredMainEntries.push(manifest.dllloader)
    for (const component of resolved.nativeComponents) {
      if (component.kind === 'dll' && component.entry !== '') {
        declaredMainEntries.push(component.entry)
      }
    }
    this.#nativeTrustVerifier.verifyInstallDirectory({
      pluginDir: staging,
      pluginId: manifest.id,
      pluginVersion: manifest.version,
      requireAdmin: manifest.requireAdmin,
      declaredMainEntries
    })
  }

  #isReferenceRuntimeReady(): boolean {
    try { return this.#referenceRuntimeReady() === true }
    catch { return false }
  }

  async #createTransaction(
    kind: TransactionKind,
    id: string,
    transactionId: string = randomUUID()
  ): Promise<{ root: string; backupName: string }> {
    const root = path.join(this.#workRoot, `${kind}-${id}-${transactionId}`)
    const backupName = `.${id}.backup-${transactionId}`
    await fs.mkdir(root, { recursive: false, mode: 0o700 })
    const journal: TransactionJournal = { version: 1, kind, id, backupName }
    await fs.writeFile(path.join(root, 'journal.json'), `${JSON.stringify(journal)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600
    })
    return { root, backupName }
  }

  async #recoverTransactions(): Promise<void> {
    const entries = await fs.readdir(this.#workRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const transaction = path.join(this.#workRoot, entry.name)
      try {
        const source = await fs.readFile(path.join(transaction, 'journal.json'), 'utf8')
        const journal = JSON.parse(source) as Partial<TransactionJournal>
        if (
          journal.version !== 1 ||
          (journal.kind !== 'plugin' && journal.kind !== 'library') ||
          typeof journal.id !== 'string' ||
          typeof journal.backupName !== 'string'
        ) {
          throw new Error('invalid journal')
        }
        validateIdentifier(journal.id, 'id')
        const root = journal.kind === 'plugin' ? this.#pluginRoot : this.#libraryRoot
        const expectedBackup = `.${journal.id}.backup-`
        if (!journal.backupName.startsWith(expectedBackup) || /[\\/]/.test(journal.backupName)) {
          throw new Error('invalid backup')
        }
        const target = path.join(root, journal.id)
        const backup = path.join(root, journal.backupName)
        if (await exists(backup)) {
          if (await exists(target)) {
            if (journal.kind === 'plugin') await this.#preservePluginTree(backup, journal.id, 'recovery')
            else await this.#removeTree(backup, root)
          }
          else await this.#renamePath(backup, target)
        }
        if (!(await exists(backup))) await this.#removeTree(transaction, this.#workRoot)
      } catch (error) {
        console.error(`安装事务恢复失败 ${entry.name}:`, error)
      }
    }
  }

  async #ensureOrdinaryRoot(root: string): Promise<void> {
    await fs.mkdir(root, { recursive: true, mode: 0o700 })
    const stat = await fs.lstat(root)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Installation data root is not a regular directory')
    }
  }

  async #preservePluginTree(
    source: string,
    pluginId: string,
    reason: 'update' | 'uninstall' | 'recovery'
  ): Promise<string> {
    validateIdentifier(pluginId, 'pluginId')
    if (!(await this.#isOrdinaryDirectory(source))) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Previous plugin directory is not a regular directory')
    }
    await this.#ensureOrdinaryRoot(this.#pluginDataRoot)
    const pluginData = path.join(this.#pluginDataRoot, pluginId)
    if (await exists(pluginData) && !(await this.#isOrdinaryDirectory(pluginData))) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Plugin data directory is not a regular directory')
    }
    await fs.mkdir(pluginData, { recursive: true, mode: 0o700 })
    await this.#ensureOrdinaryRoot(pluginData)
    const legacyRoot = path.join(pluginData, 'legacy')
    if (await exists(legacyRoot) && !(await this.#isOrdinaryDirectory(legacyRoot))) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Legacy plugin data directory is not a regular directory')
    }
    await fs.mkdir(legacyRoot, { recursive: true, mode: 0o700 })
    await this.#ensureOrdinaryRoot(legacyRoot)
    const preservationId = `${Date.now()}-${randomUUID()}`
    const destination = path.join(legacyRoot, preservationId)
    await this.#renamePath(source, destination)
    this.#publish('plugin_data_preserved', { pluginId, reason, preservationId })
    return preservationId
  }

  async #isOrdinaryDirectory(target: string): Promise<boolean> {
    try {
      const stat = await fs.lstat(target)
      return stat.isDirectory() && !stat.isSymbolicLink()
    } catch {
      return false
    }
  }

  async #removeTree(target: string, root: string): Promise<void> {
    const resolvedRoot = path.resolve(root)
    const resolvedTarget = path.resolve(target)
    if (resolvedTarget === resolvedRoot || !isWithin(resolvedRoot, resolvedTarget)) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Refusing to clean up path outside the installation root')
    }
    await fs.rm(resolvedTarget, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }

  async #renamePath(source: string, destination: string, signal?: AbortSignal): Promise<void> {
    const retryDelays = [25, 75, 200]
    for (let attempt = 0; ; attempt += 1) {
      if (signal) requireNotAborted(signal)
      try {
        await this.#rename(source, destination)
        return
      } catch (error) {
        const retryable = ['EACCES', 'EBUSY', 'EPERM'].includes(filesystemErrorCode(error))
        const retryDelay = retryDelays[attempt]
        if (!retryable || retryDelay === undefined) throw error
        await delay(retryDelay)
      }
    }
  }

  #pluginPath(pluginId: string): string {
    if (isCommonPluginRoot(pluginId)) {
      throw new ZToolsError(errorCodes.permissionDenied, 'CommonPlugins is a reserved client directory')
    }
    const target = path.resolve(this.#pluginRoot, pluginId)
    if (!isWithin(this.#pluginRoot, target) || target === this.#pluginRoot) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Plugin path escapes allowed root')
    }
    return target
  }

  #libraryPath(libId: string): string {
    const target = path.resolve(this.#libraryRoot, libId)
    if (!isWithin(this.#libraryRoot, target) || target === this.#libraryRoot) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Dependency library path escapes allowed root')
    }
    return target
  }

  #progress(pluginId: string, percent: number, phase: string, libIndex = 0, libTotal = 0): void {
    this.#publish('plugin_download_progress', {
      pluginId,
      percent: Math.max(0, Math.min(100, Math.floor(percent))),
      phase,
      ...(libTotal > 0 ? { libIndex, libTotal } : {})
    })
  }

  #publish(type: string, payload: unknown): void {
    try {
      this.events.publishHostToMain(type, payload)
    } catch (error) {
      if (this.#state === 'running') console.warn(`发布 ${type} 事件失败:`, error)
    }
  }

  #requireRunning(): void {
    if (this.#state !== 'running') {
      throw new ZToolsError(errorCodes.appStopping, 'Application is shutting down')
    }
  }
}
