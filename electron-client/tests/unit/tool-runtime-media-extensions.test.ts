import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import type { CommonLibsManager } from '../../src/main/tool-runtime/core/commonlibs-manager.js'
import { ConcurrencyLimiter } from '../../src/main/tool-runtime/core/concurrency-limiter.js'
import type {
  GuardedProcessResult,
  GuardedProcessRunner,
  GuardedProcessRunOptions
} from '../../src/main/tool-runtime/core/guarded-process.js'
import { PathSlotGuard } from '../../src/main/tool-runtime/core/path-slot-guard.js'
import { ToolTaskManager } from '../../src/main/tool-runtime/core/task-manager.js'
import type { ResolvedMediaTranscodeJob } from '../../src/main/tool-runtime/domains/media/driver.js'
import { DarwinMediaDriver } from '../../src/main/tool-runtime/domains/media/drivers/darwin-media.js'
import {
  buildAtempoFilters,
  buildSafeMediaTranscodeArgv,
  Win32MediaDriver
} from '../../src/main/tool-runtime/domains/media/drivers/win32-media.js'
import { createMediaDomain } from '../../src/main/tool-runtime/domains/media/index.js'
import { validateMediaTranscodeRequest } from '../../src/main/tool-runtime/domains/media/policy.js'

/**
 * media.transcode 几何变换/变速/音频滤镜特性扩展（geometry / speed / audio-filters）与原子落盘保护测试
 */

function createStubCommonLibs(readyOffline = true): CommonLibsManager {
  return {
    rootDir: path.join(os.tmpdir(), 'ztools-stub-commonlibs'),
    isToolReadyOffline: async () => readyOffline,
    ensureTool: async () => path.join(os.tmpdir(), 'stub-tool'),
    resolveExecutable: async (_toolId: string, rel: string) => ({
      executablePath: `/stub/${rel}`,
      toolId: _toolId,
      version: '1.0.0'
    }),
    acquireActiveProcess: () => () => undefined,
    recordLease: () => undefined,
    invalidateToolCache: () => undefined
  } as unknown as CommonLibsManager
}

function makeProcessResult(
  overrides: Partial<GuardedProcessResult> = {}
): GuardedProcessResult {
  return {
    exitCode: 0,
    exitSignal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    cancelled: false,
    durationMs: 1,
    ...overrides
  }
}

function createFakeProcessRunner(
  handler: (options: GuardedProcessRunOptions) => Promise<GuardedProcessResult>
): GuardedProcessRunner {
  return {
    run: handler
  } as unknown as GuardedProcessRunner
}

