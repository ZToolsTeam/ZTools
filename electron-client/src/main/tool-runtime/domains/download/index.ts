import os from 'node:os'
import path from 'node:path'
import {
  TOOL_RUNTIME_ERROR_CODES,
  type ToolCapabilityStatus
} from '../../../../contracts/tool-runtime/common.js'
import type { DownloadPrimitiveId } from '../../../../contracts/tool-runtime/domains/download.js'
import type { ToolDomainRegistration, ToolRuntimeCoreContext } from '../../core/domain-types.js'
import { createToolRuntimeError } from '../../core/errors.js'
import type { DownloadDomainDriver } from './driver.js'
import { DarwinDownloadDriver } from './drivers/darwin-download.js'
import { NativeHttpTransferEngine } from './drivers/native-http-transfer.js'
import { TransferDelegatingDownloadDriverBase } from './drivers/stream-driver-base.js'
import { Win32DownloadDriver } from './drivers/win32-download.js'
import { createDownloadDomainRegistration } from './ipc.js'

export interface CreateDownloadDomainOptions {
  readonly driver?: DownloadDomainDriver
  readonly transferStateDir?: string
}

/** 推导传输任务跨重启状态目录：优先落于 CommonLibs 同级数据根目录下的 ToolRuntimeState/transfers */
function resolveDefaultTransferStateDir(core: ToolRuntimeCoreContext): string {
  const commonLibsRoot =
    typeof core.commonLibs?.rootDir === 'string' && core.commonLibs.rootDir.trim().length > 0
      ? core.commonLibs.rootDir
      : undefined
  if (commonLibsRoot) {
    return path.join(path.dirname(commonLibsRoot), 'ToolRuntimeState', 'transfers')
  }
  return path.join(os.tmpdir(), 'ztools-tool-runtime-transfers')
}

class UnsupportedDownloadDriver extends TransferDelegatingDownloadDriverBase {
  readonly platformName = 'other' as const
  readonly #platform: NodeJS.Platform

  constructor(platform: NodeJS.Platform, transferStateDir?: string) {
    super(
      new NativeHttpTransferEngine({
        ...(transferStateDir ? { stateDir: transferStateDir } : {})
      })
    )
    this.#platform = platform
  }

  getStaticToolIds(): readonly string[] {
    return []
  }

  getOptionalExtensions(primitiveId: DownloadPrimitiveId): readonly string[] {
    if (primitiveId === 'download.transfer') {
      return ['resumable-persist']
    }
    return []
  }

  async getCapabilityStatus(primitiveId: DownloadPrimitiveId): Promise<ToolCapabilityStatus> {
    return primitiveId === 'download.transfer' ? 'ready' : 'unsupported'
  }

  async ensureCapability(
    primitiveId: DownloadPrimitiveId
  ): Promise<{ readonly status: ToolCapabilityStatus; readonly provisioned: boolean }> {
    if (primitiveId === 'download.transfer') {
      return { status: 'ready', provisioned: false }
    }
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
      `Primitive "${primitiveId}" is not supported on platform "${this.#platform}"`,
      { primitiveId }
    )
  }

  async probeStream(): Promise<never> {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
      `Primitive "download.stream" is not supported on platform "${this.#platform}"`,
      { primitiveId: 'download.stream' }
    )
  }

  async runStream(): Promise<never> {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
      `Primitive "download.stream" is not supported on platform "${this.#platform}"`,
      { primitiveId: 'download.stream' }
    )
  }
}

/** 按当前平台自动装配下载能力域 Driver 与 IPC 处理器 */
export function createDownloadDomain(
  core: ToolRuntimeCoreContext,
  options: CreateDownloadDomainOptions = {}
): ToolDomainRegistration {
  const transferStateDir = options.transferStateDir ?? resolveDefaultTransferStateDir(core)
  const driver: DownloadDomainDriver =
    options.driver ??
    (core.platform === 'darwin'
      ? new DarwinDownloadDriver({
          commonLibs: core.commonLibs,
          processRunner: core.processRunner,
          transferStateDir
        })
      : core.platform === 'win32'
        ? new Win32DownloadDriver({
            commonLibs: core.commonLibs,
            processRunner: core.processRunner,
            transferStateDir
          })
        : new UnsupportedDownloadDriver(core.platform, transferStateDir))

  return createDownloadDomainRegistration(core, driver)
}

export * from './driver.js'
export * from './policy.js'
export * from './drivers/native-http-transfer.js'
export * from './drivers/win32-download.js'
export * from './drivers/darwin-download.js'
export * from './ipc.js'
