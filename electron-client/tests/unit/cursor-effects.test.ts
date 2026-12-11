import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import type { ToolProgressEvent } from '../../src/contracts/tool-runtime/common.js'
import {
  MEDIA_CAPTURE_CURSOR_EFFECTS_EXTENSION,
  type MediaCaptureCursorEffectsErrorCode,
  type MediaCaptureStartResponse,
  type MediaCaptureStatusResponse
} from '../../src/contracts/tool-runtime/domains/media.js'
import { startWin32CursorEventTracker } from '../../src/main/platform/windows/cursor-event-tracker.js'
import {
  buildOffscreenCaptureScript,
  type MediaCaptureActiveHandle,
  type MediaCaptureAdapter,
  type MediaCaptureAdapterStartParams
} from '../../src/main/tool-runtime/domains/media/capture.js'
import {
  buildCursorFxCompositorSource,
  createNdjsonLineSplitter,
  CursorEffectsError,
  parseCursorFxLine,
  resolveCursorMoveHz,
  type CursorFxEvent
} from '../../src/main/tool-runtime/domains/media/cursor-effects.js'
import type { MediaDomainDriver, ResolvedMediaTranscodeJob } from '../../src/main/tool-runtime/domains/media/driver.js'
import { validateMediaCaptureStartRequest } from '../../src/main/tool-runtime/domains/media/policy.js'
import { ToolRuntimeRegistry } from '../../src/main/tool-runtime/registry.js'

const HOST_CALLER: CallerIdentity = { type: 'main', webContentsId: 101 }

function makeNoopMediaDriver(): MediaDomainDriver {
  return {
    platformName: 'windows',
    getStaticToolIds: () => ['ffmpeg'],
    getCapabilityStatus: async () => 'ready',
    ensureCapability: async () => ({ status: 'ready', provisioned: false }),
    probe: async () => {
      throw new Error('probe not used in cursor-effects test')
    },
    transcode: async (job: ResolvedMediaTranscodeJob) => {
      await fs.writeFile(job.outputPath, Buffer.from('FAKE_MP4'))
      return { taskId: job.taskId, outputBytes: 8, durationMs: 100, container: job.container }
    }
  }
}

test('validateMediaCaptureStartRequest 与 method-params 严格校验 cursorEffects', () => {
  const base = {
    mode: 'fullscreen',
    sourceId: 'screen:1:0',
    output: { path: 'C:\\Temp\\demo.mp4' }
  }

  // 合法组合
  const full = validateMediaCaptureStartRequest({
    ...base,
    cursorEffects: { highlight: true, clicks: true }
  })
  assert.deepEqual(full.cursorEffects, { highlight: true, clicks: true })

  const clicksOnly = validateMediaCaptureStartRequest({
    ...base,
    cursorEffects: { highlight: false, clicks: true }
  })
  assert.deepEqual(clicksOnly.cursorEffects, { highlight: false, clicks: true })

  // 两项都为 false 规范化为 undefined（视为未开启）
  const bothFalse = validateMediaCaptureStartRequest({
    ...base,
    cursorEffects: { highlight: false, clicks: false }
  })
  assert.equal(bothFalse.cursorEffects, undefined)

  // method-params 白名单放行 cursorEffects
  assert.doesNotThrow(() => {
    validateMethodParams('tool_media_capture_start', {
      ...base,
      cursorEffects: { highlight: true, clicks: true }
    })
  })

  // 非法类型与未知字段一律拒绝
  for (const invalid of [
    null,
    'all',
    123,
    [],
    { highlight: true },
    { clicks: true },
    { highlight: 1, clicks: true },
    { highlight: true, clicks: 'yes' },
    { highlight: true, clicks: true, color: '#fff' }
  ]) {
    assert.throws(
      () => validateMediaCaptureStartRequest({ ...base, cursorEffects: invalid }),
      /cursorEffects/
    )
  }
})

