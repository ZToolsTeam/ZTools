import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import type { CallerIdentity } from '../../../../contracts/capabilities.js'
import { TOOL_RUNTIME_ERROR_CODES } from '../../../../contracts/tool-runtime/common.js'
import type {
  MediaCaptureContainer,
  MediaCaptureControls,
  MediaCaptureCursorEffects,
  MediaCaptureCursorEffectsErrorCode,
  MediaCaptureMode,
  MediaCapturePauseResumeResponse,
  MediaCaptureRegion,
  MediaCaptureSessionState,
  MediaCaptureSessionStatusItem,
  MediaCaptureSourceItem,
  MediaCaptureSourcesRequest,
  MediaCaptureStartResponse,
  MediaCaptureStatusRequest,
  MediaCaptureStatusResponse,
  MediaCaptureStopResponse,
  MediaCropOption
} from '../../../../contracts/tool-runtime/domains/media.js'
import { isHostCaller, resolvePluginPrincipal } from '../../../ipc/plugin-principal.js'
import type {
  RecordDisplayRegion,
  RecordOverlayHandlers,
  RecordOverlayOpenOptions,
  RecordOverlaySession
} from '../../../platform/screen-record-overlay-types.js'
import { verifyWin32WindowSourceAlive } from '../../../platform/windows/window-record-target.js'
import { parseWin32WindowSourceHwnd } from '../../../platform/windows/window-record-target.js'
import { startWin32CursorEventTracker } from '../../../platform/windows/cursor-event-tracker.js'
import { resolveExistingWinHelperPath } from '../../../platform/windows/win-helper-path.js'
import type { ToolRuntimeCoreContext } from '../../core/domain-types.js'
import { createToolRuntimeError } from '../../core/errors.js'
import type { ManagedToolTask } from '../../core/task-manager.js'
import type { MediaDomainDriver, ResolvedMediaTranscodeJob } from './driver.js'
import {
  buildCursorFxCompositorSource,
  CursorEffectsError,
  resolveCursorMoveHz,
  serializeCursorFxEvent,
  toCursorEffectsErrorCode,
  type CursorEffectsRuntimeStatus,
  type CursorEventTracker,
  type CursorFxRendererConfig,
  type CursorTrackerFactory,
  type CursorTrackTarget
} from './cursor-effects.js'
import {
  buildAtomicMediaTempOutputPath,
  commitAtomicMediaOutput,
  prepareAtomicMediaOutputTarget
} from './drivers/win32-media.js'

/**
 * 屏幕与窗口录制会话桥接（media.capture）：
 * - Electron 生产环境通过隐藏离屏沙箱 BrowserWindow（sandbox: true, contextIsolation: true, nodeIntegration: false）
 *   拉起桌面采集流并流式追加写入临时 .webm 文件；
 * - 停机后若为区域模式（按 DPI scaleFactor 换算物理像素偶数对齐 crop）或需容器转换（mp4/gif），
 *   复用 media.transcode 原子落盘，失败/取消时清理临时文件且绝不破坏目标原文件；
 * - 支持注入 MediaCaptureAdapter 供纯 Node 集成测试完整覆盖各类正常与异常分支。
 */

export interface ResolvedMediaCaptureStartOptions {
  readonly taskId: string
  /** 非 interactive 模式必填；interactive 下 fullscreen/region 可省略 */
  readonly sourceId?: string
  readonly mode: MediaCaptureMode
  readonly outputPath: string
  readonly overwrite: boolean
  readonly container: MediaCaptureContainer
  readonly frameRate?: number
  readonly includeSystemAudio: boolean
  readonly includeMicrophone: boolean
  readonly showCursor: boolean
  readonly region?: MediaCaptureRegion
  readonly controls?: MediaCaptureControls
  /** 光标特效选项（已规范化：未开启时为 undefined） */
  readonly cursorEffects?: MediaCaptureCursorEffects
}

export interface MediaCaptureAdapterStartParams
  extends Omit<ResolvedMediaCaptureStartOptions, 'sourceId'> {
  readonly sourceId: string
  readonly tempFilePath: string
  readonly onUnexpectedError: (errorMessage: string) => void
  /** 屏幕源对应的 Electron 显示器 ID（用于光标特效坐标归一化），缺省时由适配器自行解析 */
  readonly displayId?: string
  /** 录制中光标特效意外失效时回调（录制本身继续） */
  readonly onCursorEffectsDegraded?: (code: MediaCaptureCursorEffectsErrorCode) => void
}

export interface MediaCaptureActiveHandle {
  readonly tempFilePath: string
  getBytesWritten(): number
  pause?(): Promise<void>
  resume?(): Promise<void>
  stop(): Promise<{ readonly bytesWritten: number; readonly durationMs: number }>
  cancel(): Promise<void>
  /** 请求开启光标特效时返回实际生效状态，未请求时返回 undefined */
  getCursorEffectsStatus?(): CursorEffectsRuntimeStatus | undefined
}

export interface MediaCaptureAdapter {
  listSources(request: MediaCaptureSourcesRequest): Promise<readonly MediaCaptureSourceItem[]>
  startRecording(params: MediaCaptureAdapterStartParams): Promise<MediaCaptureActiveHandle>
  /** 当前宿主是否具备光标特效所需的原生侧车（决定是否声明 cursor-effects 扩展） */
  supportsCursorEffects?(): boolean
  /** 按显示器 ID 轻量化解析桌面采集源（含单屏空 display_id 安全兜底） */
  resolveScreenSourceByDisplayId?(displayId?: string): Promise<MediaCaptureSourceItem | undefined>
  /** 窗口录制开录前轻量化验活目标窗口 sourceId */
  verifyWindowSourceAlive?(sourceId: string): Promise<boolean>
  /** 交互式待命阶段后台预热离屏采集渲染进程，降低点击「开始录制」后的首帧延迟 */
  warmup?(): void
  /** 释放预热但未使用的离屏采集资源 */
  dispose?(): void
}

/** 交互式录屏依赖注入端口：隔离平台遮罩、隐窗恢复、临时全局热键与语言环境 */
export interface MediaCaptureUiPort {
  openRecordOverlay(
    options: RecordOverlayOpenOptions,
    handlers: RecordOverlayHandlers,
    signal: AbortSignal
  ): Promise<RecordOverlaySession>
  hideCallerWindow(
    caller: CallerIdentity,
    options?: { readonly respectManualShow?: boolean }
  ): (() => void) | undefined
  isLauncherCaller?(caller: CallerIdentity): boolean
  registerHotkeys(handlers: {
    readonly onPauseToggle: () => void
    readonly onFinish: () => void
  }): () => void
  /** 窗口录制前将目标窗口激活到前台并返回其所在显示器与逻辑坐标，失败或不支持时返回 undefined */
  prepareWindowTarget?(
    sourceId: string,
    signal: AbortSignal
  ): Promise<RecordDisplayRegion | undefined>
  getLocale?(): string
}

/** 将逻辑区域坐标按 DPI scaleFactor 换算为物理像素并做偶数对齐（满足主流视频编码器约束） */
export function computePhysicalCaptureCrop(region: MediaCaptureRegion): MediaCropOption {
  const scale = region.scaleFactor !== undefined && region.scaleFactor > 0 ? region.scaleFactor : 1
  const x = Math.max(0, Math.round(region.x * scale))
  const y = Math.max(0, Math.round(region.y * scale))
  const rawW = Math.max(2, Math.round(region.width * scale))
  const rawH = Math.max(2, Math.round(region.height * scale))
  const width = rawW % 2 === 0 ? rawW : Math.max(2, rawW - 1)
  const height = rawH % 2 === 0 ? rawH : Math.max(2, rawH - 1)
  return { x, y, width, height }
}

function buildCaptureTempWebmPath(outputPath: string, taskId: string): string {
  const baseTemp = buildAtomicMediaTempOutputPath(outputPath, `${taskId}-capture`)
  const ext = path.extname(baseTemp)
  return ext ? `${baseTemp.slice(0, -ext.length)}.webm` : `${baseTemp}.webm`
}

type ElectronCaptureBrowserWindow = {
  loadURL(url: string): Promise<void>
  on(event: string, listener: (...args: unknown[]) => void): void
  isDestroyed(): boolean
  destroy(): void
  close(): void
  webContents: {
    executeJavaScript(code: string): Promise<unknown>
    on(event: string, listener: (...args: unknown[]) => void): void
  }
}

interface ElectronCaptureRuntime {
  readonly BrowserWindow?: new (options: Record<string, unknown>) => ElectronCaptureBrowserWindow
  readonly desktopCapturer?: {
    getSources(options: {
      types: Array<'screen' | 'window'>
      thumbnailSize?: { width: number; height: number }
      fetchWindowIcons?: boolean
    }): Promise<
      Array<{
        id: string
        name: string
        display_id?: string
        thumbnail?: { toDataURL(): string; getSize(): { width: number; height: number } }
      }>
    >
  }
  readonly screen?: {
    getAllDisplays(): Array<{
      id: number
      size: { width: number; height: number }
      bounds?: { x: number; y: number; width: number; height: number }
      scaleFactor: number
    }>
    getPrimaryDisplay?(): {
      id: number
      size: { width: number; height: number }
      bounds?: { x: number; y: number; width: number; height: number }
      scaleFactor: number
    }
    /** Windows 专有：将 DIP 矩形映射为物理像素矩形 */
    dipToScreenRect?(
      window: null,
      rect: { x: number; y: number; width: number; height: number }
    ): { x: number; y: number; width: number; height: number }
  }
  readonly ipcMain?: {
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void
    removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void
  }
  readonly session?: {
    fromPartition(partition: string): CaptureSessionPermissionTarget
  }
}

/** 离屏采集窗口独占的内存型 partition（不持久化，不与默认 session 的全量拒绝策略共享） */
export const MEDIA_CAPTURE_PARTITION = 'ztools-media-capture'

export interface CaptureSessionPermissionTarget {
  setPermissionRequestHandler(
    handler: ((webContents: unknown, permission: string, callback: (granted: boolean) => void) => void) | null
  ): void
  setPermissionCheckHandler(handler: ((webContents: unknown, permission: string) => boolean) | null): void
}

/**
 * 为离屏采集专用 session 装配最小权限：仅放行 getUserMedia 所需的 media 权限，其余一律拒绝。
 * 默认 session 在主窗口装配时已全量拒绝权限，必须使用独立 partition 才能拿到桌面采集流。
 */
export function configureCaptureSessionPermissions(target: CaptureSessionPermissionTarget): void {
  target.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === 'media')
  })
  target.setPermissionCheckHandler((_webContents, permission) => permission === 'media')
}

/** 离屏采集引导页地址：http://127.0.0.1 属于安全上下文（data: URL 不是，会导致 navigator.mediaDevices 为 undefined） */
export function buildOffscreenCaptureBootstrapUrl(baseUrl: string, token: string): string {
  return `${baseUrl}/?token=${encodeURIComponent(token)}`
}

