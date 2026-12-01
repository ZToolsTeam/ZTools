import type { ToolPathSlot, ToolTaskId } from '../common.js'

/**
 * 归档能力域平台无关原语契约（archive.list / archive.extract / archive.create）
 * 严禁暴露任何具体第三方引擎名称、可执行文件名或 CLI 方言参数。
 */

export const ARCHIVE_DOMAIN_ID = 'archive' as const

export const ARCHIVE_PRIMITIVE_IDS = {
  list: 'archive.list',
  extract: 'archive.extract',
  create: 'archive.create'
} as const

export type ArchivePrimitiveId = (typeof ARCHIVE_PRIMITIVE_IDS)[keyof typeof ARCHIVE_PRIMITIVE_IDS]

export const ARCHIVE_IPC_METHODS = [
  'tool_archive_list',
  'tool_archive_extract',
  'tool_archive_create'
] as const

export type ArchiveIpcMethod = (typeof ARCHIVE_IPC_METHODS)[number]

export type ArchiveFormat = 'zip' | '7z' | 'rar' | 'tar' | 'unknown'
export type ArchiveCreateFormat = 'zip' | '7z' | 'tar'

export interface ArchiveListRequest {
  readonly archive: ToolPathSlot
  readonly password?: string
}

export interface ArchiveEntryItem {
  readonly path: string
  readonly sizeBytes: number
  readonly compressedBytes: number
  readonly isDirectory: boolean
  readonly encrypted: boolean
  readonly mtimeMs?: number
}

export interface ArchiveListResponse {
  readonly format: ArchiveFormat
  readonly encrypted: boolean
  readonly totalEntries: number
  readonly totalUncompressedBytes: number
  readonly entries: readonly ArchiveEntryItem[]
}

export interface ArchiveExtractRequest {
  readonly taskId?: ToolTaskId
  readonly archive: ToolPathSlot
  readonly outputDir: ToolPathSlot
  readonly password?: string
  readonly overwrite?: boolean
  readonly entries?: readonly string[]
}

export interface ArchiveExtractResponse {
  readonly taskId: ToolTaskId
  readonly extractedCount: number
  readonly totalBytes: number
  readonly outputDir: string
}

export interface ArchiveManifestJsonOption {
  readonly fileName: string
  readonly content: string
}

export interface ArchiveCreateRequest {
  readonly taskId?: ToolTaskId
  readonly inputs: readonly ToolPathSlot[]
  readonly output: ToolPathSlot
  readonly format?: ArchiveCreateFormat
  readonly compressionLevel?: number
  readonly password?: string
  readonly overwrite?: boolean
  readonly excludeSensitive?: boolean
  readonly manifestJson?: ArchiveManifestJsonOption
}

export interface ArchiveCreateResponse {
  readonly taskId: ToolTaskId
  readonly outputBytes: number
  readonly entryCount: number
  readonly format: string
}
