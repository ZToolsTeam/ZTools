import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { DesktopCapturerSource, Display } from 'electron'
import {
  ScreenRecorderService,
  type RecordBarCallbacks,
  type RecordBarControllerPort,
  type RecorderCaptureHandle,
  type RecorderCaptureStartConfig
} from '../../src/main/services/screen-recorder-service.js'
import { MediaOcrHostPluginHandler } from '../../src/main/services/host-plugins/media-ocr-host.js'
import { matchWin32WindowsToSources, buildWindowPickerOverlayHtml } from '../../src/main/platform/window-picker.js'
import type { HostPluginContext } from '../../src/main/services/host-plugins/shared-utils.js'

function fakeImage(dataUrl: string) {
  return {
    isEmpty: () => !dataUrl,
    toDataURL: () => dataUrl
  } as unknown as DesktopCapturerSource['thumbnail']
}

function makeFakeSources(): DesktopCapturerSource[] {
  return [
    {
      id: 'screen:1:0',
      display_id: '101',
      name: 'Display 1',
      thumbnail: fakeImage('data:image/png;base64,SCREEN1'),
      appIcon: fakeImage('')
    },
    {
      id: 'window:1001:0',
      display_id: '',
      name: 'Visual Studio Code',
      thumbnail: fakeImage('data:image/png;base64,WIN1'),
      appIcon: fakeImage('data:image/png;base64,ICON1')
    },
    {
      id: 'window:1002:0',
      display_id: '',
      name: '录屏控制条',
      thumbnail: fakeImage('data:image/png;base64,BAR'),
      appIcon: fakeImage('')
    }
  ]
}

function makeFakeDisplays(): Display[] {
  return [
    {
      id: 101,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1.5
    } as unknown as Display
  ]
}

function createFakeRecordBar() {
  const events: Array<{ type: string; payload?: unknown }> = []
  let latestCallbacks: RecordBarCallbacks | null = null
  const port: RecordBarControllerPort = {
    async showForRecorder(params, callbacks) {
      latestCallbacks = callbacks
      events.push({ type: 'show', payload: params })
    },
    updateForRecorder(params) {
      events.push({ type: 'update', payload: params })
    },
    hideForRecorder() {
      events.push({ type: 'hide' })
    }
  }
  return { port, events, getCallbacks: () => latestCallbacks }
}

function createFakeCaptureFactory(opts: {
  writeBytes?: Buffer
  mimeType?: string
  failStart?: Error
} = {}) {
  const started: RecorderCaptureStartConfig[] = []
  let pausedCount = 0
  let resumedCount = 0
  let cancelledCount = 0

  const startCapture = async (config: RecorderCaptureStartConfig): Promise<RecorderCaptureHandle> => {
    started.push(config)
    if (opts.failStart) throw opts.failStart
    const payload = opts.writeBytes ?? Buffer.from('FAKE_MP4_VIDEO_DATA_123456')
    await fs.writeFile(config.tempPath, payload)
    config.onBytesWritten(payload.length)
    return {
      async pause() { pausedCount += 1 },
      async resume() { resumedCount += 1 },
      async stop() {
        return { mimeType: opts.mimeType ?? 'video/mp4', bytesWritten: payload.length }
      },
      async cancel() { cancelledCount += 1 },
      async destroy() {}
    }
  }

  return {
    startCapture,
    started,
    stats: () => ({ pausedCount, resumedCount, cancelledCount })
  }
}

