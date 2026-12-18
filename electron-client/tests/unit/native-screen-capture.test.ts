import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'
import {
  captureWindowsDisplaySnapshots,
  matchNativeCapturesToDisplays,
  parseWinScreenCaptureFrame,
  WIN_SCREEN_CAPTURE_MAGIC,
  type NativeCapturedDisplayRaw,
  type NativeCaptureDisplayLike,
  type NativeCaptureImageLike
} from '../../src/main/platform/windows/native-screen-capture.js'
import { createWindowsScreenClipboardAdapters } from '../../src/main/platform/windows/screen-clipboard.js'
import { resolveExistingWinHelperPath } from '../../src/main/platform/windows/win-helper-path.js'
import type { ScreenRectangle } from '../../src/main/services/screen-service.js'

/** 构造带有效 PNG 8 字节魔数的测试字节流 */
function makePngBuffer(tag: number): Buffer {
  return Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, tag & 0xFF])
}

/** 构造标准 ZCAP 二进制帧 */
function buildZcapFrame(
  headerObj: Record<string, unknown>,
  pngBuffers: readonly Buffer[]
): Buffer {
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8')
  const prefix = Buffer.alloc(8)
  prefix.write(WIN_SCREEN_CAPTURE_MAGIC, 0, 4, 'ascii')
  prefix.writeUInt32LE(headerBuf.byteLength, 4)
  return Buffer.concat([prefix, headerBuf, ...pngBuffers])
}

function makeFakeImage(width: number, height: number, empty = false): NativeCaptureImageLike {
  const self: NativeCaptureImageLike = {
    isEmpty: () => empty,
    getSize: () => ({ width, height }),
    crop: () => self,
    resize: () => self,
    toBitmap: () => Buffer.alloc(width * height * 4),
    toPNG: () => makePngBuffer(1),
    toDataURL: () => 'data:image/png;base64,iVBORw0KGgo='
  }
  return self
}

