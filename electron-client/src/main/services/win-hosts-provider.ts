import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { HOSTS_MAX_BYTES, hostsRecord, type HostsSnapshot } from '../../contracts/hosts-manager.js'
import { hostsRevision, type HostsProvider } from './hosts-provider.js'
import type { HostsBackup } from './hosts-backups.js'
import {
  PRIVILEGED_WRITE_ERROR_CODES,
  type PrivilegedWriteService
} from './privileged-write-service.js'

export type WinCommandRunner = (file: string, args: string[], signal: AbortSignal, timeoutMs?: number) => Promise<string>

export interface WinHostsProviderOptions {
  privilegedWrite?: PrivilegedWriteService | null
  hostsPath?: string
  runCommand?: WinCommandRunner
}

export function defaultWindowsHostsPath(): string {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  return path.join(systemRoot, 'System32', 'drivers', 'etc', 'hosts')
}

export async function runWindowsCommand(
  file: string,
  args: string[],
  signal: AbortSignal,
  timeoutMs = 15_000
): Promise<string> {
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    // 由 execFile 回调统一收口，避免与 child.once('close') 产生竞态
    execFile(
      file,
      args,
      { encoding: 'utf8', timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (signal.aborted) {
          reject(signal.reason ?? new Error('Windows command aborted'))
          return
        }
        const stdoutText = stdout ?? ''
        if (error) {
          const detail = (stderr || stdoutText).trim().slice(0, 600)
          reject(new Error(detail ? `${error.message}: ${detail}` : error.message))
          return
        }
        resolve(stdoutText)
      }
    )
  })
}

/** 读取 Windows 系统 hosts 原文并完整保留换行符（含 CRLF） */
export async function readWinHostsFile(file: string, signal: AbortSignal): Promise<HostsSnapshot> {
  signal.throwIfAborted()
  const lstat = await fs.lstat(file)
  if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size > HOSTS_MAX_BYTES) {
    throw new Error('System hosts file is not a regular file or exceeds 1 MiB')
  }
  const bytes = await fs.readFile(file)
  const after = await fs.lstat(file)
  if (bytes.length > HOSTS_MAX_BYTES || lstat.mtimeMs !== after.mtimeMs || lstat.size !== after.size) {
    throw new Error('System hosts file changed while reading; please retry')
  }
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  if (content.includes('\0')) {
    throw new Error('System hosts file contains binary NUL bytes; read aborted')
  }
  signal.throwIfAborted()
  return {
    content,
    identity: `${after.dev}:${after.ino}:${after.birthtimeMs}`,
    revision: hostsRevision(content),
    path: file
  }
}

function isAccessDeniedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM'
}

/**
 * Windows 系统 Hosts 提供者：
 * - 读取保留原文 CRLF 换行符；
 * - 写入优先经由 ZToolsService 受控提权原语，否则在当前进程有管理员权限时执行写前备份 + 原子替换；
 * - 写入后立即逐字节读回核验，命中 Microsoft Defender HostsFileHijack 拦截/还原时明确抛错；
 * - flush 执行 ipconfig /flushdns。
 */
export class WinHostsProvider implements HostsProvider {
  readonly #privilegedWrite: PrivilegedWriteService | null
  readonly #hostsPath: string
  readonly #runCommand: WinCommandRunner

  constructor(options: WinHostsProviderOptions = {}) {
    this.#privilegedWrite = options.privilegedWrite ?? null
    this.#hostsPath = options.hostsPath ?? defaultWindowsHostsPath()
    this.#runCommand = options.runCommand ?? runWindowsCommand
  }

  read(signal: AbortSignal): Promise<HostsSnapshot> {
    return readWinHostsFile(this.#hostsPath, signal)
  }

  async write(before: HostsSnapshot, content: string, signal: AbortSignal): Promise<{ recoveryPath: string }> {
    signal.throwIfAborted()
    if (content.includes('\0') || Buffer.byteLength(content, 'utf8') > HOSTS_MAX_BYTES) {
      throw new Error('Hosts content contains invalid characters or exceeds 1 MiB')
    }

    const current = await this.read(signal)
    if (current.revision !== before.revision || current.content !== before.content) {
      throw new Error('System hosts file was modified by another program; reload and try again')
    }

    let recoveryPath = `${this.#hostsPath}.ztools.bak`

    if (this.#privilegedWrite && this.#privilegedWrite.isServiceReady()) {
      const receipt = await this.#privilegedWrite.writeHosts({
        pluginId: 'hosts-switcher',
        content,
        expectedPath: this.#hostsPath
      })
      if (receipt.backupPath) {
        recoveryPath = receipt.backupPath
      }
    } else {
      await this.#writeDirectAtomic(content, recoveryPath, signal)
    }

