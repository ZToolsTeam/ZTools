import {
  TOOL_RUNTIME_ERROR_CODES,
  type ToolCapabilityStatus
} from '../../../../../contracts/tool-runtime/common.js'
import type {
  MediaPrimitiveId,
  MediaProbeItem,
  MediaStreamInfo,
  MediaTranscodeResponse
} from '../../../../../contracts/tool-runtime/domains/media.js'
import {
  ensureCommonLibExecutable,
  runWithCommonLibBinaryRecovery,
  type CommonLibsManager
} from '../../../core/commonlibs-manager.js'
import { createToolRuntimeError, isPlainObject } from '../../../core/errors.js'
import type { GuardedProcessRunner } from '../../../core/guarded-process.js'
import type { ToolTaskProgressPayload } from '../../../core/task-manager.js'
import type {
  MediaDomainDriver,
  MediaDriverExecutionContext,
  ResolvedMediaProbeFile,
  ResolvedMediaTranscodeJob
} from '../driver.js'
import { runCommonLibMediaTranscode } from './media-driver-shared.js'

export {
  buildAtempoFilters,
  buildAtomicMediaTempOutputPath,
  buildSafeMediaTranscodeArgv,
  commitAtomicMediaOutput,
  prepareAtomicMediaOutputTarget
} from './media-driver-shared.js'

/**
 * Windows 媒体能力域 Driver：
 * - 通过 CommonLibsManager 定位离线验签通过的媒体引擎工具包；
 * - 全部子进程调用经由 GuardedProcessRunner（shell: false），不直接调用底层进程模块；
 * - 第二层工具私有安全护栏：显式限定 -protocol_whitelist file、禁外部滤镜脚本、全量结构化枚举映射 argv。
 */

export const DEFAULT_WIN32_MEDIA_TOOL_ID = 'media-toolkit-7.1.0'
export const DEFAULT_WIN32_MEDIA_PROBE_REL = 'bin/ffprobe.exe'
export const DEFAULT_WIN32_MEDIA_TRANSCODE_REL = 'bin/ffmpeg.exe'

export interface Win32MediaDriverOptions {
  readonly commonLibs: CommonLibsManager
  readonly processRunner: GuardedProcessRunner
  readonly toolId?: string
  readonly probeExecRelPath?: string
  readonly transcodeExecRelPath?: string
}

function parseFrameRateFraction(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  const parts = raw.split('/')
  if (parts.length === 1) {
    const val = Number(parts[0])
    return Number.isFinite(val) && val > 0 ? Number(val.toFixed(3)) : undefined
  }
  if (parts.length === 2) {
    const num = Number(parts[0])
    const den = Number(parts[1])
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return Number((num / den).toFixed(3))
    }
  }
  return undefined
}

function parseOptionalPositiveNumber(raw: unknown): number | undefined {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
  return Number.isFinite(num) && num >= 0 ? num : undefined
}

export class Win32MediaDriver implements MediaDomainDriver {
  readonly platformName = 'windows' as const
  readonly #commonLibs: CommonLibsManager
  readonly #processRunner: GuardedProcessRunner
  readonly #toolId: string
  readonly #probeExecRelPath: string
  readonly #transcodeExecRelPath: string

  constructor(options: Win32MediaDriverOptions) {
    this.#commonLibs = options.commonLibs
    this.#processRunner = options.processRunner
    this.#toolId = options.toolId ?? DEFAULT_WIN32_MEDIA_TOOL_ID
    this.#probeExecRelPath = options.probeExecRelPath ?? DEFAULT_WIN32_MEDIA_PROBE_REL
    this.#transcodeExecRelPath = options.transcodeExecRelPath ?? DEFAULT_WIN32_MEDIA_TRANSCODE_REL
  }

