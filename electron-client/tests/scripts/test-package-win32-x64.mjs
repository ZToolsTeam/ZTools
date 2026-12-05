import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createWindowsApplicationManifest,
  createWindowsPackagerOptions,
  getWindowsArtifactRoot,
  getWindowsInstallerFileName,
  getWindowsPortableZipFileName,
  resolveWindowsNativeSidecarSources,
  resolveWindowsReleaseVersion,
  rewritePackagedWindowsAppVersion,
  stageWindowsNativeSidecars,
  validateWindowsReleaseVersion,
  verifyWindowsNativeNodeBindings,
  verifyWindowsNativeSidecars,
  verifyWindowsPathAccessBrokerDependency,
  WINDOWS_CANVAS_ASAR_ENTRY,
  WINDOWS_CLASSIC_LEVEL_ASAR_ENTRY,
  WINDOWS_NAPI_RS_CANVAS_VERSION,
  WINDOWS_NATIVE_SIDECARS,
  WINDOWS_PDFJS_DIST_VERSION,
  WINDOWS_TARGET
} from '../../scripts/windows-package-contract.mjs'
import {
  expectedWindowsArtifactMachine,
  PE_MACHINE_X64,
  PE_MACHINE_X86,
  verifyWindowsArtifactPeFiles
} from '../../scripts/windows-pe-architecture.mjs'
import { stageWindowsPathAccessBroker } from '../../scripts/windows-path-access-broker.mjs'

function writePe(file, machine, signature = 'PE\0\0') {
  const buffer = Buffer.alloc(70)
  buffer.write('MZ', 0, 'ascii')
  buffer.writeUInt32LE(64, 0x3c)
  buffer.write(signature, 64, 'binary')
  buffer.writeUInt16LE(machine, 68)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, buffer)
}

test('selects one win32-x64 application package and keeps only its classic-level prebuild', () => {
  const options = createWindowsPackagerOptions({
    clientRoot: 'C:/workspace/electron-client',
    outputRoot: 'C:/workspace/electron-client/artifacts/1.1.7.1/windows-x64',
    applicationIcon: 'C:/workspace/framework/Res/LOGO.ico'
  })
  const isIgnored = (filePath) => options.ignore.some((pattern) => pattern.test(filePath))

  assert.equal(WINDOWS_TARGET.platform, 'win32')
  assert.equal(WINDOWS_TARGET.arch, 'x64')
  assert.equal(WINDOWS_TARGET.artifactDirectory, 'windows-x64')
  assert.equal(WINDOWS_TARGET.applicationDirectory, 'ZTools-win32-x64')
  assert.equal(options.platform, 'win32')
  assert.equal(options.arch, 'x64')
  assert.equal(options.electronVersion, '43.4.1')
  assert.equal(isIgnored('/node_modules/classic-level/prebuilds/win32-x64/classic-level.node'), false)
  assert.equal(isIgnored('/node_modules/classic-level/prebuilds/win32-ia32/classic-level.node'), true)
  assert.equal(isIgnored('/node_modules/classic-level/prebuilds/linux-x64/classic-level.node'), true)
  // @napi-rs/canvas 仅放行顶层与 win32-x64-msvc，拦截其他平台子包及 pdfjs-dist 嵌套旧版 Skia
  assert.equal(isIgnored('/node_modules/@napi-rs/canvas/index.js'), false)
  assert.equal(isIgnored('/node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node'), false)
  assert.equal(isIgnored('/node_modules/@napi-rs/canvas-win32-x64-msvc/icudtl.dat'), false)
  assert.equal(isIgnored('/node_modules/pdfjs-dist/legacy/build/pdf.min.mjs'), false)
  assert.equal(isIgnored('/node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs'), false)
  assert.equal(isIgnored('/node_modules/pdfjs-dist/legacy/build/pdf.mjs'), true)
  assert.equal(isIgnored('/node_modules/docx/dist/index.cjs'), false)
  assert.equal(isIgnored('/node_modules/docx/dist/html.cjs'), false)
  assert.equal(isIgnored('/node_modules/docx/dist/math.cjs'), false)
  assert.equal(isIgnored('/node_modules/docx/dist/layout.umd.cjs'), true)
  assert.equal(isIgnored('/node_modules/sql.js/dist/sql-wasm.wasm'), false)
  assert.equal(isIgnored('/node_modules/sql.js/dist/sql-asm-debug.js'), true)
  assert.equal(isIgnored('/node_modules/exiftool-vendored.exe/bin/exiftool_files/lib/Image/ExifTool/Geolocation.dat'), true)
  assert.equal(isIgnored('/node_modules/exiftool-vendored.exe/bin/exiftool_files/lib/Image/ExifTool/TagNames.pod'), true)
  assert.equal(isIgnored('/node_modules/exiftool-vendored.exe/bin/exiftool_files/lib/Image/ExifTool/Lang/zh_cn.pm'), true)
  assert.equal(isIgnored('/node_modules/exiftool-vendored.exe/bin/exiftool.exe'), false)
  assert.equal(isIgnored('/node_modules/pdfjs-dist/node_modules/@napi-rs'), true)
  assert.equal(isIgnored('/node_modules/pdfjs-dist/node_modules/@napi-rs/canvas/index.js'), true)
  assert.equal(isIgnored('/node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node'), true)
  assert.equal(isIgnored('/node_modules/@napi-rs/canvas-darwin-x64/skia.darwin-x64.node'), true)
  assert.equal(isIgnored('/node_modules/@napi-rs/canvas-win32-ia32-msvc/skia.win32-ia32-msvc.node'), true)
  assert.equal(isIgnored('/node_modules/@napi-rs/canvas-linux-x64-gnu/skia.linux-x64-gnu.node'), true)
  assert.equal(isIgnored('/node_modules/ztools/package.json'), true)
  assert.equal(isIgnored('/node_modules/ztools/electron-client/out-test/runtime-data/linked'), true)
  assert.equal(
    options.asar.unpackDir,
    '{**/node_modules/exiftool-vendored.*,**/node_modules/onnxruntime-web,**/node_modules/@napi-rs/canvas*}'
  )
  assert.equal(isIgnored('/out/native/win32-ia32/ZToolsNativeHost32.exe'), true)
  // 顶层只放行 package.json、node_modules、out：开发机上的编译缓存、无用的冒烟页面、测试误建的目录都不能进包
  assert.equal(isIgnored('/package.json'), false)
  assert.equal(isIgnored('/node_modules'), false)
  assert.equal(isIgnored('/out/main/bootstrap.js'), false)
  assert.equal(isIgnored('/dist/.compile-cache/v24-x64/a.js'), true)
  assert.equal(isIgnored('/assets/smoke/index.html'), true)
  assert.equal(isIgnored('/C:\\Windows\\System32'), true)
  assert.equal(isIgnored('/package.json.bak'), true)
  assert.equal(isIgnored('/.env.local'), true)
})

