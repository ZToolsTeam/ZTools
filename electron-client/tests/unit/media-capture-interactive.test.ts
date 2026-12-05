import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import type { ToolProgressEvent } from '../../src/contracts/tool-runtime/common.js'
import type {
  MediaCapturePauseResumeResponse,
  MediaCaptureStartResponse,
  MediaCaptureStatusResponse,
  MediaCaptureStopResponse
} from '../../src/contracts/tool-runtime/domains/media.js'
import {
  hideOverlayCallerWindowForCaller,
  isLauncherCaller,
  type OverlayCallerWindowLike
} from '../../src/main/ipc/overlay-caller-window.js'
import type {
  RecordDisplayRegion,
  RecordOverlayHandlers,
  RecordOverlayOpenOptions,
  RecordOverlaySession,
  RecordOverlayStateUpdate
} from '../../src/main/platform/screen-record-overlay-types.js'
import {
  buildOffscreenCaptureScript,
  type MediaCaptureActiveHandle,
  type MediaCaptureAdapter,
  type MediaCaptureAdapterStartParams,
  type MediaCaptureUiPort
} from '../../src/main/tool-runtime/domains/media/capture.js'
import type { MediaDomainDriver, ResolvedMediaTranscodeJob } from '../../src/main/tool-runtime/domains/media/driver.js'
import {
  validateMediaCapturePauseResumeRequest,
  validateMediaCaptureStartRequest
} from '../../src/main/tool-runtime/domains/media/policy.js'
import { ToolRuntimeRegistry } from '../../src/main/tool-runtime/registry.js'

const HOST_CALLER: CallerIdentity = { type: 'main', webContentsId: 101 }

function makePluginCaller(
  pluginId: string,
  permissions: readonly string[],
  webContentsId = 201
): CallerIdentity {
  return {
    type: 'plugin',
    webContentsId,
    pluginId,
    pluginInstanceId: `${pluginId}-inst-1`,
    permissions: [...permissions]
  } as unknown as CallerIdentity
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 1500
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for async condition')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface FakeOverlayHarness {
  readonly openCalls: Array<{
    readonly options: RecordOverlayOpenOptions
    readonly handlers: RecordOverlayHandlers
    readonly signal: AbortSignal
  }>
  readonly stateUpdates: RecordOverlayStateUpdate[]
  readonly updateRegionCalls: RecordDisplayRegion[]
  readonly prepareWindowCalls: string[]
  readonly lifecycleOrder: string[]
  prepareWindowHandler?: (sourceId: string, signal: AbortSignal) => Promise<RecordDisplayRegion | undefined>
  closeCalls: number
  hideCalls: number
  restoreCalls: number
  hotkeyRegisterCalls: number
  hotkeyUnregisterCalls: number
  lastHotkeys?: { readonly onPauseToggle: () => void; readonly onFinish: () => void }
  userManuallyShowedWindow: boolean
  launcherCallerIds: Set<number>
  readonly uiPort: MediaCaptureUiPort
}

function createFakeOverlayHarness(): FakeOverlayHarness {
  const harness: FakeOverlayHarness = {
    openCalls: [],
    stateUpdates: [],
    updateRegionCalls: [],
    prepareWindowCalls: [],
    lifecycleOrder: [],
    closeCalls: 0,
    hideCalls: 0,
    restoreCalls: 0,
    hotkeyRegisterCalls: 0,
    hotkeyUnregisterCalls: 0,
    userManuallyShowedWindow: false,
    launcherCallerIds: new Set<number>(),
    uiPort: {
      openRecordOverlay: async (options, handlers, signal): Promise<RecordOverlaySession> => {
        harness.lifecycleOrder.push('openRecordOverlay')
        harness.openCalls.push({ options, handlers, signal })
        let closed = false
        return {
          setState: (update) => {
            harness.stateUpdates.push(update)
          },
          updateRegion: (region) => {
            harness.lifecycleOrder.push('updateRegion')
            harness.updateRegionCalls.push(region)
          },
          close: async () => {
            if (closed) return
            closed = true
            harness.closeCalls += 1
          }
        }
      },
      hideCallerWindow: (_caller, opts) => {
        harness.lifecycleOrder.push('hideCallerWindow')
        harness.hideCalls += 1
        let restored = false
        return () => {
          if (restored) return
          restored = true
          if (opts?.respectManualShow && harness.userManuallyShowedWindow) {
            return
          }
          harness.restoreCalls += 1
        }
      },
      isLauncherCaller: (caller) => harness.launcherCallerIds.has(caller.webContentsId),
      registerHotkeys: (handlers) => {
        harness.hotkeyRegisterCalls += 1
        harness.lastHotkeys = handlers
        let disposed = false
        return () => {
          if (disposed) return
          disposed = true
          harness.hotkeyUnregisterCalls += 1
        }
      },
      prepareWindowTarget: async (sourceId, signal) => {
        harness.lifecycleOrder.push(`prepareWindowTarget:${sourceId}`)
        harness.prepareWindowCalls.push(sourceId)
        if (harness.prepareWindowHandler) {
          return harness.prepareWindowHandler(sourceId, signal)
        }
        return undefined
      },
      getLocale: () => 'zh-CN'
    }
  }
  return harness
}

interface FakeCaptureHandleRecord {
  readonly params: MediaCaptureAdapterStartParams
  pauseCalls: number
  resumeCalls: number
  stopCalls: number
  cancelCalls: number
  resumeBeforeStop: boolean
  readonly triggerUnexpectedError: (msg: string) => void
}

