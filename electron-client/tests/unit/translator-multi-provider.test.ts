import assert from 'node:assert/strict'
import test from 'node:test'
import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import { toLocalizedPublicError } from '../../src/main/ipc/error-localizer.js'
import {
  AiOpenAICompatibleProvider,
  OfflineTranslationProvider,
  PublicOnlineTranslationProvider,
  TranslatorError,
  TranslatorService,
  type TranslatorConfig
} from '../../src/main/services/translator-service.js'

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

test('OfflineTranslationProvider: 命中基础与扩展高频开发词条并准确标记 offline 引擎', async () => {
  const service = new TranslatorService({
    initialConfig: { mode: 'offline' }
  })

  const r1 = await service.translate('pull request', { targetLanguage: 'zh-CN' })
  assert.equal(r1.translatedText, '拉取请求')
  assert.equal(r1.engine, 'offline')
  assert.equal(r1.cached, undefined)

  const r1Cached = await service.translate('pull request', { targetLanguage: 'zh-CN' })
  assert.equal(r1Cached.translatedText, '拉取请求')
  assert.equal(r1Cached.engine, 'offline')
  assert.equal(r1Cached.cached, true)

  const r2 = await service.translate('剪贴板', { targetLanguage: 'en' })
  assert.equal(r2.translatedText, 'Clipboard')
  assert.equal(r2.engine, 'offline')

  const directOffline = new OfflineTranslationProvider()
  await assert.rejects(
    () => directOffline.translate('nonexistent-complex-paragraph-xyz', 'en', 'zh-CN'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_OFFLINE_NOT_FOUND'
  )
})

test('getConfig / setConfig: 深拷贝隔离、触发持久化回调且变更后刷新缓存', async () => {
  const persisted: TranslatorConfig[] = []
  let onlineCalls = 0
  let aiCalls = 0

  const service = new TranslatorService({
    initialConfig: { mode: 'online', enableOnline: true },
    onConfigChanged: (cfg) => {
      persisted.push(cfg)
    },
    onlineProvider: {
      translate: async () => {
        onlineCalls += 1
        return { translatedText: '来自公共在线的译文' }
      }
    },
    aiProvider: {
      translate: async () => {
        aiCalls += 1
        return { translatedText: '来自 AI 模型的译文' }
      }
    }
  })

  const cfg1 = service.getConfig()
  assert.equal(cfg1.mode, 'online')
  cfg1.mode = 'offline'
  assert.equal(service.getConfig().mode, 'online')

  const resOnline = await service.translate('unlisted phrase for routing')
  assert.equal(resOnline.engine, 'web')
  assert.equal(onlineCalls, 1)

  const updated = service.setConfig({
    mode: 'ai',
    ai: {
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:7b'
    }
  })
  assert.equal(updated.mode, 'ai')
  assert.equal(updated.ai?.model, 'qwen2.5:7b')
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0]?.mode, 'ai')

  const resAi = await service.translate('unlisted phrase for routing')
  assert.equal(resAi.engine, 'ai')
  assert.equal(resAi.translatedText, '来自 AI 模型的译文')
  assert.equal(aiCalls, 1)
})

test('AiOpenAICompatibleProvider: 支持 BYOK 带 Key 与本机 Ollama 免 Key，并精确标注 engine=ai', async () => {
  const capturedRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = new Headers(init?.headers)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    capturedRequests.push({ url, headers, body })
    return createJsonResponse({
      choices: [{ message: { role: 'assistant', content: '  零拷贝持久化机制  ' } }]
    })
  }

  // 1) BYOK DeepSeek 带 apiKey
  const service = new TranslatorService({
    initialConfig: {
      mode: 'ai',
      ai: {
        baseUrl: 'https://api.deepseek.com/v1/',
        apiKey: 'sk-test-token',
        model: 'deepseek-chat'
      }
    },
    fetcher: mockFetch
  })

  const res1 = await service.translate('zero-copy persistence mechanism', { targetLanguage: 'zh-CN' })
  assert.equal(res1.translatedText, '零拷贝持久化机制')
  assert.equal(res1.engine, 'ai')
  assert.equal(capturedRequests[0]?.url, 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(capturedRequests[0]?.headers.get('authorization'), 'Bearer sk-test-token')
  assert.equal(capturedRequests[0]?.body.model, 'deepseek-chat')

  // 2) 本机 Ollama 无 apiKey
  service.setConfig({
    mode: 'ai',
    ai: {
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'llama3.2'
    }
  })

  const res2 = await service.translate('local ollama inference test', { targetLanguage: 'zh-CN' })
  assert.equal(res2.engine, 'ai')
  assert.equal(capturedRequests[1]?.url, 'http://127.0.0.1:11434/v1/chat/completions')
  assert.equal(capturedRequests[1]?.headers.get('authorization'), null)
  assert.equal(capturedRequests[1]?.body.model, 'llama3.2')
})

