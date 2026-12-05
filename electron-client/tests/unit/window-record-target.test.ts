import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildActivateAndMeasureWindowScript,
  parseWin32WindowSourceHwnd,
  prepareWin32WindowRecordTarget,
  projectWindowRectToDisplayRegion,
  verifyWin32WindowSourceAlive,
  type WindowTargetDisplayLike
} from '../../src/main/platform/windows/window-record-target.js'

const DISPLAY_PRIMARY: WindowTargetDisplayLike = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  scaleFactor: 1.5
}

const DISPLAY_SECONDARY: WindowTargetDisplayLike = {
  id: 2,
  bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
  scaleFactor: 1
}

describe('window-record-target（窗口录制目标置前与边框测算）', () => {
  it('parseWin32WindowSourceHwnd：严格解析合法 window:<hwnd>:<idx> 并拒绝非法源', () => {
    assert.equal(parseWin32WindowSourceHwnd('window:132418:0'), 132418)
    assert.equal(parseWin32WindowSourceHwnd('  window:9001:1  '), 9001)
    assert.equal(parseWin32WindowSourceHwnd('screen:1:0'), undefined)
    assert.equal(parseWin32WindowSourceHwnd('window:0:0'), undefined)
    assert.equal(parseWin32WindowSourceHwnd('window:-10:0'), undefined)
    assert.equal(parseWin32WindowSourceHwnd('window:abc:0'), undefined)
    assert.equal(parseWin32WindowSourceHwnd('window:12345'), undefined)
    assert.equal(parseWin32WindowSourceHwnd(undefined), undefined)
  })

  it('projectWindowRectToDisplayRegion：按最大相交面积选屏、部分出屏 clamp，完全离屏或零尺寸返回 undefined', () => {
    // 1. 跨双屏但主体位于副屏 -> 选副屏并裁切至副屏可视范围
    const region = projectWindowRectToDisplayRegion(
      { x: 1850, y: 120, width: 900, height: 600 },
      [DISPLAY_PRIMARY, DISPLAY_SECONDARY],
      DISPLAY_PRIMARY
    )
    assert.deepEqual(region, {
      displayId: '2',
      scaleFactor: 1,
      localRect: { x: 0, y: 120, width: 830, height: 600 },
      globalRect: { x: 1920, y: 120, width: 830, height: 600 }
    })

    // 2. 主屏部分超出上/左边界（如最大化外边距略微溢出）-> 安全裁切至 (0,0) 内
    const clipped = projectWindowRectToDisplayRegion(
      { x: -8, y: -8, width: 1936, height: 1096 },
      [DISPLAY_PRIMARY],
      DISPLAY_PRIMARY
    )
    assert.deepEqual(clipped, {
      displayId: '1',
      scaleFactor: 1.5,
      localRect: { x: 0, y: 0, width: 1920, height: 1080 },
      globalRect: { x: 0, y: 0, width: 1920, height: 1080 }
    })

    // 3. 完全离屏、最小化 (-32000,-32000) 或尺寸非法 -> 返回 undefined
    assert.equal(
      projectWindowRectToDisplayRegion({ x: -32000, y: -32000, width: 200, height: 100 }, [DISPLAY_PRIMARY]),
      undefined
    )
    assert.equal(
      projectWindowRectToDisplayRegion({ x: 100, y: 100, width: 1, height: 500 }, [DISPLAY_PRIMARY]),
      undefined
    )
    assert.equal(
      projectWindowRectToDisplayRegion({ x: 100, y: 100, width: 500, height: 500 }, []),
      undefined
    )
  })

  it('buildActivateAndMeasureWindowScript：仅最小化时 SW_RESTORE、优先 DWMWA_EXTENDED_FRAME_BOUNDS、拒绝非法 HWND', () => {
    const script = buildActivateAndMeasureWindowScript(132418)
    assert.match(script, /if \(wasIconic\)\s*\{\s*ShowWindow\(hWnd, SW_RESTORE\)/)
    assert.match(script, /DWMWA_EXTENDED_FRAME_BOUNDS/)
    assert.match(script, /SetForegroundWindow\(hWnd\)/)
    assert.match(script, /ActivateAndMeasure\(132418\)/)
    assert.throws(() => buildActivateAndMeasureWindowScript(0), /Invalid Win32 HWND/)
    assert.throws(() => buildActivateAndMeasureWindowScript(-5), /Invalid Win32 HWND/)
  })

  it('prepareWin32WindowRecordTarget：成功激活并经混合 DPI 换算返回边框，覆盖非 Win32 / 销毁 / 最小化 / 畸形 JSON / 取消异常分支', async () => {
    const controller = new AbortController()
    let receivedScript = ''
    const result = await prepareWin32WindowRecordTarget('window:4200:0', controller.signal, {
      platform: 'win32',
      runPowerShell: async (script) => {
        receivedScript = script
        return JSON.stringify({
          alive: true,
          activated: true,
          iconic: false,
          left: 150,
          top: 90,
          right: 1650,
          bottom: 1090
        })
      },
      toDipRect: (physical) => ({
        x: Math.round(physical.x / 1.5),
        y: Math.round(physical.y / 1.5),
        width: Math.round(physical.width / 1.5),
        height: Math.round(physical.height / 1.5)
      }),
      getAllDisplays: () => [DISPLAY_PRIMARY, DISPLAY_SECONDARY],
      getPrimaryDisplay: () => DISPLAY_PRIMARY
    })

    assert.match(receivedScript, /ActivateAndMeasure\(4200\)/)
    assert.deepEqual(result, {
      displayId: '1',
      scaleFactor: 1.5,
      localRect: { x: 100, y: 60, width: 1000, height: 667 },
      globalRect: { x: 100, y: 60, width: 1000, height: 667 }
    })

    // 非 Windows 平台绝不触发 PowerShell
    let psCalledOnMac = false
    const macRes = await prepareWin32WindowRecordTarget('window:4200:0', controller.signal, {
      platform: 'darwin',
      runPowerShell: async () => {
        psCalledOnMac = true
        return '{}'
      }
    })
    assert.equal(macRes, undefined)
    assert.equal(psCalledOnMac, false)

    // 目标窗口已销毁或仍处于最小化
    for (const payload of [
      { alive: false },
      { alive: true, iconic: true, left: 0, top: 0, right: 800, bottom: 600 },
      { alive: true, iconic: false, left: 100, top: 100, right: 100, bottom: 100 }
    ]) {
      const bad = await prepareWin32WindowRecordTarget('window:4200:0', controller.signal, {
        platform: 'win32',
        runPowerShell: async () => JSON.stringify(payload),
        getAllDisplays: () => [DISPLAY_PRIMARY]
      })
      assert.equal(bad, undefined)
    }

    // 畸形 JSON 安全降级返回 undefined
    const malformed = await prepareWin32WindowRecordTarget('window:4200:0', controller.signal, {
      platform: 'win32',
      runPowerShell: async () => 'NOT_JSON',
      getAllDisplays: () => [DISPLAY_PRIMARY]
    })
    assert.equal(malformed, undefined)

    // 已取消信号不触发 PowerShell
    const aborted = new AbortController()
    aborted.abort()
    let psCalledAfterAbort = false
    const cancelledRes = await prepareWin32WindowRecordTarget('window:4200:0', aborted.signal, {
      platform: 'win32',
      runPowerShell: async () => {
        psCalledAfterAbort = true
        return '{}'
      }
    })
    assert.equal(cancelledRes, undefined)
    assert.equal(psCalledAfterAbort, false)
  })

  it('prepareWin32WindowRecordTarget：优先调用原生 ztools-win-helper 跳过 PowerShell，销毁直接返回且故障可回退', async () => {
    const controller = new AbortController()
    let helperCalls = 0
    let helperActivateArg: boolean | undefined
    let psCalls = 0

    // 1. 原生 helper 可用且成功 -> 绝不调用 PowerShell
    const nativeRes = await prepareWin32WindowRecordTarget('window:7788:0', controller.signal, {
      platform: 'win32',
      resolveWinHelperPath: () => 'C:\\ztools\\ztools-win-helper.exe',
      runWinHelper: async (_exe, hwnd, activate) => {
        helperCalls += 1
        helperActivateArg = activate
        assert.equal(hwnd, 7788)
        return JSON.stringify({
          alive: true,
          activated: true,
          iconic: false,
          left: 300,
          top: 150,
          right: 1800,
          bottom: 1050
        })
      },
      runPowerShell: async () => {
        psCalls += 1
        return '{}'
      },
      toDipRect: (physical) => ({
        x: Math.round(physical.x / 1.5),
        y: Math.round(physical.y / 1.5),
        width: Math.round(physical.width / 1.5),
        height: Math.round(physical.height / 1.5)
      }),
      getAllDisplays: () => [DISPLAY_PRIMARY],
      getPrimaryDisplay: () => DISPLAY_PRIMARY
    })
    assert.equal(helperCalls, 1)
    assert.equal(helperActivateArg, true)
    assert.equal(psCalls, 0, '原生侧车成功时严禁再触发 PowerShell')
    assert.deepEqual(nativeRes, {
      displayId: '1',
      scaleFactor: 1.5,
      localRect: { x: 200, y: 100, width: 1000, height: 600 },
      globalRect: { x: 200, y: 100, width: 1000, height: 600 }
    })

    // 2. 原生 helper 明确判定窗口已销毁（alive: false）-> 直接返回 undefined，绝不浪费时间回退 PowerShell
    const deadRes = await prepareWin32WindowRecordTarget('window:7788:0', controller.signal, {
      platform: 'win32',
      resolveWinHelperPath: () => 'C:\\ztools\\ztools-win-helper.exe',
      runWinHelper: async () => JSON.stringify({ alive: false }),
      runPowerShell: async () => {
        psCalls += 1
        return '{}'
      },
      getAllDisplays: () => [DISPLAY_PRIMARY]
    })
    assert.equal(deadRes, undefined)
    assert.equal(psCalls, 0, '原生侧车已明确窗口不存在时不得再回退 PowerShell')

    // 3. 原生 helper 执行异常 -> 平滑回退 PowerShell
    const fallbackRes = await prepareWin32WindowRecordTarget('window:7788:0', controller.signal, {
      platform: 'win32',
      resolveWinHelperPath: () => 'C:\\ztools\\ztools-win-helper.exe',
      runWinHelper: async () => {
        throw new Error('helper crashed')
      },
      runPowerShell: async () => {
        psCalls += 1
        return JSON.stringify({
          alive: true,
          activated: true,
          iconic: false,
          left: 0,
          top: 0,
          right: 1200,
          bottom: 900
        })
      },
      toDipRect: (physical) => physical,
      getAllDisplays: () => [DISPLAY_PRIMARY],
      getPrimaryDisplay: () => DISPLAY_PRIMARY
    })
    assert.equal(psCalls, 1)
    assert.deepEqual(fallbackRes?.localRect, { x: 0, y: 0, width: 1200, height: 900 })
  })

  it('verifyWin32WindowSourceAlive：原生只读验活（activate=false）及缺失/异常/非 Win32 返回 undefined 供上层回退', async () => {
    const controller = new AbortController()
    let seenActivate: boolean | undefined

    const alive = await verifyWin32WindowSourceAlive('window:9002:0', controller.signal, {
      platform: 'win32',
      resolveWinHelperPath: () => 'C:\\ztools\\ztools-win-helper.exe',
      runWinHelper: async (_exe, hwnd, activate) => {
        assert.equal(hwnd, 9002)
        seenActivate = activate
        return JSON.stringify({ alive: true, iconic: false })
      }
    })
    assert.equal(alive, true)
    assert.equal(seenActivate, false, '验活调用不得激活抢焦点')

    const dead = await verifyWin32WindowSourceAlive('window:9002:0', controller.signal, {
      platform: 'win32',
      resolveWinHelperPath: () => 'C:\\ztools\\ztools-win-helper.exe',
      runWinHelper: async () => JSON.stringify({ alive: false })
    })
    assert.equal(dead, false)

    // 原生缺失、异常、非 Win32、非窗口 sourceId 均返回 undefined（由调用方回退 desktopCapturer）
    assert.equal(
      await verifyWin32WindowSourceAlive('window:9002:0', controller.signal, {
        platform: 'win32',
        resolveWinHelperPath: () => undefined
      }),
      undefined
    )
    assert.equal(
      await verifyWin32WindowSourceAlive('window:9002:0', controller.signal, {
        platform: 'win32',
        resolveWinHelperPath: () => 'C:\\ztools\\ztools-win-helper.exe',
        runWinHelper: async () => {
          throw new Error('spawn ENOENT')
        }
      }),
      undefined
    )
    assert.equal(
      await verifyWin32WindowSourceAlive('window:9002:0', controller.signal, {
        platform: 'darwin',
        resolveWinHelperPath: () => 'C:\\ztools\\ztools-win-helper.exe'
      }),
      undefined
    )
    assert.equal(
      await verifyWin32WindowSourceAlive('screen:1:0', controller.signal, {
        platform: 'win32',
        resolveWinHelperPath: () => 'C:\\ztools\\ztools-win-helper.exe'
      }),
      undefined
    )
  })
})
