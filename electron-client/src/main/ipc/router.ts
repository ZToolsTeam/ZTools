import { RecentProjectsService } from '../services/recent-projects-service.js'
import { StartupManagerService } from '../services/startup-manager-service.js'
import { StartupBackupStore } from '../services/startup-backups.js'
import { MacStartupWriter, macStartupHelperPath } from '../services/startup-writer.js'
import { WinStartupReader } from '../services/win-startup-reader.js'
import { WinStartupBackupStore, WinStartupWriter } from '../services/win-startup-writer.js'
import { LanNetworkService } from '../services/lan-network-service.js'
import { NetworkSpeedtestService } from '../services/network-speedtest-service.js'
import { HotkeyProbeService, createPlatformHotkeyProbe } from '../services/hotkey-probe-service.js'
import { HostsManagerService } from '../services/hosts-manager-service.js'
import { HostsBackups } from '../services/hosts-backups.js'
import { MacHostsProvider, macHostsHelperPath } from '../services/hosts-provider.js'
import { WinHostsBackups, WinHostsProvider } from '../services/win-hosts-provider.js'
import { PrivilegedWriteService } from '../services/privileged-write-service.js'
import { ContextMenuService } from '../services/context-menu-service.js'
import { FolderSyncService } from '../services/folder-sync-service.js'
import { NativePathAccessAdapter } from '../platform/native-path-access.js'
import { resolvePathAccessBroker } from '../platform/path-access-broker.js'
import { FontManagerService } from '../services/font-manager-service.js'
import { BrowserBookmarksService } from '../services/browser-bookmarks-service.js'
import { BrowserHistoryService } from '../services/browser-history-service.js'
import { KeyboardLockService, platformInputLockPath } from '../services/keyboard-lock-service.js'
import { DockerManagerService } from '../services/docker-manager-service.js'
import { EnvironmentManagerService } from '../services/environment-manager-service.js'
import { FileUnlockService } from '../services/file-unlock-service.js'
import { MacFileLocks } from '../services/mac-file-locks.js'
import { WinFileLocks } from '../services/win-file-locks.js'
import { SystemEnvironmentProvider } from '../services/environment-provider.js'
import { EnvironmentBackupStore } from '../services/environment-backups.js'
import { DnsBenchmarkService } from '../services/dns-benchmark-service.js'
import { DnsBackupStore } from '../services/dns-backup-store.js'
import { MacDnsNetworkProvider, macDnsHelperPath } from '../services/dns-network-provider.js'
import { WinDnsNetworkProvider } from '../services/win-dns-network-provider.js'
import { NetworkAdapterService } from '../services/network-adapter-service.js'
import { SystemFontProvider, macFontHelperPath } from '../services/font-provider.js'
import { createMacOcrPorts } from '../platform/macos/mac-ocr.js'
import { captureRegionPng, createRegionSelector } from '../platform/region-capture.js'
import { createLocalOcr, paddleOcrModelDirectory } from '../services/ocr/paddle-ocr.js'
import { PADDLE_OCR_MODEL } from '../services/ocr/paddle-ocr-protocol.js'
import { createFormulaOcr, type FormulaOcrPort } from '../services/ocr/formula-ocr.js'
import { FormulaModelStore } from '../services/ocr/formula-model-store.js'
import { FORMULA_MODEL } from '../services/ocr/formula-ocr-protocol.js'
import type { FormulaOcrRequest } from '../../contracts/formula-ocr.js'
import type { ScreenRectangle } from '../services/screen-service.js'
import { ScreenRecorderService } from '../services/screen-recorder-service.js'
import { DesktopWindowPicker } from '../platform/window-picker.js'
import { resolveHostSystemCommands, runCommand as runDecodedCommand } from '../services/host-plugins/shared-utils.js'
import { MacRegionSelection } from '../platform/macos/region-selection.js'
import { CrossPlatformScreenColorPicker } from '../platform/screen-color-picker.js'
import { InteractiveScreenCapture, type AnnotationToolId } from '../platform/screen-capture-overlay.js'
import { captureWindowsDisplaySnapshots } from '../platform/windows/native-screen-capture.js'
import { InteractiveScreenRecordOverlay } from '../platform/screen-record-overlay.js'
import { prepareWin32WindowRecordTarget } from '../platform/windows/window-record-target.js'
import { PinnedImageWindowManager, type PinnedImageOcrResult } from '../platform/pinned-image-window.js'
import {
  InteractiveSelectionCoordinator,
  waitForExternalSelectionGesture
} from '../platform/selection-gesture-waiter.js'
import { HudOverlayController } from '../windows/hud-overlay.js'
import { QuickTranslatePopupController } from '../windows/quick-translate-popup.js'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { MacVisionRunner } from '../platform/macos/vision-runner.js'
import { MediaMetadataService } from '../services/media-metadata-service.js'
import { OfficeDocumentService } from '../services/office-document-service.js'
import { MarkdownDocumentService } from '../services/markdown-document-service.js'
import { MonitorControlService, monitorHelperPath } from '../services/monitor-control-service.js'
import { SshProxyService } from '../services/ssh-proxy-service.js'
import { TlsInspectService } from '../services/tls-inspect-service.js'
import { ProxyConfigurationProvider } from '../services/proxy-configuration.js'
import { bindNativeThemeEvents } from '../platform/native-theme-events.js'
import { createMacPasteAdapter } from '../platform/macos/window-controller.js'
import { showDesktopNotification } from '../platform/desktop-notification.js'
import {
  app,
  BrowserWindow,
  clipboard as electronClipboard,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeTheme,
  nativeImage,
  net as electronNet,
  powerSaveBlocker,
  screen as electronScreen,
  shell as electronShell,
  systemPreferences,
  utilityProcess,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from 'electron'
import { FILE_DROP_CHANNEL, FILE_PASTE_CHANNEL, FileDropService } from '../services/file-drop-service.js'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import fs from 'node:fs'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  canCall,
  DECLARATIVE_SESSION_READONLY_SYSTEM_METHODS,
  isAllowedMethod,
  isInternalPlugin,
  isPlatformSupportedMethod,
  isPrivilegedMethod,
  type AllowedMethod,
  type CallerIdentity
} from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { toLocalizedPublicError } from './error-localizer.js'
import type { ImageOcrRequest } from '../../contracts/image-ocr.js'
import {
  RUNTIME_CAPABILITY_CONTRACT_VERSION,
  SDK_HOST_MAXIMUM_CONTRACT_VERSION
} from '../../contracts/protocol-versions.js'
import { SDK_LANE_HANDSHAKE_CHANNEL } from '../../contracts/sdk-lane-handshake.js'
import { parseReferenceCancellation, REFERENCE_CANCEL_CHANNEL } from '../../contracts/reference-transport.js'
import {
  parseRuntimeCapabilityRequestCancellation,
  RUNTIME_CAPABILITY_REQUEST_CANCEL_CHANNEL
} from '../../contracts/runtime-capability-request-cancel.js'
import {
  NETWORK_REQUEST_CANCEL_CHANNEL
} from '../../contracts/network-request-cancel.js'
import {
  DEFAULT_TIMEOUT_MS,
  IPC_CALL_CHANNEL,
  IPC_SYSTEM_INDEXER_REBUILD_CHANNEL,
  IPC_SYSTEM_INDEXER_STATUS_CHANNEL,
  parseRequest,
  type SystemIndexerRebuildParams,
  type SystemIndexerRebuildResult,
  type SystemIndexerStatusResult,
  type ZToolsRequest,
  type ZToolsResponse
} from '../../contracts/ipc.js'
import { parseShellShortcutsOverrides } from '../../contracts/hotkey-rules.js'
import {
  validateMethodParams,
  type AnalyticsReportParams,
  type ClipboardCopyTextParams,
  type ClipboardFileParams,
  type ClipboardFilesParams,
  type ClipboardImageParams,
  type ConfigGetParams,
  type ConfigSetParams,
  type CredentialV1KeyParams,
  type CredentialV1SetParams,
  type DatabaseBatchParams,
  type DatabaseGetParams,
  type DatabaseKeyParams,
  type DatabaseCompareAndSetParams,
  type DatabasePutParams,
  type DatabaseQueryParams,
  type DatabaseSecurePutParams,
  type DllPluginCallParams,
  type DllPluginClearTaskParams,
  type DllPluginTaskParams,
  type EventEnvelopeParams,
  type EventKeyParams,
  type FileCacheReadChunkParams,
  type FileCacheWriteStartParams,
  type FileCacheParams,
  type FileCombineParams,
  type FileCopyParams,
  type FileFindParams,
  type FilePathParams,
  type FileReadChunkParams,
  type FileReadParams,
  type FileWriteChunkParams,
  type FileWriteHandleParams,
  type FileWriteParams,
  type FileWriteStartParams,
  type NetworkGetCookieParams,
  type NetworkHttpRequestParams,
  type NetworkSetCookieParams,
  type NetworkSetProxyParams,
  type NetworkTransferParams,
  type PluginDataRestoreParams,
  type ProcessExistsParams,
  type ProcessFindParams,
  type ProcessKillByNameParams,
  type ProcessKillParams,
  type ProcessPidParams,
  type PluginInstallParams,
  type PluginInstallStatusParams,
  type PluginIconRefreshParams,
  type PluginKeyParams,
  type PluginOpenParams,
  type PluginWindowCloseParams,
  type ProcessStartParams,
  type ProcessWaitParams,
  type RuntimeCapabilityGrantRevokeParams,
  type RuntimeCapabilityQueryParams,
  type ScreenCaptureParams,
  type ScreenPointParams,
  type ScreenRectParams,
  type SettingsGetParams,
  type SettingsSetParams,
  type ShellOpenExternalParams,
  type ShellPathParams,
  type SystemDarkModeParams,
  type SystemAutostartParams,
  type SystemDiskUsageParams,
  type SystemListRecycleBinParams,
  type SystemRestoreRecycleItemParams,
  type SystemFileIconParams,
  type SystemSearchFilesParams,
  type SystemForceParams,
  type SystemKeyComboParams,
  type SystemKeyParams,
  type SystemMouseClickParams,
  type SystemMouseMoveParams,
  type SystemMouseWheelParams,
  type SystemNotifyParams,
  type SystemPathParams,
  type SystemPreventSleepParams,
  type SystemPowerSessionParams,
  type SystemPowerScheduleParams,
  type SystemShutdownParams,
  type SystemTextParams,
  type TriggerConflictParams,
  type TriggerListParams,
  type TriggerRegisterParams,
  type TriggerSetEnabledParams,
  type UpdateCheckParams,
  type UpdatePackageParams,
  type UserSetTokenParams,
  type WindowCloseConfirmParams,
  type WindowDialogParams,
  type WindowSetAlwaysOnTopParams,
  type WindowSetHeightParams,
  type WindowSetOpacityParams,
  type WindowSetSizeParams,
  type WindowUrlParams,
  type WindowOpenParams,
  type WindowPopoutHandoffTakeParams,
  type DatabaseCompactParams,
  type DeclarativeSessionCloseParams,
  type DeclarativeSessionOpenParams,
  type ProcessTerminatePidParams
} from '../../contracts/method-params.js'
import {
  createBundledManifestReader,
  DeclarativePluginAttributionService
} from '../services/declarative-plugin-attribution-service.js'
import {
  buildDeclarativePopoutUrl,
  isDeclarativeNoViewFeature,
  resolveDeclarativeFeatureCode,
  resolvePluginOpenTarget
} from '../services/declarative-launch.js'
import { isHostCaller, requirePluginPermission } from './plugin-principal.js'
import {
  createNativeRuntimeDiagnosticsFallback,
  getRuntimeDiagnostics,
  RuntimeDiagnosticFailureStore,
  sanitizeRuntimeDiagnosticDetails
} from '../services/runtime-diagnostics.js'
import type { RuntimeDiagnosticFailureInput } from '../services/runtime-diagnostics.js'
import type { CoreServices } from '../services/core-services.js'
import type { FeatureFlagKey, FeatureFlags } from '../services/config-service.js'
import { EventService } from '../services/event-service.js'
import {
  FileSystemService,
  type ResultGrantEntry,
  type ResultGrantOptions,
  type ResultGrantSource
} from '../services/file-system-service.js'
import { PersistedPathGrantStore } from '../services/persisted-path-grant-store.js'
import { expandHomeDir } from '../platform/macos/file-indexer.js'
import { extractDirectoryScanTarget } from '../services/file-search-query.js'
import type { SearchFilesResult } from '../services/sidecar-manager.js'
import { prefetchMacosApplicationIcons, readMacosApplicationIconCached } from '../platform/macos/application-icon.js'
import { prefetchWindowsApplicationIcons, readWindowsIconCached } from '../platform/windows/application-icon.js'
import { ClipboardService } from '../services/clipboard-service.js'
import { DatabaseService } from '../services/database-service.js'
import { electronCredentialProtection } from '../platform/electron-credential-protection.js'
import { DllPluginService } from '../services/dll-plugin-service.js'
import type { NativeInputInjectionAdapter } from '../native-host/native-host-client.js'
import { NativeMediaPathPolicy } from '../services/native-media-policy.js'
import { NetworkService } from '../services/network-service.js'
import { NetworkRequestCancellationService } from '../services/network-request-cancellation-service.js'
import { NetworkRequestCancellationEndpoint } from './network-request-cancellation-endpoint.js'
import { PluginInstallService } from '../services/plugin-install-service.js'
import { createWindowsNativeTrustInstallVerifier } from '../services/native-trust-verifier.js'
import { resolvePluginRuntimeTarget } from '../services/plugin-runtime-target-resolver.js'
import { BuiltinPluginHostService } from '../services/builtin-plugin-host-service.js'
import { isFullyQualifiedPath, isProtectedSystemPath } from '../services/host-plugins/shared-utils.js'
import { ProcessService, type ProcessDiscoveryAdapter } from '../services/process-service.js'
import { PluginIconService } from '../services/plugin-icon-service.js'
import { PluginShortcutService } from '../services/plugin-shortcut-service.js'
import { uninstallPluginWithCleanup } from '../services/plugin-uninstall-flow.js'
import { publishAccountChanged, type AccountEventType } from '../services/account-events.js'
import { PluginStateService } from '../services/plugin-state-service.js'
import {
  RuntimeCapabilityService,
  type RuntimeCapabilityProviders
} from '../services/runtime-capability-service.js'
import { listSystemVolumes, type SystemVolumeSnapshot } from '../services/volume-service.js'
import { createRuntimeCapabilityProviders } from '../services/runtime-capability-providers.js'
import { RUNTIME_CAPABILITY_CATALOG } from '../services/runtime-capability-catalog.js'
import { RUNTIME_PERMISSION_CHANGED_EVENT, type RuntimeCapabilityRecord } from '../../contracts/runtime-capability.js'
import { createRuntimeIdentity } from '../platform/runtime-identity.js'
import { resolveRuntimeIdentityTarget } from '../platform/runtime-identity-target.js'
import { createPathSemanticsAdapter } from '../platform/path-semantics.js'
import type { PathSemanticsAdapter } from '../platform/path-semantics.js'
import { ScreenService } from '../services/screen-service.js'
import type { ScreenClipboardAdapters } from '../platform/screen-clipboard.js'
import {
  createElectronGlobalShortcutAdapter,
  toElectronAccelerator
} from '../platform/common/electron-global-shortcut.js'
import type { SystemPlatformAdapter } from '../platform/system.js'
import { ShellService } from '../services/shell-service.js'
import { RuntimePermissionMonitorService } from '../services/runtime-permission-monitor-service.js'
import { RuntimeCapabilityAuthorizationService } from '../services/runtime-capability-authorization-service.js'
import { RuntimeCapabilityPromptService } from '../services/runtime-capability-prompt-service.js'
import { RuntimeCapabilityRequestCancellationService } from '../services/runtime-capability-request-cancellation-service.js'
import { LoginItemConfigService } from '../services/login-item-config-service.js'
import type { MacosLoginItemAdapter } from '../platform/macos/login-item.js'
import { createWindowsLoginItemAdapter, type WindowsLoginItemAdapter } from '../platform/windows/login-item.js'
import { SystemService } from '../services/system-service.js'
import { RecycleBinService } from '../services/recycle-bin-service.js'
import {
  TriggerService,
  type KeyboardDoubleTapAdapter,
  type MouseTriggerAdapter
} from '../services/trigger-service.js'
import { AutostartService, initializeDefaultAutostart } from '../services/autostart-service.js'
import { WindowService } from '../services/window-service.js'
import {
  DEFAULT_ACCENT_THEME,
  DEFAULT_THEME_SCHEME,
  isAccentTheme,
  isThemeScheme,
  normalizeThemeScheme,
  type AccentTheme,
  type ThemeScheme
} from '../windows/main-window.js'
import type { WindowRegistry } from '../windows/window-registry.js'
import { PluginWindowManager } from '../windows/plugin-window-manager.js'
import { constructWithRouterRollback, type RouterConstructionScope } from './router-construction.js'
import type { ReferenceFileResources } from '../protocol/reference-file-resources.js'
import type { PathGrantService } from '../services/path-grant-service.js'
import type { ReferenceIpcEndpoint } from './reference-endpoint.js'
import {
  createSdkLaneHandshakeReply,
  dispatchTrustedSdkLaneCall,
  getTrustedSdkLaneContext,
  isCurrentTrustedSdkLaneContext,
  selectTrustedSdkLaneDispatch,
  type TrustedSdkLaneContext
} from './sdk-lane-dispatch.js'
import { PluginSessionManager } from '../windows/plugin-session-manager.js'
import { ToolRuntimeRegistry } from '../tool-runtime/registry.js'
import {
  loadCommonLibsTrustBundle,
  parseStrictCommonLibsJson,
  validateCommonLibsPublicKeysSchema,
  type CommonLibsTrustBundle
} from '../tool-runtime/core/commonlibs-trust.js'
import type { UpdateProgress } from '../services/update-service.js'
import type { ResourceRoot } from '../protocol/ztools-protocol.js'
import {
  getLocaleSetting,
  getResolvedLocale,
  setLocale,
  t,
  type LocaleSetting,
  type SupportedLocale
} from '../i18n/index.js'

/**
 * 把宿主自己产生、即将返回给调用窗口的路径登记为结果授权。只给宿主窗口（type:'main'）；
 * 登记失败（窗口已关闭等）或有条目被跳过时只记一次 warn，不影响结果返回。
 */
export async function grantResultsForCaller(
  files: FileSystemService,
  caller: CallerIdentity,
  entries: readonly ResultGrantEntry[],
  source: ResultGrantSource,
  options: ResultGrantOptions = {}
): Promise<void> {
  if (caller.type !== 'main' || entries.length === 0) return
  try {
    const summary = await files.grantResultPaths(caller, entries, source, options)
    // An indexed file can disappear while a search is in flight.
    if (summary.skipped > 0) console.warn('结果路径授权跳过', { source, skipped: summary.skipped })
  } catch (error) {
    console.warn('结果路径授权失败', error instanceof Error ? error.message : String(error))
  }
}

/** 文件搜索 / dir: 扫描结果：files（含 is_dir）与 dir: 的 subdirs（只读）；回收站条件见 FileSystemService.grantResultPaths */
export async function grantSearchResultsForCaller(
  query: string,
  result: SearchFilesResult,
  caller: CallerIdentity,
  files: FileSystemService
): Promise<void> {
  const entries: ResultGrantEntry[] = []
  for (const file of Array.isArray(result?.files) ? result.files : []) {
    // is_dir 不是明确的 false 时按目录处理（不给回收站）；FileSystemService 另外会 lstat 核对
    if (typeof file?.path === 'string') entries.push({ path: file.path, isDir: file.is_dir !== false })
  }
  for (const subdir of Array.isArray(result?.subdirs) ? result.subdirs : []) {
    if (typeof subdir?.path === 'string') entries.push({ path: subdir.path, isDir: true })
  }
  const scanDir = extractDirectoryScanTarget(String(query ?? '')) ?? ''
  if (!scanDir) {
    await grantResultsForCaller(files, caller, entries, 'search')
    return
  }
  // dir: 扫描已跳过子项里的链接；这里仍按真实路径核对（纵深防御）：只登记真实路径在扫描根之内的结果（扫描根本身可以是链接，如 /tmp）
  await grantResultsForCaller(files, caller, entries, 'dir-scan', { scanRoot: expandHomeDir(scanDir) })
}

/** 进程列表里的可执行文件路径（只读），让「在访达 / 资源管理器中显示」能用 */
export async function grantProcessPathsForCaller(
  rows: unknown,
  caller: CallerIdentity,
  files: FileSystemService
): Promise<void> {
  if (!Array.isArray(rows)) return
  const entries: ResultGrantEntry[] = []
  for (const row of rows) {
    const value = (row as { path?: unknown } | null)?.path
    if (typeof value === 'string' && value !== '') entries.push({ path: value, isDir: false })
  }
  await grantResultsForCaller(files, caller, entries, 'process')
}

const RESULT_FILE_PATH_KEYS = new Set([
  'outputPath',
  'savedPath',
  'filePath',
  'outputFile',
  'archivePath',
  'tempFile',
  'targetPath'
])
const RESULT_DIR_PATH_KEYS = new Set(['outputDir', 'targetDir', 'extractedDir', 'destinationDir'])
const RESULT_FILE_ARRAY_KEYS = new Set(['outputPaths', 'outputFiles', 'generatedFiles'])
const RESULT_OBJECT_ARRAY_KEYS = new Set(['files', 'outputs', 'items', 'artifacts', 'entries', 'results'])

/**
 * 从工具原语 / DLL 插件标准返回值中按白名单键名提取已落盘的绝对路径。
 * 限制递归深度避免异常嵌套结构开销，只提取绝对路径，具体存在性与符号链接检查交由 FileSystemService.grantResultPaths 统一把关。
 */
export function extractGeneratedResultPaths(payload: unknown, depth = 0): ResultGrantEntry[] {
  if (!payload || typeof payload !== 'object' || depth > 4) return []
  const entries: ResultGrantEntry[] = []
  const push = (value: unknown, isDir: boolean): void => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed && path.isAbsolute(trimmed)) {
        entries.push({ path: trimmed, isDir })
      }
    }
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (typeof item === 'string') {
        push(item, false)
      } else if (item && typeof item === 'object') {
        entries.push(...extractGeneratedResultPaths(item, depth + 1))
      }
    }
    return entries
  }
  const rec = payload as Record<string, unknown>
  for (const [key, value] of Object.entries(rec)) {
    if (RESULT_FILE_PATH_KEYS.has(key)) {
      push(value, false)
    } else if (RESULT_DIR_PATH_KEYS.has(key)) {
      push(value, true)
    } else if (RESULT_FILE_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      for (const item of value) push(item, false)
    } else if (RESULT_OBJECT_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object') {
          const itemRec = item as Record<string, unknown>
          const itemIsDir = itemRec.isDir === true || itemRec.isDirectory === true
          if (typeof itemRec.path === 'string') push(itemRec.path, itemIsDir)
          entries.push(...extractGeneratedResultPaths(itemRec, depth + 1))
        }
      }
    } else if (key === 'data' && value && typeof value === 'object') {
      entries.push(...extractGeneratedResultPaths(value, depth + 1))
    }
  }
  return entries
}

/** 统一包装 ToolRuntimeRegistry 派生的 14 个 tool_* 处理器：成功产出磁盘路径时自动签发 'tool-output' 结果授权 */
function wrapToolRuntimeHandlersWithResultGrants<
  T extends Record<string, (params: unknown, caller: CallerIdentity, signal: AbortSignal) => Promise<unknown>>
>(handlers: T, files: FileSystemService): T {
  const wrapped: Record<string, (params: unknown, caller: CallerIdentity, signal: AbortSignal) => Promise<unknown>> = {}
  for (const [method, handler] of Object.entries(handlers)) {
    wrapped[method] = async (params, caller, signal) => {
      const result = await handler(params, caller, signal)
      if (caller.type === 'main' && result && typeof result === 'object') {
        const entries = extractGeneratedResultPaths(result)
        if (entries.length > 0) {
          await grantResultsForCaller(files, caller, entries, 'tool-output')
        }
      }
      return result
    }
  }
  return wrapped as T
}

/** 为原生 DLL 或 BuiltinPluginHostService 产出的路径/扫描目录签发受控结果授权 */
async function grantDllCallResultsForCaller(
  pluginName: string,
  funcName: string,
  result: unknown,
  caller: CallerIdentity,
  files: FileSystemService
): Promise<void> {
  if (caller.type !== 'main' || !result || typeof result !== 'object') return
  const normalizedPlugin = pluginName.trim().toLowerCase()
  const normalizedFunc = funcName.trim().toLowerCase()
  const rec = result as Record<string, unknown>
  const nested = rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : undefined

  if (
    (normalizedPlugin === 'processmonitorplugin' || normalizedPlugin === 'processplugin') &&
    normalizedFunc === 'getprocesslist'
  ) {
    const rows = nested?.processes ?? rec.processes ?? (Array.isArray(rec.data) ? rec.data : undefined)
    await grantProcessPathsForCaller(rows, caller, files)
    return
  }

  if (normalizedPlugin === 'moverplugin' && normalizedFunc === 'scancandidates') {
    const candidates = nested?.candidates ?? rec.candidates ?? (Array.isArray(rec.data) ? rec.data : [])
    if (Array.isArray(candidates)) {
      const entries: ResultGrantEntry[] = []
      for (const item of candidates) {
        if (!item || typeof item !== 'object') continue
        const candidate = item as Record<string, unknown>
        for (const field of ['sourcePath', 'path', 'targetPath']) {
          const val = candidate[field]
          if (typeof val === 'string' && val.trim() && path.isAbsolute(val.trim())) {
            entries.push({ path: val.trim(), isDir: true })
          }
        }
      }
      if (entries.length > 0) {
        await grantResultsForCaller(files, caller, entries, 'common-folder')
      }
    }
    return
  }

  const generated = extractGeneratedResultPaths(result)
  if (generated.length > 0) {
    const source: ResultGrantSource = normalizedPlugin === 'screencaptureplugin' ? 'screenshot' : 'dll-output'
    await grantResultsForCaller(files, caller, generated, source)
  }
}

interface DiagnosticLogFileItem {
  name: string
  path: string
  category: 'main' | 'plugin' | 'service' | 'installer'
  size: number
  lastModified: string
}