function createFakeMediaEnv(options?: {
  sources?: Array<{
    id: string
    name: string
    kind: 'screen' | 'window'
    width?: number
    height?: number
    displayId?: string
    scaleFactor?: number
  }>
  shouldFailTranscode?: () => boolean
}) {
  const handles: FakeCaptureHandleRecord[] = []
  const transcodeJobs: ResolvedMediaTranscodeJob[] = []
  let warmupCalls = 0
  let disposeCalls = 0
  let activeSources = options?.sources ?? [
    {
      id: 'screen:1:0',
      name: 'Primary Monitor',
      kind: 'screen' as const,
      width: 1920,
      height: 1080,
      displayId: '10',
      scaleFactor: 1
    },
    {
      id: 'screen:2:0',
      name: 'Left Secondary Monitor',
      kind: 'screen' as const,
      width: 1920,
      height: 1080,
      displayId: '20',
      scaleFactor: 1.5
    },
    {
      id: 'window:99:0',
      name: 'Target Editor',
      kind: 'window' as const,
      width: 1280,
      height: 720
    }
  ]

  const adapter: MediaCaptureAdapter = {
    warmup: () => {
      warmupCalls += 1
    },
    dispose: () => {
      disposeCalls += 1
    },
    listSources: async (req) =>
      activeSources.filter(
        (s) =>
          (s.kind === 'screen' && req.includeScreens !== false) ||
          (s.kind === 'window' && req.includeWindows !== false)
      ),
    startRecording: async (params): Promise<MediaCaptureActiveHandle> => {
      const fakeWebm = Buffer.from(`RAW-WEBM-DATA-${params.taskId}`)
      await fs.writeFile(params.tempFilePath, fakeWebm)
      const rec: FakeCaptureHandleRecord = {
        params,
        pauseCalls: 0,
        resumeCalls: 0,
        stopCalls: 0,
        cancelCalls: 0,
        resumeBeforeStop: false,
        triggerUnexpectedError: params.onUnexpectedError
      }
      handles.push(rec)
      let paused = false
      return {
        tempFilePath: params.tempFilePath,
        getBytesWritten: () => fakeWebm.byteLength,
        pause: async () => {
          paused = true
          rec.pauseCalls += 1
        },
        resume: async () => {
          paused = false
          rec.resumeCalls += 1
        },
        stop: async () => {
          if (paused && rec.resumeCalls > 0 && rec.stopCalls === 0) {
            rec.resumeBeforeStop = false
          }
          rec.stopCalls += 1
          return { bytesWritten: fakeWebm.byteLength, durationMs: 999 }
        },
        cancel: async () => {
          rec.cancelCalls += 1
        }
      }
    }
  }

  const driver: MediaDomainDriver = {
    platformName: 'windows',
    getCapabilityStatus: async () => 'ready',
    ensureCapability: async () => ({ status: 'ready', provisioned: false }),
    getStaticToolIds: () => [],
    probe: async () => [],
    transcode: async (job) => {
      transcodeJobs.push(job)
      if (options?.shouldFailTranscode?.()) {
        throw new Error('Transcoder crashed with exit code 1')
      }
      const data = Buffer.from(`TRANSCODED-${job.container.toUpperCase()}`)
      await fs.writeFile(job.outputPath, data)
      return {
        taskId: job.taskId,
        outputBytes: data.byteLength,
        durationMs: 30,
        container: job.container
      }
    }
  }

  return {
    adapter,
    driver,
    handles,
    transcodeJobs,
    getWarmupCalls: () => warmupCalls,
    getDisposeCalls: () => disposeCalls,
    setSources: (next: typeof activeSources) => {
      activeSources = next
    }
  }
}

test('policy：controls 全分支校验、interactive/非 interactive sourceId 与 region 约束、pause/resume 校验', () => {
  const baseOut = { path: '/tmp/out.mp4' }

  // 1. interactive 下允许省略 sourceId 与 region（region/fullscreen），且 countdownSec=0/3/5 均合法
  for (const countdownSec of [0, 3, 5] as const) {
    const okRegion = validateMediaCaptureStartRequest({
      mode: 'region',
      output: baseOut,
      controls: { interactive: true, hideCallerWindow: false, countdownSec }
    })
    assert.equal(okRegion.sourceId, undefined)
    assert.equal(okRegion.region, undefined)
    assert.deepEqual(okRegion.controls, {
      interactive: true,
      hideCallerWindow: false,
      countdownSec
    })
  }

  const okFullscreen = validateMediaCaptureStartRequest({
    mode: 'fullscreen',
    output: baseOut,
    controls: { interactive: true }
  })
  assert.equal(okFullscreen.sourceId, undefined)
  assert.deepEqual(okFullscreen.controls, { interactive: true })

  // interactive + window 必须提供 sourceId
  assert.throws(
    () =>
      validateMediaCaptureStartRequest({
        mode: 'window',
        output: baseOut,
        controls: { interactive: true }
      }),
    /sourceId must be a non-empty string/i
  )

  // 非 interactive 保持原语义：sourceId 必填、region 模式 region 必填
  assert.throws(
    () =>
      validateMediaCaptureStartRequest({
        mode: 'fullscreen',
        output: baseOut
      }),
    /sourceId must be a non-empty string/i
  )
  assert.throws(
    () =>
      validateMediaCaptureStartRequest({
        mode: 'region',
        sourceId: 'screen:1:0',
        output: baseOut
      }),
    /mode="region" requires a valid region object/i
  )

  // controls 非法分支全部拒绝
  const invalidControlsCases: Array<{ label: string; controls: unknown }> = [
    { label: '非对象', controls: 'yes' },
    { label: 'interactive=false', controls: { interactive: false } },
    { label: '缺 interactive', controls: { hideCallerWindow: true } },
    { label: '未知字段', controls: { interactive: true, extraFlag: 1 } },
    { label: 'hideCallerWindow 非布尔', controls: { interactive: true, hideCallerWindow: 1 } },
    { label: 'countdownSec 不在 {0,3,5}', controls: { interactive: true, countdownSec: 2 } },
    { label: 'countdownSec 字符串', controls: { interactive: true, countdownSec: '3' } }
  ]
  for (const item of invalidControlsCases) {
    assert.throws(
      () =>
        validateMediaCaptureStartRequest({
          mode: 'region',
          output: baseOut,
          controls: item.controls
        }),
      /controls|unknown|unsupported|must/i,
      `应拦截非法 controls: ${item.label}`
    )
  }

  // pause / resume 参数校验
  assert.deepEqual(validateMediaCapturePauseResumeRequest({ taskId: 'cap-1' }), { taskId: 'cap-1' })
  assert.throws(() => validateMediaCapturePauseResumeRequest(null), /must be an object/i)
  assert.throws(
    () => validateMediaCapturePauseResumeRequest({ taskId: 'cap-1', extra: true }),
    /unsupported fields/i
  )
  assert.throws(() => validateMediaCapturePauseResumeRequest({ taskId: '' }), /valid taskId/i)
})

