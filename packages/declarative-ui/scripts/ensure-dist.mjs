#!/usr/bin/env node
/**
 * 确保 @ztools/declarative-ui 的 dist 产物存在且不旧于源码。
 *
 * frontend（vite / vitest）通过别名直接引用 dist/index.js，新克隆的仓库或改了 src 后
 * 如果没人手动编译，就会出现「Could not load .../dist/index.js」或加载旧代码。
 * frontend 的 predev / prebuild / pretest 都会调用本脚本；只有需要时才编译。
 *
 * 编译器沿用仓库约定：优先使用 electron-client 自带的 TypeScript（ai-mcp、sync-crypto 同样如此），
 * 其次是根目录 / 本包的 node_modules；都没有时给出明确的错误提示。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(packageRoot, '..', '..')

/** 目录下（递归）最新的修改时间；不存在返回 0 */
export function newestMtime(target) {
  let stats
  try {
    stats = fs.statSync(target)
  } catch {
    return 0
  }
  if (!stats.isDirectory()) return stats.mtimeMs
  let newest = stats.mtimeMs
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    newest = Math.max(newest, newestMtime(path.join(target, entry.name)))
  }
  return newest
}

const DIST_ARTIFACT_RE = /\.(?:d\.[cm]?ts|[cm]?js)(?:\.map)?$/
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.mjs', '.cjs']

/** 递归查找 dist 中已无对应源码的残留产物（相对 dist 的 posix 路径） */
export function findStaleDistFiles(root = packageRoot) {
  const distDir = path.join(root, 'dist')
  const srcDir = path.join(root, 'src')
  if (!fs.existsSync(distDir)) return []
  const stale = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const rel = path.relative(distDir, full).split(path.sep).join('/')
      if (!DIST_ARTIFACT_RE.test(rel)) continue
      const stem = rel.replace(DIST_ARTIFACT_RE, '')
      const hasSource = SOURCE_EXTENSIONS.some((ext) => fs.existsSync(path.join(srcDir, `${stem}${ext}`)))
      if (!hasSource) stale.push(rel)
    }
  }
  walk(distDir)
  return stale.sort()
}

/** dist 缺失、src / tsconfig 比 dist 入口新，或 dist 存在无源码对应的残留产物，则需要编译 */
export function needsBuild(root = packageRoot) {
  const entry = path.join(root, 'dist', 'index.js')
  if (!fs.existsSync(entry)) return { build: true, reason: 'dist is missing' }
  const distTime = fs.statSync(entry).mtimeMs
  const sourceTime = Math.max(newestMtime(path.join(root, 'src')), newestMtime(path.join(root, 'tsconfig.json')))
  if (sourceTime > distTime) return { build: true, reason: 'source is newer than dist' }
  const staleFiles = findStaleDistFiles(root)
  if (staleFiles.length > 0) {
    return { build: true, reason: 'dist contains stale files without matching source', staleFiles }
  }
  return { build: false, reason: 'dist is up to date' }
}

/** 按仓库约定查找 TypeScript 编译器 */
export function findTsc(root = packageRoot, repo = repoRoot) {
  const candidates = [
    path.join(repo, 'electron-client', 'node_modules', 'typescript', 'bin', 'tsc'),
    path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'),
    path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')
  ]
  return candidates.find((candidate) => fs.existsSync(candidate)) || ''
}

export function ensureDist({ root = packageRoot, repo = repoRoot, run = spawnSync, log = console.log, force = false } = {}) {
  const decision = force ? { build: true, reason: 'forced clean rebuild' } : needsBuild(root)
  if (!decision.build) return { built: false, reason: decision.reason }
  const tsc = findTsc(root, repo)
  if (!tsc) {
    throw new Error(
      '@ztools/declarative-ui requires compilation, but TypeScript was not found.\n' +
      'Run `npm install` in the electron-client directory first (this repository uses its bundled TypeScript).'
    )
  }
  log(`[declarative-ui] ${decision.reason}, building dist...`)
  // 先清空旧 dist，避免删除源码文件后残留过期产物污染导出与运行时
  fs.rmSync(path.join(root, 'dist'), { recursive: true, force: true })
  const result = run(process.execPath, [tsc, '-p', path.join(root, 'tsconfig.json')], { cwd: root, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`@ztools/declarative-ui build failed (exit code ${result.status ?? 'unknown'}). See the TypeScript errors above.`)
  }
  if (!fs.existsSync(path.join(root, 'dist', 'index.js'))) {
    throw new Error('@ztools/declarative-ui build finished, but dist/index.js is missing')
  }
  // tsc 不会改写内容未变的文件；显式刷新入口时间，避免下次误判为过期。
  // Date 只精确到毫秒，而文件时间有亚毫秒精度：同一毫秒内写过的源码会显得比入口新，所以至少比最新源码晚 1ms
  const sourceTime = Math.max(newestMtime(path.join(root, 'src')), newestMtime(path.join(root, 'tsconfig.json')))
  const stamp = new Date(Math.max(Date.now(), Math.ceil(sourceTime) + 1))
  fs.utimesSync(path.join(root, 'dist', 'index.js'), stamp, stamp)
  return { built: true, reason: decision.reason }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    ensureDist({ force: process.argv.includes('--force') })
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
