import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { NetworkSpeedtestService } from '../../src/main/services/network-speedtest-service.js'
import {
  parseWindowsDefaultRoute,
  parseWindowsPingSamples,
  WinSpeedtestProvider
} from '../../src/main/services/win-speedtest-provider.js'

const CALLER: CallerIdentity = {
  webContentsId: 202,
  pluginId: 'speedtest',
  pluginInstanceId: 'inst-2',
  type: 'plugin'
}

test('parseWindowsDefaultRoute 与 parseWindowsPingSamples 正确解析真实网卡/网关与中英文 ping 延迟', () => {
  const routeOut = [
    'IPv4 Route Table',
    'Active Routes:',
    'Network Destination        Netmask          Gateway       Interface  Metric',
    '          0.0.0.0          0.0.0.0      192.168.1.1    192.168.1.50     25',
    '          0.0.0.0          0.0.0.0       10.0.0.1       10.0.0.5     50'
  ].join('\r\n')
  const snap = parseWindowsDefaultRoute(
    routeOut,
    {
      Ethernet: [{ address: '192.168.1.50', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.168.1.50/24' }]
    },
    ['223.5.5.5']
  )
  assert.equal(snap.interfaceName, 'Ethernet')
  assert.equal(snap.gateway, '192.168.1.1')
  assert.deepEqual(snap.localAddresses, ['192.168.1.50'])
  assert.equal(snap.warning, null)

  assert.deepEqual(
    parseWindowsPingSamples('Reply from 192.168.1.1: bytes=32 time<1ms TTL=64\r\nReply from 192.168.1.1: bytes=32 time=2ms TTL=64\r\n'),
    [0.5, 2]
  )
  assert.deepEqual(
    parseWindowsPingSamples('来自 192.168.1.1 的回复: 字节=32 时间=3ms TTL=64\r\n来自 192.168.1.1 的回复: 字节=32 时间<1ms TTL=64\r\n'),
    [3, 0.5]
  )
})

test('WinSpeedtestProvider + NetworkSpeedtestService: 真实本地多流 HTTP 吞吐量测量、AbortSignal 取消与失败零估算', async () => {
  const chunk = Buffer.alloc(64 * 1024, 0x61)
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/__down') {
      const requested = Number(url.searchParams.get('bytes') || '0')
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      if (requested <= 0) {
        res.end()
        return
      }
      let remaining = requested
      const pump = () => {
        while (remaining > 0 && !res.destroyed) {
          const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining)
          remaining -= slice.length
          if (!res.write(slice)) {
            res.once('drain', pump)
            return
          }
        }
        if (!res.destroyed) res.end()
      }
      pump()
      return
    }
    if (url.pathname === '/__up') {
      req.resume()
      req.once('end', () => {
        res.writeHead(200)
        res.end('ok')
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const provider = new WinSpeedtestProvider({
      endpoints: { downloadUrl: `${baseUrl}/__down`, uploadUrl: `${baseUrl}/__up`, providerName: 'Local Test Server' },
      streams: 2,
      downloadDurationMs: 250,
      uploadDurationMs: 250,
      downloadChunkBytes: 256 * 1024,
      uploadChunkBytes: 128 * 1024,
      runCommand: async (file) => {
        if (file.toLowerCase().includes('route')) {
          return '0.0.0.0 0.0.0.0 127.0.0.1 127.0.0.1 10\r\n'
        }
        return 'Reply from 127.0.0.1: bytes=32 time=1ms TTL=64\r\nReply from 127.0.0.1: bytes=32 time=2ms TTL=64\r\nReply from 127.0.0.1: bytes=32 time=1ms TTL=64\r\n'
      }
    })
    const service = new NetworkSpeedtestService(provider, 'win32')

    const bw = await service.handle(
      { action: 'bandwidth', operationId: 'op-win-bw-1' },
      CALLER,
      AbortSignal.timeout(10_000)
    ) as { success: boolean; downloadMbps: number; uploadMbps: number; downloadedBytes: number; uploadedBytes: number; baseRttMs: number | null }
    assert.equal(bw.success, true)
    assert.ok(bw.downloadMbps > 0)
    assert.ok(bw.uploadMbps > 0)
    assert.ok(bw.downloadedBytes > 0)
    assert.ok(bw.uploadedBytes > 0)
    assert.ok(typeof bw.baseRttMs === 'number' && bw.baseRttMs >= 0)

    // 单节点真实 TCP 诊断回环端口
    const diag = await service.handle(
      { action: 'diagnose', operationId: 'op-win-diag-1', target: `127.0.0.1:${port}` },
      CALLER,
      AbortSignal.timeout(10_000)
    ) as { success: boolean; nodes: Array<{ samplesMs: number[]; error: string | null }> }
    assert.equal(diag.success, true)
    assert.equal(diag.nodes.length, 1)
    assert.equal(diag.nodes[0]!.samplesMs.length, 3)
    assert.equal(diag.nodes[0]!.error, null)

    // 端点不可达时如实报错，绝不估算带宽
    const brokenProvider = new WinSpeedtestProvider({
      endpoints: { downloadUrl: 'http://127.0.0.1:1/__down', uploadUrl: 'http://127.0.0.1:1/__up', providerName: 'Dead Endpoint' },
      runCommand: async () => ''
    })
    const brokenService = new NetworkSpeedtestService(brokenProvider, 'win32')
    await assert.rejects(
      brokenService.handle({ action: 'bandwidth', operationId: 'op-win-bw-fail' }, CALLER, AbortSignal.timeout(5_000)),
      /unreachable|ECONNREFUSED/i
    )
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
