import {
  getDeclarativeBridge,
  type AnnotationToolId,
  type CaptureRegionAction,
  type CaptureRegionOptions,
  type CaptureRegionResult,
  type PickScreenColorResult,
  type PinImageOptions,
  type PinImageResult,
  type SelectScreenRegionResult
} from "./bridge.js";
import { getHostTransport } from "./process.js";

export type {
  AnnotationToolId,
  CaptureRegionAction,
  CaptureRegionOptions,
  CaptureRegionResult,
  PickScreenColorResult,
  PinImageOptions,
  PinImageResult,
  SelectScreenRegionResult
};

export interface PickColorOptions {
  /** 取色结束后是否恢复发起调用的 ZTools 窗口（默认 true；no-view 全局热键模式可传 false） */
  restoreWindow?: boolean;
}

export interface SelectRegionOptions {
  /** 框选结束后是否恢复发起调用的 ZTools 窗口（默认 true） */
  restoreWindow?: boolean;
  /** 框选释放鼠标后是否直接确认返回 */
  autoFinishOnSelect?: boolean;
}

const VALID_CAPTURE_ACTIONS = new Set<CaptureRegionAction>([
  "confirm",
  "copy",
  "save-as",
  "pin",
  "ocr"
]);

function isCaptureRegionAction(value: unknown): value is CaptureRegionAction {
  return typeof value === "string" && VALID_CAPTURE_ACTIONS.has(value as CaptureRegionAction);
}

function buildCaptureRegionPayload(options: CaptureRegionOptions = {}): CaptureRegionOptions {
  const payload: CaptureRegionOptions = {};
  if (options.restoreWindow !== undefined) payload.restoreWindow = options.restoreWindow;
  if (options.showToolbar !== undefined) payload.showToolbar = options.showToolbar;
  if (options.autoFinishOnSelect !== undefined) payload.autoFinishOnSelect = options.autoFinishOnSelect;
  if (options.allowResize !== undefined) payload.allowResize = options.allowResize;
  if (options.allowAnnotate !== undefined) payload.allowAnnotate = options.allowAnnotate;
  if (options.allowPin !== undefined) payload.allowPin = options.allowPin;
  if (options.allowOcr !== undefined) payload.allowOcr = options.allowOcr;
  if (options.tools !== undefined) payload.tools = options.tools;
  if (options.copyToClipboard !== undefined) payload.copyToClipboard = options.copyToClipboard;
  if (options.saveToFile !== undefined) payload.saveToFile = options.saveToFile;
  if (options.returnDataUrl !== undefined) payload.returnDataUrl = options.returnDataUrl;
  return payload;
}

function buildPinImagePayload(options: PinImageOptions): PinImageOptions {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("Screen.pinImage requires an options object with path or dataUrl");
  }
  const hasPath = typeof options.path === "string" && options.path.trim().length > 0;
  const hasDataUrl = typeof options.dataUrl === "string" && options.dataUrl.trim().length > 0;
  if (!hasPath && !hasDataUrl) {
    throw new Error("Screen.pinImage requires either path or dataUrl");
  }
  if (hasPath && hasDataUrl) {
    throw new Error("Screen.pinImage accepts either path or dataUrl, not both");
  }

  const payload: PinImageOptions = {};
  if (hasPath) {
    payload.path = options.path!.trim();
  } else {
    const dataUrl = options.dataUrl!.trim();
    if (!/^data:image\//i.test(dataUrl)) {
      throw new Error("Screen.pinImage dataUrl must start with data:image/");
    }
    payload.dataUrl = dataUrl;
  }

  if (options.rect !== undefined) {
    const r = options.rect;
    if (
      !r ||
      typeof r !== "object" ||
      typeof r.x !== "number" ||
      !Number.isFinite(r.x) ||
      typeof r.y !== "number" ||
      !Number.isFinite(r.y) ||
      typeof r.width !== "number" ||
      !Number.isFinite(r.width) ||
      r.width <= 0 ||
      typeof r.height !== "number" ||
      !Number.isFinite(r.height) ||
      r.height <= 0
    ) {
      throw new Error("Screen.pinImage rect must contain finite x, y and positive width, height");
    }
    payload.rect = { x: r.x, y: r.y, width: r.width, height: r.height };
  }

  if (options.opacity !== undefined) {
    if (
      typeof options.opacity !== "number" ||
      !Number.isFinite(options.opacity) ||
      options.opacity <= 0 ||
      options.opacity > 1
    ) {
      throw new Error("Screen.pinImage opacity must be a finite number in (0, 1]");
    }
    payload.opacity = options.opacity;
  }

  return payload;
}

