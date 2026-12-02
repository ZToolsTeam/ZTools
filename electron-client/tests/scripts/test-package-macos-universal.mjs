import { NETWORK_HELPER_EXECUTABLE } from '../../scripts/macos-network-bundle.mjs'
import assert from 'node:assert/strict'
import { createPackage, createPackageWithOptions, statFile, uncache } from '@electron/asar'
import { createWindowsPackagerOptions } from '../../scripts/windows-package-contract.mjs'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assertMacApplicationIcon,
  CANVAS_UNIVERSAL_ADDON,
  createMacUniversalPackagerOptions,
  createPrepareMacosCanvasUniversalHook,
  ensureMacosCanvasSlices,
  macApplicationIconPath,
  main,
  prepareMacosCanvasUniversal,
  resolveEffectiveMacAppVersion,
  stageMacUniversal,
  validateMacAppVersion,
  verifyPackagedIcon,
  writeMacLocalizationResources
} from '../../scripts/package-macos-universal.mjs'

// 最小 ICNS 夹具：魔数 icns + 长度，足以通过格式检查
const FIXTURE_ICNS = Buffer.concat([Buffer.from('icns', 'latin1'), Buffer.from([0, 0, 0, 8])])

function seedIcon(sourceRoot, bytes = FIXTURE_ICNS) {
  const iconPath = macApplicationIconPath(sourceRoot)
  fs.mkdirSync(path.dirname(iconPath), { recursive: true })
  fs.writeFileSync(iconPath, bytes)
  return iconPath
}

// 模拟 @electron/packager：把 options.icon 复制为 Contents/Resources/electron.icns
function packIcon(sourceRoot, appBundlePath) {
  const target = path.join(appBundlePath, 'Contents', 'Resources', 'electron.icns')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(macApplicationIconPath(sourceRoot), target)
}