test('media.transcode policy：0 值安全放行、范围边界拦截与互斥冲突全面校验', () => {
  const base = {
    input: { path: '/tmp/in.mp4' },
    output: { path: '/tmp/out.mp4' },
    container: 'mp4'
  }

  // 1. 允许 0 的关键数值字段（crop.x=0, crop.y=0, audioGainDb=0, fadeInSec=0, fadeOutSec=0）绝不能被 !val 吞掉
  const zeroValidated = validateMediaTranscodeRequest({
    ...base,
    crop: { x: 0, y: 0, width: 640, height: 360 },
    rotate: 90,
    flip: 'horizontal',
    speedFactor: 0.25,
    audioGainDb: 0,
    audioFade: { fadeInSec: 0, fadeOutSec: 0 }
  })
  assert.deepEqual(zeroValidated.crop, { x: 0, y: 0, width: 640, height: 360 })
  assert.equal(zeroValidated.rotate, 90)
  assert.equal(zeroValidated.flip, 'horizontal')
  assert.equal(zeroValidated.speedFactor, 0.25)
  assert.equal(zeroValidated.audioGainDb, 0)
  assert.deepEqual(zeroValidated.audioFade, { fadeInSec: 0, fadeOutSec: 0 })

  // 极值合法组合
  const maxValidated = validateMediaTranscodeRequest({
    ...base,
    rotate: 270,
    flip: 'both',
    speedFactor: 4.0,
    audioGainDb: -30,
    audioFade: { fadeInSec: 1.5, fadeOutSec: 2, totalDurationSec: 10 }
  })
  assert.equal(maxValidated.speedFactor, 4.0)
  assert.equal(maxValidated.audioGainDb, -30)

  const gainPos = validateMediaTranscodeRequest({ ...base, audioGainDb: 30 })
  assert.equal(gainPos.audioGainDb, 30)

  // 纯音频 + speedFactor + audioGainDb + audioFade 应合法放行
  const audioOnlyOk = validateMediaTranscodeRequest({
    ...base,
    container: 'mp3',
    speedFactor: 1.5,
    audioGainDb: 3,
    audioFade: { fadeInSec: 0.5 }
  })
  assert.equal(audioOnlyOk.speedFactor, 1.5)

  // stripAudio + 几何变换 + speedFactor 应合法放行
  const stripAudioOk = validateMediaTranscodeRequest({
    ...base,
    stripAudio: true,
    crop: { x: 10, y: 20, width: 320, height: 240 },
    rotate: 180,
    flip: 'vertical',
    speedFactor: 2
  })
  assert.equal(stripAudioOk.speedFactor, 2)

  // 2. 越界与非法值必拦
  const invalidPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
    { label: 'crop.x < 0', payload: { ...base, crop: { x: -1, y: 0, width: 100, height: 100 } } },
    { label: 'crop.y 非整数', payload: { ...base, crop: { x: 0, y: 1.5, width: 100, height: 100 } } },
    { label: 'crop.width = 0', payload: { ...base, crop: { x: 0, y: 0, width: 0, height: 100 } } },
    { label: 'crop 含未知字段', payload: { ...base, crop: { x: 0, y: 0, width: 10, height: 10, z: 1 } } },
    { label: 'rotate 非枚举角', payload: { ...base, rotate: 45 } },
    { label: 'flip 非枚举值', payload: { ...base, flip: 'diagonal' } },
    { label: 'speedFactor 过小', payload: { ...base, speedFactor: 0.24 } },
    { label: 'speedFactor 过大', payload: { ...base, speedFactor: 4.01 } },
    { label: 'audioGainDb 过小', payload: { ...base, audioGainDb: -30.5 } },
    { label: 'audioGainDb 过大', payload: { ...base, audioGainDb: 30.1 } },
    { label: 'audioFade 空对象', payload: { ...base, audioFade: {} } },
    { label: 'audioFade.fadeOutSec 缺 totalDurationSec', payload: { ...base, audioFade: { fadeOutSec: 2 } } },
    { label: 'audioFade 含未知字段', payload: { ...base, audioFade: { fadeInSec: 1, curve: 'exp' } } }
  ]
  for (const item of invalidPayloads) {
    assert.throws(
      () => validateMediaTranscodeRequest(item.payload),
      /policy|must|unsupported|requires/i,
      `应拦截非法参数: ${item.label}`
    )
  }

  // 3. 互斥组合必拦
  const conflictingPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
    { label: 'videoCodec=copy + crop', payload: { ...base, videoCodec: 'copy', crop: { x: 0, y: 0, width: 100, height: 100 } } },
    { label: 'videoCodec=copy + rotate', payload: { ...base, videoCodec: 'copy', rotate: 90 } },
    { label: 'videoCodec=copy + flip', payload: { ...base, videoCodec: 'copy', flip: 'horizontal' } },
    { label: 'videoCodec=copy + speedFactor', payload: { ...base, videoCodec: 'copy', speedFactor: 2 } },
    { label: 'audioCodec=copy + audioGainDb', payload: { ...base, audioCodec: 'copy', audioGainDb: 3 } },
    { label: 'audioCodec=copy + audioFade', payload: { ...base, audioCodec: 'copy', audioFade: { fadeInSec: 1 } } },
    { label: 'audioCodec=copy + speedFactor', payload: { ...base, audioCodec: 'copy', speedFactor: 1.5 } },
    { label: 'extractAudioOnly + crop', payload: { ...base, extractAudioOnly: true, crop: { x: 0, y: 0, width: 100, height: 100 } } },
    { label: 'extractAudioOnly + rotate', payload: { ...base, extractAudioOnly: true, rotate: 90 } },
    { label: '纯音频容器 + flip', payload: { ...base, container: 'wav', flip: 'vertical' } },
    { label: 'stripAudio + audioGainDb', payload: { ...base, stripAudio: true, audioGainDb: 0 } },
    { label: 'stripAudio + audioFade', payload: { ...base, stripAudio: true, audioFade: { fadeInSec: 0 } } }
  ]
  for (const item of conflictingPayloads) {
    assert.throws(
      () => validateMediaTranscodeRequest(item.payload),
      /cannot be combined/i,
      `应拦截互斥参数组合: ${item.label}`
    )
  }
})

