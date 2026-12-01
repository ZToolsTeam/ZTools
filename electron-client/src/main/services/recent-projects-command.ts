import { spawn } from 'node:child_process'

/** 等待 close 后才完成，取消和超时均先终止辅助进程；启动 error 立即清理并 reject，防止挂起。 */
export function runProjectCommand(file: string, args: string[], signal: AbortSignal, timeoutMs: number, env = process.env): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
    let failure: Error | undefined, force: NodeJS.Timeout | undefined, size = 0
    let settled = false
    const output: Buffer[] = [], errors: Buffer[] = []
    const cleanup = () => {
      clearTimeout(timeout)
      if (force) clearTimeout(force)
      signal.removeEventListener('abort', abort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const succeed = (text: string) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(text)
    }
    const end = (reason: Error) => {
      failure ??= reason
      if (force) return
      child.kill('SIGTERM')
      force = setTimeout(() => { child.kill('SIGKILL') }, 300)
    }
    const abort = () => end(new Error('Open request cancelled; check if the editor window has already started'))
    const timeout = setTimeout(() => end(new Error('Open request timed out; check if the editor has already started')), timeoutMs)
    const read = (list: Buffer[], chunk: Buffer) => {
      size += chunk.length
      if (size > 65536) end(new Error('Editor helper process output exceeded limit'))
      else list.push(chunk)
    }
    child.stdout.on('data', chunk => read(output, chunk)); child.stderr.on('data', chunk => read(errors, chunk))
    child.once('error', error => {
      // 可执行文件启动失败（如 ENOENT）可能不触发 close，必须立即清理定时器并 reject
      failure ??= error
      fail(failure)
    })
    child.once('close', (code, exitSignal) => {
      if (failure) fail(failure)
      else if (code !== 0 || exitSignal) fail(new Error(`System open command failed: ${Buffer.concat(errors).toString('utf8').trim().slice(0, 1500) || exitSignal || code}`))
      else succeed(Buffer.concat(output).toString('utf8'))
    })
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
  })
}
