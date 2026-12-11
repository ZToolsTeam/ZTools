/**
 * ZTools Translator Service (M1.5-10)
 * 
 * 本地化工程改造：
 * - 彻底解除云端商业锁定：100% 本地开源免费；
 * - 结合选中文本自动带入多语言极速翻译；
 * - 多源插拔适配器：支持本地极速离线词库/规则引擎、公共免费开放接口以及 BYOK 大模型（DeepSeek / OpenAI）；
 * - 内置语言智能探测、本地 LRU 缓存与历史翻译记录。
 */

import crypto from 'node:crypto'
import { errorCodes, ZToolsError, type ZToolsErrorCode } from '../../contracts/errors.js'
import { getResolvedLocale } from '../i18n/index.js'
import {
  OFFLINE_DICTIONARY,
  SUPPORTED_LANGUAGES,
  type SupportedLanguage
} from './translator.zh-data.js'

export { SUPPORTED_LANGUAGES, type SupportedLanguage }

const DEFAULT_ONLINE_ENDPOINT = 'https://api.mymemory.translated.net/get'
const DEFAULT_AI_TIMEOUT_MS = 15_000
const DEFAULT_ONLINE_TIMEOUT_MS = 10_000

const VALID_TRANSLATOR_MODES = new Set<TranslatorMode>(['auto', 'online', 'ai', 'offline'])

/**
 * 常见开发与办公高频扩展离线词条（与静态基础词典合并）
 */
const EXTENDED_OFFLINE_DICTIONARY: Record<string, Record<string, string>> = {
  'zh-CN': {
    commit: '提交',
    branch: '分支',
    merge: '合并',
    'pull request': '拉取请求',
    deploy: '部署',
    debug: '调试',
    refactor: '重构',
    repository: '代码仓库',
    terminal: '终端',
    clipboard: '剪贴板',
    translate: '翻译',
    translation: '翻译',
    screenshot: '截图',
    shortcut: '快捷键',
    plugin: '插件',
    extension: '扩展',
    configuration: '配置',
    database: '数据库',
    endpoint: '接口地址',
    timeout: '超时',
    authentication: '身份认证',
    permission: '权限',
    notification: '通知',
    workspace: '工作区',
    cache: '缓存',
    workflow: '工作流',
    summary: '摘要',
    review: '审查',
    release: '发布',
    fallback: '兜底回退',
    snapshot: '快照',
    selection: '选区'
  },
  en: {
    提交: 'Commit',
    分支: 'Branch',
    合并: 'Merge',
    拉取请求: 'Pull request',
    部署: 'Deploy',
    调试: 'Debug',
    重构: 'Refactor',
    代码仓库: 'Repository',
    终端: 'Terminal',
    剪贴板: 'Clipboard',
    翻译: 'Translate',
    截图: 'Screenshot',
    快捷键: 'Shortcut',
    插件: 'Plugin',
    扩展: 'Extension',
    配置: 'Configuration',
    数据库: 'Database',
    接口地址: 'Endpoint',
    超时: 'Timeout',
    身份认证: 'Authentication',
    权限: 'Permission',
    通知: 'Notification',
    工作区: 'Workspace',
    缓存: 'Cache',
    工作流: 'Workflow',
    摘要: 'Summary',
    审查: 'Review',
    发布: 'Release',
    兜底回退: 'Fallback',
    快照: 'Snapshot',
    选区: 'Selection'
  }
}

function _translatorText(zh: string, en: string): string {
  return getResolvedLocale() === 'zh-CN' ? zh : en
}

export type TranslatorMode = 'auto' | 'online' | 'ai' | 'offline'
export type TranslationEngine = 'offline' | 'web' | 'ai'
export type TranslateEngineOverride = TranslatorMode | 'web'

export interface TranslatorAiConfig {
  baseUrl: string
  apiKey?: string | undefined
  model: string
}

export interface TranslatorConfig {
  mode: TranslatorMode
  enableOnline?: boolean | undefined
  onlineEndpoint?: string | undefined
  ai?: TranslatorAiConfig | undefined
}

export interface TranslateOptions {
  sourceLanguage?: string | undefined
  targetLanguage?: string | undefined
  engine?: TranslateEngineOverride | undefined
  signal?: AbortSignal | undefined
}

export interface TranslateResult {
  readonly originalText: string
  readonly translatedText: string
  readonly sourceLanguage: string
  readonly targetLanguage: string
  readonly detectedSourceLanguage?: string
  readonly engine: TranslationEngine
  readonly cached?: boolean
}

export interface TranslationHistoryItem extends TranslateResult {
  readonly id: string
  readonly timestamp: number
}

export interface TranslationProviderResult {
  translatedText: string
  detectedSourceLanguage?: string | undefined
}

export interface TranslationProvider {
  translate(
    text: string,
    sourceLang: string,
    targetLang: string,
    signal?: AbortSignal
  ): Promise<TranslationProviderResult>
}

export interface AiOpenAICompatibleProviderOptions {
  baseUrl?: string | undefined
  apiKey?: string | undefined
  model?: string | undefined
  getConfig?: (() => TranslatorAiConfig | undefined) | undefined
  fetcher?: typeof fetch | undefined
  timeoutMs?: number | undefined
}

