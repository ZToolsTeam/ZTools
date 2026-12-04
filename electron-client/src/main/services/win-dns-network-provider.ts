import { isIP } from 'node:net'
import { validDnsServers, validNetworkService, type DnsNetworkService } from '../../contracts/dns-benchmark.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type { DnsNetworkProvider } from './dns-network-provider.js'
import { sortByNetworkInterfacePriority } from './network-interface-priority.js'
import {
  escapePsSingleQuoted,
  isAccessDeniedCommandResult,
  runCommand,
  runPowerShell
} from './host-plugins/shared-utils.js'

/** 注入统一提权写原语（Wave 2 预留：如经 ZToolsService / UAC 提权执行器落盘 DNS） */
export interface WinDnsElevatedWriteHook {
  write(service: string, device: string, expected: string[], servers: string[], signal: AbortSignal): Promise<void>
}

export interface WinDnsNetworkProviderOptions {
  runCommand?: typeof runCommand | undefined
  runPowerShell?: typeof runPowerShell | undefined
  /** Wave 2 预留：存在时优先使用统一提权写原语 */
  elevatedWriter?: WinDnsElevatedWriteHook | undefined
}

export interface WinAdapterDnsRecord {
  name: string
  device: string
  description: string
  addresses: string[]
  /** 静态配置的 DNS（DHCP 自动获取时为空数组，与 DnsNetworkProvider 写后读回契约一致） */
  servers: string[]
  /** 当前网卡实际生效的 DNS（含 DHCP 下发地址） */
  effectiveDns: string[]
  isDhcp: boolean
  /** 当前网卡是否配置有 IPv4 默认网关（用于物理联网主网卡优先排序） */
  hasDefaultGateway?: boolean
}

