import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { Session } from 'electron'
import { resolveSafeFile } from '../../src/main/protocol/safe-path.js'
import {
  pluginResourcePath
} from '../../src/main/protocol/ztools-protocol.js'
import type { FileSystemService } from '../../src/main/services/file-system-service.js'
import {
  PluginSessionManager,
  pluginSessionPartition
} from '../../src/main/windows/plugin-session-manager.js'

test('resolveSafeFile accepts an existing file under root', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-protocol-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const target = path.join(root, 'index.html')
  await fs.writeFile(target, 'ok')
  assert.equal(await resolveSafeFile(root, '/index.html'), await fs.realpath(target))
})

test('resolveSafeFile rejects traversal and double encoding', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-protocol-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  await assert.rejects(resolveSafeFile(root, '/../outside.txt'))
  await assert.rejects(resolveSafeFile(root, '/%252e%252e/outside.txt'))
  await assert.rejects(resolveSafeFile(root, '/C%3A/Windows/win.ini'))
})

test('plugin protocol strips only its bound plugin id', () => {
  assert.equal(
    pluginResourcePath('ztools://plugins/plugin.test/assets/app.js', 'plugin.test'),
    '/assets/app.js'
  )
  assert.throws(() =>
    pluginResourcePath('ztools://plugins/plugin.other/index.html', 'plugin.test')
  )
  assert.throws(() =>
    pluginResourcePath('ztools://plugins/%2570lugin.test/secret', 'plugin.test')
  )
  assert.throws(() =>
    pluginResourcePath('ztools://web/plugin.test/index.html', 'plugin.test')
  )
})

test('plugin session partitions are persistent, stable and isolated by plugin id', () => {
  const first = pluginSessionPartition('Plugin.Test')
  assert.match(first, /^persist:ztools-plugin-[a-f0-9]{64}$/)
  assert.equal(first, pluginSessionPartition('plugin.test'))
  assert.notEqual(first, pluginSessionPartition('plugin.other'))
})

test('plugin session manager prepares one session per normalized plugin id', async () => {
  const created: Array<{ partition: string; target: Session; handles: string[] }> = []
  let preparedRoots = 0
  const files = {
    async preparePluginProtocolRoots(pluginId: string) {
      preparedRoots += 1
      return {
        cache: path.join('C:\\plugin-cache', pluginId),
        temp: path.join('C:\\plugin-cache', pluginId, 'Temp')
      }
    },
    async resolveFileCapability() {
      throw new Error('not used')
    }
  } as unknown as FileSystemService
  const manager = new PluginSessionManager({
    webRoot: 'C:\\web',
    pluginRoot: 'C:\\plugins',
    files,
    createSession(partition) {
      const handles: string[] = []
      const target = {
        protocol: {
          handle(scheme: string) {
            handles.push(scheme)
          }
        },
        setPermissionCheckHandler() {},
        setPermissionRequestHandler() {},
        on() {},
        webRequest: { onBeforeRequest() {} }
      } as unknown as Session
      created.push({ partition, target, handles })
      return target
    }
  })

  const [first, same] = await Promise.all([
    manager.get('Plugin.Test'),
    manager.get('plugin.test')
  ])
  const other = await manager.get('plugin.other')

  assert.equal(first, same)
  assert.notEqual(first, other)
  assert.equal(preparedRoots, 2)
  assert.deepEqual(created.map(({ partition }) => partition), [
    pluginSessionPartition('plugin.test'),
    pluginSessionPartition('plugin.other')
  ])
  assert.deepEqual(created.map(({ handles }) => handles), [['ztools'], ['ztools']])
})

test('ztools 协议登记为可缓存脚本编译结果的标准安全协议，且没有绕过 CSP 的特权', () => {
  // 单元测试环境里 electron 包只导出可执行文件路径，这里替换成只记录登记参数的替身后重新加载协议模块
  const Module = require('node:module') as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown
  }
  const originalLoad = Module._load
  const registered: Electron.CustomScheme[] = []
  const modulePath = require.resolve('../../src/main/protocol/ztools-protocol.js')
  const cachedModule = require.cache[modulePath]
  Module._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        net: {},
        protocol: {
          registerSchemesAsPrivileged: (schemes: Electron.CustomScheme[]) => registered.push(...schemes)
        }
      }
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  delete require.cache[modulePath]
  try {
    const fresh = require(modulePath) as typeof import('../../src/main/protocol/ztools-protocol.js')
    fresh.registerZToolsScheme()
  } finally {
    Module._load = originalLoad
    if (cachedModule) require.cache[modulePath] = cachedModule
    else delete require.cache[modulePath]
  }

  assert.equal(registered.length, 1)
  assert.equal(registered[0]?.scheme, 'ztools')
  const privileges = registered[0]?.privileges
  // Electron 要求 codeCache 与 standard 同时为 true 才生效
  assert.equal(privileges?.standard, true)
  assert.equal(privileges?.codeCache, true)
  assert.equal(privileges?.secure, true)
  assert.ok(!privileges?.bypassCSP)
})
