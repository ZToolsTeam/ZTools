import fs from 'node:fs/promises'
import path from 'node:path'
import { TOOL_RUNTIME_ERROR_CODES } from '../../../../../contracts/tool-runtime/common.js'
import type {
  MediaAudioCodec,
  MediaContainerFormat,
  MediaTranscodeResponse,
  MediaVideoCodec,
  MediaWatermarkPosition
} from '../../../../../contracts/tool-runtime/domains/media.js'
import { runWithCommonLibBinaryRecovery, type CommonLibsManager } from '../../../core/commonlibs-manager.js'
import { createToolRuntimeError } from '../../../core/errors.js'
import type { GuardedProcessRunner } from '../../../core/guarded-process.js'
import type { MediaDriverExecutionContext, ResolvedMediaTranscodeJob } from '../driver.js'

/**
 * 媒体能力域跨平台（Windows / macOS）共享转码与原子输出工具模块：
 * - 统一收口安全转码 argv 构造、原子临时输出文件提交与清理；
 * - 统一收口 CommonLibs 活动进程锁、二进制丢失自愈、取消/超时/非零退出收敛与进度回报。
 */

const VIDEO_CODEC_MAP: Readonly<Record<MediaVideoCodec, string>> = {
  h264: 'libx264',
  hevc: 'libx265',
  vp9: 'libvpx-vp9',
  av1: 'libaom-av1',
  copy: 'copy'
}

const AUDIO_CODEC_MAP: Readonly<Record<MediaAudioCodec, string>> = {
  aac: 'aac',
  mp3: 'libmp3lame',
  opus: 'libopus',
  flac: 'flac',
  pcm: 'pcm_s16le',
  copy: 'copy'
}

const CONTAINER_FORMAT_MAP: Readonly<Record<MediaContainerFormat, string>> = {
  mp4: 'mp4',
  mkv: 'matroska',
  mov: 'mov',
  webm: 'webm',
  mp3: 'mp3',
  aac: 'adts',
  flac: 'flac',
  wav: 'wav',
  ogg: 'ogg',
  gif: 'gif'
}

function buildWatermarkOverlayExpression(position: MediaWatermarkPosition, marginPx: number): string {
  switch (position) {
    case 'top-left':
      return `${marginPx}:${marginPx}`
    case 'top-right':
      return `main_w-overlay_w-${marginPx}:${marginPx}`
    case 'bottom-left':
      return `${marginPx}:main_h-overlay_h-${marginPx}`
    case 'bottom-right':
      return `main_w-overlay_w-${marginPx}:main_h-overlay_h-${marginPx}`
    case 'center':
      return '(main_w-overlay_w)/2:(main_h-overlay_h)/2'
  }
}

function formatFilterNumber(val: number): string {
  return String(Number(val.toFixed(6)))
}

/** 将任意倍速因子 [0.25, 4.0] 拆分为每段严格位于 [0.5, 2.0] 的 atempo 级联滤镜 */
export function buildAtempoFilters(speedFactor: number): readonly string[] {
  if (!Number.isFinite(speedFactor) || speedFactor === 1) {
    return []
  }
  const filters: string[] = []
  let remaining = speedFactor
  while (remaining > 2.0) {
    filters.push('atempo=2')
    remaining /= 2.0
  }
  while (remaining < 0.5) {
    filters.push('atempo=0.5')
    remaining /= 0.5
  }
  if (Math.abs(remaining - 1) > 1e-6) {
    filters.push(`atempo=${formatFilterNumber(remaining)}`)
  }
  return filters
}

/** 构造同目录受控原子转码临时文件路径（保留原始扩展名，不污染目标位置原文件） */
export function buildAtomicMediaTempOutputPath(outputPath: string, taskId: string): string {
  const dir = path.dirname(outputPath)
  const base = path.basename(outputPath)
  const ext = path.extname(base)
  const safeTaskId = taskId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'task'
  return ext
    ? path.join(dir, `${base}.${safeTaskId}.ztools-tmp${ext}`)
    : path.join(dir, `${base}.${safeTaskId}.ztools-tmp`)
}

