import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'

const execFileAsync = promisify(execFile)

/** 硬件显卡信息（来自系统注册表 64 位显存与 CIM 视频控制器） */
export interface HardwareGpuInfo {
  name: string
  vramBytes: number | null
  driverVersion: string | null
}

export interface HardwareSummary {
  platform: 'windows' | 'macos'
  osVersion: string
  processArch: 'ia32' | 'x64' | 'arm64'
  cpuModels: string[]
  logicalCpuCount: number
  totalMemory: number
  gpus: HardwareGpuInfo[]
  fieldAvailability: {
    cpuModels: boolean
    logicalCpuCount: boolean
    totalMemory: boolean
    osVersion: boolean
    gpus: boolean
  }
}

export interface HardwareSnapshotInput {
  cpus: ReturnType<typeof os.cpus>
  totalMemory: number
  release: string
  processArch: string
  gpus?: readonly HardwareGpuInfo[]
}

export type WindowsGpuExecFile = (
  file: string,
  args: readonly string[],
  options: { encoding: 'utf8'; timeout: number; windowsHide: boolean; maxBuffer: number }
) => Promise<{ stdout: string; stderr: string }>

export interface ReadWindowsGpusOptions {
  /** 注入自定义子进程执行器（主要用于单元测试） */
  execFile?: WindowsGpuExecFile | undefined
  /** PowerShell 采集超时毫秒数，默认 4000ms */
  timeoutMs?: number | undefined
  /** 跳过进程期内存缓存直接重新采集 */
  bypassCache?: boolean | undefined
}

const DEFAULT_GPU_QUERY_TIMEOUT_MS = 4_000
const MAX_GPU_COUNT = 16
const BASIC_DISPLAY_ADAPTER_RE = /^microsoft\s+(?:basic\s+display\s+adapter|基本显示适配器|remote\s+display\s+adapter)$/i

/**
 * Windows GPU 采集脚本：
 * 1. 读取显示设备类注册表（{4d36e968-e325-11ce-bfc1-08002be10318}\0*）中的 64 位 HardwareInformation.qwMemorySize，
 *    同时兼容 REG_QWORD 整数与 8 字节 REG_BINARY 字节序，规避 Win32_VideoController.AdapterRAM 32 位 >=4GB 溢出截断；
 * 2. 读取 Get-CimInstance Win32_VideoController 作为显卡清单与驱动版本/PNP 设备 ID 关联源。
 */
const WINDOWS_GPU_QUERY_PS = [
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  '$OutputEncoding = [Console]::OutputEncoding',
  'function Convert-RegBytesToUInt64($val) {',
  '  if ($null -eq $val) { return $null }',
  '  if ($val -is [byte[]]) {',
  '    if ($val.Length -ge 8) { return [BitConverter]::ToUInt64($val, 0) }',
  '    if ($val.Length -ge 4) { return [uint64][BitConverter]::ToUInt32($val, 0) }',
  '    return $null',
  '  }',
  '  try {',
  '    $num = [decimal]$val',
  '    if ($num -gt 0) { return [uint64]$num }',
  '  } catch {}',
  '  return $null',
  '}',
  '$regList = @()',
  'try {',
  '  $keys = Get-ChildItem -Path "HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}" -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match "^\\d{4}$" }',
  '  foreach ($key in $keys) {',
  '    try {',
  '      $props = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction Stop',
  '      $desc = [string]$props.DriverDesc',
  '      if ([string]::IsNullOrWhiteSpace($desc)) {',
  '        $adapterStr = $props."HardwareInformation.AdapterString"',
  '        if ($adapterStr -is [byte[]]) { $desc = [System.Text.Encoding]::Unicode.GetString($adapterStr).Trim([char]0) }',
  '        else { $desc = [string]$adapterStr }',
  '      }',
  '      if ([string]::IsNullOrWhiteSpace($desc)) { continue }',
  '      $regList += [PSCustomObject]@{',
  '        name = $desc.Trim()',
  '        qwMemorySize = Convert-RegBytesToUInt64 $props."HardwareInformation.qwMemorySize"',
  '        memorySize = Convert-RegBytesToUInt64 $props."HardwareInformation.MemorySize"',
  '        driverVersion = if ($props.DriverVersion) { ([string]$props.DriverVersion).Trim() } else { $null }',
  '        matchingDeviceId = if ($props.MatchingDeviceId) { ([string]$props.MatchingDeviceId).Trim() } else { $null }',
  '      }',
  '    } catch {}',
  '  }',
  '} catch {}',
  '$cimList = @()',
  'try {',
  '  $controllers = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue)',
  '  foreach ($c in $controllers) {',
  '    $cName = [string]$c.Name',
  '    if ([string]::IsNullOrWhiteSpace($cName)) { continue }',
  '    $cimList += [PSCustomObject]@{',
  '      name = $cName.Trim()',
  '      adapterRam = $c.AdapterRAM',
  '      driverVersion = if ($c.DriverVersion) { ([string]$c.DriverVersion).Trim() } else { $null }',
  '      pnpDeviceId = if ($c.PNPDeviceID) { ([string]$c.PNPDeviceID).Trim() } else { $null }',
  '    }',
  '  }',
  '} catch {}',
  '@{ registry = @($regList); cim = @($cimList) } | ConvertTo-Json -Compress -Depth 4'
].join('\n')

