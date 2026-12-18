import { setTimeout as delay } from 'node:timers/promises'
import type { ScreenRectangle } from '../../services/screen-service.js'

export interface InspectableCaptureImage {
  isEmpty?: () => boolean
  getSize(): { width: number; height: number }
  toBitmap?: () => Buffer
}

export interface CaptureBitmapInspection {
  readonly isEmpty: boolean
  readonly width: number
  readonly height: number
  readonly sampledPixels: number
  readonly nonZeroPixels: number
  readonly nonBlackPixels: number
  readonly maxChannel: number
  readonly allBlack: boolean
}

export interface DesktopCaptureSourceLike {
  readonly display_id: string
  readonly thumbnail: InspectableCaptureImage
}

export interface DesktopCaptureDisplayLike {
  readonly id: number
  readonly bounds: ScreenRectangle
  readonly scaleFactor: number
}

const MAX_SAMPLE_POINTS = 1024

/**
 * 快速抽样检查 Electron NativeImage 是否为全黑帧（R=G=B=0）。
 * 仅在存在真实位图缓冲区且所有采样点 RGB 均严格为 0 时判定为 allBlack，避免误伤深色主题或暗色壁纸；
 * 对于单测桩对象（未实现 toBitmap）安全降级为非黑帧。
 */
export function inspectCaptureImage(image: InspectableCaptureImage | undefined): CaptureBitmapInspection {
  if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) {
    return {
      isEmpty: true,
      width: 0,
      height: 0,
      sampledPixels: 0,
      nonZeroPixels: 0,
      nonBlackPixels: 0,
      maxChannel: 0,
      allBlack: true
    }
  }

  const size = image.getSize()
  if (typeof image.toBitmap !== 'function') {
    return {
      isEmpty: false,
      width: size.width,
      height: size.height,
      sampledPixels: 0,
      nonZeroPixels: 0,
      nonBlackPixels: 0,
      maxChannel: 255,
      allBlack: false
    }
  }

  let buf: Buffer
  try {
    buf = image.toBitmap()
  } catch (err) {
    console.warn('[CaptureDiag] 读取 NativeImage 位图抽样失败:', err instanceof Error ? err.message : String(err))
    return {
      isEmpty: false,
      width: size.width,
      height: size.height,
      sampledPixels: 0,
      nonZeroPixels: 0,
      nonBlackPixels: 0,
      maxChannel: 255,
      allBlack: false
    }
  }

  const totalPixels = Math.floor(buf.length / 4)
  if (totalPixels < 1) {
    return {
      isEmpty: true,
      width: size.width,
      height: size.height,
      sampledPixels: 0,
      nonZeroPixels: 0,
      nonBlackPixels: 0,
      maxChannel: 0,
      allBlack: true
    }
  }

  const pixelStep = Math.max(1, Math.floor(totalPixels / MAX_SAMPLE_POINTS))
  let sampledPixels = 0
  let nonZeroPixels = 0
  let nonBlackPixels = 0
  let maxChannel = 0

  for (let px = 0; px < totalPixels; px += pixelStep) {
    const off = px * 4
    const c0 = buf[off] ?? 0
    const c1 = buf[off + 1] ?? 0
    const c2 = buf[off + 2] ?? 0
    const localMax = Math.max(c0, c1, c2)
    sampledPixels += 1
    if (localMax > maxChannel) maxChannel = localMax
    if (localMax > 0) nonZeroPixels += 1
    if (localMax > 2) nonBlackPixels += 1
  }

  return {
    isEmpty: false,
    width: size.width,
    height: size.height,
    sampledPixels,
    nonZeroPixels,
    nonBlackPixels,
    maxChannel,
    allBlack: sampledPixels > 0 && nonZeroPixels === 0
  }
}

export function matchDesktopSourceForDisplay<T extends DesktopCaptureSourceLike>(
  sources: readonly T[],
  display: DesktopCaptureDisplayLike,
  totalDisplays: number
): T | undefined {
  const matches = sources.filter(src => src.display_id === String(display.id))
  if (matches.length === 1) return matches[0]
  if (sources.length === 1 && totalDisplays === 1) return sources[0]
  return undefined
}

