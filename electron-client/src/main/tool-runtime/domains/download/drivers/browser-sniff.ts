import { randomUUID } from 'node:crypto'
import { TOOL_RUNTIME_ERROR_CODES } from '../../../../../contracts/tool-runtime/common.js'
import type {
  DownloadStreamProbeResponse,
  DownloadStreamTrack
} from '../../../../../contracts/tool-runtime/domains/download.js'
import { createToolRuntimeError } from '../../../core/errors.js'

/**
 * `download.stream` 可选扩展标识：安全隔离的临时浏览器媒体流嗅探模块。
 * 供主代理合龙时在 `win32-download.ts` / `stream-driver-base.ts` 的 `optionalExtensions` 中声明并接入。
 */
export const BROWSER_SNIFF_EXTENSION_ID = 'browser-sniff' as const

/** 稳定机器错误码常量 */
export const BROWSER_SNIFF_ERROR_CODES = {
  domainNotAllowed: 'BROWSER_SNIFF_DOMAIN_NOT_ALLOWED',
  protocolBlocked: 'BROWSER_SNIFF_PROTOCOL_BLOCKED',
  captchaRequired: 'CAPTCHA_OR_HUMAN_VERIFICATION_REQUIRED',
  concurrencyLimited: 'BROWSER_SNIFF_CONCURRENCY_LIMITED',
  timeout: 'BROWSER_SNIFF_TIMEOUT',
  cancelled: 'BROWSER_SNIFF_CANCELLED',
  noMediaFound: 'BROWSER_SNIFF_NO_MEDIA_FOUND'
} as const

export type BrowserSniffErrorCode =
  (typeof BROWSER_SNIFF_ERROR_CODES)[keyof typeof BROWSER_SNIFF_ERROR_CODES]

/** 受控默认允许的媒体嗅探域名白名单 */
export const DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS: readonly string[] = Object.freeze([
  'douyin.com',
  'iesdouyin.com',
  'kuaishou.com',
  'xiaohongshu.com',
  'xhslink.com',
  'bilibili.com',
  'b23.tv'
])

/** 默认嗅探超时（20 秒） */
export const DEFAULT_BROWSER_SNIFF_TIMEOUT_MS = 20_000
/** 允许配置的最大超时（60 秒） */
export const MAX_BROWSER_SNIFF_TIMEOUT_MS = 60_000
/** 捕获到首个真实媒体流后短暂等待更高质量流的收口窗口（毫秒） */
const DEFAULT_SETTLE_DELAY_MS = 800

/** 禁止透传、读取或持久化的敏感请求头 */
const FORBIDDEN_HEADER_NAMES = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization'])
/** 仅允许附带给下游流下载器的安全临时请求头白名单 */
const ALLOWED_FORWARD_HEADER_NAMES = new Set(['referer', 'user-agent', 'origin'])

/** 命中人机验证 / 滑块 / 验证码页面特征即立刻中止，严禁任何绕过尝试 */
const CAPTCHA_URL_OR_TITLE_PATTERNS: readonly RegExp[] = [
  /\bcaptcha\b/i,
  /\brecaptcha\b/i,
  /\bhcaptcha\b/i,
  /\bturnstile\b/i,
  /\bgeetest\b/i,
  /\bslider[-_]?verify\b/i,
  /\bverify[-_]?center\b/i,
  /\/verify(?:\/|\?|$)/i,
  /[?&](?:verify|captcha|challenge)=/i,
  /\bhuman[-_]?verification\b/i,
  /\bwaf[-_]?verify\b/i,
  /验证码|人机验证|滑块验证|安全验证|请完成验证|行为验证/
]

