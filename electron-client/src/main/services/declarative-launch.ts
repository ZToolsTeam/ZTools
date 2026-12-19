import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { t } from '../i18n/index.js'

export interface DeclarativePluginFeature {
  readonly code?: unknown
  readonly mode?: unknown
}

export interface DeclarativePluginManifestLike {
  readonly id?: unknown
  readonly entry?: unknown
  readonly enabled?: unknown
  readonly revoked?: unknown
  readonly revokedReason?: unknown
  readonly features?: unknown
  readonly [key: string]: unknown
}

export interface ResolvedPluginOpenTarget {
  readonly pluginId: string
  readonly source: 'installed' | 'bundled'
  readonly manifest: DeclarativePluginManifestLike
  readonly isDeclarative: boolean
}

export interface PluginOpenTargetDeps {
  readonly readInstalled: (pluginId: string) => Promise<DeclarativePluginManifestLike>
  readonly readBundled: (pluginId: string) => Promise<unknown | undefined>
  readonly isEnabled: (pluginId: string, defaultEnabled: boolean) => Promise<boolean>
  readonly isRevoked: (pluginId: string) => Promise<{ revoked: boolean; reason?: string | undefined }>
  readonly allowDevRevoked?: boolean
}

// PLUGIN_NOT_FOUND 也用于已禁用的插件，只有两处清单都缺失才允许启动入口引导安装。
export function isPluginNotInstalled(error: unknown): boolean {
  return error instanceof ZToolsError &&
    error.code === errorCodes.pluginNotFound &&
    error.details?.hostCode === 'PLUGIN_NOT_INSTALLED'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判定清单是否属于 V2 声明式插件：
 * - 随包内置（bundled）插件一律为声明式插件；
 * - 已安装插件中 entry 以 .js 结尾的为声明式插件，其余（如 .html）走独立网页插件窗口。
 */
export function isDeclarativeManifest(
  manifest: DeclarativePluginManifestLike,
  source: 'installed' | 'bundled'
): boolean {
  if (source === 'bundled') return true
  return typeof manifest.entry === 'string' && manifest.entry.trim().toLowerCase().endsWith('.js')
}

/**
 * 从快捷键/启动 payload 中提取目标 featureCode：
 * - 显式携带 payload.featureCode 时优先使用；
 * - 兼容内置保留的 OCR 框选识别热键（source === 'ocr_capture_hotkey'），映射到 ocr-region；
 * - 兼容旧版「截图工具 / 区域截图」热键（source === 'screenshot_capture_hotkey' 且 captureMode === 'region'），
 *   映射到截图历史插件的 capture-region，已录入的旧热键无需重录即可直达框选截图。
 */
export function resolveDeclarativeFeatureCode(
  pluginId: string,
  payload?: Record<string, unknown>
): string {
  if (!isRecord(payload)) return ''
  if (typeof payload.featureCode === 'string' && payload.featureCode.trim() !== '') {
    return payload.featureCode.trim()
  }
  if (pluginId.trim().toLowerCase() === 'ocr' && payload.source === 'ocr_capture_hotkey') {
    return 'ocr-region'
  }
  if (
    pluginId.trim().toLowerCase() === 'screenshot' &&
    payload.source === 'screenshot_capture_hotkey' &&
    payload.captureMode === 'region'
  ) {
    return 'capture-region'
  }
  return ''
}

/**
 * 判断目标 featureCode 在清单中是否声明为 mode="no-view" 的无视图极速命令。
 */
export function isDeclarativeNoViewFeature(
  manifest: DeclarativePluginManifestLike,
  featureCode: string
): boolean {
  const target = featureCode.trim().toLowerCase()
  if (!target || !Array.isArray(manifest.features)) return false
  for (const item of manifest.features) {
    if (!isRecord(item)) continue
    if (typeof item.code === 'string' && item.code.trim().toLowerCase() === target) {
      return item.mode === 'no-view'
    }
  }
  return false
}

/**
 * 构造声明式插件的独立弹出窗口 URL（方案 A：#/popout/<pluginId>?feature=<featureCode>）。
 */
export function buildDeclarativePopoutUrl(pluginId: string, featureCode = ''): string {
  const base = `ztools://web/index.html#/popout/${encodeURIComponent(pluginId)}`
  const normalizedFeature = featureCode.trim()
  if (!normalizedFeature) return base
  const params = new URLSearchParams()
  params.set('feature', normalizedFeature)
  return `${base}?${params.toString()}`
}

/**
 * 解析 openPlugin 目标插件：
 * - 优先从已安装插件目录读取清单（自带平台、下架与启用校验）；
 * - 仅当磁盘中未找到该已安装插件且插件未被禁用时，回退读取随包内置声明式清单（同样执行下架与启用校验）。
 */
export async function resolvePluginOpenTarget(
  pluginId: string,
  deps: PluginOpenTargetDeps
): Promise<ResolvedPluginOpenTarget> {
  try {
    const manifest = await deps.readInstalled(pluginId)
    const resolvedId = typeof manifest.id === 'string' && manifest.id.trim() !== ''
      ? manifest.id.trim()
      : pluginId
    return {
      pluginId: resolvedId,
      source: 'installed',
      manifest,
      isDeclarative: isDeclarativeManifest(manifest, 'installed')
    }
  } catch (installedError) {
    const isPluginNotFoundError =
      installedError instanceof ZToolsError &&
      installedError.code === errorCodes.pluginNotFound
    const isStructuredDisabledError =
      isPluginNotFoundError &&
      (installedError.details?.hostCode === 'PLUGIN_DISABLED' ||
        installedError.details?.errorCode === 'PLUGIN_DISABLED' ||
        installedError.details?.i18nKey === 'pluginWindow.error.pluginDisabled')
    if (!isPluginNotFoundError || isStructuredDisabledError) {
      throw installedError
    }
    if (!(await deps.isEnabled(pluginId, true))) {
      throw installedError
    }

    const rawBundled = await deps.readBundled(pluginId)
    if (rawBundled === undefined && !(await deps.isRevoked(pluginId)).revoked) {
      throw new ZToolsError(errorCodes.pluginNotFound, installedError.message, {
        ...installedError.details,
        hostCode: 'PLUGIN_NOT_INSTALLED'
      })
    }
    if (!isRecord(rawBundled)) {
      throw installedError
    }

    const resolvedId = typeof rawBundled.id === 'string' && rawBundled.id.trim() !== ''
      ? rawBundled.id.trim()
      : pluginId
    const revokedInfo = await deps.isRevoked(resolvedId)
    const isRevoked = revokedInfo.revoked || rawBundled.revoked === true
    if (isRevoked && !deps.allowDevRevoked) {
      const reason =
        revokedInfo.reason ||
        (typeof rawBundled.revokedReason === 'string' ? rawBundled.revokedReason : undefined) ||
        'security or compliance risk'
      throw new ZToolsError(
        errorCodes.permissionDenied,
        `This plugin has been revoked and disabled: ${reason}`
      )
    }
    const enabled = await deps.isEnabled(resolvedId, rawBundled.enabled !== false)
    if (!(deps.allowDevRevoked && isRevoked) && !enabled) {
      throw new ZToolsError(errorCodes.pluginNotFound, t('pluginWindow.error.pluginDisabled'), {
        i18nKey: 'pluginWindow.error.pluginDisabled'
      })
    }

    return {
      pluginId: resolvedId,
      source: 'bundled',
      manifest: rawBundled as DeclarativePluginManifestLike,
      isDeclarative: true
    }
  }
}
