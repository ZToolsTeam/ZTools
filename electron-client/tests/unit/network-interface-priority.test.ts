import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isVirtualNetworkInterface,
  scoreNetworkInterfacePriority,
  sortByNetworkInterfacePriority
} from '../../src/main/services/network-interface-priority.js'
import { WinDnsNetworkProvider } from '../../src/main/services/win-dns-network-provider.js'
import { listLanInterfaces } from '../../src/main/services/lan-network-provider.js'
import { NetworkHostPluginHandler } from '../../src/main/services/host-plugins/network-host.js'
import type { HostPluginContext } from '../../src/main/services/host-plugins/shared-utils.js'

test('识别全部虚拟/代理/VPN/容器/蓝牙网卡名称与描述，不误伤物理网卡', () => {
  const virtualNames = [
    'vEthernet (Default Switch)',
    'vEthernet (WSL)',
    'VMware Network Adapter VMnet8',
    'VMnet1',
    'VirtualBox Host-Only Network',
    'VBoxNet0',
    'Hyper-V Virtual Ethernet',
    'WSL',
    'docker0',
    'FlClash',
    'Clash Meta',
    'Mihomo',
    'sing-box',
    'Wintun Userspace Tunnel',
    'WireGuard Tunnel',
    'Tailscale',
    'ZeroTier One',
    'TAP-Windows Adapter V9',
    'OpenVPN Data Channel',
    'Outline',
    'v2rayN',
    'Nekoray',
    'utun3',
    'tun0',
    'tap0',
    'wg0',
    'zt0',
    'npcap loopback',
    'Bluetooth Network Connection',
    '蓝牙网络连接'
  ]
  for (const name of virtualNames) {
    assert.equal(isVirtualNetworkInterface(name), true, `应判定为虚拟网卡: ${name}`)
  }

  // 描述命中虚拟关键字即使别名普通也降权
  assert.equal(isVirtualNetworkInterface('本地连接 3', 'Wintun Userspace Tunnel'), true)
  assert.equal(isVirtualNetworkInterface('本地连接 4', 'VMware Virtual Ethernet Adapter'), true)
  assert.equal(isVirtualNetworkInterface('本地连接 5', 'Tailscale Tunnel'), true)

  // 物理网卡不被误判
  for (const name of ['WLAN', 'Wi-Fi', 'Ethernet', '以太网', '以太网 2', 'en0', 'en1', 'eth0']) {
    assert.equal(
      isVirtualNetworkInterface(name, 'Intel(R) Wi-Fi 6E AX211 160MHz'),
      false,
      `不应误判物理网卡: ${name}`
    )
  }
})

test('物理有默认网关网卡置前，虚拟代理/特殊网段/点对点子网降权且保持稳定排序与零隐藏', () => {
  const items = [
    { id: 'apipa', name: 'Wi-Fi', address: '169.254.12.34', prefix: 16, hasDefaultGateway: false },
    { id: 'flclash', name: 'FlClash', description: 'Wintun Userspace Tunnel', address: '198.18.0.1', prefix: 30, hasDefaultGateway: true },
    { id: 'tailscale', name: 'Tailscale', address: '100.64.0.12', prefix: 32, hasDefaultGateway: false },
    { id: 'wsl', name: 'vEthernet (WSL)', address: '172.24.0.1', prefix: 20, hasDefaultGateway: false },
    { id: 'p2p-phy', name: 'Ethernet 3', address: '192.168.50.1', prefix: 30, hasDefaultGateway: false },
    { id: 'wifi-no-gw', name: 'WLAN', address: '192.168.1.25', prefix: 24, hasDefaultGateway: false },
    { id: 'eth-gw', name: '以太网', address: '192.168.1.10', prefix: 24, hasDefaultGateway: true },
    { id: 'en0-gw', name: 'en0', address: '10.0.0.8', prefix: 24, hasDefaultGateway: true }
  ]

  const sorted = sortByNetworkInterfacePriority(items, (item) => item)
  assert.equal(sorted.length, items.length, '排序只调序，绝不隐藏任何网卡')
  // 有默认网关的两张物理私网网卡保持原相对顺序置前
  assert.deepEqual(sorted.slice(0, 2).map((x) => x.id), ['eth-gw', 'en0-gw'])
  // 无默认网关的常规物理私网网卡排在物理点对点与虚拟网卡之前
  assert.equal(sorted[2]!.id, 'wifi-no-gw')
  assert.equal(sorted[3]!.id, 'p2p-phy')
  // 虚拟与特殊网段全排在后面，FlClash 即使接管默认网关也绝不盖过物理网卡
  assert.ok(scoreNetworkInterfacePriority(items[1]!) > scoreNetworkInterfacePriority(items[5]!))
  assert.ok(sorted.findIndex((x) => x.id === 'wifi-no-gw') < sorted.findIndex((x) => x.id === 'wsl'))
  assert.ok(sorted.findIndex((x) => x.id === 'wifi-no-gw') < sorted.findIndex((x) => x.id === 'flclash'))
  assert.ok(sorted.findIndex((x) => x.id === 'wifi-no-gw') < sorted.findIndex((x) => x.id === 'tailscale'))
  assert.ok(sorted.findIndex((x) => x.id === 'wifi-no-gw') < sorted.findIndex((x) => x.id === 'apipa'))
})

