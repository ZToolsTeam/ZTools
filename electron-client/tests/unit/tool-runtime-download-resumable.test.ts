import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { CommonLibsManager } from '../../src/main/tool-runtime/core/commonlibs-manager.js'
import { ConcurrencyLimiter } from '../../src/main/tool-runtime/core/concurrency-limiter.js'
import { GuardedProcessRunner } from '../../src/main/tool-runtime/core/guarded-process.js'
import { PathSlotGuard } from '../../src/main/tool-runtime/core/path-slot-guard.js'
import { ToolTaskManager } from '../../src/main/tool-runtime/core/task-manager.js'
import { createDownloadDomain } from '../../src/main/tool-runtime/domains/download/index.js'
import { DarwinDownloadDriver } from '../../src/main/tool-runtime/domains/download/drivers/darwin-download.js'
import { NativeHttpTransferEngine } from '../../src/main/tool-runtime/domains/download/drivers/native-http-transfer.js'
import { Win32DownloadDriver } from '../../src/main/tool-runtime/domains/download/drivers/win32-download.js'

/**
 * download.transfer 跨重启续传、If-Range 远端变更校验与元数据损坏回退真实 HTTP 集成测试
 */

interface ControllableRangeServerOptions {
  payload: Buffer
  etag: string
  lastModified?: string
  /** 每次分片响应写出单个 chunk 后的延迟毫秒数，便于在下载中途稳定触发 pause/stop */
  chunkSize?: number
  chunkDelayMs?: number
  onRequest?: (req: http.IncomingMessage) => void
}

async function startControllableRangeServer(opts: ControllableRangeServerOptions): Promise<{
  readonly url: string
  readonly state: ControllableRangeServerOptions
  close(): Promise<void>
}> {
  const state = opts
  const server = http.createServer((req, res) => {
    state.onRequest?.(req)
    const payload = state.payload
    const commonHeaders: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      ETag: state.etag,
      ...(state.lastModified ? { 'Last-Modified': state.lastModified } : {})
    }

    if (req.method === 'HEAD') {
      res.writeHead(200, {
        ...commonHeaders,
        'Content-Length': String(payload.length)
      })
      res.end()
      return
    }

    const rangeHeader = req.headers.range
    const ifRangeHeader = req.headers['if-range']
    // RFC 7233 语义：当客户端携带 If-Range 且与当前 ETag/Last-Modified 不匹配时，服务端忽略 Range 返回 HTTP 200 全量体
    const ifRangeMatches =
      ifRangeHeader === undefined ||
      ifRangeHeader === state.etag ||
      (state.lastModified !== undefined && ifRangeHeader === state.lastModified)

    let statusCode = 200
    let slice = payload
    const headers: Record<string, string> = { ...commonHeaders }

    if (rangeHeader && ifRangeMatches) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader)
      if (m) {
        const start = Number(m[1])
        const end = m[2] ? Math.min(Number(m[2]), payload.length - 1) : payload.length - 1
        if (start <= end && start < payload.length) {
          statusCode = 206
          slice = payload.subarray(start, end + 1)
          headers['Content-Range'] = `bytes ${start}-${end}/${payload.length}`
        }
      }
    }

    headers['Content-Length'] = String(slice.length)
    res.writeHead(statusCode, headers)

    const chunkSize = state.chunkSize ?? slice.length
    const chunkDelayMs = state.chunkDelayMs ?? 0
    if (chunkDelayMs <= 0 || chunkSize >= slice.length) {
      res.end(slice)
      return
    }

    let offset = 0
    let aborted = false
    req.on('close', () => {
      aborted = true
    })
    const writeNext = (): void => {
      if (aborted || res.destroyed) return
      if (offset >= slice.length) {
        res.end()
        return
      }
      const nextEnd = Math.min(slice.length, offset + chunkSize)
      res.write(slice.subarray(offset, nextEnd))
      offset = nextEnd
      setTimeout(writeNext, chunkDelayMs)
    }
    writeNext()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  return {
    url: `http://127.0.0.1:${addr.port}/package.bin`,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
  }
}

