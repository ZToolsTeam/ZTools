import type { CallerIdentity } from '../../contracts/capabilities.js'

export interface OverlayLauncherWindowAdapter {
  isLauncherWebContents(webContentsId: number): boolean
  isVisible(): boolean
  hide(): void
  show(): void
}

export interface OverlayCallerWindowLike {
  isDestroyed(): boolean
  isVisible(): boolean
  hide(): void
  show(): void
  focus(): void
  on?(event: 'show', listener: () => void): unknown
  removeListener?(event: 'show', listener: () => void): unknown
}

export interface HideOverlayCallerWindowOptions {
  /**
   * 为 true 时监听常规窗口的 show 事件：若隐窗期间用户已手动唤起窗口，
   * 后续恢复回调不再强行 show() + focus() 抢占焦点。默认 false 保持原截图语义。
   */
  readonly respectManualShow?: boolean
}

/** 判断调用方是否来自悬浮条（Launcher）窗口 */
export function isLauncherCaller(
  caller: CallerIdentity | undefined,
  launcherWindow?: Pick<OverlayLauncherWindowAdapter, 'isLauncherWebContents'>
): boolean {
  if (!caller || !launcherWindow) return false
  return launcherWindow.isLauncherWebContents(caller.webContentsId)
}

/**
 * 在全屏遮罩能力（取色、区域框选、截屏 OCR、交互式录屏）启动前隐藏调用方窗口，并返回幂等恢复回调。
 * 悬浮条窗口必须经 LauncherController 隐窗与显窗，以保持 FrameSyncManager 状态机一致，
 * 同时确保遮罩展示前悬浮条先撤除、结束后按 restoreWindow 语义正确恢复显示。
 */
export function hideOverlayCallerWindowForCaller<TWebContents = unknown>(
  caller: CallerIdentity | undefined,
  deps: {
    getWebContents(webContentsId: number): TWebContents | undefined
    fromWebContents(contents: TWebContents): OverlayCallerWindowLike | null
    launcherWindow?: OverlayLauncherWindowAdapter
  },
  options?: HideOverlayCallerWindowOptions
): (() => void) | undefined {
  if (!caller) return undefined
  const respectManualShow = options?.respectManualShow === true
  if (deps.launcherWindow?.isLauncherWebContents(caller.webContentsId)) {
    if (!deps.launcherWindow.isVisible()) return undefined
    deps.launcherWindow.hide()
    let restored = false
    return () => {
      if (restored) return
      restored = true
      if (respectManualShow && deps.launcherWindow?.isVisible()) return
      deps.launcherWindow?.show()
    }
  }
  const contents = deps.getWebContents(caller.webContentsId)
  const win = contents ? deps.fromWebContents(contents) : null
  if (!win || win.isDestroyed() || !win.isVisible()) return undefined
  win.hide()

  let userIntervened = false
  const onManualShow = (): void => {
    userIntervened = true
  }
  if (respectManualShow) {
    win.on?.('show', onManualShow)
  }

  let restored = false
  return () => {
    if (restored) return
    restored = true
    if (respectManualShow && !win.isDestroyed()) {
      win.removeListener?.('show', onManualShow)
    }
    if (win.isDestroyed() || userIntervened) return
    win.show()
    win.focus()
  }
}
