import assert from 'node:assert/strict'
import test from 'node:test'
import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import {
  createPowerShellRegistryBackend,
  createWindowsLoginItemAdapter,
  DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME,
  extractWindowsCommandExecutable,
  formatWindowsAutostartCommand,
  isWindowsStartupApproved,
  sameWindowsPath,
  WINDOWS_RUN_SUBKEY,
  WINDOWS_STARTUP_APPROVED_RUN_SUBKEY,
  type RegistryHive,
  type RegistryValueEntry,
  type WindowsRegistryBackend,
  type WindowsRegistrySnapshot
} from '../../src/main/platform/windows/login-item.js'
import { AutostartService } from '../../src/main/services/autostart-service.js'

interface FakeRegistryOptions {
  silentBlockWriteKeys?: ReadonlySet<string>
  silentBlockDeleteKeys?: ReadonlySet<string>
  denyKeys?: ReadonlySet<string>
}

function keyId(hive: RegistryHive, subKey: string): string {
  return `${hive}\\${subKey}`.toLowerCase()
}

/** 构造模拟 .NET RegistryKey 读写与安全软件拦截的内存注册表后端。 */
function createFakeRegistryBackend(
  initial: Record<string, Record<string, { type: string; data: string }>> = {},
  options: FakeRegistryOptions = {}
): {
  store: Map<string, Map<string, RegistryValueEntry>>
  backend: WindowsRegistryBackend
} {
  const store = new Map<string, Map<string, RegistryValueEntry>>()
  for (const [fullKey, values] of Object.entries(initial)) {
    const map = new Map<string, RegistryValueEntry>()
    for (const [name, entry] of Object.entries(values)) {
      map.set(name, { name, type: entry.type, data: entry.data })
    }
    store.set(fullKey.toLowerCase(), map)
  }

  const hasMatch = (set: ReadonlySet<string> | undefined, id: string) =>
    Boolean(set && [...set].some((item) => item.toLowerCase() === id))

  const ensureAllowed = (id: string) => {
    if (hasMatch(options.denyKeys, id)) {
      throw new ZToolsError(errorCodes.permissionDenied, `Access denied for ${id}`)
    }
  }

  const cloneEntries = (id: string): Map<string, RegistryValueEntry> => {
    ensureAllowed(id)
    const src = store.get(id)
    const copy = new Map<string, RegistryValueEntry>()
    if (src) {
      for (const [k, v] of src) copy.set(k, { ...v })
    }
    return copy
  }

  const upsert = (id: string, name: string, entry: RegistryValueEntry) => {
    ensureAllowed(id)
    if (hasMatch(options.silentBlockWriteKeys, id)) return
    let map = store.get(id)
    if (!map) {
      map = new Map()
      store.set(id, map)
    }
    for (const existing of [...map.keys()]) {
      if (existing.toLowerCase() === name.toLowerCase()) map.delete(existing)
    }
    map.set(name, entry)
  }

  const backend: WindowsRegistryBackend = {
    async readSnapshot(): Promise<WindowsRegistrySnapshot> {
      return {
        hkcuRun: cloneEntries(keyId('HKCU', WINDOWS_RUN_SUBKEY)),
        hkcuApproved: cloneEntries(keyId('HKCU', WINDOWS_STARTUP_APPROVED_RUN_SUBKEY)),
        hklmRun: cloneEntries(keyId('HKLM', WINDOWS_RUN_SUBKEY)),
        hklmApproved: cloneEntries(keyId('HKLM', WINDOWS_STARTUP_APPROVED_RUN_SUBKEY))
      }
    },
    async writeString(hive, subKey, name, value) {
      upsert(keyId(hive, subKey), name, { name, type: 'REG_SZ', data: value })
    },
    async writeBinary(hive, subKey, name, bytes) {
      const hex = Buffer.from(bytes).toString('hex').toUpperCase()
      upsert(keyId(hive, subKey), name, { name, type: 'REG_BINARY', data: hex })
    },
    async deleteValue(hive, subKey, name) {
      const id = keyId(hive, subKey)
      ensureAllowed(id)
      if (hasMatch(options.silentBlockDeleteKeys, id)) return
      const map = store.get(id)
      if (!map) return
      for (const existing of [...map.keys()]) {
        if (existing.toLowerCase() === name.toLowerCase()) map.delete(existing)
      }
    }
  }

  return { store, backend }
}

