/**
 * 交互式屏幕录制遮罩与独立录制控制浮窗的共享契约类型。
 * 由 platform/screen-record-overlay 实现，并经 router.ts 注入给 tool-runtime/domains/media。
 */

export interface RecordPixelRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface RecordDisplayRegion {
  readonly displayId: string
  readonly scaleFactor: number
  /** 相对目标显示器左上角 (0, 0) 的逻辑像素，已 clamp 至目标显示器范围 */
  readonly localRect: RecordPixelRect
  /** 全局虚拟桌面逻辑坐标（仅用于调试或定位辅助） */
  readonly globalRect: RecordPixelRect
}

export type RecordOverlayPhase =
  | 'selecting'
  | 'armed'
  | 'countdown'
  | 'recording'
  | 'paused'
  | 'finalizing'

export interface RecordOverlayOpenOptions {
  readonly mode: 'fullscreen' | 'window' | 'region'
  /** 全屏/窗口模式下可选的目标显示器 ID；省略时默认取光标所在屏或主屏 */
  readonly targetDisplayId?: string
  /** 窗口模式下预解析的目标窗口所在显示器与逻辑坐标，用于绘制纯穿透状态边框并定位悬浮控制条 */
  readonly initialRegion?: RecordDisplayRegion
  /** 初始系统声音开关 */
  readonly includeSystemAudio: boolean
  /** 初始麦克风开关 */
  readonly includeMicrophone: boolean
  /** 界面语言（'zh-CN' | 'en-US'） */
  readonly locale?: string
  /** 为 true 时在待命阶段尽量不抢占调用方焦点（例如未隐藏 Launcher 悬浮条场景） */
  readonly avoidStealingFocus?: boolean
}

export interface RecordOverlayHandlers {
  onArm(region: RecordDisplayRegion): void
  onRegion(region: RecordDisplayRegion): void
  onAudio(audio: { readonly systemAudio: boolean; readonly microphone: boolean }): void
  onStart(): void
  onPauseToggle(): void
  onFinish(): void
  onCancel(): void
  /** 目标录制屏被移除或分辨率/缩放改变时回调，录制中用于触发优雅保存收尾 */
  onDisplayInvalidated(reason: string): void
}

export interface RecordOverlayStateUpdate {
  readonly state: RecordOverlayPhase
  readonly durationSec?: number
  readonly countdown?: number
  readonly message?: string
  readonly includeSystemAudio?: boolean
  readonly includeMicrophone?: boolean
}

export interface RecordOverlaySession {
  /** 更新遮罩与控制浮窗状态（进入 countdown/recording/paused/finalizing 时自动切纯穿透边框窗 + 独立不可聚焦小浮窗） */
  setState(update: RecordOverlayStateUpdate): void
  /** 动态更新边框选区（如窗口录制在待命/开录前窗口被移动或缩放时同步刷新边框位置与所在显示器） */
  updateRegion?(region: RecordDisplayRegion): void
  /** 关闭全部录制遮罩与独立控制浮窗（幂等） */
  close(): Promise<void>
}
