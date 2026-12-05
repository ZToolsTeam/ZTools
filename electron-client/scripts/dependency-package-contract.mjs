/**
 * Windows 与 macOS 共用的运行时依赖打包裁剪契约：
 * 1. 通过 SHARED_DEPENDENCY_IGNORED_PATHS 在 @electron/packager 拷贝阶段跳过冗余文件；
 * 2. 通过 pruneSharedRuntimeDependencies 在 afterPrune 阶段对暂存目录执行物理裁剪；
 * 3. 通过 SHARED_FORBIDDEN_PACKAGED_PATTERNS 供双端验包脚本硬断言无冗余依赖漏网。
 */
import fs from 'node:fs'
import path from 'node:path'

/** docx 运行时白名单（html.cjs 依赖 math.cjs，三件套必须完整保留） */
export const DOCX_PACKAGED_FILES = Object.freeze([
  'package.json',
  'dist/index.cjs',
  'dist/html.cjs',
  'dist/math.cjs'
])

/** sql.js 运行时白名单（仅保留 Node wasm 入口与二进制） */
export const SQL_JS_PACKAGED_FILES = Object.freeze([
  'package.json',
  'dist/sql-wasm.js',
  'dist/sql-wasm.wasm'
])

/** pdfjs-dist 运行时白名单文件（cmaps/** 与 standard_fonts/** 按目录前缀整目录放行） */
export const PDFJS_DIST_PACKAGED_FILES = Object.freeze([
  'package.json',
  'legacy/build/pdf.min.mjs',
  'legacy/build/pdf.worker.min.mjs'
])

export const PDFJS_DIST_PACKAGED_DIR_PREFIXES = Object.freeze([
  'cmaps/',
  'standard_fonts/'
])

/**
 * 打包器（@electron/packager ignore）共用的冗余路径排除规则。
 * 路径格式与 packager 一致，以 `/` 开头表示应用根目录。
 */
export const SHARED_DEPENDENCY_IGNORED_PATHS = Object.freeze([
  // 通用构建/类型/文档/CI 冗余文件
  /^\/node_modules\/.*\.d\.[cm]ts$/,
  /^\/node_modules\/(?:.*\/)?(?:\.devcontainer|\.github)(?:\/|$)/,
  /^\/node_modules\/.*\.pod$/i,
  // docx 白名单：仅保留 package.json 与 dist/{index,html,math}.cjs
  /^\/node_modules\/docx\/(?!(?:package\.json|dist(?:\/(?:index|html|math)\.cjs)?)$)/,
  // sql.js 白名单：仅保留 package.json 与 dist/sql-wasm.{js,wasm}
  /^\/node_modules\/sql\.js\/(?!(?:package\.json|dist(?:\/sql-wasm\.(?:js|wasm))?)$)/,
  // pdfjs-dist 白名单：仅保留 package.json、legacy/build/pdf(.worker).min.mjs、cmaps/**、standard_fonts/**
  /^\/node_modules\/pdfjs-dist\/(?!(?:package\.json|legacy(?:\/build(?:\/pdf(?:\.worker)?\.min\.mjs)?)?)$|(?:cmaps|standard_fonts)(?:\/|$))/,
  // plist：移除浏览器打包产物、示例与开发文件
  /^\/node_modules\/plist\/(?:dist(?:\/|$)|examples(?:\/|$)|History\.md$|Makefile$)/,
  // pngjs：移除浏览器入口
  /^\/node_modules\/pngjs\/browser\.js$/,
  // pinyin-pro：移除 ESM 冗余构建与类型声明目录
  /^\/node_modules\/pinyin-pro\/(?:dist\/index\.mjs$|types(?:\/|$))/,
  // pako 与 jszip：移除浏览器 dist 产物与变更日志
  /^\/node_modules\/(?:pako|jszip)\/(?:dist(?:\/|$)|CHANGES\.md$)/,
  // exiftool-vendored.exe 与 exiftool-vendored.pl：移除文档、地理库、多语言包、许可压缩包、补丁及 Perl 测试库
  /^\/node_modules\/exiftool-vendored\.(?:exe|pl)\/(?:.*\/)?Geolocation\.dat$/i,
  /^\/node_modules\/exiftool-vendored\.(?:exe|pl)\/(?:.*\/)?Image\/ExifTool\/Lang\/[^/]+\.pm$/,
  /^\/node_modules\/exiftool-vendored\.(?:exe|pl)\/(?:.*\/)?(?:Licenses_Strawberry_Perl\.zip|windows_exiftool\.txt)$/,
  /^\/node_modules\/exiftool-vendored\.(?:exe|pl)\/(?:patches|(?:.*\/)?lib\/(?:Test|TAP))(?:\/|$)/
])