test('离屏采集脚本：纯 JS 语法校验、串行 uploadChain、双路音轨防护与 pause/resume 挂钩', () => {
  for (const includeSystemAudio of [false, true]) {
    for (const includeMicrophone of [false, true]) {
      const script = buildOffscreenCaptureScript({
        sourceId: 'screen:1:0',
        frameRate: 30,
        includeSystemAudio,
        includeMicrophone,
        baseUrl: 'http://127.0.0.1:18080',
        token: 'tok-abc'
      })
      assert.doesNotThrow(() => new vm.Script(script))
      assert.match(script, /uploadChain\s*=\s*uploadChain\s*\.then/)
      assert.match(script, /getAudioTracks\(\)\.length\s*>\s*0/)
      assert.match(script, /window\.__ztoolsPauseCapture/)
      assert.match(script, /window\.__ztoolsResumeCapture/)
    }
  }
})

test('overlay-caller-window：respectManualShow 监听防打扰与清理监听器，以及 isLauncherCaller 判定', () => {
  const showListeners = new Set<() => void>()
  let visible = true
  let showCalls = 0
  let focusCalls = 0

  const fakeWin: OverlayCallerWindowLike = {
    isDestroyed: () => false,
    isVisible: () => visible,
    hide: () => {
      visible = false
    },
    show: () => {
      showCalls += 1
      visible = true
      for (const listener of showListeners) listener()
    },
    focus: () => {
      focusCalls += 1
    },
    on: (_event, listener) => {
      showListeners.add(listener)
    },
    removeListener: (_event, listener) => {
      showListeners.delete(listener)
    }
  }

  // 1. 录制期间用户手动唤起窗口，恢复回调不抢焦点且清理监听器
  const restore1 = hideOverlayCallerWindowForCaller(
    HOST_CALLER,
    {
      getWebContents: () => ({ id: HOST_CALLER.webContentsId }),
      fromWebContents: () => fakeWin
    },
    { respectManualShow: true }
  )
  assert.equal(visible, false)
  assert.equal(showListeners.size, 1)
  // 模拟用户中途手动唤起窗口触发 show 事件
  for (const listener of showListeners) listener()
  restore1?.()
  restore1?.()
  assert.equal(showCalls, 0, '用户中途手动唤起后严禁再强行 show()')
  assert.equal(focusCalls, 0, '用户中途手动唤起后严禁再强行 focus()')
  assert.equal(showListeners.size, 0, '恢复后必须移除 show 监听器防泄漏')

  // 2. 用户未手动唤起时正常恢复且幂等
  visible = true
  const restore2 = hideOverlayCallerWindowForCaller(
    HOST_CALLER,
    {
      getWebContents: () => ({ id: HOST_CALLER.webContentsId }),
      fromWebContents: () => fakeWin
    },
    { respectManualShow: true }
  )
  restore2?.()
  restore2?.()
  assert.equal(showCalls, 1)
  assert.equal(focusCalls, 1)
  assert.equal(showListeners.size, 0)

  // 3. isLauncherCaller 判定
  const launcherAdapter = { isLauncherWebContents: (id: number) => id === 88 }
  assert.equal(isLauncherCaller({ type: 'main', webContentsId: 88 }, launcherAdapter), true)
  assert.equal(isLauncherCaller(HOST_CALLER, launcherAdapter), false)
  assert.equal(isLauncherCaller(undefined, launcherAdapter), false)
})