const OFFSCREEN_CAPTURE_BOOTSTRAP_HTML = '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>'

function tryLoadElectronRuntime(): ElectronCaptureRuntime | null {
  try {
    const mod = require('electron') as ElectronCaptureRuntime
    if (mod && (mod.desktopCapturer || mod.BrowserWindow)) {
      return mod
    }
    return null
  } catch {
    return null
  }
}

export interface OffscreenCaptureScriptConfig {
  readonly sourceId: string
  readonly frameRate: number
  readonly includeSystemAudio: boolean
  readonly includeMicrophone: boolean
  readonly baseUrl: string
  readonly token: string
  /** 仅开启光标特效且追踪器就绪时传入；缺省时生成脚本与未引入特效前逐字一致 */
  readonly cursorFx?: CursorFxRendererConfig
}

/**
 * 构造注入到离屏渲染进程执行的纯 JavaScript 录制脚本：
 * 严禁在模板字符串内混入任何 TypeScript 类型注解或泛型语法，避免渲染器 V8 解析抛出 SyntaxError。
 */
export function buildOffscreenCaptureScript(config: OffscreenCaptureScriptConfig): string {
  const hasCursorFx = config.cursorFx !== undefined && (config.cursorFx.highlight || config.cursorFx.clicks)
  const recorderConfig = JSON.stringify({
    sourceId: config.sourceId,
    frameRate: config.frameRate,
    includeSystemAudio: config.includeSystemAudio,
    includeMicrophone: config.includeMicrophone,
    baseUrl: config.baseUrl,
    token: config.token,
    ...(hasCursorFx ? { cursorFx: config.cursorFx } : {})
  })
  const compositorSetup = hasCursorFx ? buildCursorFxCompositorSource() : ''
  const streamSetup = hasCursorFx
    ? `const rawVideoTracks = desktopStream.getVideoTracks();
    const cursorFxResult = __ztoolsCreateCursorFx(cfg, rawVideoTracks[0], cfg.cursorFx, headers);
    if (cursorFxResult.error) {
      await post('/cursor-fx-error', cursorFxResult.error);
    }
    const videoTracks = cursorFxResult.track ? [cursorFxResult.track] : rawVideoTracks;
    const sourceStreams = [desktopStream, microphoneStream].filter(Boolean);
    let audioContext = null;
    let stream = cursorFxResult.error
      ? desktopStream
      : new MediaStream([...videoTracks, ...desktopStream.getAudioTracks()]);`
    : `const videoTracks = desktopStream.getVideoTracks();
    const sourceStreams = [desktopStream, microphoneStream].filter(Boolean);
    let audioContext = null;
    let stream = desktopStream;`
  const stopCursorFx = hasCursorFx ? 'cursorFxResult.stop();\n      ' : ''
  return `(async () => {
    const cfg = ${recorderConfig};
    const headers = { 'x-capture-token': cfg.token };
    const post = (endpoint, body) => fetch(cfg.baseUrl + endpoint, { method: 'POST', headers, body }).catch(() => {});
    ${compositorSetup}const videoConstraint = {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: cfg.sourceId,
        maxFrameRate: cfg.frameRate
      }
    };
    const systemAudioConstraint = cfg.includeSystemAudio
      ? { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: cfg.sourceId } }
      : false;
    const desktopStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: systemAudioConstraint });
    let microphoneStream = null;
    if (cfg.includeMicrophone) {
      microphoneStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    ${streamSetup}
    if (microphoneStream) {
      if (cfg.includeSystemAudio && desktopStream.getAudioTracks().length > 0) {
        audioContext = new AudioContext();
        const destination = audioContext.createMediaStreamDestination();
        for (const sourceStream of sourceStreams) {
          if (sourceStream.getAudioTracks().length > 0) {
            audioContext.createMediaStreamSource(sourceStream).connect(destination);
          }
        }
        stream = new MediaStream([...videoTracks, ...destination.stream.getAudioTracks()]);
      } else {
        stream = new MediaStream([...videoTracks, ...microphoneStream.getAudioTracks()]);
      }
    }
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
    const recorder = new MediaRecorder(stream, { mimeType: mime });
    window.__ztoolsRecorder = recorder;
    window.__ztoolsStream = stream;
    window.__ztoolsCaptureSourceStreams = sourceStreams;
    window.__ztoolsCaptureAudioContext = audioContext;
    window.__ztoolsCaptureStopSignal = () => post('/stopped', '');
    window.__ztoolsPauseCapture = async () => {
      if (recorder.state === 'recording') {
        recorder.pause();
        if (audioContext && audioContext.state === 'running') {
          await audioContext.suspend();
        }
      }
    };
    window.__ztoolsResumeCapture = async () => {
      if (recorder.state === 'paused') {
        if (audioContext && audioContext.state === 'suspended') {
          await audioContext.resume();
        }
        recorder.resume();
      }
    };
    let uploadChain = Promise.resolve();
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        const blob = ev.data;
        uploadChain = uploadChain
          .then(() => blob.arrayBuffer())
          .then((buf) => post('/chunk', buf))
          .catch(() => {});
      }
    };
    recorder.onerror = (ev) => {
      void post('/error', ev && ev.error ? ev.error.message : 'MediaRecorder error');
    };
    recorder.onstop = async () => {
      ${stopCursorFx}await uploadChain;
      for (const t of stream.getTracks()) t.stop();
      for (const sourceStream of sourceStreams) {
        for (const t of sourceStream.getTracks()) t.stop();
      }
      await audioContext?.close();
      await post('/stopped', '');
    };
    recorder.start(500);
  })()`
}

/** 预热离屏采集窗口空闲自动回收时间（毫秒），防止长期驻留内存 */
const WARM_CAPTURE_WINDOW_IDLE_TTL_MS = 90_000

export interface ElectronMediaCaptureAdapterOptions {
  readonly createCursorTracker?: CursorTrackerFactory
  readonly isWinHelperAvailable?: () => boolean
}

/**
 * 默认 Electron 离屏沙箱录制适配器：
 * 严禁在无 Electron 运行时造假源或模拟录制。
 */
export class ElectronMediaCaptureAdapter implements MediaCaptureAdapter {
  readonly #createCursorTracker: CursorTrackerFactory
  readonly #isWinHelperAvailable: () => boolean
  #warmWindow: ElectronCaptureBrowserWindow | undefined
  #warmWindowTimer: ReturnType<typeof setTimeout> | undefined

  constructor(options: ElectronMediaCaptureAdapterOptions = {}) {
    this.#createCursorTracker = options.createCursorTracker ?? startWin32CursorEventTracker
    this.#isWinHelperAvailable =
      options.isWinHelperAvailable ??
      (() => process.platform === 'win32' && resolveExistingWinHelperPath() !== undefined)
  }

  supportsCursorEffects(): boolean {
    return this.#isWinHelperAvailable()
  }