/**
 * 验包器（verify-macos-universal / verify-artifacts）共用的禁止条目断言规则。
 * 兼容 app.asar 条目（`/node_modules/...`）与解包目录路径（`.../node_modules/...`）。
 */
export const SHARED_FORBIDDEN_PACKAGED_PATTERNS = Object.freeze([
  /(?:^|\/)node_modules\/.*\.d\.[cm]ts$/,
  /(?:^|\/)node_modules\/(?:.*\/)?(?:\.devcontainer|\.github)(?:\/|$)/,
  /(?:^|\/)node_modules\/.*\.pod$/i,
  /(?:^|\/)node_modules\/docx\/(?!(?:package\.json|dist(?:\/(?:index|html|math)\.cjs)?)$)/,
  /(?:^|\/)node_modules\/sql\.js\/(?!(?:package\.json|dist(?:\/sql-wasm\.(?:js|wasm))?)$)/,
  /(?:^|\/)node_modules\/pdfjs-dist\/(?!(?:package\.json|legacy(?:\/build(?:\/pdf(?:\.worker)?\.min\.mjs)?)?)$|(?:cmaps|standard_fonts)(?:\/|$))/,
  /(?:^|\/)node_modules\/plist\/(?:dist(?:\/|$)|examples(?:\/|$)|History\.md$|Makefile$)/,
  /(?:^|\/)node_modules\/pngjs\/browser\.js$/,
  /(?:^|\/)node_modules\/pinyin-pro\/(?:dist\/index\.mjs$|types(?:\/|$))/,
  /(?:^|\/)node_modules\/(?:pako|jszip)\/(?:dist(?:\/|$)|CHANGES\.md$)/,
  /(?:^|\/)node_modules\/exiftool-vendored\.(?:exe|pl)\/(?:.*\/)?Geolocation\.dat$/i,
  /(?:^|\/)node_modules\/exiftool-vendored\.(?:exe|pl)\/(?:.*\/)?Image\/ExifTool\/Lang\/[^/]+\.pm$/,
  /(?:^|\/)node_modules\/exiftool-vendored\.(?:exe|pl)\/(?:.*\/)?(?:Licenses_Strawberry_Perl\.zip|windows_exiftool\.txt)$/,
  /(?:^|\/)node_modules\/exiftool-vendored\.(?:exe|pl)\/(?:patches|(?:.*\/)?lib\/(?:Test|TAP))(?:\/|$)/
])

const EXIFTOOL_FORBIDDEN_FILE_PATTERNS = Object.freeze([
  /\.pod$/i,
  /(?:^|\/)Geolocation\.dat$/i,
  /(?:^|\/)Image\/ExifTool\/Lang\/[^/]+\.pm$/,
  /(?:^|\/)(?:Licenses_Strawberry_Perl\.zip|windows_exiftool\.txt)$/
])

const EXIFTOOL_FORBIDDEN_DIR_PATTERNS = Object.freeze([
  /^patches$/,
  /(?:^|\/)lib\/(?:Test|TAP)$/
])

const GENERIC_FORBIDDEN_DIR_NAMES = new Set(['.devcontainer', '.github'])
const GENERIC_FORBIDDEN_FILE_PATTERN = /(?:\.d\.[cm]ts|\.pod)$/i

/** 按白名单裁剪单个包目录：仅保留精确文件与允许目录前缀，其余文件与空目录一律删除 */
function prunePackageByWhitelist(packageRoot, { exactFiles, dirPrefixes = [] }, fsApi) {
  if (!fsApi.existsSync(packageRoot)) return
  const rootStats = fsApi.lstatSync(packageRoot)
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return

  const allowedFiles = new Set(exactFiles)
  const walk = (directory) => {
    for (const entry of fsApi.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name)
      const relative = path.relative(packageRoot, target).replaceAll(path.sep, '/')
      if (entry.isSymbolicLink()) {
        // 符号链接不跟随外部目标；不在允许前缀内则直接移除链接本身
        const inAllowedPrefix = dirPrefixes.some((prefix) => relative.startsWith(prefix))
        if (!allowedFiles.has(relative) && !inAllowedPrefix) {
          fsApi.rmSync(target, { force: true })
        }
        continue
      }
      if (entry.isDirectory()) {
        if (dirPrefixes.some((prefix) => `${relative}/` === prefix || relative.startsWith(prefix))) {
          continue
        }
        walk(target)
        if (fsApi.readdirSync(target).length === 0) {
          fsApi.rmSync(target, { recursive: true, force: true })
        }
        continue
      }
      const inAllowedPrefix = dirPrefixes.some((prefix) => relative.startsWith(prefix))
      if (!allowedFiles.has(relative) && !inAllowedPrefix) {
        fsApi.rmSync(target, { force: true })
      }
    }
  }
  walk(packageRoot)
}

