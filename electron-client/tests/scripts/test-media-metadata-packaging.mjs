import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createPackageWithOptions, statFile } from '@electron/asar'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { createMacUniversalPackagerOptions } from '../../scripts/package-macos-universal.mjs'
import { createWindowsPackagerOptions } from '../../scripts/windows-package-contract.mjs'
import { SHARED_DEPENDENCY_IGNORED_PATHS, pruneSharedRuntimeDependencies } from '../../scripts/dependency-package-contract.mjs'
const require = createRequire(import.meta.url)
test('Mac 和 Windows 打包均解包 ExifTool 的脚本、可执行文件和库，并裁剪文档/多语言/测试冗余', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-media-asar-'))
  try {
    const vendorName = process.platform === 'win32' ? 'exiftool-vendored.exe' : 'exiftool-vendored.pl'
    const vendorRoot = path.dirname(require.resolve(vendorName)), binaryRelative = path.relative(vendorRoot, require(vendorName)).split(path.sep).join('/')
    const source = path.join(root, 'app'), vendor = path.join(source, 'node_modules', vendorName)
    await fs.mkdir(path.dirname(vendor), { recursive: true })
    await fs.cp(vendorRoot, vendor, { recursive: true })
    const mac = createMacUniversalPackagerOptions({ sourceRoot: source, outputRoot: root, appBundleId: 'cn.ztools.audit', shortVersion: '1.1.8', buildVersion: '1.1.8004' })
    const win = createWindowsPackagerOptions({ clientRoot: source, outputRoot: root, applicationIcon: 'test.ico' })
    assert.deepEqual(mac.asar, win.asar)
    for (const options of [mac, win]) assert.equal(options.ignore.some(rule => rule.test('/node_modules/exiftool-vendored.pl/bin/lib/Image/ExifTool.pm')), false)
    // macOS 排除 Windows 专属 exiftool-vendored.exe，并保留 exiftool-vendored.pl 核心脚本
    assert.equal(mac.ignore.some(rule => rule.test('/node_modules/exiftool-vendored.exe/bin/exiftool.exe')), true)
    assert.equal(mac.ignore.some(rule => rule.test('/node_modules/exiftool-vendored.pl/bin/exiftool')), false)
    // 共享规则必须保留核心可执行文件与 Image/ExifTool.pm，排除 Geolocation.dat、Lang/*.pm、*.pod、补丁与 Perl 测试库
    for (const kept of [
      '/node_modules/exiftool-vendored.pl/bin/exiftool',
      '/node_modules/exiftool-vendored.pl/bin/lib/Image/ExifTool.pm',
      '/node_modules/exiftool-vendored.exe/bin/exiftool.exe',
      '/node_modules/exiftool-vendored.exe/bin/exiftool_files/lib/Image/ExifTool.pm'
    ]) {
      assert.equal(SHARED_DEPENDENCY_IGNORED_PATHS.some(rule => rule.test(kept)), false, kept)
    }
    for (const dropped of [
      '/node_modules/exiftool-vendored.pl/bin/lib/Image/ExifTool.pod',
      '/node_modules/exiftool-vendored.pl/bin/lib/Image/ExifTool/Geolocation.dat',
      '/node_modules/exiftool-vendored.pl/bin/lib/Image/ExifTool/Lang/zh_cn.pm',
      '/node_modules/exiftool-vendored.exe/bin/exiftool_files/Licenses_Strawberry_Perl.zip',
      '/node_modules/exiftool-vendored.exe/bin/exiftool_files/windows_exiftool.txt',
      '/node_modules/exiftool-vendored.exe/patches/a.patch',
      '/node_modules/exiftool-vendored.exe/bin/exiftool_files/lib/Test/More.pm',
      '/node_modules/exiftool-vendored.exe/bin/exiftool_files/lib/TAP/Parser.pm'
    ]) {
      assert.equal(SHARED_DEPENDENCY_IGNORED_PATHS.some(rule => rule.test(dropped)), true, dropped)
    }
    // 真实安装目录物理裁剪后仍保留主程序与核心 PM，且移除了冗余文档与语言包
    pruneSharedRuntimeDependencies({ buildPath: source })
    const archive = path.join(root, 'app.asar'); await createPackageWithOptions(source, archive, mac.asar)
    for (const name of ['index.js', binaryRelative]) {
      assert.equal(statFile(archive, path.normalize('node_modules/' + vendorName + '/' + name)).unpacked, true)
    }
    if (process.platform === 'win32') {
      assert.equal(statFile(archive, path.normalize('node_modules/exiftool-vendored.exe/bin/exiftool_files/lib/Image/ExifTool.pm')).unpacked, true)
      await assert.rejects(fs.access(path.join(source, 'node_modules/exiftool-vendored.exe/bin/exiftool_files/Licenses_Strawberry_Perl.zip')))
      await assert.rejects(fs.access(path.join(source, 'node_modules/exiftool-vendored.exe/bin/exiftool_files/lib/Image/ExifTool/Geolocation.dat')))
    } else {
      assert.equal(statFile(archive, path.normalize('node_modules/exiftool-vendored.pl/bin/lib/Image/ExifTool.pm')).unpacked, true)
    }
    if (process.platform === 'darwin') {
      const bin = path.join(archive + '.unpacked', 'node_modules/exiftool-vendored.pl/bin/exiftool')
      assert.match(execFileSync('/usr/bin/perl', [bin, '-config', '', '-ver'], { encoding: 'utf8', timeout: 30000 }), /^13\.59/)
    }
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})
