import type { CallerIdentity } from '../../../../contracts/capabilities.js'
import {
  ARCHIVE_DOMAIN_ID,
  ARCHIVE_PRIMITIVE_IDS,
  type ArchiveCreateResponse,
  type ArchiveExtractResponse,
  type ArchiveListResponse,
  type ArchivePrimitiveId
} from '../../../../contracts/tool-runtime/domains/archive.js'
import type { ToolPrimitiveId } from '../../../../contracts/tool-runtime/registry.js'
import {
  enforceToolRuntimePermission,
  type ToolDomainRegistration,
  type ToolRuntimeCoreContext
} from '../../core/domain-types.js'
import type { ArchiveDomainDriver } from './driver.js'
import {
  validateArchiveCreateRequest,
  validateArchiveExtractRequest,
  validateArchiveListRequest
} from './policy.js'

function assertArchivePrimitive(primitiveId: ToolPrimitiveId): ArchivePrimitiveId {
  if (
    primitiveId === ARCHIVE_PRIMITIVE_IDS.list ||
    primitiveId === ARCHIVE_PRIMITIVE_IDS.extract ||
    primitiveId === ARCHIVE_PRIMITIVE_IDS.create
  ) {
    return primitiveId
  }
  throw new Error(`Unsupported archive primitiveId: ${primitiveId}`)
}

/** 装配归档能力域 IPC 处理器与域级元数据清单 */
export function createArchiveDomainRegistration(
  core: ToolRuntimeCoreContext,
  driver: ArchiveDomainDriver
): ToolDomainRegistration {
  const handleList = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<ArchiveListResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'fs', core.manifests)
    const validated = validateArchiveListRequest(params)
    const resolvedArchive = await core.pathGuard.resolveSlot(validated.archive, caller, {
      access: 'read',
      expectKind: 'file',
      allowMissing: false
    })

    return core.tasks.runManagedTask(
      {
        primitiveId: ARCHIVE_PRIMITIVE_IDS.list,
        caller,
        upstreamSignal: signal,
        autoCompleteIfProgressed: true
      },
      async ({ task, emitProgress }) =>
        core.limiter.run(auth.pluginKey, task.signal, async () =>
          driver.list(
            {
              archivePath: resolvedArchive.resolvedPath,
              ...(validated.password !== undefined ? { password: validated.password } : {})
            },
            {
              signal: task.signal,
              onProgress: emitProgress,
              onToolUsed: (toolId) => {
                if (auth.pluginId) core.commonLibs.recordLease(toolId, auth.pluginId)
              }
            }
          )
        )
    )
  }

  const handleExtract = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<ArchiveExtractResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'fs', core.manifests)
    const validated = validateArchiveExtractRequest(params)
    const resolvedArchive = await core.pathGuard.resolveSlot(validated.archive, caller, {
      access: 'read',
      expectKind: 'file',
      allowMissing: false
    })
    const resolvedOutDir = await core.pathGuard.resolveSlot(validated.outputDir, caller, {
      access: 'write',
      expectKind: 'directory',
      allowMissing: true
    })

    return core.tasks.runManagedTask(
      {
        ...(validated.taskId !== undefined ? { requestedTaskId: validated.taskId } : {}),
        primitiveId: ARCHIVE_PRIMITIVE_IDS.extract,
        caller,
        upstreamSignal: signal
      },
      async ({ task, emitProgress }) =>
        core.limiter.run(auth.pluginKey, task.signal, async () =>
          driver.extract(
            {
              taskId: task.taskId,
              archivePath: resolvedArchive.resolvedPath,
              outputDir: resolvedOutDir.resolvedPath,
              ...(validated.password !== undefined ? { password: validated.password } : {}),
              overwrite: validated.overwrite === true,
              ...(validated.entries !== undefined ? { entries: validated.entries } : {})
            },
            {
              signal: task.signal,
              onProgress: emitProgress,
              onToolUsed: (toolId) => {
                if (auth.pluginId) core.commonLibs.recordLease(toolId, auth.pluginId)
              }
            }
          )
        )
    )
  }

  const handleCreate = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<ArchiveCreateResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'fs', core.manifests)
    const validated = validateArchiveCreateRequest(params)
    const resolvedInputs = await core.pathGuard.resolveSlots(validated.inputs, caller, {
      access: 'read',
      expectKind: 'any',
      allowMissing: false
    })
    const resolvedOutput = await core.pathGuard.resolveSlot(validated.output, caller, {
      access: 'write',
      expectKind: 'file',
      allowMissing: true
    })

    return core.tasks.runManagedTask(
      {
        ...(validated.taskId !== undefined ? { requestedTaskId: validated.taskId } : {}),
        primitiveId: ARCHIVE_PRIMITIVE_IDS.create,
        caller,
        upstreamSignal: signal
      },
      async ({ task, emitProgress }) =>
        core.limiter.run(auth.pluginKey, task.signal, async () =>
          driver.create(
            {
              taskId: task.taskId,
              inputPaths: resolvedInputs.map((slot) => slot.resolvedPath),
              outputPath: resolvedOutput.resolvedPath,
              format: validated.format ?? 'zip',
              ...(validated.compressionLevel !== undefined
                ? { compressionLevel: validated.compressionLevel }
                : {}),
              ...(validated.password !== undefined ? { password: validated.password } : {}),
              overwrite: validated.overwrite === true,
              excludeSensitive: validated.excludeSensitive === true,
              ...(validated.manifestJson !== undefined ? { manifestJson: validated.manifestJson } : {})
            },
            {
              signal: task.signal,
              onProgress: emitProgress,
              onToolUsed: (toolId) => {
                if (auth.pluginId) core.commonLibs.recordLease(toolId, auth.pluginId)
              }
            }
          )
        )
    )
  }

  return {
    domain: ARCHIVE_DOMAIN_ID,
    primitiveIds: [
      ARCHIVE_PRIMITIVE_IDS.list,
      ARCHIVE_PRIMITIVE_IDS.extract,
      ARCHIVE_PRIMITIVE_IDS.create
    ],
    handlers: {
      tool_archive_list: handleList,
      tool_archive_extract: handleExtract,
      tool_archive_create: handleCreate
    },
    getCapabilityStatus: (primitiveId) => driver.getCapabilityStatus(assertArchivePrimitive(primitiveId)),
    ensureCapability: (primitiveId, signal, onProgress) =>
      driver.ensureCapability(assertArchivePrimitive(primitiveId), signal, onProgress),
    getOptionalExtensions: (primitiveId) =>
      driver.getOptionalExtensions(assertArchivePrimitive(primitiveId)),
    getStaticToolIds: (primitiveId) => driver.getStaticToolIds(assertArchivePrimitive(primitiveId)),
    ...(driver.stop ? { stop: () => driver.stop?.() } : {})
  }
}
