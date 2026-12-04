import { ToastOptions, ToastStyle } from "../constants/toast.js";
import type { SecureStorageApi } from "./secure-storage.js";
import type { HostTransport, TerminateProcessOptions, TerminateProcessResult } from "./process.js";

/** 跨平台全屏放大镜取色结果 */
export interface PickScreenColorResult {
  hex: string;
  rgb?: { r: number; g: number; b: number };
  hsl?: { h: number; s: number; l: number };
  x?: number;
  y?: number;
  displayId?: number;
  canceled?: boolean;
}

/** 跨平台交互式屏幕区域框选结果 */
export interface SelectScreenRegionResult {
  rect: { x: number; y: number; width: number; height: number };
  displayId?: number;
  scaleFactor: number;
  canceled?: boolean;
}

/** 交互式区域截图工具栏支持的标准标注工具枚举 */
export type AnnotationToolId =
  | "rect"
  | "ellipse"
  | "arrow"
  | "line"
  | "brush"
  | "highlighter"
  | "mosaic"
  | "text"
  | "step"
  | "eraser";

/** 跨平台交互式区域截图参数 */
export interface CaptureRegionOptions {
  /** 截图结束后是否恢复发起调用的 ZTools 窗口（默认 true；no-view 全局热键模式可传 false） */
  restoreWindow?: boolean;
  /** 是否显示框选后的悬浮标注与动作工具栏 */
  showToolbar?: boolean;
  /** 框选释放鼠标后是否直接完成截图（不进入工具栏二次调整） */
  autoFinishOnSelect?: boolean;
  /** 是否允许拖拽锚点二次调整选区边界 */
  allowResize?: boolean;
  /** 是否允许使用标注工具 */
  allowAnnotate?: boolean;
  /** 是否允许工具栏“贴图到屏幕”动作 */
  allowPin?: boolean;
  /** 是否允许工具栏“识别文字（OCR）”动作 */
  allowOcr?: boolean;
  /** 限定工具栏开放的标注工具子集 */
  tools?: AnnotationToolId[];
  /** 截图完成后是否由宿主直接写入系统剪贴板 */
  copyToClipboard?: boolean;
  /** 截图完成后是否落盘为本地图片文件 */
  saveToFile?: boolean;
  /** 截图完成后是否额外返回图片 Data URL */
  returnDataUrl?: boolean;
}

/** 交互式区域截图结束动作类型 */
export type CaptureRegionAction = "confirm" | "copy" | "save-as" | "pin" | "ocr";

/** 跨平台交互式区域截图结果 */
export interface CaptureRegionResult {
  path?: string;
  savedAsPath?: string;
  fileSize?: number;
  rect: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
  displayId?: number;
  scaleFactor?: number;
  copied?: boolean;
  clipboardError?: string;
  annotated?: boolean;
  dataUrl?: string;
  action?: CaptureRegionAction;
  pinned?: boolean;
  pinId?: string;
  ocrText?: string;
  ocrEmpty?: boolean;
  ocrError?: string;
  canceled?: boolean;
}

/** 将图片贴图（置顶悬浮窗）到屏幕的入参（path 与 dataUrl 二选一必填） */
export interface PinImageOptions {
  /** 本地图片文件路径（需具备读取授权） */
  path?: string;
  /** 图片 Data URL */
  dataUrl?: string;
  /** 初始贴图窗口位置与尺寸（DIP 坐标） */
  rect?: { x: number; y: number; width: number; height: number };
  /** 初始不透明度（0 < opacity <= 1） */
  opacity?: number;
}

/** 屏幕贴图结果 */
export interface PinImageResult {
  pinId: string;
  width: number;
  height: number;
}

/**
 * 宿主与兼容运行时的统一通信桥接接口
 */
