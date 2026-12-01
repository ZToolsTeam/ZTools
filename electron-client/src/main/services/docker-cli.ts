import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dockerErrorCodes, dockerRecord, type DockerHostErrorCode } from '../../contracts/docker-manager.js'
import { errorCodes, ZToolsError, type ZToolsErrorCode } from '../../contracts/errors.js'
export interface DockerOutput { stdout: string; stderr: string }
export type DockerCommand = (file: string, args: readonly string[], signal: AbortSignal, env: NodeJS.ProcessEnv, timeoutMs?: number) => Promise<DockerOutput>

const DAEMON_PERMISSION_DENIED_PATTERN =
  /(?:got\s+)?permission denied while trying to connect|access is denied.*(?:pipe|docker)|permission denied.*(?:docker\.sock|docker_engine|dockerDesktopLinuxEngine)/i

const DAEMON_OFFLINE_PATTERN =
  /cannot connect to the docker daemon|failed to connect to the docker API|is the docker daemon running\??|open \/\/\.\/pipe\/(?:docker_engine|dockerDesktopLinuxEngine)|dial unix .*docker\.sock.*(?:no such file or directory|connection refused)|error during connect[\s\S]*(?:cannot find the file specified|no such file or directory|connection refused|pipe\/docker|docker\.sock|dockerDesktopLinuxEngine|docker_engine)/i

function cliNotFoundI18nKey(platform: string): string {
  if (platform === 'win32') return 'dockerManager.error.cliNotFoundWin'
  if (platform === 'darwin') return 'dockerManager.error.cliNotFoundMac'
  return 'dockerManager.error.cliNotFound'
}

function daemonOfflineI18nKey(platform: string): string {
  if (platform === 'win32') return 'dockerManager.error.daemonOfflineWin'
  if (platform === 'darwin') return 'dockerManager.error.daemonOfflineMac'
  return 'dockerManager.error.daemonOffline'
}

function permissionDeniedI18nKey(platform: string): string {
  return platform === 'win32'
    ? 'dockerManager.error.permissionDeniedWin'
    : 'dockerManager.error.permissionDenied'
}

export function createDockerError(
  code: ZToolsErrorCode,
  hostCode: DockerHostErrorCode,
  fallbackMessage: string,
  i18nKey: string,
  i18nParams?: Readonly<Record<string, string | number>>,
  publicExtra?: Readonly<Record<string, string | number | boolean>>
): ZToolsError {
  return new ZToolsError(code, fallbackMessage, {
    hostCode,
    i18nKey,
    ...(i18nParams ? { i18nParams } : {}),
    public: {
      hostCode,
      ...(publicExtra ?? {})
    }
  })
}