/** 校验 Windows 网卡名称（兼容 Hyper-V `vEthernet (Default Switch)` 等含空格与括号的名称，拦截命令元字符） */
export function isSafeWinAdapterName(name: string): boolean {
  if (!validNetworkService(name) || name.length > 120) return false
  return !/[;&|`$<>\\"\r\n\0]/.test(name)
}

/** 解析注册表 NameServer 字符串（支持逗号或空格分隔） */
export function parseWinStaticDnsList(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw.map(v => String(v ?? '').trim())
    : typeof raw === 'string'
      ? raw.split(/[,;\s]+/).map(v => v.trim())
      : []
  const deduped: string[] = []
  for (const ip of list) {
    if (ip && isIP(ip) !== 0 && !deduped.includes(ip)) deduped.push(ip)
  }
  return deduped
}

function formatNetshFailure(action: string, res: { stdout: string; stderr: string; exitCode: number }): ZToolsError {
  const output = `${res.stderr} ${res.stdout}`.trim()
  if (res.exitCode === 124) {
    return new ZToolsError(errorCodes.requestTimeout, `TIMEOUT: ${action} timed out${output ? `: ${output.slice(0, 300)}` : ''}`, {
      hostCode: 'TIMEOUT'
    })
  }
  if (isAccessDeniedCommandResult(res)) {
    return new ZToolsError(
      errorCodes.permissionDenied,
      `ADMIN_PRIVILEGE_REQUIRED: ${action} requires administrator privileges${output ? `: ${output.slice(0, 300)}` : ''}`,
      { hostCode: 'ADMIN_PRIVILEGE_REQUIRED' }
    )
  }
  return new ZToolsError(
    errorCodes.nativeHostError,
    `NETSH_FAILED: ${action} failed${output ? `: ${output.slice(0, 300)}` : ` (exit code ${res.exitCode})`}`,
    { hostCode: 'NETSH_FAILED' }
  )
}

/**
 * 读取 Windows 所有已连接 IPv4 网卡的接口别名、GUID、描述、IPv4、静态/实际 DNS 与 DHCP 状态。
 * 兼容 Hyper-V vEthernet 等带空格/括号的网卡名称；读取失败直接抛错，绝不编造网卡。
 */
const LIST_WIN_DNS_ADAPTERS_PS = String.raw`
$ErrorActionPreference = 'Stop'
$list = @(Get-NetIPConfiguration | Where-Object { $_.IPv4Address -and $_.NetAdapter.Status -eq 'Up' } | ForEach-Object {
  $alias = [string]$_.InterfaceAlias
  $guid = [string]$_.NetAdapter.InterfaceGuid
  $ifIndex = [int]$_.InterfaceIndex
  $dnsInfo = Get-DnsClientServerAddress -InterfaceIndex $ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue
  $iface = Get-NetIPInterface -InterfaceIndex $ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue
  $dhcpDns = $false
  $staticDnsRaw = ''
  try {
    if ($guid) {
      $reg = Get-ItemProperty -LiteralPath ("HKLM:\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces\" + $guid) -ErrorAction Stop
      $staticDnsRaw = [string]$reg.NameServer
      $dhcpDns = [string]::IsNullOrWhiteSpace($staticDnsRaw)
    } else {
      $dhcpDns = ($iface -and $iface.Dhcp -eq 'Enabled')
    }
  } catch {
    $dhcpDns = ($iface -and $iface.Dhcp -eq 'Enabled')
  }
  [PSCustomObject]@{
    name = $alias
    device = if ($guid) { $guid } else { "if-$ifIndex" }
    description = [string]$_.InterfaceDescription
    addresses = @($_.IPv4Address | ForEach-Object { [string]$_.IPAddress } | Where-Object { $_ })
    hasDefaultGateway = [bool]($_.IPv4DefaultGateway)
    isDhcp = [bool]$dhcpDns
    staticDns = $staticDnsRaw
    effectiveDns = @(if ($dnsInfo) { $dnsInfo.ServerAddresses } else { @() })
  }
})
@{ adapters = $list } | ConvertTo-Json -Compress -Depth 5
`

/** 规范化 Windows 网卡 device 标识（去除 GUID 花括号并保证满足 DnsBackupStore 的 /^[a-zA-Z0-9_.:-]{1,64}$/ 契约） */
function normalizeWinDeviceId(raw: unknown, fallbackIndex: number): string {
  const stripped = String(raw ?? '')
    .trim()
    .replace(/^\{+|\}+$/g, '')
    .replace(/[^a-zA-Z0-9_.:-]/g, '_')
    .slice(0, 64)
  return stripped || `win-if-${fallbackIndex}`
}

export class WinDnsNetworkProvider implements DnsNetworkProvider {
  readonly #runCmd: typeof runCommand
  readonly #runPs: typeof runPowerShell
  readonly #elevatedWriter: WinDnsElevatedWriteHook | undefined

  constructor(options: WinDnsNetworkProviderOptions = {}) {
    this.#runCmd = options.runCommand ?? runCommand
    this.#runPs = options.runPowerShell ?? runPowerShell
    this.#elevatedWriter = options.elevatedWriter
  }

  /** 读取详细的已连接网卡 DNS 快照（含 DHCP 标志与实际生效 DNS，供 dns_benchmark 与 network_adapter 共用） */
  async listDetailed(signal: AbortSignal): Promise<WinAdapterDnsRecord[]> {
    signal.throwIfAborted()
    let parsed: { adapters?: unknown }
    try {
      parsed = JSON.parse(await this.#runPs(LIST_WIN_DNS_ADAPTERS_PS, 15_000, signal)) as { adapters?: unknown }
    } catch (err) {
      throw new Error(`ADAPTER_READ_FAILED: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!parsed || !Array.isArray(parsed.adapters)) {
      throw new Error('ADAPTER_FORMAT_INVALID: Invalid Windows DNS adapter list output')
    }
    const result: WinAdapterDnsRecord[] = []
    const seen = new Set<string>()
    let idx = 0
    for (const raw of parsed.adapters as unknown[]) {
      idx += 1
      if (!raw || typeof raw !== 'object') continue
      const rec = raw as Record<string, unknown>
      const name = String(rec.name ?? '').trim()
      if (!name || seen.has(name) || !isSafeWinAdapterName(name)) continue
      seen.add(name)
      const device = normalizeWinDeviceId(rec.device, idx)
      const description = String(rec.description ?? name).trim() || name
      const addresses = Array.isArray(rec.addresses)
        ? (rec.addresses as unknown[]).map(v => String(v ?? '').trim()).filter(ip => isIP(ip) !== 0)
        : []
      if (addresses.length === 0) continue
      const isDhcp = rec.isDhcp === true
      const hasDefaultGateway = rec.hasDefaultGateway === true
      const effectiveDns = parseWinStaticDnsList(rec.effectiveDns)
      const staticServers = isDhcp ? [] : parseWinStaticDnsList(rec.staticDns)
      const servers = isDhcp ? [] : (staticServers.length > 0 ? staticServers : effectiveDns)
      result.push({ name, device, description, addresses, servers, effectiveDns, isDhcp, hasDefaultGateway })
    }
    return sortByNetworkInterfacePriority(result, item => ({
      name: item.name,
      description: item.description,
      addresses: item.addresses,
      hasDefaultGateway: item.hasDefaultGateway
    }))
  }

  async list(signal: AbortSignal): Promise<DnsNetworkService[]> {
    const detailed = await this.listDetailed(signal)
    return detailed.map(item => ({
      name: item.name,
      device: item.device,
      addresses: item.addresses,
      servers: item.servers,
      backup: null
    }))
  }

  async read(service: string, signal: AbortSignal): Promise<string[]> {
    signal.throwIfAborted()
    if (!isSafeWinAdapterName(service)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid Windows network adapter name')
    }
    const escaped = escapePsSingleQuoted(service)
    const ps = String.raw`
$ErrorActionPreference = 'Stop'
$alias = '${escaped}'
$adapter = Get-NetAdapter -Name $alias -ErrorAction Stop | Select-Object -First 1
$ifIndex = [int]$adapter.ifIndex
$guid = [string]$adapter.InterfaceGuid
$dnsInfo = Get-DnsClientServerAddress -InterfaceIndex $ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue
$iface = Get-NetIPInterface -InterfaceIndex $ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue
$dhcpDns = $false
$staticDnsRaw = ''
try {
  if ($guid) {
    $reg = Get-ItemProperty -LiteralPath ("HKLM:\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\Interfaces\" + $guid) -ErrorAction Stop
    $staticDnsRaw = [string]$reg.NameServer
    $dhcpDns = [string]::IsNullOrWhiteSpace($staticDnsRaw)
  } else {
    $dhcpDns = ($iface -and $iface.Dhcp -eq 'Enabled')
  }
} catch {
  $dhcpDns = ($iface -and $iface.Dhcp -eq 'Enabled')
}
@{
  isDhcp = [bool]$dhcpDns
  staticDns = $staticDnsRaw
  effectiveDns = @(if ($dnsInfo) { $dnsInfo.ServerAddresses } else { @() })
} | ConvertTo-Json -Compress -Depth 4
`
    let parsed: { isDhcp?: unknown; staticDns?: unknown; effectiveDns?: unknown }
    try {
      parsed = JSON.parse(await this.#runPs(ps, 10_000, signal)) as {
        isDhcp?: unknown
        staticDns?: unknown
        effectiveDns?: unknown
      }
    } catch (err) {
      throw new Error(`ADAPTER_READ_FAILED: Unable to read DNS for "${service}": ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`ADAPTER_FORMAT_INVALID: Invalid DNS output for "${service}"`)
    }
    if (parsed.isDhcp === true) return []
    const staticServers = parseWinStaticDnsList(parsed.staticDns)
    return staticServers.length > 0 ? staticServers : parseWinStaticDnsList(parsed.effectiveDns)
  }

  /**
   * 写入 Windows 网卡 IPv4 DNS：
   * - `servers.length === 0`：恢复 DHCP 自动获取；
   * - `servers.length >= 1`：依次写入主 DNS 与备用 DNS；
   * - 普通权限写失败明确抛出 `ADMIN_PRIVILEGE_REQUIRED`；
   * - 备用 DNS 失败时读回当前实际 DNS 并在报错中明确标注 `SECONDARY_DNS_FAILED` 供上层确认或回滚。
   */
  async write(service: string, device: string, expected: string[], servers: string[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (!isSafeWinAdapterName(service) || !validDnsServers(expected) || !validDnsServers(servers)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Invalid Windows DNS configuration')
    }
    if (servers.some(ip => isIP(ip) !== 4)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'Windows netsh DNS configuration only accepts IPv4 server addresses')
    }
    if (this.#elevatedWriter) {
      await this.#elevatedWriter.write(service, device, expected, servers, signal)
      return
    }
    await this.writeDirect(service, servers, signal)
  }

  /** 直接通过 netsh 修改网卡 DNS（供 `network_adapter` 服务复用，同时遵守相同安全校验与提权报错契约） */
  async writeDirect(service: string, servers: readonly string[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (!isSafeWinAdapterName(service)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'INVALID_ADAPTER_NAME: Invalid Windows network adapter name', {
        hostCode: 'INVALID_ADAPTER_NAME'
      })
    }
    if (!validDnsServers(servers) || servers.some(ip => isIP(ip) !== 4)) {
      throw new ZToolsError(errorCodes.invalidRequest, 'INVALID_DNS_IP: Only valid IPv4 DNS addresses are supported', {
        hostCode: 'INVALID_DNS_IP'
      })
    }
    if (this.#elevatedWriter) {
      await this.#elevatedWriter.write(service, service, [], [...servers], signal)
      return
    }

    if (servers.length === 0) {
      const reset = await this.#runCmd('netsh', ['interface', 'ip', 'set', 'dns', `name=${service}`, 'dhcp'], 10_000, signal)
      if (reset.exitCode !== 0) {
        throw formatNetshFailure('Reset automatic DNS (DHCP)', reset)
      }
      return
    }

    const primary = servers[0]!
    const setPrimary = await this.#runCmd(
      'netsh',
      ['interface', 'ip', 'set', 'dns', `name=${service}`, 'static', primary, 'validate=no'],
      10_000,
      signal
    )
    if (setPrimary.exitCode !== 0) {
      throw formatNetshFailure('Set primary DNS', setPrimary)
    }

    for (let i = 1; i < servers.length; i++) {
      const secondary = servers[i]!
      const addSecondary = await this.#runCmd(
        'netsh',
        ['interface', 'ip', 'add', 'dns', `name=${service}`, secondary, `index=${i + 1}`, 'validate=no'],
        10_000,
        signal
      )
      if (addSecondary.exitCode !== 0) {
        const failure = formatNetshFailure('Add secondary DNS', addSecondary)
        let readbackDetail = ''
        try {
          const actual = await this.read(service, AbortSignal.timeout(8_000))
          readbackDetail = `; current DNS readback: ${actual.join(', ') || 'DHCP'}`
        } catch {
          readbackDetail = '; current DNS readback failed'
        }
        throw new ZToolsError(
          failure.code,
          `SECONDARY_DNS_FAILED: Primary DNS (${primary}) was applied but secondary DNS (${secondary}) failed (${failure.message})${readbackDetail}`,
          { hostCode: 'SECONDARY_DNS_FAILED' }
        )
      }
    }
  }

  async flush(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const res = await this.#runCmd('ipconfig', ['/flushdns'], 10_000, signal)
    if (res.exitCode !== 0) {
      throw formatNetshFailure('Flush DNS cache', res)
    }
  }
}
