import test from 'node:test'
import assert from 'node:assert/strict'
import { listSystemVolumes, parseMacNobrowseMounts, parseMacVolumes, type VolumeDependencies } from '../../src/main/services/volume-service.js'

function macDeps(failing = ''): VolumeDependencies {
  return {
    async run(file) {
      if (file.endsWith('diskutil')) return 'plist'
      return JSON.stringify({ AllDisksAndPartitions: [
        { Content: 'Apple_APFS_Container', DeviceIdentifier: 'disk3', APFSVolumes: [
          { MountPoint: '/', VolumeName: 'System' },
          { MountPoint: '/System/Volumes/Data', VolumeName: 'Data' },
          { MountPoint: '/System/Volumes/VM', VolumeName: 'VM' },
          { MountPoint: '/Volumes/工作盘', VolumeName: '工作盘', MountedSnapshots: [{ SnapshotMountPoint: '/Volumes/com.apple.TimeMachine.localsnapshots/Backups.backupdb' }] }
        ] },
        { Content: 'Apple_APFS_Container', DeviceIdentifier: 'disk7', APFSVolumes: [{ MountPoint: '/Volumes/外置盘', VolumeName: '外置盘' }] }
      ] })
    },
    async statfs(target) { if (target === failing) throw new Error('EACCES'); return { blocks: 100, bsize: 1024, bfree: 40, bavail: 35 } }
  }
}
test('挂载卷：macOS过滤 /System/Volumes/* 与快照，保留真实用户卷且同容器共享组', async () => {
  const result = await listSystemVolumes('darwin', macDeps())
  assert.deepEqual(result.volumes.map(v => v.path).sort(), ['/', '/Volumes/外置盘', '/Volumes/工作盘'])
  assert.equal(result.partial, false)
  assert.equal(result.volumes.find(v => v.path === '/')?.capacityGroup, 'disk3')
  assert.equal(result.volumes.find(v => v.path === '/Volumes/工作盘')?.capacityGroup, 'disk3')
  assert.equal(result.volumes.find(v => v.path === '/Volumes/外置盘')?.capacityGroup, 'disk7')
  assert.equal(result.volumes[0]?.totalBytes, 102400)
})
// 取自真机 diskutil list -plist 的结构：/Volumes/Recovery 与系统盘同容器、OSInternal=false，只能靠 nobrowse 或卷名识别
const realMacDiskList = { AllDisksAndPartitions: [
  { Content: 'Apple_APFS_Container', DeviceIdentifier: 'disk1', OSInternal: true, APFSVolumes: [
    { MountPoint: '/System/Volumes/iSCPreboot', VolumeName: 'iSCPreboot', OSInternal: true }
  ] },
  { Content: 'Apple_APFS_Container', DeviceIdentifier: 'disk3', OSInternal: false, APFSVolumes: [
    { VolumeName: 'Macintosh HD', OSInternal: false, MountedSnapshots: [{ SnapshotMountPoint: '/' }] },
    { MountPoint: '/System/Volumes/Preboot', VolumeName: 'Preboot', OSInternal: false },
    { MountPoint: '/Volumes/Recovery', VolumeName: 'Recovery', OSInternal: false },
    { MountPoint: '/System/Volumes/Data', VolumeName: 'Data', OSInternal: false }
  ] },
  { Content: 'Apple_APFS_Container', DeviceIdentifier: 'disk9', APFSVolumes: [
    { MountPoint: '/Volumes/Backup (2024) on disk', VolumeName: 'Backup (2024) on disk' },
    { MountPoint: '/Volumes/Hidden Helper', VolumeName: 'Hidden Helper' },
    { MountPoint: '/Volumes/Internal', VolumeName: 'Internal', OSInternal: true }
  ] }
] }
const realMountTable = [
  '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
  'devfs on /dev (devfs, local, nobrowse)',
  '/dev/disk3s2 on /System/Volumes/Preboot (apfs, local, journaled, nobrowse)',
  '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)',
  '/dev/disk3s3 on /Volumes/Recovery (apfs, local, journaled, nobrowse)',
  '/dev/disk9s1 on /Volumes/Backup (2024) on disk (apfs, local, nodev, nosuid, journaled, noowners)',
  '/dev/disk9s2 on /Volumes/Hidden Helper (hfs, local, nobrowse)',
  ''
].join('\n')
test('挂载卷：macOS 按 nobrowse 标志排除 /Volumes/Recovery 等系统卷，保留含空格括号的用户卷', async () => {
  const hidden = parseMacNobrowseMounts(realMountTable)
  assert.equal(hidden.has('/Volumes/Recovery'), true)
  assert.equal(hidden.has('/Volumes/Hidden Helper'), true)
  assert.equal(hidden.has('/Volumes/Backup (2024) on disk'), false)
  assert.equal(hidden.has('/'), false)
  const calls: string[] = []
  const result = await listSystemVolumes('darwin', {
    async run(file) {
      calls.push(file)
      if (file.endsWith('diskutil')) return 'plist'
      if (file === '/sbin/mount') return realMountTable
      return JSON.stringify(realMacDiskList)
    },
    async statfs() { return { blocks: 100, bsize: 1024, bfree: 40, bavail: 35 } }
  })
  assert.ok(calls.includes('/sbin/mount'))
  assert.deepEqual(result.volumes.map(v => v.path), ['/', '/Volumes/Backup (2024) on disk'])
})
test('挂载卷：mount 不可用或输出损坏时按系统卷名兜底，恢复卷仍不会被列为用户分区', async () => {
  for (const mountOutput of [() => { throw new Error('spawn EPERM') }, () => '', () => 'garbage output without flags']) {
    const result = await listSystemVolumes('darwin', {
      async run(file) {
        if (file.endsWith('diskutil')) return 'plist'
        if (file === '/sbin/mount') return mountOutput()
        return JSON.stringify(realMacDiskList)
      },
      async statfs() { return { blocks: 100, bsize: 1024, bfree: 40, bavail: 35 } }
    })
    // 名单兜底只排除系统角色卷名，用户自建的 Hidden Helper 无标志可判时如实保留
    assert.deepEqual(result.volumes.map(v => v.path), ['/', '/Volumes/Backup (2024) on disk', '/Volumes/Hidden Helper'])
  }
  assert.throws(() => parseMacNobrowseMounts(''), /Invalid mount table format/)
  assert.throws(() => parseMacNobrowseMounts('no mount rows here'), /Invalid mount table format/)
  // 根卷即使出现在隐藏集合中也必须保留；OSInternal 卷一律排除
  const parsed = parseMacVolumes(realMacDiskList, { hiddenMounts: new Set(['/']) })
  assert.deepEqual(parsed.map(v => v.path).sort(), ['/', '/Volumes/Backup (2024) on disk', '/Volumes/Hidden Helper', '/Volumes/Recovery'])
  assert.throws(() => parseMacVolumes({}), /Invalid mounted volume list format/)
})
test('挂载卷：Windows包含Z盘和目录挂载点，过滤未挂载的 EFI/恢复分区 Volume GUID', async () => {
  const result = await listSystemVolumes('win32', { ...macDeps(), run: async () => JSON.stringify([
    { Name: '\\\\?\\Volume{d6386274-0000-0000-0000-100000000000}\\', Capacity: 104857600, FreeSpace: 50000000, FileSystem: 'FAT32', DeviceID: 'efi' },
    { Name: 'Z:\\', Capacity: 100, FreeSpace: 40, FileSystem: 'NTFS', DeviceID: 'v1' },
    { Name: 'C:\\mount\\', Capacity: 200, FreeSpace: 50, FileSystem: 'ReFS', DeviceID: 'v2' }
  ]) })
  assert.deepEqual(result.volumes.map(v => v.path), ['Z:\\', 'C:\\mount\\'])
  assert.equal(result.volumes[1]?.fileSystem, 'ReFS')
})
test('挂载卷：单卷无权限标partial，命令失败/损坏载荷不伪装空成功', async () => {
  const partial = await listSystemVolumes('darwin', macDeps('/Volumes/外置盘'))
  assert.equal(partial.partial, true)
  assert.match(partial.errors[0]!, /EACCES/)
  await assert.rejects(listSystemVolumes('darwin', { ...macDeps(), run: async () => { throw new Error('timeout') } }), /timeout/)
  await assert.rejects(listSystemVolumes('win32', { ...macDeps(), run: async () => '{' }))
})
test('挂载卷：Windows 单卷容量为 null（如 BitLocker 锁定）只标 partial，不按 0 显示成已用 100%，也不连累其它卷', async () => {
  const result = await listSystemVolumes('win32', { ...macDeps(), run: async () => JSON.stringify([
    { Name: 'C:\\', Capacity: 1000, FreeSpace: 400, FileSystem: 'NTFS', DeviceID: 'c' },
    { Name: 'D:\\', Capacity: 2000, FreeSpace: null, FileSystem: 'NTFS', DeviceID: 'd' },
    { Name: 'E:\\', Capacity: '3000', FreeSpace: 10, FileSystem: 'NTFS', DeviceID: 'e' },
    { Name: 'F:\\', Capacity: 100, FreeSpace: 200, FileSystem: 'NTFS', DeviceID: 'f' },
    { Name: 'relative', Capacity: 100, FreeSpace: 10 },
    'garbage'
  ]) })
  assert.deepEqual(result.volumes.map(v => v.path), ['C:\\'])
  assert.equal(result.volumes[0]?.usedBytes, 600)
  assert.equal(result.partial, true)
  assert.deepEqual(result.errors, ['D:\\: failed to read volume capacity', 'E:\\: failed to read volume capacity', 'F:\\: failed to read volume capacity', 'Invalid mounted volume path', 'Invalid mounted volume entry'])
})
test('挂载卷：Windows 空输出 / 全部卷失败 / 命令失败如实报错', async () => {
  await assert.rejects(listSystemVolumes('win32', { ...macDeps(), run: async () => '' }), /No mounted volumes detected/)
  await assert.rejects(listSystemVolumes('win32', { ...macDeps(), run: async () => '\uFEFF{"Name":"C:\\\\","Capacity":100,"FreeSpace":null}' }), /C:\\: failed to read volume capacity/)
  await assert.rejects(listSystemVolumes('win32', { ...macDeps(), run: async () => 'Get-CimInstance : 拒绝访问' }), /not valid JSON/)
  await assert.rejects(listSystemVolumes('win32', { ...macDeps(), run: async () => { throw Object.assign(new Error('Command failed'), { code: 1 }) } }), /Command failed/)
})
