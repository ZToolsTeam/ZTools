import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { t } from '../i18n/index.js'

/** 支持进程检测的浏览器标识全集（书签与历史记录共用） */
export type GuardedBrowser =
  | 'chrome'
  | 'edge'
  | 'brave'
  | 'arc'
  | '360se'
  | '360chrome'
  | 'qqbrowser'
  | 'firefox'
  | 'safari'

export type BrowserProcessChecker = (browser: GuardedBrowser, platform: string) => boolean

const WINDOWS_PROCESS_NAMES: Readonly<Record<GuardedBrowser, readonly string[]>> = {
  chrome: ['chrome.exe'],
  edge: ['msedge.exe'],
  brave: ['brave.exe'],
  arc: ['arc.exe'],
  '360se': ['360se.exe'],
  '360chrome': ['360chrome.exe', '360chromex.exe'],
  qqbrowser: ['qqbrowser.exe'],
  firefox: ['firefox.exe'],
  safari: []
}

const MACOS_PROCESS_NAMES: Readonly<Record<GuardedBrowser, readonly string[]>> = {
  chrome: ['Google Chrome'],
  edge: ['Microsoft Edge'],
  brave: ['Brave Browser'],
  arc: ['Arc'],
  '360se': [],
  '360chrome': ['360Chrome'],
  qqbrowser: ['QQBrowser'],
  firefox: ['firefox'],
  safari: ['Safari']
}

function isMissingErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function isSqliteLockError(error: unknown): boolean {
  const errCode = String((error as NodeJS.ErrnoException | undefined)?.code ?? '')
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
  return (
    errCode === 'SQLITE_BUSY' ||
    errCode === 'EBUSY' ||
    msg.includes('database is locked') ||
    msg.includes('database table is locked') ||
    msg.includes('sqlite_busy')
  )
}

/** 检测指定浏览器进程当前是否正在运行（用于防止写回被浏览器内存覆盖或触发数据库锁定） */
export function isBrowserProcessRunning(browser: GuardedBrowser, platform: string = process.platform): boolean {
  if (platform === 'win32') {
    const targets = WINDOWS_PROCESS_NAMES[browser]
    if (!targets || targets.length === 0) return false
    const targetSet = new Set(targets.map((name) => name.toLowerCase()))
    const output = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true
    })
    for (const line of output.split(/\r?\n/)) {
      const match = /^"([^"]+)"/.exec(line.trim())
      if (match && targetSet.has(match[1]!.toLowerCase())) {
        return true
      }
    }
    return false
  }

  if (platform === 'darwin') {
    const targets = MACOS_PROCESS_NAMES[browser]
    if (!targets || targets.length === 0) return false
    for (const procName of targets) {
      try {
        execFileSync('pgrep', ['-x', procName], {
          encoding: 'utf8',
          timeout: 2000,
          stdio: ['ignore', 'ignore', 'ignore']
        })
        return true
      } catch (error) {
        const status = (error as { status?: number } | undefined)?.status
        if (status === 1) continue
        throw error
      }
    }
    return false
  }

  return false
}

/**
 * 方案 A 安全护栏：写入前严格确认目标浏览器未处于运行状态。
 * 若检测到运行中，立即抛错阻断写入并明确提示用户关闭对应浏览器后重试。
 */
export function assertBrowserNotRunning(
  browser: GuardedBrowser,
  browserLabel: string,
  platform: string = process.platform,
  checker: BrowserProcessChecker = isBrowserProcessRunning
): void {
  let running = false
  try {
    running = checker(browser, platform)
  } catch {
    // 极端环境下系统进程查询不可用时不伪造成功，交由后续文件/SQLite 原子锁兜底校验
    running = false
  }
  if (running) {
    throw new ZToolsError(
      errorCodes.databaseLocked,
      t('browserData.error.browserRunning', { browser: browserLabel }),
      {
        hostCode: 'BROWSER_RUNNING',
        i18nKey: 'browserData.error.browserRunning',
        i18nParams: { browser: browserLabel },
        public: { hostCode: 'BROWSER_RUNNING', browser: browserLabel }
      }
    )
  }
}

export function createBrowserDbLockedError(browserLabel: string): ZToolsError {
  return new ZToolsError(
    errorCodes.databaseLocked,
    t('browserData.error.dbLocked', { browser: browserLabel }),
    {
      hostCode: 'BROWSER_DB_LOCKED',
      i18nKey: 'browserData.error.dbLocked',
      i18nParams: { browser: browserLabel },
      public: { hostCode: 'BROWSER_DB_LOCKED', browser: browserLabel }
    }
  )
}

function makeBackupDir(baseTempDir?: string): string {
  const root = baseTempDir ?? os.tmpdir()
  fs.mkdirSync(root, { recursive: true })
  const dir = fs.mkdtempSync(path.join(root, 'ztools-browser-write-'))
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700)
    } catch {
      // mkdtemp 默认已按 0700 创建
    }
  }
  return dir
}

/**
 * 原子替换单个目标文件（含写前临时备份、fsync 落盘、失败自动回滚与临时文件清理）。
 */
