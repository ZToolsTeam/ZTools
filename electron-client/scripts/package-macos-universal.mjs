import { buildMacDisplay } from './build-macos-display.mjs'
import { buildMacNetwork } from './build-macos-network.mjs'
import { createNetworkBundle, networkBundleId, NETWORK_HELPER_BUNDLE, NETWORK_HELPER_EXECUTABLE } from './macos-network-bundle.mjs'
import { buildMacStartup } from './build-macos-startup.mjs'
import { buildMacHotkeys } from './build-macos-hotkeys.mjs'
import { buildMacHosts } from './build-macos-hosts.mjs'
import { buildMacAudio } from './build-macos-audio.mjs'
import { buildMacDns } from './build-macos-dns.mjs'
import { buildMacInputLock } from './build-macos-input-lock.mjs'
import { validateMacBundleVersions } from './macos-bundle-version.mjs'
import { buildMacClipboard } from './build-macos-clipboard.mjs'
import { buildMacVision } from './build-macos-vision.mjs'
import { buildMacPathAccess } from './build-macos-path-access.mjs'
import { buildMacosIndexerSidecar } from './build-sidecars.mjs'
import { compareOsVersions } from './macos-minimum-os.mjs'
import { extractFile, uncache } from '@electron/asar'
import { packager } from '@electron/packager'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { verifyMacosUniversalBundle } from './verify-macos-universal.mjs'
import { ONNXRUNTIME_WEB_IGNORED_PATHS, ONNXRUNTIME_WEB_UNPACK_DIR, pruneOnnxRuntimeDependencies } from './onnxruntime-package-contract.mjs'
import { SHARED_DEPENDENCY_IGNORED_PATHS, pruneSharedRuntimeDependencies } from './dependency-package-contract.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const EXPECTED_PACKAGER_VERSION = '20.3.0'
const EXPECTED_ELECTRON_VERSION = '43.4.1'
const EXPECTED_CLASSIC_LEVEL_VERSION = '3.0.0'
const APPLICATION_NAME = 'ZTools'
const EN_APPLE_EVENTS_USAGE_DESCRIPTION =
  'ZTools needs to control other applications to switch windows, paste content, and read application icons.'
const ZH_HANS_APPLE_EVENTS_USAGE_DESCRIPTION =
  'ZTools 需要控制其他应用，用于切换窗口、粘贴内容和读取应用图标。'
// 应用图标：由 resources/app/brand/app-icon.svg 生成的 macOS iconset（16–512 及 @2x）
const MAC_APPLICATION_ICON = ['resources', 'app', 'ZTools.icns']

export function macApplicationIconPath(sourceRoot) {
  return path.join(sourceRoot, ...MAC_APPLICATION_ICON)
}
const MAC_NATIVE_LOAD_PROOF_UNAVAILABLE = 'MAC_NATIVE_SAME_OBJECT_PROOF_UNAVAILABLE'
const RUNTIME_TARGET_MANIFEST_FILE = 'ztools-runtime-target.json'
const RUNTIME_TARGET_MANIFEST_VERSION = 1
const CLASSIC_LEVEL_UNIVERSAL_ADDON =
  'Contents/Resources/app.asar.unpacked/node_modules/classic-level/prebuilds/darwin-x64+arm64/classic-level.node'
export const CANVAS_UNIVERSAL_ADDON =
  'Contents/Resources/app.asar.unpacked/node_modules/@napi-rs/canvas/skia.darwin-universal.node'
const NAPI_RS_CANVAS_UNPACK_DIR = '**/node_modules/@napi-rs/canvas*'
const UNIVERSAL_X64_ARCH_FILES_GLOB = `{${CLASSIC_LEVEL_UNIVERSAL_ADDON},${CANVAS_UNIVERSAL_ADDON}}`

const ignoredMacPackagingPaths = [
  // 顶层只放行运行需要的 package.json、node_modules、out、resources，其余一律排除：
  // 开发机上不受 git 管理的目录（编译缓存 dist/.compile-cache、测试在当前目录误建的目录等）不能混进安装包
  /^\/(?!(?:package\.json|node_modules|out|resources)(?:\/|$))[^/]/,
  /^\/artifacts(?:\/|$)/,
  /^\/out\/(?!assets(?:\/|$)|contracts(?:\/|$)|main(?:\/|$)|preload(?:\/|$))/,
  /^\/out-test(?:\/|$)/,
  /^\/tests(?:\/|$)/,
  /^\/native(?:\/|$)/,
  // 主进程启动时读取 resources/app/app-icon.png 作为托盘与窗口图标（macOS 的 nativeImage 不支持 ICO），只放行这一个文件
  /^\/resources\/(?!app$|app\/app-icon\.png$)/,
  /^\/src(?:\/|$)/,
  /^\/scripts(?:\/|$)/,
  /^\/tsconfig(?:\.|$)/,
  /^\/README\.md$/,
  /^\/TESTING\.md$/,
  /^\/package-lock\.json$/,
  /^\/\.gitignore$/,
  /^\/\.gitattributes$/,
  /\.(?:exp|ilk|lib|map|obj|pdb)$/i,
  /^\/\.git(?:\/|$)/,
  /^\/node_modules\/\.package-lock\.json$/,
  // 防御性排除可能残留的父仓库链接，避免打包器递归拷入测试断链或内部仓库本体
  /^\/node_modules\/ztools(?:\/|$)/,
  /^\/node_modules\/(?:.*\/)?tests?(?:\/|$)/,
  /^\/node_modules\/(?:.*\/)?(?:AUTHORS|CHANGELOG|README|SECURITY|UPGRADING)\.md$/i,
  /^\/node_modules\/classic-level\/deps(?:\/|$)/,
  /^\/node_modules\/.*\.(?:c|cc|cpp|h|hpp|gyp|d\.ts)$/,
  /^\/node_modules\/classic-level\/prebuilds\/(?!darwin-x64\+arm64(?:\/|$))/,
  // 防御性排除 pdfjs-dist 下嵌套旧版 @napi-rs，避免混入旧版 Skia
  /^\/node_modules\/pdfjs-dist\/node_modules\/@napi-rs(?:\/|$)/,
  // 仅放行 darwin-x64 / darwin-arm64 子包用于 afterPrune 阶段 lipo 合成，排除其他平台子包
  /^\/node_modules\/@napi-rs\/canvas-(?!darwin-(?:x64|arm64)(?:\/|$))/,
  // macOS 仅使用 exiftool-vendored.pl，排除 Windows 平台的 exiftool-vendored.exe
  /^\/node_modules\/exiftool-vendored\.exe(?:\/|$)/,
  // 文字识别用系统 Vision；公式识别用 onnxruntime-web，只带运行需要的文件（与 Windows 相同）
  ...ONNXRUNTIME_WEB_IGNORED_PATHS,
  // 双端共用依赖瘦身裁剪规则（docx/sql.js/pdfjs-dist 白名单、ExifTool 冗余文件等）
  ...SHARED_DEPENDENCY_IGNORED_PATHS
]

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function validateAppBundleId(value) {
  if (typeof value !== 'string' || value.trim() !== value) {
    throw new Error('必须通过 --app-bundle-id 显式提供 macOS Bundle ID；仓库中没有已确认的产品标识')
  }
  const parts = value.split('.')
  const validLabel = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/
  if (parts.length < 2 || parts.some((part) => !validLabel.test(part))) {
    throw new Error(`macOS Bundle ID 格式无效: ${value}`)
  }
  return value
}

