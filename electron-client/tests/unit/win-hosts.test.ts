import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'
import { HostsManagerService } from '../../src/main/services/hosts-manager-service.js'
import { PrivilegedWriteService } from '../../src/main/services/privileged-write-service.js'
import { WinHostsBackups, WinHostsProvider } from '../../src/main/services/win-hosts-provider.js'

const CALLER: CallerIdentity = {
  webContentsId: 101,
  pluginId: 'hosts-switcher',
  pluginInstanceId: 'inst-1',
  type: 'plugin'
}

test('WinHostsProvider + HostsManagerService: Windows 下保留 CRLF 读写、写前备份、读回核验与 ipconfig /flushdns', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-win-hosts-'))
  const hostsFile = path.join(tmpDir, 'hosts')
  const backupDir = path.join(tmpDir, 'backups')
  const initialContent = '# system\r\n127.0.0.1 localhost\r\n'
  await fs.writeFile(hostsFile, initialContent, 'utf8')

  const ranCommands: Array<{ file: string; args: string[] }> = []
  try {
    const provider = new WinHostsProvider({
      hostsPath: hostsFile,
      runCommand: async (file, args) => {
        ranCommands.push({ file, args })
        return 'Successfully flushed the DNS Resolver Cache.'
      }
    })
    const backups = new WinHostsBackups(backupDir)
    const service = new HostsManagerService(provider, backups, 'win32')

    const readRes = await service.handle({ action: 'read' }, CALLER, AbortSignal.timeout(5000)) as {
      success: boolean; sessionId: string; content: string; path: string
    }
    assert.equal(readRes.success, true)
    assert.equal(readRes.content, initialContent)

    const nextContent = initialContent + '127.0.0.2 demo.local\r\n'
    const planRes = await service.handle(
      { action: 'prepare', sessionId: readRes.sessionId, content: nextContent },
      CALLER,
      AbortSignal.timeout(5000)
    ) as { success: boolean; planId: string }
    assert.equal(planRes.success, true)

    const applyRes = await service.handle(
      { action: 'apply', planId: planRes.planId },
      CALLER,
      AbortSignal.timeout(5000)
    ) as { success: boolean; written: boolean; dnsFlushed: boolean; recoveryPath: string; backupId: string }
    assert.equal(applyRes.success, true)
    assert.equal(applyRes.written, true)
    assert.equal(applyRes.dnsFlushed, true)
    assert.equal(await fs.readFile(hostsFile, 'utf8'), nextContent)
    assert.equal(await fs.readFile(applyRes.recoveryPath, 'utf8'), initialContent)
    assert.equal(ranCommands.length, 1)
    assert.deepEqual(ranCommands[0]!.args, ['/flushdns'])
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('WinHostsProvider: 若写入后磁盘内容被 Microsoft Defender HostsFileHijack 还原，立即抛出 HOSTS_VERIFY_MISMATCH', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-win-hosts-defender-'))
  const hostsFile = path.join(tmpDir, 'hosts')
  const initialContent = '127.0.0.1 localhost\r\n'
  await fs.writeFile(hostsFile, initialContent, 'utf8')

  try {
    // 模拟提权服务回报写入完成，但磁盘文件仍被 Defender 静默还原为旧内容
    const priv = new PrivilegedWriteService({
      auditLogPath: path.join(tmpDir, 'audit.jsonl'),
      serviceClient: {
        diagnostics: { state: 'ready' },
        async request() {
          return Buffer.from(JSON.stringify({ success: true, backupPath: `${hostsFile}.ztools.bak`, bytesWritten: 40 }))
        }
      }
    })
    const provider = new WinHostsProvider({ hostsPath: hostsFile, privilegedWrite: priv })
    const before = await provider.read(AbortSignal.timeout(5000))
    await assert.rejects(
      provider.write(before, initialContent + '10.0.0.1 blocked.local\r\n', AbortSignal.timeout(5000)),
      /HOSTS_VERIFY_MISMATCH.*Defender/
    )
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
