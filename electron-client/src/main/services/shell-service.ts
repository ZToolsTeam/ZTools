import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type {
  ShellOpenExternalParams,
  ShellPathParams
} from '../../contracts/method-params.js'
import type { FileSystemService } from './file-system-service.js'

export const SHELL_APPS_FOLDER_PREFIX = 'shell:AppsFolder\\'
const SHELL_APPS_FOLDER_TARGET_RE = /^shell:AppsFolder\\([A-Za-z0-9._\-!]+)$/i

/** 校验并规范化 Windows UWP / MSIX 的 `shell:AppsFolder\<AppID>` 启动目标（仅允许安全白名单字符） */
export function parseWindowsAppsFolderTarget(rawValue: string): string | null {
  const trimmed = rawValue.trim()
  const match = SHELL_APPS_FOLDER_TARGET_RE.exec(trimmed)
  if (!match) return null
  const appId = match[1]!
  if (!appId.includes('!') || appId.length > 256 || appId.includes('..')) {
    return null
  }
  return `${SHELL_APPS_FOLDER_PREFIX}${appId}`
}

export interface ShellShowItemResult {
  readonly success: true
  readonly targetMissing?: true
  readonly errorCode?: 'PATH_NOT_FOUND'
  readonly message?: string
}

export interface ShellAdapter {
  openPath(target: string): Promise<string>
  trashItem(target: string): Promise<void>
  showItemInFolder(target: string): void
  openExternal(url: string, options?: { activate?: boolean }): Promise<void>
  beep(): void
}