const FOUR_PART_APP_VERSION_REGEX = /^\d+\.\d+\.\d+\.\d+$/
const VERSION_COMPONENT_REGEX = /^(?:0|[1-9][0-9]*)$/

export function validateMacAppVersion(version, label = '--app-version') {
  if (typeof version !== 'string' || !FOUR_PART_APP_VERSION_REGEX.test(version)) {
    throw new Error(`INVALID_MAC_APP_VERSION: ${label} 必须为四段纯数字版本号 (X.Y.Z.W): ${String(version)}`)
  }
  for (const part of version.split('.')) {
    if (!VERSION_COMPONENT_REGEX.test(part) || Number(part) > 65535) {
      throw new Error(`INVALID_MAC_APP_VERSION: ${label} 版本段必须为 0..65535 且无前导零: ${version}`)
    }
  }
  return version
}

export function resolveEffectiveMacAppVersion({ appVersion, env = process.env, sourcePackage }) {
  if (appVersion !== undefined) {
    return validateMacAppVersion(typeof appVersion === 'string' ? appVersion.trim() : appVersion, '--app-version')
  }
  const envVersion = env?.ZTOOLS_RELEASE_VERSION
  if (envVersion !== undefined && String(envVersion).trim() !== '') {
    return validateMacAppVersion(String(envVersion).trim(), 'ZTOOLS_RELEASE_VERSION')
  }
  return sourcePackage.version
}

function parseArguments(argv) {
  let appBundleId, minimumOs, shortVersion, buildVersion, appVersion
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (/^--(?:include-native-host(?:=|$)|native(?:-|=|$))/i.test(argument)) {
      throw new Error(MAC_NATIVE_LOAD_PROOF_UNAVAILABLE)
    }
    if (argument === '--app-version' || argument.startsWith('--app-version=')) {
      if (appVersion !== undefined) throw new Error('DUPLICATE_APP_VERSION')
      if (argument === '--app-version') {
        if (index + 1 >= argv.length || argv[index + 1].startsWith('--')) {
          throw new Error('INVALID_MAC_APP_VERSION: --app-version 缺少四段版本号参数')
        }
        appVersion = argv[++index]
      } else {
        appVersion = argument.slice('--app-version='.length)
      }
      appVersion = validateMacAppVersion(appVersion.trim(), '--app-version')
      continue
    }
    if (argument === '--short-version' || argument.startsWith('--short-version=')) {
      if (shortVersion !== undefined) throw new Error('DUPLICATE_SHORT_VERSION')
      shortVersion = argument === '--short-version' ? argv[++index] : argument.slice('--short-version='.length)
      continue
    }
    if (argument === '--build-version' || argument.startsWith('--build-version=')) {
      if (buildVersion !== undefined) throw new Error('DUPLICATE_BUILD_VERSION')
      buildVersion = argument === '--build-version' ? argv[++index] : argument.slice('--build-version='.length)
      continue
    }
    if (argument === '--minimum-os' || argument.startsWith('--minimum-os=')) {
      if (minimumOs !== undefined) throw new Error('DUPLICATE_MINIMUM_OS')
      minimumOs = argument === '--minimum-os' ? argv[++index] : argument.slice('--minimum-os='.length)
      compareOsVersions(minimumOs, minimumOs)
      continue
    }
    if (argument === '--app-bundle-id') {
      if (appBundleId !== undefined || index + 1 >= argv.length || argv[index + 1].startsWith('--')) {
        throw new Error('用法: npm run package:app:darwin:universal -- --app-bundle-id <已批准的 Bundle ID>')
      }
      appBundleId = argv[index + 1]
      index += 1
      continue
    }
    if (argument.startsWith('--app-bundle-id=')) {
      if (appBundleId !== undefined) {
        throw new Error('--app-bundle-id 只能指定一次')
      }
      appBundleId = argument.slice('--app-bundle-id='.length)
      continue
    }
    throw new Error(`不支持的参数: ${argument}`)
  }
  const validatedBundleId = validateAppBundleId(appBundleId)
  compareOsVersions(minimumOs, minimumOs)
  return {
    appBundleId: validatedBundleId,
    minimumOs,
    ...(appVersion !== undefined ? { appVersion } : {}),
    ...validateMacBundleVersions(shortVersion, buildVersion)
  }
}

function assertBuildDependencies(sourcePackage) {
  if (sourcePackage.devDependencies?.['@electron/packager'] !== EXPECTED_PACKAGER_VERSION) {
    throw new Error(`@electron/packager 必须锁定为 ${EXPECTED_PACKAGER_VERSION}`)
  }
  if (sourcePackage.devDependencies?.electron !== EXPECTED_ELECTRON_VERSION) {
    throw new Error(`Electron 必须锁定为 ${EXPECTED_ELECTRON_VERSION}`)
  }
  if (sourcePackage.dependencies?.['classic-level'] !== EXPECTED_CLASSIC_LEVEL_VERSION) {
    throw new Error(`classic-level 必须锁定为 ${EXPECTED_CLASSIC_LEVEL_VERSION}`)
  }
}

function resolveOutputRoot({ sourceRoot, sourcePackage, appVersion, buildQualifier }) {
  const qualifier = buildQualifier ?? ''
  if (qualifier && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(qualifier)) {
    throw new Error('ZTOOLS_BUILD_QUALIFIER 格式无效')
  }
  const version = appVersion ?? sourcePackage.version
  if (typeof version !== 'string' || !/^[0-9A-Za-z.-]+$/.test(version)) {
    throw new Error('package.json version 格式无效')
  }
  const artifactVersion = qualifier ? `${version}-${qualifier}` : version
  return path.join(sourceRoot, 'artifacts', artifactVersion, 'darwin-universal')
}