export interface PublicOnlineTranslationProviderOptions {
  endpoint?: string | undefined
  getEndpoint?: (() => string | undefined) | undefined
  fetcher?: typeof fetch | undefined
  timeoutMs?: number | undefined
}

export interface TranslatorServiceOptions {
  initialConfig?: Partial<TranslatorConfig> | undefined
  onConfigChanged?: ((config: TranslatorConfig) => void) | undefined
  fetcher?: typeof fetch | undefined
  offlineProvider?: TranslationProvider | undefined
  onlineProvider?: TranslationProvider | undefined
  aiProvider?: TranslationProvider | undefined
  customProvider?: TranslationProvider | undefined
  customProviderEngine?: TranslationEngine | undefined
}

/** MyMemory 公共接口单次查询上限（字符），超过会被服务端以 QUERY LENGTH LIMIT EXCEEDED 拒绝 */
export const PUBLIC_ONLINE_MAX_QUERY_CHARS = 500

/** 翻译细分错误码 → 宿主标准错误码：IPC 出口据此返回明确错误，而不是一律变成“宿主内部错误” */
const TRANSLATOR_HOST_ERROR_CODES: Readonly<Record<string, ZToolsErrorCode>> = {
  TRANSLATOR_ABORTED: errorCodes.cancelled,
  TRANSLATOR_EMPTY_INPUT: errorCodes.invalidRequest,
  TRANSLATOR_NO_SELECTED_TEXT: errorCodes.invalidRequest,
  TRANSLATOR_INVALID_MODE: errorCodes.invalidRequest,
  TRANSLATOR_AI_INVALID_BASE_URL: errorCodes.invalidRequest,
  TRANSLATOR_ONLINE_TEXT_TOO_LONG: errorCodes.invalidRequest,
  TRANSLATOR_OFFLINE_NOT_FOUND: errorCodes.notSupported,
  TRANSLATOR_AI_NOT_CONFIGURED: errorCodes.serviceUnavailable,
  TRANSLATOR_NO_AVAILABLE_PROVIDER: errorCodes.serviceUnavailable,
  TRANSLATOR_FETCH_UNAVAILABLE: errorCodes.serviceUnavailable,
  TRANSLATOR_AI_TIMEOUT: errorCodes.requestTimeout,
  TRANSLATOR_ONLINE_TIMEOUT: errorCodes.requestTimeout
}

/**
 * 翻译服务业务错误：继承宿主 ZToolsError，code 为宿主标准错误码，translatorCode 为细分原因；
 * 细分码同时作为 details.hostCode 与 details.public.hostCode 交给插件，消息本身已按当前语言生成。
 */
export class TranslatorError extends ZToolsError {
  public readonly translatorCode: string

  constructor(translatorCode: string, message: string) {
    super(TRANSLATOR_HOST_ERROR_CODES[translatorCode] ?? errorCodes.networkError, message, {
      hostCode: translatorCode,
      public: { hostCode: translatorCode }
    })
    this.name = 'TranslatorError'
    this.translatorCode = translatorCode
  }
}

export function normalizeLanguageCode(lang?: string): string {
  const raw = String(lang || '').trim()
  if (!raw) return 'auto'
  const lower = raw.toLowerCase()
  if (lower === 'auto') return 'auto'
  if (lower === 'zh' || lower === 'zh-cn' || lower === 'zh-hans' || lower === 'zh_cn') return 'zh-CN'
  if (lower === 'zh-tw' || lower === 'zh-hant' || lower === 'zh-hk') return 'zh-TW'
  if (lower.startsWith('en')) return 'en'
  if (lower.startsWith('ja')) return 'ja'
  if (lower.startsWith('ko')) return 'ko'
  if (lower.startsWith('fr')) return 'fr'
  if (lower.startsWith('de')) return 'de'
  if (lower.startsWith('es')) return 'es'
  if (lower.startsWith('ru')) return 'ru'
  if (lower.startsWith('pt')) return 'pt'
  if (lower.startsWith('it')) return 'it'
  return raw
}

/**
 * 组合外部 AbortSignal 与内部超时控制器，确保定时器和事件监听可靠回收
 */
function createTimedAbortContext(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void; isTimedOut: () => boolean } {
  const controller = new AbortController()
  let timedOut = false

  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason)
  }

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`Translation request timed out after ${timeoutMs}ms`))
  }, timeoutMs)

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort)
      }
    }
  }
}

function getLanguageDisplayName(code: string): string {
  const matched = SUPPORTED_LANGUAGES.find(lang => lang.code === code)
  return matched ? `${matched.name} (${matched.code})` : code
}

function isAiConfigReady(ai?: TranslatorAiConfig): ai is TranslatorAiConfig {
  return Boolean(ai && typeof ai.baseUrl === 'string' && ai.baseUrl.trim() && typeof ai.model === 'string' && ai.model.trim())
}

function cloneTranslatorConfig(config: TranslatorConfig): TranslatorConfig {
  const cloned: TranslatorConfig = {
    mode: config.mode
  }
  if (config.enableOnline !== undefined) cloned.enableOnline = config.enableOnline
  if (config.onlineEndpoint !== undefined) cloned.onlineEndpoint = config.onlineEndpoint
  if (config.ai) {
    cloned.ai = {
      baseUrl: config.ai.baseUrl,
      model: config.ai.model,
      ...(config.ai.apiKey !== undefined ? { apiKey: config.ai.apiKey } : {})
    }
  }
  return cloned
}