export interface ZToolsDeclarativeBridge {
  showToast?: (options: ToastOptions) => {
    id: string;
    update: (options: Partial<ToastOptions>) => void;
    hide: () => void;
  };
  /** 宿主跨平台全屏放大镜吸管取色（取消时返回 null 或 { canceled: true }） */
  pickScreenColor?: (options?: { restoreWindow?: boolean }) => Promise<PickScreenColorResult | null>;
  /** 宿主跨平台交互式屏幕区域框选（取消时返回 null） */
  selectScreenRegion?: (options?: { restoreWindow?: boolean; autoFinishOnSelect?: boolean }) => Promise<SelectScreenRegionResult | null>;
  /** 宿主跨平台交互式区域截图与标注（取消时返回 null） */
  captureScreenRegion?: (options?: CaptureRegionOptions) => Promise<CaptureRegionResult | null>;
  /** 宿主跨平台贴图到屏幕置顶悬浮窗 */
  pinScreenImage?: (options: PinImageOptions) => Promise<PinImageResult>;
  /** 宿主关闭指定或全部贴图悬浮窗，返回关闭数量 */
  closePinnedImages?: (pinId?: string) => Promise<number>;
  copyToClipboard?: (text: string | number) => Promise<void>;
  /** 清空系统剪贴板 */
  clearClipboard?: () => Promise<void>;
  readClipboardText?: () => Promise<string>;
  /** 读取剪贴板中的文件路径列表（经宿主安全授权后返回绝对路径数组） */
  readClipboardFiles?: () => Promise<string[]>;
  /** 读取剪贴板中的图片（小图返回 dataUrl，大图写入临时缓存文件返回 tempFile） */
  readClipboardImage?: () => Promise<{
    image?: string;
    useTempFile?: boolean;
    tempFile?: string;
    size?: number;
    width?: number;
    height?: number;
  } | null>;
  /** 宿主负责复制并粘贴；无法发送粘贴时必须拒绝，不能仅复制后返回成功。 */
  pasteToActive?: (text: string | number) => Promise<void>;
  manageWindow?: (action: string) => Promise<boolean>;
  storageGetItem?: (key: string) => Promise<unknown>;
  storageCompareAndSet?: (key: string, expected: unknown, value: unknown) => Promise<boolean>;
  storageSetItem?: (key: string, value: unknown) => Promise<void>;
  storageRemoveItem?: (key: string) => Promise<void>;
  storageClear?: () => Promise<void>;
  storageAll?: () => Promise<Record<string, unknown>>;
  openExternal?: (url: string) => Promise<void>;
  showHUD?: (title: string, icon?: string) => Promise<void>;
  confirmAlert?: (options: {
    title: string;
    message?: string;
    primaryAction?: { title: string; style?: "default" | "destructive"; onAction?: () => void };
    dismissAction?: { title?: string; onAction?: () => void };
  }) => Promise<boolean>;
  navigation?: {
    push: (target: unknown) => void;
    pop: () => void;
  };
  clipboardHistory?: {
    query?: (options?: Record<string, unknown>) => Promise<unknown[]>;
    togglePin?: (id: string) => Promise<boolean>;
    delete?: (id: string) => Promise<boolean>;
    clearUnpinned?: () => Promise<number>;
    pasteSequential?: () => Promise<{ success: boolean; item?: unknown; sequenceIndex?: number; total?: number; message?: string }>;
    resetSequence?: () => Promise<{ success: boolean }>;
  };
  snippets?: {
    list?: (query?: string) => Promise<unknown[]>;
    create?: (snippet: Record<string, unknown>) => Promise<unknown>;
    update?: (id: string, snippet: Record<string, unknown>) => Promise<unknown>;
    delete?: (id: string) => Promise<boolean>;
    toggle?: (id: string) => Promise<boolean>;
    matchAndExpand?: (typedText: string, clipboardContent?: string) => Promise<unknown>;
    import?: (data: unknown[]) => Promise<{ total: number; imported: number; updated: number; failed: number }>;
    export?: () => Promise<unknown[]>;
  };
  /** 加密存储实现（宿主按插件注入；测试可注入替身）。缺省时 SecureStorage 报 host-unsupported，绝不回落明文 */
  secureStorage?: Partial<SecureStorageApi>;
  /** 结束本机任意进程（宿主按插件注入） */
  terminateProcess?: (pid: number, options: TerminateProcessOptions) => Promise<TerminateProcessResult>;
  /** 插件专属宿主调用通道 */
  hostTransport?: HostTransport;
}

let customBridge: ZToolsDeclarativeBridge | null = null;

/**
 * 允许宿主或测试环境设置自定义 Bridge
 */
export function setDeclarativeBridge(bridge: ZToolsDeclarativeBridge | null): void {
  customBridge = bridge;
}

/**
 * 获取当前有效的 Bridge
 */
export function getDeclarativeBridge(): ZToolsDeclarativeBridge | null {
  if (customBridge) {
    return customBridge;
  }
  const globalScope = typeof globalThis !== "undefined"
    ? (globalThis as { __ZTOOLS_RAYCAST_BRIDGE__?: ZToolsDeclarativeBridge })
    : undefined;
  if (globalScope?.__ZTOOLS_RAYCAST_BRIDGE__) {
    return globalScope.__ZTOOLS_RAYCAST_BRIDGE__;
  }
  return null;
}