const MEDIA_URL_EXT_PATTERN = /\.(?:mp4|m3u8|flv|mpd|webm|m4s)(?:$|\?|#)/i
const MEDIA_CONTENT_TYPE_PATTERNS: readonly RegExp[] = [
  /^video\//i,
  /^application\/vnd\.apple\.mpegurl/i,
  /^application\/x-mpegurl/i,
  /^application\/dash\+xml/i
]

export interface BrowserSniffWebPreferences {
  readonly show: false
  readonly sandbox: true
  readonly contextIsolation: true
  readonly nodeIntegration: false
  readonly nodeIntegrationInWorker: false
  readonly nodeIntegrationInSubFrames: false
  readonly webSecurity: true
  readonly allowRunningInsecureContent: false
  readonly preload: undefined
  readonly partition: string
}

export interface BrowserSniffBeforeRequestDetails {
  readonly url: string
  readonly resourceType?: string
  readonly requestHeaders?: Readonly<Record<string, string | string[]>>
}

export interface BrowserSniffHeadersReceivedDetails {
  readonly url: string
  readonly statusCode?: number
  readonly responseHeaders?: Readonly<Record<string, string | string[]>>
}

export interface BrowserSniffBeforeSendHeadersDetails {
  readonly url: string
  readonly requestHeaders?: Readonly<Record<string, string>>
}

export interface BrowserSniffSessionLike {
  setPermissionRequestHandler(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (permissionGranted: boolean) => void
    ) => void
  ): void
  setPermissionCheckHandler?(handler: () => boolean): void
  on(
    event: 'will-download',
    listener: (event: { preventDefault(): void }, item: { cancel(): void }) => void
  ): void
  webRequest: {
    onBeforeRequest(
      listener:
        | ((
            details: BrowserSniffBeforeRequestDetails,
            callback: (response: { cancel?: boolean }) => void
          ) => void)
        | null
    ): void
    onBeforeSendHeaders?(
      listener:
        | ((
            details: BrowserSniffBeforeSendHeadersDetails,
            callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void
          ) => void)
        | null
    ): void
    onHeadersReceived(
      listener:
        | ((
            details: BrowserSniffHeadersReceivedDetails,
            callback: (response: { cancel?: boolean }) => void
          ) => void)
        | null
    ): void
  }
  clearStorageData(): Promise<void>
  clearCache?(): Promise<void>
}

export interface BrowserSniffWebContentsLike {
  readonly session: BrowserSniffSessionLike
  setWindowOpenHandler(
    handler: (details: { url: string }) => { action: 'deny' }
  ): void
  on(event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): void
  on(event: 'will-redirect', listener: (event: { preventDefault(): void }, url: string) => void): void
  on(event: 'page-title-updated', listener: (event: unknown, title: string) => void): void
  on(event: 'did-finish-load', listener: () => void): void
  on(
    event: 'did-fail-load',
    listener: (event: unknown, errorCode: number, errorDescription: string, validatedURL: string) => void
  ): void
  getTitle(): string
  getURL(): string
  loadURL(url: string): Promise<void>
}

export interface BrowserSniffWindowLike {
  readonly webContents: BrowserSniffWebContentsLike
  isDestroyed(): boolean
  destroy(): void
}

export type BrowserSniffWindowFactory = (
  options: BrowserSniffWebPreferences
) => Promise<BrowserSniffWindowLike> | BrowserSniffWindowLike

export interface BrowserSniffCandidate {
  readonly url: string
  readonly container: string
  readonly contentType?: string
  readonly contentLength?: number
  readonly headers: Readonly<Record<string, string>>
}

export interface BrowserSniffResult {
  readonly webpageUrl: string
  readonly title: string
  readonly mediaUrl: string
  readonly container: string
  readonly contentType?: string
  readonly headers: Readonly<Record<string, string>>
  readonly candidates: readonly BrowserSniffCandidate[]
}

