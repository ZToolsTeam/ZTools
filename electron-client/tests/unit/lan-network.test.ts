import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import path from 'node:path'
import dgram from 'node:dgram'
import { once, getEventListeners } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { lanScanRange, normalizeLanMac, validateLanRequest, type LanInterface } from '../../src/contracts/lan-network.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import { canCall, type CallerIdentity } from '../../src/contracts/capabilities.js'
import { listLanInterfaces, probeLanPing, probeLanTcp, sendLanWake, wolPacket, MacLanNetworkProvider, type LanNetworkProvider } from '../../src/main/services/lan-network-provider.js'
import { parseLanNeighbors, parseMacArpTable, readLanNeighbors, macNetworkHelperPath, MACOS_ARP_PATH, type NeighborCommandRunner } from '../../src/main/services/lan-neighbor-reader.js'
import fs from 'node:fs'
import os from 'node:os'
import { LanNetworkService } from '../../src/main/services/lan-network-service.js'
import { NetworkHostPluginHandler } from '../../src/main/services/host-plugins/network-host.js'
import type { HostPluginContext } from '../../src/main/services/host-plugins/shared-utils.js'
const iface: LanInterface = { id: 'en0|192.0.2.100|255.255.255.0', name: 'en0', ip: '192.0.2.100', netmask: '255.255.255.0', subnet: '192.0.2.0/24', broadcast: '192.0.2.255', prefix: 24 }
const caller: CallerIdentity = { type: 'plugin', pluginId: 'lan-scanner', pluginInstanceId: 'test', webContentsId: 813 }
const request = { action: 'scan', operationId: 'scan_test', interfaceId: iface.id, scanAddress: iface.ip }
const signal = () => new AbortController().signal
const mac = '02:11:22:33:44:55'
function fixture() {
  const provider: LanNetworkProvider = { interfaces: () => [iface], scan: async () => ({ devices: [], warnings: [] }), wake: async () => 102 }
  const service = new LanNetworkService('darwin', provider)
  return { provider, service, call: (v: unknown, who = caller, abort = signal()) => service.handle(v, who, abort) }
}
test('LAN 严格 IPC：参数注入、非法 IP/MAC、额外测试字段均在网络操作前拒绝', () => {
  validateMethodParams('lan_network', request); assert.equal(canCall('lan_network', caller), true)
  for (const r of [null, [], {}, { ...request, action: '__proto__' }, { ...request, scanAddress: '256.1.1.1' }, { ...request, scanAddress: '1.1.1.01' }, { ...request, operationId: '' }, { ...request, interfaceId: '-a' }, { ...request, simulateOffline: true }, { ...request, extra: 'x' }]) assert.throws(() => validateLanRequest(r))
  for (const v of ['', '00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', '01:11:22:33:44:55', '02-11:22-33:44-55', '1234567890123']) assert.throws(() => normalizeLanMac(v))
  assert.equal(normalizeLanMac('021122334455'), mac)
})
test('真实网卡掩码：/23 分段、/25、/31/32，边界地址不越界，不伪造 /24', () => {
  const entry = { address: iface.ip, netmask: '255.255.254.0', family: 'IPv4' as const, mac, internal: false, cidr: null }
  const interfaces = listLanInterfaces({ en0: [entry], utun0: [entry], lo0: [{ ...entry, internal: true }] }, 'darwin')
  assert.equal(interfaces.length, 1); assert.equal(interfaces[0]!.subnet, '192.0.2.0/23'); assert.equal(interfaces[0]!.broadcast, '192.0.3.255')
  const first = lanScanRange(interfaces[0]!, '192.0.2.44'), second = lanScanRange(interfaces[0]!, '192.0.3.44')
  assert.equal(first.hosts.length, 255); assert.ok(first.hosts.includes('192.0.2.255')); assert.ok(second.hosts.includes('192.0.3.0')); assert.equal(second.hosts.length, 255)
  assert.throws(() => lanScanRange(iface, '198.51.100.1'), /subnet/i)
  for (const [mask, count, prefix] of [['255.255.255.128', 126, 25], ['255.255.255.254', 2, 31], ['255.255.255.255', 1, 32]] as const) {
    const range = lanScanRange({ ...iface, netmask: mask }, iface.ip); assert.equal(range.hosts.length, count); assert.match(range.cidr, new RegExp(`/${prefix}$`))
  }
  assert.throws(() => listLanInterfaces({ en0: [{ ...entry, netmask: '255.0.255.0' }] }), /mask/i)
})
test('原生邻居回执拒绝脱敏、重复冲突、畸形地址与缺权限，不冒充在线结果', () => {
  const encode = (entries: unknown) => JSON.stringify({ version: 1, success: true, entries })
  assert.deepEqual([...parseLanNeighbors(encode([{ ip: '192.0.2.4', mac }]))], [['192.0.2.4', mac]])
  assert.deepEqual([...parseLanNeighbors(encode([]))], [])
  for (const entries of [null, [{ ip: 'bad', mac }], [{ ip: '192.0.2.4', mac: '02:00:00:00:00:00' }],
    [{ ip: '192.0.2.4', mac: 'ff:ff:ff:ff:ff:ff' }], [{ ip: '192.0.2.4', mac }, { ip: '192.0.2.4', mac: '02:11:22:33:44:56' }]]) assert.throws(() => parseLanNeighbors(encode(entries)))
  for (const value of ['{}', 'null', '[]', '{', '{"version":2,"success":true,"entries":[]}']) assert.throws(() => parseLanNeighbors(value))
  assert.throws(() => parseLanNeighbors('{"version":1,"success":false,"code":"TOPOLOGY_PERMISSION_REQUIRED"}'), /network topology permission/i)
  assert.equal(macNetworkHelperPath(true, '/example/ZTools.app/Contents/Resources'), path.join('/example/ZTools.app/Contents/Helpers/ZToolsMacNetwork.app/Contents/MacOS/ZToolsMacNetwork'))
  assert.ok(macNetworkHelperPath(false, '/ignored').endsWith(path.join('mac-network-native', 'ZToolsMacNetwork.app', 'Contents', 'MacOS', 'ZToolsMacNetwork')))
})
test('真实 TCP 套接字：开放、拒绝、取消与重复探测均释放 abort 监听', async () => {
  const server = net.createServer(socket => socket.destroy()); server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const port = (server.address() as net.AddressInfo).port, abort = new AbortController()
  assert.deepEqual((await probeLanTcp('127.0.0.1', port, '127.0.0.1', abort.signal)).open, true)
  await new Promise<void>(resolve => server.close(() => resolve()))
  assert.deepEqual((await probeLanTcp('127.0.0.1', port, '127.0.0.1', abort.signal)).responded, true)
  for (let n = 0; n < 20; n++) await probeLanTcp('127.0.0.1', port, '127.0.0.1', abort.signal)
  assert.equal(getEventListeners(abort.signal, 'abort').length, 0)
  const cancelled = probeLanTcp('127.0.0.1', port, '127.0.0.1', abort.signal); abort.abort(); await assert.rejects(cancelled, /cancelled/i)
  assert.equal(getEventListeners(abort.signal, 'abort').length, 0)
})
test('真实 UDP 捕获 WOL 102 字节；无效源地址、预取消不会误报成功', async () => {
  const receiver = dgram.createSocket('udp4'); receiver.bind(0, '127.0.0.1'); await once(receiver, 'listening')
  try {
    const received = once(receiver, 'message'), port = receiver.address().port
    assert.equal(await sendLanWake(mac, '127.0.0.1', '127.0.0.1', signal(), port), 102)
    const [bytes] = await received; assert.deepEqual(bytes, wolPacket(mac)); assert.equal(bytes.length, 102)
    assert.deepEqual([...bytes.subarray(0, 6)], [255,255,255,255,255,255])
    for (let n = 0; n < 16; n++) assert.equal(bytes.subarray(6 + n * 6, 12 + n * 6).toString('hex'), '021122334455')
    await assert.rejects(sendLanWake(mac, '192.0.2.254', '127.0.0.1', signal(), port))
    const duringBind = new AbortController(), pending = sendLanWake(mac, '127.0.0.1', '127.0.0.1', duringBind.signal, port)
    duringBind.abort(); await assert.rejects(pending, /cancelled/i); assert.equal(getEventListeners(duringBind.signal, 'abort').length, 0)
    const abort = new AbortController(); abort.abort(); assert.throws(() => sendLanWake(mac, '127.0.0.1', '127.0.0.1', abort.signal, port))
  } finally { receiver.close() }
})
test('Mac 真实集成：协议→服务→ICMP/TCP→结果，不读取缓存冒充在线', { skip: process.platform !== 'darwin' }, async () => {
  const local = { ...iface, id: 'lo0|127.0.0.1|255.255.255.255', name: 'lo0', ip: '127.0.0.1', netmask: '255.255.255.255', prefix: 32, broadcast: null }
  const provider = new MacLanNetworkProvider(); provider.interfaces = () => [local]
  const service = new LanNetworkService('darwin', provider), r = { ...request, interfaceId: local.id, scanAddress: local.ip }
  try {
    validateMethodParams('lan_network', r)
    const result = await service.handle(r, caller, signal()) as { scanned: number; devices: Array<{ ip: string; latencyMs: number | null }> }
    assert.equal(result.scanned, 1); assert.equal(result.devices.length, 1); assert.equal(result.devices[0]!.ip, local.ip); assert.ok(typeof result.devices[0]!.latencyMs === 'number')
    assert.ok((await probeLanPing('127.0.0.1', '127.0.0.1', signal()))! >= 0)
    await assert.rejects(probeLanPing('127.0.0.1', '192.0.2.254', signal()))
  } finally { await service.stop() }
})
test('空网卡、断网、异常扫描与不完整发送回执均明确失败；清理后可重试', async () => {
  const f = fixture()
  try {
    f.provider.interfaces = () => []; assert.deepEqual(await f.call({ action: 'interfaces' }), { success: true, interfaces: [] }); await assert.rejects(f.call(request), /disconnected/i)
    f.provider.interfaces = () => [iface]; f.provider.scan = async () => { throw new Error('permission denied') }; await assert.rejects(f.call(request), /permission denied/)
    f.provider.scan = async () => { f.provider.interfaces = () => []; return { devices: [], warnings: [] } }; await assert.rejects(f.call(request), /during scan/i)
    f.provider.interfaces = () => [iface]; f.provider.wake = async () => 0; await assert.rejects(f.call({ action: 'wake', operationId: 'wake', interfaceId: iface.id, mac }), /full transmission/i)
    f.provider.scan = async () => ({ devices: [], warnings: [] }); assert.equal((await f.call(request)).success, true)
  } finally { await f.service.stop() }
})
test('互斥、跨窗口取消隔离、退出取消与服务停止，不留下进行中状态', async () => {
  const f = fixture(); let released = 0
  f.provider.scan = async (_iface, _hosts, abort) => { try { await delay(60000, undefined, { signal: abort }); return { devices: [], warnings: [] } } finally { released++ } }
  const running = f.call(request); const rejected = assert.rejects(running)
  await assert.rejects(f.call({ ...request, operationId: 'other' }), /already in progress/i)
  await assert.rejects(f.call({ action: 'cancel', operationId: request.operationId }, { ...caller, pluginInstanceId: 'other' }), /another plugin/i)
  await f.call({ action: 'cancel', operationId: request.operationId }); await rejected; assert.equal(released, 1)
  const running2 = f.call(request); const rejected2 = assert.rejects(running2); f.service.closeOwner(caller.webContentsId); await rejected2
  const running3 = f.call(request); const rejected3 = assert.rejects(running3); await f.service.stop(); await rejected3; assert.equal(released, 3)
  await assert.rejects(f.call(request), /has stopped/i)
})
test('Mac 旧 DLL 入口拒绝模拟扫描和模拟唤醒', { skip: process.platform !== 'darwin' }, async () => {
  const handler = new NetworkHostPluginHandler({} as HostPluginContext)
  for (const fn of ['detectActiveInterfaces', 'scanSubnet', 'sendWakeOnLan']) {
    const result = await handler.handleLanScanner(fn, { dryRun: true, simulateOffline: true }) as { success: boolean; error: string }
    assert.equal(result.success, false); assert.match(result.error, /旧接口不支持/)
  }
})

