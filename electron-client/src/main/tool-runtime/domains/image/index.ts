import type { ToolDomainRegistration, ToolRuntimeCoreContext } from '../../core/domain-types.js'
import { UntrustedWorkerHost } from '../../core/untrusted-worker-host.js'
import type { ImageDomainDriver } from './driver.js'
import { HybridImageDriver } from './drivers/hybrid-image.js'
import { createImageDomainRegistration } from './ipc.js'

export interface CreateImageDomainOptions {
  readonly driver?: ImageDomainDriver
  readonly workerHost?: UntrustedWorkerHost
}

/** 装配图像能力域（隔离进程解析/EXIF 剥离 + 可选 media-toolkit 扩展） */
export function createImageDomain(
  core: ToolRuntimeCoreContext,
  options: CreateImageDomainOptions = {}
): ToolDomainRegistration {
  const ownsWorker = !options.workerHost && !options.driver
  const workerHost = options.workerHost ?? (ownsWorker ? new UntrustedWorkerHost() : undefined)
  const driver: ImageDomainDriver =
    options.driver ??
    new HybridImageDriver({
      platform: core.platform,
      commonLibs: core.commonLibs,
      processRunner: core.processRunner,
      workerHost: workerHost!,
      ownsWorkerHost: ownsWorker
    })
  return createImageDomainRegistration(core, driver)
}

export * from './driver.js'
export * from './policy.js'
export * from './drivers/hybrid-image.js'
export * from './ipc.js'