function defaultLaunchWindowsAppsFolder(target: string): Promise<void> {
  if (process.platform !== 'win32') {
    return Promise.reject(
      new ZToolsError(errorCodes.platformNotSupported, 'AppsFolder launch is only supported on Windows')
    )
  }
  return new Promise((resolve, reject) => {
    const child = spawn('explorer.exe', [target], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    let settled = false
    child.once('error', () => {
      if (settled) return
      settled = true
      reject(new ZToolsError(errorCodes.shellError, 'Failed to launch Windows Store application'))
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      child.unref()
      resolve()
    })
  })
}

export class ShellService {
  readonly #launchAppsFolder: (target: string) => Promise<void>

  constructor(
    private readonly files: FileSystemService,
    private readonly adapter: ShellAdapter,
    launchAppsFolder: (target: string) => Promise<void> = defaultLaunchWindowsAppsFolder
  ) {
    this.#launchAppsFolder = launchAppsFolder
  }

  async openPath(params: ShellPathParams, caller: CallerIdentity): Promise<{ success: true }> {
    const rawPath = params.fullPath.trim()
    if (rawPath.toLowerCase().startsWith(SHELL_APPS_FOLDER_PREFIX.toLowerCase())) {
      const normalizedAppsTarget = parseWindowsAppsFolderTarget(rawPath)
      if (!normalizedAppsTarget) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Invalid Windows AppsFolder AppID', {
          errorCode: 'INVALID_APPS_FOLDER_ID',
          public: { errorCode: 'INVALID_APPS_FOLDER_ID' }
        })
      }
      if (caller.type !== 'main') {
        throw new ZToolsError(errorCodes.permissionDenied, 'Only host windows can launch Windows Store applications')
      }
      await this.#launchAppsFolder(normalizedAppsTarget)
      return { success: true }
    }

    const target = await this.#resolve(params.fullPath, caller, 'reveal', true)
    const stats = await this.#stat(target)
    if (!stats.isFile() && !stats.isDirectory()) {
      throw new ZToolsError(errorCodes.shellError, 'Only regular files or directories can be opened')
    }
    const message = await this.adapter.openPath(target)
    if (message !== '') throw new ZToolsError(errorCodes.shellError, 'Failed to open path')
    return { success: true }
  }

  async trashItem(params: ShellPathParams, caller: CallerIdentity): Promise<{ success: true }> {
    // trash 访问级别：普通 write 授权，或宿主扫描 / 搜索给同一插件的普通文件结果授权（只有这里使用 trash）
    const target = await this.#resolve(params.fullPath, caller, 'trash', false)
    const stats = await this.#stat(target)
    if (!stats.isFile() && !stats.isDirectory()) {
      throw new ZToolsError(errorCodes.shellError, 'Only regular files or directories can be moved to trash')
    }
    try {
      await this.adapter.trashItem(target)
      return { success: true }
    } catch {
      throw new ZToolsError(errorCodes.shellError, 'Failed to move item to trash')
    }
  }

  async showItemInFolder(params: ShellPathParams, caller: CallerIdentity): Promise<ShellShowItemResult> {
    const target = await this.#resolve(params.fullPath, caller, 'reveal', true)
    let stats: Awaited<ReturnType<typeof fs.stat>> | null = null
    try {
      stats = await fs.stat(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (!stats) {
      const parent = path.dirname(target)
      const parentStats = await this.#stat(parent)
      if (!parentStats.isDirectory()) {
        throw new ZToolsError(errorCodes.shellError, 'Target parent directory does not exist', {
          errorCode: 'PATH_NOT_FOUND',
          public: { errorCode: 'PATH_NOT_FOUND' }
        })
      }
      const message = await this.adapter.openPath(parent)
      if (message !== '') throw new ZToolsError(errorCodes.shellError, 'Failed to open directory')
      return {
        success: true,
        targetMissing: true,
        errorCode: 'PATH_NOT_FOUND',
        message: 'Target path does not exist; opened parent directory instead'
      }
    }
    if (stats.isDirectory()) {
      const message = await this.adapter.openPath(target)
      if (message !== '') throw new ZToolsError(errorCodes.shellError, 'Failed to open directory')
    } else if (stats.isFile()) {
      this.adapter.showItemInFolder(target)
    } else {
      throw new ZToolsError(errorCodes.shellError, 'Target is not a regular file or directory')
    }
    return { success: true }
  }

  async openExternal(params: ShellOpenExternalParams): Promise<{ success: true }> {
    let target: URL
    try {
      target = new URL(params.url)
    } catch {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid URL')
    }
    if (
      (target.protocol !== 'http:' && target.protocol !== 'https:') ||
      target.username !== '' ||
      target.password !== ''
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Only credential-free HTTP/HTTPS URLs are allowed')
    }
    try {
      await this.adapter.openExternal(target.href, { activate: true })
      return { success: true }
    } catch {
      throw new ZToolsError(errorCodes.shellError, 'Failed to open external URL')
    }
  }

  beep(): { success: true } {
    this.adapter.beep()
    return { success: true }
  }

  exec(): never {
    throw new ZToolsError(errorCodes.notSupported, 'Arbitrary shell execution from renderer is not allowed in Electron')
  }

  async #resolve(
    value: string,
    caller: CallerIdentity,
    access: 'read' | 'write' | 'trash' | 'reveal',
    allowMissing: boolean
  ): Promise<string> {
    if (value.toLowerCase().startsWith('ztools://file/')) {
      if (!this.files.canLoadFileCapability(value, caller.webContentsId)) {
        throw new ZToolsError(errorCodes.permissionDenied, 'File capability does not belong to the current window')
      }
      const target = await this.files.resolveFileCapability(value)
      return this.files.resolveAuthorizedPath(target, caller, access, allowMissing)
    }
    return this.files.resolveAuthorizedPath(value, caller, access, allowMissing)
  }

  async #stat(target: string): Promise<Awaited<ReturnType<typeof fs.stat>>> {
    try {
      return await fs.stat(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ZToolsError(errorCodes.shellError, 'File or directory does not exist', {
          errorCode: 'PATH_NOT_FOUND',
          public: { errorCode: 'PATH_NOT_FOUND' }
        })
      }
      throw new ZToolsError(errorCodes.shellError, 'Unable to access file or directory')
    }
  }
}
