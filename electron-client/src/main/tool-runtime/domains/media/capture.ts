import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import type { CallerIdentity } from '../../../../contracts/capabilities.js'
import { TOOL_RUNTIME_ERROR_CODES } from '../../../../contracts/tool-runtime/common.js'
import type {
  MediaCaptureContainer,
  MediaCaptureMode,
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
import type { ToolRuntimeCoreContext } from '../../core/domain-types.js'
import { createToolRuntimeError } from '../../core/errors.js'
import type { ManagedToolTask } from '../../core/task-manager.js'
import type { MediaDomainDriver, ResolvedMediaTranscodeJob } from './driver.js'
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
  readonly sourceId: string
  readonly mode: MediaCaptureMode
  readonly outputPath: string
  readonly overwrite: boolean
  readonly container: MediaCaptureContainer
  readonly frameRate?: number
  readonly includeSystemAudio: boolean
  readonly includeMicrophone: boolean
  readonly showCursor: boolean
  readonly region?: MediaCaptureRegion
}

export interface MediaCaptureAdapterStartParams extends ResolvedMediaCaptureStartOptions {
  readonly tempFilePath: string
  readonly onUnexpectedError: (errorMessage: string) => void
}

export interface MediaCaptureActiveHandle {
  readonly tempFilePath: string
  getBytesWritten(): number
  stop(): Promise<{ readonly bytesWritten: number; readonly durationMs: number }>
  cancel(): Promise<void>
}

export interface MediaCaptureAdapter {
  listSources(request: MediaCaptureSourcesRequest): Promise<readonly MediaCaptureSourceItem[]>
  startRecording(params: MediaCaptureAdapterStartParams): Promise<MediaCaptureActiveHandle>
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

interface ElectronCaptureRuntime {
  readonly BrowserWindow?: new (options: Record<string, unknown>) => {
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
      scaleFactor: number
    }>
  }
  readonly ipcMain?: {
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void
    removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void
  }
}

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
}

/**
 * 构造注入到离屏渲染进程执行的纯 JavaScript 录制脚本：
 * 严禁在模板字符串内混入任何 TypeScript 类型注解或泛型语法，避免渲染器 V8 解析抛出 SyntaxError。
 */
export function buildOffscreenCaptureScript(config: OffscreenCaptureScriptConfig): string {
  const recorderConfig = JSON.stringify({
    sourceId: config.sourceId,
    frameRate: config.frameRate,
    includeSystemAudio: config.includeSystemAudio,
    includeMicrophone: config.includeMicrophone,
    baseUrl: config.baseUrl,
    token: config.token
  })
  return `(async () => {
    const cfg = ${recorderConfig};
    const headers = { 'x-capture-token': cfg.token };
    const post = (endpoint, body) => fetch(cfg.baseUrl + endpoint, { method: 'POST', headers, body }).catch(() => {});
    const videoConstraint = {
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
    const videoTracks = desktopStream.getVideoTracks();
    const sourceStreams = [desktopStream, microphoneStream].filter(Boolean);
    let audioContext = null;
    let stream = desktopStream;
    if (microphoneStream) {
      if (cfg.includeSystemAudio) {
        audioContext = new AudioContext();
        const destination = audioContext.createMediaStreamDestination();
        for (const sourceStream of sourceStreams) {
          audioContext.createMediaStreamSource(sourceStream).connect(destination);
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
    const pendingPosts = new Set();
    recorder.ondataavailable = async (ev) => {
      if (ev.data && ev.data.size > 0) {
        const request = post('/chunk', await ev.data.arrayBuffer());
        pendingPosts.add(request);
        await request;
        pendingPosts.delete(request);
      }
    };
    recorder.onerror = (ev) => {
      void post('/error', ev && ev.error ? ev.error.message : 'MediaRecorder error');
    };
    recorder.onstop = async () => {
      await Promise.allSettled([...pendingPosts]);
      for (const t of stream.getTracks()) t.stop();
      for (const sourceStream of sourceStreams) {
        for (const t of sourceStream.getTracks()) t.stop();
      }
      await audioContext?.close();
      void post('/stopped', '');
    };
    recorder.start(500);
  })()`
}