test('buildAtempoFilters 与 buildSafeMediaTranscodeArgv：精准生成受控视频与音频滤镜链顺序', () => {
  // atempo 级联每段严格落在 [0.5, 2.0]
  assert.deepEqual(buildAtempoFilters(1), [])
  assert.deepEqual(buildAtempoFilters(4.0), ['atempo=2', 'atempo=2'])
  assert.deepEqual(buildAtempoFilters(0.25), ['atempo=0.5', 'atempo=0.5'])
  assert.deepEqual(buildAtempoFilters(3.0), ['atempo=2', 'atempo=1.5'])
  assert.deepEqual(buildAtempoFilters(0.3), ['atempo=0.5', 'atempo=0.6'])
  assert.deepEqual(buildAtempoFilters(1.25), ['atempo=1.25'])

  const baseJob: ResolvedMediaTranscodeJob = {
    taskId: 'job-filter-1',
    inputPath: '/tmp/in.mp4',
    outputPath: '/tmp/out.mp4',
    overwrite: true,
    container: 'mp4',
    extractAudioOnly: false,
    stripAudio: false,
    crop: { x: 0, y: 12, width: 640, height: 360 },
    rotate: 90,
    flip: 'horizontal',
    scale: { width: 320 },
    speedFactor: 4.0,
    audioGainDb: 0,
    audioFade: { fadeInSec: 1.5, fadeOutSec: 2, totalDurationSec: 10 }
  }

  const argv = buildSafeMediaTranscodeArgv(baseJob)
  const vfIdx = argv.indexOf('-vf')
  assert.ok(vfIdx >= 0, '无水印时应输出 -vf')
  assert.equal(argv[vfIdx + 1], 'crop=640:360:0:12,transpose=1,hflip,scale=320:-2,setpts=PTS/4')

  const afIdx = argv.indexOf('-af')
  assert.ok(afIdx >= 0, '启用音频滤镜时应输出 -af')
  assert.equal(
    argv[afIdx + 1],
    'volume=0dB,atempo=2,atempo=2,afade=t=in:st=0:d=1.5,afade=t=out:st=8:d=2'
  )

  // 验证 rotate=180 / 270 与 flip='both' 及带水印时的 filter_complex 串联顺序
  const watermarkJob: ResolvedMediaTranscodeJob = {
    ...baseJob,
    rotate: 180,
    flip: 'both',
    speedFactor: 0.25,
    watermark: {
      imagePath: '/tmp/wm.png',
      position: 'bottom-right',
      opacity: 0.5,
      marginPx: 8
    }
  }
  const wmArgv = buildSafeMediaTranscodeArgv(watermarkJob)
  const fcIdx = wmArgv.indexOf('-filter_complex')
  assert.ok(fcIdx >= 0, '带水印时应输出 -filter_complex')
  assert.equal(
    wmArgv[fcIdx + 1],
    '[0:v]crop=640:360:0:12,transpose=1,transpose=1,hflip,vflip,scale=320:-2,setpts=PTS/0.25[v_pre];[1:v]format=rgba,colorchannelmixer=aa=0.5[wm];[v_pre][wm]overlay=main_w-overlay_w-8:main_h-overlay_h-8[v_out]'
  )
  const wmAfIdx = wmArgv.indexOf('-af')
  assert.equal(
    wmArgv[wmAfIdx + 1],
    'volume=0dB,atempo=0.5,atempo=0.5,afade=t=in:st=0:d=1.5,afade=t=out:st=8:d=2'
  )

  // 验证 rotate=270 且 speedFactor=1 时不生成 setpts 与 atempo
  const rot270Argv = buildSafeMediaTranscodeArgv({
    taskId: 'job-rot270',
    inputPath: '/tmp/in.mp4',
    outputPath: '/tmp/out.mp4',
    overwrite: true,
    container: 'mp4',
    extractAudioOnly: false,
    stripAudio: false,
    rotate: 270,
    speedFactor: 1
  })
  assert.equal(rot270Argv[rot270Argv.indexOf('-vf') + 1], 'transpose=2')
  assert.equal(rot270Argv.includes('-af'), false)
})

