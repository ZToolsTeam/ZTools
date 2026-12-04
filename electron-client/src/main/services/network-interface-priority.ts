import { isIP } from 'node:net'

/** 参与网卡优先级排序的标准化输入字段 */
export interface NetworkInterfaceRankInput {
  name: string
  address?: string | null | undefined
  addresses?: readonly string[] | undefined
  description?: string | null | undefined
  prefix?: number | null | undefined
  hasDefaultGateway?: boolean | null | undefined
}

// 虚拟/代理/VPN/容器/蓝牙网卡名关键字（完整子串匹配，不区分大小写）
const VIRTUAL_NAME_SUBSTRING_RE =
  /(?:vEthernet|VMware|VMnet|VirtualBox|VBox|Hyper-V|WSL|Docker|FlClash|Clash|Mihomo|sing-?box|Wintun|WireGuard|Tailscale|ZeroTier|TAP-Windows|OpenVPN|Outline|v2ray|Nekoray|npcap|Bluetooth|蓝牙|Loopback|Teredo|ISATAP)/i

// 虚拟隧道短前缀/独立词匹配（精确匹配词边界，避免误伤 eth0 等物理网卡名）
const VIRTUAL_NAME_TOKEN_RE = /(?:^|[\s._()-])(?:utun|tun|tap|wg|zt)\d*(?:$|[\s._()-])/i

// 网卡描述中的虚拟/代理/VPN/蓝牙关键字
const VIRTUAL_DESCRIPTION_RE =
  /(?:VMware|VirtualBox|Hyper-V|Wintun|\bTAP\b|TAP-Windows|WireGuard|Tailscale|ZeroTier|Clash|Mihomo|Virtual|\bVPN\b|Bluetooth)/i

// 常见物理网卡名（仅在未命中虚拟/代理规则时给予加权）
const PHYSICAL_NAME_RE = /^(?:WLAN|Wi-?Fi|Ethernet|以太网|本地连接|无线网络连接|en\d+|eth\d+)(?:[\s_-].*|\d*)$/i

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  if (isIP(ip) !== 4) return null
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const a = Number(parts[0])
  const b = Number(parts[1])
  const c = Number(parts[2])
  const d = Number(parts[3])
  if (![a, b, c, d].every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) {
    return null
  }
  return [a, b, c, d] as const
}

/** 链路本地 APIPA 网段：169.254.0.0/16 */
function isApipaIpv4(octets: readonly [number, number, number, number]): boolean {
  return octets[0] === 169 && octets[1] === 254
}

/** 基准测试 / 代理 FakeIP 段（198.18.0.0/15）或 CGNAT / Tailscale 段（100.64.0.0/10） */
function isSpecialNonLanIpv4(octets: readonly [number, number, number, number]): boolean {
  if (octets[0] === 198 && (octets[1] === 18 || octets[1] === 19)) {
    return true
  }
  if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) {
    return true
  }
  return false
}

/** 常规 RFC1918 私网局域网段：192.168.0.0/16、10.0.0.0/8、172.16.0.0/12 */
function isRfc1918PrivateIpv4(octets: readonly [number, number, number, number]): boolean {
  if (octets[0] === 192 && octets[1] === 168) return true
  if (octets[0] === 10) return true
  if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true
  return false
}

/** 判断网卡名称或描述是否属于虚拟/代理/VPN/容器/蓝牙网卡 */
export function isVirtualNetworkInterface(name: string, description?: string | null): boolean {
  const normalizedName = String(name ?? '').trim()
  if (
    normalizedName &&
    (VIRTUAL_NAME_SUBSTRING_RE.test(normalizedName) || VIRTUAL_NAME_TOKEN_RE.test(normalizedName))
  ) {
    return true
  }
  const normalizedDesc = String(description ?? '').trim()
  if (normalizedDesc && VIRTUAL_DESCRIPTION_RE.test(normalizedDesc)) {
    return true
  }
  return false
}

function collectValidIpv4Octets(input: NetworkInterfaceRankInput): Array<readonly [number, number, number, number]> {
  const rawList: string[] = []
  if (typeof input.address === 'string' && input.address.trim()) {
    rawList.push(input.address.trim())
  }
  if (Array.isArray(input.addresses)) {
    for (const item of input.addresses) {
      if (typeof item === 'string' && item.trim()) {
        rawList.push(item.trim())
      }
    }
  }
  const seen = new Set<string>()
  const result: Array<readonly [number, number, number, number]> = []
  for (const ip of rawList) {
    if (seen.has(ip)) continue
    seen.add(ip)
    const octets = parseIpv4Octets(ip)
    if (octets) result.push(octets)
  }
  return result
}

/**
 * 计算网卡排序分值（分值越小优先级越高；只用于排序，不隐藏任何网卡）：
 * - 物理网卡 + 默认网关 + 常规私网段 + 常见物理网卡名优先置前；
 * - 虚拟/代理/TUN/VPN/容器/蓝牙网卡、非局域网特殊网段（169.254/198.18/100.64）与 /30+ 点对点子网显著降权；
 * - 即使代理 TUN 网卡接管了默认网关，也绝不排在正常物理网卡之前。
 */
export function scoreNetworkInterfacePriority(input: NetworkInterfaceRankInput): number {
  const name = String(input.name ?? '').trim()
  const virtual = isVirtualNetworkInterface(name, input.description)
  const ipv4List = collectValidIpv4Octets(input)

  const hasIpv4 = ipv4List.length > 0
  const allApipa = hasIpv4 && ipv4List.every(isApipaIpv4)
  const allSpecialNonLan = hasIpv4 && !allApipa && ipv4List.every((o) => isApipaIpv4(o) || isSpecialNonLanIpv4(o))
  const hasPrivateLan = ipv4List.some(isRfc1918PrivateIpv4)
  const isPointToPoint = typeof input.prefix === 'number' && Number.isFinite(input.prefix) && input.prefix >= 30

  let score = 0

  // 1. 降权维度（正分）
  if (allApipa) {
    score += 400
  } else if (allSpecialNonLan) {
    score += 260
  }
  if (virtual) {
    score += 200
  }
  if (isPointToPoint) {
    score += 120
  }

  // 2. 加权维度（负分）
  const hasUsableLanIdentity = !virtual && !allApipa && !allSpecialNonLan
  if (input.hasDefaultGateway === true) {
    // 物理可用网卡有默认网关强加权；虚拟/特殊网段即使接管默认网关仅微调内部顺序，不压过物理网卡
    score -= hasUsableLanIdentity ? 100 : 20
  }
  if (hasUsableLanIdentity && hasPrivateLan) {
    score -= 20
  }
  if (hasUsableLanIdentity && PHYSICAL_NAME_RE.test(name)) {
    score -= 10
  }

  return score
}

/**
 * 按物理网卡优先 / 虚拟代理 TUN 降权规则执行稳定排序（返回新数组，不修改原数组，不隐藏任何网卡）。
 */
export function sortByNetworkInterfacePriority<T>(
  items: readonly T[],
  toRankInput: (item: T) => NetworkInterfaceRankInput
): T[] {
  return items
    .map((item, index) => ({
      item,
      index,
      score: scoreNetworkInterfacePriority(toRankInput(item))
    }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.item)
}