/**
 * 默认 Electron 离屏沙箱录制适配器：
 * 严禁在无 Electron 运行时造假源或模拟录制。
 */
export class ElectronMediaCaptureAdapter implements MediaCaptureAdapter {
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

  async startRecording(params: MediaCaptureAdapterStartParams): Promise<MediaCaptureActiveHandle> {
    const electron = tryLoadElectronRuntime()
    if (!electron?.BrowserWindow) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.capabilityUnsupported,
        'Offscreen sandboxed screen recording requires the Electron runtime',
        { primitiveId: 'media.capture', stage: 'executing' }
      )
    }

    await fs.mkdir(path.dirname(params.tempFilePath), { recursive: true })
    const sessionToken = randomBytes(24).toString('hex')
    const sessionTokenBuf = Buffer.from(sessionToken, 'utf8')
    const writeStream: WriteStream = createWriteStream(params.tempFilePath)
    const startedAt = Date.now()
    let bytesWritten = 0
    let stopped = false
    let acceptChunks = true
    let streamWriteError: Error | null = null
    let stopResolve: (() => void) | null = null
    let stopReject: ((err: Error) => void) | null = null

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
    const ingestServer = http.createServer((req, res) => {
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

    const port = await new Promise<number>((resolve, reject) => {
      ingestServer.once('error', reject)
      ingestServer.listen(0, '127.0.0.1', () => {
        const addr = ingestServer.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind local capture ingest server'))
          return
        }
        resolve(addr.port)
      })
    })
    const baseUrl = `http://127.0.0.1:${port}`

    const win = new electron.BrowserWindow({
      show: false,
      width: 320,
      height: 180,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    })

    const cleanupResources = async (): Promise<void> => {
      if (!win.isDestroyed()) {
        win.destroy()
      }
      await new Promise<void>((resolve) => {
        ingestServer.close(() => resolve())
      })
      await new Promise<void>((resolve) => {
        if (writeStream.closed) {
          resolve()
          return
        }
        writeStream.end(() => resolve())
      })
    }

    win.on('closed', () => {
      if (!stopped) {
        stopped = true
        void cleanupResources().finally(() => {
          params.onUnexpectedError('Offscreen capture window closed unexpectedly')
        })
      }
    })

    try {
      await win.loadURL('data:text/html;charset=utf-8,<!doctype html><html><body></body></html>')
      const captureScript = buildOffscreenCaptureScript({
        sourceId: params.sourceId,
        frameRate: params.frameRate ?? 30,
        includeSystemAudio: params.includeSystemAudio,
        includeMicrophone: params.includeMicrophone,
        baseUrl,
        token: sessionToken
      })
      await win.webContents.executeJavaScript(captureScript)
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
      stop: async () => {
        if (stopped) {
          if (streamWriteError) {
            throw createToolRuntimeError(
              TOOL_RUNTIME_ERROR_CODES.executionFailed,
              `Capture temp file write failed: ${streamWriteError.message}`,
              { primitiveId: 'media.capture', stage: 'executing' }
            )
          }
          return { bytesWritten, durationMs: Math.max(0, Date.now() - startedAt) }
        }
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
            }, 5_000)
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
            void win.webContents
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
        return { bytesWritten, durationMs: Math.max(0, Date.now() - startedAt) }
      },
      cancel: async () => {
        stopped = true
        await cleanupResources()
      }
    }
  }
}

interface CaptureSessionRecord {
  readonly taskId: string
  readonly mode: MediaCaptureMode
  readonly options: ResolvedMediaCaptureStartOptions
  readonly ownerWebContentsId: number
  readonly pluginId?: string
  readonly pluginKey: string
  readonly startedAt: number
  readonly task: ManagedToolTask
  handle?: MediaCaptureActiveHandle
  state: MediaCaptureSessionState
  bytesWritten: number
  durationMs: number
  errorMessage?: string
}