test('exposes x64 Windows packaging commands and removes the former ia32 distribution commands', () => {
  const packageJson = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

  assert.equal(
    packageJson.scripts['package:app:win32:x64'],
    'npm run build:native-host32 && npm run build:ztools-service && npm run build:native:sidecars && npm run build:native:win:path-access-broker && npm run build && node scripts/package.mjs'
  )
  assert.equal(packageJson.scripts['build:native:win:path-access-broker'], 'node scripts/build-sidecars.mjs --path-access-broker')
  const packageScript = fs.readFileSync(new URL('../../scripts/package.mjs', import.meta.url), 'utf8')
  assert.match(packageScript, /ZToolsPathAccessBroker 产物不存在/)
  assert.match(packageScript, /stageWindowsNativeSidecars/)
  assert.match(packageScript, /@napi-rs\/canvas 版本未精确锁定/)
  assert.match(packageScript, /pdfjs-dist 版本未精确锁定/)
  assert.doesNotMatch(packageScript, /文件引用运行时将报告 unavailable/)
  assert.deepEqual(WINDOWS_NATIVE_SIDECARS, [
    'ztools-indexer.exe',
    'ztools-uiaccess.exe',
    'ztools-uiaccess-standard.exe',
    'ztools-win-helper.exe',
    'ztools-input-lock.exe'
  ])
  assert.equal(
    packageJson.scripts['package:win32:x64'],
    'npm run package:app:win32:x64 && node scripts/package-installer.mjs'
  )
  assert.equal(packageJson.scripts['package:app:win32:ia32'], undefined)
  assert.equal(packageJson.scripts['package:win32:ia32'], undefined)
})

const SAMPLE_NATIVE_TRUST = Object.freeze({
  algorithm: 'ecdsa-p256-sha256',
  keyIds: ['ztools-native-prod-2026a', 'ztools-native-priv-prod-2026a'],
  usages: ['native', 'native-privileged'],
  revocations: { keys: 0, manifests: 0, files: 0, minVersions: 0 },
  legacyFrozenCount: 5,
  bundleSha256: 'f'.repeat(64)
})