function isTranslationProvider(value: unknown): value is TranslationProvider {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'translate' in value &&
      typeof (value as { translate?: unknown }).translate === 'function'
  )
}

/**
 * 离线本地翻译适配器（内置基础 + 开发办公高频词典，零网络延迟）
 */
export class OfflineTranslationProvider implements TranslationProvider {
  async translate(text: string, sourceLang: string, targetLang: string): Promise<TranslationProviderResult> {
    const trimmed = text.trim()
    const lookupKey = trimmed.toLowerCase()
    const normTarget = normalizeLanguageCode(targetLang)
    const normSource = normalizeLanguageCode(sourceLang)

    const baseDict = OFFLINE_DICTIONARY[normTarget]
    const extraDict = EXTENDED_OFFLINE_DICTIONARY[normTarget]
    const matched = baseDict?.[lookupKey] ?? baseDict?.[trimmed] ?? extraDict?.[lookupKey] ?? extraDict?.[trimmed]

    if (matched) {
      return {
        translatedText: matched,
        detectedSourceLanguage: normSource === 'auto' ? (normTarget === 'zh-CN' ? 'en' : 'zh-CN') : normSource
      }
    }

    throw new TranslatorError(
      'TRANSLATOR_OFFLINE_NOT_FOUND',
      _translatorText(
        `离线词库未收录该内容（${normSource} → ${normTarget}），可切换到在线或 AI 引擎后重试`,
        `Offline dictionary has no entry for this text (${normSource} → ${normTarget}); switch to the online or AI engine and retry`
      )
    )
  }
}

/**
 * OpenAI 兼容大模型翻译适配器：
 * 支持 BYOK（DeepSeek / OpenAI / SiliconFlow）及本机免 Key 服务（Ollama / LM Studio）。
 */
export class AiOpenAICompatibleProvider implements TranslationProvider {
  private readonly staticConfig: TranslatorAiConfig | undefined
  private readonly getConfigFn: (() => TranslatorAiConfig | undefined) | undefined
  private readonly fetcher: typeof fetch
  private readonly timeoutMs: number

