import type { CallerIdentity } from '../../../../contracts/capabilities.js'
import { TOOL_RUNTIME_ERROR_CODES } from '../../../../contracts/tool-runtime/common.js'
import {
  MEDIA_CAPTURE_CURSOR_EFFECTS_EXTENSION,
  MEDIA_DOMAIN_ID,
  MEDIA_PRIMITIVE_IDS,
  type MediaCapturePauseResumeResponse,
  type MediaCaptureSourcesResponse,
  type MediaCaptureStartResponse,
  type MediaCaptureStatusResponse,
  type MediaCaptureStopResponse,
  type MediaPrimitiveId,
  type MediaProbeResponse,
  type MediaTranscodeResponse
} from '../../../../contracts/tool-runtime/domains/media.js'
import type { ToolPrimitiveId } from '../../../../contracts/tool-runtime/registry.js'
import {
  enforceToolRuntimePermission,
  type ToolDomainRegistration,
  type ToolRuntimeCoreContext
} from '../../core/domain-types.js'
import { createToolRuntimeError } from '../../core/errors.js'
import {
  MediaCaptureSessionManager,
  type MediaCaptureAdapter,
  type MediaCaptureSessionManagerOptions,
  type MediaCaptureUiPort
} from './capture.js'
import type { MediaDomainDriver, ResolvedMediaTranscodeJob } from './driver.js'
import {
  validateMediaCapturePauseResumeRequest,
  validateMediaCaptureSourcesRequest,
  validateMediaCaptureStartRequest,
  validateMediaCaptureStatusRequest,
  validateMediaCaptureStopRequest,
  validateMediaProbeRequest,
  validateMediaTranscodeRequest
} from './policy.js'

function assertMediaPrimitive(primitiveId: ToolPrimitiveId): MediaPrimitiveId {
  if (
    primitiveId === MEDIA_PRIMITIVE_IDS.probe ||
    primitiveId === MEDIA_PRIMITIVE_IDS.transcode ||
    primitiveId === MEDIA_PRIMITIVE_IDS.capture
  ) {
    return primitiveId
  }
  throw new Error(`Unsupported media primitiveId: ${primitiveId}`)
}

async function enforceCapturePermission(
  caller: CallerIdentity,
  manifests: ToolRuntimeCoreContext['manifests']
): Promise<{ readonly pluginKey: string; readonly pluginId?: string }> {
  try {
    return await enforceToolRuntimePermission(caller, 'screen', manifests)
  } catch (screenErr) {
    try {
      return await enforceToolRuntimePermission(caller, 'media.process', manifests)
    } catch {
      throw screenErr
    }
  }
}

