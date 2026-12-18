import { spawn, spawnSync } from 'node:child_process'
import { app, nativeImage, screen } from 'electron'
import type { ScreenRectangle } from '../../services/screen-service.js'
import { inspectCaptureImage } from '../common/capture-diagnostics.js'
import { resolveExistingWinHelperPath } from './win-helper-path.js'

/**
 * Windows 原生色彩感知抓屏适配器（经 ztools-win-helper.exe screen-capture）：
 * - HDR / Win11 自动色彩管理（ACM）：DXGI DuplicateOutput1 FP16 scRGB + SDR 白点归一化 + SDR 无损分段 Tone Mapping；
 * - 普通 SDR 广色域/校色屏幕：mscms.dll 执行 Monitor ICC → 标准 sRGB 转换；
 * - 统一以 ZCAP 零膨胀二进制帧回传标准 sRGB PNG，避免 Base64 膨胀与隐私临时文件落盘；
 * - 异常或非交互会话（如 RDP）时自动抛错，由调用方平滑回退至 Electron desktopCapturer。
 */

export const WIN_SCREEN_CAPTURE_MAGIC = 'ZCAP'
export const MAX_WIN_CAPTURE_HEADER_BYTES = 1024 * 1024
export const MAX_WIN_CAPTURE_TOTAL_BYTES = 66 * 1024 * 1024 // 64 MiB PNG + 1 MiB header + 1 MiB 余量
export const DEFAULT_WIN_CAPTURE_TIMEOUT_MS = 6_000

const PNG_MAGIC = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] as const

export type NativeCaptureColorMode = 'sdr' | 'acm' | 'hdr'

export interface NativeCapturedDisplayRaw {
  readonly deviceName: string
  readonly physicalBounds: ScreenRectangle
  readonly pixelWidth: number
  readonly pixelHeight: number
  readonly colorMode: NativeCaptureColorMode
  readonly sdrWhiteNits: number
  readonly iccConverted: boolean
  readonly captureMethod: string
  readonly diag?: string
  readonly pngBuffer: Buffer
}

export interface NativeCaptureDisplayLike {
  readonly id: number
  readonly bounds: ScreenRectangle
  readonly scaleFactor: number
}

export interface NativeCaptureImageLike {
  isEmpty(): boolean
  getSize(scaleFactor?: number): { width: number; height: number }
  crop(rect: ScreenRectangle): NativeCaptureImageLike
  resize(options: { width: number; height: number; quality: 'best' }): NativeCaptureImageLike
  toBitmap(options?: { scaleFactor: number }): Buffer
  toPNG(): Buffer
  toDataURL(): string
}

export interface WindowsDisplaySnapshot {
  readonly displayId: number
  readonly bounds: ScreenRectangle
  readonly scaleFactor: number
  readonly pixelWidth: number
  readonly pixelHeight: number
  readonly image: NativeCaptureImageLike
  readonly pngBytes: Uint8Array
  readonly colorMode: NativeCaptureColorMode
  readonly sdrWhiteNits: number
  readonly iccConverted: boolean
  readonly captureMethod: string
  readonly diag?: string
  readonly allBlack?: boolean
  readonly maxChannel?: number
}

export interface CaptureWindowsSnapshotsDependencies {
  readonly platform?: NodeJS.Platform
  readonly resolveHelperPath?: () => string | undefined
  readonly runHelperBinary?: (
    executable: string,
    payloadJson: string,
    signal?: AbortSignal,
    timeoutMs?: number
  ) => Promise<Buffer>
  readonly getAllDisplays?: () => readonly NativeCaptureDisplayLike[]
  readonly screenToDipRect?: (physicalRect: ScreenRectangle) => ScreenRectangle
  readonly createNativeImage?: (pngBuffer: Buffer) => NativeCaptureImageLike
  readonly includeIccConversion?: boolean | undefined
  readonly timeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

function isValidRect(value: unknown): value is ScreenRectangle {
  if (!isPlainRecord(value)) return false
  const { x, y, width, height } = value
  return (
    typeof x === 'number' && Number.isFinite(x) &&
    typeof y === 'number' && Number.isFinite(y) &&
    typeof width === 'number' && Number.isFinite(width) && width > 0 &&
    typeof height === 'number' && Number.isFinite(height) && height > 0
  )
}

function normalizeColorMode(value: unknown): NativeCaptureColorMode {
  if (value === 'hdr' || value === 'acm' || value === 'sdr') return value
  return 'sdr'
}

function intersectionArea(a: ScreenRectangle, b: ScreenRectangle): number {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  if (right <= left || bottom <= top) return 0
  return (right - left) * (bottom - top)
}

function killWindowsProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        windowsHide: true,
        shell: false,
        timeout: 3_000
      })
    } catch {
      // 进程可能已先一步退出，忽略清理错误
    }
  }
}

