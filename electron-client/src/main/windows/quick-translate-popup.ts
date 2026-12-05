import { BrowserWindow, clipboard, ipcMain, screen } from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { getResolvedLocale } from '../i18n/index.js'

export const TRANSLATE_POPUP_URL = 'ztools://web/platform/translate-popup.html'
export const TRANSLATE_POPUP_UPDATE_CHANNEL = 'ztools:translate-popup-update'
export const TRANSLATE_POPUP_ACTION_CHANNEL = 'ztools:translate-popup-action'

export interface TranslatePopupState {
  status: 'loading' | 'success' | 'error'
  originalText?: string
  translatedText?: string
  sourceLanguage?: string
  targetLanguage?: string
  engine?: string
  error?: string
}

export interface QuickTranslatePopupCallbacks {
  onOpenFull?: (text: string) => void
  onCopied?: (text: string) => void
}

/**
 * 划词翻译轻量光标浮窗：
 * 无边框置顶紧凑卡片，在光标附近避让屏幕边缘弹出，失焦或按 Esc 自动收起。
 */
export class QuickTranslatePopupController {
  #window: BrowserWindow | null = null
  #nonce = randomUUID()
  #pendingPayload: TranslatePopupState | null = null
  #ready = false
  #listenerAttached = false
  #ipcListener: ((event: Electron.IpcMainEvent, value: unknown) => void) | null = null

  constructor(
    private readonly preload: string,
    private readonly callbacks: QuickTranslatePopupCallbacks = {}
  ) {
    if (!path.isAbsolute(preload)) {
      throw new Error('Invalid preload path for QuickTranslatePopupController')
    }
  }

  async show(state: TranslatePopupState, anchorPoint?: { x: number; y: number }): Promise<void> {
    this.#pendingPayload = state
    const win = await this.#ensureWindow()
    if (!win || win.isDestroyed()) return

    if (anchorPoint || !win.isVisible()) {
      const point = anchorPoint ?? screen.getCursorScreenPoint()
      const display = screen.getDisplayNearestPoint(point)
      const work = display.workArea
      const width = 420
      const height = 248
      let x = Math.round(point.x + 14)
      let y = Math.round(point.y + 18)
      if (x + width > work.x + work.width - 8) x = Math.round(point.x - width - 14)
      if (y + height > work.y + work.height - 8) y = Math.round(point.y - height - 18)
      x = Math.max(work.x + 8, Math.min(x, work.x + work.width - width - 8))
      y = Math.max(work.y + 8, Math.min(y, work.y + work.height - height - 8))
      win.setBounds({ x, y, width, height }, false)
    }

    if (this.#ready) {
      this.#flushState()
    }
    if (!win.isVisible()) {
      win.show()
    }
    win.focus()
  }

  hide(): void {
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.hide()
    }
  }

  stop(): void {
    if (this.#ipcListener && this.#listenerAttached) {
      ipcMain.removeListener(TRANSLATE_POPUP_ACTION_CHANNEL, this.#ipcListener)
      this.#listenerAttached = false
      this.#ipcListener = null
    }
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.destroy()
    }
    this.#window = null
    this.#ready = false
    this.#pendingPayload = null
  }

  #flushState(): void {
    if (!this.#window || this.#window.isDestroyed() || !this.#pendingPayload) return
    this.#window.webContents.send(TRANSLATE_POPUP_UPDATE_CHANNEL, {
      nonce: this.#nonce,
      ...this.#pendingPayload
    })
  }

  async #ensureWindow(): Promise<BrowserWindow | null> {
    if (this.#window && !this.#window.isDestroyed()) {
      return this.#window
    }

    this.#nonce = randomUUID()
    this.#ready = false

    if (!this.#listenerAttached) {
      this.#ipcListener = (event, value) => {
        if (!this.#window || this.#window.isDestroyed()) return
        if (event.sender !== this.#window.webContents) return
        if (!value || typeof value !== 'object') return
        const input = value as Record<string, unknown>
        if (input.nonce !== this.#nonce) return

        if (input.action === 'ready') {
          this.#ready = true
          this.#flushState()
        } else if (input.action === 'copy' && typeof input.text === 'string' && input.text.trim()) {
          clipboard.writeText(input.text)
          this.callbacks.onCopied?.(input.text)
          this.hide()
        } else if (input.action === 'open-full') {
          const text = typeof input.text === 'string' ? input.text : (this.#pendingPayload?.originalText ?? '')
          this.hide()
          this.callbacks.onOpenFull?.(text)
        } else if (input.action === 'close') {
          this.hide()
        }
      }
      ipcMain.on(TRANSLATE_POPUP_ACTION_CHANNEL, this.#ipcListener)
      this.#listenerAttached = true
    }

    const win = new BrowserWindow({
      width: 420,
      height: 248,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      fullscreenable: false,
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: {
        preload: this.preload,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        additionalArguments: [
          `--ztools-translate-popup=${this.#nonce}`,
          `--ztools-locale=${getResolvedLocale()}`
        ]
      }
    })
    win.setMenu(null)
    win.setAlwaysOnTop(true, 'floating')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, url) => {
      if (url !== TRANSLATE_POPUP_URL) event.preventDefault()
    })
    win.on('blur', () => {
      if (!win.isDestroyed()) win.hide()
    })
    win.once('closed', () => {
      this.#window = null
      this.#ready = false
    })

    this.#window = win
    await win.loadURL(TRANSLATE_POPUP_URL).catch(() => {
      if (!win.isDestroyed()) win.destroy()
      this.#window = null
    })
    return this.#window
  }
}
