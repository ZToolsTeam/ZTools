import crypto from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { BrowserWindow, desktopCapturer, globalShortcut, screen, session, type DesktopCapturerSource, type Display } from 'electron'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { t } from '../i18n/index.js'
import type { RegionSelectorPort } from '../platform/region-capture.js'
import type { DesktopWindowCandidate, WindowPickerPort } from '../platform/window-picker.js'
import type { ScreenRectangle } from './screen-service.js'
import { formatBytes, type HostSystemCommands } from './host-plugins/shared-utils.js'

export type CaptureMode = 'window' | 'region' | 'screen' | 'desktop'
export type AudioMode = 'none' | 'system' | 'mic' | 'both'
export type RecordFormat = 'mp4' | 'webm' | 'gif'
export type RecordQuality = 'standard' | 'high' | 'ultra'
export type RecorderState = 'idle' | 'starting' | 'countdown' | 'recording' | 'paused' | 'finalizing'

export interface SelectedRegionInfo {
  x: number
  y: number
  width: number
  height: number
  displayId?: string
  displayBounds?: ScreenRectangle
  scaleFactor?: number
}

export interface RecorderDisplaySource {
  id: string
  displayId: string
  name: string
  width: number
  height: number
  scaleFactor: number
  primary: boolean
  bounds: ScreenRectangle
  thumbnailDataUrl?: string
}

export interface RecorderWindowSource {
  id: string
  name: string
  thumbnailDataUrl?: string
  appIconDataUrl?: string
}

export interface RecorderSourcesSnapshot {
  ok: true
  displays: RecorderDisplaySource[]
  windows: RecorderWindowSource[]
  capabilities: {
    systemAudio: boolean
    microphone: boolean
    windowCapture: boolean
    regionCapture: boolean
    gifAvailable: boolean
    platform: NodeJS.Platform
  }
}

export interface StartRecordingParams {
  captureMode?: CaptureMode
  sourceId?: string
  sourceName?: string
  region?: SelectedRegionInfo
  audioMode?: AudioMode
  fps?: number
  format?: RecordFormat
  quality?: RecordQuality
  countdownSec?: number
  hideMainWindow?: boolean
  saveDir?: string
  outputPath?: string
}

export interface ActiveRecorderSessionSnapshot {
  id: string
  captureMode: CaptureMode
  sourceName: string
  audioMode: AudioMode
  format: RecordFormat
  fps: number
  outputPath: string
  startedAt: number
  state: RecorderState
  paused: boolean
  durationMs: number
  bytesWritten: number
}

export interface RecorderStatusSnapshot {
  ok: true
  success: true
  recording: boolean
  paused: boolean
  state: RecorderState
  countdownRemaining: number
  sessions: ActiveRecorderSessionSnapshot[]
}

export interface RecordBarCallbacks {
  onStop: () => void
  onPauseToggle: () => void
  onCancel: () => void
  onRestore: () => void
}

export interface RecordBarControllerPort {
  showForRecorder(
    params: { duration?: number; paused?: boolean; countdown?: number; modeLabel?: string },
    callbacks: RecordBarCallbacks
  ): Promise<void>
  updateForRecorder(params: { duration?: number; paused?: boolean; countdown?: number }): void
  hideForRecorder(): void
}

export interface RecordedFileEntry {
  name: string
  path: string
  sizeBytes: number
  mtimeMs: number
}

