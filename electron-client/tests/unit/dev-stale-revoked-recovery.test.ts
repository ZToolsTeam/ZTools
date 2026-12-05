import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { PluginInstallService } from '../../src/main/services/plugin-install-service.js'
import { PluginStateService } from '../../src/main/services/plugin-state-service.js'

function createPluginDir(pluginsRoot: string, id: string, manifestPatch: Record<string, unknown> = {}): string {
  const dir = path.join(pluginsRoot, id)
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  const manifest = {
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    entry: 'dist/index.js',
    icon: 'icon.svg',
    targets: [
      { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' },
      { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
    ],
    nativeComponents: [],
    ...manifestPatch
  }
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8')
  fs.writeFileSync(path.join(dir, 'icon.svg'), '<svg/>', 'utf8')
  fs.writeFileSync(path.join(dir, 'dist', 'index.js'), 'module.exports = () => null\n', 'utf8')
  return dir
}

test('dev-sandbox-sync 清理 plugin_state.json 中已恢复活跃插件的历史下架残留，并保留真实下架插件与其他字段', async () => {
  const syncScriptUrl = pathToFileURL(path.resolve(__dirname, '../../../../scripts/dev-sandbox-sync.mjs')).href
  const { resolveDevSandboxPaths, syncDevPlugins } = await import(syncScriptUrl) as {
    resolveDevSandboxPaths: (rootDir: string) => { dataRoot: string; pluginsRoot: string }
    syncDevPlugins: (options: Record<string, unknown>) => {
      clearedStaleRevoked: string[]
      totalPlugins: number
    }
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-stale-revoked-sync-'))
  try {
    const srcPlugins = path.join(tmpRoot, 'plugins')
    createPluginDir(srcPlugins, 'recovered-tool')
    createPluginDir(srcPlugins, 'still-revoked', { revoked: true, revokedReason: '仍在下架中' })
    createPluginDir(srcPlugins, 'user-disabled')

    const paths = resolveDevSandboxPaths(tmpRoot)
    fs.mkdirSync(paths.dataRoot, { recursive: true })
    const stateFile = path.join(paths.dataRoot, 'plugin_state.json')
    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          'recovered-tool': {
            enabled: false,
            revoked: true,
            revoked_reason: '旧版下架原因',
            revoked_at: '2026-01-01T00:00:00.000Z',
            use_count: 7
          },
          'still-revoked': {
            enabled: false,
            revoked: true,
            revoked_reason: '仍在下架中',
            revoked_at: '2026-01-02T00:00:00.000Z'
          },
          'user-disabled': {
            enabled: false,
            use_count: 3
          },
          'unrelated-removed': {
            enabled: false,
            revoked: true,
            revoked_reason: '未同步的旧插件'
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const logs: string[] = []
    const summary = syncDevPlugins({
      rootDir: tmpRoot,
      syncNativePlugins: false,
      log: (msg: string) => logs.push(msg),
      warn: () => {}
    })

    assert.deepEqual(summary.clearedStaleRevoked, ['recovered-tool'])
    assert.ok(logs.some((line) => line.includes('recovered-tool') && line.includes('plugin_state.json')))

    const updatedState = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, Record<string, unknown>>
    // 已恢复活跃插件：下架标记全清、enabled 恢复为 true、历史使用次数保留
    assert.equal(updatedState['recovered-tool']?.revoked, undefined)
    assert.equal(updatedState['recovered-tool']?.revoked_reason, undefined)
    assert.equal(updatedState['recovered-tool']?.revoked_at, undefined)
    assert.equal(updatedState['recovered-tool']?.enabled, true)
    assert.equal(updatedState['recovered-tool']?.use_count, 7)

    // 源码仍标记 revoked: true 的插件不得误清
    assert.equal(updatedState['still-revoked']?.revoked, true)
    assert.equal(updatedState['still-revoked']?.enabled, false)

    // 普通用户主动禁用（无 revoked）保持禁用
    assert.equal(updatedState['user-disabled']?.enabled, false)

    // 不在本次同步集合中的插件不误清
    assert.equal(updatedState['unrelated-removed']?.revoked, true)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('PluginInstallService 开发沙盒模式下不被历史 plugin_state.json revoked 覆盖并自愈清理；生产态仍严格拦截', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-dev-revoked-service-'))
  try {
    const pluginsRoot = path.join(dataRoot, 'Plugins')
    createPluginDir(pluginsRoot, 'active-again')
    createPluginDir(pluginsRoot, 'manifest-revoked', { revoked: true, revokedReason: '源码明确下架' })
    createPluginDir(pluginsRoot, 'manual-disabled')

    const state = new PluginStateService(dataRoot)
    await state.setRevoked('active-again', true, '历史下架残留')
    await state.update('manual-disabled', (entry) => {
      entry.enabled = false
    })

    // 1. 生产态（allowDevDrafts=false）：历史 revoked 依然生效且拦截 withPluginManifest
    const noopEvents = { publish: () => {}, publishHostToMain: () => ({ success: true as const, delivered: 0 }) }
    const prodService = new PluginInstallService(dataRoot, noopEvents, {
      state,
      allowDevDrafts: false
    })
    try {
      const prodListed = await prodService.list()
      const prodItem = prodListed.data.find((item) => item.id === 'active-again')
      assert.equal(prodItem?.revoked, true)
      assert.equal(prodItem?.enabled, false)
      await assert.rejects(
        () => prodService.withPluginManifest('active-again', async () => 'ok'),
        /revoked/i
      )
    } finally {
      await prodService.stop()
    }

    // 2. 开发沙盒态（allowDevDrafts=true）：list() 不被历史 revoked 覆盖并清理过期下架态
    const devService = new PluginInstallService(dataRoot, noopEvents, {
      state,
      allowDevDrafts: true
    })
    try {
      const devListed = await devService.list()
      const activeItem = devListed.data.find((item) => item.id === 'active-again')
      assert.equal(activeItem?.revoked, false)
      assert.equal(activeItem?.enabled, true)
      assert.equal(activeItem?.devRevokedAllowed, false)

      const revokedItem = devListed.data.find((item) => item.id === 'manifest-revoked')
      assert.equal(revokedItem?.revoked, true)
      assert.equal(revokedItem?.devRevokedAllowed, true)

      const disabledItem = devListed.data.find((item) => item.id === 'manual-disabled')
      assert.equal(disabledItem?.revoked, false)
      assert.equal(disabledItem?.enabled, false)

      // 历史下架已同步自愈清理
      const revAfterList = await state.isRevoked('active-again')
      assert.equal(revAfterList.revoked, false)
      assert.equal(await state.isEnabled('active-again', true), true)

      // 重新注入一次历史下架，直接走 withPluginManifest() 也能放行并自愈清理
      await state.setRevoked('active-again', true, '再次残留')
      const openedId = await devService.withPluginManifest('active-again', async (manifest) => manifest.id)
      assert.equal(openedId, 'active-again')
      assert.equal((await state.isRevoked('active-again')).revoked, false)
      assert.equal(await state.isEnabled('active-again', true), true)

      // 用户主动禁用的插件在开发态仍不可直接通过 withPluginManifest 打开
      await assert.rejects(
        () => devService.withPluginManifest('manual-disabled', async () => 'ok'),
        /disabled/i
      )
    } finally {
      await devService.stop()
    }
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true })
  }
})