/** 装配媒体能力域 IPC 处理器与域级元数据清单 */
export function createMediaDomainRegistration(
  core: ToolRuntimeCoreContext,
  driver: MediaDomainDriver,
  captureAdapter?: MediaCaptureAdapter,
  captureUi?: MediaCaptureUiPort,
  captureOptions?: MediaCaptureSessionManagerOptions
): ToolDomainRegistration {
  const captureManager = new MediaCaptureSessionManager(
    core,
    driver,
    captureAdapter,
    captureUi,
    captureOptions
  )

  const handleProbe = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<MediaProbeResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'media.read', core.manifests)
    const validated = validateMediaProbeRequest(params)
    const resolvedSlots = await core.pathGuard.resolveSlots(validated.inputs, caller, {
      access: 'read',
      expectKind: 'file',
      allowMissing: false
    })
    const probeFiles = resolvedSlots.map((slot) => ({
      path: slot.resolvedPath,
      displayName: slot.displayName,
      sizeBytes: slot.sizeBytes ?? 0
    }))

    return core.tasks.runManagedTask(
      {
        primitiveId: MEDIA_PRIMITIVE_IDS.probe,
        caller,
        upstreamSignal: signal,
        autoCompleteIfProgressed: true
      },
      async ({ task, emitProgress }) =>
        core.limiter.run(auth.pluginKey, task.signal, async () => {
          const items = await driver.probe(probeFiles, {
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

  const handleTranscodeRun = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<MediaTranscodeResponse> => {
    const auth = await enforceToolRuntimePermission(caller, 'media.process', core.manifests)
    const validated = validateMediaTranscodeRequest(params)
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
    const resolvedWatermarkImage = validated.watermark
      ? await core.pathGuard.resolveSlot(validated.watermark.imageSlot, caller, {
          access: 'read',
          expectKind: 'file',
          allowMissing: false
        })
      : undefined

    return core.tasks.runManagedTask(
      {
        ...(validated.taskId !== undefined ? { requestedTaskId: validated.taskId } : {}),
        primitiveId: MEDIA_PRIMITIVE_IDS.transcode,
        caller,
        upstreamSignal: signal
      },
      async ({ task, emitProgress }) => {
        const job: ResolvedMediaTranscodeJob = {
          taskId: task.taskId,
          inputPath: resolvedInput.resolvedPath,
          outputPath: resolvedOutput.resolvedPath,
          overwrite: validated.overwrite === true,
          container: validated.container,
          ...(validated.videoCodec !== undefined ? { videoCodec: validated.videoCodec } : {}),
          ...(validated.audioCodec !== undefined ? { audioCodec: validated.audioCodec } : {}),
          ...(validated.videoBitrateKbps !== undefined ? { videoBitrateKbps: validated.videoBitrateKbps } : {}),
          ...(validated.audioBitrateKbps !== undefined ? { audioBitrateKbps: validated.audioBitrateKbps } : {}),
          ...(validated.frameRate !== undefined ? { frameRate: validated.frameRate } : {}),
          ...(validated.audioSampleRateHz !== undefined ? { audioSampleRateHz: validated.audioSampleRateHz } : {}),
          ...(validated.audioChannels !== undefined ? { audioChannels: validated.audioChannels } : {}),
          extractAudioOnly: validated.extractAudioOnly === true,
          stripAudio: validated.stripAudio === true,
          ...(validated.scale !== undefined ? { scale: validated.scale } : {}),
          ...(validated.trim !== undefined ? { trim: validated.trim } : {}),
          ...(validated.watermark && resolvedWatermarkImage
            ? {
                watermark: {
                  imagePath: resolvedWatermarkImage.resolvedPath,
                  position: validated.watermark.position,
                  ...(validated.watermark.opacity !== undefined ? { opacity: validated.watermark.opacity } : {}),
                  ...(validated.watermark.marginPx !== undefined ? { marginPx: validated.watermark.marginPx } : {})
                }
              }
            : {}),
          ...(validated.crop !== undefined ? { crop: validated.crop } : {}),
          ...(validated.rotate !== undefined ? { rotate: validated.rotate } : {}),
          ...(validated.flip !== undefined ? { flip: validated.flip } : {}),
          ...(validated.speedFactor !== undefined ? { speedFactor: validated.speedFactor } : {}),
          ...(validated.audioGainDb !== undefined ? { audioGainDb: validated.audioGainDb } : {}),
          ...(validated.audioFade !== undefined ? { audioFade: validated.audioFade } : {})
        }

        return core.limiter.run(auth.pluginKey, task.signal, async () =>
          driver.transcode(job, {
            signal: task.signal,
            onProgress: emitProgress,
            onToolUsed: (toolId) => {
              if (auth.pluginId) core.commonLibs.recordLease(toolId, auth.pluginId)
            }
          })
        )
      }
    )
  }

  const handleCaptureSources = async (
    params: unknown,
    caller: CallerIdentity
  ): Promise<MediaCaptureSourcesResponse> => {
    await enforceCapturePermission(caller, core.manifests)
    const validated = validateMediaCaptureSourcesRequest(params)
    const sources = await captureManager.listSources(validated)
    return { sources }
  }

  const handleCaptureStart = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<MediaCaptureStartResponse> => {
    const auth = await enforceCapturePermission(caller, core.manifests)
    const validated = validateMediaCaptureStartRequest(params)
    const resolvedOutput = await core.pathGuard.resolveSlot(validated.output, caller, {
      access: 'write',
      expectKind: 'file',
      allowMissing: true
    })
    return captureManager.start(
      {
        taskId: validated.taskId ?? `capture_${Date.now()}`,
        ...(validated.sourceId !== undefined ? { sourceId: validated.sourceId } : {}),
        mode: validated.mode,
        outputPath: resolvedOutput.resolvedPath,
        overwrite: validated.overwrite === true,
        container: validated.container ?? 'mp4',
        ...(validated.frameRate !== undefined ? { frameRate: validated.frameRate } : {}),
        includeSystemAudio: validated.includeSystemAudio === true,
        includeMicrophone: validated.includeMicrophone === true,
        showCursor: validated.showCursor !== false,
        ...(validated.region !== undefined ? { region: validated.region } : {}),
        ...(validated.controls !== undefined ? { controls: validated.controls } : {}),
        ...(validated.cursorEffects !== undefined ? { cursorEffects: validated.cursorEffects } : {})
      },
      caller,
      auth,
      signal
    )
  }

  const handleCaptureStop = async (
    params: unknown,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<MediaCaptureStopResponse> => {
    await enforceCapturePermission(caller, core.manifests)
    const validated = validateMediaCaptureStopRequest(params)
    return captureManager.stop(validated.taskId, caller, signal)
  }

  const handleCapturePause = async (
    params: unknown,
    caller: CallerIdentity
  ): Promise<MediaCapturePauseResumeResponse> => {
    await enforceCapturePermission(caller, core.manifests)
    const validated = validateMediaCapturePauseResumeRequest(params)
    return captureManager.pause(validated.taskId, caller)
  }

  const handleCaptureResume = async (
    params: unknown,
    caller: CallerIdentity
  ): Promise<MediaCapturePauseResumeResponse> => {
    await enforceCapturePermission(caller, core.manifests)
    const validated = validateMediaCapturePauseResumeRequest(params)
    return captureManager.resume(validated.taskId, caller)
  }

  const handleCaptureStatus = async (
    params: unknown,
    caller: CallerIdentity
  ): Promise<MediaCaptureStatusResponse> => {
    await enforceCapturePermission(caller, core.manifests)
    const validated = validateMediaCaptureStatusRequest(params)
    return captureManager.getStatus(validated, caller)
  }

  const isDesktopSupported = core.platform === 'win32' || core.platform === 'darwin'

  return {
    domain: MEDIA_DOMAIN_ID,
    primitiveIds: [
      MEDIA_PRIMITIVE_IDS.probe,
      MEDIA_PRIMITIVE_IDS.transcode,
      MEDIA_PRIMITIVE_IDS.capture
    ],
    handlers: {
      tool_media_probe: handleProbe,
      tool_media_transcode_run: handleTranscodeRun,
      tool_media_capture_sources: handleCaptureSources,
      tool_media_capture_start: handleCaptureStart,
      tool_media_capture_stop: handleCaptureStop,
      tool_media_capture_pause: handleCapturePause,
      tool_media_capture_resume: handleCaptureResume,
      tool_media_capture_status: handleCaptureStatus
    },
    getCapabilityStatus: async (primitiveId) => {
      const prim = assertMediaPrimitive(primitiveId)
      if (prim === MEDIA_PRIMITIVE_IDS.capture) {
        return isDesktopSupported ? 'ready' : 'unsupported'
      }
      return driver.getCapabilityStatus(prim)
    },
    ensureCapability: async (primitiveId, signal, onProgress) => {
      const prim = assertMediaPrimitive(primitiveId)
      if (prim === MEDIA_PRIMITIVE_IDS.capture) {
        if (!isDesktopSupported) {
          throw createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
            `Primitive "media.capture" is not supported on platform "${core.platform}"`,
            { primitiveId: 'media.capture' }
          )
        }
        return { status: 'ready', provisioned: false }
      }
      return driver.ensureCapability(prim, signal, onProgress)
    },
    getOptionalExtensions: (primitiveId) => {
      const prim = assertMediaPrimitive(primitiveId)
      if (prim === MEDIA_PRIMITIVE_IDS.capture) {
        if (!isDesktopSupported) return []
        const extensions = ['interactive', 'pause']
        if (captureManager.supportsCursorEffects()) {
          extensions.push(MEDIA_CAPTURE_CURSOR_EFFECTS_EXTENSION)
        }
        return extensions
      }
      return driver.getOptionalExtensions?.(prim) ?? []
    },
    getStaticToolIds: (primitiveId) => {
      const prim = assertMediaPrimitive(primitiveId)
      if (prim === MEDIA_PRIMITIVE_IDS.capture) {
        return driver.getStaticToolIds(MEDIA_PRIMITIVE_IDS.transcode)
      }
      return driver.getStaticToolIds(prim)
    },
    stop: async () => {
      await captureManager.stopAll()
      await driver.stop?.()
    }
  }
}