test('records x64 main-process support and keeps isolated native processes explicitly ia32', () => {
  const manifest = createWindowsApplicationManifest({
    appVersion: '1.1.7.1',
    gitCommit: 'abc123',
    gitDirty: false,
    buildQualifier: '',
    nativeTrust: SAMPLE_NATIVE_TRUST
  })

  assert.equal(manifest.platform, 'win32')
  assert.equal(manifest.arch, 'x64')
  assert.deepEqual(manifest.supportedNativeOsArch, ['x64'])
  assert.equal(manifest.wow64OnX64, false)
  assert.deepEqual(manifest.nativeTrust, SAMPLE_NATIVE_TRUST)
  assert.deepEqual(manifest.nativeDependencies, [
    { name: 'classic-level', version: '3.0.0', arch: 'x64' },
    { name: 'ZToolsNativeHost32', protocolVersion: 1, arch: 'ia32' },
    { name: 'ZToolsService', protocolVersion: 1, arch: 'ia32' },
    { name: 'ZToolsPathAccessBroker', optional: true, status: 'unavailable', reason: 'not-built' },
    { name: '@napi-rs/canvas', version: WINDOWS_NAPI_RS_CANVAS_VERSION, arch: 'x64' }
  ])
  assert.deepEqual(manifest.runtimeDependencies, [
    { name: 'yauzl', version: '3.4.0' },
    { name: 'onnxruntime-web', version: '1.31.1' },
    { name: 'pdfjs-dist', version: WINDOWS_PDFJS_DIST_VERSION }
  ])
  assert.equal(getWindowsArtifactRoot('C:/workspace/electron-client', '1.1.7.1'),
    path.join('C:/workspace/electron-client', 'artifacts', '1.1.7.1', 'windows-x64'))
  assert.equal(getWindowsInstallerFileName('1.1.7.1'), 'ZTools-1.1.7.1-windows-x64.exe')
  assert.equal(getWindowsPortableZipFileName('1.1.7.1'), 'ZTools-1.1.7.1-windows-x64-portable.zip')
})

