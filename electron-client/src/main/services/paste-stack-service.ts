/**
 * ZTools Paste Stack Service
 *
 * 脱离 Vue 组件挂载期的后台粘贴栈服务：
 * - 支持后台持续录制剪贴板文本（recording 开关）与 FIFO / LIFO 两种出栈顺序；
 * - 栈容量默认上限 100 条，自动去重相邻同文；
 * - 内置自身出栈粘贴回声抑制窗口（suppressNextText），防止粘贴写剪贴板触发死循环回录；
 * - 遵循先粘贴后出栈原则：粘贴失败时必须保留该条不出栈，粘贴成功才移出；
 * - 支持可选 JSON 文件持久化（storageFilePath）。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getResolvedLocale } from '../i18n/index.js'

function _pasteStackText(zh: string, en: string): string {
  return getResolvedLocale() === 'zh-CN' ? zh : en
}

export type PasteStackOrder = 'fifo' | 'lifo'
export type PasteStackSource = 'clipboard' | 'manual'

export interface PasteStackItem {
  readonly id: string
  readonly text: string
  readonly createdAt: number
  readonly preview: string
  readonly source?: PasteStackSource | undefined
}

export interface PasteStackStatus {
  readonly recording: boolean
  readonly order: PasteStackOrder
  readonly count: number
  readonly maxItems: number
  readonly items: readonly PasteStackItem[]
}

export interface PasteStackPopResult {
  readonly success: boolean
  readonly item: PasteStackItem | null
  readonly remaining: number
  readonly error?: string | undefined
}

export interface PasteStackServiceOptions {
  storageFilePath?: string | undefined
  maxItems?: number | undefined
  suppressWindowMs?: number | undefined
  now?: (() => number) | undefined
}

interface PersistedPasteStackState {
  version: 1
  recording: boolean
  order: PasteStackOrder
  items: PasteStackItem[]
}

const DEFAULT_MAX_ITEMS = 100
const DEFAULT_SUPPRESS_WINDOW_MS = 1500
const PREVIEW_MAX_LENGTH = 80

function buildPreview(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= PREVIEW_MAX_LENGTH) {
    return normalized
  }
  return `${normalized.slice(0, PREVIEW_MAX_LENGTH)}...`
}

function isValidOrder(value: unknown): value is PasteStackOrder {
  return value === 'fifo' || value === 'lifo'
}

export class PasteStackService {
  private recording = false
  private order: PasteStackOrder = 'fifo'
  private items: PasteStackItem[] = []
  private readonly maxItems: number
  private readonly suppressWindowMs: number
  private readonly storageFilePath: string | undefined
  private readonly now: () => number

  /** 自身出栈粘贴回声抑制状态 */
  private suppressNextText: string | null = null
  private suppressUntilMs = 0

  /** 串行化出栈粘贴锁，避免并发双发导致同一条重复粘贴 */
  private pasteQueue: Promise<void> = Promise.resolve()

  constructor(options: PasteStackServiceOptions = {}) {
    this.maxItems =
      typeof options.maxItems === 'number' && Number.isInteger(options.maxItems) && options.maxItems > 0
        ? options.maxItems
        : DEFAULT_MAX_ITEMS
    this.suppressWindowMs =
      typeof options.suppressWindowMs === 'number' && options.suppressWindowMs >= 0
        ? options.suppressWindowMs
        : DEFAULT_SUPPRESS_WINDOW_MS
    this.storageFilePath = options.storageFilePath?.trim() || undefined
    this.now = options.now ?? (() => Date.now())

    this.loadFromDisk()
  }

  public getStatus(): PasteStackStatus {
    return {
      recording: this.recording,
      order: this.order,
      count: this.items.length,
      maxItems: this.maxItems,
      items: this.list()
    }
  }

  public toggleRecording(enabled?: boolean): PasteStackStatus {
    this.recording = typeof enabled === 'boolean' ? enabled : !this.recording
    this.persistToDisk()
    return this.getStatus()
  }

  public setOrder(order: PasteStackOrder): PasteStackStatus {
    if (!isValidOrder(order)) {
      throw new Error(
        _pasteStackText(
          `无效的粘贴栈顺序：${String(order)}（仅支持 fifo 或 lifo）`,
          `Invalid paste stack order: ${String(order)} (expected fifo or lifo)`
        )
      )
    }
    this.order = order
    this.persistToDisk()
    return this.getStatus()
  }

  public list(): readonly PasteStackItem[] {
    return this.items.map(item => ({ ...item }))
  }

  /**
   * 压入一条文本到粘贴栈：
   * - 忽略空/纯空白文本；
   * - 自动去重相邻同文；
   * - 超出上限时淘汰最旧条目。
   */
  public push(text: string, source: PasteStackSource = 'manual'): PasteStackItem | null {
    if (typeof text !== 'string' || text.trim().length === 0) {
      return null
    }

    const last = this.items[this.items.length - 1]
    if (last && last.text === text) {
      return { ...last }
    }

    const createdAt = this.now()
    const item: PasteStackItem = {
      id: `${createdAt}-${crypto.randomUUID().slice(0, 8)}`,
      text,
      createdAt,
      preview: buildPreview(text),
      source
    }

    this.items.push(item)
    while (this.items.length > this.maxItems) {
      this.items.shift()
    }

    this.persistToDisk()
    return { ...item }
  }

  /**
   * 剪贴板文本变更回调：
   * - 仅在 recording === true 时尝试入栈；
   * - 若命中自身出栈粘贴触发的回声抑制窗口，则消费抑制标记并跳过入栈。
   */
  public onClipboardText(text: string): PasteStackItem | null {
    if (!this.recording) {
      return null
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      return null
    }

    const currentTs = this.now()
    if (this.suppressNextText !== null) {
      if (currentTs <= this.suppressUntilMs && text === this.suppressNextText) {
        this.suppressNextText = null
        this.suppressUntilMs = 0
        return null
      }
      if (currentTs > this.suppressUntilMs) {
        this.suppressNextText = null
        this.suppressUntilMs = 0
      }
    }

    return this.push(text, 'clipboard')
  }

  /**
   * 按当前顺序取出下一条并执行外部粘贴回调：
   * - 粘贴前写入回声抑制标记，防止 pasteFn 写入剪贴板触发自身回录；
   * - 严格先尝试粘贴，粘贴失败时保留该条绝不出栈；
   * - 仅当粘贴成功时按 id 移出条目并持久化。
   */
  public popAndPaste(pasteFn: (text: string) => Promise<void>): Promise<PasteStackPopResult> {
    if (typeof pasteFn !== 'function') {
      return Promise.reject(
        new Error(
          _pasteStackText(
            'popAndPaste 必须提供有效的 pasteFn 回调函数',
            'popAndPaste requires a valid pasteFn callback'
          )
        )
      )
    }

    const execute = async (): Promise<PasteStackPopResult> => {
      if (this.items.length === 0) {
        return {
          success: false,
          item: null,
          remaining: 0,
          error: _pasteStackText('粘贴栈为空', 'Paste stack is empty')
        }
      }

      const targetIndex = this.order === 'fifo' ? 0 : this.items.length - 1
      const targetItem = this.items[targetIndex]
      if (!targetItem) {
        return {
          success: false,
          item: null,
          remaining: this.items.length,
          error: _pasteStackText('粘贴栈为空', 'Paste stack is empty')
        }
      }

      // 在调用 pasteFn 之前预设回声抑制，拦截同步/异步剪贴板监听回调
      this.suppressNextText = targetItem.text
      this.suppressUntilMs = this.now() + this.suppressWindowMs

      try {
        await pasteFn(targetItem.text)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        console.warn('[PasteStackService] popAndPaste failed, keeping item in stack:', err)
        return {
          success: false,
          item: { ...targetItem },
          remaining: this.items.length,
          error: message
        }
      }

      // 粘贴成功后按 id 精准移除，避免异步期间新增条目导致下标漂移
      const liveIndex = this.items.findIndex(entry => entry.id === targetItem.id)
      if (liveIndex !== -1) {
        this.items.splice(liveIndex, 1)
        this.persistToDisk()
      }

      return {
        success: true,
        item: { ...targetItem },
        remaining: this.items.length
      }
    }

    const task = this.pasteQueue.then(execute, execute)
    this.pasteQueue = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  public remove(id: string): boolean {
    if (typeof id !== 'string' || id.length === 0) {
      return false
    }
    const idx = this.items.findIndex(item => item.id === id)
    if (idx === -1) {
      return false
    }
    this.items.splice(idx, 1)
    this.persistToDisk()
    return true
  }

  public clear(): number {
    const removed = this.items.length
    this.items = []
    this.suppressNextText = null
    this.suppressUntilMs = 0
    this.persistToDisk()
    return removed
  }

  private loadFromDisk(): void {
    if (!this.storageFilePath) {
      return
    }
    if (!fs.existsSync(this.storageFilePath)) {
      return
    }

    try {
      const raw = fs.readFileSync(this.storageFilePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') {
        return
      }
      const data = parsed as Partial<PersistedPasteStackState>
      if (typeof data.recording === 'boolean') {
        this.recording = data.recording
      }
      if (isValidOrder(data.order)) {
        this.order = data.order
      }
      if (Array.isArray(data.items)) {
        const restored: PasteStackItem[] = []
        for (const entry of data.items) {
          if (
            entry &&
            typeof entry === 'object' &&
            typeof entry.id === 'string' &&
            entry.id.length > 0 &&
            typeof entry.text === 'string' &&
            entry.text.trim().length > 0
          ) {
            const createdAt = typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : this.now()
            const source: PasteStackSource | undefined =
              entry.source === 'clipboard' || entry.source === 'manual' ? entry.source : undefined
            restored.push({
              id: entry.id,
              text: entry.text,
              createdAt,
              preview: typeof entry.preview === 'string' && entry.preview.length > 0 ? entry.preview : buildPreview(entry.text),
              ...(source !== undefined ? { source } : {})
            })
          }
        }
        this.items = restored.slice(-this.maxItems)
      }
    } catch (err) {
      console.warn('[PasteStackService] Failed to load persisted paste stack state:', err)
    }
  }

  private persistToDisk(): void {
    if (!this.storageFilePath) {
      return
    }

    const payload: PersistedPasteStackState = {
      version: 1,
      recording: this.recording,
      order: this.order,
      items: this.items
    }

    try {
      const dir = path.dirname(this.storageFilePath)
      fs.mkdirSync(dir, { recursive: true })
      const serialized = JSON.stringify(payload, null, 2)
      const tmpPath = `${this.storageFilePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
      fs.writeFileSync(tmpPath, serialized, 'utf8')
      try {
        fs.renameSync(tmpPath, this.storageFilePath)
      } catch (renameErr) {
        console.warn('[PasteStackService] Atomic rename failed, falling back to direct write:', renameErr)
        fs.writeFileSync(this.storageFilePath, serialized, 'utf8')
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath)
        }
      }
    } catch (err) {
      console.warn('[PasteStackService] Failed to persist paste stack state:', err)
    }
  }
}
