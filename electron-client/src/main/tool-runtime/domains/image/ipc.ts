import type { CallerIdentity } from '../../../../contracts/capabilities.js'
import {
  IMAGE_DOMAIN_ID,
  IMAGE_PRIMITIVE_IDS,
  type ImageInspectResponse,
  type ImagePrimitiveId,
  type ImageProcessResponse
} from '../../../../contracts/tool-runtime/domains/image.js'
import type { ToolPrimitiveId } from '../../../../contracts/tool-runtime/registry.js'
import {
  enforceToolRuntimePermission,
  type ToolDomainRegistration,
  type ToolRuntimeCoreContext
} from '../../core/domain-types.js'
import type { ImageDomainDriver } from './driver.js'
import { validateImageInspectRequest, validateImageProcessRequest } from './policy.js'

function assertImagePrimitive(primitiveId: ToolPrimitiveId): ImagePrimitiveId {
  if (primitiveId === IMAGE_PRIMITIVE_IDS.inspect || primitiveId === IMAGE_PRIMITIVE_IDS.process) {
    return primitiveId
  }
  throw new Error(`Unsupported image primitiveId: ${primitiveId}`)
}

/** 装配图像能力域 IPC 处理器与域级元数据清单 */
export function createImageDomainRegistration(
  core: ToolRuntimeCoreContext,
  driver: ImageDomainDriver
): ToolDomainRegistration {
  const handleInspect = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<ImageInspectResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'media.read', core.manifests)
    const validated = validateImageInspectRequest(params)
    const resolvedSlots = await core.pathGuard.resolveSlots(validated.inputs, caller, {
      access: 'read',
      expectKind: 'file',
      allowMissing: false
    })
    const files = resolvedSlots.map((slot) => ({
      path: slot.resolvedPath,
      displayName: slot.displayName,
      sizeBytes: slot.sizeBytes ?? 0
    }))

    return core.tasks.runManagedTask(
      {
        primitiveId: IMAGE_PRIMITIVE_IDS.inspect,
        caller,
        upstreamSignal: signal,
        autoCompleteIfProgressed: true
      },
      async ({ task, emitProgress }) =>
        core.limiter.run(auth.pluginKey, task.signal, async () => {
          const items = await driver.inspect(files, {
            signal: task.signal,
            onProgress: emitProgress,
            onToolUsed: (toolId) => {
              if (auth.pluginId) core.commonLibs.recordLease(toolId, auth.pluginId)
            }
          })
          return { items }
        })
    )
  }

  const handleProcess = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<ImageProcessResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'media.process', core.manifests)
    const validated = validateImageProcessRequest(params)
    const resolvedInput = await core.pathGuard.resolveSlot(validated.input, caller, {
      access: 'read',
      expectKind: 'file',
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
        primitiveId: IMAGE_PRIMITIVE_IDS.process,
        caller,
        upstreamSignal: signal
      },
      async ({ task, emitProgress }) =>
        core.limiter.run(auth.pluginKey, task.signal, async () =>
          driver.process(
            {
              taskId: task.taskId,
              inputPath: resolvedInput.resolvedPath,
              outputPath: resolvedOutput.resolvedPath,
              overwrite: validated.overwrite === true,
              ...(validated.format !== undefined ? { format: validated.format } : {}),
              ...(validated.quality !== undefined ? { quality: validated.quality } : {}),
              ...(validated.width !== undefined ? { width: validated.width } : {}),
              ...(validated.height !== undefined ? { height: validated.height } : {}),
              ...(validated.keepAspectRatio !== undefined
                ? { keepAspectRatio: validated.keepAspectRatio }
                : {}),
              ...(validated.crop !== undefined ? { crop: validated.crop } : {}),
              ...(validated.rotate !== undefined ? { rotate: validated.rotate } : {}),
              ...(validated.flip !== undefined ? { flip: validated.flip } : {}),
              stripExif: validated.stripExif === true,
              ...(validated.borderRadiusPx !== undefined ? { borderRadiusPx: validated.borderRadiusPx } : {}),
              ...(validated.paddingPx !== undefined ? { paddingPx: validated.paddingPx } : {}),
              ...(validated.backgroundColor !== undefined
                ? { backgroundColor: validated.backgroundColor }
                : {}),
              ...(validated.watermarkText !== undefined ? { watermarkText: validated.watermarkText } : {}),
              ...(validated.watermarkOpacity !== undefined
                ? { watermarkOpacity: validated.watermarkOpacity }
                : {}),
              toBase64: validated.toBase64 === true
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
    domain: IMAGE_DOMAIN_ID,
    primitiveIds: [IMAGE_PRIMITIVE_IDS.inspect, IMAGE_PRIMITIVE_IDS.process],
    handlers: {
      tool_image_inspect: handleInspect,
      tool_image_process: handleProcess
    },
    getCapabilityStatus: (primitiveId) => driver.getCapabilityStatus(assertImagePrimitive(primitiveId)),
    ensureCapability: (primitiveId, signal, onProgress) =>
      driver.ensureCapability(assertImagePrimitive(primitiveId), signal, onProgress),
    getOptionalExtensions: (primitiveId) =>
      driver.getOptionalExtensions(assertImagePrimitive(primitiveId)),
    getStaticToolIds: (primitiveId) => driver.getStaticToolIds(assertImagePrimitive(primitiveId)),
    ...(driver.stop ? { stop: () => driver.stop?.() } : {})
  }
}
