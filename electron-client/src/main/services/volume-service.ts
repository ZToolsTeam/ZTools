import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

export interface SystemVolume {
  path: string
  label: string
  fileSystem: string
  totalBytes: number
  usedBytes: number
  availableBytes: number
  /** 同一 APFS 容器的卷共享容量，汇总时只能计入一次。 */
  capacityGroup: string
}
export interface SystemVolumeSnapshot { volumes: SystemVolume[]; partial: boolean; errors: string[] }
interface MountedVolume { path: string; label: string; fileSystem: string; capacityGroup: string }
export interface VolumeDependencies {
  run(file: string, args: string[], input?: string): Promise<string>
  statfs(path: string): Promise<{ blocks: number; bsize: number; bfree: number; bavail: number }>
}
const dependencies: VolumeDependencies = {
  run(file, args, input) {
    return new Promise((resolve, reject) => {
      const child = execFile(file, args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout))
      child.stdin?.on('error', () => { /* 子进程退出由回调报告。 */ })
      child.stdin?.end(input)
    })
  },
  statfs: (target) => fs.statfs(target)
}

function isUserFacingMacMount(mount: unknown): mount is string {
  if (typeof mount !== 'string' || !mount.startsWith('/') || /[\0\r\n]/.test(mount)) return false
  if (mount === '/') return true
  if (!mount.startsWith('/Volumes/')) return false
  const name = mount.slice('/Volumes/'.length).replace(/\/+$/, '')
  return name.length > 0 && !name.includes('/') && !name.startsWith('.') && !name.startsWith('com.apple.TimeMachine.')
}

/** 拿不到挂载标志时按 APFS 系统角色卷的固定挂载名兜底排除（恢复、预启动、虚拟内存、更新卷）。 */
const MAC_SYSTEM_VOLUME_MOUNTS = new Set(['/Volumes/Recovery', '/Volumes/Preboot', '/Volumes/VM', '/Volumes/Update'])

export interface MacVolumeFilter {
  /** `mount` 输出中带 nobrowse 标志的挂载点（访达不显示的系统卷）；未提供时按系统卷名兜底。 */
  hiddenMounts?: ReadonlySet<string> | undefined
}

/**
 * 解析 `/sbin/mount` 输出，返回带 nobrowse 标志的挂载点。
 * 行格式：`<设备> on <挂载点> (<文件系统>, <标志>...)`；挂载点可含空格与括号，按最后一个 ` (` 切分。
 */
export function parseMacNobrowseMounts(text: string): Set<string> {
  const hidden = new Set<string>()
  let parsedLines = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trimEnd()
    if (!trimmed) continue
    const on = trimmed.indexOf(' on ')
    const open = trimmed.lastIndexOf(' (')
    if (on < 0 || open <= on + 4 || !trimmed.endsWith(')')) continue
    parsedLines++
    const mount = trimmed.slice(on + 4, open)
    const flags = trimmed.slice(open + 2, -1).split(',').map(flag => flag.trim().toLowerCase())
    if (flags.includes('nobrowse')) hidden.add(mount)
  }
  if (parsedLines === 0) throw new Error('Invalid mount table format')
  return hidden
}

export function parseMacVolumes(data: unknown, filter: MacVolumeFilter = {}): MountedVolume[] {
  const root = data as { AllDisksAndPartitions?: unknown[] }
  if (!Array.isArray(root?.AllDisksAndPartitions)) throw new Error('Invalid mounted volume list format')
  const mounted = new Map<string, MountedVolume>()
  const isHidden = (mount: string) => mount !== '/' && (filter.hiddenMounts ? filter.hiddenMounts.has(mount) : MAC_SYSTEM_VOLUME_MOUNTS.has(mount.replace(/\/+$/, '')))
  const visit = (value: unknown, group = '', fsType = '') => {
    if (!value || typeof value !== 'object') return
    const row = value as Record<string, unknown>
    const apfs = row.Content === 'Apple_APFS_Container'
    const nextGroup = apfs ? String(row.DeviceIdentifier || '') : group
    const nextFs = apfs ? 'APFS' : fsType || (row.Content === 'Apple_HFS' ? 'HFS+' : '')
    const add = (mount: unknown) => {
      if (!isUserFacingMacMount(mount)) return
      // 系统内部卷（OSInternal）与访达不显示的 nobrowse 卷（如 /Volumes/Recovery）不是用户分区，清理类功能不能把它们当目标。
      if (mount !== '/' && row.OSInternal === true) return
      if (isHidden(mount)) return
      mounted.set(mount, { path: mount, label: String(row.VolumeName || mount), fileSystem: nextFs, capacityGroup: nextGroup || String(row.DeviceIdentifier || mount) })
    }
    add(row.MountPoint)
    if (Array.isArray(row.MountedSnapshots)) {
      for (const snapshot of row.MountedSnapshots) {
        if (snapshot && typeof snapshot === 'object' && (snapshot as { SnapshotMountPoint?: unknown }).SnapshotMountPoint === '/') add('/')
      }
    }
    for (const key of ['Partitions', 'APFSVolumes']) {
      if (Array.isArray(row[key])) for (const item of row[key]) visit(item, nextGroup, nextFs)
    }
  }
  for (const disk of root.AllDisksAndPartitions) visit(disk)
  return [...mounted.values()]
}