  constructor(options: AiOpenAICompatibleProviderOptions = {}) {
    if (options.baseUrl !== undefined || options.model !== undefined || options.apiKey !== undefined) {
      this.staticConfig = {
        baseUrl: options.baseUrl ?? '',
        model: options.model ?? '',
        ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {})
      }
    }
    this.getConfigFn = options.getConfig
    this.fetcher = options.fetcher ?? globalThis.fetch
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_AI_TIMEOUT_MS
  }

  private resolveConfig(): TranslatorAiConfig {
    const cfg = this.getConfigFn ? this.getConfigFn() : this.staticConfig
    if (!isAiConfigReady(cfg)) {
      throw new TranslatorError(
        'TRANSLATOR_AI_NOT_CONFIGURED',
        _translatorText(
          '未配置 AI 翻译模型：请填写兼容 OpenAI 的接口地址（baseUrl，例如 https://api.deepseek.com/v1 或本机 http://127.0.0.1:11434/v1）与模型名称（model）。',
          'AI translation model is not configured: please set an OpenAI-compatible baseUrl (e.g. https://api.deepseek.com/v1 or local http://127.0.0.1:11434/v1) and model name.'
        )
      )
    }

    const baseUrl = cfg.baseUrl.trim()
    if (!/^https?:\/\//i.test(baseUrl)) {
      throw new TranslatorError(
        'TRANSLATOR_AI_INVALID_BASE_URL',
        _translatorText(
          `AI 翻译接口地址无效（必须以 http:// 或 https:// 开头）：${baseUrl}`,
          `Invalid AI translation baseUrl (must start with http:// or https://): ${baseUrl}`
        )
      )
    }

    return {
      baseUrl,
      model: cfg.model.trim(),
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey.trim() } : {})
    }
  }

  private buildEndpointUrl(baseUrl: string): string {
    const trimmed = baseUrl.replace(/\/+$/, '')
    if (/\/chat\/completions$/i.test(trimmed)) {
      return trimmed
    }
    return `${trimmed}/chat/completions`
  }

  private extractAssistantText(payload: unknown): string {
    if (!payload || typeof payload !== 'object') {
      throw new TranslatorError(
        'TRANSLATOR_AI_INVALID_RESPONSE',
        _translatorText('AI 翻译接口返回了非法的 JSON 响应体', 'AI translation endpoint returned invalid JSON payload')
      )
    }
    const choices = (payload as { choices?: unknown }).choices
    if (!Array.isArray(choices) || choices.length === 0) {
      throw new TranslatorError(
        'TRANSLATOR_AI_EMPTY_CHOICES',
        _translatorText('AI 翻译接口未返回任何候选译文（choices 为空）', 'AI translation endpoint returned empty choices')
      )
    }

    const first = choices[0] as { message?: { content?: unknown }; text?: unknown } | undefined
    const content = first?.message?.content ?? first?.text

    if (typeof content === 'string') {
      const cleaned = content.trim()
      if (!cleaned) {
        throw new TranslatorError(
          'TRANSLATOR_AI_EMPTY_TRANSLATION',
          _translatorText('AI 翻译接口返回了空译文', 'AI translation endpoint returned empty text')
        )
      }
      return cleaned
    }

    if (Array.isArray(content)) {
      const joined = content
        .map(part => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : ''))
        .join('')
        .trim()
      if (joined) return joined
    }

    throw new TranslatorError(
      'TRANSLATOR_AI_EMPTY_TRANSLATION',
      _translatorText('AI 翻译接口返回内容格式不受支持或为空', 'AI translation response format is unsupported or empty')
    )
  }

  async translate(
    text: string,
    sourceLang: string,
    targetLang: string,
    signal?: AbortSignal
  ): Promise<TranslationProviderResult> {
    if (signal?.aborted) {
      throw new TranslatorError('TRANSLATOR_ABORTED', _translatorText('翻译请求已取消', 'Translation request cancelled'))
    }

    const cfg = this.resolveConfig()
    if (typeof this.fetcher !== 'function') {
      throw new TranslatorError(
        'TRANSLATOR_FETCH_UNAVAILABLE',
        _translatorText('当前运行环境缺少 fetch 接口，无法发起 AI 翻译请求', 'Global fetch is unavailable for AI translation')
      )
    }

    const endpoint = this.buildEndpointUrl(cfg.baseUrl)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    }
    if (cfg.apiKey && cfg.apiKey.length > 0) {
      headers['Authorization'] = `Bearer ${cfg.apiKey}`
    }

    const sourceDesc = sourceLang === 'auto' ? 'the detected source language' : getLanguageDisplayName(sourceLang)
    const targetDesc = getLanguageDisplayName(targetLang)
    const body = JSON.stringify({
      model: cfg.model,
      temperature: 0.1,
      messages: [
        {
          role: 'system',
          content: `You are a professional translator. Translate the user text from ${sourceDesc} into ${targetDesc}. Output ONLY the translated text without explanations, quotes, or extra commentary.`
        },
        {
          role: 'user',
          content: text
        }
      ]
    })

    const abortCtx = createTimedAbortContext(this.timeoutMs, signal)
    try {
      const response = await this.fetcher(endpoint, {
        method: 'POST',
        headers,
        body,
        signal: abortCtx.signal
      })

      if (!response.ok) {
        // 服务商原始响应体可能含账号、组织或密钥提示：只写主进程日志，经 IPC 返回给插件的消息只带状态码
        let detail = ''
        try {
          detail = (await response.text()).trim().slice(0, 300)
        } catch (readErr) {
          detail = response.statusText || (readErr instanceof Error ? readErr.message : '')
        }
        console.warn('[TranslatorService] AI provider HTTP error', { status: response.status, detail })
        const hint = response.status === 401 || response.status === 403
          ? _translatorText('，请检查 API Key 与接口地址', '; check the API key and endpoint')
          : response.status === 429
            ? _translatorText('，请求过于频繁或额度不足，请稍后重试', '; rate limited or quota exceeded, retry later')
            : ''
        throw new TranslatorError(
          'TRANSLATOR_AI_HTTP_ERROR',
          _translatorText(
            `AI 翻译请求失败（HTTP ${response.status}）${hint}`,
            `AI translation request failed (HTTP ${response.status})${hint}`
          )
        )
      }

      const data: unknown = await response.json()
      const translatedText = this.extractAssistantText(data)
      return {
        translatedText,
        detectedSourceLanguage: sourceLang === 'auto' ? detectLanguage(text) : sourceLang
      }
    } catch (err) {
      if (err instanceof TranslatorError) {
        throw err
      }
      if (abortCtx.isTimedOut()) {
        throw new TranslatorError(
          'TRANSLATOR_AI_TIMEOUT',
          _translatorText(
            `AI 翻译请求超时（超过 ${this.timeoutMs}ms）`,
            `AI translation request timed out after ${this.timeoutMs}ms`
          )
        )
      }
      if (signal?.aborted) {
        throw new TranslatorError('TRANSLATOR_ABORTED', _translatorText('翻译请求已取消', 'Translation request cancelled'))
      }
      const message = err instanceof Error ? err.message : String(err)
      throw new TranslatorError(
        'TRANSLATOR_AI_REQUEST_FAILED',
        _translatorText(`AI 翻译网络或服务异常：${message}`, `AI translation request failed: ${message}`)
      )
    } finally {
      abortCtx.cleanup()
    }
  }
}

function onlineTextTooLongError(): TranslatorError {
  return new TranslatorError(
    'TRANSLATOR_ONLINE_TEXT_TOO_LONG',
    _translatorText(
      `在线翻译单次最多 ${PUBLIC_ONLINE_MAX_QUERY_CHARS} 字，请分段翻译，或配置 AI 翻译模型后重试`,
      `Online translation accepts at most ${PUBLIC_ONLINE_MAX_QUERY_CHARS} characters per request; split the text or configure an AI model and retry`
    )
  )
}

/**
 * 免 Key 公共在线翻译适配器（默认 MyMemory，支持自定义端点与 fetcher 注入）
 */
export class PublicOnlineTranslationProvider implements TranslationProvider {
  private readonly endpoint: string
  private readonly getEndpointFn: (() => string | undefined) | undefined
  private readonly fetcher: typeof fetch
  private readonly timeoutMs: number

