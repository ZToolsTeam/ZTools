import { spawn } from 'node:child_process'
import path from 'node:path'

/**
 * Windows PowerShell 受控执行封装：
 * 经 UTF-8 stdin 传入任意长度脚本并由短引导 ScriptBlock 执行，
 * 避免 Windows 32767 字符命令行长度限制、转义注入及 stdout/stderr 无界缓冲风险。
 */

/** 固定短引导脚本：经 UTF-8 stdin 接收任意长度脚本并通过 ScriptBlock 执行 */
const STDIN_PS_BOOTSTRAP_ENCODED = Buffer.from(
  '$utf8 = New-Object System.Text.UTF8Encoding $false; ' +
    '[Console]::InputEncoding = $utf8; ' +
    '[Console]::OutputEncoding = $utf8; ' +
    '$code = [Console]::In.ReadToEnd(); ' +
    '& ([ScriptBlock]::Create($code))',
  'utf16le'
).toString('base64')

export interface RunWinProcessStdinOptions {
  /** 执行超时（毫秒），默认 20_000 */
  readonly timeoutMs?: number
  /** stdout / stderr 各自允许的最大字节上限，默认 12 MiB */
  readonly maxBufferBytes?: number
  /** 报错信息中的进程名称标签 */
  readonly label?: string
  /** 是否对超时定时器调用 unref */
  readonly unrefTimer?: boolean
}

export type RunWinPowerShellStdinOptions = Pick<RunWinProcessStdinOptions, 'timeoutMs' | 'maxBufferBytes'>

/**
 * 通用 Windows 受控子进程 UTF-8 stdin 执行封装：
 * 完整支持 AbortSignal 取消、超时终止、stdout/stderr 缓冲区上限保护与非零退出码收口。
 */
export async function runWinProcessStdin(
  executable: string,
  args: readonly string[],
  stdinText: string,
  signal?: AbortSignal,
  options: RunWinProcessStdinOptions = {}
): Promise<string> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`${options.label ?? 'Process'} execution aborted`)
  }
  const timeoutMs = options.timeoutMs ?? 20_000
  const maxBufferBytes = options.maxBufferBytes ?? 12 * 1024 * 1024
  const label = options.label ?? path.win32.basename(executable)

  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, [...args], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let killReason: Error | null = null

    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const succeed = (out: string): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(out)
    }

    const terminateWith = (err: Error): void => {
      if (!killReason) killReason = err
      if (child.exitCode === null && !child.killed) {
        child.kill()
      }
      fail(err)
    }

    const onAbort = (): void => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error(`${label} execution aborted`)
      terminateWith(reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      terminateWith(new Error(`${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    if (options.unrefTimer) {
      timer.unref?.()
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > maxBufferBytes) {
        terminateWith(new Error(`${label} stdout exceeded maxBuffer (${maxBufferBytes} bytes)`))
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength
      if (stderrBytes > maxBufferBytes) {
        terminateWith(new Error(`${label} stderr exceeded maxBuffer (${maxBufferBytes} bytes)`))
        return
      }
      stderrChunks.push(chunk)
    })

    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      // 子进程在读取完 stdin 前提前退出时可能触发 EPIPE/EOF，由 error/close 统一收口
      if (err.code !== 'EPIPE' && err.code !== 'EOF') {
        fail(err)
      }
    })

    child.once('error', (err) => {
      fail(err)
    })

    child.once('close', (code) => {
      if (killReason) {
        fail(killReason)
        return
      }
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8')
      const stderrText = Buffer.concat(stderrChunks).toString('utf8')
      if (code !== 0) {
        const detail = (stderrText || stdoutText).trim().slice(0, 800)
        fail(
          new Error(
            detail
              ? `${label} exited with code ${code ?? 'null'}: ${detail}`
              : `${label} exited with code ${code ?? 'null'}`
          )
        )
        return
      }
      succeed(stdoutText)
    })

    child.stdin.end(stdinText, 'utf8')
  })
}

/**
 * 通过 UTF-8 stdin 向 Windows PowerShell 传递脚本文本并收集 UTF-8 stdout，
 * 完整支持 AbortSignal 取消、超时终止与缓冲区上限保护。
 */
export async function runWinPowerShellStdin(
  script: string,
  signal: AbortSignal,
  options: RunWinPowerShellStdinOptions = {}
): Promise<string> {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const psExe = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return runWinProcessStdin(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', STDIN_PS_BOOTSTRAP_ENCODED],
    script,
    signal,
    {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxBufferBytes !== undefined ? { maxBufferBytes: options.maxBufferBytes } : {}),
      label: 'PowerShell'
    }
  )
}