const HKCU_RUN = `HKCU\\${WINDOWS_RUN_SUBKEY}`
const HKCU_APPROVED = `HKCU\\${WINDOWS_STARTUP_APPROVED_RUN_SUBKEY}`
const HKLM_RUN = `HKLM\\${WINDOWS_RUN_SUBKEY}`
const HKLM_APPROVED = `HKLM\\${WINDOWS_STARTUP_APPROVED_RUN_SUBKEY}`

const DISABLED_APPROVAL_HEX = '03000000B8A254A56284DD01'
const ENABLED_APPROVAL_HEX = '020000000000000000000000'
const INSTALL_EXE = 'C:\\Program Files\\ZTools\\ZTools.exe'
const UNICODE_INSTALL_EXE = 'C:\\Users\\测试用户\\AppData\\Local\\Programs\\办公工具 ZTools\\ZTools.exe'

test('命令行格式化与路径提取正确处理含空格路径、中文路径、引号及大小写差异', () => {
  const formatted = formatWindowsAutostartCommand(INSTALL_EXE, ['--autostart', '--source=autostart'])
  assert.equal(formatted, '"C:\\Program Files\\ZTools\\ZTools.exe" --autostart --source=autostart')
  assert.equal(extractWindowsCommandExecutable(formatted), INSTALL_EXE)
  assert.equal(
    extractWindowsCommandExecutable('C:\\Program Files\\ZTools\\ZTools.exe --autostart'),
    INSTALL_EXE
  )
  assert.equal(sameWindowsPath('c:/program files/ztools/ztools.exe', `"${INSTALL_EXE}"`), true)

  const unicodeCmd = formatWindowsAutostartCommand(UNICODE_INSTALL_EXE, ['--autostart', '--source=autostart'])
  assert.equal(extractWindowsCommandExecutable(unicodeCmd), UNICODE_INSTALL_EXE)
  assert.equal(sameWindowsPath(unicodeCmd.slice(0, unicodeCmd.indexOf(' --')), UNICODE_INSTALL_EXE), true)

  assert.throws(() => formatWindowsAutostartCommand('', ['--autostart']), { code: 'INVALID_REQUEST' })
  assert.throws(() => formatWindowsAutostartCommand('C:\\ZTools\\ZTools.exe\n--bad', []), { code: 'INVALID_REQUEST' })
})

test('isWindowsStartupApproved 准确解析偶数启用、奇数禁用、缺失默认启用与损坏二进制', () => {
  const map = new Map<string, RegistryValueEntry>([
    [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME, { name: DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME, type: 'REG_BINARY', data: DISABLED_APPROVAL_HEX }],
    ['EnabledApp', { name: 'EnabledApp', type: 'REG_BINARY', data: ENABLED_APPROVAL_HEX }],
    ['CorruptApp', { name: 'CorruptApp', type: 'REG_BINARY', data: '0200' }],
    ['WrongType', { name: 'WrongType', type: 'REG_SZ', data: ENABLED_APPROVAL_HEX }]
  ])
  assert.equal(isWindowsStartupApproved(map, DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME), false)
  assert.equal(isWindowsStartupApproved(map, 'EnabledApp'), true)
  assert.equal(isWindowsStartupApproved(map, 'MissingMeansEnabled'), true)
  assert.equal(isWindowsStartupApproved(map, 'CorruptApp'), false)
  assert.equal(isWindowsStartupApproved(map, 'WrongType'), false)
})

test('含空格及中文安装路径在 StartupApproved 禁用(03)时如实报告 disabled-by-system，重新开启后清除禁用位并生效', async () => {
  for (const exePath of [INSTALL_EXE, UNICODE_INSTALL_EXE]) {
    const fake = createFakeRegistryBackend({
      [HKCU_RUN]: {
        [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME]: {
          type: 'REG_SZ',
          data: `"${exePath}" --autostart --source=autostart`
        }
      },
      [HKCU_APPROVED]: {
        [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME]: {
          type: 'REG_BINARY',
          data: DISABLED_APPROVAL_HEX
        }
      }
    })

    const adapter = createWindowsLoginItemAdapter({
      executablePath: exePath,
      platform: 'win32',
      isPackaged: true,
      registry: fake.backend
    })

    const initial = await adapter.get()
    assert.deepEqual(initial, {
      openAtLogin: false,
      status: 'disabled-by-system',
      hasUserEntry: true,
      hasMachineEntry: false
    })

    const enabled = await adapter.setEnabled(true)
    assert.equal(enabled.openAtLogin, true)
    assert.equal(enabled.status, 'enabled')
    assert.equal(fake.store.get(HKCU_APPROVED.toLowerCase())?.has(DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME), false)

    const disabled = await adapter.setEnabled(false)
    assert.deepEqual(disabled, {
      openAtLogin: false,
      status: 'not-registered',
      hasUserEntry: false,
      hasMachineEntry: false
    })
    assert.equal(fake.store.get(HKCU_RUN.toLowerCase())?.has(DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME), false)
  }
})

