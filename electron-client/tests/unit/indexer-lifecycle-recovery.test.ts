import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  INDEXER_BRIDGE_EXIT_SECURITY_FAILED,
  INDEXER_BRIDGE_EXIT_SERVICE_UNAVAILABLE,
  ManagedSidecarProcess,
  SidecarManager
} from '../../src/main/services/sidecar-manager.js'
import {
  getSystemIndexerStatusForCaller,
  rebuildSystemIndexerForCaller
} from '../../src/main/ipc/router.js'
import type { CallerIdentity } from '../../src/contracts/capabilities.js'

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 25
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await waitMs(intervalMs)
  }
  return predicate()
}

function buildStandardSidecarScript(extraBody = ''): string {
  return [
    'const rl = require("readline").createInterface({ input: process.stdin });',
    extraBody,
    'rl.on("line", (line) => {',
    '  let msg;',
    '  try { msg = JSON.parse(line); } catch { return; }',
    '  if (msg.method === "shutdown") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: true }) + "\\n");',
    '    process.exit(0);',
    '  }',
    '  if (msg.method === "get_stats") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { total_indexed: 321, index_type: "sidecar_test", indexing: false, indexed_drives: ["C:\\\\"] } }) + "\\n");',
    '    return;',
    '  }',
    '  if (msg.method === "index_path") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { total_indexed: 321, scanner_used: "mft_test", elapsed_ms: 12, indexed_drives: ["C:\\\\"] } }) + "\\n");',
    '    return;',
    '  }',
    '  if (msg.method === "search_files") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { files: [{ name: "demo.txt", path: "C:\\\\demo.txt", is_dir: false, size: 10, mtime: 1700000000000, acronym: "dt", pinyin: "demo" }], count: 1, total_matches: 1, elapsed_us: 100, elapsed_ms: 0.1, total_indexed: 321 } }) + "\\n");',
    '    return;',
    '  }',
    '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: msg.method === "ping" ? "pong" : {} }) + "\\n");',
    '});'
  ].join('\n')
}

test('stderr 大量输出持续消费不触发管道写满死锁，且保留最近 4KB 环形缓冲并在异常退出时写入 lastError', async () => {
  // 写入约 160KB stderr（远超 Windows 4KB 匿名管道缓冲）并在尾部携带哨兵标记
  const noisyScript = [
    'for (let i = 0; i < 400; i++) {',
    '  process.stderr.write("NOISE_BLOCK_" + String(i).padStart(4, "0") + "_" + "X".repeat(380) + "\\n");',
    '}',
    'process.stderr.write("TAIL_SENTINEL_MARKER_OK\\n");',
    buildStandardSidecarScript()
  ].join('\n')

  const proc = new ManagedSidecarProcess({
    name: 'ztools-stderr-ring-test',
    binaryName: 'ztools-stderr-ring-test',
    args: ['-e', noisyScript],
    handshakeTimeoutMs: 4000,
    heartbeatIntervalMs: 60_000,
    resolveContext: {
      isPackaged: true,
      resourcesPath: path.dirname(process.execPath),
      platform: process.platform,
      env: { ZTOOLS_ZTOOLS_STDERR_RING_TEST_PATH: process.execPath }
    }
  })

  try {
    await proc.start()
    assert.equal(proc.state, 'running')
    const pong = await proc.sendRequest<string>('ping', {}, 2000)
    assert.equal(pong, 'pong')
    assert.ok(Buffer.byteLength(proc.lastStderr, 'utf8') <= 4096, 'stderr 环形缓冲不得超过 4096 字节')
    assert.match(proc.lastStderr, /TAIL_SENTINEL_MARKER_OK/)
    assert.doesNotMatch(proc.lastStderr, /NOISE_BLOCK_0000/)
  } finally {
    await proc.stop()
  }

  // 验证启动失败时 stderr 摘要进入 lastError
  const failingProc = new ManagedSidecarProcess({
    name: 'ztools-stderr-fail-test',
    binaryName: 'ztools-stderr-fail-test',
    args: ['-e', 'process.stderr.write("FATAL_INIT_DIAGNOSTIC_LINE\\n"); process.exit(2);'],
    startupRetryDelaysMs: [],
    heartbeatIntervalMs: 60_000,
    resolveContext: {
      isPackaged: true,
      resourcesPath: path.dirname(process.execPath),
      platform: process.platform,
      env: { ZTOOLS_ZTOOLS_STDERR_FAIL_TEST_PATH: process.execPath }
    }
  })

  try {
    await failingProc.start()
    assert.equal(failingProc.state, 'degraded')
    assert.match(failingProc.lastStderr, /FATAL_INIT_DIAGNOSTIC_LINE/)
    assert.match(failingProc.lastError ?? '', /FATAL_INIT_DIAGNOSTIC_LINE/)
  } finally {
    await failingProc.stop()
  }
})

