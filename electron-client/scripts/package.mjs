import { packager } from '@electron/packager'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  createWindowsApplicationManifest,
  createWindowsPackagerOptions,
  getWindowsArtifactRoot,
  loadWindowsNativeTrustBundle,
  NATIVE_TRUST_RESOURCE_FILES,
  resolveWindowsNativeSidecarSources,
  resolveWindowsReleaseVersion,
  REVOKED_DEV_NATIVE_TRUST_KEY_IDS,
  stageWindowsNativeSidecars,
  WINDOWS_CLASSIC_LEVEL_VERSION,
  WINDOWS_ELECTRON_VERSION,
  WINDOWS_NAPI_RS_CANVAS_VERSION,
  WINDOWS_ONNXRUNTIME_WEB_VERSION,
  WINDOWS_PDFJS_DIST_VERSION,
  WINDOWS_REMOVED_WEBGPU_BINARIES
} from './windows-package-contract.mjs'
import { hasCommercialMainSource } from './edition-output.mjs'
import { stageWindowsPathAccessBroker } from './windows-path-access-broker.mjs'
import { assertWindowsExecutableBranding } from './windows-executable-branding.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const electronVersion = WINDOWS_ELECTRON_VERSION
const effectiveVersion = resolveWindowsReleaseVersion({
  argv: process.argv.slice(2),
  env: process.env,
  fallbackVersion: packageJson.version
})
const buildQualifier = process.env.ZTOOLS_BUILD_QUALIFIER ?? ''
if (buildQualifier && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(buildQualifier)) {
  throw new Error('ZTOOLS_BUILD_QUALIFIER 格式无效')
}
const artifactVersion = buildQualifier ? `${effectiveVersion}-${buildQualifier}` : effectiveVersion
const outputRoot = getWindowsArtifactRoot(root, artifactVersion)
const nativeHostSource = path.join(root, 'out', 'native', 'win32-ia32', 'ZToolsNativeHost32.exe')
const serviceSource = path.join(root, 'out', 'native', 'service-win32-ia32', 'ZToolsService.exe')
const pathAccessBrokerSource = path.join(root, 'out', 'native', 'win32-x64', 'bin', 'ZToolsPathAccessBroker.exe')
const nativeTrustSourceDir = path.join(root, 'resources', 'native')
// 应用图标随客户端仓库维护（resources/app/brand 为 SVG 源文件），不再依赖未纳入版本管理的旧 framework 目录
const applicationIcon = path.join(root, 'resources', 'app', 'LOGO.ico')
const retainedLocales = new Set(['en-US.pak', 'zh-CN.pak'])
const isCommercialBuild = hasCommercialMainSource(root)

function prunePackagedApplication(applicationPath) {
  const localesDirectory = path.join(applicationPath, 'locales')
  if (!fs.existsSync(localesDirectory) || !fs.statSync(localesDirectory).isDirectory()) {
    throw new Error(`Electron 语言包目录不存在: ${localesDirectory}`)
  }

  const localeEntries = fs.readdirSync(localesDirectory, { withFileTypes: true })
  for (const locale of retainedLocales) {
    if (!localeEntries.some((entry) => entry.isFile() && entry.name === locale)) {
      throw new Error(`必需的 Electron 语言包不存在: ${locale}`)
    }
  }

  let removedLocaleCount = 0
  let removedLocaleBytes = 0
  for (const entry of localeEntries) {
    if (!entry.isFile()) throw new Error(`Electron 语言包目录包含非文件项: ${entry.name}`)
    if (retainedLocales.has(entry.name)) continue
    const target = path.join(localesDirectory, entry.name)
    removedLocaleBytes += fs.statSync(target).size
    fs.rmSync(target)
    removedLocaleCount += 1
  }
  let removedWebgpuCount = 0
  let removedWebgpuBytes = 0
  for (const binaryName of WINDOWS_REMOVED_WEBGPU_BINARIES) {
    const target = path.join(applicationPath, binaryName)
    if (!fs.existsSync(target)) continue
    const stat = fs.lstatSync(target)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`预期裁剪的 WebGPU 组件不是普通文件: ${binaryName}`)
    }
    removedWebgpuBytes += stat.size
    fs.rmSync(target)
    removedWebgpuCount += 1
  }
  return { removedLocaleCount, removedLocaleBytes, removedWebgpuCount, removedWebgpuBytes }
}

