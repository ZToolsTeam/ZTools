import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { execFile } from 'node:child_process'
import {
  parseProbeTarget,
  type NetworkBandwidth,
  type NetworkProbe,
  type NetworkSnapshot,
  type ProbeTarget
} from '../../contracts/network-speedtest.js'
import { measureTcpNode, type SpeedtestProvider } from './network-speedtest-provider.js'

/**
 * Windows 纯 Node 真实测速端点默认配置与边界声明：
 * - 默认端点采用 Cloudflare Speed 公开测速接口（https://speed.cloudflare.com/__down 与 /__up），
 *   仅用于按用户显式触发执行真实 HTTP/HTTPS 吞吐量测量，不在后台静默轮询。
 * - 支持通过构造器参数 `endpoints` 或环境变量
 *   `ZTOOLS_SPEEDTEST_DOWNLOAD_URL` / `ZTOOLS_SPEEDTEST_UPLOAD_URL` 覆写为企业内网或自定义测速节点。
 * - 任何网络失败均如实抛错，严禁按延迟估算带宽。
 */
export interface WinSpeedtestEndpoints {
  downloadUrl: string
  uploadUrl: string
  providerName: string
  termsNotice: string
}

export const DEFAULT_WIN_SPEEDTEST_ENDPOINTS: WinSpeedtestEndpoints = {
  downloadUrl: 'https://speed.cloudflare.com/__down',
  uploadUrl: 'https://speed.cloudflare.com/__up',
  providerName: 'Cloudflare Speed (speed.cloudflare.com)',
  termsNotice: 'Public Cloudflare Speed measurement endpoints; overridable via ZTOOLS_SPEEDTEST_DOWNLOAD_URL / ZTOOLS_SPEEDTEST_UPLOAD_URL'
}

export type WinSpeedtestCommandRunner = (
  file: string,
  args: string[],
  signal: AbortSignal,
  timeoutMs?: number
) => Promise<string>

export interface WinSpeedtestProviderOptions {
  endpoints?: Partial<WinSpeedtestEndpoints>
  streams?: number
  downloadDurationMs?: number
  uploadDurationMs?: number
  downloadChunkBytes?: number
  uploadChunkBytes?: number
  runCommand?: WinSpeedtestCommandRunner
  networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>
  dnsServers?: () => string[]
}

const PRESET_NODES: ProbeTarget[] = [
  { host: 'www.qq.com', name: 'Tencent', group: 'domestic', port: 443 },
  { host: 'www.taobao.com', name: 'Taobao', group: 'domestic', port: 443 },
  { host: 'www.bilibili.com', name: 'Bilibili', group: 'domestic', port: 443 },
  { host: 'github.com', name: 'GitHub', group: 'global', port: 443 },
  { host: 'www.cloudflare.com', name: 'Cloudflare', group: 'global', port: 443 }
]

async function runWinNetworkCmd(
  file: string,
  args: string[],
  signal: AbortSignal,
  timeoutMs = 5_000
): Promise<string> {
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    // 由 execFile 回调统一收口，避免与 child.once('close') 产生竞态
    execFile(
      file,
      args,
      { encoding: 'utf8', timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (signal.aborted) {
          reject(signal.reason ?? new Error('Network command aborted'))
          return
        }
        const output = stdout ?? ''
        if (error) {
          const detail = (stderr || output).trim().slice(0, 600)
          reject(new Error(detail ? `${error.message}: ${detail}` : error.message))
          return
        }
        resolve(output)
      }
    )
  })
}