const WINDOWS_GPU_QUERY_ENCODED = Buffer.from(WINDOWS_GPU_QUERY_PS, 'utf16le').toString('base64')

function sanitizeControlText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength)
}

function normalizePositiveVramBytes(value: unknown): number | null {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value > 0) return value
    if (Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER) {
      return Math.trunc(value)
    }
    return null
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }
  return null
}

function normalizeGpuNameKey(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim()
}

function extractPciVenDevKey(rawId: unknown): string | null {
  if (typeof rawId !== 'string') return null
  const match = rawId.match(/VEN_([0-9A-F]{4})&DEV_([0-9A-F]{4})/i)
  if (!match?.[1] || !match[2]) return null
  return `${match[1].toUpperCase()}:${match[2].toUpperCase()}`
}

function toRecordArray(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
  }
  if (raw && typeof raw === 'object') {
    return [raw as Record<string, unknown>]
  }
  return []
}

function sanitizeGpuList(rawGpus: readonly HardwareGpuInfo[] | undefined): HardwareGpuInfo[] {
  if (!Array.isArray(rawGpus) || rawGpus.length === 0) return []
  const cleaned: HardwareGpuInfo[] = []
  for (const gpu of rawGpus) {
    if (!gpu || typeof gpu !== 'object') continue
    const name = sanitizeControlText(gpu.name, 256)
    if (!name) continue
    const vramBytes = normalizePositiveVramBytes(gpu.vramBytes)
    const driverVersionRaw = sanitizeControlText(gpu.driverVersion, 128)
    cleaned.push({
      name,
      vramBytes,
      driverVersion: driverVersionRaw || null
    })
    if (cleaned.length >= MAX_GPU_COUNT) break
  }
  return cleaned
}

/**
 * 解析 Windows PowerShell 返回的注册表 64 位显存与 CIM 显卡融合快照：
 * - 优先采信 64 位 `HardwareInformation.qwMemorySize`（避免 32 位 `AdapterRAM` >= 4GB 截断溢出）；
 * - 若同时存在真实独立/核显与 Microsoft Basic Display Adapter，自动过滤基础显示适配器；
 * - 按显存降序排列有效显卡，无效/损坏 JSON 安全返回空数组。
 */
