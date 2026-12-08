import { BrowserWindow, clipboard as electronClipboard, dialog, ipcMain, nativeImage, screen } from 'electron'
import { randomUUID } from 'node:crypto'
import { writeFile as fsWriteFile } from 'node:fs/promises'
import path from 'node:path'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { getResolvedLocale, t } from '../i18n/index.js'
import type { ScreenRectangle } from '../services/screen-service.js'

export const PINNED_IMAGE_WINDOW_URL = 'ztools://web/platform/pinned-image-window.html'
export const PINNED_IMAGE_READY_CHANNEL = 'ztools:pinned-image-ready'
export const PINNED_IMAGE_INIT_CHANNEL = 'ztools:pinned-image-init'
export const PINNED_IMAGE_LAYOUT_CHANNEL = 'ztools:pinned-image-layout'
export const PINNED_IMAGE_ACTION_CHANNEL = 'ztools:pinned-image-action'
export const PINNED_IMAGE_INVOKE_CHANNEL = 'ztools:pinned-image-invoke'
export const MAX_PINNED_WINDOWS = 20

const MAX_PINNED_PNG_BYTES = 32 * 1024 * 1024
const MAX_PINNED_PIXELS = 32 * 1024 * 1024
const MIN_PINNED_WIDTH = 80
const MIN_PINNED_HEIGHT = 60
const MIN_SCALE = 0.2
const MAX_SCALE = 4.0
const MIN_OPACITY = 0.25
const MAX_OPACITY = 1.0
const MAX_MOVE_DELTA = 10_000
const MAX_CHROME_DIMENSION = 1600
const CHROME_OUTER_GAP = 8
const CHROME_SUB_GAP = 6
const CHROME_OUTER_MARGIN = 8
const DEFAULT_FIT_RATIO = 0.75
const PNG_MAGIC = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] as const

export type PinnedImageToolbarPlacement = 'bottom' | 'top' | 'inset'

export interface PinnedImageChromeSpec {
  barWidth: number
  barHeight: number
  subBarWidth: number
  subBarHeight: number
}

export interface PinnedImageChromePadding {
  top: number
  right: number
  bottom: number
  left: number
}

export interface PinnedImageLayoutSnapshot {
  nonce: string
  imageOffset: { x: number; y: number }
  imageSize: { width: number; height: number }
  placement: PinnedImageToolbarPlacement
  chromePadding: PinnedImageChromePadding
}

export interface PinnedImageInput {
  pngBuffer: Buffer
  rect?: ScreenRectangle
  scaleFactor?: number
  opacity?: number
}

export interface PinnedImageResult {
  pinId: string
  width: number
  height: number
  x: number
  y: number
  pixelWidth: number
  pixelHeight: number
  opacity: number
}

export interface PinnedImageOcrResult {
  ok: boolean
  text?: string
  empty?: boolean
  error?: string
}

export interface PinnedImageInvokeReply {
  ok: boolean
  error?: string
  canceled?: boolean
  savedAsPath?: string
  text?: string
  empty?: boolean
  closedCount?: number
  showEditToolbar?: boolean
}

export interface PinnedImageLike {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
}

export interface PinnedImageDisplayLike {
  bounds: ScreenRectangle
  workArea: ScreenRectangle
  scaleFactor: number
}