export interface BrowserSniffResolveRequest {
  readonly url: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface BrowserSniffResolverOptions {
  readonly allowedDomains?: readonly string[]
  readonly defaultTimeoutMs?: number
  readonly settleDelayMs?: number
  readonly windowFactory?: BrowserSniffWindowFactory
  /** 是否与其他实例共享进程级全局并发锁（默认 true，强制全局并发上限 1） */
  readonly useGlobalConcurrencyLock?: boolean
}

/** 进程级全局并发互斥锁：严格保证同时最多存在 1 个隔离嗅探窗口 */
let globalSniffInFlight = false

/** 判断协议是否为严格允许的 HTTP/HTTPS */
export function isAllowedHttpProtocol(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** 校验目标主机名是否命中受控域名白名单（精确域名或子域，防御前缀拼接绕过） */
export function isAllowedSniffDomain(
  hostname: string,
  allowedDomains: readonly string[] = DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS
): boolean {
  const normalizedHost = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (!normalizedHost) return false
  for (const domain of allowedDomains) {
    const normalizedDomain = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
    if (!normalizedDomain) continue
    if (normalizedHost === normalizedDomain || normalizedHost.endsWith(`.${normalizedDomain}`)) {
      return true
    }
  }
  return false
}

/** 校验待嗅探 URL（仅允许 http/https 且必须位于受控白名单域名内，禁止含凭据 URL） */
export function validateSniffTargetUrl(
  rawUrl: string,
  allowedDomains: readonly string[] = DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS
): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 4096) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'Invalid URL for browser stream sniffing',
      { primitiveId: 'download.stream' }
    )
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.invalidRequest,
      'Malformed URL for browser stream sniffing',
      { primitiveId: 'download.stream' }
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `Blocked disallowed protocol for browser sniffing: ${parsed.protocol}`,
      {
        primitiveId: 'download.stream',
        publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.protocolBlocked }
      }
    )
  }
  if (parsed.username || parsed.password) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      'URLs containing embedded credentials are not allowed for browser sniffing',
      {
        primitiveId: 'download.stream',
        publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.domainNotAllowed }
      }
    )
  }
  if (!isAllowedSniffDomain(parsed.hostname, allowedDomains)) {
    throw createToolRuntimeError(
      TOOL_RUNTIME_ERROR_CODES.policyViolation,
      `Domain "${parsed.hostname}" is not in the controlled browser sniff allowlist`,
      {
        primitiveId: 'download.stream',
        publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.domainNotAllowed }
      }
    )
  }
  return parsed
}

/** 检测 URL 或页面标题是否出现验证码 / 滑块 / 人机校验特征 */
export function detectCaptchaOrVerification(input: { url?: string; title?: string }): boolean {
  const candidates = [input.url ?? '', input.title ?? '']
  for (const text of candidates) {
    if (!text) continue
    if (CAPTCHA_URL_OR_TITLE_PATTERNS.some((pattern) => pattern.test(text))) {
      return true
    }
  }
  return false
}

/** 仅提取安全临时请求头白名单（严禁透传或持久化 Cookie / Authorization） */
export function sanitizeForwardHeaders(
  rawHeaders: Readonly<Record<string, string | string[]>> | undefined
): Record<string, string> {
  const result: Record<string, string> = {}
  if (!rawHeaders) return result
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase()
    if (FORBIDDEN_HEADER_NAMES.has(lower) || !ALLOWED_FORWARD_HEADER_NAMES.has(lower)) {
      continue
    }
    const text = Array.isArray(value) ? value.join(', ') : String(value ?? '')
    const cleaned = text.replace(/[\r\n\u0000-\u001f\u007f]/g, '').trim()
    if (!cleaned || cleaned.length > 2048) continue
    if (lower === 'referer') result.Referer = cleaned
    else if (lower === 'user-agent') result['User-Agent'] = cleaned
    else if (lower === 'origin') result.Origin = cleaned
  }
  return result
}

function readHeaderValue(
  headers: Readonly<Record<string, string | string[]>> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target) continue
    return Array.isArray(v) ? v[0] : v
  }
  return undefined
}