export function parseWindowsGpuSnapshot(rawJson: string): HardwareGpuInfo[] {
  const trimmed = typeof rawJson === 'string' ? rawJson.replace(/^\uFEFF/, '').trim() : ''
  if (!trimmed) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return []
  }
  const doc = parsed as Record<string, unknown>
  const registryEntries = toRecordArray(doc.registry).map((rec) => {
    const name = sanitizeControlText(rec.name, 256)
    const qwMemorySize = normalizePositiveVramBytes(rec.qwMemorySize)
    const memorySize = normalizePositiveVramBytes(rec.memorySize)
    const driverVersion = sanitizeControlText(rec.driverVersion, 128) || null
    const matchingDeviceId = sanitizeControlText(rec.matchingDeviceId, 256)
    return {
      name,
      nameKey: normalizeGpuNameKey(name),
      pciKey: extractPciVenDevKey(matchingDeviceId),
      matchingIdLower: matchingDeviceId.toLowerCase(),
      vramBytes: qwMemorySize ?? memorySize,
      driverVersion
    }
  }).filter((item) => item.name.length > 0)

  const cimEntries = toRecordArray(doc.cim).map((rec) => {
    const name = sanitizeControlText(rec.name, 256)
    const adapterRam = normalizePositiveVramBytes(rec.adapterRam)
    const driverVersion = sanitizeControlText(rec.driverVersion, 128) || null
    const pnpDeviceId = sanitizeControlText(rec.pnpDeviceId, 256)
    return {
      name,
      nameKey: normalizeGpuNameKey(name),
      pciKey: extractPciVenDevKey(pnpDeviceId),
      pnpIdLower: pnpDeviceId.toLowerCase(),
      adapterRam,
      driverVersion
    }
  }).filter((item) => item.name.length > 0)

  const usedRegistryIndexes = new Set<number>()
  const merged: HardwareGpuInfo[] = []

  const findMatchingRegistry = (cim: (typeof cimEntries)[number]) => {
    // 1. 优先按完整 MatchingDeviceId 前缀或 PCI VEN/DEV + 同名匹配
    for (let i = 0; i < registryEntries.length; i++) {
      if (usedRegistryIndexes.has(i)) continue
      const reg = registryEntries[i]!
      if (reg.matchingIdLower && cim.pnpIdLower && cim.pnpIdLower.startsWith(reg.matchingIdLower)) {
        usedRegistryIndexes.add(i)
        return reg
      }
    }
    // 2. 按 PCI VEN/DEV 匹配
    if (cim.pciKey) {
      for (let i = 0; i < registryEntries.length; i++) {
        if (usedRegistryIndexes.has(i)) continue
        const reg = registryEntries[i]!
        if (reg.pciKey && reg.pciKey === cim.pciKey) {
          usedRegistryIndexes.add(i)
          return reg
        }
      }
    }
    // 3. 按规范化名称匹配
    for (let i = 0; i < registryEntries.length; i++) {
      if (usedRegistryIndexes.has(i)) continue
      const reg = registryEntries[i]!
      if (reg.nameKey === cim.nameKey) {
        usedRegistryIndexes.add(i)
        return reg
      }
    }
    return null
  }

  if (cimEntries.length > 0) {
    for (const cim of cimEntries) {
      const matchedReg = findMatchingRegistry(cim)
      merged.push({
        name: cim.name,
        vramBytes: matchedReg?.vramBytes ?? cim.adapterRam,
        driverVersion: cim.driverVersion ?? matchedReg?.driverVersion ?? null
      })
    }
  } else {
    for (const reg of registryEntries) {
      merged.push({
        name: reg.name,
        vramBytes: reg.vramBytes,
        driverVersion: reg.driverVersion
      })
    }
  }

  // 同名去重合并：保留较大显存与非空驱动版本
  const dedupedByName = new Map<string, HardwareGpuInfo>()
  for (const gpu of merged) {
    const key = normalizeGpuNameKey(gpu.name)
    const existing = dedupedByName.get(key)
    if (!existing) {
      dedupedByName.set(key, { ...gpu })
      continue
    }
    if (gpu.vramBytes !== null && (existing.vramBytes === null || gpu.vramBytes > existing.vramBytes)) {
      existing.vramBytes = gpu.vramBytes
    }
    if (!existing.driverVersion && gpu.driverVersion) {
      existing.driverVersion = gpu.driverVersion
    }
  }

  let list = [...dedupedByName.values()]
  const realAdapters = list.filter((gpu) => !BASIC_DISPLAY_ADAPTER_RE.test(gpu.name))
  if (realAdapters.length > 0) {
    list = realAdapters
  }

  return list
    .map((gpu, index) => ({ gpu, index }))
    .sort((a, b) => {
      const va = a.gpu.vramBytes ?? -1
      const vb = b.gpu.vramBytes ?? -1
      return vb - va || a.index - b.index
    })
    .slice(0, MAX_GPU_COUNT)
    .map((entry) => entry.gpu)
}

let cachedWindowsGpus: HardwareGpuInfo[] | null = null
let inFlightWindowsGpus: Promise<HardwareGpuInfo[]> | null = null

/** 重置 Windows GPU 进程期缓存（供单元测试隔离） */
export function clearWindowsGpuCache(): void {
  cachedWindowsGpus = null
  inFlightWindowsGpus = null
}

