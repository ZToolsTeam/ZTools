import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { PrivilegedWriteService } from '../../src/main/services/privileged-write-service.js'
import { StartupBackupStore } from '../../src/main/services/startup-backups.js'
import { StartupManagerService } from '../../src/main/services/startup-manager-service.js'
import {
  buildStartupApprovedBinary,
  parseStartupApprovedBinary,
  parseWinStartupScanOutput,
  runWinPowerShell,
  SCAN_WIN_STARTUP_PS,
  WinStartupReader
} from '../../src/main/services/win-startup-reader.js'
import { WinStartupBackupStore, WinStartupWriter } from '../../src/main/services/win-startup-writer.js'

const CALLER: CallerIdentity = {
  webContentsId: 404,
  pluginId: 'startup-manager',
  pluginInstanceId: 'inst-4',
  type: 'plugin'
}

test('StartupApproved 12 字节二进制编解码：首字节偶数启用（0x02/0x06）、奇数禁用（0x03）并携带 8 字节小端 FILETIME', () => {
  const enabledBin = buildStartupApprovedBinary(true, 1700000000000)
  assert.equal(enabledBin.length, 12)
  assert.equal(enabledBin[0], 0x02)
  assert.equal(parseStartupApprovedBinary(enabledBin).enabled, true)

  const disabledBin = buildStartupApprovedBinary(false, 1700000000000)
  assert.equal(disabledBin.length, 12)
  assert.equal(disabledBin[0], 0x03)
  const parsedDisabled = parseStartupApprovedBinary(disabledBin)
  assert.equal(parsedDisabled.enabled, false)
  assert.ok(parsedDisabled.filetime > 133000000000000000n)

  // Windows 偶数值 0x06 同样判定为启用
  const altEnabled = Buffer.from([0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  assert.equal(parseStartupApprovedBinary(altEnabled).enabled, true)

  // 不足 12 字节必须报错
  assert.throws(() => parseStartupApprovedBinary(Buffer.from([2, 0, 0])), /12 bytes/)
})

test('WinStartupReader + WinStartupWriter + StartupManagerService: 不截断超 40 项、RunDisabled 迁移保留 REG_EXPAND_SZ、服务延迟自启恢复', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-win-startup-'))
  try {
    const disabledB64 = buildStartupApprovedBinary(false).toString('base64')
    const manyItems = Array.from({ length: 42 }, (_, idx) => ({
      scope: 'registry-hkcu',
      label: `UserApp${idx}`,
      file: 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run',
      domain: 'HKCU:64',
      rawCommand: `"C:\\Apps\\app${idx}.exe" --bg`,
      program: `C:\\Apps\\app${idx}.exe`,
      programState: 'available',
      requiresAdmin: false,
      scheduled: false,
      loaded: true,
      running: false,
      pid: null,
      hive: 'HKCU',
      runSubKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run',
      approvedSubKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
      valueName: `UserApp${idx}`,
      valueType: 'REG_SZ',
      registryView: '64',
      legacyRunDisabled: false,
      approvedBase64: idx === 0 ? disabledB64 : null
    }))
    // 加上旧 RunDisabled（REG_EXPAND_SZ）和延迟自动启动系统服务
    manyItems.push(
      {
        scope: 'registry-hklm',
        label: 'LegacyExpandApp',
        file: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunDisabled',
        domain: 'HKLM:64',
        rawCommand: '%ProgramFiles%\\Legacy\\legacy.exe',
        program: '%ProgramFiles%\\Legacy\\legacy.exe',
        programState: 'available',
        requiresAdmin: true,
        scheduled: false,
        loaded: false,
        running: false,
        pid: null,
        hive: 'HKLM',
        runSubKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunDisabled',
        approvedSubKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
        valueName: 'LegacyExpandApp',
        valueType: 'REG_EXPAND_SZ',
        registryView: '64',
        legacyRunDisabled: true,
        approvedBase64: null
      },
      {
        scope: 'service',
        label: 'Custom Delayed Service (CustomSvc)',
        file: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\CustomSvc',
        domain: 'Win32Service',
        rawCommand: 'C:\\Tools\\svc.exe',
        program: 'C:\\Tools\\svc.exe',
        programState: 'available',
        requiresAdmin: true,
        scheduled: false,
        loaded: true,
        running: true,
        pid: 888,
        enabled: true,
        hive: 'HKLM',
        runSubKey: null,
        approvedSubKey: null,
        valueName: 'CustomSvc',
        valueType: null,
        registryView: '64',
        legacyRunDisabled: false,
        approvedBase64: null,
        serviceName: 'CustomSvc',
        serviceStartType: 'auto-delayed',
        delayedAutoStart: true
      } as unknown as (typeof manyItems)[number]
    )

    const scanJson = JSON.stringify({ isAdmin: false, items: manyItems, warnings: [] })
    const parsed = parseWinStartupScanOutput(scanJson)
    assert.equal(parsed.result.items.length, 44, '严禁截断前 35 项')
    assert.equal(parsed.result.items[0]!.enabled, false, '首字节 0x03 判定为禁用')
    assert.equal(parsed.result.items[1]!.enabled, true)

    const privPayloads: Array<{ type: number; payload: Record<string, unknown> }> = []
    const priv = new PrivilegedWriteService({
      auditLogPath: path.join(tmpDir, 'audit.jsonl'),
      serviceClient: {
        diagnostics: { state: 'ready' },
        async request(raw) {
          const buf = Buffer.from(raw)
          const type = buf.readUInt16LE(6)
          const pLen = buf.readUInt16LE(12)
          const tLen = buf.readUInt16LE(14)
          const payloadLen = buf.readUInt32LE(20)
          const body = JSON.parse(buf.subarray(24 + pLen + tLen, 24 + pLen + tLen + payloadLen).toString('utf8')) as Record<string, unknown>
          privPayloads.push({ type, payload: body })
          return Buffer.from('{"success":true,"verified":true}')
        }
      }
    })

    const backups = new WinStartupBackupStore(path.join(tmpDir, 'backups'))
    const reader = new WinStartupReader({ runPowerShell: async () => scanJson })
    const writer = new WinStartupWriter({
      privilegedWrite: priv,
      backups,
      runPowerShell: async () => buildStartupApprovedBinary(true).toString('base64')
    })

    const service = new StartupManagerService(
      new StartupBackupStore(path.join(tmpDir, 'unused-mac-backups')),
      async () => undefined,
      { async apply() { throw new Error('mac writer must not run on win32') } },
      undefined,
      'win32',
      { reader, writer, backups }
    )

    const scanRes = await service.handle({ action: 'scan', operationId: 'op-scan-1' }, CALLER, AbortSignal.timeout(5000)) as {
      success: boolean; items: typeof parsed.result.items
    }
    assert.equal(scanRes.success, true)
    assert.equal(scanRes.items.length, 44)

    // 1. 启用旧 RunDisabled 条目：应迁移回 Run 并保留 REG_EXPAND_SZ，删除旧 RunDisabled，再写 12 字节 StartupApproved
    const legacyItem = scanRes.items.find((i) => i.label === 'LegacyExpandApp')!
    await service.handle(
      { action: 'set-enabled', operationId: 'op-legacy-1', id: legacyItem.id, enabled: true },
      CALLER,
      AbortSignal.timeout(5000)
    )
    assert.equal(privPayloads.length, 3)
    assert.equal(privPayloads[0]!.payload.operation, 'migrate-run')
    assert.equal(privPayloads[0]!.payload.valueType, 'REG_EXPAND_SZ')
    assert.equal(privPayloads[1]!.payload.operation, 'delete-run')
    assert.equal(privPayloads[2]!.payload.operation, 'set-approved')
    assert.equal(Buffer.from(String(privPayloads[2]!.payload.binaryBase64), 'base64').length, 12)

    // 2. 禁用延迟自动启动系统服务，再通过 backupId 恢复，应精准恢复 auto + delayedAutoStart: true
    await service.handle({ action: 'scan', operationId: 'op-scan-2' }, CALLER, AbortSignal.timeout(5000))
    const svcItem = scanRes.items.find((i) => i.scope === 'service')!
    const disableRes = await service.handle(
      { action: 'set-enabled', operationId: 'op-svc-disable', id: svcItem.id, enabled: false },
      CALLER,
      AbortSignal.timeout(5000)
    ) as { success: boolean; backupId: string }
    assert.equal(privPayloads.at(-1)!.payload.startType, 'disabled')

    await service.handle(
      { action: 'restore', operationId: 'op-svc-restore', id: disableRes.backupId },
      CALLER,
      AbortSignal.timeout(5000)
    )
    assert.equal(privPayloads.at(-1)!.payload.startType, 'auto')
    assert.equal(privPayloads.at(-1)!.payload.delayedAutoStart, true)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('Windows 真实 PowerShell stdin 执行：超 32767 命令行上限脚本与真实 SCAN_WIN_STARTUP_PS 均不得报 ENAMETOOLONG', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 环境下执行真实 PowerShell 扫描验证')
    return
  }

  // 1. 构造编码后远超 32767 字符上限的脚本（原始 > 20,000 字符 -> Base64 UTF-16LE > 53,000 字符）
  const padding = '# ' + 'x'.repeat(20_000) + '\n'
  const oversizedOut = await runWinPowerShell(`${padding}Write-Output 'OK_OVERSIZED'`, AbortSignal.timeout(15_000), 15_000)
  assert.equal(oversizedOut.trim(), 'OK_OVERSIZED')

  // 2. 验证 SCAN_WIN_STARTUP_PS 真实经 stdin 执行可正常扫描并解析，不触发 spawn ENAMETOOLONG
  assert.ok(Buffer.from(SCAN_WIN_STARTUP_PS, 'utf16le').toString('base64').length > 32_767)
  const reader = new WinStartupReader()
  const scanResult = await reader.scan(AbortSignal.timeout(20_000))
  assert.equal(typeof scanResult.isAdmin, 'boolean')
  assert.ok(Array.isArray(scanResult.result.items))
})