test('parseCursorFxLine 与 createNdjsonLineSplitter 严格过滤畸形与超长输入', () => {
  // 合法事件（含 0/1 边界值）
  assert.deepEqual(parseCursorFxLine('{"t":"move","x":0,"y":1,"in":1}'), {
    t: 'move',
    x: 0,
    y: 1,
    in: 1
  })
  assert.deepEqual(parseCursorFxLine('{"t":"down","b":"l","n":2,"x":0.5,"y":0.25,"in":0}'), {
    t: 'down',
    b: 'l',
    n: 2,
    x: 0.5,
    y: 0.25,
    in: 0
  })
  assert.deepEqual(parseCursorFxLine('{"t":"up","b":"r","x":0.12345,"y":0.6789,"in":1}'), {
    t: 'up',
    b: 'r',
    x: 0.12345,
    y: 0.6789,
    in: 1
  })
  assert.deepEqual(parseCursorFxLine('{"t":"gone"}'), { t: 'gone' })

  // 非法事件一律返回 null
  const invalidLines = [
    '',
    'not-json',
    '[]',
    'null',
    '{"t":"ready","dblMs":500}',
    '{"t":"move","x":-0.01,"y":0.5,"in":1}',
    '{"t":"move","x":1.01,"y":0.5,"in":1}',
    '{"t":"move","x":0.5,"y":0.5,"in":2}',
    '{"t":"move","x":0.5,"y":0.5,"in":true}',
    '{"t":"down","b":"x","n":1,"x":0.5,"y":0.5,"in":1}',
    '{"t":"down","b":"l","n":3,"x":0.5,"y":0.5,"in":1}',
    '{"t":"down","b":"l","n":0,"x":0.5,"y":0.5,"in":1}',
    '{"t":"up","b":"l","x":0.5,"in":1}',
    `{"t":"move","x":0.5,"y":0.5,"in":1,"pad":"${'a'.repeat(1100)}"}`
  ]
  for (const line of invalidLines) {
    assert.equal(parseCursorFxLine(line), null, `应拒绝非法行: ${line.slice(0, 60)}`)
  }

  // 半包拼接、CRLF 兼容、超长行丢弃后恢复
  const lines: string[] = []
  const feed = createNdjsonLineSplitter((line) => lines.push(line), 64)
  feed('{"t":"go')
  feed('ne"}\r\n')
  feed(`${'x'.repeat(120)}\n{"t":"move","x":0.5,"y":0.5,"in":1}\n`)
  assert.deepEqual(lines, ['{"t":"gone"}', '{"t":"move","x":0.5,"y":0.5,"in":1}'])
  assert.equal(resolveCursorMoveHz(undefined), 30)
  assert.equal(resolveCursorMoveHz(15), 30)
  assert.equal(resolveCursorMoveHz(60), 60)
  assert.equal(resolveCursorMoveHz(240), 120)
})

