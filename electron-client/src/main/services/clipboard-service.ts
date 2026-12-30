import fs from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { BrowserWindow, type WebContents } from 'electron'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type {
  ClipboardCopyTextParams,
  ClipboardFileParams,
  ClipboardFilesParams,
  ClipboardImageParams
} from '../../contracts/method-params.js'
import type { EventService } from './event-service.js'
import type { FileSystemService } from './file-system-service.js'
import type { ReferenceClipboardFilesService } from './reference-clipboard-files-service.js'
import type { ReferenceCacheService } from './reference-cache-service.js'
import type { PathGrantService } from './path-grant-service.js'
import type { WindowRegistry } from '../windows/window-registry.js'
import type { ClipboardHistoryEntry } from './clipboard-history.js'
import type { NativeInputInjectionAdapter } from '../native-host/native-host-client.js'
import { grantId } from '../../contracts/path-reference.js'
import { imageHeader } from './reference-image-service.js'
import { validateMethodParams } from '../../contracts/method-params.js'
import { parseReferenceClipboardText } from '../../contracts/path-clipboard.js'

const MAX_TEXT_BYTES = 8 * 1024 * 1024
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
const MAX_IMAGE_PIXELS = 32 * 1024 * 1024
const DIRECT_IMAGE_BYTES = 512 * 1024
const EVENT_IMAGE_BYTES = 256 * 1024
const EVENT_TEXT_BYTES = 512 * 1024
const MAX_EVENT_FILE_GRANTS = 1_024

export interface ClipboardImage {
  isEmpty(): boolean
  getSize(scaleFactor?: number): { width: number; height: number }
  toPNG(options?: { scaleFactor?: number }): Buffer
  toBitmap(options?: { scaleFactor?: number }): Buffer
  /** Electron nativeImage 提供；用于生成剪贴板历史列表缩略图 */
  resize?(options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): ClipboardImage
}

const HISTORY_THUMBNAIL_EDGE = 320

/**
 * 把剪贴板历史里的图片 data URL 缩成最长边 320px 的 PNG data URL，供列表与详情预览；
 * 原图仍保存在历史库，只在按 ID 恢复时读取。解码失败返回空串（不提供预览）。
 */
export function createClipboardHistoryThumbnail(images: ClipboardImageFactory, dataUrl: string): string {
  const image = images.createFromDataURL(dataUrl)
  if (image.isEmpty()) return ''
  const { width, height } = image.getSize()
  if (width <= HISTORY_THUMBNAIL_EDGE && height <= HISTORY_THUMBNAIL_EDGE) {
    return dataUrl.length <= 512 * 1024 ? dataUrl : `data:image/png;base64,${image.toPNG().toString('base64')}`
  }
  if (!image.resize) return ''
  const resized = width >= height
    ? image.resize({ width: HISTORY_THUMBNAIL_EDGE, quality: 'good' })
    : image.resize({ height: HISTORY_THUMBNAIL_EDGE, quality: 'good' })
  return resized.isEmpty() ? '' : `data:image/png;base64,${resized.toPNG().toString('base64')}`
}

export interface ClipboardAdapter {
  availableFormats(): string[]
  clear(): void
  has(format: string): boolean
  readBuffer?(format: string): Buffer
  readImage(): ClipboardImage
  readText(): string
  writeImage(image: ClipboardImage): void
  writeText(text: string): void
  write?(data: { text: string; html: string }): void
  readHTML?(): string
}

export interface ClipboardImageFactory {
  createFromBuffer(buffer: Buffer): ClipboardImage
  createFromDataURL(value: string): ClipboardImage
  createFromBitmap(buffer: Buffer, options: { width: number; height: number; scaleFactor: 1 }): ClipboardImage
}

export interface FileClipboardAdapter {
  isAvailable?(): boolean
  readFiles(signal?: AbortSignal): Promise<string[]>
  writeFiles(paths: string[], signal?: AbortSignal): Promise<void>
}

export interface ClipboardInputAdapter extends NativeInputInjectionAdapter {}

export interface ClipboardHostWindow {
  isDestroyed(): boolean
  blur?(): void
  hide(): void
  show(): void
  focus(): void
  getNativeWindowHandle?(): Buffer
}

const WINDOWS_HIDE_INITIAL_DELAY_MS = 30
const WINDOWS_FOREGROUND_POLL_INTERVAL_MS = 15
const WINDOWS_FOREGROUND_WAIT_TIMEOUT_MS = 500
const WINDOWS_PASTE_SETTLE_DELAY_MS = 60

function readNativeWindowHandle(window: ClipboardHostWindow): bigint | null {
  if (typeof window.getNativeWindowHandle !== 'function') return null
  try {
    const buf = window.getNativeWindowHandle()
    if (buf.length >= 8) return buf.readBigUInt64LE(0)
    if (buf.length >= 4) return BigInt(buf.readUInt32LE(0))
  } catch { /* ignore handle read errors and fall back to best-effort polling */ }
  return null
}

function readAllOwnWindowHandles(primary: ClipboardHostWindow): Set<bigint> {
  const handles = new Set<bigint>()
  const primaryHandle = readNativeWindowHandle(primary)
  if (primaryHandle !== null) handles.add(primaryHandle)
  try {
    if (typeof BrowserWindow?.getAllWindows === 'function') {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win || win.isDestroyed()) continue
        const h = readNativeWindowHandle(win)
        if (h !== null) handles.add(h)
      }
    }
  } catch { /* ignore */ }
  return handles
}

/**
 * macOS 粘贴适配器：隐藏前锁定应用与输入位置，隐藏后定向发送并核对目标。
 * 依赖系统辅助功能授权；未授权时直接报错，不隐藏窗口。
 */
export interface ClipboardMacPasteAdapter {
  isTrusted(): boolean
  preparePaste(signal: AbortSignal): Promise<number>
  hideApplication(): void
  showApplication(): void
  sendPaste(signal: AbortSignal, token: number): Promise<void>
  stop(): Promise<void>
  /** 隐藏后等待前一个应用激活的时间，默认 120ms */
  activationDelayMs?: number
  /** 测试替身注入；默认 BrowserWindow.fromWebContents */
  resolveWindow?: (contents: WebContents) => ClipboardHostWindow | null
}

/** 剪贴板历史常驻采集只在 Windows 与 macOS 上开启。 */
function supportsHistoryPlatform(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
}

/**
 * macOS 剪贴板隐私标记（nspasteboard.org 约定 + 1Password 私有类型）：
 * 含任一标记的内容不进入历史、也不广播给订阅插件。
 */
const MAC_PRIVATE_PASTEBOARD_TYPES = [
  'org.nspasteboard.ConcealedType',
  'org.nspasteboard.TransientType',
  'org.nspasteboard.AutoGeneratedType',
  'com.agilebits.onepassword'
] as const

function isPrivateMacClipboard(formats: string[], clipboard: ClipboardAdapter): boolean {
  if (process.platform !== 'darwin') return false
  return MAC_PRIVATE_PASTEBOARD_TYPES.some(type => formats.includes(type) || clipboard.has(type))
}