function inferMediaContainer(url: string, contentType?: string): string | undefined {
  const ct = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (ct === 'application/vnd.apple.mpegurl' || ct === 'application/x-mpegurl') return 'm3u8'
  if (ct === 'application/dash+xml') return 'mpd'
  if (ct === 'video/mp4') return 'mp4'
  if (ct === 'video/x-flv') return 'flv'
  if (ct === 'video/webm') return 'webm'
  if (ct.startsWith('video/')) return ct.slice('video/'.length) || 'mp4'

  const extMatch = /\.([a-z0-9]{2,5})(?:$|\?|#)/i.exec(url)
  if (extMatch) {
    const ext = extMatch[1]!.toLowerCase()
    if (['mp4', 'm3u8', 'flv', 'mpd', 'webm', 'm4s'].includes(ext)) return ext
  }
  return undefined
}

function isMediaStreamResponse(url: string, contentType?: string): boolean {
  if (!isAllowedHttpProtocol(url)) return false
  if (contentType && MEDIA_CONTENT_TYPE_PATTERNS.some((pattern) => pattern.test(contentType.trim()))) {
    return true
  }
  return MEDIA_URL_EXT_PATTERN.test(url)
}

/** 构造强制安全基线的隐藏 BrowserWindow 配置（无 preload、内存分区严禁 persist:、强沙箱） */
export function buildIsolatedSniffWindowOptions(): BrowserSniffWebPreferences {
  const partition = `ztools-sniff-mem-${randomUUID()}`
  if (partition.startsWith('persist:')) {
    throw new Error('Sniff session partition must never be persistent')
  }
  return Object.freeze({
    show: false,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    preload: undefined,
    partition
  })
}

async function createElectronSniffWindow(
  options: BrowserSniffWebPreferences
): Promise<BrowserSniffWindowLike> {
  if (options.partition.startsWith('persist:') || options.preload !== undefined) {
    throw new Error('Refused to create insecure browser sniff window')
  }
  const electron = await import('electron')
  const { BrowserWindow } = electron
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      partition: options.partition
    }
  })
  return win as unknown as BrowserSniffWindowLike
}

/** 将嗅探结果转换为标准 `DownloadStreamProbeResponse`，便于主代理接入 `download.stream` */
export function toDownloadStreamProbeResponse(result: BrowserSniffResult): DownloadStreamProbeResponse {
  const tracks: DownloadStreamTrack[] = result.candidates.map((candidate, index) => ({
    trackId: `sniff-${index + 1}`,
    kind: 'combined',
    container: candidate.container,
    qualityLabel: candidate.container.toUpperCase(),
    ...(candidate.contentLength !== undefined ? { sizeBytes: candidate.contentLength } : {})
  }))

  return {
    title: result.title || 'Untitled',
    webpageUrl: result.webpageUrl,
    tracks
  }
}

/**
 * 安全隔离的临时浏览器媒体流嗅探解析器：
 * - 受控域名白名单；
 * - 隐藏窗口、强沙箱、无 preload、纯内存分区、禁权限、禁弹窗、禁下载、禁非 HTTP/HTTPS 协议；
 * - 全局并发上限 1、严格超时与 AbortSignal 取消、结束后彻底销毁窗口并清空内存分区；
 * - 一旦命中验证码 / 滑块 / 人机校验立即失败返回 `CAPTCHA_OR_HUMAN_VERIFICATION_REQUIRED`，严禁任何绕过尝试。
 */
export class BrowserSniffResolver {
  readonly extensionId = BROWSER_SNIFF_EXTENSION_ID
  readonly #allowedDomains: readonly string[]
  readonly #defaultTimeoutMs: number
  readonly #settleDelayMs: number
  readonly #windowFactory: BrowserSniffWindowFactory
  readonly #useGlobalLock: boolean
  #instanceInFlight = false

