import { BrowserWindow, screen } from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { getResolvedLocale } from '../i18n/index.js'

export const HUD_OVERLAY_URL = 'ztools://web/platform/hud-overlay.html'
export const HUD_OVERLAY_MESSAGE_CHANNEL = 'ztools:hud-overlay-message'

/**
 * 系统级独立 HUD 浮窗控制器（无焦点、置顶、点击穿透），
 * 让 no-view 全局热键（全局取色、粘贴栈出栈、划词复制等）在主窗口隐藏时仍能即时展示清晰反馈。
 */
export class HudOverlayController {
  #window: BrowserWindow | null = null
  #nonce = randomUUID()
  #hideTimer: NodeJS.Timeout | null = null
  #readyPromise: Promise<void> | null = null

  constructor(private readonly preload: string) {
    if (!path.isAbsolute(preload)) {
      throw new Error('Invalid preload path for HudOverlayController')
    }
  }

  async show(message: string, durationMs = 1600): Promise<void> {
    const text = String(message || '').trim()
    if (!text) return

    if (this.#hideTimer) {
      clearTimeout(this.#hideTimer)
      this.#hideTimer = null
    }

    const win = await this.#ensureWindow()
    if (!win || win.isDestroyed()) return

    // 跟随当前鼠标所在显示器底部居中展示
    const cursor = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(cursor)
    const width = Math.min(560, Math.max(220, text.length * 14 + 56))
    const height = 52
    const x = Math.round(display.workArea.x + (display.workArea.width - width) / 2)
    const y = Math.round(display.workArea.y + display.workArea.height - height - 56)

    win.setBounds({ x, y, width, height }, false)
    win.webContents.send(HUD_OVERLAY_MESSAGE_CHANNEL, {
      nonce: this.#nonce,
      message: text
    })
    win.showInactive()

    const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? Math.min(durationMs, 180_000) : 1600
    this.#hideTimer = setTimeout(() => {
      this.hide()
    }, safeDuration)
  }

  hide(): void {
    if (this.#hideTimer) {
      clearTimeout(this.#hideTimer)
      this.#hideTimer = null
    }
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.hide()
    }
  }

  stop(): void {
    this.hide()
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.destroy()
    }
    this.#window = null
    this.#readyPromise = null
  }

  async #ensureWindow(): Promise<BrowserWindow | null> {
    if (this.#window && !this.#window.isDestroyed()) {
      if (this.#readyPromise) await this.#readyPromise
      return this.#window
    }

    this.#nonce = randomUUID()
    const win = new BrowserWindow({
      width: 280,
      height: 52,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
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
          `--ztools-hud-overlay=${this.#nonce}`,
          `--ztools-locale=${getResolvedLocale()}`
        ]
      }
    })
    win.setMenu(null)
    win.setIgnoreMouseEvents(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, url) => {
      if (url !== HUD_OVERLAY_URL) event.preventDefault()
    })
    win.once('closed', () => {
      this.#window = null
      this.#readyPromise = null
    })

    this.#window = win
    this.#readyPromise = win.loadURL(HUD_OVERLAY_URL).catch(() => {
      if (!win.isDestroyed()) win.destroy()
      this.#window = null
    })
    await this.#readyPromise
    return this.#window
  }
}