function resolveWindowsPowerShellPath(): string {
  const windowsRoot = process.env.SystemRoot?.trim() || 'C:\\Windows'
  return path.win32.join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

async function runWindowsGpuQuery(
  runner: WindowsGpuExecFile,
  timeoutMs: number
): Promise<{ ok: boolean; gpus: HardwareGpuInfo[] }> {
  try {
    const { stdout } = await runner(
      resolveWindowsPowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', WINDOWS_GPU_QUERY_ENCODED],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      }
    )
    const trimmed = String(stdout ?? '').trim()
    if (!trimmed) {
      return { ok: false, gpus: [] }
    }
    const gpus = parseWindowsGpuSnapshot(trimmed)
    return { ok: gpus.length > 0, gpus }
  } catch {
    return { ok: false, gpus: [] }
  }
}

/**
 * 异步采集 Windows GPU 显卡列表（含进程期内存缓存与并发去重）；
 * 失败或超时时如实返回空数组，绝不抛错阻塞 CPU/内存读取，也不编造假数据。
 */
export async function readWindowsGpus(options: ReadWindowsGpusOptions = {}): Promise<HardwareGpuInfo[]> {
  const useCache = !options.bypassCache
  if (useCache && cachedWindowsGpus !== null) {
    return cachedWindowsGpus.map((gpu) => ({ ...gpu }))
  }
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_GPU_QUERY_TIMEOUT_MS
  const runner: WindowsGpuExecFile = options.execFile
    ?? ((file, args, opts) => execFileAsync(file, [...args], opts))

  if (useCache && inFlightWindowsGpus) {
    const shared = await inFlightWindowsGpus
    return shared.map((gpu) => ({ ...gpu }))
  }

  const task = runWindowsGpuQuery(runner, timeoutMs).then((result) => {
    if (useCache && result.ok) {
      cachedWindowsGpus = result.gpus.map((gpu) => ({ ...gpu }))
    }
    return result.gpus
  })

  if (useCache) {
    inFlightWindowsGpus = task
    try {
      const gpus = await task
      return gpus.map((gpu) => ({ ...gpu }))
    } finally {
      if (inFlightWindowsGpus === task) {
        inFlightWindowsGpus = null
      }
    }
  }

  const gpus = await task
  return gpus.map((gpu) => ({ ...gpu }))
}

/** OS-reported logical CPU, physical memory and optional GPU summary; no sensor, serial number, native machine architecture or file paths. */
export function readHardwareSummary(
  platform: NodeJS.Platform,
  productVersion?: string,
  snapshot: HardwareSnapshotInput = {
    cpus: os.cpus(),
    totalMemory: os.totalmem(),
    release: os.release(),
    processArch: process.arch
  }
): HardwareSummary {
  if (platform !== 'win32' && platform !== 'darwin') {
    throw new ZToolsError(errorCodes.notSupported, 'Hardware summary is not supported on this platform')
  }
  if (
    !Array.isArray(snapshot.cpus) ||
    snapshot.cpus.length > 65536 ||
    !Number.isSafeInteger(snapshot.totalMemory) ||
    snapshot.totalMemory < 0 ||
    !['ia32', 'x64', 'arm64'].includes(snapshot.processArch)
  ) {
    throw new ZToolsError(errorCodes.internalError, 'Failed to read hardware summary')
  }
  const cpuModels = [
    ...new Set(
      snapshot.cpus
        .map((cpu) => (typeof cpu.model === 'string' ? sanitizeControlText(cpu.model, 512) : ''))
        .filter(Boolean)
    )
  ].slice(0, 32)
  const rawVersion = platform === 'darwin' ? productVersion : snapshot.release
  const osVersion = typeof rawVersion === 'string' && /^\d+(?:\.\d+){1,3}$/.test(rawVersion) ? rawVersion : ''
  const gpus = sanitizeGpuList(snapshot.gpus)
  return {
    platform: platform === 'darwin' ? 'macos' : 'windows',
    osVersion,
    processArch: snapshot.processArch as HardwareSummary['processArch'],
    cpuModels,
    logicalCpuCount: snapshot.cpus.length,
    totalMemory: snapshot.totalMemory,
    gpus,
    fieldAvailability: {
      cpuModels: cpuModels.length > 0,
      logicalCpuCount: snapshot.cpus.length > 0,
      totalMemory: snapshot.totalMemory > 0,
      osVersion: !!osVersion,
      gpus: gpus.length > 0
    }
  }
}

/**
 * 异步读取完整硬件概要：在同步 CPU/内存/系统版本基础上，Windows 平台补充真实 64 位显存与驱动版本采集。
 */
export async function readHardwareSummaryAsync(
  platform: NodeJS.Platform,
  productVersion?: string,
  snapshot: HardwareSnapshotInput = {
    cpus: os.cpus(),
    totalMemory: os.totalmem(),
    release: os.release(),
    processArch: process.arch
  },
  gpuOptions?: ReadWindowsGpusOptions
): Promise<HardwareSummary> {
  // 先行校验平台与基础快照，保证不支持的平台立即抛错
  const baseSummary = readHardwareSummary(platform, productVersion, snapshot)
  if (platform !== 'win32' || snapshot.gpus !== undefined) {
    return baseSummary
  }
  const gpus = await readWindowsGpus(gpuOptions)
  return readHardwareSummary(platform, productVersion, { ...snapshot, gpus })
}