export interface DesktopCapturerRetryOptions<T extends DesktopCaptureSourceLike> {
  readonly scopeLabel: string
  readonly displays: readonly DesktopCaptureDisplayLike[]
  readonly thumbnailSize: { width: number; height: number }
  readonly getSources: (size: { width: number; height: number }) => Promise<readonly T[]>
  readonly signal?: AbortSignal | undefined
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
}

export interface DesktopCapturerRetryResult<T extends DesktopCaptureSourceLike> {
  readonly sources: readonly T[]
  readonly matchedByDisplayId: ReadonlyMap<number, { source: T; inspection: CaptureBitmapInspection }>
  readonly attempts: number
  readonly hadBlackFrame: boolean
}

/**
 * 封装 Electron desktopCapturer.getSources 的首帧全黑检测与重试机制。
 * Windows 下 Chromium WGC / DXGI 冷启动时首次 getSources 可能返回全黑缩略图，
 * 检测到任意显示器为全黑帧时短暂等待后重试，尽量确保首屏抓取到真实画面。
 */
export async function captureDesktopSourcesWithBlackFrameRetry<T extends DesktopCaptureSourceLike>(
  options: DesktopCapturerRetryOptions<T>
): Promise<DesktopCapturerRetryResult<T>> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const retryDelayMs = Math.max(10, options.retryDelayMs ?? 80)

  let lastSources: readonly T[] = []
  let lastMatched = new Map<number, { source: T; inspection: CaptureBitmapInspection }>()
  let hadBlackFrame = false

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal?.aborted) {
      const err = new Error('Desktop capture aborted')
      err.name = 'AbortError'
      throw err
    }

    const sources = await options.getSources(options.thumbnailSize)
    const matched = new Map<number, { source: T; inspection: CaptureBitmapInspection }>()
    let anyBlack = false
    const summaryParts: string[] = []

    for (const display of options.displays) {
      const source = matchDesktopSourceForDisplay(sources, display, options.displays.length)
      if (!source || (typeof source.thumbnail.isEmpty === 'function' && source.thumbnail.isEmpty())) {
        summaryParts.push(`display=${display.id}:missing_or_empty`)
        continue
      }
      const inspection = inspectCaptureImage(source.thumbnail)
      matched.set(display.id, { source, inspection })
      if (inspection.allBlack) {
        anyBlack = true
        hadBlackFrame = true
      }
      summaryParts.push(
        `display=${display.id}:${inspection.width}x${inspection.height},allBlack=${inspection.allBlack},maxChan=${inspection.maxChannel}`
      )
    }

    lastSources = sources
    lastMatched = matched

    if (!anyBlack || attempt >= maxAttempts) {
      if (anyBlack) {
        console.warn(
          `[${options.scopeLabel}] desktopCapturer 第 ${attempt}/${maxAttempts} 次仍存在全黑帧（可能桌面本身全黑或受 DRM 保护）: ${summaryParts.join(' | ')}`
        )
      } else if (hadBlackFrame) {
        console.info(
          `[${options.scopeLabel}] desktopCapturer 第 ${attempt}/${maxAttempts} 次重试已恢复非黑画面: ${summaryParts.join(' | ')}`
        )
      }
      return {
        sources,
        matchedByDisplayId: matched,
        attempts: attempt,
        hadBlackFrame
      }
    }

    console.warn(
      `[${options.scopeLabel}] desktopCapturer 第 ${attempt}/${maxAttempts} 次检测到全黑帧，${retryDelayMs}ms 后重试: ${summaryParts.join(' | ')}`
    )
    await delay(retryDelayMs, undefined, options.signal ? { signal: options.signal } : undefined)
  }

  return {
    sources: lastSources,
    matchedByDisplayId: lastMatched,
    attempts: maxAttempts,
    hadBlackFrame
  }
}