  /** 解析光标特效追踪目标（物理像素坐标）与当前缩放倍率 */
  async #resolveCursorTrackTarget(
    electron: ElectronCaptureRuntime,
    params: MediaCaptureAdapterStartParams
  ): Promise<{ readonly target: CursorTrackTarget; readonly scale: number }> {
    if (params.mode === 'window') {
      const hwnd = parseWin32WindowSourceHwnd(params.sourceId)
      if (!hwnd) {
        throw new CursorEffectsError(
          'CURSOR_FX_TRACKER_FAILED',
          `Unable to resolve Win32 HWND from window sourceId "${params.sourceId}"`
        )
      }
      const scale = params.region?.scaleFactor ?? electron.screen?.getPrimaryDisplay?.()?.scaleFactor ?? 1
      return { target: { kind: 'window', hwnd }, scale }
    }

    const displays = electron.screen?.getAllDisplays() ?? []
    let targetDisplayId = params.displayId
    if (!targetDisplayId && params.sourceId.startsWith('screen:') && electron.desktopCapturer) {
      const rawSources = await electron.desktopCapturer
        .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 }, fetchWindowIcons: false })
        .catch(() => [])
      const matched = rawSources.find((src) => src.id === params.sourceId)
      if (matched?.display_id) {
        targetDisplayId = String(matched.display_id)
      }
    }
    const matchedDisplay =
      (targetDisplayId ? displays.find((d) => String(d.id) === String(targetDisplayId)) : undefined) ??
      electron.screen?.getPrimaryDisplay?.() ??
      displays[0]

    if (!matchedDisplay) {
      throw new CursorEffectsError(
        'CURSOR_FX_TRACKER_FAILED',
        `Unable to resolve display bounds for sourceId "${params.sourceId}"`
      )
    }
    const scale = matchedDisplay.scaleFactor > 0 ? matchedDisplay.scaleFactor : 1
    const logicalRect = matchedDisplay.bounds ?? {
      x: 0,
      y: 0,
      width: matchedDisplay.size.width,
      height: matchedDisplay.size.height
    }
    const physicalRect =
      typeof electron.screen?.dipToScreenRect === 'function'
        ? electron.screen.dipToScreenRect(null, logicalRect)
        : {
            x: Math.round(logicalRect.x * scale),
            y: Math.round(logicalRect.y * scale),
            width: Math.round(logicalRect.width * scale),
            height: Math.round(logicalRect.height * scale)
          }
    if (physicalRect.width < 1 || physicalRect.height < 1) {
      throw new CursorEffectsError('CURSOR_FX_TRACKER_FAILED', 'Resolved physical display bounds are empty')
    }
    return {
      target: {
        kind: 'screen',
        rect: {
          x: Math.round(physicalRect.x),
          y: Math.round(physicalRect.y),
          width: Math.round(physicalRect.width),
          height: Math.round(physicalRect.height)
        }
      },
      scale
    }
  }

  #clearWarmWindowTimer(): void {
    if (this.#warmWindowTimer) {
      clearTimeout(this.#warmWindowTimer)
      this.#warmWindowTimer = undefined
    }
  }

  #scheduleWarmWindowEviction(): void {
    this.#clearWarmWindowTimer()
    this.#warmWindowTimer = setTimeout(() => {
      this.dispose()
    }, WARM_CAPTURE_WINDOW_IDLE_TTL_MS)
    this.#warmWindowTimer.unref?.()
  }

  #createOffscreenCaptureWindow(electron: ElectronCaptureRuntime): ElectronCaptureBrowserWindow {
    return new electron.BrowserWindow!({
      show: false,
      width: 320,
      height: 180,
      webPreferences: {
        partition: MEDIA_CAPTURE_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    })
  }

  /** 在待命阶段提前拉起空的隐藏沙箱渲染进程，点击开始录制时直接复用省去冷启动开销 */
  warmup(): void {
    if (this.#warmWindow && !this.#warmWindow.isDestroyed()) {
      this.#scheduleWarmWindowEviction()
      return
    }
    this.#warmWindow = undefined
    const electron = tryLoadElectronRuntime()
    if (!electron?.BrowserWindow || !electron.session) {
      return
    }
    try {
      configureCaptureSessionPermissions(electron.session.fromPartition(MEDIA_CAPTURE_PARTITION))
      const win = this.#createOffscreenCaptureWindow(electron)
      this.#warmWindow = win
      win.on('closed', () => {
        if (this.#warmWindow === win) {
          this.#warmWindow = undefined
          this.#clearWarmWindowTimer()
        }
      })
      void win.loadURL('about:blank').catch(() => undefined)
      this.#scheduleWarmWindowEviction()
    } catch (error) {
      console.warn('预热离屏录制窗口失败，将在开录时按需创建', error)
      this.dispose()
    }
  }

  /** 释放尚未被认领的预热离屏窗口 */
  dispose(): void {
    this.#clearWarmWindowTimer()
    const win = this.#warmWindow
    this.#warmWindow = undefined
    if (win && !win.isDestroyed()) {
      try {
        win.destroy()
      } catch (error) {
        console.warn('销毁预热离屏录制窗口失败', error)
      }
    }
  }

  #takeOrCreateOffscreenWindow(electron: ElectronCaptureRuntime): ElectronCaptureBrowserWindow {
    this.#clearWarmWindowTimer()
    const warm = this.#warmWindow
    this.#warmWindow = undefined
    if (warm && !warm.isDestroyed()) {
      return warm
    }
    return this.#createOffscreenCaptureWindow(electron)
  }
  async listSources(request: MediaCaptureSourcesRequest): Promise<readonly MediaCaptureSourceItem[]> {
    const electron = tryLoadElectronRuntime()
    if (!electron?.desktopCapturer) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
        'Desktop capture source enumeration requires the Electron runtime',
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }

    const includeScreens = request.includeScreens !== false
    const includeWindows = request.includeWindows !== false
    const types: Array<'screen' | 'window'> = []
    if (includeScreens) types.push('screen')
    if (includeWindows) types.push('window')
    if (types.length === 0) {
      return []
    }

    const rawSources = await electron.desktopCapturer.getSources({
      types,
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: false
    })
    const displays = electron.screen?.getAllDisplays() ?? []
    const displayMap = new Map(displays.map((d) => [String(d.id), d]))

    return rawSources.map((src) => {
      const kind: 'screen' | 'window' = src.id.startsWith('screen:') ? 'screen' : 'window'
      const matchedDisplay = src.display_id ? displayMap.get(String(src.display_id)) : undefined
      const thumbDataUrl = src.thumbnail?.toDataURL()
      return {
        id: src.id,
        name: src.name,
        kind,
        ...(matchedDisplay ? { width: matchedDisplay.size.width, height: matchedDisplay.size.height } : {}),
        ...(src.display_id ? { displayId: String(src.display_id) } : {}),
        ...(matchedDisplay ? { scaleFactor: matchedDisplay.scaleFactor } : {}),
        ...(thumbDataUrl ? { thumbnailDataUrl: thumbDataUrl } : {})
      }
    })
  }

  /** 按显示器 ID 轻量化解析对应屏幕采集源（单屏空 display_id 时安全回退唯一屏幕源） */
  async resolveScreenSourceByDisplayId(displayId?: string): Promise<MediaCaptureSourceItem | undefined> {
    const electron = tryLoadElectronRuntime()
    if (!electron?.desktopCapturer) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
        'Desktop capture source enumeration requires the Electron runtime',
        { primitiveId: 'media.capture', stage: 'executing' }
      )
    }

    const rawSources = await electron.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1, height: 1 },
      fetchWindowIcons: false
    })
    const displays = electron.screen?.getAllDisplays() ?? []
    const displayMap = new Map(displays.map((d) => [String(d.id), d]))
    const screenSources = rawSources
      .filter((src) => src.id.startsWith('screen:'))
      .map((src): { readonly rawDisplayId: string; readonly item: MediaCaptureSourceItem } => {
        const rawDisplayId = src.display_id ? String(src.display_id) : ''
        const matchedDisplay = rawDisplayId ? displayMap.get(rawDisplayId) : undefined
        return {
          rawDisplayId,
          item: {
            id: src.id,
            name: src.name,
            kind: 'screen',
            ...(matchedDisplay ? { width: matchedDisplay.size.width, height: matchedDisplay.size.height } : {}),
            ...(rawDisplayId ? { displayId: rawDisplayId } : {}),
            ...(matchedDisplay ? { scaleFactor: matchedDisplay.scaleFactor } : {})
          }
        }
      })

    if (screenSources.length === 0) return undefined

    if (displayId !== undefined && displayId !== '') {
      const targetId = String(displayId)
      const exact = screenSources.find((entry) => entry.rawDisplayId === targetId)
      if (exact) return exact.item
      // 某些桌面驱动下唯一屏幕的 display_id 可能为空串，仅在单屏且单源时安全回退
      if (screenSources.length === 1 && displays.length <= 1 && screenSources[0]?.rawDisplayId === '') {
        const fallbackDisplay = displays[0]
        const onlyItem = screenSources[0].item
        return fallbackDisplay
          ? {
              ...onlyItem,
              width: onlyItem.width ?? fallbackDisplay.size.width,
              height: onlyItem.height ?? fallbackDisplay.size.height,
              scaleFactor: onlyItem.scaleFactor ?? fallbackDisplay.scaleFactor
            }
          : onlyItem
      }
      return undefined
    }

    const primaryDisplay = electron.screen?.getPrimaryDisplay?.()
    if (primaryDisplay) {
      const primaryMatch = screenSources.find((entry) => entry.rawDisplayId === String(primaryDisplay.id))
      if (primaryMatch) return primaryMatch.item
    }
    return screenSources[0]?.item
  }

  /** 窗口录制开录前轻量化验活目标窗口是否仍存在（Windows 优先走原生侧车毫秒级 IsWindow 校验） */
  async verifyWindowSourceAlive(sourceId: string): Promise<boolean> {
    const nativeAlive = await verifyWin32WindowSourceAlive(sourceId)
    if (typeof nativeAlive === 'boolean') {
      return nativeAlive
    }
    const electron = tryLoadElectronRuntime()
    if (!electron?.desktopCapturer) {
      return false
    }
    const rawSources = await electron.desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: { width: 1, height: 1 },
      fetchWindowIcons: false
    })
    return rawSources.some((src) => src.id === sourceId)
  }

  async startRecording(params: MediaCaptureAdapterStartParams): Promise<MediaCaptureActiveHandle> {
    const electron = tryLoadElectronRuntime()
    if (!electron?.BrowserWindow) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
        'Offscreen sandboxed screen recording requires the Electron runtime',
        { primitiveId: 'media.capture', stage: 'executing' }
      )
    }
    if (!electron.session) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
        'Offscreen screen recording requires Electron session support',
        { primitiveId: 'media.capture', stage: 'executing' }
      )
    }

    await fs.mkdir(path.dirname(params.tempFilePath), { recursive: true })
    const sessionToken = randomBytes(24).toString('hex')
    const sessionTokenBuf = Buffer.from(sessionToken, 'utf8')
    const writeStream: WriteStream = createWriteStream(params.tempFilePath)
    let accumulatedActiveMs = 0
    let activeSegmentStartedAt: number | undefined = Date.now()
    let paused = false
    let bytesWritten = 0
    let stopped = false
    let acceptChunks = true
    let streamWriteError: Error | null = null
    let stopResolve: (() => void) | null = null
    let stopReject: ((err: Error) => void) | null = null
    const cursorEffectsRequested =
      params.cursorEffects !== undefined && (params.cursorEffects.highlight || params.cursorEffects.clicks)
    let cursorFxStatus: CursorEffectsRuntimeStatus | undefined
    let cursorFxRendererConfig: CursorFxRendererConfig | undefined
    let cursorTracker: CursorEventTracker | undefined
    const cursorEventClients = new Set<http.ServerResponse>()
    let ingestServer: http.Server | undefined
    let win: ElectronCaptureBrowserWindow | undefined
    let cleanupPromise: Promise<void> | undefined

    const cleanupResources = (): Promise<void> => {
      if (cleanupPromise) return cleanupPromise
      cleanupPromise = (async () => {
        for (const client of cursorEventClients) {
          try {
            client.destroy()
          } catch {
            // 连接已关闭，忽略
          }
        }
        cursorEventClients.clear()
        if (cursorTracker) {
          const trackerToStop = cursorTracker
          cursorTracker = undefined
          await trackerToStop.stop().catch(() => undefined)
        }
        if (win && !win.isDestroyed()) {
          win.destroy()
        }
        if (ingestServer) {
          const serverToClose = ingestServer
          ingestServer = undefined
          serverToClose.closeAllConnections?.()
          if (serverToClose.listening) {
            await new Promise<void>((resolve) => {
              serverToClose.close(() => resolve())
            })
          }
        }
        await new Promise<void>((resolve) => {
          if (writeStream.closed || writeStream.destroyed) {
            resolve()
            return
          }
          writeStream.end(() => resolve())
        })
      })()
      return cleanupPromise
    }

    const markCursorFxDegraded = (code: MediaCaptureCursorEffectsErrorCode): void => {
      if (!cursorEffectsRequested) return
      if (cursorFxStatus?.active === false) return
      cursorFxStatus = { active: false, error: code }
      params.onCursorEffectsDegraded?.(code)
    }

    if (cursorEffectsRequested && params.cursorEffects) {
      try {
        const resolved = await this.#resolveCursorTrackTarget(electron, params)
        const tracker = await this.#createCursorTracker(resolved.target, {
          moveHz: resolveCursorMoveHz(params.frameRate)
        })
        cursorTracker = tracker
        cursorFxStatus = { active: true }
        cursorFxRendererConfig = {
          highlight: params.cursorEffects.highlight,
          clicks: params.cursorEffects.clicks,
          scale: resolved.scale
        }
        tracker.onUnexpectedExit(() => {
          if (!stopped) {
            markCursorFxDegraded('CURSOR_FX_TRACKER_EXITED')
          }
        })
      } catch (error) {
        // 特效属于非敏感增强链路：追踪器不可用时照常录制，明确返回未生效错误码供前端提示
        cursorFxStatus = { active: false, error: toCursorEffectsErrorCode(error) }
      }
    }

    const getEffectiveDurationMs = (): number =>
      accumulatedActiveMs +
      (activeSegmentStartedAt !== undefined ? Math.max(0, Date.now() - activeSegmentStartedAt) : 0)

    writeStream.on('error', (err) => {
      streamWriteError = err
      const msg = `Capture temp file write failed: ${err.message}`
      if (stopReject) {
        const rej = stopReject
        stopReject = null
        stopResolve = null
        rej(new Error(msg))
      } else if (!stopped) {
        stopped = true
        void cleanupResources().finally(() => {
          params.onUnexpectedError(msg)
        })
      }
    })

    const verifyToken = (raw: string | string[] | undefined): boolean => {
      if (typeof raw !== 'string') return false
      const actual = Buffer.from(raw, 'utf8')
      return actual.length === sessionTokenBuf.length && timingSafeEqual(actual, sessionTokenBuf)
    }

    // 仅绑定 127.0.0.1 随机临时端口并用一次性随机令牌鉴权，离屏沙箱窗口零 preload、零 Node、零多余 IPC 暴露
    const server = http.createServer((req, res) => {
      // 引导页与光标事件流：仅凭一次性令牌访问
      if (req.method === 'GET') {
        const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (requestUrl.pathname === '/cursor-events') {
          if (!verifyToken(req.headers['x-capture-token'])) {
            res.writeHead(403)
            res.end()
            return
          }
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive'
          })
          res.flushHeaders?.()
          if (!cursorTracker || stopped) {
            res.end()
            return
          }
          cursorEventClients.add(res)
          let unsub: (() => void) | undefined
          const detach = (): void => {
            cursorEventClients.delete(res)
            if (unsub) {
              const fn = unsub
              unsub = undefined
              fn()
            }
          }
          unsub = cursorTracker.subscribe((evt) => {
            if (res.writableEnded || res.destroyed) {
              detach()
              return
            }
            try {
              res.write(`${serializeCursorFxEvent(evt)}\n`)
            } catch {
              detach()
            }
          })
          req.once('close', detach)
          res.once('close', detach)
          return
        }
        if (requestUrl.pathname !== '/' || !verifyToken(requestUrl.searchParams.get('token') ?? undefined)) {
          res.writeHead(403)
          res.end()
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        })
        res.end(OFFSCREEN_CAPTURE_BOOTSTRAP_HTML)
        return
      }
      res.setHeader('Access-Control-Allow-Origin', '*')
      res.setHeader('Access-Control-Allow-Headers', 'x-capture-token, content-type')
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }
      if (req.method !== 'POST' || !verifyToken(req.headers['x-capture-token'])) {
        res.writeHead(403)
        res.end()
        return
      }
      if (req.url === '/chunk') {
        let chunkRequestActive = true
        const finishChunkRequest = (): void => {
          if (!chunkRequestActive) return
          chunkRequestActive = false
        }
        req.on('data', (chunk: Buffer) => {
          if (acceptChunks && chunk.byteLength > 0) {
            bytesWritten += chunk.byteLength
            writeStream.write(chunk)
          }
        })
        req.once('end', () => {
          finishChunkRequest()
          res.writeHead(204)
          res.end()
        })
        return
      }
      if (req.url === '/error') {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.once('end', () => {
          res.writeHead(204)
          res.end()
          const msg = Buffer.concat(chunks).toString('utf8').trim() || 'Offscreen recorder encountered an error'
          if (stopReject) {
            const rej = stopReject
            stopReject = null
            stopResolve = null
            rej(new Error(msg))
          } else if (!stopped) {
            stopped = true
            acceptChunks = false
            void cleanupResources().finally(() => {
              params.onUnexpectedError(msg)
            })
          }
        })
        return
      }
      if (req.url === '/cursor-fx-error') {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.once('end', () => {
          res.writeHead(204)
          res.end()
          const rawCode = Buffer.concat(chunks).toString('utf8').trim()
          const code: MediaCaptureCursorEffectsErrorCode =
            rawCode === 'CURSOR_FX_COMPOSITOR_UNSUPPORTED'
              ? 'CURSOR_FX_COMPOSITOR_UNSUPPORTED'
              : 'CURSOR_FX_TRACKER_FAILED'
          markCursorFxDegraded(code)
          // 合成器不可用时立即停止不再需要的原生鼠标监听侧车
          if (cursorTracker) {
            const trackerToStop = cursorTracker
            cursorTracker = undefined
            void trackerToStop.stop().catch(() => undefined)
          }
        })
        return
      }
      if (req.url === '/stopped') {
        req.resume()
        req.once('end', () => {
          res.writeHead(204)
          res.end()
          if (stopResolve) {
            const done = stopResolve
            stopResolve = null
            stopReject = null
            acceptChunks = false
            done()
          }
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    ingestServer = server
    let activeWin: ElectronCaptureBrowserWindow
    try {
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address()
          if (!addr || typeof addr === 'string') {
            reject(new Error('Failed to bind local capture ingest server'))
            return
          }
          resolve(addr.port)
        })
      })
      const baseUrl = `http://127.0.0.1:${port}`

      configureCaptureSessionPermissions(electron.session.fromPartition(MEDIA_CAPTURE_PARTITION))

      activeWin = this.#takeOrCreateOffscreenWindow(electron)
      win = activeWin

      activeWin.on('closed', () => {
        if (!stopped) {
          stopped = true
          void cleanupResources().finally(() => {
            params.onUnexpectedError('Offscreen capture window closed unexpectedly')
          })
        }
      })

      await activeWin.loadURL(buildOffscreenCaptureBootstrapUrl(baseUrl, sessionToken))
      const captureScript = buildOffscreenCaptureScript({
        sourceId: params.sourceId,
        frameRate: params.frameRate ?? 30,
        includeSystemAudio: params.includeSystemAudio,
        includeMicrophone: params.includeMicrophone,
        baseUrl,
        token: sessionToken,
        ...(cursorFxRendererConfig ? { cursorFx: cursorFxRendererConfig } : {})
      })
      await activeWin.webContents.executeJavaScript(captureScript)
    } catch (error) {
      stopped = true
      acceptChunks = false
      await cleanupResources()
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.executionFailed,
        `Failed to start offscreen media capture: ${error instanceof Error ? error.message : String(error)}`,
        { primitiveId: 'media.capture', stage: 'executing' }
      )
    }

    return {
      tempFilePath: params.tempFilePath,
      getBytesWritten: () => bytesWritten,
      getCursorEffectsStatus: () => (cursorFxStatus ? { ...cursorFxStatus } : undefined),
      pause: async () => {
        if (stopped || paused || activeWin.isDestroyed()) return
        await activeWin.webContents.executeJavaScript(
          'window.__ztoolsPauseCapture ? window.__ztoolsPauseCapture() : undefined'
        )
        if (activeSegmentStartedAt !== undefined) {
          accumulatedActiveMs += Math.max(0, Date.now() - activeSegmentStartedAt)
          activeSegmentStartedAt = undefined
        }
        paused = true
      },
      resume: async () => {
        if (stopped || !paused || activeWin.isDestroyed()) return
        await activeWin.webContents.executeJavaScript(
          'window.__ztoolsResumeCapture ? window.__ztoolsResumeCapture() : undefined'
        )
        activeSegmentStartedAt = Date.now()
        paused = false
      },
      stop: async () => {
        if (stopped) {
          if (streamWriteError) {
            throw createToolRuntimeError(
              TOOL_RUNTIME_ERROR_CODES.executionFailed,
              `Capture temp file write failed: ${streamWriteError.message}`,
              { primitiveId: 'media.capture', stage: 'executing' }
            )
          }
          return { bytesWritten, durationMs: getEffectiveDurationMs() }
        }
        if (activeSegmentStartedAt !== undefined) {
          accumulatedActiveMs += Math.max(0, Date.now() - activeSegmentStartedAt)
          activeSegmentStartedAt = undefined
        }
        paused = false
        stopped = true
        try {
          if (streamWriteError) {
            throw streamWriteError
          }
          await new Promise<void>((resolve, reject) => {
            stopResolve = resolve
            stopReject = reject
            const fallbackTimer = setTimeout(() => {
              stopResolve = null
              stopReject = null
              resolve()
            }, 15_000)
            const settleResolve = (): void => {
              clearTimeout(fallbackTimer)
              resolve()
            }
            const settleReject = (err: Error): void => {
              clearTimeout(fallbackTimer)
              reject(err)
            }
            stopResolve = settleResolve
            stopReject = settleReject
            // paused 态直接 stop()，严禁先 resume() 避免多录杂帧
            void activeWin.webContents
              .executeJavaScript(
                'if (window.__ztoolsRecorder && window.__ztoolsRecorder.state !== "inactive") { window.__ztoolsRecorder.stop(); } else if (window.__ztoolsCaptureStopSignal) { window.__ztoolsCaptureStopSignal(); }'
              )
              .catch((err) => {
                settleReject(err instanceof Error ? err : new Error(String(err)))
              })
          })
          if (streamWriteError) {
            throw streamWriteError
          }
        } finally {
          await cleanupResources()
        }
        return { bytesWritten, durationMs: getEffectiveDurationMs() }
      },
      cancel: async () => {
        if (activeSegmentStartedAt !== undefined) {
          accumulatedActiveMs += Math.max(0, Date.now() - activeSegmentStartedAt)
          activeSegmentStartedAt = undefined
        }
        paused = false
        stopped = true
        await cleanupResources()
      }
    }
  }
}