function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new ZToolsError(errorCodes.callerDestroyed, 'Input operation cancelled'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new ZToolsError(errorCodes.callerDestroyed, 'Input operation cancelled'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function clipboardFailure(error: unknown): ZToolsError {
  if (error instanceof ZToolsError) {
    if (error.code === errorCodes.clipboardError && !['CLIPBOARD_BUSY', 'CLIPBOARD_CHANGED', 'CLIPBOARD_RICH_TEXT_UNCONFIRMED', 'PASTE_TARGET_CHANGED',
      'PASTE_TARGET_UNAVAILABLE', 'PASTE_RESULT_UNCONFIRMED', 'PASTE_HOST_NOT_ACTIVE', 'PASTE_TARGET_APP_UNAVAILABLE',
      'PASTE_TARGET_WINDOW_UNAVAILABLE', 'PASTE_TARGET_ELEMENT_UNAVAILABLE', 'PASTE_FOCUS_OBSERVER_UNAVAILABLE'].includes(error.details?.hostCode || '')) {
      return new ZToolsError(errorCodes.clipboardError, 'Clipboard operation failed')
    }
    return error
  }
  return new ZToolsError(errorCodes.clipboardError, 'Clipboard operation failed')
}

function isFileClipboard(formats: string[], clipboard: ClipboardAdapter): boolean {
  return formats.some((format) => /filenamew|filedrop|cf_hdrop|shell idlist|text\/uri-list|public\.file-url|NSFilenamesPboardType/i.test(format)) ||
    clipboard.has('FileNameW') ||
    clipboard.has('FileDrop')
}

function limitedHash(parts: Array<string | Buffer>): string {
  const hash = createHash('sha256')
  for (const part of parts) {
    const buffer = typeof part === 'string' ? Buffer.from(part, 'utf8') : part
    hash.update(String(buffer.byteLength))
    hash.update(buffer)
  }
  return hash.digest('base64url')
}

function clipboardImageSize(image: ClipboardImage): { width: number; height: number } {
  const size = image.getSize(1)
  if (!Number.isSafeInteger(size.width) || !Number.isSafeInteger(size.height) || size.width <= 0 || size.height <= 0 ||
      size.width * size.height > MAX_IMAGE_PIXELS) throw new ZToolsError(errorCodes.fileTooLarge, 'Clipboard image dimensions exceed the limit')
  return size
}

export function decodeBmp(buffer: Buffer): { bitmap: Buffer; width: number; height: number } {
  if (buffer.byteLength < 54 || buffer[0] !== 0x42 || buffer[1] !== 0x4d) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Invalid BMP header')
  }
  const pixelOffset = buffer.readUInt32LE(10)
  const dibSize = buffer.readUInt32LE(14)
  const width = buffer.readInt32LE(18)
  const signedHeight = buffer.readInt32LE(22)
  const planes = buffer.readUInt16LE(26)
  const bitsPerPixel = buffer.readUInt16LE(28)
  const compression = buffer.readUInt32LE(30)
  const height = Math.abs(signedHeight)
  const pixels = width * height
  if (
    dibSize < 40 ||
    pixelOffset < 14 + dibSize ||
    width < 1 ||
    height < 1 ||
    width > 16_384 ||
    height > 16_384 ||
    planes !== 1 ||
    (bitsPerPixel !== 24 && bitsPerPixel !== 32) ||
    compression !== 0 ||
    !Number.isSafeInteger(pixels) ||
    pixels > MAX_IMAGE_PIXELS
  ) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Only bounded uncompressed 24/32-bit BMP images are supported')
  }
  const bytesPerPixel = bitsPerPixel / 8
  const rowBytes = Math.ceil((width * bitsPerPixel) / 32) * 4
  const requiredBytes = pixelOffset + rowBytes * height
  if (!Number.isSafeInteger(requiredBytes) || requiredBytes > buffer.byteLength) {
    throw new ZToolsError(errorCodes.invalidRequest, 'Incomplete BMP pixel data')
  }
  const bitmap = Buffer.alloc(pixels * 4)
  for (let targetY = 0; targetY < height; targetY += 1) {
    const sourceY = signedHeight > 0 ? height - targetY - 1 : targetY
    for (let x = 0; x < width; x += 1) {
      const source = pixelOffset + sourceY * rowBytes + x * bytesPerPixel
      const target = (targetY * width + x) * 4
      bitmap[target] = buffer[source] as number
      bitmap[target + 1] = buffer[source + 1] as number
      bitmap[target + 2] = buffer[source + 2] as number
      bitmap[target + 3] = 255
    }
  }
  return { bitmap, width, height }
}

export class ClipboardService {
  readonly #removeSubscriptionListener: () => void
  #pollTimer: NodeJS.Timeout | undefined
  #monitorAbort: AbortController | undefined
  #polling = false
  #lastFingerprint = ''
  #restoredFingerprint = ''
  #restoredFilesKey = ''
  #restoreInFlight = 0
  #clipboardBusy = false
  #pendingClipboardOperation: Promise<void> = Promise.resolve()
  readonly #clipboardStop = new AbortController()
  #stopped = false
  #pendingPoll: Promise<void> = Promise.resolve()
  #sensitiveCopy: { fingerprint?: string; pendingHashes: Set<string>; attempts: number; timer: NodeJS.Timeout | undefined } | undefined