test('buildOffscreenCaptureScript 语法合法、关闭特效零回归且合成器在沙箱中按动作绘制', async () => {
  const baseCfg = {
    sourceId: 'screen:1:0',
    frameRate: 30,
    includeSystemAudio: true,
    includeMicrophone: true,
    baseUrl: 'http://127.0.0.1:1',
    token: 'tok'
  }
  const plainScript = buildOffscreenCaptureScript(baseCfg)
  assert.doesNotMatch(plainScript, /__ztoolsCreateCursorFx/)
  assert.doesNotMatch(plainScript, /cursor-events/)
  new vm.Script(plainScript)

  const fxScript = buildOffscreenCaptureScript({
    ...baseCfg,
    cursorFx: { highlight: true, clicks: true, scale: 1.5 }
  })
  assert.match(fxScript, /__ztoolsCreateCursorFx/)
  assert.match(fxScript, /\/cursor-events/)
  assert.match(fxScript, /\/cursor-fx-error/)
  new vm.Script(fxScript)

  // 合成器沙箱行为测试：模拟浏览器 MediaStreamTrackProcessor / OffscreenCanvas / VideoFrame
  const drawOps: string[] = []
  const emittedFrames: Array<{ composed: boolean; closed: boolean; timestamp: number }> = []
  let pushEventLine: ((line: string) => void) | undefined
  let feedVideoFrame: ((frame: { displayWidth: number; displayHeight: number; timestamp: number; close(): void }) => void) | undefined
  let nowMs = 1000

  const sandbox = {
    performance: { now: () => nowMs },
    AbortController,
    TextDecoder,
    TransformStream,
    fetch: async () => ({
      ok: true,
      body: {
        getReader() {
          const queue: Uint8Array[] = []
          let waiting: ((res: { done: boolean; value?: Uint8Array }) => void) | undefined
          pushEventLine = (line: string) => {
            const bytes = new TextEncoder().encode(`${line}\n`)
            if (waiting) {
              const fn = waiting
              waiting = undefined
              fn({ done: false, value: bytes })
            } else {
              queue.push(bytes)
            }
          }
          return {
            read() {
              if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() })
              return new Promise<{ done: boolean; value?: Uint8Array }>((resolve) => {
                waiting = resolve
              })
            }
          }
        }
      }
    }),
    MediaStreamTrackProcessor: class {
      readable = new ReadableStream({
        start(controller) {
          feedVideoFrame = (frame) => controller.enqueue(frame)
        }
      })
    },
    MediaStreamTrackGenerator: class {
      writable = new WritableStream({
        write(frame) {
          emittedFrames.push(frame as { composed: boolean; closed: boolean; timestamp: number })
        }
      })
    },
    OffscreenCanvas: class {
      width: number
      height: number
      constructor(w: number, h: number) {
        this.width = w
        this.height = h
      }
      getContext() {
        return {
          fillStyle: '',
          strokeStyle: '',
          lineWidth: 1,
          drawImage: () => drawOps.push('drawImage'),
          createRadialGradient: () => ({ addColorStop: () => undefined }),
          beginPath: () => undefined,
          arc: (_x: number, _y: number, r: number) => drawOps.push(`arc:${Math.round(r)}`),
          fill: () => drawOps.push('fill'),
          stroke: () => drawOps.push('stroke'),
          save: () => undefined,
          restore: () => undefined,
          setLineDash: (d: number[]) => drawOps.push(`dash:${d.length}`)
        }
      }
    },
    VideoFrame: class {
      composed = true
      closed = false
      timestamp: number
      constructor(_canvas: unknown, init: { timestamp: number }) {
        this.timestamp = init.timestamp
      }
    }
  }

  const factory = vm.runInNewContext(
    `${buildCursorFxCompositorSource()} __ztoolsCreateCursorFx`,
    sandbox
  ) as (
    cfg: { baseUrl: string },
    rawTrack: object,
    fxConfig: { highlight: boolean; clicks: boolean; scale: number },
    headers: Record<string, string>
  ) => { track: unknown; error: string | null; stop: () => void }

  const rawTrack = { id: 'raw-video' }
  const res = factory(
    { baseUrl: 'http://127.0.0.1:9' },
    rawTrack,
    { highlight: true, clicks: true, scale: 1 },
    { 'x-capture-token': 'tok' }
  )
  assert.equal(res.error, null)
  assert.notEqual(res.track, rawTrack)

  // 1. 尚无鼠标事件：原帧直通（不调用 drawImage）
  const f1 = { displayWidth: 100, displayHeight: 100, timestamp: 1, composed: false, closed: false, close() { this.closed = true } }
  feedVideoFrame!(f1)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(emittedFrames.length, 1)
  assert.equal(emittedFrames[0]?.composed, false)
  assert.equal(drawOps.length, 0)

  // 2. move + 右键点击：触发合成、光圈与虚线环
  pushEventLine!('{"t":"down","b":"r","n":1,"x":0.5,"y":0.5,"in":1}')
  await new Promise((r) => setTimeout(r, 20))
  nowMs += 50
  const f2 = { displayWidth: 100, displayHeight: 100, timestamp: 2, composed: false, closed: false, close() { this.closed = true } }
  feedVideoFrame!(f2)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(emittedFrames.length, 2)
  assert.equal(emittedFrames[1]?.composed, true)
  assert.equal(f2.closed, true)
  assert.ok(drawOps.includes('drawImage'))
  assert.ok(drawOps.some((op) => op.startsWith('dash:')))

  // 3. gone 后恢复直通
  drawOps.length = 0
  pushEventLine!('{"t":"gone"}')
  await new Promise((r) => setTimeout(r, 20))
  const f3 = { displayWidth: 100, displayHeight: 100, timestamp: 3, composed: false, closed: false, close() { this.closed = true } }
  feedVideoFrame!(f3)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(emittedFrames[2]?.composed, false)
  assert.equal(drawOps.length, 0)
  res.stop()

  // 4. 不支持 MediaStreamTrackProcessor 时返回 CURSOR_FX_COMPOSITOR_UNSUPPORTED
  const unsupportedFactory = vm.runInNewContext(
    `${buildCursorFxCompositorSource()} __ztoolsCreateCursorFx`,
    { performance: { now: () => 0 } }
  ) as typeof factory
  const fallback = unsupportedFactory(
    { baseUrl: 'http://127.0.0.1:9' },
    rawTrack,
    { highlight: true, clicks: true, scale: 1 },
    {}
  )
  assert.equal(fallback.error, 'CURSOR_FX_COMPOSITOR_UNSUPPORTED')
  assert.equal(fallback.track, rawTrack)
})

