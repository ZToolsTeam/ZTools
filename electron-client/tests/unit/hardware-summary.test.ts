import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import {
  clearWindowsGpuCache,
  parseWindowsGpuSnapshot,
  readHardwareSummary,
  readHardwareSummaryAsync,
  readWindowsGpus
} from '../../src/main/services/hardware-summary.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import { loadCefIpcSources } from '../helpers/cef-ipc-source.js'
const cpu = (model: string) => ({ model, speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } })
const snapshot = { cpus: [cpu('Apple M3'), cpu('Apple M3')], totalMemory: 16 * 1024 ** 3, release: '23.5.0', processArch: 'x64' as const }
test('hardware summary reports logical CPUs, OS product version and process slice without inventing hardware architecture/sensors', () => {
  const mac = readHardwareSummary('darwin', '14.5', snapshot); assert.equal(mac.osVersion, '14.5'); assert.equal(mac.logicalCpuCount, 2); assert.deepEqual(mac.cpuModels, ['Apple M3']); assert.equal(mac.processArch, 'x64'); assert.equal(mac.totalMemory, snapshot.totalMemory); assert.deepEqual(mac.gpus, []); assert.equal(mac.fieldAvailability.gpus, false); assert.equal('osArch' in mac, false); assert.equal('temperature' in mac, false); assert.equal('binPath' in mac, false)
  assert.equal(readHardwareSummary('win32', undefined, { ...snapshot, release: '10.0.26100' }).osVersion, '10.0.26100')
})
test('missing data is explicit, unsupported platforms and impossible memory snapshots reject', () => {
  const absent = readHardwareSummary('darwin', undefined, { ...snapshot, cpus: [], totalMemory: 0 }); assert.deepEqual(absent.fieldAvailability, { cpuModels: false, logicalCpuCount: false, totalMemory: false, osVersion: false, gpus: false }); assert.equal(absent.osVersion, '')
  assert.throws(() => readHardwareSummary('linux', undefined, snapshot), { code: 'NOT_SUPPORTED' }); assert.throws(() => readHardwareSummary('darwin', '14.5', { ...snapshot, totalMemory: NaN }), { code: 'INTERNAL_ERROR' }); assert.equal(readHardwareSummary('darwin', 'bad', snapshot).osVersion, '')
})
test('public hardware SDK uses its narrow method and freezes explicit availability metadata', async () => {
  const source = loadCefIpcSources(['api/sys'])
  const Constructor = vm.runInNewContext(source + '\nSystemAPI', {}) as new (transport: unknown) => { getHardwareSummary(): Promise<unknown> }
  const data = readHardwareSummary('darwin', '14.5', snapshot); let response: unknown = { success: true, data }, observed: unknown
  const api = new Constructor({ call: async (...args: unknown[]) => { observed = args; return response } }); const result = await api.getHardwareSummary() as { cpuModels: unknown[]; fieldAvailability: unknown }
  assert.ok(Object.isFrozen(result)); assert.ok(Object.isFrozen(result.cpuModels)); assert.ok(Object.isFrozen(result.fieldAvailability)); assert.deepEqual(JSON.parse(JSON.stringify(observed)), ['system_get_hardware_summary', {}]); validateMethodParams('system_get_hardware_summary', {}); assert.throws(() => validateMethodParams('system_get_hardware_summary', { path: '/private' }))
  for (const value of [null, { success: false }, { success: true, data: { ...data, logicalCpuCount: -1 } }, { success: true, data: { ...data, fieldAvailability: { ...data.fieldAvailability, totalMemory: false } } }]) { response = value; await assert.rejects(api.getHardwareSummary(), { code: 'SYSTEM_ERROR' }) }
})
test('parseWindowsGpuSnapshot 优先 64 位 qwMemorySize、支持 32 位回退、过滤基础显示适配器并按显存降序', () => {
  const vram16G = 16 * 1024 ** 3
  const vram2G = 2 * 1024 ** 3
  const raw = JSON.stringify({
    registry: [
      {
        name: 'NVIDIA GeForce RTX 4080',
        qwMemorySize: vram16G,
        memorySize: null,
        driverVersion: '32.0.15.6603',
        matchingDeviceId: 'pci\\ven_10de&dev_2704'
      },
      {
        name: 'Intel(R) UHD Graphics 770',
        qwMemorySize: null,
        memorySize: null,
        driverVersion: '31.0.101.5186',
        matchingDeviceId: 'pci\\ven_8086&dev_4680'
      }
    ],
    cim: [
      {
        name: 'Microsoft Basic Display Adapter',
        adapterRam: 0,
        driverVersion: '10.0.26100.1',
        pnpDeviceId: 'ROOT\\BASICDISPLAY\\0000'
      },
      {
        name: 'Intel(R) UHD Graphics 770',
        adapterRam: vram2G,
        driverVersion: '31.0.101.5186',
        pnpDeviceId: 'PCI\\VEN_8086&DEV_4680&SUBSYS_0000'
      },
      {
        name: 'NVIDIA GeForce RTX 4080',
        // 32 位 AdapterRAM 被截断为 4GB-1MB，应被注册表 64 位 qwMemorySize 覆盖
        adapterRam: 4293918720,
        driverVersion: '32.0.15.6603',
        pnpDeviceId: 'PCI\\VEN_10DE&DEV_2704&SUBSYS_0000'
      }
    ]
  })

  const parsed = parseWindowsGpuSnapshot(raw)
  assert.deepEqual(parsed, [
    { name: 'NVIDIA GeForce RTX 4080', vramBytes: vram16G, driverVersion: '32.0.15.6603' },
    { name: 'Intel(R) UHD Graphics 770', vramBytes: vram2G, driverVersion: '31.0.101.5186' }
  ])

  // 仅存在基础显示适配器时仍如实返回
  const basicOnly = parseWindowsGpuSnapshot(JSON.stringify({
    registry: [],
    cim: [{ name: 'Microsoft Basic Display Adapter', adapterRam: 0, driverVersion: '10.0.26100.1' }]
  }))
  assert.deepEqual(basicOnly, [
    { name: 'Microsoft Basic Display Adapter', vramBytes: null, driverVersion: '10.0.26100.1' }
  ])

  // 损坏 JSON / 空文本 / 非对象容错返回空数组
  for (const invalid of ['', '{broken', 'null', '[]', '{"registry":null,"cim":null}']) {
    assert.deepEqual(parseWindowsGpuSnapshot(invalid), [])
  }
})
test('readWindowsGpus 具备进程期缓存与超时/异常零假数据降级，readHardwareSummaryAsync 透传 gpus 与可用性标记', async () => {
  clearWindowsGpuCache()
  try {
    let calls = 0
    const mockExec = async () => {
      calls += 1
      return {
        stdout: JSON.stringify({
          registry: [{ name: 'NVIDIA RTX 4090', qwMemorySize: 24 * 1024 ** 3, driverVersion: '32.0.15.7000' }],
          cim: [{ name: 'NVIDIA RTX 4090', adapterRam: 4293918720, driverVersion: '32.0.15.7000' }]
        }),
        stderr: ''
      }
    }
    const [first, second] = await Promise.all([
      readWindowsGpus({ execFile: mockExec }),
      readWindowsGpus({ execFile: mockExec })
    ])
    const third = await readWindowsGpus({ execFile: mockExec })
    assert.equal(calls, 1, '并发及后续读取应命中进程期内存缓存')
    assert.equal(first[0]!.name, 'NVIDIA RTX 4090')
    assert.equal(first[0]!.vramBytes, 24 * 1024 ** 3)
    assert.deepEqual(second, first)
    assert.deepEqual(third, first)

    // 验证同步汇总挂载
    const summary = await readHardwareSummaryAsync('win32', undefined, { ...snapshot, release: '10.0.26100' }, { execFile: mockExec })
    assert.equal(summary.fieldAvailability.gpus, true)
    assert.equal(summary.gpus.length, 1)

    // 超时或失败时不阻塞 CPU/内存返回，gpus 为空且 fieldAvailability.gpus 为 false
    clearWindowsGpuCache()
    const failedSummary = await readHardwareSummaryAsync(
      'win32',
      undefined,
      { ...snapshot, release: '10.0.26100' },
      {
        execFile: async () => {
          throw new Error('ETIMEDOUT')
        }
      }
    )
    assert.deepEqual(failedSummary.gpus, [])
    assert.equal(failedSummary.fieldAvailability.gpus, false)
    assert.equal(failedSummary.logicalCpuCount, 2)
    assert.equal(failedSummary.totalMemory, snapshot.totalMemory)
  } finally {
    clearWindowsGpuCache()
  }
})