  constructor(options: BrowserSniffResolverOptions = {}) {
    this.#allowedDomains = Object.freeze([
      ...(options.allowedDomains ?? DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS)
    ])
    const rawTimeout = options.defaultTimeoutMs ?? DEFAULT_BROWSER_SNIFF_TIMEOUT_MS
    this.#defaultTimeoutMs = Math.max(50, Math.min(MAX_BROWSER_SNIFF_TIMEOUT_MS, rawTimeout))
    this.#settleDelayMs = Math.max(0, options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS)
    this.#windowFactory = options.windowFactory ?? createElectronSniffWindow
    this.#useGlobalLock = options.useGlobalConcurrencyLock ?? true
  }

  getAllowedDomains(): readonly string[] {
    return this.#allowedDomains
  }

  isDomainAllowed(rawUrl: string): boolean {
    try {
      validateSniffTargetUrl(rawUrl, this.#allowedDomains)
      return true
    } catch {
      return false
    }
  }

  #acquireConcurrencySlot(): () => void {
    const busy = this.#useGlobalLock ? globalSniffInFlight : this.#instanceInFlight
    if (busy) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.concurrencyLimited,
        'Another isolated browser stream sniff session is already active (concurrency limit: 1)',
        {
          primitiveId: 'download.stream',
          publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.concurrencyLimited }
        }
      )
    }
    if (this.#useGlobalLock) {
      globalSniffInFlight = true
    } else {
      this.#instanceInFlight = true
    }
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.#useGlobalLock) {
        globalSniffInFlight = false
      } else {
        this.#instanceInFlight = false
      }
    }
  }

  async resolve(request: BrowserSniffResolveRequest): Promise<BrowserSniffResult> {
    const targetUrl = validateSniffTargetUrl(request.url, this.#allowedDomains)
    if (detectCaptchaOrVerification({ url: targetUrl.toString() })) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.policyViolation,
        'Target URL requires CAPTCHA or human verification; automated sniffing aborted.',
        {
          primitiveId: 'download.stream',
          retryable: false,
          userAction: 'none',
          publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.captchaRequired }
        }
      )
    }
    if (request.signal?.aborted) {
      throw createToolRuntimeError(
        TOOL_RUNTIME_ERROR_CODES.taskCancelled,
        'Browser stream sniff was cancelled',
        {
          primitiveId: 'download.stream',
          publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.cancelled }
        }
      )
    }

    const timeoutMs =
      request.timeoutMs !== undefined
        ? Math.max(50, Math.min(MAX_BROWSER_SNIFF_TIMEOUT_MS, Math.floor(request.timeoutMs)))
        : this.#defaultTimeoutMs

    const releaseSlot = this.#acquireConcurrencySlot()
    const windowOptions = buildIsolatedSniffWindowOptions()
    let win: BrowserSniffWindowLike | null = null

    try {
      win = await this.#windowFactory(windowOptions)
      return await this.#runIsolatedSession(win, targetUrl.toString(), timeoutMs, request.signal)
    } finally {
      await this.#disposeWindow(win)
      releaseSlot()
    }
  }

  async #disposeWindow(win: BrowserSniffWindowLike | null): Promise<void> {
    if (!win) return
    const session = win.webContents?.session
    try {
      session?.webRequest?.onBeforeRequest(null)
      session?.webRequest?.onBeforeSendHeaders?.(null)
      session?.webRequest?.onHeadersReceived(null)
    } catch {
      // 窗口可能已经提前销毁，继续做存储清理与销毁兜底
    }
    try {
      await session?.clearStorageData()
    } catch {
      // 忽略已销毁分区的清理异常
    }
    try {
      await session?.clearCache?.()
    } catch {
      // 忽略缓存清理异常
    }
    try {
      if (!win.isDestroyed()) {
        win.destroy()
      }
    } catch {
      // 兜底保证不会抛出二次异常掩盖原始结果或错误
    }
  }

  #runIsolatedSession(
    win: BrowserSniffWindowLike,
    targetUrl: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<BrowserSniffResult> {
    const wc = win.webContents
    const session = wc.session

    // 安全护栏 1：全部权限一律拒绝
    session.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false)
    })
    session.setPermissionCheckHandler?.(() => false)

    // 安全护栏 2：禁止打开新窗口或弹窗
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))

    // 安全护栏 3：拦截全部浏览器下载并立即取消
    session.on('will-download', (event, item) => {
      event.preventDefault()
      item.cancel()
    })

    return new Promise<BrowserSniffResult>((resolve, reject) => {
      let settled = false
      let settleTimer: ReturnType<typeof setTimeout> | null = null
      const candidates = new Map<string, BrowserSniffCandidate>()
      const requestHeadersByUrl = new Map<string, Record<string, string>>()

      const cleanupTimers = (): void => {
        clearTimeout(timeoutTimer)
        if (settleTimer) {
          clearTimeout(settleTimer)
          settleTimer = null
        }
        signal?.removeEventListener('abort', onAbort)
      }

      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanupTimers()
        reject(error)
      }

      const failCaptcha = (reason: string): void => {
        fail(
          createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.policyViolation,
            `CAPTCHA or human verification detected (${reason}); automated sniffing aborted immediately.`,
            {
              primitiveId: 'download.stream',
              retryable: false,
              userAction: 'none',
              publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.captchaRequired }
            }
          )
        )
      }

      const completeWithCandidates = (): void => {
        if (settled) return
        const list = [...candidates.values()]
        const primary = list[0]
        if (!primary) {
          fail(
            createToolRuntimeError(
              TOOL_RUNTIME_ERROR_CODES.executionFailed,
              'No playable media stream detected on the target page',
              {
                primitiveId: 'download.stream',
                publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.noMediaFound }
              }
            )
          )
          return
        }
        settled = true
        cleanupTimers()
        const pageTitle = (wc.getTitle() || '').trim()
        const currentUrl = wc.getURL() || targetUrl
        resolve({
          webpageUrl: isAllowedHttpProtocol(currentUrl) ? currentUrl : targetUrl,
          title: pageTitle || 'Untitled',
          mediaUrl: primary.url,
          container: primary.container,
          ...(primary.contentType ? { contentType: primary.contentType } : {}),
          headers: primary.headers,
          candidates: list
        })
      }

      const recordCandidate = (
        mediaUrl: string,
        contentType?: string,
        contentLength?: number,
        extraHeaders?: Readonly<Record<string, string | string[]>>
      ): void => {
        if (settled) return
        if (!isMediaStreamResponse(mediaUrl, contentType)) return
        const container = inferMediaContainer(mediaUrl, contentType)
        if (!container) return

        const mergedHeaders = {
          ...(requestHeadersByUrl.get(mediaUrl) ?? {}),
          ...sanitizeForwardHeaders(extraHeaders)
        }
        if (!mergedHeaders.Referer) {
          mergedHeaders.Referer = targetUrl
        }

        candidates.set(mediaUrl, {
          url: mediaUrl,
          container,
          ...(contentType ? { contentType } : {}),
          ...(contentLength !== undefined && Number.isFinite(contentLength) && contentLength > 0
            ? { contentLength }
            : {}),
          headers: mergedHeaders
        })

        if (!settleTimer) {
          if (this.#settleDelayMs === 0) {
            completeWithCandidates()
          } else {
            settleTimer = setTimeout(() => {
              completeWithCandidates()
            }, this.#settleDelayMs)
          }
        }
      }

      const onAbort = (): void => {
        fail(
          createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.taskCancelled,
            'Browser stream sniff was cancelled',
            {
              primitiveId: 'download.stream',
              publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.cancelled }
            }
          )
        )
      }

      const timeoutTimer = setTimeout(() => {
        if (candidates.size > 0) {
          completeWithCandidates()
          return
        }
        fail(
          createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.executionTimeout,
            `Browser stream sniff timed out after ${timeoutMs}ms`,
            {
              primitiveId: 'download.stream',
              timedOut: true,
              publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.timeout }
            }
          )
        )
      }, timeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })

      // 安全护栏 4：拦截非 http/https 导航与重定向，并在跳转命中验证码时立即中止
      const handleNavigationGuard = (event: { preventDefault(): void }, nextUrl: string): void => {
        if (!isAllowedHttpProtocol(nextUrl)) {
          event.preventDefault()
          fail(
            createToolRuntimeError(
              TOOL_RUNTIME_ERROR_CODES.policyViolation,
              `Blocked navigation to disallowed protocol URL: ${nextUrl.slice(0, 64)}`,
              {
                primitiveId: 'download.stream',
                publicExtras: { sniffCode: BROWSER_SNIFF_ERROR_CODES.protocolBlocked }
              }
            )
          )
          return
        }
        if (detectCaptchaOrVerification({ url: nextUrl })) {
          event.preventDefault()
          failCaptcha('navigation redirect')
        }
      }

      wc.on('will-navigate', handleNavigationGuard)
      wc.on('will-redirect', handleNavigationGuard)

      wc.on('page-title-updated', (_event, title) => {
        if (detectCaptchaOrVerification({ title })) {
          failCaptcha('page title')
        }
      })

      wc.on('did-finish-load', () => {
        if (settled) return
        const currentUrl = wc.getURL()
        const currentTitle = wc.getTitle()
        if (detectCaptchaOrVerification({ url: currentUrl, title: currentTitle })) {
          failCaptcha('loaded page')
        }
      })

      wc.on('did-fail-load', (_event, errorCode, errorDescription) => {
        if (settled) return
        // -3 为正常中断/重定向取消，忽略
        if (errorCode === -3) return
        if (candidates.size > 0) {
          completeWithCandidates()
          return
        }
        fail(
          createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.executionFailed,
            `Isolated sniff page failed to load (${errorCode}): ${errorDescription}`,
            { primitiveId: 'download.stream' }
          )
        )
      })

      // 安全护栏 5：网络层强制拦截一切非 http/https 协议请求（如 ztools:// / file:// / javascript:）
      session.webRequest.onBeforeRequest((details, callback) => {
        if (!isAllowedHttpProtocol(details.url)) {
          callback({ cancel: true })
          return
        }
        if (detectCaptchaOrVerification({ url: details.url })) {
          callback({ cancel: true })
          failCaptcha('challenge request')
          return
        }
        if (details.requestHeaders) {
          requestHeadersByUrl.set(details.url, sanitizeForwardHeaders(details.requestHeaders))
        }
        if (MEDIA_URL_EXT_PATTERN.test(details.url)) {
          recordCandidate(details.url, undefined, undefined, details.requestHeaders)
        }
        callback({ cancel: false })
      })

      session.webRequest.onBeforeSendHeaders?.((details, callback) => {
        if (!isAllowedHttpProtocol(details.url)) {
          callback({ cancel: true })
          return
        }
        if (details.requestHeaders) {
          requestHeadersByUrl.set(details.url, sanitizeForwardHeaders(details.requestHeaders))
        }
        callback({ cancel: false, ...(details.requestHeaders ? { requestHeaders: details.requestHeaders } : {}) })
      })

      session.webRequest.onHeadersReceived((details, callback) => {
        if (!isAllowedHttpProtocol(details.url)) {
          callback({ cancel: true })
          return
        }
        const location = readHeaderValue(details.responseHeaders, 'location')
        if (location && detectCaptchaOrVerification({ url: location })) {
          callback({ cancel: true })
          failCaptcha('redirect location')
          return
        }
        const contentType = readHeaderValue(details.responseHeaders, 'content-type')
        const rawLength = readHeaderValue(details.responseHeaders, 'content-length')
        const contentLength = rawLength !== undefined ? Number(rawLength) : undefined
        if (isMediaStreamResponse(details.url, contentType)) {
          recordCandidate(details.url, contentType, contentLength)
        }
        callback({ cancel: false })
      })

      void wc.loadURL(targetUrl).catch((error: unknown) => {
        if (settled) return
        if (candidates.size > 0) {
          completeWithCandidates()
          return
        }
        fail(
          createToolRuntimeError(
            TOOL_RUNTIME_ERROR_CODES.executionFailed,
            `Failed to load target URL for browser sniffing: ${error instanceof Error ? error.message : String(error)}`,
            { primitiveId: 'download.stream' }
          )
        )
      })
    })
  }
}