function formatDateCompactLocal(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}${m}${d}`
}

function formatDateDashedLocal(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseMainLogTimestamp(name: string, fallbackMs: number): number {
  const match = /^info-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})?-PID\d+\.log$/i.exec(name)
  if (!match) return fallbackMs
  return new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(match[7] || 0)
  ).getTime()
}

/** 宿主专用受控诊断日志收集：仅按白名单正则匹配当日日志文件并只对命中文件签发只读结果授权，绝不暴露安装目录 */
async function collectDiagnosticLogFiles(
  referenceTimeMs: number,
  appDir: string,
  tempDir: string,
  cwdDir: string
): Promise<DiagnosticLogFileItem[]> {
  const refDate = new Date(referenceTimeMs)
  const today = formatDateCompactLocal(refDate)
  const todayDashed = formatDateDashedLocal(refDate)
  const parentDir = path.dirname(cwdDir)

  const runtimeDirs = [...new Set([
    appDir ? path.join(appDir, 'Log') : '',
    path.join(cwdDir, 'Log'),
    path.join(parentDir, 'Log'),
    path.join(cwdDir, 'win10_log'),
    path.join(parentDir, 'win10_log')
  ].filter(Boolean).map((dir) => path.resolve(dir)))]

  const scanPlainFiles = async (dir: string): Promise<Array<{ name: string; path: string; size: number; lastModified: string; mtimeMs: number }>> => {
    try {
      const dirents = await fs.promises.readdir(dir, { withFileTypes: true })
      const matched: Array<{ name: string; path: string; size: number; lastModified: string; mtimeMs: number }> = []
      for (const dirent of dirents) {
        if (!dirent.isFile()) continue
        const fullPath = path.join(dir, dirent.name)
        const stat = await fs.promises.lstat(fullPath).catch(() => undefined)
        if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue
        matched.push({
          name: dirent.name,
          path: fullPath,
          size: stat.size,
          lastModified: stat.mtime.toISOString(),
          mtimeMs: stat.mtimeMs
        })
      }
      return matched
    } catch {
      return []
    }
  }

  const runtimeFiles = (await Promise.all(runtimeDirs.map((dir) => scanPlainFiles(dir)))).flat()
  const tempFiles = tempDir ? await scanPlainFiles(path.resolve(tempDir)) : []

  const pluginLogRe = new RegExp(`Plugin_${today}\\.log$`, 'i')
  const mainLogRe = new RegExp(`^info-${today}\\d{6,9}-PID\\d+\\.log$`, 'i')
  const installerLogRe = new RegExp(`^ztools_setup_${today}\\d{6}.*\\.log$`, 'i')
  const serviceLogName = `ztoolsservice_${todayDashed}.log`

  const mainLogs = runtimeFiles
    .filter((file) => mainLogRe.test(file.name))
    .sort((a, b) => Math.abs(parseMainLogTimestamp(a.name, a.mtimeMs) - referenceTimeMs) - Math.abs(parseMainLogTimestamp(b.name, b.mtimeMs) - referenceTimeMs))
    .slice(0, 10)
    .map((file): DiagnosticLogFileItem => ({ name: file.name, path: file.path, category: 'main', size: file.size, lastModified: file.lastModified }))

  const pluginLogs = runtimeFiles
    .filter((file) => pluginLogRe.test(file.name))
    .map((file): DiagnosticLogFileItem => ({ name: file.name, path: file.path, category: 'plugin', size: file.size, lastModified: file.lastModified }))

  const serviceLogs = runtimeFiles
    .filter((file) => file.name.toLowerCase() === serviceLogName)
    .map((file): DiagnosticLogFileItem => ({ name: file.name, path: file.path, category: 'service', size: file.size, lastModified: file.lastModified }))

  const installerLogs = tempFiles
    .filter((file) => installerLogRe.test(file.name))
    .map((file): DiagnosticLogFileItem => ({ name: file.name, path: file.path, category: 'installer', size: file.size, lastModified: file.lastModified }))

  return [...mainLogs, ...pluginLogs, ...serviceLogs, ...installerLogs]
}

/** system_list_volumes 返回的卷根（主进程枚举出的挂载点）：只读、精确路径、不递归，让「打开此分区」能用；不给回收站，也不授权卷内任何内容 */
export async function grantVolumeRootsForCaller(
  snapshot: SystemVolumeSnapshot,
  caller: CallerIdentity,
  files: FileSystemService
): Promise<void> {
  const entries: ResultGrantEntry[] = []
  for (const volume of Array.isArray(snapshot?.volumes) ? snapshot.volumes : []) {
    if (typeof volume?.path === 'string' && volume.path !== '') entries.push({ path: volume.path, isDir: true })
  }
  await grantResultsForCaller(files, caller, entries, 'volume')
}

/** filesearch_open / reveal / sha256 / quick_look 的目标：与 shell_* 一样必须是调用窗口已授权（含结果授权）的路径 */
export async function resolveFileSearchTarget(
  files: FileSystemService,
  params: unknown,
  caller: CallerIdentity
): Promise<string> {
  const input = params as { path?: string; fullPath?: string }
  return files.resolveAuthorizedPath(String(input?.path ?? input?.fullPath ?? ''), caller, 'read', false)
}

/** Authorize actual search results before returning them to the requesting host window. */
export async function searchFilesForCaller(
  params: SystemSearchFilesParams,
  caller: CallerIdentity,
  sidecars: CoreServices['sidecars'],
  files: FileSystemService
) {
  const options: { scope?: SystemSearchFilesParams['scope']; sortBy?: SystemSearchFilesParams['sortBy'] } = {}
  if (params.scope) options.scope = params.scope
  if (params.sortBy) options.sortBy = params.sortBy
  const result = await sidecars.searchFiles(params.query, params.limit ?? 20, options)
  await grantSearchResultsForCaller(params.query, result, caller, files)
  return result
}

const INDEXER_REBUILD_ALLOWED_SCANNERS = new Set(['auto', 'usn', 'directory'])

/** 校验 system_indexer_status 入参（仅允许空对象或省略） */
export function assertSystemIndexerStatusParams(params: unknown): void {
  if (params === undefined || params === null) return
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'system_indexer_status params must be an object')
  }
  if (Object.keys(params as Record<string, unknown>).length > 0) {
    throw new ZToolsError(errorCodes.invalidRequest, 'system_indexer_status does not accept parameters')
  }
}

/** 校验并解析 system_indexer_rebuild 入参 */
export function parseSystemIndexerRebuildParams(params: unknown): SystemIndexerRebuildParams {
  if (params === undefined || params === null) return {}
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'system_indexer_rebuild params must be an object')
  }
  const rec = params as Record<string, unknown>
  const allowedKeys = new Set(['targetPath', 'scanner'])
  if (Object.keys(rec).some((key) => !allowedKeys.has(key))) {
    throw new ZToolsError(errorCodes.invalidRequest, 'system_indexer_rebuild contains unknown parameters')
  }
  let targetPath: string | undefined
  if (rec.targetPath !== undefined) {
    if (typeof rec.targetPath !== 'string' || rec.targetPath.trim().length === 0 || rec.targetPath.length > 1024) {
      throw new ZToolsError(errorCodes.invalidRequest, 'system_indexer_rebuild targetPath must be a non-empty string')
    }
    targetPath = rec.targetPath.trim()
  }
  let scanner: 'auto' | 'usn' | 'directory' | undefined
  if (rec.scanner !== undefined) {
    if (typeof rec.scanner !== 'string' || !INDEXER_REBUILD_ALLOWED_SCANNERS.has(rec.scanner)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'system_indexer_rebuild scanner must be auto, usn, or directory')
    }
    scanner = rec.scanner as 'auto' | 'usn' | 'directory'
  }
  return {
    ...(targetPath !== undefined ? { targetPath } : {}),
    ...(scanner !== undefined ? { scanner } : {})
  }
}

/** 受控内部索引诊断状态查询：仅宿主主窗口可调用，严禁第三方插件或失效会话访问 */
export async function getSystemIndexerStatusForCaller(
  caller: CallerIdentity,
  sidecars: CoreServices['sidecars']
): Promise<SystemIndexerStatusResult> {
  if (!isHostCaller(caller)) {
    throw new ZToolsError(errorCodes.permissionDenied, 'Only host shell can inspect indexer status')
  }
  const status = sidecars.getStatus().indexer
  let totalIndexed = 0
  let indexedDrives: string[] = []
  let indexing = false
  let runtimeError = status.lastError

  if (status.state === 'running') {
    try {
      const stats = await sidecars.getStats()
      totalIndexed = Number.isFinite(stats.total_indexed) ? stats.total_indexed : 0
      indexedDrives = Array.isArray(stats.indexed_drives) ? [...stats.indexed_drives] : []
      indexing = stats.indexing === true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn('[IpcRouter] 读取索引引擎实时统计失败:', message)
      runtimeError = runtimeError ?? message
    }
  }

  return {
    mode: status.mode,
    state: status.state,
    serviceState: status.serviceState,
    totalIndexed,
    indexedDrives,
    indexing,
    lastError: runtimeError
  }
}

/** 受控内部索引恢复与全盘重建入口：仅宿主主窗口可调用 */
export async function rebuildSystemIndexerForCaller(
  params: unknown,
  caller: CallerIdentity,
  sidecars: CoreServices['sidecars'],
  dataRoot: string
): Promise<SystemIndexerRebuildResult> {
  if (!isHostCaller(caller)) {
    throw new ZToolsError(errorCodes.permissionDenied, 'Only host shell can rebuild file index')
  }
  const parsed = parseSystemIndexerRebuildParams(params)
  const cachePath = path.join(dataRoot, 'cache', 'file-index.zidx')
  return await sidecars.rebuildIndex({
    ...(parsed.targetPath ? { targetPath: parsed.targetPath } : {}),
    ...(parsed.scanner ? { scanner: parsed.scanner } : {}),
    cachePath
  })
}

type Handler = (params: unknown, caller: CallerIdentity, signal: AbortSignal) => Promise<unknown>
interface PendingLegacyCall {
  readonly method: string
  readonly controller: AbortController
}
export interface ReferenceRuntimeAttachment {
  readonly resources?: ReferenceFileResources
  readonly grants?: Pick<PathGrantService, 'reference'>
  readonly endpoint: Pick<ReferenceIpcEndpoint, 'call' | 'cancel' | 'acceptDrop'>
  closeIngress(): void
  drain(): Promise<void>
  stop(): Promise<void>
}

type RouterAppAdapter = Pick<
  typeof app,
  'getPath' | 'getAppPath' | 'isPackaged' | 'runningUnderARM64Translation' | 'getFileIcon'
> & Partial<Pick<typeof app, 'getLocale'>>

import {
  hideOverlayCallerWindowForCaller,
  isLauncherCaller,
  type OverlayLauncherWindowAdapter
} from './overlay-caller-window.js'
export {
  hideOverlayCallerWindowForCaller,
  isLauncherCaller,
  type HideOverlayCallerWindowOptions,
  type OverlayCallerWindowLike,
  type OverlayLauncherWindowAdapter
} from './overlay-caller-window.js'

export interface IpcRouterOptions {
  pluginResources: {
    webRoot: ResourceRoot
    pluginRoot: string
  }
  toggleMainWindow(): void
  /** 通过 SuperPanelController 单一安全咽喉打开栏 1 自定义快捷项 */
  openPinnedCustom?: (pinKey: string) => Promise<void>
  /** 按 pinKey 解析栏 1 自定义快捷项展示名称，用于快捷键冲突提示回显 */
  resolvePinnedCustomLabel?: (pinKey: string) => string | null
  /** 悬浮条窗口控制器适配：供全屏取色/框选/OCR 按帧同步状态机隐窗与恢复 */
  launcherWindow?: OverlayLauncherWindowAdapter
  forwardHotkeyToRecorder?(accelerator: string): Promise<boolean> | boolean
  /** 冷启动时若 triggers.json 尚未初始化，用于自动建立全局唤醒热键 */
  initialWakeHotkey?: string
  closeConfirmationResolved(action?: 'minimize' | 'exit' | 'cancel'): void
  screenClipboardAdapters: ScreenClipboardAdapters
  systemPlatformAdapter: SystemPlatformAdapter
  processDiscoveryAdapter: ProcessDiscoveryAdapter
  pathSemanticsAdapter?: PathSemanticsAdapter
  runtimeCapabilityProviders?: RuntimeCapabilityProviders
  loginItems?: MacosLoginItemAdapter
  windowsLoginItems?: WindowsLoginItemAdapter
  reloadMainWindow?: () => Promise<void>
  pluginState?: PluginStateService
  onDarkModeChanged?: (enabled: boolean) => void
  onAccentChanged?: (accent: AccentTheme) => void
  onSchemeChanged?: (scheme: ThemeScheme) => void
  onLocaleChanged?: (locale: SupportedLocale) => void
  onTrayStatePossiblyChanged?: () => void
  /** 宿主关键子进程 pid（Electron 子进程、侧车、Native Host），结束进程时受保护；缺省按 app.getAppMetrics 等组装 */
  protectedProcessPids?: () => Promise<Iterable<number>> | Iterable<number>
  /** 自定义插件与数据目录控制器（仅 main 可调用） */
  dataRootController?: {
    getInfo: () => {
      readonly currentPath: string
      readonly configuredPath: string | null
      readonly defaultPath: string
      readonly source: 'default' | 'custom' | 'portable' | 'cli'
      readonly pendingRestart: boolean
      readonly fallbackWarning?: string | undefined
    }
    setCustomPath: (nextPath: string | null) =>
      | { ok: true; info: ReturnType<NonNullable<IpcRouterOptions['dataRootController']>['getInfo']> }
      | { ok: false; reason: string }
    relaunchApp?: () => void
  }
  /** 仅非打包开发态生效：允许展示并运行数据目录中预置的 draft 草稿插件 */
  devAllowDrafts?: boolean
  /** 仅非打包开发态生效：本地预置 CommonLibs V2 工具池的额外开发公钥文件路径 */
  devCommonLibsPublicKeysPath?: string
}

const credentialV1Methods = new Set([
  'credential_v1_status',
  'credential_v1_compare_and_set',
  'credential_v1_set',
  'credential_v1_get',
  'credential_v1_delete'
])

/** Only DLL-call failures log request-derived identifiers; credential payloads are never inspected. */
/**
 * 平台能力边界：处理函数以 NOT_SUPPORTED 明确声明当前平台不提供该能力（例如开发环境不允许替换应用）。
 * 这类失败是可预期的，路由层只记 info，不打印堆栈；其余失败（包括普通 Error）照常按故障记录。
 */
export function isIpcCapabilityBoundary(error: unknown): boolean {
  return error instanceof ZToolsError && error.code === errorCodes.notSupported
}

/**
 * 数据库可选键未命中：db_get / db_get_secure 读取尚未写入的键时返回 DATABASE_KEY_NOT_FOUND，
 * SDK 与宿主存储层均按 null 处理；保留线协议错误码以兼容调用方，但不作为宿主故障打印堆栈或警告。
 */
export function isMissingDatabaseKeyError(
  request: Pick<ZToolsRequest, 'method'> | undefined,
  error: unknown
): boolean {
  return error instanceof ZToolsError &&
    error.code === errorCodes.databaseKeyNotFound &&
    (request?.method === 'db_get' || request?.method === 'db_get_secure')
}

export type ScreenMediaAccessStatus = ReturnType<typeof systemPreferences.getMediaAccessStatus>
export const SCREEN_RECORDING_PERMISSION_HOST_CODE = 'SCREEN_RECORDING_PERMISSION_DENIED'

/** macOS 屏幕录制权限被拒的统一错误：PERMISSION_DENIED + 细分 hostCode（插件据此展示授权引导） */
export function screenRecordingPermissionError(): ZToolsError {
  return new ZToolsError(errorCodes.permissionDenied, t('screenCapture.error.permissionDenied'), {
    hostCode: SCREEN_RECORDING_PERMISSION_HOST_CODE,
    i18nKey: 'screenCapture.error.permissionDenied',
    public: { hostCode: SCREEN_RECORDING_PERMISSION_HOST_CODE }
  })
}

/**
 * 屏幕取色前的权限预检（与 screen-capture-overlay 一致）：macOS 已明确拒绝/受限时直接返回权限错误，
 * 不再进入取色流程后被底层 “Failed to get sources.” 吞成宿主内部错误；not-determined 放行，让系统弹出授权请求。
 */
export function assertScreenPickPermission(platform: string, getStatus: () => ScreenMediaAccessStatus): void {
  if (platform !== 'darwin') return
  const status = getStatus()
  if (status === 'denied' || status === 'restricted') throw screenRecordingPermissionError()
}

/** 取色底层抛出的非宿主错误：macOS 未授权且为捕获阶段失败时归为权限错误，否则归为屏幕捕获失败（SCREEN_ERROR），不再显示“宿主内部错误” */
export function toScreenPickFailure(error: unknown, platform: string, getStatus: () => ScreenMediaAccessStatus): ZToolsError {
  if (error instanceof ZToolsError) return error
  // 只有捕获阶段的失败（desktopCapturer 取不到画面源）才可能是权限问题；其他异常（如取色窗口加载失败）保留为捕获失败并记录原因
  const message = error instanceof Error ? error.message : String(error)
  if (platform === 'darwin' && /failed to get sources|capture/i.test(message) && getStatus() !== 'granted') return screenRecordingPermissionError()
  console.warn('[ScreenPick] 屏幕取色失败', error)
  return new ZToolsError(errorCodes.screenError, t('colorPicker.error.captureFailed'), {
    i18nKey: 'colorPicker.error.captureFailed',
    hostCode: 'SCREEN_PICK_CAPTURE_FAILED'
  })
}

/**
 * 调用方主动取消：服务以 CANCELLED 明确声明操作由调用方中止（如页面切换、组件卸载或新请求覆盖旧任务）。
 * 这类结果属预期协议返回而非宿主故障：保留线协议错误码返回给调用方，但不打印错误堆栈或警告。
 */
export function isExpectedIpcCancellationError(error: unknown): boolean {
  return error instanceof ZToolsError && error.code === errorCodes.cancelled
}

export function getIpcFailureLogIdentifierFields(
  request: ZToolsRequest | undefined
): { readonly dllId?: string; readonly functionName?: string } {
  if (request && credentialV1Methods.has(request.method)) return {}
  const params = request?.params
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return {}
  const identifiers = params as Record<string, unknown>
  return {
    ...(typeof identifiers.plugin === 'string' ? { dllId: identifiers.plugin } : {}),
    ...(typeof identifiers.func === 'string' ? { functionName: identifiers.func } : {})
  }
}

function deferredCapability(capability: string, phase: 'M3' | 'M3/M4' | 'M4' | 'M5' | 'M6'): never {
  throw new ZToolsError(
    errorCodes.notSupported,
    `${capability} is not enabled yet; waiting for ${phase} security pipeline`
  )
}

/**
 * 校验来源 WebContents 实例与页面 URL。
 * - 主程序 WebContents 必须来自 ztools://web/；
 * - 普通与内置插件 WebContents 必须来自匹配的 ztools://plugins/<pluginId>/；
 * - 针对官方受信任内置插件强化协议与域隔离校验。
 */
export function validateCallerWebContents(
  caller: CallerIdentity,
  sender?: { getURL?(): string; session?: unknown }
): void {
  if (!sender || typeof sender.getURL !== 'function') return
  const senderUrl = sender.getURL()
  if (!senderUrl || senderUrl === '' || senderUrl === 'about:blank') return

  try {
    const parsed = new URL(senderUrl)
    if (caller.type === 'main') {
      if (parsed.protocol === 'ztools:' && parsed.hostname !== 'web') {
        throw new ZToolsError(errorCodes.permissionDenied, 'Invalid main application WebContents origin')
      }
    } else if (caller.type === 'plugin' && caller.pluginId) {
      if (parsed.protocol !== 'ztools:') {
        throw new ZToolsError(errorCodes.permissionDenied, 'Invalid plugin WebContents origin protocol')
      }
      if (parsed.hostname === 'plugins') {
        const segments = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent)
        const targetPluginId = segments[0]
        if (targetPluginId && targetPluginId.toLowerCase() !== caller.pluginId.toLowerCase()) {
          throw new ZToolsError(errorCodes.permissionDenied, 'WebContents origin URL does not match registered plugin identity')
        }
      } else if (isInternalPlugin(caller.pluginId)) {
        // 内置插件若使用 ztools 协议，只允许 plugins 或 web（宿主面板融合模式）
        if (parsed.hostname !== 'web') {
          throw new ZToolsError(errorCodes.permissionDenied, 'Invalid built-in plugin origin URL protocol')
        }
      } else {
        throw new ZToolsError(errorCodes.permissionDenied, 'Third-party plugin pages must run on the plugins origin')
      }
    }
  } catch (err) {
    if (err instanceof ZToolsError) throw err
  }
}

/**
 * 拦截第三方插件伪造 pluginId 参数攻击场景。
 * 第三方插件在调用非 plugin_open API 时，禁止在入参中显式指定其它插件 ID。
 */
export function assertNoPluginIdSpoofing(caller: CallerIdentity, request: ZToolsRequest): void {
  if (caller.type !== 'plugin' || isInternalPlugin(caller.pluginId)) return
  if (request.method === 'plugin_open') return

  if (typeof request.params === 'object' && request.params !== null) {
    const raw = request.params as Record<string, unknown>
    if ('pluginId' in raw && typeof raw.pluginId === 'string' && caller.pluginId) {
      if (raw.pluginId.toLowerCase() !== caller.pluginId.toLowerCase()) {
        throw new ZToolsError(errorCodes.permissionDenied, 'Caller pluginId does not match registered identity')
      }
    }
  }
}

/**
 * 统一鉴权引擎：来源校验、防参数伪造以及特权方法安全分级鉴权。
 */
export function authorizeIpcRequest(
  caller: CallerIdentity,
  request: ZToolsRequest,
  sender?: { getURL?(): string; session?: unknown }
): asserts request is ZToolsRequest & { method: AllowedMethod } {
  // 1. 基础合法方法校验
  if (!isAllowedMethod(request.method)) {
    throw new ZToolsError(errorCodes.methodNotFound, `Unknown method: ${request.method}`)
  }

  // 2. 基础调用角色 capability 校验
  if (!canCall(request.method, caller)) {
    throw new ZToolsError(errorCodes.permissionDenied, `Caller is not authorized to access: ${request.method}`)
  }

  // 3. WebContents 来源 URL 与会话安全隔离校验
  validateCallerWebContents(caller, sender)

  // 4. 参数伪造攻击防御
  assertNoPluginIdSpoofing(caller, request)

  // 5. 特权方法严格安全隔离校验：第三方插件窗口、主窗口第三方声明式插件会话及失效会话统一拦截
  if (isPrivilegedMethod(request.method)) {
    if (caller.type === 'plugin' && !isInternalPlugin(caller.pluginId)) {
      throw new ZToolsError(
        errorCodes.permissionDenied,
        `Third-party plugins are not authorized to call privileged method: ${request.method}`
      )
    }
    if (caller.type === 'main') {
      if (caller.stalePluginSession) {
        throw new ZToolsError(
          errorCodes.permissionDenied,
          `Stale plugin session is not authorized to call privileged method: ${request.method}`
        )
      }
      if (
        caller.attributedPlugin &&
        !isInternalPlugin(caller.attributedPlugin.pluginId) &&
        !DECLARATIVE_SESSION_READONLY_SYSTEM_METHODS.has(request.method)
      ) {
        throw new ZToolsError(
          errorCodes.permissionDenied,
          `Third-party declarative plugins are not authorized to call privileged method: ${request.method}`
        )
      }
    }
  }

  // 6. 受控回收站精细权限校验：仅主窗口（宿主自身或同时声明 fs + system 权限的声明式插件）可调用
  if (request.method === 'system_list_recycle_bin' || request.method === 'system_restore_recycle_item') {
    assertRecycleBinCallerAuthorized(caller)
  }
}

/**
 * 受控 Windows 回收站 IPC 精细权限校验：
 * - 拒绝非主窗口调用（受信任 internal-* 内置插件除外）；
 * - 拒绝失效插件会话（stalePluginSession）；
 * - 主窗口内带归属声明式插件必须同时声明 fs 与 system 权限。
 */
export function assertRecycleBinCallerAuthorized(caller: CallerIdentity): void {
  if (caller.type === 'plugin') {
    if (isInternalPlugin(caller.pluginId)) return
    throw new ZToolsError(errorCodes.permissionDenied, 'Plugins are not authorized to access recycle bin')
  }
  if (caller.type !== 'main') {
    throw new ZToolsError(errorCodes.permissionDenied, 'Caller is not authorized to access recycle bin')
  }
  if (caller.stalePluginSession) {
    throw new ZToolsError(errorCodes.permissionDenied, 'Stale plugin session is not authorized to access recycle bin')
  }
  if (caller.attributedPlugin && !isInternalPlugin(caller.attributedPlugin.pluginId)) {
    const { permissions } = caller.attributedPlugin
    if (!permissions.has('fs') || !permissions.has('system')) {
      throw new ZToolsError(
        errorCodes.permissionDenied,
        'Declarative plugin must declare both "fs" and "system" permissions to access recycle bin'
      )
    }
  }
}

/** 使用进程监控兜底（读取进程列表、结束进程等）的插件 */
const PROCESS_MONITOR_FALLBACK_PLUGINS = new Set(['process-monitor', 'kill-process', 'boost', 'flow-guard'])

/**
 * dllplugin_call 落到宿主进程监控实现时的调用方限制：
 * 宿主自身与 internal-* 受信任插件放行；其余只放行使用进程监控能力的插件（按 pluginId 或会话归属的 pluginId）。
 */
export function isProcessMonitorFallbackAllowed(caller: CallerIdentity): boolean {
  if (isHostCaller(caller)) return true
  if (caller.type === 'plugin' && isInternalPlugin(caller.pluginId)) return true
  const callerPluginId = caller.attributedPlugin?.pluginId ?? (caller.type === 'plugin' ? caller.pluginId : undefined)
  return callerPluginId !== undefined && PROCESS_MONITOR_FALLBACK_PLUGINS.has(callerPluginId)
}

/**
 * dllplugin_call 落到宿主内置处理器时的调用方限制：
 * 宿主自身与 internal-* 受信任插件可调用任意处理器；其余插件只能调用自己对应的处理器
 * （独立插件窗口按 pluginId，主窗口声明式插件按会话归属的 pluginId；失效会话不放行）。
 */
export function isBuiltinPluginFallbackAllowed(
  caller: CallerIdentity,
  targetPlugin: string,
  normalize: (pluginName: string) => string | null
): boolean {
  if (isHostCaller(caller)) return true
  if (caller.type === 'plugin' && isInternalPlugin(caller.pluginId)) return true
  const callerPluginId = caller.attributedPlugin?.pluginId ?? (caller.type === 'plugin' ? caller.pluginId : undefined)
  const callerCanonical = callerPluginId ? normalize(callerPluginId) : null
  return callerCanonical !== null && callerCanonical === normalize(targetPlugin)
}

/**
 * 供测试与安全审计验证请求鉴权结果的公开帮助函数。
 */
export function dispatchAuthorizedIpcRequest(
  caller: CallerIdentity,
  request: ZToolsRequest,
  sender?: { getURL?(): string; session?: unknown }
): { success: true } | { success: false; error: { code: string; message: string } } {
  try {
    authorizeIpcRequest(caller, request, sender)
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: toLocalizedPublicError(error)
    }
  }
}

/**
 * 处理宿主主窗口上报的快捷键录制激活态事件（hotkey_recorder_active）。
 * 仅允许未归属第三方插件会话的真实宿主调用方控制主进程按键捕获开关。
 */
export function applyHostRecorderCaptureEvent(
  params: EventEnvelopeParams,
  caller: CallerIdentity,
  triggers: { setRecorderCaptureActive(active: boolean): void }
): void {
  const envelope = params?.envelope
  if (isHostCaller(caller) && envelope?.type === 'hotkey_recorder_active') {
    const payload = envelope.payload as { active?: unknown } | null | undefined
    triggers.setRecorderCaptureActive(Boolean(payload?.active))
  }
}

export class IpcRouter {
  readonly #diagnosticFailures = new RuntimeDiagnosticFailureStore()
  readonly #pending = new Map<number, Map<string, PendingLegacyCall>>()
  readonly #senderDestroyedCleanup = new Map<number, () => void>()
  readonly #capabilityRequestCancellations = new RuntimeCapabilityRequestCancellationService()
  readonly #networkRequestCancellations = new NetworkRequestCancellationService()
  readonly #networkRequestCancellationEndpoint: NetworkRequestCancellationEndpoint
  readonly #handlers: Record<AllowedMethod, Handler>
  readonly #services: CoreServices
  readonly #events: EventService
  readonly #files: FileSystemService
  readonly #windows: WindowService
  readonly #clipboard: ClipboardService
  readonly #database: DatabaseService
  readonly #dllPlugins: DllPluginService
  readonly #plugins: PluginInstallService
  readonly #pluginState: PluginStateService
  readonly #pluginIcons: PluginIconService
  readonly #pluginShortcuts: PluginShortcutService
  readonly #pluginSessions: PluginSessionManager
  readonly #pluginWindows: PluginWindowManager
  readonly #attribution: DeclarativePluginAttributionService
  readonly #readBundledManifest: (pluginId: string) => Promise<unknown | undefined>
  readonly #allowDevDrafts: boolean
  readonly #processes: ProcessService
  readonly #builtinPluginHost: BuiltinPluginHostService
  readonly #runtimeCapabilities: RuntimeCapabilityService
  readonly #capabilityAuthorization: RuntimeCapabilityAuthorizationService
  readonly #capabilityPrompt: RuntimeCapabilityPromptService
  readonly #permissionMonitor: RuntimePermissionMonitorService
  readonly #stopPermissionOwnerEvents: () => void
  readonly #triggers: TriggerService
  readonly #system: SystemService
  readonly #folderSync: FolderSyncService
  readonly #removeFolderSyncListener: () => void
  readonly #fonts: FontManagerService
  readonly #mediaMetadata: MediaMetadataService
  readonly #office: OfficeDocumentService
  readonly #recentProjects: RecentProjectsService
  readonly #removeRecentProjectsListener: () => void
  readonly #startupManager: StartupManagerService
  readonly #removeStartupListener: () => void
  readonly #browserBookmarks: BrowserBookmarksService
  readonly #keyboardLock: KeyboardLockService
  readonly #dockerManager: DockerManagerService
  readonly #removeDockerWindowListener: () => void
  readonly #environmentManager: EnvironmentManagerService
  readonly #removeEnvironmentWindowListener: () => void
  readonly #lanNetwork: LanNetworkService
  readonly #removeLanWindowListener: () => void
  readonly #networkSpeedtest: NetworkSpeedtestService
  readonly #markdown: MarkdownDocumentService
  readonly #monitorControl: MonitorControlService
  readonly #sshProxy: SshProxyService
  readonly #tlsInspect: TlsInspectService
  readonly #removeTlsInspectListener: () => void
  readonly #removeSshProxyListener: () => void
  readonly #removeMarkdownWindowListener: () => void
  readonly #removeSpeedtestWindowListener: () => void
  readonly #hostsManager: HostsManagerService
  readonly #removeHostsWindowListener: () => void
  readonly #fileUnlock: FileUnlockService
  readonly #removeFileUnlockWindowListener: () => void
  readonly #dnsBenchmark: DnsBenchmarkService
  readonly #networkAdapter: NetworkAdapterService
  readonly #contextMenu: ContextMenuService
  readonly #removeContextMenuWindowListener: () => void
  readonly #browserHistory: BrowserHistoryService
  readonly #toolRuntime: ToolRuntimeRegistry
  readonly #removeToolRuntimeListener: () => void
  readonly #screenColorPicker: CrossPlatformScreenColorPicker | undefined
  readonly #screenCapture: InteractiveScreenCapture | undefined
  readonly #screenRecordOverlay: InteractiveScreenRecordOverlay | undefined
  readonly #pinnedImages: PinnedImageWindowManager
  readonly #hudOverlay: HudOverlayController
  readonly #translatePopup: QuickTranslatePopupController
  readonly #stopThemeEvents: () => void
  readonly #stopLocaleSettingListener: () => void
  #referenceRuntime: ReferenceRuntimeAttachment | undefined
  #sdkLaneHandshakeListener: ((event: IpcMainEvent, ...args: unknown[]) => void) | undefined
  #registered = false
  readonly #autostart: AutostartService
  readonly #recycleBin: RecycleBinService
  readonly #removeUpdateProgressListener!: () => void
  #stopping = false
  #lastDarkMode: boolean | undefined
  #stopPromise: Promise<void> | undefined

  get fileService(): FileSystemService {
    return this.#files
  }

  get eventService(): EventService {
    return this.#events
  }

  get screenCaptureAuthorization(): RuntimeCapabilityAuthorizationService {
    return this.#capabilityAuthorization
  }

  /** Attach the fully constructed Main-owned reference runtime before IPC registration. */
  attachReferenceRuntime(runtime: ReferenceRuntimeAttachment): void {
    if (this.#registered || this.#stopping || this.#referenceRuntime) {
      throw new Error('Reference runtime must be attached once before Router registration')
    }
    this.#referenceRuntime = runtime
  }

  /** Internal composition hook for SDK2 endpoint failures; owner always comes from WindowRegistry. */
  recordRuntimeDiagnosticFailure(owner: CallerIdentity | undefined, failure: RuntimeDiagnosticFailureInput): void {
    this.#diagnosticFailures.record(owner, failure)
  }

  listInstalledPlugins(): Promise<{ success: true; data: Record<string, unknown>[] }> {
    return this.#plugins.list()
  }

  async openPlugin(params: PluginOpenParams): Promise<unknown> {
    const target = await resolvePluginOpenTarget(params.pluginId, {
      readInstalled: (pluginId) => this.#plugins.withPluginManifest(pluginId, async (manifest) => manifest),
      readBundled: (pluginId) => this.#readBundledManifest(pluginId),
      isEnabled: (pluginId, defaultEnabled) => this.#pluginState.isEnabled(pluginId, defaultEnabled),
      isRevoked: (pluginId) => this.#plugins.isRevoked(pluginId),
      allowDevRevoked: this.#allowDevDrafts
    })

    if (target.isDeclarative) {
      this.#services.frecency?.recordUsage(target.pluginId)
      const featureCode = resolveDeclarativeFeatureCode(target.pluginId, params.payload)
      if (isDeclarativeNoViewFeature(target.manifest, featureCode)) {
        const delivery = this.#events.publishHostToMain('declarative_noview_hotkey', {
          pluginId: target.pluginId,
          featureCode,
          ...(params.payload ? { payload: params.payload } : {})
        })
        if (delivery.delivered <= 0) {
          throw new ZToolsError(
            errorCodes.callerDestroyed,
            t('trigger.error.noViewHostUnavailable'),
            { i18nKey: 'trigger.error.noViewHostUnavailable' }
          )
        }
        return {
          success: true,
          pluginId: target.pluginId,
          isDeclarative: true,
          mode: 'no-view',
          featureCode,
          pluginLoadStatus: 'running'
        }
      }

      const popoutUrl = buildDeclarativePopoutUrl(target.pluginId, featureCode)
      const popout = await this.#windows.openHostPopout(popoutUrl)
      return {
        success: true,
        pluginId: target.pluginId,
        isDeclarative: true,
        pluginLoadStatus: 'running',
        windowInstanceStatus: popout.windowInstanceStatus,
        popoutKey: popout.popoutKey
      }
    }

    this.#services.frecency?.recordUsage(target.pluginId)
    return this.#pluginWindows.open(params).then((result) => {
      const opened = result as {
        success?: boolean
        pluginId?: string
        instanceId?: string
        windowInstanceStatus?: string
        status?: string
      }
      if (opened.success === true && opened.pluginId) {
        this.#services.analytics.reportPluginOpened(opened.pluginId, {
          source: 'ipc',
          plugin_type: 'window',
          instanceId: opened.instanceId,
          status: opened.windowInstanceStatus ?? opened.status
        })
      }
      return result
    })
  }

  publishLaunchIntent(payload: unknown): void {
    this.#events.publishHost('launch_intent', payload)
  }

  publishDarkModeChange(enabled: boolean, force = false): void {
    this.#windows.updateTheme({ isDark: enabled })
    if (!force && this.#lastDarkMode === enabled) return
    this.#lastDarkMode = enabled
    this.#events.publishHost('system.DarkModeChange', { isDark: enabled, mode: nativeTheme.themeSource })
  }

  publishAccentColorChange(accent: AccentTheme): void {
    this.#windows.updateTheme({ accent })
    this.#events.publishHost('system.AccentColorChange', { accent })
  }

  publishThemeSchemeChange(scheme: ThemeScheme): void {
    const normalized = normalizeThemeScheme(scheme)
    this.#windows.updateTheme({ scheme: normalized })
    this.#events.publishHost('system.ThemeSchemeChange', { scheme: normalized })
  }

  publishShellShortcutsChange(rawValue: unknown): void {
    if (this.#stopping) return
    const shortcuts = parseShellShortcutsOverrides(rawValue)
    const raw = JSON.stringify(shortcuts)
    this.#events.publishHost('system.ShellShortcutsChange', { shortcuts, raw })
  }

  publishLocaleChange(
    setting: LocaleSetting,
    locale: SupportedLocale,
    previousLocale?: SupportedLocale
  ): void {
    if (this.#stopping) return
    this.#events.publishHost('system.LocaleChange', {
      setting,
      locale,
      ...(previousLocale ? { previousLocale } : {})
    })
  }

  publishSuperPanelChanged(): void {
    if (this.#stopping) return
    this.#events.publishHostToMain('super_panel_changed', {})
  }

  refreshPermissionOwner(webContentsId: number): Promise<void> {
    const owner = this.registry.get(webContentsId)
    return owner && !this.#stopping ? this.#permissionMonitor.refreshOwner(owner) : Promise.resolve()
  }

  refreshPermissionSubscribers(): Promise<void> {
    return this.#stopping ? Promise.resolve() : this.#permissionMonitor.refreshSubscribedOwners()
  }

  requestCloseConfirmation(origin: 'closeButton' | 'trayMenu'): boolean {
    return this.#events.publishHost('ui_close_confirm_request', { origin }).delivered > 0
  }

  getGlobalWakeHotkey(): { exists: boolean; enabled: boolean; key: string } {
    return this.#triggers.getGlobalWakeHotkey()
  }

  flushStartupHotkeyConflicts(): void {
    this.#triggers.flushStartupConflicts()
  }

  verifyTriggersOnResume(): Promise<void> {
    return this.#triggers.verifyRegistrations()
  }

  isRecorderCaptureActive(): boolean {
    return this.#triggers.isRecorderCaptureActive()
  }

  unregisterTriggersByPinKey(pinKey: string): Promise<{ removedIds: string[] }> {
    if (this.#stopping) return Promise.resolve({ removedIds: [] })
    return this.#triggers.unregisterByPinKey(pinKey)
  }

  static async create(
    registry: WindowRegistry,
    services: CoreServices,
    options: IpcRouterOptions,
    mainApp: RouterAppAdapter = app
  ): Promise<IpcRouter> {
    const router = await constructWithRouterRollback((scope) =>
      new IpcRouter(registry, services, options, mainApp, scope)
    )
    try {
      await router.#triggers.waitUntilReady()
    } catch (error) {
      console.warn('初始化全局触发器状态失败', error)
    }
    try {
      const persistedAccent = await services.config.get('user_settings.json', 'ui.accent', DEFAULT_ACCENT_THEME)
      const persistedScheme = await services.config.get('user_settings.json', 'ui.scheme', DEFAULT_THEME_SCHEME)
      router.#windows.updateTheme({
        isDark: nativeTheme?.shouldUseDarkColors ?? false,
        accent: persistedAccent,
        scheme: persistedScheme
      })
    } catch (error) {
      console.warn('初始化独立窗口主题配置失败', error)
    }
    if (mainApp.isPackaged && (process.platform === 'win32' || options.loginItems)) {
      try {
        const loginItems = options.loginItems
        await initializeDefaultAutostart(services.dataRoot, services.config, {
          getEnabled: async () => loginItems ? loginItems.get().openAtLogin : (await router.#autostart.get()).enabled,
          setEnabled: async (enabled) => {
            if (loginItems) loginItems.setEnabled(enabled)
            else await router.#autostart.set(enabled)
          }
        })
      } catch (error) {
        // 登录项不可用不阻止启动，设置页仍从系统读取实际状态并允许用户重试。
        console.warn('初始化默认开机自动启动失败', error)
      }
    }
    return router
  }

  private constructor(
    private readonly registry: WindowRegistry,
    services: CoreServices,
    options: IpcRouterOptions,
    mainApp: RouterAppAdapter,
    constructionScope: RouterConstructionScope
  ) {
    this.#services = services
    const protectedHostRoots = [
      options.systemPlatformAdapter.userDataPath,
      services.runtimePaths.businessDataRoot,
      services.runtimePaths.browserProfileRoot,
      services.runtimePaths.installRoot
    ]
    const persistedPathGrants = new PersistedPathGrantStore({
      filePath: path.join(services.runtimePaths.businessDataRoot, 'persisted-path-grants.json'),
      protectedRoots: protectedHostRoots
    })
    this.#files = constructionScope.own(
      new FileSystemService(
        registry,
        services.runtimePaths.cacheRoot,
        Date.now,
        options.pathSemanticsAdapter ?? createPathSemanticsAdapter(process.platform),
        {
          pathAccessBroker: { platform: process.platform, isPackaged: mainApp.isPackaged, appPath: mainApp.getAppPath(), resourcesPath: process.resourcesPath },
          // 宿主自己的数据目录不接受「扫描结果移入回收站」
          protectedTrashRoots: protectedHostRoots,
          persistedGrants: persistedPathGrants
        }
      ),
      (files) => files.stop()
    )
    const files = this.#files
    const folderSync = this.#folderSync = constructionScope.own(new FolderSyncService(files, () => {
      const broker = resolvePathAccessBroker({ platform: process.platform, isPackaged: mainApp.isPackaged, appPath: mainApp.getAppPath(), resourcesPath: process.resourcesPath })
      if (!broker.available) throw new Error(t('ipc.error.secureFileBrokerUnavailable'))
      return new NativePathAccessAdapter(broker.executable, 30000)
    }, [services.runtimePaths.businessDataRoot, services.runtimePaths.browserProfileRoot, services.runtimePaths.installRoot]), service => service.stop())
    this.#removeFolderSyncListener = registry.onRemoved(id => { void folderSync.closeOwner(id).catch(error => console.error('目录同步关闭失败', error)) })
    constructionScope.ownCleanup(this.#removeFolderSyncListener)
    const fonts = this.#fonts = constructionScope.own(new FontManagerService(new SystemFontProvider(macFontHelperPath(mainApp.isPackaged, process.resourcesPath)), file => electronShell.showItemInFolder(file)), service => service.stop())
    const recentProjects = this.#recentProjects = constructionScope.own(new RecentProjectsService(), service => service.stop())
    this.#removeRecentProjectsListener = registry.onRemoved(id => recentProjects.closeOwner(id))
    constructionScope.ownCleanup(this.#removeRecentProjectsListener)
    const privilegedWrite = services.serviceClient
      ? new PrivilegedWriteService({
          serviceClient: services.serviceClient,
          auditLogPath: path.join(services.dataRoot, 'logs', 'privileged-write-audit.jsonl')
        })
      : undefined
    const winStartupBackups = new WinStartupBackupStore(path.join(services.dataRoot, 'startup-backups-win'))
    const winStartupWriter = new WinStartupWriter({
      ...(privilegedWrite ? { privilegedWrite } : {}),
      backups: winStartupBackups
    })
    const startupManager = this.#startupManager = constructionScope.own(new StartupManagerService(
      new StartupBackupStore(path.join(services.dataRoot, 'startup-backups')),
      () => electronShell.openExternal(
        process.platform === 'win32'
          ? 'ms-settings:startupapps'
          : 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension'
      ),
      new MacStartupWriter(macStartupHelperPath(mainApp.isPackaged, process.resourcesPath)),
      undefined,
      process.platform,
      process.platform === 'win32'
        ? { reader: new WinStartupReader(), writer: winStartupWriter, backups: winStartupBackups }
        : undefined
    ), service => service.stop())
    this.#removeStartupListener = registry.onRemoved(id => startupManager.closeOwner(id))
    constructionScope.ownCleanup(this.#removeStartupListener)
    const browserBookmarks = this.#browserBookmarks = constructionScope.own(new BrowserBookmarksService(), service => service.stop())
    const browserHistory = this.#browserHistory = constructionScope.own(new BrowserHistoryService(), service => service.stop())
    const keyboardLock = this.#keyboardLock = constructionScope.own(new KeyboardLockService(platformInputLockPath(mainApp.isPackaged, process.resourcesPath)), service => service.stop())
    const dockerManager = this.#dockerManager = constructionScope.own(new DockerManagerService(), service => service.stop())
    this.#removeDockerWindowListener = registry.onRemoved(id => dockerManager.closeOwner(id))
    constructionScope.ownCleanup(this.#removeDockerWindowListener)
    const environmentManager = this.#environmentManager = constructionScope.own(new EnvironmentManagerService(new SystemEnvironmentProvider(() => {
      const broker = resolvePathAccessBroker({ platform: process.platform, isPackaged: mainApp.isPackaged, appPath: mainApp.getAppPath(), resourcesPath: process.resourcesPath })
      if (!broker.available) throw new Error(t('ipc.error.secureFileBrokerUnavailable'))
      return new NativePathAccessAdapter(broker.executable, 30000)
    }), new EnvironmentBackupStore(path.join(services.dataRoot, 'environment-backups'))), service => service.stop())
    this.#removeEnvironmentWindowListener = registry.onRemoved(id => environmentManager.closeOwner(id))
    constructionScope.ownCleanup(this.#removeEnvironmentWindowListener)
    const lanNetwork = this.#lanNetwork = constructionScope.own(new LanNetworkService(), service => service.stop())
    this.#removeLanWindowListener = registry.onRemoved(id => lanNetwork.closeOwner(id))
    constructionScope.ownCleanup(this.#removeLanWindowListener)
    const networkSpeedtest = this.#networkSpeedtest = constructionScope.own(new NetworkSpeedtestService(), service => service.stop())
    this.#removeSpeedtestWindowListener = registry.onRemoved(id => networkSpeedtest.closeOwner(id))
    constructionScope.ownCleanup(this.#removeSpeedtestWindowListener)
    const hostsProvider = process.platform === 'win32'
      ? new WinHostsProvider({ ...(privilegedWrite ? { privilegedWrite } : {}) })
      : new MacHostsProvider(macHostsHelperPath(mainApp.isPackaged, process.resourcesPath))
    const hostsBackups = process.platform === 'win32'
      ? new WinHostsBackups(path.join(services.dataRoot, 'hosts-backups'))
      : new HostsBackups(path.join(services.dataRoot, 'hosts-backups'))
    const hostsManager = this.#hostsManager = constructionScope.own(
      new HostsManagerService(hostsProvider, hostsBackups, process.platform),
      service => service.stop()
    )
    this.#removeHostsWindowListener = registry.onRemoved(id => hostsManager.closeOwner(id))
    constructionScope.ownCleanup(this.#removeHostsWindowListener)
    const elevatedDnsWriter = privilegedWrite
      ? {
          async write(service: string, _device: string, _expected: string[], servers: string[]): Promise<void> {
            await privilegedWrite.setNetworkDns({
              pluginId: 'network-adapter',
              interfaceName: service,
              mode: servers.length === 0 ? 'dhcp' : 'static',
              servers
            })
          }
        }
      : undefined
    const dnsProvider = process.platform === 'win32'
      ? new WinDnsNetworkProvider({ ...(elevatedDnsWriter ? { elevatedWriter: elevatedDnsWriter } : {}) })
      : new MacDnsNetworkProvider(undefined, undefined, macDnsHelperPath(mainApp.isPackaged, process.resourcesPath))
    const dnsBenchmark = this.#dnsBenchmark = constructionScope.own(
      new DnsBenchmarkService(new DnsBackupStore(path.join(services.dataRoot, 'dns-backups')), dnsProvider),
      service => service.stop()
    )
    const networkAdapter = this.#networkAdapter = constructionScope.own(
      new NetworkAdapterService({
        ...(dnsProvider instanceof WinDnsNetworkProvider ? { dnsProvider } : {}),
        ...(elevatedDnsWriter ? { elevatedWriter: elevatedDnsWriter } : {})
      }),
      service => service.stop()
    )
    const contextMenu = this.#contextMenu = constructionScope.own(
      new ContextMenuService({
        ...(privilegedWrite ? { privilegedWrite } : {}),
        ...(services.serviceClient ? { restartExplorer: () => services.serviceClient!.contextMenuRestartExplorer() } : {}),
        platform: process.platform
      }),
      service => service.stop()
    )
    this.#removeContextMenuWindowListener = registry.onRemoved(id => contextMenu.closeOwner(id))
    constructionScope.ownCleanup(this.#removeContextMenuWindowListener)
    const mediaMetadata = this.#mediaMetadata = constructionScope.own(new MediaMetadataService(files), service => service.stop())
    const office = this.#office = constructionScope.own(new OfficeDocumentService(files), service => service.stop())
    const monitorControl = this.#monitorControl = constructionScope.own(new MonitorControlService(monitorHelperPath(mainApp.isPackaged, process.resourcesPath)), service => service.stop())
    const sshProxy = this.#sshProxy = constructionScope.own(new SshProxyService(new ProxyConfigurationProvider(() => {
      const broker = resolvePathAccessBroker({ platform: process.platform, isPackaged: mainApp.isPackaged, appPath: mainApp.getAppPath(), resourcesPath: process.resourcesPath })
      if (!broker.available) throw new Error(t('ipc.error.secureFileBrokerUnavailable'))
      return new NativePathAccessAdapter(broker.executable, 30000)
    }), new EnvironmentBackupStore(path.join(services.dataRoot, 'proxy-backups'))), service => service.stop())
    this.#removeSshProxyListener = registry.onRemoved(id => sshProxy.closeOwner(id))
    constructionScope.ownCleanup(this.#removeSshProxyListener)
    const tlsInspect = this.#tlsInspect = constructionScope.own(new TlsInspectService(), service => service.stop())
    this.#removeTlsInspectListener = registry.onRemoved(id => tlsInspect.closeOwner(id))
    constructionScope.ownCleanup(this.#removeTlsInspectListener)
    const windows = constructionScope.own(new WindowService(files, registry), owned => owned.stop())
    this.#windows = windows
    const network = new NetworkService(registry, { fileService: files })
    this.#networkRequestCancellationEndpoint = new NetworkRequestCancellationEndpoint(
      registry,
      this.#networkRequestCancellations,
      () => this.#stopping,
      (webContentsId, messageId) => this.#pending.get(webContentsId)?.get(messageId)?.method
    )
    const shell = new ShellService(files, electronShell)
    const protectedProcessPids = options.protectedProcessPids ?? (() => {
      const pids = new Set<number>()
      const metrics = (app as { getAppMetrics?: () => Array<{ pid: number }> } | undefined)?.getAppMetrics?.() ?? []
      for (const metric of metrics) pids.add(metric.pid)
      const sidecarStatus = services.sidecars?.getStatus?.()
      for (const pid of [sidecarStatus?.uiaccess.pid, sidecarStatus?.indexer.pid]) if (typeof pid === 'number') pids.add(pid)
      for (const pid of [services.nativeHost?.diagnostics?.pid,
        (services.serviceClient as { diagnostics?: { pid?: unknown } } | null)?.diagnostics?.pid]) {
        if (typeof pid === 'number') pids.add(pid)
      }
      return pids
    })
    this.#processes = constructionScope.own(
      new ProcessService(
        registry,
        files,
        Date.now,
        process.platform,
        options.processDiscoveryAdapter,
        undefined,
        undefined,
        { protectedPids: protectedProcessPids }
      ),
      (processes) => processes.stop()
    )
    const processes = this.#processes
    const fileUnlock = this.#fileUnlock = constructionScope.own(new FileUnlockService(async (file, caller, access) => {
      // 文件解锁延续内置工具的路径输入能力；其他插件仍需窗口的文件授权。
      if (isHostCaller(caller) || caller.attributedPlugin?.pluginId === 'file-unlock' || caller.pluginId === 'file-unlock' || isInternalPlugin(caller.pluginId)) return path.resolve(file)
      return files.resolveAuthorizedPath(file, caller, access, false)
    }, () => {
      const broker = resolvePathAccessBroker({ platform: process.platform, isPackaged: mainApp.isPackaged, appPath: mainApp.getAppPath(), resourcesPath: process.resourcesPath })
      if (!broker.available) throw new Error(t('ipc.error.secureFileBrokerUnavailable'))
      return new NativePathAccessAdapter(broker.executable, 30000)
    }, processes, new MacFileLocks(undefined, protectedProcessPids), [options.systemPlatformAdapter.userDataPath,
      services.runtimePaths.businessDataRoot, services.runtimePaths.browserProfileRoot, services.runtimePaths.installRoot],
    process.platform, new WinFileLocks({ protectedPids: protectedProcessPids })), service => service.stop())
    this.#removeFileUnlockWindowListener = registry.onRemoved(id => { void fileUnlock.closeOwner(id).catch(error => console.error('文件解锁关闭失败', error)) })
    constructionScope.ownCleanup(this.#removeFileUnlockWindowListener)
    // 公式识别（macOS 与 Windows）；模型按需下载到数据目录
    const formulaOcr: FormulaOcrPort | undefined = process.platform === 'darwin' || process.platform === 'win32'
      ? createFormulaOcr({
          store: new FormulaModelStore({
            directory: path.join(services.dataRoot, 'Models', FORMULA_MODEL.id),
            fetch: (url, init) => electronNet.fetch(url, { signal: init.signal, cache: 'no-store' })
          }),
          createImageFromPath: imagePath => nativeImage.createFromPath(imagePath),
          forkUtilityProcess: (modulePath, args, options) => utilityProcess.fork(modulePath, args, options)
        })
      : undefined
    const overlayPreloadPath = path.resolve(__dirname, '../../preload/main.js')
    const sharedRegionSelector = process.platform === 'darwin' || process.platform === 'win32'
      ? createRegionSelector({
          regionSelection: new MacRegionSelection(overlayPreloadPath),
          getDisplayBounds: () => electronScreen.getAllDisplays().map(display => ({ ...display.bounds }))
        })
      : undefined
    const sharedColorPicker = process.platform === 'darwin' || process.platform === 'win32'
      ? constructionScope.own(new CrossPlatformScreenColorPicker(overlayPreloadPath), picker => picker.stop())
      : undefined
    const sharedScreenCapture = process.platform === 'darwin' || process.platform === 'win32'
      ? constructionScope.own(new InteractiveScreenCapture(overlayPreloadPath), cap => cap.stop())
      : undefined
    const sharedScreenRecordOverlay = process.platform === 'darwin' || process.platform === 'win32'
      ? constructionScope.own(new InteractiveScreenRecordOverlay(overlayPreloadPath), overlay => overlay.stop())
      : undefined
    const sharedHudOverlay = constructionScope.own(new HudOverlayController(overlayPreloadPath), hud => hud.stop())
    const sharedSelectionCoordinator = constructionScope.own(
      new InteractiveSelectionCoordinator(),
      coord => coord.cancelActive()
    )
    this.#screenColorPicker = sharedColorPicker
    this.#screenCapture = sharedScreenCapture
    this.#screenRecordOverlay = sharedScreenRecordOverlay
    this.#hudOverlay = sharedHudOverlay
    const hideOverlayCallerWindow = (caller: CallerIdentity | undefined) =>
      hideOverlayCallerWindowForCaller(caller, {
        getWebContents: (webContentsId) => registry.getWebContents(webContentsId),
        fromWebContents: (contents) => BrowserWindow.fromWebContents(contents),
        ...(options.launcherWindow ? { launcherWindow: options.launcherWindow } : {})
      })
    const hostSysCommands = resolveHostSystemCommands()
    const screenRecorder = new ScreenRecorderService({
      regionSelector: sharedRegionSelector,
      windowPicker: process.platform === 'win32' ? new DesktopWindowPicker({ runCommand: hostSysCommands.runCommand }) : undefined,
      hideCallerWindow: hideOverlayCallerWindow,
      recordBar: windows,
      runCommand: hostSysCommands.runCommand
    })
    const execFileAsync = promisify(execFile)
    const sharedTranslatePopup = constructionScope.own(new QuickTranslatePopupController(overlayPreloadPath, {
      onCopied: () => {
        void sharedHudOverlay.show(t('translator.popup.copiedHud'), 1400)
      },
      onOpenFull: (text) => {
        // 打开完整划词翻译插件独立窗口并透传原文
        const encoded = encodeURIComponent(text || '')
        void windows.openHostPopout(`ztools://web/index.html#/popout/translator?feature=translate-standard&query=${encoded}`)
      }
    }), popup => popup.stop())
    this.#translatePopup = sharedTranslatePopup
    this.#builtinPluginHost = constructionScope.own(
      new BuiltinPluginHostService({
        dataRoot: services.dataRoot,
        processService: processes,
        shellService: shell,
        mediaOcr: {
          formulaOcr,
          screenRecorder,
          readClipboardImage: () => {
            const image = electronClipboard.readImage()
            return image.isEmpty() ? undefined : image.toPNG()
          },
          ...(sharedRegionSelector
            ? {
                regionSelector: sharedRegionSelector,
                hideCallerWindow: hideOverlayCallerWindow
              }
            : {}),
          ...(sharedScreenCapture
            ? {
                captureScreenRegionDirect: async (signal?: AbortSignal) => {
                  const outcome = await sharedScreenCapture.capture({
                    mode: 'capture',
                    showToolbar: false,
                    autoFinishOnSelect: true,
                    allowResize: false,
                    allowAnnotate: false,
                    copyToClipboard: false,
                    allowSaveAs: false
                  }, signal)
                  if (!outcome?.pngBuffer) return undefined
                  return {
                    pngBuffer: outcome.pngBuffer,
                    rect: outcome.rect
                  }
                }
              }
            : {}),
          ...(process.platform === 'darwin'
            ? {
                macOcr: createMacOcrPorts({ vision: new MacVisionRunner(macFontHelperPath(mainApp.isPackaged, process.resourcesPath)) }),
                screenCapturePermission: () => systemPreferences.getMediaAccessStatus('screen')
              }
            : {}),
          // Windows 按显示器物理像素截取所选区域（macOS 用系统 screencapture）
          ...(process.platform === 'win32'
            ? {
                localOcr: createLocalOcr({
                  store: new FormulaModelStore({
                    directory: path.join(services.dataRoot, 'Models', PADDLE_OCR_MODEL.id),
                    model: PADDLE_OCR_MODEL,
                    fetch: (url, init) => electronNet.fetch(url, { signal: init.signal, cache: 'no-store' })
                  }),
                  ...(!mainApp.isPackaged ? { modelDirectory: paddleOcrModelDirectory(false, process.resourcesPath) } : {}),
                  createImageFromPath: imagePath => nativeImage.createFromPath(imagePath),
                  forkUtilityProcess: (modulePath, args, options) => utilityProcess.fork(modulePath, args, options)
                }),
                captureScreenRegionToPng: async (rect: ScreenRectangle, outputPath: string) => {
                  const png = await captureRegionPng({
                    getAllDisplays: () => electronScreen.getAllDisplays(),
                    getSources: async thumbnailSize => {
                      if (process.platform === 'win32') {
                        try {
                          const nativeSnaps = await captureWindowsDisplaySnapshots()
                          if (nativeSnaps && nativeSnaps.length > 0) {
                            return nativeSnaps.map(snap => ({
                              display_id: String(snap.displayId),
                              thumbnail: snap.image
                            }))
                          }
                        } catch (err) {
                          console.warn(
                            '[Router] captureScreenRegionToPng 原生色彩抓屏失败，回退至 desktopCapturer:',
                            err instanceof Error ? err.message : String(err)
                          )
                        }
                      }
                      return desktopCapturer.getSources({ types: ['screen'], thumbnailSize })
                    }
                  }, rect)
                  await writeFile(outputPath, png)
                  return true
                }
              }
            : {})
        },
        clipboard: {
          getText: async () => electronClipboard.readText(),
          setText: async (text: string) => {
            electronClipboard.writeText(text)
          }
        },
        pathAuthority: {
          resolveAuthorizedPath: async (rawPath, caller, access, allowMissing) => {
            if (
              caller.type === 'main' ||
              (caller.type === 'plugin' &&
                (isInternalPlugin(caller.pluginId) ||
                  this.#builtinPluginHost?.supportsPlugin(caller.pluginId ?? '')))
            ) {
              if (rawPath.includes('\0')) {
                throw new ZToolsError(errorCodes.invalidRequest, 'Path contains an illegal null byte')
              }
              // 相对路径会按主进程工作目录解析，写入位置不可预期，直接拒绝
              if (!isFullyQualifiedPath(rawPath, process.platform)) {
                throw new ZToolsError(errorCodes.invalidRequest, 'Path must be absolute')
              }
              const resolved = path.resolve(rawPath)
              if (access === 'write' && isProtectedSystemPath(resolved)) {
                throw new ZToolsError(errorCodes.permissionDenied, 'Writing to or removing protected system core paths is forbidden')
              }
              return resolved
            }
            return files.resolveAuthorizedPath(rawPath, caller, access, allowMissing)
          }
        },
        platform: process.platform
      }),
      (host) => host.stop()
    )
    const builtinPluginHost = this.#builtinPluginHost
    // 贴图置顶窗与一键 OCR 共用的本地文字识别入口（写临时 PNG -> OcrPlugin.recognizeImage -> finally 清理）
    const recognizePngBufferWithOcr = async (pngBuffer: Buffer): Promise<PinnedImageOcrResult> => {
      const tempPath = path.join(os.tmpdir(), `ztools_ocr_pin_${Date.now()}_${randomBytes(4).toString('hex')}.png`)
      try {
        await writeFile(tempPath, pngBuffer)
        const raw = await builtinPluginHost.handlePluginCall('OcrPlugin', 'recognizeImage', {
          path: tempPath,
          lang: 'zh-Hans-CN'
        })
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return { ok: false, error: t('pinnedImage.error.ocrFailed') }
        }
        const rec = raw as Record<string, unknown>
        const text = typeof rec.text === 'string' ? rec.text.trim() : ''
        if (rec.ok === true && text.length > 0) {
          return { ok: true, text }
        }
        if (rec.empty === true || rec.errorCode === 'OCR_NO_TEXT' || (rec.ok === true && text.length === 0)) {
          return { ok: true, text: '', empty: true }
        }
        if (typeof rec.error === 'string' && rec.error.trim().length > 0) {
          return { ok: false, error: rec.error }
        }
        return { ok: false, error: t('pinnedImage.error.ocrFailed') }
      } catch (err) {
        console.warn('[IpcRouter] 贴图/截图 OCR 识别失败:', err)
        return { ok: false, error: t('pinnedImage.error.ocrFailed') }
      } finally {
        await unlink(tempPath).catch(() => undefined)
      }
    }
    const sharedPinnedImages = constructionScope.own(
      new PinnedImageWindowManager(overlayPreloadPath, {
        recognizeImage: recognizePngBufferWithOcr,
        onHud: msg => {
          void sharedHudOverlay.show(msg, 1800)
        },
        getShowEditToolbar: async () => {
          try {
            const raw = await services.config.get('user_settings.json', 'screen.pinShowEditToolbar', 'false')
            return raw === 'true'
          } catch (err) {
            console.warn('[IpcRouter] 读取贴图编辑工具栏持久化配置失败，回退默认关闭:', err)
            return false
          }
        },
        setShowEditToolbar: async (visible: boolean) => {
          await services.config.set('user_settings.json', 'screen.pinShowEditToolbar', String(Boolean(visible)), true)
        }
      }),
      mgr => mgr.stop()
    )
    this.#pinnedImages = sharedPinnedImages
    const runtimeTarget = options.systemPlatformAdapter.getRuntimeTarget()
    const nativePlatform = runtimeTarget.platform === 'macos' ? 'darwin' : 'win32'
    const keyboardCandidate: unknown = services.nativeInput
    const keyboardPort = nativePlatform === 'win32' && keyboardCandidate !== null && typeof keyboardCandidate === 'object' &&
      ['configureKeyboardDoubleTap', 'onInputEvent', 'onLifecycleEvent']
        .every(method => typeof (keyboardCandidate as Record<string, unknown>)[method] === 'function')
      ? keyboardCandidate as KeyboardDoubleTapAdapter : undefined
    const mousePort = nativePlatform === 'win32' && keyboardCandidate !== null && typeof keyboardCandidate === 'object' &&
      ['configureMouseTrigger', 'onInputEvent', 'onLifecycleEvent']
        .every(method => typeof (keyboardCandidate as Record<string, unknown>)[method] === 'function')
      ? keyboardCandidate as MouseTriggerAdapter : undefined
    const pluginRuntimeTarget = { platform: nativePlatform, runtime: 'electron', arch: process.arch }
    const macNativeCatalogLookup = (pluginId: string, componentId: string) =>
      services.nativeHost?.getApprovedMacComponent?.(pluginId, componentId)
    let runtimeAuthorization: RuntimeCapabilityAuthorizationService | undefined
    const baseRuntimeCapabilityProviders = createRuntimeCapabilityProviders(
      options.screenClipboardAdapters.screen,
      runtimeTarget.platform,
      options.runtimeCapabilityProviders,
      () => options.screenClipboardAdapters.fileClipboard.isAvailable?.() === true
    )
    this.#runtimeCapabilities = constructionScope.own(new RuntimeCapabilityService(
      RUNTIME_CAPABILITY_CATALOG,
      {
        ...baseRuntimeCapabilityProviders,
        getAuthorization(capability, caller, signal) {
          if (capability === 'screen.capture' && (caller.type === 'plugin' || caller.type === 'main')) {
            return runtimeAuthorization?.getAuthorizationStatus(capability, caller) ?? 'unknown'
          }
          return baseRuntimeCapabilityProviders.getAuthorization?.(capability, caller, signal) ?? 'unknown'
        }
      }
    ), (capabilities) => capabilities.stop())
    const runtimeCapabilities = this.#runtimeCapabilities
    this.#events = constructionScope.own(
      new EventService(registry),
      (events) => events.stop()
    )
    const events = this.#events
    const notifyAccountChanged = (type: AccountEventType): void => {
      if (!this.#stopping) publishAccountChanged(events, type)
    }
    const publishUpdateComplete = (payload: unknown): void => {
      try {
        if (!this.#stopping) events.publishHost('update_complete', payload)
      } catch (error) {
        if (!this.#stopping) console.warn('发布更新完成事件失败:', error)
      }
    }
    this.#removeUpdateProgressListener = constructionScope.own(services.update.onProgress((progress: UpdateProgress) => {
      try {
        events.publishHost('update_download_progress', progress)
      } catch (error) {
        if (!this.#stopping) console.warn('发布更新进度事件失败:', error)
      }
    }), dispose => dispose())
    this.#pluginState = options.pluginState ?? new PluginStateService(services.dataRoot)
    this.#permissionMonitor = constructionScope.own(
      new RuntimePermissionMonitorService(events, runtimeCapabilities),
      (monitor) => monitor.stop()
    )
    this.#stopPermissionOwnerEvents = constructionScope.own(
      registry.onRemoved((id) => {
        this.#permissionMonitor.closeOwner(id)
        this.#capabilityRequestCancellations.closeOwner(id)
      }),
      (dispose) => dispose()
    )
    const baseShortcutAdapter = createElectronGlobalShortcutAdapter(globalShortcut)
    const shortcutsAdapter = {
      ...baseShortcutAdapter,
      ...(typeof globalShortcut?.isRegistered === 'function'
        ? {
            isRegistered: (accelerator: string) =>
              globalShortcut.isRegistered(toElectronAccelerator(accelerator))
          }
        : {})
    }
    this.#triggers = constructionScope.own(
      new TriggerService({
        dataRoot: services.dataRoot,
        shortcuts: shortcutsAdapter,
        events,
        state: this.#pluginState,
        openPlugin: (params) => this.openPlugin(params),
        ...(keyboardPort ? { keyboard: keyboardPort } : {}),
        ...(mousePort ? { mouse: mousePort } : {}),
        ...(options.initialWakeHotkey !== undefined ? { initialWakeHotkey: options.initialWakeHotkey } : {}),
        toggleMainWindow: options.toggleMainWindow,
        ...(options.openPinnedCustom ? { openPinnedCustom: options.openPinnedCustom } : {}),
        ...(options.resolvePinnedCustomLabel ? { resolvePinnedCustomLabel: options.resolvePinnedCustomLabel } : {}),
        ...(options.forwardHotkeyToRecorder ? { forwardHotkeyToRecorder: options.forwardHotkeyToRecorder } : {})
      }),
      (triggers) => triggers.stop()
    )
    const hotkeyProbe = new HotkeyProbeService(createPlatformHotkeyProbe(process.platform, mainApp.isPackaged, process.resourcesPath), globalShortcut, () => app.isReady())
    const triggers = this.#triggers
    const stopDeclarativePlugin = (pluginId: string): void => {
      this.#attribution?.revokePlugin(pluginId)
      windows.closePlugin(pluginId)
      events.publishHostToMain('plugin_runtime_stopped', { pluginId })
    }
    const effectiveDevAllowDrafts = !mainApp.isPackaged && options.devAllowDrafts === true
    this.#allowDevDrafts = effectiveDevAllowDrafts
    this.#plugins = constructionScope.own(
      new PluginInstallService(services.dataRoot, events, {
        state: this.#pluginState,
        libraryMetadata: services.libraryMetadata,
        ensureSignedCommonLib: async (toolId, signal, onProgress) => {
          const commonLibs = this.#toolRuntime?.commonLibs
          if (!commonLibs) {
            throw new ZToolsError(
              errorCodes.notSupported,
              'CommonLibs manager is not configured for signed native plugin installation'
            )
          }
          await commonLibs.ensureAndVerifyToolDir(toolId, signal, onProgress)
        },
        appVersion: services.appVersion,
        runningUnderARM64Translation: mainApp.runningUnderARM64Translation ?? null,
        allowDevDrafts: effectiveDevAllowDrafts,
        analytics: (event, pluginId, data) => {
          // 安装 / 更新 / 卸载完成：旧清单签发的会话立即失效（权限可能已变）
          stopDeclarativePlugin(pluginId)
          services.analytics.reportHost(event, pluginId, data)
        },
        runtimeTarget: pluginRuntimeTarget,
        referenceRuntimeReady: () => this.#referenceRuntime !== undefined && !this.#stopping,
        ...(nativePlatform === 'darwin' ? { macNativeCatalogLookup } : {}),
        ...(nativePlatform === 'win32'
          ? {
              nativeTrustVerifier: createWindowsNativeTrustInstallVerifier(
                mainApp.isPackaged
                  ? path.join(process.resourcesPath, 'native')
                  : path.join(mainApp.getAppPath(), 'resources', 'native')
              )
            }
          : {}),
        async preparePluginReplace(manifest, signal) {
          if (nativePlatform === 'darwin') {
            const selected = resolvePluginRuntimeTarget(manifest, pluginRuntimeTarget, {
              sdkContractVersion: SDK_HOST_MAXIMUM_CONTRACT_VERSION, macNativeCatalogLookup
            })
            if (selected.nativeComponents.length === 0) return () => undefined
            if (!services.nativeHost) throw new ZToolsError(errorCodes.nativeHostUnavailable, 'Trusted macOS Native Host is not configured')
            if (signal.aborted) throw new ZToolsError(errorCodes.callerDestroyed, 'Plugin update was cancelled')
            const release = await services.nativeHost.acquirePluginMaintenance(manifest.id)
            if (signal.aborted) { release(); throw new ZToolsError(errorCodes.callerDestroyed, 'Plugin update was cancelled') }
            return release
          }
          if (!manifest.dllloader) return () => undefined
          // ZToolsService 已通过 SYSTEM 独占 TrustedSnapshots 快照加载，不锁用户源插件目录，允许特权插件原地更新
          if (manifest.requireAdmin) {
            return () => undefined
          }
          if (!services.nativeHost) throw new ZToolsError(errorCodes.nativeHostUnavailable, 'NativeHost32 is not configured')
          const release = await services.nativeHost.acquirePluginMaintenance(manifest.id)
          try {
            if (signal.aborted) throw new ZToolsError(errorCodes.callerDestroyed, 'Plugin update was cancelled')
            const fileName = path.basename(manifest.dllloader.replaceAll('\\', '/'))
            const dllId = fileName.slice(0, -4)
            await services.nativeHost.unloadDll(manifest.id, dllId)
            return release
          } catch (error) { release(); throw error }
        }
      }),
      (plugins) => plugins.stop()
    )
    const plugins = this.#plugins
    const commonLibsResourcesDir = mainApp.isPackaged
      ? path.join(process.resourcesPath, 'commonlibs')
      : path.join(mainApp.getAppPath(), 'resources', 'commonlibs')
    let devMergedCommonLibsTrustBundle: CommonLibsTrustBundle | undefined
    if (!mainApp.isPackaged && options.devCommonLibsPublicKeysPath && fs.existsSync(options.devCommonLibsPublicKeysPath)) {
      const rawDevKeysText = fs.readFileSync(options.devCommonLibsPublicKeysPath, 'utf8')
      const parsedDevKeys = validateCommonLibsPublicKeysSchema(parseStrictCommonLibsJson(rawDevKeysText))
      devMergedCommonLibsTrustBundle = loadCommonLibsTrustBundle(commonLibsResourcesDir, {
        extraPublicKeys: parsedDevKeys
      })
    }
    const toolRuntime = this.#toolRuntime = constructionScope.own(
      new ToolRuntimeRegistry({
        dataRoot: services.runtimePaths.businessDataRoot,
        resourcesDir: commonLibsResourcesDir,
        ...(devMergedCommonLibsTrustBundle ? { trustBundle: devMergedCommonLibsTrustBundle } : {}),
        protectedRoots: [
          options.systemPlatformAdapter.userDataPath,
          services.runtimePaths.businessDataRoot,
          services.runtimePaths.browserProfileRoot,
          services.runtimePaths.installRoot
        ],
        platform: process.platform,
        processArch: process.arch,
        runningUnderARM64Translation: mainApp.runningUnderARM64Translation ?? null,
        pathGrants: () => this.#referenceRuntime?.grants,
        authorizeExplicitPath: (rawPath, caller, access, allowMissing) =>
          files.resolveAuthorizedPath(rawPath, caller, access, allowMissing),
        fetchImpl: ((url, init) =>
          electronNet.fetch(typeof url === 'string' ? url : url.toString(), {
            ...(init?.signal ? { signal: init.signal } : {}),
            cache: init?.cache ?? 'no-store'
          })) as typeof fetch,
        manifests: plugins,
        listInstalledManifests: async () => (await plugins.list()).data,
        listSignedNativeCommonLibs: () => plugins.listSignedCommonLibDependencies(),
        onProgress: (event, caller) => {
          if (this.#stopping) return
          try {
            events.publishHostToOwner('tool_runtime_progress', event, caller)
          } catch (error) {
            console.warn('推送工具运行进度事件失败', error)
          }
        },
        onAnalyticsEvent: (eventName, payload) => {
          services.analytics.reportHost(eventName, payload.toolId, payload)
        },
        ...(sharedScreenRecordOverlay
          ? {
              mediaCaptureUi: {
                openRecordOverlay: (overlayOptions, overlayHandlers, overlaySignal) =>
                  sharedScreenRecordOverlay.openRecordOverlay(overlayOptions, overlayHandlers, overlaySignal),
                hideCallerWindow: (caller, hideOptions) =>
                  hideOverlayCallerWindowForCaller(
                    caller,
                    {
                      getWebContents: (webContentsId) => registry.getWebContents(webContentsId),
                      fromWebContents: (contents) => BrowserWindow.fromWebContents(contents),
                      ...(options.launcherWindow ? { launcherWindow: options.launcherWindow } : {})
                    },
                    { respectManualShow: hideOptions?.respectManualShow ?? true }
                  ),
                isLauncherCaller: (caller) => isLauncherCaller(caller, options.launcherWindow),
                registerHotkeys: (hotkeyHandlers) => {
                  const registered: string[] = []
                  const bindings: Array<{ readonly accelerator: string; readonly handler: () => void }> = [
                    { accelerator: 'CommandOrControl+Alt+P', handler: hotkeyHandlers.onPauseToggle },
                    { accelerator: 'CommandOrControl+Alt+S', handler: hotkeyHandlers.onFinish }
                  ]
                  for (const binding of bindings) {
                    try {
                      if (globalShortcut.isRegistered(binding.accelerator)) {
                        continue
                      }
                      const ok = globalShortcut.register(binding.accelerator, () => {
                        try {
                          binding.handler()
                        } catch (error) {
                          console.warn('执行录制临时全局热键回调失败', binding.accelerator, error)
                        }
                      })
                      if (ok) {
                        registered.push(binding.accelerator)
                      }
                    } catch (error) {
                      console.warn('注册录制临时全局热键失败，已静默跳过', binding.accelerator, error)
                    }
                  }
                  let disposed = false
                  return () => {
                    if (disposed) return
                    disposed = true
                    for (const accelerator of registered) {
                      try {
                        globalShortcut.unregister(accelerator)
                      } catch (error) {
                        console.warn('注销录制临时全局热键失败', accelerator, error)
                      }
                    }
                  }
                },
                prepareWindowTarget: (sourceId, signal) => prepareWin32WindowRecordTarget(sourceId, signal),
                getLocale: () => getResolvedLocale()
              }
            }
          : {})
      }),
      (runtime) => runtime.stop()
    )
    this.#removeToolRuntimeListener = registry.onRemoved((id) => toolRuntime.closeOwner(id))
    constructionScope.ownCleanup(this.#removeToolRuntimeListener)
    const readBundledManifest = createBundledManifestReader(options.pluginResources.webRoot)
    this.#readBundledManifest = readBundledManifest
    const readInstalledManifest = (pluginId: string) => plugins.withPluginManifest(pluginId, async manifest => manifest)
    this.#attribution = constructionScope.own(
      new DeclarativePluginAttributionService(registry, {
        readBundled: effectiveDevAllowDrafts
          ? async (pluginId: string) => {
              // 非打包开发态：若数据目录 Plugins/<id> 存在本地同步副本，优先走 readInstalled 对齐最新 plugin.json 权限
              try {
                await readInstalledManifest(pluginId)
                return undefined
              } catch {
                return readBundledManifest(pluginId)
              }
            }
          : readBundledManifest,
        readInstalled: readInstalledManifest,
        isRevoked: effectiveDevAllowDrafts
          ? async () => ({ revoked: false })
          : (pluginId) => plugins.isRevoked(pluginId)
      }),
      attribution => attribution.stop()
    )
    const attribution = this.#attribution
    const capabilityPrompt = constructionScope.own(
      new RuntimeCapabilityPromptService(registry),
      prompt => prompt.stop()
    )
    this.#capabilityPrompt = capabilityPrompt
    this.#capabilityAuthorization = constructionScope.own(
      new RuntimeCapabilityAuthorizationService(registry, capabilityPrompt, {
        resolvePluginName: async pluginId => plugins.withPluginManifest(pluginId, async manifest => manifest.name),
        onChanged: (owner, revision) => {
          if (this.#stopping) return
          void this.#permissionMonitor.refreshOwner(owner).catch(() => undefined)
          for (const subscriber of events.subscribers(RUNTIME_PERMISSION_CHANGED_EVENT)) {
            if (subscriber.type !== 'main') continue
            try {
              events.publishHostToOwner(RUNTIME_PERMISSION_CHANGED_EVENT, {
                capability: 'screen.capture', revision
              }, subscriber)
            } catch { /* A stale panel can refresh explicitly; Main remains authoritative. */ }
          }
        }
      }),
      authorization => authorization.stop()
    )
    runtimeAuthorization = this.#capabilityAuthorization
    this.#database = constructionScope.own(
      new DatabaseService(path.join(services.dataRoot, 'LevelDB'), electronCredentialProtection),
      (database) => database.stop()
    )
    const database = this.#database
    this.#dllPlugins = constructionScope.own(
      new DllPluginService(
        plugins,
        services.nativeHost,
        services.serviceClient,
        events,
        registry,
        undefined,
        new NativeMediaPathPolicy(files),
        database,
        nativePlatform,
        this.#capabilityAuthorization,
        toolRuntime.commonLibs
      ),
      (dllPlugins) => dllPlugins.stop()
    )
    const dllPlugins = this.#dllPlugins
    this.#pluginSessions = new PluginSessionManager({
      ...options.pluginResources,
      files,
      browserProfileRoot: services.runtimePaths.browserProfileRoot,
      getReferenceResources: () => this.#referenceRuntime?.resources
    })
    this.#pluginWindows = constructionScope.own(
      new PluginWindowManager({ registry, manifests: plugins,
        sessions: this.#pluginSessions, state: this.#pluginState, events,
        pluginRoot: options.pluginResources.pluginRoot, isDarkMode: () => nativeTheme.shouldUseDarkColors,
        ...(effectiveDevAllowDrafts ? { allowDevRevoked: true } : {}),
        requestExit: (owner, isKill) => this.#stopping
          ? Promise.resolve('STOPPED')
          : events.requestPluginExit(owner, isKill)
      }),
      (pluginWindows) => pluginWindows.stop()
    )
    const pluginWindows = this.#pluginWindows
    const openPlugin = (params: PluginOpenParams): Promise<unknown> => this.openPlugin(params)
    this.#pluginShortcuts = new PluginShortcutService(
      plugins,
      mainApp.getPath('desktop'),
      mainApp.getPath('exe'),
      (shortcutPath, shortcut) => electronShell.writeShortcutLink(shortcutPath, shortcut)
    )
    this.#pluginIcons = new PluginIconService(plugins, this.#pluginState)
    const pluginState = this.#pluginState
    const pluginShortcuts = this.#pluginShortcuts
    const pluginIcons = this.#pluginIcons
    const nativeInputCandidate: unknown = services.nativeInput
    const inputInjection = nativePlatform === 'win32' && nativeInputCandidate !== null && typeof nativeInputCandidate === 'object' &&
      ['getForegroundWindow', 'restoreForegroundWindow', 'injectKeyPress', 'injectKeyCombo', 'injectText', 'injectMouseMove', 'injectMouseClick', 'injectMouseWheel']
        .every(method => typeof (nativeInputCandidate as Record<string, unknown>)[method] === 'function')
      ? nativeInputCandidate as NativeInputInjectionAdapter : undefined
    const screens = new ScreenService(
      files,
      options.screenClipboardAdapters.screen,
      options.screenClipboardAdapters.screenCaptureFallback,
      undefined,
      this.#capabilityAuthorization
    )
    this.#clipboard = constructionScope.own(
      new ClipboardService(
        files,
        events,
        electronClipboard,
        nativeImage,
        options.screenClipboardAdapters.fileClipboard,
        750,
        undefined,
        undefined,
        caller => registry.getSdkApiLane(caller) === 1,
        nativePlatform === 'win32' || nativePlatform === 'darwin' ? async entry => {
          await database.recordClipboard(entry)
          services.clipboardHistory.recordClipboardEntry(entry)
          if (entry.type === 'text' && typeof entry.text === 'string') {
            services.pasteStack.onClipboardText(entry.text)
          }
        } : undefined,
        registry,
        inputInjection,
        nativePlatform === 'darwin' ? createMacPasteAdapter({ app, systemPreferences }) : undefined
      ),
      (clipboard) => clipboard.stop()
    )
    services.clipboardHistory.useImageThumbnailer((dataUrl) => {
      const img = nativeImage.createFromDataURL(dataUrl)
      if (img.isEmpty()) return ''
      const { width, height } = img.getSize()
      const maxEdge = 320
      const thumb = width > maxEdge || height > maxEdge
        ? img.resize(width >= height ? { width: maxEdge } : { height: maxEdge })
        : img
      return thumb.toDataURL()
    })
    constructionScope.own(services.clipboardHistory, (history) => history.useImageThumbnailer(undefined))
    const maxScreenshotThumbBytes = 32 * 1024 * 1024
    if (services.screenshots && typeof services.screenshots.useThumbnailer === 'function') {
      services.screenshots.useThumbnailer(async (filePath, maxSize) => {
        try {
          const stat = await fs.promises.stat(filePath)
          if (!stat.isFile() || stat.size <= 0 || stat.size > maxScreenshotThumbBytes) {
            return null
          }
          const buffer = await fs.promises.readFile(filePath)
          let img = nativeImage.createFromBuffer(buffer)
          if (img.isEmpty()) {
            img = nativeImage.createFromPath(filePath)
          }
          if (img.isEmpty()) return null
          const { width, height } = img.getSize()
          if (width <= 0 || height <= 0) return null
          const thumb = width > maxSize || height > maxSize
            ? img.resize(width >= height ? { width: maxSize, quality: 'good' } : { height: maxSize, quality: 'good' })
            : img
          if (thumb.isEmpty()) return null
          const dataUrl = thumb.toDataURL()
          return dataUrl.startsWith('data:image/') ? dataUrl : null
        } catch {
          return null
        }
      })
      constructionScope.own(services.screenshots, (screenshots) => screenshots.useThumbnailer(undefined))
    }
    const clipboard = this.#clipboard
    const markdown = this.#markdown = constructionScope.own(new MarkdownDocumentService(files, clipboard), service => service.stop())
    this.#removeMarkdownWindowListener = registry.onRemoved(id => markdown.closeOwner(id))
    constructionScope.ownCleanup(this.#removeMarkdownWindowListener)
    this.#system = constructionScope.own(new SystemService(files, registry, {
      appName: 'ZTools',
      appVersion: services.appVersion,
      isDev: !mainApp.isPackaged,
      runningUnderARM64Translation: () => mainApp.runningUnderARM64Translation ?? null,
      ...(options.systemPlatformAdapter.getProductVersion
        ? { getProductVersion: options.systemPlatformAdapter.getProductVersion }
        : {}),
      paths: {
        app: path.dirname(mainApp.getPath('exe')),
        home: mainApp.getPath('home'),
        appData: mainApp.getPath('appData'),
        userData: options.systemPlatformAdapter.userDataPath,
        desktop: mainApp.getPath('desktop'),
        documents: mainApp.getPath('documents'),
        downloads: mainApp.getPath('downloads'),
        music: mainApp.getPath('music'),
        pictures: mainApp.getPath('pictures'),
        videos: mainApp.getPath('videos')
      },
      isDarkMode: () => nativeTheme.shouldUseDarkColors,
      setDarkMode: (enabled) => {
        nativeTheme.themeSource = enabled ? 'dark' : 'light'
        void services.config.set('user_settings.json', 'ui.theme', enabled ? 'dark' : 'light', true)
          .catch((error: unknown) => console.warn('保存主题设置失败:', error))
        this.publishDarkModeChange(enabled, true)
        options.onDarkModeChanged?.(enabled)
      },
      async showNotification(params, caller) {
        if (params.modal) {
          const contents = registry.getWebContents(caller.webContentsId)
          const parent = contents ? BrowserWindow.fromWebContents(contents) : null
          const messageBoxOptions = {
            type: 'info' as const,
            title: params.title || 'ZTools',
            message: params.message,
            buttons: [t('dialog.ok')],
            noLink: true
          }
          if (parent) await dialog.showMessageBox(parent, messageBoxOptions)
          else await dialog.showMessageBox(messageBoxOptions)
          return
        }
        await showDesktopNotification(params.title || 'ZTools', params.message)
      },
      async getFileIcon(filePath) {
        if (nativePlatform === 'darwin' && filePath.toLowerCase().endsWith('.app')) {
          return readMacosApplicationIconCached(filePath)
        }
        if (nativePlatform === 'win32') {
          return readWindowsIconCached(filePath, { tier: 'ephemeral' })
        }
        return (await mainApp.getFileIcon(filePath, { size: nativePlatform === 'darwin' ? 'normal' : 'large' })).toDataURL()
      },
      getNativeId: () => options.systemPlatformAdapter.getNativeId(),
      startPreventSleep: (mode = 'display') => powerSaveBlocker.start(mode === 'system' ? 'prevent-app-suspension' : 'prevent-display-sleep'),
      stopPreventSleep: (id) => powerSaveBlocker.stop(id),
      nativeInputAvailable: () => typeof services.nativeInputAvailable === 'boolean'
        ? services.nativeInputAvailable
        : services.nativeInput?.state === 'ready'
    }), (system) => system.stop())
    const system = this.#system
    const recycleBin = this.#recycleBin = constructionScope.own(
      new RecycleBinService(files, registry),
      (service) => service.stop()
    )
    const config = new LoginItemConfigService(services.config, options.loginItems)
    this.#autostart = new AutostartService({
      executablePath: mainApp.getPath('exe'),
      platform: process.platform,
      isPackaged: mainApp.isPackaged,
      windowsLoginItems: options.windowsLoginItems ?? createWindowsLoginItemAdapter({
        executablePath: mainApp.getPath('exe'),
        platform: process.platform,
        isPackaged: mainApp.isPackaged
      })
    })
    const autostart = this.#autostart
    const capabilityAuthorization = this.#capabilityAuthorization
    const diagnosticFailures = this.#diagnosticFailures
    const syncWakeHotkeyIfTarget = async (triggerId: string): Promise<void> => {
      if (triggerId !== 'global_wake_hotkey') return
      const wakeState = triggers.getGlobalWakeHotkey()
      const nextWakeKey = wakeState.enabled ? wakeState.key : ''
      try {
        await services.config.set?.('user_settings.json', 'hotkey.global', nextWakeKey, true)
      } catch (error) {
        console.warn('同步全局唤醒快捷键设置失败:', error)
      }
      options.onTrayStatePossiblyChanged?.()
    }
    const handleLocaleSettingChanged = (rawLocale: unknown): void => {
      const previousLocale = getResolvedLocale()
      const systemLocale = typeof mainApp.getLocale === 'function' ? mainApp.getLocale() : undefined
      const resolved = setLocale(rawLocale, systemLocale)
      const setting = getLocaleSetting()
      this.#dllPlugins.syncLocale(resolved)
      this.publishLocaleChange(setting, resolved, previousLocale)
      options.onLocaleChanged?.(resolved)
      this.#windows.refreshLocale(resolved)
      this.#pluginWindows.refreshLocale(resolved)
    }
    const hasConfigLocaleHook = typeof services.config.onLocaleSettingChanged === 'function'
    this.#stopLocaleSettingListener = hasConfigLocaleHook
      ? services.config.onLocaleSettingChanged(handleLocaleSettingChanged)
      : () => undefined
    const extractFallbackLocaleUpdate = (pathValue: string, rawValue: unknown): { changed: true; value: unknown } | undefined => {
      if (pathValue === 'ui.locale') return { changed: true, value: rawValue }
      if (pathValue === 'ui') {
        let parsed: unknown = rawValue
        if (typeof rawValue === 'string') {
          try {
            parsed = JSON.parse(rawValue)
          } catch {
            // 非 JSON 字符串在 ConfigService 中会整体覆盖 ui 为 { value: rawValue }，不再包含 ui.locale
            return { changed: true, value: 'system' }
          }
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'locale')) {
          return { changed: true, value: (parsed as Record<string, unknown>).locale }
        }
        // 清空或整体覆盖 ui 对象且不再包含 ui.locale 时，复位为跟随系统语言
        return { changed: true, value: 'system' }
      }
      return undefined
    }
    this.#handlers = {
      async app_ready(params) {
        return { accepted: true, params }
      },
      async diagnostics_get(params, caller) {
        const requestIds = (params as { readonly requestIds?: readonly string[] }).requestIds ?? []
        const requestFailures = diagnosticFailures.read(caller, requestIds)
        if (caller.type === 'plugin' && !isInternalPlugin(caller.pluginId)) {
          return { schemaVersion: 1, requestFailures }
        }
        const nativeRuntimeFallback = createNativeRuntimeDiagnosticsFallback(process.platform)
        const details = sanitizeRuntimeDiagnosticDetails({
          nativeHost: services.nativeHost?.diagnostics ?? nativeRuntimeFallback.nativeHost,
          service: services.serviceClient?.diagnostics ?? nativeRuntimeFallback.service
        })
        return {
          schemaVersion: 1,
          ...getRuntimeDiagnostics(),
          ...details,
          requestFailures
        }
      },
      async config_get(params) {
        const input = params as ConfigGetParams
        if (
          process.platform === 'win32' &&
          mainApp.isPackaged &&
          input.file === 'user_settings.json' &&
          input.path === 'system.autostartStatus'
        ) {
          const state = await autostart.get()
          return { success: true, value: state.status }
        }
        const value = await config.get(input.file, input.path, input.default)
        return { success: true, value }
      },
      config_set: async (params) => {
        const input = params as ConfigSetParams
        await config.set(input.file, input.path, input.value, input.sync_enabled)
        if (input.file === 'user_settings.json' && input.path === 'ui.theme' &&
            (input.value === 'system' || input.value === 'light' || input.value === 'dark')) {
          nativeTheme.themeSource = input.value
          const isDark = nativeTheme.shouldUseDarkColors
          options.onDarkModeChanged?.(isDark)
          this.publishDarkModeChange(isDark, true)
        }
        if (
          input.file === 'user_settings.json' &&
          input.path === 'ui.accent' &&
          isAccentTheme(input.value)
        ) {
          options.onAccentChanged?.(input.value)
          this.publishAccentColorChange(input.value)
        }
        if (
          input.file === 'user_settings.json' &&
          input.path === 'ui.scheme' &&
          isThemeScheme(input.value)
        ) {
          options.onSchemeChanged?.(input.value)
          this.publishThemeSchemeChange(input.value)
        }
        if (input.file === 'user_settings.json' && input.path === 'hotkey.shell') {
          this.publishShellShortcutsChange(input.value)
        }
        if (!hasConfigLocaleHook && input.file === 'user_settings.json') {
          const localeUpdate = extractFallbackLocaleUpdate(input.path, input.value)
          if (localeUpdate) handleLocaleSettingChanged(localeUpdate.value)
        }
        options.onTrayStatePossiblyChanged?.()
        return { success: true }
      },
      async settings_get(params) {
        const input = params as SettingsGetParams
        const value = await config.getSetting(input.key)
        return { success: true, key: input.key, value }
      },
      async settings_set(params) {
        const input = params as SettingsSetParams
        const value = await config.setSetting(input.key, input.value)
        if (!hasConfigLocaleHook) {
          const localeUpdate = extractFallbackLocaleUpdate(input.key, input.value)
          if (localeUpdate) handleLocaleSettingChanged(localeUpdate.value)
        }
        options.onTrayStatePossiblyChanged?.()
        return { success: true, key: input.key, value }
      },
      async features_get(params) {
        const input = (params ?? {}) as { key?: string }
        if (input.key) {
          const value = await services.config.getFeature(input.key as FeatureFlagKey)
          return { success: true, key: input.key, enabled: value }
        }
        const features = await services.config.getFeatures()
        return { success: true, features }
      },
      async features_set(params) {
        const input = params as { key?: string; enabled?: boolean; features?: Partial<FeatureFlags> }
        if (input.key && typeof input.enabled === 'boolean') {
          const enabled = await services.config.setFeature(input.key as FeatureFlagKey, input.enabled)
          return { success: true, key: input.key, enabled }
        }
        if (input.features && typeof input.features === 'object') {
          const updated = await services.config.setFeatures(input.features)
          return { success: true, features: updated }
        }
        throw new ZToolsError(errorCodes.invalidRequest, 'No valid feature update parameters provided')
      },
      async user_get_info(_params, caller) {
        // 登录凭据只给宿主自身：插件窗口与主窗口里已归属到插件的调用都拿不到 token / refresh_token
        return services.user.getInfo({ includeCredentials: isHostCaller(caller) })
      },
      async user_set_token(params) {
        // 没有账号能力的版本（开源版）不保存任何凭据，返回未登录
        const saved = await services.user.setToken(params as UserSetTokenParams)
        if (saved) notifyAccountChanged('user.login')
        return saved ? { success: true } : { success: false, logged_in: false }
      },
      async user_logout() {
        await services.user.logout()
        // 401 时请求层会直接清掉本地凭据，界面的登录状态靠这个事件同步
        notifyAccountChanged('user.logout')
        return { success: true }
      },
      async analytics_report(params, caller) {
        services.analytics.report(params as AnalyticsReportParams, caller)
        return { success: true }
      },
      async plugin_list_get() {
        return plugins.list()
      },
      async plugin_refresh() {
        return plugins.list()
      },
      async plugin_toggle(params) {
        const input = params as PluginKeyParams
        return plugins.withPluginDirectory(input.pluginId, async (manifest) => {
          const enabled = await pluginState.toggleEnabled(manifest.id, manifest.enabled !== false)
          await triggers.syncPluginEnabled(manifest.id, enabled)
          if (!enabled) {
            stopDeclarativePlugin(manifest.id)
            system.releasePluginPowerSessions(manifest.id)
            system.releasePluginPowerSchedules(manifest.id)
            toolRuntime.clearPluginLeases(manifest.id)
            await pluginWindows.closePlugin(manifest.id)
          }
          return { success: true, pluginId: manifest.id, enabled }
        })
      },
      async plugin_revoke(params) {
        const input = params as { pluginId: string; revoked: boolean; reason?: string }
        const current = await plugins.isRevoked(input.pluginId)
        const normalizedReason = input.revoked
          ? (input.reason || 'This plugin has been revoked and disabled by the official registry')
          : undefined
        const unchanged = input.revoked
          ? current.revoked === true && current.reason === normalizedReason
          : current.revoked === false && current.reason === undefined
        if (unchanged) {
          return { success: true, pluginId: input.pluginId, revoked: input.revoked }
        }
        await plugins.markRevoked(input.pluginId, input.revoked, input.reason)
        if (input.revoked && !effectiveDevAllowDrafts) {
          stopDeclarativePlugin(input.pluginId)
          system.releasePluginPowerSessions(input.pluginId)
          system.releasePluginPowerSchedules(input.pluginId)
          toolRuntime.clearPluginLeases(input.pluginId)
          await pluginWindows.closePlugin(input.pluginId)
          await dllPlugins.unloadPlugin(input.pluginId)
          await triggers.syncPluginEnabled(input.pluginId, false)
        }
        return { success: true, pluginId: input.pluginId, revoked: input.revoked }
      },
      async plugin_window_close(params, caller) {
        const input = params as PluginWindowCloseParams
        if (
          caller.type === 'plugin' &&
          (caller.pluginId?.toLowerCase() !== input.pluginId.toLowerCase() ||
            (input.instanceId !== undefined && input.instanceId !== caller.pluginInstanceId))
        ) {
          throw new ZToolsError(errorCodes.permissionDenied, 'Plugins can only close their own windows')
        }
        if (isHostCaller(caller) && input.instanceId === undefined) windows.closePlugin(input.pluginId)
        return pluginWindows.close(input.pluginId, input.instanceId)
      },
      async plugin_create_shortcut(params, caller) {
        const input = params as PluginKeyParams
        if (caller.type === 'plugin' && caller.pluginId?.toLowerCase() !== input.pluginId.toLowerCase()) {
          throw new ZToolsError(errorCodes.permissionDenied, 'Plugins can only create shortcuts for themselves')
        }
        const result = await pluginShortcuts.create(input.pluginId)
        const shortcutPath = (result as { shortcutPath?: unknown } | undefined)?.shortcutPath
        if (typeof shortcutPath === 'string' && shortcutPath.trim()) {
          await grantResultsForCaller(files, caller, [{ path: shortcutPath.trim(), isDir: false }], 'shortcut')
        }
        return result
      },
      async plugin_refresh_icon(params, caller) {
        const input = params as PluginIconRefreshParams
        if (caller.type === 'plugin' && caller.pluginId?.toLowerCase() !== input.pluginId.toLowerCase()) {
          throw new ZToolsError(errorCodes.permissionDenied, 'Plugins can only refresh their own icons')
        }
        return pluginIcons.refresh(input.pluginId, input.iconUrl)
      },
      async plugin_open(params) {
        return openPlugin(params as PluginOpenParams)
      },
      async plugin_install_status(params) {
        const input = params as PluginInstallStatusParams
        return plugins.getInstallStatus(input.pluginId, input.operationId)
      },
      async plugin_install(params) {
        const input = params as PluginInstallParams
        stopDeclarativePlugin(input.pluginId)
        await pluginWindows.closePlugin(input.pluginId)
        await dllPlugins.unloadPlugin(input.pluginId)
        return plugins.startInstall(input, false)
      },
      async plugin_update(params) {
        const input = params as PluginInstallParams
        stopDeclarativePlugin(input.pluginId)
        await pluginWindows.closePlugin(input.pluginId)
        await dllPlugins.unloadPlugin(input.pluginId)
        return plugins.startInstall(input, true)
      },
      async plugin_uninstall(params) {
        const input = params as PluginKeyParams
        return uninstallPluginWithCleanup(input.pluginId, {
          async stopRuntime(pluginId) {
            stopDeclarativePlugin(pluginId)
            system.releasePluginPowerSessions(pluginId)
            system.releasePluginPowerSchedules(pluginId)
            toolRuntime.clearPluginLeases(pluginId)
            await pluginWindows.closePlugin(pluginId)
            await dllPlugins.unloadPlugin(pluginId)
          },
          planShortcutCleanup: (pluginId) => pluginShortcuts.planUninstallCleanup(pluginId),
          uninstall: () => plugins.uninstall(input),
          removeTriggers: (pluginId) => triggers.removePlugin(pluginId),
          warn: (message, error) => console.warn(message, error)
        })
      },
      async plugin_data_list(params) {
        return plugins.listPreservedData((params as PluginKeyParams).pluginId)
      },
      async plugin_data_restore(params) {
        const input = params as PluginDataRestoreParams
        await pluginWindows.closePlugin(input.pluginId)
        return plugins.restorePreservedData(input.pluginId, input.preservationId, input.assets)
      },
      async update_check(params) {
        return services.update.check(params as UpdateCheckParams)
      },
      async update_get_version() {
        return {
          success: true,
          appVersion: services.appVersion,
          webVersion: services.webResources?.version ?? services.webVersion
        }
      },
      async system_get_data_root_info() {
        const controller = options.dataRootController
        if (!controller) {
          return {
            success: true,
            currentPath: services.dataRoot,
            configuredPath: null,
            defaultPath: services.dataRoot,
            source: 'default' as const,
            pendingRestart: false
          }
        }
        return { success: true, ...controller.getInfo() }
      },
      async system_set_data_root(params, caller) {
        const controller = options.dataRootController
        if (!controller) {
          throw new ZToolsError(errorCodes.notSupported, 'Data root configuration is unavailable')
        }
        const current = controller.getInfo()
        if (current.source === 'portable' || current.source === 'cli') {
          throw new ZToolsError(
            errorCodes.notSupported,
            'Data root is controlled by portable.mode or CLI arguments and cannot be changed here'
          )
        }
        const input = (params || {}) as { path?: string | null; pick?: boolean }
        let targetPath: string | null = input.path ?? null
        if (input.pick) {
          const picked = (await windows.showOpenDialog(
            {
              title: t('dialog.selectDataRootTitle'),
              properties: ['openDirectory', 'createDirectory']
            },
            caller
          )) as { canceled?: boolean; filePath?: string; filePaths?: Array<string | { path?: string }> }
          const firstEntry = picked.filePaths?.[0]
          const selectedDir = typeof picked.filePath === 'string' && picked.filePath.trim()
            ? picked.filePath
            : typeof firstEntry === 'string'
              ? firstEntry
              : typeof firstEntry?.path === 'string'
                ? firstEntry.path
                : ''
          if (picked.canceled || !selectedDir) {
            return { success: true, cancelled: true, ...current }
          }
          targetPath = selectedDir
        }
        const updated = controller.setCustomPath(targetPath)
        if (!updated.ok) {
          throw new ZToolsError(errorCodes.permissionDenied, updated.reason)
        }
        return { success: true, cancelled: false, ...updated.info }
      },
      async system_open_data_root() {
        const currentPath = options.dataRootController?.getInfo().currentPath ?? services.dataRoot
        const err = await electronShell.openPath(currentPath)
        if (err) {
          throw new ZToolsError(errorCodes.internalError, err)
        }
        return { success: true }
      },
      async system_relaunch_app() {
        const relaunch = options.dataRootController?.relaunchApp
        if (!relaunch) {
          throw new ZToolsError(errorCodes.notSupported, 'App relaunch is unavailable')
        }
        setTimeout(() => {
          relaunch()
        }, 100)
        return { success: true }
      },
      async update_download_start(params, _caller, signal) {
        return services.update.download(params as UpdatePackageParams, signal)
      },
      async update_install_start(params, _caller, signal) {
        const input = params as UpdatePackageParams
        try {
          const result = await services.update.install(input, signal)
          if (result.reloadRequired && services.webResources) {
            const operationId = result.operationId
            if (options.reloadMainWindow) {
              setTimeout(() => {
                void options.reloadMainWindow?.()
                  .then(async () => {
                    await services.webResources?.confirm(operationId)
                    publishUpdateComplete({
                      type: 'web',
                      success: true,
                      operationId,
                      version: result.version
                    })
                  })
                  .catch(async (error: unknown) => {
                    const message = error instanceof Error ? error.message : 'Web main interface health check failed'
                    await services.webResources?.rollback(operationId).catch((rollbackError: unknown) => {
                      console.error('Web 更新失败后的回滚失败', rollbackError)
                    })
                    services.update.refreshWebVersion()
                    await options.reloadMainWindow?.().catch(() => undefined)
                    publishUpdateComplete({
                      type: 'web',
                      success: false,
                      operationId,
                      message
                    })
                    console.error('Web 更新页面健康检查失败', { operationId, error })
                  })
              }, 0)
            } else {
              await services.webResources.confirm(operationId)
            }
          }
          return result
        } catch (error) {
          if (input.type === 'web') {
            publishUpdateComplete({
              type: 'web',
              success: false,
              message: error instanceof Error ? error.message : 'Web update failed'
            })
          }
          throw error
        }
      },
      async update_cancel() {
        return services.update.cancel()
      },
      async update_web_status() {
        if (!services.webResources) {
          return {
            success: true,
            enabled: false,
            version: services.webVersion,
            isBundled: true,
            pendingVersion: null,
            bootingVersion: null,
            quarantinedVersions: []
          }
        }
        return {
          success: true,
          enabled: services.update.webOtaEnabled,
          ...services.webResources.getState()
        }
      },
      async update_web_confirm_health() {
        if (services.webResources) {
          await services.webResources.confirmBootHealthy()
          services.update.refreshWebVersion()
        }
        return { success: true }
      },
      async update_web_apply_pending() {
        if (!services.webResources) {
          return { success: false, applied: false }
        }
        const activated = await services.webResources.activatePending()
        if (!activated) {
          return { success: true, applied: false }
        }
        services.update.refreshWebVersion()
        if (options.reloadMainWindow) {
          setTimeout(() => {
            void options.reloadMainWindow?.()
              .then(async () => {
                await services.webResources?.confirmBootHealthy()
                publishUpdateComplete({
                  type: 'web',
                  success: true,
                  operationId: activated.operationId,
                  version: activated.version
                })
              })
              .catch(async (error: unknown) => {
                const message = error instanceof Error ? error.message : 'Web main interface health check failed'
                await services.webResources?.quarantineAndRollbackToBundled(activated.version, 'apply_pending_reload_failed')
                  .catch((rollbackError: unknown) => {
                    console.error('Web 热更新激活失败后的回滚失败', rollbackError)
                  })
                services.update.refreshWebVersion()
                await options.reloadMainWindow?.().catch(() => undefined)
                publishUpdateComplete({
                  type: 'web',
                  success: false,
                  operationId: activated.operationId,
                  message
                })
              })
          }, 0)
        }
        return {
          success: true,
          applied: true,
          version: activated.version,
          operationId: activated.operationId
        }
      },
      async update_web_reset_bundled() {
        if (!services.webResources) {
          return { success: false, restoredVersion: services.webVersion }
        }
        const restored = await services.webResources.resetToBundled()
        services.update.refreshWebVersion()
        if (options.reloadMainWindow) {
          setTimeout(() => {
            void options.reloadMainWindow?.().catch(() => undefined)
          }, 0)
        }
        return {
          success: true,
          restoredVersion: restored.restoredVersion
        }
      },
      async privileged_execute() {
        return deferredCapability('Privileged command execution', 'M3')
      },
      async builtin_reg_write() {
        return deferredCapability('Privileged registry write', 'M3')
      },
      async builtin_reg_delete() {
        return deferredCapability('Privileged registry delete', 'M3')
      },
      async builtin_file_write() {
        return deferredCapability('Privileged file write', 'M3')
      },
      async builtin_restart_explorer() {
        return deferredCapability('Privileged Explorer restart', 'M3')
      },
      async trigger_register(params, caller) {
        const result = await triggers.register(params as TriggerRegisterParams, caller)
        await syncWakeHotkeyIfTarget(result.data.triggerId)
        return result
      },
      async trigger_unregister(params, caller) {
        const triggerId = (params as { triggerId: string }).triggerId
        const result = await triggers.unregister(triggerId, caller)
        await syncWakeHotkeyIfTarget(triggerId)
        return result
      },
      async trigger_list(params, caller) {
        return triggers.list(params as TriggerListParams, caller)
      },
      async trigger_set_enabled(params, caller) {
        const input = params as TriggerSetEnabledParams
        const result = await triggers.setEnabled(input, caller)
        await syncWakeHotkeyIfTarget(input.triggerId)
        return result
      },
      async trigger_check_conflict(params, caller) {
        return triggers.checkConflict(params as TriggerConflictParams, caller)
      },
      async system_notify(params, caller) {
        return system.notify(params as SystemNotifyParams, caller)
      },
      async system_set_dark_mode(params) {
        return system.setDarkMode((params as SystemDarkModeParams).dark)
      },
      async get_system_info(_params, caller) {
        return system.getInfo(caller)
      },
      async system_get_native_id() {
        return system.getNativeId()
      },
      async system_get_app_name() {
        return system.getAppName()
      },
      async system_get_app_version() {
        return system.getAppVersion()
      },
      async system_get_autostart() {
        return autostart.get()
      },
      async system_set_autostart(params) {
        const requested = (params as SystemAutostartParams).enabled
        const previous = await autostart.get()
        const applied = await autostart.set(requested)
        try {
          await services.config.set('user_settings.json', 'system.autostart', String(applied.enabled), true)
        } catch (configError) {
          if (previous.enabled !== applied.enabled) {
            try {
              await autostart.set(previous.enabled)
            } catch {
              throw new ZToolsError(
                errorCodes.fileWriteOutcomeUnknown,
                'Windows autostart state is inconsistent with user_settings.json: config write failed and OS rollback could not be confirmed'
              )
            }
          }
          throw configError
        }
        return applied
      },
      async system_get_path(params, caller) {
        const input = params as SystemPathParams
        const result = await system.getPath(input, caller)
        // 返回的用户目录只读、不递归授权（cache / temp 在缓存根内；安装目录与宿主数据目录不授权）
        if (!['cache', 'temp', 'app', 'userData'].includes(input.name)) {
          await grantResultsForCaller(files, caller, [{ path: result.path, isDir: true }], 'system-path')
        }
        return result
      },
      async system_list_common_folders(_params, caller) {
        const result = await system.listCommonFolders()
        await grantResultsForCaller(
          files,
          caller,
          result.data.folders.filter((folder) => folder.exists).map((folder) => ({ path: folder.path, isDir: true })),
          'common-folder'
        )
        return result
      },
      async system_collect_diagnostic_logs(params, caller) {
        if (!isHostCaller(caller)) {
          throw new ZToolsError(errorCodes.permissionDenied, 'Only host shell can collect diagnostic logs')
        }
        const input = (params || {}) as { referenceTime?: number }
        const refMs = typeof input.referenceTime === 'number' && Number.isFinite(input.referenceTime)
          ? input.referenceTime
          : Date.now()
        const [appPathRes, tempPathRes] = await Promise.all([
          system.getPath({ name: 'app' }, caller).catch(() => ({ path: '' })),
          system.getPath({ name: 'temp' }, caller).catch(() => ({ path: '' }))
        ])
        const collected = await collectDiagnosticLogFiles(
          refMs,
          appPathRes.path || '',
          tempPathRes.path || '',
          process.cwd()
        )
        if (collected.length > 0) {
          await grantResultsForCaller(
            files,
            caller,
            collected.map((item) => ({ path: item.path, isDir: false })),
            'diagnostic-log'
          )
        }
        return { files: collected }
      },
      async filesystem_list_persisted_grants(params, caller) {
        if (!isHostCaller(caller)) {
          throw new ZToolsError(errorCodes.permissionDenied, 'Only host shell can list persisted path grants')
        }
        const input = (params || {}) as { pluginId?: string }
        const grants = await files.listPersistedGrants(input.pluginId)
        return { grants }
      },
      async filesystem_clear_persisted_grants(params, caller) {
        if (!isHostCaller(caller)) {
          throw new ZToolsError(errorCodes.permissionDenied, 'Only host shell can clear persisted path grants')
        }
        const input = (params || {}) as { pluginId?: string; path?: string }
        const removed = await files.clearPersistedGrants({
          ...(input.pluginId ? { pluginId: input.pluginId } : {}),
          ...(input.path ? { path: input.path } : {})
        })
        return { removed }
      },
      async system_get_file_icon(params, caller) {
        return system.getFileIcon(params as SystemFileIconParams, caller)
      },
      async system_search_files(params, caller) {
        const input = params as SystemSearchFilesParams
        const result = await searchFilesForCaller(input, caller, services.sidecars, files)
        // 程序列表交给界面后，在后台把图标预取进缓存，搜索结果里的图标就不用再等
        if (nativePlatform === 'darwin' && input.scope === 'applications') {
          prefetchMacosApplicationIcons(result.files.map(file => file.path))
        } else if (nativePlatform === 'win32' && input.scope === 'applications') {
          prefetchWindowsApplicationIcons(result.files.map(file => file.path))
        }
        return result
      },
      async system_read_current_folder(_params, caller) {
        return system.readCurrentFolder(caller)
      },
      async system_read_current_browser_url() {
        return system.readCurrentBrowserUrl()
      },
      async system_is_dev() {
        return system.isDev()
      },
      async system_get_platform() {
        return system.getPlatform()
      },
      async system_get_runtime_identity() {
        const target = resolveRuntimeIdentityTarget({
          target: runtimeTarget,
          platform: process.platform,
          processArch: process.arch,
          isPackaged: mainApp.isPackaged,
          resourcesPath: process.resourcesPath
        })
        return createRuntimeIdentity({
          target,
          appVersion: services.appVersion,
          platform: process.platform,
          processArch: process.arch,
          productVersion: process.getSystemVersion(),
          kernelVersion: os.release(),
          runningUnderARM64Translation: mainApp.runningUnderARM64Translation,
          processorArchitecture: process.env.PROCESSOR_ARCHITECTURE,
          processorArchitew6432: process.env.PROCESSOR_ARCHITEW6432,
          nativeHostState: services.nativeHost?.diagnostics.state ?? null,
          nativeHostProtocolVersion: services.nativeHost?.diagnostics.protocolVersion ?? null
        })
      },
      async runtime_capability_get(params, caller) {
        const snapshot = await runtimeCapabilities.getSnapshot(
          params as RuntimeCapabilityQueryParams,
          caller
        )
        const record: RuntimeCapabilityRecord = {
          contractVersion: RUNTIME_CAPABILITY_CONTRACT_VERSION,
          target: runtimeTarget,
          ...snapshot
        }
        return record
      },
      async runtime_capability_request(params, caller, signal) {
        const request = params as RuntimeCapabilityQueryParams
        await capabilityAuthorization.requestCapability(request.capability as RuntimeCapabilityRecord['capability'], caller, signal)
        const snapshot = await runtimeCapabilities.getSnapshot(request, caller, signal)
        const record: RuntimeCapabilityRecord = { contractVersion: RUNTIME_CAPABILITY_CONTRACT_VERSION, target: runtimeTarget, ...snapshot }
        return record
      },
      async runtime_capability_revoke(params, caller) {
        return capabilityAuthorization.revokeCapability(
          (params as RuntimeCapabilityQueryParams).capability as RuntimeCapabilityRecord['capability'], caller
        )
      },
      async runtime_capability_grants_list(_params, caller) {
        return { success: true, grants: capabilityAuthorization.listGrants(caller) }
      },
      async runtime_capability_grant_revoke(params, caller) {
        return capabilityAuthorization.revokeGrant((params as RuntimeCapabilityGrantRevokeParams).grantId, caller)
      },
      async system_shutdown(params) {
        return system.shutdown(params as SystemShutdownParams)
      },
      async system_cancel_shutdown(_params, caller) {
        await requirePluginPermission(caller, 'system', plugins)
        if (process.platform === 'win32') {
          const shutdownExe = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'shutdown.exe')
          const res = await runDecodedCommand(shutdownExe, ['/a'], 10_000)
          if (res.exitCode === 0) {
            return { success: true, ok: true, noPendingShutdown: false }
          }
          const detail = res.stderr || res.stdout
          // Windows shutdown.exe /a 在当前无待执行关机计划时固定返回 1116（ERROR_NO_SHUTDOWN_IN_PROGRESS）
          if (res.exitCode === 1116 || /\(\s*1116\s*\)/.test(detail)) {
            return { success: true, ok: true, noPendingShutdown: true }
          }
          throw new ZToolsError(
            errorCodes.internalError,
            t('system.error.cancelShutdownFailed', { detail: detail || `exit code ${res.exitCode}` })
          )
        }
        throw new ZToolsError(errorCodes.notSupported, t('system.error.cancelShutdownUnsupported'))
      },
      async system_toggle_dark_mode(_params, caller, signal) {
        await requirePluginPermission(caller, 'system', plugins)
        if (process.platform === 'win32') {
          return builtinPluginHost.handlePluginCall('SystemActionsPlugin', 'toggleDarkMode', {}, signal, caller)
        }
        if (process.platform === 'darwin') {
          await execFileAsync('osascript', [
            '-e',
            'tell application "System Events" to tell appearance preferences to set dark mode to not dark mode'
          ])
          const { stdout } = await execFileAsync('osascript', [
            '-e',
            'tell application "System Events" to tell appearance preferences to get dark mode'
          ])
          const darkMode = stdout.trim().toLowerCase() === 'true'
          return { ok: true, success: true, action: 'toggleDarkMode', darkMode }
        }
        throw new ZToolsError(errorCodes.notSupported, t('system.error.darkModeUnsupported'))
      },
      async system_restart(params) {
        return system.restart(params as SystemForceParams)
      },
      async system_logout(params) {
        return system.logout(params as SystemForceParams)
      },
      async system_lock() {
        return system.lock()
      },
      async system_sleep() {
        return system.sleep()
      },
      async system_hibernate() {
        return system.hibernate()
      },
      async system_prevent_sleep(params, caller) {
        return system.setPreventSleep(params as SystemPreventSleepParams, caller)
      },
      async system_power_session(params, caller) {
        const input = params as SystemPowerSessionParams
        // 全局共享的防止熄屏会影响所有调用方，必须由声明了 system 权限的插件发起
        if (input.scope === 'global') await requirePluginPermission(caller, 'system', plugins)
        return system.managePowerSession(input, caller)
      },
      async system_power_schedule(params, caller) {
        await requirePluginPermission(caller, 'system', plugins)
        return system.managePowerSchedule(params as SystemPowerScheduleParams, caller)
      },
      async system_simulate_key_press(params, _caller, signal) {
        if (!inputInjection) return deferredCapability('Key injection', 'M5')
        await inputInjection.injectKeyPress((params as SystemKeyParams).key, signal)
        return { success: true }
      },
      async system_simulate_key_combo(params, _caller, signal) {
        if (!inputInjection) return deferredCapability('Key combination injection', 'M5')
        await inputInjection.injectKeyCombo((params as SystemKeyComboParams).keys, signal)
        return { success: true }
      },
      async system_simulate_text(params, _caller, signal) {
        if (!inputInjection) return deferredCapability('Text input injection', 'M5')
        await inputInjection.injectText((params as SystemTextParams).text, signal)
        return { success: true }
      },
      async system_simulate_mouse_move(params, _caller, signal) {
        if (!inputInjection) return deferredCapability('Mouse move injection', 'M5')
        const input = params as SystemMouseMoveParams
        await inputInjection.injectMouseMove(input.x, input.y, signal)
        return { success: true }
      },
      async system_simulate_mouse_click(params, _caller, signal) {
        if (!inputInjection) return deferredCapability('Mouse click injection', 'M5')
        const input = params as SystemMouseClickParams
        await inputInjection.injectMouseClick(input.button, input.x, input.y, signal)
        return { success: true }
      },
      async system_simulate_mouse_wheel(params, _caller, signal) {
        if (!inputInjection) return deferredCapability('Mouse scroll injection', 'M5')
        await inputInjection.injectMouseWheel((params as SystemMouseWheelParams).delta, signal)
        return { success: true }
      },
      async system_get_hardware_summary() { return system.getHardwareSummary() },
      async system_get_cpu_usage() {
        return system.getCpuUsage()
      },
      async system_list_volumes(_params, caller) {
        const result = await listSystemVolumes()
        await grantVolumeRootsForCaller(result, caller, files)
        return result
      },
      async system_get_memory_usage() {
        return system.getMemoryUsage()
      },
      async system_get_disk_usage(params) {
        return system.getDiskUsage(params as SystemDiskUsageParams)
      },
      async system_list_recycle_bin(params, caller) {
        assertRecycleBinCallerAuthorized(caller)
        return recycleBin.list(params as SystemListRecycleBinParams, caller)
      },
      async system_restore_recycle_item(params, caller) {
        assertRecycleBinCallerAuthorized(caller)
        return recycleBin.restore(params as SystemRestoreRecycleItemParams, caller)
      },
      async system_get_network_stats() {
        return system.getNetworkStats()
      },
      async system_get_battery_status() {
        return system.getBatteryStatus()
      },
      async system_reload_hotkeys() {
        // 快捷键设置变更后刷新托盘菜单中的唤醒快捷键提示
        options.onTrayStatePossiblyChanged?.()
        return { success: true }
      },
      async dllplugin_list(_params, caller) {
        return dllPlugins.list(caller)
      },
      async dllplugin_call(params, caller, signal) {
        const input = params as DllPluginCallParams
        // 屏幕录制插件统一由宿主原生 ScreenRecorderService 驱动（支持窗口/区域/多屏/音视频混音）
        if (builtinPluginHost.normalizePluginName(input.plugin) === 'RecordPlugin') {
          const fnLower = String(input.func ?? '').trim().toLowerCase()
          const nativeRecordFns = new Set([
            'listsources', 'getsources', 'listrecordings', 'selectregion',
            'pickwindow', 'selectwindow',
            'startrecording', 'start', 'pauserecording', 'pause',
            'resumerecording', 'resume', 'stoprecording', 'stop',
            'cancelrecording', 'cancel', 'status', 'getstatus'
          ])
          if (nativeRecordFns.has(fnLower)) {
            if (!isBuiltinPluginFallbackAllowed(caller, input.plugin, name => builtinPluginHost.normalizePluginName(name))) {
              throw new ZToolsError(errorCodes.permissionDenied, 'Plugins can only access their own recording capability')
            }
            const hostResult = await builtinPluginHost.handlePluginCall('RecordPlugin', input.func, input.params ?? {}, signal, caller)
            return { ...(hostResult as Record<string, unknown>), data: hostResult }
          }
        }
        // 查看器的结构化只读操作属于宿主；SQLitePlugin 公共 DLL 使用另一套原生协议。
        if (builtinPluginHost.normalizePluginName(input.plugin) === 'SqlitePlugin' &&
            (input.func === 'inspectWorkspace' || input.func === 'executeQuery')) {
          if (!isBuiltinPluginFallbackAllowed(caller, input.plugin, name => builtinPluginHost.normalizePluginName(name))) {
            throw new ZToolsError(errorCodes.permissionDenied, 'Plugins can only access their own SQLite viewer capability')
          }
          await requirePluginPermission(caller, 'sqlite', plugins)
          await requirePluginPermission(caller, 'fs', plugins)
          const values = input.params ?? {}
          const allowed = input.func === 'executeQuery' ? ['dbPath', 'tableName', 'limit'] : ['dbPath']
          if (Object.keys(values).some(key => !allowed.includes(key)) ||
              typeof values.dbPath !== 'string' || !values.dbPath.trim() ||
              (input.func === 'executeQuery' && (typeof values.tableName !== 'string' || !values.tableName))) {
            throw new ZToolsError(errorCodes.invalidRequest, 'SQLite viewer only accepts database path and table name')
          }
          const result = await builtinPluginHost.handlePluginCall('SqlitePlugin', input.func,
            { ...values, ...(input.func === 'executeQuery' ? { limit: 50 } : {}) }, signal, caller)
          return { ...(result as Record<string, unknown>), data: result }
        }
        // 原生 DLL 不可用时落到宿主内置实现；调用方只能使用与自己对应的兜底能力
        const hostFallback = async (error: unknown): Promise<unknown> => {
          const allowedProcessMonitorCaller = isProcessMonitorFallbackAllowed(caller)
          if (
            input.plugin.toLowerCase() === 'processmonitorplugin' &&
            allowedProcessMonitorCaller &&
            error instanceof ZToolsError &&
            (error.code === errorCodes.pluginNotFound ||
              error.code === errorCodes.serviceUnavailable ||
              error.code === errorCodes.nativeHostUnavailable)
          ) {
            if (input.func === 'OpenFileLocation' && typeof input.params?.path === 'string' && input.params.path.trim()) {
              await shell.showItemInFolder({ fullPath: input.params.path.trim() }, caller)
              return { success: true, data: { opened: true, path: input.params.path.trim() } }
            }
            const fallback = await processes.handleProcessMonitorCall(input.func, input.params ?? {}, signal)
            if (input.func === 'GetProcessList') {
              await grantProcessPathsForCaller((fallback.data as { processes?: unknown } | undefined)?.processes, caller, files)
            }
            return fallback
          }
          const allowedBuiltinPluginCaller = isBuiltinPluginFallbackAllowed(
            caller,
            input.plugin,
            name => builtinPluginHost.normalizePluginName(name)
          )
          if (
            allowedBuiltinPluginCaller &&
            builtinPluginHost.supportsPlugin(input.plugin) &&
            error instanceof ZToolsError &&
            (error.code === errorCodes.pluginNotFound ||
              error.code === errorCodes.serviceUnavailable ||
              error.code === errorCodes.nativeHostUnavailable)
          ) {
            const hostResult = await builtinPluginHost.handlePluginCall(
              input.plugin,
              input.func,
              (input.params as Record<string, unknown>) ?? {},
              signal,
              caller
            )
            if (
              hostResult &&
              typeof hostResult === 'object' &&
              !Array.isArray(hostResult) &&
              (hostResult as Record<string, unknown>).data === undefined
            ) {
              const record = hostResult as Record<string, unknown>
              const wrapped = {
                ...record,
                data: { ...record }
              }
              await grantDllCallResultsForCaller(input.plugin, input.func, wrapped, caller, files)
              return wrapped
            }
            await grantDllCallResultsForCaller(input.plugin, input.func, hostResult, caller, files)
            return hostResult
          }
          throw error
        }
        try {
          const dllResult = await dllPlugins.call(input, caller, signal)
          await grantDllCallResultsForCaller(input.plugin, input.func, dllResult, caller, files)
          return dllResult
        } catch (error) {
          return hostFallback(error)
        }
      },
      async dllplugin_call_async(params, caller) {
        return dllPlugins.callAsync(params as DllPluginCallParams, caller)
      },
      async dllplugin_call_with_callback(params, caller) {
        return dllPlugins.callWithCallback(params as DllPluginCallParams, caller)
      },
      async dllplugin_query_task(params, caller) {
        const input = params as DllPluginTaskParams
        const result = await dllPlugins.queryTask(input, caller)
        if (result && typeof result === 'object' && (result as { completed?: unknown }).completed === true) {
          await grantDllCallResultsForCaller(input.plugin, 'queryTask', result, caller, files)
        }
        return result
      },
      async dllplugin_cancel_task(params, caller) {
        return dllPlugins.cancelTask(params as DllPluginTaskParams, caller)
      },
      async dllplugin_clear_callback_task(params, caller) {
        return dllPlugins.clearCallbackTask(params as DllPluginClearTaskParams, caller)
      },
      async event_subscribe(params, caller) {
        return events.subscribe(params as EventKeyParams, caller)
      },
      async event_unsubscribe(params, caller) {
        return events.unsubscribe(params as EventKeyParams, caller)
      },
      async event_publish(params, caller) {
        applyHostRecorderCaptureEvent(params as EventEnvelopeParams, caller, triggers)
        return events.publish(params as EventEnvelopeParams, caller)
      },
      async event_request(params, caller) {
        return events.request(params as EventEnvelopeParams, caller)
      },
      async network_http_request(params, caller, signal) {
        return network.request(params as NetworkHttpRequestParams, caller, signal)
      },
      async network_http_download(params, caller, signal) {
        return network.download(params as NetworkTransferParams, caller, signal)
      },
      async network_http_upload(params, caller, signal) {
        return network.upload(params as NetworkTransferParams, caller, signal)
      },
      async network_set_cookie(params, caller) {
        return network.setCookie(params as NetworkSetCookieParams, caller)
      },
      async network_get_cookie(params, caller) {
        return network.getCookie(params as NetworkGetCookieParams, caller)
      },
      async network_clear_cookies(_params, caller) {
        return network.clearCookies(caller)
      },
      async network_set_proxy(params, caller) {
        return network.setProxy(params as NetworkSetProxyParams, caller)
      },
      async filesystem_read_file(params, caller) {
        return files.readFile(params as FileReadParams, caller)
      },
      async filesystem_write_file(params, caller) {
        return files.writeFile(params as FileWriteParams, caller)
      },
      async filesystem_read_cache(params, caller) {
        return files.readCache(params as FileCacheParams, caller)
      },
      async filesystem_write_cache(params, caller) {
        return files.writeCache(params as FileCacheParams, caller)
      },
      async filesystem_read_file_chunk(params, caller) {
        return files.readFileChunk(params as FileReadChunkParams, caller)
      },
      async filesystem_read_cache_chunk(params, caller) {
        const input = params as FileCacheReadChunkParams
        return files.readCacheChunk(input.relativePath, input.offset, input.length, caller)
      },
      async filesystem_write_file_start(params, caller) {
        return files.startWrite(params as FileWriteStartParams, caller)
      },
      async filesystem_write_cache_start(params, caller) {
        const input = params as FileCacheWriteStartParams
        return files.startCacheWrite(input.relativePath, input.totalSize, caller)
      },
      async filesystem_write_file_chunk(params, caller) {
        return files.writeChunk(params as FileWriteChunkParams, caller)
      },
      async filesystem_write_cache_chunk(params, caller) {
        return files.writeChunk(params as FileWriteChunkParams, caller)
      },
      async filesystem_write_file_end(params, caller, signal) {
        return files.finishWrite((params as FileWriteHandleParams).handle, caller, signal)
      },
      async filesystem_write_cache_end(params, caller, signal) {
        return files.finishWrite((params as FileWriteHandleParams).handle, caller, signal)
      },
      async filesystem_write_file_cancel(params, caller) {
        return files.cancelWrite((params as FileWriteHandleParams).handle, caller)
      },
      async filesystem_write_cache_cancel(params, caller) {
        return files.cancelWrite((params as FileWriteHandleParams).handle, caller)
      },
      async filesystem_delete_file(params, caller) {
        return files.deleteFile(params as FilePathParams, caller)
      },
      async filesystem_copy_file(params, caller) {
        return files.copyFile(params as FileCopyParams, caller)
      },
      async filesystem_move_file_no_replace(params, caller, signal) {
        return files.moveFileNoReplace(params as FileCopyParams, caller, signal)
      },
      async filesystem_move_file(params, caller) {
        return files.moveFile(params as FileCopyParams, caller)
      },
      async filesystem_file_exists(params, caller) {
        return files.fileExists(params as FilePathParams, caller)
      },
      async filesystem_get_file_size(params, caller) {
        return files.getFileSize(params as FilePathParams, caller)
      },
      async filesystem_create_directory(params, caller) {
        return files.createDirectory(params as FilePathParams, caller)
      },
      async filesystem_delete_directory(params, caller) {
        return files.deleteDirectory(params as FilePathParams, caller)
      },
      async filesystem_directory_exists(params, caller) {
        return files.directoryExists(params as FilePathParams, caller)
      },
      async filesystem_get_directory_contents(params, caller) {
        return files.getDirectoryContents(params as FilePathParams, caller)
      },
      async filesystem_get_current_directory(_params, caller) {
        return files.getCurrentDirectory(caller)
      },
      async filesystem_set_current_directory(params, caller) {
        return files.setCurrentDirectory(params as FilePathParams, caller)
      },
      async filesystem_find_files(params, caller) {
        return files.find(params as FileFindParams, caller, false)
      },
      async filesystem_find_directories(params, caller) {
        return files.find(params as FileFindParams, caller, true)
      },
      async filesystem_get_full_path(params, caller) {
        return files.getFullPath(params as FilePathParams, caller)
      },
      async filesystem_combine_path(params) {
        return files.combinePath(params as FileCombineParams)
      },
      async filesystem_get_file_name(params) {
        return files.getFileName(params as FilePathParams)
      },
      async filesystem_get_extension(params) {
        return files.getExtension(params as FilePathParams)
      },
      async filesystem_get_parent_directory(params) {
        return files.getParentDirectory(params as FilePathParams)
      },
      async shell_open_path(params, caller) {
        return shell.openPath(params as ShellPathParams, caller)
      },
      async shell_trash_item(params, caller) {
        return shell.trashItem(params as ShellPathParams, caller)
      },
      async shell_show_item_in_folder(params, caller) {
        return shell.showItemInFolder(params as ShellPathParams, caller)
      },
      async shell_open_external(params) {
        return shell.openExternal(params as ShellOpenExternalParams)
      },
      async shell_open_terminal(params, caller) {
        if (caller.type === 'plugin' || caller.attributedPlugin) {
          await requirePluginPermission(caller, 'shell', plugins)
        }
        const input = (params || {}) as { path?: string; cwd?: string; fullPath?: string }
        const rawDir = String(input.path || input.cwd || input.fullPath || '').trim()
        if (!rawDir) {
          throw new ZToolsError(errorCodes.invalidRequest, t('shell.error.missingDirPath'))
        }
        // 经宿主文件访问代理验证读取授权，严禁绕过路径授权直接访问任意路径
        const authorizedPath = await files.resolveAuthorizedPath(rawDir, caller, 'read', true)
        const resolved = path.resolve(authorizedPath)
        let stat: fs.Stats
        try {
          stat = fs.statSync(resolved)
        } catch {
          throw new ZToolsError(errorCodes.invalidRequest, t('shell.error.dirNotFound', { path: resolved }))
        }
        const targetDir = stat.isDirectory() ? resolved : path.dirname(resolved)
        if (process.platform === 'win32') {
          // 优先启动 Windows Terminal，未安装时回落 PowerShell（严禁 shell:true 拼接命令防注入）
          const launch = (cmd: string, args: string[]) => new Promise<void>((resolve, reject) => {
            const child = spawn(cmd, args, { cwd: targetDir, detached: true, stdio: 'ignore', windowsHide: false })
            child.once('error', reject)
            child.once('spawn', () => {
              child.unref()
              resolve()
            })
          })
          try {
            await launch('wt.exe', ['-d', targetDir])
          } catch {
            await launch('powershell.exe', ['-NoExit', '-WorkingDirectory', targetDir])
          }
          return { success: true, ok: true, path: targetDir }
        }
        if (process.platform === 'darwin') {
          await execFileAsync('open', ['-a', 'Terminal', targetDir])
          return { success: true, ok: true, path: targetDir }
        }
        throw new ZToolsError(errorCodes.notSupported, t('shell.error.openTerminalUnsupported'))
      },
      async shell_beep() {
        return shell.beep()
      },
      async shell_exec() {
        return shell.exec()
      },
      async process_list_ports(_params, _caller, signal) {
        return processes.listPorts(signal)
      },
      async process_list(_params, caller, signal) {
        let result: { success: boolean; data: unknown }
        let rows: unknown
        try {
          const listed = await processes.list(signal)
          result = listed
          rows = listed.data
        } catch {
          result = await processes.handleProcessMonitorCall('GetProcessList', {}, signal)
          rows = (result.data as { processes?: unknown } | undefined)?.processes
        }
        await grantProcessPathsForCaller(rows, caller, files)
        return result
      },
      async process_info(params, caller, signal) {
        const result = await processes.info(params as ProcessPidParams, caller, signal)
        const infoPath = (result as { path?: unknown; data?: { path?: unknown } } | undefined)?.path ??
          (result as { data?: { path?: unknown } } | undefined)?.data?.path
        if (typeof infoPath === 'string' && infoPath.trim()) {
          await grantProcessPathsForCaller([{ path: infoPath.trim() }], caller, files)
        }
        return result
      },
      async process_exists(params, caller, signal) {
        return processes.exists(params as ProcessExistsParams, caller, signal)
      },
      async process_find(params, caller, signal) {
        const result = await processes.find(params as ProcessFindParams, signal)
        const rows = Array.isArray(result)
          ? result
          : (result as { processes?: unknown; data?: unknown } | undefined)?.processes ??
            (result as { data?: unknown } | undefined)?.data
        await grantProcessPathsForCaller(rows, caller, files)
        return result
      },
      async process_start(params, caller, signal) {
        return processes.start(params as ProcessStartParams, caller, signal)
      },
      async process_kill(params, caller) {
        return processes.kill(params as ProcessKillParams, caller)
      },
      async process_terminate_pid(params, caller, signal) {
        // 插件必须声明 process 权限；未归属的主窗口调用（宿主自身或不带令牌的插件代码）拒绝
        await requirePluginPermission(caller, 'process', plugins)
        return processes.terminatePid(params as ProcessTerminatePidParams, signal)
      },
      async process_kill_by_name(params, caller) {
        return processes.killByName(params as ProcessKillByNameParams, caller)
      },
      async process_wait(params, caller, signal) {
        return processes.wait(params as ProcessWaitParams, caller, signal)
      },
      async process_get_window(params, _caller, signal) {
        return processes.getWindow(params as ProcessPidParams, signal)
      },
      async process_run_ffmpeg() {
        return processes.runFFmpeg()
      },
      async screen_capture(params, caller, signal) {
        const result = await screens.capture(params as ScreenCaptureParams, caller, signal)
        if (typeof result?.tempFile === 'string' && result.tempFile.trim()) {
          await grantResultsForCaller(files, caller, [{ path: result.tempFile.trim(), isDir: false }], 'screenshot')
        }
        return result
      },
      async screen_pick_color(params, caller, signal) {
        if (caller.type === 'plugin' || caller.attributedPlugin) {
          await requirePluginPermission(caller, 'screen', plugins)
        }
        if (!sharedColorPicker) {
          throw new ZToolsError(errorCodes.notSupported, t('colorPicker.error.unsupported'))
        }
        const screenPermission = () => systemPreferences.getMediaAccessStatus('screen')
        assertScreenPickPermission(process.platform, screenPermission)
        const input = (params || {}) as { restoreWindow?: boolean }
        const restoreWindow = input.restoreWindow !== false
        const restore = hideOverlayCallerWindow(caller)
        if (restore) {
          await new Promise(resolve => setTimeout(resolve, 160))
        }
        try {
          const picked = await sharedColorPicker.pick(signal).catch((error: unknown) => {
            throw toScreenPickFailure(error, process.platform, screenPermission)
          })
          if (!picked) {
            return { ok: false, canceled: true }
          }
          return { ok: true, ...picked }
        } finally {
          if (restoreWindow && restore) {
            restore()
          }
        }
      },
      async screen_select_region(params, caller, signal) {
        if (caller.type === 'plugin' || caller.attributedPlugin) {
          await requirePluginPermission(caller, 'screen', plugins)
        }
        if (!sharedScreenCapture && !sharedRegionSelector) {
          throw new ZToolsError(errorCodes.notSupported, t('regionCapture.error.unsupported'))
        }
        const input = (params || {}) as { restoreWindow?: boolean; autoFinishOnSelect?: boolean }
        const restoreWindow = input.restoreWindow !== false
        const restore = hideOverlayCallerWindow(caller)
        if (restore) {
          await new Promise(resolve => setTimeout(resolve, 160))
        }
        try {
          if (sharedScreenCapture) {
            const outcome = await sharedScreenCapture.capture({
              mode: 'select-only',
              showToolbar: false,
              autoFinishOnSelect: input.autoFinishOnSelect === true,
              allowResize: true,
              allowAnnotate: false,
              copyToClipboard: false,
              allowSaveAs: false
            }, signal)
            if (!outcome) {
              return { ok: false, canceled: true }
            }
            return {
              ok: true,
              rect: outcome.rect,
              displayId: outcome.displayId,
              scaleFactor: outcome.scaleFactor
            }
          }
          const rect = await sharedRegionSelector!.selectScreenRegion(signal)
          if (!rect) {
            return { ok: false, canceled: true }
          }
          const display = electronScreen.getDisplayMatching(rect)
          return {
            ok: true,
            rect,
            displayId: display?.id,
            scaleFactor: display?.scaleFactor || 1
          }
        } finally {
          if (restoreWindow && restore) {
            restore()
          }
        }
      },
      async screen_capture_region(params, caller, signal) {
        if (caller.type === 'plugin' || caller.attributedPlugin) {
          await requirePluginPermission(caller, 'screen', plugins)
        }
        if (!sharedScreenCapture) {
          throw new ZToolsError(errorCodes.notSupported, t('regionCapture.error.captureUnsupported'))
        }
        const input = (params || {}) as {
          restoreWindow?: boolean
          saveToFile?: boolean
          copyToClipboard?: boolean
          showToolbar?: boolean
          autoFinishOnSelect?: boolean
          allowResize?: boolean
          allowAnnotate?: boolean
          allowPin?: boolean
          allowOcr?: boolean
          tools?: readonly AnnotationToolId[]
          returnDataUrl?: boolean
        }
        const restoreWindow = input.restoreWindow !== false
        const showToolbar = input.showToolbar !== false
        const autoFinishOnSelect = input.autoFinishOnSelect !== undefined ? input.autoFinishOnSelect : !showToolbar
        const allowResize = autoFinishOnSelect ? false : input.allowResize !== false
        const allowAnnotate = showToolbar && input.allowAnnotate !== false
        const allowPin = showToolbar && input.allowPin !== false
        const allowOcr = showToolbar && input.allowOcr !== false
        const copyToClipboard = input.copyToClipboard !== false
        const saveToFile = input.saveToFile !== false
        const returnDataUrl = input.returnDataUrl !== undefined ? input.returnDataUrl : !saveToFile
        const restore = hideOverlayCallerWindow(caller)
        if (restore) {
          await new Promise(resolve => setTimeout(resolve, 160))
        }
        const captureStartedAt = Date.now()
        console.info(
          `[IpcRouter] screen_capture_region 开始: caller=${caller.type}${caller.pluginId ? `(${caller.pluginId})` : ''}, hidCaller=${Boolean(restore)}, showToolbar=${showToolbar}`
        )
        try {
          const outcome = await sharedScreenCapture.capture({
            mode: 'capture',
            showToolbar,
            autoFinishOnSelect,
            allowResize,
            allowAnnotate,
            allowPin,
            allowOcr,
            ...(input.tools ? { tools: input.tools } : {}),
            copyToClipboard,
            allowSaveAs: showToolbar
          }, signal)
          if (!outcome || !outcome.pngBuffer) {
            console.info(`[IpcRouter] screen_capture_region 已取消 (${Date.now() - captureStartedAt}ms)`)
            return { ok: false, canceled: true }
          }
          console.info(
            `[IpcRouter] screen_capture_region 成功 (${Date.now() - captureStartedAt}ms): action=${outcome.action}, rect=${JSON.stringify(outcome.rect)}, px=${outcome.pixelWidth ?? '?'}x${outcome.pixelHeight ?? '?'}, bytes=${outcome.pngBuffer.byteLength}`
          )
          const png = outcome.pngBuffer
          const image = nativeImage.createFromBuffer(png)
          if (image.isEmpty()) {
            throw new ZToolsError(errorCodes.screenError, t('regionCapture.error.captureFailed'), {
              i18nKey: 'regionCapture.error.captureFailed'
            })
          }
          const now = new Date()
          const stamp = now.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
          const ms = String(now.getMilliseconds()).padStart(3, '0')
          const rand = randomBytes(2).toString('hex')

          let savedAsPath: string | undefined
          if (outcome.action === 'save-as') {
            const callerContents = registry.getWebContents(caller.webContentsId)
            const parentWindow = callerContents ? BrowserWindow.fromWebContents(callerContents) : null
            const saveOptions: Electron.SaveDialogOptions = {
              title: t('screenCapture.dialog.saveAsTitle'),
              defaultPath: `ZTools_Screenshot_${stamp}.png`,
              filters: [{ name: 'PNG', extensions: ['png'] }]
            }
            const saveResult = parentWindow && !parentWindow.isDestroyed() && parentWindow.isVisible()
              ? await dialog.showSaveDialog(parentWindow, saveOptions)
              : await dialog.showSaveDialog(saveOptions)
            if (saveResult.canceled || !saveResult.filePath) {
              return { ok: false, canceled: true }
            }
            savedAsPath = saveResult.filePath
            await writeFile(savedAsPath, png)
            await grantResultsForCaller(files, caller, [{ path: savedAsPath, isDir: false }], 'screenshot')
          }

          let savedPath = ''
          if (saveToFile) {
            const shotDir = path.join(services.dataRoot, 'Screenshots')
            fs.mkdirSync(shotDir, { recursive: true })
            savedPath = path.join(shotDir, `ZTools_Region_${stamp}_${ms}_${rand}.png`)
            await writeFile(savedPath, png)
            services.screenshots.invalidateCache()
            await grantResultsForCaller(files, caller, [{ path: savedPath, isDir: false }], 'screenshot')
          }

          const size = image.getSize()
          const width = outcome.pixelWidth && outcome.pixelWidth > 0 ? outcome.pixelWidth : size.width
          const height = outcome.pixelHeight && outcome.pixelHeight > 0 ? outcome.pixelHeight : size.height

          if (outcome.action === 'pin') {
            const pinned = await sharedPinnedImages.pin({
              pngBuffer: png,
              rect: outcome.rect,
              scaleFactor: outcome.scaleFactor
            })
            void sharedHudOverlay.show(t('screenCapture.hud.pinned'), 1600)
            return {
              ok: true,
              action: 'pin',
              pinned: true,
              pinId: pinned.pinId,
              path: savedPath,
              fileSize: png.length,
              rect: outcome.rect,
              width,
              height,
              displayId: outcome.displayId,
              scaleFactor: outcome.scaleFactor,
              copied: false,
              annotated: outcome.annotated,
              ...(returnDataUrl ? { dataUrl: `data:image/png;base64,${png.toString('base64')}` } : {})
            }
          }

          if (outcome.action === 'ocr') {
            const ocrResult = await recognizePngBufferWithOcr(png)
            if (ocrResult.ok && ocrResult.text) {
              let ocrCopied = false
              let clipboardError: string | undefined
              try {
                electronClipboard.writeText(ocrResult.text)
                ocrCopied = true
              } catch (err) {
                clipboardError = err instanceof Error ? err.message : String(err)
              }
              void sharedHudOverlay.show(t('screenCapture.hud.ocrCopied'), 1800)
              return {
                ok: true,
                action: 'ocr',
                ocrText: ocrResult.text,
                copied: ocrCopied,
                ...(clipboardError ? { clipboardError } : {}),
                path: savedPath,
                fileSize: png.length,
                rect: outcome.rect,
                width,
                height,
                displayId: outcome.displayId,
                scaleFactor: outcome.scaleFactor,
                annotated: outcome.annotated,
                ...(returnDataUrl ? { dataUrl: `data:image/png;base64,${png.toString('base64')}` } : {})
              }
            }
            if (ocrResult.empty || (ocrResult.ok && !ocrResult.text)) {
              void sharedHudOverlay.show(t('screenCapture.hud.ocrEmpty'), 1800)
              return {
                ok: true,
                action: 'ocr',
                ocrText: '',
                ocrEmpty: true,
                copied: false,
                path: savedPath,
                fileSize: png.length,
                rect: outcome.rect,
                width,
                height,
                displayId: outcome.displayId,
                scaleFactor: outcome.scaleFactor,
                annotated: outcome.annotated,
                ...(returnDataUrl ? { dataUrl: `data:image/png;base64,${png.toString('base64')}` } : {})
              }
            }
            let ocrError = t('pinnedImage.error.ocrFailed')
            if (typeof ocrResult.error === 'string' && ocrResult.error.trim().length > 0) {
              ocrError = ocrResult.error
            }
            void sharedHudOverlay.show(t('screenCapture.hud.ocrFailed'), 1800)
            return {
              ok: true,
              action: 'ocr',
              ocrError,
              copied: false,
              path: savedPath,
              fileSize: png.length,
              rect: outcome.rect,
              width,
              height,
              displayId: outcome.displayId,
              scaleFactor: outcome.scaleFactor,
              annotated: outcome.annotated,
              ...(returnDataUrl ? { dataUrl: `data:image/png;base64,${png.toString('base64')}` } : {})
            }
          }

          let copied = false
          let clipboardError: string | undefined
          const shouldCopy = outcome.action === 'copy' || (outcome.action === 'confirm' && copyToClipboard)
          if (shouldCopy) {
            try {
              electronClipboard.writeImage(image)
              copied = true
            } catch (err) {
              copied = false
              clipboardError = err instanceof Error ? err.message : String(err)
            }
          }

          return {
            ok: true,
            action: outcome.action,
            path: savedPath,
            ...(savedAsPath ? { savedAsPath } : {}),
            fileSize: png.length,
            rect: outcome.rect,
            width,
            height,
            displayId: outcome.displayId,
            scaleFactor: outcome.scaleFactor,
            copied,
            ...(clipboardError ? { clipboardError } : {}),
            annotated: outcome.annotated,
            ...(returnDataUrl ? { dataUrl: `data:image/png;base64,${png.toString('base64')}` } : {})
          }
        } finally {
          if (restoreWindow && restore) {
            restore()
          }
        }
      },
      async screen_pin_image(params, caller) {
        if (caller.type === 'plugin' || caller.attributedPlugin) {
          await requirePluginPermission(caller, 'screen', plugins)
        }
        const input = (params || {}) as {
          path?: string
          dataUrl?: string
          rect?: ScreenRectangle
          opacity?: number
        }
        const MAX_PIN_SOURCE_BYTES = 32 * 1024 * 1024
        let rawBytes: Buffer
        if (typeof input.path === 'string') {
          const authorizedPath = await files.resolveAuthorizedPath(input.path, caller, 'read', false)
          const stat = await fs.promises.stat(authorizedPath)
          if (!stat.isFile() || stat.size === 0) {
            throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidImage'), {
              i18nKey: 'pinnedImage.error.invalidImage'
            })
          }
          if (stat.size > MAX_PIN_SOURCE_BYTES) {
            throw new ZToolsError(errorCodes.fileTooLarge, t('pinnedImage.error.imageTooLarge'), {
              i18nKey: 'pinnedImage.error.imageTooLarge'
            })
          }
          rawBytes = await readFile(authorizedPath)
        } else if (typeof input.dataUrl === 'string') {
          const match = /^data:image\/(?:png|jpeg|jpg|webp|bmp);base64,([A-Za-z0-9+/=\r\n\t ]+)$/i.exec(
            input.dataUrl.trim()
          )
          if (!match || !match[1]) {
            throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidDataUrl'), {
              i18nKey: 'pinnedImage.error.invalidDataUrl'
            })
          }
          rawBytes = Buffer.from(match[1].replace(/\s+/g, ''), 'base64')
          if (rawBytes.length === 0) {
            throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidImage'), {
              i18nKey: 'pinnedImage.error.invalidImage'
            })
          }
          if (rawBytes.byteLength > MAX_PIN_SOURCE_BYTES) {
            throw new ZToolsError(errorCodes.fileTooLarge, t('pinnedImage.error.imageTooLarge'), {
              i18nKey: 'pinnedImage.error.imageTooLarge'
            })
          }
        } else {
          throw new ZToolsError(errorCodes.invalidRequest, 'Exactly one of path or dataUrl must be provided')
        }

        const decoded = nativeImage.createFromBuffer(rawBytes)
        if (decoded.isEmpty()) {
          throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidImage'), {
            i18nKey: 'pinnedImage.error.invalidImage'
          })
        }
        const pngBuffer = decoded.toPNG()
        if (pngBuffer.length === 0) {
          throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidImage'), {
            i18nKey: 'pinnedImage.error.invalidImage'
          })
        }
        const result = await sharedPinnedImages.pin({
          pngBuffer,
          ...(input.rect ? { rect: input.rect } : {}),
          ...(input.opacity !== undefined ? { opacity: input.opacity } : {})
        })
        return {
          ok: true,
          pinId: result.pinId,
          width: result.width,
          height: result.height
        }
      },
      async screen_close_pinned_images(params, caller) {
        if (caller.type === 'plugin' || caller.attributedPlugin) {
          await requirePluginPermission(caller, 'screen', plugins)
        }
        const input = (params || {}) as { pinId?: string }
        if (typeof input.pinId === 'string') {
          const closed = sharedPinnedImages.close(input.pinId)
          return { ok: true, closedCount: closed ? 1 : 0 }
        }
        const closedCount = sharedPinnedImages.closeAll()
        return { ok: true, closedCount }
      },
      async hud_show(params) {
        const input = (params || {}) as { message: string; icon?: string; durationMs?: number }
        const payload = await services.hud.showHUD(input.message, {
          ...(input.icon ? { icon: input.icon } : {}),
          ...(input.durationMs ? { durationMs: input.durationMs } : {})
        })
        void sharedHudOverlay.show(payload.message, payload.durationMs)
        return payload
      },
      async screen_get_cursor_pos() {
        return screens.getCursorScreenPoint()
      },
      async screen_get_primary_display() {
        return screens.getPrimaryDisplay()
      },
      async screen_get_all_displays() {
        return screens.getAllDisplays()
      },
      async screen_get_display_nearest(params) {
        return screens.getDisplayNearestPoint(params as ScreenPointParams)
      },
      async screen_get_display_matching(params) {
        return screens.getDisplayMatching(params as ScreenRectParams)
      },
      async clipboard_copy_text(params, caller, signal) {
        return clipboard.copyText(params as ClipboardCopyTextParams, caller, signal)
      },
      async clipboard_copy_image(params) {
        return clipboard.copyImage(params as ClipboardImageParams)
      },
      async clipboard_copy_file(params, caller, signal) {
        return clipboard.copyFile(params as ClipboardFileParams, caller, signal)
      },
      async clipboard_copy_files(params, caller, signal) {
        return clipboard.copyFiles(params as ClipboardFilesParams, caller, signal)
      },
      async clipboard_read_text() {
        return clipboard.readText()
      },
      async clipboard_read_image(_params, caller) {
        return clipboard.readImage(caller)
      },
      async clipboard_read_files(_params, caller, signal) {
        return clipboard.readFiles(caller, signal)
      },
      async clipboard_hide_and_paste_text(params, caller, signal) {
        return clipboard.hideAndPasteText(params as ClipboardCopyTextParams, caller, signal)
      },
      async clipboard_hide_and_paste_image(params, caller, signal) {
        return clipboard.hideAndPasteImage(params as ClipboardImageParams, caller, signal)
      },
      async clipboard_hide_and_paste_file(params, caller, signal) {
        return clipboard.hideAndPasteFile(params as ClipboardFileParams, caller, signal)
      },
      async clipboard_hide_and_type(params, caller, signal) {
        return clipboard.hideAndType((params as { text: string }).text, caller, signal)
      },
      async clipboard_clear() {
        return clipboard.clear()
      },
      async db_compare_and_set(params, caller, signal) {
        return database.compareAndSet(params as DatabaseCompareAndSetParams, caller, signal)
      },
      async db_put(params, caller, signal) {
        return database.put(params as DatabasePutParams, caller, signal)
      },
      async db_get(params, caller, signal) {
        return database.get(params as DatabaseGetParams, caller, signal)
      },
      async db_delete(params, caller, signal) {
        return database.delete(params as DatabaseKeyParams, caller, signal)
      },
      async db_exists(params, caller, signal) {
        return database.exists(params as DatabaseKeyParams, caller, signal)
      },
      async db_query(params, caller, signal) {
        return database.query(params as DatabaseQueryParams, caller, signal)
      },
      async db_batch(params, caller, signal) {
        return database.batch(params as DatabaseBatchParams, caller, signal)
      },
      async db_put_secure(params, caller, signal) {
        return database.putSecure(params as DatabaseSecurePutParams, caller, signal)
      },
      async db_get_secure(params, caller, signal) {
        return database.getSecure(params as DatabaseKeyParams, caller, signal)
      },
      async credential_v1_status(_params, caller) {
        return database.credentialV1Status(caller)
      },
      async credential_v1_compare_and_set(params, caller, signal) {
        return database.credentialV1Set(params as CredentialV1SetParams, caller, signal)
      },
      async credential_v1_set(params, caller, signal) {
        return database.credentialV1Set(params as CredentialV1SetParams, caller, signal)
      },
      async credential_v1_get(params, caller, signal) {
        return database.credentialV1Get(params as CredentialV1KeyParams, caller, signal)
      },
      async credential_v1_delete(params, caller, signal) {
        return database.credentialV1Delete(params as CredentialV1KeyParams, caller, signal)
      },
      async db_compact(params, caller, signal) {
        return database.compact(params as DatabaseCompactParams, caller, signal)
      },
      async declarative_session_open(params, caller) {
        return attribution.open(caller, params as DeclarativeSessionOpenParams)
      },
      async declarative_session_close(params, caller) {
        return attribution.close(caller, params as DeclarativeSessionCloseParams)
      },
      async window_open(params, caller) {
        return windows.open(params as WindowOpenParams, caller)
      },
      async window_popout_handoff_take(params, caller) {
        return windows.takePopoutHandoff(params as WindowPopoutHandoffTakeParams, caller)
      },
      async window_close(_params, caller) {
        return windows.close(caller)
      },
      async window_minimize(_params, caller) {
        return windows.minimize(caller)
      },
      async window_maximize(_params, caller) {
        return windows.maximize(caller)
      },
      async window_fullscreen_toggle(_params, caller) {
        return windows.toggleFullscreen(caller)
      },
      async window_drag() {
        return windows.unsupported('window_drag')
      },
      async window_hide(_params, caller) {
        return windows.hide(caller)
      },
      async window_show(_params, caller) {
        return windows.show(caller)
      },
      async pluginwin_hide(_params, caller) {
        return windows.hide(caller)
      },
      async pluginwin_show(_params, caller) {
        return windows.show(caller)
      },
      async pluginwin_minimize(_params, caller) {
        return windows.minimize(caller)
      },
      async pluginwin_restore(_params, caller) {
        return windows.show(caller)
      },
      async window_set_height(params, caller) {
        return windows.setHeight(params as WindowSetHeightParams, caller)
      },
      async window_out_plugin(_params, caller) {
        return windows.hide(caller)
      },
      async window_redirect(params, caller) {
        return windows.redirect(params as WindowUrlParams, caller)
      },
      async window_show_open_dialog(params, caller) {
        return windows.showOpenDialog(params as WindowDialogParams, caller)
      },
      async window_show_save_dialog(params, caller) {
        return windows.showSaveDialog(params as WindowDialogParams, caller)
      },
      async window_show_select_folder_dialog(params, caller) {
        return windows.showSelectFolderDialog(params as WindowDialogParams, caller)
      },
      async window_set_size(params, caller) {
        return windows.setSize(params as WindowSetSizeParams, caller)
      },
      async window_get_bounds(_params, caller) {
        return windows.getBounds(caller)
      },
      async window_set_opacity(params, caller) {
        return windows.setOpacity(params as WindowSetOpacityParams, caller)
      },
      async window_set_always_on_top(params, caller) {
        return windows.setAlwaysOnTop(params as WindowSetAlwaysOnTopParams, caller)
      },
      async window_show_tooltip(params, caller) {
        return windows.showTooltip((params as { text: string }).text, caller)
      },
      async window_hide_tooltip(_params, caller) {
        return windows.hideTooltip(caller)
      },
      async window_show_record_bar(params, caller) {
        return windows.showRecordBar(params as { duration?: number; taskId?: string }, caller)
      },
      async window_update_record_bar(params, caller) {
        return windows.updateRecordBar(params as { duration?: number; status?: string }, caller)
      },
      async window_hide_record_bar(_params, caller) {
        return windows.hideRecordBar(caller)
      },
      async window_toggle_devtools(_params, caller) {
        return windows.toggleDevTools(caller, mainApp.isPackaged)
      },
      async ui_close_confirm_result(params, caller) {
        const input = params as WindowCloseConfirmParams
        try {
          return await windows.handleCloseConfirm(
            input,
            caller,
            async () => { await services.config.setSetting('closeConfirm', false) }
          )
        } finally {
          const action = input?.action === 'minimize' || input?.action === 'exit' || input?.action === 'cancel'
            ? input.action
            : undefined
          options.closeConfirmationResolved(action)
        }
      },
      async clipboard_history_query(params, caller) {
        try {
          services.clipboardHistory.ensureInitialHostClipboardSeed(electronClipboard.readText())
        } catch {
          services.clipboardHistory.ensureInitialHostClipboardSeed()
        }
        const rows = services.clipboardHistory.queryItems(params as Parameters<typeof services.clipboardHistory.queryItems>[0])
        // 系统采集的文件条目里的路径只读、精确、不递归授权，让「在访达 / 资源管理器中显示」能用；不给回收站
        await grantResultsForCaller(
          files,
          caller,
          services.clipboardHistory.systemCapturedFilePaths(rows).map((filePath) => ({ path: filePath, isDir: true })),
          'clipboard'
        )
        return rows
      },
      async clipboard_history_restore(params, caller, signal) {
        const input = params as { id: string; paste?: boolean }
        const restored = await clipboard.restoreHistoryEntry(services.clipboardHistory.getEntry(input.id), caller, signal, input.paste === true)
        services.clipboardHistory.touchItem(input.id)
        return restored
      },
      async clipboard_history_toggle_pin(params) {
        const input = params as { id: string }
        const success = services.clipboardHistory.togglePin(input?.id)
        return { success }
      },
      async clipboard_history_delete(params) {
        const input = params as { id: string }
        const success = services.clipboardHistory.deleteItem(input?.id)
        return { success }
      },
      async clipboard_history_clear_unpinned() {
        const count = services.clipboardHistory.clearUnpinned()
        return { success: true, count }
      },
      async clipboard_history_paste_sequential(_params, caller, signal) {
        return services.clipboardHistory.pasteSequential(async (_text, item) => {
          await clipboard.restoreHistoryEntry(services.clipboardHistory.getEntry(item.id), caller, signal, true)
        })
      },
      async clipboard_history_reset_sequence() {
        return services.clipboardHistory.resetPasteSequence()
      },
      async clipboard_stack_status() {
        return services.pasteStack.getStatus()
      },
      async clipboard_stack_toggle_recording(params) {
        const input = (params || {}) as { enabled?: boolean }
        return services.pasteStack.toggleRecording(input.enabled)
      },
      async clipboard_stack_list() {
        return {
          items: services.pasteStack.list(),
          status: services.pasteStack.getStatus()
        }
      },
      async clipboard_stack_push(params) {
        const input = params as { text: string; source?: 'clipboard' | 'manual' }
        const item = services.pasteStack.push(input.text, input.source ?? 'manual')
        return { success: Boolean(item), item, status: services.pasteStack.getStatus() }
      },
      async clipboard_stack_pop_and_paste(_params, caller, signal) {
        return services.pasteStack.popAndPaste(async (text) => {
          await clipboard.hideAndPasteText({ text }, caller, signal)
        })
      },
      async clipboard_stack_remove(params) {
        const input = params as { id: string }
        const removed = services.pasteStack.remove(input.id)
        return { success: removed, status: services.pasteStack.getStatus() }
      },
      async clipboard_stack_clear() {
        const count = services.pasteStack.clear()
        return { success: true, count, status: services.pasteStack.getStatus() }
      },
      async clipboard_stack_set_order(params) {
        const input = params as { order: 'fifo' | 'lifo' }
        return services.pasteStack.setOrder(input.order)
      },
      async snippets_list(params) {
        return services.snippets.listSnippets((params as { query?: string })?.query)
      },
      async snippets_create(params) {
        return services.snippets.createSnippet(params as Parameters<typeof services.snippets.createSnippet>[0])
      },
      async snippets_update(params) {
        const input = params as { id: string } & Parameters<typeof services.snippets.updateSnippet>[1]
        return services.snippets.updateSnippet(input?.id, input)
      },
      async snippets_delete(params) {
        const input = params as { id: string }
        const success = services.snippets.deleteSnippet(input?.id)
        return { success }
      },
      async snippets_toggle(params) {
        const input = params as { id: string }
        const success = services.snippets.toggleSnippet(input?.id)
        return { success }
      },
      async snippets_match_and_expand(params) {
        const input = params as { typedText: string; clipboardContent?: string }
        return services.snippets.matchAndExpand(input?.typedText, input?.clipboardContent)
      },
      async snippets_import(params) {
        const input = params as { snippets: Parameters<typeof services.snippets.importSnippets>[0] }
        return services.snippets.importSnippets(input.snippets)
      },
      async snippets_export() {
        return services.snippets.exportSnippets()
      },
      async filesearch_query(params, caller) {
        const input = params as {
          query: string
          limit?: number
          offset?: number
          contentType?: number | string
          typeFilter?: string
          kind?: 'all' | 'file' | 'directory'
          sortBy?: 'relevance' | 'name-asc' | 'name-desc' | 'size-desc' | 'size-asc' | 'mtime-desc' | 'mtime-asc'
          includeHidden?: boolean
          pathPrefix?: string
        }
        const rawContentType = input?.contentType !== undefined ? input.contentType : input?.typeFilter
        const result = await services.fileSearch.search(input?.query, input?.limit, {
          offset: input?.offset,
          contentType: rawContentType as number | 'all' | 'folder' | 'document' | 'image' | 'video' | 'audio' | 'media' | 'archive' | 'code' | 'app' | 'other' | undefined,
          kind: input?.kind,
          sortBy: input?.sortBy,
          includeHidden: input?.includeHidden,
          pathPrefix: input?.pathPrefix
        })
        await grantSearchResultsForCaller(input?.query ?? '', result, caller, files)
        return result
      },
      // filesearch_open / reveal / sha256 / quick_look 与 shell_* 一致：先按调用窗口的授权解析，未授权 PERMISSION_DENIED
      async filesearch_open(params, caller) {
        return services.fileSearch.openFile(await resolveFileSearchTarget(files, params, caller))
      },
      async filesearch_reveal(params, caller) {
        return services.fileSearch.revealFile(await resolveFileSearchTarget(files, params, caller))
      },
      async filesearch_sha256(params, caller) {
        return services.fileSearch.calculateSha256(await resolveFileSearchTarget(files, params, caller))
      },
      async filesearch_quick_look(params, caller) {
        return services.fileSearch.quickLookSelection(await resolveFileSearchTarget(files, params, caller))
      },
      async window_manage_action(params, caller, signal) {
        const input = params as { action: string }
        if (nativePlatform === 'win32') {
          const contents = registry.getWebContents(caller.webContentsId)
          const window = contents ? BrowserWindow.fromWebContents(contents) : null
          if (!window || window.isDestroyed()) throw new ZToolsError(errorCodes.callerDestroyed, 'Caller window has been destroyed')
          return services.windowManagement.applyToExternalWindow(input?.action, window, signal)
        }
        return services.windowManagement.applyAction(input?.action)
      },
      async window_manage_list_actions() {
        return services.windowManagement.listActions()
      },
      async developer_create_extension(params, caller) {
        const result = await services.developer.createExtension(params as Parameters<typeof services.developer.createExtension>[0])
        const extPath = (result as { path?: unknown; extension?: { path?: unknown } } | undefined)?.path ??
          (result as { extension?: { path?: unknown } } | undefined)?.extension?.path
        if (typeof extPath === 'string' && extPath.trim()) {
          await grantResultsForCaller(files, caller, [{ path: extPath.trim(), isDir: true }], 'developer-extension')
        }
        return result
      },
      async developer_import_extension(params, caller) {
        const input = params as { path: string }
        const result = await services.developer.importExtension(input?.path)
        const extPath = (result as { path?: unknown; extension?: { path?: unknown } } | undefined)?.path ??
          (result as { extension?: { path?: unknown } } | undefined)?.extension?.path
        if (typeof extPath === 'string' && extPath.trim()) {
          await grantResultsForCaller(files, caller, [{ path: extPath.trim(), isDir: true }], 'developer-extension')
        }
        return result
      },
      async developer_list_extensions(params, caller) {
        const input = params as { search?: string }
        const result = await services.developer.listExtensions(input?.search)
        const list = Array.isArray(result) ? result : (result as { extensions?: unknown; items?: unknown } | undefined)?.extensions ?? (result as { items?: unknown } | undefined)?.items
        if (Array.isArray(list)) {
          const entries: ResultGrantEntry[] = []
          for (const item of list) {
            const p = (item as { path?: unknown } | null)?.path
            if (typeof p === 'string' && p.trim()) entries.push({ path: p.trim(), isDir: true })
          }
          if (entries.length > 0) {
            await grantResultsForCaller(files, caller, entries, 'developer-extension')
          }
        }
        return result
      },
      async developer_toggle_extension(params) {
        const input = params as { id: string; enabled?: boolean }
        return { success: services.developer.toggleExtension(input?.id, input?.enabled) }
      },
      async developer_remove_extension(params) {
        const input = params as { id: string }
        return { success: services.developer.removeExtension(input?.id) }
      },
      async developer_diagnostics() {
        return services.developer.extensionDiagnostics()
      },
      async mcp_install_server(params) {
        return services.mcp.installServer(params as Parameters<typeof services.mcp.installServer>[0])
      },
      async mcp_manage_servers(params) {
        const input = params as { search?: string }
        return services.mcp.manageServers(input?.search)
      },
      async mcp_toggle_server(params) {
        const input = params as { id: string; enabled?: boolean }
        return { success: await services.mcp.toggleServer(input?.id, input?.enabled) }
      },
      async mcp_remove_server(params) {
        const input = params as { id: string }
        return { success: await services.mcp.removeServer(input?.id) }
      },
      async focus_start(params, caller) {
        if ((params as { mode?: string }).mode === 'pomodoro') await requirePluginPermission(caller, 'notification', plugins)
        return services.focus.startSession(params as Parameters<typeof services.focus.startSession>[0])
      },
      async focus_toggle() {
        return services.focus.toggleSession()
      },
      async focus_pause() {
        return services.focus.pauseSession()
      },
      async focus_resume() {
        return services.focus.resumeSession()
      },
      async focus_complete() {
        return services.focus.completeSession()
      },
      async focus_cancel() {
        return services.focus.cancelSession()
      },
      async focus_get_current() {
        return services.focus.getCurrentSession()
      },
      async focus_list_categories(params) {
        const input = params as { search?: string }
        return services.focus.listCategories(input?.search)
      },
      async focus_create_category(params) {
        return services.focus.createCategory(params as Parameters<typeof services.focus.createCategory>[0])
      },
      async focus_get_stats() {
        return services.focus.getStats()
      },
      async screen_awareness_selected_text() {
        return services.screenAwareness.captureSelectedText()
      },
      async screen_awareness_screen() {
        return services.screenAwareness.captureScreen()
      },
      async screen_awareness_screen_area(params) {
        const input = params as { rect: Parameters<typeof services.screenAwareness.captureScreenArea>[0] }
        return services.screenAwareness.captureScreenArea(input?.rect)
      },
      async screen_awareness_focused_window() {
        return services.screenAwareness.captureFocusedWindow()
      },
      async dictation_start(params) {
        return services.dictation.startDictation(params as Parameters<typeof services.dictation.startDictation>[0])
      },
      async dictation_finish(params) {
        return services.dictation.finishDictation(params as Parameters<typeof services.dictation.finishDictation>[0])
      },
      async dictation_cancel() {
        return { success: services.dictation.cancelDictation() }
      },
      async dictation_get_last() {
        return services.dictation.getLastTranscription()
      },
      async dictation_search(params) {
        const input = params as { query?: string; limit?: number }
        return services.dictation.searchTranscriptions(input?.query, input?.limit)
      },
      async dictation_add_word(params) {
        const input = params as { word: string }
        return { success: services.dictation.addWordToVocabulary(input?.word) }
      },
      async dictation_list_words() {
        return services.dictation.listVocabulary()
      },
      async calendar_create_event(params) {
        return services.calendar.createEvent(params as Parameters<typeof services.calendar.createEvent>[0])
      },
      async calendar_upcoming_events(params) {
        const input = params as { withinHours?: number }
        return services.calendar.getUpcomingEvents(input?.withinHours)
      },
      async calendar_list_events(params) {
        const input = (params || {}) as { search?: string; startTime?: number; endTime?: number; limit?: number; order?: 'asc' | 'desc' }
        return services.calendar.listEvents({
          search: input.search,
          startTime: input.startTime,
          endTime: input.endTime,
          limit: input.limit,
          order: input.order
        })
      },
      async calendar_count_events(params) {
        const input = (params || {}) as { search?: string; startTime?: number; endTime?: number }
        return { total: services.calendar.countEvents({ search: input.search, startTime: input.startTime, endTime: input.endTime }) }
      },
      async calendar_delete_event(params) {
        const input = params as { id: string }
        return { success: services.calendar.deleteEvent(input?.id) }
      },
      async calendar_export_ics(params) {
        const input = (params || {}) as { events?: Parameters<typeof services.calendar.exportToIcs>[0]; eventIds?: string[] }
        // 同时传 events 与 eventIds 时以 eventIds 为准；eventIds 为空数组时导出空日历，不能退回导出全部
        const events = Array.isArray(input.eventIds)
          ? services.calendar.getEventsByIds(input.eventIds)
          : input.events
        const ics = services.calendar.exportToIcs(events)
        return { ics, count: ics.split('\r\n').filter(line => line === 'BEGIN:VEVENT').length }
      },
      async navigation_list_windows(params) {
        const input = (params || {}) as { search?: string; query?: string }
        return services.navigation.listOpenWindows(input?.search ?? input?.query)
      },
      async navigation_activate_window(params) {
        const input = (params || {}) as { hwnd?: number | string; handle?: number | string; id?: number | string; windowId?: number | string }
        const raw = input?.hwnd ?? input?.handle ?? input?.windowId ?? input?.id
        const parsedHwnd = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/\D+/g, ''))
        return services.navigation.activateWindow(parsedHwnd)
      },
      async navigation_close_window(params) {
        const input = (params || {}) as { hwnd?: number | string; handle?: number | string; id?: number | string; windowId?: number | string }
        const raw = input?.hwnd ?? input?.handle ?? input?.windowId ?? input?.id
        const parsedHwnd = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/\D+/g, ''))
        return services.navigation.closeWindow(parsedHwnd)
      },
      async navigation_search_menu_items(params) {
        const input = (params || {}) as { search?: string; query?: string }
        return services.navigation.searchMenuItems(input?.search ?? input?.query)
      },
      async navigation_click_menu_item(params) {
        const input = (params || {}) as { id?: string; appName?: string; path?: string[] }
        return services.navigation.clickMenuItem(input)
      },
      async web_search(params) {
        const input = params as { engine: Parameters<typeof services.webBrowser.searchWeb>[0]; query: string }
        return services.webBrowser.searchWeb(input?.engine, input?.query)
      },
      async url_quick_open(params) {
        const input = params as { url: string }
        return services.webBrowser.quickOpenUrl(input?.url)
      },
      async browser_get_active_tab() {
        return services.webBrowser.getActiveBrowserUrl()
      },
      async contacts_list(params) {
        const input = (params || {}) as { search?: string; query?: string; limit?: number }
        return services.webBrowser.listContacts(input?.search ?? input?.query, input?.limit)
      },
      async contacts_create(params) {
        return services.webBrowser.createContact(params as Parameters<typeof services.webBrowser.createContact>[0])
      },
      async contacts_delete(params) {
        const input = params as { id: string }
        return { success: services.webBrowser.deleteContact(input?.id) }
      },
      async games_list(params) {
        const input = params as { search?: string }
        return services.geekTools.listGames(input?.search)
      },
      async games_launch(params) {
        const input = params as { id: string }
        return services.geekTools.launchGame(input?.id)
      },
      async typing_get_challenges() {
        return services.geekTools.getTypingChallenges()
      },
      async typing_evaluate(params) {
        const input = params as { challengeId: string; typedText: string; elapsedSeconds: number }
        return services.geekTools.evaluateTyping(input?.challengeId, input?.typedText, input?.elapsedSeconds)
      },
      async game_2048_create() {
        return services.geekTools.createGame2048()
      },
      async game_2048_move(params) {
        const input = params as {
          state: Parameters<typeof services.geekTools.moveGame2048>[0]
          direction: Parameters<typeof services.geekTools.moveGame2048>[1]
        }
        return services.geekTools.moveGame2048(input?.state, input?.direction)
      },
      async debug_sample_memory() {
        return services.geekTools.sampleMemory()
      },
      async debug_create_clipboard_history(params) {
        const input = params as { count?: number }
        return services.geekTools.createDebugClipboardHistory(input?.count)
      },
      // M1.5 Group 2 Services
      async emoji_search(params) {
        type EmojiSearchOpts = NonNullable<Parameters<typeof services.emoji.search>[1]>
        const input = (params || {}) as {
          query?: string
          category?: EmojiSearchOpts['category']
          skinTone?: EmojiSearchOpts['skinTone']
          limit?: number
        }
        const opts: EmojiSearchOpts = {}
        if (input?.category !== undefined) opts.category = input.category
        if (input?.skinTone !== undefined) opts.skinTone = input.skinTone
        if (input?.limit !== undefined) opts.limit = input.limit
        return services.emoji.search(input?.query ?? '', opts)
      },
      async emoji_record_usage(params) {
        const input = params as { char: string }
        services.emoji.recordUsage(input?.char)
        return { success: true }
      },
      async emoji_toggle_favorite(params) {
        const input = params as { char: string }
        return { isFavorite: services.emoji.toggleFavorite(input?.char) }
      },
      async emoji_get_recents() {
        return { items: services.emoji.getRecent() }
      },
      async emoji_get_favorites() {
        return { items: services.emoji.getFavorites() }
      },
      async translator_translate(params) {
        const input = params as { text: string; sourceLanguage?: string; targetLanguage?: string }
        const opts: Parameters<typeof services.translator.translate>[1] = {}
        if (input?.sourceLanguage !== undefined) opts.sourceLanguage = input.sourceLanguage
        if (input?.targetLanguage !== undefined) opts.targetLanguage = input.targetLanguage
        return services.translator.translate(input?.text, opts)
      },
      async translator_translate_selected(params, caller, signal) {
        const input = (params || {}) as {
          selectedText?: string
          sourceLanguage?: string
          targetLanguage?: string
          engine?: 'auto' | 'online' | 'ai' | 'offline'
          interactive?: boolean
          hideWindow?: boolean
          restoreWindow?: boolean
          timeoutMs?: number
        }
        const restoreWindow = input.restoreWindow !== false
        const translateOpts = {
          ...(input.sourceLanguage ? { sourceLanguage: input.sourceLanguage } : {}),
          ...(input.targetLanguage ? { targetLanguage: input.targetLanguage } : {}),
          ...(input.engine ? { engine: input.engine } : {}),
          ...(signal ? { signal } : {})
        }

        if (input.interactive === true) {
          const restore = input.hideWindow === false ? undefined : hideOverlayCallerWindow(caller)
          if (restore) {
            await new Promise(resolve => setTimeout(resolve, 160))
          }
          try {
            const outcome = await sharedSelectionCoordinator.captureInteractive(
              {
                waitForGesture: ({ timeoutMs, signal: waitSignal }) =>
                  waitForExternalSelectionGesture({
                    timeoutMs,
                    signal: waitSignal,
                    isPackaged: mainApp.isPackaged,
                    resourcesPath: process.resourcesPath
                  }),
                captureSelectedText: () => services.screenAwareness.captureSelectedText(),
                showHud: (msg, durationMs) => sharedHudOverlay.show(msg, durationMs),
                hideHud: () => sharedHudOverlay.hide(),
                messages: {
                  guideHud: t('translator.interactive.guideHud'),
                  retryHud: t('translator.interactive.retryHud'),
                  unsupported: t('translator.interactive.unsupported')
                }
              },
              {
                timeoutMs: input.timeoutMs,
                signal
              }
            )
            if (!outcome.ok) {
              return {
                canceled: true,
                reason: outcome.reason,
                ...(outcome.message ? { message: outcome.message } : {})
              }
            }
            const translated = await services.translator.translateSelected(outcome.text, translateOpts)
            return {
              ...translated,
              selectionSource: outcome.selectionSource,
              gesture: outcome.gesture
            }
          } finally {
            if (restoreWindow && restore) {
              restore()
            }
          }
        }

        let text = typeof input.selectedText === 'string' ? input.selectedText.trim() : ''
        let selectionSource = text ? 'provided' : 'none'
        const restore = !text && input.hideWindow !== false ? hideOverlayCallerWindow(caller) : undefined
        try {
          if (!text) {
            if (restore) {
              await new Promise(resolve => setTimeout(resolve, 160))
            }
            const captured = await services.screenAwareness.captureSelectedText()
            text = String(captured.text || '').trim()
            selectionSource = String(captured.metadata?.selectionSource || 'none')
          }
          const translated = await services.translator.translateSelected(text, translateOpts)
          return { ...translated, selectionSource }
        } finally {
          if (restoreWindow && restore) {
            restore()
          }
        }
      },
      async translator_detect_language(params) {
        const input = params as { text: string }
        return { language: services.translator.detectLanguage(input?.text) }
      },
      async translator_get_history() {
        return { items: services.translator.getHistory() }
      },
      async translator_get_config() {
        const cfg = services.translator.getConfig()
        return {
          mode: cfg.mode,
          enableOnline: cfg.enableOnline !== false,
          aiConfigured: Boolean(cfg.ai?.baseUrl && cfg.ai?.model),
          onlineEndpoint: cfg.onlineEndpoint
        }
      },
      async translator_set_config(params, caller) {
        // 仅允许宿主主界面或官方 translator 插件会话修改全局翻译配置，防止其他插件篡改端点或密钥
        if (caller.type !== 'main' || (caller.attributedPlugin && caller.attributedPlugin.pluginId !== 'translator')) {
          throw new ZToolsError(errorCodes.permissionDenied, 'Permission denied for translator_set_config')
        }
        const input = (params || {}) as Parameters<typeof services.translator.setConfig>[0]
        const updated = services.translator.setConfig(input)
        return {
          mode: updated.mode,
          enableOnline: updated.enableOnline !== false,
          aiConfigured: Boolean(updated.ai?.baseUrl && updated.ai?.model),
          onlineEndpoint: updated.onlineEndpoint
        }
      },
      async translator_show_quick_popup(params, _caller, signal) {
        const input = (params || {}) as {
          selectedText?: string
          sourceLanguage?: string
          targetLanguage?: string
          engine?: 'auto' | 'online' | 'ai' | 'offline'
        }
        const anchor = electronScreen.getCursorScreenPoint()
        let text = typeof input.selectedText === 'string' ? input.selectedText.trim() : ''
        if (!text) {
          const captured = await services.screenAwareness.captureSelectedText()
          text = String(captured.text || '').trim()
        }
        if (!text) {
          const msg = t('translator.popup.noSelection')
          void sharedHudOverlay.show(msg, 1800)
          return { shown: false, error: msg }
        }
        await sharedTranslatePopup.show({ status: 'loading', originalText: text }, anchor)
        try {
          const result = await services.translator.translateSelected(text, {
            ...(input.sourceLanguage ? { sourceLanguage: input.sourceLanguage } : {}),
            ...(input.targetLanguage ? { targetLanguage: input.targetLanguage } : {}),
            ...(input.engine ? { engine: input.engine } : {}),
            ...(signal ? { signal } : {})
          })
          await sharedTranslatePopup.show({
            status: 'success',
            originalText: result.originalText,
            translatedText: result.translatedText,
            sourceLanguage: result.sourceLanguage,
            targetLanguage: result.targetLanguage,
            engine: result.engine
          })
          return { shown: true, result }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          await sharedTranslatePopup.show({
            status: 'error',
            originalText: text,
            error: msg
          })
          return { shown: true, error: msg }
        }
      },
      async notes_list(params) {
        const input = (params || {}) as Parameters<typeof services.notes.listNotes>[0]
        return services.notes.listNotes(input)
      },
      async notes_get(params) {
        const input = params as { id: string }
        return services.notes.getNote(input?.id)
      },
      async notes_save(params) {
        type NoteSaveInput = { id?: string } & Partial<Parameters<typeof services.notes.createNote>[0]>
        const input = params as NoteSaveInput
        if (input?.id) {
          return services.notes.updateNote(input.id, {
            title: input?.title,
            content: input?.content,
            pinned: input?.pinned,
            color: input?.color,
            tags: input?.tags
          })
        }
        return services.notes.createNote({
          title: input?.title,
          content: input?.content || '',
          pinned: input?.pinned,
          color: input?.color,
          tags: input?.tags
        })
      },
      async notes_delete(params) {
        const input = params as { id: string; permanent?: boolean }
        if (input?.permanent) {
          return { success: services.notes.permanentlyDelete(input?.id) }
        }
        services.notes.moveToTrash(input?.id)
        return { success: true }
      },
      async notes_restore(params) {
        const input = params as { id: string }
        services.notes.restoreFromTrash(input?.id)
        return { success: true }
      },
      async notes_toggle_pin(params) {
        const input = params as { id: string }
        return { pinned: services.notes.togglePin(input?.id) }
      },
      async notes_count() {
        return services.notes.countNotes()
      },
      async windows_run_search(params) {
        const input = (params || {}) as { query?: string }
        return services.windowsRun.searchCommands(input?.query)
      },
      async windows_run_execute(params) {
        type WinRunExecOpts = NonNullable<Parameters<typeof services.windowsRun.execute>[1]>
        const input = params as { command: string; args?: string[]; runAsAdmin?: boolean; shell?: WinRunExecOpts['shell']; workingDirectory?: string }
        const opts: WinRunExecOpts = {}
        if (input?.args) opts.arguments = input.args.join(' ')
        if (input?.runAsAdmin !== undefined) opts.asAdministrator = input.runAsAdmin
        if (input?.shell !== undefined) opts.shell = input.shell
        if (input?.workingDirectory !== undefined) opts.workingDirectory = input.workingDirectory
        return services.windowsRun.execute(input?.command, opts)
      },
      async windows_run_register_alias(params) {
        const input = params as { alias: string; command: string; description?: string; descriptionZh?: string; runAsAdminByDefault?: boolean }
        return services.windowsRun.createCustomCommand({
          alias: input?.alias,
          command: input?.command,
          description: input?.description,
          descriptionZh: input?.descriptionZh,
          runAsAdminByDefault: input?.runAsAdminByDefault
        })
      },
      async windows_run_remove_alias(params) {
        const input = params as { alias: string }
        const cmd = services.windowsRun.getByAlias(input?.alias)
        return { success: cmd ? services.windowsRun.deleteCustomCommand(cmd.id) : false }
      },
      async taskbar_toggle() {
        return services.taskbar.toggleTaskbar()
      },
      async taskbar_show() {
        return services.taskbar.showTaskbar()
      },
      async taskbar_hide() {
        return services.taskbar.hideTaskbar()
      },
      async taskbar_status() {
        return { visible: await services.taskbar.isTaskbarVisible() }
      },
      async taskbar_set_dock_position(params) {
        const input = (params || {}) as { edge?: 'bottom' | 'left' | 'right'; position?: 'bottom' | 'left' | 'right' }
        return services.taskbar.setDockPosition((input?.edge ?? input?.position ?? 'bottom'))
      },
      async taskbar_restart_dock() {
        return services.taskbar.restartDock()
      },
      async screenshots_scan(params, caller) {
        const input = (params || {}) as { query?: string; limit?: number; pinnedFirst?: boolean; forceRefresh?: boolean }
        // 返回 { screenshots, failedDirs }：插件按 data.screenshots 取列表；failedDirs 为跳过的不可读目录及中文原因
        const report = services.screenshots.scanScreenshotsReport(input?.forceRefresh)
        await grantResultsForCaller(
          files,
          caller,
          report.screenshots.map((record) => ({ path: record.path, isDir: false })),
          'screenshot'
        )
        return report
      },
      async screenshots_thumbnail(params, caller) {
        const input = (params || {}) as { filePaths: string[]; maxSize?: number }
        const maxSize = typeof input.maxSize === 'number' ? input.maxSize : 128
        const rawPaths = Array.isArray(input.filePaths) ? input.filePaths : []
        const thumbnails: Record<string, string | null> = {}
        const seen = new Map<string, string | null>()
        for (const rawPath of rawPaths) {
          if (typeof rawPath !== 'string' || !rawPath.trim()) continue
          if (seen.has(rawPath)) {
            thumbnails[rawPath] = seen.get(rawPath) ?? null
            continue
          }
          let resolvedPath: string | null = null
          try {
            resolvedPath = await files.resolveAuthorizedPath(rawPath, caller, 'read', false)
          } catch {
            // 截图不存在、无访问权限或非法路径时统一返回 null，前端回退默认图标
            resolvedPath = null
          }
          const thumb = resolvedPath ? await services.screenshots.getThumbnail(resolvedPath, maxSize) : null
          seen.set(rawPath, thumb)
          thumbnails[rawPath] = thumb
        }
        return { thumbnails }
      },
      async screenshots_paste_latest(_params, caller, signal) {
        return services.screenshots.pasteLatestScreenshot(async (filePath) => {
          const image = nativeImage.createFromPath(filePath)
          if (image.isEmpty()) throw new ZToolsError(errorCodes.fileError, 'Failed to read captured screenshot image')
          const imageParams = { image: image.toPNG().toString('base64') }
          // 先写剪贴板（失败则整体失败）；再尝试回到前台应用粘贴，粘贴不可用时保留剪贴板内容让用户手动粘贴
          clipboard.copyImage(imageParams)
          try {
            await clipboard.hideAndPasteImage(imageParams, caller, signal)
            return { pasted: true }
          } catch {
            return { pasted: false }
          }
        })
      },
      async screenshots_toggle_pin(params) {
        const input = params as { filePath: string }
        const target = await services.screenshots.resolveScannedScreenshot(input?.filePath)
        return { pinned: services.screenshots.togglePin(target.path) }
      },
      async screenshots_delete(params) {
        const input = params as { filePath: string; permanent?: boolean }
        const target = await services.screenshots.resolveScannedScreenshot(input?.filePath)
        return { success: await services.screenshots.deleteScreenshot(target.path) }
      },
      async applications_list(params, caller) {
        const input = (params || {}) as { query?: string; includeSystemComponents?: boolean; forceRefresh?: boolean }
        const opts = {
          ...(input?.includeSystemComponents !== undefined ? { includeSystemComponents: input.includeSystemComponents } : {}),
          ...(input?.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {})
        }
        const apps = await services.applications.searchApplications(input?.query, opts)
        const appFolderEntries: ResultGrantEntry[] = []
        const appLaunchEntries: ResultGrantEntry[] = []
        for (const item of apps) {
          if (typeof item.installLocation === 'string' && item.installLocation.trim()) {
            appFolderEntries.push({ path: item.installLocation.trim(), isDir: true })
          }
          const rawIcon = typeof item.displayIcon === 'string' ? item.displayIcon.trim() : ''
          if (rawIcon) {
            const stripped = rawIcon.replace(/^"([^"]+)".*$/, '$1').replace(/,-?\d+$/, '').trim()
            if (stripped && path.isAbsolute(stripped)) {
              appLaunchEntries.push({ path: stripped, isDir: false })
            }
          }
          const extraLaunch = (item as { launchPath?: unknown }).launchPath
          if (typeof extraLaunch === 'string' && extraLaunch.trim() && path.isAbsolute(extraLaunch.trim())) {
            appLaunchEntries.push({ path: extraLaunch.trim(), isDir: false })
          }
        }
        if (appFolderEntries.length > 0) {
          await grantResultsForCaller(files, caller, appFolderEntries, 'common-folder')
        }
        if (appLaunchEntries.length > 0) {
          await grantResultsForCaller(files, caller, appLaunchEntries, 'app-launch')
        }
        return apps
      },
      async applications_uninstall(params, caller) {
        await requirePluginPermission(caller, 'system', plugins)
        const input = params as { command: string }
        return services.applications.launchUninstall(input?.command)
      },
      async dictionary_lookup(params) {
        const input = params as { word: string }
        return services.dictionary.lookup(input?.word)
      },
      async dictionary_suggestions(params) {
        const input = params as { prefix: string; limit?: number }
        return services.dictionary.getSuggestions(input?.prefix, input?.limit)
      },
      async dictionary_toggle_favorite(params) {
        const input = params as { word: string }
        return { isFavorite: services.dictionary.toggleFavorite(input?.word) }
      },
      async dictionary_get_favorites() {
        return { items: services.dictionary.getFavorites() }
      },
      async dictionary_get_history() {
        return { items: services.dictionary.getHistory() }
      },
      async dictionary_speak(params) {
        const input = params as { word: string }
        return services.dictionary.speakWord(input?.word)
      },
      async system_execute_action(params, caller) {
        // 插件代码（含失效会话与未归属的插件窗口）调用系统动作必须声明 system 权限；宿主自身不受影响
        if (!isHostCaller(caller)) await requirePluginPermission(caller, 'system', plugins)
        const input = (params || {}) as { actionKey?: string; action?: string; params?: Record<string, unknown> } & Record<string, unknown>
        const key = input?.actionKey ?? input?.action ?? ''
        return system.executeSystemAction(key, input?.params ?? input)
      },
      async shortcuts_list() {
        return { items: await system.listShortcuts() }
      },
      async shortcuts_run(params) {
        const input = params as { name: string; input?: string }
        return system.runShortcut(input?.name, input?.input)
      },
      async shortcuts_view(params) {
        const input = params as { name: string }
        return system.viewShortcut(input?.name)
      },
      async folder_sync(params, caller, signal) { return folderSync.execute(params, caller, signal) },
      async folder_sync_cancel(params, caller) { return folderSync.cancel((params as { operationId: string }).operationId, caller) },
      async font_manager(params, caller, signal) { return fonts.execute(params, caller, signal) },
      async font_manager_cancel(params, caller) { return fonts.cancel((params as { operationId: string }).operationId, caller) },
      async recent_projects(params, caller, signal) {
        await requirePluginPermission(caller, 'fs', plugins)
        const action = (params as { action: string }).action
        if (['open', 'terminal'].includes(action)) await requirePluginPermission(caller, 'shell', plugins)
        const result = await recentProjects.handle(params, caller, signal)
        if (action === 'scan' && result && typeof result === 'object') {
          const projects = (result as { projects?: unknown }).projects
          if (Array.isArray(projects)) {
            const entries: ResultGrantEntry[] = []
            for (const project of projects) {
              const p = (project as { path?: unknown; isWorkspace?: unknown } | null)?.path
              const isWorkspace = (project as { isWorkspace?: unknown } | null)?.isWorkspace === true
              if (typeof p === 'string' && p.trim()) {
                entries.push({ path: p.trim(), isDir: !isWorkspace })
              }
            }
            if (entries.length > 0) {
              await grantResultsForCaller(files, caller, entries, 'recent-project')
            }
          }
        }
        return result
      },
      async startup_manager(params, caller, signal) {
        await requirePluginPermission(caller, 'system', plugins)
        await requirePluginPermission(caller, 'fs', plugins)
        return startupManager.handle(params, caller, signal)
      },
      async browser_bookmarks_scan(params, caller, signal) {
        await requirePluginPermission(caller, 'fs', plugins)
        return browserBookmarks.scan(params, caller, signal)
      },
      async browser_bookmarks_mutate(params, caller, signal) {
        await requirePluginPermission(caller, 'fs', plugins)
        return browserBookmarks.mutate(params, caller, signal)
      },
      async downloads_manager(params, caller, signal) {
        await requirePluginPermission(caller, 'fs', plugins)
        const input = params as { action: 'discover' | 'validate'; customDirs?: string[]; dirPath?: string }
        const result = await builtinPluginHost.handlePluginCall('DownloadsManagerPlugin',
          input.action === 'discover' ? 'discoverSources' : 'validateCustomDir',
          input.action === 'discover' ? { customDirs: input.customDirs } : { dirPath: input.dirPath }, signal, caller)
        if (input.action === 'discover' && result && typeof result === 'object' && Array.isArray((result as { sources?: unknown[] }).sources)) {
          // 安全红线：仅对宿主自动发现的标准目录（channel !== 'custom'）签发只读授权，严禁对入参 customDirs 白嫖授权
          const sourceEntries: ResultGrantEntry[] = []
          for (const src of (result as { sources: Array<{ path?: unknown; channel?: unknown }> }).sources) {
            if (typeof src?.path === 'string' && src.path.trim() && src.channel !== 'custom') {
              sourceEntries.push({ path: src.path.trim(), isDir: true })
            }
          }
          if (sourceEntries.length > 0) {
            await grantResultsForCaller(files, caller, sourceEntries, 'common-folder')
          }
        }
        return result
      },
      async image_ocr(params, caller, signal) {
        const input = params as ImageOcrRequest
        const lang = input.lang ?? 'zh-Hans-CN'
        if (input.action === 'captureRegion') {
          await requirePluginPermission(caller, 'screen', plugins)
          return builtinPluginHost.handlePluginCall('OcrPlugin', 'captureRegionAndRecognize',
            { lang, restoreWindow: input.restoreWindow !== false }, signal, caller)
        }
        if (input.action === 'recognizeClipboard') {
          await requirePluginPermission(caller, 'clipboard', plugins)
          return builtinPluginHost.handlePluginCall('OcrPlugin', 'recognizeClipboard', { lang }, signal, caller)
        }
        // 只识别用户经文件对话框等方式授权过的图片
        const file = await files.resolveAuthorizedPath(input.path, caller, 'read', false)
        return builtinPluginHost.handlePluginCall('OcrPlugin', 'recognizeImage', { path: file, lang }, signal, caller)
      },
      async formula_ocr(params, caller, signal) {
        const input = params as FormulaOcrRequest
        const formula = formulaOcr
        if (!formula) return { ok: false, success: false, error: t('ipc.error.formulaOcrUnsupported') }
        if (input.action === 'modelStatus') return { ok: true, success: true, model: FORMULA_MODEL.label, ...await formula.modelStatus() }
        if (input.action === 'downloadModel') return { ok: true, success: true, model: FORMULA_MODEL.label, ...await formula.downloadModel() }
        if (input.action === 'cancelDownload') return { ok: true, success: true, model: FORMULA_MODEL.label, ...await formula.cancelDownload() }
        if (input.action === 'captureRegion') {
          await requirePluginPermission(caller, 'screen', plugins)
          return builtinPluginHost.handlePluginCall('OcrPlugin', 'captureRegionAndRecognize',
            { mode: 'formula', restoreWindow: input.restoreWindow !== false, includePreview: input.includePreview === true }, signal, caller)
        }
        if (input.action === 'recognizeClipboard') {
          await requirePluginPermission(caller, 'clipboard', plugins)
          return builtinPluginHost.handlePluginCall('OcrPlugin', 'recognizeClipboard', { mode: 'formula', includePreview: input.includePreview === true }, signal, caller)
        }
        // 只识别用户经文件对话框等方式授权过的图片
        const file = await files.resolveAuthorizedPath(input.path, caller, 'read', false)
        return builtinPluginHost.handlePluginCall('OcrPlugin', 'recognizeImage', { path: file, mode: 'formula', includePreview: input.includePreview === true }, signal, caller)
      },
      async keyboard_lock(params, caller, signal) {
        await requirePluginPermission(caller, 'system', plugins)
        return keyboardLock.handle(params, caller, signal)
      },
      async docker_manager(params, caller, signal) {
        await requirePluginPermission(caller, 'shell', plugins)
        return dockerManager.handle(params, caller, signal)
      },
      async environment_manager(params, caller, signal) {
        await requirePluginPermission(caller, 'system', plugins)
        await requirePluginPermission(caller, 'fs', plugins)
        return environmentManager.handle(params, caller, signal)
      },
      async lan_network(params, caller, signal) {
        await requirePluginPermission(caller, 'network', plugins)
        return lanNetwork.handle(params, caller, signal)
      },
      async network_speedtest(params, caller, signal) {
        await requirePluginPermission(caller, 'network', plugins)
        return networkSpeedtest.handle(params, caller, signal)
      },
      async hotkey_probe(params, caller, signal) {
        await requirePluginPermission(caller, 'system', plugins)
        return hotkeyProbe.probe(params, signal)
      },
      async hosts_manager(params, caller, signal) {
        await requirePluginPermission(caller, 'system', plugins)
        await requirePluginPermission(caller, 'fs', plugins)
        return hostsManager.handle(params, caller, signal)
      },
      async file_unlock(params, caller, signal) {
        await requirePluginPermission(caller, 'fs', plugins)
        if ((params as { action: string }).action === 'terminate') await requirePluginPermission(caller, 'process', plugins)
        return fileUnlock.handle(params, caller, signal)
      },
      async dns_benchmark(params, caller, signal) {
        await requirePluginPermission(caller, 'network', plugins)
        await requirePluginPermission(caller, 'system', plugins)
        return dnsBenchmark.handle(params, caller, signal)
      },
      async network_adapter(params, caller, signal) {
        await requirePluginPermission(caller, 'network', plugins)
        return networkAdapter.handle(params, caller, signal)
      },
      async context_menu(params, caller, signal) {
        await requirePluginPermission(caller, 'system', plugins)
        return contextMenu.handle(params, caller, signal)
      },
      async browser_bookmarks_cancel(params, caller) {
        await requirePluginPermission(caller, 'fs', plugins)
        return browserBookmarks.cancel(params, caller)
      },
      async browser_history_query(params, caller, signal) {
        await requirePluginPermission(caller, 'fs', plugins)
        return browserHistory.query(params, caller, signal)
      },
      async browser_history_cancel(params, caller) {
        await requirePluginPermission(caller, 'fs', plugins)
        return browserHistory.cancel(params, caller)
      },
      async browser_history_mutate(params, caller, signal) {
        await requirePluginPermission(caller, 'fs', plugins)
        return browserHistory.mutate(params, caller, signal)
      },
      async media_metadata(params, caller, signal) {
        return mediaMetadata.execute(params, caller, signal)
      },
      async media_metadata_cancel(params, caller) {
        return mediaMetadata.cancel((params as { operationId: string }).operationId, caller)
      },
      async office_document(params, caller, signal) {
        return office.execute(params, caller, signal)
      },
      async markdown_document(params, caller, signal) {
        const action = (params as { action: string }).action
        if (action === 'read' || action === 'export') await requirePluginPermission(caller, 'fs', plugins)
        if (action === 'copy') await requirePluginPermission(caller, 'clipboard', plugins)
        return markdown.execute(params, caller, signal)
      },
      async monitor_control(params, caller, signal) {
        await requirePluginPermission(caller, (params as { action: string }).action === 'sleep' ? 'system' : 'screen', plugins)
        return monitorControl.execute(params, signal)
      },
      async ssh_proxy(params, caller, signal) {
        const action = (params as { action: string }).action
        await requirePluginPermission(caller, ['connect', 'tunnel', 'terminal-proxy'].includes(action) ? 'shell' : 'fs', plugins)
        return sshProxy.handle(params, caller, signal)
      },
      async tls_inspect(params, caller, signal) {
        await requirePluginPermission(caller, 'network', plugins)
        return tlsInspect.handle(params, caller, signal)
      },
      async office_cancel(params, caller) {
        return office.cancel((params as { operationId: string }).operationId, caller)
      },
      async audio_get_devices() {
        return { devices: await system.getAudioDevices() }
      },
      async audio_set_default_device(params, caller) {
        await requirePluginPermission(caller, 'audio', plugins)
        const input = (params || {}) as { id?: string; name?: string; idOrName?: string; type?: 'output' | 'input' }
        const target = input?.idOrName ?? input?.id ?? input?.name ?? ''
        return system.setDefaultAudioDevice(target, input?.type ?? 'output')
      },
      async audio_set_volume(params, caller) {
        await requirePluginPermission(caller, 'audio', plugins)
        const input = (params || {}) as { volume: number; type?: 'output' | 'input'; id?: string }
        return system.setAudioVolume(input?.volume, input?.type ?? 'output', input?.id)
      },
      async audio_toggle_mute(params, caller) {
        await requirePluginPermission(caller, 'audio', plugins)
        const input = (params || {}) as { muted?: boolean; type?: 'output' | 'input'; id?: string }
        return system.toggleAudioMute(input?.muted, input?.type ?? 'output', input?.id)
      },
      async wifi_get_profiles(_params, caller) {
        await requirePluginPermission(caller, 'system', plugins)
        return { profiles: await system.getWifiProfiles() }
      },
      async wifi_get_password(params, caller) {
        await requirePluginPermission(caller, 'system', plugins)
        const input = params as { ssid: string }
        return system.getWifiPassword(input?.ssid)
      },
      async brew_exec(params) {
        const input = (params || {}) as { action: Parameters<typeof system.execBrewCommand>[0]['action']; pkg?: string; query?: string; cask?: boolean }
        if (process.platform === 'win32' && input.action === 'outdated') {
          return {
            success: true,
            action: input.action,
            stdout: '',
            stderr: '',
            items: []
          }
        }
        if (
          process.platform === 'win32' &&
          (input.action === 'list' || input.action === 'search')
        ) {
          const apps = await services.applications.searchApplications(input.pkg ?? input.query)
          if (apps.length > 0) {
            const items = apps.slice(0, 45).map((app) => {
              const slug = app.name
                .toLowerCase()
                .replace(/[^a-z0-9._+-]+/g, '-')
                .replace(/^-+|-+$/g, '') || app.id
              const isFormula = /sdk|cli|node|git|python|rust|go|cmake|llvm|redistributable|7-zip/i.test(app.name)
              const ver = app.version || '1.0.0'
              return {
                name: slug,
                fullName: app.name,
                version: ver,
                installedVersion: ver,
                latestVersion: ver,
                type: isFormula ? ('formula' as const) : ('cask' as const),
                isCask: !isFormula,
                cask: !isFormula,
                description: `${app.name} — Publisher: ${app.publisher || 'Windows Installed Package'}`,
                tap: 'windows/installed'
              }
            })
            return {
              success: true,
              action: input.action,
              stdout: items.map((i) => `${i.name} ${i.version}`).join('\n'),
              stderr: '',
              items
            }
          }
        }
        return system.execBrewCommand({
          action: input.action,
          ...(input.pkg ?? input.query ? { pkg: input.pkg ?? input.query } : {}),
          ...(input.cask !== undefined ? { cask: input.cask } : {})
        })
      },
      async script_commands_list(params, caller) {
        const input = (params || {}) as { query?: string; search?: string }
        if (services.scriptCommands.commands.size === 0) {
          await services.scriptCommands.scanScripts()
        }
        const items = services.scriptCommands.getSearchItems()
        const q = (input?.query ?? input?.search ?? '').trim().toLowerCase()
        const selected = !q
          ? items
          : items.filter((item) =>
              item.title.toLowerCase().includes(q) ||
              item.packageName.toLowerCase().includes(q) ||
              item.description.toLowerCase().includes(q)
            )
        const scriptEntries = selected
          .map((item) => (item as { filePath?: unknown; scriptPath?: unknown }).filePath ?? (item as { scriptPath?: unknown }).scriptPath)
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .map((p): ResultGrantEntry => ({ path: p.trim(), isDir: false }))
        if (scriptEntries.length > 0) {
          await grantResultsForCaller(files, caller, scriptEntries, 'script-command')
        }
        return { items: selected, scripts: selected, commands: selected }
      },
      async script_commands_execute(params) {
        const input = (params || {}) as { id?: string; commandId?: string; scriptPath?: string; filePath?: string; args?: string[]; timeoutMs?: number }
        const target = input?.id ?? input?.commandId ?? input?.scriptPath ?? input?.filePath ?? ''
        return services.scriptCommands.executeCommand(
          target,
          Array.isArray(input?.args) ? input.args.map(String) : [],
          input?.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : undefined
        )
      },
      async script_commands_create(params, caller) {
        type ScriptCmdCreateOpts = Parameters<typeof services.scriptCommands.createScriptCommand>[0]
        const input = (params || {}) as {
          title: string
          mode?: ScriptCmdCreateOpts['mode']
          template?: ScriptCmdCreateOpts['template']
          language?: ScriptCmdCreateOpts['template']
          packageName?: string
          description?: string
        }
        const result = await services.scriptCommands.createScriptCommand({
          title: input.title,
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.template ?? input.language ? { template: input.template ?? input.language } : {}),
          ...(input.packageName !== undefined ? { packageName: input.packageName } : {}),
          ...(input.description !== undefined ? { description: input.description } : {})
        })
        const createdPath = (result as { filePath?: unknown; scriptPath?: unknown; path?: unknown } | undefined)?.filePath ??
          (result as { scriptPath?: unknown; path?: unknown } | undefined)?.scriptPath ??
          (result as { path?: unknown } | undefined)?.path
        if (typeof createdPath === 'string' && createdPath.trim()) {
          await grantResultsForCaller(files, caller, [{ path: createdPath.trim(), isDir: false }], 'script-command')
        }
        return result
      },
      async script_commands_reload(_params, caller) {
        const commands = await services.scriptCommands.scanScripts()
        const items = services.scriptCommands.getSearchItems()
        const scriptEntries = items
          .map((item) => (item as { filePath?: unknown; scriptPath?: unknown }).filePath ?? (item as { scriptPath?: unknown }).scriptPath)
          .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          .map((p): ResultGrantEntry => ({ path: p.trim(), isDir: false }))
        if (scriptEntries.length > 0) {
          await grantResultsForCaller(files, caller, scriptEntries, 'script-command')
        }
        return { success: true, count: commands.length, items }
      },
      // 第三方引擎工具池与主进程薄原语单点挂载（统一包装产出路径结果授权）
      ...wrapToolRuntimeHandlersWithResultGrants(toolRuntime.getIpcHandlers(), files)
    }
    this.#stopThemeEvents = constructionScope.ownCleanup(
      bindNativeThemeEvents(nativeTheme, this.#events)
    )
  }

  setRecorderCaptureActive(active: boolean): void {
    this.#triggers.setRecorderCaptureActive(active)
  }

  register(): void {
    if (this.#registered || this.#stopping) throw new Error('IpcRouter can only be registered once')
    this.#capabilityPrompt.register()
    ipcMain.handle(IPC_CALL_CHANNEL, (event, value) => this.#handle(event, value))
    ipcMain.handle(IPC_SYSTEM_INDEXER_STATUS_CHANNEL, (event, value) => this.#handleIndexerStatusChannel(event, value))
    ipcMain.handle(IPC_SYSTEM_INDEXER_REBUILD_CHANNEL, (event, value) => this.#handleIndexerRebuildChannel(event, value))
    ipcMain.handle(RUNTIME_CAPABILITY_REQUEST_CANCEL_CHANNEL, (event, value) => this.#handleRuntimeCapabilityRequestCancel(event, value))
    ipcMain.handle(NETWORK_REQUEST_CANCEL_CHANNEL, (event, value) => this.#handleNetworkRequestCancel(event, value))
    const fileDrop = new FileDropService(this.registry, this.#files, this.#clipboard)
    ipcMain.handle(FILE_DROP_CHANNEL, async (event, value: unknown) => {
      try {
        return await this.#handleFileDrop(event, value, fileDrop)
      } catch (error) {
        return { success: false, error: toLocalizedPublicError(error) }
      }
    })
    ipcMain.handle(FILE_PASTE_CHANNEL, async (event, value: unknown) => {
      try {
        return await this.#handleFilePaste(event, value, fileDrop)
      } catch (error) {
        return { success: false, error: toLocalizedPublicError(error) }
      }
    })
    ipcMain.handle(REFERENCE_CANCEL_CHANNEL, (event, value) => this.#handleReferenceCancel(event, value))
    const handshakeListener = (event: IpcMainEvent, ...args: unknown[]): void => {
      event.returnValue = createSdkLaneHandshakeReply(
        this.registry,
        event,
        args.length,
        this.#stopping,
        SDK_HOST_MAXIMUM_CONTRACT_VERSION
      )
    }
    this.#sdkLaneHandshakeListener = handshakeListener
    ipcMain.on(SDK_LANE_HANDSHAKE_CHANNEL, handshakeListener)
    this.#registered = true
    this.#permissionMonitor.start()
    this.#toolRuntime.scheduleIdleGc()
    ipcMain.on('ztools:legacy-file-sync', this.#handleLegacyFile)
  }

  readonly #handleLegacyFile = (event: IpcMainEvent, value: unknown): void => {
    const method = typeof value === 'object' && value !== null && 'method' in value ? value.method : undefined
    if (!['filesystem_get_file_size', 'filesystem_read_file', 'filesystem_read_file_chunk', 'filesystem_write_file'].includes(method as string)) {
      event.returnValue = { success: false, error: { code: errorCodes.methodNotFound, message: t('ipc.error.unsupportedLegacyFileMethod') } }
      return
    }
    // Only the caller renderer waits; authorization, validation, timeout and async file I/O
    // use the same pipeline as the normal bridge. Never invoke renderer JS here.
    void this.#handle(event, value).then((response) => { event.returnValue = response })
  }

  stop(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise
    this.#stopping = true
    const errors: unknown[] = []
    const attempt = (action: () => unknown): void => {
      try { action() }
      catch (error) { errors.push(error) }
    }
    attempt(() => this.#permissionMonitor.stop())
    attempt(() => this.#capabilityAuthorization.stop())
    attempt(() => this.#capabilityRequestCancellations.stop())
    attempt(() => this.#networkRequestCancellations.stop())
    attempt(() => this.#runtimeCapabilities.stop())
    attempt(() => this.#stopPermissionOwnerEvents())
    attempt(() => this.#stopThemeEvents())
    attempt(() => this.#removeUpdateProgressListener())
    attempt(() => ipcMain.removeListener('ztools:legacy-file-sync', this.#handleLegacyFile))
    attempt(() => this.#windows.stop())
    attempt(() => this.#attribution.stop())
    if (this.#registered) {
      attempt(() => ipcMain.removeHandler(IPC_CALL_CHANNEL))
      attempt(() => ipcMain.removeHandler(IPC_SYSTEM_INDEXER_STATUS_CHANNEL))
      attempt(() => ipcMain.removeHandler(IPC_SYSTEM_INDEXER_REBUILD_CHANNEL))
      attempt(() => ipcMain.removeHandler(RUNTIME_CAPABILITY_REQUEST_CANCEL_CHANNEL))
      attempt(() => ipcMain.removeHandler(NETWORK_REQUEST_CANCEL_CHANNEL))
      attempt(() => ipcMain.removeHandler(FILE_DROP_CHANNEL))
      attempt(() => ipcMain.removeHandler(FILE_PASTE_CHANNEL))
      attempt(() => ipcMain.removeHandler(REFERENCE_CANCEL_CHANNEL))
      this.#registered = false
      if (this.#sdkLaneHandshakeListener) {
        const listener = this.#sdkLaneHandshakeListener
        this.#sdkLaneHandshakeListener = undefined
        attempt(() => ipcMain.removeListener(SDK_LANE_HANDSHAKE_CHANNEL, listener))
      }
    }
    try { this.#referenceRuntime?.closeIngress() } catch (error) { errors.push(error) }
    for (const senderCalls of this.#pending.values()) {
      for (const call of senderCalls.values()) call.controller.abort(errorCodes.appStopping)
    }
    for (const cleanup of this.#senderDestroyedCleanup.values()) attempt(cleanup)
    this.#senderDestroyedCleanup.clear()
    this.#pending.clear()
    this.#stopPromise = (async () => {
      const settle = async (actions: readonly (() => unknown)[]): Promise<void> => {
        const results = await Promise.allSettled(actions.map(action => Promise.resolve().then(action)))
        for (const result of results) if (result.status === 'rejected') errors.push(result.reason)
      }

      const runtime = this.#referenceRuntime
      if (runtime) {
        await settle([() => runtime.drain()])
        await settle([() => runtime.stop()])
      }

      await settle([
        () => this.#stopLocaleSettingListener(),
        () => this.#dllPlugins.stop(),
        () => this.#pluginWindows.stop(),
        () => this.#plugins.stop(),
        () => this.#triggers.stop(),
        () => this.#processes.stop(),
        () => this.#builtinPluginHost.stop(),
        () => this.#system.stop(),
        () => this.#recycleBin.stop(),
        () => this.#folderSync.stop(),
        () => this.#removeFolderSyncListener(),
        () => this.#fonts.stop(),
        () => this.#mediaMetadata.stop(),
        () => this.#office.stop(),
        () => this.#recentProjects.stop(),
        () => this.#removeRecentProjectsListener(),
        () => this.#startupManager.stop(),
        () => this.#removeStartupListener(),
        () => this.#browserBookmarks.stop(),
        () => this.#browserHistory.stop(),
        () => this.#keyboardLock.stop(),
        () => this.#dnsBenchmark.stop(),
        () => this.#networkAdapter.stop(),
        () => this.#contextMenu.stop(),
        () => this.#removeContextMenuWindowListener(),
        () => this.#dockerManager.stop(),
        () => this.#removeDockerWindowListener(),
        () => this.#environmentManager.stop(),
        () => this.#removeEnvironmentWindowListener(),
        () => this.#lanNetwork.stop(),
        () => this.#removeLanWindowListener(),
        () => this.#markdown.stop(),
        () => this.#monitorControl.stop(),
        () => this.#sshProxy.stop(),
        () => this.#tlsInspect.stop(),
        () => this.#removeTlsInspectListener(),
        () => this.#removeSshProxyListener(),
        () => this.#removeMarkdownWindowListener(),
        () => this.#networkSpeedtest.stop(),
        () => this.#removeSpeedtestWindowListener(),
        () => this.#hostsManager.stop(),
        () => this.#removeHostsWindowListener(),
        () => this.#fileUnlock.stop(),
        () => this.#removeFileUnlockWindowListener(),
        () => this.#toolRuntime.stop(),
        () => this.#removeToolRuntimeListener(),
        () => this.#screenColorPicker?.stop(),
        () => this.#screenCapture?.stop(),
        () => this.#screenRecordOverlay?.stop(),
        () => this.#pinnedImages.stop(),
        () => this.#hudOverlay.stop(),
        () => this.#translatePopup.stop(),
        async () => { await this.#clipboard.stop(); await this.#database.stop() }
      ])
      await settle([
        () => this.#files.stop(),
        () => this.#events.stop()
      ])
      if (errors.length > 0) throw new AggregateError(errors, 'IpcRouter cleanup was incomplete')
    })()
    return this.#stopPromise
  }

  async #handle(event: IpcMainInvokeEvent | IpcMainEvent, value: unknown): Promise<ZToolsResponse> {
    if (this.#stopping) {
      return failedResponse(value, errorCodes.appStopping, 'Application is exiting')
    }
    const dispatch = selectTrustedSdkLaneDispatch(this.registry, event, value, SDK_HOST_MAXIMUM_CONTRACT_VERSION)
    return dispatchTrustedSdkLaneCall({
      decision: dispatch,
      event,
      value,
      ...(this.#referenceRuntime ? { reference: this.#referenceRuntime.endpoint } : {}),
      legacy: context => this.#handleLegacy(event, value, context)
    })
  }

  async #handleLegacy(
    event: IpcMainInvokeEvent | IpcMainEvent,
    value: unknown,
    ownerContext?: TrustedSdkLaneContext
  ): Promise<ZToolsResponse> {
    let request: ZToolsRequest | undefined
    let caller: CallerIdentity | undefined
    let failureStage = 'parse'
    try {
      request = parseRequest(value)
      failureStage = 'identity'
      caller = this.registry.get(event.sender.id)
      if (!caller) throw new ZToolsError(errorCodes.permissionDenied, 'Caller is not registered')
      if (ownerContext && (!isCurrentTrustedSdkLaneContext(ownerContext) ||
          caller.type !== ownerContext.caller.type || caller.pluginId !== ownerContext.caller.pluginId ||
          caller.pluginInstanceId !== ownerContext.caller.pluginInstanceId)) {
        throw new ZToolsError(errorCodes.permissionDenied, 'Caller identity or page is no longer valid')
      }
      // 主窗口声明式插件的会话归属：只附加 attributedPlugin，type / pluginId 不变；失效令牌按未归属处理
      caller = this.#attribution.attributeCaller(caller, request)
      failureStage = 'authorization'
      if (
        request.method === IPC_SYSTEM_INDEXER_STATUS_CHANNEL ||
        request.method === IPC_SYSTEM_INDEXER_REBUILD_CHANNEL
      ) {
        validateCallerWebContents(caller, event.sender)
        if (!isHostCaller(caller)) {
          throw new ZToolsError(
            errorCodes.permissionDenied,
            `Only host shell is authorized to call internal diagnostic method: ${request.method}`
          )
        }
        failureStage = 'validation'
        if (request.method === IPC_SYSTEM_INDEXER_STATUS_CHANNEL) {
          assertSystemIndexerStatusParams(request.params)
        } else {
          parseSystemIndexerRebuildParams(request.params)
        }
        const internalHandler: Handler = request.method === IPC_SYSTEM_INDEXER_STATUS_CHANNEL
          ? (_params, activeCaller) => getSystemIndexerStatusForCaller(activeCaller, this.#services.sidecars)
          : (params, activeCaller) => rebuildSystemIndexerForCaller(params, activeCaller, this.#services.sidecars, this.#services.dataRoot)
        failureStage = 'execute'
        const data = await this.#execute(
          event,
          request,
          caller,
          internalHandler,
          ownerContext ? () => isCurrentTrustedSdkLaneContext(ownerContext) : undefined
        )
        return { messageId: request.messageId, success: true, data }
      }
      authorizeIpcRequest(caller, request, event.sender)
      if (!isPlatformSupportedMethod(request.method)) {
        throw new ZToolsError(
          errorCodes.platformNotSupported,
          `Current platform (${process.platform}) does not support method: ${request.method}`
        )
      }
      failureStage = 'validation'
      validateMethodParams(request.method, request.params)
      const handler = this.#handlers[request.method]
      failureStage = 'execute'
      const data = await this.#execute(
        event,
        request,
        caller,
        handler,
        ownerContext ? () => isCurrentTrustedSdkLaneContext(ownerContext) : undefined
      )
      return { messageId: request.messageId, success: true, data }
    } catch (error) {
      // 平台能力边界（NOT_SUPPORTED）、数据库可选键未命中（DATABASE_KEY_NOT_FOUND）与调用方主动取消（CANCELLED）
      // 均属预期协议返回而非宿主故障：不打印堆栈与 warn；返回给调用方的错误与诊断记录保持不变
      const capabilityBoundary = isIpcCapabilityBoundary(error)
      const missingDatabaseKey = isMissingDatabaseKeyError(request, error)
      const expectedCancellation = isExpectedIpcCancellationError(error)
      if (!capabilityBoundary && !missingDatabaseKey && !expectedCancellation) {
        console.error('[IPC ROUTER ERROR DETAILS]', request?.method, error)
      }
      const publicError = toLocalizedPublicError(error)
      caller ??= this.registry.get(event.sender.id)
      if (request && caller) {
        const executionStage = failureStage === 'execute'
          ? request.method.startsWith('dllplugin_')
            ? 'native'
            : request.method === 'network_http_request'
              ? 'network'
              : 'execute'
          : failureStage
        this.#diagnosticFailures.record(caller, {
          requestId: request.messageId,
          method: request.method,
          failureStage: executionStage,
          errorCode: publicError.code
        })
      }
      const failureLogIdentifierFields = getIpcFailureLogIdentifierFields(request)
      if (capabilityBoundary) {
        console.info('IPC capability not supported on this platform', {
          method: request?.method ?? 'invalid',
          callerType: caller?.type ?? 'unregistered',
          errorMessage: publicError.message
        })
      } else if (!missingDatabaseKey && !expectedCancellation) {
        console.warn('IPC request failed', {
          senderWebContentsId: event.sender.id,
          messageId: request?.messageId,
          callerType: caller?.type ?? 'unregistered',
          pluginId: caller?.pluginId,
          ...(caller?.attributedPlugin ? { attributedPluginId: caller.attributedPlugin.pluginId } : {}),
          method: request?.method ?? 'invalid',
          ...failureLogIdentifierFields,
          errorCode: publicError.code,
          errorMessage: publicError.message,
          ...(error instanceof ZToolsError && error.details ? {
            hostCode: error.details.hostCode,
            rejectedFields: error.details.fields,
            rejectionPath: error.details.path
          } : {})
        })
      }
      return {
        messageId: request?.messageId ?? 'invalid',
        success: false,
        error: publicError
      }
    }
  }

  async #handleReferenceCancel(event: IpcMainInvokeEvent, value: unknown): Promise<ZToolsResponse> {
    let messageId = requestMessageId(value)
    try {
      if (this.#stopping) throw createAppStoppingError()
      const context = getTrustedSdkLaneContext(this.registry, event)
      if (!context || context.lane !== 2) {
        throw new ZToolsError(errorCodes.permissionDenied, 'Invalid caller identity or page')
      }
      const cancellation = parseReferenceCancellation(value)
      messageId = cancellation.messageId
      const route = selectTrustedSdkLaneDispatch(this.registry, event, {
        method: cancellation.method
      }, SDK_HOST_MAXIMUM_CONTRACT_VERSION)
      if (route.kind !== 'reference') {
        throw new ZToolsError(errorCodes.notSupported, 'Reference cancellation is not enabled for this SDK lane')
      }
      if (!this.#referenceRuntime) {
        throw new ZToolsError(errorCodes.notSupported, 'File reference runtime is not wired')
      }
      if (!isCurrentTrustedSdkLaneContext(context) || !isCurrentTrustedSdkLaneContext(route.context)) {
        throw new ZToolsError(errorCodes.permissionDenied, 'Caller identity or page is no longer valid')
      }
      return await this.#referenceRuntime.endpoint.cancel(event, value)
    } catch (error) {
      return { messageId, success: false, error: toLocalizedPublicError(error) }
    }
  }

  async #handleRuntimeCapabilityRequestCancel(event: IpcMainInvokeEvent, value: unknown): Promise<ZToolsResponse> {
    let messageId = requestMessageId(value)
    try {
      if (this.#stopping) throw createAppStoppingError()
      const context = getTrustedSdkLaneContext(this.registry, event)
      if (!context || context.caller.type !== 'plugin') {
        throw new ZToolsError(errorCodes.permissionDenied, 'Invalid caller for screen capture permission cancellation')
      }
      const request = parseRuntimeCapabilityRequestCancellation(value)
      messageId = request.messageId
      if (!isCurrentTrustedSdkLaneContext(context)) {
        throw new ZToolsError(errorCodes.permissionDenied, 'Caller for screen capture permission cancellation is no longer valid')
      }
      const data = this.#capabilityRequestCancellations.cancel(context.caller, request.messageId, request.reason)
      if (!isCurrentTrustedSdkLaneContext(context)) {
        throw new ZToolsError(errorCodes.permissionDenied, 'Caller for screen capture permission cancellation is no longer valid')
      }
      return { messageId, success: true, data }
    } catch (error) {
      return { messageId, success: false, error: toLocalizedPublicError(error) }
    }
  }

  async #handleNetworkRequestCancel(event: IpcMainInvokeEvent, value: unknown): Promise<ZToolsResponse> {
    return this.#networkRequestCancellationEndpoint.cancel(event, value)
  }

  async #handleIndexerStatusChannel(
    event: IpcMainInvokeEvent,
    value: unknown
  ): Promise<{ success: true; data: SystemIndexerStatusResult } | { success: false; error: ReturnType<typeof toLocalizedPublicError> }> {
    try {
      if (this.#stopping) throw createAppStoppingError()
      const caller = this.registry.get(event.sender.id)
      if (!caller) throw new ZToolsError(errorCodes.permissionDenied, 'Caller is not registered')
      validateCallerWebContents(caller, event.sender)
      assertSystemIndexerStatusParams(value)
      const data = await getSystemIndexerStatusForCaller(caller, this.#services.sidecars)
      return { success: true, data }
    } catch (error) {
      return { success: false, error: toLocalizedPublicError(error) }
    }
  }

  async #handleIndexerRebuildChannel(
    event: IpcMainInvokeEvent,
    value: unknown
  ): Promise<{ success: true; data: SystemIndexerRebuildResult } | { success: false; error: ReturnType<typeof toLocalizedPublicError> }> {
    try {
      if (this.#stopping) throw createAppStoppingError()
      const caller = this.registry.get(event.sender.id)
      if (!caller) throw new ZToolsError(errorCodes.permissionDenied, 'Caller is not registered')
      validateCallerWebContents(caller, event.sender)
      const data = await rebuildSystemIndexerForCaller(value, caller, this.#services.sidecars, this.#services.dataRoot)
      return { success: true, data }
    } catch (error) {
      return { success: false, error: toLocalizedPublicError(error) }
    }
  }

  async #handleFileDrop(
    event: IpcMainInvokeEvent,
    value: unknown,
    legacyDrop: FileDropService
  ): Promise<unknown> {
    if (this.#stopping) throw createAppStoppingError()
    const caller = this.registry.get(event.sender.id)
    if (!caller) return legacyDrop.accept(event.sender.id, value)
    let lane: number | undefined
    try { lane = this.registry.getSdkApiLane(caller) }
    catch { throw new ZToolsError(errorCodes.notSupported, 'Invalid SDK API lane') }
    if (lane === 1) return legacyDrop.accept(event.sender.id, value)
    if (lane !== 2) throw new ZToolsError(errorCodes.notSupported, 'Invalid SDK API lane')

    const context = getTrustedSdkLaneContext(this.registry, event)
    if (!context || context.lane !== 2) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Invalid caller identity or page')
    }
    const route = selectTrustedSdkLaneDispatch(this.registry, event, {
      method: 'filesystem_read_file'
    }, SDK_HOST_MAXIMUM_CONTRACT_VERSION)
    if (route.kind !== 'reference') {
      throw new ZToolsError(errorCodes.notSupported, 'Reference file drop is not enabled on this host')
    }
    if (!this.#referenceRuntime) {
      throw new ZToolsError(errorCodes.notSupported, 'File reference runtime is not wired')
    }
    if (!isCurrentTrustedSdkLaneContext(context)) {
      throw new ZToolsError(errorCodes.permissionDenied, 'Caller identity or page is no longer valid')
    }
    const rawDropValue = typeof value === 'object' && value !== null && !Array.isArray(value) && 'paths' in value
      ? (value as { paths: unknown }).paths
      : value
    return this.#referenceRuntime.endpoint.acceptDrop(event, rawDropValue)
  }

  async #handleFilePaste(
    event: IpcMainInvokeEvent,
    value: unknown,
    legacyDrop: FileDropService
  ): Promise<unknown> {
    if (this.#stopping) throw createAppStoppingError()
    return legacyDrop.acceptPaste(event.sender.id, value)
  }

  async #execute(
    event: Pick<IpcMainInvokeEvent, 'sender'>,
    request: ZToolsRequest,
    caller: CallerIdentity,
    handler: Handler,
    ownerIsCurrent?: () => boolean
  ): Promise<unknown> {
    if (ownerIsCurrent && !ownerIsCurrent()) {
      throw new ZToolsError(errorCodes.callerDestroyed, 'Caller page is no longer valid')
    }
    const senderCalls = this.#pending.get(event.sender.id) ?? new Map<string, PendingLegacyCall>()
    if (senderCalls.has(request.messageId)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'messageId is already in use')
    }
    this.#pending.set(event.sender.id, senderCalls)
    const controller = new AbortController()
    const pendingCall = { method: request.method, controller }
    senderCalls.set(request.messageId, pendingCall)
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const timeout = timeoutMs === 'infinite'
      ? undefined
      : setTimeout(() => controller.abort(errorCodes.requestTimeout), timeoutMs)
    if (!this.#senderDestroyedCleanup.has(event.sender.id)) {
      const sender = event.sender
      const onDestroyed = (): void => {
        this.#senderDestroyedCleanup.delete(sender.id)
        const activeCalls = this.#pending.get(sender.id)
        if (!activeCalls) return
        for (const call of activeCalls.values()) {
          if (call.method === 'network_http_request') {
            this.#networkRequestCancellations.closeOwner(sender.id)
            break
          }
        }
        for (const call of activeCalls.values()) call.controller.abort(errorCodes.callerDestroyed)
      }
      sender.once('destroyed', onDestroyed)
      this.#senderDestroyedCleanup.set(sender.id, () => sender.removeListener('destroyed', onDestroyed))
    }
    // 同一 sender 复用单个 destroyed 监听器，避免并发 IPC 触发 MaxListenersExceededWarning
    let releaseCapabilityRequestCancellation: () => void = () => undefined
    let releaseNetworkRequestCancellation: () => void = () => undefined
    let removeNetworkNavigationListener: () => void = () => undefined
    let onAbort: (() => void) | undefined
    try {
      if (request.method === 'network_http_request') {
        const onNavigation = (_details: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
          if (!isMainFrame || isInPlace) return
          this.#networkRequestCancellations.closeOwner(event.sender.id)
          controller.abort(errorCodes.callerDestroyed)
        }
        event.sender.on('did-start-navigation', onNavigation)
        removeNetworkNavigationListener = () => event.sender.removeListener('did-start-navigation', onNavigation)
      }
      if (request.method === 'runtime_capability_request') {
        releaseCapabilityRequestCancellation = this.#capabilityRequestCancellations.begin(caller, request.messageId, controller)
      }
      if (request.method === 'network_http_request') {
        releaseNetworkRequestCancellation = this.#networkRequestCancellations.begin(
          caller,
          'network_http_request',
          request.messageId,
          controller
        )
      }
      if (request.method === 'network_http_request') {
        if (controller.signal.aborted) {
          const code = controller.signal.reason
          if (code === errorCodes.requestTimeout) throw new ZToolsError(errorCodes.requestTimeout, 'Request timed out')
          if (code === errorCodes.appStopping) throw createAppStoppingError()
          throw new ZToolsError(errorCodes.callerDestroyed, 'Caller has been destroyed')
        }
        const result = await handler(request.params, caller, controller.signal)
        if (ownerIsCurrent && !ownerIsCurrent()) {
          throw new ZToolsError(errorCodes.callerDestroyed, 'Caller page is no longer valid; result was not delivered')
        }
        return result
      }
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
            const code = controller.signal.reason
            if (code === errorCodes.requestTimeout) {
              reject(new ZToolsError(errorCodes.requestTimeout, 'Request timed out'))
            } else if (code === errorCodes.appStopping) {
              // 应用更新已交接给外部安装器后，安装器触发宿主退出属于预期终态，交由 update_install_start 自身和平返回成功
              if (request.method === 'update_install_start' && this.#services.update.isAppHandoffInProgress) {
                return
              }
              reject(createAppStoppingError())
            } else {
              reject(new ZToolsError(errorCodes.callerDestroyed, 'Caller has been destroyed'))
            }
        }
        if (controller.signal.aborted) onAbort()
        else controller.signal.addEventListener('abort', onAbort, { once: true })
      })
      if (controller.signal.aborted) await abortPromise
      const result = await Promise.race([handler(request.params, caller, controller.signal), abortPromise])
      if (ownerIsCurrent && !ownerIsCurrent()) {
        throw new ZToolsError(errorCodes.callerDestroyed, 'Caller page is no longer valid; result was not delivered')
      }
      return result
    } finally {
      releaseCapabilityRequestCancellation()
      releaseNetworkRequestCancellation()
      removeNetworkNavigationListener()
      if (onAbort) controller.signal.removeEventListener('abort', onAbort)
      if (timeout) clearTimeout(timeout)
      // destroyed 监听器在当前 sender 在途请求全部结束时统一解绑
      senderCalls.delete(request.messageId)
      if (senderCalls.size === 0) {
        this.#pending.delete(event.sender.id)
        const cleanup = this.#senderDestroyedCleanup.get(event.sender.id)
        if (cleanup) {
          this.#senderDestroyedCleanup.delete(event.sender.id)
          cleanup()
        }
      }
    }
  }
}

function requestMessageId(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid'
  const messageId = (value as Record<string, unknown>).messageId
  return typeof messageId === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(messageId)
    ? messageId
    : 'invalid'
}

function createAppStoppingError(): ZToolsError {
  return new ZToolsError(errorCodes.appStopping, 'Application is exiting', {
    i18nKey: 'error.APP_STOPPING'
  })
}

function failedResponse(
  value: unknown,
  code: typeof errorCodes[keyof typeof errorCodes],
  message: string
): ZToolsResponse {
  const error = code === errorCodes.appStopping
    ? createAppStoppingError()
    : new ZToolsError(code, message)
  return {
    messageId: requestMessageId(value),
    success: false,
    error: toLocalizedPublicError(error)
  }
}