    // 写后立即逐字节读回核验：若被 Microsoft Defender HostsFileHijack 拦截或还原，立即 Fail-Fast
    const verifiedBytes = await fs.readFile(this.#hostsPath)
    const expectedBytes = Buffer.from(content, 'utf8')
    if (!verifiedBytes.equals(expectedBytes)) {
      throw new Error(
        `${PRIVILEGED_WRITE_ERROR_CODES.hostsVerifyMismatch}: System hosts content mismatch immediately after write ` +
        '(possibly blocked or reverted by Microsoft Defender HostsFileHijack or security software); ' +
        `backup preserved at ${recoveryPath}`
      )
    }

    return { recoveryPath }
  }

  async flush(signal: AbortSignal): Promise<void> {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    const ipconfig = path.join(systemRoot, 'System32', 'ipconfig.exe')
    await this.#runCommand(ipconfig, ['/flushdns'], signal, 10_000)
  }

  async #writeDirectAtomic(content: string, backupPath: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const tempPath = `${this.#hostsPath}.ztools.${process.pid}.${Date.now()}.tmp`
    try {
      await fs.copyFile(this.#hostsPath, backupPath)
      const handle = await fs.open(tempPath, 'w')
      try {
        await handle.writeFile(content, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await fs.rename(tempPath, this.#hostsPath)
    } catch (error) {
      await fs.unlink(tempPath).catch((unlinkErr: NodeJS.ErrnoException) => {
        if (unlinkErr.code !== 'ENOENT') {
          console.warn('[win-hosts] 清理临时 hosts 文件失败:', unlinkErr.message)
        }
      })
      if (isAccessDeniedError(error)) {
        throw new Error(
          `${PRIVILEGED_WRITE_ERROR_CODES.adminRequired}: ${PRIVILEGED_WRITE_ERROR_CODES.unavailable}; ` +
          'cannot write system hosts without ZTools privileged service or administrator elevation'
        )
      }
      throw error
    }
  }
}

/**
 * Windows 兼容的 Hosts 备份存储（接口与 HostsBackups 完全一致）：
 * 规避 POSIX stat.mode 0o077 / 目录 fs.open 限制，保留 symlink 检查与 SHA-256 完整性校验。
 */
export class WinHostsBackups {
  constructor(private readonly directory: string) {}

  async #ensure(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true })
    const stat = await fs.lstat(this.directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Hosts backup directory is invalid or is a symbolic link')
    }
  }

  async load(id: string): Promise<HostsBackup> {
    await this.#ensure()
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid hosts backup ID')
    const file = path.join(this.directory, `${id}.json`)
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * HOSTS_MAX_BYTES) {
      throw new Error('Hosts backup file is invalid or too large')
    }
    const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
    if (
      !hostsRecord(value) ||
      value.id !== id ||
      typeof value.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(value.createdAt)) ||
      typeof value.before !== 'string' ||
      typeof value.after !== 'string' ||
      Buffer.byteLength(value.before) > HOSTS_MAX_BYTES ||
      Buffer.byteLength(value.after) > HOSTS_MAX_BYTES ||
      value.checksum !== hostsRevision(JSON.stringify([value.id, value.createdAt, value.before, value.after]))
    ) {
      throw new Error('Hosts backup checksum verification failed; original file was not modified')
    }
    return value as unknown as HostsBackup
  }

  async list(): Promise<Array<{ id: string; createdAt: string }>> {
    await this.#ensure()
    const files = (await fs.readdir(this.directory)).filter((v) => v.endsWith('.json'))
    if (files.length > 4096) throw new Error('Too many hosts backups; archive existing backups first')
    const records: Array<{ id: string; createdAt: string }> = []
    for (const file of files) {
      const { id, createdAt } = await this.load(file.slice(0, -5))
      records.push({ id, createdAt })
    }
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async save(before: string, after: string): Promise<HostsBackup> {
    await this.#ensure()
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    const value: HostsBackup = {
      id,
      createdAt,
      before,
      after,
      checksum: hostsRevision(JSON.stringify([id, createdAt, before, after]))
    }
    const file = path.join(this.directory, `${id}.json`)
    const temp = path.join(this.directory, `${id}.tmp`)
    const handle = await fs.open(temp, 'wx')
    try {
      await handle.writeFile(JSON.stringify(value), 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(temp, file)
    return this.load(id)
  }
}