test('旧打包路径残留与其他值名(ZTools / 自定义名)在关闭与开启时一并彻底清理且不误删无关软件', async () => {
  const fake = createFakeRegistryBackend({
    [HKCU_RUN]: {
      [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME]: {
        type: 'REG_SZ',
        data: '"E:\\ztools\\ztools\\electron-client\\artifacts\\1.3.1.0-slim\\windows-x64\\ZTools-win32-x64\\ZTools.exe" --autostart --source=autostart'
      },
      ZTools: {
        type: 'REG_SZ',
        data: `"${INSTALL_EXE}" --autostart`
      },
      CustomZToolsEntry: {
        type: 'REG_SZ',
        data: `"${INSTALL_EXE}"`
      },
      UnrelatedApp: {
        type: 'REG_SZ',
        data: '"C:\\Program Files\\Other\\Other.exe"'
      }
    },
    [HKCU_APPROVED]: {
      [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME]: {
        type: 'REG_BINARY',
        data: DISABLED_APPROVAL_HEX
      },
      ZTools: {
        type: 'REG_BINARY',
        data: DISABLED_APPROVAL_HEX
      }
    }
  })

  const adapter = createWindowsLoginItemAdapter({
    executablePath: INSTALL_EXE,
    platform: 'win32',
    isPackaged: true,
    registry: fake.backend
  })

  assert.equal((await adapter.get()).openAtLogin, true)

  const off = await adapter.setEnabled(false)
  assert.equal(off.openAtLogin, false)
  assert.equal(off.status, 'not-registered')
  const remainingRun = fake.store.get(HKCU_RUN.toLowerCase())!
  assert.deepEqual([...remainingRun.keys()], ['UnrelatedApp'])
  assert.equal(fake.store.get(HKCU_APPROVED.toLowerCase())?.size, 0)
})

test('[破坏性] 安全软件静默拦截写入或删除导致注册表未生效时，写后回读校验必须 Fail-Fast 抛错', async () => {
  const blockDelete = createFakeRegistryBackend(
    {
      [HKCU_RUN]: {
        [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME]: {
          type: 'REG_SZ',
          data: `"${INSTALL_EXE}" --autostart --source=autostart`
        }
      }
    },
    { silentBlockDeleteKeys: new Set([HKCU_RUN]) }
  )
  const disableService = new AutostartService({
    executablePath: INSTALL_EXE,
    platform: 'win32',
    isPackaged: true,
    windowsLoginItems: createWindowsLoginItemAdapter({
      executablePath: INSTALL_EXE,
      platform: 'win32',
      isPackaged: true,
      registry: blockDelete.backend
    })
  })
  await assert.rejects(disableService.set(false), { code: 'PERMISSION_DENIED' })

  const blockAdd = createFakeRegistryBackend({}, { silentBlockWriteKeys: new Set([HKCU_RUN]) })
  const enableService = new AutostartService({
    executablePath: INSTALL_EXE,
    platform: 'win32',
    isPackaged: true,
    windowsLoginItems: createWindowsLoginItemAdapter({
      executablePath: INSTALL_EXE,
      platform: 'win32',
      isPackaged: true,
      registry: blockAdd.backend
    })
  })
  await assert.rejects(enableService.set(true), { code: 'PERMISSION_DENIED' })
})