export interface ScreenRecorderPort {
  listSources(signal?: AbortSignal): Promise<RecorderSourcesSnapshot>
  listRecordings(
    saveDir: string | undefined,
    authorizeOutputPath: (rawPath: string, caller?: CallerIdentity) => Promise<string>,
    caller?: CallerIdentity
  ): Promise<{ ok: boolean; saveDir: string; files: RecordedFileEntry[]; error?: string }>
  selectRegion(
    caller?: CallerIdentity,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; cancelled?: boolean; region?: SelectedRegionInfo; error?: string }>
  pickWindow(
    caller?: CallerIdentity,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; cancelled?: boolean; window?: DesktopWindowCandidate; error?: string }>
  startRecording(
    params: StartRecordingParams,
    authorizeOutputPath: (rawPath: string, caller?: CallerIdentity) => Promise<string>,
    caller?: CallerIdentity,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>>
  pauseRecording(): Promise<Record<string, unknown>>
  resumeRecording(): Promise<Record<string, unknown>>
  stopRecording(sessionId?: string): Promise<Record<string, unknown>>
  cancelRecording(): Promise<Record<string, unknown>>
  getStatus(): RecorderStatusSnapshot
  stop(): Promise<void>
}

export interface RecorderCaptureHandle {
  pause(): Promise<void>
  resume(): Promise<void>
  stop(): Promise<{ mimeType: string; bytesWritten: number }>
  cancel(): Promise<void>
  destroy(): Promise<void>
}

export interface RecorderCaptureStartConfig {
  source: DesktopCapturerSource
  captureMode: CaptureMode
  audioMode: AudioMode
  fps: number
  format: RecordFormat
  videoBitsPerSecond: number
  tempPath: string
  cropRect?: { x: number; y: number; width: number; height: number; displayWidth: number; displayHeight: number } | undefined
  onBytesWritten: (totalBytes: number) => void
  onTrackEnded: () => void
  onError: (message: string) => void
}

export interface ScreenRecorderDeps {
  getDesktopSources?: (options: Electron.SourcesOptions) => Promise<DesktopCapturerSource[]>
  getAllDisplays?: () => Display[]
  getPrimaryDisplay?: () => Display
  regionSelector?: RegionSelectorPort | undefined
  windowPicker?: WindowPickerPort | undefined
  hideCallerWindow?: ((caller: CallerIdentity | undefined) => (() => void) | undefined) | undefined
  recordBar?: RecordBarControllerPort | undefined
  runCommand?: HostSystemCommands['runCommand']
  createRegionOutline?: (rect: ScreenRectangle) => { close: () => void }
  registerHotkeys?: (handlers: { onStop: () => void; onPauseToggle: () => void }) => () => void
  startCapture?: (config: RecorderCaptureStartConfig) => Promise<RecorderCaptureHandle>
  platform?: NodeJS.Platform
}

const VALID_FPS = new Set([15, 24, 30, 60])
const VALID_FORMATS = new Set<RecordFormat>(['mp4', 'webm', 'gif'])
const VALID_MODES = new Set<CaptureMode>(['window', 'region', 'screen', 'desktop'])
const VALID_AUDIO_MODES = new Set<AudioMode>(['none', 'system', 'mic', 'both'])
const QUALITY_BITRATES: Readonly<Record<RecordQuality, number>> = {
  standard: 4_000_000,
  high: 8_000_000,
  ultra: 14_000_000
}
const RECORDER_PARTITION = 'ztools-screen-recorder'
const IGNORED_WINDOW_TITLES = new Set([
  '',
  'ZTools Recorder Worker',
  'ZTools Recording Area',
  'Program Manager',
  'Windows Input Experience',
  'NVIDIA GeForce Overlay'
])

function isNonBlackThumbnail(thumbnail: DesktopCapturerSource['thumbnail'] | undefined): boolean {
  if (!thumbnail || thumbnail.isEmpty()) return false
  if (typeof thumbnail.toBitmap !== 'function') return true
  try {
    const buf = thumbnail.toBitmap()
    if (!buf || buf.length < 16) return false
    const step = Math.max(4, Math.floor(buf.length / 256) * 4)
    for (let i = 0; i + 2 < buf.length; i += step) {
      if (buf[i]! > 10 || buf[i + 1]! > 10 || buf[i + 2]! > 10) return true
    }
    return false
  } catch {
    return true
  }
}

function isIgnoredWindowTitle(title: string): boolean {
  if (!title || IGNORED_WINDOW_TITLES.has(title)) return true
  return title === t('recordBar.title', undefined, 'zh-CN') || title === t('recordBar.title', undefined, 'en-US')
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function makeEven(n: number): number {
  const rounded = Math.max(2, Math.round(n))
  return rounded % 2 === 0 ? rounded : rounded - 1
}

function containsRect(outer: ScreenRectangle, inner: ScreenRectangle): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

function defaultRegionOutlineWindow(rect: ScreenRectangle): { close: () => void } {
  const pad = 3
  const bounds = {
    x: Math.round(rect.x - pad),
    y: Math.round(rect.y - pad),
    width: Math.max(24, Math.round(rect.width + pad * 2)),
    height: Math.max(24, Math.round(rect.height + pad * 2))
  }
  const win = new BrowserWindow({
    ...bounds,
    title: 'ZTools Recording Area',
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win.setIgnoreMouseEvents(true)
  win.setAlwaysOnTop(true, 'screen-saver')
  if (typeof win.setContentProtection === 'function') {
    win.setContentProtection(true)
  }
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden;box-sizing:border-box;}
    .frame{width:100%;height:100%;box-sizing:border-box;border:2px dashed rgba(255,77,79,0.92);border-radius:4px;box-shadow:inset 0 0 0 1px rgba(0,0,0,0.35);}
  </style></head><body><div class="frame"></div></body></html>`
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => {
    if (!win.isDestroyed()) win.showInactive()
  }).catch(() => undefined)
  return {
    close: () => {
      if (!win.isDestroyed()) win.destroy()
    }
  }
}

function defaultRegisterHotkeys(handlers: { onStop: () => void; onPauseToggle: () => void }): () => void {
  const registered: string[] = []
  const tryBind = (accelerator: string, fn: () => void) => {
    try {
      if (!globalShortcut.isRegistered(accelerator) && globalShortcut.register(accelerator, fn)) {
        registered.push(accelerator)
      }
    } catch {
      // ignore shortcut conflicts so recording is never blocked
    }
  }
  tryBind('CommandOrControl+Shift+R', handlers.onStop)
  tryBind('CommandOrControl+Shift+P', handlers.onPauseToggle)
  return () => {
    for (const acc of registered) {
      try {
        globalShortcut.unregister(acc)
      } catch {
        // ignore
      }
    }
  }
}

function buildRecorderWorkerHtml(params: {
  token: string
  fps: number
  format: RecordFormat
  audioMode: AudioMode
  videoBitsPerSecond: number
  cropRect?: { x: number; y: number; width: number; height: number; displayWidth: number; displayHeight: number } | undefined
}): string {
  const cfg = JSON.stringify({
    fps: params.fps,
    format: params.format,
    audioMode: params.audioMode,
    videoBitsPerSecond: params.videoBitsPerSecond,
    cropRect: params.cropRect ?? null
  })
  const token = JSON.stringify(params.token)
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>ZTools Recorder Worker</title></head>
<body>
<script>
(() => {
  const CFG = ${cfg};
  const TOKEN = ${token};
  let recorder = null;
  let displayStream = null;
  let micStream = null;
  let audioCtx = null;
  let canvasStream = null;
  let renderTimer = null;
  let hiddenVideo = null;
  let pendingChunks = Promise.resolve();
  let stopped = false;
  let activeMimeType = '';

  function postEvent(type, payload) {
    return fetch('/event', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-recorder-token': TOKEN },
      body: JSON.stringify({ type, ...(payload || {}) })
    }).catch(() => {});
  }

  function pickMimeType(format, hasAudio) {
    const candidates = format === 'mp4'
      ? (hasAudio
          ? ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,opus', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
          : ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'])
      : (hasAudio
          ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
          : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']);
    for (const mime of candidates) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    }
    return '';
  }

  function cleanupStreams() {
    if (renderTimer) {
      clearInterval(renderTimer);
      renderTimer = null;
    }
    if (hiddenVideo) {
      try { hiddenVideo.pause(); hiddenVideo.srcObject = null; } catch {}
      hiddenVideo = null;
    }
    for (const s of [canvasStream, displayStream, micStream]) {
      if (s) {
        for (const t of s.getTracks()) {
          try { t.stop(); } catch {}
        }
      }
    }
    canvasStream = null;
    displayStream = null;
    micStream = null;
    if (audioCtx) {
      try { audioCtx.close(); } catch {}
      audioCtx = null;
    }
  }

  async function buildCroppedVideoTrack(videoTrack, crop) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([videoTrack]);
    await video.play();
    if (video.videoWidth === 0 || video.videoHeight === 0) {
      await new Promise((resolve) => {
        const onMeta = () => { video.removeEventListener('loadedmetadata', onMeta); resolve(); };
        video.addEventListener('loadedmetadata', onMeta);
        setTimeout(resolve, 1500);
      });
    }
    hiddenVideo = video;
    const vw = video.videoWidth || crop.displayWidth;
    const vh = video.videoHeight || crop.displayHeight;
    const sxRatio = vw / Math.max(1, crop.displayWidth);
    const syRatio = vh / Math.max(1, crop.displayHeight);
    const sx = Math.max(0, Math.min(vw - 2, Math.round(crop.x * sxRatio)));
    const sy = Math.max(0, Math.min(vh - 2, Math.round(crop.y * syRatio)));
    const sw = Math.max(2, Math.min(vw - sx, Math.round(crop.width * sxRatio)));
    const sh = Math.max(2, Math.min(vh - sy, Math.round(crop.height * syRatio)));
    const outW = sw % 2 === 0 ? sw : Math.max(2, sw - 1);
    const outH = sh % 2 === 0 ? sh : Math.max(2, sh - 1);

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d', { alpha: false });
    const drawFrame = () => {
      if (!ctx || !hiddenVideo || hiddenVideo.readyState < 2) return;
      ctx.drawImage(hiddenVideo, sx, sy, sw, sh, 0, 0, outW, outH);
    };
    drawFrame();
    const intervalMs = Math.max(12, Math.round(1000 / Math.max(1, CFG.fps)));
    renderTimer = setInterval(drawFrame, intervalMs);
    canvasStream = canvas.captureStream(CFG.fps);
    return canvasStream.getVideoTracks()[0];
  }

  async function buildAudioTracks(wantSystem, wantMic) {
    const sysTracks = wantSystem && displayStream ? displayStream.getAudioTracks() : [];
    let micTracks = [];
    if (wantMic) {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false
      });
      micTracks = micStream.getAudioTracks();
    }
    if (sysTracks.length > 0 && micTracks.length > 0) {
      audioCtx = new AudioContext();
      const dest = audioCtx.createMediaStreamDestination();
      const sysSrc = audioCtx.createMediaStreamSource(new MediaStream(sysTracks));
      const micSrc = audioCtx.createMediaStreamSource(new MediaStream(micTracks));
      sysSrc.connect(dest);
      micSrc.connect(dest);
      return dest.stream.getAudioTracks();
    }
    if (sysTracks.length > 0) return sysTracks;
    if (micTracks.length > 0) return micTracks;
    return [];
  }

  window.__ztoolsRecorderStart = async () => {
    try {
      const wantSystem = CFG.audioMode === 'system' || CFG.audioMode === 'both';
      const wantMic = CFG.audioMode === 'mic' || CFG.audioMode === 'both';
      displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: CFG.fps, max: CFG.fps } },
        audio: wantSystem
      });
      const rawVideoTrack = displayStream.getVideoTracks()[0];
      if (!rawVideoTrack) {
        throw new Error('NO_VIDEO_TRACK');
      }
      rawVideoTrack.addEventListener('ended', () => {
        if (!stopped) {
          void postEvent('track-ended');
        }
      });

      const finalVideoTrack = CFG.cropRect
        ? await buildCroppedVideoTrack(rawVideoTrack, CFG.cropRect)
        : rawVideoTrack;
      const finalAudioTracks = await buildAudioTracks(wantSystem, wantMic);
      const combined = new MediaStream([finalVideoTrack, ...finalAudioTracks]);

      activeMimeType = pickMimeType(CFG.format, finalAudioTracks.length > 0);
      const options = { videoBitsPerSecond: CFG.videoBitsPerSecond };
      if (activeMimeType) options.mimeType = activeMimeType;

      recorder = new MediaRecorder(combined, options);
      activeMimeType = recorder.mimeType || activeMimeType || 'video/webm';

      recorder.ondataavailable = (ev) => {
        if (!ev.data || ev.data.size === 0) return;
        const blob = ev.data;
        pendingChunks = pendingChunks.then(async () => {
          const buf = await blob.arrayBuffer();
          await fetch('/chunk', {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream', 'x-recorder-token': TOKEN },
            body: buf
          });
        }).catch((err) => {
          void postEvent('error', { message: String(err && err.message || err) });
        });
      };

      recorder.onerror = (ev) => {
        const msg = ev && ev.error ? ev.error.message : 'MEDIA_RECORDER_ERROR';
        void postEvent('error', { message: msg });
      };

      recorder.start(1000);
      await postEvent('started', { mimeType: activeMimeType });
      return { ok: true, mimeType: activeMimeType };
    } catch (err) {
      cleanupStreams();
      const msg = String(err && err.message || err);
      await postEvent('error', { message: msg });
      return { ok: false, error: msg };
    }
  };

  window.__ztoolsRecorderPause = () => {
    if (recorder && recorder.state === 'recording') {
      recorder.pause();
      return { ok: true };
    }
    return { ok: false };
  };

  window.__ztoolsRecorderResume = () => {
    if (recorder && recorder.state === 'paused') {
      recorder.resume();
      return { ok: true };
    }
    return { ok: false };
  };

  window.__ztoolsRecorderStop = async () => {
    stopped = true;
    try {
      if (recorder && recorder.state !== 'inactive') {
        await new Promise((resolve) => {
          const onStop = () => {
            recorder.removeEventListener('stop', onStop);
            resolve();
          };
          recorder.addEventListener('stop', onStop);
          try { recorder.stop(); } catch { resolve(); }
          setTimeout(resolve, 6000);
        });
      }
      await pendingChunks;
    } finally {
      cleanupStreams();
    }
    return { ok: true, mimeType: activeMimeType };
  };

  window.__ztoolsRecorderCancel = async () => {
    stopped = true;
    try {
      if (recorder && recorder.state !== 'inactive') {
        try { recorder.stop(); } catch {}
      }
    } finally {
      cleanupStreams();
    }
    return { ok: true };
  };
})();
</script>
</body>
</html>`
}

async function createElectronCaptureHandle(config: RecorderCaptureStartConfig): Promise<RecorderCaptureHandle> {
  const token = crypto.randomBytes(24).toString('hex')
  const writeStream = fsSync.createWriteStream(config.tempPath)
  let bytesWritten = 0
  let streamClosed = false
  let writeError: Error | null = null
  let detectedMimeType = ''

  writeStream.on('error', (err) => {
    writeError = err
    config.onError(err.message)
  })

  const html = buildRecorderWorkerHtml({
    token,
    fps: config.fps,
    format: config.format,
    audioMode: config.audioMode,
    videoBitsPerSecond: config.videoBitsPerSecond,
    cropRect: config.cropRect
  })

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = req.url || '/'
    if (req.method === 'GET' && reqUrl === `/?token=${token}`) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
      return
    }
    if (req.headers['x-recorder-token'] !== token) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }
    if (req.method === 'POST' && reqUrl === '/chunk') {
      const buffers: Buffer[] = []
      req.on('data', (chunk: Buffer) => buffers.push(chunk))
      req.on('end', () => {
        if (streamClosed || writeError) {
          res.writeHead(200)
          res.end('ok')
          return
        }
        const combined = Buffer.concat(buffers)
        if (combined.length > 0) {
          bytesWritten += combined.length
          writeStream.write(combined)
          config.onBytesWritten(bytesWritten)
        }
        res.writeHead(200)
        res.end('ok')
      })
      return
    }
    if (req.method === 'POST' && reqUrl === '/event') {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}') as { type?: string; mimeType?: string; message?: string }
          if (parsed.type === 'started' && typeof parsed.mimeType === 'string') {
            detectedMimeType = parsed.mimeType
          } else if (parsed.type === 'track-ended') {
            config.onTrackEnded()
          } else if (parsed.type === 'error' && parsed.message) {
            config.onError(parsed.message)
          }
        } catch {
          // ignore malformed worker event
        }
        res.writeHead(200)
        res.end('ok')
      })
      return
    }
    res.writeHead(404)
    res.end('Not Found')
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  if (!port) {
    server.close()
    writeStream.destroy()
    throw new Error('Failed to bind local recorder worker server')
  }

  const recorderSession = session.fromPartition(RECORDER_PARTITION)
  const wantSystemAudio = config.audioMode === 'system' || config.audioMode === 'both'
  recorderSession.setDisplayMediaRequestHandler((_request, callback) => {
    if (wantSystemAudio) {
      callback({ video: config.source, audio: 'loopback' })
    } else {
      callback({ video: config.source })
    }
  })
  recorderSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media' || permission === 'display-capture')
  })

  const workerWindow = new BrowserWindow({
    width: 1,
    height: 1,
    x: -10000,
    y: -10000,
    show: false,
    frame: false,
    skipTaskbar: true,
    focusable: false,
    title: 'ZTools Recorder Worker',
    webPreferences: {
      partition: RECORDER_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  })

  const closeWriteStream = async () => {
    if (streamClosed) return
    streamClosed = true
    await new Promise<void>((resolve) => {
      writeStream.end(() => resolve())
    })
  }

  const destroyAll = async () => {
    try {
      recorderSession.setDisplayMediaRequestHandler(null)
    } catch {
      // ignore
    }
    if (!workerWindow.isDestroyed()) {
      workerWindow.destroy()
    }
    await closeWriteStream()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  try {
    await workerWindow.loadURL(`http://127.0.0.1:${port}/?token=${token}`)
    const startRes = (await workerWindow.webContents.executeJavaScript(
      'window.__ztoolsRecorderStart()',
      true
    )) as { ok?: boolean; mimeType?: string; error?: string }
    if (!startRes?.ok) {
      throw new Error(startRes?.error || 'Failed to start screen capture')
    }
    if (startRes.mimeType) detectedMimeType = startRes.mimeType
  } catch (err) {
    await destroyAll()
    throw err
  }

  return {
    async pause() {
      if (!workerWindow.isDestroyed()) {
        await workerWindow.webContents.executeJavaScript('window.__ztoolsRecorderPause()', true)
      }
    },
    async resume() {
      if (!workerWindow.isDestroyed()) {
        await workerWindow.webContents.executeJavaScript('window.__ztoolsRecorderResume()', true)
      }
    },
    async stop() {
      if (!workerWindow.isDestroyed()) {
        const res = (await workerWindow.webContents.executeJavaScript(
          'window.__ztoolsRecorderStop()',
          true
        )) as { mimeType?: string }
        if (res?.mimeType) detectedMimeType = res.mimeType
      }
      await destroyAll()
      if (writeError) throw writeError
      return { mimeType: detectedMimeType, bytesWritten }
    },
    async cancel() {
      if (!workerWindow.isDestroyed()) {
        await workerWindow.webContents.executeJavaScript('window.__ztoolsRecorderCancel()', true).catch(() => undefined)
      }
      await destroyAll()
    },
    async destroy() {
      await destroyAll()
    }
  }
}

interface InternalActiveSession {
  id: string
  captureMode: CaptureMode
  sourceName: string
  audioMode: AudioMode
  format: RecordFormat
  fps: number
  outputPath: string
  tempPath: string
  authorizeOutputPath: (rawPath: string, caller?: CallerIdentity) => Promise<string>
  caller?: CallerIdentity | undefined
  startedAt: number
  accumulatedMs: number
  lastResumedAt: number | null
  bytesWritten: number
  handle: RecorderCaptureHandle | null
  restoreCallerWindow?: (() => void) | undefined
  outline?: { close: () => void } | undefined
  unregisterHotkeys?: (() => void) | undefined
  durationTimer?: ReturnType<typeof setInterval> | undefined
}

export class ScreenRecorderService implements ScreenRecorderPort {
  readonly #getDesktopSources: (options: Electron.SourcesOptions) => Promise<DesktopCapturerSource[]>
  readonly #getAllDisplays: () => Display[]
  readonly #getPrimaryDisplay: () => Display
  readonly #regionSelector: RegionSelectorPort | undefined
  readonly #windowPicker: WindowPickerPort | undefined
  readonly #hideCallerWindow: ((caller: CallerIdentity | undefined) => (() => void) | undefined) | undefined
  readonly #recordBar: RecordBarControllerPort | undefined
  readonly #runCommand: HostSystemCommands['runCommand'] | undefined
  readonly #createRegionOutline: (rect: ScreenRectangle) => { close: () => void }
  readonly #registerHotkeys: (handlers: { onStop: () => void; onPauseToggle: () => void }) => () => void
  readonly #startCapture: (config: RecorderCaptureStartConfig) => Promise<RecorderCaptureHandle>
  readonly #platform: NodeJS.Platform

  #state: RecorderState = 'idle'
  #countdownRemaining = 0
  #countdownCancel: (() => void) | null = null
  #session: InternalActiveSession | null = null

  constructor(deps: ScreenRecorderDeps = {}) {
    this.#getDesktopSources = deps.getDesktopSources ?? ((opts) => desktopCapturer.getSources(opts))
    this.#getAllDisplays = deps.getAllDisplays ?? (() => screen.getAllDisplays())
    this.#getPrimaryDisplay = deps.getPrimaryDisplay ?? (() => screen.getPrimaryDisplay())
    this.#regionSelector = deps.regionSelector
    this.#windowPicker = deps.windowPicker
    this.#hideCallerWindow = deps.hideCallerWindow
    this.#recordBar = deps.recordBar
    this.#runCommand = deps.runCommand
    this.#createRegionOutline = deps.createRegionOutline ?? defaultRegionOutlineWindow
    this.#registerHotkeys = deps.registerHotkeys ?? defaultRegisterHotkeys
    this.#startCapture = deps.startCapture ?? createElectronCaptureHandle
    this.#platform = deps.platform ?? process.platform
  }

  async #hasFfmpeg(signal?: AbortSignal): Promise<boolean> {
    if (!this.#runCommand || process.env.ZTOOLS_DISABLE_FFMPEG === '1') return false
    try {
      const res = await this.#runCommand('ffmpeg', ['-version'], 3_000, signal)
      return res.exitCode === 0
    } catch {
      return false
    }
  }

  async listSources(signal?: AbortSignal): Promise<RecorderSourcesSnapshot> {
    const [sources, gifAvailable] = await Promise.all([
      this.#getDesktopSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: true
      }),
      this.#hasFfmpeg(signal)
    ])

    const allDisplays = this.#getAllDisplays()
    const primaryDisplay = this.#getPrimaryDisplay()
    const displayMap = new Map<string, Display>(allDisplays.map((d) => [String(d.id), d]))

    const displays: RecorderDisplaySource[] = []
    const visibleWindows: RecorderWindowSource[] = []
    const darkWindows: RecorderWindowSource[] = []

    for (const src of sources) {
      const thumbUrl = src.thumbnail && !src.thumbnail.isEmpty() ? src.thumbnail.toDataURL() : undefined
      if (src.id.startsWith('screen:')) {
        const matched = displayMap.get(String(src.display_id || '')) ?? (allDisplays.length === 1 ? allDisplays[0] : undefined)
        const bounds = matched?.bounds ?? { x: 0, y: 0, width: 1920, height: 1080 }
        const scaleFactor = matched?.scaleFactor ?? 1
        const primary = matched ? matched.id === primaryDisplay.id : displays.length === 0
        displays.push({
          id: src.id,
          displayId: String(src.display_id || matched?.id || displays.length + 1),
          name: src.name || `Display ${displays.length + 1}`,
          width: Math.round(bounds.width * scaleFactor),
          height: Math.round(bounds.height * scaleFactor),
          scaleFactor,
          primary,
          bounds,
          ...(thumbUrl ? { thumbnailDataUrl: thumbUrl } : {})
        })
      } else if (src.id.startsWith('window:')) {
        const title = (src.name || '').trim()
        if (isIgnoredWindowTitle(title)) continue
        const appIconDataUrl = src.appIcon && !src.appIcon.isEmpty() ? src.appIcon.toDataURL() : undefined
        const entry: RecorderWindowSource = {
          id: src.id,
          name: title,
          ...(thumbUrl ? { thumbnailDataUrl: thumbUrl } : {}),
          ...(appIconDataUrl ? { appIconDataUrl } : {})
        }
        if (isNonBlackThumbnail(src.thumbnail)) visibleWindows.push(entry)
        else darkWindows.push(entry)
      }
    }

    const windows = [...visibleWindows, ...darkWindows]
    displays.sort((a, b) => Number(b.primary) - Number(a.primary))

    return {
      ok: true,
      displays,
      windows,
      capabilities: {
        systemAudio: this.#platform === 'win32' || this.#platform === 'darwin',
        microphone: true,
        windowCapture: true,
        regionCapture: Boolean(this.#regionSelector),
        gifAvailable,
        platform: this.#platform
      }
    }
  }

  async listRecordings(
    saveDir: string | undefined,
    authorizeOutputPath: (rawPath: string, caller?: CallerIdentity) => Promise<string>,
    caller?: CallerIdentity
  ): Promise<{ ok: boolean; saveDir: string; files: RecordedFileEntry[]; error?: string }> {
    const defaultOutDir = path.join(os.homedir(), 'Videos', 'ZTools_Recordings')
    const rawDir = String(saveDir || '').trim() || defaultOutDir
    try {
      const resolvedDir = await authorizeOutputPath(rawDir, caller)
      if (!fsSync.existsSync(resolvedDir)) {
        return { ok: true, saveDir: resolvedDir, files: [] }
      }
      const entries = await fs.readdir(resolvedDir, { withFileTypes: true })
      const files: RecordedFileEntry[] = []
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith('.') || !/\.(?:mp4|webm|gif)$/i.test(entry.name)) continue
        const fullPath = path.join(resolvedDir, entry.name)
        const st = await fs.stat(fullPath).catch(() => null)
        if (!st || !st.isFile()) continue
        files.push({
          name: entry.name,
          path: fullPath,
          sizeBytes: st.size,
          mtimeMs: Math.round(st.mtimeMs)
        })
      }
      files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
      return { ok: true, saveDir: resolvedDir, files }
    } catch (err) {
      return { ok: false, saveDir: rawDir, files: [], error: errorText(err) }
    }
  }

  async pickWindow(
    caller?: CallerIdentity,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; cancelled?: boolean; window?: DesktopWindowCandidate; error?: string }> {
    if (!this.#windowPicker) {
      return { ok: false, error: t('hostPlugin.media.windowPickerUnavailable') }
    }
    const restore = this.#hideCallerWindow?.(caller)
    try {
      if (restore) {
        await new Promise((resolve) => setTimeout(resolve, 120))
      }
      const sources = await this.#getDesktopSources({
        types: ['window'],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: true
      })
      const picked = await this.#windowPicker.pickWindow(sources, signal)
      if (!picked) {
        return { ok: true, cancelled: true }
      }
      return { ok: true, window: picked }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    } finally {
      restore?.()
    }
  }

  async selectRegion(
    caller?: CallerIdentity,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; cancelled?: boolean; region?: SelectedRegionInfo; error?: string }> {
    if (!this.#regionSelector) {
      return { ok: false, error: t('hostPlugin.media.regionSelectorUnavailable') }
    }
    const restore = this.#hideCallerWindow?.(caller)
    try {
      const rect = await this.#regionSelector.selectScreenRegion(signal)
      if (!rect) {
        return { ok: true, cancelled: true }
      }
      const displays = this.#getAllDisplays()
      const display = displays.find((d) => containsRect(d.bounds, rect)) ?? this.#getPrimaryDisplay()
      return {
        ok: true,
        region: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: makeEven(rect.width),
          height: makeEven(rect.height),
          displayId: String(display.id),
          displayBounds: { ...display.bounds },
          scaleFactor: display.scaleFactor
        }
      }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    } finally {
      restore?.()
    }
  }

  #currentDurationMs(sessionData: InternalActiveSession): number {
    if (sessionData.lastResumedAt === null) {
      return sessionData.accumulatedMs
    }
    return sessionData.accumulatedMs + Math.max(0, Date.now() - sessionData.lastResumedAt)
  }

  getStatus(): RecorderStatusSnapshot {
    const s = this.#session
    const recording = this.#state === 'recording' || this.#state === 'paused' || this.#state === 'countdown'
    return {
      ok: true,
      success: true,
      recording,
      paused: this.#state === 'paused',
      state: this.#state,
      countdownRemaining: this.#countdownRemaining,
      sessions: s
        ? [
            {
              id: s.id,
              captureMode: s.captureMode,
              sourceName: s.sourceName,
              audioMode: s.audioMode,
              format: s.format,
              fps: s.fps,
              outputPath: s.outputPath,
              startedAt: s.startedAt,
              state: this.#state,
              paused: this.#state === 'paused',
              durationMs: this.#currentDurationMs(s),
              bytesWritten: s.bytesWritten
            }
          ]
        : []
    }
  }

  async #runCountdown(seconds: number, modeLabel: string, signal?: AbortSignal): Promise<boolean> {
    if (seconds <= 0) return true
    this.#state = 'countdown'
    this.#countdownRemaining = seconds

    return new Promise<boolean>((resolve) => {
      let finished = false
      let timer: ReturnType<typeof setInterval> | null = null
      const finish = (ok: boolean) => {
        if (finished) return
        finished = true
        if (timer) clearInterval(timer)
        this.#countdownCancel = null
        this.#countdownRemaining = 0
        signal?.removeEventListener('abort', onAbort)
        resolve(ok)
      }
      const onAbort = () => finish(false)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#countdownCancel = () => finish(false)

      void this.#recordBar?.showForRecorder(
        { countdown: seconds, modeLabel },
        {
          onStop: () => finish(false),
          onPauseToggle: () => undefined,
          onCancel: () => finish(false),
          onRestore: () => finish(false)
        }
      )

      timer = setInterval(() => {
        this.#countdownRemaining -= 1
        if (this.#countdownRemaining <= 0) {
          finish(true)
        } else {
          this.#recordBar?.updateForRecorder({ countdown: this.#countdownRemaining })
        }
      }, 1000)
    })
  }

  async startRecording(
    params: StartRecordingParams,
    authorizeOutputPath: (rawPath: string, caller?: CallerIdentity) => Promise<string>,
    caller?: CallerIdentity,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    if (this.#state !== 'idle') {
      return {
        ok: false,
        success: false,
        recording: this.#state === 'recording' || this.#state === 'paused' || this.#state === 'countdown',
        errorCode: 'RECORD_ALREADY_RUNNING',
        error: t('hostPlugin.media.recordAlreadyRunning')
      }
    }
    this.#state = 'starting'
    let startedSuccessfully = false
    try {
      return await this.#startRecordingLocked(params, authorizeOutputPath, caller, signal, () => {
        startedSuccessfully = true
      })
    } catch (err) {
      return { ok: false, success: false, recording: false, error: errorText(err) }
    } finally {
      if (!startedSuccessfully && (this.#state as RecorderState) !== 'recording' && (this.#state as RecorderState) !== 'paused') {
        this.#state = 'idle'
      }
    }
  }

  async #startRecordingLocked(
    params: StartRecordingParams,
    authorizeOutputPath: (rawPath: string, caller?: CallerIdentity) => Promise<string>,
    caller: CallerIdentity | undefined,
    signal: AbortSignal | undefined,
    markStarted: () => void
  ): Promise<Record<string, unknown>> {

    const captureMode: CaptureMode = VALID_MODES.has(params.captureMode as CaptureMode)
      ? (params.captureMode as CaptureMode)
      : 'screen'
    const audioMode: AudioMode = VALID_AUDIO_MODES.has(params.audioMode as AudioMode)
      ? (params.audioMode as AudioMode)
      : 'none'
    const format: RecordFormat = VALID_FORMATS.has(params.format as RecordFormat)
      ? (params.format as RecordFormat)
      : 'mp4'
    const fps = VALID_FPS.has(Number(params.fps)) ? Number(params.fps) : 30
    const quality: RecordQuality =
      params.quality === 'standard' || params.quality === 'ultra' ? params.quality : 'high'
    const countdownSec = [0, 3, 5].includes(Number(params.countdownSec)) ? Number(params.countdownSec) : 0
    const hideMainWindow = params.hideMainWindow !== false

    if (format === 'gif' && !(await this.#hasFfmpeg(signal))) {
      return {
        ok: false,
        success: false,
        recording: false,
        errorCode: 'GIF_REQUIRES_FFMPEG',
        error: t('hostPlugin.media.gifRequiresFfmpeg')
      }
    }

    let region = params.region
    if (captureMode === 'region' && !region) {
      const picked = await this.selectRegion(caller, signal)
      if (!picked.ok) {
        return { ok: false, success: false, recording: false, error: picked.error }
      }
      if (picked.cancelled || !picked.region) {
        return { ok: false, success: false, recording: false, cancelled: true, errorCode: 'REGION_CANCELLED', error: t('hostPlugin.media.regionSelectionCancelled') }
      }
      region = picked.region
    }

    const sources = await this.#getDesktopSources({
      types: captureMode === 'window' ? ['window'] : ['screen'],
      thumbnailSize: { width: 1, height: 1 }
    })
    const allDisplays = this.#getAllDisplays()
    const primaryDisplay = this.#getPrimaryDisplay()

    let targetSource: DesktopCapturerSource | undefined
    let cropRect: RecorderCaptureStartConfig['cropRect']
    let sourceName = params.sourceName?.trim() || ''

    if (captureMode === 'window') {
      if (!params.sourceId) {
        return { ok: false, success: false, recording: false, errorCode: 'WINDOW_NOT_SELECTED', error: t('hostPlugin.media.windowNotSelected') }
      }
      targetSource = sources.find((s) => s.id === params.sourceId)
      if (!targetSource) {
        return { ok: false, success: false, recording: false, errorCode: 'WINDOW_NOT_FOUND', error: t('hostPlugin.media.windowNotFound') }
      }
      sourceName = targetSource.name || sourceName || 'Window'
    } else if (captureMode === 'region' && region) {
      const targetDisplay =
        allDisplays.find((d) => String(d.id) === String(region.displayId)) ??
        allDisplays.find((d) => containsRect(d.bounds, region)) ??
        primaryDisplay
      targetSource =
        sources.find((s) => String(s.display_id) === String(targetDisplay.id)) ??
        sources[0]
      if (!targetSource) {
        return { ok: false, success: false, recording: false, errorCode: 'DISPLAY_NOT_FOUND', error: t('hostPlugin.media.displayNotFound') }
      }
      cropRect = {
        x: Math.max(0, region.x - targetDisplay.bounds.x),
        y: Math.max(0, region.y - targetDisplay.bounds.y),
        width: makeEven(region.width),
        height: makeEven(region.height),
        displayWidth: Math.max(1, targetDisplay.bounds.width),
        displayHeight: Math.max(1, targetDisplay.bounds.height)
      }
      sourceName = `${cropRect.width}x${cropRect.height}`
    } else {
      targetSource =
        (params.sourceId ? sources.find((s) => s.id === params.sourceId) : undefined) ??
        sources.find((s) => String(s.display_id) === String(primaryDisplay.id)) ??
        sources[0]
      if (!targetSource) {
        return { ok: false, success: false, recording: false, errorCode: 'DISPLAY_NOT_FOUND', error: t('hostPlugin.media.displayNotFound') }
      }
      sourceName = targetSource.name || sourceName || 'Screen'
    }

    const defaultOutDir = path.join(os.homedir(), 'Videos', 'ZTools_Recordings')
    const baseOutDir = String(params.saveDir || '').trim() || defaultOutDir
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const rawOutputPath =
      typeof params.outputPath === 'string' && params.outputPath.trim()
        ? params.outputPath.trim()
        : path.join(baseOutDir, `ZTools_${captureMode}_${stamp}.${format}`)
    const resolvedOutput = await authorizeOutputPath(rawOutputPath, caller)
    await fs.mkdir(path.dirname(resolvedOutput), { recursive: true })

    const parsedOut = path.parse(resolvedOutput)
    const tempExt = format === 'gif' ? '.webm' : parsedOut.ext
    const tempPath = path.join(parsedOut.dir, `.${parsedOut.name}.ztools-rec-${Date.now()}${tempExt}`)

    const restoreCallerWindow = hideMainWindow ? this.#hideCallerWindow?.(caller) : undefined
    let outline: { close: () => void } | undefined
    if (captureMode === 'region' && region) {
      try {
        outline = this.#createRegionOutline(region)
      } catch {
        outline = undefined
      }
    }

    if (countdownSec > 0) {
      const ok = await this.#runCountdown(countdownSec, sourceName, signal)
      if (!ok) {
        outline?.close()
        this.#recordBar?.hideForRecorder()
        restoreCallerWindow?.()
        this.#state = 'idle'
        return { ok: false, success: false, recording: false, cancelled: true, errorCode: 'COUNTDOWN_CANCELLED', error: t('hostPlugin.media.countdownCancelled') }
      }
    }

    const sessionId = `rec-${Date.now()}`
    const internal: InternalActiveSession = {
      id: sessionId,
      captureMode,
      sourceName,
      audioMode,
      format,
      fps,
      outputPath: resolvedOutput,
      tempPath,
      authorizeOutputPath,
      caller,
      startedAt: Date.now(),
      accumulatedMs: 0,
      lastResumedAt: Date.now(),
      bytesWritten: 0,
      handle: null,
      restoreCallerWindow,
      outline
    }

    try {
      const handle = await this.#startCapture({
        source: targetSource,
        captureMode,
        audioMode,
        fps,
        format,
        videoBitsPerSecond: QUALITY_BITRATES[quality],
        tempPath,
        cropRect,
        onBytesWritten: (total) => {
          internal.bytesWritten = total
        },
        onTrackEnded: () => {
          if (this.#session?.id === sessionId && (this.#state === 'recording' || this.#state === 'paused')) {
            void this.stopRecording(sessionId)
          }
        },
        onError: (msg) => {
          console.warn('[ScreenRecorder] worker error:', msg)
        }
      })

      internal.handle = handle
      this.#session = internal
      this.#state = 'recording'
      markStarted()

      internal.unregisterHotkeys = this.#registerHotkeys({
        onStop: () => {
          void this.stopRecording(sessionId)
        },
        onPauseToggle: () => {
          if (this.#state === 'paused') void this.resumeRecording()
          else if (this.#state === 'recording') void this.pauseRecording()
        }
      })

      await this.#recordBar?.showForRecorder(
        { duration: 0, paused: false, modeLabel: sourceName },
        {
          onStop: () => { void this.stopRecording(sessionId) },
          onPauseToggle: () => {
            if (this.#state === 'paused') void this.resumeRecording()
            else if (this.#state === 'recording') void this.pauseRecording()
          },
          onCancel: () => { void this.cancelRecording() },
          onRestore: () => { internal.restoreCallerWindow?.() }
        }
      )

      internal.durationTimer = setInterval(() => {
        if (this.#session?.id !== sessionId) return
        const sec = Math.floor(this.#currentDurationMs(internal) / 1000)
        this.#recordBar?.updateForRecorder({ duration: sec, paused: this.#state === 'paused' })
      }, 500)

      return {
        ok: true,
        success: true,
        recording: true,
        sessionId,
        captureMode,
        sourceName,
        audioMode,
        format,
        fps,
        outputPath: resolvedOutput,
        startedAt: new Date(internal.startedAt).toISOString()
      }
    } catch (err) {
      outline?.close()
      this.#recordBar?.hideForRecorder()
      restoreCallerWindow?.()
      this.#session = null
      this.#state = 'idle'
      await fs.rm(tempPath, { force: true }).catch(() => undefined)
      return {
        ok: false,
        success: false,
        recording: false,
        outputPath: resolvedOutput,
        error: errorText(err)
      }
    }
  }

  async pauseRecording(): Promise<Record<string, unknown>> {
    const s = this.#session
    if (!s || this.#state !== 'recording') {
      return { ok: false, success: false, error: t('hostPlugin.media.noActiveRecording') }
    }
    try {
      await s.handle?.pause()
    } catch (err) {
      return { ok: false, success: false, error: errorText(err) }
    }
    if (s.lastResumedAt !== null) {
      s.accumulatedMs += Math.max(0, Date.now() - s.lastResumedAt)
      s.lastResumedAt = null
    }
    this.#state = 'paused'
    this.#recordBar?.updateForRecorder({
      duration: Math.floor(s.accumulatedMs / 1000),
      paused: true
    })
    return { ok: true, success: true, recording: true, paused: true, durationMs: s.accumulatedMs }
  }

  async resumeRecording(): Promise<Record<string, unknown>> {
    const s = this.#session
    if (!s || this.#state !== 'paused') {
      return { ok: false, success: false, error: t('hostPlugin.media.noActiveRecording') }
    }
    await s.handle?.resume()
    s.lastResumedAt = Date.now()
    this.#state = 'recording'
    this.#recordBar?.updateForRecorder({
      duration: Math.floor(s.accumulatedMs / 1000),
      paused: false
    })
    return { ok: true, success: true, recording: true, paused: false, durationMs: s.accumulatedMs }
  }

  #cleanupSessionUi(s: InternalActiveSession): void {
    if (s.durationTimer) {
      clearInterval(s.durationTimer)
      s.durationTimer = undefined
    }
    s.unregisterHotkeys?.()
    s.unregisterHotkeys = undefined
    s.outline?.close()
    s.outline = undefined
    this.#recordBar?.hideForRecorder()
    s.restoreCallerWindow?.()
    s.restoreCallerWindow = undefined
  }

  async stopRecording(sessionId?: string): Promise<Record<string, unknown>> {
    if (this.#state === 'countdown' && this.#countdownCancel) {
      this.#countdownCancel()
      return { ok: false, success: false, recording: false, cancelled: true, error: t('hostPlugin.media.countdownCancelled') }
    }
    const s = this.#session
    if (!s || (sessionId && s.id !== sessionId)) {
      return {
        ok: false,
        success: false,
        recording: false,
        ...(sessionId ? { sessionId } : {}),
        error: sessionId ? t('hostPlugin.media.recordSessionNotFound', { sessionId }) : t('hostPlugin.media.noActiveRecording')
      }
    }
    if (this.#state === 'finalizing') {
      return { ok: false, success: false, recording: true, error: t('hostPlugin.media.recordFinalizing') }
    }

    this.#state = 'finalizing'
    const durationMs = this.#currentDurationMs(s)
    this.#cleanupSessionUi(s)

    try {
      const stopInfo = await s.handle?.stop()
      const mimeType = stopInfo?.mimeType || ''
      const stat = await fs.stat(s.tempPath).catch(() => null)
      if (!stat || !stat.isFile() || stat.size === 0) {
        await fs.rm(s.tempPath, { force: true }).catch(() => undefined)
        return { ok: false, success: false, recording: false, sessionId: s.id, outputPath: s.outputPath, error: t('hostPlugin.media.recordNoOutputFile') }
      }

      let finalOutputPath = s.outputPath

      if (s.format === 'gif') {
        if (!this.#runCommand) {
          await fs.rm(s.tempPath, { force: true }).catch(() => undefined)
          return { ok: false, success: false, recording: false, error: t('hostPlugin.media.gifRequiresFfmpeg') }
        }
        const filter = `fps=${Math.min(15, s.fps)},scale=iw:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`
        const conv = await this.#runCommand('ffmpeg', ['-y', '-i', s.tempPath, '-vf', filter, finalOutputPath], 120_000)
        await fs.rm(s.tempPath, { force: true }).catch(() => undefined)
        if (conv.exitCode !== 0) {
          return { ok: false, success: false, recording: false, error: conv.stderr || t('hostPlugin.media.gifConvertFailed') }
        }
      } else if (s.format === 'mp4' && mimeType.includes('webm')) {
        // 如果当前环境 MediaRecorder 仅支持 webm，有 ffmpeg 时自动转封装/转码成 MP4，无 ffmpeg 时诚实保存为 .webm 绝不产出假 MP4
        if (await this.#hasFfmpeg()) {
          const conv = await this.#runCommand!('ffmpeg', ['-y', '-i', s.tempPath, '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart', finalOutputPath], 120_000)
          await fs.rm(s.tempPath, { force: true }).catch(() => undefined)
          if (conv.exitCode !== 0) {
            return { ok: false, success: false, recording: false, error: conv.stderr || t('hostPlugin.media.recordSaveFailed', { detail: 'mp4 transcode failed' }) }
          }
        } else {
          const fallbackWebmRaw = /\.[^.\\/]+$/.test(finalOutputPath)
            ? finalOutputPath.replace(/\.[^.\\/]+$/, '.webm')
            : `${finalOutputPath}.webm`
          finalOutputPath = await s.authorizeOutputPath(fallbackWebmRaw, s.caller)
          await fs.rename(s.tempPath, finalOutputPath)
        }
      } else {
        await fs.rename(s.tempPath, finalOutputPath)
      }

      const finalStat = await fs.stat(finalOutputPath).catch(() => null)
      if (!finalStat || !finalStat.isFile() || finalStat.size === 0) {
        return { ok: false, success: false, recording: false, sessionId: s.id, outputPath: finalOutputPath, error: t('hostPlugin.media.recordNoOutputFile') }
      }

      return {
        ok: true,
        success: true,
        recording: false,
        sessionId: s.id,
        outputPath: finalOutputPath,
        durationMs,
        sizeBytes: finalStat.size,
        sizeText: formatBytes(finalStat.size)
      }
    } catch (err) {
      await fs.rm(s.tempPath, { force: true }).catch(() => undefined)
      return {
        ok: false,
        success: false,
        recording: false,
        sessionId: s.id,
        outputPath: s.outputPath,
        error: errorText(err)
      }
    } finally {
      this.#session = null
      this.#state = 'idle'
    }
  }

  async cancelRecording(): Promise<Record<string, unknown>> {
    if (this.#state === 'finalizing') {
      return { ok: false, success: false, recording: true, error: t('hostPlugin.media.recordFinalizing') }
    }
    if (this.#state === 'countdown' && this.#countdownCancel) {
      this.#countdownCancel()
      return { ok: true, success: true, recording: false, cancelled: true }
    }
    const s = this.#session
    if (!s) {
      return { ok: true, success: true, recording: false, cancelled: true }
    }
    this.#cleanupSessionUi(s)
    try {
      await s.handle?.cancel()
    } finally {
      await fs.rm(s.tempPath, { force: true }).catch(() => undefined)
      this.#session = null
      this.#state = 'idle'
    }
    return { ok: true, success: true, recording: false, cancelled: true }
  }

  async stop(): Promise<void> {
    await this.#windowPicker?.stop().catch(() => undefined)
    if (this.#state === 'countdown' && this.#countdownCancel) {
      this.#countdownCancel()
    }
    if (this.#session) {
      await this.stopRecording(this.#session.id).catch(() => undefined)
    }
  }
}