export const runDockerCommand: DockerCommand = (file, args, signal, env, timeoutMs = 15000) => new Promise((resolve, reject) => {
  if (signal.aborted) {
    reject(createDockerError(
      errorCodes.cancelled,
      dockerErrorCodes.cancelled,
      'Docker request was cancelled; please refresh to verify the operation result',
      'dockerManager.error.cancelled'
    ))
    return
  }
  const child = spawn(file, [...args], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
  const stdout: Buffer[] = [], stderr: Buffer[] = []
  let size = 0, failure: Error | undefined
  let settled = false
  const cleanup = () => {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
  const fail = (err: Error) => {
    if (settled) return
    settled = true
    cleanup()
    reject(err)
  }
  const succeed = (result: DockerOutput) => {
    if (settled) return
    settled = true
    cleanup()
    resolve(result)
  }
  const abort = () => {
    failure ??= createDockerError(
      errorCodes.cancelled,
      dockerErrorCodes.cancelled,
      'Docker request was cancelled; please refresh to verify the operation result',
      'dockerManager.error.cancelled'
    )
    child.kill('SIGKILL')
  }
  const timer = setTimeout(() => {
    failure ??= createDockerError(
      errorCodes.requestTimeout,
      dockerErrorCodes.timeout,
      'Docker request timed out; please refresh to verify the operation result',
      'dockerManager.error.timeout'
    )
    child.kill('SIGKILL')
  }, timeoutMs)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  const receive = (chunks: Buffer[], chunk: Buffer) => {
    size += chunk.length
    if (size > 4 * 1024 * 1024) {
      failure ??= createDockerError(
        errorCodes.responseTooLarge,
        dockerErrorCodes.outputTooLarge,
        'Docker output exceeded 4 MiB; please narrow the operation scope',
        'dockerManager.error.outputTooLarge'
      )
      child.kill('SIGKILL')
      return
    }
    chunks.push(chunk)
  }
  child.stdout.on('data', chunk => receive(stdout, chunk)); child.stderr.on('data', chunk => receive(stderr, chunk))
  child.once('error', error => {
    // CLI 启动失败（如 ENOENT）可能不触发 close，必须立即清理定时器并 reject
    const errno = (error as NodeJS.ErrnoException).code
    if (errno === 'ENOENT') {
      failure ??= createDockerError(
        errorCodes.nativeHostUnavailable,
        dockerErrorCodes.cliNotFound,
        'Docker CLI not found. Please install and start Docker Desktop and retry',
        cliNotFoundI18nKey(process.platform)
      )
    } else if (errno === 'EACCES' || errno === 'EPERM') {
      failure ??= createDockerError(
        errorCodes.permissionDenied,
        dockerErrorCodes.permissionDenied,
        'Permission denied when executing Docker CLI. Please check your permissions and retry',
        permissionDeniedI18nKey(process.platform)
      )
    } else {
      failure ??= error
    }
    fail(failure)
  })
  child.once('close', (code, exitSignal) => {
    const result = { stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }
    if (failure) fail(failure)
    else if (code !== 0 || exitSignal) {
      const reason = result.stderr.trim()
      if (DAEMON_PERMISSION_DENIED_PATTERN.test(reason)) {
        fail(createDockerError(
          errorCodes.permissionDenied,
          dockerErrorCodes.permissionDenied,
          'Permission denied while connecting to local Docker daemon. Please check your Docker group or access permissions and click Refresh',
          permissionDeniedI18nKey(process.platform)
        ))
      } else if (DAEMON_OFFLINE_PATTERN.test(reason)) {
        fail(createDockerError(
          errorCodes.nativeHostError,
          dockerErrorCodes.daemonOffline,
          'Unable to connect to local Docker daemon. Please start your local Docker engine and click Refresh',
          daemonOfflineI18nKey(process.platform)
        ))
      } else {
        const detail = reason.slice(0, 1500) || String(exitSignal || code)
        fail(createDockerError(
          errorCodes.nativeHostError,
          dockerErrorCodes.commandFailed,
          `Docker command failed: ${detail}`,
          'dockerManager.error.commandFailed',
          { detail }
        ))
      }
    }
    else succeed(result)
  })
})
export async function findDockerExecutable(env = process.env, platform = process.platform, home = os.homedir()): Promise<string> {
  const name = platform === 'win32' ? 'docker.exe' : 'docker'
  const directories = (env.PATH || '').split(path.delimiter).filter(p => p && path.isAbsolute(p))
  const candidates = [...directories.map(p => path.join(p, name)), path.join(home, '.docker', 'bin', name)]
  // OrbStack 的 CLI 默认装在 ~/.orbstack/bin，Rancher Desktop 装在 ~/.rd/bin；从 Finder / 程序坞启动时 PATH 不含这些目录。
  // 候选路径一律经 X_OK + stat().isFile() 校验，只接受（链接最终指向的）普通可执行文件
  if (platform === 'darwin') candidates.push(path.join(home, '.orbstack', 'bin', name), path.join(home, '.rd', 'bin', name), '/Applications/Docker.app/Contents/Resources/bin/docker', '/Applications/OrbStack.app/Contents/MacOS/xbin/docker', '/opt/homebrew/bin/docker', '/usr/local/bin/docker')
  if (platform === 'win32' && env.ProgramFiles) candidates.push(path.join(env.ProgramFiles, 'Docker', 'Docker', 'resources', 'bin', name))
  for (const file of new Set(candidates)) {
    try { await fs.access(file, constants.X_OK); if ((await fs.stat(file)).isFile()) return file }
    catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(String((error as NodeJS.ErrnoException).code))) throw error }
  }
  throw createDockerError(
    errorCodes.nativeHostUnavailable,
    dockerErrorCodes.cliNotFound,
    'Docker CLI not found. Please install and start Docker Desktop and retry',
    cliNotFoundI18nKey(platform)
  )
}
export interface DockerConnection { executable: string; endpoint: string; context: string }
export class DockerCli {
  constructor(private readonly command: DockerCommand = runDockerCommand, private readonly locate = findDockerExecutable, private readonly environment = process.env, private readonly platform = process.platform) {}
  #env(pinned = false) {
    const env: NodeJS.ProcessEnv = { ...this.environment, LANG: 'C', LC_ALL: 'C' }
    if (pinned) for (const name of ['DOCKER_CONTEXT', 'DOCKER_HOST', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH']) delete env[name]
    return env
  }
  async connect(signal: AbortSignal): Promise<DockerConnection> {
    const executable = await this.locate(), env = this.#env()
    let endpoint = env.DOCKER_HOST, context = 'DOCKER_HOST'
    if (!endpoint || env.DOCKER_CONTEXT) {
      context = (await this.command(executable, ['context', 'show'], signal, env)).stdout.trim()
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(context)) {
        throw createDockerError(
          errorCodes.nativeHostError,
          dockerErrorCodes.invalidContext,
          'Current Docker context is invalid',
          'dockerManager.error.invalidContext'
        )
      }
      const raw: unknown = JSON.parse((await this.command(executable, ['context', 'inspect', context], signal, env)).stdout)
      if (!Array.isArray(raw) || raw.length !== 1 || !dockerRecord(raw[0]) || !dockerRecord(raw[0].Endpoints) || !dockerRecord(raw[0].Endpoints.docker) || typeof raw[0].Endpoints.docker.Host !== 'string') {
        throw createDockerError(
          errorCodes.nativeHostError,
          dockerErrorCodes.contextEndpointUnavailable,
          'Unable to read Docker context endpoint',
          'dockerManager.error.contextEndpointUnavailable'
        )
      }
      endpoint = raw[0].Endpoints.docker.Host
    }
    const localUnix = endpoint.startsWith('unix:///') && !/[\r\n\0]/.test(endpoint) && path.posix.isAbsolute(endpoint.slice(7))
    const localPipe = this.platform === 'win32' && /^npipe:\/\/\/\/\.\/pipe\/[a-zA-Z0-9_.-]+$/.test(endpoint)
    if (!localUnix && !localPipe) {
      throw createDockerError(
        errorCodes.notSupported,
        dockerErrorCodes.remoteContext,
        `Current Docker context ${context} is not a local connection; please switch to a local context in Docker and refresh`,
        'dockerManager.error.remoteContext',
        { context },
        { context }
      )
    }
    return { executable, endpoint, context }
  }
  run(connection: DockerConnection, args: readonly string[], signal: AbortSignal, timeoutMs?: number) {
    return this.command(connection.executable, ['--host', connection.endpoint, ...args], signal, this.#env(true), timeoutMs)
  }
}