/**
 * 解析 ztools-win-helper.exe screen-capture 输出的 ZCAP 二进制帧。
 * 严格校验魔数、头部长度、JSON 字段、偏移越界与每帧 PNG 魔数。
 */
export function parseWinScreenCaptureFrame(raw: Buffer): NativeCapturedDisplayRaw[] {
  if (!Buffer.isBuffer(raw) || raw.byteLength < 8) {
    throw new Error('Windows native screen capture returned truncated frame')
  }
  if (raw.byteLength > MAX_WIN_CAPTURE_TOTAL_BYTES) {
    throw new Error('Windows native screen capture exceeded maximum payload size')
  }
  const magic = raw.subarray(0, 4).toString('ascii')
  if (magic !== WIN_SCREEN_CAPTURE_MAGIC) {
    // 尝试提取侧车返回的错误 JSON 便于定位原因
    const text = raw.subarray(0, Math.min(raw.byteLength, 512)).toString('utf8').trim()
    throw new Error(`Windows native screen capture invalid magic (${text || 'empty'})`)
  }

  const headerLength = raw.readUInt32LE(4)
  if (headerLength < 2 || headerLength > MAX_WIN_CAPTURE_HEADER_BYTES || 8 + headerLength > raw.byteLength) {
    throw new Error(`Windows native screen capture invalid header length: ${headerLength}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw.subarray(8, 8 + headerLength).toString('utf8'))
  } catch (err) {
    throw new Error(`Windows native screen capture header JSON parse failed: ${String(err)}`)
  }
  if (!isPlainRecord(parsed) || parsed.success !== true || !Array.isArray(parsed.displays) || parsed.displays.length === 0) {
    throw new Error('Windows native screen capture header missing displays')
  }

  const payloadBase = 8 + headerLength
  const payloadAvailable = raw.byteLength - payloadBase
  const result: NativeCapturedDisplayRaw[] = []

  for (const entry of parsed.displays) {
    if (!isPlainRecord(entry)) {
      throw new Error('Windows native screen capture display entry is not an object')
    }
    const deviceName = typeof entry.deviceName === 'string' ? entry.deviceName : ''
    const pixelWidth = entry.pixelWidth
    const pixelHeight = entry.pixelHeight
    const pngOffset = entry.pngOffset
    const pngByteLength = entry.pngByteLength

    if (
      !deviceName ||
      !isValidRect(entry.physicalBounds) ||
      typeof pixelWidth !== 'number' || !Number.isSafeInteger(pixelWidth) || pixelWidth < 1 ||
      typeof pixelHeight !== 'number' || !Number.isSafeInteger(pixelHeight) || pixelHeight < 1 ||
      typeof pngOffset !== 'number' || !Number.isSafeInteger(pngOffset) || pngOffset < 0 ||
      typeof pngByteLength !== 'number' || !Number.isSafeInteger(pngByteLength) || pngByteLength < PNG_MAGIC.length ||
      pngOffset + pngByteLength > payloadAvailable
    ) {
      throw new Error('Windows native screen capture display metadata is invalid or out of bounds')
    }

    const slice = raw.subarray(payloadBase + pngOffset, payloadBase + pngOffset + pngByteLength)
    if (!hasPngMagic(slice)) {
      throw new Error(`Windows native screen capture invalid PNG magic for ${deviceName}`)
    }

    // 复制为独立 Buffer，避免所有显示器长期引用同一块整帧大内存
    const pngBuffer = Buffer.from(slice)
    const sdrWhiteNits =
      typeof entry.sdrWhiteNits === 'number' && Number.isFinite(entry.sdrWhiteNits) && entry.sdrWhiteNits > 0
        ? entry.sdrWhiteNits
        : 80

    result.push({
      deviceName,
      physicalBounds: {
        x: Math.round(entry.physicalBounds.x),
        y: Math.round(entry.physicalBounds.y),
        width: Math.round(entry.physicalBounds.width),
        height: Math.round(entry.physicalBounds.height)
      },
      pixelWidth,
      pixelHeight,
      colorMode: normalizeColorMode(entry.colorMode),
      sdrWhiteNits,
      iccConverted: entry.iccConverted === true,
      captureMethod: typeof entry.captureMethod === 'string' ? entry.captureMethod : 'unknown',
      ...(typeof entry.diag === 'string' && entry.diag ? { diag: entry.diag } : {}),
      pngBuffer
    })
  }

  return result
}

/**
 * 调用 ztools-win-helper.exe screen-capture 并收集完整二进制 stdout。
 * 支持超时与 AbortSignal 立即清理进程树，防止孤儿进程驻留。
 */
export function runWinHelperScreenCaptureBinary(
  executable: string,
  payloadJson: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_WIN_CAPTURE_TIMEOUT_MS
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('Windows native screen capture aborted')
      abortErr.name = 'AbortError'
      reject(abortErr)
      return
    }

    const child = spawn(executable, ['screen-capture'], {
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let settled = false
    let totalBytes = 0
    let stderrBytes = 0
    const chunks: Buffer[] = []
    const stderrChunks: Buffer[] = []

    const cleanup = () => {
      clearTimeout(timer)
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    const finish = (err?: Error, data?: Buffer) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve(data!)
    }

    const onAbort = () => {
      killWindowsProcessTree(child.pid)
      const abortErr = new Error('Windows native screen capture aborted')
      abortErr.name = 'AbortError'
      finish(abortErr)
    }

    const timer = setTimeout(() => {
      killWindowsProcessTree(child.pid)
      finish(new Error(`ztools-win-helper screen-capture timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.byteLength
      if (totalBytes > MAX_WIN_CAPTURE_TOTAL_BYTES) {
        killWindowsProcessTree(child.pid)
        finish(new Error('ztools-win-helper screen-capture stdout exceeded 66 MiB limit'))
        return
      }
      chunks.push(chunk)
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < 8192) {
        stderrBytes += chunk.byteLength
        stderrChunks.push(chunk)
      }
    })

    child.once('error', (err) => {
      finish(err instanceof Error ? err : new Error(String(err)))
    })

    child.once('close', (code) => {
      if (settled) return
      const stdoutBuf = Buffer.concat(chunks, totalBytes)
      if (code === 0) {
        finish(undefined, stdoutBuf)
        return
      }
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim()
      const stdoutHint = stdoutBuf.subarray(0, Math.min(stdoutBuf.byteLength, 300)).toString('utf8').trim()
      finish(new Error(`ztools-win-helper screen-capture exited with code ${code}: ${stdoutHint || stderrText || 'unknown error'}`))
    })

    child.stdin.on('error', () => {
      // 忽略子进程提前退出导致的 EPIPE，由 close 事件统一回报
    })
    child.stdin.end(payloadJson, 'utf8')
  })
}