interface CaptureSessionRecord {
  readonly taskId: string
  readonly mode: MediaCaptureMode
  readonly interactive: boolean
  readonly options: ResolvedMediaCaptureStartOptions
  readonly ownerWebContentsId: number
  readonly pluginId?: string
  readonly pluginKey: string
  readonly startedAt: number
  readonly task: ManagedToolTask
  readonly tempFilePath: string
  readonly countdownSec: 0 | 3 | 5
  resolvedSourceId?: string | undefined
  targetDisplayId?: string | undefined
  activeRegion?: MediaCaptureRegion | undefined
  fullscreenBaselineSize?: { readonly width: number; readonly height: number } | undefined
  croppedFromFullscreen: boolean
  includeSystemAudio: boolean
  includeMicrophone: boolean
  accumulatedActiveMs: number
  segmentStartedAt?: number | undefined
  hasPaused: boolean
  handle?: MediaCaptureActiveHandle | undefined
  overlay?: RecordOverlaySession | undefined
  restoreCallerWindow?: (() => void) | undefined
  unregisterHotkeys?: (() => void) | undefined
  durationTimer?: ReturnType<typeof setInterval> | undefined
  countdownAbort?: AbortController | undefined
  overlayAbort?: AbortController | undefined
  interactiveTornDown: boolean
  startingRecording: boolean
  finalizePromise?: Promise<MediaCaptureStopResponse> | undefined
  state: MediaCaptureSessionState
  bytesWritten: number
  durationMs: number
  /** 仅在请求开启光标特效时写入：特效是否生效及未生效原因码 */
  cursorEffectsActive?: boolean | undefined
  cursorEffectsError?: MediaCaptureCursorEffectsErrorCode | undefined
  errorMessage?: string | undefined
}

export interface MediaCaptureSessionManagerOptions {
  readonly now?: () => number
  readonly countdownTickMs?: number
}

const ACTIVE_CAPTURE_STATES: ReadonlySet<MediaCaptureSessionState> = new Set([
  'selecting',
  'armed',
  'countdown',
  'recording',
  'paused',
  'finalizing'
])

const CANCELLABLE_CAPTURE_STATES: ReadonlySet<MediaCaptureSessionState> = new Set([
  'selecting',
  'armed',
  'countdown',
  'recording',
  'paused'
])

