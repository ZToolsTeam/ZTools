// @vitest-environment node
/**
 * scripts/sync-bundled-plugins.mjs 的集成与故障测试：在临时目录里搭出 frontend/ 与 ../plugins/ 的真实目录结构，
 * 用子进程运行真实脚本。重点覆盖 --check 与 --ensure 对「多余文件」的判定必须一致：
 * --ensure 会删除的条目（整个 public/bundled-plugins/ 目录树里不在同步清单里的文件与空目录：更深层目录、
 * 已移除插件的目录、顶层杂项文件、符号链接都算），--check 必须报为不一致，且 --check 只读、不删除任何文件。
 */
import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'sync-bundled-plugins.mjs')
const ENGINE_IMPORT = 'import { LocalStorage } from "@ztools/declarative-ui";'
const tmpDirs = []

afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function write(root, rel, content) {
  const file = path.join(root, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

/** 最小工作区：一个内置插件 demo（入口 + 一个分块）、计算器引擎；返回 frontend 目录 */
function makeWorkspace() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-sync-bundled-')))
  tmpDirs.push(base)
  const frontend = path.join(base, 'frontend')
  const plugins = path.join(base, 'plugins')
  write(frontend, 'scripts/sync-bundled-plugins.mjs', fs.readFileSync(SCRIPT))
  write(frontend, 'src/config/bundledPlugins.json', JSON.stringify({ ids: ['demo'] }, null, 2) + '\n')
  write(plugins, 'demo/plugin.json', JSON.stringify({ id: 'demo', name: 'Demo', version: '1.0.0', author: 'ZTools Team' }) + '\n')
  write(plugins, 'demo/icon.svg', '<svg/>\n')
  write(plugins, 'demo/dist/index.js', 'export default 1\n')
  write(plugins, 'demo/dist/chunk-a.js', 'export const a = 1\n')
  write(plugins, 'calculator/dist/calculator-engine.js', `${ENGINE_IMPORT}\nexport const evaluate = () => 0\n`)
  return { frontend, plugins, out: path.join(frontend, 'public/bundled-plugins/demo') }
}

function sync(frontend, ...args) {
  const res = spawnSync(process.execPath, [path.join(frontend, 'scripts/sync-bundled-plugins.mjs'), ...args], { cwd: frontend, encoding: 'utf8' })
  return { status: res.status, stdout: res.stdout, stderr: res.stderr }
}

function generatedConfig(frontend) {
  const text = fs.readFileSync(path.join(frontend, 'src/config/bundledPlugins.generated.js'), 'utf8')
  return JSON.parse(text.slice(text.indexOf('export default ') + 'export default '.length))
}

describe('sync-bundled-plugins.mjs', () => {
  it('商店官方插件生成展示元数据，按ID排序；不复制草稿、下架、社区、内置或安装凭据字段', () => {
    const ws = makeWorkspace()
    const manifests = [
      ['z-office', { id: 'z-office', name: '办公工具', category: ['办公效率', '文本工具'], description: '本地说明', version: '9.0.0', downloadUrl: 'https://example.com/private.zip', privateNote: '不可进入展示清单' }],
      ['official/a-media', { id: 'a-media', name: '媒体工具', category: 'media' }],
      ['draft', { id: 'draft', draft: true }],
      ['revoked', { id: 'revoked', revoked: true }],
      ['community', { id: 'community', author: 'Community' }]
    ]
    for (const [dir, manifest] of manifests) {
      write(ws.plugins, `${dir}/plugin.json`, JSON.stringify({ author: 'ZTools Team', ...manifest }))
    }
    expect(sync(ws.frontend, '--ensure').status).toBe(0)
    const generated = generatedConfig(ws.frontend)
    expect(generated.storeOfficialIds).toEqual(['a-media', 'z-office'])
    expect(generated.storePlugins).toEqual([
      { id: 'a-media', name: '媒体工具', description: '', category: 'media' },
      { id: 'z-office', name: '办公工具', description: '本地说明', category: ['办公效率', '文本工具'] }
    ])
    expect(sync(ws.frontend, '--ensure').status).toBe(0)
    expect(generatedConfig(ws.frontend)).toEqual(generated)
    expect(sync(ws.frontend, '--check').status).toBe(0)
  })

  it('生成文件缺失或源仓库商店元数据更新时：--check 不依赖未跟踪的生成文件且保持只读，--ensure 自动重建', () => {
    const ws = makeWorkspace()
    write(ws.plugins, 'calendar/plugin.json', JSON.stringify({ id: 'calendar', author: { name: 'ZTools Team' } }))
    expect(sync(ws.frontend).status).toBe(0)
    const generated = generatedConfig(ws.frontend)
    expect(generated.storePlugins).toEqual([{ id: 'calendar', name: 'calendar', description: '', category: [] }])
    const generatedFile = path.join(ws.frontend, 'src/config/bundledPlugins.generated.js')
    const indexFile = path.join(ws.frontend, 'public/bundled-plugins/index.json')
    fs.rmSync(generatedFile)
    fs.rmSync(indexFile)
    // 干净检出时尚未生成这两个被 .gitignore 忽略的文件：--check 照常通过且只读（不落地生成文件）
    const checkClean = sync(ws.frontend, '--check')
    expect(checkClean.status, checkClean.stderr).toBe(0)
    expect(fs.existsSync(generatedFile)).toBe(false)
    expect(fs.existsSync(indexFile)).toBe(false)
    // 修改商店插件展示文案（未增删插件）：--check 不因 storePlugins 文案变化报错，--ensure 自动生成最新元数据
    write(ws.plugins, 'calendar/plugin.json', JSON.stringify({ id: 'calendar', author: 'ZTools Team', name: '日历', category: ['办公效率'] }))
    expect(sync(ws.frontend, '--check').status).toBe(0)
    expect(sync(ws.frontend, '--ensure').status).toBe(0)
    expect(generatedConfig(ws.frontend).storePlugins).toEqual([{ id: 'calendar', name: '日历', description: '', category: ['办公效率'] }])
    expect(fs.existsSync(indexFile)).toBe(true)
  })

  it('同步后 --check 通过；--check 只读', () => {
    const ws = makeWorkspace()
    expect(sync(ws.frontend).status).toBe(0)
    const before = fs.readdirSync(path.join(ws.out, 'dist')).sort()
    const res = sync(ws.frontend, '--check')
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('内置插件副本一致（1 个）')
    expect(fs.readdirSync(path.join(ws.out, 'dist')).sort()).toEqual(before)
  })

  it('[故障] dist/ 与插件根目录下有 --ensure 会删除的多余文件：--check 报不一致并计数，且不删除', () => {
    const ws = makeWorkspace()
    expect(sync(ws.frontend).status).toBe(0)
    // 旧版本留下的分块（plugins 里已经没有它了）与插件根目录下的多余文件
    write(ws.out, 'dist/chunk-old.js', 'export const old = 1\n')
    write(ws.out, 'dist/chunk-old.js.map', '{}\n')
    write(ws.out, 'README.txt', 'stale\n')
    const res = sync(ws.frontend, '--check')
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('多余：demo/dist/chunk-old.js（同步时会被删除）')
    expect(res.stderr).toContain('多余：demo/dist/chunk-old.js.map（同步时会被删除）')
    expect(res.stderr).toContain('多余：demo/README.txt（同步时会被删除）')
    expect(res.stderr).toContain('（3 处）')
    // 只读：多余文件原样保留
    for (const rel of ['dist/chunk-old.js', 'dist/chunk-old.js.map', 'README.txt']) expect(fs.existsSync(path.join(ws.out, rel)), rel).toBe(true)

    // --ensure 删除的正是 --check 报出的那些文件，删完后 --check 通过
    expect(sync(ws.frontend, '--ensure').status).toBe(0)
    for (const rel of ['dist/chunk-old.js', 'dist/chunk-old.js.map', 'README.txt']) expect(fs.existsSync(path.join(ws.out, rel)), rel).toBe(false)
    for (const rel of ['plugin.json', 'icon.svg', 'dist/index.js', 'dist/chunk-a.js']) expect(fs.existsSync(path.join(ws.out, rel)), rel).toBe(true)
    expect(sync(ws.frontend, '--check').status).toBe(0)
  })

  it('[故障] plugins 里删掉一个分块后：已提交副本里的旧分块被报为多余；内容不一致与多余文件一起计数', () => {
    const ws = makeWorkspace()
    expect(sync(ws.frontend).status).toBe(0)
    fs.rmSync(path.join(ws.plugins, 'demo/dist/chunk-a.js'))
    write(ws.plugins, 'demo/dist/index.js', 'export default 2\n')
    const res = sync(ws.frontend, '--check')
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('多余：demo/dist/chunk-a.js（同步时会被删除）')
    expect(res.stderr).toContain('不一致：demo/dist/index.js')
    expect(fs.existsSync(path.join(ws.out, 'dist/chunk-a.js'))).toBe(true)
  })

  it('[故障] 更深层目录里的多余文件：--check 报出，--ensure 删除并清掉变空的目录', () => {
    const ws = makeWorkspace()
    expect(sync(ws.frontend).status).toBe(0)
    write(ws.out, 'dist/nested/stale.js', 'export {}\n')
    write(ws.out, 'assets/deep/stale.png', 'png')
    const res = sync(ws.frontend, '--check')
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('多余：demo/dist/nested/stale.js（同步时会被删除）')
    expect(res.stderr).toContain('多余：demo/assets/deep/stale.png（同步时会被删除）')
    expect(res.stderr).toContain('（2 处）')
    expect(fs.existsSync(path.join(ws.out, 'dist/nested/stale.js'))).toBe(true)

    expect(sync(ws.frontend, '--ensure').status).toBe(0)
    expect(fs.existsSync(path.join(ws.out, 'dist/nested'))).toBe(false)
    expect(fs.existsSync(path.join(ws.out, 'assets'))).toBe(false)
    expect(fs.existsSync(path.join(ws.out, 'dist/index.js'))).toBe(true)
    expect(sync(ws.frontend, '--check').status).toBe(0)
  })

  it('[故障] 已从名单移除的插件目录与顶层杂项文件：--check 报出，--ensure 删除，index.json 保留', () => {
    const ws = makeWorkspace()
    expect(sync(ws.frontend).status).toBe(0)
    const root = path.dirname(ws.out)
    write(root, 'removed-plugin/plugin.json', '{}\n')
    write(root, 'removed-plugin/dist/index.js', 'export default 0\n')
    write(root, 'stray.txt', 'stale\n')
    const res = sync(ws.frontend, '--check')
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('多余：removed-plugin/plugin.json（同步时会被删除）')
    expect(res.stderr).toContain('多余：removed-plugin/dist/index.js（同步时会被删除）')
    expect(res.stderr).toContain('多余：stray.txt（同步时会被删除）')
    expect(res.stderr).toContain('（3 处）')
    expect(res.stderr).not.toContain('多余：index.json')

    expect(sync(ws.frontend, '--ensure').status).toBe(0)
    expect(fs.existsSync(path.join(root, 'removed-plugin'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'stray.txt'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'index.json'))).toBe(true)
    expect(sync(ws.frontend, '--check').status).toBe(0)
  })

  it.for([
    { kind: '目录', relative: 'linked-dir', directory: true },
    { kind: '文件', relative: 'dist/linked.js', directory: false }
  ])('[故障] $kind 符号链接：--check 只读报出，--ensure 只删链接本身', ({ relative, directory }, context) => {
    const ws = makeWorkspace()
    expect(sync(ws.frontend).status).toBe(0)
    const outside = path.join(path.dirname(ws.frontend), 'outside-dir')
    write(outside, 'keep.js', 'export {}\n')
    const link = path.join(ws.out, relative)
    try {
      fs.symlinkSync(directory ? outside : path.join(outside, 'keep.js'), link,
        directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file')
    } catch (error) {
      if (!directory && process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
        context.skip('当前 Windows 用户没有创建文件符号链接的权限；目录 junction 单独验证')
      }
      throw error
    }
    const res = sync(ws.frontend, '--check')
    expect(res.status).toBe(1)
    expect(res.stderr).toContain(`多余：demo/${relative}（同步时会被删除）`)
    expect(res.stderr).not.toContain('linked-dir/keep.js')
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)

    expect(sync(ws.frontend, '--ensure').status).toBe(0)
    expect(fs.existsSync(link)).toBe(false)
    // 链接指向的真实文件不受影响
    expect(fs.readFileSync(path.join(outside, 'keep.js'), 'utf8')).toBe('export {}\n')
    expect(sync(ws.frontend, '--check').status).toBe(0)
  })

  it('[故障] 空目录：--check 报出，--ensure 删除', () => {
    const ws = makeWorkspace()
    expect(sync(ws.frontend).status).toBe(0)
    fs.mkdirSync(path.join(ws.out, 'dist/empty/inner'), { recursive: true })
    const res = sync(ws.frontend, '--check')
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('多余：demo/dist/empty/（空目录，同步时会被删除）')
    expect(res.stderr).not.toContain('demo/dist/empty/inner/')
    expect(res.stderr).toContain('（1 处）')
    expect(fs.existsSync(path.join(ws.out, 'dist/empty/inner'))).toBe(true)
    expect(sync(ws.frontend, '--ensure').status).toBe(0)
    expect(fs.existsSync(path.join(ws.out, 'dist/empty'))).toBe(false)
    expect(sync(ws.frontend, '--check').status).toBe(0)
  })

  it('[故障] 副本目录整个缺失：--check 报不一致，不创建任何文件', () => {
    const ws = makeWorkspace()
    expect(sync(ws.frontend).status).toBe(0)
    fs.rmSync(ws.out, { recursive: true, force: true })
    const res = sync(ws.frontend, '--check')
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('不一致：demo/dist/index.js')
    expect(fs.existsSync(ws.out)).toBe(false)
  })

  it('内置插件声明的截图：复制到副本并写进清单（不计入插件大小）；未声明的截图不复制；不合格时同步失败', () => {
    const ws = makeWorkspace()
    const specRoot = path.resolve(path.dirname(SCRIPT), '../../packages/ztools-plugins-spec')
    for (const f of ['official-ids.json', 'reserved-ids.json', 'src/host-requirements.js', 'src/validator.js']) {
      write(path.dirname(ws.frontend), `packages/ztools-plugins-spec/${f}`, fs.readFileSync(path.join(specRoot, f)))
    }
    const png = (w, h) => {
      const buf = Buffer.alloc(33)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf)
      buf.writeUInt32BE(13, 8)
      buf.write('IHDR', 12, 'latin1')
      buf.writeUInt32BE(w, 16)
      buf.writeUInt32BE(h, 20)
      return buf
    }
    const manifest = { id: 'demo', name: 'Demo', version: '1.0.0', author: 'ZTools Team', screenshots: [{ path: 'screenshots/01.png', title: '主界面' }] }
    write(ws.plugins, 'demo/plugin.json', JSON.stringify(manifest) + '\n')
    write(ws.plugins, 'demo/screenshots/01.png', png(1280, 800))
    write(ws.plugins, 'demo/screenshots/old.png', png(1280, 800))
    expect(sync(ws.frontend).status).toBe(0)
    expect(fs.readFileSync(path.join(ws.out, 'screenshots/01.png'))).toEqual(png(1280, 800))
    expect(fs.existsSync(path.join(ws.out, 'screenshots/old.png'))).toBe(false)
    const entry = generatedConfig(ws.frontend).plugins.find((p) => p.id === 'demo')
    expect(entry.screenshots).toEqual([{ path: 'screenshots/01.png', title: '主界面', width: 1280, height: 800 }])
    const sizeWithout = ['plugin.json', 'icon.svg', 'dist/index.js', 'dist/chunk-a.js'].reduce((n, rel) => n + fs.statSync(path.join(ws.plugins, 'demo', rel)).size, 0)
    expect(entry.size).toBe(sizeWithout)
    expect(sync(ws.frontend, '--check').status).toBe(0)

    // 截图被换成伪装 PNG：--check 报不一致，同步直接失败
    write(ws.plugins, 'demo/screenshots/01.png', 'GIF89a')
    const bad = sync(ws.frontend)
    expect(bad.status).not.toBe(0)
    expect(bad.stderr).toMatch(/not a valid PNG|不是有效的 PNG/i)
  })

  it('不含 ../plugins 的开源客户端仓库：--check 只读校验本地副本，--ensure 从本地副本生成两个索引文件；缺失入口时报错', () => {
    const ws = makeWorkspace()
    write(ws.plugins, 'calendar/plugin.json', JSON.stringify({ id: 'calendar', author: 'ZTools Team', name: '日历' }))
    write(ws.plugins, 'draft-one/plugin.json', JSON.stringify({ id: 'draft-one', author: 'ZTools Team', draft: true }))
    expect(sync(ws.frontend).status).toBe(0)

    // 模拟公开仓库检出：删除 ../plugins 及两个被 .gitignore 忽略的生成文件
    fs.rmSync(ws.plugins, { recursive: true, force: true })
    const generatedFile = path.join(ws.frontend, 'src/config/bundledPlugins.generated.js')
    const indexFile = path.join(ws.frontend, 'public/bundled-plugins/index.json')
    fs.rmSync(generatedFile)
    fs.rmSync(indexFile)

    const checkRes = sync(ws.frontend, '--check')
    expect(checkRes.status, checkRes.stderr).toBe(0)
    expect(fs.existsSync(generatedFile)).toBe(false)
    expect(fs.existsSync(indexFile)).toBe(false)

    const ensureRes = sync(ws.frontend, '--ensure')
    expect(ensureRes.status, ensureRes.stderr).toBe(0)
    expect(fs.existsSync(indexFile)).toBe(true)
    const generated = generatedConfig(ws.frontend)
    expect(generated.ids).toEqual(['demo'])
    expect(generated.storeOfficialIds).toEqual(['calendar'])
    expect(generated.unreleasedOfficialIds).toEqual(['draft-one'])
    expect(generated.storePlugins).toEqual([])
    expect(generated.plugins.map((p) => p.id)).toEqual(['demo'])

    // 破坏性校验：本地副本缺失入口脚本时 --ensure 与 --check 均拒绝通过
    fs.rmSync(path.join(ws.out, 'dist/index.js'))
    expect(sync(ws.frontend, '--check').status).toBe(1)
    expect(sync(ws.frontend, '--ensure').status).toBe(1)
  })

  it('CRLF 与 LF 换行符跨平台一致性：Windows CRLF 检出不会改变统计出的插件字节数 size', () => {
    const ws = makeWorkspace()
    expect(sync(ws.frontend).status).toBe(0)
    const lfSize = generatedConfig(ws.frontend).plugins[0].size

    for (const rel of ['plugin.json', 'icon.svg', 'dist/index.js', 'dist/chunk-a.js']) {
      const p = path.join(ws.plugins, 'demo', rel)
      const lfText = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
      fs.writeFileSync(p, lfText.replace(/\n/g, '\r\n'), 'utf8')
    }
    expect(sync(ws.frontend, '--ensure').status).toBe(0)
    const crlfSize = generatedConfig(ws.frontend).plugins[0].size
    expect(crlfSize).toBe(lfSize)
  })

  it('plugins 缺失 dist/ 时：--ensure 与 --check 均自动按需编译；源码改动未同步时 --check 精准拦截', (context) => {
    const repoRoot = path.resolve(path.dirname(SCRIPT), '../..')
    const realBuildScript = path.join(repoRoot, 'plugins/scripts/build-declarative.mjs')
    if (!fs.existsSync(realBuildScript)) {
      context.skip('当前仓库不含 plugins/scripts/build-declarative.mjs，跳过源码自动编译验证')
    }
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-sync-autobuild-')))
    tmpDirs.push(base)
    const frontend = path.join(base, 'frontend')
    const plugins = path.join(base, 'plugins')
    // 借用当前仓库的 node_modules 工具链：将 build-declarative.mjs 链接进临时 plugins/scripts，并把 searchRoots 指向当前仓库
    write(frontend, 'scripts/sync-bundled-plugins.mjs', fs.readFileSync(SCRIPT))
    write(frontend, 'src/config/bundledPlugins.json', JSON.stringify({ ids: ['demo'] }, null, 2) + '\n')
    const buildWrapper =
      `import { buildDeclarativePlugins as realBuild } from ${JSON.stringify(new URL(`file:///${realBuildScript.replace(/\\/g, '/')}`).href)}\n` +
      `export function buildDeclarativePlugins(opts) {\n` +
      `  return realBuild({ ...opts, searchRoots: [${JSON.stringify(repoRoot)}] })\n` +
      `}\n`
    write(plugins, 'scripts/build-declarative.mjs', buildWrapper)
    write(plugins, 'demo/plugin.json', JSON.stringify({ id: 'demo', name: 'Demo', version: '1.0.0', author: 'ZTools Team', entry: 'dist/index.js' }) + '\n')
    write(plugins, 'demo/icon.svg', '<svg/>\n')
    write(plugins, 'demo/tsconfig.json', JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ES2022', moduleResolution: 'bundler', strict: true, skipLibCheck: true, outDir: './dist', rootDir: './src' },
      include: ['src/**/*']
    }, null, 2))
    write(plugins, 'demo/src/index.ts', 'export const tag = "v1"\nexport default () => tag\n')
    write(plugins, 'calculator/dist/calculator-engine.js', `${ENGINE_IMPORT}\nexport const evaluate = () => 0\n`)

    // 初始没有 dist/，--ensure 自动编译并同步
    expect(fs.existsSync(path.join(plugins, 'demo/dist/index.js'))).toBe(false)
    const ensureRes = sync(frontend, '--ensure')
    expect(ensureRes.status, ensureRes.stderr).toBe(0)
    expect(fs.existsSync(path.join(plugins, 'demo/dist/index.js'))).toBe(true)
    expect(fs.readFileSync(path.join(frontend, 'public/bundled-plugins/demo/dist/index.js'), 'utf8')).toContain('v1')

    // 模拟全新克隆删除 plugins/demo/dist 后直接 --check：自动重编并通过校验，不改写 frontend 产物
    fs.rmSync(path.join(plugins, 'demo/dist'), { recursive: true, force: true })
    const checkAfterClean = sync(frontend, '--check')
    expect(checkAfterClean.status, checkAfterClean.stderr).toBe(0)
    expect(fs.existsSync(path.join(plugins, 'demo/dist/index.js'))).toBe(true)

    // 故障拦截：改了 plugins/demo/src/index.ts 但未同步到 frontend，--check 必须自动重编并报不一致
    const srcFile = path.join(plugins, 'demo/src/index.ts')
    write(plugins, 'demo/src/index.ts', 'export const tag = "v2"\nexport default () => tag\n')
    const future = new Date(Date.now() + 2000)
    fs.utimesSync(srcFile, future, future)
    const checkDrift = sync(frontend, '--check')
    expect(checkDrift.status).toBe(1)
    expect(checkDrift.stderr).toContain('不一致：demo/dist/index.js')
    expect(fs.readFileSync(path.join(frontend, 'public/bundled-plugins/demo/dist/index.js'), 'utf8')).toContain('v1')
  })
})