export function atomicReplaceWithBackup(
  targetFile: string,
  nextBytes: Buffer,
  browserLabel: string,
  baseTempDir?: string
): void {
  const originalStat = fs.statSync(targetFile)
  if (!originalStat.isFile()) {
    throw new ZToolsError(errorCodes.fileError, 'Target browser data path is not a regular file')
  }

  const backupDir = makeBackupDir(baseTempDir)
  const backupFile = path.join(backupDir, path.basename(targetFile) || 'backup.dat')
  const tmpFile = `${targetFile}.ztools.tmp.${process.pid}.${randomUUID().slice(0, 8)}`
  let replaced = false

  try {
    fs.copyFileSync(targetFile, backupFile)

    const fd = fs.openSync(tmpFile, 'wx', originalStat.mode & 0o777)
    try {
      let offset = 0
      while (offset < nextBytes.length) {
        const written = fs.writeSync(fd, nextBytes, offset, nextBytes.length - offset)
        if (written <= 0) {
          throw new Error('Short write while staging browser file')
        }
        offset += written
      }
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }

    let lastRenameError: unknown = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tmpFile, targetFile)
        replaced = true
        lastRenameError = null
        break
      } catch (error) {
        lastRenameError = error
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'EPERM' && code !== 'EBUSY') {
          break
        }
      }
    }

    if (!replaced) {
      const code = (lastRenameError as NodeJS.ErrnoException | undefined)?.code
      if (code === 'EBUSY' || code === 'EPERM') {
        throw createBrowserDbLockedError(browserLabel)
      }
      throw lastRenameError ?? new Error('Failed to atomically replace browser file')
    }
  } catch (error) {
    try {
      fs.rmSync(tmpFile, { force: true })
    } catch {
      // 忽略临时文件清理异常，继续执行原文件回滚检查
    }
    if (replaced || !fs.existsSync(targetFile)) {
      try {
        if (fs.existsSync(backupFile)) {
          fs.copyFileSync(backupFile, targetFile)
        }
      } catch {
        // 回滚异常时不掩盖原始错误
      }
    }
    throw error
  } finally {
    try {
      fs.rmSync(backupDir, { recursive: true, force: true })
    } catch {
      // 忽略临时备份目录清理异常
    }
  }
}

/**
 * 在 SQLite 写事务与写前快照备份保护下执行真实修改。
 * 遇到数据库锁直接抛出结构化 `BROWSER_DB_LOCKED` 错误；任意异常自动 ROLLBACK 并在需要时回滚原文件。
 */
export function withWritableSqliteTransaction<T>(
  dbFile: string,
  browserLabel: string,
  mutator: (db: DatabaseSync) => T,
  baseTempDir?: string
): T {
  const stat = fs.statSync(dbFile)
  if (!stat.isFile()) {
    throw new ZToolsError(errorCodes.fileError, 'Target browser database path is not a regular file')
  }

  const backupDir = makeBackupDir(baseTempDir)
  const baseName = path.basename(dbFile) || 'browser.sqlite'
  const backupMain = path.join(backupDir, baseName)
  const copiedSidecars: Array<'-wal' | '-shm'> = []

  let db: DatabaseSync | null = null
  let inTransaction = false

  try {
    fs.copyFileSync(dbFile, backupMain)
    for (const suffix of ['-wal', '-shm'] as const) {
      const sidecarSrc = `${dbFile}${suffix}`
      try {
        if (fs.statSync(sidecarSrc).isFile()) {
          fs.copyFileSync(sidecarSrc, `${backupMain}${suffix}`)
          copiedSidecars.push(suffix)
        }
      } catch (error) {
        if (!isMissingErrno(error)) throw error
      }
    }

    db = new DatabaseSync(dbFile, {
      readOnly: false,
      timeout: 1500,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false
    })
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;')
    db.exec('BEGIN IMMEDIATE;')
    inTransaction = true

    const result = mutator(db)
    db.exec('COMMIT;')
    inTransaction = false
    return result
  } catch (error) {
    if (db && inTransaction) {
      try {
        db.exec('ROLLBACK;')
      } catch {
        // 若连接层回滚失败，则在关闭连接后由文件备份恢复
      }
      inTransaction = false
    }
    if (db) {
      try {
        db.close()
      } catch {
        // 忽略关闭异常
      }
      db = null
    }

    if (isSqliteLockError(error)) {
      throw createBrowserDbLockedError(browserLabel)
    }

    // 非锁异常时，为防止半写入状态污染原库，恢复写前备份（仅在写前备份完整存在时）
    if (!(error instanceof ZToolsError) && fs.existsSync(backupMain)) {
      try {
        fs.copyFileSync(backupMain, dbFile)
        for (const suffix of copiedSidecars) {
          fs.copyFileSync(`${backupMain}${suffix}`, `${dbFile}${suffix}`)
        }
      } catch {
        // 保留原始业务错误
      }
    }
    throw error
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // 忽略关闭异常
      }
    }
    try {
      fs.rmSync(backupDir, { recursive: true, force: true })
    } catch {
      // 忽略备份目录清理异常
    }
  }
}