/** 裁剪 exiftool-vendored.{exe,pl} 中的文档、语言包、地理库、补丁与 Perl 测试模块，保留核心可执行文件与 Image/ExifTool.pm */
function pruneExiftoolPackage(packageRoot, fsApi) {
  if (!fsApi.existsSync(packageRoot)) return
  const rootStats = fsApi.lstatSync(packageRoot)
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return

  const walk = (directory) => {
    for (const entry of fsApi.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name)
      const relative = path.relative(packageRoot, target).replaceAll(path.sep, '/')
      if (entry.isSymbolicLink()) {
        continue
      }
      if (entry.isDirectory()) {
        if (EXIFTOOL_FORBIDDEN_DIR_PATTERNS.some((pattern) => pattern.test(relative))) {
          fsApi.rmSync(target, { recursive: true, force: true })
          continue
        }
        walk(target)
        if (fsApi.readdirSync(target).length === 0) {
          fsApi.rmSync(target, { recursive: true, force: true })
        }
        continue
      }
      if (EXIFTOOL_FORBIDDEN_FILE_PATTERNS.some((pattern) => pattern.test(relative))) {
        fsApi.rmSync(target, { force: true })
      }
    }
  }
  walk(packageRoot)
}

/** 全量清理 node_modules 下的 .devcontainer、.github、*.d.cts、*.d.mts 与 *.pod 冗余条目 */
function pruneGenericJunk(nodeModulesDir, fsApi) {
  const walk = (directory) => {
    for (const entry of fsApi.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (GENERIC_FORBIDDEN_DIR_NAMES.has(entry.name)) {
          fsApi.rmSync(target, { recursive: true, force: true })
          continue
        }
        walk(target)
        continue
      }
      if (GENERIC_FORBIDDEN_FILE_PATTERN.test(entry.name)) {
        fsApi.rmSync(target, { force: true })
      }
    }
  }
  walk(nodeModulesDir)
}

/**
 * @electron/packager v20 afterPrune 钩子：
 * 对暂存目录中的共享运行时依赖执行确定性物理裁剪，与 SHARED_DEPENDENCY_IGNORED_PATHS 互为双保险。
 */
export function pruneSharedRuntimeDependencies({ buildPath, fsApi = fs }) {
  const nodeModules = path.join(buildPath, 'node_modules')
  if (!fsApi.existsSync(nodeModules)) return

  // 1. 白名单裁剪三大重型纯 JS/WASM 依赖
  prunePackageByWhitelist(path.join(nodeModules, 'docx'), {
    exactFiles: DOCX_PACKAGED_FILES
  }, fsApi)

  prunePackageByWhitelist(path.join(nodeModules, 'sql.js'), {
    exactFiles: SQL_JS_PACKAGED_FILES
  }, fsApi)

  prunePackageByWhitelist(path.join(nodeModules, 'pdfjs-dist'), {
    exactFiles: PDFJS_DIST_PACKAGED_FILES,
    dirPrefixes: PDFJS_DIST_PACKAGED_DIR_PREFIXES
  }, fsApi)

  // 2. 精确移除中小依赖的浏览器产物、示例与类型声明
  const exactRemovals = [
    ['plist', 'dist'],
    ['plist', 'examples'],
    ['plist', 'History.md'],
    ['plist', 'Makefile'],
    ['pngjs', 'browser.js'],
    ['pinyin-pro', 'dist', 'index.mjs'],
    ['pinyin-pro', 'types'],
    ['pako', 'dist'],
    ['pako', 'CHANGES.md'],
    ['jszip', 'dist'],
    ['jszip', 'CHANGES.md']
  ]
  for (const segments of exactRemovals) {
    fsApi.rmSync(path.join(nodeModules, ...segments), { recursive: true, force: true })
  }

  // 3. 裁剪 ExifTool 平台包冗余文件（保留 bin/exiftool、bin/exiftool.exe 与 bin/lib/Image/ExifTool.pm）
  for (const exifPkg of ['exiftool-vendored.exe', 'exiftool-vendored.pl']) {
    pruneExiftoolPackage(path.join(nodeModules, exifPkg), fsApi)
  }

  // 4. 全量清理通用类型声明、Perl 文档与仓库元数据目录
  pruneGenericJunk(nodeModules, fsApi)
}