// 真实 macOS `arp -an` 输出样本：含 incomplete、省略前导零、permanent 本机条目、组播、广播、其他网卡、IPv6 形态与畸形行
const ARP_SAMPLE = [
  '? (192.168.1.1) at (incomplete) on en1 ifscope [ethernet]',
  '? (192.168.1.2) at fc:12:63:1c:d4:98 on en1 ifscope [ethernet]',
  '? (192.168.1.45) at 3c:64:cf:c:3a:e1 on en1 ifscope [ethernet]',
  '? (192.168.1.84) at 5a:8a:2e:9:f7:5c on en1 ifscope permanent [ethernet]',
  '? (192.168.1.255) at ff:ff:ff:ff:ff:ff on en1 ifscope [ethernet]',
  '? (224.0.0.251) at 1:0:5e:0:0:fb on en1 ifscope permanent [ethernet]',
  '? (10.0.0.7) at 2:11:22:33:44:57 on en0 ifscope [ethernet]',
  '? (fe80::1%en1) at 2:11:22:33:44:58 on en1 ifscope [ethernet]',
  'router.local (192.168.1.254) at 78:3e:a1:a:c9:30 on en1 ifscope [ethernet]',
  '? (192.168.1.300) at 2:11:22:33:44:59 on en1 ifscope [ethernet]',
  '? (192.168.1.9) at 2:11:22:33:44 on en1 ifscope [ethernet]',
  '? (192.168.1.10) at zz:11:22:33:44:55 on en1 ifscope [ethernet]',
  '? (192.168.1.11) at 0:0:0:0:0:0 on en1 ifscope [ethernet]',
  'garbage line without structure',
  ''
].join('\n')
test('系统 ARP 表解析：补齐省略的前导零，只保留本网卡 IPv4 单播邻居，忽略 incomplete/IPv6/组播/广播/畸形行', () => {
  assert.deepEqual([...parseMacArpTable(ARP_SAMPLE, 'en1')], [
    ['192.168.1.2', 'FC:12:63:1C:D4:98'], ['192.168.1.45', '3C:64:CF:0C:3A:E1'], ['192.168.1.84', '5A:8A:2E:09:F7:5C'], ['192.168.1.254', '78:3E:A1:0A:C9:30']
  ])
  assert.deepEqual([...parseMacArpTable(ARP_SAMPLE, 'en0')], [['10.0.0.7', '02:11:22:33:44:57']])
  assert.deepEqual([...parseMacArpTable('', 'en1')], [])
  assert.deepEqual([...parseMacArpTable('? (192.168.1.1) at (incomplete) on en1 ifscope [ethernet]\r\n', 'en1')], [])
  assert.throws(() => parseMacArpTable('? (192.168.1.2) at 2:11:22:33:44:55 on en1\n? (192.168.1.2) at 2:11:22:33:44:56 on en1', 'en1'), /conflicting/)
  assert.deepEqual([...parseMacArpTable('? (192.168.1.2) at 2:11:22:33:44:55 on en1\n? (192.168.1.2) at 02:11:22:33:44:55 on en1', 'en1')], [['192.168.1.2', mac]])
  assert.throws(() => parseMacArpTable(null as unknown as string, 'en1'))
})
test('读取邻居 MAC：helper 失败时回退系统 ARP（固定路径与参数），两者都失败给本地化错误，取消不被吞', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-lan-helper-'))
  const helper = path.join(dir, 'ZToolsMacNetwork'); fs.writeFileSync(helper, '')
  const calls: Array<[string, string[]]> = []
  const permissionReceipt = JSON.stringify({ version: 1, success: false, code: 'TOPOLOGY_PERMISSION_REQUIRED' })
  const runner = (arp: () => Promise<{ stdout: string; stderr: string }>): NeighborCommandRunner => async (file, args) => {
    calls.push([file, args])
    return file === helper ? { stdout: permissionReceipt, stderr: '' } : arp()
  }
  try {
    const fallback = await readLanNeighbors(helper, 'en1', signal(), runner(async () => ({ stdout: ARP_SAMPLE, stderr: '' })))
    assert.equal(fallback.get('192.168.1.2'), 'FC:12:63:1C:D4:98'); assert.equal(fallback.size, 4)
    assert.deepEqual(calls, [[helper, ['en1']], [MACOS_ARP_PATH, ['-an']]])
    assert.equal(MACOS_ARP_PATH, '/usr/sbin/arp')
    calls.length = 0
    const ok = await readLanNeighbors(helper, 'en1', signal(), async (file, args) => { calls.push([file, args]); return { stdout: JSON.stringify({ version: 1, success: true, entries: [{ ip: '192.0.2.4', mac }] }), stderr: '' } })
    assert.deepEqual([...ok], [['192.0.2.4', mac]]); assert.equal(calls.length, 1, 'helper 成功时不再调用 arp')
    // helper 未构建（路径不存在）同样回退
    assert.equal((await readLanNeighbors(path.join(dir, 'missing'), 'en1', signal(), runner(async () => ({ stdout: ARP_SAMPLE, stderr: '' })))).size, 4)
    const warn = console.warn; console.warn = () => {}
    try {
      await assert.rejects(readLanNeighbors(helper, 'en1', signal(), runner(async () => { throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) })), (error: unknown) => {
        assert.ok(error instanceof Error); assert.doesNotMatch(error.message, /topology permission|ENOENT/); assert.match(error.message, /MAC/); return true
      })
    } finally { console.warn = warn }
    await assert.rejects(readLanNeighbors(helper, 'en1; rm -rf /', signal(), runner(async () => ({ stdout: '', stderr: '' }))), /interface/i)
    const abort = new AbortController()
    await assert.rejects(readLanNeighbors(helper, 'en1', abort.signal, async () => { abort.abort(new Error('scan cancelled')); throw new Error('killed') }), /scan cancelled/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