test('Win32MediaDriver 原子落盘加固：转码失败/空输出/取消绝不破坏已有目标原文件，成功后原子替换', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-media-atomic-'))
  const inputPath = path.join(tempRoot, 'input.mp4')
  const outputPath = path.join(tempRoot, 'target.mp4')
  await fs.writeFile(inputPath, Buffer.from('source-video-data'))
  await fs.writeFile(outputPath, Buffer.from('ORIGINAL-PRECIOUS-DATA'))

  const commonLibs = createStubCommonLibs(true)

  try {
    // 1. 子进程写入部分临时文件后失败（exitCode=1）-> 原文件必须完好无损且无临时残留
    let capturedTempPath = ''
    const failDriver = new Win32MediaDriver({
      commonLibs,
      processRunner: createFakeProcessRunner(async (opts) => {
        capturedTempPath = opts.argv[opts.argv.length - 1] ?? ''
        assert.notEqual(capturedTempPath, outputPath, '严禁直接覆盖写入最终目标路径')
        assert.ok(capturedTempPath.includes('.ztools-tmp'), '必须先输出至受控临时文件')
        await fs.writeFile(capturedTempPath, Buffer.from('CORRUPTED-HALF-FILE'))
        return makeProcessResult({ exitCode: 1, stderr: 'encoder crash' })
      })
    })
    assert.deepEqual(failDriver.getOptionalExtensions('media.transcode'), ['geometry', 'speed', 'audio-filters'])
    assert.deepEqual(failDriver.getOptionalExtensions('media.probe'), [])

    await assert.rejects(
      () =>
        failDriver.transcode(
          {
            taskId: 'atomic-fail-1',
            inputPath,
            outputPath,
            overwrite: true,
            container: 'mp4',
            extractAudioOnly: false,
            stripAudio: false
          },
          { signal: new AbortController().signal }
        ),
      /failed/i
    )
    assert.equal(await fs.readFile(outputPath, 'utf8'), 'ORIGINAL-PRECIOUS-DATA', '失败时原文件必须完好')
    assert.equal(await fs.stat(capturedTempPath).then(() => true).catch(() => false), false, '临时文件必须清理')

    // 1.5 子进程取消（cancelled=true）-> 清理临时文件且原文件必须完好无损
    let cancelledTempPath = ''
    const cancelDriver = new Win32MediaDriver({
      commonLibs,
      processRunner: createFakeProcessRunner(async (opts) => {
        cancelledTempPath = opts.argv[opts.argv.length - 1] ?? ''
        await fs.writeFile(cancelledTempPath, Buffer.from('PARTIAL-CANCELLED'))
        return makeProcessResult({ exitCode: null, cancelled: true })
      })
    })
    await assert.rejects(
      () =>
        cancelDriver.transcode(
          {
            taskId: 'atomic-cancel-1',
            inputPath,
            outputPath,
            overwrite: true,
            container: 'mp4',
            extractAudioOnly: false,
            stripAudio: false
          },
          { signal: new AbortController().signal }
        ),
      /cancelled/i
    )
    assert.equal(await fs.readFile(outputPath, 'utf8'), 'ORIGINAL-PRECIOUS-DATA', '取消时原文件必须完好')
    assert.equal(await fs.stat(cancelledTempPath).then(() => true).catch(() => false), false, '取消后临时文件必须清理')

    // 2. 子进程返回 exitCode=0 但产出 0 字节空文件 -> 必须拒绝替换并保留原文件
    const emptyDriver = new Win32MediaDriver({
      commonLibs,
      processRunner: createFakeProcessRunner(async (opts) => {
        const tmpOut = opts.argv[opts.argv.length - 1] ?? ''
        await fs.writeFile(tmpOut, Buffer.alloc(0))
        return makeProcessResult()
      })
    })
    await assert.rejects(
      () =>
        emptyDriver.transcode(
          {
            taskId: 'atomic-empty-1',
            inputPath,
            outputPath,
            overwrite: true,
            container: 'mp4',
            extractAudioOnly: false,
            stripAudio: false
          },
          { signal: new AbortController().signal }
        ),
      /non-empty|output file/i
    )
    assert.equal(await fs.readFile(outputPath, 'utf8'), 'ORIGINAL-PRECIOUS-DATA', '空输出时原文件必须完好')

    // 3. overwrite=false 且目标已存在 -> 直接拒绝且不启动子进程
    let runnerInvoked = false
    const noOverwriteDriver = new Win32MediaDriver({
      commonLibs,
      processRunner: createFakeProcessRunner(async () => {
        runnerInvoked = true
        return makeProcessResult()
      })
    })
    await assert.rejects(
      () =>
        noOverwriteDriver.transcode(
          {
            taskId: 'atomic-no-overwrite',
            inputPath,
            outputPath,
            overwrite: false,
            container: 'mp4',
            extractAudioOnly: false,
            stripAudio: false
          },
          { signal: new AbortController().signal }
        ),
      /overwrite is false/i
    )
    assert.equal(runnerInvoked, false)
    assert.equal(await fs.readFile(outputPath, 'utf8'), 'ORIGINAL-PRECIOUS-DATA')

    // 4. 正常成功写入非空临时文件 -> 原子替换目标文件且目录无残留
    const okDriver = new Win32MediaDriver({
      commonLibs,
      processRunner: createFakeProcessRunner(async (opts) => {
        const tmpOut = opts.argv[opts.argv.length - 1] ?? ''
        await fs.writeFile(tmpOut, Buffer.from('NEW-VALID-ENCODED-MP4'))
        return makeProcessResult()
      })
    })
    const res = await okDriver.transcode(
      {
        taskId: 'atomic-ok-1',
        inputPath,
        outputPath,
        overwrite: true,
        container: 'mp4',
        extractAudioOnly: false,
        stripAudio: false
      },
      { signal: new AbortController().signal }
    )
    assert.equal(res.outputBytes, 'NEW-VALID-ENCODED-MP4'.length)
    assert.equal(await fs.readFile(outputPath, 'utf8'), 'NEW-VALID-ENCODED-MP4')
    const remainingFiles = (await fs.readdir(tempRoot)).filter((f) => f.includes('.ztools-tmp'))
    assert.deepEqual(remainingFiles, [])
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('DarwinMediaDriver：声明新增特性扩展、遇到音频滤镜/变速跳过 afconvert 走 ffmpeg 且执行原子落盘保护', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-darwin-media-'))
  const inputPath = path.join(tempRoot, 'voice.wav')
  const outputPath = path.join(tempRoot, 'voice-out.wav')
  await fs.writeFile(inputPath, Buffer.from('wav-source-bytes'))
  await fs.writeFile(outputPath, Buffer.from('KEEP-OLD-WAV'))

  const executedBinaries: string[] = []
  const macDriver = new DarwinMediaDriver({
    commonLibs: createStubCommonLibs(false),
    enableSystemNativeTools: true,
    processRunner: createFakeProcessRunner(async (opts) => {
      executedBinaries.push(opts.exePath)
      const tmpOut = opts.argv[opts.argv.length - 1] ?? ''
      assert.ok(tmpOut.includes('.ztools-tmp'), 'DarwinDriver 同样必须写入受控临时文件')
      await fs.writeFile(tmpOut, Buffer.from('PROCESSED-AUDIO-WAV'))
      return makeProcessResult()
    })
  })

  try {
    const exts = macDriver.getOptionalExtensions('media.transcode')
    assert.ok(exts.includes('geometry'))
    assert.ok(exts.includes('speed'))
    assert.ok(exts.includes('audio-filters'))

    // 即使是 wav 纯音频容器，只要带了 audioGainDb / speedFactor / audioFade，也必须跳过 /usr/bin/afconvert
    const res = await macDriver.transcode(
      {
        taskId: 'darwin-af-1',
        inputPath,
        outputPath,
        overwrite: true,
        container: 'wav',
        extractAudioOnly: true,
        stripAudio: false,
        audioGainDb: 6,
        speedFactor: 1.5
      },
      { signal: new AbortController().signal }
    )
    assert.equal(res.outputBytes, 'PROCESSED-AUDIO-WAV'.length)
    assert.equal(executedBinaries.length, 1)
    assert.notEqual(executedBinaries[0], '/usr/bin/afconvert', '存在音频滤镜/变速时必须跳过 afconvert')
    assert.equal(await fs.readFile(outputPath, 'utf8'), 'PROCESSED-AUDIO-WAV')
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('media IPC 透传：tool_media_transcode_run 将 6 个新增字段（含 0 值）完整传递至 Driver', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-media-ipc-'))
  const inputPath = path.join(tempRoot, 'clip.mp4')
  const outputPath = path.join(tempRoot, 'clip-out.mp4')
  await fs.writeFile(inputPath, Buffer.from('clip-bytes'))

  let capturedJob: ResolvedMediaTranscodeJob | undefined
  const domain = createMediaDomain(
    {
      platform: 'win32',
      commonLibs: createStubCommonLibs(true),
      processRunner: createFakeProcessRunner(async () => makeProcessResult()),
      pathGuard: new PathSlotGuard({ platform: process.platform, protectedRoots: [] }),
      limiter: new ConcurrencyLimiter(),
      tasks: new ToolTaskManager()
    },
    {
      driver: {
        platformName: 'windows',
        getCapabilityStatus: async () => 'ready',
        ensureCapability: async () => ({ status: 'ready', provisioned: false }),
        getStaticToolIds: () => [],
        getOptionalExtensions: () => ['geometry', 'speed', 'audio-filters'],
        probe: async () => [],
        transcode: async (job) => {
          capturedJob = job
          return { taskId: job.taskId, outputBytes: 123, durationMs: 5, container: job.container }
        }
      }
    }
  )

  const caller: CallerIdentity = { type: 'main', webContentsId: 1 }
  try {
    await domain.handlers.tool_media_transcode_run!(
      {
        input: { path: inputPath },
        output: { path: outputPath },
        container: 'mp4',
        overwrite: true,
        crop: { x: 0, y: 0, width: 320, height: 180 },
        rotate: 270,
        flip: 'vertical',
        speedFactor: 0.5,
        audioGainDb: 0,
        audioFade: { fadeInSec: 0, fadeOutSec: 1.5, totalDurationSec: 8 }
      },
      caller,
      new AbortController().signal
    )

    assert.ok(capturedJob)
    assert.deepEqual(capturedJob.crop, { x: 0, y: 0, width: 320, height: 180 })
    assert.equal(capturedJob.rotate, 270)
    assert.equal(capturedJob.flip, 'vertical')
    assert.equal(capturedJob.speedFactor, 0.5)
    assert.equal(capturedJob.audioGainDb, 0)
    assert.deepEqual(capturedJob.audioFade, { fadeInSec: 0, fadeOutSec: 1.5, totalDurationSec: 8 })
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
