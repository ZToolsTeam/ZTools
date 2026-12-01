import { execFile } from 'node:child_process'
import net from 'node:net'
import os from 'node:os'
import { performance } from 'node:perf_hooks'
import { parseProbeTarget, type ProbeTarget, type NetworkProbe, type NetworkSnapshot, type NetworkBandwidth } from '../../contracts/network-speedtest.js'

/** 只供宿主固定命令使用；取消时终止只读测量进程，由 execFile 回调统一收口。 */
export async function runNetworkCommand(file: string, args: string[], signal: AbortSignal, timeout = 22000): Promise<string> {
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: 'utf8', timeout, signal, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } },
      (error, stdout, stderr) => {
        if (signal.aborted) {
          reject(signal.reason ?? new Error('Network command aborted'))
          return
        }
        if (error) {
          reject(new Error(`${error.message}${stderr ? `: ${stderr.trim().slice(0, 800)}` : ''}`))
          return
        }
        resolve(stdout ?? '')
      }
    )
  })
}
export function parseNetworkQuality(raw: string, durationMs: number): NetworkBandwidth {
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('System speedtest response is not a valid object')
  const r = value as Record<string, unknown>
  if (r.error_code !== undefined && r.error_code !== 0) throw new Error(`System speedtest did not complete: ${String(r.error_domain || 'network error')} (${String(r.error_code)})`)
  const number = (key: string, optional = false): number | null => {
    if (r[key] === undefined && optional) return null
    if (typeof r[key] !== 'number' || !Number.isFinite(r[key]) || r[key] < 0) throw new Error(`System speedtest is missing a valid ${key}; no bandwidth result produced`)
    return r[key]
  }
  const download = number('dl_throughput')!, upload = number('ul_throughput')!
  if (!download || !upload || typeof r.interface_name !== 'string' || !/^[\w.:-]{1,64}$/.test(r.interface_name)) throw new Error('System speedtest did not obtain complete throughput or network interface info')
  return { downloadMbps: download / 1_000_000, uploadMbps: upload / 1_000_000, baseRttMs: number('base_rtt', true), responsivenessRpm: number('responsiveness', true),
    downloadedBytes: number('dl_bytes_transferred', true), uploadedBytes: number('ul_bytes_transferred', true), interfaceName: r.interface_name, durationMs, checkedAt: new Date().toISOString() }
}
export function parseDefaultRoute(raw: string, interfaces = os.networkInterfaces()): NetworkSnapshot {
  const iface = raw.match(/^\s*interface:\s*([\w.:-]+)\s*$/m)?.[1] ?? null
  const gateway = raw.match(/^\s*gateway:\s*(\S+)\s*$/m)?.[1]
  return { interfaceName: iface, localAddresses: iface ? (interfaces[iface] ?? []).filter(a => !a.internal).map(a => a.address) : [],
    gateway: gateway && net.isIP(gateway) ? gateway : null, warning: !iface ? 'System did not provide a default network interface' : !gateway || !net.isIP(gateway) ? 'Default route has no IP gateway; tunnel or VPN connections may not expose a probeable gateway' : null }
}
function probeFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const descriptions: Record<string, string> = { ECONNREFUSED: 'Target port is closed or refused connection', ENOTFOUND: 'Unable to resolve hostname', EHOSTUNREACH: 'Target host is unreachable', ENETUNREACH: 'Current route cannot reach target network', ETIMEDOUT: 'Connection timed out' }
  return code && descriptions[code] ? `${descriptions[code]} (${code})` : error instanceof Error ? error.message : String(error)
}
function tcpSample(target: ProbeTarget, signal: AbortSignal): Promise<{ ms: number; address: string }> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const socket = new net.Socket(), started = performance.now()
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true; clearTimeout(deadline); signal.removeEventListener('abort', cancel)
      const address = socket.remoteAddress || target.host
      socket.destroy()
      if (error) reject(error); else resolve({ ms: performance.now() - started, address })
    }
    const cancel = () => finish(new Error('Node probe cancelled'))
    const deadline = setTimeout(() => finish(new Error('Connection timed out (2s)')), 2000)
    signal.addEventListener('abort', cancel, { once: true })
    socket.once('error', finish); socket.once('connect', () => finish())
    try { socket.connect(target.port, target.host) } catch (error) { finish(error instanceof Error ? error : new Error(String(error))) }
  })
}
export async function measureTcpNode(target: ProbeTarget, signal: AbortSignal): Promise<NetworkProbe> {
  const samplesMs: number[] = []
  let error: string | null = null, address = target.host
  // 先解析并固定本次远端地址；三个计时样本使用同一地址，不把 DNS 耗时混入抖动。
  try { address = (await tcpSample(target, signal)).address }
  catch (e) { signal.throwIfAborted(); return { ...target, protocol: 'TCP', samplesMs, latencyMs: null, jitterMs: null, error: probeFailure(e) } }
  for (let attempt = 0; attempt < 3; attempt++) {
    try { const sample = await tcpSample({ ...target, host: address }, signal); address = sample.address; samplesMs.push(sample.ms) }
    catch (e) { signal.throwIfAborted(); error = probeFailure(e); break }
  }
  const latencyMs = samplesMs.length ? samplesMs.reduce((a, b) => a + b, 0) / samplesMs.length : null
  const jitterMs = samplesMs.length >= 2 ? samplesMs.slice(1).reduce((sum, value, i) => sum + Math.abs(value - samplesMs[i]!), 0) / (samplesMs.length - 1) : null
  return { ...target, protocol: 'TCP', samplesMs, latencyMs, jitterMs, error }
}
const NODES: ProbeTarget[] = [
  { host: 'www.qq.com', name: 'Tencent', group: 'domestic', port: 443 },
  { host: 'www.taobao.com', name: 'Taobao', group: 'domestic', port: 443 },
  { host: 'www.bilibili.com', name: 'Bilibili', group: 'domestic', port: 443 },
  { host: 'github.com', name: 'GitHub', group: 'global', port: 443 },
  { host: 'www.cloudflare.com', name: 'Cloudflare', group: 'global', port: 443 }
]
export interface SpeedtestProvider {
  diagnose(target: string | undefined, signal: AbortSignal): Promise<{ nodes: NetworkProbe[]; network: NetworkSnapshot; checkedAt: string }>
  bandwidth(signal: AbortSignal): Promise<NetworkBandwidth>
}
export class MacSpeedtestProvider implements SpeedtestProvider {
  async bandwidth(signal: AbortSignal) {
    const started = performance.now(), output = await runNetworkCommand('/usr/bin/networkQuality', ['-c', '-M', '15'], signal)
    return parseNetworkQuality(output, performance.now() - started)
  }
  async diagnose(target: string | undefined, signal: AbortSignal) {
    let network: NetworkSnapshot
    try { network = parseDefaultRoute(await runNetworkCommand('/sbin/route', ['-n', 'get', 'default'], signal, 3000)) }
    catch (error) { signal.throwIfAborted(); network = { interfaceName: null, localAddresses: [], gateway: null, warning: `Unable to read default route: ${String(error).slice(0, 300)}` } }
    const targets = target ? [parseProbeTarget(target)] : NODES
    const nodes = await Promise.all(targets.map(node => measureTcpNode(node, signal)))
    if (!target && network.gateway) {
      const gateway = network.gateway, samplesMs: number[] = []; let error: string | null = null
      try {
        const text = await runNetworkCommand(net.isIP(gateway) === 6 ? '/sbin/ping6' : '/sbin/ping', ['-n', '-c', '3', gateway], signal, 4000)
        for (const match of text.matchAll(/time[=<]([\d.]+)\s*ms/g)) samplesMs.push(Number(match[1]))
        if (samplesMs.length !== 3) error = `Gateway returned only ${samplesMs.length}/3 responses`
      } catch (e) { signal.throwIfAborted(); error = String(e).slice(0, 500) }
      nodes.unshift({ host: gateway, port: 0, name: 'Default Gateway', group: 'gateway', protocol: 'ICMP', samplesMs,
        latencyMs: samplesMs.length ? samplesMs.reduce((a, b) => a + b, 0) / samplesMs.length : null,
        jitterMs: samplesMs.length >= 2 ? samplesMs.slice(1).reduce((sum, v, i) => sum + Math.abs(v - samplesMs[i]!), 0) / (samplesMs.length - 1) : null, error })
    }
    return { network, nodes, checkedAt: new Date().toISOString() }
  }
}
