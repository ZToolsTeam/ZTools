export type WindowSurface = 'dashboard' | 'launcher'

export interface TrayWindowRestoreTargets {
  isMainWindowFocused(): boolean
  showMainWindow(): void
  hideMainWindow(): void
  isLauncherFocused(): boolean
  showLauncher(): void
  hideLauncher(): void
}

export interface TrayWindowRestoreOptions {
  /** 初始默认窗口形态（应用冷启动默认为工作台） */
  initialSurface?: WindowSurface
  /** 悬浮条因点击托盘瞬间失焦自动隐藏后的防回弹时间窗（毫秒） */
  launcherBlurSuppressMs?: number
  /** 时钟源（便于测试确定性推进时间） */
  now?: () => number
}

const DEFAULT_LAUNCHER_BLUR_SUPPRESS_MS = 250

/**
 * 托盘窗口形态记忆与恢复协调器：
 * 记录用户最近展示/关闭的窗口形态（工作台或悬浮条），
 * 确保点击系统托盘图标时按关闭前的形态拉起，不与全局热键的默认呼出偏好耦合。
 */
export class TrayWindowRestoreCoordinator {
  #lastSurface: WindowSurface
  #lastLauncherBlurHideAt = Number.NEGATIVE_INFINITY
  readonly #launcherBlurSuppressMs: number
  readonly #now: () => number

  constructor(options: TrayWindowRestoreOptions = {}) {
    this.#lastSurface = options.initialSurface ?? 'dashboard'
    const suppressMs = options.launcherBlurSuppressMs ?? DEFAULT_LAUNCHER_BLUR_SUPPRESS_MS
    this.#launcherBlurSuppressMs = Number.isFinite(suppressMs) && suppressMs >= 0
      ? suppressMs
      : DEFAULT_LAUNCHER_BLUR_SUPPRESS_MS
    this.#now = options.now ?? (() => Date.now())
  }

  get lastSurface(): WindowSurface {
    return this.#lastSurface
  }

  /**
   * 记录当前主动或被动展示的窗口形态。
   */
  recordSurfaceShown(surface: WindowSurface): void {
    this.#lastSurface = surface
    if (surface === 'launcher') {
      this.#lastLauncherBlurHideAt = Number.NEGATIVE_INFINITY
    }
  }

  /**
   * 记录悬浮条因失焦自动隐藏的时刻，用于识别 Windows 上
   * 「悬浮条显示时直接单击托盘图标 -> 先 blur 隐藏、几十毫秒后触发 tray click」的瞬时竞态。
   */
  recordLauncherBlurHide(): void {
    this.#lastSurface = 'launcher'
    this.#lastLauncherBlurHideAt = this.#now()
  }

  /**
   * 处理托盘左键单击：若当前窗口正聚焦则收起，否则按上次关闭时的形态拉起。
   */
  toggleFromTray(targets: TrayWindowRestoreTargets): WindowSurface | 'hidden' {
    if (targets.isLauncherFocused()) {
      this.#lastSurface = 'launcher'
      this.#lastLauncherBlurHideAt = Number.NEGATIVE_INFINITY
      targets.hideLauncher()
      return 'hidden'
    }

    if (targets.isMainWindowFocused()) {
      this.#lastSurface = 'dashboard'
      this.#lastLauncherBlurHideAt = Number.NEGATIVE_INFINITY
      targets.hideMainWindow()
      return 'hidden'
    }

    const elapsedSinceBlurHide = this.#now() - this.#lastLauncherBlurHideAt
    if (
      this.#lastSurface === 'launcher' &&
      elapsedSinceBlurHide >= 0 &&
      elapsedSinceBlurHide <= this.#launcherBlurSuppressMs
    ) {
      this.#lastLauncherBlurHideAt = Number.NEGATIVE_INFINITY
      return 'hidden'
    }

    return this.restoreFromTray(targets)
  }

  /**
   * 处理托盘左键双击或显式恢复：强制拉起上次关闭时的形态，不做收起切换。
   */
  restoreFromTray(targets: TrayWindowRestoreTargets): WindowSurface {
    this.#lastLauncherBlurHideAt = Number.NEGATIVE_INFINITY
    if (this.#lastSurface === 'launcher') {
      targets.showLauncher()
      return 'launcher'
    }
    targets.showMainWindow()
    return 'dashboard'
  }
}