export async function listSystemVolumes(platform: NodeJS.Platform = process.platform, deps: VolumeDependencies = dependencies): Promise<SystemVolumeSnapshot> {
  if (platform === 'win32') {
    const executable = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const text = await deps.run(executable, ['-NoProfile', '-NonInteractive', '-Command', "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; @(Get-CimInstance Win32_Volume | Where-Object { $_.Name -and $_.Name -notlike '\\\\?\\Volume*' -and $_.Capacity -gt 0 } | Select-Object Name,Label,FileSystem,Capacity,FreeSpace,DeviceID) | ConvertTo-Json -Compress"])
    const body = text.replace(/^\uFEFF/, '').trim()
    // PowerShell 5.1 对空数组 ConvertTo-Json 不输出任何内容
    if (!body) throw new Error('No mounted volumes detected')
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch { throw new Error('Mounted volume list output is not valid JSON') }
    const rows: unknown[] = Array.isArray(parsed) ? parsed : parsed ? [parsed] : []
    const volumes: SystemVolume[] = []
    const errors: string[] = []
    for (const value of rows) {
      if (!value || typeof value !== 'object') { errors.push('Invalid mounted volume entry'); continue }
      const row = value as Record<string, unknown>
      if (typeof row.Name === 'string' && /^\\\\[?.]\\volume\{/i.test(row.Name)) continue
      // null（如 BitLocker 锁定卷读不到剩余空间）不能按 0 处理，否则会显示成“已用 100%”
      const totalBytes = typeof row.Capacity === 'number' ? row.Capacity : Number.NaN, availableBytes = typeof row.FreeSpace === 'number' ? row.FreeSpace : Number.NaN
      const name = typeof row.Name === 'string' ? row.Name : ''
      if (!name || !path.win32.isAbsolute(name)) { errors.push('Invalid mounted volume path'); continue }
      if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(availableBytes) || availableBytes < 0 || availableBytes > totalBytes) { errors.push(`${name}: failed to read volume capacity`); continue }
      volumes.push({ path: name, label: String(row.Label || name), fileSystem: String(row.FileSystem || ''), totalBytes, availableBytes, usedBytes: totalBytes - availableBytes, capacityGroup: String(row.DeviceID || name) })
    }
    if (!volumes.length) throw new Error(errors.join('; ') || 'No mounted volumes detected')
    return { volumes, partial: errors.length > 0, errors }
  }
  if (platform !== 'darwin') throw new Error('Mounted volume enumeration is not supported on this platform')
  const plist = await deps.run('/usr/sbin/diskutil', ['list', '-plist'])
  const diskList: unknown = JSON.parse(await deps.run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], plist))
  let hiddenMounts: Set<string> | undefined
  try {
    hiddenMounts = parseMacNobrowseMounts(await deps.run('/sbin/mount', []))
  } catch (error) {
    // 读不到挂载标志时退回按系统卷名排除，仍然不会把恢复卷等列为用户分区。
    console.warn('[VolumeService] 读取挂载标志失败，按系统卷名过滤:', error instanceof Error ? error.message : String(error))
  }
  const mounts = parseMacVolumes(diskList, { hiddenMounts })
  const errors: string[] = []
  const volumes: SystemVolume[] = []
  await Promise.all(mounts.map(async mount => {
    try {
      const stat = await deps.statfs(mount.path)
      const totalBytes = stat.blocks * stat.bsize, availableBytes = stat.bavail * stat.bsize
      const usedBytes = Math.max(0, totalBytes - stat.bfree * stat.bsize)
      if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(availableBytes) || availableBytes < 0 || availableBytes > totalBytes) throw new Error('Invalid volume capacity')
      volumes.push({ ...mount, totalBytes, usedBytes, availableBytes })
    } catch (error) { errors.push(`${mount.path}: ${error instanceof Error ? error.message : String(error)}`) }
  }))
  if (!volumes.length) throw new Error(errors.join('; ') || 'No mounted volumes detected')
  volumes.sort((a, b) => a.path.localeCompare(b.path))
  return { volumes, partial: errors.length > 0, errors }
}
