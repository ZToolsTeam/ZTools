import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import {
  validateNetworkAdapterRequest,
  type NetworkAdapterInfo,
  type NetworkAdapterRequest
} from '../../contracts/network-adapter.js'
import { runCommand, runPowerShell } from './host-plugins/shared-utils.js'
import { WinDnsNetworkProvider, type WinDnsElevatedWriteHook } from './win-dns-network-provider.js'

export interface NetworkAdapterServiceOptions {
  dnsProvider?: WinDnsNetworkProvider
  elevatedWriter?: WinDnsElevatedWriteHook
  runCommand?: typeof runCommand
  runPowerShell?: typeof runPowerShell
  platform?: NodeJS.Platform
}

function parseLinkSpeedMbps(linkSpeed: unknown): number {
  if (typeof linkSpeed === 'number' && Number.isFinite(linkSpeed)) return Math.max(0, linkSpeed)
  const raw = String(linkSpeed ?? '').trim()
  if (!raw) return 0
  const m = raw.match(/([\d.]+)\s*(gbps|mbps|kbps|bps)/i)
  if (m?.[1] && m[2]) {
    const val = parseFloat(m[1])
    const unit = m[2].toLowerCase()
    if (unit === 'gbps') return Math.round(val * 1000)
    if (unit === 'mbps') return Math.round(val)
    if (unit === 'kbps') return val > 0 ? Math.max(1, Math.round(val / 1000)) : 0
    if (unit === 'bps') return val > 0 ? Math.max(1, Math.round(val / 1_000_000)) : 0
  }
  const num = Number(raw)
  return Number.isFinite(num) && num > 0 ? num : 0
}

function prefixLengthToNetmask(prefix: number | null): string {
  if (prefix === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return ''
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return [24, 16, 8, 0].map(shift => (mask >>> shift) & 255).join('.')
}

function parseDnsServers(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map(v => String(v ?? '').trim()).filter(Boolean)
  }
  if (typeof raw === 'string') {
    return raw.split(/[,;\s]+/).map(v => v.trim()).filter(Boolean)
  }
  return []
}

/**
 * Windows 网卡查询脚本：
 * Get-NetAdapter 失败必须报错，绝不回退编造假数据；单块未连接网卡无 IP 配置属正常现象，字段如实留空或 null。
 */
const LIST_WIN_ADAPTERS_PS = String.raw`
$ErrorActionPreference = 'Stop'
$netAdapters = @(Get-NetAdapter -ErrorAction Stop)
$list = @($netAdapters | ForEach-Object {
  $ifIndex = $_.ifIndex
  $ipInfo = Get-NetIPConfiguration -InterfaceIndex $ifIndex -ErrorAction SilentlyContinue
  $ipIface = Get-NetIPInterface -InterfaceIndex $ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue
  $ipv4Obj = $ipInfo.IPv4Address | Select-Object -First 1
  $ipv4 = if ($ipv4Obj) { [string]$ipv4Obj.IPAddress } else { '' }
  $prefix = if ($ipv4Obj -and $null -ne $ipv4Obj.PrefixLength) { [int]$ipv4Obj.PrefixLength } else { $null }
  $ipv6Obj = $ipInfo.IPv6Address | Where-Object { $_.IPAddress -notlike 'fe80:*' } | Select-Object -First 1
  if (-not $ipv6Obj) { $ipv6Obj = $ipInfo.IPv6Address | Select-Object -First 1 }
  $ipv6 = if ($ipv6Obj) { [string]$ipv6Obj.IPAddress } else { '' }
  $gw = ($ipInfo.IPv4DefaultGateway | Select-Object -First 1).NextHop
  $dnsList = @($ipInfo.DnsServer | Where-Object { $_.AddressFamily -eq 2 } | ForEach-Object { $_.ServerAddresses } | Where-Object { $_ })
  $dhcpEnabled = if ($ipIface) { $ipIface.Dhcp -eq 'Enabled' } else { $null }
  $mtu = if ($ipIface -and $null -ne $ipIface.NlMtu -and [int]$ipIface.NlMtu -gt 0) { [int]$ipIface.NlMtu } else { $null }
  [PSCustomObject]@{
    id = [string]$_.Name
    name = [string]$_.Name
    description = [string]$_.InterfaceDescription
    status = [string]$_.Status
    mac = [string]$_.MacAddress
    linkSpeed = [string]$_.LinkSpeed
    ipv4 = $ipv4
    ipv6 = $ipv6
    prefixLength = $prefix
    gateway = if ($gw) { [string]$gw } else { '' }
    dns = $dnsList -join ', '
    dnsServers = $dnsList
    dhcpEnabled = $dhcpEnabled
    mtu = $mtu
  }
})
ConvertTo-Json -InputObject $list -Compress -Depth 4
`

