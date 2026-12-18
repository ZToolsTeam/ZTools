import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import {
  validateBookmarkMutateRequest,
  validateBookmarkRequest,
  validateBookmarkScan,
  type BookmarkScan,
  type BrowserBookmarkMutateResult
} from '../../contracts/browser-bookmarks.js'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { bookmarkEnvironment, type BookmarkEnvironment } from './bookmark-discovery.js'
import { mutateBrowserBookmark } from './bookmark-writer.js'
import { isSqliteLockError, type BrowserProcessChecker } from './browser-process-guard.js'
import { t } from '../i18n/index.js'

/** bookmark-discovery.errorMessage 对 EACCES/EPERM 固定输出以 “Permission denied” 开头的原因；告警格式为 “浏览器 / 配置: 原因” */
const PERMISSION_WARNING = /^([^:/]+?)(?: \/ [^:]*)?:\s*Permission denied\b/
const MAX_PUBLIC_WARNINGS = 20
/** 全部来源都读不到时，按原因给出可操作的错误：权限被拒映射为 PERMISSION_DENIED（macOS 指向完全磁盘访问），其余如实带回逐个来源原因 */
export function unreadableSourcesError(warnings: readonly string[], platform: string): ZToolsError {
  const denied = [...new Set(warnings.map(w => PERMISSION_WARNING.exec(w)?.[1]?.trim()).filter((v): v is string => Boolean(v)))]
  const publicWarnings = warnings.slice(0, MAX_PUBLIC_WARNINGS).map(w => w.slice(0, 500)).join('\n')
  if (denied.length) {
    const hostCode = platform === 'darwin' ? 'FULL_DISK_ACCESS_REQUIRED' : 'BOOKMARK_PERMISSION_DENIED'
    const i18nKey = platform === 'darwin' ? 'browserBookmarks.error.fullDiskAccessRequired' : 'browserBookmarks.error.permissionDenied'
    const browsers = denied.join(', ').slice(0, 200)
    return new ZToolsError(errorCodes.permissionDenied, t(i18nKey, { browsers }), {
      hostCode, i18nKey, i18nParams: { browsers }, public: { hostCode, warnings: publicWarnings }
    })
  }
  const detail = warnings.slice(0, 5).join('; ').slice(0, 2000)
  return new ZToolsError(errorCodes.fileError, t('browserBookmarks.error.unreadable', { detail }), {
    hostCode: 'BOOKMARK_SOURCES_UNREADABLE', i18nKey: 'browserBookmarks.error.unreadable', i18nParams: { detail },
    public: { hostCode: 'BOOKMARK_SOURCES_UNREADABLE', warnings: publicWarnings }
  })
}
/**
 * worker 内 validateBookmarkScan 在“一个来源都没读到”时抛出 `Failed to read any browser bookmarks: 原因1; 原因2…`（最多 5 条），
 * 经 worker 只剩字符串。原因本身也可能含 “; ”，因此只在下一个已知浏览器标签（bookmark-discovery 的固定标签）处切分，拆回逐个来源原因。
 */
const UNREADABLE_PREFIX = 'Failed to read any browser bookmarks: '
const SOURCE_BOUNDARY = /; (?=(?:Chrome|Edge|Brave|Arc|Vivaldi|Opera GX|Opera|QQ Browser|360 Extreme|360 Secure|Firefox|Safari)\b[^:;]*: )/
export function parseUnreadableWarnings(message: string): string[] | null {
  if (!message.startsWith(UNREADABLE_PREFIX)) return null
  const warnings = message.slice(UNREADABLE_PREFIX.length).split(SOURCE_BOUNDARY).map(w => w.trim()).filter(Boolean)
  return warnings.length ? warnings : null
}

