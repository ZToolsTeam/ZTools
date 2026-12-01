import { spawn } from 'node:child_process'

export interface CommandResult { code: number; stdout: string; stderr: string }
export interface CommandOptions { input?: Buffer; timeoutMs?: number; graceMs?: number; maxBytes?: number; env?: NodeJS.ProcessEnv; cwd?: string; label?: string }
/** 无 shell；超限或取消后等待 close，调用方决定哪些退出码可接受。 */
export function runBoundedProcess(executable: string, args: string[], signal: AbortSignal, options: CommandOptions = {}): Promise<CommandResult> {
  signal.throwIfAborted()
  const label = options.label ?? 'System command'
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env ?? { ...process.env, LANG: 'C', LC_ALL: 'C' },
      ...(options.cwd ? { cwd: options.cwd } : {})
    })
    const chunks: Buffer[] = [], errors: Buffer[] = []
    let failure: Error | undefined, killTimer: NodeJS.Timeout | undefined, drainTimer: NodeJS.Timeout | undefined, bytes = 0
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timeout)
      if (killTimer) clearTimeout(killTimer)
      if (drainTimer) clearTimeout(drainTimer)
      signal.removeEventListener('abort', abort)
    }
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const succeed = (result: CommandResult): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    function terminate(reason: Error) {
      failure ??= reason
      if (!killTimer) { child.kill('SIGTERM'); killTimer = setTimeout(() => child.kill('SIGKILL'), options.graceMs ?? 300) }
    }
    const abort = () => terminate(new Error(`${label} was cancelled; reload to verify current state if changes started`))
    const timeout = setTimeout(() => terminate(new Error(`${label} timed out; reload to verify current state`)), options.timeoutMs ?? 5000)
    function collect(target: Buffer[], data: Buffer) {
      bytes += data.length
      if (bytes > (options.maxBytes ?? 2 * 1024 * 1024)) terminate(new Error(`${label} output exceeded size limit`))
      else target.push(data)
    }
    child.stdout.on('data', data => collect(chunks, data)); child.stderr.on('data', data => collect(errors, data))
    child.once('error', () => {
      // 可执行文件不存在或启动失败时可能不触发 close，必须立即清理定时器并 reject
      fail(failure ?? new Error(`${label} failed to start; verify the tool is installed`))
    })
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      // 子进程提前退出或无法启动时写入 stdin 会触发 EPIPE/EOF，放行交由 error/close 统一收口
      if (err.code !== 'EPIPE' && err.code !== 'EOF') {
        failure ??= new Error(`${label} stdin pipe closed unexpectedly`)
      }
    })
    child.once('exit', () => {
      // 直接子进程已退出；后代可能仍持有继承的管道，不能无限等待 close。
      drainTimer = setTimeout(() => {
        failure ??= new Error(`${label} exited, but output pipes did not close in time`)
        child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy()
      }, 500)
    })
    child.once('close', (code, exitSignal) => {
      if (failure || exitSignal || code === null) fail(failure ?? new Error(`${label} interrupted`))
      else succeed({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr: Buffer.concat(errors).toString('utf8') })
    })
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
    if (!settled) child.stdin.end(options.input)
  })
}