test('startWin32CursorEventTracker 真实子进程管道生命周期、故障注入与防泄漏', async () => {
  const screenTarget = { kind: 'screen' as const, rect: { x: 0, y: 0, width: 1920, height: 1080 } }

  // 1. 助手缺失 -> CURSOR_FX_HELPER_MISSING
  await assert.rejects(
    () =>
      startWin32CursorEventTracker(screenTarget, { moveHz: 60 }, { resolveHelperPath: () => undefined }),
    (err: unknown) => err instanceof CursorEffectsError && err.code === 'CURSOR_FX_HELPER_MISSING'
  )

  // 2. 启动前输出 EmitError 并以非 0 退出 -> CURSOR_FX_TRACKER_FAILED
  await assert.rejects(
    () =>
      startWin32CursorEventTracker(
        screenTarget,
        { moveHz: 60 },
        {
          resolveHelperPath: () => process.execPath,
          spawnProcess: () =>
            spawn(
              process.execPath,
              [
                '-e',
                'process.stdout.write(JSON.stringify({success:false,errorCode:"MOUSE_TRACK_HOOK_FAILED",error:"hook denied"})+"\\n"); process.exit(1);'
              ],
              { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
            )
        }
      ),
    (err: unknown) =>
      err instanceof CursorEffectsError &&
      err.code === 'CURSOR_FX_TRACKER_FAILED' &&
      err.message.includes('MOUSE_TRACK_HOOK_FAILED')
  )

  // 3. ready 超时 -> 抛出 CURSOR_FX_TRACKER_FAILED 且触发进程树清理
  const killedPids: number[] = []
  await assert.rejects(
    () =>
      startWin32CursorEventTracker(
        screenTarget,
        { moveHz: 60, readyTimeoutMs: 120 },
        {
          resolveHelperPath: () => process.execPath,
          spawnProcess: () =>
            spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
              stdio: ['pipe', 'pipe', 'ignore'],
              windowsHide: true
            }),
          killProcessTree: (pid) => {
            killedPids.push(pid)
            try {
              process.kill(pid, 'SIGKILL')
            } catch {
              // 已退出
            }
          }
        }
      ),
    (err: unknown) => err instanceof CursorEffectsError && err.code === 'CURSOR_FX_TRACKER_FAILED'
  )
  assert.equal(killedPids.length, 1)

  // 4. 正常流式收发 + 非法行过滤 + stdin EOF 优雅退出（不触发意外退出）
  const received: CursorFxEvent[] = []
  let unexpectedExits = 0
  const tracker = await startWin32CursorEventTracker(
    screenTarget,
    { moveHz: 60 },
    {
      resolveHelperPath: () => process.execPath,
      spawnProcess: () =>
        spawn(
          process.execPath,
          [
            '-e',
            [
              'let first = "";',
              'process.stdin.on("data", (c) => {',
              '  first += c.toString("utf8");',
              '  if (first.includes("\\n")) {',
              '    process.stdout.write(\'{"t":"ready","dblMs":500}\\n\');',
              '    setTimeout(() => {',
              '      process.stdout.write(\'{"t":"move","x":0.4,"y":0.6,"in":1}\\n\');',
              '      process.stdout.write(\'{"t":"move","x":9.9,"y":0.6,"in":1}\\n\');',
              '      process.stdout.write(\'{"t":"down","b":"l","n":2,"x":0.4,"y":0.6,"in":1}\\n\');',
              '    }, 20);',
              '  }',
              '});',
              'process.stdin.on("end", () => process.exit(0));'
            ].join('')
          ],
          { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
        )
    }
  )
  tracker.subscribe((evt) => received.push(evt))
  tracker.onUnexpectedExit(() => {
    unexpectedExits += 1
  })
  await new Promise((r) => setTimeout(r, 120))
  await tracker.stop()
  await tracker.stop() // 幂等验证
  assert.deepEqual(received, [
    { t: 'move', x: 0.4, y: 0.6, in: 1 },
    { t: 'down', b: 'l', n: 2, x: 0.4, y: 0.6, in: 1 }
  ])
  assert.equal(unexpectedExits, 0)

  // 5. 运行中意外退出触发 onUnexpectedExit
  let crashNotified = false
  const crashingTracker = await startWin32CursorEventTracker(
    screenTarget,
    { moveHz: 60 },
    {
      resolveHelperPath: () => process.execPath,
      spawnProcess: () =>
        spawn(
          process.execPath,
          [
            '-e',
            'process.stdin.once("data", () => { process.stdout.write(\'{"t":"ready","dblMs":500}\\n\'); setTimeout(() => process.exit(2), 40); });'
          ],
          { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }
        )
    }
  )
  crashingTracker.onUnexpectedExit(() => {
    crashNotified = true
  })
  await new Promise((r) => setTimeout(r, 140))
  assert.equal(crashNotified, true)
  await crashingTracker.stop()
})

