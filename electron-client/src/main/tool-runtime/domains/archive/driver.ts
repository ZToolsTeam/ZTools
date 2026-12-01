import type { ToolCapabilityStatus } from '../../../../contracts/tool-runtime/common.js'
import type {
  ArchiveCreateFormat,
  ArchiveCreateResponse,
  ArchiveExtractResponse,
  ArchiveListResponse,
  ArchiveManifestJsonOption,
  ArchivePrimitiveId
} from '../../../../contracts/tool-runtime/domains/archive.js'
import type { ToolTaskProgressPayload } from '../../core/task-manager.js'

export interface ResolvedArchiveListJob {
  readonly archivePath: string
  readonly password?: string
}

export interface ResolvedArchiveExtractJob {
  readonly taskId: string
  readonly archivePath: string
  readonly outputDir: string
  readonly password?: string
  readonly overwrite: boolean
  readonly entries?: readonly string[]
}

export interface ResolvedArchiveCreateJob {
  readonly taskId: string
  readonly inputPaths: readonly string[]
  readonly outputPath: string
  readonly format: ArchiveCreateFormat
  readonly compressionLevel?: number
  readonly password?: string
  readonly overwrite: boolean
  readonly excludeSensitive: boolean
  readonly manifestJson?: ArchiveManifestJsonOption
}

export interface ArchiveDriverExecutionContext {
  readonly signal: AbortSignal
  readonly onProgress?: (payload: ToolTaskProgressPayload) => void
  readonly onToolUsed?: (toolId: string) => void
}

/** 归档能力域统一驱动接口（屏蔽内置隔离 ZIP 与可选 7zz 扩展差异） */
export interface ArchiveDomainDriver {
  getCapabilityStatus(primitiveId: ArchivePrimitiveId): Promise<ToolCapabilityStatus>
  ensureCapability(
    primitiveId: ArchivePrimitiveId,
    signal?: AbortSignal,
    onProgress?: (payload: ToolTaskProgressPayload) => void
  ): Promise<{ readonly status: ToolCapabilityStatus; readonly provisioned: boolean }>
  getStaticToolIds(primitiveId: ArchivePrimitiveId): readonly string[]
  getOptionalExtensions(primitiveId: ArchivePrimitiveId): readonly string[]
  list(job: ResolvedArchiveListJob, context: ArchiveDriverExecutionContext): Promise<ArchiveListResponse>
  extract(
    job: ResolvedArchiveExtractJob,
    context: ArchiveDriverExecutionContext
  ): Promise<ArchiveExtractResponse>
  create(
    job: ResolvedArchiveCreateJob,
    context: ArchiveDriverExecutionContext
  ): Promise<ArchiveCreateResponse>
  stop?(): Promise<void> | void
}