/**
 * 将原生侧车捕获的物理显示器列表与 Electron screen.getAllDisplays() 精确一一配对。
 * 通过 screenToDipRect 把物理边界映射为逻辑 DIP，确保混合 DPI（如 150%+100%）与负坐标副屏零错配。
 */
export function matchNativeCapturesToDisplays(
  displays: readonly NativeCaptureDisplayLike[],
  captures: readonly NativeCapturedDisplayRaw[],
  screenToDipRect: (physicalRect: ScreenRectangle) => ScreenRectangle,
  createImage: (pngBuffer: Buffer) => NativeCaptureImageLike
): WindowsDisplaySnapshot[] {
  if (displays.length === 0) {
    throw new Error('No Electron displays available for matching')
  }
  if (captures.length < displays.length) {
    throw new Error(`Native capture returned fewer displays (${captures.length}) than Electron (${displays.length})`)
  }

  const mappedCaptures = captures.map((cap, index) => ({
    index,
    cap,
    dipRect: screenToDipRect(cap.physicalBounds)
  }))

  const usedCaptureIndices = new Set<number>()
  const snapshots: WindowsDisplaySnapshot[] = []

  for (const display of displays) {
    const displayArea = Math.max(1, display.bounds.width * display.bounds.height)
    let bestCandidate: (typeof mappedCaptures)[number] | undefined
    let bestScore = -1

    for (const candidate of mappedCaptures) {
      if (usedCaptureIndices.has(candidate.index)) continue
      const overlap = intersectionArea(display.bounds, candidate.dipRect)
      const candArea = Math.max(1, candidate.dipRect.width * candidate.dipRect.height)
      const union = displayArea + candArea - overlap
      const iou = union > 0 ? overlap / union : 0
      if (iou > bestScore) {
        bestScore = iou
        bestCandidate = candidate
      }
    }

    // 单屏兜底：若仅有一块屏且换算略有舍入误差仍允许匹配；多屏则要求显著重叠防止错屏
    const minIou = displays.length === 1 && captures.length === 1 ? 0.0 : 0.5
    if (!bestCandidate || bestScore < minIou) {
      throw new Error(`Unable to match native capture for Electron display ${display.id} (bestIoU=${bestScore.toFixed(3)})`)
    }

    usedCaptureIndices.add(bestCandidate.index)
    const { cap } = bestCandidate
    const image = createImage(cap.pngBuffer)
    if (!image || image.isEmpty()) {
      throw new Error(`Failed to decode native PNG for display ${display.id}`)
    }
    const size = image.getSize()
    const inspection = inspectCaptureImage(image)

    snapshots.push({
      displayId: display.id,
      bounds: { ...display.bounds },
      scaleFactor: display.scaleFactor || 1,
      pixelWidth: size.width > 0 ? size.width : cap.pixelWidth,
      pixelHeight: size.height > 0 ? size.height : cap.pixelHeight,
      image,
      pngBytes: new Uint8Array(cap.pngBuffer),
      colorMode: cap.colorMode,
      sdrWhiteNits: cap.sdrWhiteNits,
      iccConverted: cap.iccConverted,
      captureMethod: cap.captureMethod,
      ...(cap.diag ? { diag: cap.diag } : {}),
      allBlack: inspection.allBlack,
      maxChannel: inspection.maxChannel
    })
  }

  return snapshots
}