async function fixtureNative({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacClipboard')
  fs.writeFileSync(executable, 'fixture native helper')
  return { executable }
}

async function fixtureVision({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacVision')
  fs.writeFileSync(executable, 'fixture local Vision helper')
  return { executable }
}

async function fixtureAudio({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacAudio')
  fs.writeFileSync(executable, 'fixture local Audio helper')
  return { executable }
}

async function fixtureInputLock({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacInputLock')
  fs.writeFileSync(executable, 'fixture input lock helper')
  return { executable }
}
async function fixtureDns({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacDns')
  fs.writeFileSync(executable, 'fixture input lock helper')
  return { executable }
}

async function fixtureHotkeys({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacHotkeys')
  fs.writeFileSync(executable, 'fixture hotkey helper')
  return { executable }
}
async function fixtureNetwork({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacNetwork')
  fs.writeFileSync(executable, 'fixture network helper')
  return { executable }
}
async function fixtureIndexer({ outputRoot }) {
  const nativeRoot = path.join(outputRoot, 'native')
  fs.mkdirSync(nativeRoot, { recursive: true })
  const executable = path.join(nativeRoot, 'ztools-indexer')
  fs.writeFileSync(executable, 'fixture indexer helper')
  return { executable, exePath: executable }
}
async function fixtureDisplay({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacDisplay'), notice = path.join(outputRoot, 'NOTICE.md')
  fs.writeFileSync(executable, 'fixture display helper')
  fs.writeFileSync(notice, 'fixture third-party license')
  return { executable, notice }
}
async function fixtureStartup({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacStartup')
  fs.writeFileSync(executable, 'fixture startup helper')
  return { executable }
}
async function fixtureHosts({ outputRoot }) {
  fs.mkdirSync(outputRoot, { recursive: true })
  const executable = path.join(outputRoot, 'ZToolsMacHosts')
  fs.writeFileSync(executable, 'fixture hosts helper')
  return { executable }
}

async function fixturePathAccess({ outputRoot }) {
  const nativeRoot = path.join(outputRoot, 'native')
  fs.mkdirSync(nativeRoot, { recursive: true })
  const executable = path.join(nativeRoot, 'ZToolsPathAccessBroker')
  fs.writeFileSync(executable, 'fixture path access broker')
  return { executable }
}

const sourcePackage = {
  version: '1.1.7.1',
  devDependencies: {
    '@electron/packager': '20.3.0',
    electron: '43.4.1'
  },
  dependencies: {
    'classic-level': '3.0.0'
  }
}

function isIgnored(options, filePath) {
  return options.ignore.some((pattern) => pattern.test(filePath))
}

test('refuses to run the macOS package entry point on Windows before parsing or building', async () => {
  const messages = []
  let buildCalled = false
  let packageCalled = false
  const exitCode = await main([], {
    platform: 'win32',
    stderr: (message) => messages.push(message),
    build: async () => { buildCalled = true },
    packageApp: async () => { packageCalled = true }
  })

  assert.equal(exitCode, 1)
  assert.match(messages[0], /只能在 Darwin 构建机运行/)
  assert.equal(buildCalled, false)
  assert.equal(packageCalled, false)
})

test('rejects a requested Mac NativeHost group before staging or building', async () => {
  let buildCalled = false
  let packageCalled = false
  const messages = []
  const exitCode = await main(['--include-native-host', '--native-catalog', '/approved/catalog.json'], {
    platform: 'darwin',
    stderr: (message) => messages.push(message),
    build: async () => { buildCalled = true },
    packageApp: async () => { packageCalled = true }
  })
  assert.equal(exitCode, 1)
  assert.match(messages[0], /MAC_NATIVE_SAME_OBJECT_PROOF_UNAVAILABLE/)
  assert.equal(buildCalled, false)
  assert.equal(packageCalled, false)

  await assert.rejects(stageMacUniversal({
    nativeHostMode: 'enabled',
    platform: 'darwin',
    build: async () => { buildCalled = true },
    packageApp: async () => { packageCalled = true }
  }), /MAC_NATIVE_SAME_OBJECT_PROOF_UNAVAILABLE/)
  assert.equal(buildCalled, false)
  assert.equal(packageCalled, false)
})

test('requires an explicit Bundle ID because no product Bundle ID is defined in the repository', async () => {
  const messages = []
  const exitCode = await main([], {
    platform: 'darwin',
    stderr: (message) => messages.push(message)
  })

  assert.equal(exitCode, 1)
  assert.match(messages[0], /必须通过 --app-bundle-id 显式提供/)
})

test('keeps only the combined Darwin classic-level prebuild and excludes build/test inputs', () => {
  const options = createMacUniversalPackagerOptions({
    sourceRoot: 'C:/workspace/electron-client',
    outputRoot: 'C:/workspace/electron-client/artifacts/1.1.7.1/darwin-universal',
    appBundleId: 'org.example.ztools', shortVersion: '1.1.7', buildVersion: '1171'
  })

  assert.equal(isIgnored(options, '/node_modules/classic-level/prebuilds/darwin-x64+arm64/classic-level.node'), false)
  assert.equal(isIgnored(options, '/node_modules/classic-level/prebuilds/win32-ia32/classic-level.node'), true)
  assert.equal(isIgnored(options, '/node_modules/classic-level/prebuilds/linux-x64/classic-level.node'), true)
  // 防御性排除 pdfjs-dist 下嵌套旧版 @napi-rs 及非 Darwin 平台子包；保留 darwin-x64 / darwin-arm64 供 afterPrune 合成
  assert.equal(isIgnored(options, '/node_modules/pdfjs-dist/node_modules/@napi-rs'), true)
  assert.equal(isIgnored(options, '/node_modules/pdfjs-dist/node_modules/@napi-rs/canvas/index.js'), true)
  assert.equal(isIgnored(options, '/node_modules/@napi-rs/canvas/index.js'), false)
  assert.equal(isIgnored(options, '/node_modules/@napi-rs/canvas/skia.darwin-universal.node'), false)
  assert.equal(isIgnored(options, '/node_modules/@napi-rs/canvas-darwin-x64/skia.darwin-x64.node'), false)
  assert.equal(isIgnored(options, '/node_modules/@napi-rs/canvas-darwin-arm64/skia.darwin-arm64.node'), false)
  assert.equal(isIgnored(options, '/node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node'), true)
  assert.equal(isIgnored(options, '/node_modules/@napi-rs/canvas-linux-x64-gnu/skia.linux-x64-gnu.node'), true)
  // 防御性排除可能残留的父仓库链接，与 Windows 打包契约保持一致
  assert.equal(isIgnored(options, '/node_modules/ztools'), true)
  assert.equal(isIgnored(options, '/node_modules/ztools/package.json'), true)
  assert.equal(isIgnored(options, '/node_modules/ztools/electron-client/out-test/runtime-data/linked'), true)
  assert.equal(isIgnored(options, '/tests/unit/example.test.ts'), true)
  // 打包后主进程要读 resources/app/app-icon.png，缺了它应用启动即失败；其余 resources 仍不进包
  assert.equal(isIgnored(options, '/resources'), false)
  assert.equal(isIgnored(options, '/resources/app'), false)
  assert.equal(isIgnored(options, '/resources/app/app-icon.png'), false)
  assert.equal(isIgnored(options, '/resources/app/LOGO.ico'), true)
  assert.equal(isIgnored(options, '/resources/app/brand/app-icon.svg'), true)
  assert.equal(isIgnored(options, '/resources/app/app-icon.png.bak'), true)
  assert.equal(isIgnored(options, '/resources/other/file.txt'), true)
  assert.equal(isIgnored(options, '/out/main/bootstrap.js'), false)
  assert.equal(isIgnored(options, '/out/native/win32-ia32/ZToolsNativeHost32.exe'), true)
  // 顶层只放行 package.json、node_modules、out、resources：开发机上的编译缓存、无用的冒烟页面、
  // 测试在当前目录误建的目录（如名字带反斜杠的 C:\Windows\System32，asar 会直接拒绝打包）都不能进包
  assert.equal(isIgnored(options, '/package.json'), false)
  assert.equal(isIgnored(options, '/node_modules'), false)
  assert.equal(isIgnored(options, '/out'), false)
  assert.equal(isIgnored(options, '/dist'), true)
  assert.equal(isIgnored(options, '/dist/.compile-cache/v24-arm64/a.js'), true)
  assert.equal(isIgnored(options, '/assets/smoke/index.html'), true)
  assert.equal(isIgnored(options, '/C:\\Windows\\System32'), true)
  assert.equal(isIgnored(options, '/package.json.bak'), true)
  assert.equal(isIgnored(options, '/.env.local'), true)
  assert.equal(isIgnored(options, '/node_modules_old/x.js'), true)
})

test('configures the locked Universal target and skips a second lipo of classic-level', () => {
  const options = createMacUniversalPackagerOptions({
    sourceRoot: '/workspace/electron-client',
    outputRoot: '/workspace/electron-client/artifacts/1.1.7.1/darwin-universal',
    appBundleId: 'org.example.ztools', shortVersion: '1.1.7', buildVersion: '1171'
  })

  assert.equal(options.name, 'ZTools')
  assert.equal(options.platform, 'darwin')
  assert.equal(options.arch, 'universal')
  assert.equal(options.electronVersion, '43.4.1')
  assert.equal(options.appBundleId, 'org.example.ztools')
  assert.equal(options.appVersion, '1.1.7')
  assert.equal(options.buildVersion, '1171')
  assert.equal(options.extendInfo.CFBundleDevelopmentRegion, 'en')
  assert.deepEqual(options.extendInfo.CFBundleLocalizations, ['en', 'zh-Hans'])
  assert.deepEqual(options.extendInfo.CFBundleURLTypes, [
    { CFBundleURLName: 'ZTools plugin open', CFBundleURLSchemes: ['ztools'] }
  ])
  assert.match(options.extendInfo.NSAppleEventsUsageDescription, /control other applications/)
  assert.doesNotMatch(options.extendInfo.NSAppleEventsUsageDescription, /[\u4e00-\u9fff]/)
  assert.deepEqual(options.asar, {
    unpack: '**/{.**,**}/**/*.node',
    unpackDir: '{**/node_modules/exiftool-vendored.*,**/node_modules/onnxruntime-web,**/node_modules/@napi-rs/canvas*}'
  })
  // 公式识别用 onnxruntime-web：只带 Node 入口与 wasm 运行时，其它构建变体与已内联的依赖不打包
  const ignored = file => options.ignore.some(pattern => pattern.test(file))
  for (const kept of ['/node_modules/onnxruntime-web/package.json', '/node_modules/onnxruntime-web/dist', '/node_modules/onnxruntime-web/dist/ort.node.min.js',
    '/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', '/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs', '/node_modules/onnxruntime-common/package.json']) {
    assert.equal(ignored(kept), false, kept)
  }
  for (const dropped of ['/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm', '/node_modules/onnxruntime-web/dist/ort.all.min.js',
    '/node_modules/onnxruntime-web/lib/index.js', '/node_modules/protobufjs/index.js', '/node_modules/long/index.js']) {
    assert.equal(ignored(dropped), true, dropped)
  }
  assert.equal(options.overwrite, false)
  assert.equal(options.prune, true)
  assert.equal(
    options.osxUniversal.x64ArchFiles,
    '{Contents/Resources/app.asar.unpacked/node_modules/classic-level/prebuilds/darwin-x64+arm64/classic-level.node,Contents/Resources/app.asar.unpacked/node_modules/@napi-rs/canvas/skia.darwin-universal.node}'
  )
  assert.equal(
    path.matchesGlob(
      'Contents/Resources/app.asar.unpacked/node_modules/classic-level/prebuilds/darwin-x64+arm64/classic-level.node',
      options.osxUniversal.x64ArchFiles
    ),
    true
  )
  assert.equal(
    path.matchesGlob(
      CANVAS_UNIVERSAL_ADDON,
      options.osxUniversal.x64ArchFiles
    ),
    true
  )
  assert.equal(
    path.matchesGlob(
      'Contents/Resources/app.asar.unpacked/node_modules/classic-level/prebuilds/win32-ia32/classic-level.node',
      options.osxUniversal.x64ArchFiles
    ),
    false
  )
  assert.equal(
    path.matchesGlob(
      'Contents/Resources/app.asar.unpacked/node_modules/@napi-rs/canvas-darwin-x64/skia.darwin-x64.node',
      options.osxUniversal.x64ArchFiles
    ),
    false
  )
  assert.equal('osxSign' in options, false)
  assert.equal('osxNotarize' in options, false)
})

test('双端 ASAR 配置保留原生模块、ExifTool、onnxruntime 与 @napi-rs/canvas（含 icudtl.dat）实体文件', async (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-asar-native-'))
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const sourceRoot = path.join(temporaryRoot, 'source')
  const nativeFile = 'node_modules/classic-level/prebuilds/darwin-x64+arm64/classic-level.node'
  const exiftoolFile = 'node_modules/exiftool-vendored.pl/bin/exiftool'
  const onnxRuntimeFile = 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm'
  const canvasWinNode = 'node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node'
  const canvasWinIcu = 'node_modules/@napi-rs/canvas-win32-x64-msvc/icudtl.dat'
  const canvasMacUniversal = 'node_modules/@napi-rs/canvas/skia.darwin-universal.node'
  const unpackedTargets = [nativeFile, exiftoolFile, onnxRuntimeFile, canvasWinNode, canvasWinIcu, canvasMacUniversal]
  for (const relative of [...unpackedTargets, 'out/main/index.js']) {
    const file = path.join(sourceRoot, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `fixture: ${relative}`)
  }
  const configurations = [
    createMacUniversalPackagerOptions({ sourceRoot, outputRoot: temporaryRoot,
      appBundleId: 'org.example.ztools', shortVersion: '1.1.8', buildVersion: '1.1.8005' }),
    createWindowsPackagerOptions({ clientRoot: sourceRoot, outputRoot: temporaryRoot })
  ]
  for (const options of configurations) {
    const archive = path.join(temporaryRoot, `${options.platform}.asar`)
    t.after(() => uncache(archive))
    await createPackageWithOptions(sourceRoot, archive, options.asar)
    for (const relative of unpackedTargets) {
      assert.equal(statFile(archive, path.normalize(relative)).unpacked, true, `${options.platform}: ${relative}`)
      assert.deepEqual(fs.readFileSync(path.join(`${archive}.unpacked`, relative)),
        fs.readFileSync(path.join(sourceRoot, relative)))
    }
    assert.notEqual(statFile(archive, path.normalize('out/main/index.js')).unpacked, true)
    assert.equal(fs.existsSync(path.join(`${archive}.unpacked`, 'out/main/index.js')), false)
  }
})

test('macOS afterPrune 钩子通过 lipo -create 合成 skia.darwin-universal.node，剔除单架构子包与嵌套旧版 Skia', (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-mac-canvas-universal-'))
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }))
  const buildPath = path.join(temporaryRoot, 'app')
  const napiScope = path.join(buildPath, 'node_modules', '@napi-rs')
  const canvasDir = path.join(napiScope, 'canvas')
  const x64Node = path.join(napiScope, 'canvas-darwin-x64', 'skia.darwin-x64.node')
  const arm64Node = path.join(napiScope, 'canvas-darwin-arm64', 'skia.darwin-arm64.node')
  const nestedOldCanvas = path.join(buildPath, 'node_modules', 'pdfjs-dist', 'node_modules', '@napi-rs', 'canvas', 'index.js')

  for (const [file, content] of [
    [path.join(canvasDir, 'js-binding.js'), 'module.exports = {}'],
    [x64Node, 'x64-slice'],
    [arm64Node, 'arm64-slice'],
    [nestedOldCanvas, 'legacy-canvas']
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }

  const lipoCalls = []
  const hook = createPrepareMacosCanvasUniversalHook({
    exec(tool, args, options) {
      lipoCalls.push({ tool, args, options })
      assert.equal(tool, 'lipo')
      assert.equal(args[0], '-create')
      assert.equal(args[3], '-output')
      fs.writeFileSync(args[4], Buffer.concat([fs.readFileSync(args[1]), fs.readFileSync(args[2])]))
      return ''
    }
  })

  hook({ buildPath })

  const universalPath = path.join(canvasDir, 'skia.darwin-universal.node')
  assert.equal(lipoCalls.length, 1)
  assert.equal(lipoCalls[0].options.shell, false)
  assert.equal(fs.readFileSync(universalPath, 'utf8'), 'x64-slicearm64-slice')
  assert.equal(fs.existsSync(path.join(napiScope, 'canvas-darwin-x64')), false)
  assert.equal(fs.existsSync(path.join(napiScope, 'canvas-darwin-arm64')), false)
  assert.equal(fs.existsSync(path.join(buildPath, 'node_modules', 'pdfjs-dist', 'node_modules', '@napi-rs')), false)

  // 重复执行幂等，不会再次触发 lipo
  hook({ buildPath })
  assert.equal(lipoCalls.length, 1)

  // 破坏性：缺失任一单架构切片时 Fail-Fast 抛错
  const missingSliceRoot = path.join(temporaryRoot, 'missing-slice')
  fs.mkdirSync(path.join(missingSliceRoot, 'node_modules', '@napi-rs', 'canvas'), { recursive: true })
  fs.mkdirSync(path.join(missingSliceRoot, 'node_modules', '@napi-rs', 'canvas-darwin-x64'), { recursive: true })
  fs.writeFileSync(path.join(missingSliceRoot, 'node_modules', '@napi-rs', 'canvas-darwin-x64', 'skia.darwin-x64.node'), 'x64-only')
  assert.throws(() => hook({ buildPath: missingSliceRoot }), /缺少 @napi-rs\/canvas darwin-arm64 原生切片/)

  // 边界：无 @napi-rs/canvas 的最小暂存目录正常跳过
  const emptyBuild = path.join(temporaryRoot, 'empty')
  fs.mkdirSync(emptyBuild, { recursive: true })
  assert.doesNotThrow(() => prepareMacosCanvasUniversal({ buildPath: emptyBuild }))

  // 单架构构建机（如 arm64）经 externalSlices 补齐对端 x64 切片后成功合成 Universal 并清掉单架构子包
  const arm64OnlyBuild = path.join(temporaryRoot, 'arm64-only')
  const arm64OnlyScope = path.join(arm64OnlyBuild, 'node_modules', '@napi-rs')
  const arm64OnlyCanvasDir = path.join(arm64OnlyScope, 'canvas')
  const externalX64 = path.join(temporaryRoot, 'external', 'skia.darwin-x64.node')
  for (const [file, content] of [
    [path.join(arm64OnlyCanvasDir, 'js-binding.js'), 'module.exports = {}'],
    [path.join(arm64OnlyScope, 'canvas-darwin-arm64', 'skia.darwin-arm64.node'), 'local-arm64'],
    [externalX64, 'external-x64']
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  const hookWithExternal = createPrepareMacosCanvasUniversalHook({
    externalSlices: { x64NodePath: externalX64 },
    exec(_tool, args) {
      fs.writeFileSync(args[4], Buffer.concat([fs.readFileSync(args[1]), fs.readFileSync(args[2])]))
      return ''
    }
  })
  hookWithExternal({ buildPath: arm64OnlyBuild })
  assert.equal(fs.readFileSync(path.join(arm64OnlyCanvasDir, 'skia.darwin-universal.node'), 'utf8'), 'external-x64local-arm64')
  assert.equal(fs.existsSync(path.join(arm64OnlyScope, 'canvas-darwin-arm64')), false)
})

test('ensureMacosCanvasSlices 按锁文件 SRI 校验补齐缺失对端切片，并在篡改/版本漂移/HTTP 失败时 Fail-Fast', async (t) => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-canvas-slices-'))
  t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }))

  const sourceRoot = path.join(temporaryRoot, 'source')
  const workDir = path.join(temporaryRoot, 'work')
  const napiScope = path.join(sourceRoot, 'node_modules', '@napi-rs')
  fs.mkdirSync(path.join(napiScope, 'canvas'), { recursive: true })
  const localArm64 = path.join(napiScope, 'canvas-darwin-arm64', 'skia.darwin-arm64.node')
  fs.mkdirSync(path.dirname(localArm64), { recursive: true })
  fs.writeFileSync(localArm64, 'arm64-binary')

  const fakeTgz = Buffer.from('fake-x64-tarball-payload')
  const validIntegrity = `sha512-${crypto.createHash('sha512').update(fakeTgz).digest('base64')}`
  const writeLockfile = (override = {}) => {
    const lock = {
      name: 'ztools-electron-client',
      lockfileVersion: 3,
      packages: {
        'node_modules/@napi-rs/canvas': { version: '1.2.1' },
        'node_modules/@napi-rs/canvas-darwin-x64': {
          version: '1.2.1',
          resolved: 'https://registry.npmjs.org/@napi-rs/canvas-darwin-x64/-/canvas-darwin-x64-1.2.1.tgz',
          integrity: validIntegrity,
          ...override
        }
      }
    }
    fs.writeFileSync(path.join(sourceRoot, 'package-lock.json'), JSON.stringify(lock, null, 2))
  }
  writeLockfile()

  let fetchCalls = 0
  const okFetch = async () => {
    fetchCalls += 1
    return { ok: true, status: 200, arrayBuffer: async () => fakeTgz }
  }
  const fakeTarExec = (tool, args, options) => {
    assert.equal(tool, 'tar')
    assert.equal(options.shell, false)
    const extractDir = args[3]
    const targetMember = args[4]
    const dest = path.join(extractDir, targetMember)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, 'extracted-x64-binary')
    return ''
  }

  // 1. 仅缺 x64 时拉取并校验 SRI 后解压，不改动 sourceRoot
  const slices = await ensureMacosCanvasSlices({ sourceRoot, workDir, exec: fakeTarExec, fetchImpl: okFetch })
  assert.equal(fetchCalls, 1)
  assert.equal(slices.arm64NodePath, localArm64)
  assert.equal(fs.readFileSync(slices.x64NodePath, 'utf8'), 'extracted-x64-binary')
  assert.equal(fs.existsSync(path.join(napiScope, 'canvas-darwin-x64')), false)

  // 2. 破坏性：SRI 校验失败立即拒绝
  await assert.rejects(
    ensureMacosCanvasSlices({
      sourceRoot,
      workDir: path.join(temporaryRoot, 'work-tampered'),
      exec: fakeTarExec,
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('tampered') })
    }),
    /SHA-512 校验失败/
  )

  // 3. 破坏性：HTTP 非 200 立即拒绝
  await assert.rejects(
    ensureMacosCanvasSlices({
      sourceRoot,
      workDir: path.join(temporaryRoot, 'work-http-500'),
      exec: fakeTarExec,
      fetchImpl: async () => ({ ok: false, status: 500 })
    }),
    /HTTP 500/
  )

  // 4. 破坏性：版本与 @napi-rs/canvas 不一致立即拒绝
  writeLockfile({ version: '1.2.0' })
  await assert.rejects(
    ensureMacosCanvasSlices({ sourceRoot, workDir: path.join(temporaryRoot, 'work-ver'), exec: fakeTarExec, fetchImpl: okFetch }),
    /版本与 @napi-rs\/canvas@1\.2\.1 不一致/
  )

  // 5. 破坏性：非 HTTPS 下载地址立即拒绝
  writeLockfile({ resolved: 'http://registry.npmjs.org/evil.tgz' })
  await assert.rejects(
    ensureMacosCanvasSlices({ sourceRoot, workDir: path.join(temporaryRoot, 'work-http'), exec: fakeTarExec, fetchImpl: okFetch }),
    /缺少合法的 HTTPS 下载地址/
  )

  // 6. 本地双切片均存在时零网络请求直接返回
  const localX64 = path.join(napiScope, 'canvas-darwin-x64', 'skia.darwin-x64.node')
  fs.mkdirSync(path.dirname(localX64), { recursive: true })
  fs.writeFileSync(localX64, 'x64-binary')
  const localOnly = await ensureMacosCanvasSlices({
    sourceRoot,
    workDir: path.join(temporaryRoot, 'work-local'),
    exec: () => { throw new Error('should not extract') },
    fetchImpl: () => { throw new Error('should not fetch') }
  })
  assert.deepEqual(localOnly, { x64NodePath: localX64, arm64NodePath: localArm64 })
})

test('rejects a pre-existing staging directory before building or invoking Packager', async () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-macos-stage-test-'))
  seedIcon(temporaryRoot)
  const outputRoot = path.join(temporaryRoot, 'artifacts', sourcePackage.version, 'darwin-universal')
  fs.mkdirSync(outputRoot, { recursive: true })
  let buildCalled = false
  let packageCalled = false

  try {
    await assert.rejects(stageMacUniversal({
      appBundleId: 'org.example.ztools', shortVersion: '1.1.7', buildVersion: '1171',
      platform: 'darwin',
      sourceRoot: temporaryRoot,
      sourcePackage,
      minimumOs: '13.0',
      buildNative: fixtureNative,
      buildPathAccessNative: fixturePathAccess, buildVisionNative: fixtureVision, buildAudioNative: fixtureAudio, buildInputLockNative: fixtureInputLock, buildDnsNative: fixtureDns, buildHostsNative: fixtureHosts, buildStartupNative: fixtureStartup, buildDisplayNative: fixtureDisplay, buildHotkeysNative: fixtureHotkeys, buildNetworkNative: fixtureNetwork, buildIndexerNative: fixtureIndexer,
      build: async () => { buildCalled = true },
      packageApp: async () => { packageCalled = true }
    }), /输出目录已存在/)
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }

  assert.equal(buildCalled, false)
  assert.equal(packageCalled, false)
})

test('writes the versioned read-only runtime target marker only after the final architecture audit', async () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-macos-stage-test-'))
  seedIcon(temporaryRoot)
  const expectedPackagePath = path.join(
    temporaryRoot,
    'artifacts',
    sourcePackage.version,
    'darwin-universal',
    'ZTools-darwin-universal'
  )
  const appBundlePath = path.join(expectedPackagePath, 'ZTools.app')
  const resourcesPath = path.join(appBundlePath, 'Contents', 'Resources')
  const manifestPath = path.join(resourcesPath, 'ztools-runtime-target.json')
  const addonPath = path.join(
    appBundlePath,
    'Contents',
    'Resources',
    'app.asar.unpacked',
    'node_modules',
    'classic-level',
    'prebuilds',
    'darwin-x64+arm64',
    'classic-level.node'
  )
  const canvasAddonPath = path.join(appBundlePath, ...CANVAS_UNIVERSAL_ADDON.split('/'))
  let verificationCalled = false

  try {
    const result = await stageMacUniversal({
      appBundleId: 'org.example.ztools', shortVersion: '1.1.7', buildVersion: '1171',
      platform: 'darwin',
      sourceRoot: temporaryRoot,
      sourcePackage,
      minimumOs: '13.0',
      buildNative: fixtureNative,
      buildPathAccessNative: fixturePathAccess, buildVisionNative: fixtureVision, buildAudioNative: fixtureAudio, buildInputLockNative: fixtureInputLock, buildDnsNative: fixtureDns, buildHostsNative: fixtureHosts, buildStartupNative: fixtureStartup, buildDisplayNative: fixtureDisplay, buildHotkeysNative: fixtureHotkeys, buildNetworkNative: fixtureNetwork, buildIndexerNative: fixtureIndexer,
      build: async () => {},
      packageApp: async () => {
        fs.mkdirSync(path.dirname(addonPath), { recursive: true })
        fs.writeFileSync(addonPath, 'fixture addon')
        fs.mkdirSync(path.dirname(canvasAddonPath), { recursive: true })
        fs.writeFileSync(canvasAddonPath, 'fixture canvas universal addon')
        packIcon(temporaryRoot, appBundlePath)
        return [expectedPackagePath]
      },
      verifyBundle: ({ bundlePath }) => {
        assert.equal(bundlePath, appBundlePath)
        assert.equal(fs.existsSync(manifestPath), false)
        assert.equal(fs.readFileSync(path.join(resourcesPath, 'native', 'ZToolsMacClipboard'), 'utf8'), 'fixture native helper')
        assert.equal(fs.readFileSync(path.join(resourcesPath, 'native', 'ZToolsPathAccessBroker'), 'utf8'), 'fixture path access broker')
        verificationCalled = true
        return { machoFiles: [NETWORK_HELPER_EXECUTABLE, CANVAS_UNIVERSAL_ADDON, 'Contents/MacOS/ZTools', 'Contents/Resources/native/ZToolsMacClipboard', 'Contents/Resources/native/ZToolsPathAccessBroker', 'Contents/Resources/native/ZToolsMacVision', 'Contents/Resources/native/ZToolsMacAudio', 'Contents/Resources/native/ZToolsMacInputLock', 'Contents/Resources/native/ZToolsMacDns', 'Contents/Resources/native/ZToolsMacHosts', 'Contents/Resources/native/ZToolsMacHotkeys', 'Contents/Resources/native/ZToolsMacStartup', 'Contents/Resources/native/ZToolsMacDisplay', 'Contents/Resources/native/ztools-indexer'] }
      },
      stdout: () => {}
    })

    assert.equal(verificationCalled, true)
    assert.equal(fs.readFileSync(result.visionHelperPath, 'utf8'), 'fixture local Vision helper')
    // 返回值是解析过符号链接的真实路径（macOS 的 /var → /private/var），与下一条清单断言保持一致
    assert.equal(result.pathAccessHelperPath, path.join(fs.realpathSync(resourcesPath), 'native', 'ZToolsPathAccessBroker'))
    assert.equal(result.runtimeTargetManifestPath, path.join(fs.realpathSync(resourcesPath), 'ztools-runtime-target.json'))
    assert.deepEqual(JSON.parse(fs.readFileSync(result.runtimeTargetManifestPath, 'utf8')), {
      manifestVersion: 1,
      target: { platform: 'macos', runtime: 'electron', arch: 'universal' }
    })
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(resourcesPath, 'ztools-bundle-versions.json'), 'utf8')), {
      schemaVersion: 1, appVersion: '1.1.7.1', shortVersion: '1.1.7', buildVersion: '1171', nativeHostMode: 'disabled'
    })
    assert.equal(fs.existsSync(path.join(resourcesPath, 'en.lproj', 'InfoPlist.strings')), true)
    assert.equal(fs.existsSync(path.join(resourcesPath, 'zh-Hans.lproj', 'InfoPlist.strings')), true)
    assert.equal(result.nativeHostMode, 'disabled')
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(result.runtimeTargetManifestPath).mode & 0o222, 0)
    }
  } finally {
    if (process.platform === 'win32' && fs.existsSync(manifestPath)) fs.chmodSync(manifestPath, 0o666)
    const versionsPath = path.join(resourcesPath, 'ztools-bundle-versions.json')
    if (process.platform === 'win32' && fs.existsSync(versionsPath)) fs.chmodSync(versionsPath, 0o666)
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test('passes universal options to the injected packager after reserving a fresh output root', async () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-macos-stage-test-'))
  seedIcon(temporaryRoot)
  let receivedOptions
  try {
    await assert.rejects(stageMacUniversal({
      appBundleId: 'org.example.ztools', shortVersion: '1.1.7', buildVersion: '1171',
      platform: 'darwin',
      sourceRoot: temporaryRoot,
      sourcePackage,
      minimumOs: '13.0',
      buildNative: fixtureNative,
      buildPathAccessNative: fixturePathAccess, buildVisionNative: fixtureVision, buildAudioNative: fixtureAudio, buildInputLockNative: fixtureInputLock, buildDnsNative: fixtureDns, buildHostsNative: fixtureHosts, buildStartupNative: fixtureStartup, buildDisplayNative: fixtureDisplay, buildHotkeysNative: fixtureHotkeys, buildNetworkNative: fixtureNetwork, buildIndexerNative: fixtureIndexer,
      build: async () => {},
      packageApp: async (options) => {
        receivedOptions = options
        throw new Error('stop after options capture')
      }
    }), /stop after options capture/)

    assert.equal(receivedOptions.arch, 'universal')
    assert.equal(receivedOptions.platform, 'darwin')
    assert.equal(fs.existsSync(path.join(temporaryRoot, 'artifacts', sourcePackage.version, 'darwin-universal')), true)
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test('staging refuses either required native helper missing from the Mach-O audit before writing its target marker', async () => {
  for (const missing of ['ZToolsMacNetwork', 'ZToolsMacClipboard', 'ZToolsPathAccessBroker', 'ZToolsMacVision', 'ZToolsMacAudio', 'ZToolsMacInputLock', 'ZToolsMacDns', 'ZToolsMacHosts', 'ZToolsMacHotkeys', 'ZToolsMacStartup', 'ZToolsMacDisplay', 'ztools-indexer']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-macos-required-helper-'))
    try {
      seedIcon(root)
      const packagePath = path.join(root, 'artifacts', sourcePackage.version, 'darwin-universal', 'ZTools-darwin-universal')
      const app = path.join(packagePath, 'ZTools.app'), resources = path.join(app, 'Contents', 'Resources')
      await assert.rejects(stageMacUniversal({ appBundleId: 'org.example.ztools', shortVersion: '1.1.7', buildVersion: '1171',
        platform: 'darwin', sourceRoot: root, sourcePackage, minimumOs: '13.0', buildNative: fixtureNative,
        buildPathAccessNative: fixturePathAccess, buildVisionNative: fixtureVision, buildAudioNative: fixtureAudio, buildInputLockNative: fixtureInputLock, buildDnsNative: fixtureDns, buildHostsNative: fixtureHosts, buildStartupNative: fixtureStartup, buildDisplayNative: fixtureDisplay, buildHotkeysNative: fixtureHotkeys, buildNetworkNative: fixtureNetwork, buildIndexerNative: fixtureIndexer, build: async () => {}, stdout: () => {},
        packageApp: async () => {
          const addon = path.join(resources, 'app.asar.unpacked', 'node_modules', 'classic-level', 'prebuilds', 'darwin-x64+arm64', 'classic-level.node')
          const canvasAddon = path.join(app, ...CANVAS_UNIVERSAL_ADDON.split('/'))
          fs.mkdirSync(path.dirname(addon), { recursive: true }); fs.writeFileSync(addon, 'fixture addon')
          fs.mkdirSync(path.dirname(canvasAddon), { recursive: true }); fs.writeFileSync(canvasAddon, 'fixture canvas addon')
          packIcon(root, app); return [packagePath]
        }, verifyBundle: () => ({ machoFiles: [...(missing === 'ZToolsMacNetwork' ? [] : [NETWORK_HELPER_EXECUTABLE]), CANVAS_UNIVERSAL_ADDON, 'Contents/MacOS/ZTools', ...['ZToolsMacClipboard', 'ZToolsPathAccessBroker', 'ZToolsMacVision', 'ZToolsMacAudio', 'ZToolsMacInputLock', 'ZToolsMacDns', 'ZToolsMacHosts', 'ZToolsMacHotkeys', 'ZToolsMacStartup', 'ZToolsMacDisplay', 'ztools-indexer']
          .filter(name => name !== missing).map(name => `Contents/Resources/native/${name}`)] })
      }), /REQUIRED_MAC_HELPER_MACHO_MISSING/)
      assert.equal(fs.existsSync(path.join(resources, 'ztools-runtime-target.json')), false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  }
})

test('[破坏性] staging 缺少 skia.darwin-universal.node 或未通过 Mach-O 双切片审计时拒绝打包', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-macos-canvas-missing-'))
  try {
    seedIcon(root)
    const packagePath = path.join(root, 'artifacts', sourcePackage.version, 'darwin-universal', 'ZTools-darwin-universal')
    const app = path.join(packagePath, 'ZTools.app')
    const resources = path.join(app, 'Contents', 'Resources')
    await assert.rejects(stageMacUniversal({
      appBundleId: 'org.example.ztools', shortVersion: '1.1.7', buildVersion: '1171',
      platform: 'darwin', sourceRoot: root, sourcePackage, minimumOs: '13.0',
      buildNative: fixtureNative, buildPathAccessNative: fixturePathAccess, buildVisionNative: fixtureVision, buildAudioNative: fixtureAudio, buildInputLockNative: fixtureInputLock, buildDnsNative: fixtureDns, buildHostsNative: fixtureHosts, buildStartupNative: fixtureStartup, buildDisplayNative: fixtureDisplay, buildHotkeysNative: fixtureHotkeys, buildNetworkNative: fixtureNetwork, buildIndexerNative: fixtureIndexer,
      build: async () => {}, stdout: () => {},
      packageApp: async () => {
        const addon = path.join(resources, 'app.asar.unpacked', 'node_modules', 'classic-level', 'prebuilds', 'darwin-x64+arm64', 'classic-level.node')
        fs.mkdirSync(path.dirname(addon), { recursive: true }); fs.writeFileSync(addon, 'fixture addon')
        packIcon(root, app)
        return [packagePath]
      },
      verifyBundle: () => ({ machoFiles: [] })
    }), /缺少 @napi-rs\/canvas macOS Universal native addon/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Universal staging rejects a PathAccessBroker result outside its fresh build root', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-macos-path-broker-location-'))
  seedIcon(root)
  try {
    await assert.rejects(stageMacUniversal({
      appBundleId: 'org.example.ztools', shortVersion: '1.1.7', buildVersion: '1171',
      platform: 'darwin', sourceRoot: root, sourcePackage, minimumOs: '13.0',
      buildNative: fixtureNative,
      buildPathAccessNative: async ({ outputRoot }) => {
        fs.mkdirSync(outputRoot, { recursive: true })
        const executable = path.join(root, 'outside', 'ZToolsPathAccessBroker')
        fs.mkdirSync(path.dirname(executable), { recursive: true })
        fs.writeFileSync(executable, 'fixture')
        return { executable }
      },
      buildVisionNative: fixtureVision, buildAudioNative: fixtureAudio, buildInputLockNative: fixtureInputLock, buildDnsNative: fixtureDns, buildHostsNative: fixtureHosts, buildStartupNative: fixtureStartup, buildDisplayNative: fixtureDisplay, buildHotkeysNative: fixtureHotkeys, buildNetworkNative: fixtureNetwork, buildIndexerNative: fixtureIndexer,
      build: async () => {},
      stdout: () => {}
    }), /INVALID_MAC_PATH_ACCESS_HELPER_LOCATION/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ── 应用图标 ────────────────────────────────────────────────────────────

test('打包参数指向仓库内的 ZTools.icns，不使用 Electron 默认图标', () => {
  const options = createMacUniversalPackagerOptions({
    sourceRoot: '/workspace/electron-client',
    outputRoot: '/workspace/electron-client/artifacts/1.1.7.1/darwin-universal',
    appBundleId: 'org.example.ztools', minimumOs: '13.0', shortVersion: '1.1.7', buildVersion: '1171'
  })
  assert.equal(options.icon, path.join('/workspace/electron-client', 'resources', 'app', 'ZTools.icns'))
})

test('仓库内提交的 ZTools.icns 是有效 ICNS 文件', () => {
  const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  assert.doesNotThrow(() => assertMacApplicationIcon(fs, macApplicationIconPath(sourceRoot)))
})

test('[破坏性] 图标缺失或不是 ICNS 时在构建之前就失败', async () => {
  for (const [label, prepare, pattern] of [
    ['缺失', () => {}, /缺少 macOS 应用图标/],
    ['PNG 冒充', (root) => seedIcon(root, Buffer.from('\x89PNG\r\n', 'latin1')), /不是 ICNS 格式/],
    ['空文件', (root) => seedIcon(root, Buffer.alloc(0)), /不是有效的普通文件/]
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-macos-icon-'))
    let buildCalled = false
    try {
      prepare(root)
      await assert.rejects(stageMacUniversal({
        appBundleId: 'org.example.ztools', shortVersion: '1.1.7', buildVersion: '1171',
        platform: 'darwin', sourceRoot: root, sourcePackage, minimumOs: '13.0',
        buildNative: fixtureNative, buildPathAccessNative: fixturePathAccess, buildVisionNative: fixtureVision, buildAudioNative: fixtureAudio, buildInputLockNative: fixtureInputLock, buildDnsNative: fixtureDns, buildHostsNative: fixtureHosts, buildStartupNative: fixtureStartup, buildDisplayNative: fixtureDisplay, buildHotkeysNative: fixtureHotkeys, buildNetworkNative: fixtureNetwork, buildIndexerNative: fixtureIndexer,
        build: async () => { buildCalled = true }, packageApp: async () => []
      }), pattern, label)
      assert.equal(buildCalled, false, label)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test('[破坏性] 打包产物缺少图标或与源图标不一致时拒绝，并校验 app.asar 内嵌运行态 PNG 图标', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-macos-icon-verify-'))
  try {
    const iconPath = seedIcon(root)
    const app = path.join(root, 'ZTools.app')
    assert.throws(() => verifyPackagedIcon(fs, app, iconPath), /MAC_APPLICATION_ICON_NOT_PACKAGED/)
    const packaged = path.join(app, 'Contents', 'Resources', 'electron.icns')
    fs.mkdirSync(path.dirname(packaged), { recursive: true })
    fs.writeFileSync(packaged, Buffer.from('icns-electron-default', 'latin1'))
    assert.throws(() => verifyPackagedIcon(fs, app, iconPath), /MAC_APPLICATION_ICON_MISMATCH/)
    fs.copyFileSync(iconPath, packaged)
    assert.doesNotThrow(() => verifyPackagedIcon(fs, app, iconPath))

    // 当存在 app.asar 但缺少 resources/app/app-icon.png 时拒绝
    const asarSrc = path.join(root, 'asar-src')
    const asarPath = path.join(app, 'Contents', 'Resources', 'app.asar')
    fs.mkdirSync(path.join(asarSrc, 'out'), { recursive: true })
    fs.writeFileSync(path.join(asarSrc, 'package.json'), '{"name":"ztools"}')
    await createPackage(asarSrc, asarPath)
    assert.throws(() => verifyPackagedIcon(fs, app, iconPath), /MAC_ASAR_RUNTIME_ICON_NOT_PACKAGED/)

    // 当 app.asar 内的 app-icon.png 不是有效 PNG 时拒绝
    fs.mkdirSync(path.join(asarSrc, 'resources', 'app'), { recursive: true })
    fs.writeFileSync(path.join(asarSrc, 'resources', 'app', 'app-icon.png'), Buffer.from('not-a-png'))
    await createPackage(asarSrc, asarPath)
    assert.throws(() => verifyPackagedIcon(fs, app, iconPath), /MAC_ASAR_RUNTIME_ICON_INVALID/)

    // 当 app.asar 内包含有效 PNG 图标时通过
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    fs.writeFileSync(path.join(asarSrc, 'resources', 'app', 'app-icon.png'), validPng)
    await createPackage(asarSrc, asarPath)
    assert.doesNotThrow(() => verifyPackagedIcon(fs, app, iconPath))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ── 包内版本号 ──────────────────────────────────────────────────────────

test('打 asar 前把包内 package.json 版本改回四段式完整版本，打包后核对', async () => {
  const { restorePackagedAppVersion, verifyPackagedAppVersion } = await import('../../scripts/package-macos-universal.mjs')
  const { createPackage } = await import('@electron/asar')
  const options = createMacUniversalPackagerOptions({
    sourceRoot: '/workspace/electron-client', outputRoot: '/workspace/out',
    appBundleId: 'org.example.ztools', shortVersion: '1.1.8', buildVersion: '1.1.1', appPackageVersion: '1.1.8.1'
  })
  assert.equal(options.appVersion, '1.1.8', 'Info.plist 仍用三段式')
  assert.equal(options.beforeAsar.length, 1)
  assert.equal(createMacUniversalPackagerOptions({ sourceRoot: '/w', outputRoot: '/o', appBundleId: 'org.example.ztools', shortVersion: '1.1.8', buildVersion: '1' }).beforeAsar, undefined)
  assert.throws(() => restorePackagedAppVersion('1.1.8.1; rm -rf /'), /INVALID_APP_PACKAGE_VERSION/)

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-mac-version-'))
  try {
    // 模拟打包器把版本改成了三段式
    const buildPath = path.join(root, 'app')
    fs.mkdirSync(buildPath)
    fs.writeFileSync(path.join(buildPath, 'package.json'), '﻿' + JSON.stringify({ name: 'ztools', version: '1.1.8', main: 'out/main/index.js' }))
    await options.beforeAsar[0]({ buildPath })
    const restored = JSON.parse(fs.readFileSync(path.join(buildPath, 'package.json'), 'utf8'))
    assert.deepEqual(restored, { name: 'ztools', version: '1.1.8.1', main: 'out/main/index.js' })

    const bundle = path.join(root, 'ZTools.app')
    const resources = path.join(bundle, 'Contents', 'Resources')
    fs.mkdirSync(resources, { recursive: true })
    await createPackage(buildPath, path.join(resources, 'app.asar'))
    assert.doesNotThrow(() => verifyPackagedAppVersion(fs, bundle, '1.1.8.1'))
    assert.throws(() => verifyPackagedAppVersion(fs, bundle, '1.1.8.2'), /MAC_PACKAGED_VERSION_MISMATCH/)
    fs.writeFileSync(path.join(resources, 'app.asar'), 'corrupted')
    assert.throws(() => verifyPackagedAppVersion(fs, bundle, '1.1.8.1'), /MAC_ASAR_PACKAGE_JSON_UNREADABLE/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ── macOS 本地化资源 (.lproj) ───────────────────────────────────────────

test('writeMacLocalizationResources 生成 en.lproj 与 zh-Hans.lproj 且含 CFBundleDisplayName 与对应语言说明', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-mac-lproj-'))
  try {
    const bundle = path.join(root, 'ZTools.app')
    const resources = path.join(bundle, 'Contents', 'Resources')
    fs.mkdirSync(resources, { recursive: true })

    const written = writeMacLocalizationResources(fs, bundle)
    assert.equal(written.length, 2)

    const enPath = path.join(resources, 'en.lproj', 'InfoPlist.strings')
    const zhPath = path.join(resources, 'zh-Hans.lproj', 'InfoPlist.strings')
    assert.equal(fs.existsSync(enPath), true)
    assert.equal(fs.existsSync(zhPath), true)

    const enStrings = fs.readFileSync(enPath, 'utf8')
    const zhStrings = fs.readFileSync(zhPath, 'utf8')

    assert.equal(enStrings.includes('CFBundleDisplayName = "ZTools";'), true)
    assert.equal(zhStrings.includes('CFBundleDisplayName = "ZTools";'), true)
    assert.match(enStrings, /"NSAppleEventsUsageDescription"\s*=\s*"ZTools needs to control other applications/)
    assert.doesNotMatch(enStrings, /[\u4e00-\u9fff]/)
    assert.match(zhStrings, /"NSAppleEventsUsageDescription"\s*=\s*"ZTools 需要控制其他应用/)

    // 破坏性校验：拒绝相对路径及缺失 Contents/Resources 目录的无效 bundle
    assert.throws(() => writeMacLocalizationResources(fs, 'relative/ZTools.app'), /absolute application bundle path/)
    assert.throws(() => writeMacLocalizationResources(fs, path.join(root, 'Missing.app')))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('macOS 构建期版本注入：--app-version 与 ZTOOLS_RELEASE_VERSION 覆盖输出目录、app.asar 与 bundle 元数据且不改动源码 package.json', async () => {
  // 1. 版本号解析与强校验
  assert.equal(
    resolveEffectiveMacAppVersion({
      appVersion: '1.4.2.0',
      env: { ZTOOLS_RELEASE_VERSION: '1.3.9.0' },
      sourcePackage
    }),
    '1.4.2.0'
  )
  assert.equal(
    resolveEffectiveMacAppVersion({
      env: { ZTOOLS_RELEASE_VERSION: '1.3.9.0' },
      sourcePackage
    }),
    '1.3.9.0'
  )
  assert.equal(
    resolveEffectiveMacAppVersion({
      env: {},
      sourcePackage
    }),
    sourcePackage.version
  )
  for (const invalid of ['1.4.2', '01.4.2.0', '1.4.65536.0', '1.4.2.0-beta']) {
    assert.throws(() => validateMacAppVersion(invalid), /INVALID_MAC_APP_VERSION/)
  }

  // CLI 非法与重复参数 Fail-Fast
  const errors = []
  assert.equal(
    await main(
      ['--app-bundle-id', 'org.example.ztools', '--minimum-os', '12.0', '--short-version', '1.4.2', '--build-version', '1420', '--app-version', '1.4.2'],
      { platform: 'darwin', stderr: (msg) => errors.push(msg) }
    ),
    1
  )
  assert.match(errors[0], /INVALID_MAC_APP_VERSION/)

  const dupErrors = []
  assert.equal(
    await main(
      ['--app-bundle-id', 'org.example.ztools', '--minimum-os', '12.0', '--short-version', '1.4.2', '--build-version', '1420', '--app-version', '1.4.2.0', '--app-version=1.4.2.1'],
      { platform: 'darwin', stderr: (msg) => dupErrors.push(msg) }
    ),
    1
  )
  assert.match(dupErrors[0], /DUPLICATE_APP_VERSION/)

  // 2. 完整 stageMacUniversal 覆盖版本流程：不改写源码 package.json，包内 app.asar 与 ztools-bundle-versions.json 均写入新版本
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-mac-ver-inject-'))
  try {
    seedIcon(tempRoot)
    const sourcePkgPath = path.join(tempRoot, 'package.json')
    const originalSourcePkg = `${JSON.stringify({ ...sourcePackage, name: 'ztools-electron-client' }, null, 2)}\n`
    fs.writeFileSync(sourcePkgPath, originalSourcePkg, 'utf8')

    let receivedPackagerOptions = null
    const result = await stageMacUniversal({
      appBundleId: 'org.example.ztools',
      minimumOs: '12.0',
      shortVersion: '1.4.2',
      buildVersion: '1420',
      appVersion: '1.4.2.0',
      env: {},
      platform: 'darwin',
      sourceRoot: tempRoot,
      sourcePackage,
      build: async () => {},
      buildNative: fixtureNative,
      buildPathAccessNative: fixturePathAccess,
      buildVisionNative: fixtureVision,
      buildAudioNative: fixtureAudio,
      buildInputLockNative: fixtureInputLock,
      buildDnsNative: fixtureDns,
      buildHotkeysNative: fixtureHotkeys,
      buildHostsNative: fixtureHosts,
      buildStartupNative: fixtureStartup,
      buildDisplayNative: fixtureDisplay,
      buildNetworkNative: fixtureNetwork,
      buildIndexerNative: fixtureIndexer,
      prepareCanvasSlices: async () => null,
      packageApp: async (options) => {
        receivedPackagerOptions = options
        const packageDir = path.join(options.out, 'ZTools-darwin-universal')
        const bundleDir = path.join(packageDir, 'ZTools.app')
        const resourcesDir = path.join(bundleDir, 'Contents', 'Resources')
        fs.mkdirSync(resourcesDir, { recursive: true })
        packIcon(tempRoot, bundleDir)
        // 模拟 staging 目录运行 beforeAsar 钩子并生成真实 app.asar
        const asarBuildDir = path.join(tempRoot, 'asar-staging')
        fs.mkdirSync(path.join(asarBuildDir, 'resources', 'app'), { recursive: true })
        fs.writeFileSync(path.join(asarBuildDir, 'package.json'), JSON.stringify({ name: 'ztools', version: options.appVersion }))
        fs.writeFileSync(
          path.join(asarBuildDir, 'resources', 'app', 'app-icon.png'),
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
        )
        for (const hook of options.beforeAsar || []) {
          await hook({ buildPath: asarBuildDir })
        }
        await createPackage(asarBuildDir, path.join(resourcesDir, 'app.asar'))
        for (const rel of [
          'Contents/Resources/app.asar.unpacked/node_modules/classic-level/prebuilds/darwin-x64+arm64/classic-level.node',
          CANVAS_UNIVERSAL_ADDON
        ]) {
          const target = path.join(bundleDir, ...rel.split('/'))
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, 'universal-addon-fixture')
        }
        return [packageDir]
      },
      verifyBundle: () => ({
        machoFiles: [
          NETWORK_HELPER_EXECUTABLE,
          CANVAS_UNIVERSAL_ADDON,
          'Contents/Resources/native/ZToolsMacClipboard',
          'Contents/Resources/native/ZToolsPathAccessBroker',
          'Contents/Resources/native/ZToolsMacVision',
          'Contents/Resources/native/ZToolsMacAudio',
          'Contents/Resources/native/ZToolsMacInputLock',
          'Contents/Resources/native/ZToolsMacDns',
          'Contents/Resources/native/ZToolsMacHosts',
          'Contents/Resources/native/ZToolsMacHotkeys',
          'Contents/Resources/native/ZToolsMacStartup',
          'Contents/Resources/native/ZToolsMacDisplay',
          'Contents/Resources/native/ztools-indexer'
        ]
      }),
      stdout: () => {}
    })

    assert.equal(result.appVersion, '1.4.2.0')
    assert.equal(result.outputRoot, path.join(tempRoot, 'artifacts', '1.4.2.0', 'darwin-universal'))
    assert.equal(receivedPackagerOptions.appVersion, '1.4.2')
    assert.equal(receivedPackagerOptions.buildVersion, '1420')
    const bundleVersions = JSON.parse(
      fs.readFileSync(path.join(result.appBundlePath, 'Contents', 'Resources', 'ztools-bundle-versions.json'), 'utf8')
    )
    assert.equal(bundleVersions.appVersion, '1.4.2.0')
    assert.equal(bundleVersions.shortVersion, '1.4.2')
    assert.equal(bundleVersions.buildVersion, '1420')
    assert.equal(fs.readFileSync(sourcePkgPath, 'utf8'), originalSourcePkg, '源码树 package.json 必须保持原样')
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
})