test('ToolRuntimeRegistry + media.capture 能力扩展声明与运行时光标特效降级闭环', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-cursor-fx-'))
  const dataRoot = path.join(tmpDir, 'data')
  const outDir = path.join(tmpDir, 'out')
  await fs.mkdir(dataRoot, { recursive: true })
  await fs.mkdir(outDir, { recursive: true })
  try {
    let supportsFx = true
    let nextStatus: { active: boolean; error?: MediaCaptureCursorEffectsErrorCode } | undefined
    let lastDegradeCb: ((code: MediaCaptureCursorEffectsErrorCode) => void) | undefined
    const receivedParams: MediaCaptureAdapterStartParams[] = []

    const fakeAdapter: MediaCaptureAdapter = {
      supportsCursorEffects: () => supportsFx,
      listSources: async () => [{ id: 'screen:1:0', name: 'Primary', kind: 'screen' }],
      startRecording: async (params): Promise<MediaCaptureActiveHandle> => {
        receivedParams.push(params)
        lastDegradeCb = params.onCursorEffectsDegraded
        await fs.writeFile(params.tempFilePath, Buffer.from('WEBM'))
        return {
          tempFilePath: params.tempFilePath,
          getBytesWritten: () => 4,
          getCursorEffectsStatus: () => (params.cursorEffects ? nextStatus : undefined),
          stop: async () => ({ bytesWritten: 4, durationMs: 250 }),
          cancel: async () => undefined
        }
      }
    }

    const progressEvents: ToolProgressEvent[] = []
    const registry = new ToolRuntimeRegistry({
      dataRoot,
      platform: 'win32',
      onProgress: (ev) => progressEvents.push(ev),
      mediaDriver: makeNoopMediaDriver(),
      mediaCaptureAdapter: fakeAdapter
    })

    // 1. 能力扩展随 supportsCursorEffects 动态声明
    const capsWithFx = await registry.getCapabilitiesSnapshot()
    const cap1 = capsWithFx.capabilities.find((c) => c.primitiveId === 'media.capture')
    assert.ok(cap1?.optionalExtensions.includes(MEDIA_CAPTURE_CURSOR_EFFECTS_EXTENSION))

    supportsFx = false
    const capsWithoutFx = await registry.getCapabilitiesSnapshot()
    const cap2 = capsWithoutFx.capabilities.find((c) => c.primitiveId === 'media.capture')
    assert.ok(!cap2?.optionalExtensions.includes(MEDIA_CAPTURE_CURSOR_EFFECTS_EXTENSION))
    supportsFx = true

    const handlers = registry.getIpcHandlers()
    const call = async <T>(method: keyof typeof handlers, params: Record<string, unknown>): Promise<T> => {
      const handler = handlers[method]
      assert.ok(handler, `缺少 handler: ${String(method)}`)
      return (await handler(params, HOST_CALLER, new AbortController().signal)) as T
    }

    // 2. 启动时特效生效 -> 录制中追踪器意外退出触发降级补发进度并更新状态
    nextStatus = { active: true }
    const out1 = path.join(outDir, 'rec1.webm')
    const start1 = await call<MediaCaptureStartResponse>('tool_media_capture_start', {
      mode: 'fullscreen',
      sourceId: 'screen:1:0',
      container: 'webm',
      output: { path: out1 },
      cursorEffects: { highlight: true, clicks: true }
    })
    assert.deepEqual(receivedParams[0]?.cursorEffects, { highlight: true, clicks: true })
    const startEvt1 = progressEvents.find((e) => e.taskId === start1.taskId && e.captureState === 'recording')
    assert.equal(startEvt1?.cursorEffectsActive, true)
    assert.equal(startEvt1?.cursorEffectsError, undefined)

    // 注入运行中追踪器崩溃
    lastDegradeCb?.('CURSOR_FX_TRACKER_EXITED')
    const degradeEvt = progressEvents.find(
      (e) => e.taskId === start1.taskId && e.cursorEffectsActive === false
    )
    assert.equal(degradeEvt?.cursorEffectsError, 'CURSOR_FX_TRACKER_EXITED')
    const status1 = await call<MediaCaptureStatusResponse>('tool_media_capture_status', {
      taskId: start1.taskId
    })
    assert.equal(status1.sessions[0]?.cursorEffectsActive, false)
    assert.equal(status1.sessions[0]?.cursorEffectsError, 'CURSOR_FX_TRACKER_EXITED')

    // 录制本身仍可正常完成保存
    await call('tool_media_capture_stop', { taskId: start1.taskId })
    const stat1 = await fs.stat(out1)
    assert.ok(stat1.size > 0)

    // 3. 启动时即降级（侧车缺失）：录制照常成功并直接携带错误码
    nextStatus = { active: false, error: 'CURSOR_FX_HELPER_MISSING' }
    const out2 = path.join(outDir, 'rec2.webm')
    const start2 = await call<MediaCaptureStartResponse>('tool_media_capture_start', {
      mode: 'fullscreen',
      sourceId: 'screen:1:0',
      container: 'webm',
      output: { path: out2 },
      cursorEffects: { highlight: false, clicks: true }
    })
    const startEvt2 = progressEvents.find((e) => e.taskId === start2.taskId && e.captureState === 'recording')
    assert.equal(startEvt2?.cursorEffectsActive, false)
    assert.equal(startEvt2?.cursorEffectsError, 'CURSOR_FX_HELPER_MISSING')
    await call('tool_media_capture_stop', { taskId: start2.taskId })

    await registry.stop()
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