test('ScreenRecorderService: listSources filters internal overlay windows and exposes capabilities', async () => {
  const svc = new ScreenRecorderService({
    getDesktopSources: async () => makeFakeSources(),
    getAllDisplays: makeFakeDisplays,
    getPrimaryDisplay: () => makeFakeDisplays()[0]!,
    regionSelector: { selectScreenRegion: async () => undefined, stop: async () => {} },
    runCommand: async () => ({ stdout: 'ffmpeg version 7.0', stderr: '', exitCode: 0 }),
    platform: 'win32'
  })

  const res = await svc.listSources()
  assert.equal(res.ok, true)
  assert.equal(res.displays.length, 1)
  assert.equal(res.displays[0]?.primary, true)
  assert.equal(res.displays[0]?.width, 2880)
  assert.equal(res.windows.length, 1)
  assert.equal(res.windows[0]?.name, 'Visual Studio Code')
  assert.equal(res.windows[0]?.thumbnailDataUrl, 'data:image/png;base64,WIN1')
  assert.equal(res.capabilities.windowCapture, true)
  assert.equal(res.capabilities.regionCapture, true)
  assert.equal(res.capabilities.systemAudio, true)
  assert.equal(res.capabilities.gifAvailable, true)
})

test('ScreenRecorderService: full window recording lifecycle (hide main window, pause, resume, stop & save, restore)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-rec-win-'))
  try {
    const bar = createFakeRecordBar()
    const cap = createFakeCaptureFactory()
    let hidden = false
    let restored = false
    let hotkeysUnregistered = false

    const svc = new ScreenRecorderService({
      getDesktopSources: async () => makeFakeSources(),
      getAllDisplays: makeFakeDisplays,
      getPrimaryDisplay: () => makeFakeDisplays()[0]!,
      recordBar: bar.port,
      hideCallerWindow: () => {
        hidden = true
        return () => { restored = true }
      },
      registerHotkeys: () => () => { hotkeysUnregistered = true },
      startCapture: cap.startCapture,
      platform: 'win32'
    })

    const outPath = path.join(tmpDir, 'win-test.mp4')
    const startRes = await svc.startRecording(
      {
        captureMode: 'window',
        sourceId: 'window:1001:0',
        audioMode: 'both',
        fps: 60,
        format: 'mp4',
        quality: 'ultra',
        countdownSec: 0,
        hideMainWindow: true,
        outputPath: outPath
      },
      async (raw) => raw
    )
    assert.equal(startRes.ok, true)
    assert.equal(startRes.recording, true)
    assert.equal(hidden, true)
    assert.equal(cap.started.length, 1)
    assert.equal(cap.started[0]?.source.id, 'window:1001:0')
    assert.equal(cap.started[0]?.audioMode, 'both')
    assert.equal(cap.started[0]?.videoBitsPerSecond, 14_000_000)

    // 并发二次启动必须被拒绝
    const dup = await svc.startRecording({ captureMode: 'window', sourceId: 'window:1001:0', outputPath: outPath }, async (r) => r)
    assert.equal(dup.ok, false)
    assert.equal(dup.errorCode, 'RECORD_ALREADY_RUNNING')

    // 暂停与恢复
    const pRes = await svc.pauseRecording()
    assert.equal(pRes.ok, true)
    assert.equal(svc.getStatus().paused, true)
    const rRes = await svc.resumeRecording()
    assert.equal(rRes.ok, true)
    assert.equal(svc.getStatus().paused, false)
    assert.equal(cap.stats().pausedCount, 1)
    assert.equal(cap.stats().resumedCount, 1)

    // 停止并保存
    const stopRes = await svc.stopRecording(String(startRes.sessionId))
    assert.equal(stopRes.ok, true)
    assert.equal(stopRes.outputPath, outPath)
    assert.equal(restored, true)
    assert.equal(hotkeysUnregistered, true)
    assert.ok(bar.events.some((e) => e.type === 'hide'))
    const saved = await fs.readFile(outPath, 'utf8')
    assert.equal(saved, 'FAKE_MP4_VIDEO_DATA_123456')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('ScreenRecorderService: region recording aligns even dimensions, shows outline and cleans up on cancel', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-rec-region-'))
  try {
    let outlineClosed = false
    const cap = createFakeCaptureFactory()
    const svc = new ScreenRecorderService({
      getDesktopSources: async () => makeFakeSources(),
      getAllDisplays: makeFakeDisplays,
      getPrimaryDisplay: () => makeFakeDisplays()[0]!,
      regionSelector: {
        selectScreenRegion: async () => ({ x: 100, y: 80, width: 641, height: 361 }),
        stop: async () => {}
      },
      createRegionOutline: () => ({ close: () => { outlineClosed = true } }),
      registerHotkeys: () => () => {},
      startCapture: cap.startCapture,
      platform: 'win32'
    })

    const outPath = path.join(tmpDir, 'region.webm')
    const startRes = await svc.startRecording(
      { captureMode: 'region', format: 'webm', fps: 30, countdownSec: 0, outputPath: outPath },
      async (raw) => raw
    )
    assert.equal(startRes.ok, true)
    assert.deepEqual(cap.started[0]?.cropRect, {
      x: 100,
      y: 80,
      width: 640,
      height: 360,
      displayWidth: 1920,
      displayHeight: 1080
    })

    const cancelRes = await svc.cancelRecording()
    assert.equal(cancelRes.ok, true)
    assert.equal(cancelRes.cancelled, true)
    assert.equal(outlineClosed, true)
    assert.equal(svc.getStatus().recording, false)
    const filesLeft = await fs.readdir(tmpDir)
    assert.deepEqual(filesLeft, [])
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('ScreenRecorderService: error paths fail fast and clean up temp files (missing window, GIF without ffmpeg, start failure)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-rec-err-'))
  try {
    const svcNoFfmpeg = new ScreenRecorderService({
      getDesktopSources: async () => makeFakeSources(),
      getAllDisplays: makeFakeDisplays,
      getPrimaryDisplay: () => makeFakeDisplays()[0]!,
      runCommand: async () => ({ stdout: '', stderr: 'not found', exitCode: 1 }),
      startCapture: createFakeCaptureFactory({ failStart: new Error('WGC_INIT_FAILED') }).startCapture
    })

    // 1. GIF 无 ffmpeg 时启动前直接失败
    const gifErr = await svcNoFfmpeg.startRecording({ captureMode: 'desktop', format: 'gif', saveDir: tmpDir }, async (r) => r)
    assert.equal(gifErr.ok, false)
    assert.equal(gifErr.errorCode, 'GIF_REQUIRES_FFMPEG')

    // 2. 窗口未选择 / 不存在
    const noWin = await svcNoFfmpeg.startRecording({ captureMode: 'window', format: 'mp4', saveDir: tmpDir }, async (r) => r)
    assert.equal(noWin.ok, false)
    assert.equal(noWin.errorCode, 'WINDOW_NOT_SELECTED')

    const missingWin = await svcNoFfmpeg.startRecording({ captureMode: 'window', sourceId: 'window:9999:0', format: 'mp4', saveDir: tmpDir }, async (r) => r)
    assert.equal(missingWin.ok, false)
    assert.equal(missingWin.errorCode, 'WINDOW_NOT_FOUND')

    // 3. 底层捕获启动失败后状态回滚为 idle 且不遗留临时文件
    const failStart = await svcNoFfmpeg.startRecording({ captureMode: 'screen', format: 'mp4', saveDir: tmpDir }, async (r) => r)
    assert.equal(failStart.ok, false)
    assert.match(String(failStart.error), /WGC_INIT_FAILED/)
    assert.equal(svcNoFfmpeg.getStatus().state, 'idle')
    assert.deepEqual(await fs.readdir(tmpDir), [])
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('MediaOcrHostPluginHandler delegates RecordPlugin listSources/startRecording/pause/resume/stop to ScreenRecorderService', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-rec-host-'))
  try {
    const cap = createFakeCaptureFactory()
    const recorder = new ScreenRecorderService({
      getDesktopSources: async () => makeFakeSources(),
      getAllDisplays: makeFakeDisplays,
      getPrimaryDisplay: () => makeFakeDisplays()[0]!,
      registerHotkeys: () => () => {},
      startCapture: cap.startCapture
    })
    const ctx = {
      authorizeOutputPath: async (raw: string) => raw
    } as unknown as HostPluginContext
    const handler = new MediaOcrHostPluginHandler(ctx, { screenRecorder: recorder })

    const sources = (await handler.handleRecord('listSources', {})) as { ok: boolean; windows: unknown[] }
    assert.equal(sources.ok, true)
    assert.equal(sources.windows.length, 1)

    const outPath = path.join(tmpDir, 'integrated.mp4')
    const start = (await handler.handleRecord('startRecording', { captureMode: 'window', sourceId: 'window:1001:0', outputPath: outPath })) as { ok: boolean; sessionId: string }
    assert.equal(start.ok, true)

    const paused = (await handler.handleRecord('pauseRecording', {})) as { ok: boolean; paused: boolean }
    assert.equal(paused.ok, true)
    assert.equal(paused.paused, true)

    const resumed = (await handler.handleRecord('resumeRecording', {})) as { ok: boolean; paused: boolean }
    assert.equal(resumed.ok, true)
    assert.equal(resumed.paused, false)

    const stopped = (await handler.handleRecord('stopRecording', { sessionId: start.sessionId })) as { ok: boolean; sizeBytes: number }
    assert.equal(stopped.ok, true)
    assert.ok(stopped.sizeBytes > 0)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('DesktopWindowPicker: matchWin32WindowsToSources preserves Z-order, maps HWND to sourceId and converts DIP bounds', () => {
  const sources = makeFakeSources()
  const matched = matchWin32WindowsToSources(
    [
      { hwnd: 1001, title: 'Visual Studio Code', left: 150, top: 150, right: 1650, bottom: 1050 },
      { hwnd: 9999, title: 'Unknown Ghost', left: 0, top: 0, right: 500, bottom: 500 }
    ],
    sources,
    (phys) => ({
      x: Math.round(phys.x / 1.5),
      y: Math.round(phys.y / 1.5),
      width: Math.round(phys.width / 1.5),
      height: Math.round(phys.height / 1.5)
    })
  )
  assert.equal(matched.length, 1)
  assert.equal(matched[0]?.id, 'window:1001:0')
  assert.deepEqual(matched[0]?.bounds, { x: 100, y: 100, width: 1000, height: 600 })

  const html = buildWindowPickerOverlayHtml({
    displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    candidates: [{ index: 0, name: 'Visual Studio Code', x: 100, y: 100, width: 1000, height: 600 }],
    locale: 'zh-CN'
  })
  assert.match(html, /Visual Studio Code/)
  assert.match(html, /action:/)
})

test('ScreenRecorderService: pickWindow hides caller, invokes picker, and restores caller on pick or cancel', async () => {
  let hiddenCount = 0
  let restoredCount = 0
  const pickedWin = {
    id: 'window:1001:0',
    hwnd: 1001,
    name: 'Visual Studio Code',
    bounds: { x: 10, y: 20, width: 800, height: 600 },
    thumbnailDataUrl: 'data:image/png;base64,WIN1'
  }
  const svc = new ScreenRecorderService({
    getDesktopSources: async () => makeFakeSources(),
    getAllDisplays: makeFakeDisplays,
    getPrimaryDisplay: () => makeFakeDisplays()[0]!,
    hideCallerWindow: () => {
      hiddenCount += 1
      return () => { restoredCount += 1 }
    },
    windowPicker: {
      pickWindow: async () => pickedWin,
      stop: async () => {}
    }
  })
  const res = await svc.pickWindow()
  assert.equal(res.ok, true)
  assert.equal(res.window?.id, 'window:1001:0')
  assert.equal(hiddenCount, 1)
  assert.equal(restoredCount, 1)

  // 取消时同样恢复主窗
  const cancelSvc = new ScreenRecorderService({
    getDesktopSources: async () => makeFakeSources(),
    getAllDisplays: makeFakeDisplays,
    getPrimaryDisplay: () => makeFakeDisplays()[0]!,
    hideCallerWindow: () => () => { restoredCount += 1 },
    windowPicker: {
      pickWindow: async () => undefined,
      stop: async () => {}
    }
  })
  const cRes = await cancelSvc.pickWindow()
  assert.equal(cRes.ok, true)
  assert.equal(cRes.cancelled, true)
  assert.equal(restoredCount, 2)
})