const MACOS_CANVAS_SLICE_SPECS = [
  { key: 'x64NodePath', label: 'darwin-x64', packageDir: 'canvas-darwin-x64', nodeFile: 'skia.darwin-x64.node' },
  { key: 'arm64NodePath', label: 'darwin-arm64', packageDir: 'canvas-darwin-arm64', nodeFile: 'skia.darwin-arm64.node' }
]

function verifySriIntegrity(buffer, integrity, label) {
  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
    throw new Error(`package-lock.json 中 @napi-rs/${label} 缺少有效的 sha512 integrity 校验值`)
  }
  const expectedBase64 = integrity.slice('sha512-'.length).trim()
  if (!expectedBase64) {
    throw new Error(`package-lock.json 中 @napi-rs/${label} 的 integrity 为空`)
  }
  const actualBase64 = crypto.createHash('sha512').update(buffer).digest('base64')
  if (actualBase64 !== expectedBase64) {
    throw new Error(`@napi-rs/${label} 下载内容 SHA-512 校验失败（期望 ${integrity}，实际 sha512-${actualBase64}）`)
  }
}

/**
 * 打包 macOS Universal 时，单架构构建机（如 arm64）通过 npm ci 只会安装当前架构的
 * @napi-rs/canvas-darwin-* 可选依赖。此处按 package-lock.json 锁定的版本、URL 与 sha512 SRI
 * 将缺失的对端切片落地到受控临时目录供 lipo 合成，绝不改动 sourceRoot 与 lockfile。
 */
export async function ensureMacosCanvasSlices({
  sourceRoot,
  workDir,
  fsApi = fs,
  exec = execFileSync,
  fetchImpl = globalThis.fetch
}) {
  const napiScopeDir = path.join(sourceRoot, 'node_modules', '@napi-rs')
  const canvasDir = path.join(napiScopeDir, 'canvas')
  if (!fsApi.existsSync(canvasDir)) return undefined

  const resolvedSlices = {}
  const missingSpecs = []
  for (const spec of MACOS_CANVAS_SLICE_SPECS) {
    const localSlice = path.join(napiScopeDir, spec.packageDir, spec.nodeFile)
    if (fsApi.existsSync(localSlice)) {
      const stats = fsApi.lstatSync(localSlice)
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new Error(`@napi-rs/canvas ${spec.label} 原生切片必须是普通文件: ${localSlice}`)
      }
      resolvedSlices[spec.key] = localSlice
    } else {
      missingSpecs.push(spec)
    }
  }
  if (missingSpecs.length === 0) return resolvedSlices

  const lockfilePath = path.join(sourceRoot, 'package-lock.json')
  if (!fsApi.existsSync(lockfilePath)) {
    throw new Error(`缺少 @napi-rs/canvas 对端切片且未找到 package-lock.json: ${lockfilePath}`)
  }
  const lockfile = JSON.parse(fsApi.readFileSync(lockfilePath, 'utf8').replace(/^\uFEFF/, ''))
  const canvasLockEntry = lockfile?.packages?.['node_modules/@napi-rs/canvas']
  const expectedCanvasVersion = canvasLockEntry?.version
  if (typeof expectedCanvasVersion !== 'string' || !expectedCanvasVersion) {
    throw new Error('package-lock.json 中缺少 node_modules/@napi-rs/canvas 版本信息')
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('当前 Node 运行时不支持 fetch，无法拉取缺失的 @napi-rs/canvas 对端架构切片')
  }

  fsApi.mkdirSync(workDir, { recursive: true })
  for (const spec of missingSpecs) {
    const lockKey = `node_modules/@napi-rs/${spec.packageDir}`
    const sliceLockEntry = lockfile?.packages?.[lockKey]
    if (!sliceLockEntry || sliceLockEntry.version !== expectedCanvasVersion) {
      throw new Error(`package-lock.json 中 ${lockKey} 缺失或版本与 @napi-rs/canvas@${expectedCanvasVersion} 不一致`)
    }
    const downloadUrl = sliceLockEntry.resolved
    if (typeof downloadUrl !== 'string' || !downloadUrl.startsWith('https://')) {
      throw new Error(`package-lock.json 中 ${lockKey} 缺少合法的 HTTPS 下载地址`)
    }

    let response
    try {
      response = await fetchImpl(downloadUrl)
    } catch (error) {
      throw new Error(`下载 @napi-rs/${spec.packageDir}@${expectedCanvasVersion} 失败: ${errorMessage(error)}`)
    }
    if (!response || !response.ok) {
      throw new Error(`下载 @napi-rs/${spec.packageDir}@${expectedCanvasVersion} 失败: HTTP ${response?.status ?? 'unknown'}`)
    }
    const tgzBuffer = Buffer.from(await response.arrayBuffer())
    verifySriIntegrity(tgzBuffer, sliceLockEntry.integrity, spec.packageDir)

    const sliceExtractDir = path.join(workDir, spec.packageDir)
    fsApi.mkdirSync(sliceExtractDir, { recursive: true })
    const tgzPath = path.join(workDir, `${spec.packageDir}.tgz`)
    fsApi.writeFileSync(tgzPath, tgzBuffer)
    try {
      exec('tar', ['-xzf', tgzPath, '-C', sliceExtractDir, `package/${spec.nodeFile}`], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true
      })
    } catch (error) {
      throw new Error(`解压 @napi-rs/${spec.packageDir} 切片失败: ${errorMessage(error)}`)
    }

    const extractedNode = path.join(sliceExtractDir, 'package', spec.nodeFile)
    let extractedStats
    try {
      extractedStats = fsApi.lstatSync(extractedNode)
    } catch (error) {
      throw new Error(`解压后未找到 @napi-rs/canvas ${spec.label} 切片: ${extractedNode} (${errorMessage(error)})`)
    }
    if (!extractedStats.isFile() || extractedStats.isSymbolicLink()) {
      throw new Error(`解压出的 @napi-rs/canvas ${spec.label} 切片必须是普通文件: ${extractedNode}`)
    }
    resolvedSlices[spec.key] = extractedNode
  }

  return resolvedSlices
}

/**
 * 在 macOS Universal 打包的 afterPrune 阶段，将 @napi-rs/canvas 的 darwin-x64 与 darwin-arm64
 * 单架构原生切片通过 lipo -create 合并为 node_modules/@napi-rs/canvas/skia.darwin-universal.node
 * （匹配 @napi-rs/canvas/js-binding.js:151 最高优先级路径），并剔除单架构子包目录与嵌套旧版 Skia。
 */
