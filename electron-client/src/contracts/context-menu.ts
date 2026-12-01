import { errorCodes, ZToolsError } from './errors.js'

export type ContextMenuSourceKind = 'shell' | 'shellex' | 'packaged'
export type ContextMenuScope = 'file' | 'directory' | 'background'
export type ContextMenuRegistryView = '64' | '32' | 'package'
export type ContextMenuHive = 'HKCU' | 'HKLM' | 'HKCR'

export interface ContextMenuEntry {
  id: string
  title: string
  sourceKind: ContextMenuSourceKind
  scope: ContextMenuScope | null
  registryKey: string
  command: string
  clsid: string | null
  dllPath: string | null
  publisher: string | null
  description: string | null
  packageFamilyName: string | null
  registryView: ContextMenuRegistryView
  hive: ContextMenuHive | null
  requiresAdmin: boolean
  enabled: boolean | null
  canToggle: boolean
}

export interface ContextMenuScanResult {
  success: true
  entries: ContextMenuEntry[]
  win11ClassicEnabled: boolean | null
  warnings: string[]
  isAdmin: boolean
  privilegedServiceReady: boolean
}

export type ContextMenuRequest =
  | { action: 'scan'; operationId?: string }
  | { action: 'toggle'; id: string; enabled: boolean; operationId?: string }
  | { action: 'switch-win11-classic'; classic: boolean; operationId?: string }
  | { action: 'restart-explorer'; operationId?: string }

const FORBIDDEN_REGISTRY_TARGET_RE = /^(?:HKLM\\SAM|HKLM\\SECURITY|DELETE_ROOT_CLASSES)/i
const OPERATION_ID_RE = /^[\w-]{1,100}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validateContextMenuRequest(value: unknown): asserts value is ContextMenuRequest {
  if (!isRecord(value) || typeof value.action !== 'string') {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid context menu request')
  }
  const allowedActions = ['scan', 'toggle', 'switch-win11-classic', 'restart-explorer']
  if (!allowedActions.includes(value.action)) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Unsupported context menu action')
  }
  if (value.operationId !== undefined && (typeof value.operationId !== 'string' || !OPERATION_ID_RE.test(value.operationId))) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid context menu operationId')
  }

  const allowedKeys = new Set<string>(['action', 'operationId'])
  if (value.action === 'toggle') {
    allowedKeys.add('id')
    allowedKeys.add('enabled')
    if (typeof value.id !== 'string' || !value.id.trim() || value.id.length > 512 || FORBIDDEN_REGISTRY_TARGET_RE.test(value.id.trim())) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid context menu entry ID')
    }
    if (typeof value.enabled !== 'boolean') {
      throw new ZToolsError(errorCodes.invalidRequest, 'Context menu toggle requires boolean enabled')
    }
  } else if (value.action === 'switch-win11-classic') {
    allowedKeys.add('classic')
    if (typeof value.classic !== 'boolean') {
      throw new ZToolsError(errorCodes.invalidRequest, 'Win11 classic switch requires boolean classic')
    }
  }

  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      throw new ZToolsError(errorCodes.invalidRequest, `Unexpected parameter in context menu request: ${key}`)
    }
  }
}