test('PublicOnlineTranslationProvider: 正确拼接 langpair 并标注 engine=web', async () => {
  const requestedUrls: string[] = []
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    requestedUrls.push(url)
    return createJsonResponse({
      responseStatus: 200,
      responseData: {
        translatedText: '分布式事件总线',
        match: 0.92
      }
    })
  }

  const service = new TranslatorService({
    initialConfig: {
      mode: 'online',
      onlineEndpoint: 'https://api.mymemory.translated.net/get'
    },
    fetcher: mockFetch
  })

  const res = await service.translate('distributed event bus', { targetLanguage: 'zh-CN' })
  assert.equal(res.translatedText, '分布式事件总线')
  assert.equal(res.engine, 'web')
  assert.equal(requestedUrls.length, 1)
  const parsed = new URL(requestedUrls[0]!)
  assert.equal(parsed.searchParams.get('q'), 'distributed event bus')
  assert.equal(parsed.searchParams.get('langpair'), 'en|zh-CN')
})

test('mode=auto 顺位路由与单次 engine 覆盖及 translateSelected 兼容签名', async () => {
  let aiHits = 0
  let onlineHits = 0

  const service = new TranslatorService({
    initialConfig: {
      mode: 'auto',
      enableOnline: true
    },
    aiProvider: {
      translate: async (text) => {
        aiHits += 1
        return { translatedText: `AI:${text}` }
      }
    },
    onlineProvider: {
      translate: async (text) => {
        onlineHits += 1
        return { translatedText: `WEB:${text}` }
      }
    }
  })

  // 1) 高频词零延迟命中离线词典，不触发网络
  const hitOffline = await service.translate('hello world')
  assert.equal(hitOffline.engine, 'offline')
  assert.equal(hitOffline.translatedText, '你好，世界')
  assert.equal(aiHits, 0)
  assert.equal(onlineHits, 0)

  // 2) 未配 AI 时，离线未命中自动走公共在线翻译
  const hitOnline = await service.translate('adaptive layout engine')
  assert.equal(hitOnline.engine, 'web')
  assert.equal(hitOnline.translatedText, 'WEB:adaptive layout engine')
  assert.equal(onlineHits, 1)

  // 3) 配置 AI 后，离线未命中优先走 AI
  service.setConfig({
    ai: {
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'local-model'
    }
  })
  const hitAi = await service.translate('adaptive layout engine')
  assert.equal(hitAi.engine, 'ai')
  assert.equal(hitAi.translatedText, 'AI:adaptive layout engine')
  assert.equal(aiHits, 1)

  // 4) 单次 options.engine 覆盖 + translateSelected 支持对象 options 与旧位置参数
  const overrideOnline = await service.translateSelected('adaptive layout engine', {
    sourceLanguage: 'en',
    targetLanguage: 'zh-CN',
    engine: 'online'
  })
  assert.equal(overrideOnline.engine, 'web')
  assert.equal(overrideOnline.translatedText, 'WEB:adaptive layout engine')

  const legacySelected = await service.translateSelected('hello', 'zh-CN')
  assert.equal(legacySelected.engine, 'offline')
  assert.equal(legacySelected.translatedText, '你好')
})

test('破坏性异常断言: mode=ai 未配置模型时抛明确错误码与中文指引', async () => {
  const service = new TranslatorService({
    initialConfig: { mode: 'ai' }
  })

  await assert.rejects(
    () => service.translate('some complex text'),
    (err: unknown) => {
      assert.ok(err instanceof TranslatorError)
      assert.equal(err.translatorCode, 'TRANSLATOR_AI_NOT_CONFIGURED')
      assert.match(err.message, /AI/)
      assert.match(err.message, /baseUrl/)
      return true
    }
  )
})

