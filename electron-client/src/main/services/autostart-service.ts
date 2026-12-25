import fs from 'node:fs/promises'
import path from 'node:path'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type { ConfigService } from './config-service.js'
import type { WindowsLoginItemAdapter, WindowsLoginItemStatus } from '../platform/windows/login-item.js'

/** 只为尚无用户配置的首次运行开启自启动，升级和用户后续关闭时保持原选择。 */
export async function initializeDefaultAutostart(
  dataRoot: string,
  config: Pick<ConfigService, 'set'>,
  loginItem: {
    getEnabled(): boolean | Promise<boolean>
    setEnabled(enabled: boolean): void | Promise<void>
  }
): Promise<void> {
  try {
    await fs.stat(path.join(dataRoot, 'user_settings.json'))
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  // Windows 可能把非目录路径报为 ENOENT，开启登录项前先确认配置目录确实可用。
  if (!(await fs.stat(dataRoot)).isDirectory()) {
    throw Object.assign(new Error('Config root path is not a directory'), { code: 'ENOTDIR' })
  }

  const previous = await loginItem.getEnabled()
  try {
    if (!previous) await loginItem.setEnabled(true)
    if (!(await loginItem.getEnabled())) {
      throw new ZToolsError(errorCodes.notSupported, 'System did not confirm launch-at-login is enabled')
    }
    await config.set('user_settings.json', 'system.autostart', 'true', true)
  } catch (error) {
    if (!previous) {
      try {
        await loginItem.setEnabled(false)
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Failed to initialize launch-at-login and rollback failed')
      }
    }
    throw error
  }
}

export interface LoginItemLaunchEntry {
  enabled?: boolean
}

export interface LoginItemSettings {
  openAtLogin?: boolean
  executableWillLaunchAtLogin?: boolean
  launchItems?: readonly LoginItemLaunchEntry[]
}

export interface LoginItemAdapter {
  getLoginItemSettings(options: { path: string; args: readonly string[] }): LoginItemSettings
  setLoginItemSettings(options: {
    openAtLogin: boolean
    enabled?: boolean
    openAsHidden?: boolean
    path: string
    args: readonly string[]
  }): void
}

export interface AutostartServiceOptions {
  executablePath: string
  adapter?: LoginItemAdapter
  windowsLoginItems?: WindowsLoginItemAdapter
  platform?: NodeJS.Platform
  isPackaged?: boolean
  arguments?: readonly string[]
}

export interface AutostartResult {
  readonly success: true
  readonly enabled: boolean
  readonly status: WindowsLoginItemStatus
}

function resolveLegacyAdapterState(settings: LoginItemSettings): {
  enabled: boolean
  status: WindowsLoginItemStatus
} {
  // 当宿主明确返回了 launchItems（含 StartupApproved 审批状态）时，严禁被忽略审批位的 openAtLogin 覆盖
  if (Array.isArray(settings.launchItems) && settings.launchItems.length > 0) {
    const anyApproved = settings.launchItems.some((item) => item?.enabled === true)
    const enabled = anyApproved || settings.executableWillLaunchAtLogin === true
    return {
      enabled,
      status: enabled ? 'enabled' : 'disabled-by-system'
    }
  }
  const enabled = settings.openAtLogin === true || settings.executableWillLaunchAtLogin === true
  return {
    enabled,
    status: enabled ? 'enabled' : 'not-registered'
  }
}

export class AutostartService {
  readonly #platform: NodeJS.Platform
  readonly #isPackaged: boolean
  readonly #arguments: readonly string[]

  constructor(private readonly options: AutostartServiceOptions) {
    if (!options.windowsLoginItems && !options.adapter) {
      throw new ZToolsError(errorCodes.invalidRequest, 'AutostartService requires a login-item adapter')
    }
    this.#platform = options.platform ?? process.platform
    this.#isPackaged = options.isPackaged ?? true
    this.#arguments = options.arguments ?? ['--autostart', '--source=autostart']
  }

  async get(): Promise<AutostartResult> {
    this.#requireWindows()
    this.#requirePackaged('read')
    if (this.options.windowsLoginItems) {
      const state = await this.options.windowsLoginItems.get()
      return {
        success: true,
        enabled: state.openAtLogin,
        status: state.status
      }
    }
    const settings = this.options.adapter!.getLoginItemSettings({
      path: this.options.executablePath,
      args: this.#arguments
    })
    const resolved = resolveLegacyAdapterState(settings)
    return {
      success: true,
      enabled: resolved.enabled,
      status: resolved.status
    }
  }

  async set(enabled: boolean): Promise<AutostartResult> {
    if (typeof enabled !== 'boolean') {
      throw new ZToolsError(errorCodes.invalidRequest, 'Autostart enabled state must be a boolean')
    }
    this.#requireWindows()
    this.#requirePackaged('write')
    if (this.options.windowsLoginItems) {
      const state = await this.options.windowsLoginItems.setEnabled(enabled)
      return {
        success: true,
        enabled: state.openAtLogin,
        status: state.status
      }
    }
    this.options.adapter!.setLoginItemSettings({
      openAtLogin: enabled,
      enabled,
      openAsHidden: true,
      path: this.options.executablePath,
      args: this.#arguments
    })
    const verified = await this.get()
    if (verified.enabled !== enabled) {
      throw new ZToolsError(
        errorCodes.permissionDenied,
        enabled
          ? 'Windows did not confirm launch-at-login is enabled'
          : 'Windows did not confirm launch-at-login was disabled'
      )
    }
    return verified
  }

  #requireWindows(): void {
    if (this.#platform !== 'win32') {
      throw new ZToolsError(errorCodes.notSupported, 'Windows autostart is not supported on this platform')
    }
  }

  #requirePackaged(mode: 'read' | 'write'): void {
    if (!this.#isPackaged) {
      throw new ZToolsError(
        errorCodes.notSupported,
        mode === 'write'
          ? 'Windows autostart is not modified in development mode'
          : 'Windows autostart is not available in development mode'
      )
    }
  }
}