export class MediaCaptureSessionManager {
  readonly #core: ToolRuntimeCoreContext
  readonly #driver: MediaDomainDriver
  readonly #adapter: MediaCaptureAdapter
  readonly #sessions = new Map<string, CaptureSessionRecord>()

  constructor(
    core: ToolRuntimeCoreContext,
    driver: MediaDomainDriver,
    adapter?: MediaCaptureAdapter
  ) {
    this.#core = core
    this.#driver = driver
    this.#adapter = adapter ?? new ElectronMediaCaptureAdapter()
  }

  async listSources(request: MediaCaptureSourcesRequest): Promise<readonly MediaCaptureSourceItem[]> {
    return this.#adapter.listSources(request)
  }

  async start(
    options: ResolvedMediaCaptureStartOptions,
    caller: CallerIdentity,
    auth: { readonly pluginKey: string; readonly pluginId?: string },
    upstreamSignal: AbortSignal
  ): Promise<MediaCaptureStartResponse> {
    // 先检查输出路径覆盖策略，避免录制完成后才因 overwrite=false 失败
    await prepareAtomicMediaOutputTarget(options.outputPath, options.overwrite)

    const task = this.#core.tasks.createTask({
      requestedTaskId: options.taskId,
      primitiveId: 'media.capture',
      caller,
      upstreamSignal
    })

    const tempFilePath = buildCaptureTempWebmPath(options.outputPath, task.taskId)
    await fs.unlink(tempFilePath).catch(() => undefined)

    const startedAt = Date.now()
    const record: CaptureSessionRecord = {
      taskId: task.taskId,
      mode: options.mode,
      options: { ...options, taskId: task.taskId },
      ownerWebContentsId: caller.webContentsId,
      ...(auth.pluginId ? { pluginId: auth.pluginId } : {}),
      pluginKey: auth.pluginKey,
      startedAt,
      task,
      state: 'recording',
      bytesWritten: 0,
      durationMs: 0
    }
    this.#sessions.set(task.taskId, record)

    const handleAbort = (): void => {
      if (record.state !== 'recording') return
      record.state = 'cancelled'
      record.durationMs = Math.max(0, Date.now() - record.startedAt)
      record.errorMessage = 'Capture session was cancelled'
      task.emitProgress({ phase: 'cancelled', message: record.errorMessage })
      void Promise.resolve()
        .then(() => record.handle?.cancel())
        .finally(async () => {
          await fs.unlink(tempFilePath).catch(() => undefined)
          task.finish()
        })
    }
    task.signal.addEventListener('abort', handleAbort, { once: true })

    try {
      const handle = await this.#adapter.startRecording({
        ...record.options,
        tempFilePath,
        onUnexpectedError: (errMsg) => {
          if (record.state !== 'recording') return
          record.state = 'failed'
          record.durationMs = Math.max(0, Date.now() - record.startedAt)
          record.errorMessage = errMsg
          task.emitProgress({
            phase: 'failed',
            errorCode: TOOL_RUNTIME_ERROR_CODES.executionFailed,
            retryable: true,
            userAction: 'retry',
            message: errMsg
          })
          void fs.unlink(tempFilePath).catch(() => undefined)
          task.finish()
        }
      })
      if (task.signal.aborted || record.state !== 'recording') {
        await handle.cancel().catch(() => undefined)
        await fs.unlink(tempFilePath).catch(() => undefined)
        task.finish()
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.taskCancelled,
          'Capture session was cancelled during startup',
          { primitiveId: 'media.capture', stage: 'executing' }
        )
      }
      record.handle = handle
      task.emitProgress({ phase: 'running', percent: 0, message: 'recording' })
      return {
        taskId: task.taskId,
        state: 'recording',
        startedAt
      }
    } catch (error) {
      task.signal.removeEventListener('abort', handleAbort)
      if (record.state === 'recording') {
        record.state = 'failed'
        record.errorMessage = error instanceof Error ? error.message : String(error)
      }
      await fs.unlink(tempFilePath).catch(() => undefined)
      task.finish()
      throw error
    }
  }

  async stop(
    taskId: string,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<MediaCaptureStopResponse> {
    const record = this.#sessions.get(taskId)
    if (!record) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskNotFound,
        `Capture session "${taskId}" was not found`,
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }
    this.#assertCallerOwnsSession(record, caller)

    if (record.state !== 'recording' || !record.handle) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.invalidRequest,
        `Capture session "${taskId}" is not actively recording (state=${record.state})`,
        { primitiveId: 'media.capture', stage: 'validation' }
      )
    }

    const tempFilePath = record.handle.tempFilePath
    record.state = 'finalizing'
    record.task.emitProgress({ phase: 'finalizing', percent: 90 })

    let tempMovedToTarget = false
    try {
      const stopResult = await record.handle.stop()
      record.bytesWritten = stopResult.bytesWritten
      record.durationMs = stopResult.durationMs

      const tempStat = await fs.stat(tempFilePath).catch(() => null)
      if (!tempStat || !tempStat.isFile() || tempStat.size <= 0) {
        throw createToolRuntimeError(
          TOOL_RUNTIME_ERROR_CODES.executionFailed,
          'Capture stopped without writing any non-empty media data',
          { primitiveId: 'media.capture', stage: 'finalizing' }
        )
      }

      const needsRegionCrop = record.options.mode === 'region' && record.options.region !== undefined
      const needsTranscode =
        needsRegionCrop ||
        record.options.container !== 'webm' ||
        record.options.frameRate !== undefined

      let outputBytes: number
      if (needsTranscode) {
        const crop = needsRegionCrop ? computePhysicalCaptureCrop(record.options.region!) : undefined
        const transcodeJob: ResolvedMediaTranscodeJob = {
          taskId: `${record.taskId}-remux`,
          inputPath: tempFilePath,
          outputPath: record.options.outputPath,
          overwrite: record.options.overwrite,
          container: record.options.container,
          extractAudioOnly: false,
          stripAudio: !record.options.includeSystemAudio && !record.options.includeMicrophone,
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
        tempMovedToTarget = true
      }

      record.state = 'completed'
      record.task.emitProgress({ phase: 'completed', percent: 100 })
      return {
        taskId: record.taskId,
        outputBytes,
        durationMs: record.durationMs,
        container: record.options.container
      }
    } catch (error) {
      const hostCode = (error as { details?: { hostCode?: string } } | null)?.details?.hostCode
      record.state = hostCode === TOOL_RUNTIME_ERROR_CODES.taskCancelled ? 'cancelled' : 'failed'
      record.errorMessage = error instanceof Error ? error.message : String(error)
      record.task.emitProgress({
        phase: record.state === 'cancelled' ? 'cancelled' : 'failed',
        message: record.errorMessage
      })
      throw error
    } finally {
      if (!tempMovedToTarget) {
        await fs.unlink(tempFilePath).catch(() => undefined)
      }
      record.task.finish()
    }
  }

  getStatus(request: MediaCaptureStatusRequest, caller: CallerIdentity): MediaCaptureStatusResponse {
    const items: MediaCaptureSessionStatusItem[] = []
    for (const record of this.#sessions.values()) {
      if (request.taskId !== undefined && record.taskId !== request.taskId) continue
      if (!this.#canCallerViewSession(record, caller)) continue
      const bytesWritten =
        record.state === 'recording' && record.handle
          ? record.handle.getBytesWritten()
          : record.bytesWritten
      const durationMs =
        record.state === 'recording' ? Math.max(0, Date.now() - record.startedAt) : record.durationMs
      items.push({
        taskId: record.taskId,
        state: record.state,
        mode: record.mode,
        durationMs,
        bytesWritten,
        ...(record.errorMessage !== undefined ? { errorMessage: record.errorMessage } : {})
      })
    }
    return { sessions: items }
  }

  async stopAll(): Promise<void> {
    const active = Array.from(this.#sessions.values()).filter((s) => s.state === 'recording')
    await Promise.allSettled(
      active.map(async (record) => {
        record.state = 'cancelled'
        const tmp = record.handle?.tempFilePath
        await record.handle?.cancel()
        if (tmp) await fs.unlink(tmp).catch(() => undefined)
        record.task.finish()
      })
    )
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