test('破坏性异常断言: AI 引擎 HTTP 500、空译文与超时均显式抛错，绝不伪造成功', async () => {
  // HTTP 500
  const provider500 = new AiOpenAICompatibleProvider({
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-1',
    model: 'gpt-4o-mini',
    fetcher: async () => new Response('Internal Server Error', { status: 500 })
  })
  await assert.rejects(
    () => provider500.translate('test', 'en', 'zh-CN'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_AI_HTTP_ERROR'
  )

  // 空译文
  const providerEmpty = new AiOpenAICompatibleProvider({
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    fetcher: async () => createJsonResponse({ choices: [{ message: { content: '   ' } }] })
  })
  await assert.rejects(
    () => providerEmpty.translate('test', 'en', 'zh-CN'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_AI_EMPTY_TRANSLATION'
  )

  // 超时中止
  const providerTimeout = new AiOpenAICompatibleProvider({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5',
    timeoutMs: 30,
    fetcher: async (_input, init) =>
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
  })
  await assert.rejects(
    () => providerTimeout.translate('slow text', 'en', 'zh-CN'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_AI_TIMEOUT'
  )
})

test('破坏性异常断言: PublicOnlineTranslationProvider 遇到非200、配额告警、空译文或原样未翻时显式报错', async () => {
  const providerHttpErr = new PublicOnlineTranslationProvider({
    fetcher: async () => new Response('Bad Gateway', { status: 502 })
  })
  await assert.rejects(
    () => providerHttpErr.translate('hello world xyz', 'en', 'zh-CN'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_ONLINE_HTTP_ERROR'
  )

  const providerApiErr = new PublicOnlineTranslationProvider({
    fetcher: async () =>
      createJsonResponse({
        responseStatus: 403,
        responseDetails: 'QUERY LIMIT EXCEEDED',
        responseData: { translatedText: '' }
      })
  })
  await assert.rejects(
    () => providerApiErr.translate('hello world xyz', 'en', 'zh-CN'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_ONLINE_API_ERROR'
  )

  const providerWarning = new PublicOnlineTranslationProvider({
    fetcher: async () =>
      createJsonResponse({
        responseStatus: 200,
        responseData: {
          translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY.'
        }
      })
  })
  await assert.rejects(
    () => providerWarning.translate('hello world xyz', 'en', 'zh-CN'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_ONLINE_QUOTA_OR_PAIR_ERROR'
  )

  const providerUntranslated = new PublicOnlineTranslationProvider({
    fetcher: async () =>
      createJsonResponse({
        responseStatus: 200,
        responseData: {
          translatedText: 'hello world xyz',
          match: 0
        }
      })
  })
  await assert.rejects(
    () => providerUntranslated.translate('hello world xyz', 'en', 'zh-CN'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_ONLINE_UNTRANSLATED'
  )
})

test('破坏性异常断言: auto 模式下离线未命中且无可用在线/AI 或全部失败、空文本、取消信号、非法模式均明确报错', async () => {
  // 1) 关闭在线且未配 AI
  const disabledService = new TranslatorService({
    initialConfig: { mode: 'auto', enableOnline: false }
  })
  await assert.rejects(
    () => disabledService.translate('unrecorded long sentence for failure test'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_NO_AVAILABLE_PROVIDER'
  )

  // 2) AI 和在线全部失败
  const allFailService = new TranslatorService({
    initialConfig: {
      mode: 'auto',
      enableOnline: true,
      ai: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen' }
    },
    aiProvider: {
      translate: async () => {
        throw new Error('Ollama connection refused')
      }
    },
    onlineProvider: {
      translate: async () => {
        throw new Error('DNS lookup failed')
      }
    }
  })
  await assert.rejects(
    () => allFailService.translate('unrecorded long sentence for failure test'),
    (err: unknown) => {
      assert.ok(err instanceof TranslatorError)
      assert.equal(err.translatorCode, 'TRANSLATOR_ALL_PROVIDERS_FAILED')
      assert.match(err.message, /Ollama connection refused/)
      assert.match(err.message, /DNS lookup failed/)
      return true
    }
  )

  // 3) 空输入与已取消 AbortSignal
  await assert.rejects(
    () => disabledService.translate('   '),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_EMPTY_INPUT'
  )

  const abortedController = new AbortController()
  abortedController.abort()
  await assert.rejects(
    () => disabledService.translate('hello', { signal: abortedController.signal }),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_ABORTED'
  )

  // 4) 非法模式校验
  assert.throws(
    () => disabledService.setConfig({ mode: 'invalid' as unknown as 'auto' }),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_INVALID_MODE'
  )
})

test('宿主错误映射: TranslatorError 是带标准码的 ZToolsError，经 IPC 出口保留具体原因而不是“宿主内部错误”', async () => {
  const offline = new TranslatorService({ initialConfig: { mode: 'offline' } })
  const offlineErr = await offline.translate('computer-not-in-dictionary').then(() => null, (e: unknown) => e)
  assert.ok(offlineErr instanceof ZToolsError)
  assert.equal(offlineErr.code, errorCodes.notSupported)
  // 消息在抛出时已按当前语言生成：当前语言下原样交给插件；任何语言下都保留错误码与细分原因
  assert.equal(toLocalizedPublicError(offlineErr).message, offlineErr.message)
  assert.doesNotMatch(offlineErr.message, /computer-not-in-dictionary/, '错误消息不回显用户原文')
  for (const locale of ['zh-CN', 'en-US'] as const) {
    const exposed = toLocalizedPublicError(offlineErr, locale)
    assert.equal(exposed.code, errorCodes.notSupported)
    assert.deepEqual(exposed.details, { hostCode: 'TRANSLATOR_OFFLINE_NOT_FOUND' })
    assert.ok(exposed.message.trim().length > 0)
  }

  const ai = new TranslatorService({ initialConfig: { mode: 'ai' } })
  const aiErr = await ai.translate('anything').then(() => null, (e: unknown) => e)
  assert.ok(aiErr instanceof TranslatorError)
  const aiPublic = toLocalizedPublicError(aiErr, 'zh-CN')
  assert.equal(aiPublic.code, errorCodes.serviceUnavailable)
  assert.deepEqual(aiPublic.details, { hostCode: 'TRANSLATOR_AI_NOT_CONFIGURED' })

  const aborted = new AbortController(); aborted.abort()
  const abortErr = await ai.translate('x', { signal: aborted.signal }).then(() => null, (e: unknown) => e)
  assert.ok(abortErr instanceof TranslatorError)
  assert.equal(abortErr.code, errorCodes.cancelled)
})

test('超长文本: 默认公共接口超过 500 字前置拒绝且不发请求；恰好 500 字放行；服务端长度拒绝同样映射；auto 单引擎失败返回具体原因', async () => {
  let calls = 0
  const fetcher = (async () => { calls += 1; return createJsonResponse({ responseStatus: 200, responseData: { translatedText: '好' } }) }) as typeof fetch
  const provider = new PublicOnlineTranslationProvider({ fetcher })
  await assert.rejects(
    () => provider.translate('字'.repeat(501), 'zh-CN', 'en'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_ONLINE_TEXT_TOO_LONG' && /500/.test(err.message)
  )
  assert.equal(calls, 0, '超长时不得请求在线接口')
  assert.equal((await provider.translate('字'.repeat(500), 'zh-CN', 'en')).translatedText, '好')
  assert.equal(calls, 1)

  // 自定义端点不受默认接口 500 字限制
  const custom = new PublicOnlineTranslationProvider({ endpoint: 'https://translate.example.test/get', fetcher })
  assert.equal((await custom.translate('字'.repeat(800), 'zh-CN', 'en')).translatedText, '好')

  const rejected = new PublicOnlineTranslationProvider({
    endpoint: 'https://translate.example.test/get',
    fetcher: (async () => createJsonResponse({ responseStatus: 403, responseDetails: 'QUERY LENGTH LIMIT EXCEEDED. MAX ALLOWED QUERY : 500 CHARS' })) as typeof fetch
  })
  await assert.rejects(
    () => rejected.translate('long text', 'en', 'zh-CN'),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_ONLINE_TEXT_TOO_LONG'
  )

  const auto = new TranslatorService({ initialConfig: { mode: 'auto', enableOnline: true }, fetcher })
  await assert.rejects(
    () => auto.translate('今天天气很好。'.repeat(80)),
    (err: unknown) => err instanceof TranslatorError && err.translatorCode === 'TRANSLATOR_ONLINE_TEXT_TOO_LONG'
  )
})
