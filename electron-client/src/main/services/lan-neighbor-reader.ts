import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normalizeLanMac } from '../../contracts/lan-network.js'
import { t } from '../i18n/index.js'

const exec = promisify(execFile)
/** macOS 系统自带 arp 的固定绝对路径：参数固定、shell: false，不拼接任何外部输入 */
export const MACOS_ARP_PATH = '/usr/sbin/arp'
const ARP_LINE = /^\S+ \((\d{1,3}(?:\.\d{1,3}){3})\) at (\S+) on ([\w.:-]{1,15})(?:\s|$)/
const ARP_MAC = /^[\da-f]{1,2}(?::[\da-f]{1,2}){5}$/i
export type NeighborCommandRunner = (file: string, args: string[], signal: AbortSignal) => Promise<{ stdout: string; stderr: string }>
const runNeighborCommand: NeighborCommandRunner = (file, args, signal) =>
  exec(file, args, { shell: false, signal, timeout: 3000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' })
export function macNetworkHelperPath(isPackaged: boolean, resourcesPath: string) {
  const bundle = isPackaged ? path.join(resourcesPath, '../Helpers/ZToolsMacNetwork.app') : path.resolve(__dirname, '../../mac-network-native/ZToolsMacNetwork.app')
  return path.join(bundle, 'Contents/MacOS/ZToolsMacNetwork')
}

export function parseLanNeighbors(output: string): Map<string, string> {
  const value: unknown = JSON.parse(output)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MAC address receipt')
  const result = value as Record<string, unknown>
  if (result.version !== 1 || typeof result.success !== 'boolean') throw new Error('Invalid MAC address receipt')
  if (!result.success) {
    if (result.code === 'TOPOLOGY_PERMISSION_REQUIRED') throw new Error('This client lacks macOS network topology permission; use a signed build with this entitlement, or enter the MAC address manually for Wake-on-LAN')
    throw new Error('System failed to read device MAC addresses; verify the network interface is connected and retry')
  }
  if (!Array.isArray(result.entries) || result.entries.length > 65536) throw new Error('Invalid MAC address list')
  const entries = new Map<string, string>()
  for (const raw of result.entries) {
    if (!raw || typeof raw !== 'object' || typeof raw.ip !== 'string' || !net.isIPv4(raw.ip) || typeof raw.mac !== 'string') throw new Error('Invalid MAC address entry')
    const mac = normalizeLanMac(raw.mac)
    if (mac === '02:00:00:00:00:00' || (entries.has(raw.ip) && entries.get(raw.ip) !== mac)) throw new Error('System did not provide reliable MAC addresses')
    entries.set(raw.ip, mac)
  }
  return entries
}

/**
 * 解析 macOS `arp -an` 输出，只保留指定网卡上已解析的 IPv4 单播邻居：
 * - `(incomplete)`、非 IPv4、其他网卡、格式不符的行一律忽略；
 * - macOS 会省略每段前导零（如 `3c:64:cf:c:3a:e1`），按段补零后再走统一 MAC 校验；
 * - 组播/广播/全零 MAC 不是设备地址，跳过；同一 IP 出现不同 MAC 视为不可靠并报错。
 */
export function parseMacArpTable(output: string, iface: string): Map<string, string> {
  if (typeof output !== 'string') throw new Error('Invalid ARP table output')
  const entries = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const match = ARP_LINE.exec(line.trim())
    if (!match) continue
    const ip = match[1]!, rawMac = match[2]!, device = match[3]!
    if (device !== iface || !net.isIPv4(ip) || !ARP_MAC.test(rawMac)) continue
    let mac: string
    try { mac = normalizeLanMac(rawMac.split(':').map(part => part.padStart(2, '0')).join(':')) }
    catch { continue } // 组播、广播或全零地址不是可唤醒的设备 MAC，按非设备条目跳过
    if (entries.has(ip) && entries.get(ip) !== mac) throw new Error('System ARP table contains conflicting MAC addresses for the same IP; result is unreliable')
    entries.set(ip, mac)
  }
  return entries
}

async function readHelperNeighbors(helperPath: string, iface: string, signal: AbortSignal, run: NeighborCommandRunner) {
  const stat = fs.lstatSync(helperPath, { throwIfNoEntry: false })
  if (!path.isAbsolute(helperPath) || !stat?.isFile() || stat.isSymbolicLink()) throw new Error('Network topology helper is not built; update the client')
  const result = await run(helperPath, [iface], signal)
  if (result.stderr.trim()) throw new Error('Network topology helper returned an error; update the client and retry')
  return parseLanNeighbors(result.stdout)
}

/**
 * 读取网卡邻居 MAC：优先签名 helper（需网络拓扑 entitlement），失败时回退系统 ARP 缓存（/usr/sbin/arp -an）。
 * 两者都失败才报错，错误文案本地化；原始原因只进日志。
 */
export async function readLanNeighbors(helperPath: string, iface: string, signal: AbortSignal, run: NeighborCommandRunner = runNeighborCommand) {
  signal.throwIfAborted()
  if (!/^[\w.:-]{1,15}$/.test(iface)) throw new Error('Invalid network interface name')
  let helperError: unknown
  try { return await readHelperNeighbors(helperPath, iface, signal, run) }
  catch (error) { signal.throwIfAborted(); helperError = error }
  try {
    const result = await run(MACOS_ARP_PATH, ['-an'], signal)
    return parseMacArpTable(result.stdout, iface)
  } catch (arpError) {
    signal.throwIfAborted()
    console.warn('[LanNeighborReader] 读取邻居 MAC 失败', { helperError, arpError })
    throw new Error(t('lanScanner.error.neighborReadFailed'))
  }
}