/** 转码执行前校验目标文件覆盖策略并确保输出目录存在 */
export async function prepareAtomicMediaOutputTarget(outputPath: string, overwrite: boolean): Promise<void> {
  if (!overwrite) {
    const exists = await fs.lstat(outputPath).then(() => true).catch(() => false)
    if (exists) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Output file "${path.basename(outputPath)}" already exists and overwrite is false`,
        { primitiveId: 'media.transcode', stage: 'validation' }
      )
    }
  }
  await fs.mkdir(path.dirname(outputPath), { recursive: true })
}

/** 校验临时输出非空后原子重命名替换目标文件；异常时清理临时文件且绝不破坏原文件 */
export async function commitAtomicMediaOutput(
  tempOutputPath: string,
  finalOutputPath: string,
  overwrite: boolean,
  emptyErrorMessage: string
): Promise<number> {
  const outStat = await fs.stat(tempOutputPath).catch(() => null)
  if (!outStat || !outStat.isFile() || outStat.size <= 0) {
    await fs.unlink(tempOutputPath).catch(() => undefined)
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.executionFailed,
      emptyErrorMessage,
      { primitiveId: 'media.transcode', stage: 'finalizing' }
    )
  }
  if (!overwrite) {
    const exists = await fs.lstat(finalOutputPath).then(() => true).catch(() => false)
    if (exists) {
      await fs.unlink(tempOutputPath).catch(() => undefined)
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        `Output file "${path.basename(finalOutputPath)}" already exists and overwrite is false`,
        { primitiveId: 'media.transcode', stage: 'finalizing' }
      )
    }
  }
  await fs.rename(tempOutputPath, finalOutputPath)
  return outStat.size
}

/** 基于第一层校验后的结构化作业安全构造受控转码 argv（零自由字符串透传） */
export function buildSafeMediaTranscodeArgv(job: ResolvedMediaTranscodeJob): readonly string[] {
  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-progress',
    'pipe:1',
    job.overwrite ? '-y' : '-n',
    '-protocol_whitelist',
    'file'
  ]

  if (job.trim?.startSec !== undefined) {
    args.push('-ss', String(job.trim.startSec))
  }
  args.push('-i', job.inputPath)

  if (job.watermark) {
    args.push('-protocol_whitelist', 'file', '-i', job.watermark.imagePath)
  }

  if (job.trim?.durationSec !== undefined) {
    args.push('-t', String(job.trim.durationSec))
  } else if (job.trim?.endSec !== undefined) {
    const start = job.trim.startSec ?? 0
    args.push('-t', String(Math.max(0.001, job.trim.endSec - start)))
  }

  if (job.extractAudioOnly) {
    args.push('-vn')
  } else {
    // 视频滤镜严格按顺序拼接：crop -> rotate/flip -> scale -> setpts -> overlay
    const videoFilters: string[] = []
    if (job.crop !== undefined) {
      videoFilters.push(`crop=${job.crop.width}:${job.crop.height}:${job.crop.x}:${job.crop.y}`)
    }
    if (job.rotate === 90) {
      videoFilters.push('transpose=1')
    } else if (job.rotate === 180) {
      videoFilters.push('transpose=1,transpose=1')
    } else if (job.rotate === 270) {
      videoFilters.push('transpose=2')
    }
    if (job.flip === 'horizontal') {
      videoFilters.push('hflip')
    } else if (job.flip === 'vertical') {
      videoFilters.push('vflip')
    } else if (job.flip === 'both') {
      videoFilters.push('hflip,vflip')
    }
    if (job.scale !== undefined) {
      const w = job.scale.width ?? -2
      const h = job.scale.height ?? -2
      videoFilters.push(`scale=${w}:${h}`)
    }
    if (job.speedFactor !== undefined && job.speedFactor !== 1) {
      videoFilters.push(`setpts=PTS/${formatFilterNumber(job.speedFactor)}`)
    }

    if (job.watermark) {
      const complexFilters: string[] = []
      let baseLabel = '[0:v]'
      if (videoFilters.length > 0) {
        complexFilters.push(`${baseLabel}${videoFilters.join(',')}[v_pre]`)
        baseLabel = '[v_pre]'
      }
      const opacity = job.watermark.opacity ?? 1
      const marginPx = job.watermark.marginPx ?? 16
      const overlayPos = buildWatermarkOverlayExpression(job.watermark.position, marginPx)
      complexFilters.push(`[1:v]format=rgba,colorchannelmixer=aa=${opacity}[wm]`)
      complexFilters.push(`${baseLabel}[wm]overlay=${overlayPos}[v_out]`)
      args.push('-filter_complex', complexFilters.join(';'), '-map', '[v_out]')
      if (!job.stripAudio) {
        args.push('-map', '0:a?')
      }
    } else if (videoFilters.length > 0) {
      args.push('-vf', videoFilters.join(','))
    }

    if (job.videoCodec !== undefined) {
      args.push('-c:v', VIDEO_CODEC_MAP[job.videoCodec])
    }
    if (job.videoBitrateKbps !== undefined) {
      args.push('-b:v', `${job.videoBitrateKbps}k`)
    }
    if (job.frameRate !== undefined) {
      args.push('-r', String(job.frameRate))
    }
  }

  if (job.stripAudio) {
    args.push('-an')
  } else {
    // 音频滤镜严格按顺序拼接：volume -> atempo 级联链 -> afade
    const audioFilters: string[] = []
    if (job.audioGainDb !== undefined) {
      audioFilters.push(`volume=${formatFilterNumber(job.audioGainDb)}dB`)
    }
    if (job.speedFactor !== undefined && job.speedFactor !== 1) {
      audioFilters.push(...buildAtempoFilters(job.speedFactor))
    }
    if (job.audioFade !== undefined) {
      if (job.audioFade.fadeInSec !== undefined && job.audioFade.fadeInSec > 0) {
        audioFilters.push(`afade=t=in:st=0:d=${formatFilterNumber(job.audioFade.fadeInSec)}`)
      }
      if (
        job.audioFade.fadeOutSec !== undefined &&
        job.audioFade.fadeOutSec > 0 &&
        job.audioFade.totalDurationSec !== undefined
      ) {
        const fadeOutStart = Math.max(0, job.audioFade.totalDurationSec - job.audioFade.fadeOutSec)
        audioFilters.push(
          `afade=t=out:st=${formatFilterNumber(fadeOutStart)}:d=${formatFilterNumber(job.audioFade.fadeOutSec)}`
        )
      }
    }
    if (audioFilters.length > 0) {
      args.push('-af', audioFilters.join(','))
    }

    if (job.audioCodec !== undefined) {
      args.push('-c:a', AUDIO_CODEC_MAP[job.audioCodec])
    }
    if (job.audioBitrateKbps !== undefined) {
      args.push('-b:a', `${job.audioBitrateKbps}k`)
    }
    if (job.audioSampleRateHz !== undefined) {
      args.push('-ar', String(job.audioSampleRateHz))
    }
    if (job.audioChannels !== undefined) {
      args.push('-ac', String(job.audioChannels))
    }
  }

  args.push('-f', CONTAINER_FORMAT_MAP[job.container], '--', job.outputPath)
  return args
}

export interface RunCommonLibMediaTranscodeOptions {
  readonly commonLibs: CommonLibsManager
  readonly processRunner: GuardedProcessRunner
  readonly toolId: string
  readonly transcodeExecRelPath: string
  readonly job: ResolvedMediaTranscodeJob
  readonly context: MediaDriverExecutionContext
  readonly startMs: number
  /** 受控子进程日志标签前缀（如 `media.transcode` 或 `darwin.media.transcode`） */
  readonly tagPrefix: string
  /** 错误文案前缀（如 `Media transcode` 或 `macOS media transcode`） */
  readonly errorLabel: string
  /** 取消时的错误文案 */
  readonly cancelledMessage: string
  /** 是否解析 stdout 中 `-progress pipe:1` 输出的 `out_time_us=` 进度 */
  readonly parseProgressStdout?: boolean
}

/**
 * 执行签名媒体工具包转码并完成原子输出提交，确保失败或取消时自动清理临时文件并释放活动进程锁。
 */
export async function runCommonLibMediaTranscode(
  options: RunCommonLibMediaTranscodeOptions
): Promise<MediaTranscodeResponse> {
  const {
    commonLibs,
    processRunner,
    toolId,
    transcodeExecRelPath,
    job,
    context,
    startMs,
    tagPrefix,
    errorLabel,
    cancelledMessage,
    parseProgressStdout = false
  } = options

  context.onToolUsed?.(toolId)
  const releaseActive = commonLibs.acquireActiveProcess(toolId)

  try {
    return await runWithCommonLibBinaryRecovery(
      commonLibs,
      {
        toolId,
        relativeExecPath: transcodeExecRelPath,
        primitiveId: 'media.transcode',
        signal: context.signal,
        ...(context.onProgress ? { onProgress: context.onProgress } : {})
      },
      async (resolved) => {
        await prepareAtomicMediaOutputTarget(job.outputPath, job.overwrite)
        const tempOutputPath = buildAtomicMediaTempOutputPath(job.outputPath, job.taskId)
        await fs.unlink(tempOutputPath).catch(() => undefined)
        let committed = false

        try {
          context.onProgress?.({ phase: 'running', percent: 0 })
          const tempJob: ResolvedMediaTranscodeJob = {
            ...job,
            outputPath: tempOutputPath,
            overwrite: true
          }
          const argv = buildSafeMediaTranscodeArgv(tempJob)
          const totalDurationSec = job.trim?.durationSec
          let stdoutBuffer = ''

          const runResult = await processRunner.run({
            exePath: resolved.executablePath,
            argv,
            signal: context.signal,
            timeoutMs: 300_000,
            tag: `${tagPrefix}:${job.taskId}`,
            ...(parseProgressStdout
              ? {
                  onStdoutChunk: (chunk: string) => {
                    stdoutBuffer += chunk
                    const lines = stdoutBuffer.split(/\r?\n/)
                    stdoutBuffer = lines.pop() ?? ''
                    for (const line of lines) {
                      if (line.startsWith('out_time_us=')) {
                        const us = Number(line.slice('out_time_us='.length))
                        if (Number.isFinite(us) && us >= 0) {
                          const elapsedSec = us / 1_000_000
                          const percent =
                            totalDurationSec && totalDurationSec > 0
                              ? Math.min(99, Math.round((elapsedSec / totalDurationSec) * 100))
                              : undefined
                          context.onProgress?.({
                            phase: 'running',
                            ...(percent !== undefined ? { percent } : {})
                          })
                        }
                      }
                    }
                  }
                }
              : {})
          })

          if (runResult.cancelled) {
            context.onProgress?.({ phase: 'cancelled' })
            throw createToolRuntimeError(TOOL_RUNTIME_ERROR_CODES.taskCancelled, cancelledMessage, {
              primitiveId: 'media.transcode'
            })
          }
          if (runResult.timedOut) {
            const timeoutErr = createToolRuntimeError(
              TOOL_RUNTIME_ERROR_CODES.executionTimeout,
              `${errorLabel} timed out`,
              {
                primitiveId: 'media.transcode',
                stage: 'executing',
                timedOut: true,
                ...(runResult.stderr ? { detail: runResult.stderr } : {})
              }
            )
            context.onProgress?.({
              phase: 'failed',
              errorCode: TOOL_RUNTIME_ERROR_CODES.executionTimeout,
              retryable: true,
              userAction: 'retry',
              message: timeoutErr.message
            })
            throw timeoutErr
          }
          if (runResult.exitCode !== 0) {
            const execErr = createToolRuntimeError(
              TOOL_RUNTIME_ERROR_CODES.executionFailed,
              `${errorLabel} failed (exitCode=${String(runResult.exitCode)}): ${runResult.stderr.slice(0, 512)}`,
              {
                primitiveId: 'media.transcode',
                stage: 'executing',
                exitCode: runResult.exitCode,
                ...(runResult.stderr ? { detail: runResult.stderr } : {})
              }
            )
            context.onProgress?.({
              phase: 'failed',
              errorCode: TOOL_RUNTIME_ERROR_CODES.executionFailed,
              retryable: true,
              userAction: 'retry',
              message: execErr.message
            })
            throw execErr
          }

          context.onProgress?.({ phase: 'finalizing', percent: 99 })
          let outputBytes: number
          try {
            outputBytes = await commitAtomicMediaOutput(
              tempOutputPath,
              job.outputPath,
              job.overwrite,
              `${errorLabel} finished without producing a non-empty output file`
            )
            committed = true
          } catch (error) {
            context.onProgress?.({
              phase: 'failed',
              errorCode: TOOL_RUNTIME_ERROR_CODES.executionFailed,
              retryable: true,
              userAction: 'retry',
              message: error instanceof Error ? error.message : String(error)
            })
            throw error
          }

          context.onProgress?.({ phase: 'completed', percent: 100 })
          return {
            taskId: job.taskId,
            outputBytes,
            durationMs: Math.max(0, Date.now() - startMs),
            container: job.container
          }
        } finally {
          if (!committed) {
            await fs.unlink(tempOutputPath).catch(() => undefined)
          }
        }
      }
    )
  } finally {
    releaseActive()
  }
}
