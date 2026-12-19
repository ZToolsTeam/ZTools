import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { dockerErrorCodes } from '../../src/contracts/docker-manager.js'
import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import { runBoundedProcess } from '../../src/main/services/bounded-process.js'
import { runDnsWriteCommand } from '../../src/main/services/dns-write-command.js'
import { runDockerCommand } from '../../src/main/services/docker-cli.js'
import { runPowerShell } from '../../src/main/services/host-plugins/shared-utils.js'
import { runProjectCommand } from '../../src/main/services/recent-projects-command.js'
import { ScriptCommandsService } from '../../src/main/services/script-commands-service.js'

const NON_EXISTENT_EXE = path.join(
  os.tmpdir(),
  `ztools-nonexistent-binary-${process.pid}-${Date.now()}${process.platform === 'win32' ? '.exe' : ''}`
)

test('bounded-process 启动不存在的可执行文件（ENOENT）必须立即 reject 而不挂起', async () => {
  const controller = new AbortController()
  const startedAt = Date.now()
  await assert.rejects(
    runBoundedProcess(NON_EXISTENT_EXE, ['--version'], controller.signal, {
      timeoutMs: 15_000,
      label: 'MissingTool'
    }),
    /failed to start/i
  )
  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs < 3_000, `ENOENT 应立即返回，实际耗时 ${elapsedMs}ms`)
})

test('dns/docker/recent-projects 子进程封装在 ENOENT 时必须立即 reject 而不挂起', async () => {
  const controller = new AbortController()
  const startedAt = Date.now()

  await Promise.all([
    assert.rejects(
      runDnsWriteCommand(NON_EXISTENT_EXE, [], controller.signal, 15_000),
      (err: unknown) => err instanceof Error && ((err as NodeJS.ErrnoException).code === 'ENOENT' || /ENOENT/i.test(err.message))
    ),
    assert.rejects(
      runDockerCommand(NON_EXISTENT_EXE, [], controller.signal, process.env, 15_000),
      (err: unknown) => err instanceof ZToolsError && err.code === errorCodes.nativeHostUnavailable &&
        err.details?.hostCode === dockerErrorCodes.cliNotFound
    ),
    assert.rejects(
      runProjectCommand(NON_EXISTENT_EXE, [], controller.signal, 15_000),
      (err: unknown) => err instanceof Error && ((err as NodeJS.ErrnoException).code === 'ENOENT' || /ENOENT/i.test(err.message))
    )
  ])

  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs < 3_000, `三处 ENOENT 均应立即返回，实际耗时 ${elapsedMs}ms`)
})

test(
  'shared-utils.runPowerShell 在 Windows 上执行 Base64 > 45,000 字符的超长脚本不触发 ENAMETOOLONG',
  { skip: process.platform !== 'win32' },
  async () => {
    // 构造 UTF-16LE Base64 编码后超过 45,000 字符的合法 PowerShell 脚本（远超 Windows 32767 命令行上限）
    const paddingComment = '# ' + 'A'.repeat(20_000)
    const script = `${paddingComment}\nWrite-Output 'LONG_PS_OK_45K'\n`
    const encodedBase64Length = Buffer.from(script, 'utf16le').toString('base64').length
    assert.ok(
      encodedBase64Length > 45_000,
      `预期 Base64 长度 > 45000，实际为 ${encodedBase64Length}`
    )

    const output = await runPowerShell(script, 20_000)
    assert.equal(output, 'LONG_PS_OK_45K')
  }
)

test('script-commands-service 生成含反斜杠与换行符标题的 node 脚本可经 vm.Script 编译且无注释逃逸', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-script-escape-'))
  try {
    const service = new ScriptCommandsService({ dataRoot: tempRoot })
    const maliciousTitle = 'demo\\ a\nb; process.exit(99)//'
    const maliciousPackage = 'Pkg\r\nprocess.exit(88)'
    const maliciousDescription = 'Desc\u2028process.exit(77)\u2029tail'

    const created = await service.createScriptCommand({
      title: maliciousTitle,
      template: 'node',
      mode: 'compact',
      packageName: maliciousPackage,
      description: maliciousDescription
    })

    assert.equal(created.success, true)
    assert.ok(created.scriptPath.endsWith('.mjs'))

    const source = await fs.readFile(created.scriptPath, 'utf8')
    const lines = source.split('\n')

    // 所有头部元数据行均须以 // 开头，绝不能因换行符或 Unicode 行分隔符逃逸成可执行语句
    const titleLine = lines.find((line) => line.startsWith('// @raycast.title '))
    const packageLine = lines.find((line) => line.startsWith('// @raycast.packageName '))
    const descLine = lines.find((line) => line.startsWith('// @raycast.description '))
    assert.ok(titleLine && !/[\r\n\u2028\u2029]/.test(titleLine))
    assert.ok(packageLine && !/[\r\n\u2028\u2029]/.test(packageLine))
    assert.ok(descLine && !/[\r\n\u2028\u2029]/.test(descLine))

    // 非注释、非空行只允许存在唯一一条合法的 console.log(...) 示例语句
    const executableLines = lines.filter((line) => {
      const trimmed = line.trim()
      return trimmed.length > 0 && !trimmed.startsWith('#!') && !trimmed.startsWith('//')
    })
    assert.equal(executableLines.length, 1, `存在疑似注释逃逸的可执行行: ${JSON.stringify(executableLines)}`)
    assert.ok(executableLines[0]!.startsWith('console.log('))

    // 生成的完整 .mjs 源码必须能通过 V8 vm.Script 语法编译（无未闭合引号/转义破坏）
    assert.doesNotThrow(() => {
      new vm.Script(source, { filename: created.scriptPath })
    })
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