/** 解析 Windows `route print 0.0.0.0` 输出获取默认网关与本地接口 IP */
export function parseWindowsDefaultRoute(
  routeOutput: string,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
  dnsServers: string[] = dns.getServers()
): NetworkSnapshot {
  const candidates: Array<{ gateway: string; localIp: string; metric: number }> = []
  for (const line of routeOutput.split(/\r?\n/)) {
    const match = /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\S+)\s+(\S+)\s+(\d+)\s*$/.exec(line)
    if (!match) continue
    const gateway = match[1]!
    const localIp = match[2]!
    const metric = Number(match[3]!)
    if (net.isIP(localIp) && Number.isFinite(metric)) {
      candidates.push({ gateway, localIp, metric })
    }
  }
  candidates.sort((a, b) => a.metric - b.metric)
  const primary = candidates[0]

  let interfaceName: string | null = null
  let localAddresses: string[] = []
  if (primary) {
    for (const [name, list] of Object.entries(interfaces)) {
      if (!list) continue
      if (list.some((addr) => !addr.internal && addr.address === primary.localIp)) {
        interfaceName = name
        localAddresses = list.filter((addr) => !addr.internal).map((addr) => addr.address)
        break
      }
    }
  }

  // 若未能通过 route 精确匹配网卡，按第一个活跃非内网网卡回填接口信息
  if (!interfaceName) {
    for (const [name, list] of Object.entries(interfaces)) {
      if (!list) continue
      const external = list.filter((addr) => !addr.internal)
      if (external.length > 0) {
        interfaceName = name
        localAddresses = external.map((addr) => addr.address)
        break
      }
    }
  }

  const gateway = primary && net.isIP(primary.gateway) ? primary.gateway : null
  const warnings: string[] = []
  if (!interfaceName) {
    warnings.push('No active non-loopback network interface detected')
  }
  if (!gateway) {
    warnings.push('Default IPv4 gateway not found; VPN or tunnel adapters may hide gateway IP')
  }
  if (dnsServers.length === 0) {
    warnings.push('No system DNS server configured')
  }

  return {
    interfaceName,
    localAddresses,
    gateway,
    warning: warnings.length > 0 ? warnings.join('; ') : null
  }
}

/** 兼容中英文 Windows ping 输出的延迟解析 */
export function parseWindowsPingSamples(raw: string): number[] {
  const samples: number[] = []
  const regex = /(?:time|时间)\s*([=<])\s*(\d+(?:\.\d+)?)\s*ms/gi
  for (const match of raw.matchAll(regex)) {
    const comparator = match[1]
    const numeric = Number(match[2])
    if (Number.isFinite(numeric) && numeric >= 0) {
      samples.push(comparator === '<' && numeric === 1 ? 0.5 : numeric)
    }
  }
  return samples
}

function sanitizeInterfaceLabel(raw: string | null): string {
  if (!raw) return 'win-net'
  const cleaned = raw.replace(/[^\w.:-]/g, '_').slice(0, 64)
  return cleaned || 'win-net'
}