test('WinDnsNetworkProvider.listDetailed 按默认网关与物理优先排序且携带 hasDefaultGateway', async () => {
  let capturedScript = ''
  const provider = new WinDnsNetworkProvider({
    runPowerShell: async (script) => {
      capturedScript = script
      return JSON.stringify({
        adapters: [
          {
            name: 'FlClash',
            device: '{11111111-1111-1111-1111-111111111111}',
            description: 'FlClash Tunnel',
            addresses: ['198.18.0.1'],
            hasDefaultGateway: true,
            isDhcp: false,
            staticDns: '198.18.0.2',
            effectiveDns: ['198.18.0.2']
          },
          {
            name: 'vEthernet (WSL)',
            device: '{22222222-2222-2222-2222-222222222222}',
            description: 'Hyper-V Virtual Ethernet Adapter',
            addresses: ['172.20.0.1'],
            hasDefaultGateway: false,
            isDhcp: true,
            staticDns: '',
            effectiveDns: []
          },
          {
            name: 'WLAN',
            device: '{33333333-3333-3333-3333-333333333333}',
            description: 'Intel(R) Wi-Fi 6E AX211',
            addresses: ['192.168.3.18'],
            hasDefaultGateway: true,
            isDhcp: true,
            staticDns: '',
            effectiveDns: ['223.5.5.5']
          }
        ]
      })
    }
  })

  const list = await provider.listDetailed(new AbortController().signal)
  assert.match(capturedScript, /hasDefaultGateway\s*=\s*\[bool\]\(\$_\.IPv4DefaultGateway\)/)
  assert.match(capturedScript, /description\s*=\s*\[string\]\$_\.InterfaceDescription/)
  assert.deepEqual(list.map((a) => a.name), ['WLAN', 'vEthernet (WSL)', 'FlClash'])
  assert.equal(list[0]!.hasDefaultGateway, true)
})

test('listLanInterfaces 与 NetworkHostPluginHandler.#buildLanShareStatus 均将物理网卡置前并选用物理 primaryIp', async () => {
  const mac = '02:11:22:33:44:55'
  const mockNets = {
    FlClash: [{ address: '198.18.0.1', netmask: '255.255.255.252', family: 'IPv4' as const, mac, internal: false, cidr: '198.18.0.1/30' }],
    'VMware Network Adapter VMnet8': [{ address: '192.168.184.1', netmask: '255.255.255.0', family: 'IPv4' as const, mac, internal: false, cidr: '192.168.184.1/24' }],
    Tailscale: [{ address: '100.64.1.9', netmask: '255.255.255.255', family: 'IPv4' as const, mac, internal: false, cidr: '100.64.1.9/32' }],
    WLAN: [{ address: '192.168.1.88', netmask: '255.255.255.0', family: 'IPv4' as const, mac, internal: false, cidr: '192.168.1.88/24' }]
  }

  const lanList = listLanInterfaces(mockNets, 'win32')
  assert.equal(lanList.length, 4)
  assert.equal(lanList[0]!.name, 'WLAN')
  assert.equal(lanList[0]!.ip, '192.168.1.88')

  const handler = new NetworkHostPluginHandler({} as HostPluginContext, {
    getNetworkInterfaces: () => mockNets
  })
  const status = await handler.handleLanShare('getStatus', {}) as {
    primaryIp: string
    lanIp: string
    url: string
    interfaces: Array<{ name: string; address: string }>
  }
  assert.equal(status.primaryIp, '192.168.1.88')
  assert.equal(status.lanIp, '192.168.1.88')
  assert.equal(status.url, 'http://192.168.1.88:8765')
  assert.equal(status.interfaces.length, 4)
  assert.equal(status.interfaces[0]!.name, 'WLAN')
})