  constructor(options: PublicOnlineTranslationProviderOptions = {}) {
    this.endpoint = options.endpoint?.trim() || DEFAULT_ONLINE_ENDPOINT
    this.getEndpointFn = options.getEndpoint
    this.fetcher = options.fetcher ?? globalThis.fetch
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_ONLINE_TIMEOUT_MS
  }

  private resolveEndpoint(): string {
    const dynamicEndpoint = this.getEndpointFn?.()?.trim()
    return dynamicEndpoint || this.endpoint
  }

  async translate(
    text: string,
    sourceLang: string,
    targetLang: string,
    signal?: AbortSignal
  ): Promise<TranslationProviderResult> {
    if (signal?.aborted) {
      throw new TranslatorError('TRANSLATOR_ABORTED', _translatorText('翻译请求已取消', 'Translation request cancelled'))
    }

    if (typeof this.fetcher !== 'function') {
      throw new TranslatorError(
        'TRANSLATOR_FETCH_UNAVAILABLE',
        _translatorText('当前运行环境缺少 fetch 接口，无法发起在线翻译请求', 'Global fetch is unavailable for online translation')
      )
    }

    const effectiveSource = sourceLang === 'auto' ? detectLanguage(text) : sourceLang
    const endpoint = this.resolveEndpoint()
    const url = new URL(endpoint)
    // 默认公共接口单次最多 500 字符：提前给出可操作提示，避免请求后只拿到 403 英文原文（自定义端点不受此限）
    if (url.hostname === new URL(DEFAULT_ONLINE_ENDPOINT).hostname && [...text].length > PUBLIC_ONLINE_MAX_QUERY_CHARS) {
      throw onlineTextTooLongError()
    }
    url.searchParams.set('q', text)
    url.searchParams.set('langpair', `${effectiveSource}|${targetLang}`)

    const abortCtx = createTimedAbortContext(this.timeoutMs, signal)
    try {
      const response = await this.fetcher(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json'
        },
        signal: abortCtx.signal
      })

      if (!response.ok) {
        throw new TranslatorError(
          'TRANSLATOR_ONLINE_HTTP_ERROR',
          _translatorText(
            `公共在线翻译请求失败（HTTP ${response.status}）`,
            `Public online translation request failed (HTTP ${response.status})`
          )
        )
      }

      const payload: unknown = await response.json()
      if (!payload || typeof payload !== 'object') {
        throw new TranslatorError(
          'TRANSLATOR_ONLINE_INVALID_RESPONSE',
          _translatorText('公共在线翻译返回了非法的 JSON 响应', 'Public online translation returned invalid JSON payload')
        )
      }

      const record = payload as {
        responseStatus?: unknown
        responseDetails?: unknown
        responseData?: { translatedText?: unknown; match?: unknown }
      }

      if (record.responseStatus !== undefined && Number(record.responseStatus) !== 200) {
        const detail = typeof record.responseDetails === 'string' ? record.responseDetails.trim() : ''
        if (/QUERY LENGTH LIMIT EXCEEDED/i.test(detail)) throw onlineTextTooLongError()
        throw new TranslatorError(
          'TRANSLATOR_ONLINE_API_ERROR',
          _translatorText(
            `公共在线翻译服务返回错误（状态 ${String(record.responseStatus)}）${detail ? `: ${detail}` : ''}`,
            `Public online translation API error (status ${String(record.responseStatus)})${detail ? `: ${detail}` : ''}`
          )
        )
      }

      const rawTranslated = record.responseData?.translatedText
      if (typeof rawTranslated !== 'string' || rawTranslated.trim().length === 0) {
        throw new TranslatorError(
          'TRANSLATOR_ONLINE_EMPTY_TRANSLATION',
          _translatorText('公共在线翻译未返回有效译文', 'Public online translation returned empty text')
        )
      }

      const cleaned = rawTranslated.trim()
      if (/^QUERY LENGTH LIMIT EXCEEDED/i.test(cleaned)) throw onlineTextTooLongError()
      if (/^(MYMEMORY WARNING:|INVALID LANGUAGE PAIR|PLEASE SELECT TWO DISTINCT LANGUAGES|QUERY LENGTH LIMIT EXCEEDED)/i.test(cleaned)) {
        throw new TranslatorError(
          'TRANSLATOR_ONLINE_QUOTA_OR_PAIR_ERROR',
          _translatorText(`公共在线翻译服务拒绝请求：${cleaned}`, `Public online translation rejected request: ${cleaned}`)
        )
      }

      if (
        effectiveSource !== targetLang &&
        record.responseData?.match === 0 &&
        cleaned.toLowerCase() === text.trim().toLowerCase()
      ) {
        throw new TranslatorError(
          'TRANSLATOR_ONLINE_UNTRANSLATED',
          _translatorText('公共在线翻译未能识别并翻译该文本', 'Public online translation could not translate the text')
        )
      }

