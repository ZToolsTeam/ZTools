import { spawn } from 'node:child_process'
import type { DnsCommand } from './dns-network-provider.js'
export class DnsWriteOutcomeUnknownError extends Error {
  constructor() { super('DNS helper did not exit after cancellation; system write outcome is unconfirmed') }
}

/** 原生组件在预提交阶段响应 SIGTERM，提交后完成应用/恢复；宿主必须等 close 后才能判断结果。 */
export const runDnsWriteCommand = (file: string, args: readonly string[], signal: AbortSignal, timeoutMs = 90000, graceMs = 10000): ReturnType<DnsCommand> => new Promise((resolve, reject) => {
  signal.throwIfAborted()
  const child = spawn(file, [...args], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LANG: 'C', LC_ALL: 'C' } })
  const stdout: Buffer[] = [], stderr: Buffer[] = []
  let size = 0, failure: Error | undefined
  let forced: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const cleanup = () => {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    if (forced) clearTimeout(forced)
  }
  const fail = (err: Error) => {
    if (settled) return
    settled = true
    cleanup()
    reject(err)
  }
  const succeed = (out: string) => {
    if (settled) return
    settled = true
    cleanup()
    resolve(out)
  }
  const terminate = (reason: Error) => {
    failure ??= reason; child.kill('SIGTERM')
    forced ??= setTimeout(() => { failure = new DnsWriteOutcomeUnknownError(); child.kill('SIGKILL') }, graceMs)
  }
  const abort = () => terminate(new Error('DNS write request cancelled'))
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  const timer = setTimeout(() => terminate(new Error('DNS system authorization or write timed out')), timeoutMs)
  const collect = (chunks: Buffer[], data: Buffer) => {
    size += data.length
    if (size > 128 * 1024) terminate(new Error('DNS helper response exceeded size limit'))
    else chunks.push(data)
  }
  child.stdout.on('data', data => collect(stdout, data)); child.stderr.on('data', data => collect(stderr, data))
  child.once('error', error => {
    // 辅助进程启动失败（如 ENOENT）可能不触发 close，必须立即清理定时器并 reject
    failure ??= error
    fail(failure)
  })
  child.once('close', (code, exitSignal) => {
    const errorText = Buffer.concat(stderr).toString('utf8').trim()
    // 提交阶段收到取消后，组件仍可能成功完成事务；以实际退出结果为准。
    if (code === 3 && !exitSignal) fail(failure || new Error('DNS request was cancelled before commit'))
    else if (code !== 0 || exitSignal || errorText || size > 128 * 1024) fail(child.pid ? new DnsWriteOutcomeUnknownError() : failure || new Error('DNS helper failed to start'))
    else succeed(Buffer.concat(stdout).toString('utf8'))
  })
})