function resolveTransportErrorMessage(raw: unknown, fallback: string): string {
  if (typeof raw === "string" && raw.trim()) return raw;
  if (raw && typeof raw === "object") {
    const rec = raw as { message?: unknown; code?: unknown };
    if (typeof rec.message === "string" && rec.message.trim()) return rec.message;
    if (typeof rec.code === "string" && rec.code.trim()) return rec.code;
  }
  return fallback;
}

/**
 * 声明式插件标准跨平台屏幕交互能力
 */
export const Screen = {
  /**
   * 唤起宿主跨平台全屏像素放大镜吸管取色。
   * 用户按 Esc 或右键取消时返回 null；真实宿主失败时原样抛出错误（不伪造颜色）。
   */
  async pickColor(options: PickColorOptions = {}): Promise<PickScreenColorResult | null> {
    const bridge = getDeclarativeBridge();
    if (typeof bridge?.pickScreenColor === "function") {
      const picked = await bridge.pickScreenColor(options);
      if (!picked || picked.canceled) return null;
      return picked;
    }

    const transport = getHostTransport();
    if (!transport) {
      throw new Error("Screen.pickColor requires ZTools desktop host");
    }

    const res = await transport.call("screen_pick_color", {
      restoreWindow: options.restoreWindow !== false
    }) as {
      ok?: boolean;
      canceled?: boolean;
      hex?: string;
      rgb?: { r: number; g: number; b: number };
      hsl?: { h: number; s: number; l: number };
      x?: number;
      y?: number;
      displayId?: number;
      error?: string;
    };

    if (res?.canceled || res?.ok === false && res?.canceled) {
      return null;
    }
    if (!res || res.ok === false || typeof res.hex !== "string" || !/^#[0-9A-Fa-f]{6}$/.test(res.hex)) {
      throw new Error(res?.error || "Screen color picking failed");
    }
    return {
      hex: res.hex.toUpperCase(),
      ...(res.rgb ? { rgb: res.rgb } : {}),
      ...(res.hsl ? { hsl: res.hsl } : {}),
      ...(typeof res.x === "number" ? { x: res.x } : {}),
      ...(typeof res.y === "number" ? { y: res.y } : {}),
      ...(typeof res.displayId === "number" ? { displayId: res.displayId } : {})
    };
  },

  /**
   * 唤起宿主跨平台交互式屏幕区域框选。
   * 用户取消时返回 null。
   */
  async selectRegion(options: SelectRegionOptions = {}): Promise<SelectScreenRegionResult | null> {
    const payload: SelectRegionOptions = {
      restoreWindow: options.restoreWindow !== false,
      ...(options.autoFinishOnSelect !== undefined ? { autoFinishOnSelect: options.autoFinishOnSelect } : {})
    };

    const bridge = getDeclarativeBridge();
    if (typeof bridge?.selectScreenRegion === "function") {
      const selected = await bridge.selectScreenRegion(payload);
      if (!selected || selected.canceled) return null;
      return selected;
    }

    const transport = getHostTransport();
    if (!transport) {
      throw new Error("Screen.selectRegion requires ZTools desktop host");
    }

    const res = await transport.call("screen_select_region", payload as Record<string, unknown>) as {
      ok?: boolean;
      canceled?: boolean;
      rect?: { x: number; y: number; width: number; height: number };
      displayId?: number;
      scaleFactor?: number;
      error?: string;
    };

    if (res?.canceled) {
      return null;
    }
    if (!res || res.ok === false || !res.rect) {
      throw new Error(res?.error || "Screen region selection failed");
    }
    return {
      rect: res.rect,
      ...(typeof res.displayId === "number" ? { displayId: res.displayId } : {}),
      scaleFactor: typeof res.scaleFactor === "number" && res.scaleFactor > 0 ? res.scaleFactor : 1
    };
  },

  /**
   * 唤起宿主跨平台交互式屏幕区域截图（支持选区边界微调、内置标注工具栏、直接复制与落盘）。
   * 用户取消时统一返回 null；宿主失败时原样抛错（Fail-Fast）。
   */
  async captureRegion(options: CaptureRegionOptions = {}): Promise<CaptureRegionResult | null> {
    const payload = buildCaptureRegionPayload(options);

    const bridge = getDeclarativeBridge();
    if (typeof bridge?.captureScreenRegion === "function") {
      const captured = await bridge.captureScreenRegion(payload);
      if (!captured || captured.canceled) return null;
      return captured;
    }

    const transport = getHostTransport();
    if (!transport) {
      throw new Error("Screen.captureRegion requires ZTools desktop host");
    }

    const raw = await transport.call("screen_capture_region", payload as Record<string, unknown>) as {
      success?: boolean;
      data?: Record<string, unknown>;
      ok?: boolean;
      canceled?: boolean;
      path?: string;
      tempFile?: string;
      savedAsPath?: string;
      fileSize?: number;
      rect?: { x: number; y: number; width: number; height: number };
      width?: number;
      height?: number;
      displayId?: number;
      scaleFactor?: number;
      copied?: boolean;
      clipboardError?: string;
      annotated?: boolean;
      dataUrl?: string;
      action?: string;
      pinned?: boolean;
      pinId?: string;
      ocrText?: string;
      ocrEmpty?: boolean;
      ocrError?: string;
      error?: unknown;
    };

    if (raw?.success === false) {
      throw new Error(resolveTransportErrorMessage(raw.error, "Screen region capture failed"));
    }
    const res = raw && typeof raw === "object" && "data" in raw && raw.data && typeof raw.data === "object"
      ? (raw.data as typeof raw)
      : raw;

    if (res?.canceled) {
      return null;
    }
    if (!res || res.ok === false || !res.rect) {
      throw new Error(resolveTransportErrorMessage(res?.error, "Screen region capture failed"));
    }

    const filePath = typeof res.path === "string"
      ? res.path
      : typeof res.tempFile === "string"
        ? res.tempFile
        : undefined;
    const width = typeof res.width === "number" && Number.isFinite(res.width) ? res.width : res.rect.width;
    const height = typeof res.height === "number" && Number.isFinite(res.height) ? res.height : res.rect.height;

    return {
      ...(filePath !== undefined ? { path: filePath } : {}),
      ...(typeof res.savedAsPath === "string" ? { savedAsPath: res.savedAsPath } : {}),
      ...(typeof res.fileSize === "number" && Number.isFinite(res.fileSize) && res.fileSize >= 0 ? { fileSize: res.fileSize } : {}),
      rect: res.rect,
      width,
      height,
      ...(typeof res.displayId === "number" ? { displayId: res.displayId } : {}),
      ...(typeof res.scaleFactor === "number" && res.scaleFactor > 0 ? { scaleFactor: res.scaleFactor } : {}),
      ...(typeof res.copied === "boolean" ? { copied: res.copied } : {}),
      ...(typeof res.clipboardError === "string" ? { clipboardError: res.clipboardError } : {}),
      ...(typeof res.annotated === "boolean" ? { annotated: res.annotated } : {}),
      ...(typeof res.dataUrl === "string" ? { dataUrl: res.dataUrl } : {}),
      ...(isCaptureRegionAction(res.action) ? { action: res.action } : {}),
      ...(typeof res.pinned === "boolean" ? { pinned: res.pinned } : {}),
      ...(typeof res.pinId === "string" && res.pinId.length > 0 ? { pinId: res.pinId } : {}),
      ...(typeof res.ocrText === "string" ? { ocrText: res.ocrText } : {}),
      ...(typeof res.ocrEmpty === "boolean" ? { ocrEmpty: res.ocrEmpty } : {}),
      ...(typeof res.ocrError === "string" ? { ocrError: res.ocrError } : {})
    };
  },

  /**
   * 将本地图片或 Data URL 贴图（置顶悬浮窗）到屏幕。
   * path 与 dataUrl 二选一必填；宿主失败时原样抛错（Fail-Fast）。
   */
  async pinImage(options: PinImageOptions): Promise<PinImageResult> {
    const payload = buildPinImagePayload(options);

    const bridge = getDeclarativeBridge();
    if (typeof bridge?.pinScreenImage === "function") {
      const pinned = await bridge.pinScreenImage(payload);
      if (
        !pinned ||
        typeof pinned.pinId !== "string" ||
        !pinned.pinId ||
        typeof pinned.width !== "number" ||
        !Number.isFinite(pinned.width) ||
        typeof pinned.height !== "number" ||
        !Number.isFinite(pinned.height)
      ) {
        throw new Error("Screen pin image returned invalid result");
      }
      return {
        pinId: pinned.pinId,
        width: pinned.width,
        height: pinned.height
      };
    }

    const transport = getHostTransport();
    if (!transport) {
      throw new Error("Screen.pinImage requires ZTools desktop host");
    }

    const raw = await transport.call("screen_pin_image", payload as Record<string, unknown>) as {
      success?: boolean;
      data?: Record<string, unknown>;
      ok?: boolean;
      pinId?: string;
      width?: number;
      height?: number;
      error?: unknown;
    };

    if (raw?.success === false) {
      throw new Error(resolveTransportErrorMessage(raw.error, "Screen pin image failed"));
    }
    const res = raw && typeof raw === "object" && "data" in raw && raw.data && typeof raw.data === "object"
      ? (raw.data as typeof raw)
      : raw;

    if (
      !res ||
      res.ok === false ||
      typeof res.pinId !== "string" ||
      !res.pinId ||
      typeof res.width !== "number" ||
      !Number.isFinite(res.width) ||
      typeof res.height !== "number" ||
      !Number.isFinite(res.height)
    ) {
      throw new Error(resolveTransportErrorMessage(res?.error, "Screen pin image failed"));
    }

    return {
      pinId: res.pinId,
      width: res.width,
      height: res.height
    };
  },

  /**
   * 关闭指定或全部屏幕贴图悬浮窗，返回实际关闭的数量。
   * 宿主失败时原样抛错（Fail-Fast）。
   */
  async closePinnedImages(pinId?: string): Promise<number> {
    let normalizedPinId: string | undefined;
    if (pinId !== undefined) {
      if (typeof pinId !== "string" || pinId.trim().length === 0) {
        throw new Error("Screen.closePinnedImages pinId must be a non-empty string when provided");
      }
      normalizedPinId = pinId.trim();
    }

    const bridge = getDeclarativeBridge();
    if (typeof bridge?.closePinnedImages === "function") {
      const closedCount = await bridge.closePinnedImages(normalizedPinId);
      if (typeof closedCount !== "number" || !Number.isFinite(closedCount) || closedCount < 0) {
        throw new Error("Screen close pinned images returned invalid closedCount");
      }
      return closedCount;
    }

    const transport = getHostTransport();
    if (!transport) {
      throw new Error("Screen.closePinnedImages requires ZTools desktop host");
    }

    const raw = await transport.call(
      "screen_close_pinned_images",
      normalizedPinId ? { pinId: normalizedPinId } : {}
    ) as {
      success?: boolean;
      data?: Record<string, unknown>;
      ok?: boolean;
      closedCount?: number;
      error?: unknown;
    };

    if (raw?.success === false) {
      throw new Error(resolveTransportErrorMessage(raw.error, "Failed to close pinned images"));
    }
    const res = raw && typeof raw === "object" && "data" in raw && raw.data && typeof raw.data === "object"
      ? (raw.data as typeof raw)
      : raw;

    if (!res || res.ok === false || typeof res.closedCount !== "number" || !Number.isFinite(res.closedCount) || res.closedCount < 0) {
      throw new Error(resolveTransportErrorMessage(res?.error, "Failed to close pinned images"));
    }

    return res.closedCount;
  }
};
