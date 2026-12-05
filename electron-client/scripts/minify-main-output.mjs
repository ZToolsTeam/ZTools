import fs from 'node:fs'
import path from 'node:path'

/**
 * 通用主进程/契约/预加载产物原地压缩模块（开源版与官方版共用）：
 * 使用 esbuild.transformSync 对 out/main、out/contracts、out/preload 中的 .js 文件做单文件原地压缩，
 * 保留 CommonJS 语义、原始文件名与目录结构（不打包合并，保证 __dirname 与 worker 入口相对路径不变）。
 * 不删除 .map / .d.ts 文件，由打包器 ignore 规则或 minify-commercial-output.mjs 各自履行契约。
 */

const TARGET_SUBDIRECTORIES = Object.freeze([
  ['out', 'main'],
  ['out', 'contracts'],
  ['out', 'preload']
])

function assertRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new Error('MAIN_OUTPUT_ROOT_MUST_BE_ABSOLUTE')
  }
}

function listJsFiles(directory, fsApi) {
  const files = []
  for (const entry of fsApi.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      files.push(...listJsFiles(target, fsApi))
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(target)
    }
  }
  return files
}

export function minifyMainOutput(root, esbuild, fsApi = fs) {
  assertRoot(root)
  if (!esbuild || typeof esbuild.transformSync !== 'function') {
    throw new Error('MAIN_OUTPUT_ESBUILD_REQUIRED')
  }

  const mainOutputDirectory = path.join(root, 'out', 'main')
  if (!fsApi.existsSync(mainOutputDirectory)) {
    throw new Error(`缺少主进程编译产物目录: ${path.join('out', 'main')}`)
  }

  const scripts = []
  for (const segments of TARGET_SUBDIRECTORIES) {
    const targetDir = path.join(root, ...segments)
    if (fsApi.existsSync(targetDir)) {
      scripts.push(...listJsFiles(targetDir, fsApi))
    }
  }
  if (scripts.length === 0) {
    throw new Error('主进程编译产物目录中没有可压缩的 .js 文件')
  }

  let totalBytesBefore = 0
  let totalBytesAfter = 0

  for (const file of scripts) {
    const source = fsApi.readFileSync(file, 'utf8')
    const { code } = esbuild.transformSync(source, {
      loader: 'js',
      format: 'cjs',
      minify: true,
      legalComments: 'none',
      sourcemap: false,
      target: 'es2022',
      platform: 'node',
      charset: 'utf8'
    })
    const output = code.replace(/^\/\/[#@] sourceMappingURL=.*$/gm, '').trimEnd() + '\n'
    if (output.trim() === '' && source.trim() !== '') {
      throw new Error(`压缩结果为空: ${path.relative(root, file)}`)
    }
    totalBytesBefore += Buffer.byteLength(source, 'utf8')
    totalBytesAfter += Buffer.byteLength(output, 'utf8')
    fsApi.writeFileSync(file, output, 'utf8')
  }

  return {
    files: scripts.map((file) => path.relative(root, file)),
    totalBytesBefore,
    totalBytesAfter
  }
}