test('[破坏性] 当 StartupApproved 删除被拦截时自动回退写入 0x02 启用标记；若也被拦截则 Fail-Fast', async () => {
  const fallbackWrite = createFakeRegistryBackend(
    {
      [HKCU_RUN]: {
        [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME]: {
          type: 'REG_SZ',
          data: `"${INSTALL_EXE}" --autostart --source=autostart`
        }
      },
      [HKCU_APPROVED]: {
        [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME]: {
          type: 'REG_BINARY',
          data: DISABLED_APPROVAL_HEX
        }
      }
    },
    { silentBlockDeleteKeys: new Set([HKCU_APPROVED]) }
  )
  const adapter = createWindowsLoginItemAdapter({
    executablePath: INSTALL_EXE,
    platform: 'win32',
    isPackaged: true,
    registry: fallbackWrite.backend
  })
  const state = await adapter.setEnabled(true)
  assert.equal(state.openAtLogin, true)
  assert.equal(
    fallbackWrite.store.get(HKCU_APPROVED.toLowerCase())?.get(DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME)?.data,
    ENABLED_APPROVAL_HEX
  )

  const doubleBlock = createFakeRegistryBackend(
    {
      [HKCU_RUN]: {
        [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME]: {
          type: 'REG_SZ',
          data: `"${INSTALL_EXE}" --autostart --source=autostart`
        }
      },
      [HKCU_APPROVED]: {
        [DEFAULT_WINDOWS_AUTOSTART_VALUE_NAME]: {
          type: 'REG_BINARY',
          data: DISABLED_APPROVAL_HEX
        }
      }
    },
    {
      silentBlockDeleteKeys: new Set([HKCU_APPROVED]),
      silentBlockWriteKeys: new Set([HKCU_APPROVED])
    }
  )
  const blockedAdapter = createWindowsLoginItemAdapter({
    executablePath: INSTALL_EXE,
    platform: 'win32',
    isPackaged: true,
    registry: doubleBlock.backend
  })
  await assert.rejects(blockedAdapter.setEnabled(true), { code: 'PERMISSION_DENIED' })
})

test('[破坏性] HKLM 存在启用态机器级启动项时，普通用户关闭必须明确报错而非伪造已关闭', async () => {
  const fake = createFakeRegistryBackend({
    [HKLM_RUN]: {
      ZTools: {
        type: 'REG_SZ',
        data: `"${INSTALL_EXE}" --autostart`
      }
    },
    [HKLM_APPROVED]: {}
  })
  const adapter = createWindowsLoginItemAdapter({
    executablePath: INSTALL_EXE,
    platform: 'win32',
    isPackaged: true,
    registry: fake.backend
  })

  const state = await adapter.get()
  assert.equal(state.openAtLogin, true)
  assert.equal(state.hasMachineEntry, true)
  await assert.rejects(adapter.setEnabled(false), /HKLM.*administrator/i)
})

test('[破坏性] 注册表权限拒绝、开发态与非 Windows 平台均严格 Fail-Fast', async () => {
  const denied = createFakeRegistryBackend({}, { denyKeys: new Set([HKCU_RUN]) })
  const deniedAdapter = createWindowsLoginItemAdapter({
    executablePath: INSTALL_EXE,
    platform: 'win32',
    isPackaged: true,
    registry: denied.backend
  })
  await assert.rejects(deniedAdapter.get(), { code: 'PERMISSION_DENIED' })

  const devAdapter = createWindowsLoginItemAdapter({
    executablePath: INSTALL_EXE,
    platform: 'win32',
    isPackaged: false,
    registry: denied.backend
  })
  await assert.rejects(devAdapter.get(), { code: 'NOT_SUPPORTED' })
  await assert.rejects(devAdapter.setEnabled(true), { code: 'NOT_SUPPORTED' })

  const macAdapter = createWindowsLoginItemAdapter({
    executablePath: '/Applications/ZTools.app',
    platform: 'darwin',
    isPackaged: true,
    registry: denied.backend
  })
  await assert.rejects(macAdapter.get(), { code: 'NOT_SUPPORTED' })
})

test('[集成只读] 真实 Windows PowerShell .NET RegistryKey 后端可无乱码读取系统 Run 与 StartupApproved 快照', {
  skip: process.platform !== 'win32'
}, async () => {
  const backend = createPowerShellRegistryBackend()
  const snapshot = await backend.readSnapshot()
  assert.ok(snapshot.hkcuRun instanceof Map)
  assert.ok(snapshot.hkcuApproved instanceof Map)
  assert.ok(snapshot.hklmRun instanceof Map)
  assert.ok(snapshot.hklmApproved instanceof Map)
  for (const entry of snapshot.hkcuRun.values()) {
    // 确认 UTF-8 JSON 解码不存在 U+FFFD 乱码替换符
    assert.equal(entry.data.includes('\uFFFD'), false, `Unexpected replacement char in ${entry.name}: ${entry.data}`)
  }
})
