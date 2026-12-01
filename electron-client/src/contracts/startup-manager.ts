import { errorCodes, ZToolsError } from './errors.js'

export type MacStartupScope = 'user-agent' | 'system-agent' | 'daemon'
export type WinStartupScope =
  | 'registry-hkcu'
  | 'registry-hklm'
  | 'startup-folder'
  | 'scheduled-task'
  | 'service'
export type StartupScope = MacStartupScope | WinStartupScope

export interface MacStartupItem {
  id: string; label: string; file: string; domain: string
  scope: MacStartupScope
  program: string; args: string[]; scheduled: boolean
  enabled: boolean; loaded: boolean; running: boolean; pid: number | null
  programState: 'available' | 'missing' | 'unknown'
  requiresAdmin: boolean; blockedReason: string | null
}

/** 跨端启动项条目（兼容 macOS 与 Windows 五类自启源） */
export interface StartupItem extends Omit<MacStartupItem, 'scope'> {
  scope: StartupScope
  registryView?: '64' | '32'
  registryValueType?: 'REG_SZ' | 'REG_EXPAND_SZ'
  serviceStartType?: 'auto' | 'auto-delayed' | 'demand' | 'disabled' | 'unknown'
  legacyRunDisabled?: boolean
}

export interface MacStartupScan { success: true; items: MacStartupItem[]; warnings: string[] }
export interface StartupScan { success: true; items: StartupItem[]; warnings: string[] }

export type StartupRequest =
  | { action: 'scan' | 'cancel'; operationId: string }
  | { action: 'set-enabled'; operationId: string; id: string; enabled: boolean }
  | { action: 'remove' | 'restore'; operationId: string; id: string }
  | { action: 'backups' | 'settings'; operationId: string }

export function validateStartupRequest(value: unknown): asserts value is StartupRequest {
  const v = value as Record<string, unknown> | null
  if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.action !== 'string' ||
      !['scan', 'cancel', 'set-enabled', 'remove', 'restore', 'backups', 'settings'].includes(v.action) ||
      typeof v.operationId !== 'string' || !/^[\w-]{1,100}$/.test(v.operationId)) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid startup manager request')
  const keys = ['action', 'operationId']
  if (['set-enabled', 'remove', 'restore'].includes(v.action)) {
    keys.push('id')
    if (typeof v.id !== 'string' || !/^[a-f0-9-]{36,64}$/.test(v.id)) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid startup item ID')
  }
  if (v.action === 'set-enabled') {
    keys.push('enabled')
    if (typeof v.enabled !== 'boolean') throw new ZToolsError(errorCodes.invalidRequest, 'Invalid startup enabled state')
  }
  if (Object.keys(v).some(k => !keys.includes(k))) throw new ZToolsError(errorCodes.invalidRequest, 'Startup manager request contains unexpected parameters')
}