test('交互式录屏全链路：selecting -> armed -> 负坐标左副屏 localRect -> audio -> countdown -> recording -> pause -> resume -> finish', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-interactive-cap-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const outDir = path.join(tempRoot, 'out')
  await fs.mkdir(outDir, { recursive: true })

  let clock = 100_000
  const progressEvents: ToolProgressEvent[] = []
  const env = createFakeMediaEnv()
  const overlayHarness = createFakeOverlayHarness()

  const registry = new ToolRuntimeRegistry({
    dataRoot,
    platform: 'win32',
    mediaDriver: env.driver,
    mediaCaptureAdapter: env.adapter,
    mediaCaptureUi: overlayHarness.uiPort,
    mediaCaptureOptions: { countdownTickMs: 15 },
    now: () => clock,
    onProgress: (event) => {
      progressEvents.push(event)
    }
  })
  const handlers = registry.getIpcHandlers()
  const signal = new AbortController().signal

  try {
    // 校验 capabilities 快照包含 interactive 与 pause 扩展
    const caps = await registry.getCapabilitiesSnapshot()
    const capDesc = caps.capabilities.find((c) => c.primitiveId === 'media.capture')
    assert.deepEqual(capDesc?.optionalExtensions, ['interactive', 'pause'])

    const outMp4 = path.join(outDir, 'left-screen-region.mp4')
    const started = (await handlers.tool_media_capture_start(
      {
        taskId: 'cap-interactive-1',
        mode: 'region',
        output: { path: outMp4 },
        overwrite: true,
        container: 'mp4',
        frameRate: 30,
        includeSystemAudio: false,
        includeMicrophone: false,
        controls: { interactive: true, hideCallerWindow: true, countdownSec: 3 }
      },
      HOST_CALLER,
      signal
    )) as MediaCaptureStartResponse

    assert.equal(started.taskId, 'cap-interactive-1')
    assert.equal(started.state, 'selecting')
    assert.equal(overlayHarness.hideCalls, 1)
    assert.equal(overlayHarness.openCalls.length, 1)

    const overlayCall = overlayHarness.openCalls[0]!
    assert.equal(overlayCall.options.mode, 'region')
    assert.equal(overlayCall.options.locale, 'zh-CN')

    // 1. 框选左副屏（全局负坐标 x = -1820，但 localRect 相对该屏左上角为 (100, 120)）
    const leftScreenRegion: RecordDisplayRegion = {
      displayId: '20',
      scaleFactor: 1.5,
      localRect: { x: 100, y: 120, width: 400, height: 300 },
      globalRect: { x: -1820, y: 120, width: 400, height: 300 }
    }
    overlayCall.handlers.onArm(leftScreenRegion)

    // 调整选区为局部坐标 (120, 140, 360x240)
    overlayCall.handlers.onRegion({
      displayId: '20',
      scaleFactor: 1.5,
      localRect: { x: 120, y: 140, width: 360, height: 240 },
      globalRect: { x: -1800, y: 140, width: 360, height: 240 }
    })

    // 2. 切换音频开关并校验进度推送回传
    overlayCall.handlers.onAudio({ systemAudio: true, microphone: true })
    const lastAudioProgress = progressEvents[progressEvents.length - 1]
    assert.equal(lastAudioProgress?.includeSystemAudio, true)
    assert.equal(lastAudioProgress?.includeMicrophone, true)
    assert.equal(lastAudioProgress?.captureState, 'armed')

    // 3. 点击开始 -> 倒计时 3,2,1 -> 自动进入 recording（重复点击 onStart 防重入）
    overlayCall.handlers.onStart()
    overlayCall.handlers.onStart()
    await waitForCondition(() => env.handles.length === 1)

    const countdownStates = overlayHarness.stateUpdates.filter((u) => u.state === 'countdown')
    assert.deepEqual(
      countdownStates.map((u) => u.countdown),
      [3, 2, 1]
    )
    assert.equal(env.handles[0]?.params.sourceId, 'screen:2:0', '必须通过 displayId="20" 解析到左副屏 sourceId')
    assert.equal(env.handles[0]?.params.includeSystemAudio, true)
    assert.equal(env.handles[0]?.params.includeMicrophone, true)
    assert.equal(overlayHarness.hotkeyRegisterCalls, 1)

    // 4. 录制 2000ms -> 暂停 -> 暂停空等 5000ms -> 恢复 -> 再录 1500ms
    clock += 2_000
    const pausedRes = (await handlers.tool_media_capture_pause(
      { taskId: 'cap-interactive-1' },
      HOST_CALLER,
      signal
    )) as MediaCapturePauseResumeResponse
    assert.equal(pausedRes.state, 'paused')
    assert.equal(pausedRes.durationMs, 2_000)
    assert.equal(env.handles[0]?.pauseCalls, 1)

    clock += 5_000
    const statusWhilePaused = (await handlers.tool_media_capture_status(
      { taskId: 'cap-interactive-1' },
      HOST_CALLER,
      signal
    )) as MediaCaptureStatusResponse
    assert.equal(statusWhilePaused.sessions[0]?.state, 'paused')
    assert.equal(statusWhilePaused.sessions[0]?.durationMs, 2_000, '暂停期间严禁计入有效时长')
    assert.equal(statusWhilePaused.sessions[0]?.outputPath, outMp4)
    assert.equal(statusWhilePaused.sessions[0]?.includeSystemAudio, true)
    assert.equal(statusWhilePaused.sessions[0]?.includeMicrophone, true)

    const resumedRes = (await handlers.tool_media_capture_resume(
      { taskId: 'cap-interactive-1' },
      HOST_CALLER,
      signal
    )) as MediaCapturePauseResumeResponse
    assert.equal(resumedRes.state, 'recording')
    assert.equal(resumedRes.durationMs, 2_000)
    assert.equal(env.handles[0]?.resumeCalls, 1)

    clock += 1_500
    // 通过全局热键触发完成保存
    overlayHarness.lastHotkeys?.onFinish()
    await waitForCondition(
      () => progressEvents.some((e) => e.phase === 'completed' && e.taskId === 'cap-interactive-1')
    )

    // 校验 crop 严格使用 localRect * 1.5（绝不使用负坐标 globalRect）
    assert.equal(env.transcodeJobs.length, 1)
    assert.deepEqual(env.transcodeJobs[0]?.crop, { x: 180, y: 210, width: 540, height: 360 })
    assert.equal(env.transcodeJobs[0]?.stripAudio, false)

    const completedEvt = progressEvents.find((e) => e.phase === 'completed')
    assert.equal(completedEvt?.captureState, 'completed')
    assert.equal(completedEvt?.durationMs, 3_500, '有效时长应为 2000 + 1500 = 3500ms（不含暂停 5000ms）')
    assert.equal(completedEvt?.outputPath, outMp4)
    assert.ok((completedEvt?.outputBytes ?? 0) > 0)

    // 校验幂等收尾：热键注销 1 次、遮罩关闭 1 次、窗口恢复 1 次
    assert.equal(overlayHarness.hotkeyUnregisterCalls, 1)
    assert.equal(overlayHarness.closeCalls, 1)
    assert.equal(overlayHarness.restoreCalls, 1)
  } finally {
    await registry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('全屏预选缩成子区域自动 crop、窗口模式无框与验活、display_id 空串单屏兜底', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-interactive-modes-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const outDir = path.join(tempRoot, 'out')
  await fs.mkdir(outDir, { recursive: true })

  const env = createFakeMediaEnv()
  const overlayHarness = createFakeOverlayHarness()
  const progressEvents: ToolProgressEvent[] = []
  const registry = new ToolRuntimeRegistry({
    dataRoot,
    platform: 'win32',
    mediaDriver: env.driver,
    mediaCaptureAdapter: env.adapter,
    mediaCaptureUi: overlayHarness.uiPort,
    onProgress: (ev) => progressEvents.push(ev)
  })
  const handlers = registry.getIpcHandlers()
  const signal = new AbortController().signal

  try {
    // 1. 全屏模式初始为 armed；全屏 onArm 后通过 onRegion 缩成子区域 -> 自动启用 crop
    const fsOut = path.join(outDir, 'fs-cropped.webm')
    const fsStarted = (await handlers.tool_media_capture_start(
      {
        taskId: 'cap-fs-crop',
        mode: 'fullscreen',
        output: { path: fsOut },
        overwrite: true,
        container: 'webm',
        controls: { interactive: true }
      },
      HOST_CALLER,
      signal
    )) as MediaCaptureStartResponse
    assert.equal(fsStarted.state, 'armed')
    const fsOverlay = overlayHarness.openCalls[0]!
    fsOverlay.handlers.onArm({
      displayId: '10',
      scaleFactor: 1,
      localRect: { x: 0, y: 0, width: 1920, height: 1080 },
      globalRect: { x: 0, y: 0, width: 1920, height: 1080 }
    })
    fsOverlay.handlers.onRegion({
      displayId: '10',
      scaleFactor: 1,
      localRect: { x: 100, y: 50, width: 800, height: 600 },
      globalRect: { x: 100, y: 50, width: 800, height: 600 }
    })
    fsOverlay.handlers.onStart()
    await waitForCondition(() => env.handles.length === 1)
    await handlers.tool_media_capture_stop({ taskId: 'cap-fs-crop' }, HOST_CALLER, signal)
    assert.equal(env.transcodeJobs.length, 1, '全屏缩小选区后即使 webm 也必须走 crop 转码')
    assert.deepEqual(env.transcodeJobs[0]?.crop, { x: 100, y: 50, width: 800, height: 600 })

    // 2. 窗口模式：无框（即使误发 region 也不裁剪），且开录前验活
    const winOut = path.join(outDir, 'win-clip.mp4')
    const winStarted = (await handlers.tool_media_capture_start(
      {
        taskId: 'cap-win-alive',
        sourceId: 'window:99:0',
        mode: 'window',
        output: { path: winOut },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      HOST_CALLER,
      signal
    )) as MediaCaptureStartResponse
    assert.equal(winStarted.state, 'armed')
    const winOverlay = overlayHarness.openCalls[1]!
    winOverlay.handlers.onStart()
    await waitForCondition(() => env.handles.length === 2)
    assert.equal(env.handles[1]?.params.sourceId, 'window:99:0')
    await handlers.tool_media_capture_stop({ taskId: 'cap-win-alive' }, HOST_CALLER, signal)
    assert.equal(env.transcodeJobs[1]?.crop, undefined, '窗口模式绝不应用区域裁剪')

    // 窗口模式目标窗口已关闭 -> 验活失败转 failed 并回收交互资源
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-win-dead',
        sourceId: 'window:dead:0',
        mode: 'window',
        output: { path: path.join(outDir, 'win-dead.mp4') },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      HOST_CALLER,
      signal
    )
    overlayHarness.openCalls[2]!.handlers.onStart()
    await waitForCondition(() =>
      progressEvents.some((e) => e.taskId === 'cap-win-dead' && e.phase === 'failed')
    )
    const deadStatus = (await handlers.tool_media_capture_status(
      { taskId: 'cap-win-dead' },
      HOST_CALLER,
      signal
    )) as MediaCaptureStatusResponse
    assert.equal(deadStatus.sessions[0]?.state, 'failed')
    assert.match(deadStatus.sessions[0]?.errorMessage ?? '', /no longer available/i)

    // 3. 单屏且 display_id 为空串时安全回退唯一屏幕源
    env.setSources([
      {
        id: 'screen:single:0',
        name: 'Single Monitor Without DisplayId',
        kind: 'screen',
        width: 1920,
        height: 1080
      }
    ])
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-single-fallback',
        mode: 'region',
        output: { path: path.join(outDir, 'single-fallback.mp4') },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      HOST_CALLER,
      signal
    )
    const fallbackOverlay = overlayHarness.openCalls[3]!
    fallbackOverlay.handlers.onArm({
      displayId: '99999',
      scaleFactor: 1,
      localRect: { x: 0, y: 0, width: 640, height: 360 },
      globalRect: { x: 0, y: 0, width: 640, height: 360 }
    })
    fallbackOverlay.handlers.onStart()
    await waitForCondition(() => env.handles.length === 3)
    assert.equal(env.handles[2]?.params.sourceId, 'screen:single:0')
    await handlers.tool_media_capture_stop({ taskId: 'cap-single-fallback' }, HOST_CALLER, signal)
  } finally {
    await registry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('调用方窗口销毁策略：selecting/armed 自动取消；recording/paused 交由遮罩接管继续完成', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-interactive-owner-close-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const outDir = path.join(tempRoot, 'out')
  await fs.mkdir(outDir, { recursive: true })

  const env = createFakeMediaEnv()
  const overlayHarness = createFakeOverlayHarness()
  const progressEvents: ToolProgressEvent[] = []
  const registry = new ToolRuntimeRegistry({
    dataRoot,
    platform: 'win32',
    mediaDriver: env.driver,
    mediaCaptureAdapter: env.adapter,
    mediaCaptureUi: overlayHarness.uiPort,
    onProgress: (ev) => progressEvents.push(ev)
  })
  const handlers = registry.getIpcHandlers()
  const signal = new AbortController().signal
  const pluginCaller = makePluginCaller('screen-rec', ['screen'], 501)

  try {
    // 1. selecting 阶段调用方窗口销毁 -> 自动取消并关闭遮罩
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-close-selecting',
        mode: 'region',
        output: { path: path.join(outDir, 'close-selecting.mp4') },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      pluginCaller,
      signal
    )
    registry.closeOwner(501)
    await waitForCondition(() => overlayHarness.closeCalls === 1)
    const statusSel = (await handlers.tool_media_capture_status(
      { taskId: 'cap-close-selecting' },
      HOST_CALLER,
      signal
    )) as MediaCaptureStatusResponse
    assert.equal(statusSel.sessions[0]?.state, 'cancelled')

    // 2. recording / paused 阶段调用方窗口销毁 -> 不取消，继续由遮罩完成落盘
    const liveOut = path.join(outDir, 'close-recording.mp4')
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-close-recording',
        mode: 'fullscreen',
        output: { path: liveOut },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      pluginCaller,
      signal
    )
    const recOverlay = overlayHarness.openCalls[1]!
    recOverlay.handlers.onStart()
    await waitForCondition(() => env.handles.length === 1)

    // 销毁调用方窗口，确认录制不受影响
    registry.closeOwner(501)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const statusAfterClose = (await handlers.tool_media_capture_status(
      { taskId: 'cap-close-recording' },
      HOST_CALLER,
      signal
    )) as MediaCaptureStatusResponse
    assert.equal(statusAfterClose.sessions[0]?.state, 'recording')

    // 暂停态下再次触发 closeOwner 依然不取消
    recOverlay.handlers.onPauseToggle()
    await waitForCondition(async () => {
      const st = (await handlers.tool_media_capture_status(
        { taskId: 'cap-close-recording' },
        HOST_CALLER,
        signal
      )) as MediaCaptureStatusResponse
      return st.sessions[0]?.state === 'paused'
    })
    registry.closeOwner(501)
    await new Promise((resolve) => setTimeout(resolve, 30))

    // 由遮罩完成保存
    recOverlay.handlers.onFinish()
    await waitForCondition(() =>
      progressEvents.some((e) => e.taskId === 'cap-close-recording' && e.phase === 'completed')
    )
    assert.equal(await fs.readFile(liveOut, 'utf8'), 'TRANSCODED-MP4')
  } finally {
    await registry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('paused 直接 stop（绝不先 resume）、转码失败保留 .raw.webm 原片、异常/显示器移除/stopAll 幂等收尾与单活/越权拦截', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-interactive-resilience-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const outDir = path.join(tempRoot, 'out')
  await fs.mkdir(outDir, { recursive: true })

  let failTranscode = false
  const env = createFakeMediaEnv({ shouldFailTranscode: () => failTranscode })
  const overlayHarness = createFakeOverlayHarness()
  const progressEvents: ToolProgressEvent[] = []
  const registry = new ToolRuntimeRegistry({
    dataRoot,
    platform: 'win32',
    mediaDriver: env.driver,
    mediaCaptureAdapter: env.adapter,
    mediaCaptureUi: overlayHarness.uiPort,
    onProgress: (ev) => progressEvents.push(ev)
  })
  const handlers = registry.getIpcHandlers()
  const signal = new AbortController().signal
  const ownerPlugin = makePluginCaller('plugin-owner', ['screen'], 601)
  const otherPlugin = makePluginCaller('plugin-other', ['screen'], 602)

  try {
    // 1. Launcher 且 hideCallerWindow=false 时传 avoidStealingFocus=true 且不隐窗
    overlayHarness.launcherCallerIds.add(888)
    const launcherCaller: CallerIdentity = { type: 'main', webContentsId: 888 }
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-launcher-nohide',
        mode: 'fullscreen',
        output: { path: path.join(outDir, 'launcher.mp4') },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true, hideCallerWindow: false }
      },
      launcherCaller,
      signal
    )
    assert.equal(overlayHarness.hideCalls, 0)
    assert.equal(overlayHarness.openCalls[0]?.options.avoidStealingFocus, true)

    // 单活互斥：已有 armed 会话时再次 start 必须 Fail-Fast 拒绝
    await assert.rejects(
      () =>
        handlers.tool_media_capture_start(
          {
            taskId: 'cap-dup',
            sourceId: 'screen:1:0',
            mode: 'fullscreen',
            output: { path: path.join(outDir, 'dup.mp4') },
            overwrite: true
          },
          HOST_CALLER,
          signal
        ),
      /already active/i
    )

    // armed 态调 stop 拒绝并提示使用取消
    await assert.rejects(
      () => handlers.tool_media_capture_stop({ taskId: 'cap-launcher-nohide' }, launcherCaller, signal),
      /use cancel instead/i
    )
    // 显示器移除在 armed 态走取消
    overlayHarness.openCalls[0]!.handlers.onDisplayInvalidated('display removed')
    await waitForCondition(() => overlayHarness.closeCalls === 1)

    // 2. paused 态直接 stop（绝不先 resume） + 越权 pause/resume 拦截 + 用户中途手动显窗不弹回
    overlayHarness.userManuallyShowedWindow = true
    const pausedStopOut = path.join(outDir, 'paused-stop.mp4')
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-paused-stop',
        mode: 'fullscreen',
        output: { path: pausedStopOut },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true, hideCallerWindow: true }
      },
      ownerPlugin,
      signal
    )
    overlayHarness.openCalls[1]!.handlers.onStart()
    await waitForCondition(() => env.handles.length === 1)

    // 越权 pause 拒绝
    await assert.rejects(
      () => handlers.tool_media_capture_pause({ taskId: 'cap-paused-stop' }, otherPlugin, signal),
      /not authorized/i
    )
    await handlers.tool_media_capture_pause({ taskId: 'cap-paused-stop' }, ownerPlugin, signal)
    // 越权 resume 拒绝
    await assert.rejects(
      () => handlers.tool_media_capture_resume({ taskId: 'cap-paused-stop' }, otherPlugin, signal),
      /not authorized/i
    )

    // paused 态直接 stop：resumeCalls 必须为 0
    const stopFromPaused = (await handlers.tool_media_capture_stop(
      { taskId: 'cap-paused-stop' },
      ownerPlugin,
      signal
    )) as MediaCaptureStopResponse
    assert.equal(stopFromPaused.container, 'mp4')
    assert.equal(env.handles[0]?.resumeCalls, 0, 'paused 态直接 stop 绝不能先 resume')
    assert.equal(env.handles[0]?.stopCalls, 1)
    assert.equal(overlayHarness.restoreCalls, 0, '用户中途手动显窗时不应再强行弹回')

    // 3. 转码失败保留 .raw.webm 原片，不破坏已有目标原文件
    overlayHarness.userManuallyShowedWindow = false
    failTranscode = true
    const targetMp4 = path.join(outDir, 'precious-clip.mp4')
    await fs.writeFile(targetMp4, 'EXISTING-VIDEO-CONTENT', 'utf8')
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-preserve-raw',
        mode: 'fullscreen',
        output: { path: targetMp4 },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      HOST_CALLER,
      signal
    )
    overlayHarness.openCalls[2]!.handlers.onStart()
    await waitForCondition(() => env.handles.length === 2)
    const rawTempPath = env.handles[1]!.params.tempFilePath

    await assert.rejects(
      () => handlers.tool_media_capture_stop({ taskId: 'cap-preserve-raw' }, HOST_CALLER, signal),
      /raw recording preserved at:.*precious-clip\.raw\.webm/i
    )
    const preservedRawPath = path.join(outDir, 'precious-clip.raw.webm')
    assert.equal(await fs.readFile(preservedRawPath, 'utf8'), 'RAW-WEBM-DATA-cap-preserve-raw')
    assert.equal(await fs.readFile(targetMp4, 'utf8'), 'EXISTING-VIDEO-CONTENT')
    const origTempExists = await fs.lstat(rawTempPath).then(() => true).catch(() => false)
    assert.equal(origTempExists, false, '原临时文件已原子移走至 .raw.webm')
    assert.equal(overlayHarness.restoreCalls, 1, '失败收尾后应恰好恢复调用方窗口 1 次')

    // 4. 录制中显示器移除 -> 优雅保存落盘
    failTranscode = false
    const gracefulOut = path.join(outDir, 'display-removed-saved.mp4')
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-display-graceful',
        mode: 'fullscreen',
        output: { path: gracefulOut },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      HOST_CALLER,
      signal
    )
    overlayHarness.openCalls[3]!.handlers.onStart()
    await waitForCondition(() => env.handles.length === 3)
    overlayHarness.openCalls[3]!.handlers.onDisplayInvalidated('monitor unplugged')
    await waitForCondition(() =>
      progressEvents.some((e) => e.taskId === 'cap-display-graceful' && e.phase === 'completed')
    )
    assert.equal(await fs.readFile(gracefulOut, 'utf8'), 'TRANSCODED-MP4')
    assert.equal(overlayHarness.restoreCalls, 2)

    // 5. paused 态触发 onUnexpectedError -> 转为 failed 并幂等收尾
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-paused-crash',
        mode: 'fullscreen',
        output: { path: path.join(outDir, 'paused-crash.mp4') },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      HOST_CALLER,
      signal
    )
    overlayHarness.openCalls[4]!.handlers.onStart()
    await waitForCondition(() => env.handles.length === 4)
    await handlers.tool_media_capture_pause({ taskId: 'cap-paused-crash' }, HOST_CALLER, signal)
    env.handles[3]!.triggerUnexpectedError('Offscreen capture crashed while paused')
    await waitForCondition(() => overlayHarness.restoreCalls === 3)
    const crashStatus = (await handlers.tool_media_capture_status(
      { taskId: 'cap-paused-crash' },
      HOST_CALLER,
      signal
    )) as MediaCaptureStatusResponse
    assert.equal(crashStatus.sessions[0]?.state, 'failed')

    // 6. 非 interactive 模式向后兼容（立即进入 recording、支持 pause/resume 与正常落盘）
    const legacyOut = path.join(outDir, 'legacy-direct.mp4')
    const legacyStarted = (await handlers.tool_media_capture_start(
      {
        taskId: 'cap-legacy-direct',
        sourceId: 'screen:1:0',
        mode: 'fullscreen',
        output: { path: legacyOut },
        overwrite: true,
        container: 'mp4'
      },
      HOST_CALLER,
      signal
    )) as MediaCaptureStartResponse
    assert.equal(legacyStarted.state, 'recording')
    const legacyStopped = (await handlers.tool_media_capture_stop(
      { taskId: 'cap-legacy-direct' },
      HOST_CALLER,
      signal
    )) as MediaCaptureStopResponse
    assert.equal(legacyStopped.durationMs, 999)
    assert.equal(await fs.readFile(legacyOut, 'utf8'), 'TRANSCODED-MP4')

    // 7. stopAll() 清理处于 selecting 态的非终态会话且收尾幂等
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-stopall-selecting',
        mode: 'region',
        output: { path: path.join(outDir, 'stopall.mp4') },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      HOST_CALLER,
      signal
    )
    await registry.stop()
    await registry.stop()
    assert.equal(overlayHarness.restoreCalls, 4, 'stopAll 重复调用窗口恢复也必须严格恰好 1 次')
  } finally {
    await registry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('窗口模式交互式录制：先隐藏调用窗再激活目标窗口并传递 initialRegion，开录前再次置前并刷新边框，且失败可降级', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-capture-window-border-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const outDir = path.join(tempRoot, 'out')
  await fs.mkdir(outDir, { recursive: true })

  const env = createFakeMediaEnv()
  const overlayHarness = createFakeOverlayHarness()
  const registry = new ToolRuntimeRegistry({
    dataRoot,
    platform: 'win32',
    mediaDriver: env.driver,
    mediaCaptureAdapter: env.adapter,
    mediaCaptureUi: overlayHarness.uiPort,
    mediaCaptureOptions: { countdownTickMs: 5 }
  })
  const handlers = registry.getIpcHandlers()
  const signal = new AbortController().signal

  const initialRegion: RecordDisplayRegion = {
    displayId: '1',
    scaleFactor: 1.5,
    localRect: { x: 120, y: 80, width: 1000, height: 700 },
    globalRect: { x: 120, y: 80, width: 1000, height: 700 }
  }
  const refreshedRegion: RecordDisplayRegion = {
    displayId: '2',
    scaleFactor: 1,
    localRect: { x: 240, y: 140, width: 1100, height: 720 },
    globalRect: { x: 2160, y: 140, width: 1100, height: 720 }
  }

  let prepareStep = 0
  overlayHarness.prepareWindowHandler = async () => {
    prepareStep += 1
    if (prepareStep === 1) return initialRegion
    if (prepareStep === 2) return refreshedRegion
    throw new Error('模拟 Win32 测框失败')
  }

  try {
    // 1. 正常流：先 hideCallerWindow -> prepareWindowTarget -> openRecordOverlay(带 initialRegion 与 avoidStealingFocus)
    const started = (await handlers.tool_media_capture_start(
      {
        taskId: 'cap-win-border-ok',
        sourceId: 'window:99:0',
        mode: 'window',
        output: { path: path.join(outDir, 'win-border-ok.mp4') },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true, countdownSec: 3 }
      },
      HOST_CALLER,
      signal
    )) as MediaCaptureStartResponse
    assert.equal(started.state, 'armed')
    assert.equal(env.getWarmupCalls(), 1, '窗口模式进入待命态后应后台预热离屏录制窗口')
    assert.deepEqual(overlayHarness.lifecycleOrder.slice(0, 3), [
      'hideCallerWindow',
      'prepareWindowTarget:window:99:0',
      'openRecordOverlay'
    ])
    const openOpts = overlayHarness.openCalls[0]!.options
    assert.deepEqual(openOpts.initialRegion, initialRegion)
    assert.equal(openOpts.targetDisplayId, '1')
    assert.equal(openOpts.avoidStealingFocus, true, '已将目标窗口激活到前台，遮罩与控制条不得抢回焦点')

    // 2. 点击开始录制：先重新置前并刷新边框 updateRegion，再完成录制且绝不裁剪窗口画面
    overlayHarness.openCalls[0]!.handlers.onStart()
    await waitForCondition(() => env.handles.length === 1)
    assert.deepEqual(overlayHarness.prepareWindowCalls, ['window:99:0', 'window:99:0'])
    assert.deepEqual(overlayHarness.updateRegionCalls, [refreshedRegion])
    await handlers.tool_media_capture_stop({ taskId: 'cap-win-border-ok' }, HOST_CALLER, signal)
    assert.equal(env.transcodeJobs[0]?.crop, undefined, '窗口录制绝不应用区域裁剪')

    // 3. 异常降级：prepareWindowTarget 抛错时仍可无边框启动并正常录制
    const fallbackStarted = (await handlers.tool_media_capture_start(
      {
        taskId: 'cap-win-border-fallback',
        sourceId: 'window:99:0',
        mode: 'window',
        output: { path: path.join(outDir, 'win-border-fallback.mp4') },
        overwrite: true,
        container: 'mp4',
        controls: { interactive: true }
      },
      HOST_CALLER,
      signal
    )) as MediaCaptureStartResponse
    assert.equal(fallbackStarted.state, 'armed')
    assert.equal(overlayHarness.openCalls[1]!.options.initialRegion, undefined)
    overlayHarness.openCalls[1]!.handlers.onStart()
    await waitForCondition(() => env.handles.length === 2)
    await handlers.tool_media_capture_stop({ taskId: 'cap-win-border-fallback' }, HOST_CALLER, signal)
    assert.equal(env.getWarmupCalls(), 2)
  } finally {
    await registry.stop()
    assert.ok(env.getDisposeCalls() >= 1, '停止运行时必须释放空闲预热离屏窗口')
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