test('records and verifies optional PathAccessBroker status, SHA-256 and x64 PE without promoting SDK 1', () => {
  const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-win-path-manifest-')))
  const applicationRoot = path.join(temporaryRoot, 'ZTools-win32-x64')
  const brokerPath = path.join(applicationRoot, 'resources', 'native', 'ZToolsPathAccessBroker.exe')
  try {
    const unavailableManifest = createWindowsApplicationManifest({
      appVersion: '1.1.7.1', gitCommit: 'abc123', gitDirty: false, buildQualifier: '',
      nativeTrust: SAMPLE_NATIVE_TRUST
    })
    assert.equal(unavailableManifest.sdkContractVersion, 1)
    assert.deepEqual(verifyWindowsPathAccessBrokerDependency({
      sdkContractVersion: unavailableManifest.sdkContractVersion,
      dependency: unavailableManifest.nativeDependencies[3],
      applicationRoot,
      brokerFiles: []
    }), { available: false, referenceRuntimeAvailable: false, sdkContractVersion: 1, reason: 'not-built' })
    assert.throws(() => verifyWindowsPathAccessBrokerDependency({
      sdkContractVersion: 2,
      dependency: unavailableManifest.nativeDependencies[3],
      applicationRoot,
      brokerFiles: []
    }), /SDK 2 或更高版本必须包含 PathAccessBroker/)

    writePe(brokerPath, PE_MACHINE_X64)
    assert.throws(() => verifyWindowsPathAccessBrokerDependency({
      sdkContractVersion: 1,
      dependency: unavailableManifest.nativeDependencies[3],
      applicationRoot,
      brokerFiles: [brokerPath]
    }), /unavailable 状态与产物内容不一致/)
    const brokerSha256 = createHash('sha256').update(fs.readFileSync(brokerPath)).digest('hex')
    const availableManifest = createWindowsApplicationManifest({
      appVersion: '1.1.7.1', gitCommit: 'abc123', gitDirty: false, buildQualifier: '',
      nativeTrust: SAMPLE_NATIVE_TRUST, pathAccessBrokerSha256: brokerSha256
    })
    const dependency = availableManifest.nativeDependencies[3]
    assert.deepEqual(dependency, {
      name: 'ZToolsPathAccessBroker', optional: true, status: 'available',
      path: 'resources/native/ZToolsPathAccessBroker.exe', arch: 'x64', sha256: brokerSha256
    })
    assert.deepEqual(verifyWindowsPathAccessBrokerDependency({
      sdkContractVersion: availableManifest.sdkContractVersion,
      dependency,
      applicationRoot,
      brokerFiles: [brokerPath]
    }), { available: true, referenceRuntimeAvailable: false, sdkContractVersion: 1, file: brokerPath })
    assert.throws(() => verifyWindowsPathAccessBrokerDependency({
      sdkContractVersion: 1, dependency, applicationRoot, brokerFiles: []
    }), /位置或数量无效/)

    assert.throws(() => verifyWindowsPathAccessBrokerDependency({
      sdkContractVersion: 1, dependency: { ...dependency, sha256: '0'.repeat(64) }, applicationRoot, brokerFiles: [brokerPath]
    }), /SHA-256 与 manifest 不一致/)
    assert.throws(() => verifyWindowsPathAccessBrokerDependency({
      sdkContractVersion: 1, dependency: { ...dependency, path: 'elsewhere/ZToolsPathAccessBroker.exe' }, applicationRoot, brokerFiles: [brokerPath]
    }), /metadata 无效/)

    writePe(brokerPath, PE_MACHINE_X86)
    assert.throws(() => verifyWindowsPathAccessBrokerDependency({
      sdkContractVersion: 1, dependency, applicationRoot, brokerFiles: [brokerPath]
    }), /必须为 x64 PE/)
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test('classifies x86 PE exceptions only by the exact runtime and installer file roles', () => {
  const applicationRoot = path.resolve('artifacts/1.1.7.1/windows-x64/ZTools-win32-x64')
  const installerPath = path.resolve('artifacts/1.1.7.1/windows-x64/ZTools-1.1.7.1-windows-x64.exe')

  assert.equal(expectedWindowsArtifactMachine(path.join(applicationRoot, 'ZTools.exe'), {
    applicationRoot,
    installerPath
  }), PE_MACHINE_X64)
  assert.equal(expectedWindowsArtifactMachine(path.join(applicationRoot, 'chrome_elf.dll'), {
    applicationRoot,
    installerPath
  }), PE_MACHINE_X64)
  assert.equal(expectedWindowsArtifactMachine(path.join(applicationRoot, 'ZToolsService.exe'), {
    applicationRoot,
    installerPath
  }), PE_MACHINE_X86)
  assert.equal(expectedWindowsArtifactMachine(path.join(applicationRoot, 'ZToolsUpdater.exe'), {
    applicationRoot,
    installerPath
  }), PE_MACHINE_X64)
  assert.equal(expectedWindowsArtifactMachine(path.join(applicationRoot, 'ZToolsUninstall.exe'), {
    applicationRoot,
    installerPath
  }), PE_MACHINE_X64)
  assert.equal(expectedWindowsArtifactMachine(path.join(
    applicationRoot,
    'resources',
    'native',
    'ZToolsNativeHost32.exe'
  ), { applicationRoot, installerPath }), PE_MACHINE_X86)
  assert.equal(expectedWindowsArtifactMachine(installerPath, { applicationRoot, installerPath }), PE_MACHINE_X64)
  assert.throws(() => expectedWindowsArtifactMachine(path.resolve('unclassified.exe'), {
    applicationRoot,
    installerPath
  }), /未登记的 Windows PE 文件职责/)
})

test('verifies PE headers and rejects x86 Electron files or unlisted x86 helpers', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-win32-x64-'))
  const applicationRoot = path.join(temporaryRoot, 'ZTools-win32-x64')
  const installerPath = path.join(temporaryRoot, 'ZTools-1.1.7.1-windows-x64.exe')
  const applicationExecutable = path.join(applicationRoot, 'ZTools.exe')
  const addon = path.join(
    applicationRoot,
    'resources',
    'app.asar.unpacked',
    'node_modules',
    'classic-level',
    'prebuilds',
    'win32-x64',
    'classic-level.node'
  )
  const nativeHost = path.join(applicationRoot, 'resources', 'native', 'ZToolsNativeHost32.exe')
  const service = path.join(applicationRoot, 'ZToolsService.exe')

  try {
    writePe(applicationExecutable, PE_MACHINE_X64)
    writePe(addon, PE_MACHINE_X64)
    writePe(nativeHost, PE_MACHINE_X86)
    writePe(service, PE_MACHINE_X86)
    writePe(installerPath, PE_MACHINE_X64)
    assert.deepEqual(verifyWindowsArtifactPeFiles(
      [applicationExecutable, addon, nativeHost, service, installerPath],
      { applicationRoot, installerPath }
    ), { x64: 3, x86: 2 })

    writePe(installerPath, PE_MACHINE_X86)
    assert.throws(() => verifyWindowsArtifactPeFiles(
      [installerPath],
      { applicationRoot, installerPath }
    ), /要求 x64/)
    writePe(installerPath, PE_MACHINE_X64)

    writePe(applicationExecutable, PE_MACHINE_X86)
    assert.throws(() => verifyWindowsArtifactPeFiles(
      [applicationExecutable],
      { applicationRoot, installerPath }
    ), /要求 x64/)

    const unlistedHelper = path.join(applicationRoot, 'resources', 'native', 'UnexpectedHelper.exe')
    writePe(unlistedHelper, PE_MACHINE_X86)
    assert.throws(() => verifyWindowsArtifactPeFiles(
      [unlistedHelper],
      { applicationRoot, installerPath }
    ), /要求 x64/)

    writePe(applicationExecutable, PE_MACHINE_X64, 'PX\0\0')
    assert.throws(() => verifyWindowsArtifactPeFiles(
      [applicationExecutable],
      { applicationRoot, installerPath }
    ), /PE 头无效/)
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test('packages only the fixed fresh-builder x64 broker and leaves missing broker explicitly unavailable', () => {
  const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-win-path-package-')))
  const outputRoot = path.join(temporaryRoot, 'out', 'native', 'win32-x64')
  const sourceDirectory = path.join(outputRoot, 'bin')
  const resourcesNative = path.join(temporaryRoot, 'package', 'resources', 'native')
  fs.mkdirSync(sourceDirectory, { recursive: true })
  fs.mkdirSync(resourcesNative, { recursive: true })
  try {
    assert.equal(stageWindowsPathAccessBroker({ clientRoot: temporaryRoot, resourcesNativeDirectory: resourcesNative }), undefined)

    const source = path.join(sourceDirectory, 'ZToolsPathAccessBroker.exe')
    writePe(source, PE_MACHINE_X64)
    const staged = stageWindowsPathAccessBroker({ clientRoot: temporaryRoot, resourcesNativeDirectory: resourcesNative })
    assert.equal(staged, path.join(resourcesNative, 'ZToolsPathAccessBroker.exe'))
    assert.deepEqual(fs.readFileSync(staged), fs.readFileSync(source))

    const secondDestination = path.join(temporaryRoot, 'second-resources', 'native')
    fs.mkdirSync(secondDestination, { recursive: true })
    writePe(source, PE_MACHINE_X86)
    assert.throws(() => stageWindowsPathAccessBroker({ clientRoot: temporaryRoot, resourcesNativeDirectory: secondDestination }), /必须为 x64 PE/)
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test('stages and verifies all Windows native sidecars and rejects missing or wrong-arch binaries', () => {
  const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-win-sidecars-package-')))
  const sourceBinDir = path.join(temporaryRoot, 'out', 'native', 'win32-x64', 'bin')
  const applicationRoot = path.join(temporaryRoot, 'package', 'ZTools-win32-x64')
  const resourcesNative = path.join(applicationRoot, 'resources', 'native')
  fs.mkdirSync(sourceBinDir, { recursive: true })
  fs.mkdirSync(resourcesNative, { recursive: true })
  try {
    // 1. 缺少侧车时直接拒绝
    assert.throws(() => resolveWindowsNativeSidecarSources(temporaryRoot), /build:native:sidecars/)

    // 2. 全部就绪后正常暂存并验证唯一位置与 x64 架构
    for (const sidecarName of WINDOWS_NATIVE_SIDECARS) {
      writePe(path.join(sourceBinDir, sidecarName), PE_MACHINE_X64)
    }
    const staged = stageWindowsNativeSidecars({ clientRoot: temporaryRoot, resourcesNativeDirectory: resourcesNative })
    assert.equal(staged.length, WINDOWS_NATIVE_SIDECARS.length)
    const sidecarFilesByName = new Map(
      WINDOWS_NATIVE_SIDECARS.map((name) => [name, [path.join(resourcesNative, name)]])
    )
    const verified = verifyWindowsNativeSidecars({ applicationRoot, sidecarFilesByName })
    assert.equal(verified.length, WINDOWS_NATIVE_SIDECARS.length)

    // 3. 数量缺失或位置错误均拒绝
    const missingMap = new Map(sidecarFilesByName)
    missingMap.set('ztools-indexer.exe', [])
    assert.throws(() => verifyWindowsNativeSidecars({ applicationRoot, sidecarFilesByName: missingMap }), /位置或数量无效/)

    const wrongPathMap = new Map(sidecarFilesByName)
    wrongPathMap.set('ztools-indexer.exe', [path.join(applicationRoot, 'ztools-indexer.exe')])
    assert.throws(() => verifyWindowsNativeSidecars({ applicationRoot, sidecarFilesByName: wrongPathMap }), /位置或数量无效/)

    // 4. 错配 x86 PE 拒绝
    writePe(path.join(resourcesNative, 'ztools-indexer.exe'), PE_MACHINE_X86)
    assert.throws(() => verifyWindowsNativeSidecars({ applicationRoot, sidecarFilesByName }), /必须为 x64 PE/)
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test('校验 Windows 双 x64 原生 .node 白名单、icudtl.dat 非空存在性，并阻断嵌套旧版 @napi-rs 残留', () => {
  const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-win-native-nodes-')))
  const applicationRoot = path.join(temporaryRoot, 'ZTools-win32-x64')
  const unpackedRoot = path.join(applicationRoot, 'resources', 'app.asar.unpacked', 'node_modules')
  const classicLevelNode = path.join(unpackedRoot, 'classic-level', 'prebuilds', 'win32-x64', 'classic-level.node')
  const canvasNode = path.join(unpackedRoot, '@napi-rs', 'canvas-win32-x64-msvc', 'skia.win32-x64-msvc.node')
  const icuDataPath = path.join(unpackedRoot, '@napi-rs', 'canvas-win32-x64-msvc', 'icudtl.dat')
  const baseAsarEntries = [
    '/package.json',
    WINDOWS_CLASSIC_LEVEL_ASAR_ENTRY,
    WINDOWS_CANVAS_ASAR_ENTRY,
    '/node_modules/@napi-rs/canvas-win32-x64-msvc/icudtl.dat'
  ]

  try {
    writePe(classicLevelNode, PE_MACHINE_X64)
    writePe(canvasNode, PE_MACHINE_X64)
    fs.writeFileSync(icuDataPath, Buffer.from('ICU-DATA-FIXTURE'))

    const verified = verifyWindowsNativeNodeBindings({
      applicationRoot,
      nativeFiles: [classicLevelNode, canvasNode],
      asarEntries: baseAsarEntries
    })
    assert.equal(verified.nativeFiles.length, 2)
    assert.equal(verified.icuDataPath, icuDataPath)
    assert.ok(verified.icuDataSize > 0)

    // 破坏性 1：缺失任意一枚白名单 .node 或混入额外 .node 均拒绝
    assert.throws(() => verifyWindowsNativeNodeBindings({
      applicationRoot,
      nativeFiles: [classicLevelNode],
      asarEntries: baseAsarEntries
    }), /\.node 数量无效/)

    const extraNode = path.join(unpackedRoot, 'extra', 'extra.node')
    writePe(extraNode, PE_MACHINE_X64)
    assert.throws(() => verifyWindowsNativeNodeBindings({
      applicationRoot,
      nativeFiles: [classicLevelNode, canvasNode, extraNode],
      asarEntries: baseAsarEntries
    }), /\.node 数量无效/)
    fs.rmSync(path.join(unpackedRoot, 'extra'), { recursive: true, force: true })

    // 破坏性 2：任一 .node 非 x64 PE 架构拒绝
    writePe(canvasNode, PE_MACHINE_X86)
    assert.throws(() => verifyWindowsNativeNodeBindings({
      applicationRoot,
      nativeFiles: [classicLevelNode, canvasNode],
      asarEntries: baseAsarEntries
    }), /必须为 x64 PE/)
    writePe(canvasNode, PE_MACHINE_X64)

    // 破坏性 3：icudtl.dat 缺失或为空文件均拒绝
    fs.writeFileSync(icuDataPath, Buffer.alloc(0))
    assert.throws(() => verifyWindowsNativeNodeBindings({
      applicationRoot,
      nativeFiles: [classicLevelNode, canvasNode],
      asarEntries: baseAsarEntries
    }), /icudtl\.dat 不能为空文件/)
    fs.rmSync(icuDataPath)
    assert.throws(() => verifyWindowsNativeNodeBindings({
      applicationRoot,
      nativeFiles: [classicLevelNode, canvasNode],
      asarEntries: baseAsarEntries
    }), /icudtl\.dat不存在/)
    fs.writeFileSync(icuDataPath, Buffer.from('ICU-DATA-FIXTURE'))

    // 破坏性 4：ASAR 或解包目录包含 pdfjs-dist/node_modules/@napi-rs 嵌套残留均拒绝
    assert.throws(() => verifyWindowsNativeNodeBindings({
      applicationRoot,
      nativeFiles: [classicLevelNode, canvasNode],
      asarEntries: [...baseAsarEntries, '/node_modules/pdfjs-dist/node_modules/@napi-rs/canvas/index.js']
    }), /pdfjs-dist\/node_modules\/@napi-rs/)

    assert.throws(() => verifyWindowsNativeNodeBindings({
      applicationRoot,
      nativeFiles: [classicLevelNode, canvasNode],
      asarEntries: [...baseAsarEntries, '/node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node']
    }), /非 win32-x64-msvc 平台/)

    const nestedDir = path.join(unpackedRoot, 'pdfjs-dist', 'node_modules', '@napi-rs', 'canvas')
    fs.mkdirSync(nestedDir, { recursive: true })
    assert.throws(() => verifyWindowsNativeNodeBindings({
      applicationRoot,
      nativeFiles: [classicLevelNode, canvasNode],
      asarEntries: baseAsarEntries
    }), /pdfjs-dist\/node_modules\/@napi-rs/)
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test('Windows 构建期版本注入：支持 CLI / 环境变量覆盖并仅改写 staging 内 package.json，绝不修改源码 tree', async () => {
  // 1. 优先级：CLI --version > ZTOOLS_RELEASE_VERSION > fallbackVersion
  assert.equal(
    resolveWindowsReleaseVersion({
      argv: ['--version', '1.4.2.0'],
      env: { ZTOOLS_RELEASE_VERSION: '1.3.9.0' },
      fallbackVersion: '1.3.0.3'
    }),
    '1.4.2.0'
  )
  assert.equal(
    resolveWindowsReleaseVersion({
      argv: ['--version=1.4.2.1', '--force'],
      env: { ZTOOLS_RELEASE_VERSION: '1.3.9.0' },
      fallbackVersion: '1.3.0.3',
      knownFlags: ['--force']
    }),
    '1.4.2.1'
  )
  assert.equal(
    resolveWindowsReleaseVersion({
      argv: [],
      env: { ZTOOLS_RELEASE_VERSION: '1.3.9.0' },
      fallbackVersion: '1.3.0.3'
    }),
    '1.3.9.0'
  )
  assert.equal(
    resolveWindowsReleaseVersion({
      argv: [],
      env: {},
      fallbackVersion: '1.3.0.3'
    }),
    '1.3.0.3'
  )

  // 2. 非法四段版本与重复/缺失参数必须 Fail-Fast
  for (const invalid of ['1.4.0', '1.4.0.0.1', '01.4.0.0', '1.4.65536.0', '1.4.0-beta', '']) {
    assert.throws(() => validateWindowsReleaseVersion(invalid), /四段纯数字|版本段无效/)
  }
  assert.throws(
    () => resolveWindowsReleaseVersion({ argv: ['--version', '1.4.0'], env: {}, fallbackVersion: '1.3.0.3' }),
    /四段纯数字/
  )
  assert.throws(
    () => resolveWindowsReleaseVersion({ argv: ['--version', '1.4.0.0', '--version=1.4.0.1'], env: {}, fallbackVersion: '1.3.0.3' }),
    /只能指定一次/
  )
  assert.throws(
    () => resolveWindowsReleaseVersion({ argv: ['--version'], env: {}, fallbackVersion: '1.3.0.3' }),
    /缺少版本号参数/
  )
  assert.throws(
    () => resolveWindowsReleaseVersion({ argv: [], env: { ZTOOLS_RELEASE_VERSION: 'bad' }, fallbackVersion: '1.3.0.3' }),
    /四段纯数字/
  )

  // 3. 覆盖版本传入 createWindowsPackagerOptions 时透传 appVersion/buildVersion 与 beforeAsar 钩子，
  //    仅改写 staging 目录 package.json，不改动源码目录 package.json
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-win-ver-inject-'))
  try {
    const sourceRoot = path.join(tempRoot, 'source')
    const stagingRoot = path.join(tempRoot, 'staging')
    fs.mkdirSync(sourceRoot, { recursive: true })
    fs.mkdirSync(stagingRoot, { recursive: true })
    const sourcePkgPath = path.join(sourceRoot, 'package.json')
    const stagingPkgPath = path.join(stagingRoot, 'package.json')
    const originalSourcePkg = `${JSON.stringify({ name: 'ztools-electron-client', version: '1.3.0.3' }, null, 2)}\n`
    fs.writeFileSync(sourcePkgPath, originalSourcePkg, 'utf8')
    fs.writeFileSync(stagingPkgPath, originalSourcePkg, 'utf8')

    const options = createWindowsPackagerOptions({
      clientRoot: sourceRoot,
      outputRoot: path.join(tempRoot, 'artifacts', '1.5.0.0', 'windows-x64'),
      applicationIcon: path.join(sourceRoot, 'LOGO.ico'),
      appVersion: '1.5.0.0'
    })
    assert.equal(options.appVersion, '1.5.0.0')
    assert.equal(options.buildVersion, '1.5.0.0')
    assert.equal(Array.isArray(options.beforeAsar), true)
    assert.equal(options.beforeAsar.length, 1)

    await options.beforeAsar[0]({ buildPath: stagingRoot })
    assert.equal(JSON.parse(fs.readFileSync(stagingPkgPath, 'utf8')).version, '1.5.0.0')
    assert.equal(fs.readFileSync(sourcePkgPath, 'utf8'), originalSourcePkg, '源码树 package.json 必须保持原样')

    // 单独测试 rewritePackagedWindowsAppVersion 拒绝非法版本
    assert.throws(() => rewritePackagedWindowsAppVersion('1.5.0'), /四段纯数字/)
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }

  // 4. 静态核验 CMake 与构建脚本中的显式版本注入优先契约
  const serviceCmake = fs.readFileSync(new URL('../../native/ZToolsService/CMakeLists.txt', import.meta.url), 'utf8')
  assert.match(serviceCmake, /if\(DEFINED ZTOOLS_PRODUCT_VERSION AND NOT "\$\{ZTOOLS_PRODUCT_VERSION\}" STREQUAL ""\)/)
  const serviceBuildScript = fs.readFileSync(new URL('../../scripts/build-ztools-service.ps1', import.meta.url), 'utf8')
  assert.match(serviceBuildScript, /\$env:ZTOOLS_RELEASE_VERSION/, 'build-ztools-service.ps1 必须优先读取 ZTOOLS_RELEASE_VERSION')
  assert.match(serviceBuildScript, /-DZTOOLS_PRODUCT_VERSION=\$productVersion/, 'build-ztools-service.ps1 必须向 CMake 传入 ZTOOLS_PRODUCT_VERSION')

  // 5. 验证 verify-artifacts.mjs 真实读取 ZTOOLS_RELEASE_VERSION（避免签名后误验 package.json 旧版本目录）
  const verifyScriptPath = fileURLToPath(new URL('../../scripts/verify-artifacts.mjs', import.meta.url))
  const verifyScriptSource = fs.readFileSync(verifyScriptPath, 'utf8')
  assert.match(verifyScriptSource, /manifest\.appVersion !== effectiveVersion/, 'verify-artifacts.mjs 必须校验 manifest.appVersion === effectiveVersion')
  assert.doesNotMatch(verifyScriptSource, /version:\s*packageJson\.version/, 'verify-artifacts.mjs 不得用 packageJson.version 校验 PE 品牌版本')
  const probeOverride = spawnSync(process.execPath, [verifyScriptPath], {
    env: { ...process.env, ZTOOLS_RELEASE_VERSION: '9.8.7.6', ZTOOLS_BUILD_QUALIFIER: '' },
    encoding: 'utf8'
  })
  assert.notEqual(probeOverride.status, 0)
  assert.match(probeOverride.stderr, /artifacts[\\/]9\.8\.7\.6[\\/]windows-x64/, 'verify-artifacts.mjs 必须按 ZTOOLS_RELEASE_VERSION 定位产物目录')
  const probeInvalid = spawnSync(process.execPath, [verifyScriptPath], {
    env: { ...process.env, ZTOOLS_RELEASE_VERSION: 'invalid-ver', ZTOOLS_BUILD_QUALIFIER: '' },
    encoding: 'utf8'
  })
  assert.notEqual(probeInvalid.status, 0)
  assert.match(probeInvalid.stderr, /四段纯数字/, 'verify-artifacts.mjs 遇到非法 ZTOOLS_RELEASE_VERSION 必须 Fail-Fast')

  const installerCmake = fs.readFileSync(new URL('../../../installer/cmake/product-version.cmake', import.meta.url), 'utf8')
  const explicitIdx = installerCmake.indexOf('if(DEFINED ZTOOLS_DEPLOYMENT_VERSION')
  const fallbackIdx = installerCmake.indexOf('elseif(EXISTS "${ZTOOLS_PARENT_PACKAGE_JSON}")')
  assert.ok(explicitIdx >= 0 && fallbackIdx > explicitIdx, 'installer product-version.cmake 必须优先使用显式 ZTOOLS_DEPLOYMENT_VERSION')
})