export class NetworkAdapterService {
  readonly #dnsProvider: WinDnsNetworkProvider
  readonly #runPs: typeof runPowerShell
  readonly #platform: NodeJS.Platform
  #stopped = false

  constructor(options: NetworkAdapterServiceOptions = {}) {
    this.#platform = options.platform ?? process.platform
    this.#runPs = options.runPowerShell ?? runPowerShell
    this.#dnsProvider =
      options.dnsProvider ??
      new WinDnsNetworkProvider({
        ...(options.runCommand ? { runCommand: options.runCommand } : {}),
        ...(options.runPowerShell ? { runPowerShell: options.runPowerShell } : {}),
        ...(options.elevatedWriter ? { elevatedWriter: options.elevatedWriter } : {})
      })
  }

  async stop(): Promise<void> {
    this.#stopped = true
  }

  async handle(params: unknown, _caller: CallerIdentity, signal: AbortSignal): Promise<unknown> {
    validateNetworkAdapterRequest(params)
    signal.throwIfAborted()
    if (this.#stopped) {
      throw new ZToolsError(errorCodes.appStopping, 'Network adapter service is stopped')
    }
    if (this.#platform !== 'win32') {
      throw new ZToolsError(
        errorCodes.platformNotSupported,
        'Network adapter management API is currently supported only on Windows'
      )
    }

    const request: NetworkAdapterRequest = params
    if (request.action === 'listAdapters') {
      const adapters = await this.#listAdapters(signal)
      return { success: true, adapters }
    }

    if (request.action === 'flushDns') {
      await this.#dnsProvider.flush(signal)
      return { success: true, flushed: true }
    }

    const adapterName = request.adapterName.trim()
    const primary = request.primaryDns.trim()
    const secondary = (request.secondaryDns ?? '').trim()
    const servers = primary ? (secondary ? [primary, secondary] : [primary]) : []

    await this.#dnsProvider.writeDirect(adapterName, servers, signal)

    // 写后重新读回网卡当前 DNS 状态（失败不影响写入成功本身，但如实返回）
    let currentDns: string[] | undefined
    try {
      currentDns = await this.#dnsProvider.read(adapterName, AbortSignal.timeout(8_000))
    } catch {
      currentDns = undefined
    }

    return {
      success: true,
      adapterName,
      isDhcp: servers.length === 0,
      dnsServers: currentDns ?? servers
    }
  }

  async #listAdapters(signal: AbortSignal): Promise<NetworkAdapterInfo[]> {
    let raw: string
    try {
      raw = await this.#runPs(LIST_WIN_ADAPTERS_PS, 10_000, signal)
    } catch (error) {
      throw new ZToolsError(
        errorCodes.nativeHostError,
        `ADAPTER_LIST_FAILED: ${error instanceof Error ? error.message : String(error)}`,
        { hostCode: 'ADAPTER_LIST_FAILED' }
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw.trim() || '[]')
    } catch {
      throw new ZToolsError(errorCodes.dataCorrupt, 'ADAPTER_LIST_FAILED: Failed to parse adapter list JSON', {
        hostCode: 'ADAPTER_LIST_FAILED'
      })
    }

    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : null
    if (!list) {
      throw new ZToolsError(errorCodes.dataCorrupt, 'ADAPTER_LIST_FAILED: Adapter list payload is not an array', {
        hostCode: 'ADAPTER_LIST_FAILED'
      })
    }

    const adapters: NetworkAdapterInfo[] = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const name = String(rec.name ?? '').trim()
      if (!name) continue
      const ipv4 = String(rec.ipv4 ?? '').trim()
      const rawPrefix = rec.prefixLength
      const prefixLength =
        ipv4 && typeof rawPrefix === 'number' && Number.isInteger(rawPrefix) && rawPrefix >= 0 && rawPrefix <= 32
          ? rawPrefix
          : null
      const dnsServers = parseDnsServers(rec.dnsServers ?? rec.dns)
      const linkSpeed = String(rec.linkSpeed ?? '').trim()
      const rawMtu = rec.mtu
      const mtu = typeof rawMtu === 'number' && Number.isFinite(rawMtu) && rawMtu > 0 ? rawMtu : null
      adapters.push({
        id: String(rec.id ?? name).trim() || name,
        name,
        description: String(rec.description ?? '').trim(),
        status: String(rec.status ?? '').trim(),
        mac: String(rec.mac ?? '').trim(),
        linkSpeed,
        speedMbps: parseLinkSpeedMbps(linkSpeed),
        ipv4,
        ipv6: String(rec.ipv6 ?? '').trim(),
        prefixLength,
        netmask: ipv4 ? prefixLengthToNetmask(prefixLength) : '',
        gateway: String(rec.gateway ?? '').trim(),
        dns: dnsServers.join(', '),
        dnsServers,
        dhcpEnabled: typeof rec.dhcpEnabled === 'boolean' ? rec.dhcpEnabled : null,
        mtu
      })
    }
    return adapters
  }
}
