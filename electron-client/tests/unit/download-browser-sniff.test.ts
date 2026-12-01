import assert from 'node:assert/strict'
import test from 'node:test'
import { ZToolsError } from '../../src/contracts/errors.js'
import {
  BROWSER_SNIFF_ERROR_CODES,
  BROWSER_SNIFF_EXTENSION_ID,
  BrowserSniffResolver,
  DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS,
  buildIsolatedSniffWindowOptions,
  detectCaptchaOrVerification,
  isAllowedSniffDomain,
  sanitizeForwardHeaders,
  toDownloadStreamProbeResponse,
  type BrowserSniffBeforeRequestDetails,
  type BrowserSniffBeforeSendHeadersDetails,
  type BrowserSniffHeadersReceivedDetails,
  type BrowserSniffWebPreferences,
  type BrowserSniffWindowLike
} from '../../src/main/tool-runtime/domains/download/drivers/browser-sniff.js'

interface FakeWindowHarness {
  window: BrowserSniffWindowLike
  capturedOptions: BrowserSniffWebPreferences
  state: {
    destroyed: boolean
    storageCleared: boolean
    cacheCleared: boolean
    loadedUrls: string[]
    title: string
    currentUrl: string
    permissionHandler:
      | ((wc: unknown, permission: string, callback: (granted: boolean) => void) => void)
      | null
    windowOpenHandler: ((details: { url: string }) => { action: 'deny' }) | null
    beforeRequestListener:
      | ((details: BrowserSniffBeforeRequestDetails, cb: (res: { cancel?: boolean }) => void) => void)
      | null
    beforeSendHeadersListener:
      | ((
          details: BrowserSniffBeforeSendHeadersDetails,
          cb: (res: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void
        ) => void)
      | null
    headersReceivedListener:
      | ((details: BrowserSniffHeadersReceivedDetails, cb: (res: { cancel?: boolean }) => void) => void)
      | null
  }
  emitBeforeRequest(details: BrowserSniffBeforeRequestDetails): { cancel?: boolean }
  emitBeforeSendHeaders(details: BrowserSniffBeforeSendHeadersDetails): { cancel?: boolean }
  emitHeadersReceived(details: BrowserSniffHeadersReceivedDetails): { cancel?: boolean }
  emitWillNavigate(url: string): boolean
  emitWillRedirect(url: string): boolean
  emitWillDownload(): { prevented: boolean; cancelled: boolean }
  emitPageTitle(title: string): void
  emitDidFinishLoad(): void
}

function createFakeWindowHarness(
  options: BrowserSniffWebPreferences,
  onLoadUrl?: (url: string, harness: FakeWindowHarness) => Promise<void> | void
): FakeWindowHarness {
  const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>()
  let willDownloadListener:
    | ((event: { preventDefault(): void }, item: { cancel(): void }) => void)
    | null = null

  const state: FakeWindowHarness['state'] = {
    destroyed: false,
    storageCleared: false,
    cacheCleared: false,
    loadedUrls: [],
    title: 'Sample Video Page',
    currentUrl: '',
    permissionHandler: null,
    windowOpenHandler: null,
    beforeRequestListener: null,
    beforeSendHeadersListener: null,
    headersReceivedListener: null
  }

  const session = {
    setPermissionRequestHandler(
      handler: (wc: unknown, permission: string, callback: (granted: boolean) => void) => void
    ) {
      state.permissionHandler = handler
    },
    setPermissionCheckHandler() {},
    on(
      event: 'will-download',
      listener: (event: { preventDefault(): void }, item: { cancel(): void }) => void
    ) {
      if (event === 'will-download') willDownloadListener = listener
    },
    webRequest: {
      onBeforeRequest(
        listener:
          | ((details: BrowserSniffBeforeRequestDetails, cb: (res: { cancel?: boolean }) => void) => void)
          | null
      ) {
        state.beforeRequestListener = listener
      },
      onBeforeSendHeaders(
        listener:
          | ((
              details: BrowserSniffBeforeSendHeadersDetails,
              cb: (res: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void
            ) => void)
          | null
      ) {
        state.beforeSendHeadersListener = listener
      },
      onHeadersReceived(
        listener:
          | ((details: BrowserSniffHeadersReceivedDetails, cb: (res: { cancel?: boolean }) => void) => void)
          | null
      ) {
        state.headersReceivedListener = listener
      }
    },
    async clearStorageData() {
      state.storageCleared = true
    },
    async clearCache() {
      state.cacheCleared = true
    }
  }

  const harness: FakeWindowHarness = {
    capturedOptions: options,
    state,
    window: {
      webContents: {
        session,
        setWindowOpenHandler(handler) {
          state.windowOpenHandler = handler
        },
        on: ((event: string, listener: (...args: unknown[]) => void) => {
          const list = wcListeners.get(event) ?? []
          list.push(listener)
          wcListeners.set(event, list)
        }) as BrowserSniffWindowLike['webContents']['on'],
        getTitle: () => state.title,
        getURL: () => state.currentUrl,
        async loadURL(url: string) {
          state.loadedUrls.push(url)
          state.currentUrl = url
          await onLoadUrl?.(url, harness)
        }
      },
      isDestroyed: () => state.destroyed,
      destroy() {
        state.destroyed = true
      }
    },
    emitBeforeRequest(details) {
      let out: { cancel?: boolean } = {}
      state.beforeRequestListener?.(details, (res) => {
        out = res
      })
      return out
    },
    emitBeforeSendHeaders(details) {
      let out: { cancel?: boolean } = {}
      state.beforeSendHeadersListener?.(details, (res) => {
        out = res
      })
      return out
    },
    emitHeadersReceived(details) {
      let out: { cancel?: boolean } = {}
      state.headersReceivedListener?.(details, (res) => {
        out = res
      })
      return out
    },
    emitWillNavigate(url) {
      let prevented = false
      const event = {
        preventDefault() {
          prevented = true
        }
      }
      for (const fn of wcListeners.get('will-navigate') ?? []) fn(event, url)
      return prevented
    },
    emitWillRedirect(url) {
      let prevented = false
      const event = {
        preventDefault() {
          prevented = true
        }
      }
      for (const fn of wcListeners.get('will-redirect') ?? []) fn(event, url)
      return prevented
    },
    emitWillDownload() {
      let prevented = false
      let cancelled = false
      willDownloadListener?.(
        {
          preventDefault() {
            prevented = true
          }
        },
        {
          cancel() {
            cancelled = true
          }
        }
      )
      return { prevented, cancelled }
    },
    emitPageTitle(title) {
      state.title = title
      for (const fn of wcListeners.get('page-title-updated') ?? []) fn({}, title)
    },
    emitDidFinishLoad() {
      for (const fn of wcListeners.get('did-finish-load') ?? []) fn()
    }
  }

  return harness
}

test('安全窗口基线配置：强沙箱、隐藏窗口、禁 preload、非持久化内存分区', () => {
  const opts = buildIsolatedSniffWindowOptions()
  assert.equal(BROWSER_SNIFF_EXTENSION_ID, 'browser-sniff')
  assert.equal(opts.show, false)
  assert.equal(opts.sandbox, true)
  assert.equal(opts.contextIsolation, true)
  assert.equal(opts.nodeIntegration, false)
  assert.equal(opts.preload, undefined)
  assert.equal(opts.partition.startsWith('persist:'), false)
  assert.ok(opts.partition.length > 10)
})

test('域名白名单校验与前缀拼接绕过防御', async () => {
  assert.equal(isAllowedSniffDomain('douyin.com', DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS), true)
  assert.equal(isAllowedSniffDomain('www.douyin.com', DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS), true)
  assert.equal(isAllowedSniffDomain('v.douyin.com', DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS), true)
  assert.equal(isAllowedSniffDomain('www.bilibili.com', DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS), true)
  assert.equal(isAllowedSniffDomain('evildouyin.com', DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS), false)
  assert.equal(isAllowedSniffDomain('example.com', DEFAULT_BROWSER_SNIFF_ALLOWED_DOMAINS), false)

  const resolver = new BrowserSniffResolver({ useGlobalConcurrencyLock: false })
  await assert.rejects(
    () => resolver.resolve({ url: 'https://example.com/video/123' }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.domainNotAllowed
  )
  await assert.rejects(
    () => resolver.resolve({ url: 'https://evildouyin.com/video/123' }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.domainNotAllowed
  )
  await assert.rejects(
    () => resolver.resolve({ url: 'https://user:pass@www.douyin.com/video/123' }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.domainNotAllowed
  )
})

test('协议拦截：禁止 ztools:// / file:// / javascript: 目标与子请求', async () => {
  const resolver = new BrowserSniffResolver({ useGlobalConcurrencyLock: false })
  for (const blocked of ['ztools://settings', 'file:///C:/Windows/win.ini', 'javascript:alert(1)']) {
    await assert.rejects(
      () => resolver.resolve({ url: blocked }),
      (err: unknown) =>
        err instanceof ZToolsError &&
        err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.protocolBlocked
    )
  }

  let capturedHarness: FakeWindowHarness | null = null
  const runtimeResolver = new BrowserSniffResolver({
    useGlobalConcurrencyLock: false,
    settleDelayMs: 0,
    windowFactory(opts) {
      capturedHarness = createFakeWindowHarness(opts, (_url, h) => {
        // 验证子请求非 http/https 协议一律被 webRequest 拦截取消
        assert.equal(h.emitBeforeRequest({ url: 'ztools://internal/ping' }).cancel, true)
        assert.equal(h.emitBeforeRequest({ url: 'file:///etc/passwd' }).cancel, true)
        assert.equal(h.emitBeforeRequest({ url: 'javascript:void(0)' }).cancel, true)
        // 验证权限、弹窗与下载护栏
        let granted: boolean | null = null
        h.state.permissionHandler?.({}, 'media', (g) => {
          granted = g
        })
        assert.equal(granted, false)
        assert.deepEqual(h.state.windowOpenHandler?.({ url: 'https://www.douyin.com/popup' }), { action: 'deny' })
        assert.deepEqual(h.emitWillDownload(), { prevented: true, cancelled: true })
        // 触发内部协议导航立即中止
        assert.equal(h.emitWillNavigate('ztools://escape'), true)
      })
      return capturedHarness.window
    }
  })

  await assert.rejects(
    () => runtimeResolver.resolve({ url: 'https://www.douyin.com/video/7001' }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.protocolBlocked
  )
  assert.equal(capturedHarness!.state.destroyed, true)
  assert.equal(capturedHarness!.state.storageCleared, true)
})

test('捕获真实媒体流并剥离 Cookie/Authorization，结束后销毁窗口并清空存储', async () => {
  const cleanHeaders = sanitizeForwardHeaders({
    Referer: 'https://www.bilibili.com/video/BV1xx',
    'User-Agent': 'Mozilla/5.0 TestAgent',
    Cookie: 'SESSDATA=secret-must-drop',
    Authorization: 'Bearer secret-token'
  })
  assert.deepEqual(cleanHeaders, {
    Referer: 'https://www.bilibili.com/video/BV1xx',
    'User-Agent': 'Mozilla/5.0 TestAgent'
  })

  let harness: FakeWindowHarness | null = null
  const resolver = new BrowserSniffResolver({
    useGlobalConcurrencyLock: false,
    settleDelayMs: 0,
    windowFactory(opts) {
      harness = createFakeWindowHarness(opts, (_url, h) => {
        h.state.title = 'Demo Stream Video'
        const mediaUrl = 'https://cdn.bilivideo.com/stream/master.m3u8?token=abc'
        h.emitBeforeSendHeaders({
          url: mediaUrl,
          requestHeaders: {
            Referer: 'https://www.bilibili.com/video/BV1xx',
            'User-Agent': 'Mozilla/5.0 ZToolsSniff',
            Cookie: 'secret=1'
          }
        })
        h.emitHeadersReceived({
          url: mediaUrl,
          statusCode: 200,
          responseHeaders: {
            'content-type': ['application/vnd.apple.mpegurl'],
            'content-length': ['204800']
          }
        })
      })
      return harness.window
    }
  })

  const result = await resolver.resolve({ url: 'https://www.bilibili.com/video/BV1xx' })
  assert.equal(result.mediaUrl, 'https://cdn.bilivideo.com/stream/master.m3u8?token=abc')
  assert.equal(result.container, 'm3u8')
  assert.equal(result.title, 'Demo Stream Video')
  assert.equal(result.headers.Referer, 'https://www.bilibili.com/video/BV1xx')
  assert.equal(result.headers['User-Agent'], 'Mozilla/5.0 ZToolsSniff')
  assert.equal('Cookie' in result.headers, false, '严禁透传 Cookie')
  assert.equal('cookie' in result.headers, false, '严禁透传 cookie')

  assert.equal(harness!.capturedOptions.preload, undefined)
  assert.equal(harness!.capturedOptions.partition.startsWith('persist:'), false)
  assert.equal(harness!.state.destroyed, true)
  assert.equal(harness!.state.storageCleared, true)

  const probe = toDownloadStreamProbeResponse(result)
  assert.equal(probe.title, 'Demo Stream Video')
  assert.equal(probe.tracks.length, 1)
  assert.equal(probe.tracks[0]!.container, 'm3u8')
  assert.equal(probe.tracks[0]!.sizeBytes, 204800)
})

test('全局并发上限 1：第二个并发嗅探请求立即返回并发受限错误', async () => {
  let releaseFirst!: () => void
  const firstHold = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })

  const resolverA = new BrowserSniffResolver({
    useGlobalConcurrencyLock: true,
    settleDelayMs: 0,
    windowFactory(opts) {
      const h = createFakeWindowHarness(opts, async () => {
        await firstHold
        h.emitHeadersReceived({
          url: 'https://cdn.example.com/v.mp4',
          responseHeaders: { 'content-type': 'video/mp4' }
        })
      })
      return h.window
    }
  })
  const resolverB = new BrowserSniffResolver({
    useGlobalConcurrencyLock: true,
    settleDelayMs: 0,
    windowFactory(opts) {
      return createFakeWindowHarness(opts).window
    }
  })

  const firstPromise = resolverA.resolve({ url: 'https://www.douyin.com/video/1', timeoutMs: 5000 })
  await Promise.resolve()

  await assert.rejects(
    () => resolverB.resolve({ url: 'https://www.kuaishou.com/short-video/2', timeoutMs: 5000 }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.concurrencyLimited
  )

  releaseFirst()
  const res = await firstPromise
  assert.equal(res.container, 'mp4')
})

test('超时与 AbortSignal 取消均立即销毁窗口并清理内存存储', async () => {
  let timeoutHarness: FakeWindowHarness | null = null
  const timeoutResolver = new BrowserSniffResolver({
    useGlobalConcurrencyLock: false,
    windowFactory(opts) {
      timeoutHarness = createFakeWindowHarness(opts)
      return timeoutHarness.window
    }
  })

  await assert.rejects(
    () => timeoutResolver.resolve({ url: 'https://www.xiaohongshu.com/explore/1', timeoutMs: 60 }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.timeout
  )
  assert.equal(timeoutHarness!.state.destroyed, true)
  assert.equal(timeoutHarness!.state.storageCleared, true)

  let abortHarness: FakeWindowHarness | null = null
  const abortController = new AbortController()
  const abortResolver = new BrowserSniffResolver({
    useGlobalConcurrencyLock: false,
    windowFactory(opts) {
      abortHarness = createFakeWindowHarness(opts, () => {
        setTimeout(() => abortController.abort(), 15)
      })
      return abortHarness.window
    }
  })

  await assert.rejects(
    () =>
      abortResolver.resolve({
        url: 'https://www.xiaohongshu.com/explore/2',
        timeoutMs: 5000,
        signal: abortController.signal
      }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.cancelled
  )
  assert.equal(abortHarness!.state.destroyed, true)
  assert.equal(abortHarness!.state.storageCleared, true)
})

test('合规红线：遇到验证码 / 滑块 / Turnstile / 人机校验立即失败返回 CAPTCHA_OR_HUMAN_VERIFICATION_REQUIRED', async () => {
  assert.equal(detectCaptchaOrVerification({ url: 'https://www.douyin.com/verify/slider' }), true)
  assert.equal(detectCaptchaOrVerification({ title: '请完成滑块验证以继续' }), true)
  assert.equal(detectCaptchaOrVerification({ url: 'https://challenges.cloudflare.com/turnstile/v0' }), true)
  assert.equal(detectCaptchaOrVerification({ url: 'https://www.bilibili.com/video/BV1abc', title: 'Normal Video' }), false)

  // 场景 1：页面标题命中人机验证
  let h1: FakeWindowHarness | null = null
  const r1 = new BrowserSniffResolver({
    useGlobalConcurrencyLock: false,
    windowFactory(opts) {
      h1 = createFakeWindowHarness(opts, (_url, h) => {
        h.emitPageTitle('安全验证 - 请完成人机验证')
      })
      return h1.window
    }
  })
  await assert.rejects(
    () => r1.resolve({ url: 'https://www.douyin.com/video/700101', timeoutMs: 2000 }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.captchaRequired
  )
  assert.equal(h1!.state.destroyed, true)
  assert.equal(h1!.state.storageCleared, true)

  // 场景 2：重定向至验证码页
  let h2: FakeWindowHarness | null = null
  const r2 = new BrowserSniffResolver({
    useGlobalConcurrencyLock: false,
    windowFactory(opts) {
      h2 = createFakeWindowHarness(opts, (_url, h) => {
        h.emitWillRedirect('https://www.douyin.com/captcha?scene=slider')
      })
      return h2.window
    }
  })
  await assert.rejects(
    () => r2.resolve({ url: 'https://www.douyin.com/video/700102', timeoutMs: 2000 }),
    (err: unknown) =>
      err instanceof ZToolsError &&
      err.details?.public?.sniffCode === BROWSER_SNIFF_ERROR_CODES.captchaRequired
  )
  assert.equal(h2!.state.destroyed, true)
  assert.equal(h2!.state.storageCleared, true)
})
