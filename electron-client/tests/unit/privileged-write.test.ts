import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  encodePrivilegedBuiltinCommand,
  PRIVILEGED_COMMAND_TYPES,
  PRIVILEGED_WRITE_ERROR_CODES,
  PrivilegedWriteService,
  type PrivilegedServiceTransport
} from '../../src/main/services/privileged-write-service.js'

function createMockTransport(
  handler: (payload: Uint8Array) => Buffer | Promise<Buffer>,
  state = 'ready'
): { transport: PrivilegedServiceTransport; received: Buffer[] } {
  const received: Buffer[] = []
  return {
    received,
    transport: {
      diagnostics: { state },
      async request(payload: Uint8Array) {
        const copy = Buffer.from(payload)
        received.push(copy)
        return handler(copy)
      }
    }
  }
}

function decodeBuiltinFrame(frame: Buffer): { type: number; pluginId: string; targetId: string; payload: Record<string, unknown> } {
  const type = frame.readUInt16LE(6)
  const pluginLen = frame.readUInt16LE(12)
  const targetLen = frame.readUInt16LE(14)
  const payloadLen = frame.readUInt32LE(20)
  let offset = 24
  const pluginId = frame.subarray(offset, offset + pluginLen).toString('ascii')
  offset += pluginLen
  const targetId = frame.subarray(offset, offset + targetLen).toString('ascii')
  offset += targetLen
  const payload = JSON.parse(frame.subarray(offset, offset + payloadLen).toString('utf8')) as Record<string, unknown>
  return { type, pluginId, targetId, payload }
}

test('PrivilegedWriteService: 服务不可用时 Fail-Fast 抛 PRIVILEGED_WRITE_UNAVAILABLE 并写本地 JSONL 审计日志', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-priv-audit-'))
  const auditPath = path.join(tmpDir, 'privileged-write-audit.jsonl')
  try {
    const svc = new PrivilegedWriteService({
      serviceClient: { diagnostics: { state: 'unavailable' }, async request() { throw new Error('must not call') } },
      auditLogPath: auditPath
    })
    assert.equal(svc.isServiceReady(), false)
    await assert.rejects(
      svc.writeHosts({ content: '127.0.0.1 localhost\r\n' }),
      (err: Error) => err.message.includes(PRIVILEGED_WRITE_ERROR_CODES.unavailable)
    )
    const lines = (await fs.readFile(auditPath, 'utf8')).trim().split('\n')
    assert.equal(lines.length, 1)
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>
    assert.equal(entry.targetId, 'hosts-file')
    assert.equal(entry.success, false)
    assert.equal(entry.errorCode, PRIVILEGED_WRITE_ERROR_CODES.unavailable)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('PrivilegedWriteService: 严格白名单前置校验拒绝非法路径、非法 CLSID、非 12 字节 StartupApproved 与 DNS 注入', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-priv-policy-'))
  const auditPath = path.join(tmpDir, 'audit.jsonl')
  try {
    const mock = createMockTransport(() => Buffer.from('{"success":true,"verified":true}'))
    const svc = new PrivilegedWriteService({ serviceClient: mock.transport, auditLogPath: auditPath })

    await assert.rejects(
      svc.writeRegistryValue({
        pluginId: 'context-menu',
        targetId: 'context-menu-blocked',
        subKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run',
        valueName: '{11111111-2222-3333-4444-555555555555}'
      }),
      /TARGET_NOT_ALLOWED/
    )
    await assert.rejects(
      svc.writeRegistryValue({
        pluginId: 'context-menu',
        targetId: 'context-menu-blocked',
        subKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked',
        valueName: 'invalid-clsid'
      }),
      /TARGET_NOT_ALLOWED/
    )
    await assert.rejects(
      svc.writeRegistryValue({
        pluginId: 'context-menu',
        targetId: 'context-menu-legacy-disable',
        hive: 'HKLM',
        subKey: 'SAM\\Domains\\Account',
        valueName: 'LegacyDisable'
      }),
      /TARGET_NOT_ALLOWED/
    )
    await assert.rejects(
      svc.writeRegistryValue({
        pluginId: 'startup-manager',
        targetId: 'startup-approved',
        subKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
        valueName: 'Demo',
        binaryData: new Uint8Array([2, 0, 0])
      }),
      /12 bytes/
    )
    await assert.rejects(
      svc.setNetworkDns({ interfaceName: 'Ethernet & calc.exe', mode: 'static', servers: ['8.8.8.8'] }),
      /Invalid network interface name/
    )
    await assert.rejects(
      svc.setNetworkDns({ interfaceName: 'Ethernet', mode: 'static', servers: ['999.1.1.1'] }),
      /valid IPv4/
    )
    assert.equal(mock.received.length, 0, '非法参数应在发送前全部拦截')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test('PrivilegedWriteService: 合法白名单请求正确编码二进制帧并记录成功与远端失败审计', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-priv-ok-'))
  const auditPath = path.join(tmpDir, 'audit.jsonl')
  try {
    let replyJson = '{"success":true,"backupPath":"C:\\\\hosts.ztools.bak","bytesWritten":21}'
    const mock = createMockTransport(() => Buffer.from(replyJson, 'utf8'))
    const svc = new PrivilegedWriteService({ serviceClient: mock.transport, auditLogPath: auditPath })

    const hostsRes = await svc.writeHosts({ content: '127.0.0.1 localhost\r\n' })
    assert.equal(hostsRes.bytesWritten, 21)
    assert.equal(hostsRes.backupPath, 'C:\\hosts.ztools.bak')
    const decoded = decodeBuiltinFrame(mock.received[0]!)
    assert.equal(decoded.type, PRIVILEGED_COMMAND_TYPES.fileWrite)
    assert.equal(decoded.targetId, 'hosts-file')
    assert.equal(Buffer.from(String(decoded.payload.contentBase64), 'base64').toString('utf8'), '127.0.0.1 localhost\r\n')

    // 远端返回结构化业务失败（如 HOSTS_VERIFY_MISMATCH）时原样 Fail-Fast 抛错
    replyJson = '{"success":false,"code":"HOSTS_VERIFY_MISMATCH","message":"blocked by Defender"}'
    await assert.rejects(
      svc.writeHosts({ content: '127.0.0.1 a.local\r\n' }),
      /HOSTS_VERIFY_MISMATCH/
    )

    // 验证 encodePrivilegedBuiltinCommand 协议魔数与长度
    const frame = encodePrivilegedBuiltinCommand(PRIVILEGED_COMMAND_TYPES.systemAction, 'network', 'network-dns', '{"mode":"dhcp"}')
    assert.equal(frame.readUInt32LE(0), 0x31434d53)
    assert.equal(frame.readUInt16LE(4), 1)
    assert.equal(frame.readUInt16LE(6), PRIVILEGED_COMMAND_TYPES.systemAction)

    const auditLines = (await fs.readFile(auditPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    assert.equal(auditLines.length, 2)
    assert.equal(auditLines[0]!.success, true)
    assert.equal(auditLines[1]!.success, false)
    assert.equal(auditLines[1]!.errorCode, 'HOSTS_VERIFY_MISMATCH')
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