export interface PinnedImageWindowLike {
  webContents: {
    id: number
    mainFrame: unknown
    getURL(): string
    setZoomFactor(value: number): void
    send(channel: string, ...args: unknown[]): void
  }
  loadURL(url: string): Promise<unknown>
  show(): void
  focus(): void
  destroy(): void
  isDestroyed(): boolean
  getBounds(): ScreenRectangle
  setBounds(bounds: ScreenRectangle, animate?: boolean): void
  setOpacity(opacity: number): void
  setIgnoreMouseEvents?(ignore: boolean, options?: { forward?: boolean }): void
  once(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface PinnedImageIpcEvent {
  sender: unknown
  senderFrame: unknown
}

export interface PinnedImageWindowDependencies {
  platform?: NodeJS.Platform
  maxWindows?: number
  recognizeImage?: (pngBuffer: Buffer) => Promise<PinnedImageOcrResult>
  onHud?: (message: string) => void
  getShowEditToolbar?: () => Promise<boolean> | boolean
  setShowEditToolbar?: (visible: boolean) => Promise<void> | void
  createWindow?: (
    bounds: ScreenRectangle,
    nonce: string,
    options: { opacity: number; platform: NodeJS.Platform }
  ) => PinnedImageWindowLike
  createNativeImage?: (buffer: Buffer) => PinnedImageLike
  writeClipboardImage?: (image: PinnedImageLike) => void
  writeClipboardText?: (text: string) => void
  showSaveDialog?: (
    win: PinnedImageWindowLike,
    options: Electron.SaveDialogOptions
  ) => Promise<{ canceled: boolean; filePath?: string }>
  writeFile?: (filePath: string, data: Buffer) => Promise<void>
  getCursorPoint?: () => { x: number; y: number }
  getDisplayNearestPoint?: (point: { x: number; y: number }) => PinnedImageDisplayLike
  getDisplayMatching?: (rect: ScreenRectangle) => PinnedImageDisplayLike
  listenReady?: (callback: (event: PinnedImageIpcEvent, value: unknown) => void) => () => void
  listenAction?: (callback: (event: PinnedImageIpcEvent, value: unknown) => void) => () => void
  handleInvoke?: (
    callback: (event: PinnedImageIpcEvent, value: unknown) => Promise<PinnedImageInvokeReply> | PinnedImageInvokeReply
  ) => () => void
}

interface PinnedWindowEntry {
  pinId: string
  nonce: string
  win: PinnedImageWindowLike
  pngBuffer: Buffer
  baseWidth: number
  baseHeight: number
  imageBounds: ScreenRectangle
  scale: number
  pixelWidth: number
  pixelHeight: number
  scaleFactor: number
  opacity: number
  showEditToolbar: boolean
  chromeSpec: PinnedImageChromeSpec | null
  chromePadding: PinnedImageChromePadding
  placement: PinnedImageToolbarPlacement
  passthrough: boolean
}

const ZERO_CHROME_PADDING: Readonly<PinnedImageChromePadding> = Object.freeze({
  top: 0,
  right: 0,
  bottom: 0,
  left: 0
})

function hasChromePadding(padding: PinnedImageChromePadding): boolean {
  return padding.top > 0 || padding.right > 0 || padding.bottom > 0 || padding.left > 0
}

function parseChromeSpec(raw: unknown): PinnedImageChromeSpec | null | undefined {
  if (raw === null) return null
  if (!isPlainRecord(raw)) return undefined
  const fields = ['barWidth', 'barHeight', 'subBarWidth', 'subBarHeight'] as const
  const parsed: Record<string, number> = {}
  for (const field of fields) {
    const val = raw[field] ?? (field.startsWith('sub') ? 0 : undefined)
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > MAX_CHROME_DIMENSION) {
      return undefined
    }
    parsed[field] = Math.round(val)
  }
  if (parsed.barHeight === 0) return null
  return {
    barWidth: parsed.barWidth!,
    barHeight: parsed.barHeight!,
    subBarWidth: parsed.subBarWidth!,
    subBarHeight: parsed.subBarHeight!
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

function formatFileTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
}

/**
 * 跨平台（Windows + macOS）贴图置顶窗（Pin to Screen）管理器。
 * - 每个贴图窗拥有独立的无框透明置顶 BrowserWindow 与单次 UUID nonce；
 * - 所有来自贴图页面的 IPC 通道严格校验 sender、senderFrame、URL 与 nonce；
 * - 支持多贴图并存（上限 MAX_PINNED_WINDOWS），提供拖拽、中心缩放、透明度、复制、另存、OCR 与批量关闭闭环。
 */
export class PinnedImageWindowManager {
  readonly #entriesById = new Map<string, PinnedWindowEntry>()
  readonly #entriesByNonce = new Map<string, PinnedWindowEntry>()
  #detachReady: (() => void) | null = null
  #detachAction: (() => void) | null = null
  #detachInvoke: (() => void) | null = null
  #listenersAttached = false
  #stopped = false
  #showEditToolbar = false

  constructor(
    private readonly preload: string,
    private readonly dependencies: PinnedImageWindowDependencies = {}
  ) {
    if (!path.isAbsolute(preload)) {
      throw new ZToolsError(errorCodes.screenError, 'Invalid preload path for PinnedImageWindowManager')
    }
  }

  count(): number {
    return this.#entriesById.size
  }

  async pin(input: PinnedImageInput): Promise<PinnedImageResult> {
    if (this.#stopped) {
      throw new ZToolsError(errorCodes.appStopping, t('pinnedImage.error.stopped'), {
        i18nKey: 'pinnedImage.error.stopped'
      })
    }

    const maxWindows = this.dependencies.maxWindows ?? MAX_PINNED_WINDOWS
    if (this.#entriesById.size >= maxWindows) {
      throw new ZToolsError(
        errorCodes.pluginBusy,
        t('pinnedImage.error.limitReached', { max: maxWindows }),
        { i18nKey: 'pinnedImage.error.limitReached' }
      )
    }

    const pngBuffer = input.pngBuffer
    if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length === 0) {
      throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidImage'), {
        i18nKey: 'pinnedImage.error.invalidImage'
      })
    }
    if (pngBuffer.byteLength > MAX_PINNED_PNG_BYTES) {
      throw new ZToolsError(errorCodes.fileTooLarge, t('pinnedImage.error.imageTooLarge'), {
        i18nKey: 'pinnedImage.error.imageTooLarge'
      })
    }
    if (!hasPngMagic(pngBuffer)) {
      throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidImage'), {
        i18nKey: 'pinnedImage.error.invalidImage'
      })
    }

    const decodeImage = this.dependencies.createNativeImage ?? (buf => nativeImage.createFromBuffer(buf))
    let decoded: PinnedImageLike
    try {
      decoded = decodeImage(pngBuffer)
    } catch (err) {
      console.warn('[PinnedImageWindow] 解码贴图 PNG 失败:', err)
      throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidImage'), {
        i18nKey: 'pinnedImage.error.invalidImage'
      })
    }
    if (!decoded || decoded.isEmpty()) {
      throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidImage'), {
        i18nKey: 'pinnedImage.error.invalidImage'
      })
    }
    const imageSize = decoded.getSize()
    if (
      !Number.isSafeInteger(imageSize.width) ||
      !Number.isSafeInteger(imageSize.height) ||
      imageSize.width < 1 ||
      imageSize.height < 1 ||
      imageSize.width * imageSize.height > MAX_PINNED_PIXELS
    ) {
      throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.imageTooLarge'), {
        i18nKey: 'pinnedImage.error.imageTooLarge'
      })
    }

    let opacity = MAX_OPACITY
    if (input.opacity !== undefined) {
      if (typeof input.opacity !== 'number' || !Number.isFinite(input.opacity)) {
        throw new ZToolsError(errorCodes.invalidRequest, t('pinnedImage.error.invalidOpacity'), {
          i18nKey: 'pinnedImage.error.invalidOpacity'
        })
      }
      opacity = clamp(input.opacity, MIN_OPACITY, MAX_OPACITY)
    }

    const { initialBounds, scaleFactor } = this.#computeInitialBounds(
      imageSize.width,
      imageSize.height,
      input.rect,
      input.scaleFactor
    )

    this.#ensureListeners()

    const showEditToolbar = await this.#readPersistedShowEditToolbar()
    if (this.#stopped) {
      throw new ZToolsError(errorCodes.appStopping, t('pinnedImage.error.stopped'), {
        i18nKey: 'pinnedImage.error.stopped'
      })
    }

    const platform = this.dependencies.platform ?? process.platform
    const pinId = randomUUID()
    const nonce = randomUUID()
    // 复制独立 Buffer，避免外部复用同一底层内存导致意外篡改
    const ownedPng = Buffer.from(pngBuffer)

    const win = this.#createWindow(initialBounds, nonce, opacity, platform)
    const entry: PinnedWindowEntry = {
      pinId,
      nonce,
      win,
      pngBuffer: ownedPng,
      baseWidth: initialBounds.width,
      baseHeight: initialBounds.height,
      imageBounds: { ...initialBounds },
      scale: 1.0,
      pixelWidth: imageSize.width,
      pixelHeight: imageSize.height,
      scaleFactor,
      opacity,
      showEditToolbar,
      chromeSpec: null,
      chromePadding: { ...ZERO_CHROME_PADDING },
      placement: 'bottom',
      passthrough: false
    }

    this.#entriesById.set(pinId, entry)
    this.#entriesByNonce.set(nonce, entry)

    win.once('closed', () => {
      this.#releaseEntry(entry)
    })

    try {
      await win.loadURL(PINNED_IMAGE_WINDOW_URL)
      if (this.#stopped || win.isDestroyed()) {
        this.#destroyEntry(entry)
        throw new ZToolsError(errorCodes.appStopping, t('pinnedImage.error.stopped'), {
          i18nKey: 'pinnedImage.error.stopped'
        })
      }
      win.setBounds(initialBounds, false)
      win.setOpacity(opacity)
      win.show()
    } catch (err) {
      this.#destroyEntry(entry)
      if (err instanceof ZToolsError) throw err
      console.warn('[PinnedImageWindow] 加载贴图窗口失败:', err)
      throw new ZToolsError(errorCodes.screenError, t('pinnedImage.error.loadFailed'), {
        i18nKey: 'pinnedImage.error.loadFailed'
      })
    }

    return {
      pinId,
      width: initialBounds.width,
      height: initialBounds.height,
      x: initialBounds.x,
      y: initialBounds.y,
      pixelWidth: imageSize.width,
      pixelHeight: imageSize.height,
      opacity
    }
  }

  close(pinId: string): boolean {
    const entry = this.#entriesById.get(pinId)
    if (!entry) return false
    this.#destroyEntry(entry)
    return true
  }

  closeAll(): number {
    const entries = [...this.#entriesById.values()]
    for (const entry of entries) {
      this.#destroyEntry(entry)
    }
    return entries.length
  }

  stop(): void {
    this.#stopped = true
    this.closeAll()
    this.#detachListeners()
  }

  #computeInitialBounds(
    pixelWidth: number,
    pixelHeight: number,
    rect?: ScreenRectangle,
    requestedScaleFactor?: number
  ): { initialBounds: ScreenRectangle; scaleFactor: number } {
    const getCursor = this.dependencies.getCursorPoint ?? (() => screen.getCursorScreenPoint())
    const getNearest = this.dependencies.getDisplayNearestPoint ?? (point => screen.getDisplayNearestPoint(point))
    const getMatching = this.dependencies.getDisplayMatching ?? (bounds => screen.getDisplayMatching(bounds))

    if (rect) {
      const display = getMatching(rect) ?? getNearest(getCursor())
      const maxWidth = Math.max(MIN_PINNED_WIDTH, Math.round(display.bounds.width))
      const maxHeight = Math.max(MIN_PINNED_HEIGHT, Math.round(display.bounds.height))
      const width = clamp(Math.round(rect.width), MIN_PINNED_WIDTH, maxWidth)
      const height = clamp(Math.round(rect.height), MIN_PINNED_HEIGHT, maxHeight)
      const scaleFactor =
        typeof requestedScaleFactor === 'number' && Number.isFinite(requestedScaleFactor) && requestedScaleFactor > 0
          ? requestedScaleFactor
          : (display.scaleFactor || 1)
      return {
        initialBounds: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width,
          height
        },
        scaleFactor
      }
    }

    const display = getNearest(getCursor())
    const scaleFactor =
      typeof requestedScaleFactor === 'number' && Number.isFinite(requestedScaleFactor) && requestedScaleFactor > 0
        ? requestedScaleFactor
        : (display.scaleFactor || 1)
    const logicalWidth = pixelWidth / scaleFactor
    const logicalHeight = pixelHeight / scaleFactor
    const workArea = display.workArea
    const maxWidth = Math.max(MIN_PINNED_WIDTH, Math.floor(workArea.width * DEFAULT_FIT_RATIO))
    const maxHeight = Math.max(MIN_PINNED_HEIGHT, Math.floor(workArea.height * DEFAULT_FIT_RATIO))
    const fitRatio = Math.min(1, maxWidth / logicalWidth, maxHeight / logicalHeight)
    const width = Math.max(MIN_PINNED_WIDTH, Math.round(logicalWidth * fitRatio))
    const height = Math.max(MIN_PINNED_HEIGHT, Math.round(logicalHeight * fitRatio))
    const x = Math.round(workArea.x + (workArea.width - width) / 2)
    const y = Math.round(workArea.y + (workArea.height - height) / 2)
    return {
      initialBounds: { x, y, width, height },
      scaleFactor
    }
  }

  #createWindow(
    bounds: ScreenRectangle,
    nonce: string,
    opacity: number,
    platform: NodeJS.Platform
  ): PinnedImageWindowLike {
    if (this.dependencies.createWindow) {
      const customWin = this.dependencies.createWindow(bounds, nonce, { opacity, platform })
      customWin.webContents.setZoomFactor(1)
      return customWin
    }

    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      ...(platform === 'darwin' ? { type: 'panel' } : { thickFrame: false }),
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      hasShadow: false,
      show: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      fullscreenable: false,
      acceptFirstMouse: true,
      webPreferences: {
        preload: this.preload,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        additionalArguments: [
          `--ztools-pinned-image=${nonce}`,
          `--ztools-locale=${getResolvedLocale()}`
        ]
      }
    })
    win.setMenu(null)
    win.setOpacity(opacity)
    // macOS 使用 floating 层级，Windows 使用 screen-saver 层级以压在常规置顶应用之上
    win.setAlwaysOnTop(true, platform === 'darwin' ? 'floating' : 'screen-saver')
    win.webContents.setZoomFactor(1)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, url) => {
      if (url !== PINNED_IMAGE_WINDOW_URL) event.preventDefault()
    })
    win.webContents.on('will-attach-webview', event => event.preventDefault())
    return win
  }

  #ensureListeners(): void {
    if (this.#listenersAttached) return
    this.#listenersAttached = true

    this.#detachReady = (this.dependencies.listenReady ?? (cb => {
      const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
      ipcMain.on(PINNED_IMAGE_READY_CHANNEL, listener)
      return () => ipcMain.removeListener(PINNED_IMAGE_READY_CHANNEL, listener)
    }))((event, value) => {
      const entry = this.#resolveAuthorizedEntry(event, value)
      if (!entry) return
      entry.win.webContents.send(PINNED_IMAGE_INIT_CHANNEL, {
        nonce: entry.nonce,
        pinId: entry.pinId,
        width: entry.baseWidth,
        height: entry.baseHeight,
        pixelWidth: entry.pixelWidth,
        pixelHeight: entry.pixelHeight,
        scaleFactor: entry.scaleFactor,
        opacity: entry.opacity,
        ocrAvailable: Boolean(this.dependencies.recognizeImage),
        showEditToolbar: entry.showEditToolbar,
        layout: this.#buildLayoutSnapshot(entry),
        pngBytes: new Uint8Array(entry.pngBuffer)
      })
    })

    this.#detachAction = (this.dependencies.listenAction ?? (cb => {
      const listener = (event: Electron.IpcMainEvent, value: unknown) => cb(event, value)
      ipcMain.on(PINNED_IMAGE_ACTION_CHANNEL, listener)
      return () => ipcMain.removeListener(PINNED_IMAGE_ACTION_CHANNEL, listener)
    }))((event, value) => {
      const entry = this.#resolveAuthorizedEntry(event, value)
      if (!entry || !isPlainRecord(value)) return
      const actionType = value.type
      if (actionType === 'move-by') {
        const dx = value.dx
        const dy = value.dy
        if (
          typeof dx !== 'number' ||
          typeof dy !== 'number' ||
          !Number.isFinite(dx) ||
          !Number.isFinite(dy) ||
          Math.abs(dx) > MAX_MOVE_DELTA ||
          Math.abs(dy) > MAX_MOVE_DELTA
        ) {
          return
        }
        entry.imageBounds = {
          x: Math.round(entry.imageBounds.x + dx),
          y: Math.round(entry.imageBounds.y + dy),
          width: entry.imageBounds.width,
          height: entry.imageBounds.height
        }
        this.#applyWindowBounds(entry)
        return
      }
      if (actionType === 'set-scale') {
        const scale = value.scale
        if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) {
          return
        }
        const clampedScale = clamp(scale, MIN_SCALE, MAX_SCALE)
        const centerX = entry.imageBounds.x + entry.imageBounds.width / 2
        const centerY = entry.imageBounds.y + entry.imageBounds.height / 2
        const width = Math.max(MIN_PINNED_WIDTH, Math.round(entry.baseWidth * clampedScale))
        const height = Math.max(MIN_PINNED_HEIGHT, Math.round(entry.baseHeight * clampedScale))
        entry.scale = clampedScale
        entry.imageBounds = {
          x: Math.round(centerX - width / 2),
          y: Math.round(centerY - height / 2),
          width,
          height
        }
        this.#recomputeAndApplyLayout(entry, true)
        return
      }
      if (actionType === 'set-opacity') {
        const opacity = value.opacity
        if (typeof opacity !== 'number' || !Number.isFinite(opacity)) {
          return
        }
        const clampedOpacity = clamp(opacity, MIN_OPACITY, MAX_OPACITY)
        entry.opacity = clampedOpacity
        entry.win.setOpacity(clampedOpacity)
        return
      }
      if (actionType === 'set-chrome-layout') {
        const spec = parseChromeSpec(value.layout)
        if (spec === undefined) return
        entry.chromeSpec = spec
        this.#recomputeAndApplyLayout(entry, true)
        return
      }
      if (actionType === 'sync-layout') {
        this.#recomputeAndApplyLayout(entry, true)
        return
      }
      if (actionType === 'set-passthrough') {
        if (typeof value.ignore !== 'boolean') return
        this.#applyPassthrough(entry, value.ignore)
      }
    })

    this.#detachInvoke = (this.dependencies.handleInvoke ?? (cb => {
      const handler = (event: Electron.IpcMainInvokeEvent, value: unknown) => cb(event, value)
      ipcMain.handle(PINNED_IMAGE_INVOKE_CHANNEL, handler)
      return () => ipcMain.removeHandler(PINNED_IMAGE_INVOKE_CHANNEL)
    }))(async (event, value): Promise<PinnedImageInvokeReply> => {
      const entry = this.#resolveAuthorizedEntry(event, value)
      if (!entry || !isPlainRecord(value)) {
        return { ok: false, error: t('pinnedImage.error.invalidSender') }
      }
      const actionType = value.type
      if (actionType === 'copy') {
        return this.#handleCopy(entry, value.pngBytes)
      }
      if (actionType === 'save-as') {
        return await this.#handleSaveAs(entry, value.pngBytes)
      }
      if (actionType === 'ocr') {
        return await this.#handleOcr(entry, value.pngBytes)
      }
      if (actionType === 'set-edit-toolbar-visible') {
        return await this.#handleSetEditToolbarVisible(entry, value.visible)
      }
      if (actionType === 'close') {
        this.#destroyEntry(entry)
        return { ok: true }
      }
      if (actionType === 'close-all') {
        const closedCount = this.closeAll()
        return { ok: true, closedCount }
      }
      return { ok: false, error: t('pinnedImage.error.invalidAction') }
    })
  }

  #detachListeners(): void {
    if (!this.#listenersAttached) return
    this.#listenersAttached = false
    const removers = [this.#detachInvoke, this.#detachAction, this.#detachReady]
    this.#detachInvoke = null
    this.#detachAction = null
    this.#detachReady = null
    for (const detach of removers) {
      if (!detach) continue
      try {
        detach()
      } catch (err) {
        console.warn('[PinnedImageWindow] 卸载 IPC 监听失败:', err)
      }
    }
  }

  #resolveAuthorizedEntry(event: PinnedImageIpcEvent, value: unknown): PinnedWindowEntry | undefined {
    if (!isPlainRecord(value) || typeof value.nonce !== 'string') return undefined
    const entry = this.#entriesByNonce.get(value.nonce)
    if (!entry || entry.win.isDestroyed()) return undefined
    if (
      event.sender !== entry.win.webContents ||
      event.senderFrame !== entry.win.webContents.mainFrame ||
      entry.win.webContents.getURL() !== PINNED_IMAGE_WINDOW_URL
    ) {
      return undefined
    }
    return entry
  }

  async #readPersistedShowEditToolbar(): Promise<boolean> {
    if (!this.dependencies.getShowEditToolbar) {
      return this.#showEditToolbar
    }
    try {
      const persisted = await this.dependencies.getShowEditToolbar()
      this.#showEditToolbar = Boolean(persisted)
      return this.#showEditToolbar
    } catch (err) {
      console.warn('[PinnedImageWindow] 读取编辑工具栏显示设置失败，回退当前缓存:', err)
      return this.#showEditToolbar
    }
  }

  async #handleSetEditToolbarVisible(entry: PinnedWindowEntry, visible: unknown): Promise<PinnedImageInvokeReply> {
    if (typeof visible !== 'boolean') {
      return { ok: false, error: t('pinnedImage.error.invalidAction') }
    }
    if (this.dependencies.setShowEditToolbar) {
      try {
        await this.dependencies.setShowEditToolbar(visible)
      } catch (err) {
        console.warn('[PinnedImageWindow] 持久化贴图编辑工具栏设置失败:', err)
        return { ok: false, error: t('pinnedImage.error.saveSettingFailed') }
      }
    }
    this.#showEditToolbar = visible
    entry.showEditToolbar = visible
    return { ok: true, showEditToolbar: visible }
  }

  #buildLayoutSnapshot(entry: PinnedWindowEntry): PinnedImageLayoutSnapshot {
    return {
      nonce: entry.nonce,
      imageOffset: {
        x: entry.chromePadding.left,
        y: entry.chromePadding.top
      },
      imageSize: {
        width: entry.imageBounds.width,
        height: entry.imageBounds.height
      },
      placement: entry.placement,
      chromePadding: { ...entry.chromePadding }
    }
  }

  #computeChromeLayout(
    imageBounds: ScreenRectangle,
    spec: PinnedImageChromeSpec | null
  ): { placement: PinnedImageToolbarPlacement; chromePadding: PinnedImageChromePadding } {
    if (!spec || spec.barHeight <= 0) {
      return { placement: 'bottom', chromePadding: { ...ZERO_CHROME_PADDING } }
    }

    const getCursor = this.dependencies.getCursorPoint ?? (() => screen.getCursorScreenPoint())
    const getNearest = this.dependencies.getDisplayNearestPoint ?? (point => screen.getDisplayNearestPoint(point))
    const getMatching = this.dependencies.getDisplayMatching ?? (bounds => screen.getDisplayMatching(bounds))
    const display = getMatching(imageBounds) ?? getNearest(getCursor())
    const workArea = display.workArea

    const hasSub = spec.subBarHeight > 0
    const neededOuterHeight =
      CHROME_OUTER_GAP +
      spec.barHeight +
      (hasSub ? CHROME_SUB_GAP + spec.subBarHeight : 0) +
      CHROME_OUTER_MARGIN
    const maxBarWidth = Math.max(spec.barWidth, hasSub ? spec.subBarWidth : 0)
    const neededWidth = Math.max(imageBounds.width, maxBarWidth + CHROME_OUTER_MARGIN * 2)

    const workTop = workArea.y
    const workBottom = workArea.y + workArea.height

    let placement: PinnedImageToolbarPlacement = 'bottom'
    let top = 0
    let bottom = 0
    if (imageBounds.y + imageBounds.height + neededOuterHeight <= workBottom) {
      placement = 'bottom'
      bottom = neededOuterHeight
    } else if (imageBounds.y - neededOuterHeight >= workTop) {
      placement = 'top'
      top = neededOuterHeight
    } else {
      placement = 'inset'
      top = 0
      bottom = 0
    }

    let left = 0
    let right = 0
    if (placement !== 'inset') {
      const extraW = Math.max(0, neededWidth - imageBounds.width)
      if (extraW > 0) {
        const desiredLeft = Math.round(imageBounds.x - extraW / 2)
        const minWindowLeft = Math.min(imageBounds.x, workArea.x)
        const maxWindowRight = Math.max(imageBounds.x + imageBounds.width, workArea.x + workArea.width)
        let winLeft = clamp(desiredLeft, minWindowLeft, Math.max(minWindowLeft, maxWindowRight - neededWidth))
        // 严格保证贴图本体被完整包裹在窗口范围内，不发生图片裁剪或漂移
        winLeft = Math.min(winLeft, imageBounds.x)
        const winRight = Math.max(winLeft + neededWidth, imageBounds.x + imageBounds.width)
        left = Math.max(0, Math.round(imageBounds.x - winLeft))
        right = Math.max(0, Math.round(winRight - (imageBounds.x + imageBounds.width)))
      }
    }

    return {
      placement,
      chromePadding: { top, right, bottom, left }
    }
  }

  #applyWindowBounds(entry: PinnedWindowEntry): void {
    const pad = entry.chromePadding
    entry.win.setBounds(
      {
        x: Math.round(entry.imageBounds.x - pad.left),
        y: Math.round(entry.imageBounds.y - pad.top),
        width: Math.round(entry.imageBounds.width + pad.left + pad.right),
        height: Math.round(entry.imageBounds.height + pad.top + pad.bottom)
      },
      false
    )
  }

  #applyPassthrough(entry: PinnedWindowEntry, ignore: boolean): void {
    const effective = Boolean(ignore) && hasChromePadding(entry.chromePadding)
    if (entry.passthrough === effective) return
    entry.passthrough = effective
    if (typeof entry.win.setIgnoreMouseEvents !== 'function' || entry.win.isDestroyed()) return
    try {
      if (effective) {
        entry.win.setIgnoreMouseEvents(true, { forward: true })
      } else {
        entry.win.setIgnoreMouseEvents(false)
      }
    } catch (err) {
      console.warn('[PinnedImageWindow] 切换透明区域鼠标穿透失败:', err)
    }
  }

  #recomputeAndApplyLayout(entry: PinnedWindowEntry, notifyRenderer: boolean): void {
    const computed = this.#computeChromeLayout(entry.imageBounds, entry.chromeSpec)
    entry.placement = computed.placement
    entry.chromePadding = computed.chromePadding
    if (!hasChromePadding(entry.chromePadding) && entry.passthrough) {
      this.#applyPassthrough(entry, false)
    }
    this.#applyWindowBounds(entry)
    if (notifyRenderer && !entry.win.isDestroyed()) {
      entry.win.webContents.send(PINNED_IMAGE_LAYOUT_CHANNEL, this.#buildLayoutSnapshot(entry))
    }
  }

  #resolveEffectivePngBuffer(
    entry: PinnedWindowEntry,
    rawBytes: unknown
  ): { ok: true; buffer: Buffer } | { ok: false; error: string } {
    if (rawBytes === undefined || rawBytes === null) {
      return { ok: true, buffer: entry.pngBuffer }
    }
    if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength === 0) {
      return { ok: false, error: t('pinnedImage.error.invalidImage') }
    }
    if (rawBytes.byteLength > MAX_PINNED_PNG_BYTES) {
      return { ok: false, error: t('pinnedImage.error.imageTooLarge') }
    }
    if (!hasPngMagic(rawBytes)) {
      return { ok: false, error: t('pinnedImage.error.invalidImage') }
    }
    return { ok: true, buffer: Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength) }
  }

  #handleCopy(entry: PinnedWindowEntry, overridePngBytes?: unknown): PinnedImageInvokeReply {
    const resolved = this.#resolveEffectivePngBuffer(entry, overridePngBytes)
    if (!resolved.ok) {
      return { ok: false, error: resolved.error }
    }
    try {
      const decodeImage = this.dependencies.createNativeImage ?? (buf => nativeImage.createFromBuffer(buf))
      const img = decodeImage(resolved.buffer)
      if (!img || img.isEmpty()) {
        return { ok: false, error: t('pinnedImage.error.copyFailed') }
      }
      const writeImage =
        this.dependencies.writeClipboardImage ??
        (image => electronClipboard.writeImage(image as Electron.NativeImage))
      writeImage(img)
      this.dependencies.onHud?.(t('pinnedImage.hud.copied'))
      return { ok: true }
    } catch (err) {
      console.warn('[PinnedImageWindow] 复制贴图到剪贴板失败:', err)
      return { ok: false, error: t('pinnedImage.error.copyFailed') }
    }
  }

  async #handleSaveAs(entry: PinnedWindowEntry, overridePngBytes?: unknown): Promise<PinnedImageInvokeReply> {
    const resolved = this.#resolveEffectivePngBuffer(entry, overridePngBytes)
    if (!resolved.ok) {
      return { ok: false, error: resolved.error }
    }
    try {
      const saveOptions: Electron.SaveDialogOptions = {
        title: t('pinnedImage.dialog.saveAsTitle'),
        defaultPath: `ZTools_Pin_${formatFileTimestamp()}.png`,
        filters: [{ name: 'PNG', extensions: ['png'] }]
      }
      const showDialog =
        this.dependencies.showSaveDialog ??
        ((win, opts) =>
          win instanceof BrowserWindow && !win.isDestroyed()
            ? dialog.showSaveDialog(win, opts)
            : dialog.showSaveDialog(opts))
      const result = await showDialog(entry.win, saveOptions)
      if (result.canceled || !result.filePath) {
        return { ok: true, canceled: true }
      }
      const writeFile = this.dependencies.writeFile ?? ((filePath, data) => fsWriteFile(filePath, data))
      await writeFile(result.filePath, resolved.buffer)
      this.dependencies.onHud?.(t('pinnedImage.hud.saved'))
      return { ok: true, savedAsPath: result.filePath }
    } catch (err) {
      console.warn('[PinnedImageWindow] 另存贴图失败:', err)
      return { ok: false, error: t('pinnedImage.error.saveFailed') }
    }
  }

  async #handleOcr(entry: PinnedWindowEntry, overridePngBytes?: unknown): Promise<PinnedImageInvokeReply> {
    if (!this.dependencies.recognizeImage) {
      return { ok: false, error: t('pinnedImage.error.ocrUnavailable') }
    }
    const resolved = this.#resolveEffectivePngBuffer(entry, overridePngBytes)
    if (!resolved.ok) {
      return { ok: false, error: resolved.error }
    }
    try {
      const result = await this.dependencies.recognizeImage(resolved.buffer)
      if (!result || typeof result !== 'object') {
        this.dependencies.onHud?.(t('pinnedImage.hud.ocrFailed'))
        return { ok: false, error: t('pinnedImage.error.ocrFailed') }
      }
      const text = typeof result.text === 'string' ? result.text.trim() : ''
      if (result.ok && text.length > 0) {
        const writeText = this.dependencies.writeClipboardText ?? (content => electronClipboard.writeText(content))
        writeText(text)
        this.dependencies.onHud?.(t('pinnedImage.hud.ocrCopied'))
        return { ok: true, text }
      }
      if (result.empty === true || (result.ok && text.length === 0)) {
        this.dependencies.onHud?.(t('pinnedImage.hud.ocrEmpty'))
        return { ok: true, text: '', empty: true }
      }
      this.dependencies.onHud?.(t('pinnedImage.hud.ocrFailed'))
      if (typeof result.error === 'string' && result.error.trim().length > 0) {
        return { ok: false, error: result.error }
      }
      return { ok: false, error: t('pinnedImage.error.ocrFailed') }
    } catch (err) {
      console.warn('[PinnedImageWindow] 贴图文字识别失败:', err)
      this.dependencies.onHud?.(t('pinnedImage.hud.ocrFailed'))
      return { ok: false, error: t('pinnedImage.error.ocrFailed') }
    }
  }

  #releaseEntry(entry: PinnedWindowEntry): void {
    this.#entriesById.delete(entry.pinId)
    this.#entriesByNonce.delete(entry.nonce)
    // 释放高分辨率位图引用，防止窗口关闭后内存滞留
    entry.pngBuffer = Buffer.alloc(0)
  }

  #destroyEntry(entry: PinnedWindowEntry): void {
    this.#releaseEntry(entry)
    if (!entry.win.isDestroyed()) {
      try {
        entry.win.destroy()
      } catch (err) {
        console.warn('[PinnedImageWindow] 销毁贴图窗口失败:', err)
      }
    }
  }
}
