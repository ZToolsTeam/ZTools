import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import vm from 'node:vm'
import zlib from 'node:zlib'
import { PNG } from 'pngjs'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { TOOL_RUNTIME_ERROR_CODES } from '../../src/contracts/tool-runtime/common.js'
import {
  WorkerCanvasFactory,
  WorkerCMapReaderFactory,
  WorkerFilterFactory,
  WorkerStandardFontDataFactory,
  buildPdfJsDocumentOptions
} from '../../src/main/tool-runtime/core/untrusted-worker-entry.js'
import {
  UntrustedWorkerHost,
  type UntrustedWorkerBridge
} from '../../src/main/tool-runtime/core/untrusted-worker-host.js'
import {
  MEDIA_CAPTURE_PARTITION,
  buildOffscreenCaptureBootstrapUrl,
  buildOffscreenCaptureScript,
  computePhysicalCaptureCrop,
  configureCaptureSessionPermissions,
  type MediaCaptureActiveHandle,
  type MediaCaptureAdapter,
  type MediaCaptureAdapterStartParams
} from '../../src/main/tool-runtime/domains/media/capture.js'
import type {
  MediaDomainDriver,
  ResolvedMediaTranscodeJob
} from '../../src/main/tool-runtime/domains/media/driver.js'
import { COMMONLIBS_CATALOG_DOMAIN_PREFIX } from '../../src/main/tool-runtime/core/commonlibs-trust.js'
import { ToolRuntimeRegistry } from '../../src/main/tool-runtime/registry.js'

/**
 * Wave 3 底座综合集成与破坏性单元测试：
 * 1. 横切约束 A：UntrustedWorkerHost 独立隔离进程懒启动、空闲回收、真实崩溃恢复与在途请求拒绝；
 * 2. archive 域：真实 ZIP 流式创建/列举/解压、0 值 compressionLevel、路径穿越 ../ 硬拦截、符号链接拦截、解压炸弹拦截、7z 未就绪明确报 needs_provisioning；
 * 3. image 域：真实 PNG/JPEG（含手工构造标准 EXIF APP1 + GPS）隔离 inspect + stripExif 真实剥离与缩放变换验证；
 * 4. document 域：真实多图（PNG+透明通道 + JPEG）images-to-pdf 生成合规 %PDF- 并经 pdfjs-dist inspect 校验页数与尺寸 + render + qpdf 未就绪明确报错；
 * 5. media.capture 原语：列举源、区域模式 DPI 缩放换算后调用 transcode 带 crop 原子落盘、转码失败不删目标原文件、取消与意外崩溃清理临时文件；
 * 6. packages/ztools-plugins-spec/src/validator.js 新增 9 个能力 ID 白名单校验。
 */

const HOST_CALLER: CallerIdentity = { type: 'main', webContentsId: 101 }

function makePluginCaller(pluginId: string, permissions: readonly string[]): CallerIdentity {
  return {
    type: 'main',
    webContentsId: 202,
    attributedPlugin: {
      pluginId,
      sessionId: `sess-${pluginId}`,
      permissions: new Set(permissions),
      source: 'installed'
    }
  }
}

/** 构造标准小端 TIFF EXIF 载荷（含 Make="ZToolsCam"、Model="ZT-1" 与 GPS 坐标） */
function buildSampleTiffExifBuffer(): Buffer {
  // TIFF 头 (8) + IFD0 (2 + 3*12 + 4 = 42) -> offset 50 开始存字符串与 GPS IFD
  const makeBytes = Buffer.from('ZToolsCam\0', 'ascii') // 10 字节
  const modelBytes = Buffer.from('ZT-1\0', 'ascii') // 5 字节 -> 4字节以上放溢出区
  const makeOffset = 50
  const modelOffset = makeOffset + makeBytes.length // 60
  const gpsIfdOffset = 68 // 对齐
  // GPS IFD: 4 entries (LatRef, Lat, LonRef, Lon) -> 2 + 4*12 + 4 = 54 字节 (68..122)
  const latDataOffset = 124 // 3 个 RATIONAL = 24 字节 (124..148)
  const lonDataOffset = 148 // 3 个 RATIONAL = 24 字节 (148..172)

  const buf = Buffer.alloc(176)
  buf.write('II', 0, 'ascii')
  buf.writeUInt16LE(42, 2)
  buf.writeUInt32LE(8, 4) // IFD0 offset

  // IFD0: 3 entries
  buf.writeUInt16LE(3, 8)
  // Entry 0: Make (0x010F), ASCII(2), count=10
  buf.writeUInt16LE(0x010f, 10)
  buf.writeUInt16LE(2, 12)
  buf.writeUInt32LE(makeBytes.length, 14)
  buf.writeUInt32LE(makeOffset, 18)
  // Entry 1: Model (0x0110), ASCII(2), count=5
  buf.writeUInt16LE(0x0110, 22)
  buf.writeUInt16LE(2, 24)
  buf.writeUInt32LE(modelBytes.length, 26)
  buf.writeUInt32LE(modelOffset, 30)
  // Entry 2: GPSInfoIFD (0x8825), LONG(4), count=1
  buf.writeUInt16LE(0x8825, 34)
  buf.writeUInt16LE(4, 36)
  buf.writeUInt32LE(1, 38)
  buf.writeUInt32LE(gpsIfdOffset, 42)
  // Next IFD offset = 0
  buf.writeUInt32LE(0, 46)

  makeBytes.copy(buf, makeOffset)
  modelBytes.copy(buf, modelOffset)

  // GPS IFD: 4 entries (31°15'0" N, 121°30'0" E)
  buf.writeUInt16LE(4, gpsIfdOffset)
  let off = gpsIfdOffset + 2
  // 0x0001 GPSLatitudeRef = "N\0" (inline)
  buf.writeUInt16LE(0x0001, off)
  buf.writeUInt16LE(2, off + 2)
  buf.writeUInt32LE(2, off + 4)
  buf.write('N\0\0\0', off + 8, 'ascii')
  off += 12
  // 0x0002 GPSLatitude = [31/1, 15/1, 0/1]
  buf.writeUInt16LE(0x0002, off)
  buf.writeUInt16LE(5, off + 2)
  buf.writeUInt32LE(3, off + 4)
  buf.writeUInt32LE(latDataOffset, off + 8)
  off += 12
  // 0x0003 GPSLongitudeRef = "E\0" (inline)
  buf.writeUInt16LE(0x0003, off)
  buf.writeUInt16LE(2, off + 2)
  buf.writeUInt32LE(2, off + 4)
  buf.write('E\0\0\0', off + 8, 'ascii')
  off += 12
  // 0x0004 GPSLongitude = [121/1, 30/1, 0/1]
  buf.writeUInt16LE(0x0004, off)
  buf.writeUInt16LE(5, off + 2)
  buf.writeUInt32LE(3, off + 4)
  buf.writeUInt32LE(lonDataOffset, off + 8)
  off += 12
  buf.writeUInt32LE(0, off)

  // Lat RATIONALs: 31, 15, 0 -> 31.25
  buf.writeUInt32LE(31, latDataOffset)
  buf.writeUInt32LE(1, latDataOffset + 4)
  buf.writeUInt32LE(15, latDataOffset + 8)
  buf.writeUInt32LE(1, latDataOffset + 12)
  buf.writeUInt32LE(0, latDataOffset + 16)
  buf.writeUInt32LE(1, latDataOffset + 20)

  // Lon RATIONALs: 121, 30, 0 -> 121.5
  buf.writeUInt32LE(121, lonDataOffset)
  buf.writeUInt32LE(1, lonDataOffset + 4)
  buf.writeUInt32LE(30, lonDataOffset + 8)
  buf.writeUInt32LE(1, lonDataOffset + 12)
  buf.writeUInt32LE(0, lonDataOffset + 16)
  buf.writeUInt32LE(1, lonDataOffset + 20)

  return buf
}