async function waitForTransferState(
  engine: NativeHttpTransferEngine,
  taskId: string,
  targetStates: readonly string[],
  timeoutMs = 8_000
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rec = engine.status(taskId)[0]
    if (rec && targetStates.includes(rec.state)) {
      return rec
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for task "${taskId}" to reach ${targetStates.join('/')}`)
}

test('NativeHttpTransferEngine：正常多连接分片下载 + SHA-256 校验 + ETag/Last-Modified 记录与元数据清理', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-dl-ok-'))
  const stateDir = path.join(tempRoot, 'state')
  const outDir = path.join(tempRoot, 'out')
  const payload = crypto.randomBytes(512 * 1024)
  const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex')
  const etag = '"v1-sha-abc"'
  const lastModified = 'Wed, 21 Oct 2025 07:28:00 GMT'
  const srv = await startControllableRangeServer({ payload, etag, lastModified })

  try {
    const engine = new NativeHttpTransferEngine({ stateDir })
    await engine.add({
      taskId: 'dl-normal-1',
      url: srv.url,
      outputDir: outDir,
      fileName: 'bundle.bin',
      maxConnections: 4,
      overwrite: true,
      expectedSha256
    })

    const completed = await waitForTransferState(engine, 'dl-normal-1', ['completed', 'failed'])
    assert.equal(completed.state, 'completed')
    assert.equal(completed.etag, etag)
    assert.equal(completed.lastModified, lastModified)
    assert.equal(completed.downloadedBytes, payload.length)

    const saved = await fs.readFile(path.join(outDir, 'bundle.bin'))
    assert.equal(crypto.createHash('sha256').update(saved).digest('hex'), expectedSha256)

    // 完成后 .ztools-part 与 .ztools-part.json 必须已清理
    const outFiles = await fs.readdir(outDir)
    assert.deepEqual(outFiles, ['bundle.bin'])
    await engine.stop()
  } finally {
    await srv.close()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('NativeHttpTransferEngine：中途暂停并重建引擎跨重启续传，校验 If-Range 携带与最终字节 100% 一致', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-dl-restart-'))
  const stateDir = path.join(tempRoot, 'state')
  const outDir = path.join(tempRoot, 'out')
  const payload = crypto.randomBytes(512 * 1024)
  const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex')
  const etag = '"v1-resumable-etag"'
  const seenResumeIfRanges: string[] = []
  const seenResumeRanges: string[] = []
  let isSecondPhase = false

  const srv = await startControllableRangeServer({
    payload,
    etag,
    chunkSize: 16 * 1024,
    chunkDelayMs: 18,
    onRequest: (req) => {
      if (isSecondPhase && req.method === 'GET') {
        if (typeof req.headers['if-range'] === 'string') {
          seenResumeIfRanges.push(req.headers['if-range'])
        }
        if (typeof req.headers.range === 'string') {
          seenResumeRanges.push(req.headers.range)
        }
      }
    }
  })

  try {
    // 第一阶段：启动 4 连接下载并在中途暂停 + 停止引擎模拟进程退出
    const engine1 = new NativeHttpTransferEngine({ stateDir })
    await engine1.add({
      taskId: 'dl-restart-1',
      url: srv.url,
      outputDir: outDir,
      fileName: 'archive.bin',
      maxConnections: 4,
      overwrite: true,
      expectedSha256
    })

    // 等待至少写入一定字节但未全部完成
    const waitDeadline = Date.now() + 5_000
    while (Date.now() < waitDeadline) {
      const rec = engine1.status('dl-restart-1')[0]!
      if (rec.downloadedBytes >= 64 * 1024 && rec.downloadedBytes < payload.length) {
        break
      }
      await new Promise((r) => setTimeout(r, 15))
    }

    const pausedRec = await engine1.pause('dl-restart-1')
    assert.equal(pausedRec.state, 'paused')
    assert.ok(pausedRec.downloadedBytes > 0 && pausedRec.downloadedBytes < payload.length, '应在下载中途暂停')
    await engine1.stop()

    // 验证原子元数据与索引文件已落盘
    const partPath = path.join(outDir, 'archive.bin.dl-restart-1.ztools-part')
    const metaPath = `${partPath}.json`
    const metaRaw = JSON.parse(await fs.readFile(metaPath, 'utf8')) as {
      schemaVersion: number
      etag?: string
      downloadedBytes: number
      segments: Array<{ downloaded: number }>
    }
    assert.equal(metaRaw.schemaVersion, 1)
    assert.equal(metaRaw.etag, etag)
    assert.equal(metaRaw.downloadedBytes, pausedRec.downloadedBytes)
    assert.ok(metaRaw.segments.length > 1)

    // 第二阶段：加快传输并新建独立引擎实例模拟宿主重启
    isSecondPhase = true
    srv.state.chunkDelayMs = 0
    const engine2 = new NativeHttpTransferEngine({ stateDir })
    const loaded = await engine2.loadPersistedTransfers()
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0]!.taskId, 'dl-restart-1')
    assert.equal(loaded[0]!.state, 'paused')
    assert.equal(loaded[0]!.resumedFromDisk, true)
    assert.equal(loaded[0]!.downloadedBytes, pausedRec.downloadedBytes)
    assert.equal(loaded[0]!.etag, etag)

    await engine2.resume('dl-restart-1')
    const finished = await waitForTransferState(engine2, 'dl-restart-1', ['completed', 'failed'])
    assert.equal(finished.state, 'completed')
    assert.equal(finished.restartedFromScratch, undefined)

    // 验证续传请求携带了 If-Range 且确实从非零偏移或分片断点续传
    assert.ok(seenResumeIfRanges.length > 0, '续传必须携带 If-Range 头')
    assert.ok(seenResumeIfRanges.every((v) => v === etag))
    assert.ok(seenResumeRanges.some((r) => !r.startsWith('bytes=0-')), '应从断点偏移继续拉取')

    const saved = await fs.readFile(path.join(outDir, 'archive.bin'))
    assert.equal(saved.length, payload.length)
    assert.equal(crypto.createHash('sha256').update(saved).digest('hex'), expectedSha256)

    // 完成后元数据应被清理
    const metaExists = await fs.stat(metaPath).then(() => true).catch(() => false)
    assert.equal(metaExists, false)
    await engine2.stop()
  } finally {
    await srv.close()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('NativeHttpTransferEngine：续传期间远端文件替换（ETag 变更返回 HTTP 200），自动丢弃旧分片从头重下且无拼接损坏', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-dl-ifrange-'))
  const stateDir = path.join(tempRoot, 'state')
  const outDir = path.join(tempRoot, 'out')
  const payloadV1 = Buffer.alloc(384 * 1024, 0x41) // 全 'A'
  const payloadV2 = crypto.randomBytes(420 * 1024) // 全新随机 V2（长度也不同）
  const shaV2 = crypto.createHash('sha256').update(payloadV2).digest('hex')

  const srv = await startControllableRangeServer({
    payload: payloadV1,
    etag: '"etag-version-1"',
    chunkSize: 16 * 1024,
    chunkDelayMs: 18
  })

  try {
    const engine1 = new NativeHttpTransferEngine({ stateDir })
    await engine1.add({
      taskId: 'dl-etag-change-1',
      url: srv.url,
      outputDir: outDir,
      fileName: 'firmware.bin',
      maxConnections: 4,
      overwrite: true
    })

    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const rec = engine1.status('dl-etag-change-1')[0]!
      if (rec.downloadedBytes >= 64 * 1024 && rec.downloadedBytes < payloadV1.length) {
        break
      }
      await new Promise((r) => setTimeout(r, 15))
    }

    await engine1.pause('dl-etag-change-1')
    await engine1.stop()

    // 模拟远端文件在暂停/重启期间被新版本替换
    srv.state.payload = payloadV2
    srv.state.etag = '"etag-version-2"'
    srv.state.chunkDelayMs = 0

    const engine2 = new NativeHttpTransferEngine({ stateDir })
    const restored = await engine2.loadPersistedTransfers()
    assert.equal(restored[0]!.etag, '"etag-version-1"')

    await engine2.resume('dl-etag-change-1')
    const completed = await waitForTransferState(engine2, 'dl-etag-change-1', ['completed', 'failed'])
    assert.equal(completed.state, 'completed')
    assert.equal(completed.restartedFromScratch, true, '远端变更返回 200 时必须标记 restartedFromScratch=true')
    assert.equal(completed.etag, '"etag-version-2"')
    assert.equal(completed.downloadedBytes, payloadV2.length)

    // 校验最终文件 100% 为 V2，绝无 V1 字节拼接污染
    const finalBuf = await fs.readFile(path.join(outDir, 'firmware.bin'))
    assert.equal(finalBuf.length, payloadV2.length)
    assert.equal(crypto.createHash('sha256').update(finalBuf).digest('hex'), shaV2)
    await engine2.stop()
  } finally {
    await srv.close()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('NativeHttpTransferEngine：元数据损坏、schemaVersion 不符或 .ztools-part 丢失时安全拒绝续传并清理回退', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-dl-corrupt-'))
  const stateDir = path.join(tempRoot, 'state')
  const outDir = path.join(tempRoot, 'out')
  await fs.mkdir(stateDir, { recursive: true })
  await fs.mkdir(outDir, { recursive: true })

  const payload = crypto.randomBytes(128 * 1024)
  const expectedSha256 = crypto.createHash('sha256').update(payload).digest('hex')
  const srv = await startControllableRangeServer({ payload, etag: '"etag-fresh"' })

  try {
    // 构造 3 种损坏条目：JSON 语法损坏、schemaVersion 不符、.ztools-part 丢失
    const corruptPart = path.join(outDir, 'a.bin.task-json.ztools-part')
    const corruptMeta = `${corruptPart}.json`
    await fs.writeFile(corruptPart, Buffer.alloc(1024, 1))
    await fs.writeFile(corruptMeta, '{not-valid-json', 'utf8')

    const badVerPart = path.join(outDir, 'b.bin.task-ver.ztools-part')
    const badVerMeta = `${badVerPart}.json`
    await fs.writeFile(badVerPart, Buffer.alloc(1024, 2))
    await fs.writeFile(
      badVerMeta,
      JSON.stringify({
        schemaVersion: 99,
        taskId: 'task-ver',
        url: srv.url,
        outputDir: outDir,
        fileName: 'b.bin',
        finalPath: path.join(outDir, 'b.bin'),
        partPath: badVerPart,
        maxConnections: 2,
        overwrite: true,
        supportsRanges: false,
        segments: [],
        downloadedBytes: 1024,
        createdAt: 1,
        updatedAt: 2
      }),
      'utf8'
    )

    const missingPart = path.join(outDir, 'c.bin.task-missing.ztools-part')
    const missingMeta = `${missingPart}.json`
    await fs.writeFile(
      missingMeta,
      JSON.stringify({
        schemaVersion: 1,
        taskId: 'task-missing',
        url: srv.url,
        outputDir: outDir,
        fileName: 'c.bin',
        finalPath: path.join(outDir, 'c.bin'),
        partPath: missingPart,
        maxConnections: 2,
        overwrite: true,
        supportsRanges: false,
        segments: [],
        downloadedBytes: 1024,
        createdAt: 1,
        updatedAt: 2
      }),
      'utf8'
    )

    await fs.writeFile(
      path.join(stateDir, 'transfer-index.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          { taskId: 'task-json', metaPath: corruptMeta, partPath: corruptPart, updatedAt: 1 },
          { taskId: 'task-ver', metaPath: badVerMeta, partPath: badVerPart, updatedAt: 2 },
          { taskId: 'task-missing', metaPath: missingMeta, partPath: missingPart, updatedAt: 3 }
        ]
      }),
      'utf8'
    )

    const engine = new NativeHttpTransferEngine({ stateDir })
    const restored = await engine.loadPersistedTransfers()
    assert.equal(restored.length, 0, '损坏或缺失 .ztools-part 的记录必须全部拒绝恢复')

    // 验证损坏残留文件已被安全清理
    for (const p of [corruptMeta, corruptPart, badVerMeta, badVerPart, missingMeta]) {
      const exists = await fs.stat(p).then(() => true).catch(() => false)
      assert.equal(exists, false, `损坏残留应已清理: ${path.basename(p)}`)
    }

    // 清理后允许以同一 taskId 重新从头下载成功
    await engine.add({
      taskId: 'task-json',
      url: srv.url,
      outputDir: outDir,
      fileName: 'a.bin',
      maxConnections: 2,
      overwrite: true,
      expectedSha256
    })
    const completed = await waitForTransferState(engine, 'task-json', ['completed', 'failed'])
    assert.equal(completed.state, 'completed')
    const saved = await fs.readFile(path.join(outDir, 'a.bin'))
    assert.equal(crypto.createHash('sha256').update(saved).digest('hex'), expectedSha256)
    await engine.stop()
  } finally {
    await srv.close()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('Download Drivers 与 createDownloadDomain：正确声明 download.transfer 的 resumable-persist 特性', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-dl-ext-'))
  try {
    const fakeCommonLibs = {
      rootDir: path.join(tempRoot, 'CommonLibs'),
      isToolReadyOffline: async () => false,
      ensureTool: async () => '',
      resolveExecutable: async () => ({ executablePath: '', toolId: '', version: '' }),
      acquireActiveProcess: () => () => undefined,
      recordLease: () => undefined
    } as unknown as CommonLibsManager
    const runner = new GuardedProcessRunner()

    const winDriver = new Win32DownloadDriver({ commonLibs: fakeCommonLibs, processRunner: runner })
    assert.deepEqual(winDriver.getOptionalExtensions('download.transfer'), ['resumable-persist'])
    assert.deepEqual(winDriver.getOptionalExtensions('download.stream'), ['browser-sniff'])

    const macDriver = new DarwinDownloadDriver({ commonLibs: fakeCommonLibs, processRunner: runner })
    assert.deepEqual(macDriver.getOptionalExtensions('download.transfer'), ['resumable-persist'])
    assert.deepEqual(macDriver.getOptionalExtensions('download.stream'), ['browser-sniff'])

    const coreBase = {
      commonLibs: fakeCommonLibs,
      processRunner: runner,
      pathGuard: new PathSlotGuard({ platform: 'linux', protectedRoots: [] }),
      limiter: new ConcurrencyLimiter(),
      tasks: new ToolTaskManager()
    }
    const linuxDomain = createDownloadDomain({ ...coreBase, platform: 'linux' })
    assert.deepEqual(linuxDomain.getOptionalExtensions?.('download.transfer'), ['resumable-persist'])
    assert.deepEqual(linuxDomain.getOptionalExtensions?.('download.stream'), [])
    await linuxDomain.stop?.()
    await winDriver.stop()
    await macDriver.stop()
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