      return {
        translatedText: cleaned,
        detectedSourceLanguage: effectiveSource
      }
    } catch (err) {
      if (err instanceof TranslatorError) {
        throw err
      }
      if (abortCtx.isTimedOut()) {
        throw new TranslatorError(
          'TRANSLATOR_ONLINE_TIMEOUT',
          _translatorText(
            `公共在线翻译请求超时（超过 ${this.timeoutMs}ms）`,
            `Public online translation request timed out after ${this.timeoutMs}ms`
          )
        )
      }
      if (signal?.aborted) {
        throw new TranslatorError('TRANSLATOR_ABORTED', _translatorText('翻译请求已取消', 'Translation request cancelled'))
      }
      const message = err instanceof Error ? err.message : String(err)
      throw new TranslatorError(
        'TRANSLATOR_ONLINE_REQUEST_FAILED',
        _translatorText(`公共在线翻译网络异常：${message}`, `Public online translation network error: ${message}`)
      )
    } finally {
      abortCtx.cleanup()
    }
  }
}

/**
 * 语言简单探测算法
 */
export function detectLanguage(text: string): string {
  if (!text || typeof text !== 'string') return 'en'
  // 包含中文字符
  if (/[\u4e00-\u9fa5]/.test(text)) {
    return 'zh-CN'
  }
  // 包含日文假名
  if (/[\u3040-\u30ff]/.test(text)) {
    return 'ja'
  }
  // 包含韩文
  if (/[\uac00-\ud7af]/.test(text)) {
    return 'ko'
  }
  // 包含俄文字母
  if (/[\u0400-\u04ff]/.test(text)) {
    return 'ru'
  }
  // 默认英语
  return 'en'
}

export class TranslatorService {
  private config: TranslatorConfig
  private readonly onConfigChanged: ((config: TranslatorConfig) => void) | undefined
  private readonly offlineProvider: TranslationProvider
  private readonly onlineProvider: TranslationProvider
  private readonly aiProvider: TranslationProvider
  private customProvider: TranslationProvider | null = null
  private customProviderEngine: TranslationEngine = 'web'
  private readonly cache = new Map<string, TranslateResult>()
  private readonly history: TranslationHistoryItem[] = []
  private readonly maxCacheSize = 200

  constructor(providerOrOptions?: TranslationProvider | TranslatorServiceOptions) {
    const options: TranslatorServiceOptions = isTranslationProvider(providerOrOptions)
      ? { customProvider: providerOrOptions }
      : (providerOrOptions ?? {})

    const initialMode = options.initialConfig?.mode
    if (initialMode !== undefined && !VALID_TRANSLATOR_MODES.has(initialMode)) {
      throw new TranslatorError(
        'TRANSLATOR_INVALID_MODE',
        _translatorText(`不支持的翻译模式：${String(initialMode)}`, `Unsupported translator mode: ${String(initialMode)}`)
      )
    }

    this.config = {
      mode: initialMode ?? 'auto',
      enableOnline: options.initialConfig?.enableOnline ?? true,
      ...(options.initialConfig?.onlineEndpoint !== undefined
        ? { onlineEndpoint: options.initialConfig.onlineEndpoint }
        : {}),
      ...(options.initialConfig?.ai
        ? {
            ai: {
              baseUrl: options.initialConfig.ai.baseUrl,
              model: options.initialConfig.ai.model,
              ...(options.initialConfig.ai.apiKey !== undefined ? { apiKey: options.initialConfig.ai.apiKey } : {})
            }
          }
        : {})
    }

    this.onConfigChanged = options.onConfigChanged
    this.offlineProvider = options.offlineProvider ?? new OfflineTranslationProvider()
    this.onlineProvider =
      options.onlineProvider ??
      new PublicOnlineTranslationProvider({
        getEndpoint: () => this.config.onlineEndpoint,
        fetcher: options.fetcher
      })
    this.aiProvider =
      options.aiProvider ??
      new AiOpenAICompatibleProvider({
        getConfig: () => this.config.ai,
        fetcher: options.fetcher
      })

    if (options.customProvider) {
      this.customProvider = options.customProvider
      this.customProviderEngine = options.customProviderEngine ?? 'web'
    }
  }

  public getConfig(): TranslatorConfig {
    return cloneTranslatorConfig(this.config)
  }

  public setConfig(patch: Partial<TranslatorConfig>): TranslatorConfig {
    if (patch.mode !== undefined && !VALID_TRANSLATOR_MODES.has(patch.mode)) {
      throw new TranslatorError(
        'TRANSLATOR_INVALID_MODE',
        _translatorText(`不支持的翻译模式：${String(patch.mode)}`, `Unsupported translator mode: ${String(patch.mode)}`)
      )
    }

    const next: TranslatorConfig = cloneTranslatorConfig(this.config)
    if (patch.mode !== undefined) {
      next.mode = patch.mode
    }
    if ('enableOnline' in patch) {
      next.enableOnline = patch.enableOnline
    }
    if ('onlineEndpoint' in patch) {
      next.onlineEndpoint = patch.onlineEndpoint
    }
    if ('ai' in patch) {
      if (patch.ai === undefined) {
        delete next.ai
      } else {
        next.ai = {
          baseUrl: patch.ai.baseUrl,
          model: patch.ai.model,
          ...(patch.ai.apiKey !== undefined ? { apiKey: patch.ai.apiKey } : {})
        }
      }
    }

    this.config = next
    this.cache.clear()

    const snapshot = this.getConfig()
    if (this.onConfigChanged) {
      this.onConfigChanged(snapshot)
    }
    return snapshot
  }

  public setProvider(provider: TranslationProvider, engine: TranslationEngine = 'web'): void {
    this.customProvider = provider
    this.customProviderEngine = engine
    this.cache.clear()
  }