function isActiveCaptureState(state: MediaCaptureSessionState): boolean {
  return ACTIVE_CAPTURE_STATES.has(state)
}

function isCancelError(error: unknown): boolean {
  const hostCode = (error as { details?: { hostCode?: string } } | null)?.details?.hostCode
  return hostCode === TOOL_RUNTIME_ERROR_CODES.taskCancelled
}

/** 构造同目录 `.raw.webm` 原片保留路径（绝不覆盖同名已有文件） */
async function resolvePreservedRawWebmPath(outputPath: string, nowMs: number): Promise<string> {
  const dir = path.dirname(outputPath)
  const ext = path.extname(outputPath)
  const baseName = ext ? path.basename(outputPath, ext) : path.basename(outputPath)
  const primaryCandidate = path.join(dir, `${baseName}.raw.webm`)
  const primaryExists = await fs.lstat(primaryCandidate).then(() => true).catch(() => false)
  if (!primaryExists) return primaryCandidate
  return path.join(dir, `${baseName}.${nowMs}.raw.webm`)
}

/** 可中断的倒计时步进等待（任一信号触发立即清理定时器） */
function waitAbortable(ms: number, signals: readonly AbortSignal[]): Promise<boolean> {
  if (signals.some((s) => s.aborted)) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    let settled = false
    const cleanups: Array<() => void> = []
    const finish = (completed: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const cleanup of cleanups) cleanup()
      resolve(completed)
    }
    const timer = setTimeout(() => finish(true), ms)
    timer.unref?.()
    for (const sig of signals) {
      const onAbort = (): void => finish(false)
      sig.addEventListener('abort', onAbort, { once: true })
      cleanups.push(() => sig.removeEventListener('abort', onAbort))
    }
  })
}

export class MediaCaptureSessionManager {
  readonly #core: ToolRuntimeCoreContext
  readonly #driver: MediaDomainDriver
  readonly #adapter: MediaCaptureAdapter
  readonly #ui?: MediaCaptureUiPort
  readonly #now: () => number
  readonly #countdownTickMs: number
  readonly #sessions = new Map<string, CaptureSessionRecord>()

  constructor(
    core: ToolRuntimeCoreContext,
    driver: MediaDomainDriver,
    adapter?: MediaCaptureAdapter,
    ui?: MediaCaptureUiPort,
    options?: MediaCaptureSessionManagerOptions
  ) {
    this.#core = core
    this.#driver = driver
    this.#adapter = adapter ?? new ElectronMediaCaptureAdapter()
    if (ui) {
      this.#ui = ui
    }
    this.#now = options?.now ?? Date.now
    this.#countdownTickMs = options?.countdownTickMs ?? 1_000
  }

  async listSources(request: MediaCaptureSourcesRequest): Promise<readonly MediaCaptureSourceItem[]> {
    return this.#adapter.listSources(request)
  }

  /** 当前宿主适配器是否支持录制画面光标特效 */
  supportsCursorEffects(): boolean {
    return this.#adapter.supportsCursorEffects?.() === true
  }

