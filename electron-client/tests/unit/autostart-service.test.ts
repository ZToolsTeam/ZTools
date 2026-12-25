import assert from 'node:assert/strict'
import test from 'node:test'
import { AutostartService, type LoginItemSettings } from '../../src/main/services/autostart-service.js'

test('autostart service reads and writes the current-user login item contract with readback verification', async () => {
  const calls: Array<{
    type: 'get' | 'set'
    path: string
    args: readonly string[]
    openAtLogin?: boolean | undefined
    enabled?: boolean | undefined
    openAsHidden?: boolean | undefined
  }> = []
  let current: LoginItemSettings = { openAtLogin: false }
  const service = new AutostartService({
    executablePath: 'C:\\Program Files\\ZTools\\ZTools.exe',
    platform: 'win32',
    adapter: {
      getLoginItemSettings(options) {
        calls.push({ type: 'get', path: options.path, args: options.args })
        return current
      },
      setLoginItemSettings(options) {
        calls.push({
          type: 'set',
          path: options.path,
          args: options.args,
          openAtLogin: options.openAtLogin,
          enabled: options.enabled,
          openAsHidden: options.openAsHidden
        })
        current = { openAtLogin: options.openAtLogin }
      }
    }
  })

  assert.deepEqual(await service.get(), { success: true, enabled: false, status: 'not-registered' })
  assert.deepEqual(await service.set(true), { success: true, enabled: true, status: 'enabled' })
  assert.deepEqual(await service.get(), { success: true, enabled: true, status: 'enabled' })
  assert.deepEqual(calls, [
    {
      type: 'get',
      path: 'C:\\Program Files\\ZTools\\ZTools.exe',
      args: ['--autostart', '--source=autostart']
    },
    {
      type: 'set',
      path: 'C:\\Program Files\\ZTools\\ZTools.exe',
      args: ['--autostart', '--source=autostart'],
      openAtLogin: true,
      enabled: true,
      openAsHidden: true
    },
    {
      type: 'get',
      path: 'C:\\Program Files\\ZTools\\ZTools.exe',
      args: ['--autostart', '--source=autostart']
    },
    {
      type: 'get',
      path: 'C:\\Program Files\\ZTools\\ZTools.exe',
      args: ['--autostart', '--source=autostart']
    }
  ])
})

test('launchItems 标记为系统禁用时即使 openAtLogin 为 true 也返回 disabled-by-system，写后回读不匹配立即抛错', async () => {
  let state: LoginItemSettings = {
    openAtLogin: true,
    executableWillLaunchAtLogin: false,
    launchItems: [{ enabled: false }]
  }
  const service = new AutostartService({
    executablePath: 'C:\\Program Files\\ZTools\\ZTools.exe',
    platform: 'win32',
    adapter: {
      getLoginItemSettings: () => state,
      // 模拟底层吞掉删除，未更新状态
      setLoginItemSettings: () => undefined
    }
  })

  assert.deepEqual(await service.get(), {
    success: true,
    enabled: false,
    status: 'disabled-by-system'
  })

  state = { openAtLogin: true, executableWillLaunchAtLogin: true, launchItems: [{ enabled: true }] }
  await assert.rejects(service.set(false), { code: 'PERMISSION_DENIED' })
})

test('autostart service refuses non-Windows platforms and development builds', async () => {
  const linuxService = new AutostartService({
    executablePath: '/opt/ztools/ZTools',
    platform: 'linux',
    adapter: {
      getLoginItemSettings() { throw new Error('must not call adapter') },
      setLoginItemSettings() { throw new Error('must not call adapter') }
    }
  })
  await assert.rejects(linuxService.get(), { code: 'NOT_SUPPORTED' })

  const devService = new AutostartService({
    executablePath: 'C:\\dev\\electron.exe',
    platform: 'win32',
    isPackaged: false,
    adapter: {
      getLoginItemSettings() { throw new Error('must not call adapter') },
      setLoginItemSettings() { throw new Error('must not call adapter') }
    }
  })
  await assert.rejects(devService.get(), { code: 'NOT_SUPPORTED' })
  await assert.rejects(devService.set(true), { code: 'NOT_SUPPORTED' })
})