/** 构造带标准 SOF0 与 APP1 EXIF 的最小合法 JPEG 文件（可被 pdfjs-dist 与浏览器/解码器识别） */
function buildMinimalValidJpegWithExif(width: number, height: number): Buffer {
  const soi = Buffer.from([0xff, 0xd8])

  // APP1 EXIF 段
  const exifPayload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), buildSampleTiffExifBuffer()])
  const app1Header = Buffer.alloc(4)
  app1Header[0] = 0xff
  app1Header[1] = 0xe1
  app1Header.writeUInt16BE(exifPayload.length + 2, 2)
  const app1 = Buffer.concat([app1Header, exifPayload])

  // DQT (量化表)
  const dqt = Buffer.concat([
    Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]),
    Buffer.alloc(64, 16)
  ])

  // SOF0 (Baseline DCT, 1-component grayscale，简洁且 100% 标准合法)
  const sof0 = Buffer.alloc(13)
  sof0[0] = 0xff
  sof0[1] = 0xc0
  sof0.writeUInt16BE(11, 2)
  sof0[4] = 8 // 8-bit precision
  sof0.writeUInt16BE(height, 5)
  sof0.writeUInt16BE(width, 7)
  sof0[9] = 1 // 1 component (grayscale)
  sof0[10] = 1 // component id
  sof0[11] = 0x11 // sampling 1x1
  sof0[12] = 0 // quantization table 0

  // DHT (DC + AC Huffman 表)
  const dhtDc = Buffer.from([
    0xff, 0xc4, 0x00, 0x14, 0x00,
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00
  ])
  const dhtAc = Buffer.from([
    0xff, 0xc4, 0x00, 0x14, 0x10,
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00
  ])

  // SOS + 极简熵编码数据 + EOI
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x7f, 0xff, 0xd9
  ])

  return Buffer.concat([soi, app1, dqt, sof0, dhtDc, dhtAc, sos])
}

/** 计算 PNG Chunk CRC32 并生成带真实 eXIf 块的 RGBA PNG 文件 */
function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function buildSamplePngWithExif(width: number, height: number): Buffer {
  const png = new PNG({ width, height })
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4
      png.data[idx] = (x * 4) % 256
      png.data[idx + 1] = (y * 8) % 256
      png.data[idx + 2] = 180
      png.data[idx + 3] = x < width / 2 ? 255 : 180 // 含半透明像素用于验证 PDF SMask
    }
  }
  const basePng = PNG.sync.write(png)

  // 在 IEND 前插入标准 eXIf chunk
  const exifData = buildSampleTiffExifBuffer()
  const typeBuf = Buffer.from('eXIf', 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(exifData.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, exifData])), 0)
  const exifChunk = Buffer.concat([lenBuf, typeBuf, exifData, crcBuf])

  // IEND 固定为最后 12 字节
  return Buffer.concat([
    basePng.subarray(0, basePng.length - 12),
    exifChunk,
    basePng.subarray(basePng.length - 12)
  ])
}

/** 构造原始 ZIP 文件（支持注入恶意路径 ../、符号链接属性、以及超高压缩比解压炸弹） */
function buildRawZip(
  entries: Array<{
    readonly fileName: string
    readonly rawData: Buffer
    readonly deflate?: boolean
    readonly externalFileAttributes?: number
  }>
): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.fileName, 'utf8')
    const compressed = entry.deflate ? zlib.deflateRawSync(entry.rawData, { level: 9 }) : entry.rawData
    const method = entry.deflate ? 8 : 0
    const crc = crc32(entry.rawData)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 flag
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(compressed.length, 18)
    localHeader.writeUInt32LE(entry.rawData.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, compressed)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(0x031e, 4) // Unix version made by
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0x0800, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(compressed.length, 20)
    centralHeader.writeUInt32LE(entry.rawData.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE((entry.externalFileAttributes ?? (0o100644 << 16)) >>> 0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + compressed.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDir, eocd])
}

test('横切约束 A：UntrustedWorkerHost 懒启动、真实进程崩溃自动恢复、在途请求崩溃拒绝与空闲回收', async () => {
  const host = new UntrustedWorkerHost({ idleTimeoutMs: 150 })
  try {
    assert.equal(host.isRunning, false, '构造后严禁提前拉起子进程（必须懒启动）')

    const ping1 = await host.invoke<{ pong: boolean; pid: number }>('ping', {})
    assert.equal(ping1.pong, true)
    assert.notEqual(ping1.pid, process.pid, '隔离解析必须在独立子进程中执行')
    assert.equal(host.isRunning, true)

    // 真实 SIGKILL 杀掉子进程，模拟恶意文件导致隔离进程崩溃
    const crashedPid = host.processPid!
    process.kill(crashedPid, 'SIGKILL')
    // 等待子进程退出事件传播
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(host.isRunning, false, '子进程崩溃后状态应更新为未运行')

    // 崩溃后再次请求必须自动懒重启新进程
    const ping2 = await host.invoke<{ pong: boolean; pid: number }>('ping', {})
    assert.equal(ping2.pong, true)
    assert.notEqual(ping2.pid, crashedPid, '崩溃恢复后必须启动全新子进程')

    // 空闲 150ms 后应自动回收子进程
    await new Promise((resolve) => setTimeout(resolve, 350))
    assert.equal(host.isRunning, false, '空闲超时后应自动关闭子进程')
  } finally {
    await host.stop()
  }

  // 验证在途请求遇到子进程崩溃时立即 reject 并带 workerCrashed 标记
  let exitListener: ((code: number | null) => void) | undefined
  let msgListener: ((data: unknown) => void) | undefined
  const fakeBridge: UntrustedWorkerBridge = {
    pid: 99999,
    postMessage: (data: unknown) => {
      const msg = data as { type?: string }
      if (msg.type === 'request') {
        // 收到请求后模拟子进程崩溃
        setTimeout(() => exitListener?.(139), 15)
      }
    },
    onMessage: (h) => {
      msgListener = h
      setTimeout(() => msgListener?.({ type: 'notify', action: 'ready' }), 5)
    },
    onExit: (h) => {
      exitListener = h
    },
    kill: () => undefined
  }
  const crashHost = new UntrustedWorkerHost({ spawnAdapter: () => fakeBridge, idleTimeoutMs: 0 })
  try {
    await assert.rejects(
      () => crashHost.invoke('ping', {}, { primitiveId: 'archive.list' }),
      (err: unknown) => {
        const pub = (err as { details?: { public?: Record<string, unknown> } }).details?.public
        assert.equal(pub?.toolCode, TOOL_RUNTIME_ERROR_CODES.executionFailed)
        assert.equal(pub?.workerCrashed, true)
        return true
      }
    )
  } finally {
    await crashHost.stop()
  }
})