function owner(caller: CallerIdentity) { return JSON.stringify([caller.webContentsId, caller.pluginId, caller.pluginInstanceId, caller.attributedPlugin?.sessionId]) }
export class BrowserBookmarksService {
  #jobs = new Map<string, { id: string; abort: () => void; done: Promise<BookmarkScan> }>()
  #mutatingOwners = new Set<string>()
  #activeMutations = new Set<Promise<unknown>>()
  #stopped = false
  constructor(
    private readonly environment = bookmarkEnvironment(),
    private readonly timeoutMs = 15000,
    private readonly processChecker?: BrowserProcessChecker
  ) {}
  stop() {
    this.#stopped = true
    for (const job of this.#jobs.values()) job.abort()
    return Promise.allSettled([
      ...[...this.#jobs.values()].map(job => job.done),
      ...this.#activeMutations
    ]).then(() => {})
  }
  cancel(value: unknown, caller: CallerIdentity) {
    validateBookmarkRequest(value)
    const job = this.#jobs.get(owner(caller)), found = job?.id === value.operationId
    if (found) job!.abort()
    return { success: true, cancelRequested: found }
  }
  /** 真实浏览器书签写回（增删改），单调用方互斥写锁与结构化错误映射 */
  async mutate(value: unknown, caller: CallerIdentity, signal: AbortSignal): Promise<BrowserBookmarkMutateResult> {
    const req = validateBookmarkMutateRequest(value)
    if (this.#stopped) {
      throw new ZToolsError(errorCodes.appStopping, 'Bookmark reader service has stopped')
    }
    if (signal.aborted) {
      throw new ZToolsError(errorCodes.cancelled, 'Bookmark mutation cancelled')
    }
    const key = owner(caller)
    if (this.#mutatingOwners.has(key)) {
      throw new ZToolsError(errorCodes.pluginBusy, t('browserBookmarks.error.busy'), {
        i18nKey: 'browserBookmarks.error.busy'
      })
    }
    this.#mutatingOwners.add(key)
    const runPromise = (async () => {
      try {
        // 让出一次微任务，确保并发调用可观察到写锁并响应即时取消
        await Promise.resolve()
        if (this.#stopped) {
          throw new ZToolsError(errorCodes.appStopping, 'Bookmark reader service has stopped')
        }
        if (signal.aborted) {
          throw new ZToolsError(errorCodes.cancelled, 'Bookmark mutation cancelled')
        }
        return mutateBrowserBookmark(req, this.environment, this.processChecker)
      } catch (error) {
        if (error instanceof ZToolsError) throw error
        const errCode = (error as NodeJS.ErrnoException | undefined)?.code
        if (errCode === 'EACCES' || errCode === 'EPERM') {
          const hostCode = this.environment.platform === 'darwin' ? 'FULL_DISK_ACCESS_REQUIRED' : 'BOOKMARK_PERMISSION_DENIED'
          const i18nKey = this.environment.platform === 'darwin'
            ? 'browserBookmarks.error.fullDiskAccessRequired'
            : 'browserBookmarks.error.permissionDenied'
          const browsers = req.browser ?? 'Browser'
          throw new ZToolsError(errorCodes.permissionDenied, t(i18nKey, { browsers }), {
            hostCode,
            i18nKey,
            i18nParams: { browsers },
            public: { hostCode }
          })
        }
        if (isSqliteLockError(error)) {
          const browser = req.browser ?? 'Browser'
          throw new ZToolsError(errorCodes.databaseLocked, t('browserData.error.dbLocked', { browser }), {
            hostCode: 'BROWSER_DB_LOCKED',
            i18nKey: 'browserData.error.dbLocked',
            i18nParams: { browser },
            public: { hostCode: 'BROWSER_DB_LOCKED', browser }
          })
        }
        throw new ZToolsError(
          errorCodes.nativeHostError,
          (error instanceof Error ? error.message : String(error)).slice(0, 2000)
        )
      } finally {
        this.#mutatingOwners.delete(key)
      }
    })()
    this.#activeMutations.add(runPromise)
    try {
      return await runPromise
    } finally {
      this.#activeMutations.delete(runPromise)
    }
  }
  /** 读取失败的原因（权限、超时、繁忙）必须是带错误码的 ZToolsError 交给插件；普通 Error 经 IPC 会被统一成“宿主内部错误” */
  async scan(value: unknown, caller: CallerIdentity, signal: AbortSignal): Promise<BookmarkScan> {
    try { return await this.#scan(value, caller, signal) }
    catch (error) {
      if (error instanceof ZToolsError) throw error
      throw new ZToolsError(errorCodes.nativeHostError, (error instanceof Error ? error.message : String(error)).slice(0, 2000))
    }
  }
  async #scan(value: unknown, caller: CallerIdentity, signal: AbortSignal): Promise<BookmarkScan> {
    validateBookmarkRequest(value); signal.throwIfAborted()
    const key = owner(caller)
    if (this.#stopped) throw new ZToolsError(errorCodes.appStopping, 'Bookmark reader service has stopped')
    if (this.#jobs.size >= 2 || this.#jobs.has(key)) throw new ZToolsError(errorCodes.pluginBusy, t('browserBookmarks.error.busy'), { i18nKey: 'browserBookmarks.error.busy' })
    const worker = new Worker(new URL('../workers/bookmark-reader-worker.js', pathToFileURL(__filename)), {
      workerData: this.environment satisfies BookmarkEnvironment, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 }
    })
    let failure: Error | undefined, reply: unknown, messages = 0
    const abort = () => { failure ??= new ZToolsError(errorCodes.cancelled, 'Bookmark scan cancelled'); void worker.terminate().catch(error => { failure = new Error(`Failed to terminate bookmark scan: ${String(error)}`) }) }
    const done = new Promise<BookmarkScan>((resolve, reject) => {
      const timer = setTimeout(() => { failure = new ZToolsError(errorCodes.requestTimeout, t('browserBookmarks.error.timeout'), { i18nKey: 'browserBookmarks.error.timeout' }); abort() }, this.timeoutMs)
      signal.addEventListener('abort', abort, { once: true })
      worker.on('message', value => { reply = value; if (++messages > 1) { failure = new Error('Duplicate bookmark scan response'); abort() } })
      worker.on('error', error => { failure = error; abort() })
      worker.once('exit', code => {
        clearTimeout(timer); signal.removeEventListener('abort', abort)
        this.#jobs.delete(key)
        if (failure) { reject(failure); return }
        if (code || messages !== 1) { reject(new Error('Bookmark reader worker exited unexpectedly')); return }
        try {
          if ((reply as { success?: unknown })?.success === false) {
            const text = String((reply as { error?: unknown }).error || 'Bookmark scan failed')
            const unreadable = parseUnreadableWarnings(text)
            throw unreadable ? unreadableSourcesError(unreadable, this.environment.platform) : new Error(text)
          }
          resolve(validateBookmarkScan(reply))
        } catch (error) { reject(error) }
      })
    })
    this.#jobs.set(key, { id: value.operationId, abort, done })
    if (signal.aborted) abort()
    return done
  }
}