  public detectLanguage(text: string): string {
    return detectLanguage(text)
  }

  private resolveEffectiveMode(engineOverride?: TranslateEngineOverride): TranslatorMode {
    if (!engineOverride) return this.config.mode
    if (engineOverride === 'web') return 'online'
    if (!VALID_TRANSLATOR_MODES.has(engineOverride)) {
      throw new TranslatorError(
        'TRANSLATOR_INVALID_MODE',
        _translatorText(`不支持的翻译引擎选项：${String(engineOverride)}`, `Unsupported translator engine: ${String(engineOverride)}`)
      )
    }
    return engineOverride
  }

  /**
   * 极速多源翻译主方法
   */
  public async translate(text: string, options: TranslateOptions = {}): Promise<TranslateResult> {
    if (!text || typeof text !== 'string' || text.trim().length === 0) {
      throw new TranslatorError(
        'TRANSLATOR_EMPTY_INPUT',
        _translatorText('翻译内容不能为空', 'Translation text cannot be empty')
      )
    }

    if (options.signal?.aborted) {
      throw new TranslatorError('TRANSLATOR_ABORTED', _translatorText('翻译请求已取消', 'Translation request cancelled'))
    }

    const trimmed = text.trim()
    const requestedSource = normalizeLanguageCode(options.sourceLanguage || 'auto')
    const detectedSource = requestedSource === 'auto' ? detectLanguage(trimmed) : requestedSource

    // 智能推断目标语言：如果源语言是中文，默认翻成英文；否则默认翻成中文；若 auto 模式下目标语言与检测源语言冲突，自动翻转为中英互译对向语种
    const rawTarget = options.targetLanguage ? normalizeLanguageCode(options.targetLanguage) : ''
    const targetLang =
      !rawTarget || (requestedSource === 'auto' && rawTarget === detectedSource)
        ? detectedSource === 'zh-CN'
          ? 'en'
          : 'zh-CN'
        : rawTarget

    const effectiveMode = this.resolveEffectiveMode(options.engine)
    const cacheKey = `${effectiveMode}:${detectedSource}->${targetLang}:${trimmed}`
    if (this.cache.has(cacheKey)) {
      const cachedResult = this.cache.get(cacheKey)!
      return {
        ...cachedResult,
        cached: true
      }
    }

    const executed = await this.executeByMode(effectiveMode, trimmed, detectedSource, targetLang, options.signal)

    const result: TranslateResult = {
      originalText: trimmed,
      translatedText: executed.translatedText,
      sourceLanguage: detectedSource,
      targetLanguage: targetLang,
      detectedSourceLanguage: executed.detectedSourceLanguage ?? detectedSource,
      engine: executed.engine
    }

    // 写入内存缓存
    if (this.cache.size >= this.maxCacheSize) {
      const firstKey = this.cache.keys().next().value
      if (firstKey) this.cache.delete(firstKey)
    }
    this.cache.set(cacheKey, result)

    // 记录历史
    this.history.unshift({
      ...result,
      id: `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: Date.now()
    })
    if (this.history.length > 100) {
      this.history.pop()
    }

    return result
  }

  private async executeByMode(
    mode: TranslatorMode,
    text: string,
    detectedSource: string,
    targetLang: string,
    signal?: AbortSignal
  ): Promise<{ translatedText: string; detectedSourceLanguage?: string | undefined; engine: TranslationEngine }> {
    // 1. 纯离线模式
    if (mode === 'offline') {
      const res = await this.offlineProvider.translate(text, detectedSource, targetLang, signal)
      return {
        translatedText: res.translatedText,
        detectedSourceLanguage: res.detectedSourceLanguage,
        engine: 'offline'
      }
    }

    // 2. 强制 AI 模式
    if (mode === 'ai') {
      if (!isAiConfigReady(this.config.ai)) {
        throw new TranslatorError(
          'TRANSLATOR_AI_NOT_CONFIGURED',
          _translatorText(
            '尚未配置 AI 翻译模型：请在翻译设置中填写接口地址（baseUrl）与模型名称（model）（支持 DeepSeek / OpenAI / SiliconFlow / 本机 Ollama），或切换到在线/离线引擎。',
            'No AI translation model is configured: set the endpoint (baseUrl) and model name in translator settings (DeepSeek / OpenAI / SiliconFlow / local Ollama), or switch to the online/offline engine.'
          )
        )
      }
      const res = await this.aiProvider.translate(text, detectedSource, targetLang, signal)
      return {
        translatedText: res.translatedText,
        detectedSourceLanguage: res.detectedSourceLanguage,
        engine: 'ai'
      }
    }

    // 3. 强制公共在线模式
    if (mode === 'online') {
      const res = await this.onlineProvider.translate(text, detectedSource, targetLang, signal)
      return {
        translatedText: res.translatedText,
        detectedSourceLanguage: res.detectedSourceLanguage,
        engine: 'web'
      }
    }

    // 4. 自动模式（auto）：
    // 若通过旧版 API 显式注入了 customProvider，则优先尝试 customProvider 并在其失败时仅于离线词典命中时容灾
    if (this.customProvider) {
      try {
        const res = await this.customProvider.translate(text, detectedSource, targetLang, signal)
        return {
          translatedText: res.translatedText,
          detectedSourceLanguage: res.detectedSourceLanguage,
          engine: this.customProviderEngine
        }
      } catch (err) {
        if (signal?.aborted) {
          throw err
        }
        console.warn('[TranslatorService] Custom provider failed, checking offline dictionary:', err)
        const fallback = await this.offlineProvider.translate(text, detectedSource, targetLang, signal)
        return {
          translatedText: fallback.translatedText,
          detectedSourceLanguage: fallback.detectedSourceLanguage,
          engine: 'offline'
        }
      }
    }

    // 4a. 先查离线词典精确命中（高频短词零延迟）
    try {
      const offlineRes = await this.offlineProvider.translate(text, detectedSource, targetLang, signal)
      return {
        translatedText: offlineRes.translatedText,
        detectedSourceLanguage: offlineRes.detectedSourceLanguage,
        engine: 'offline'
      }
    } catch (offlineErr) {
      // 离线词典未命中属于正常路径，继续流转至 AI / 公共在线引擎
      if (!(offlineErr instanceof TranslatorError) || offlineErr.translatorCode !== 'TRANSLATOR_OFFLINE_NOT_FOUND') {
        console.warn('[TranslatorService] Offline lookup error:', offlineErr)
      }
    }

    const errors: string[] = []
    const failures: unknown[] = []

    // 4b. 若已配置 AI，优先走 AI 翻译
    if (isAiConfigReady(this.config.ai)) {
      try {
        const aiRes = await this.aiProvider.translate(text, detectedSource, targetLang, signal)
        return {
          translatedText: aiRes.translatedText,
          detectedSourceLanguage: aiRes.detectedSourceLanguage,
          engine: 'ai'
        }
      } catch (aiErr) {
        if (signal?.aborted || (aiErr instanceof TranslatorError && aiErr.translatorCode === 'TRANSLATOR_ABORTED')) {
          throw aiErr
        }
        failures.push(aiErr)
        const msg = aiErr instanceof Error ? aiErr.message : String(aiErr)
        errors.push(_translatorText(`AI 引擎失败：${msg}`, `AI provider failed: ${msg}`))
      }
    }

    // 4c. 否则若允许在线翻译，顺位走公共在线翻译
    if (this.config.enableOnline !== false) {
      try {
        const onlineRes = await this.onlineProvider.translate(text, detectedSource, targetLang, signal)
        return {
          translatedText: onlineRes.translatedText,
          detectedSourceLanguage: onlineRes.detectedSourceLanguage,
          engine: 'web'
        }
      } catch (onlineErr) {
        if (signal?.aborted || (onlineErr instanceof TranslatorError && onlineErr.translatorCode === 'TRANSLATOR_ABORTED')) {
          throw onlineErr
        }
        failures.push(onlineErr)
        const msg = onlineErr instanceof Error ? onlineErr.message : String(onlineErr)
        errors.push(_translatorText(`公共在线引擎失败：${msg}`, `Public online provider failed: ${msg}`))
      }
    }

    // 只尝试了一个引擎时直接返回它的具体原因（如超长、限流），比“全部失败”更可操作
    if (failures.length === 1 && failures[0] instanceof TranslatorError) {
      throw failures[0]
    }
    if (errors.length > 0) {
      const joinedErrors = errors.join('; ')
      throw new TranslatorError(
        'TRANSLATOR_ALL_PROVIDERS_FAILED',
        _translatorText(
          `翻译失败（${joinedErrors}）。请检查网络连接，或在设置中配置有效的 AI 翻译模型（DeepSeek / OpenAI / 本机 Ollama）。`,
          `Translation failed (${joinedErrors}). Please check your network or configure an AI model (DeepSeek / OpenAI / local Ollama) in settings.`
        )
      )
    }

    throw new TranslatorError(
      'TRANSLATOR_NO_AVAILABLE_PROVIDER',
      _translatorText(
        '离线词典未收录该内容，且未配置 AI 翻译模型并已关闭公共在线翻译。请在设置中开启在线翻译，或配置 AI 模型（如 DeepSeek / 本机 Ollama）。',
        'Entry not found in offline dictionary, and both AI translation and public online translation are unavailable. Please enable online translation or configure an AI model in settings.'
      )
    )
  }

  /**
   * 极速划词翻译：结合外部抓取的选中文本自动带入，同时支持旧版位置参数与新 options 对象
   */
  public async translateSelected(
    selectedText?: string,
    targetLanguageOrOptions?: string | TranslateOptions,
    signal?: AbortSignal
  ): Promise<TranslateResult> {
    const textToTranslate = selectedText?.trim()
    if (!textToTranslate) {
      throw new TranslatorError(
        'TRANSLATOR_NO_SELECTED_TEXT',
        _translatorText('未检测到选中文本', 'No selected text detected')
      )
    }

    const options: TranslateOptions =
      typeof targetLanguageOrOptions === 'string'
        ? { targetLanguage: targetLanguageOrOptions }
        : { ...(targetLanguageOrOptions ?? {}) }

    if (signal !== undefined && options.signal === undefined) {
      options.signal = signal
    }

    return this.translate(textToTranslate, options)
  }

  public getHistory(): readonly TranslationHistoryItem[] {
    return [...this.history]
  }

  public clearHistory(): void {
    this.history.length = 0
  }

  public clearCache(): void {
    this.cache.clear()
  }
}
