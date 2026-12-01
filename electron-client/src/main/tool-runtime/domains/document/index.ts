import type { ToolDomainRegistration, ToolRuntimeCoreContext } from '../../core/domain-types.js'
import { UntrustedWorkerHost } from '../../core/untrusted-worker-host.js'
import type { DocumentDomainDriver } from './driver.js'
import { HybridDocumentDriver } from './drivers/hybrid-document.js'
import { createDocumentDomainRegistration } from './ipc.js'

export interface CreateDocumentDomainOptions {
  readonly driver?: DocumentDomainDriver
  readonly workerHost?: UntrustedWorkerHost
}

/** 装配文档能力域（隔离进程 PDF 解析/多图合成 + 可选 qpdf 变换扩展） */
export function createDocumentDomain(
  core: ToolRuntimeCoreContext,
  options: CreateDocumentDomainOptions = {}
): ToolDomainRegistration {
  const ownsWorker = !options.workerHost && !options.driver
  const workerHost = options.workerHost ?? (ownsWorker ? new UntrustedWorkerHost() : undefined)
  const driver: DocumentDomainDriver =
    options.driver ??
    new HybridDocumentDriver({
      platform: core.platform,
      commonLibs: core.commonLibs,
      processRunner: core.processRunner,
      workerHost: workerHost!,
      ownsWorkerHost: ownsWorker
    })
  return createDocumentDomainRegistration(core, driver)
}

export * from './driver.js'
export * from './policy.js'
export * from './drivers/hybrid-document.js'
export * from './ipc.js'