if (packageJson.devDependencies.electron !== electronVersion) throw new Error('Electron 版本未精确锁定')
if (packageJson.dependencies?.['classic-level'] !== WINDOWS_CLASSIC_LEVEL_VERSION) throw new Error('classic-level 版本未精确锁定')
if (packageJson.dependencies?.yauzl !== '3.4.0') throw new Error('yauzl 版本未精确锁定')
if (packageJson.dependencies?.['onnxruntime-web'] !== WINDOWS_ONNXRUNTIME_WEB_VERSION) throw new Error('onnxruntime-web 版本未精确锁定')
if (packageJson.dependencies?.['@napi-rs/canvas'] !== WINDOWS_NAPI_RS_CANVAS_VERSION) throw new Error('@napi-rs/canvas 版本未精确锁定')
if (packageJson.dependencies?.['pdfjs-dist'] !== WINDOWS_PDFJS_DIST_VERSION) throw new Error('pdfjs-dist 版本未精确锁定')
if (fs.existsSync(outputRoot)) throw new Error(`输出目录已存在，请归档后重试: ${outputRoot}`)
if (!fs.existsSync(nativeHostSource)) throw new Error(`NativeHost32 产物不存在: ${nativeHostSource}`)
if (!fs.existsSync(serviceSource)) throw new Error(`ZToolsService 产物不存在: ${serviceSource}`)
if (!fs.existsSync(pathAccessBrokerSource)) throw new Error(`ZToolsPathAccessBroker 产物不存在: ${pathAccessBrokerSource}`)
resolveWindowsNativeSidecarSources(root)
if (!fs.existsSync(applicationIcon)) throw new Error(`应用图标不存在: ${applicationIcon}`)
const nativeTrustBundle = loadWindowsNativeTrustBundle(nativeTrustSourceDir)
for (const revokedId of REVOKED_DEV_NATIVE_TRUST_KEY_IDS) {
  if (nativeTrustBundle.publicKeys.some((entry) => entry.keyId === revokedId)) {
    throw new Error(`原生信任公钥表包含已作废开发密钥: ${revokedId}`)
  }
}
if (
  isCommercialBuild &&
  !nativeTrustBundle.publicKeys.some((entry) => entry.usages.includes('native'))
) {
  throw new Error('商业构建必须至少包含一把 usage="native" 的原生信任公钥')
}
// 文字识别模型已改为首次使用时按需从 cdn.ztools.cn/models/ 下载（离线自动回退系统 WinRT OCR），不再打入离线安装包。

const applicationPaths = await packager(createWindowsPackagerOptions({
  clientRoot: root,
  outputRoot,
  applicationIcon,
  ...(effectiveVersion !== packageJson.version ? { appVersion: effectiveVersion } : {})
}))

function assertNoDataPayload(applicationPath) {
  for (const relative of ['Data', 'data', path.join('resources', 'runtime')]) {
    if (fs.existsSync(path.join(applicationPath, relative))) {
      throw new Error('应用目录不应包含业务数据目录: ' + relative)
    }
  }
}

const gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const gitDirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim() !== ''
for (const applicationPath of applicationPaths) {
  assertNoDataPayload(applicationPath)
  const pruneResult = prunePackagedApplication(applicationPath)
  console.log(
    `已删除 ${pruneResult.removedLocaleCount} 个未使用语言包 ` +
    `(${(pruneResult.removedLocaleBytes / 1048576).toFixed(2)} MB)，` +
    `已裁剪 ${pruneResult.removedWebgpuCount} 个未使用 WebGPU 组件 ` +
    `(${(pruneResult.removedWebgpuBytes / 1048576).toFixed(2)} MB)`
  )
  const applicationExecutable = path.join(applicationPath, 'ZTools.exe')
  assertWindowsExecutableBranding(applicationExecutable, { icon: applicationIcon, version: effectiveVersion })
  const nativeDirectory = path.join(applicationPath, 'resources', 'native')
  fs.mkdirSync(nativeDirectory, { recursive: true })
  fs.copyFileSync(nativeHostSource, path.join(nativeDirectory, 'ZToolsNativeHost32.exe'))
  const pathAccessBroker = stageWindowsPathAccessBroker({ clientRoot: root, resourcesNativeDirectory: nativeDirectory })
  // 批量改名等安全文件操作依赖该组件，缺失时不能打出功能残缺的安装包
  if (!pathAccessBroker) {
    throw new Error('未找到 x64 ZToolsPathAccessBroker.exe（out/native/win32-x64/bin），请先运行 npm run build:native:win:path-access-broker')
  }
  console.log(`已打包 x64 PathAccessBroker: ${pathAccessBroker}`)
  const stagedSidecars = stageWindowsNativeSidecars({
    clientRoot: root,
    resourcesNativeDirectory: nativeDirectory
  })
  console.log(`已打包原生侧车 (${stagedSidecars.length}): ${stagedSidecars.map((file) => path.basename(file)).join(', ')}`)
  const pathAccessBrokerSha256 = createHash('sha256').update(fs.readFileSync(pathAccessBroker)).digest('hex')
  for (const trustFileName of NATIVE_TRUST_RESOURCE_FILES) {
    const sourceEntry = nativeTrustBundle.files[trustFileName]
    const destPath = path.join(nativeDirectory, trustFileName)
    if (sourceEntry.exists) {
      fs.copyFileSync(sourceEntry.filePath, destPath)
    } else {
      fs.writeFileSync(destPath, `${sourceEntry.text}\n`, 'utf8')
    }
  }
  fs.copyFileSync(serviceSource, path.join(applicationPath, 'ZToolsService.exe'))
  const manifest = createWindowsApplicationManifest({
    appVersion: effectiveVersion,
    gitCommit,
    gitDirty,
    buildQualifier,
    nativeTrust: nativeTrustBundle.metadata,
    pathAccessBrokerSha256
  })
  fs.writeFileSync(path.join(applicationPath, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

console.log(applicationPaths.join('\n'))