/**
 * 在 Windows 平台使用原生侧车抓取全部活动显示器的标准 sRGB 物理分辨率快照。
 * 返回 undefined 表示当前环境不适用（非 Windows 或原生侧车未就绪），供调用方静默回退；
 * 原生调用异常时会抛出 Error（含 AbortError 取消语义），由调用方决定报错还是回退。
 */
export async function captureWindowsDisplaySnapshots(
  deps: CaptureWindowsSnapshotsDependencies = {}
): Promise<WindowsDisplaySnapshot[] | undefined> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return undefined

  const resolveHelper = deps.resolveHelperPath ?? (() => resolveExistingWinHelperPath(app?.isPackaged, process.resourcesPath))
  const helperPath = resolveHelper()
  if (!helperPath) return undefined

  const getDisplays = deps.getAllDisplays ?? (() => screen.getAllDisplays())
  const displays = getDisplays()
  if (!displays.length) return undefined

  const payloadJson = JSON.stringify({
    version: 1,
    includeIccConversion: deps.includeIccConversion !== false
  })

  const startedAt = Date.now()
  const runBinary = deps.runHelperBinary ?? runWinHelperScreenCaptureBinary
  const rawFrame = await runBinary(
    helperPath,
    payloadJson,
    deps.signal,
    deps.timeoutMs ?? DEFAULT_WIN_CAPTURE_TIMEOUT_MS
  )

  const parsed = parseWinScreenCaptureFrame(rawFrame)
  const toDipRect = deps.screenToDipRect ?? ((physicalRect: ScreenRectangle) => {
    if (typeof screen.screenToDipRect === 'function') {
      return screen.screenToDipRect(null, physicalRect)
    }
    return physicalRect
  })
  const createImage = deps.createNativeImage ?? ((buf: Buffer) => nativeImage.createFromBuffer(buf) as unknown as NativeCaptureImageLike)

  const snapshots = matchNativeCapturesToDisplays(displays, parsed, toDipRect, createImage)
  const elapsedMs = Date.now() - startedAt
  const summary = snapshots
    .map(s =>
      `display=${s.displayId}(${s.pixelWidth}x${s.pixelHeight}@${s.scaleFactor}x,mode=${s.colorMode},method=${s.captureMethod},icc=${s.iccConverted},png=${s.pngBytes.byteLength},allBlack=${Boolean(s.allBlack)},maxChan=${s.maxChannel ?? -1}${s.diag ? `,diag=${s.diag}` : ''})`
    )
    .join(' | ')
  if (snapshots.some(s => s.allBlack)) {
    console.warn(`[NativeScreenCapture] 原生抓屏检测到疑似全黑画面 (${elapsedMs}ms): ${summary}`)
  } else {
    console.info(`[NativeScreenCapture] 原生抓屏完成 (${elapsedMs}ms): ${summary}`)
  }
  return snapshots
}
