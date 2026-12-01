import type { ToolDomainRegistration, ToolRuntimeCoreContext } from '../../core/domain-types.js'
import { UntrustedWorkerHost } from '../../core/untrusted-worker-host.js'
import type { ArchiveDomainDriver } from './driver.js'
import { HybridArchiveDriver } from './drivers/hybrid-archive.js'
import { createArchiveDomainRegistration } from './ipc.js'

export interface CreateArchiveDomainOptions {
  readonly driver?: ArchiveDomainDriver
  readonly workerHost?: UntrustedWorkerHost
}

/** 装配归档能力域（共享不受信隔离进程 + 可选 7zz 扩展） */
export function createArchiveDomain(
  core: ToolRuntimeCoreContext,
  options: CreateArchiveDomainOptions = {}
): ToolDomainRegistration {
  const ownsWorker = !options.workerHost && !options.driver
  const workerHost = options.workerHost ?? (ownsWorker ? new UntrustedWorkerHost() : undefined)
  const driver: ArchiveDomainDriver =
    options.driver ??
    new HybridArchiveDriver({
      platform: core.platform,
      commonLibs: core.commonLibs,
      processRunner: core.processRunner,
      workerHost: workerHost!,
      ownsWorkerHost: ownsWorker
    })
  return createArchiveDomainRegistration(core, driver)
}

export * from './driver.js'
export * from './policy.js'
export * from './drivers/hybrid-archive.js'
export * from './ipc.js'