export function createPrepareMacosCanvasUniversalHook({ fsApi = fs, exec = execFileSync, externalSlices = null } = {}) {
  return function prepareMacosCanvasUniversal({ buildPath }) {
    const nodeModules = path.join(buildPath, 'node_modules')
    if (!fsApi.existsSync(nodeModules)) return

    // 防御性清理 pdfjs-dist 嵌套的旧版 @napi-rs 依赖
    const nestedPdfjsNapiRs = path.join(nodeModules, 'pdfjs-dist', 'node_modules', '@napi-rs')
    if (fsApi.existsSync(nestedPdfjsNapiRs)) {
      fsApi.rmSync(nestedPdfjsNapiRs, { recursive: true, force: true })
    }

    const napiScopeDir = path.join(nodeModules, '@napi-rs')
    const canvasDir = path.join(napiScopeDir, 'canvas')
    if (!fsApi.existsSync(canvasDir)) return

    const canvasStats = fsApi.lstatSync(canvasDir)
    if (!canvasStats.isDirectory() || canvasStats.isSymbolicLink()) {
      const error = new Error(`@napi-rs/canvas 不是受控普通目录: ${canvasDir}`)
      error.code = 'ENOTDIR'
      throw error
    }

    const universalTarget = path.join(canvasDir, 'skia.darwin-universal.node')
    const localX64Node = path.join(napiScopeDir, 'canvas-darwin-x64', 'skia.darwin-x64.node')
    const localArm64Node = path.join(napiScopeDir, 'canvas-darwin-arm64', 'skia.darwin-arm64.node')
    const x64Node = fsApi.existsSync(localX64Node) ? localX64Node : (externalSlices?.x64NodePath ?? localX64Node)
    const arm64Node = fsApi.existsSync(localArm64Node) ? localArm64Node : (externalSlices?.arm64NodePath ?? localArm64Node)

    if (!fsApi.existsSync(universalTarget)) {
      for (const [label, slicePath] of [
        ['darwin-x64', x64Node],
        ['darwin-arm64', arm64Node]
      ]) {
        let sliceStats
        try {
          sliceStats = fsApi.lstatSync(slicePath)
        } catch (error) {
          throw new Error(`缺少 @napi-rs/canvas ${label} 原生切片，无法合成 Universal 二进制: ${slicePath} (${errorMessage(error)})`)
        }
        if (!sliceStats.isFile() || sliceStats.isSymbolicLink()) {
          throw new Error(`@napi-rs/canvas ${label} 原生切片必须是普通文件: ${slicePath}`)
        }
      }

      try {
        exec('lipo', ['-create', x64Node, arm64Node, '-output', universalTarget], {
          encoding: 'utf8',
          shell: false,
          windowsHide: true
        })
      } catch (error) {
        throw new Error(`lipo 合成 @napi-rs/canvas Universal 二进制失败: ${errorMessage(error)}`)
      }
    }

    let universalStats
    try {
      universalStats = fsApi.lstatSync(universalTarget)
    } catch (error) {
      throw new Error(`@napi-rs/canvas Universal 二进制未生成: ${universalTarget} (${errorMessage(error)})`)
    }
    if (!universalStats.isFile() || universalStats.isSymbolicLink()) {
      throw new Error(`@napi-rs/canvas Universal 二进制必须是普通文件: ${universalTarget}`)
    }

    // 剔除所有单架构 @napi-rs/canvas-* 子包目录，防止单切片 .node 触发 verify-macos-universal.mjs 阻断
    for (const entry of fsApi.readdirSync(napiScopeDir, { withFileTypes: true })) {
      if (entry.name.startsWith('canvas-')) {
        fsApi.rmSync(path.join(napiScopeDir, entry.name), { recursive: true, force: true })
      }
    }
  }
}

export const prepareMacosCanvasUniversal = createPrepareMacosCanvasUniversalHook()

export function createMacUniversalPackagerOptions({ sourceRoot, outputRoot, appBundleId, minimumOs, shortVersion, buildVersion, appPackageVersion, canvasSlicePaths = null }) {
  const validatedBundleId = validateAppBundleId(appBundleId)
  validateMacBundleVersions(shortVersion, buildVersion)
  const canvasUniversalHook = canvasSlicePaths
    ? createPrepareMacosCanvasUniversalHook({ externalSlices: canvasSlicePaths })
    : prepareMacosCanvasUniversal
  return {
    dir: sourceRoot,
    name: APPLICATION_NAME,
    out: outputRoot,
    platform: 'darwin',
    arch: 'universal',
    electronVersion: EXPECTED_ELECTRON_VERSION,
    appBundleId: validatedBundleId,
    appVersion: shortVersion,
    buildVersion,
    // 未指定时打包器会使用 Electron 默认图标
    icon: macApplicationIconPath(sourceRoot),
    extendInfo: {
      CFBundleDevelopmentRegion: 'en',
      CFBundleLocalizations: ['en', 'zh-Hans'],
      CFBundleURLTypes: [{ CFBundleURLName: 'ZTools plugin open', CFBundleURLSchemes: ['ztools'] }],
      // 签名后启用加固运行时，通过 osascript 控制其他应用时系统会弹窗询问；主 Info.plist 保持英文回退，中文由 zh-Hans.lproj/InfoPlist.strings 提供
      NSAppleEventsUsageDescription: EN_APPLE_EVENTS_USAGE_DESCRIPTION,
      ...(minimumOs ? { LSMinimumSystemVersion: minimumOs } : {})
    },
    // onnxruntime-web 的工作线程要从真实文件加载 wasm 运行时，@napi-rs/canvas 原生绑定目录同步解到 asar 外
    asar: { unpack: '**/{.**,**}/**/*.node', unpackDir: `{**/node_modules/exiftool-vendored.*,${ONNXRUNTIME_WEB_UNPACK_DIR},${NAPI_RS_CANVAS_UNPACK_DIR}}` },
    afterPrune: [pruneOnnxRuntimeDependencies, pruneSharedRuntimeDependencies, canvasUniversalHook],
    // 打包器会把包内 package.json 的 version 改成 appVersion（三段式 Info.plist 版本），
    // 丢掉第 4 位后 app.getVersion() 与签名预检都会对不上；打 asar 前改回四段式完整版本
    ...(appPackageVersion ? { beforeAsar: [restorePackagedAppVersion(appPackageVersion)] } : {}),
    overwrite: false,
    prune: true,
    ignore: [...ignoredMacPackagingPaths],
    osxUniversal: {
      x64ArchFiles: UNIVERSAL_X64_ARCH_FILES_GLOB
    }
  }
}

