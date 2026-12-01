import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { validateContextMenuRequest } from '../../src/contracts/context-menu.js'
import { ContextMenuService, parseContextMenuScanOutput } from '../../src/main/services/context-menu-service.js'
import { PrivilegedWriteService } from '../../src/main/services/privileged-write-service.js'

const CALLER: CallerIdentity = {
  webContentsId: 303,
  pluginId: 'context-menu',
  pluginInstanceId: 'inst-3',
  type: 'plugin'
}

const SAMPLE_SCAN_JSON = JSON.stringify({
  isAdmin: false,
  win11ClassicEnabled: false,
  warnings: [],
  entries: [
    {
      sourceKind: 'shell',
      title: 'Open with Code',
      scope: 'file',
      registryKey: 'HKEY_CURRENT_USER\\Software\\Classes\\*\\shell\\VSCode',
      command: '"C:\\Code.exe" "%1"',
      clsid: null,
      dllPath: null,
      publisher: null,
      description: null,
      packageFamilyName: null,
      registryView: '64',
      hive: 'HKCU',
      requiresAdmin: false,
      enabled: true
    },
    {
      sourceKind: 'shellex',
      title: '7-Zip Shell Extension',
      scope: 'file',
      registryKey: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Classes\\*\\shellex\\ContextMenuHandlers\\7-Zip',
      command: 'C:\\Program Files\\7-Zip\\7-zip.dll',
      clsid: '{23170F69-40C1-278A-1000-000100020000}',
      dllPath: 'C:\\Program Files\\7-Zip\\7-zip.dll',
      publisher: 'Igor Pavlov',
      description: '7-Zip Shell Extension',
      packageFamilyName: null,
      registryView: '64',
      hive: 'HKLM',
      requiresAdmin: true,
      enabled: true
    },
    {
      sourceKind: 'packaged',
      title: 'Windows Terminal',
      scope: 'directory',
      registryKey: 'AppxPackage\\Microsoft.WindowsTerminal\\{9F156763-7844-4DC4-B2B1-901F640F5155}',
      command: 'C:\\Program Files\\WindowsApps\\WT',
      clsid: '{9F156763-7844-4DC4-B2B1-901F640F5155}',
      dllPath: 'C:\\Program Files\\WindowsApps\\WT',
      publisher: 'Microsoft Corporation',
      description: 'Microsoft.WindowsTerminal',
      packageFamilyName: 'Microsoft.WindowsTerminal',
      registryView: 'package',
      hive: 'HKLM',
      requiresAdmin: true,
      enabled: false
    }
  ]
})

test('validateContextMenuRequest 拒绝敏感注册表路径与未知参数', () => {
  assert.throws(() => validateContextMenuRequest({ action: 'toggle', id: 'HKLM\\SAM', enabled: false }))
  assert.throws(() => validateContextMenuRequest({ action: 'scan', unexpected: true }))
  assert.throws(() => validateContextMenuRequest({ action: 'switch-win11-classic', classic: 'yes' }))
})

test('ContextMenuService: 枚举三类菜单源，HKCU 直写 LegacyDisable，shellex/packaged 走统一提权写原语；无服务无管理员时 Fail-Fast', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-ctx-svc-'))
  try {
    const regCalls: string[][] = []
    const privCalls: Buffer[] = []
    const priv = new PrivilegedWriteService({
      auditLogPath: path.join(tmpDir, 'audit.jsonl'),
      serviceClient: {
        diagnostics: { state: 'ready' },
        async request(payload) {
          privCalls.push(Buffer.from(payload))
          return Buffer.from('{"success":true,"verified":true}')
        }
      }
    })

    const service = new ContextMenuService({
      platform: 'win32',
      privilegedWrite: priv,
      runPowerShell: async () => SAMPLE_SCAN_JSON,
      runReg: async (args) => {
        regCalls.push(args)
        // add 后 query 返回 0，delete 后 query 返回 1
        if (args[0] === 'query') {
          const lastWrite = regCalls.slice(0, -1).reverse().find((c) => c[0] === 'add' || c[0] === 'delete')
          return { code: lastWrite?.[0] === 'add' ? 0 : 1, stdout: '', stderr: '' }
        }
        return { code: 0, stdout: 'OK', stderr: '' }
      }
    })

    const scan = await service.handle({ action: 'scan' }, CALLER, AbortSignal.timeout(5000)) as {
      success: boolean; entries: ReturnType<typeof parseContextMenuScanOutput>['entries']; win11ClassicEnabled: boolean
    }
    assert.equal(scan.success, true)
    assert.equal(scan.entries.length, 3)
    assert.equal(scan.win11ClassicEnabled, false)

    const hkcuShell = scan.entries.find((e) => e.sourceKind === 'shell')!
    const shellex = scan.entries.find((e) => e.sourceKind === 'shellex')!
    const packaged = scan.entries.find((e) => e.sourceKind === 'packaged')!

    // 1. HKCU 静态动词直写 LegacyDisable + 读回核验
    const toggleHkcu = await service.handle(
      { action: 'toggle', id: hkcuShell.id, enabled: false },
      CALLER,
      AbortSignal.timeout(5000)
    ) as { success: boolean; enabled: boolean }
    assert.equal(toggleHkcu.success, true)
    assert.equal(toggleHkcu.enabled, false)
    assert.equal(regCalls[0]![0], 'add')
    assert.ok(regCalls[0]!.includes('LegacyDisable'))

    // 2. shellex 禁用 -> 走统一提权写原语写入 Blocked CLSID
    await service.handle({ action: 'toggle', id: shellex.id, enabled: false }, CALLER, AbortSignal.timeout(5000))
    // 3. Win11 打包菜单启用 -> 走统一提权写原语删除 Blocked CLSID
    await service.handle({ action: 'toggle', id: packaged.id, enabled: true }, CALLER, AbortSignal.timeout(5000))
    assert.equal(privCalls.length, 2)

    // 4. 无管理员且无提权服务时，切换 shellex 必须 Fail-Fast 抛 ADMIN_PRIVILEGE_REQUIRED
    const unprivilegedService = new ContextMenuService({
      platform: 'win32',
      privilegedWrite: null,
      runPowerShell: async () => SAMPLE_SCAN_JSON
    })
    const scan2 = await unprivilegedService.handle({ action: 'scan' }, CALLER, AbortSignal.timeout(5000)) as {
      entries: ReturnType<typeof parseContextMenuScanOutput>['entries']
    }
    const shellex2 = scan2.entries.find((e) => e.sourceKind === 'shellex')!
    await assert.rejects(
      unprivilegedService.handle({ action: 'toggle', id: shellex2.id, enabled: false }, CALLER, AbortSignal.timeout(5000)),
      /ADMIN_PRIVILEGE_REQUIRED/
    )
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
