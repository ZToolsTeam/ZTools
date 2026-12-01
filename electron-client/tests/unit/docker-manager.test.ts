import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DockerCli, runDockerCommand, findDockerExecutable, type DockerCommand } from '../../src/main/services/docker-cli.js'
import { DockerManagerService, parseDockerContainers } from '../../src/main/services/docker-manager-service.js'
import { dockerErrorCodes, validateDockerRequest, type DockerSnapshot } from '../../src/contracts/docker-manager.js'
import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import { toLocalizedPublicError } from '../../src/main/ipc/error-localizer.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import { canCall, type CallerIdentity } from '../../src/contracts/capabilities.js'
const caller: CallerIdentity = { type: 'plugin', pluginId: 'docker-manager', pluginInstanceId: 'test', webContentsId: 7314 }
const id1 = 'a'.repeat(64), id2 = 'b'.repeat(64)
const signal = () => new AbortController().signal
const row = (id: string, state = 'exited') => ({ ID: id, Names: id === id1 ? 'alpha' : 'beta', Image: 'fixture:latest', State: state, Status: state, Ports: '127.0.0.1:8080->80/tcp', CreatedAt: '2026-01-01 00:00:00 +0000 UTC' })
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-docker-')), file = path.join(dir, 'state.json')
  const initial = { context: 'local', endpoint: 'unix:///test/docker.sock', daemon: 'fixture-daemon', rows: [row(id1), row(id2, 'running')] }
  await fs.writeFile(file, JSON.stringify(initial))
  const script = path.resolve(__dirname, '../../../tests/fixtures/docker-manager/cli.cjs')
  let after: ((args: readonly string[]) => void) | undefined
  const run: DockerCommand = async (_file, args, abort, env, timeout) => {
    const result = await runDockerCommand(process.execPath, [script, file, ...args], abort, env, timeout)
    after?.(args); return result
  }
  const cli = new DockerCli(run, async () => process.execPath, {}, 'darwin'), service = new DockerManagerService(cli)
  return { dir, file, cli, service, run, after(fn: typeof after) { after = fn },
    async patch(value: object) { await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), ...value })) },
    async calls(): Promise<string[][]> { return (await fs.readFile(file + '.calls', 'utf8')).trim().split('\n').map(v => JSON.parse(v)) },
    call(value: unknown, identity = caller, abort = signal()) { return service.handle(value, identity, abort) },
    async list() { return service.handle({ action: 'list' }, caller, signal()) as Promise<DockerSnapshot> },
    async close() { await service.stop(); await fs.rm(dir, { recursive: true, force: true }) }
  }
}
test('Docker IPC 强参数和权限契约，不接受注入、数组操作及批量空集', () => {
  validateMethodParams('docker_manager', { action: 'list' }); assert.equal(canCall('docker_manager', caller), true)
  const base = { action: 'control', sessionId: '12345678-1234-1234-1234-123456789012', id: id1, operation: 'start' }
  validateDockerRequest(base)
  for (const v of [null, {}, { action: 'list', command: 'rm' }, { ...base, operation: ['start'] }, { ...base, id: '--force' }, { ...base, endpoint: 'tcp://example.invalid' }, { action: 'remove', sessionId: base.sessionId, ids: [] }, { action: 'remove', sessionId: base.sessionId, ids: [id1, id1] }]) assert.throws(() => validateDockerRequest(v))
})
test('真实命令子进程返回双输出流；非零、超时、取消和过量输出均拒绝', async () => {
  const result = await runDockerCommand(process.execPath, ['-e', 'process.stdout.write("out");process.stderr.write("err")'], signal(), {})
  assert.deepEqual(result, { stdout: 'out', stderr: 'err' })
  await assert.rejects(runDockerCommand(process.execPath, ['-e', 'process.stderr.write("denied");process.exit(1)'], signal(), {}), /denied/)
  await assert.rejects(runDockerCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], signal(), {}, 40), /timed out/i)
  await assert.rejects(runDockerCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], AbortSignal.timeout(40), {}), /cancelled/i)
  await assert.rejects(runDockerCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(5000000))'], signal(), {}), /4 MiB/)
  await assert.rejects(runDockerCommand('/not-present/docker', [], signal(), {}))
})
test('隔离 CLI 进程端到端读取、采样、启停、日志和清理，每次操作后验证真实读回', async () => {
  const f = await fixture()
  try {
    let list = await f.list(); assert.equal(list.containers.length, 2); assert.equal(list.containers[1]!.cpu, '0.00%')
    await f.call({ action: 'control', sessionId: list.sessionId, id: id1, operation: 'start' })
    await assert.rejects(f.call({ action: 'logs', sessionId: list.sessionId, id: id1 }), /expired/i)
    list = await f.list(); assert.equal(list.containers[0]!.state, 'running')
    assert.deepEqual(await f.call({ action: 'logs', sessionId: list.sessionId, id: id1 }), { success: true, id: id1, stdout: 'actual stdout\n', stderr: 'actual stderr\n' })
    await f.call({ action: 'control', sessionId: list.sessionId, id: id1, operation: 'stop' }); list = await f.list()
    assert.deepEqual(await f.call({ action: 'remove', sessionId: list.sessionId, ids: [id1] }), { success: true, removed: [id1], failures: [] })
    assert.deepEqual((await f.list()).containers.map(c => c.id), [id2])
    assert.ok(!(await f.calls()).flat().some(v => ['--force', '--volumes', 'prune'].includes(v)))
  } finally { await f.close() }
})
test('缺环境、离线、畸形列表和资源失败均明确报告，不伪造空列表或资源数', async () => {
  const f = await fixture()
  try {
    await f.patch({ offline: true }); await assert.rejects(f.list(), /Unable to connect to local Docker/i)
    await f.patch({ offline: false, badList: true }); await assert.rejects(f.list(), /Invalid container record/i)
    await f.patch({ badList: false, statsFail: true }); const list = await f.list()
    assert.match(list.statsError!, /Resource stats sampling failed/i); assert.equal(list.containers[1]!.cpu, null)
    assert.throws(() => parseDockerContainers(JSON.stringify({ ...row(id1), CreatedAt: undefined })))
    const missing = new DockerManagerService(new DockerCli(undefined, async () => { throw new Error('未找到 Docker 命令行') }))
    await assert.rejects(missing.handle({ action: 'list' }, caller, signal()), /未找到 Docker/); await missing.stop()
  } finally { await f.close() }
})
test('拒绝远程上下文和跨会话操作，上下文或引擎漂移后不执行写入', async () => {
  const f = await fixture()
  try {
    const list = await f.list()
    await assert.rejects(f.call({ action: 'control', sessionId: list.sessionId, id: id1, operation: 'start' }, { ...caller, webContentsId: 9 }), /expired/i)
    await f.patch({ endpoint: 'ssh://remote.invalid' }); await assert.rejects(f.list(), /not a local connection/i)
    await f.patch({ endpoint: 'unix:///test/docker.sock' }); const next = await f.list()
    await f.patch({ daemon: 'other-daemon' }); await assert.rejects(f.call({ action: 'control', sessionId: next.sessionId, id: id1, operation: 'start' }), /engine has changed/i)
    assert.ok(!(await f.calls()).some(c => c[3] === 'start'))
  } finally { await f.close() }
})
test('DOCKER_CONTEXT 优先于 DOCKER_HOST，固定连接清除环境覆盖，用户配置保持不变', async () => {
  const f = await fixture()
  try {
    const env = { DOCKER_HOST: 'tcp://remote.invalid', DOCKER_CONTEXT: 'local' }, calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = []
    const cli = new DockerCli(async (file, args, abort, passed, timeout) => { calls.push({ args, env: passed }); return f.run(file, args, abort, passed, timeout) }, async () => process.execPath, env, 'darwin')
    const connection = await cli.connect(signal()); await cli.run(connection, ['info', '--format', '{{json .ID}}'], signal())
    assert.equal(connection.endpoint, 'unix:///test/docker.sock'); assert.equal(calls.at(-1)!.env.DOCKER_CONTEXT, undefined); assert.equal(env.DOCKER_HOST, 'tcp://remote.invalid')
    const direct = new DockerCli(f.run, async () => process.execPath, { DOCKER_HOST: 'tcp://remote.invalid' }, 'darwin')
    await assert.rejects(direct.connect(signal()), /not a local connection/i)
  } finally { await f.close() }
})
test('状态漂移、命令未生效、日志读取失败均不能报成功', async () => {
  const f = await fixture()
  try {
    let list = await f.list(); await f.patch({ rows: [row(id1, 'running'), row(id2, 'running')] })
    await assert.rejects(f.call({ action: 'control', sessionId: list.sessionId, id: id1, operation: 'start' }), /state has changed/i)
    list = await f.list(); await f.patch({ noChange: true })
    await assert.rejects(f.call({ action: 'control', sessionId: list.sessionId, id: id1, operation: 'stop' }), /state is running/i)
    list = await f.list(); await f.patch({ logsFail: true })
    await assert.rejects(f.call({ action: 'logs', sessionId: list.sessionId, id: id1 }), /logging driver/)
  } finally { await f.close() }
})
test('清理部分失败、并发启动和执行中取消均保留精确逐项结果', async () => {
  const f = await fixture()
  try {
    await f.patch({ rows: [row(id1), row(id2)], failIds: [id2] }); let list = await f.list()
    const partial = await f.call({ action: 'remove', sessionId: list.sessionId, ids: [id1, id2] }) as { removed: string[]; failures: unknown[] }
    assert.deepEqual(partial.removed, [id1]); assert.equal(partial.failures.length, 1)
    await f.patch({ rows: [row(id1), row(id2)], failIds: [] }); list = await f.list()
    await f.patch({ rows: [row(id1, 'running'), row(id2)] })
    const drift = await f.call({ action: 'remove', sessionId: list.sessionId, ids: [id1, id2] }) as { removed: string[]; failures: unknown[] }
    assert.deepEqual(drift.removed, [id2]); assert.equal(drift.failures.length, 1)
    await f.patch({ rows: [row(id1), row(id2)] }); list = await f.list(); const abort = new AbortController()
    f.after(args => { if (args.includes('--quiet')) abort.abort() })
    const cancelled = await f.call({ action: 'remove', sessionId: list.sessionId, ids: [id1, id2] }, caller, abort.signal) as { removed: string[]; failures: Array<{ id: string }> }
    assert.deepEqual(cancelled.removed, [id1]); assert.deepEqual(cancelled.failures.map(f => f.id), [id2])
  } finally { await f.close() }
})
test('请求并发拒绝，窗口关闭或服务停止取消真实进程并释放资源', async () => {
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const cli = new DockerCli(async (_file, _args, abort, env) => { started(); return runDockerCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], abort, env) }, async () => process.execPath)
  const service = new DockerManagerService(cli)
  const pending = service.handle({ action: 'list' }, caller, signal()); const rejection = assert.rejects(pending, /cancelled/i)
  await ready; await assert.rejects(service.handle({ action: 'list' }, caller, signal()), /in progress/i)
  service.closeOwner(caller.webContentsId); await rejection; await service.stop()
  await assert.rejects(service.handle({ action: 'list' }, caller, signal()), /stopped/i)
})
test('macOS 命令发现补充 OrbStack (~/.orbstack/bin) 与 Rancher Desktop (~/.rd/bin)，只接受普通可执行文件', { skip: process.platform === 'win32' ? '依赖 POSIX 可执行权限' : false }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'docker-home-'))
  try {
    const orb = path.join(home, '.orbstack', 'bin', 'docker'), rd = path.join(home, '.rd', 'bin', 'docker')
    await fs.mkdir(path.dirname(orb), { recursive: true }); await fs.mkdir(path.dirname(rd), { recursive: true })
    // 不可执行的普通文件与名为 docker 的目录都不能被选中
    await fs.writeFile(orb, 'fixture'); await fs.chmod(orb, 0o600)
    await fs.mkdir(rd)
    const fallback = await findDockerExecutable({ PATH: '' }, 'darwin', home).catch((error: Error) => error)
    if (typeof fallback === 'string') { assert.notEqual(fallback, orb); assert.notEqual(fallback, rd) }
    else assert.match(fallback.message, /Docker CLI not found/i)
    await fs.rmdir(rd); await fs.writeFile(rd, 'fixture'); await fs.chmod(rd, 0o700)
    assert.equal(await findDockerExecutable({ PATH: '' }, 'darwin', home), rd)
    await fs.chmod(orb, 0o700)
    assert.equal(await findDockerExecutable({ PATH: '' }, 'darwin', home), orb)
    // 非 macOS 平台不查找这两个目录
    const linux = await findDockerExecutable({ PATH: '' }, 'linux', home).catch((error: Error) => error)
    assert.ok(linux instanceof Error || (linux !== orb && linux !== rd))
  } finally { await fs.rm(home, { recursive: true, force: true }) }
})
test('命令发现仅选择存在的可执行文件，不接受 PATH 中的相对目录', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docker-locate-'))
  try {
    const executable = path.join(dir, process.platform === 'win32' ? 'docker.exe' : 'docker')
    await fs.writeFile(executable, 'fixture'); await fs.chmod(executable, 0o700)
    assert.equal(await findDockerExecutable({ PATH: `.${path.delimiter}${dir}` }, process.platform, dir), executable)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})