  getStaticToolIds(_primitiveId: MediaPrimitiveId): readonly string[] {
    return [this.#toolId]
  }

  getOptionalExtensions(primitiveId: MediaPrimitiveId): readonly string[] {
    if (primitiveId === 'media.transcode') {
      return ['geometry', 'speed', 'audio-filters']
    }
    return []
  }

  async getCapabilityStatus(primitiveId: MediaPrimitiveId): Promise<ToolCapabilityStatus> {
    const rel = primitiveId === 'media.probe' ? this.#probeExecRelPath : this.#transcodeExecRelPath
    const ready = await this.#commonLibs.isToolReadyOffline(this.#toolId, rel)
    return ready ? 'ready' : 'needs_provisioning'
  }

  async ensureCapability(
    primitiveId: MediaPrimitiveId,
    signal?: AbortSignal,
    onProgress?: (payload: ToolTaskProgressPayload) => void
  ): Promise<{ readonly status: ToolCapabilityStatus; readonly provisioned: boolean }> {
    const rel = primitiveId === 'media.probe' ? this.#probeExecRelPath : this.#transcodeExecRelPath
    return ensureCommonLibExecutable(this.#commonLibs, this.#toolId, rel, signal, onProgress)
  }

  async probe(
    files: readonly ResolvedMediaProbeFile[],
    context: MediaDriverExecutionContext
  ): Promise<readonly MediaProbeItem[]> {
    await this.ensureCapability('media.probe', context.signal, context.onProgress)
    context.onToolUsed?.(this.#toolId)
    const releaseActive = this.#commonLibs.acquireActiveProcess(this.#toolId)

    try {
      return await runWithCommonLibBinaryRecovery(
        this.#commonLibs,
        {
          toolId: this.#toolId,
          relativeExecPath: this.#probeExecRelPath,
          primitiveId: 'media.probe',
          signal: context.signal,
          ...(context.onProgress ? { onProgress: context.onProgress } : {})
        },
        async (resolved) => {
          const items: MediaProbeItem[] = []
          for (const file of files) {
            if (context.signal.aborted) {
              throw createToolRuntimeError(
                TOOL_RUNTIME_ERROR_CODES.taskCancelled,
                'Media probe was cancelled',
                { primitiveId: 'media.probe' }
              )
            }
            const runResult = await this.#processRunner.run({
              exePath: resolved.executablePath,
              argv: [
                '-v',
                'quiet',
                '-print_format',
                'json',
                '-show_format',
                '-show_streams',
                '-protocol_whitelist',
                'file',
                '--',
                file.path
              ],
              signal: context.signal,
              timeoutMs: 30_000,
              tag: 'media.probe'
            })
            if (runResult.cancelled) {
              throw createToolRuntimeError(
                TOOL_RUNTIME_ERROR_CODES.taskCancelled,
                'Media probe was cancelled',
                { primitiveId: 'media.probe' }
              )
            }
            if (runResult.timedOut) {
              throw createToolRuntimeError(
                TOOL_RUNTIME_ERROR_CODES.executionTimeout,
                `Media probe timed out for "${file.displayName}"`,
                { primitiveId: 'media.probe', stage: 'executing', timedOut: true }
              )
            }
            if (runResult.exitCode !== 0) {
              throw createToolRuntimeError(
                TOOL_RUNTIME_ERROR_CODES.executionFailed,
                `Media probe failed for "${file.displayName}" (exitCode=${String(runResult.exitCode)})`,
                {
                  primitiveId: 'media.probe',
                  stage: 'executing',
                  exitCode: runResult.exitCode,
                  ...(runResult.stderr ? { detail: runResult.stderr } : {})
                }
              )
            }
            items.push(this.#parseProbeJson(runResult.stdout, file))
          }
          return items
        }
      )
    } finally {
      releaseActive()
    }
  }

  async transcode(
    job: ResolvedMediaTranscodeJob,
    context: MediaDriverExecutionContext
  ): Promise<MediaTranscodeResponse> {
    const startMs = Date.now()
    await this.ensureCapability('media.transcode', context.signal, context.onProgress)
    return runCommonLibMediaTranscode({
      commonLibs: this.#commonLibs,
      processRunner: this.#processRunner,
      toolId: this.#toolId,
      transcodeExecRelPath: this.#transcodeExecRelPath,
      job,
      context,
      startMs,
      tagPrefix: 'media.transcode',
      errorLabel: 'Media transcode',
      cancelledMessage: 'Media transcode task was cancelled',
      parseProgressStdout: true
    })
  }

  #parseProbeJson(rawOutput: string, file: ResolvedMediaProbeFile): MediaProbeItem {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawOutput)
    } catch {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.executionFailed,
        `Media probe returned malformed JSON for "${file.displayName}"`
      )
    }
    if (!isPlainObject(parsed)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.executionFailed,
        `Media probe returned non-object output for "${file.displayName}"`
      )
    }
    const format = isPlainObject(parsed.format) ? parsed.format : {}
    const rawStreams = Array.isArray(parsed.streams) ? parsed.streams : []
    const streams: MediaStreamInfo[] = []
    for (let i = 0; i < rawStreams.length; i += 1) {
      const s = rawStreams[i]
      if (!isPlainObject(s)) continue
      const codecType = typeof s.codec_type === 'string' ? s.codec_type : 'other'
      const kind: MediaStreamInfo['kind'] =
        codecType === 'video' || codecType === 'audio' || codecType === 'subtitle'
          ? codecType
          : 'other'
      const tags = isPlainObject(s.tags) ? s.tags : undefined
      const width = parseOptionalPositiveNumber(s.width)
      const height = parseOptionalPositiveNumber(s.height)
      const frameRate = parseFrameRateFraction(s.avg_frame_rate ?? s.r_frame_rate)
      const bitrateBps = parseOptionalPositiveNumber(s.bit_rate)
      const sampleRateHz = parseOptionalPositiveNumber(s.sample_rate)
      const channels = parseOptionalPositiveNumber(s.channels)
      const language = typeof tags?.language === 'string' ? tags.language : undefined
      streams.push({
        index: typeof s.index === 'number' && Number.isInteger(s.index) ? s.index : i,
        kind,
        ...(typeof s.codec_name === 'string' && s.codec_name ? { codec: s.codec_name } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(frameRate !== undefined ? { frameRate } : {}),
        ...(bitrateBps !== undefined ? { bitrateBps } : {}),
        ...(sampleRateHz !== undefined ? { sampleRateHz } : {}),
        ...(channels !== undefined ? { channels } : {}),
        ...(language ? { language } : {})
      })
    }

    const container =
      typeof format.format_name === 'string' && format.format_name
        ? format.format_name.split(',')[0]
        : undefined
    const durationSec = parseOptionalPositiveNumber(format.duration)
    const sizeBytes = parseOptionalPositiveNumber(format.size) ?? file.sizeBytes
    const bitrateBps = parseOptionalPositiveNumber(format.bit_rate)

    return {
      displayName: file.displayName,
      ...(container ? { container } : {}),
      ...(durationSec !== undefined ? { durationSec } : {}),
      sizeBytes,
      ...(bitrateBps !== undefined ? { bitrateBps } : {}),
      streams
    }
  }
}