export function restorePackagedAppVersion(appPackageVersion) {
  if (typeof appPackageVersion !== 'string' || !/^[0-9A-Za-z.-]{1,128}$/.test(appPackageVersion)) {
    throw new Error('INVALID_APP_PACKAGE_VERSION')
  }
  return async ({ buildPath }) => {
    const packageJsonPath = path.join(buildPath, 'package.json')
    const packageJson = JSON.parse((await fs.promises.readFile(packageJsonPath, 'utf8')).replace(/^\uFEFF/, ''))
    packageJson.version = appPackageVersion
    await fs.promises.writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8')
  }
}

/** 包内 package.json 版本必须是源码的完整版本（应用内显示、更新比较与签名预检都读它） */
export function verifyPackagedAppVersion(fsApi, appBundlePath, expectedVersion) {
  const asarPath = path.join(appBundlePath, 'Contents', 'Resources', 'app.asar')
  if (typeof fsApi.existsSync !== 'function' || !fsApi.existsSync(asarPath)) return
  let packagedVersion
  try {
    uncache(asarPath)
    packagedVersion = JSON.parse(extractFile(asarPath, 'package.json').toString('utf8')).version
  } catch {
    throw new Error('MAC_ASAR_PACKAGE_JSON_UNREADABLE')
  }
  if (packagedVersion !== expectedVersion) {
    throw new Error(`MAC_PACKAGED_VERSION_MISMATCH: 包内版本 ${packagedVersion} 与源码版本 ${expectedVersion} 不一致`)
  }
}

function buildElectronApplication(sourceRoot) {
  const npmCli = process.env.npm_execpath
  if (!npmCli || !fs.existsSync(npmCli)) {
    throw new Error('无法定位 npm CLI，请通过 npm run package:app:darwin:universal 执行')
  }
  const result = spawnSync(process.execPath, [npmCli, 'run', 'build'], {
    cwd: sourceRoot,
    stdio: 'inherit',
    env: process.env
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`npm run build 执行失败，退出码 ${result.status ?? 'unknown'}`)
  }
}

function reserveOutputRoot(fsApi, outputRoot) {
  if (fsApi.existsSync(outputRoot)) {
    throw new Error(`macOS staging 输出目录已存在，请先归档后重试: ${outputRoot}`)
  }
  fsApi.mkdirSync(path.dirname(outputRoot), { recursive: true })
  try {
    fsApi.mkdirSync(outputRoot)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'EEXIST') {
      throw new Error(`macOS staging 输出目录已存在，请先归档后重试: ${outputRoot}`)
    }
    throw error
  }
}

export function assertMacApplicationIcon(fsApi, iconPath) {
  let stats
  try {
    stats = fsApi.lstatSync(iconPath)
  } catch {
    throw new Error(`缺少 macOS 应用图标: ${iconPath}`)
  }
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size <= 0) {
    throw new Error(`macOS 应用图标不是有效的普通文件: ${iconPath}`)
  }
  const header = fsApi.readFileSync(iconPath).subarray(0, 4).toString('latin1')
  if (header !== 'icns') throw new Error(`macOS 应用图标不是 ICNS 格式: ${iconPath}`)
}

/** 打包器会把图标复制为 Contents/Resources/electron.icns；逐字节比对，防止静默回退为 Electron 默认图标，同时校验 app.asar 内嵌运行态图标 */
export function verifyPackagedIcon(fsApi, appBundlePath, iconPath) {
  const packaged = path.join(appBundlePath, 'Contents', 'Resources', 'electron.icns')
  let bundled
  try {
    bundled = fsApi.readFileSync(packaged)
  } catch {
    throw new Error('MAC_APPLICATION_ICON_NOT_PACKAGED')
  }
  if (!Buffer.from(bundled).equals(Buffer.from(fsApi.readFileSync(iconPath)))) {
    throw new Error('MAC_APPLICATION_ICON_MISMATCH')
  }
  const asarPath = path.join(appBundlePath, 'Contents', 'Resources', 'app.asar')
  if (typeof fsApi.existsSync === 'function' && fsApi.existsSync(asarPath)) {
    let asarIcon
    try {
      uncache(asarPath)
      asarIcon = extractFile(asarPath, path.join('resources', 'app', 'app-icon.png'))
    } catch {
      throw new Error('MAC_ASAR_RUNTIME_ICON_NOT_PACKAGED')
    }
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    if (!Buffer.isBuffer(asarIcon) || asarIcon.length <= pngSignature.length || !asarIcon.subarray(0, 8).equals(pngSignature)) {
      throw new Error('MAC_ASAR_RUNTIME_ICON_INVALID')
    }
  }
}

function verifyPackagedAddon(fsApi, addonPath, label = 'classic-level') {
  let stats
  try {
    stats = fsApi.lstatSync(addonPath)
  } catch (error) {
    throw new Error(`缺少 ${label} macOS Universal native addon: ${addonPath} (${errorMessage(error)})`)
  }
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`${label} macOS native addon 必须是普通文件: ${addonPath}`)
  }
}

function validatedResourcesRoot(fsApi, appBundlePath) {
  if (typeof appBundlePath !== 'string' || !path.isAbsolute(appBundlePath)) {
    throw new Error('macOS runtime target manifest requires an absolute application bundle path')
  }
  const resolvedBundlePath = path.resolve(appBundlePath)
  const contentsPath = path.resolve(resolvedBundlePath, 'Contents')
  const resourcesPath = path.resolve(resolvedBundlePath, 'Contents', 'Resources')
  if (path.dirname(resourcesPath) !== contentsPath) {
    throw new Error('macOS runtime target manifest path is outside the verified application bundle')
  }

  const bundleStats = fsApi.lstatSync(resolvedBundlePath)
  const contentsStats = fsApi.lstatSync(contentsPath)
  const resourcesStats = fsApi.lstatSync(resourcesPath)
  if (!bundleStats.isDirectory() || bundleStats.isSymbolicLink() ||
      !contentsStats.isDirectory() || contentsStats.isSymbolicLink() ||
      !resourcesStats.isDirectory() || resourcesStats.isSymbolicLink() ||
      path.resolve(fsApi.realpathSync(contentsPath)) !== path.resolve(fsApi.realpathSync(resolvedBundlePath), 'Contents') ||
      path.resolve(fsApi.realpathSync(resourcesPath)) !== path.resolve(fsApi.realpathSync(contentsPath), 'Resources')) {
    throw new Error('macOS runtime target manifest requires real bundle and Resources directories')
  }

  const canonicalResourcesPath = fsApi.realpathSync(resourcesPath)
  return canonicalResourcesPath
}

export const MACOS_ALLOWED_LOCALE_DIRS = Object.freeze([
  'en.lproj',
  'zh_CN.lproj',
  'zh-Hans.lproj'
])