test('宿主 Docker 错误保留结构化 hostCode 并经 toLocalizedPublicError 输出中英双语提示', async () => {
  // 1. 未安装 Docker CLI（findDockerExecutable 按 Windows / macOS 区分引导文案，及 ENOENT）
  const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'docker-empty-'))
  try {
    const missingWinErr = await findDockerExecutable({ PATH: '' }, 'win32', emptyDir).catch((e: unknown) => e)
    assert.ok(missingWinErr instanceof ZToolsError)
    assert.equal(missingWinErr.code, errorCodes.nativeHostUnavailable)
    assert.equal(missingWinErr.details?.hostCode, dockerErrorCodes.cliNotFound)
    const zhCliWin = toLocalizedPublicError(missingWinErr, 'zh-CN')
    const enCliWin = toLocalizedPublicError(missingWinErr, 'en-US')
    assert.equal(zhCliWin.details?.hostCode, dockerErrorCodes.cliNotFound)
    assert.match(zhCliWin.message, /当前设备未安装 Docker.*WSL 2/)
    assert.doesNotMatch(zhCliWin.message, /Colima|OrbStack/)
    assert.match(enCliWin.message, /Docker is not installed on this device.*WSL 2/)
    assert.doesNotMatch(enCliWin.message, /Colima|OrbStack/)

    const missingMacErr = await findDockerExecutable({ PATH: '' }, 'darwin', emptyDir).catch((e: unknown) => e)
    assert.ok(missingMacErr instanceof ZToolsError)
    assert.match(toLocalizedPublicError(missingMacErr, 'zh-CN').message, /Colima.*OrbStack/)
    assert.match(toLocalizedPublicError(missingMacErr, 'en-US').message, /Colima, OrbStack/)

    const enoentErr = await runDockerCommand('/not-present-ztools-docker/docker', [], signal(), {}).catch((e: unknown) => e)
    assert.ok(enoentErr instanceof ZToolsError)
    assert.equal(enoentErr.details?.hostCode, dockerErrorCodes.cliNotFound)
  } finally { await fs.rm(emptyDir, { recursive: true, force: true }) }

  // 2. Windows 管道未就绪与 Daemon 未启动
  const pipeErr = await runDockerCommand(
    process.execPath,
    ['-e', 'process.stderr.write("error during connect: open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.");process.exit(1)'],
    signal(),
    {}
  ).catch((e: unknown) => e)
  assert.ok(pipeErr instanceof ZToolsError)
  assert.equal(pipeErr.details?.hostCode, dockerErrorCodes.daemonOffline)
  assert.match(toLocalizedPublicError(pipeErr, 'zh-CN').message, /Docker 服务未启动/)
  assert.match(toLocalizedPublicError(pipeErr, 'en-US').message, /Docker engine is not running/)

  // 3. 权限不足
  const permErr = await runDockerCommand(
    process.execPath,
    ['-e', 'process.stderr.write("Got permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock");process.exit(1)'],
    signal(),
    {}
  ).catch((e: unknown) => e)
  assert.ok(permErr instanceof ZToolsError)
  assert.equal(permErr.code, errorCodes.permissionDenied)
  assert.equal(permErr.details?.hostCode, dockerErrorCodes.permissionDenied)
  assert.match(toLocalizedPublicError(permErr, 'zh-CN').message, /权限不足/)
  assert.match(toLocalizedPublicError(permErr, 'en-US').message, /Permission denied/)

  // 4. 远程上下文拒绝携带 context 元数据
  const remoteCli = new DockerCli(runDockerCommand, async () => process.execPath, { DOCKER_HOST: 'tcp://remote.invalid' }, 'darwin')
  const remoteErr = await remoteCli.connect(signal()).catch((e: unknown) => e)
  assert.ok(remoteErr instanceof ZToolsError)
  assert.equal(remoteErr.code, errorCodes.notSupported)
  assert.equal(remoteErr.details?.hostCode, dockerErrorCodes.remoteContext)
  assert.equal(toLocalizedPublicError(remoteErr, 'zh-CN').details?.context, 'DOCKER_HOST')
  assert.match(toLocalizedPublicError(remoteErr, 'zh-CN').message, /DOCKER_HOST.*不是本机连接/)
  assert.match(toLocalizedPublicError(remoteErr, 'en-US').message, /DOCKER_HOST.*not a local connection/)

  // 5. DockerManagerService.handle 不抹平结构化 ZToolsError
  const missingSvc = new DockerManagerService(new DockerCli(undefined, async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'docker-svc-empty-'))
    try { return await findDockerExecutable({ PATH: '' }, 'linux', empty) }
    finally { await fs.rm(empty, { recursive: true, force: true }) }
  }))
  const svcErr = await missingSvc.handle({ action: 'list' }, caller, signal()).catch((e: unknown) => e)
  await missingSvc.stop()
  assert.ok(svcErr instanceof ZToolsError)
  assert.equal(svcErr.code, errorCodes.nativeHostUnavailable)
  assert.equal(svcErr.details?.hostCode, dockerErrorCodes.cliNotFound)
})
