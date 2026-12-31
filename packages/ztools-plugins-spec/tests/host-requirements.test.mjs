import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  compareAppVersion,
  resolvePluginMinAppVersion,
  resolvePluginTargetMinAppVersions,
  formatTargetMinAppVersionsSummary,
  HOST_API_REQUIREMENTS,
  CAPABILITY_MIN_APP_VERSIONS
} from '../src/host-requirements.js'
import { validateCatalogPluginItem, validatePluginManifest, TOOL_CAPABILITY_IDS } from '../src/validator.js'

const tmpDirs = new Set()

function removeTempDir(dir) {
  if (!dir) return
  tmpDirs.delete(dir)
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    // 单个临时目录删除异常不中断其余清理
  }
}

function cleanupAllTempDirs() {
  for (const dir of [...tmpDirs]) {
    removeTempDir(dir)
  }
}

process.once('exit', cleanupAllTempDirs)

function makePlugin(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-host-req-'))
  tmpDirs.add(dir)
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), content)
  }
  return dir
}

describe('最低客户端版本（minAppVersion）', () => {
  after(() => {
    cleanupAllTempDirs()
  })
  it('compareAppVersion 按 4 段数字比较，缺的段按 0', () => {
    assert.equal(compareAppVersion('1.1.8.3', '1.1.8.2'), 1)
    assert.equal(compareAppVersion('1.1.8', '1.1.8.0'), 0)
    assert.equal(compareAppVersion('1.1.10.0', '1.1.9.9'), 1)
    assert.equal(compareAppVersion('2.0.0', 'x'), null)
  })

  it('运行代码用到登记的宿主接口时自动要求对应客户端版本', () => {
    const dir = makePlugin({ 'dist/volume-ipc.js': "callHostTransport('system_list_volumes', {})" })
    const result = resolvePluginMinAppVersion(dir, {})
    assert.equal(result.minAppVersion, '1.1.8.3')
    assert.deepEqual(result.apis, ['system_list_volumes'])
    assert.deepEqual(result.unsupported, [])
  })

  it('只看运行代码：src/ 与测试里出现接口名不算', () => {
    const dir = makePlugin({
      'dist/index.js': 'export default 1',
      'src/volume-ipc.ts': "'system_list_volumes'",
      'tests/a.test.mjs': "'clipboard_history_restore'",
      'dist/b.test.js': "'filesystem_move_file_no_replace'"
    })
    const result = resolvePluginMinAppVersion(dir, {})
    assert.equal(result.minAppVersion, undefined)
    assert.deepEqual(result.apis, [])
    assert.deepEqual(result.unsupported, [])
  })

  it('plugin.json 手写的版本更高时以手写为准，更低时以接口要求为准', () => {
    const dir = makePlugin({ 'dist/logic.js': "'filesystem_move_file_no_replace'" })
    assert.equal(resolvePluginMinAppVersion(dir, { minAppVersion: '1.2.0.0' }).minAppVersion, '1.2.0.0')
    assert.equal(resolvePluginMinAppVersion(dir, { minAppVersion: '1.1.0.0' }).minAppVersion, '1.1.8.3')
  })

  it('登记表的分平台版本号与 CAPABILITY_MIN_APP_VERSIONS 映射格式都合法', () => {
    assert.equal(HOST_API_REQUIREMENTS.length, 53)
    for (const item of HOST_API_REQUIREMENTS) {
      assert.equal(typeof item.minAppVersion, 'object', item.api)
      for (const platform of ['windows', 'macos']) {
        const ver = item.minAppVersion[platform]
        assert.ok(ver === null || compareAppVersion(ver, '1.0.0.0') !== null, `${item.api}.${platform}`)
      }
    }
    assert.deepEqual(Object.keys(CAPABILITY_MIN_APP_VERSIONS).sort(), [...TOOL_CAPABILITY_IDS].sort())
    for (const [cap, map] of Object.entries(CAPABILITY_MIN_APP_VERSIONS)) {
      for (const platform of ['windows', 'macos']) {
        assert.ok(map[platform] === null || compareAppVersion(map[platform], '1.0.0.0') !== null, `${cap}.${platform}`)
      }
    }
  })

  it('依赖 1.1.8.5 新宿主能力的安装包要求 1.1.8.5（v1.1.8.4 安装包不带这些接口），且不被旧清单要求降级', (t) => {
    const methods = [
      'browser_bookmarks_scan', 'browser_bookmarks_cancel', 'system_power_session',
      'keyboard_lock', 'dns_benchmark', 'docker_manager', 'downloads_manager',
      'environment_manager', 'file_unlock',
      'folder_sync', 'folder_sync_cancel', 'font_manager', 'font_manager_cancel', 'hosts_manager',
      'hotkey_probe', 'lan_network', 'markdown_document', 'media_metadata', 'media_metadata_cancel',
      'monitor_control', 'network_speedtest', 'office_document', 'office_cancel', 'recent_projects',
      'ssh_proxy', 'startup_manager', 'tls_inspect'
    ]
    for (const method of methods) {
      const dir = makePlugin({ 'dist/host-service.js': `callHostTransport('${method}', {})` })
      t.after(() => removeTempDir(dir))
      assert.equal(resolvePluginMinAppVersion(dir).minAppVersion, '1.1.8.5', method)
      assert.equal(resolvePluginMinAppVersion(dir, { minAppVersion: '1.1.8.4' }).minAppVersion, '1.1.8.5', method, '手写 1.1.8.4 的旧清单不能把要求降下来')
      assert.equal(resolvePluginMinAppVersion(dir, { minAppVersion: '1.2.0' }).minAppVersion, '1.2.0', method)
    }
    const dir = makePlugin({ 'dist/index.js': "'get_keyboard_lock_status'; 'not_downloads_manager'; 'office_documents_x'; 'my_tls_inspector'" })
    t.after(() => removeTempDir(dir))
    assert.equal(resolvePluginMinAppVersion(dir).minAppVersion, undefined)
  })

  it('依赖 1.3.0.0 薄原语接口或声明 requiredCapabilities 时自动要求 1.3.0.0', (t) => {
    const methods = [
      'tool_runtime_capabilities',
      'tool_runtime_ensure',
      'tool_task_cancel',
      'tool_media_probe',
      'tool_media_transcode_run',
      'tool_download_stream_probe',
      'tool_download_stream_run',
      'tool_download_transfer_add',
      'tool_download_transfer_pause',
      'tool_download_transfer_resume',
      'tool_download_transfer_cancel',
      'tool_download_transfer_status'
    ]
    for (const method of methods) {
      const dir = makePlugin({ 'dist/logic.js': `transport.call('${method}', {})` })
      t.after(() => removeTempDir(dir))
      assert.equal(resolvePluginMinAppVersion(dir, { minAppVersion: '1.2.0.0' }).minAppVersion, '1.3.0.0', method)
    }
    const capDir = makePlugin({ 'dist/index.js': 'export default {}' })
    t.after(() => removeTempDir(capDir))
    assert.equal(
      resolvePluginMinAppVersion(capDir, { requiredCapabilities: ['download.stream'] }).minAppVersion,
      '1.3.0.0'
    )
    assert.equal(
      resolvePluginMinAppVersion(capDir, { minAppVersion: '1.3.1.0', requiredCapabilities: ['download.stream'] }).minAppVersion,
      '1.3.1.0'
    )
  })

  it('依赖 1.3.0.2 / 1.3.0.4 新增宿主接口与薄原语时自动要求对应版本，且不被旧清单降级', (t) => {
    const methods1302 = [
      'network_adapter',
      'context_menu',
      'browser_history_query',
      'browser_history_cancel',
      'tool_media_capture_sources',
      'tool_media_capture_start',
      'tool_media_capture_stop',
      'tool_media_capture_status'
    ]
    for (const method of methods1302) {
      const dir = makePlugin({ 'dist/logic.js': `transport.call('${method}', {})` })
      t.after(() => removeTempDir(dir))
      assert.equal(resolvePluginMinAppVersion(dir).minAppVersion, '1.3.0.2', method)
      assert.equal(
        resolvePluginMinAppVersion(dir, { minAppVersion: '1.3.0.0' }).minAppVersion,
        '1.3.0.2',
        method
      )
      assert.equal(
        resolvePluginMinAppVersion(dir, { minAppVersion: '1.3.0.5' }).minAppVersion,
        '1.3.0.5',
        method
      )
    }
    for (const method of ['browser_bookmarks_mutate', 'browser_history_mutate']) {
      const dir = makePlugin({ 'dist/logic.js': `transport.call('${method}', {})` })
      t.after(() => removeTempDir(dir))
      assert.equal(resolvePluginMinAppVersion(dir).minAppVersion, '1.3.3.2', method)
      assert.equal(
        resolvePluginMinAppVersion(dir, { minAppVersion: '1.3.2.0' }).minAppVersion,
        '1.3.3.2',
        method
      )
      // macOS 尚未提供写回接口：双端 targets 时必须阻断 macOS 端发布
      const dual = resolvePluginTargetMinAppVersions(dir, {
        targets: [
          { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' },
          { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
        ]
      })
      assert.equal(dual.targets.windows.minAppVersion, '1.3.3.2', method)
      assert.deepEqual(dual.unsupported, [
        { platform: 'macos', targetId: 'macos-electron-any', api: method }
      ])
    }
    const methods1304 = [
      'tool_archive_list',
      'tool_archive_extract',
      'tool_archive_create',
      'tool_document_pdf_inspect',
      'tool_document_pdf_transform',
      'tool_document_pdf_render',
      'tool_image_inspect',
      'tool_image_process'
    ]
    for (const method of methods1304) {
      const dir = makePlugin({ 'dist/logic.js': `transport.call('${method}', {})` })
      t.after(() => removeTempDir(dir))
      assert.equal(resolvePluginMinAppVersion(dir).minAppVersion, '1.3.0.4', method)
      assert.equal(
        resolvePluginMinAppVersion(dir, { minAppVersion: '1.3.0.3' }).minAppVersion,
        '1.3.0.4',
        method
      )
      assert.equal(
        resolvePluginMinAppVersion(dir, { minAppVersion: '1.3.0.5' }).minAppVersion,
        '1.3.0.5',
        method
      )
    }
    const nonMatchingDir = makePlugin({
      'dist/index.js': "'my_network_adapter_v2'; 'context_menu_item'; 'browser_history_clear'; 'tool_archive_unknown'"
    })
    t.after(() => removeTempDir(nonMatchingDir))
    assert.equal(resolvePluginMinAppVersion(nonMatchingDir).minAppVersion, undefined)
  })

  it('依赖 1.3.1.0 新增跨平台宿主接口与 Windows 独占回收站原语时自动要求 1.3.1.0 并按平台阻断', (t) => {
    const dualMethods1310 = [
      'system_cancel_shutdown',
      'system_toggle_dark_mode',
      'shell_open_terminal',
      'screen_pick_color',
      'screen_select_region',
      'screen_capture_region',
      'screen_pin_image',
      'screen_close_pinned_images',
      'hud_show',
      'clipboard_stack_status',
      'clipboard_stack_pop_and_paste',
      'translator_translate_selected',
      'translator_show_quick_popup',
      'screenshots_thumbnail'
    ]
    for (const method of dualMethods1310) {
      const dir = makePlugin({ 'dist/logic.js': `transport.call('${method}', {})` })
      t.after(() => removeTempDir(dir))
      assert.equal(resolvePluginMinAppVersion(dir).minAppVersion, '1.3.1.0', method)
      assert.equal(
        resolvePluginMinAppVersion(dir, { minAppVersion: '1.3.0.4' }).minAppVersion,
        '1.3.1.0',
        method
      )
    }

    const recycleDir = makePlugin({ 'dist/logic.js': "transport.call('system_list_recycle_bin', {})" })
    t.after(() => removeTempDir(recycleDir))
    const winOnly = resolvePluginTargetMinAppVersions(recycleDir, {
      targets: [{ id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'x64' }]
    })
    assert.equal(winOnly.targets.windows.minAppVersion, '1.3.1.0')
    assert.deepEqual(winOnly.unsupported, [])

    const dualBlocked = resolvePluginTargetMinAppVersions(recycleDir, {
      targets: [
        { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' },
        { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
      ]
    })
    assert.equal(dualBlocked.targets.windows.minAppVersion, '1.3.1.0')
    assert.deepEqual(dualBlocked.unsupported, [
      { platform: 'macos', targetId: 'macos-electron-any', api: 'system_recycle_bin' }
    ])
  })

  it('清单与目录条目里的 minAppVersion 格式不对时报错', () => {
    const manifest = { id: 'demo-tool', name: 'Demo', version: '1.0.0', description: 'd', author: 'a', entry: 'dist/index.js', icon: 'icon.svg', permissions: [], minAppVersion: 'latest' }
    assert.ok(validatePluginManifest(manifest).errors.some((e) => e.includes('minAppVersion')))
    const item = { id: 'demo-tool', name: 'Demo', version: '1.0.0' }
    assert.equal(validateCatalogPluginItem({ ...item, minAppVersion: '1.1.8.3' }).valid, true)
    assert.equal(validateCatalogPluginItem({ ...item, minAppVersion: 1 }).valid, false)
  })

  it('分平台推断：双端异构版本各自回填、顶层取双端最小值；仅单端有门槛时顶层不误拦无门槛端', () => {
    const dir = makePlugin({ 'dist/logic.js': "call('custom_cross_api', {})" })
    const customReqs = [
      { api: 'custom_cross_api', minAppVersion: { windows: '1.3.1.0', macos: '1.3.0.4' }, pattern: /\bcustom_cross_api\b/ }
    ]
    const dualTargets = [
      { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' },
      { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
    ]

    const res = resolvePluginTargetMinAppVersions(dir, { targets: dualTargets }, { requirements: customReqs })
    assert.equal(res.targets.windows.minAppVersion, '1.3.1.0')
    assert.equal(res.targets.macos.minAppVersion, '1.3.0.4')
    assert.equal(res.minAppVersion, '1.3.0.4', '双端均有门槛时顶层兼容兜底应取最小值')
    assert.deepEqual(res.unsupported, [])
    assert.equal(formatTargetMinAppVersionsSummary(res), 'Win ≥ 1.3.1.0 / Mac ≥ 1.3.0.4')

    // 仅 Windows 有 target.minAppVersion、macOS 无门槛且未命中 API：顶层 minAppVersion 应为 undefined，避免旧客户端误拒 macOS
    const plainDir = makePlugin({ 'dist/index.js': 'export default 1' })
    const oneSide = resolvePluginTargetMinAppVersions(plainDir, {
      targets: [
        { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any', minAppVersion: '1.3.1.0' },
        { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
      ]
    })
    assert.equal(oneSide.targets.windows.minAppVersion, '1.3.1.0')
    assert.equal(oneSide.targets.macos.minAppVersion, undefined)
    assert.equal(oneSide.minAppVersion, undefined)
    assert.equal(formatTargetMinAppVersionsSummary(oneSide), 'Win ≥ 1.3.1.0 / Mac -')
  })

  it('分平台推断：某平台暂未实现（null）时记入 unsupported；通过顶层或 target 级 optionalHostApis 可显式降级放行', () => {
    const dir = makePlugin({ 'dist/logic.js': "call('win_only_host_api', {})" })
    const customReqs = [
      { api: 'win_only_host_api', minAppVersion: { windows: '1.3.2.0', macos: null }, pattern: /\bwin_only_host_api\b/ }
    ]
    const dualTargets = [
      { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' },
      { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
    ]

    // 1. 未声明降级：macOS target 命中 null -> 阻断
    const blocked = resolvePluginTargetMinAppVersions(dir, { targets: dualTargets }, { requirements: customReqs })
    assert.equal(blocked.targets.windows.minAppVersion, '1.3.2.0')
    assert.equal(blocked.targets.macos.minAppVersion, undefined)
    assert.deepEqual(blocked.unsupported, [
      { platform: 'macos', targetId: 'macos-electron-any', api: 'win_only_host_api' }
    ])

    // 2. 在 macOS target 声明 optionalHostApis 降级：不再阻断，且不抬高 macOS 门槛
    const macDegraded = resolvePluginTargetMinAppVersions(
      dir,
      {
        targets: [
          dualTargets[0],
          { ...dualTargets[1], optionalHostApis: ['win_only_host_api'] }
        ]
      },
      { requirements: customReqs }
    )
    assert.deepEqual(macDegraded.unsupported, [])
    assert.equal(macDegraded.targets.windows.minAppVersion, '1.3.2.0')
    assert.equal(macDegraded.targets.macos.minAppVersion, undefined)

    // 3. 在顶层声明 optionalHostApis 降级：双端均不抬高门槛也不阻断
    const topDegraded = resolvePluginTargetMinAppVersions(
      dir,
      { optionalHostApis: ['win_only_host_api'], targets: dualTargets },
      { requirements: customReqs }
    )
    assert.deepEqual(topDegraded.unsupported, [])
    assert.equal(topDegraded.targets.windows.minAppVersion, undefined)
    assert.equal(topDegraded.targets.macos.minAppVersion, undefined)
    assert.equal(formatTargetMinAppVersionsSummary(topDegraded), '-')
  })

  it('分平台推断：requiredCapabilities 按 13 项映射表精准提升各端版本并阻断 null 平台能力', () => {
    const dir = makePlugin({ 'dist/index.js': 'export default {}' })
    const dualTargets = [
      { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' },
      { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
    ]

    const cap1302 = resolvePluginTargetMinAppVersions(dir, { targets: dualTargets, requiredCapabilities: ['media.capture'] })
    assert.equal(cap1302.targets.windows.minAppVersion, '1.3.0.2')
    assert.equal(cap1302.targets.macos.minAppVersion, '1.3.0.2')
    assert.equal(cap1302.minAppVersion, '1.3.0.2')
    assert.equal(formatTargetMinAppVersionsSummary(cap1302), '≥ 1.3.0.2')

    const cap1304 = resolvePluginTargetMinAppVersions(dir, { targets: dualTargets, requiredCapabilities: ['archive.extract'] })
    assert.equal(cap1304.targets.windows.minAppVersion, '1.3.0.4')
    assert.equal(cap1304.targets.macos.minAppVersion, '1.3.0.4')
    assert.equal(cap1304.minAppVersion, '1.3.0.4')

    const blockedCap = resolvePluginTargetMinAppVersions(
      dir,
      { targets: dualTargets, requiredCapabilities: ['media.capture'] },
      { capabilityVersions: { 'media.capture': { windows: '1.3.0.2', macos: null } } }
    )
    assert.equal(blockedCap.unsupported.length, 1)
    assert.equal(blockedCap.unsupported[0].platform, 'macos')
    assert.equal(blockedCap.unsupported[0].api, 'media.capture')
  })

  it('tool_media_capture_pause/resume 仅要求 Windows 1.3.2.0 并阻断 macOS', (t) => {
    const dualTargets = [
      { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' },
      { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
    ]
    for (const method of ['tool_media_capture_pause', 'tool_media_capture_resume']) {
      const dir = makePlugin({ 'dist/logic.js': `transport.call('${method}', { taskId: 't1' })` })
      t.after(() => removeTempDir(dir))
      const winOnly = resolvePluginTargetMinAppVersions(dir, { targets: [dualTargets[0]] })
      assert.equal(winOnly.targets.windows.minAppVersion, '1.3.2.0', method)
      assert.deepEqual(winOnly.unsupported, [], method)

      const dualRes = resolvePluginTargetMinAppVersions(dir, { targets: dualTargets })
      assert.equal(dualRes.targets.windows.minAppVersion, '1.3.2.0', method)
      assert.equal(dualRes.unsupported.length, 1, method)
      assert.equal(dualRes.unsupported[0].platform, 'macos', method)
      assert.equal(dualRes.unsupported[0].api, 'tool_media_capture_pause_resume', method)
    }
  })

  it('system_power_schedule 在双端均要求 1.3.4.0 且不被旧清单降级', () => {
    const dualTargets = [
      { id: 'windows-electron-any', platform: 'windows', runtime: 'electron', arch: 'any' },
      { id: 'macos-electron-any', platform: 'macos', runtime: 'electron', arch: 'any' }
    ]
    const dir = makePlugin({ 'dist/power-schedule.js': "callHostTransport('system_power_schedule', { op: 'status' })" })
    const res = resolvePluginTargetMinAppVersions(dir, { minAppVersion: '1.3.1.0', targets: dualTargets })
    assert.equal(res.targets.windows.minAppVersion, '1.3.4.0')
    assert.equal(res.targets.macos.minAppVersion, '1.3.4.0')
    assert.equal(res.minAppVersion, '1.3.4.0')
    assert.deepEqual(res.unsupported, [])
  })
})