/**
 * 清理 macOS .app bundle 中除英文与简体中文外的冗余 .lproj 本地化目录。
 * 仅操作真实目录（Electron Framework.framework/Versions/A/Resources 与 Contents/Resources），
 * 严禁删除或跟随任何符号链接，避免破坏 Framework 签名与版本链接结构。
 */
export function pruneMacosLocales(appPath, fsApi = fs) {
  if (typeof appPath !== 'string' || !path.isAbsolute(appPath)) {
    throw new Error('pruneMacosLocales 需要 .app bundle 的绝对路径')
  }
  const resolvedApp = path.resolve(appPath)
  const appStats = fsApi.lstatSync(resolvedApp)
  if (!appStats.isDirectory() || appStats.isSymbolicLink()) {
    throw new Error(`macOS .app bundle 必须是真实目录: ${resolvedApp}`)
  }

  const allowed = new Set(MACOS_ALLOWED_LOCALE_DIRS)
  const targetResourceDirs = [
    path.join(resolvedApp, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Resources'),
    path.join(resolvedApp, 'Contents', 'Resources')
  ]
  const removed = []

  for (const resourceDir of targetResourceDirs) {
    if (!fsApi.existsSync(resourceDir)) continue
    const dirStats = fsApi.lstatSync(resourceDir)
    // 只处理真实目录，跳过符号链接（如 Electron Framework.framework/Resources -> Versions/Current/Resources）
    if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) continue

    for (const entry of fsApi.readdirSync(resourceDir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.lproj')) continue
      if (allowed.has(entry.name)) continue
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      const target = path.join(resourceDir, entry.name)
      fsApi.rmSync(target, { recursive: true, force: true })
      removed.push(path.relative(resolvedApp, target).replaceAll(path.sep, '/'))
    }
  }

  return { removed }
}

export function writeMacLocalizationResources(fsApi, appBundlePath) {
  const canonicalResourcesPath = validatedResourcesRoot(fsApi, appBundlePath)
  const localizations = [
    {
      dir: 'en.lproj',
      description: EN_APPLE_EVENTS_USAGE_DESCRIPTION
    },
    {
      dir: 'zh-Hans.lproj',
      description: ZH_HANS_APPLE_EVENTS_USAGE_DESCRIPTION
    }
  ]
  const writtenPaths = []
  for (const { dir, description } of localizations) {
    const lprojDir = path.join(canonicalResourcesPath, dir)
    fsApi.mkdirSync(lprojDir, { recursive: true })
    const stringsPath = path.join(lprojDir, 'InfoPlist.strings')
    fsApi.writeFileSync(
      stringsPath,
      `CFBundleDisplayName = "${APPLICATION_NAME}";\n"NSAppleEventsUsageDescription" = "${description}";\n`,
      { encoding: 'utf8' }
    )
    writtenPaths.push(stringsPath)
  }
  return writtenPaths
}

function writeRuntimeTargetManifest(fsApi, appBundlePath, versions) {
  const canonicalResourcesPath = validatedResourcesRoot(fsApi, appBundlePath)
  const manifestPath = path.resolve(canonicalResourcesPath, RUNTIME_TARGET_MANIFEST_FILE)
  if (path.dirname(manifestPath) !== canonicalResourcesPath) {
    throw new Error('macOS runtime target manifest path is outside the verified application bundle')
  }

  // 必须保留属主写权限：Squirrel/ShipIt 安装更新时要清除隔离属性，0444 会让 removexattr 失败。
  const manifestFileMode = 0o644
  fsApi.writeFileSync(path.join(canonicalResourcesPath, 'ztools-bundle-versions.json'), `${JSON.stringify({ schemaVersion: 1, ...versions }, null, 2)}\n`, {
    encoding: 'utf8', flag: 'wx', mode: manifestFileMode
  })
  const manifest = {
    manifestVersion: RUNTIME_TARGET_MANIFEST_VERSION,
    target: {
      platform: 'macos',
      runtime: 'electron',
      arch: 'universal'
    }
  }
  fsApi.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: manifestFileMode
  })
  return manifestPath
}