test('首次启动与握手失败自动执行 2 次指数退避重试并在第 3 次成功恢复', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-retry-test-'))
  const counterFile = path.join(tmpDir, 'attempts.txt')

  const flakyScript = [
    'const fs = require("fs");',
    `const counterPath = ${JSON.stringify(counterFile)};`,
    'let count = 0;',
    'try { count = Number(fs.readFileSync(counterPath, "utf8")) || 0; } catch {}',
    'count += 1;',
    'fs.writeFileSync(counterPath, String(count), "utf8");',
    'if (count < 3) {',
    '  process.stderr.write("TRANSIENT_BOOT_FAIL_" + count + "\\n");',
    '  process.exit(1);',
    '}',
    buildStandardSidecarScript()
  ].join('\n')

  const proc = new ManagedSidecarProcess({
    name: 'ztools-retry-recovery',
    binaryName: 'ztools-retry-recovery',
    args: ['-e', flakyScript],
    handshakeTimeoutMs: 3000,
    startupRetryDelaysMs: [30, 60],
    heartbeatIntervalMs: 60_000,
    resolveContext: {
      isPackaged: true,
      resourcesPath: path.dirname(process.execPath),
      platform: process.platform,
      env: { ZTOOLS_ZTOOLS_RETRY_RECOVERY_PATH: process.execPath }
    }
  })

  try {
    await proc.start()
    assert.equal(proc.state, 'running')
    assert.equal(proc.lastError, null)
    const attempts = Number(fs.readFileSync(counterFile, 'utf8'))
    assert.equal(attempts, 3, '应在第 1、2 次失败后退避重试并在第 3 次成功')
  } finally {
    await proc.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('单次或两次心跳超时不误杀，任意成功即清零计数，仅连续 3 次失败才触发强杀重启', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-heartbeat-test-'))
  const bootCountFile = path.join(tmpDir, 'boots.txt')

  // 第 1 次启动的 ping 序列：
  //   ping #1 = 握手校验（立即响应）
  //   ping #2, #3 = 心跳超时（连续失败 2 次，不得重启）
  //   ping #4 = 正常响应 pong（应清零失败计数）
  //   ping #5, #6, #7 = 连续 3 次不响应（应触发强杀并重启至第 2 次启动）
  // 第 2 次启动：全部正常响应
  const heartbeatScript = [
    'const fs = require("fs");',
    'const rl = require("readline").createInterface({ input: process.stdin });',
    `const bootFile = ${JSON.stringify(bootCountFile)};`,
    'let boots = 0;',
    'try { boots = Number(fs.readFileSync(bootFile, "utf8")) || 0; } catch {}',
    'boots += 1;',
    'fs.writeFileSync(bootFile, String(boots), "utf8");',
    'let pingCount = 0;',
    'rl.on("line", (line) => {',
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    '  if (msg.method === "shutdown") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: true }) + "\\n");',
    '    process.exit(0);',
    '  }',
    '  if (msg.method === "ping") {',
    '    pingCount += 1;',
    '    if (boots === 1) {',
    '      if (pingCount === 2 || pingCount === 3) return;',
    '      if (pingCount >= 5) return;',
    '    }',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: "pong" }) + "\\n");',
    '    return;',
    '  }',
    '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
    '});'
  ].join('\n')

  const proc = new ManagedSidecarProcess({
    name: 'ztools-heartbeat-tolerance',
    binaryName: 'ztools-heartbeat-tolerance',
    args: ['-e', heartbeatScript],
    handshakeTimeoutMs: 3000,
    startupRetryDelaysMs: [],
    heartbeatIntervalMs: 70,
    heartbeatTimeoutMs: 45,
    heartbeatFailureThreshold: 3,
    resolveContext: {
      isPackaged: true,
      resourcesPath: path.dirname(process.execPath),
      platform: process.platform,
      env: { ZTOOLS_ZTOOLS_HEARTBEAT_TOLERANCE_PATH: process.execPath }
    }
  })

  try {
    await proc.start()
    const firstPid = proc.pid
    assert.equal(proc.state, 'running')
    assert.ok(firstPid && firstPid > 0)

    // 等待经历 2 次心跳失败 + 1 次恢复成功（约 260ms），此时不应触发重启
    await waitMs(230)
    assert.equal(proc.restartCount, 0, '前两次心跳失败与一次成功清零期间不得误杀重启')
    assert.equal(proc.pid, firstPid)

    // 继续等待连续 3 次心跳失败触发强杀并完成自动重启
    const restarted = await waitForCondition(
      () => proc.restartCount >= 1 && proc.state === 'running' && proc.pid !== null && proc.pid !== firstPid,
      4000
    )
    assert.equal(restarted, true, '连续 3 次心跳失败后必须触发强杀并自动重启')
    assert.equal(Number(fs.readFileSync(bootCountFile, 'utf8')), 2)
  } finally {
    await proc.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('degraded 冷却期满后通过 searchFiles 与 onSystemResume 自动打破永久降级死锁', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-degraded-recover-'))
  const healthyFlagFile = path.join(tmpDir, 'healthy.flag')

  const conditionalScript = [
    'const fs = require("fs");',
    `if (!fs.existsSync(${JSON.stringify(healthyFlagFile)})) {`,
    '  process.stderr.write("SIMULATED_DOWN\\n");',
    '  process.exit(1);',
    '}',
    buildStandardSidecarScript()
  ].join('\n')

  const manager = new SidecarManager({
    enableIndexerServiceBridge: false,
    indexerSidecarArgs: ['-e', conditionalScript],
    handshakeTimeoutMs: 3000,
    startupRetryDelaysMs: [],
    heartbeatIntervalMs: 60_000,
    degradedCooldownMs: 120,
    resolveContext: {
      isPackaged: true,
      resourcesPath: path.dirname(process.execPath),
      platform: process.platform,
      env: { ZTOOLS_ZTOOLS_INDEXER_PATH: process.execPath }
    }
  })

  try {
    await manager.startAll()
    const initialStatus = manager.getStatus().indexer
    assert.equal(initialStatus.state, 'degraded')
    assert.equal(initialStatus.mode, 'degraded')
    assert.ok(initialStatus.degradedAt !== null)

    // 修复侧车条件，但冷却期未满前不提前恢复
    fs.writeFileSync(healthyFlagFile, 'ok', 'utf8')
    assert.equal(manager.canRecoverIndexerFromDegraded(), false)

    // 等待冷却期满后，通过 searchFiles 自动异步触发懒恢复
    await waitMs(150)
    assert.equal(manager.canRecoverIndexerFromDegraded(), true)
    await manager.searchFiles('demo', 10)

    const recovered = await waitForCondition(
      () => manager.getStatus().indexer.state === 'running' && manager.getStatus().indexer.mode === 'sidecar',
      3000
    )
    assert.equal(recovered, true, 'degraded 冷却期满后 searchFiles 应异步自动拉起索引侧车')

    // 恢复后再次搜索应直接命中原生侧车结果
    const searchRes = await manager.searchFiles('demo', 10)
    assert.equal(searchRes.source, 'ztools-indexer')
    assert.equal(searchRes.files[0]?.name, 'demo.txt')

    // 验证 onSystemResume 在运行态健康探测不破坏连接
    await manager.onSystemResume()
    assert.equal(manager.getStatus().indexer.state, 'running')
  } finally {
    await manager.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Windows 服务桥退出码 10 无感降级至本地侧车模式并正常工作', async () => {
  const manager = new SidecarManager({
    enableIndexerServiceBridge: true,
    indexerServiceBridgeArgs: [
      '-e',
      `process.stderr.write("Service not installed\\n"); process.exit(${INDEXER_BRIDGE_EXIT_SERVICE_UNAVAILABLE});`
    ],
    indexerSidecarArgs: ['-e', buildStandardSidecarScript()],
    handshakeTimeoutMs: 4000,
    startupRetryDelaysMs: [],
    heartbeatIntervalMs: 60_000,
    resolveContext: {
      isPackaged: true,
      resourcesPath: path.dirname(process.execPath),
      platform: 'win32',
      env: { ZTOOLS_ZTOOLS_INDEXER_PATH: process.execPath }
    }
  })

  try {
    await manager.startAll()
    const status = manager.getStatus().indexer
    assert.equal(status.mode, 'sidecar')
    assert.equal(status.state, 'running')
    assert.equal(status.serviceState, 'unavailable')
    assert.equal(status.lastError, null)
    assert.match(status.fallbackReason ?? '', /exit code 10/i)

    const stats = await manager.getStats()
    assert.equal(stats.total_indexed, 321)
  } finally {
    await manager.stop()
  }
})

test('Windows 服务桥退出码 20 触发 Fail-Fast 安全告警，严禁静默降级至本地侧车', async () => {
  const manager = new SidecarManager({
    enableIndexerServiceBridge: true,
    indexerServiceBridgeArgs: [
      '-e',
      `process.stderr.write("SCM_PID_MISMATCH_DETECTED\\n"); process.exit(${INDEXER_BRIDGE_EXIT_SECURITY_FAILED});`
    ],
    indexerSidecarArgs: ['-e', buildStandardSidecarScript()],
    handshakeTimeoutMs: 4000,
    startupRetryDelaysMs: [],
    heartbeatIntervalMs: 60_000,
    degradedCooldownMs: 50,
    resolveContext: {
      isPackaged: true,
      resourcesPath: path.dirname(process.execPath),
      platform: 'win32',
      env: { ZTOOLS_ZTOOLS_INDEXER_PATH: process.execPath }
    }
  })

  try {
    await manager.startAll()
    const status = manager.getStatus().indexer
    assert.equal(status.mode, 'degraded')
    assert.equal(status.state, 'degraded')
    assert.equal(status.serviceState, 'security-blocked')
    assert.match(status.lastError ?? '', /SECURITY_FAIL_FAST/)
    assert.match(status.lastError ?? '', /SCM_PID_MISMATCH_DETECTED/)
    assert.equal(status.pid, null)

    // 即使冷却期满，安全阻断状态也不得自动静默恢复
    await waitMs(80)
    assert.equal(manager.canRecoverIndexerFromDegraded(), false)
  } finally {
    await manager.stop()
  }
})

test('mode === service 连通就绪、支持受控诊断接口且 stop() 绝不发送 shutdown RPC', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-service-bridge-'))
  const shutdownMarkerFile = path.join(tmpDir, 'shutdown-called.marker')

  const mockBridgeScript = [
    'const fs = require("fs");',
    'const rl = require("readline").createInterface({ input: process.stdin });',
    `const marker = ${JSON.stringify(shutdownMarkerFile)};`,
    'process.stderr.write(JSON.stringify({ status: "ready", servicePid: 42424 }) + "\\n");',
    'rl.on("line", (line) => {',
    '  let msg; try { msg = JSON.parse(line); } catch { return; }',
    '  if (msg.method === "shutdown") {',
    '    fs.writeFileSync(marker, "FORBIDDEN_SHUTDOWN_SENT", "utf8");',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: true }) + "\\n");',
    '    process.exit(0);',
    '  }',
    '  if (msg.method === "ping") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: "pong" }) + "\\n");',
    '    return;',
    '  }',
    '  if (msg.method === "get_stats") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { total_indexed: 9988, index_type: "win_service_mft", indexing: false, indexed_drives: ["C:\\\\", "D:\\\\"] } }) + "\\n");',
    '    return;',
    '  }',
    '  if (msg.method === "index_path") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { total_indexed: 10020, scanner_used: "mft_service", elapsed_ms: 45, indexed_drives: ["C:\\\\", "D:\\\\"] } }) + "\\n");',
    '    return;',
    '  }',
    '  if (msg.method === "search_files") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { files: [{ name: "service-doc.md", path: "D:\\\\service-doc.md", is_dir: false, size: 64, mtime: 1700000000000, acronym: "sd", pinyin: "service" }], count: 1, total_matches: 1, elapsed_us: 80, elapsed_ms: 0.08, total_indexed: 9988 } }) + "\\n");',
    '    return;',
    '  }',
    '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
    '});',
    'process.stdin.on("end", () => process.exit(0));'
  ].join('\n')

  const manager = new SidecarManager({
    enableIndexerServiceBridge: true,
    indexerServiceBridgeArgs: ['-e', mockBridgeScript],
    handshakeTimeoutMs: 4000,
    heartbeatIntervalMs: 60_000,
    resolveContext: {
      isPackaged: true,
      resourcesPath: path.dirname(process.execPath),
      platform: 'win32',
      env: { ZTOOLS_ZTOOLS_INDEXER_PATH: process.execPath }
    }
  })

  try {
    await manager.startAll()
    const status = manager.getStatus().indexer
    assert.equal(status.mode, 'service')
    assert.equal(status.state, 'running')
    assert.equal(status.serviceState, 'connected')
    assert.equal(status.servicePid, 42424)

    // 校验宿主受控诊断通道返回结构与插件调用拦截
    const hostCaller: CallerIdentity = { type: 'main', webContentsId: 1 }
    const pluginCaller: CallerIdentity = { type: 'plugin', webContentsId: 2, pluginId: 'third-party', pluginInstanceId: 'inst-1' }

    await assert.rejects(
      () => getSystemIndexerStatusForCaller(pluginCaller, manager),
      /Only host shell/
    )
    await assert.rejects(
      () => rebuildSystemIndexerForCaller({}, pluginCaller, manager, tmpDir),
      /Only host shell/
    )

    const diagStatus = await getSystemIndexerStatusForCaller(hostCaller, manager)
    assert.deepEqual(diagStatus, {
      mode: 'service',
      state: 'running',
      serviceState: 'connected',
      totalIndexed: 9988,
      indexedDrives: ['C:\\', 'D:\\'],
      indexing: false,
      lastError: null
    })

    const rebuildRes = await rebuildSystemIndexerForCaller({ targetPath: '*' }, hostCaller, manager, tmpDir)
    assert.equal(rebuildRes.success, true)
    assert.equal(rebuildRes.mode, 'service')
    assert.equal(rebuildRes.totalIndexed, 10020)
    assert.deepEqual(rebuildRes.indexedDrives, ['C:\\', 'D:\\'])

    const searchRes = await manager.searchFiles('service', 10)
    assert.equal(searchRes.source, 'ztools-indexer')
    assert.equal(searchRes.files[0]?.name, 'service-doc.md')

    // stop() 仅关闭桥进程与 stdio 管道，绝不可发送 shutdown RPC
    const stopReport = await manager.stop()
    assert.notEqual(stopReport.indexer.exitMethod, 'rpc-shutdown')
    assert.equal(fs.existsSync(shutdownMarkerFile), false, 'mode === service 停机时严禁发送 shutdown RPC')
  } finally {
    await manager.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
