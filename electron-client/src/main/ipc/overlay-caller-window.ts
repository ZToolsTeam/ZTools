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
}

/**
 * 在全屏遮罩能力（取色、区域框选、截屏 OCR）启动前隐藏调用方窗口，并返回幂等恢复回调。
 * 悬浮条窗口必须经 LauncherController 隐窗与显窗，以保持 FrameSyncManager 状态机一致，
 * 同时确保截屏冻结前悬浮条先撤除、结束后按 restoreWindow 语义正确恢复显示。
 */
export function hideOverlayCallerWindowForCaller<TWebContents = unknown>(
  caller: CallerIdentity | undefined,
  deps: {
    getWebContents(webContentsId: number): TWebContents | undefined
    fromWebContents(contents: TWebContents): OverlayCallerWindowLike | null
    launcherWindow?: OverlayLauncherWindowAdapter
  }
): (() => void) | undefined {
  if (!caller) return undefined
  if (deps.launcherWindow?.isLauncherWebContents(caller.webContentsId)) {
    if (!deps.launcherWindow.isVisible()) return undefined
    deps.launcherWindow.hide()
    let restored = false
    return () => {
      if (restored) return
      restored = true
      deps.launcherWindow?.show()
    }
  }
  const contents = deps.getWebContents(caller.webContentsId)
  const win = contents ? deps.fromWebContents(contents) : null
  if (!win || win.isDestroyed() || !win.isVisible()) return undefined
  win.hide()
  let restored = false
  return () => {
    if (restored || win.isDestroyed()) return
    restored = true
    win.show()
    win.focus()
  }
}