function parseValidatedEndpoint(rawUrl: string): URL {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported speedtest endpoint protocol: ${parsed.protocol}`)
  }
  return parsed
}

function requestSingleRtt(endpoint: URL, signal: AbortSignal, timeoutMs = 3_000): Promise<number> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const client = endpoint.protocol === 'https:' ? https : http
    const probeUrl = new URL(endpoint.toString())
    if (!probeUrl.searchParams.has('bytes')) {
      probeUrl.searchParams.set('bytes', '0')
    }
    const started = performance.now()
    let settled = false
    const req = client.request(
      probeUrl,
      { method: 'GET', headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'ZTools-Speedtest/1.0' } },
      (res) => {
        res.resume()
        res.once('end', () => {
          if (settled) return
          settled = true
          cleanup()
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`Speedtest probe HTTP ${res.statusCode ?? 'unknown'}`))
          } else {
            resolve(performance.now() - started)
          }
        })
        res.once('error', (err) => fail(err))
      }
    )
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      req.destroy()
      reject(err)
    }
    const onAbort = () => fail(new Error('Speedtest RTT probe cancelled'))
    const timer = setTimeout(() => fail(new Error('Speedtest RTT probe timed out')), timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    req.once('error', (err) => fail(err))
    req.end()
  })
}

function downloadSingleChunk(
  endpoint: URL,
  chunkBytes: number,
  signal: AbortSignal,
  deadlineMs: number,
  onBytes: (n: number) => void
): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const remaining = deadlineMs - performance.now()
    if (remaining <= 50) {
      resolve()
      return
    }
    const client = endpoint.protocol === 'https:' ? https : http
    const targetUrl = new URL(endpoint.toString())
    targetUrl.searchParams.set('bytes', String(chunkBytes))
    let settled = false
    const req = client.request(
      targetUrl,
      { method: 'GET', headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'ZTools-Speedtest/1.0' } },
      (res) => {
        if ((res.statusCode ?? 500) >= 400) {
          res.resume()
          finish(new Error(`Download endpoint returned HTTP ${res.statusCode ?? 'unknown'}`))
          return
        }
        res.on('data', (chunk: Buffer) => {
          onBytes(chunk.length)
          if (performance.now() >= deadlineMs) {
            req.destroy()
            finish()
          }
        })
        res.once('end', () => finish())
        res.once('error', (err) => finish(err))
      }
    )
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) {
        req.destroy()
        reject(err)
      } else {
        resolve()
      }
    }
    const onAbort = () => finish(new Error('Download speedtest cancelled'))
    const timer = setTimeout(() => {
      req.destroy()
      finish()
    }, Math.max(100, Math.ceil(remaining)))
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    req.once('error', (err) => {
      // 超时主动 destroy 产生的 ECONNRESET 不应算失败
      if (settled || performance.now() >= deadlineMs) finish()
      else finish(err)
    })
    req.end()
  })
}

function uploadSingleChunk(
  endpoint: URL,
  payload: Buffer,
  signal: AbortSignal,
  deadlineMs: number,
  onBytes: (n: number) => void
): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const remaining = deadlineMs - performance.now()
    if (remaining <= 50) {
      resolve()
      return
    }
    const client = endpoint.protocol === 'https:' ? https : http
    let settled = false
    const req = client.request(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(payload.length),
          'Cache-Control': 'no-cache',
          'User-Agent': 'ZTools-Speedtest/1.0'
        }
      },
      (res) => {
        res.resume()
        res.once('end', () => {
          if ((res.statusCode ?? 500) >= 400) {
            finish(new Error(`Upload endpoint returned HTTP ${res.statusCode ?? 'unknown'}`))
          } else {
            onBytes(payload.length)
            finish()
          }
        })
        res.once('error', (err) => finish(err))
      }
    )
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) {
        req.destroy()
        reject(err)
      } else {
        resolve()
      }
    }
    const onAbort = () => finish(new Error('Upload speedtest cancelled'))
    const timer = setTimeout(() => {
      req.destroy()
      finish()
    }, Math.max(100, Math.ceil(remaining)))
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    req.once('error', (err) => {
      if (settled || performance.now() >= deadlineMs) finish()
      else finish(err)
    })
    req.end(payload)
  })
}

export class WinSpeedtestProvider implements SpeedtestProvider {
  readonly #endpoints: WinSpeedtestEndpoints
  readonly #streams: number
  readonly #downloadDurationMs: number
  readonly #uploadDurationMs: number
  readonly #downloadChunkBytes: number
  readonly #uploadChunkBytes: number
  readonly #runCommand: WinSpeedtestCommandRunner
  readonly #networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>
  readonly #dnsServers: () => string[]

  constructor(options: WinSpeedtestProviderOptions = {}) {
    this.#endpoints = {
      downloadUrl:
        options.endpoints?.downloadUrl ??
        process.env.ZTOOLS_SPEEDTEST_DOWNLOAD_URL ??
        DEFAULT_WIN_SPEEDTEST_ENDPOINTS.downloadUrl,
      uploadUrl:
        options.endpoints?.uploadUrl ??
        process.env.ZTOOLS_SPEEDTEST_UPLOAD_URL ??
        DEFAULT_WIN_SPEEDTEST_ENDPOINTS.uploadUrl,
      providerName:
        options.endpoints?.providerName ?? DEFAULT_WIN_SPEEDTEST_ENDPOINTS.providerName,
      termsNotice:
        options.endpoints?.termsNotice ?? DEFAULT_WIN_SPEEDTEST_ENDPOINTS.termsNotice
    }
    this.#streams = Math.min(8, Math.max(1, options.streams ?? 4))
    this.#downloadDurationMs = options.downloadDurationMs ?? 6_000
    this.#uploadDurationMs = options.uploadDurationMs ?? 6_000
    this.#downloadChunkBytes = options.downloadChunkBytes ?? 8 * 1024 * 1024
    this.#uploadChunkBytes = options.uploadChunkBytes ?? 1024 * 1024
    this.#runCommand = options.runCommand ?? runWinNetworkCmd
    this.#networkInterfaces = options.networkInterfaces ?? os.networkInterfaces
    this.#dnsServers = options.dnsServers ?? dns.getServers
  }

  get endpoints(): WinSpeedtestEndpoints {
    return { ...this.#endpoints }
  }

  async #detectNetwork(signal: AbortSignal): Promise<NetworkSnapshot> {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    const routeExe = path.join(systemRoot, 'System32', 'route.exe')
    try {
      const output = await this.#runCommand(routeExe, ['print', '0.0.0.0'], signal, 3_000)
      return parseWindowsDefaultRoute(output, this.#networkInterfaces(), this.#dnsServers())
    } catch (error) {
      signal.throwIfAborted()
      const fallback = parseWindowsDefaultRoute('', this.#networkInterfaces(), this.#dnsServers())
      return {
        ...fallback,
        warning: `Unable to read Windows default route: ${String(error).slice(0, 300)}`
      }
    }
  }

  async diagnose(
    target: string | undefined,
    signal: AbortSignal
  ): Promise<{ nodes: NetworkProbe[]; network: NetworkSnapshot; checkedAt: string }> {
    const network = await this.#detectNetwork(signal)
    const targets = target ? [parseProbeTarget(target)] : PRESET_NODES
    const nodes = await Promise.all(targets.map((node) => measureTcpNode(node, signal)))

    if (!target && network.gateway) {
      const gateway = network.gateway
      const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
      const pingExe = path.join(systemRoot, 'System32', 'PING.EXE')
      let samplesMs: number[] = []
      let error: string | null = null
      try {
        const pingArgs = net.isIP(gateway) === 6
          ? ['-6', '-n', '3', '-w', '1500', gateway]
          : ['-4', '-n', '3', '-w', '1500', gateway]
        const raw = await this.#runCommand(pingExe, pingArgs, signal, 5_000)
        samplesMs = parseWindowsPingSamples(raw)
        if (samplesMs.length < 3) {
          error = `Gateway returned only ${samplesMs.length}/3 responses`
        }
      } catch (err) {
        signal.throwIfAborted()
        error = String(err).slice(0, 500)
      }
      const latencyMs = samplesMs.length > 0
        ? samplesMs.reduce((sum, val) => sum + val, 0) / samplesMs.length
        : null
      const jitterMs = samplesMs.length >= 2
        ? samplesMs.slice(1).reduce((sum, val, idx) => sum + Math.abs(val - samplesMs[idx]!), 0) / (samplesMs.length - 1)
        : null
      nodes.unshift({
        host: gateway,
        port: 0,
        name: 'Default Gateway',
        group: 'gateway',
        protocol: 'ICMP',
        samplesMs,
        latencyMs,
        jitterMs,
        error
      })
    }

    return { network, nodes, checkedAt: new Date().toISOString() }
  }

  async bandwidth(signal: AbortSignal): Promise<NetworkBandwidth> {
    signal.throwIfAborted()
    const downloadEndpoint = parseValidatedEndpoint(this.#endpoints.downloadUrl)
    const uploadEndpoint = parseValidatedEndpoint(this.#endpoints.uploadUrl)
    const overallStarted = performance.now()

    const network = await this.#detectNetwork(signal)
    const interfaceName = sanitizeInterfaceLabel(network.interfaceName)

    // 1. 测量空闲基线 RTT（3 次探针取均值）
    const baseRttSamples: number[] = []
    for (let i = 0; i < 3; i++) {
      try {
        baseRttSamples.push(await requestSingleRtt(downloadEndpoint, signal, 3_000))
      } catch (error) {
        signal.throwIfAborted()
        if (i === 0 && baseRttSamples.length === 0) {
          throw new Error(
            `Speedtest endpoint (${this.#endpoints.providerName}) unreachable: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }
    const baseRttMs = baseRttSamples.length > 0
      ? baseRttSamples.reduce((a, b) => a + b, 0) / baseRttSamples.length
      : null

    // 2. 多流并发 HTTPS 真实下行吞吐测量 + 并发负载 RTT 采样
    let downloadedBytes = 0
    const loadedRtts: number[] = []
    const dlStarted = performance.now()
    const dlDeadline = dlStarted + this.#downloadDurationMs
    const dlErrors: string[] = []

    const dlWorkers = Array.from({ length: this.#streams }, async () => {
      while (!signal.aborted && performance.now() < dlDeadline) {
        try {
          await downloadSingleChunk(downloadEndpoint, this.#downloadChunkBytes, signal, dlDeadline, (n) => {
            downloadedBytes += n
          })
        } catch (error) {
          if (signal.aborted) return
          dlErrors.push(error instanceof Error ? error.message : String(error))
          break
        }
      }
    })

    const loadedRttWorker = (async () => {
      for (let i = 0; i < 3 && !signal.aborted && performance.now() < dlDeadline; i++) {
        try {
          loadedRtts.push(await requestSingleRtt(downloadEndpoint, signal, 2_000))
        } catch (error) {
          if (signal.aborted) return
          console.warn('[win-speedtest] 负载延迟探测单次失败:', error instanceof Error ? error.message : String(error))
        }
      }
    })()

    await Promise.all([...dlWorkers, loadedRttWorker])
    signal.throwIfAborted()
    const dlElapsedSec = Math.max((performance.now() - dlStarted) / 1_000, 0.001)
    if (downloadedBytes <= 0) {
      throw new Error(
        `Download throughput test failed (${this.#endpoints.providerName}): ${dlErrors[0] || 'no bytes received'}`
      )
    }
    const downloadMbps = (downloadedBytes * 8) / (dlElapsedSec * 1_000_000)

    // 3. 多流并发 HTTPS 真实上行吞吐测量
    const uploadBuffer = Buffer.alloc(this.#uploadChunkBytes, 0x5a)
    let uploadedBytes = 0
    const ulStarted = performance.now()
    const ulDeadline = ulStarted + this.#uploadDurationMs
    const ulErrors: string[] = []

    const ulWorkers = Array.from({ length: this.#streams }, async () => {
      while (!signal.aborted && performance.now() < ulDeadline) {
        try {
          await uploadSingleChunk(uploadEndpoint, uploadBuffer, signal, ulDeadline, (n) => {
            uploadedBytes += n
          })
        } catch (error) {
          if (signal.aborted) return
          ulErrors.push(error instanceof Error ? error.message : String(error))
          break
        }
      }
    })

    await Promise.all(ulWorkers)
    signal.throwIfAborted()
    const ulElapsedSec = Math.max((performance.now() - ulStarted) / 1_000, 0.001)
    if (uploadedBytes <= 0) {
      throw new Error(
        `Upload throughput test failed (${this.#endpoints.providerName}): ${ulErrors[0] || 'no bytes confirmed'}`
      )
    }
    const uploadMbps = (uploadedBytes * 8) / (ulElapsedSec * 1_000_000)

    const responsivenessRpm = loadedRtts.length > 0
      ? 60_000 / (loadedRtts.reduce((a, b) => a + b, 0) / loadedRtts.length)
      : null

    return {
      downloadMbps,
      uploadMbps,
      baseRttMs,
      responsivenessRpm,
      downloadedBytes,
      uploadedBytes,
      interfaceName,
      durationMs: Math.max(1, performance.now() - overallStarted),
      checkedAt: new Date().toISOString()
    }
  }
}