describe('Windows 原生色彩感知抓屏（native-screen-capture）', () => {
  it('正常解析双屏（HDR + SDR/ICC）ZCAP 二进制帧并零偏移提取独立 PNG', () => {
    const png1 = makePngBuffer(11)
    const png2 = makePngBuffer(22)
    const frame = buildZcapFrame(
      {
        version: 1,
        success: true,
        displays: [
          {
            deviceName: '\\\\.\\DISPLAY1',
            physicalBounds: { x: 0, y: 0, width: 3840, height: 2160 },
            pixelWidth: 3840,
            pixelHeight: 2160,
            colorMode: 'hdr',
            sdrWhiteNits: 240,
            iccConverted: false,
            captureMethod: 'dxgi-fp16',
            diag: 'DxgiOk(adapter=Intel,wantFp16=1,attempts=1)',
            pngOffset: 0,
            pngByteLength: png1.byteLength
          },
          {
            deviceName: '\\\\.\\DISPLAY2',
            physicalBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
            pixelWidth: 1920,
            pixelHeight: 1080,
            colorMode: 'sdr',
            sdrWhiteNits: 80,
            iccConverted: true,
            captureMethod: 'dxgi-bgra8',
            pngOffset: png1.byteLength,
            pngByteLength: png2.byteLength
          }
        ]
      },
      [png1, png2]
    )

    const parsed = parseWinScreenCaptureFrame(frame)
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0]!.colorMode, 'hdr')
    assert.equal(parsed[0]!.sdrWhiteNits, 240)
    assert.equal(parsed[0]!.captureMethod, 'dxgi-fp16')
    assert.equal(parsed[0]!.diag, 'DxgiOk(adapter=Intel,wantFp16=1,attempts=1)')
    assert.deepEqual(parsed[0]!.pngBuffer, png1)
    assert.equal(parsed[1]!.colorMode, 'sdr')
    assert.equal(parsed[1]!.iccConverted, true)
    assert.deepEqual(parsed[1]!.pngBuffer, png2)
  })

  it('混合 DPI 与负坐标副屏按 screenToDipRect 精确一一配对', () => {
    // 主屏 3840x2160 @ 150% -> DIP 2560x1440 (x=0)
    // 左侧副屏 1920x1080 @ 100% -> DIP 1920x1080 (x=-1920)
    const displays: NativeCaptureDisplayLike[] = [
      { id: 101, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 1.5 },
      { id: 202, bounds: { x: -1920, y: 120, width: 1920, height: 1080 }, scaleFactor: 1.0 }
    ]
    const captures: NativeCapturedDisplayRaw[] = [
      // 故意反序返回，验证按几何重叠精准配对而非按数组下标盲配
      {
        deviceName: '\\\\.\\DISPLAY2',
        physicalBounds: { x: -1920, y: 120, width: 1920, height: 1080 },
        pixelWidth: 1920,
        pixelHeight: 1080,
        colorMode: 'acm',
        sdrWhiteNits: 80,
        iccConverted: false,
        captureMethod: 'dxgi-fp16',
        pngBuffer: makePngBuffer(2)
      },
      {
        deviceName: '\\\\.\\DISPLAY1',
        physicalBounds: { x: 0, y: 0, width: 3840, height: 2160 },
        pixelWidth: 3840,
        pixelHeight: 2160,
        colorMode: 'hdr',
        sdrWhiteNits: 240,
        iccConverted: false,
        captureMethod: 'dxgi-fp16',
        pngBuffer: makePngBuffer(1)
      }
    ]

    const screenToDipRect = (r: ScreenRectangle): ScreenRectangle => {
      if (r.x === 0 && r.width === 3840) {
        return { x: 0, y: 0, width: 2560, height: 1440 }
      }
      return { ...r }
    }

    const snapshots = matchNativeCapturesToDisplays(
      displays,
      captures,
      screenToDipRect,
      (buf) => makeFakeImage(buf[11] === 1 ? 3840 : 1920, buf[11] === 1 ? 2160 : 1080)
    )

    assert.equal(snapshots.length, 2)
    assert.equal(snapshots[0]!.displayId, 101)
    assert.equal(snapshots[0]!.colorMode, 'hdr')
    assert.equal(snapshots[0]!.pixelWidth, 3840)
    assert.equal(snapshots[1]!.displayId, 202)
    assert.equal(snapshots[1]!.colorMode, 'acm')
    assert.equal(snapshots[1]!.pixelWidth, 1920)
  })

  it('破坏性异常：截断帧、错误魔数、越界偏移、伪造 PNG 魔数、缺少副屏与错配坐标均严格拒收', () => {
    // 1. 截断帧
    assert.throws(() => parseWinScreenCaptureFrame(Buffer.from('ZCA')), /truncated/i)

    // 2. 错误魔数（如侧车返回 JSON 错误）
    assert.throws(
      () => parseWinScreenCaptureFrame(Buffer.from('{"success":false,"errorCode":"CAPTURE_FAILED"}')),
      /invalid magic/i
    )

    // 3. 头部长度超出总缓冲
    const badLen = Buffer.alloc(16)
    badLen.write('ZCAP', 0, 4, 'ascii')
    badLen.writeUInt32LE(9999, 4)
    assert.throws(() => parseWinScreenCaptureFrame(badLen), /invalid header length/i)

    // 4. 越界 pngOffset / pngByteLength
    const png1 = makePngBuffer(1)
    const oobFrame = buildZcapFrame(
      {
        version: 1,
        success: true,
        displays: [
          {
            deviceName: '\\\\.\\DISPLAY1',
            physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
            pixelWidth: 1920,
            pixelHeight: 1080,
            colorMode: 'sdr',
            sdrWhiteNits: 80,
            iccConverted: false,
            captureMethod: 'dxgi-bgra8',
            pngOffset: 0,
            pngByteLength: png1.byteLength + 100
          }
        ]
      },
      [png1]
    )
    assert.throws(() => parseWinScreenCaptureFrame(oobFrame), /invalid or out of bounds/i)

    // 5. 伪造 PNG 魔数
    const badPngFrame = buildZcapFrame(
      {
        version: 1,
        success: true,
        displays: [
          {
            deviceName: '\\\\.\\DISPLAY1',
            physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
            pixelWidth: 1920,
            pixelHeight: 1080,
            colorMode: 'sdr',
            sdrWhiteNits: 80,
            iccConverted: false,
            captureMethod: 'dxgi-bgra8',
            pngOffset: 0,
            pngByteLength: 12
          }
        ]
      },
      [Buffer.from('NOT_A_PNG_12')]
    )
    assert.throws(() => parseWinScreenCaptureFrame(badPngFrame), /invalid PNG magic/i)

    // 6. 缺少副屏（native 返回数量少于 Electron）
    const displays: NativeCaptureDisplayLike[] = [
      { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
      { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }
    ]
    const singleCap: NativeCapturedDisplayRaw[] = [
      {
        deviceName: '\\\\.\\DISPLAY1',
        physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        pixelWidth: 1920,
        pixelHeight: 1080,
        colorMode: 'sdr',
        sdrWhiteNits: 80,
        iccConverted: false,
        captureMethod: 'dxgi-bgra8',
        pngBuffer: png1
      }
    ]
    assert.throws(
      () => matchNativeCapturesToDisplays(displays, singleCap, (r) => r, () => makeFakeImage(1920, 1080)),
      /fewer displays/i
    )

    // 7. 多屏完全不重叠（错配）拒收
    const misalignedCaps: NativeCapturedDisplayRaw[] = [
      singleCap[0]!,
      {
        ...singleCap[0]!,
        deviceName: '\\\\.\\DISPLAY2',
        physicalBounds: { x: 9000, y: 9000, width: 1920, height: 1080 }
      }
    ]
    assert.throws(
      () => matchNativeCapturesToDisplays(displays, misalignedCaps, (r) => r, () => makeFakeImage(1920, 1080)),
      /Unable to match/i
    )

    // 8. 空图像解码拒收
    assert.throws(
      () => matchNativeCapturesToDisplays([displays[0]!], singleCap, (r) => r, () => makeFakeImage(0, 0, true)),
      /Failed to decode/i
    )
  })

  it('非 Windows、缺失侧车或 AbortSignal 取消时表现符合契约', async () => {
    const nonWin = await captureWindowsDisplaySnapshots({ platform: 'darwin' })
    assert.equal(nonWin, undefined)

    const missingHelper = await captureWindowsDisplaySnapshots({
      platform: 'win32',
      resolveHelperPath: () => undefined
    })
    assert.equal(missingHelper, undefined)

    const ac = new AbortController()
    ac.abort()
    await assert.rejects(
      () =>
        captureWindowsDisplaySnapshots({
          platform: 'win32',
          resolveHelperPath: () => 'C:\\fake\\ztools-win-helper.exe',
          getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
          signal: ac.signal
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    )
  })

  it('Windows ScreenAdapter 在原生抓屏异常时平滑回退 desktopCapturer', async () => {
    let fallbackCalled = 0
    const fallbackImg = makeFakeImage(1920, 1080)
    const mockDisplay = {
      id: 1,
      label: 'primary',
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
      rotation: 0,
      touchSupport: 'unknown'
    } as unknown as Electron.Display

    const adapters = createWindowsScreenClipboardAdapters(
      {
        screen: {
          getCursorScreenPoint: () => ({ x: 0, y: 0 }),
          getPrimaryDisplay: () => mockDisplay,
          getAllDisplays: () => [mockDisplay],
          getDisplayNearestPoint: () => {
            throw new Error('unused')
          },
          getDisplayMatching: () => {
            throw new Error('unused')
          }
        },
        desktopCapturer: {
          getSources: async () => {
            fallbackCalled += 1
            return [{ display_id: '1', thumbnail: fallbackImg }] as unknown as Electron.DesktopCapturerSource[]
          }
        },
        nativeImage: {
          createFromBitmap: () => fallbackImg as unknown as Electron.NativeImage,
          createFromBuffer: () => fallbackImg as unknown as Electron.NativeImage
        }
      },
      {
        // 故意指向不存在的二进制，触发原生抓屏失败并验证平滑回退
        resolveHelperPath: () => 'C:\\__nonexistent_ztools_win_helper__.exe'
      }
    )

    const sources = await adapters.screen.getSources({ width: 1920, height: 1080 })
    assert.equal(fallbackCalled, 1)
    assert.equal(sources.length, 1)
    assert.equal(sources[0]!.displayId, '1')
  })

  it('真实 ztools-win-helper.exe 色彩数学自检（HDR 240nits 白点/明黄/高光/NaN）与非法请求拒收', () => {
    if (process.platform !== 'win32') return
    const helperPath = resolveExistingWinHelperPath(false)
    if (!helperPath) return

    const selfTestRes = spawnSync(helperPath, ['screen-capture'], {
      input: JSON.stringify({ selfTest: true }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000
    })
    assert.equal(selfTestRes.status, 0, `selfTest 应退出 0: ${selfTestRes.stdout} ${selfTestRes.stderr}`)
    const parsed = JSON.parse(selfTestRes.stdout.trim()) as Record<string, unknown>
    assert.equal(parsed.success, true)
    assert.equal(parsed.fp16Ok, true)
    assert.equal(parsed.whiteOk, true)
    assert.equal(parsed.yellowOk, true)
    assert.equal(parsed.hdrHighlightOk, true)
    assert.equal(parsed.negSafeOk, true)
    assert.equal(parsed.blackCheckOk, true)

    // 破坏性非法 JSON 请求必须 Fail-Fast 返回非零与 INVALID_REQUEST
    const badJsonRes = spawnSync(helperPath, ['screen-capture'], {
      input: '{invalid_json',
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000
    })
    assert.notEqual(badJsonRes.status, 0)
    const errObj = JSON.parse(badJsonRes.stdout.trim()) as Record<string, unknown>
    assert.equal(errObj.success, false)
    assert.equal(errObj.errorCode, 'INVALID_REQUEST')
  })

  it('matchNativeCapturesToDisplays 准确标记全黑与非黑采样状态（不误杀深灰画面）', () => {
    const displays: NativeCaptureDisplayLike[] = [
      { id: 1, bounds: { x: 0, y: 0, width: 100, height: 100 }, scaleFactor: 1 }
    ]
    const raw: NativeCapturedDisplayRaw[] = [
      {
        deviceName: '\\\\.\\DISPLAY1',
        physicalBounds: { x: 0, y: 0, width: 100, height: 100 },
        pixelWidth: 100,
        pixelHeight: 100,
        colorMode: 'sdr',
        sdrWhiteNits: 80,
        iccConverted: false,
        captureMethod: 'dxgi-bgra8',
        diag: 'DxgiTest',
        pngBuffer: makePngBuffer(7)
      }
    ]

    const blackSnap = matchNativeCapturesToDisplays(displays, raw, r => r, () => ({
      ...makeFakeImage(100, 100),
      toBitmap: () => Buffer.alloc(100 * 100 * 4, 0)
    }))
    assert.equal(blackSnap[0]!.allBlack, true)
    assert.equal(blackSnap[0]!.maxChannel, 0)
    assert.equal(blackSnap[0]!.diag, 'DxgiTest')

    const darkBuf = Buffer.alloc(100 * 100 * 4, 0)
    darkBuf[0] = 1
    const darkSnap = matchNativeCapturesToDisplays(displays, raw, r => r, () => ({
      ...makeFakeImage(100, 100),
      toBitmap: () => darkBuf
    }))
    assert.equal(darkSnap[0]!.allBlack, false)
    assert.equal(darkSnap[0]!.maxChannel, 1)
  })
})