  #syncCursorEffectsFromHandle(record: CaptureSessionRecord, handle: MediaCaptureActiveHandle): void {
    if (!record.options.cursorEffects) return
    const status = handle.getCursorEffectsStatus?.()
    if (!status) return
    record.cursorEffectsActive = status.active
    record.cursorEffectsError = status.error
  }

  #handleCursorEffectsDegraded(
    record: CaptureSessionRecord,
    code: MediaCaptureCursorEffectsErrorCode
  ): void {
    if (!record.options.cursorEffects) return
    if (record.cursorEffectsActive === false) return
    record.cursorEffectsActive = false
    record.cursorEffectsError = code
    if (record.state !== 'recording' && record.state !== 'paused') return
    record.task.emitProgress({
      phase: 'running',
      captureState: record.state,
      durationMs: this.#getEffectiveDurationMs(record),
      includeSystemAudio: record.includeSystemAudio,
      includeMicrophone: record.includeMicrophone,
      cursorEffectsActive: false,
      cursorEffectsError: code,
      message: record.state
    })
  }

  async start(
    options: ResolvedMediaCaptureStartOptions,
    caller: CallerIdentity,
    auth: { readonly pluginKey: string; readonly pluginId?: string },
    upstreamSignal: AbortSignal
  ): Promise<MediaCaptureStartResponse> {
    // 1. 单活互斥：同一时刻只允许存在一个非终态录制会话
    for (const existing of this.#sessions.values()) {
      if (isActiveCaptureState(existing.state)) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.invalidRequest,
          `Another capture session "${existing.taskId}" is already active (state=${existing.state})`,
          { primitiveId: 'media.capture', stage: 'validation' }
        )
      }
    }

    const interactive = options.controls?.interactive === true
    if (interactive && !this.#ui) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
        'Interactive screen recording overlay is not available on this host',
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }

    // 先检查输出路径覆盖策略，避免录制完成后才因 overwrite=false 失败
    await prepareAtomicMediaOutputTarget(options.outputPath, options.overwrite)

    const startedAt = this.#now()
    const initialState: 'selecting' | 'armed' | 'recording' = interactive
      ? options.mode === 'region'
        ? 'selecting'
        : 'armed'
      : 'recording'

    // 交互式模式下开录前（selecting/armed/countdown）随调用窗口销毁自动取消；开录后交由宿主遮罩接管
    let recordRef: CaptureSessionRecord | undefined
    const task = this.#core.tasks.createTask({
      requestedTaskId: options.taskId,
      primitiveId: 'media.capture',
      caller,
      upstreamSignal,
      ...(interactive
        ? {
            shouldCancelOnOwnerClose: () => {
              const state = recordRef?.state
              return state === 'selecting' || state === 'armed' || state === 'countdown'
            }
          }
        : {})
    })

    const tempFilePath = buildCaptureTempWebmPath(options.outputPath, task.taskId)
    await fs.unlink(tempFilePath).catch(() => undefined)

    const record: CaptureSessionRecord = {
      taskId: task.taskId,
      mode: options.mode,
      interactive,
      options: { ...options, taskId: task.taskId },
      ownerWebContentsId: caller.webContentsId,
      ...(auth.pluginId ? { pluginId: auth.pluginId } : {}),
      pluginKey: auth.pluginKey,
      startedAt,
      task,
      tempFilePath,
      countdownSec: options.controls?.countdownSec ?? 0,
      ...(options.sourceId !== undefined ? { resolvedSourceId: options.sourceId } : {}),
      ...(options.region !== undefined ? { activeRegion: options.region } : {}),
      croppedFromFullscreen: false,
      includeSystemAudio: options.includeSystemAudio,
      includeMicrophone: options.includeMicrophone,
      accumulatedActiveMs: 0,
      hasPaused: false,
      interactiveTornDown: false,
      startingRecording: false,
      state: initialState,
      bytesWritten: 0,
      durationMs: 0
    }
    recordRef = record
    this.#sessions.set(task.taskId, record)

    const handleAbort = (): void => {
      if (!CANCELLABLE_CAPTURE_STATES.has(record.state)) return
      this.#cancelSession(record, 'Capture session was cancelled')
    }
    task.signal.addEventListener('abort', handleAbort, { once: true })

    if (interactive) {
      return this.#startInteractive(record, caller, handleAbort)
    }
    return this.#startDirect(record, handleAbort)
  }

  async #startDirect(
    record: CaptureSessionRecord,
    handleAbort: () => void
  ): Promise<MediaCaptureStartResponse> {
    const sourceId = record.options.sourceId
    if (!sourceId) {
      record.task.signal.removeEventListener('abort', handleAbort)
      record.state = 'failed'
      record.errorMessage = 'sourceId is required for non-interactive capture'
      record.task.finish()
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        record.errorMessage,
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }

    try {
      const handle = await this.#adapter.startRecording({
        ...record.options,
        sourceId,
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone,
        ...(record.targetDisplayId !== undefined ? { displayId: record.targetDisplayId } : {}),
        tempFilePath: record.tempFilePath,
        onUnexpectedError: (errMsg) => this.#handleUnexpectedError(record, errMsg),
        onCursorEffectsDegraded: (code) => this.#handleCursorEffectsDegraded(record, code)
      })
      if (record.task.signal.aborted || record.state !== 'recording') {
        await handle.cancel().catch(() => undefined)
        await fs.unlink(record.tempFilePath).catch(() => undefined)
        record.task.finish()
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.taskCancelled,
          'Capture session was cancelled during startup',
          { primitiveId: 'media.capture', stage: 'executing' }
        )
      }
      record.handle = handle
      this.#syncCursorEffectsFromHandle(record, handle)
      record.segmentStartedAt = this.#now()
      record.task.emitProgress({
        phase: 'running',
        percent: 0,
        captureState: 'recording',
        durationMs: 0,
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone,
        ...(record.cursorEffectsActive !== undefined
          ? { cursorEffectsActive: record.cursorEffectsActive }
          : {}),
        ...(record.cursorEffectsError !== undefined ? { cursorEffectsError: record.cursorEffectsError } : {}),
        message: 'recording'
      })
      return {
        taskId: record.taskId,
        state: 'recording',
        startedAt: record.startedAt
      }
    } catch (error) {
      record.task.signal.removeEventListener('abort', handleAbort)
      if (record.state === 'recording') {
        record.state = 'failed'
        record.errorMessage = error instanceof Error ? error.message : String(error)
      }
      await fs.unlink(record.tempFilePath).catch(() => undefined)
      record.task.finish()
      throw error
    }
  }

  async #startInteractive(
    record: CaptureSessionRecord,
    caller: CallerIdentity,
    handleAbort: () => void
  ): Promise<MediaCaptureStartResponse> {
    const ui = this.#ui!
    const hideCallerWindow = record.options.controls?.hideCallerWindow !== false
    const avoidStealingFocus = !hideCallerWindow && ui.isLauncherCaller?.(caller) === true

    // 全屏模式若调用方传入了 sourceId，尽量预解析对应 targetDisplayId 供遮罩定位
    let targetDisplayId: string | undefined
    let initialRegion: RecordDisplayRegion | undefined
    if (record.mode === 'fullscreen' && record.options.sourceId) {
      try {
        const screens = await this.#adapter.listSources({ includeScreens: true, includeWindows: false })
        const matched = screens.find((s) => s.id === record.options.sourceId)
        if (matched?.displayId) {
          targetDisplayId = matched.displayId
          record.targetDisplayId = matched.displayId
        }
      } catch (error) {
        console.warn('预解析全屏录制目标显示器失败，将回退光标所在屏', error)
      }
    }

    if (hideCallerWindow) {
      record.restoreCallerWindow = ui.hideCallerWindow(caller, { respectManualShow: true })
    }

    // 窗口模式：先隐藏调用方窗口，再将目标窗口激活到前台并测量可视边框区域
    let windowActivated = false
    if (record.mode === 'window' && record.options.sourceId && ui.prepareWindowTarget) {
      try {
        const windowRegion = await ui.prepareWindowTarget(record.options.sourceId, record.task.signal)
        if (windowRegion) {
          initialRegion = windowRegion
          targetDisplayId = windowRegion.displayId
          record.targetDisplayId = windowRegion.displayId
          windowActivated = true
        }
      } catch (error) {
        console.warn('激活窗口录制目标或读取窗口边框失败，将降级为无边框控制条模式', error)
      }
      if (record.task.signal.aborted || record.state !== 'armed') {
        record.task.signal.removeEventListener('abort', handleAbort)
        await this.#teardownInteractive(record)
        await fs.unlink(record.tempFilePath).catch(() => undefined)
        record.task.finish()
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.taskCancelled,
          'Capture session was cancelled while preparing target window',
          { primitiveId: 'media.capture', stage: 'executing' }
        )
      }
    }

    const overlayAbort = new AbortController()
    record.overlayAbort = overlayAbort
    const locale = ui.getLocale?.()
    const effectiveAvoidStealingFocus = avoidStealingFocus || windowActivated
    const overlayOptions: RecordOverlayOpenOptions = {
      mode: record.mode,
      ...(targetDisplayId !== undefined ? { targetDisplayId } : {}),
      ...(initialRegion !== undefined ? { initialRegion } : {}),
      includeSystemAudio: record.includeSystemAudio,
      includeMicrophone: record.includeMicrophone,
      ...(locale !== undefined ? { locale } : {}),
      ...(effectiveAvoidStealingFocus ? { avoidStealingFocus: true } : {})
    }

    const handlers: RecordOverlayHandlers = {
      onArm: (displayRegion) => this.#handleOverlayArm(record, displayRegion),
      onRegion: (displayRegion) => this.#handleOverlayRegion(record, displayRegion),
      onAudio: (audio) => this.#handleOverlayAudio(record, audio),
      onStart: () => {
        void this.#handleOverlayStart(record)
      },
      onPauseToggle: () => {
        void this.#handleOverlayPauseToggle(record)
      },
      onFinish: () => {
        void this.#handleOverlayFinish(record)
      },
      onCancel: () => {
        if (!CANCELLABLE_CAPTURE_STATES.has(record.state)) return
        this.#cancelSession(record, 'Capture session was cancelled')
      },
      onDisplayInvalidated: (reason) => {
        if (record.state === 'selecting' || record.state === 'armed' || record.state === 'countdown') {
          this.#cancelSession(record, reason || 'Target display was invalidated')
          return
        }
        if (record.state === 'recording' || record.state === 'paused') {
          void this.#handleOverlayFinish(record)
        }
      }
    }

    try {
      const overlay = await ui.openRecordOverlay(overlayOptions, handlers, overlayAbort.signal)
      if (record.task.signal.aborted || (record.state !== 'selecting' && record.state !== 'armed')) {
        await overlay.close().catch(() => undefined)
        await this.#teardownInteractive(record)
        await fs.unlink(record.tempFilePath).catch(() => undefined)
        record.task.finish()
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.taskCancelled,
          'Capture session was cancelled while opening overlay',
          { primitiveId: 'media.capture', stage: 'executing' }
        )
      }
      record.overlay = overlay
      // 遮罩就绪进入待命/框选态后后台预热离屏采集窗口，消除点「开始录制」后的渲染进程冷启动等待
      this.#adapter.warmup?.()
      const currentState = record.state as 'selecting' | 'armed'
      record.task.emitProgress({
        phase: 'running',
        percent: 0,
        captureState: currentState,
        durationMs: 0,
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone,
        message: currentState
      })
      return {
        taskId: record.taskId,
        state: currentState,
        startedAt: record.startedAt
      }
    } catch (error) {
      record.task.signal.removeEventListener('abort', handleAbort)
      if (record.state === 'selecting' || record.state === 'armed') {
        record.state = 'failed'
        record.errorMessage = error instanceof Error ? error.message : String(error)
      }
      await this.#teardownInteractive(record)
      await fs.unlink(record.tempFilePath).catch(() => undefined)
      record.task.finish()
      throw error
    }
  }

  #applyDisplayRegion(record: CaptureSessionRecord, displayRegion: RecordDisplayRegion, isArm: boolean): void {
    record.targetDisplayId = displayRegion.displayId
    // 严格使用相对目标显示器左上角 (0,0) 的局部逻辑坐标 localRect，绝不使用跨屏全局坐标 globalRect
    const localRect = displayRegion.localRect
    record.activeRegion = {
      x: localRect.x,
      y: localRect.y,
      width: localRect.width,
      height: localRect.height,
      scaleFactor: displayRegion.scaleFactor
    }

    if (record.mode === 'fullscreen') {
      if (isArm && !record.fullscreenBaselineSize && localRect.x === 0 && localRect.y === 0) {
        record.fullscreenBaselineSize = { width: localRect.width, height: localRect.height }
        record.croppedFromFullscreen = false
      } else if (record.fullscreenBaselineSize) {
        record.croppedFromFullscreen =
          localRect.x > 0 ||
          localRect.y > 0 ||
          localRect.width < record.fullscreenBaselineSize.width ||
          localRect.height < record.fullscreenBaselineSize.height
      } else if (localRect.x > 0 || localRect.y > 0) {
        record.croppedFromFullscreen = true
      }
    }
  }

  #handleOverlayArm(record: CaptureSessionRecord, displayRegion: RecordDisplayRegion): void {
    if (record.state !== 'selecting' && record.state !== 'armed') return
    this.#applyDisplayRegion(record, displayRegion, true)
    if (record.state === 'selecting') {
      record.state = 'armed'
      record.overlay?.setState({
        state: 'armed',
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone
      })
      record.task.emitProgress({
        phase: 'running',
        captureState: 'armed',
        durationMs: 0,
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone,
        message: 'armed'
      })
    }
  }

  #handleOverlayRegion(record: CaptureSessionRecord, displayRegion: RecordDisplayRegion): void {
    if (record.state !== 'selecting' && record.state !== 'armed') return
    this.#applyDisplayRegion(record, displayRegion, false)
  }

  #handleOverlayAudio(
    record: CaptureSessionRecord,
    audio: { readonly systemAudio: boolean; readonly microphone: boolean }
  ): void {
    if (record.state !== 'selecting' && record.state !== 'armed' && record.state !== 'countdown') return
    record.includeSystemAudio = audio.systemAudio
    record.includeMicrophone = audio.microphone
    record.task.emitProgress({
      phase: 'running',
      captureState: record.state,
      durationMs: this.#getEffectiveDurationMs(record),
      includeSystemAudio: record.includeSystemAudio,
      includeMicrophone: record.includeMicrophone
    })
  }

  async #handleOverlayStart(record: CaptureSessionRecord): Promise<void> {
    // 防重入：仅 armed 态允许发起开录
    if (record.startingRecording || record.state !== 'armed') return
    record.startingRecording = true

    try {
      // 0. 窗口模式开录前先验活、重新置前并刷新边框坐标（确保待命期间窗口被挪动或遮挡后仍能精准贴合与置前）
      let preVerifiedWindowSourceId: string | undefined
      if (record.mode === 'window') {
        const candidateId = record.resolvedSourceId ?? record.options.sourceId
        if (!candidateId) {
          throw createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.invalidRequest,
            'Window capture requires a valid sourceId',
            { primitiveId: 'media.capture', stage: 'executing' }
          )
        }
        const aliveBeforeCountdown = await this.#verifyWindowAlive(candidateId)
        if (!aliveBeforeCountdown) {
          throw createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.executionFailed,
            `Target window "${candidateId}" is no longer available`,
            { primitiveId: 'media.capture', stage: 'executing' }
          )
        }
        preVerifiedWindowSourceId = candidateId
        if (this.#ui?.prepareWindowTarget) {
          try {
            const refreshedRegion = await this.#ui.prepareWindowTarget(candidateId, record.task.signal)
            if (refreshedRegion && !record.task.signal.aborted && record.state === 'armed') {
              record.targetDisplayId = refreshedRegion.displayId
              record.overlay?.updateRegion?.(refreshedRegion)
            }
          } catch (error) {
            console.warn('开录前刷新目标窗口前台状态与边框失败，继续使用当前窗口状态', error)
          }
        }
        if (record.task.signal.aborted || record.state !== 'armed') {
          return
        }
      }

      // 1. 可选倒计时阶段（期间随时可取消）
      if (record.countdownSec > 0) {
        record.state = 'countdown'
        const countdownAbort = new AbortController()
        record.countdownAbort = countdownAbort
        record.task.emitProgress({
          phase: 'running',
          captureState: 'countdown',
          durationMs: 0,
          includeSystemAudio: record.includeSystemAudio,
          includeMicrophone: record.includeMicrophone,
          message: 'countdown'
        })
        for (let sec = record.countdownSec; sec >= 1; sec -= 1) {
          if (record.state !== 'countdown' || record.task.signal.aborted || countdownAbort.signal.aborted) {
            return
          }
          record.overlay?.setState({
            state: 'countdown',
            countdown: sec,
            includeSystemAudio: record.includeSystemAudio,
            includeMicrophone: record.includeMicrophone
          })
          const completed = await waitAbortable(this.#countdownTickMs, [
            countdownAbort.signal,
            record.task.signal
          ])
          if (!completed) {
            return
          }
        }
        record.countdownAbort = undefined
        if (record.state !== 'countdown' || record.task.signal.aborted) {
          return
        }
      }

      // 2. 按录制模式解析并验活采集源
      let resolvedSourceId: string
      if (record.mode === 'window') {
        const candidateId = preVerifiedWindowSourceId ?? record.resolvedSourceId ?? record.options.sourceId
        if (!candidateId) {
          throw createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.invalidRequest,
            'Window capture requires a valid sourceId',
            { primitiveId: 'media.capture', stage: 'executing' }
          )
        }
        if (record.countdownSec > 0) {
          const aliveAfterCountdown = await this.#verifyWindowAlive(candidateId)
          if (!aliveAfterCountdown) {
            throw createToolRuntimeError(
              TOOL_RUNTIME_ERROR_CODES.executionFailed,
              `Target window "${candidateId}" is no longer available`,
              { primitiveId: 'media.capture', stage: 'executing' }
            )
          }
        }
        resolvedSourceId = candidateId
      } else {
        const matchedSource = await this.#resolveScreenSource(record.targetDisplayId)
        if (matchedSource) {
          resolvedSourceId = matchedSource.id
          if (record.mode === 'fullscreen' && record.activeRegion) {
            const { x, y, width, height } = record.activeRegion
            if (matchedSource.width !== undefined && matchedSource.height !== undefined) {
              record.croppedFromFullscreen =
                x > 0 || y > 0 || width < matchedSource.width || height < matchedSource.height
            }
          }
        } else if (!record.targetDisplayId && record.options.sourceId) {
          resolvedSourceId = record.options.sourceId
        } else {
          throw createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.executionFailed,
            `Unable to resolve screen capture source for display "${record.targetDisplayId ?? 'primary'}"`,
            { primitiveId: 'media.capture', stage: 'executing' }
          )
        }
      }

      if (record.mode === 'region' && !record.activeRegion && !record.options.region) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.invalidRequest,
          'Region capture requires a selected area before recording starts',
          { primitiveId: 'media.capture', stage: 'executing' }
        )
      }

      if (record.task.signal.aborted || (record.state !== 'armed' && record.state !== 'countdown')) {
        return
      }

      record.resolvedSourceId = resolvedSourceId
      const effectiveRegion = record.mode === 'window' ? undefined : (record.activeRegion ?? record.options.region)

      // 3. 拉起离屏采集流
      const handle = await this.#adapter.startRecording({
        ...record.options,
        sourceId: resolvedSourceId,
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone,
        ...(record.targetDisplayId !== undefined ? { displayId: record.targetDisplayId } : {}),
        ...(effectiveRegion !== undefined ? { region: effectiveRegion } : {}),
        tempFilePath: record.tempFilePath,
        onUnexpectedError: (errMsg) => this.#handleUnexpectedError(record, errMsg),
        onCursorEffectsDegraded: (code) => this.#handleCursorEffectsDegraded(record, code)
      })

      if (record.task.signal.aborted || (record.state !== 'armed' && record.state !== 'countdown')) {
        await handle.cancel().catch(() => undefined)
        await fs.unlink(record.tempFilePath).catch(() => undefined)
        await this.#teardownInteractive(record)
        record.task.finish()
        return
      }

      record.handle = handle
      this.#syncCursorEffectsFromHandle(record, handle)
      record.state = 'recording'
      record.segmentStartedAt = this.#now()
      record.overlay?.setState({
        state: 'recording',
        durationSec: 0,
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone
      })

      // 4. 秒级向遮罩推送有效录制时长
      record.durationTimer = setInterval(() => {
        if (record.state !== 'recording') return
        const durationSec = Math.floor(this.#getEffectiveDurationMs(record) / 1_000)
        record.overlay?.setState({
          state: 'recording',
          durationSec
        })
      }, 1_000)
      record.durationTimer.unref?.()

      // 5. 注册录制期临时全局热键（暂停/继续、停止保存）
      if (this.#ui) {
        record.unregisterHotkeys = this.#ui.registerHotkeys({
          onPauseToggle: () => {
            void this.#handleOverlayPauseToggle(record)
          },
          onFinish: () => {
            void this.#handleOverlayFinish(record)
          }
        })
      }

      record.task.emitProgress({
        phase: 'running',
        percent: 0,
        captureState: 'recording',
        durationMs: 0,
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone,
        ...(record.cursorEffectsActive !== undefined
          ? { cursorEffectsActive: record.cursorEffectsActive }
          : {}),
        ...(record.cursorEffectsError !== undefined ? { cursorEffectsError: record.cursorEffectsError } : {}),
        message: 'recording'
      })
    } catch (error) {
      // 异步启动期间可能被并发取消，绕过 TS 同步流缩窄重新读取实时状态
      if ((record.state as MediaCaptureSessionState) === 'cancelled') return
      const errMsg = error instanceof Error ? error.message : String(error)
      record.state = 'failed'
      record.errorMessage = errMsg
      record.task.emitProgress({
        phase: 'failed',
        captureState: 'failed',
        durationMs: this.#getEffectiveDurationMs(record),
        errorCode: TOOL_RUNTIME_ERROR_CODES.executionFailed,
        retryable: true,
        userAction: 'retry',
        message: errMsg
      })
      await fs.unlink(record.tempFilePath).catch(() => undefined)
      await this.#teardownInteractive(record)
      record.task.finish()
    } finally {
      record.startingRecording = false
    }
  }

  async #handleOverlayPauseToggle(record: CaptureSessionRecord): Promise<void> {
    try {
      if (record.state === 'recording') {
        await this.#pauseRecord(record)
      } else if (record.state === 'paused') {
        await this.#resumeRecord(record)
      }
    } catch (error) {
      console.warn('切换交互式录制暂停/继续状态失败', error)
    }
  }

  async #handleOverlayFinish(record: CaptureSessionRecord): Promise<void> {
    if (record.state !== 'recording' && record.state !== 'paused') return
    try {
      await this.#finalize(record, record.task.signal)
    } catch (error) {
      // #finalize 已完成状态流转、进度上报与资源回收，此处避免未捕获 Promise 拒绝
      console.warn('交互式录制收尾失败', error instanceof Error ? error.message : String(error))
    }
  }

  async #pauseRecord(record: CaptureSessionRecord): Promise<MediaCapturePauseResumeResponse> {
    if (record.state !== 'recording' || !record.handle) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        `Capture session "${record.taskId}" cannot be paused in state "${record.state}"`,
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }
    await record.handle.pause?.()
    if (record.segmentStartedAt !== undefined) {
      record.accumulatedActiveMs += Math.max(0, this.#now() - record.segmentStartedAt)
      record.segmentStartedAt = undefined
    }
    record.hasPaused = true
    record.durationMs = record.accumulatedActiveMs
    record.state = 'paused'
    record.overlay?.setState({
      state: 'paused',
      durationSec: Math.floor(record.durationMs / 1_000),
      includeSystemAudio: record.includeSystemAudio,
      includeMicrophone: record.includeMicrophone
    })
    record.task.emitProgress({
      phase: 'running',
      captureState: 'paused',
      durationMs: record.durationMs,
      includeSystemAudio: record.includeSystemAudio,
      includeMicrophone: record.includeMicrophone,
      message: 'paused'
    })
    return {
      taskId: record.taskId,
      state: 'paused',
      durationMs: record.durationMs
    }
  }

  async #resumeRecord(record: CaptureSessionRecord): Promise<MediaCapturePauseResumeResponse> {
    if (record.state !== 'paused' || !record.handle) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        `Capture session "${record.taskId}" cannot be resumed in state "${record.state}"`,
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }
    await record.handle.resume?.()
    record.segmentStartedAt = this.#now()
    record.state = 'recording'
    record.overlay?.setState({
      state: 'recording',
      durationSec: Math.floor(record.accumulatedActiveMs / 1_000),
      includeSystemAudio: record.includeSystemAudio,
      includeMicrophone: record.includeMicrophone
    })
    record.task.emitProgress({
      phase: 'running',
      captureState: 'recording',
      durationMs: record.accumulatedActiveMs,
      includeSystemAudio: record.includeSystemAudio,
      includeMicrophone: record.includeMicrophone,
      message: 'recording'
    })
    return {
      taskId: record.taskId,
      state: 'recording',
      durationMs: record.accumulatedActiveMs
    }
  }

  /** 暂停正在进行的录制会话 */
  async pause(taskId: string, caller: CallerIdentity): Promise<MediaCapturePauseResumeResponse> {
    const record = this.#requireSession(taskId)
    this.#assertCallerOwnsSession(record, caller)
    return this.#pauseRecord(record)
  }

  /** 恢复已暂停的录制会话 */
  async resume(taskId: string, caller: CallerIdentity): Promise<MediaCapturePauseResumeResponse> {
    const record = this.#requireSession(taskId)
    this.#assertCallerOwnsSession(record, caller)
    return this.#resumeRecord(record)
  }

  async stop(
    taskId: string,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<MediaCaptureStopResponse> {
    const record = this.#requireSession(taskId)
    this.#assertCallerOwnsSession(record, caller)

    if (record.finalizePromise) {
      return record.finalizePromise
    }

    if (record.state === 'selecting' || record.state === 'armed' || record.state === 'countdown') {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        `Capture session "${taskId}" has not started recording yet (state=${record.state}); use cancel instead`,
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }

    if ((record.state !== 'recording' && record.state !== 'paused') || !record.handle) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        `Capture session "${taskId}" is not actively recording or paused (state=${record.state})`,
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }

    return this.#finalize(record, signal)
  }

  #finalize(
    record: CaptureSessionRecord,
    signal: AbortSignal
  ): Promise<MediaCaptureStopResponse> {
    if (record.finalizePromise) {
      return record.finalizePromise
    }

    const promise = (async (): Promise<MediaCaptureStopResponse> => {
      const handle = record.handle!
      const tempFilePath = handle.tempFilePath

      // 先结算有效录制时长，确保 finalizing / completed 阶段上报时长不含暂停段
      if (record.segmentStartedAt !== undefined) {
        record.accumulatedActiveMs += Math.max(0, this.#now() - record.segmentStartedAt)
        record.segmentStartedAt = undefined
      }
      record.durationMs = record.accumulatedActiveMs
      record.state = 'finalizing'

      // 停机阶段立刻停计时器并注销临时热键，同时保留遮罩展示 saving 状态直到落盘结束
      if (record.durationTimer) {
        clearInterval(record.durationTimer)
        record.durationTimer = undefined
      }
      if (record.unregisterHotkeys) {
        const unregister = record.unregisterHotkeys
        record.unregisterHotkeys = undefined
        try {
          unregister()
        } catch (error) {
          console.warn('注销录制临时全局热键失败', error)
        }
      }
      record.overlay?.setState({
        state: 'finalizing',
        durationSec: Math.floor(record.durationMs / 1_000)
      })
      record.task.emitProgress({
        phase: 'finalizing',
        percent: 90,
        captureState: 'finalizing',
        durationMs: record.durationMs,
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone
      })

      let tempMovedOrPreserved = false
      let rawCaptureNonEmpty = false
      try {
        // paused 态直接 stop()，严禁先 resume() 避免多录杂帧
        const stopResult = await handle.stop()
        record.bytesWritten = stopResult.bytesWritten
        // 非交互且从未暂停的旧路径保留适配器返回时长，确保向后兼容；交互或暂停过则严格用有效时长累加器
        record.durationMs =
          !record.interactive && !record.hasPaused && stopResult.durationMs > 0
            ? stopResult.durationMs
            : record.accumulatedActiveMs

        const tempStat = await fs.stat(tempFilePath).catch(() => null)
        if (!tempStat || !tempStat.isFile() || tempStat.size <= 0) {
          throw createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.executionFailed,
            'Capture stopped without writing any non-empty media data',
            { primitiveId: 'media.capture', stage: 'finalizing' }
          )
        }
        rawCaptureNonEmpty = true

        const effectiveRegion =
          record.mode === 'window' ? undefined : (record.activeRegion ?? record.options.region)
        const needsRegionCrop =
          (record.mode === 'region' || record.croppedFromFullscreen) && effectiveRegion !== undefined
        const needsTranscode =
          needsRegionCrop ||
          record.options.container !== 'webm' ||
          record.options.frameRate !== undefined

        let outputBytes: number
        if (needsTranscode) {
          const crop = needsRegionCrop ? computePhysicalCaptureCrop(effectiveRegion!) : undefined
          const transcodeJob: ResolvedMediaTranscodeJob = {
            taskId: `${record.taskId}-remux`,
            inputPath: tempFilePath,
            outputPath: record.options.outputPath,
            overwrite: record.options.overwrite,
            container: record.options.container,
            extractAudioOnly: false,
            stripAudio: !record.includeSystemAudio && !record.includeMicrophone,
            ...(record.options.frameRate !== undefined ? { frameRate: record.options.frameRate } : {}),
            ...(crop !== undefined ? { crop } : {})
          }

          const transcodeRes = await this.#core.limiter.run(record.pluginKey, signal, () =>
            this.#driver.transcode(transcodeJob, {
              signal,
              onProgress: (payload) => record.task.emitProgress(payload),
              onToolUsed: (toolId) => {
                if (record.pluginId) this.#core.commonLibs.recordLease(toolId, record.pluginId)
              }
            })
          )
          outputBytes = transcodeRes.outputBytes
        } else {
          outputBytes = await commitAtomicMediaOutput(
            tempFilePath,
            record.options.outputPath,
            record.options.overwrite,
            'Captured media file is empty'
          )
          tempMovedOrPreserved = true
        }

        record.state = 'completed'
        record.task.emitProgress({
          phase: 'completed',
          percent: 100,
          captureState: 'completed',
          durationMs: record.durationMs,
          outputPath: record.options.outputPath,
          outputBytes,
          includeSystemAudio: record.includeSystemAudio,
          includeMicrophone: record.includeMicrophone
        })
        return {
          taskId: record.taskId,
          outputBytes,
          durationMs: record.durationMs,
          container: record.options.container
        }
      } catch (error) {
        const cancelled = isCancelError(error) || signal.aborted || record.task.signal.aborted
        let finalError: unknown = error
        let errorMessage = error instanceof Error ? error.message : String(error)

        // 转码失败（非用户取消）且原始 .webm 非空时，原子保留原片为同目录 <basename>.raw.webm 防丢数据
        if (!cancelled && rawCaptureNonEmpty && !tempMovedOrPreserved) {
          const preservedPath = await this.#preserveRawWebm(tempFilePath, record.options.outputPath)
          if (preservedPath) {
            tempMovedOrPreserved = true
            errorMessage = `${errorMessage} (raw recording preserved at: ${preservedPath})`
            if (error instanceof Error) {
              error.message = errorMessage
              finalError = error
            } else {
              finalError = new Error(errorMessage)
            }
          }
        }

        record.state = cancelled ? 'cancelled' : 'failed'
        record.errorMessage = errorMessage
        record.task.emitProgress({
          phase: record.state === 'cancelled' ? 'cancelled' : 'failed',
          captureState: record.state,
          durationMs: record.durationMs,
          message: record.errorMessage
        })
        throw finalError
      } finally {
        if (!tempMovedOrPreserved) {
          await fs.unlink(tempFilePath).catch(() => undefined)
        }
        await this.#teardownInteractive(record)
        record.task.finish()
      }
    })()

    record.finalizePromise = promise
    return promise
  }

  getStatus(request: MediaCaptureStatusRequest, caller: CallerIdentity): MediaCaptureStatusResponse {
    const items: MediaCaptureSessionStatusItem[] = []
    for (const record of this.#sessions.values()) {
      if (request.taskId !== undefined && record.taskId !== request.taskId) continue
      if (!this.#canCallerViewSession(record, caller)) continue
      const isLiveRecording = record.state === 'recording' || record.state === 'paused'
      const bytesWritten =
        isLiveRecording && record.handle ? record.handle.getBytesWritten() : record.bytesWritten
      const durationMs = isLiveRecording ? this.#getEffectiveDurationMs(record) : record.durationMs
      items.push({
        taskId: record.taskId,
        state: record.state,
        mode: record.mode,
        durationMs,
        bytesWritten,
        startedAt: record.startedAt,
        outputPath: record.options.outputPath,
        includeSystemAudio: record.includeSystemAudio,
        includeMicrophone: record.includeMicrophone,
        ...(record.cursorEffectsActive !== undefined
          ? { cursorEffectsActive: record.cursorEffectsActive }
          : {}),
        ...(record.cursorEffectsError !== undefined ? { cursorEffectsError: record.cursorEffectsError } : {}),
        ...(record.errorMessage !== undefined ? { errorMessage: record.errorMessage } : {})
      })
    }
    return { sessions: items }
  }

  async stopAll(): Promise<void> {
    const active = Array.from(this.#sessions.values()).filter((s) => isActiveCaptureState(s.state))
    await Promise.allSettled(
      active.map(async (record) => {
        if (record.segmentStartedAt !== undefined) {
          record.accumulatedActiveMs += Math.max(0, this.#now() - record.segmentStartedAt)
          record.segmentStartedAt = undefined
        }
        record.durationMs = record.accumulatedActiveMs
        record.state = 'cancelled'
        record.countdownAbort?.abort()
        const tmp = record.handle?.tempFilePath ?? record.tempFilePath
        await record.handle?.cancel().catch(() => undefined)
        await this.#teardownInteractive(record)
        if (tmp) await fs.unlink(tmp).catch(() => undefined)
        record.task.finish()
      })
    )
    this.#adapter.dispose?.()
  }

  #cancelSession(record: CaptureSessionRecord, reason: string): void {
    if (!CANCELLABLE_CAPTURE_STATES.has(record.state)) return
    if (record.segmentStartedAt !== undefined) {
      record.accumulatedActiveMs += Math.max(0, this.#now() - record.segmentStartedAt)
      record.segmentStartedAt = undefined
    }
    record.durationMs = record.accumulatedActiveMs
    record.state = 'cancelled'
    record.errorMessage = reason
    record.countdownAbort?.abort()
    record.task.emitProgress({
      phase: 'cancelled',
      captureState: 'cancelled',
      durationMs: record.durationMs,
      message: reason
    })
    void Promise.resolve()
      .then(() => record.handle?.cancel())
      .catch(() => undefined)
      .then(() => this.#teardownInteractive(record))
      .finally(async () => {
        await fs.unlink(record.tempFilePath).catch(() => undefined)
        record.task.finish()
      })
  }

  #handleUnexpectedError(record: CaptureSessionRecord, errMsg: string): void {
    if (record.state !== 'recording' && record.state !== 'paused') return
    if (record.segmentStartedAt !== undefined) {
      record.accumulatedActiveMs += Math.max(0, this.#now() - record.segmentStartedAt)
      record.segmentStartedAt = undefined
    }
    record.durationMs = record.accumulatedActiveMs
    record.state = 'failed'
    record.errorMessage = errMsg
    record.task.emitProgress({
      phase: 'failed',
      captureState: 'failed',
      durationMs: record.durationMs,
      errorCode: TOOL_RUNTIME_ERROR_CODES.executionFailed,
      retryable: true,
      userAction: 'retry',
      message: errMsg
    })
    void Promise.resolve()
      .then(() => this.#teardownInteractive(record))
      .finally(async () => {
        await fs.unlink(record.tempFilePath).catch(() => undefined)
        record.task.finish()
      })
  }

  async #teardownInteractive(record: CaptureSessionRecord): Promise<void> {
    if (record.durationTimer) {
      clearInterval(record.durationTimer)
      record.durationTimer = undefined
    }
    if (record.countdownAbort) {
      record.countdownAbort.abort()
      record.countdownAbort = undefined
    }
    if (record.unregisterHotkeys) {
      const unregister = record.unregisterHotkeys
      record.unregisterHotkeys = undefined
      try {
        unregister()
      } catch (error) {
        console.warn('注销录制临时全局热键失败', error)
      }
    }
    if (record.interactiveTornDown) return
    record.interactiveTornDown = true

    if (!record.handle) {
      this.#adapter.dispose?.()
    }

    if (record.overlayAbort) {
      record.overlayAbort.abort()
      record.overlayAbort = undefined
    }
    const overlay = record.overlay
    record.overlay = undefined
    if (overlay) {
      try {
        await overlay.close()
      } catch (error) {
        console.warn('关闭交互式录制遮罩失败', error)
      }
    }
    const restore = record.restoreCallerWindow
    record.restoreCallerWindow = undefined
    if (restore) {
      try {
        restore()
      } catch (error) {
        console.warn('恢复录制调用方窗口失败', error)
      }
    }
  }

  async #resolveScreenSource(displayId?: string): Promise<MediaCaptureSourceItem | undefined> {
    if (this.#adapter.resolveScreenSourceByDisplayId) {
      return this.#adapter.resolveScreenSourceByDisplayId(displayId)
    }
    const sources = await this.#adapter.listSources({ includeScreens: true, includeWindows: false })
    const screens = sources.filter((s) => s.kind === 'screen')
    if (screens.length === 0) return undefined
    if (displayId !== undefined && displayId !== '') {
      const targetId = String(displayId)
      const exact = screens.find((s) => s.displayId !== undefined && String(s.displayId) === targetId)
      if (exact) return exact
      // 单屏且 displayId 为空串时安全回退唯一屏幕源
      if (screens.length === 1 && (!screens[0]?.displayId || screens[0].displayId === '')) {
        return screens[0]
      }
      return undefined
    }
    return screens[0]
  }

  async #verifyWindowAlive(sourceId: string): Promise<boolean> {
    if (this.#adapter.verifyWindowSourceAlive) {
      return this.#adapter.verifyWindowSourceAlive(sourceId)
    }
    const sources = await this.#adapter.listSources({ includeScreens: false, includeWindows: true })
    return sources.some((s) => s.kind === 'window' && s.id === sourceId)
  }

  async #preserveRawWebm(tempFilePath: string, outputPath: string): Promise<string | undefined> {
    try {
      const targetRawPath = await resolvePreservedRawWebmPath(outputPath, this.#now())
      await fs.rename(tempFilePath, targetRawPath)
      return targetRawPath
    } catch (error) {
      console.warn('转码失败后保留原始 .webm 录制文件失败', error)
      return undefined
    }
  }

  #getEffectiveDurationMs(record: CaptureSessionRecord): number {
    if (record.state === 'recording' && record.segmentStartedAt !== undefined) {
      return record.accumulatedActiveMs + Math.max(0, this.#now() - record.segmentStartedAt)
    }
    return record.accumulatedActiveMs
  }

  #requireSession(taskId: string): CaptureSessionRecord {
    const record = this.#sessions.get(taskId)
    if (!record) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskNotFound,
        `Capture session "${taskId}" was not found`,
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }
    return record
  }

  #canCallerViewSession(record: CaptureSessionRecord, caller: CallerIdentity): boolean {
    if (isHostCaller(caller)) return true
    if (record.ownerWebContentsId === caller.webContentsId) return true
    const callerPluginId = resolvePluginPrincipal(caller)?.pluginId
    return callerPluginId !== undefined && record.pluginId === callerPluginId
  }

  #assertCallerOwnsSession(record: CaptureSessionRecord, caller: CallerIdentity): void {
    if (!this.#canCallerViewSession(record, caller)) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.pathDenied,
        'Caller is not authorized to control this capture session',
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }
  }
}