  constructor(
    private readonly files: FileSystemService,
    private readonly events: EventService,
    private readonly clipboard: ClipboardAdapter,
    private readonly images: ClipboardImageFactory,
    private readonly fileClipboard: FileClipboardAdapter,
    private readonly pollIntervalMs = 750,
    private readonly referenceFiles?: ReferenceClipboardFilesService,
    private readonly referenceStorage?: { cache: Pick<ReferenceCacheService, 'writeGeneratedCacheFile' | 'revokeReference'>; grants: Pick<PathGrantService, 'read'> },
    private readonly isSubscriberEligible?: (caller: CallerIdentity) => boolean,
    private readonly recordHistory?: (entry: ClipboardHistoryEntry) => Promise<void>,
    private readonly registry?: WindowRegistry,
    private readonly input?: ClipboardInputAdapter,
    private readonly macPaste?: ClipboardMacPasteAdapter
  ) {
    this.#removeSubscriptionListener = events.onSubscriptionChanged(
      'clipboard_change',
      (count) => {
        const eligibleCount = this.isSubscriberEligible ? this.#eligibleSubscribers().length : count
        this.#setMonitoring((supportsHistoryPlatform() && Boolean(this.recordHistory)) || eligibleCount > 0)
      }
    )
    if (supportsHistoryPlatform() && this.recordHistory) this.#setMonitoring(true)
  }

  async stop(): Promise<void> {
    if (!this.#stopped) {
      this.#stopped = true
      this.#clipboardStop.abort()
      this.#removeSubscriptionListener()
      this.#setMonitoring(false)
    }
    await this.macPaste?.stop()
    await this.#pendingClipboardOperation
    for (let attempt = 0; attempt < 3 && this.#sensitiveCopy; attempt++) this.#expireSensitiveCopy()
    await this.#pendingPoll
  }

  async copyText(params: ClipboardCopyTextParams, caller: CallerIdentity, signal?: AbortSignal): Promise<{ success: true; clearAfterMs?: number }> {
    return this.#withClipboardOperation(signal, activeSignal => this.#copyText(params, caller, activeSignal))
  }

  async copyRichText(data: { text: string; html: string }, signal?: AbortSignal): Promise<{ success: true }> {
    return this.#withClipboardOperation(signal, async activeSignal => {
      if (!this.clipboard.write || !this.clipboard.readHTML) throw new ZToolsError(errorCodes.notSupported, 'Rich text copy is not supported on this clipboard')
      if (Buffer.byteLength(data.text, 'utf8') + Buffer.byteLength(data.html, 'utf8') > MAX_TEXT_BYTES) {
        throw new ZToolsError(errorCodes.responseTooLarge, 'Rich text clipboard content exceeds the 8 MiB limit')
      }
      this.#assertTextWriteActive(activeSignal)
      this.clipboard.write(data)
      if (this.clipboard.readText() !== data.text || !this.clipboard.availableFormats().includes('text/html') ||
          !this.clipboard.readHTML().replace(/\r\n/g, '\n').includes(data.html.replace(/\r\n/g, '\n'))) {
        throw new ZToolsError(errorCodes.clipboardError, 'Failed to confirm rich text was written to the clipboard', { hostCode: 'CLIPBOARD_RICH_TEXT_UNCONFIRMED' })
      }
      this.#cancelSensitiveCopy()
      this.#rememberCurrentClipboard()
      return { success: true }
    })
  }

  async #copyText(params: ClipboardCopyTextParams, caller: CallerIdentity, signal?: AbortSignal): Promise<{ success: true; clearAfterMs?: number }> {
    try {
      this.#assertTextWriteActive(signal)
      const text = params.tempFile
        ? (await this.files.readFile({ path: params.tempFile, encoding: 'utf8' }, caller, signal)).content
        : params.text as string
      if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
        throw new ZToolsError(errorCodes.responseTooLarge, 'Clipboard text exceeds the 8 MiB limit')
      }
      // 写入前登记：即使写入后的系统读回失败，也保留到期清除和采集屏蔽。
      this.#assertTextWriteActive(signal)
      if (params.sensitive === true) this.#prepareSensitiveCopy(text)
      this.#writeVerifiedText(text, signal)
      if (params.sensitive === true) {
        const pending = this.#sensitiveCopy!
        const formats = this.clipboard.availableFormats().slice().sort((a, b) => a.localeCompare(b))
        const fingerprint = `text:${limitedHash([formats.join('\n'), text])}`
        if (this.#fingerprint() !== fingerprint) throw new ZToolsError(errorCodes.clipboardError, 'Sensitive content was replaced by other clipboard content')
        pending.fingerprint = fingerprint
        pending.pendingHashes.clear()
        pending.attempts = 0
        this.#lastFingerprint = this.#restoredFingerprint = fingerprint
        this.#restoredFilesKey = ''
        if (pending.timer) clearTimeout(pending.timer)
        pending.timer = setTimeout(() => this.#expireSensitiveCopy(), 30_000)
        pending.timer.unref()
        return { success: true, clearAfterMs: 30_000 }
      }
      this.#cancelSensitiveCopy()
      return { success: true }
    } catch (error) {
      throw clipboardFailure(error)
    }
  }

  copyImage(params: ClipboardImageParams): { success: true } {
    const release = this.#beginClipboardOperation()
    try { return this.#copyImage(params) } finally { release() }
  }

  #copyImage(params: ClipboardImageParams): { success: true } {
    try {
      const encoded = params.image.startsWith('data:')
        ? params.image.slice(params.image.indexOf(',') + 1)
        : params.image
      const buffer = Buffer.from(encoded, 'base64')
      if (buffer.byteLength > MAX_IMAGE_BYTES) {
        throw new ZToolsError(errorCodes.fileTooLarge, 'Clipboard image exceeds the 16 MiB encoded size limit')
      }
      const image = buffer[0] === 0x42 && buffer[1] === 0x4d
        ? (() => {
            const decoded = decodeBmp(buffer)
            return this.images.createFromBitmap(decoded.bitmap, {
              width: decoded.width,
              height: decoded.height,
              scaleFactor: 1
            })
          })()
        : params.image.startsWith('data:')
          ? this.images.createFromDataURL(params.image)
          : this.images.createFromBuffer(buffer)
      const size = image.getSize()
      if (image.isEmpty() || size.width < 1 || size.height < 1) {
        throw new ZToolsError(errorCodes.invalidRequest, 'Failed to decode clipboard image')
      }
      if (size.width * size.height > MAX_IMAGE_PIXELS) {
        throw new ZToolsError(errorCodes.fileTooLarge, 'Clipboard image exceeds the 32 Mi pixels limit')
      }
      this.clipboard.writeImage(image)
      this.#rememberCurrentClipboard()
      return { success: true }
    } catch (error) {
      throw clipboardFailure(error)
    }
  }

  async copyFile(params: ClipboardFileParams, caller: CallerIdentity, signal: AbortSignal): Promise<{ success: true; count: number }> {
    return this.copyFiles({ filePaths: [params.filePath] }, caller, signal)
  }

  async copyFiles(params: ClipboardFilesParams, caller: CallerIdentity, signal: AbortSignal): Promise<{ success: true; count: number }> {
    return this.#withClipboardOperation(signal, activeSignal => this.#copyFiles(params, caller, activeSignal))
  }

  async #copyFiles(params: ClipboardFilesParams, caller: CallerIdentity, signal: AbortSignal): Promise<{ success: true; count: number }> {
    try {
      const resolved: string[] = []
      for (const item of params.filePaths) {
        const target = await this.files.resolveAuthorizedPath(item, caller, 'read', false)
        const stats = await fs.stat(target)
        if (!stats.isFile() && !stats.isDirectory()) {
          throw new ZToolsError(errorCodes.invalidRequest, 'File clipboard only accepts files or directories')
        }
        resolved.push(target)
      }
      this.#assertTextWriteActive(signal)
      await this.fileClipboard.writeFiles(resolved, signal)
      this.#rememberCurrentClipboard()
      return { success: true, count: resolved.length }
    } catch (error) {
      throw clipboardFailure(error)
    }
  }

  async hideAndPasteText(
    params: ClipboardCopyTextParams,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<{ success: true }> {
    return this.#withClipboardOperation(signal, async activeSignal => {
      await this.#copyText(params, caller, activeSignal)
      await this.#hideAndPaste(caller, activeSignal)
      return { success: true }
    })
  }

  async hideAndPasteImage(
    params: ClipboardImageParams,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<{ success: true }> {
    return this.#withClipboardOperation(signal, async activeSignal => {
      this.#copyImage(params)
      await this.#hideAndPaste(caller, activeSignal)
      return { success: true }
    })
  }

  async hideAndPasteFile(
    params: ClipboardFileParams,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<{ success: true; count: number }> {
    return this.#withClipboardOperation(signal, async activeSignal => {
      const copied = await this.#copyFiles({ filePaths: [params.filePath] }, caller, activeSignal)
      await this.#hideAndPaste(caller, activeSignal)
      return copied
    })
  }

  /**
   * 恢复由宿主历史库读取的条目，成功写入原始类型后才向前台发送粘贴。
   * 只把内容写回系统剪贴板，不向调用方签发任何路径授权（文件历史不能变成读取文件的通道）；
   * 写回的内容本来就在历史里，记住其指纹，采集器不会再把它记成一条新历史。
   */
  async restoreHistoryEntry(
    entry: ClipboardHistoryEntry,
    caller: CallerIdentity,
    signal: AbortSignal,
    paste = false
  ): Promise<{ success: true }> {
    return this.#withClipboardOperation(signal, async activeSignal => {
      await this.#restoreHistoryEntry(entry, activeSignal)
      if (paste) await this.#hideAndPaste(caller, activeSignal)
      return { success: true }
    })
  }

  async #restoreHistoryEntry(entry: ClipboardHistoryEntry, signal: AbortSignal): Promise<{ success: true }> {
    this.#assertTextWriteActive(signal)
    this.#restoreInFlight += 1
    try {
      let restoredFiles: string[] | undefined
      if (entry.type === 'image') {
        this.#copyImage({ image: entry.image })
      } else if (entry.type === 'files') {
        restoredFiles = await this.#writeHistoryFiles(entry.files, signal)
      } else {
        try {
          if (Buffer.byteLength(entry.text, 'utf8') > MAX_TEXT_BYTES) {
            throw new ZToolsError(errorCodes.responseTooLarge, 'Clipboard text exceeds the 8 MiB limit')
          }
          this.#writeVerifiedText(entry.text, signal)
        } catch (error) {
          throw clipboardFailure(error)
        }
      }
      this.#rememberHostWrite(restoredFiles)
    } finally {
      this.#restoreInFlight -= 1
    }
    this.#assertTextWriteActive(signal)
    return { success: true }
  }

  async #writeHistoryFiles(files: string[], signal: AbortSignal): Promise<string[]> {
    if (files.length === 0) throw new ZToolsError(errorCodes.invalidRequest, 'Clipboard file list is empty')
    const resolved: string[] = []
    for (const file of files) {
      this.#assertTextWriteActive(signal)
      try {
        const target = await fs.realpath(file)
        const stats = await fs.stat(target)
        if (!stats.isFile() && !stats.isDirectory()) throw new Error('Target is not a file or directory')
        resolved.push(target)
      } catch (error) {
        throw new ZToolsError(errorCodes.fileError, error instanceof Error ? `Clipboard file does not exist or is inaccessible: ${error.message}` : 'Clipboard file does not exist or is inaccessible')
      }
    }
    this.#assertTextWriteActive(signal)
    try {
      await this.fileClipboard.writeFiles(resolved, signal)
      return resolved
    } catch (error) {
      throw clipboardFailure(error)
    }
  }

  async hideAndType(
    text: string,
    caller: CallerIdentity,
    signal: AbortSignal
  ): Promise<{ success: true }> {
    return this.#withClipboardOperation(signal, activeSignal => this.#hideAndInput(caller, activeSignal, async (_target, input) => {
      await input.injectText(text, activeSignal)
      return { success: true }
    }))
  }

  readText(): { success: true; text: string } {
    try {
      const text = this.clipboard.readText()
      if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
        throw new ZToolsError(errorCodes.responseTooLarge, 'Clipboard text exceeds the 8 MiB response limit')
      }
      return { success: true, text }
    } catch (error) {
      throw clipboardFailure(error)
    }
  }

  async readImage(caller: CallerIdentity): Promise<
    | { success: true; image: string; useTempFile: false }
    | { success: true; useTempFile: true; tempFile: string; size: number; width: number; height: number }
  > {
    try {
      const snapshot = this.#imageSnapshot()
      if (!snapshot) return { success: true, image: '', useTempFile: false }
      const { size, png } = snapshot
      if (png.byteLength <= DIRECT_IMAGE_BYTES) {
        return { success: true, image: `data:image/png;base64,${png.toString('base64')}`, useTempFile: false }
      }
      const generated = await this.files.writeGeneratedCacheFile(
        `clipboard/clip_${randomUUID()}.png`,
        png,
        caller
      )
      return {
        success: true,
        useTempFile: true,
        tempFile: generated.path,
        size: generated.size,
        width: size.width,
        height: size.height
      }
    } catch (error) {
      throw clipboardFailure(error)
    }
  }

  async copyImageReference(value: unknown, caller: CallerIdentity, signal: AbortSignal): Promise<{ success: true }> {
    return this.#withClipboardOperation(signal, activeSignal => this.#copyImageReference(value, caller, activeSignal))
  }

  async #copyImageReference(value: unknown, caller: CallerIdentity, signal: AbortSignal): Promise<{ success: true }> {
    const active = () => { if (this.#stopped || signal.aborted) throw new ZToolsError(errorCodes.callerDestroyed, 'Clipboard operation cancelled') }
    active()
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new ZToolsError(errorCodes.invalidRequest, 'Invalid clipboard image parameters')
    const params = value as Record<string, unknown>, keys = Object.keys(params)
    if (keys.length !== 1) throw new ZToolsError(errorCodes.invalidRequest, 'Provide either an image or a file reference')
    if (keys[0] === 'image') {
      validateMethodParams('clipboard_copy_image', value)
      if (typeof params.image !== 'string' || Buffer.byteLength(params.image) > 700 * 1024) throw new ZToolsError(errorCodes.fileTooLarge, 'Use FileRef for large images')
      active(); return this.#copyImage(value as ClipboardImageParams)
    }
    if (keys[0] !== 'fileGrantId') throw new ZToolsError(errorCodes.invalidRequest, 'Use an image FileRef instead of a file path')
    const id = grantId(params.fileGrantId)
    if (!this.referenceStorage) throw new ZToolsError(errorCodes.nativeHostUnavailable, 'Clipboard image reference reader is unavailable')
    try {
      const bytes = await this.referenceStorage.grants.read(caller.webContentsId, id, '', MAX_IMAGE_BYTES, signal)
      active(); const header = imageHeader(bytes), image = this.images.createFromBuffer(bytes), size = image.getSize()
      if (image.isEmpty() || size.width !== header.width || size.height !== header.height) throw new ZToolsError(errorCodes.fileError, 'Invalid decoded image result')
      active(); this.clipboard.writeImage(image); this.#rememberCurrentClipboard()
      return { success: true }
    } catch (error) { throw clipboardFailure(error) }
  }

  async copyTextReference(value: unknown, caller: CallerIdentity, signal: AbortSignal): Promise<{ success: true }> {
    return this.#withClipboardOperation(signal, activeSignal => this.#copyTextReference(value, caller, activeSignal))
  }

  async #copyTextReference(value: unknown, caller: CallerIdentity, signal: AbortSignal): Promise<{ success: true }> {
    const params = parseReferenceClipboardText(value)
    try {
      this.#assertTextWriteActive(signal)
      let text: string
      if ('text' in params) text = params.text
      else {
        if (!this.referenceStorage) throw new ZToolsError(errorCodes.nativeHostUnavailable, 'Clipboard reference reader is unavailable')
        const bytes = await this.referenceStorage.grants.read(caller.webContentsId, params.fileGrantId, '', MAX_TEXT_BYTES, signal)
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
        catch { throw new ZToolsError(errorCodes.fileError, 'Text reference is not valid UTF-8') }
      }
      this.#assertTextWriteActive(signal)
      if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new ZToolsError(errorCodes.responseTooLarge, 'Clipboard text exceeds the 8 MiB limit')
      this.#writeVerifiedText(text, signal)
      return { success: true }
    } catch (error) { throw clipboardFailure(error) }
  }

  async readImageReference(caller: CallerIdentity, signal: AbortSignal) {
    try {
      if (signal.aborted) throw new ZToolsError(errorCodes.callerDestroyed, 'Clipboard operation cancelled')
      const snapshot = this.#imageSnapshot()
      if (!snapshot) return { success: true as const, image: '', useReference: false as const }
      const { size, png } = snapshot
      if (png.byteLength <= DIRECT_IMAGE_BYTES) return { success: true as const, image: 'data:image/png;base64,' + png.toString('base64'), useReference: false as const }
      if (!this.referenceStorage) throw new ZToolsError(errorCodes.nativeHostUnavailable, 'Clipboard image reference storage is unavailable')
      const generated = await this.referenceStorage.cache.writeGeneratedCacheFile(png, caller, 'png', signal)
      if (signal.aborted) {
        try { await this.referenceStorage.cache.revokeReference(generated.reference, caller) }
        finally { throw new ZToolsError(errorCodes.fileWriteOutcomeUnknown, 'Clipboard image cache was written, but the reference was not delivered') }
      }
      return { success: true as const, useReference: true as const, reference: generated.reference,
        fileUrl: generated.fileUrl, size: generated.size, width: size.width, height: size.height }
    } catch (error) { throw clipboardFailure(error) }
  }

  #imageSnapshot(): { size: { width: number; height: number }; png: Buffer } | undefined {
    const image = this.clipboard.readImage()
    if (image.isEmpty()) return undefined
    const size = clipboardImageSize(image)
    const png = image.toPNG({ scaleFactor: 1 })
    if (!Buffer.isBuffer(png) || png.byteLength > MAX_IMAGE_BYTES) throw new ZToolsError(errorCodes.fileTooLarge, 'Clipboard image exceeds the 16 MiB limit')
    return { size, png }
  }

  async readFiles(caller: CallerIdentity, signal: AbortSignal): Promise<{ success: true; files: string[] }> {
    try {
      const files = await this.#readFilePaths(signal)
      if (this.#isRestoredClipboard(files)) return { success: true, files: [] }
      const granted: string[] = []
      for (const item of files) {
        try {
          await this.files.grantOpenPath(item, caller)
          granted.push(item)
        } catch {
          // Clipboard entries can disappear between capture and authorization.
        }
      }
      return { success: true, files: granted }
    } catch (error) {
      throw clipboardFailure(error)
    }
  }

  /**
   * 供受控粘贴通道读取剪贴板文件或截图位图：
   * 先通过 isFileClipboard 在内存同步预筛（非文件粘贴且未启用图片时 0 开销），
   * 命中文件剪贴板时复用 #readFilePaths，支持截图位图时回退读取 #imageSnapshot。
   */
  async readPasteSource(
    options: { allowImage?: boolean; signal?: AbortSignal } = {}
  ): Promise<
    | { kind: 'files'; files: string[] }
    | { kind: 'image'; png: Buffer; width: number; height: number }
    | { kind: 'none' }
  > {
    if (this.#stopped || this.#restoreInFlight > 0) return { kind: 'none' }
    const formats = this.clipboard.availableFormats()
    if (isPrivateMacClipboard(formats, this.clipboard)) return { kind: 'none' }
    if (isFileClipboard(formats, this.clipboard)) {
      const files = await this.#readFilePaths(options.signal)
      if (this.#isRestoredClipboard(files)) return { kind: 'none' }
      if (files.length > 0) return { kind: 'files', files }
    }
    if (options.allowImage) {
      const snapshot = this.#imageSnapshot()
      if (snapshot) {
        return {
          kind: 'image',
          png: snapshot.png,
          width: snapshot.size.width,
          height: snapshot.size.height
        }
      }
    }
    return { kind: 'none' }
  }

  clear(): { success: true } {
    const release = this.#beginClipboardOperation()
    try {
      this.clipboard.clear()
      if (this.#sensitiveCopy && this.#isSensitiveClipboard(this.#fingerprint())) {
        throw new ZToolsError(errorCodes.clipboardError, 'Failed to confirm sensitive content was cleared')
      }
      this.#cancelSensitiveCopy()
      this.#rememberCurrentClipboard()
      return { success: true }
    } catch (error) {
      throw clipboardFailure(error)
    } finally { release() }
  }

  unsupported(method: string): never {
    throw new ZToolsError(errorCodes.notSupported, `${method} requires M5 NativeHost input injection capability`)
  }

  #prepareSensitiveCopy(text: string): void {
    if (!this.#sensitiveCopy) {
      const timer = setTimeout(() => this.#expireSensitiveCopy(), 30_000)
      timer.unref()
      this.#sensitiveCopy = { pendingHashes: new Set(), attempts: 0, timer }
    }
    if (this.#sensitiveCopy.pendingHashes.size >= 32) throw new ZToolsError(errorCodes.clipboardError, 'System clipboard remains unavailable; please retry later')
    this.#sensitiveCopy.pendingHashes.add(limitedHash([text]))
    if (!this.#sensitiveCopy.timer) {
      this.#sensitiveCopy.attempts = 0
      this.#sensitiveCopy.timer = setTimeout(() => this.#expireSensitiveCopy(), 30_000)
      this.#sensitiveCopy.timer.unref()
    }
  }

  #isSensitiveClipboard(fingerprint: string): boolean {
    const pending = this.#sensitiveCopy
    if (!pending) return false
    if (pending.fingerprint === fingerprint) return true
    return pending.pendingHashes.size > 0 && !isFileClipboard(this.clipboard.availableFormats(), this.clipboard) &&
      this.clipboard.readImage().isEmpty() && pending.pendingHashes.has(limitedHash([this.clipboard.readText()]))
  }

  #cancelSensitiveCopy(): void {
    if (this.#sensitiveCopy?.timer) clearTimeout(this.#sensitiveCopy.timer)
    this.#sensitiveCopy = undefined
  }

  #expireSensitiveCopy(): void {
    const pending = this.#sensitiveCopy
    if (!pending) return
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = undefined
    if (this.#clipboardBusy) {
      if (!this.#stopped) {
        pending.timer = setTimeout(() => this.#expireSensitiveCopy(), 1000)
        pending.timer.unref()
      }
      return
    }
    try {
      if (this.#isSensitiveClipboard(this.#fingerprint())) {
        this.clipboard.clear()
        if (this.#isSensitiveClipboard(this.#fingerprint())) throw new Error('Failed to confirm sensitive content was cleared')
      }
      this.#cancelSensitiveCopy()
      this.#rememberCurrentClipboard()
    } catch {
      // 暂时失败时保留保护状态；有界重试后，客户端停止时仍会再次清理。
      pending.attempts++
      if (!this.#stopped && pending.attempts < 3) {
        pending.timer = setTimeout(() => this.#expireSensitiveCopy(), 1000)
        pending.timer.unref()
      } else console.warn('[ClipboardService] 敏感剪贴板清除未完成，系统剪贴板暂不可用')
    }
  }

  /** 剪贴板已写好后：隐藏调用方窗口，回到上一个前台应用并发送平台粘贴组合键。 */
  async #hideAndPaste(caller: CallerIdentity, signal: AbortSignal): Promise<void> {
    const fingerprint = this.#fingerprint()
    const verifyClipboard = (): void => {
      this.#assertTextWriteActive(signal)
      if (this.#fingerprint() !== fingerprint) {
        throw new ZToolsError(errorCodes.clipboardError, 'Clipboard changed; auto-paste stopped, please reselect the content', { hostCode: 'CLIPBOARD_CHANGED' })
      }
    }
    if (!this.input && this.macPaste) return this.#hideAndPasteOnMac(this.macPaste, caller, signal, verifyClipboard)
    await this.#hideAndInput(caller, signal, async (_target, input) => {
      verifyClipboard()
      await input.injectKeyCombo('CTRL+V', signal)
    })
  }

  #beginClipboardOperation(signal?: AbortSignal): () => void {
    this.#assertTextWriteActive(signal)
    if (this.#clipboardBusy) throw new ZToolsError(errorCodes.clipboardError, 'A clipboard operation is already in progress; please retry after it finishes', { hostCode: 'CLIPBOARD_BUSY' })
    this.#clipboardBusy = true
    let settled: () => void = () => {}
    this.#pendingClipboardOperation = new Promise<void>(resolve => { settled = resolve })
    return () => {
      this.#clipboardBusy = false
      if (this.#stopped && this.#sensitiveCopy) this.#expireSensitiveCopy()
      settled()
    }
  }

  async #withClipboardOperation<T>(signal: AbortSignal | undefined, operation: (activeSignal: AbortSignal) => Promise<T>): Promise<T> {
    const release = this.#beginClipboardOperation(signal)
    const activeSignal = signal ? AbortSignal.any([signal, this.#clipboardStop.signal]) : this.#clipboardStop.signal
    try { return await operation(activeSignal) }
    catch (error) { throw clipboardFailure(error) }
    finally { release() }
  }

  async #hideAndPasteOnMac(mac: ClipboardMacPasteAdapter, caller: CallerIdentity, signal: AbortSignal, verifyClipboard: () => void): Promise<void> {
    const contents = this.registry?.getWebContents(caller.webContentsId)
    const window = contents
      ? (mac.resolveWindow ? mac.resolveWindow(contents) : BrowserWindow.fromWebContents(contents))
      : null
    if (!window || window.isDestroyed()) return this.unsupported('clipboard.hideAndInput')
    if (signal.aborted) throw new ZToolsError(errorCodes.callerDestroyed, 'Input operation cancelled')
    if (!mac.isTrusted()) {
      throw new ZToolsError(
        errorCodes.permissionDenied,
        'Copied, but unable to auto-paste: grant Accessibility permission to ZTools in System Settings -> Privacy & Security -> Accessibility',
        { hostCode: 'ACCESSIBILITY_PERMISSION_DENIED' }
      )
    }
    const token = await mac.preparePaste(signal)
    this.#assertTextWriteActive(signal)
    window.hide()
    try {
      mac.hideApplication()
      await waitFor(mac.activationDelayMs ?? 120, signal)
      verifyClipboard()
      await mac.sendPaste(signal, token)
    } catch (error) {
      if (!window.isDestroyed()) {
        try { mac.showApplication() } catch { /* 恢复窗口时仍尝试 show */ }
        window.show()
        window.focus()
      }
      throw clipboardFailure(error)
    }
  }

  async #waitForExternalForegroundWindow(
    input: ClipboardInputAdapter,
    ownHandles: ReadonlySet<bigint>,
    signal: AbortSignal
  ): Promise<{ handle: bigint; elapsedMs: number; attempts: number }> {
    const startedAt = Date.now()
    const deadline = startedAt + WINDOWS_FOREGROUND_WAIT_TIMEOUT_MS
    let firstAttempt = true
    let attempts = 0
    let lastHandle: bigint | null = null
    let lastError: unknown
    while (true) {
      if (signal.aborted) throw new ZToolsError(errorCodes.callerDestroyed, 'Input operation cancelled')
      await waitFor(firstAttempt ? WINDOWS_HIDE_INITIAL_DELAY_MS : WINDOWS_FOREGROUND_POLL_INTERVAL_MS, signal)
      firstAttempt = false
      attempts += 1
      try {
        const handle = await input.getForegroundWindow(signal)
        lastHandle = handle
        if (handle !== 0n && !ownHandles.has(handle)) {
          return { handle, elapsedMs: Date.now() - startedAt, attempts }
        }
        lastError = new ZToolsError(
          errorCodes.clipboardError,
          'Content copied, but could not switch focus back to the previous app; please press Ctrl+V manually',
          { hostCode: 'PASTE_TARGET_UNAVAILABLE' }
        )
      } catch (error) {
        if (signal.aborted || (error instanceof ZToolsError && error.code === errorCodes.callerDestroyed)) {
          throw error
        }
        if (error instanceof ZToolsError && error.code === errorCodes.notSupported) {
          lastHandle = 0n
          lastError = error
        } else {
          throw error
        }
      }
      if (Date.now() >= deadline) {
        console.warn('[ClipboardService] Windows paste target unavailable', {
          ownHandles: [...ownHandles].map(h => `0x${h.toString(16)}`),
          lastHandle: lastHandle !== null ? `0x${lastHandle.toString(16)}` : null,
          attempts,
          elapsedMs: Date.now() - startedAt,
          lastErrorCode: lastError instanceof ZToolsError ? lastError.code : undefined,
          lastErrorMessage: lastError instanceof Error ? lastError.message : String(lastError)
        })
        throw lastError instanceof Error
          ? lastError
          : new ZToolsError(
            errorCodes.clipboardError,
            'Content copied, but could not switch focus back to the previous app; please press Ctrl+V manually',
            { hostCode: 'PASTE_TARGET_UNAVAILABLE' }
          )
      }
    }
  }

  async #hideAndInput<T>(
    caller: CallerIdentity,
    signal: AbortSignal,
    action: (target: bigint, input: ClipboardInputAdapter) => Promise<T>
  ): Promise<T> {
    const input = this.input
    const contents = this.registry?.getWebContents(caller.webContentsId)
    const window = contents
      ? (this.macPaste?.resolveWindow ? this.macPaste.resolveWindow(contents) : BrowserWindow.fromWebContents(contents))
      : null
    if (!input || !window || window.isDestroyed()) {
      return this.unsupported('clipboard.hideAndInput')
    }
    if (signal.aborted) throw new ZToolsError(errorCodes.callerDestroyed, 'Input operation cancelled')
    const ownHandles = readAllOwnWindowHandles(window)
    // 先主动失焦再隐藏，促使 Windows 立即将前台焦点交还给 Z 序下一层的上一个应用
    try { window.blur?.() } catch { /* blur 失败不阻塞 hide */ }
    window.hide()
    try {
      const { handle: target, elapsedMs, attempts } = await this.#waitForExternalForegroundWindow(input, ownHandles, signal)
      let restoreFallback = false
      try {
        await input.restoreForegroundWindow(target, signal)
      } catch (restoreError) {
        if (signal.aborted || (restoreError instanceof ZToolsError && restoreError.code === errorCodes.callerDestroyed)) {
          throw restoreError
        }
        const current = await input.getForegroundWindow(signal).catch(() => 0n)
        if (current !== target) throw restoreError
        restoreFallback = true
      }
      await waitFor(WINDOWS_PASTE_SETTLE_DELAY_MS, signal)
      const result = await action(target, input)
      console.info('[ClipboardService] Windows paste dispatched', {
        webContentsId: caller.webContentsId,
        targetHandle: `0x${target.toString(16)}`,
        ownHandleCount: ownHandles.size,
        attempts,
        elapsedMs,
        restoreFallback
      })
      return result
    } catch (error) {
      if (!window.isDestroyed()) {
        window.show()
        window.focus()
      }
      throw clipboardFailure(error)
    }
  }

  #setMonitoring(enabled: boolean): void {
    if (!enabled) {
      if (this.#pollTimer) clearInterval(this.#pollTimer)
      this.#pollTimer = undefined
      this.#monitorAbort?.abort()
      this.#monitorAbort = undefined
      this.#lastFingerprint = ''
      return
    }
    if (this.#stopped || this.#pollTimer) return
    this.#monitorAbort = new AbortController()
    this.#rememberCurrentClipboard()
    this.#pollTimer = setInterval(() => {
      if (!this.#polling) this.#pendingPoll = this.#poll()
    }, this.pollIntervalMs)
    this.#pollTimer.unref()
  }

  #eligible(caller: CallerIdentity): boolean {
    try { return this.isSubscriberEligible?.(caller) ?? true } catch { return false }
  }

  #eligibleSubscribers(): CallerIdentity[] {
    return this.events.subscribers('clipboard_change').filter(caller => this.#eligible(caller))
  }

  async #poll(): Promise<void> {
    const monitoring = this.#monitorAbort
    if (this.#polling || this.#stopped || !monitoring) return
    this.#polling = true
    try {
      const owners = this.#eligibleSubscribers()
      const persistHistory = supportsHistoryPlatform() && Boolean(this.recordHistory)
      if (owners.length === 0 && !persistHistory) return
      const fingerprint = this.#fingerprint()
      if (fingerprint === this.#lastFingerprint || this.#isSensitiveClipboard(fingerprint)) return
      // 历史恢复正在写剪贴板：等写完记住指纹后再看，避免把恢复内容当成新复制
      if (this.#restoreInFlight > 0) return
      const filePaths = isFileClipboard(this.clipboard.availableFormats(), this.clipboard)
        ? await this.#readFilePaths(monitoring.signal)
        : undefined
      if (monitoring.signal.aborted || this.#stopped || this.#monitorAbort !== monitoring) return
      if (fingerprint === this.#lastFingerprint || this.#isSensitiveClipboard(fingerprint)) return
      if (this.#restoreInFlight > 0) return
      if (filePaths && this.#restoredFilesKey && JSON.stringify(filePaths) === this.#restoredFilesKey) {
        this.#lastFingerprint = fingerprint
        return
      }
      if (fingerprint !== this.#restoredFingerprint) {
        this.#restoredFingerprint = ''
        this.#restoredFilesKey = ''
      }
      if (isPrivateMacClipboard(this.clipboard.availableFormats(), this.clipboard)) {
        // 密码管理器等标记为隐私/临时的内容：既不录入历史也不广播，记住指纹避免重复检查。
        this.#lastFingerprint = fingerprint
        return
      }
      const referenceFileEvent = Boolean(this.referenceFiles && filePaths)
      if (this.referenceFiles && filePaths) {
        await this.referenceFiles.publishChange(this.events, monitoring.signal, () =>
          !monitoring.signal.aborted && !this.#stopped && this.#monitorAbort === monitoring && this.#restoreInFlight === 0 && this.#fingerprint() === fingerprint, caller => this.#eligible(caller))
      }
      const payload = await this.#captureChangePayload(monitoring.signal, owners, filePaths)
      if (monitoring.signal.aborted || this.#stopped || this.#monitorAbort !== monitoring ||
          this.#restoreInFlight > 0 || fingerprint === this.#lastFingerprint ||
          this.#fingerprint() !== fingerprint || this.#isSensitiveClipboard(fingerprint)) return
      if (persistHistory && payload?.hasData && this.recordHistory) {
        const entry: ClipboardHistoryEntry = payload.type === 'files'
          ? { type: 'files', files: payload.files as string[] }
          : payload.type === 'image' ? { type: 'image', image: payload.image as string }
            : { type: 'text', text: payload.text as string }
        await this.recordHistory(entry)
        if (monitoring.signal.aborted || this.#stopped || this.#monitorAbort !== monitoring ||
            this.#fingerprint() !== fingerprint || this.#isSensitiveClipboard(fingerprint)) return
      }
      this.#lastFingerprint = fingerprint
      if (payload?.type === 'image' && Number(payload.size) > EVENT_IMAGE_BYTES) {
        delete payload.image
        payload.hasData = false
      }
      if (payload?.type === 'text' && Number(payload.size) > EVENT_TEXT_BYTES) {
        payload.text = ''
        payload.hasData = false
      }
      if (payload?.type === 'files' && (payload.files as string[]).length *
          owners.length > MAX_EVENT_FILE_GRANTS) {
        payload.size = (payload.files as string[]).length
        payload.files = []
        payload.hasData = false
      }
      if (payload && !referenceFileEvent) {
        if (!this.isSubscriberEligible) this.events.publishHost('clipboard_change', payload)
        else for (const owner of owners) {
          if (this.#eligible(owner)) this.events.publishHostToOwner('clipboard_change', payload, owner)
        }
      }
    } catch {
      // Clipboard ownership can change while being read; the next poll retries.
    } finally {
      this.#polling = false
    }
  }

  #assertTextWriteActive(signal?: AbortSignal): void {
    if (this.#stopped || signal?.aborted) {
      throw new ZToolsError(errorCodes.callerDestroyed, 'Clipboard operation cancelled')
    }
  }

  #writeVerifiedText(text: string, signal?: AbortSignal): void {
    this.#assertTextWriteActive(signal)
    this.clipboard.writeText(text)
    // The native write returns void even when the OS does not retain the text.
    // Do not retry: a different application may have changed clipboard ownership.
    if (this.clipboard.readText() !== text || !this.clipboard.availableFormats().includes('text/plain')) {
      throw new ZToolsError(errorCodes.clipboardError, 'Failed to confirm clipboard text write')
    }
    this.#rememberCurrentClipboard()
  }

  #rememberCurrentClipboard(): void {
    this.#restoredFilesKey = ''
    // The persistent collector also records copies made through the host API.
    if (this.recordHistory) return
    try {
      this.#lastFingerprint = this.#fingerprint()
    } catch {
      this.#lastFingerprint = ''
    }
  }

  /**
   * 历史恢复写回的内容：采集器跳过（不重复入库、不广播），clipboard_read_files 也不为它签发路径授权，
   * 否则插件可以先恢复一条文件历史、再读剪贴板文件，绕开文件权限拿到读取授权。
   */
  #rememberHostWrite(restoredFiles?: readonly string[]): void {
    this.#restoredFilesKey = restoredFiles ? JSON.stringify(restoredFiles) : ''
    try {
      this.#lastFingerprint = this.#fingerprint()
      this.#restoredFingerprint = this.#lastFingerprint
    } catch {
      this.#restoredFingerprint = '__restored_unknown__'
    }
  }

  #isRestoredClipboard(currentFiles?: readonly string[]): boolean {
    if (this.#restoredFilesKey && currentFiles && JSON.stringify(currentFiles) === this.#restoredFilesKey) return true
    if (!this.#restoredFingerprint) return false
    try {
      return this.#fingerprint() === this.#restoredFingerprint
    } catch {
      // 无法确认时按恢复内容处理，宁可不授权
      return true
    }
  }

  #fingerprint(): string {
    const formats = this.clipboard.availableFormats().slice().sort((left, right) => left.localeCompare(right))
    if (isFileClipboard(formats, this.clipboard)) {
      const fileFormats = formats.filter(format => /filenamew|filedrop|cf_hdrop|shell idlist|text\/uri-list|public\.file-url|NSFilenamesPboardType/i.test(format))
      for (const format of ['FileNameW', 'FileDrop']) {
        if (this.clipboard.has(format) && !fileFormats.includes(format)) fileFormats.push(format)
      }
      if (!this.clipboard.readBuffer) throw new ZToolsError(errorCodes.clipboardError, 'File clipboard is missing change detection data')
      let bytes = 0
      const data = fileFormats.map(format => {
        const buffer = this.clipboard.readBuffer!(format)
        bytes += buffer.byteLength
        if (bytes > 128 * 1024) throw new ZToolsError(errorCodes.responseTooLarge, 'File clipboard change detection data exceeds the size limit')
        return buffer
      })
      return `files:${limitedHash([...formats, ...data])}`
    }
    const image = this.clipboard.readImage()
    if (!image.isEmpty()) {
      const size = clipboardImageSize(image)
      // 每次重新读取完整像素，保留即时变化检测；不要在轮询中反复压缩未变化的大图。
      const bitmap = image.toBitmap({ scaleFactor: 1 })
      if (!Buffer.isBuffer(bitmap) || bitmap.byteLength === 0 || bitmap.byteLength > MAX_IMAGE_PIXELS * 4) {
        throw new ZToolsError(errorCodes.clipboardError, 'Clipboard image pixel data is invalid or exceeds the limit')
      }
      return `image:${limitedHash([formats.join('\n'), String(size.width), String(size.height), bitmap])}`
    }
    const text = this.clipboard.readText()
    if (text !== '') return `text:${limitedHash([formats.join('\n'), text])}`
    return `empty:${limitedHash(formats)}`
  }

  async #captureChangePayload(signal: AbortSignal, owners: CallerIdentity[], filePaths?: string[]): Promise<Record<string, unknown> | undefined> {
    const formats = this.clipboard.availableFormats()
    if (isFileClipboard(formats, this.clipboard)) {
      const files = filePaths ?? await this.#readFilePaths(signal)
      signal.throwIfAborted()
      const subscribers = owners.filter(caller => this.#eligible(caller))
      const tooManyGrants = files.length * subscribers.length > MAX_EVENT_FILE_GRANTS
      if (tooManyGrants && (!supportsHistoryPlatform() || !this.recordHistory)) {
        return { type: 'files', files: [], hasData: false, size: files.length }
      }
      if (!tooManyGrants) for (const caller of subscribers) {
        signal.throwIfAborted()
        if (!this.#eligible(caller)) continue
        for (const item of files) {
          signal.throwIfAborted()
          if (!this.#eligible(caller) || this.#restoreInFlight > 0 || this.#isRestoredClipboard(files)) break
          try { await this.files.grantOpenPath(item, caller) } catch { /* stale clipboard path */ }
        }
      }
      return { type: 'files', files, hasData: files.length > 0 }
    }
    const image = this.clipboard.readImage()
    if (!image.isEmpty()) {
      const size = clipboardImageSize(image)
      const png = image.toPNG({ scaleFactor: 1 })
      const imageLimit = supportsHistoryPlatform() && this.recordHistory ? (MAX_IMAGE_BYTES - 1024) * 3 / 4 : EVENT_IMAGE_BYTES
      if (png.byteLength <= imageLimit && size.width * size.height <= MAX_IMAGE_PIXELS) {
        return {
          type: 'image',
          image: `data:image/png;base64,${png.toString('base64')}`,
          hasData: true,
          width: size.width,
          height: size.height,
          size: png.byteLength,
          format: 'png'
        }
      }
      return {
        type: 'image',
        hasData: false,
        width: size.width,
        height: size.height,
        size: png.byteLength,
        format: 'png'
      }
    }
    const text = this.clipboard.readText()
    if (text === '') return undefined
    const size = Buffer.byteLength(text, 'utf8')
    return size <= (supportsHistoryPlatform() && this.recordHistory ? MAX_TEXT_BYTES : EVENT_TEXT_BYTES)
      ? { type: 'text', text, size, hasData: true }
      : { type: 'text', text: '', size, hasData: false }
  }

  async #readFilePaths(signal?: AbortSignal): Promise<string[]> {
    const files = await this.fileClipboard.readFiles(signal)
    if (files.length > 256) throw new ZToolsError(errorCodes.responseTooLarge, 'File clipboard entries exceed the 256 limit')
    let bytes = 0
    for (const item of files) {
      if (item.length === 0 || item.length > 32 * 1024 || item.includes('\0')) {
        throw new ZToolsError(errorCodes.clipboardError, 'File clipboard contains an invalid path')
      }
      bytes += Buffer.byteLength(item, 'utf8')
    }
    if (bytes > 128 * 1024) throw new ZToolsError(errorCodes.responseTooLarge, 'File clipboard paths exceed the size limit')
    return files
  }
}