test('archive 域：真实隔离流式 ZIP 创建/列举/解压、路径穿越/符号链接/解压炸弹硬拦截、7z 未就绪明确报 needs_provisioning', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-wave3-archive-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const workDir = path.join(tempRoot, 'workspace')
  await fs.mkdir(workDir, { recursive: true })

  const registry = new ToolRuntimeRegistry({ dataRoot })
  const handlers = registry.getIpcHandlers()
  const signal = new AbortController().signal

  try {
    // 1. 验证内置 ZIP 可用，7z-family 缺失时如实报告 needs_provisioning
    const snapshot = (await handlers.tool_runtime_capabilities({}, HOST_CALLER, signal)) as {
      domains: string[]
      capabilities: Array<{ primitiveId: string; status: string; optionalExtensions: string[] }>
    }
    assert.ok(snapshot.domains.includes('archive'))
    assert.ok(['ready', 'needs_provisioning'].includes(snapshot.capabilities.find((c) => c.primitiveId === 'archive.list')?.status ?? ''))
    assert.ok(['ready', 'needs_provisioning'].includes(snapshot.capabilities.find((c) => c.primitiveId === 'archive.extract')?.status ?? ''))
    assert.ok(['ready', 'needs_provisioning'].includes(snapshot.capabilities.find((c) => c.primitiveId === 'archive.create')?.status ?? ''))

    // 2. 真实创建包含子目录、中文文件名与 manifestJson 的 ZIP（测试 compressionLevel=0 合法）
    const srcFolder = path.join(workDir, 'docs')
    await fs.mkdir(srcFolder, { recursive: true })
    await fs.writeFile(path.join(srcFolder, '说明.txt'), '你好 ZTools Wave 3!', 'utf8')
    const standalone = path.join(workDir, 'hello.txt')
    await fs.writeFile(standalone, 'plain-text-content', 'utf8')
    const zipPath = path.join(workDir, 'bundle.zip')

    const created = (await handlers.tool_archive_create(
      {
        inputs: [{ path: srcFolder }, { path: standalone }],
        output: { path: zipPath },
        format: 'zip',
        compressionLevel: 0,
        overwrite: true,
        manifestJson: {
          fileName: 'manifest.json',
          content: JSON.stringify({ version: 1, ok: true })
        }
      },
      HOST_CALLER,
      signal
    )) as { outputBytes: number; entryCount: number; format: string }

    assert.equal(created.format, 'zip')
    assert.equal(created.entryCount, 3)
    assert.ok(created.outputBytes > 0)

    // 3. 真实 list 校验
    const listed = (await handlers.tool_archive_list(
      { archive: { path: zipPath } },
      HOST_CALLER,
      signal
    )) as {
      format: string
      encrypted: boolean
      totalEntries: number
      entries: Array<{ path: string; sizeBytes: number }>
    }
    assert.equal(listed.format, 'zip')
    assert.equal(listed.encrypted, false)
    assert.equal(listed.totalEntries, 3)
    assert.ok(listed.entries.some((e) => e.path === 'docs/说明.txt'))
    assert.ok(listed.entries.some((e) => e.path === 'manifest.json'))

    // 4. 真实流式 extract 校验
    const extractDir = path.join(workDir, 'extracted')
    const extracted = (await handlers.tool_archive_extract(
      { archive: { path: zipPath }, outputDir: { path: extractDir }, overwrite: true },
      HOST_CALLER,
      signal
    )) as { extractedCount: number; totalBytes: number }
    assert.equal(extracted.extractedCount, 3)
    assert.equal(await fs.readFile(path.join(extractDir, 'docs', '说明.txt'), 'utf8'), '你好 ZTools Wave 3!')
    assert.equal(await fs.readFile(path.join(extractDir, 'hello.txt'), 'utf8'), 'plain-text-content')

    // 5. 破坏性测试：路径穿越 ../evil.txt 硬拦截
    const traversalZip = path.join(workDir, 'evil-traversal.zip')
    await fs.writeFile(
      traversalZip,
      buildRawZip([{ fileName: '../evil.txt', rawData: Buffer.from('pwned') }])
    )
    const safeSubDir = path.join(workDir, 'safe-target')
    await fs.mkdir(safeSubDir, { recursive: true })
    await assert.rejects(
      () =>
        handlers.tool_archive_extract(
          { archive: { path: traversalZip }, outputDir: { path: safeSubDir }, overwrite: true },
          HOST_CALLER,
          signal
        ),
      /traversal|\.\./i
    )
    const evilExists = await fs.lstat(path.join(workDir, 'evil.txt')).then(() => true).catch(() => false)
    assert.equal(evilExists, false, '路径穿越文件绝不能落盘到目标目录外')

    // 6. 破坏性测试：符号链接条目硬拦截
    const symlinkZip = path.join(workDir, 'evil-symlink.zip')
    await fs.writeFile(
      symlinkZip,
      buildRawZip([
        {
          fileName: 'link.txt',
          rawData: Buffer.from('/etc/passwd'),
          externalFileAttributes: (0o120777 << 16) >>> 0
        }
      ])
    )
    await assert.rejects(
      () =>
        handlers.tool_archive_extract(
          { archive: { path: symlinkZip }, outputDir: { path: safeSubDir }, overwrite: true },
          HOST_CALLER,
          signal
        ),
      /symbolic link/i
    )

    // 7. 破坏性测试：高压缩比解压炸弹硬拦截（2 MiB 全 0 数据压成 ~2 KiB，压缩比 > 1000:1）
    const bombZip = path.join(workDir, 'zip-bomb.zip')
    await fs.writeFile(
      bombZip,
      buildRawZip([{ fileName: 'bomb.bin', rawData: Buffer.alloc(2 * 1024 * 1024, 0), deflate: true }])
    )
    const bombOut = path.join(workDir, 'bomb-out')
    await assert.rejects(
      () =>
        handlers.tool_archive_extract(
          { archive: { path: bombZip }, outputDir: { path: bombOut }, overwrite: true },
          HOST_CALLER,
          signal
        ),
      /compression ratio|bomb/i
    )
    const bombArtifact = await fs.lstat(path.join(bombOut, 'bomb.bin')).then(() => true).catch(() => false)
    assert.equal(bombArtifact, false, '解压炸弹被拦截后绝不能残留已解压文件')

    // 8. 无 7zz 时请求创建 7z 必须明确返回 needs_provisioning，绝不伪造成功
    await assert.rejects(
      () =>
        handlers.tool_archive_create(
          {
            inputs: [{ path: standalone }],
            output: { path: path.join(workDir, 'out.7z') },
            format: '7z',
            overwrite: true
          },
          HOST_CALLER,
          signal
        ),
      (err: unknown) => {
        const pub = (err as { details?: { public?: Record<string, unknown> } }).details?.public
        assert.equal(pub?.toolCode, TOOL_RUNTIME_ERROR_CODES.toolBinaryUnavailable)
        assert.equal(pub?.status, 'needs_provisioning')
        assert.equal(pub?.reason, 'CAPABILITY_NOT_READY')
        return true
      }
    )
  } finally {
    await registry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('image 域：真实 PNG/JPEG EXIF+GPS 隔离 inspect 与 stripExif 真实剥离/缩放变换验证', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-wave3-image-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const workDir = path.join(tempRoot, 'images')
  await fs.mkdir(workDir, { recursive: true })

  const jpegPath = path.join(workDir, 'photo-with-exif.jpg')
  const pngPath = path.join(workDir, 'graphic-with-exif.png')
  await fs.writeFile(jpegPath, buildMinimalValidJpegWithExif(120, 80))
  await fs.writeFile(pngPath, buildSamplePngWithExif(64, 32))

  const registry = new ToolRuntimeRegistry({ dataRoot })
  const handlers = registry.getIpcHandlers()
  const signal = new AbortController().signal

  try {
    // 1. 隔离解析真实 JPEG 与 PNG（含 EXIF/GPS 标签）
    const inspected = (await handlers.tool_image_inspect(
      { inputs: [{ path: jpegPath }, { path: pngPath }] },
      HOST_CALLER,
      signal
    )) as {
      items: Array<{
        format: string
        width: number
        height: number
        hasAlpha?: boolean
        hasExif: boolean
        exif?: Record<string, string | number | boolean>
      }>
    }

    assert.equal(inspected.items.length, 2)
    const jpgInfo = inspected.items[0]!
    assert.equal(jpgInfo.format, 'jpeg')
    assert.equal(jpgInfo.width, 120)
    assert.equal(jpgInfo.height, 80)
    assert.equal(jpgInfo.hasExif, true)
    assert.equal(jpgInfo.exif?.Make, 'ZToolsCam')
    assert.equal(jpgInfo.exif?.Model, 'ZT-1')
    assert.equal(jpgInfo.exif?.GPSLatitude, 31.25)
    assert.equal(jpgInfo.exif?.GPSLongitude, 121.5)

    const pngInfo = inspected.items[1]!
    assert.equal(pngInfo.format, 'png')
    assert.equal(pngInfo.width, 64)
    assert.equal(pngInfo.height, 32)
    assert.equal(pngInfo.hasAlpha, true)
    assert.equal(pngInfo.hasExif, true)
    assert.equal(pngInfo.exif?.Make, 'ZToolsCam')

    // 2. JPEG 真实剥离 EXIF（验证输出字节不含 Exif/ZToolsCam 且再次 inspect hasExif=false）
    const strippedJpgPath = path.join(workDir, 'photo-stripped.jpg')
    const strippedJpgRes = (await handlers.tool_image_process(
      {
        input: { path: jpegPath },
        output: { path: strippedJpgPath },
        stripExif: true,
        overwrite: true
      },
      HOST_CALLER,
      signal
    )) as { width: number; height: number; format: string; exifStripped: boolean }

    assert.equal(strippedJpgRes.format, 'jpeg')
    assert.equal(strippedJpgRes.width, 120)
    assert.equal(strippedJpgRes.height, 80)
    assert.equal(strippedJpgRes.exifStripped, true)

    const strippedJpgBytes = await fs.readFile(strippedJpgPath)
    assert.equal(strippedJpgBytes.includes(Buffer.from('ZToolsCam', 'ascii')), false, 'EXIF 字节必须被真实清除')
    const reinspectedJpg = (await handlers.tool_image_inspect(
      { inputs: [{ path: strippedJpgPath }] },
      HOST_CALLER,
      signal
    )) as { items: Array<{ hasExif: boolean; exif?: unknown; width: number; height: number }> }
    assert.equal(reinspectedJpg.items[0]?.hasExif, false)
    assert.equal(reinspectedJpg.items[0]?.exif, undefined)
    assert.equal(reinspectedJpg.items[0]?.width, 120)

    // 3. PNG 真实缩放 + 旋转 + 剥离 EXIF + base64 导出（含 0 值 borderRadiusPx/paddingPx 验证）
    const processedPngPath = path.join(workDir, 'graphic-resized.png')
    const processedPngRes = (await handlers.tool_image_process(
      {
        input: { path: pngPath },
        output: { path: processedPngPath },
        format: 'png',
        width: 32,
        height: 16,
        keepAspectRatio: false,
        stripExif: true,
        borderRadiusPx: 0,
        paddingPx: 0,
        toBase64: true,
        overwrite: true
      },
      HOST_CALLER,
      signal
    )) as { width: number; height: number; exifStripped: boolean; base64DataUrl?: string }

    assert.equal(processedPngRes.width, 32)
    assert.equal(processedPngRes.height, 16)
    assert.equal(processedPngRes.exifStripped, true)
    assert.ok(processedPngRes.base64DataUrl?.startsWith('data:image/png;base64,'))

    const reinspectedPng = (await handlers.tool_image_inspect(
      { inputs: [{ path: processedPngPath }] },
      HOST_CALLER,
      signal
    )) as { items: Array<{ width: number; height: number; hasExif: boolean }> }
    assert.equal(reinspectedPng.items[0]?.width, 32)
    assert.equal(reinspectedPng.items[0]?.height, 16)
    assert.equal(reinspectedPng.items[0]?.hasExif, false)
  } finally {
    await registry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('document 域：真实多图 images-to-pdf（含真实像素流）+ pdfjs-dist inspect 校验 + render + qpdf 未就绪明确报错', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-wave3-doc-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const workDir = path.join(tempRoot, 'docs')
  await fs.mkdir(workDir, { recursive: true })

  const pngPath = path.join(workDir, 'page1.png')
  const jpgPath = path.join(workDir, 'page2.jpg')
  const pdfPath = path.join(workDir, 'composed.pdf')
  await fs.writeFile(pngPath, buildSamplePngWithExif(100, 50))
  await fs.writeFile(jpgPath, buildMinimalValidJpegWithExif(200, 120))

  const registry = new ToolRuntimeRegistry({ dataRoot })
  const handlers = registry.getIpcHandlers()
  const signal = new AbortController().signal

  try {
    // 1. 验证 capabilities 快照中 document.pdf.transform 的 optionalExtensions 含 images-to-pdf
    const caps = (await handlers.tool_runtime_capabilities({}, HOST_CALLER, signal)) as {
      capabilities: Array<{ primitiveId: string; status: string; optionalExtensions: string[] }>
    }
    const transformCap = caps.capabilities.find((c) => c.primitiveId === 'document.pdf.transform')
    assert.equal(transformCap?.status, 'needs_provisioning')
    assert.ok(transformCap?.optionalExtensions.includes('images-to-pdf'))

    // 2. 真实多图合成 PDF（PNG 像素+透明通道 SMask + JPEG /DCTDecode）
    const built = (await handlers.tool_document_pdf_transform(
      {
        operation: 'images-to-pdf',
        inputs: [{ path: pngPath }, { path: jpgPath }],
        output: { path: pdfPath },
        overwrite: true
      },
      HOST_CALLER,
      signal
    )) as { outputBytes: number; pageCount: number }

    assert.equal(built.pageCount, 2)
    assert.ok(built.outputBytes > 200)
    const pdfBytes = await fs.readFile(pdfPath)
    assert.equal(pdfBytes.subarray(0, 5).toString('latin1'), '%PDF-')
    assert.ok(pdfBytes.includes(Buffer.from('/Subtype /Image', 'latin1')), '必须嵌入真实图像 XObject')
    assert.ok(pdfBytes.includes(Buffer.from('/DCTDecode', 'latin1')), 'JPEG 必须原生 /DCTDecode 嵌入')
    assert.ok(pdfBytes.includes(Buffer.from('/SMask', 'latin1')), '含透明通道 PNG 必须生成 /SMask')

    // 3. 经隔离进程 pdfjs-dist 真实解析校验页数与每页宽高
    const inspected = (await handlers.tool_document_pdf_inspect(
      { input: { path: pdfPath }, extractText: true },
      HOST_CALLER,
      signal
    )) as {
      pageCount: number
      sizeBytes: number
      pages: Array<{ pageNumber: number; widthPt: number; heightPt: number }>
    }
    assert.equal(inspected.pageCount, 2)
    assert.equal(inspected.sizeBytes, built.outputBytes)
    assert.equal(inspected.pages[0]?.widthPt, 100)
    assert.equal(inspected.pages[0]?.heightPt, 50)
    assert.equal(inspected.pages[1]?.widthPt, 200)
    assert.equal(inspected.pages[1]?.heightPt, 120)

    // 4. 真实 render 导出第 1、2 页（覆盖 PNG+SMask 与 JPEG 图像 XObject）PNG 并经 image.inspect 校验
    const renderDir = path.join(workDir, 'rendered')
    const rendered = (await handlers.tool_document_pdf_render(
      { input: { path: pdfPath }, outputDir: { path: renderDir }, pages: [1, 2], dpi: 72, format: 'png' },
      HOST_CALLER,
      signal
    )) as { files: string[]; pageCount: number }
    assert.equal(rendered.pageCount, 2)
    assert.equal(rendered.files.length, 2)
    const renderedImg = (await handlers.tool_image_inspect(
      { inputs: [{ path: rendered.files[0]! }, { path: rendered.files[1]! }] },
      HOST_CALLER,
      signal
    )) as { items: Array<{ format: string; width: number; height: number }> }
    assert.equal(renderedImg.items[0]?.format, 'png')
    assert.equal(renderedImg.items[0]?.width, 100)
    assert.equal(renderedImg.items[0]?.height, 50)
    assert.equal(renderedImg.items[1]?.format, 'png')
    assert.equal(renderedImg.items[1]?.width, 200)
    assert.equal(renderedImg.items[1]?.height, 120)

    // 5. 无 qpdf 时请求 encrypt 必须明确报错 CAPABILITY_NOT_READY / needs_provisioning
    await assert.rejects(
      () =>
        handlers.tool_document_pdf_transform(
          {
            operation: 'encrypt',
            inputs: [{ path: pdfPath }],
            output: { path: path.join(workDir, 'encrypted.pdf') },
            userPassword: 'secret',
            overwrite: true
          },
          HOST_CALLER,
          signal
        ),
      (err: unknown) => {
        const pub = (err as { details?: { public?: Record<string, unknown> } }).details?.public
        assert.equal(pub?.toolCode, TOOL_RUNTIME_ERROR_CODES.toolBinaryUnavailable)
        assert.equal(pub?.status, 'needs_provisioning')
        assert.equal(pub?.reason, 'CAPABILITY_NOT_READY')
        return true
      }
    )
  } finally {
    await registry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('media.capture 原语：列举源、区域 DPI 换算裁剪转码原子输出、失败保留原文件与取消/意外崩溃清理临时文件', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-wave3-capture-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const workDir = path.join(tempRoot, 'recordings')
  await fs.mkdir(workDir, { recursive: true })

  // 1. 纯函数 DPI 缩放换算与 0 值 + 偶数对齐验证
  assert.deepEqual(
    computePhysicalCaptureCrop({ x: 0, y: 0, width: 101, height: 51, scaleFactor: 1 }),
    { x: 0, y: 0, width: 100, height: 50 }
  )
  assert.deepEqual(
    computePhysicalCaptureCrop({ x: 10, y: 20, width: 300, height: 200, scaleFactor: 1.5 }),
    { x: 15, y: 30, width: 450, height: 300 }
  )

  const recordedTempPaths: string[] = []
  let lastUnexpectedErrorTrigger: ((msg: string) => void) | undefined
  const fakeCaptureAdapter: MediaCaptureAdapter = {
    listSources: async (req) => {
      const list = []
      if (req.includeScreens !== false) {
        list.push({
          id: 'screen:0:0',
          name: 'Primary Monitor',
          kind: 'screen' as const,
          width: 1920,
          height: 1080,
          scaleFactor: 1.5
        })
      }
      if (req.includeWindows !== false) {
        list.push({
          id: 'window:42:0',
          name: 'ZTools Editor',
          kind: 'window' as const,
          width: 1280,
          height: 800
        })
      }
      return list
    },
    startRecording: async (params: MediaCaptureAdapterStartParams): Promise<MediaCaptureActiveHandle> => {
      recordedTempPaths.push(params.tempFilePath)
      lastUnexpectedErrorTrigger = params.onUnexpectedError
      const fakeWebm = Buffer.from('WEBM-STREAM-CAPTURED-BYTES')
      await fs.writeFile(params.tempFilePath, fakeWebm)
      return {
        tempFilePath: params.tempFilePath,
        getBytesWritten: () => fakeWebm.byteLength,
        stop: async () => ({ bytesWritten: fakeWebm.byteLength, durationMs: 1250 }),
        cancel: async () => undefined
      }
    }
  }

  let shouldFailTranscode = false
  let lastTranscodeJob: ResolvedMediaTranscodeJob | undefined
  const fakeMediaDriver: MediaDomainDriver = {
    platformName: 'windows',
    getCapabilityStatus: async () => 'ready',
    ensureCapability: async () => ({ status: 'ready', provisioned: false }),
    getStaticToolIds: () => [],
    probe: async () => [],
    transcode: async (job) => {
      lastTranscodeJob = job
      if (shouldFailTranscode) {
        throw new Error('Simulated transcode failure')
      }
      const data = Buffer.from('REMUXED-CROPPED-MP4-CONTENT')
      await fs.writeFile(job.outputPath, data)
      return {
        taskId: job.taskId,
        outputBytes: data.byteLength,
        durationMs: 42,
        container: job.container
      }
    }
  }

  const registry = new ToolRuntimeRegistry({
    dataRoot,
    platform: 'win32',
    mediaDriver: fakeMediaDriver,
    mediaCaptureAdapter: fakeCaptureAdapter
  })
  const handlers = registry.getIpcHandlers()
  const screenPluginCaller = makePluginCaller('screen-recorder-plugin', ['screen'])
  const noPermPluginCaller = makePluginCaller('no-perm-plugin', ['fs'])
  const signal = new AbortController().signal

  try {
    // 2. 权限拦截：无 screen / media.process 权限的插件调用必须拒绝
    await assert.rejects(
      () => handlers.tool_media_capture_sources({}, noPermPluginCaller, signal),
      /permission/i
    )

    // 3. 列举录制源
    const sourcesRes = (await handlers.tool_media_capture_sources(
      { includeScreens: true, includeWindows: true },
      screenPluginCaller,
      signal
    )) as { sources: Array<{ id: string; kind: string }> }
    assert.equal(sourcesRes.sources.length, 2)
    assert.equal(sourcesRes.sources[0]?.id, 'screen:0:0')

    // 4. 正常区域录制生命周期：start -> status -> stop（校验 DPI 换算 crop 与临时文件清理）
    const outMp4 = path.join(workDir, 'region-clip.mp4')
    const started = (await handlers.tool_media_capture_start(
      {
        taskId: 'cap-region-1',
        sourceId: 'screen:0:0',
        mode: 'region',
        output: { path: outMp4 },
        overwrite: true,
        container: 'mp4',
        frameRate: 30,
        region: { x: 10, y: 20, width: 300, height: 200, scaleFactor: 1.5 }
      },
      HOST_CALLER,
      signal
    )) as { taskId: string; state: string }
    assert.equal(started.taskId, 'cap-region-1')
    assert.equal(started.state, 'recording')

    const statusWhileRec = (await handlers.tool_media_capture_status(
      { taskId: 'cap-region-1' },
      HOST_CALLER,
      signal
    )) as { sessions: Array<{ state: string; bytesWritten: number }> }
    assert.equal(statusWhileRec.sessions[0]?.state, 'recording')
    assert.ok((statusWhileRec.sessions[0]?.bytesWritten ?? 0) > 0)

    const stopped = (await handlers.tool_media_capture_stop(
      { taskId: 'cap-region-1' },
      HOST_CALLER,
      signal
    )) as { outputBytes: number; durationMs: number; container: string }
    assert.equal(stopped.container, 'mp4')
    assert.equal(stopped.durationMs, 1250)
    assert.deepEqual(lastTranscodeJob?.crop, { x: 15, y: 30, width: 450, height: 300 })
    assert.equal(await fs.readFile(outMp4, 'utf8'), 'REMUXED-CROPPED-MP4-CONTENT')
    // 验证录制临时 .webm 已清理
    const tempWebm1Exists = await fs.lstat(recordedTempPaths[0]!).then(() => true).catch(() => false)
    assert.equal(tempWebm1Exists, false, '转码完成后临时录制 .webm 必须清理')

    // 5. 破坏性测试：转码失败时清理临时 .webm 且绝不删除或覆盖已有目标原文件
    const preciousTarget = path.join(workDir, 'precious-existing.mp4')
    await fs.writeFile(preciousTarget, 'ORIGINAL-VIDEO-DO-NOT-DESTROY', 'utf8')
    shouldFailTranscode = true
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-fail-1',
        sourceId: 'screen:0:0',
        mode: 'fullscreen',
        output: { path: preciousTarget },
        overwrite: true,
        container: 'mp4'
      },
      HOST_CALLER,
      signal
    )
    await assert.rejects(
      () => handlers.tool_media_capture_stop({ taskId: 'cap-fail-1' }, HOST_CALLER, signal),
      /Simulated transcode failure/i
    )
    assert.equal(
      await fs.readFile(preciousTarget, 'utf8'),
      'ORIGINAL-VIDEO-DO-NOT-DESTROY',
      '转码失败时严禁破坏已有目标原文件'
    )
    const tempWebm2Exists = await fs.lstat(recordedTempPaths[1]!).then(() => true).catch(() => false)
    assert.equal(tempWebm2Exists, false, '转码失败后临时录制 .webm 必须清理')

    // 6. 破坏性测试：通过 tool_task_cancel 中途取消录制，自动清理临时文件
    shouldFailTranscode = false
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-cancel-1',
        sourceId: 'screen:0:0',
        mode: 'fullscreen',
        output: { path: path.join(workDir, 'cancelled.mp4') },
        overwrite: true,
        container: 'mp4'
      },
      HOST_CALLER,
      signal
    )
    const cancelRes = (await handlers.tool_task_cancel(
      { taskId: 'cap-cancel-1' },
      HOST_CALLER,
      signal
    )) as { cancelled: boolean }
    assert.equal(cancelRes.cancelled, true)
    await new Promise((resolve) => setTimeout(resolve, 40))
    const statusCancelled = (await handlers.tool_media_capture_status(
      { taskId: 'cap-cancel-1' },
      HOST_CALLER,
      signal
    )) as { sessions: Array<{ state: string }> }
    assert.equal(statusCancelled.sessions[0]?.state, 'cancelled')
    const tempWebm3Exists = await fs.lstat(recordedTempPaths[2]!).then(() => true).catch(() => false)
    assert.equal(tempWebm3Exists, false, '取消录制后临时 .webm 必须清理')

    // 7. 破坏性测试：隐藏离屏录制窗口意外关闭时，会话转为 failed 并清理临时文件
    await handlers.tool_media_capture_start(
      {
        taskId: 'cap-crash-1',
        sourceId: 'screen:0:0',
        mode: 'fullscreen',
        output: { path: path.join(workDir, 'crashed.mp4') },
        overwrite: true,
        container: 'mp4'
      },
      HOST_CALLER,
      signal
    )
    lastUnexpectedErrorTrigger?.('Offscreen capture window closed unexpectedly')
    await new Promise((resolve) => setTimeout(resolve, 40))
    const statusCrashed = (await handlers.tool_media_capture_status(
      { taskId: 'cap-crash-1' },
      HOST_CALLER,
      signal
    )) as { sessions: Array<{ state: string; errorMessage?: string }> }
    assert.equal(statusCrashed.sessions[0]?.state, 'failed')
    assert.match(statusCrashed.sessions[0]?.errorMessage ?? '', /closed unexpectedly/i)
    const tempWebm4Exists = await fs.lstat(recordedTempPaths[3]!).then(() => true).catch(() => false)
    assert.equal(tempWebm4Exists, false, '窗口异常关闭后临时 .webm 必须清理')
  } finally {
    await registry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('插件清单规范同步：validator.js 的 TOOL_CAPABILITY_IDS 完整包含 9 个 Wave 3 新原语 ID', async () => {
  const clientRoot =
    path.basename(path.resolve(__dirname, '..', '..')) === 'out-test'
      ? path.resolve(__dirname, '..', '..', '..')
      : path.resolve(__dirname, '..', '..')
  const validatorPath = path.resolve(clientRoot, '..', 'packages', 'ztools-plugins-spec', 'src', 'validator.js')
  const { pathToFileURL } = await import('node:url')
  const mod = (await import(pathToFileURL(validatorPath).href)) as {
    TOOL_CAPABILITY_IDS: readonly string[]
    validatePluginManifest: (manifest: Record<string, unknown>) => { valid: boolean; errors: string[] }
  }

  const expectedWave3Ids = [
    'media.capture',
    'archive.list',
    'archive.extract',
    'archive.create',
    'document.pdf.inspect',
    'document.pdf.transform',
    'document.pdf.render',
    'image.inspect',
    'image.process'
  ]
  for (const id of expectedWave3Ids) {
    assert.ok(mod.TOOL_CAPABILITY_IDS.includes(id), `TOOL_CAPABILITY_IDS 必须包含 ${id}`)
  }

  const check = mod.validatePluginManifest({
    id: 'wave3-toolkit-demo',
    name: 'Wave 3 Toolkit',
    version: '1.0.0',
    description: 'Wave 3 capability test plugin',
    author: 'Community Dev',
    entry: 'index.js',
    icon: 'icon.png',
    permissions: ['fs', 'screen', 'media.read', 'media.process'],
    requiredCapabilities: expectedWave3Ids,
    targets: [
      { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' },
      { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
    ],
    nativeComponents: [],
    category: ['files']
  })
  assert.equal(check.valid, true, `新能力清单应校验通过，实际错误: ${check.errors.join('; ')}`)
})

test('media.capture 离屏注入脚本必须是合法纯 JavaScript（严禁包含 TS 类型注解或泛型）', () => {
  for (const includeSystemAudio of [false, true]) {
    for (const includeMicrophone of [false, true]) {
      const script = buildOffscreenCaptureScript({
        sourceId: 'screen:0:0',
        frameRate: 30,
        includeSystemAudio,
        includeMicrophone,
        baseUrl: 'http://127.0.0.1:12345',
        token: 'tok-test'
      })
      assert.doesNotThrow(
        () => new vm.Script(script),
        `capture 注入脚本必须通过 V8 JS 语法解析 (sysAudio=${includeSystemAudio}, mic=${includeMicrophone})`
      )
    }
  }
})

test('media.capture 离屏窗口必须运行在安全上下文且使用仅放行 media 的独立 session', () => {
  // data: URL 非安全上下文会使 navigator.mediaDevices 为 undefined，引导页必须是 127.0.0.1 同源 http 页
  const url = buildOffscreenCaptureBootstrapUrl('http://127.0.0.1:12345', 'tok/+=')
  assert.equal(url, 'http://127.0.0.1:12345/?token=tok%2F%2B%3D')
  assert.equal(new URL(url).searchParams.get('token'), 'tok/+=')
  assert.notEqual(MEDIA_CAPTURE_PARTITION.startsWith('persist:'), true, '采集 partition 不得持久化')

  const handlers: {
    request?: ((wc: unknown, permission: string, cb: (granted: boolean) => void) => void) | null
    check?: ((wc: unknown, permission: string) => boolean) | null
  } = {}
  configureCaptureSessionPermissions({
    setPermissionRequestHandler: (handler) => { handlers.request = handler },
    setPermissionCheckHandler: (handler) => { handlers.check = handler }
  })
  const requestHandler = handlers.request
  const checkHandler = handlers.check
  assert.ok(requestHandler && checkHandler)
  const decide = (permission: string): boolean => {
    let granted = false
    requestHandler(null, permission, (value) => { granted = value })
    return granted
  }
  assert.equal(decide('media'), true)
  assert.equal(checkHandler(null, 'media'), true)
  for (const denied of ['geolocation', 'notifications', 'clipboard-read', 'openExternal', 'display-capture']) {
    assert.equal(decide(denied), false, `${denied} 必须被拒绝`)
    assert.equal(checkHandler(null, denied), false, `${denied} 权限检查必须拒绝`)
  }
})

const execFileAsync = promisify(execFile)

test('PDF 隔离 Worker 回归（F3）：WorkerCMapReaderFactory 与 WorkerStandardFontDataFactory 使用本地路径直读真实资源无 ENOENT', async () => {
  const options = buildPdfJsDocumentOptions({
    data: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])
  })

  const cMapUrl = options.cMapUrl
  const standardFontDataUrl = options.standardFontDataUrl
  assert.equal(typeof cMapUrl, 'string')
  assert.equal(typeof standardFontDataUrl, 'string')
  assert.equal((cMapUrl as string).startsWith('file:'), false, 'cMapUrl 必须是本地文件系统路径而非 file:// URL')
  assert.equal(
    (standardFontDataUrl as string).startsWith('file:'),
    false,
    'standardFontDataUrl 必须是本地文件系统路径而非 file:// URL'
  )
  assert.equal((cMapUrl as string).endsWith(path.sep), true, 'cMapUrl 必须以路径分隔符结尾')
  assert.equal(
    (standardFontDataUrl as string).endsWith(path.sep),
    true,
    'standardFontDataUrl 必须以路径分隔符结尾'
  )

  // 校验所有无 DOM 强制开关与自定义工厂均已注入
  assert.equal(options.useWorkerFetch, false)
  assert.equal(options.isOffscreenCanvasSupported, false)
  assert.equal(options.isImageDecoderSupported, false)
  assert.equal(options.CanvasFactory, WorkerCanvasFactory)
  assert.equal(options.CMapReaderFactory, WorkerCMapReaderFactory)
  assert.equal(options.StandardFontDataFactory, WorkerStandardFontDataFactory)
  assert.equal(options.FilterFactory, WorkerFilterFactory)

  // 1. 读取真实 pdfjs-dist/cmaps 下的 Adobe-GB1-UCS2.bcmap
  const cMapFactory = new WorkerCMapReaderFactory({
    baseUrl: cMapUrl as string,
    isCompressed: true
  })
  const cMapResult = await cMapFactory.fetch({ name: 'Adobe-GB1-UCS2' })
  assert.equal(cMapResult.isCompressed, true)
  assert.ok(cMapResult.cMapData instanceof Uint8Array, 'cMapData 必须是 Uint8Array')
  assert.ok(cMapResult.cMapData.byteLength > 0, 'Adobe-GB1-UCS2.bcmap 不应为空')

  // 2. 扫描真实 pdfjs-dist/standard_fonts 下存在的真实字体文件并读取校验
  const fontFiles = await fs.readdir(standardFontDataUrl as string)
  const targetFontFile = fontFiles.find((name) => /\.(?:pfb|ttf|otf)$/i.test(name))
  assert.ok(targetFontFile, 'pdfjs-dist/standard_fonts 目录应包含真实字体文件')

  const fontFactory = new WorkerStandardFontDataFactory({
    baseUrl: standardFontDataUrl as string
  })
  const fontData = await fontFactory.fetch({ filename: targetFontFile })
  assert.ok(fontData instanceof Uint8Array, '标准字体返回值必须是 Uint8Array')
  assert.ok(fontData.byteLength > 0, `标准字体 ${targetFontFile} 不应为空`)

  // 3. 校验 WorkerFilterFactory 无 DOM 空实现接口
  const filterFactory = new WorkerFilterFactory({ docId: 'd0' })
  assert.equal(filterFactory.addFilter([]), 'none')
  assert.equal(filterFactory.addHCMFilter('#000000', '#ffffff'), 'none')
  assert.equal(filterFactory.addAlphaFilter([]), 'none')
  assert.equal(filterFactory.addLuminosityFilter([]), 'none')
  assert.equal(filterFactory.addHighlightHCMFilter('hl', '#000', '#fff', '#111', '#eee'), 'none')
  assert.doesNotThrow(() => filterFactory.destroy(false))
})

test('PDF 隔离 Worker 回归（F2）：模拟 Electron utilityProcess（isNodeJS===false）解析并渲染真实含图片 PDF 输出合法 PNG', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-wave3-pdf-utility-'))
  const dataRoot = path.join(tempRoot, 'data-root')
  const workDir = path.join(tempRoot, 'docs')
  await fs.mkdir(workDir, { recursive: true })

  const pngPath = path.join(workDir, 'page1.png')
  const jpgPath = path.join(workDir, 'page2.jpg')
  const pdfPath = path.join(workDir, 'sample-with-images.pdf')
  const outPng1 = path.join(workDir, 'rendered-page-1.png')
  const outPng2 = path.join(workDir, 'rendered-page-2.png')
  await fs.writeFile(pngPath, buildSamplePngWithExif(100, 50))
  await fs.writeFile(jpgPath, buildMinimalValidJpegWithExif(200, 120))

  const registry = new ToolRuntimeRegistry({ dataRoot })
  const handlers = registry.getIpcHandlers()
  const signal = new AbortController().signal

  try {
    // 先生成真实含 PNG(+SMask) 与 JPEG(/DCTDecode) 的两页 PDF
    const built = (await handlers.tool_document_pdf_transform(
      {
        operation: 'images-to-pdf',
        inputs: [{ path: pngPath }, { path: jpgPath }],
        output: { path: pdfPath },
        overwrite: true
      },
      HOST_CALLER,
      signal
    )) as { outputBytes: number; pageCount: number }
    assert.equal(built.pageCount, 2)
    await registry.stop()

    const workerEntryPath = require.resolve('../../src/main/tool-runtime/core/untrusted-worker-entry.js')

    // 在全新子进程中于加载 pdfjs-dist 前注入 Electron utilityProcess 特征，使 pdfjs 内部 isNodeJS === false
    const childScript = `
      const fs = require('node:fs/promises');
      Object.defineProperty(process.versions, 'electron', {
        value: '43.4.1',
        configurable: true,
        enumerable: true
      });
      Object.defineProperty(process, 'type', {
        value: 'utility',
        configurable: true,
        enumerable: true
      });
      if (typeof globalThis.document !== 'undefined') {
        throw new Error('Expected no global document in simulated utilityProcess');
      }
      const simulatedIsNodeJs =
        typeof process === 'object' &&
        process + '' === '[object process]' &&
        !process.versions.nw &&
        !(process.versions.electron && process.type && process.type !== 'browser');
      if (simulatedIsNodeJs !== false) {
        throw new Error('Expected pdfjs isNodeJS predicate to evaluate to false');
      }

      (async () => {
        const entry = require(process.env.ZTOOLS_WORKER_ENTRY);
        const { module: pdfjs, cMapUrl, standardFontDataUrl } = await entry.loadPdfJs();
        const pdfBytes = await fs.readFile(process.env.ZTOOLS_PDF_PATH);
        const loadingTask = pdfjs.getDocument(
          entry.buildPdfJsDocumentOptions({
            data: pdfBytes,
            cMapUrl,
            standardFontDataUrl
          })
        );
        const doc = await loadingTask.promise;
        try {
          if (doc.numPages !== 2) {
            throw new Error('Unexpected numPages: ' + doc.numPages);
          }
          const canvasFactory = new entry.WorkerCanvasFactory();
          const outPaths = [process.env.ZTOOLS_OUT_PNG_1, process.env.ZTOOLS_OUT_PNG_2];
          for (let pageNo = 1; pageNo <= 2; pageNo += 1) {
            const page = await doc.getPage(pageNo);
            try {
              const viewport = page.getViewport({ scale: 1 });
              const width = Math.round(viewport.width);
              const height = Math.round(viewport.height);
              const created = canvasFactory.create(width, height);
              created.context.fillStyle = '#ffffff';
              created.context.fillRect(0, 0, width, height);
              await page.render({
                canvasContext: created.context,
                viewport,
                background: '#ffffff'
              }).promise;
              await fs.writeFile(outPaths[pageNo - 1], created.canvas.toBuffer('image/png'));
              canvasFactory.destroy(created);
            } finally {
              page.cleanup();
            }
          }
          console.log(JSON.stringify({ ok: true, pages: doc.numPages }));
        } finally {
          await doc.destroy();
        }
      })().catch((err) => {
        console.error(err && err.stack ? err.stack : String(err));
        process.exit(1);
      });
    `

    const { stdout, stderr } = await execFileAsync(process.execPath, ['-e', childScript], {
      env: {
        ...process.env,
        ZTOOLS_WORKER_ENTRY: workerEntryPath,
        ZTOOLS_PDF_PATH: pdfPath,
        ZTOOLS_OUT_PNG_1: outPng1,
        ZTOOLS_OUT_PNG_2: outPng2
      },
      timeout: 30_000
    })

    assert.equal(
      /ReferenceError:\s*document is not defined/i.test(stderr),
      false,
      `不应出现 document is not defined 错误，stderr=${stderr}`
    )
    const lastLine = stdout.trim().split(/\r?\n/).pop() ?? ''
    const parsed = JSON.parse(lastLine) as { ok: boolean; pages: number }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.pages, 2)

    // 校验两页渲染产物均为合法 PNG 且尺寸与源图一致
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const buf1 = await fs.readFile(outPng1)
    const buf2 = await fs.readFile(outPng2)
    assert.deepEqual(buf1.subarray(0, 8), pngSignature, '第 1 页输出必须具备合法 PNG 文件头')
    assert.deepEqual(buf2.subarray(0, 8), pngSignature, '第 2 页输出必须具备合法 PNG 文件头')

    const decoded1 = PNG.sync.read(buf1)
    const decoded2 = PNG.sync.read(buf2)
    assert.equal(decoded1.width, 100)
    assert.equal(decoded1.height, 50)
    assert.equal(decoded2.width, 200)
    assert.equal(decoded2.height, 120)
  } finally {
    await registry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('archive / document / image 域静态 CommonLibs 引用映射与跨平台隔离及防 GC 误清', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-wave3-static-refs-'))
  const installedManifests: readonly Record<string, unknown>[] = [
    {
      id: 'archive-manager',
      requiredCapabilities: ['archive.list', 'archive.extract', 'archive.create']
    },
    {
      id: 'pdf',
      requiredCapabilities: ['document.pdf.inspect', 'document.pdf.transform', 'document.pdf.render']
    },
    {
      id: 'invoice-assistant',
      requiredCapabilities: ['document.pdf.inspect', 'document.pdf.transform', 'archive.list', 'archive.extract']
    },
    {
      id: 'batch-image',
      requiredCapabilities: ['image.inspect', 'image.process', 'document.pdf.transform']
    },
    {
      id: 'image-editor',
      requiredCapabilities: ['image.inspect', 'image.process']
    },
    // 对照插件：仅使用隔离 worker 能力，不应误触发 qpdf 或 media-toolkit 静态引用
    {
      id: 'pdf-viewer-only',
      requiredCapabilities: ['document.pdf.inspect', 'document.pdf.render']
    },
    {
      id: 'image-inspector-only',
      requiredCapabilities: ['image.inspect']
    },
    // 异常边界：缺失 id 或无 requiredCapabilities 应静默跳过不抛错
    { requiredCapabilities: ['archive.list'] },
    { id: 'empty-plugin', requiredCapabilities: [] }
  ]

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  const testKeyId = 'ztools-commonlibs-test-static-ref'
  const publicKeyHex = Buffer.concat([
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url')
  ]).toString('hex')
  const testTrustBundle = {
    publicKeys: [
      {
        keyId: testKeyId,
        publicKeyHex,
        usages: ['commonlibs'] as const
      }
    ],
    revocations: {
      schemaVersion: 1 as const,
      revokedKeyIds: [],
      revokedToolIds: [],
      revokedArchiveSha256: [],
      revokedFileSha256: [],
      minToolVersions: {}
    }
  }

  const signAndInstallStubTool = async (
    commonLibsDir: string,
    tool: { toolId: string; toolName: string; version: string; abiMajor: number; execRel: string; body: string }
  ) => {
    const toolDir = path.join(commonLibsDir, tool.toolId)
    const execPath = path.join(toolDir, ...tool.execRel.split('/'))
    await fs.mkdir(path.dirname(execPath), { recursive: true })
    const content = Buffer.from(tool.body, 'utf8')
    await fs.writeFile(execPath, content)
    const fileSha = crypto.createHash('sha256').update(content).digest('hex')
    const catalogObj = {
      schemaVersion: 1,
      catalogType: 'public',
      keyId: testKeyId,
      generatedAt: '2026-12-01T00:00:00.000Z',
      tools: [
        {
          toolId: tool.toolId,
          toolName: tool.toolName,
          version: tool.version,
          abiMajor: tool.abiMajor,
          minClientVersion: '1.3.0.0',
          packages: {
            'win32-x64': {
              url: `https://cdn.ztools.cn/commonlibs-v2/archives/${tool.toolName}/${tool.toolId}-win32-x64.zip`,
              size: content.length,
              archiveSha256: fileSha,
              executables: [tool.execRel],
              files: [{ path: tool.execRel, size: content.length, sha256: fileSha }]
            }
          }
        }
      ],
      revocations: {
        revokedKeyIds: [],
        revokedToolIds: [],
        revokedArchiveSha256: [],
        revokedFileSha256: [],
        minToolVersions: {}
      }
    }
    const catalogBytes = Buffer.from(JSON.stringify(catalogObj, null, 2) + '\n', 'utf8')
    const sig = crypto.sign('sha256', Buffer.concat([COMMONLIBS_CATALOG_DOMAIN_PREFIX, catalogBytes]), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363'
    })
    await fs.writeFile(path.join(toolDir, '.ztools-commonlib-trust.json'), catalogBytes)
    await fs.writeFile(
      path.join(toolDir, '.ztools-commonlib-trust.sig'),
      `v1:${testKeyId}:${sig.toString('hex')}\n`,
      'utf8'
    )
  }

  const winDataRoot = path.join(tempRoot, 'win-data')
  const macDataRoot = path.join(tempRoot, 'mac-data')
  const linuxDataRoot = path.join(tempRoot, 'linux-data')

  const winRegistry = new ToolRuntimeRegistry({
    dataRoot: winDataRoot,
    platform: 'win32',
    trustBundle: testTrustBundle,
    listInstalledManifests: async () => installedManifests
  })
  const macRegistry = new ToolRuntimeRegistry({
    dataRoot: macDataRoot,
    platform: 'darwin',
    trustBundle: testTrustBundle,
    listInstalledManifests: async () => installedManifests
  })
  const linuxRegistry = new ToolRuntimeRegistry({
    dataRoot: linuxDataRoot,
    platform: 'linux',
    trustBundle: testTrustBundle,
    listInstalledManifests: async () => installedManifests
  })

  try {
    // 1. Windows 静态引用精确核对
    const winRefs = winRegistry.resolveStaticCommonLibReferences(installedManifests)
    const winArchiveRef = winRefs.get('archive-7z-24.9.0')
    assert.ok(winArchiveRef, 'Windows 下 archive-7z-24.9.0 应被静态引用')
    assert.deepEqual([...winArchiveRef.plugins].sort(), ['archive-manager', 'invoice-assistant'])
    assert.deepEqual([...winArchiveRef.capabilities].sort(), ['archive.create', 'archive.extract', 'archive.list'])

    const winQpdfRef = winRefs.get('qpdf-11.9.1')
    assert.ok(winQpdfRef, 'Windows 下 qpdf-11.9.1 应被静态引用')
    assert.deepEqual([...winQpdfRef.plugins].sort(), ['batch-image', 'invoice-assistant', 'pdf'])
    assert.deepEqual([...winQpdfRef.capabilities].sort(), ['document.pdf.transform'])
    assert.equal(winQpdfRef.plugins.has('pdf-viewer-only'), false, '仅 inspect/render 不应误引用 qpdf')

    const winMediaRef = winRefs.get('media-toolkit-7.1.0')
    assert.ok(winMediaRef, 'Windows 下 image.process 应静态引用 media-toolkit-7.1.0')
    assert.deepEqual([...winMediaRef.plugins].sort(), ['batch-image', 'image-editor'])
    assert.deepEqual([...winMediaRef.capabilities].sort(), ['image.process'])
    assert.equal(winMediaRef.plugins.has('image-inspector-only'), false, '仅 image.inspect 不应误引用 media-toolkit')

    // 2. macOS 静态引用精确核对（image.process 指向 darwin-media-toolkit-7.1.0）
    const macRefs = macRegistry.resolveStaticCommonLibReferences(installedManifests)
    assert.deepEqual([...(macRefs.get('archive-7z-24.9.0')?.plugins ?? [])].sort(), [
      'archive-manager',
      'invoice-assistant'
    ])
    assert.deepEqual([...(macRefs.get('qpdf-11.9.1')?.plugins ?? [])].sort(), [
      'batch-image',
      'invoice-assistant',
      'pdf'
    ])
    assert.deepEqual([...(macRefs.get('darwin-media-toolkit-7.1.0')?.plugins ?? [])].sort(), [
      'batch-image',
      'image-editor'
    ])
    assert.equal(macRefs.has('media-toolkit-7.1.0'), false, 'macOS 下不应静态引用 Windows media-toolkit')

    // 3. 非支持平台（linux）不产生任何静态工具引用
    const linuxRefs = linuxRegistry.resolveStaticCommonLibReferences(installedManifests)
    assert.equal(linuxRefs.size, 0, '非支持平台下 archive/document/image 不应产生静态工具引用')

    // 4. 真实离线验签落盘 + listCommonLibs + cleanCommonLibs 防 GC 误删闭环
    const commonLibsDir = path.join(winDataRoot, 'CommonLibs')
    await signAndInstallStubTool(commonLibsDir, {
      toolId: 'archive-7z-24.9.0',
      toolName: 'archive-7z',
      version: '24.9.0',
      abiMajor: 24,
      execRel: 'bin/7zz.exe',
      body: 'stub-7zz'
    })
    await signAndInstallStubTool(commonLibsDir, {
      toolId: 'qpdf-11.9.1',
      toolName: 'qpdf',
      version: '11.9.1',
      abiMajor: 11,
      execRel: 'bin/qpdf.exe',
      body: 'stub-qpdf'
    })
    await fs.writeFile(
      path.join(commonLibsDir, '.commonlibs-state.json'),
      JSON.stringify({
        schemaVersion: 1,
        tools: {
          'archive-7z-24.9.0': {
            toolId: 'archive-7z-24.9.0',
            toolName: 'archive-7z',
            version: '24.9.0',
            platformArch: 'win32-x64',
            sizeBytes: 8,
            installedAt: '2026-01-01T00:00:00.000Z',
            unreferencedSince: '2026-01-01T00:00:00.000Z'
          },
          'qpdf-11.9.1': {
            toolId: 'qpdf-11.9.1',
            toolName: 'qpdf',
            version: '11.9.1',
            platformArch: 'win32-x64',
            sizeBytes: 9,
            installedAt: '2026-01-01T00:00:00.000Z',
            unreferencedSince: '2026-01-01T00:00:00.000Z'
          }
        }
      }),
      'utf8'
    )

    const inventory = await winRegistry.listCommonLibs()
    const item7z = inventory.items.find((item) => item.toolId === 'archive-7z-24.9.0')
    const itemQpdf = inventory.items.find((item) => item.toolId === 'qpdf-11.9.1')
    assert.ok(item7z && itemQpdf, 'listCommonLibs 应返回已落盘的两个工具')
    assert.equal(item7z.status, 'ready')
    assert.equal(item7z.canManualClean, false)
    assert.deepEqual([...item7z.referencedByPlugins].sort(), ['archive-manager', 'invoice-assistant'])
    assert.equal(itemQpdf.status, 'ready')
    assert.equal(itemQpdf.canManualClean, false)
    assert.deepEqual([...itemQpdf.referencedByPlugins].sort(), ['batch-image', 'invoice-assistant', 'pdf'])

    // 即使超过 30 天，GC 与手动清理也绝不删除仍在静态引用中的工具目录
    const gcRes = await winRegistry.cleanCommonLibs({ runGc: true })
    assert.equal(gcRes.removedToolIds.includes('archive-7z-24.9.0'), false)
    assert.equal(gcRes.removedToolIds.includes('qpdf-11.9.1'), false)
    const manualRes = await winRegistry.cleanCommonLibs({ toolId: 'archive-7z-24.9.0' })
    assert.deepEqual(manualRes.removedToolIds, [], '手动清理被静态引用的工具不得删除目录')
    assert.deepEqual(manualRes.skippedToolIds, ['archive-7z-24.9.0'], '手动清理被静态引用的工具应归入 skippedToolIds')
    assert.ok(await fs.stat(path.join(commonLibsDir, 'archive-7z-24.9.0', 'bin', '7zz.exe')))
    assert.ok(await fs.stat(path.join(commonLibsDir, 'qpdf-11.9.1', 'bin', 'qpdf.exe')))
  } finally {
    await winRegistry.stop()
    await macRegistry.stop()
    await linuxRegistry.stop()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