export async function stageMacUniversal({
  appBundleId,
  minimumOs,
  shortVersion,
  buildVersion,
  appVersion,
  env = process.env,
  nativeHostMode = 'disabled',
  includeNativeHost = false,
  nativeCatalog,
  buildNative = buildMacClipboard,
  buildPathAccessNative = buildMacPathAccess,
  buildVisionNative = buildMacVision,
  buildAudioNative = buildMacAudio,
  buildInputLockNative = buildMacInputLock,
  buildDnsNative = buildMacDns,
  buildHostsNative = buildMacHosts,
  buildStartupNative = buildMacStartup,
  buildDisplayNative = buildMacDisplay,
  buildNetworkNative = buildMacNetwork,
  buildHotkeysNative = buildMacHotkeys,
  buildIndexerNative = ({ outputRoot: indexerOutRoot, minimumOs: minOs }) => buildMacosIndexerSidecar(
    path.join(root, 'native', 'ztools-indexer'),
    { outputDir: path.join(indexerOutRoot, 'native'), minimumOs: minOs, universal: true }
  ),
  platform = process.platform,
  sourceRoot = root,
  sourcePackage = packageJson,
  buildQualifier = env?.ZTOOLS_BUILD_QUALIFIER ?? '',
  fsApi = fs,
  build = buildElectronApplication,
  prepareCanvasSlices = ensureMacosCanvasSlices,
  packageApp = packager,
  verifyBundle = verifyMacosUniversalBundle,
  stdout = console.log,
  ...nativeGroupOptions
}) {
  if (platform !== 'darwin') {
    throw new Error(`macOS Universal staging 只能在 Darwin 构建机运行，当前平台: ${platform}`)
  }
  const unrecognizedNativeGroupInput = Object.keys(nativeGroupOptions).some((key) =>
    /native|team|catalog|hostbundle|workerbundle|slice|cmake/i.test(key))
  if (nativeHostMode !== 'disabled' || includeNativeHost || nativeCatalog !== undefined || unrecognizedNativeGroupInput) {
    throw new Error(MAC_NATIVE_LOAD_PROOF_UNAVAILABLE)
  }
  const validatedBundleId = validateAppBundleId(appBundleId)
  compareOsVersions(minimumOs, minimumOs)
  validateMacBundleVersions(shortVersion, buildVersion)
  const effectiveAppVersion = resolveEffectiveMacAppVersion({ appVersion, env, sourcePackage })
  assertBuildDependencies(sourcePackage)
  // 在耗时的构建与 Universal 合并之前先确认图标可用
  assertMacApplicationIcon(fsApi, macApplicationIconPath(sourceRoot))
  const outputRoot = resolveOutputRoot({ sourceRoot, sourcePackage, appVersion: effectiveAppVersion, buildQualifier })
  if (fsApi.existsSync(outputRoot)) {
    throw new Error(`macOS staging 输出目录已存在，请先归档后重试: ${outputRoot}`)
  }

  await build(sourceRoot)
  reserveOutputRoot(fsApi, outputRoot)
  const native = await buildNative({ outputRoot: path.join(outputRoot, 'native-build'), minimumOs })
  const pathAccessBuildRoot = path.join(outputRoot, 'path-access-native-build')
  const pathAccessNative = await buildPathAccessNative({ outputRoot: pathAccessBuildRoot, minimumOs })
  const expectedPathAccessExecutable = path.join(pathAccessBuildRoot, 'native', 'ZToolsPathAccessBroker')
  if (typeof pathAccessNative?.executable !== 'string' ||
      path.resolve(pathAccessNative.executable) !== path.resolve(expectedPathAccessExecutable)) {
    throw new Error('INVALID_MAC_PATH_ACCESS_HELPER_LOCATION')
  }
  const visionNative = await buildVisionNative({ outputRoot: path.join(outputRoot, 'vision-native-build'), minimumOs })
  const audioNative = await buildAudioNative({ outputRoot: path.join(outputRoot, 'audio-native-build'), minimumOs })
  const inputLockNative = await buildInputLockNative({ outputRoot: path.join(outputRoot, 'input-lock-native-build'), minimumOs })
  const dnsNative = await buildDnsNative({ outputRoot: path.join(outputRoot, 'dns-native-build'), minimumOs })
  const hotkeysNative = await buildHotkeysNative({ outputRoot: path.join(outputRoot, 'hotkeys-native-build'), minimumOs })
  const hostsNative = await buildHostsNative({ outputRoot: path.join(outputRoot, 'hosts-native-build'), minimumOs })
  const startupNative = await buildStartupNative({ outputRoot: path.join(outputRoot, 'startup-native-build'), minimumOs })
  const displayNative = await buildDisplayNative({ outputRoot: path.join(outputRoot, 'display-native-build'), minimumOs })
  const networkNative = await buildNetworkNative({ outputRoot: path.join(outputRoot, 'network-native-build'), minimumOs })
  const indexerNative = await buildIndexerNative({ outputRoot: path.join(outputRoot, 'indexer-native-build'), minimumOs })

  const canvasWorkDir = path.join(outputRoot, 'canvas-slices')
  let packagePaths
  try {
    const canvasSlicePaths = await prepareCanvasSlices({ sourceRoot, workDir: canvasWorkDir, fsApi })
    const options = createMacUniversalPackagerOptions({
      sourceRoot,
      outputRoot,
      appBundleId: validatedBundleId,
      minimumOs,
      shortVersion,
      buildVersion,
      appPackageVersion: effectiveAppVersion,
      canvasSlicePaths
    })
    packagePaths = await packageApp(options)
  } finally {
    if (fsApi.existsSync(canvasWorkDir)) {
      fsApi.rmSync(canvasWorkDir, { recursive: true, force: true })
    }
  }
  const expectedPackagePath = path.resolve(outputRoot, `${APPLICATION_NAME}-darwin-universal`)
  if (!Array.isArray(packagePaths) || packagePaths.length !== 1 ||
      path.resolve(packagePaths[0]) !== expectedPackagePath) {
    throw new Error(`Universal 打包器返回了非预期输出路径: ${JSON.stringify(packagePaths)}`)
  }

  const appBundlePath = path.join(expectedPackagePath, `${APPLICATION_NAME}.app`)
  const addonPath = path.join(appBundlePath, ...CLASSIC_LEVEL_UNIVERSAL_ADDON.split('/'))
  verifyPackagedAddon(fsApi, addonPath, 'classic-level')
  const canvasAddonPath = path.join(appBundlePath, ...CANVAS_UNIVERSAL_ADDON.split('/'))
  verifyPackagedAddon(fsApi, canvasAddonPath, '@napi-rs/canvas')
  verifyPackagedIcon(fsApi, appBundlePath, macApplicationIconPath(sourceRoot))
  const helperStats = fsApi.lstatSync(native.executable)
  if (!helperStats.isFile() || helperStats.isSymbolicLink()) throw new Error('INVALID_MAC_CLIPBOARD_HELPER')
  const nativeDestination = path.join(validatedResourcesRoot(fsApi, appBundlePath), 'native')
  fsApi.mkdirSync(nativeDestination)
  const helperPath = path.join(nativeDestination, 'ZToolsMacClipboard')
  fsApi.copyFileSync(native.executable, helperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(helperPath, 0o755)
  const pathAccessStats = fsApi.lstatSync(pathAccessNative.executable)
  if (!pathAccessStats.isFile() || pathAccessStats.isSymbolicLink()) throw new Error('INVALID_MAC_PATH_ACCESS_HELPER')
  const pathAccessHelperPath = path.join(nativeDestination, 'ZToolsPathAccessBroker')
  fsApi.copyFileSync(pathAccessNative.executable, pathAccessHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(pathAccessHelperPath, 0o755)
  const visionStats = fsApi.lstatSync(visionNative.executable)
  if (!visionStats.isFile() || visionStats.isSymbolicLink()) throw new Error('INVALID_MAC_VISION_HELPER')
  const visionHelperPath = path.join(nativeDestination, 'ZToolsMacVision')
  fsApi.copyFileSync(visionNative.executable, visionHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(visionHelperPath, 0o755)
  const audioStats = fsApi.lstatSync(audioNative.executable)
  if (!audioStats.isFile() || audioStats.isSymbolicLink()) throw new Error('INVALID_MAC_AUDIO_HELPER')
  const audioHelperPath = path.join(nativeDestination, 'ZToolsMacAudio')
  fsApi.copyFileSync(audioNative.executable, audioHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(audioHelperPath, 0o755)
  const inputLockStats = fsApi.lstatSync(inputLockNative.executable)
  if (!inputLockStats.isFile() || inputLockStats.isSymbolicLink()) throw new Error('INVALID_MAC_INPUT_LOCK_HELPER')
  const inputLockHelperPath = path.join(nativeDestination, 'ZToolsMacInputLock')
  fsApi.copyFileSync(inputLockNative.executable, inputLockHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(inputLockHelperPath, 0o755)
  const dnsStats = fsApi.lstatSync(dnsNative.executable)
  if (!dnsStats.isFile() || dnsStats.isSymbolicLink()) throw new Error('INVALID_MAC_DNS_HELPER')
  const dnsHelperPath = path.join(nativeDestination, 'ZToolsMacDns')
  fsApi.copyFileSync(dnsNative.executable, dnsHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(dnsHelperPath, 0o755)
  const hostsStats = fsApi.lstatSync(hostsNative.executable)
  if (!hostsStats.isFile() || hostsStats.isSymbolicLink()) throw new Error('INVALID_MAC_HOSTS_HELPER')
  const hotkeysStats = fsApi.lstatSync(hotkeysNative.executable)
  if (!hotkeysStats.isFile() || hotkeysStats.isSymbolicLink()) throw new Error('INVALID_MAC_HOTKEYS_HELPER')
  const hotkeysHelperPath = path.join(nativeDestination, 'ZToolsMacHotkeys')
  fsApi.copyFileSync(hotkeysNative.executable, hotkeysHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(hotkeysHelperPath, 0o755)
  const hostsHelperPath = path.join(nativeDestination, 'ZToolsMacHosts')
  fsApi.copyFileSync(hostsNative.executable, hostsHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(hostsHelperPath, 0o755)
  const startupStats = fsApi.lstatSync(startupNative.executable)
  if (!startupStats.isFile() || startupStats.isSymbolicLink()) throw new Error('INVALID_MAC_STARTUP_HELPER')
  const startupHelperPath = path.join(nativeDestination, 'ZToolsMacStartup')
  fsApi.copyFileSync(startupNative.executable, startupHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(startupHelperPath, 0o755)
  const displayStats = fsApi.lstatSync(displayNative.executable)
  if (!displayStats.isFile() || displayStats.isSymbolicLink()) throw new Error('INVALID_MAC_DISPLAY_HELPER')
  const displayHelperPath = path.join(nativeDestination, 'ZToolsMacDisplay')
  fsApi.copyFileSync(displayNative.executable, displayHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(displayHelperPath, 0o755)
  fsApi.copyFileSync(displayNative.notice, path.join(nativeDestination, 'ZToolsMacDisplay.NOTICE.md'), fs.constants.COPYFILE_EXCL)
  const indexerExecutable = indexerNative?.executable || indexerNative?.exePath
  const indexerStats = fsApi.lstatSync(indexerExecutable)
  if (!indexerStats.isFile() || indexerStats.isSymbolicLink()) throw new Error('INVALID_MAC_INDEXER_HELPER')
  const indexerHelperPath = path.join(nativeDestination, 'ztools-indexer')
  fsApi.copyFileSync(indexerExecutable, indexerHelperPath, fs.constants.COPYFILE_EXCL)
  fsApi.chmodSync(indexerHelperPath, 0o755)
  createNetworkBundle({ executable: networkNative.executable, bundlePath: path.join(appBundlePath, NETWORK_HELPER_BUNDLE),
    bundleId: networkBundleId(validatedBundleId), minimumOs, fsApi })
  // 在最终验包与签名之前清理多余的 Electron/App .lproj 本地化目录，保留 en / zh_CN / zh-Hans
  pruneMacosLocales(appBundlePath, fsApi)
  const verification = verifyBundle({ bundlePath: appBundlePath, minimumOs })
  const normalizedMachoFiles = Array.isArray(verification?.machoFiles)
    ? verification.machoFiles.map((file) => file.replaceAll('\\', '/'))
    : []
  if (!normalizedMachoFiles.includes(NETWORK_HELPER_EXECUTABLE)) throw new Error('REQUIRED_MAC_HELPER_MACHO_MISSING')
  if (!normalizedMachoFiles.includes(CANVAS_UNIVERSAL_ADDON)) throw new Error('REQUIRED_MAC_CANVAS_MACHO_MISSING')
  for (const helper of ['ZToolsMacClipboard', 'ZToolsPathAccessBroker', 'ZToolsMacVision', 'ZToolsMacAudio', 'ZToolsMacInputLock', 'ZToolsMacDns', 'ZToolsMacHosts', 'ZToolsMacHotkeys', 'ZToolsMacStartup', 'ZToolsMacDisplay', 'ztools-indexer']) {
    if (!normalizedMachoFiles.includes(`Contents/Resources/native/${helper}`)) {
      throw new Error('REQUIRED_MAC_HELPER_MACHO_MISSING')
    }
  }
  verifyPackagedAppVersion(fsApi, appBundlePath, effectiveAppVersion)
  writeMacLocalizationResources(fsApi, appBundlePath)
  const runtimeTargetManifestPath = writeRuntimeTargetManifest(fsApi, appBundlePath, {
    appVersion: effectiveAppVersion,
    shortVersion,
    buildVersion,
    nativeHostMode: 'disabled'
  })
  stdout(`macOS Universal staging 完成: ${appBundlePath}`)
  stdout(`Mach-O 架构检查: ${verification.machoFiles.length} 个二进制均含 arm64 与 x86_64`)
  stdout('Mac NativeHost/Worker未启用：生产同对象加载证明尚未成立。')
  stdout('此产物未配置 Developer ID 签名或公证；仍需在 Mac 上验证 classic-level 实际加载。')
  return {
    outputRoot,
    packagePath: expectedPackagePath,
    appBundlePath,
    runtimeTargetManifestPath,
    helperPath,
    visionHelperPath,
    audioHelperPath,
    pathAccessHelperPath,
    nativeHostMode: 'disabled',
    appVersion: effectiveAppVersion,
    minimumOs,
    verification
  }
}

export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const platform = dependencies.platform ?? process.platform
  const stderr = dependencies.stderr ?? console.error
  if (argv.length === 1 && argv[0] === '--help') {
    (dependencies.stdout ?? console.log)('npm run package:app:darwin:universal -- --app-bundle-id <approved ID> --minimum-os <approved OS> --short-version <approved major.minor.patch> --build-version <approved one-to-three components> [--app-version <four-part version>] (Mac NativeHost/Worker staging is blocked until pre-initializer same-object proof exists)')
    return 0
  }
  if (platform !== 'darwin') {
    stderr(`macOS Universal staging 只能在 Darwin 构建机运行，当前平台: ${platform}`)
    return 1
  }

  try {
    const { appBundleId, minimumOs, shortVersion, buildVersion, appVersion } = parseArguments(argv)
    await stageMacUniversal({
      ...dependencies,
      appBundleId,
      minimumOs,
      shortVersion,
      buildVersion,
      ...(appVersion !== undefined ? { appVersion } : {}),
      platform
    })
    return 0
  } catch (error) {
    stderr(`macOS Universal staging 失败: ${errorMessage(error)}`)
    return 1
  }
}

const currentFile = fileURLToPath(import.meta.url)
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  process.exitCode = await main()
}
