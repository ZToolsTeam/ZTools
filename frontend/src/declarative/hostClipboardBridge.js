import { setDeclarativeBridge } from "@ztools/declarative-ui";
import { getHostMethods } from "./hostMethods.js";
import { t } from "@/i18n";

/**
 * 校验要写入剪贴板 / 粘贴的文本：只接受字符串或数字，空内容直接报错（不能提示“已复制”却什么也没写）。
 */
export function assertClipboardText(content) {
  if (typeof content === "number" && Number.isFinite(content)) return String(content);
  if (typeof content !== "string") {
    throw Object.assign(new Error(t("declarative.toast.clipboardNotText")), { code: "INVALID_PARAMS" });
  }
  if (content.length === 0) {
    throw Object.assign(new Error(t("declarative.toast.clipboardEmpty")), { code: "EMPTY_CONTENT" });
  }
  return content;
}

/** 读剪贴板失败时返回空文本（与页面 Bridge 一直以来的行为一致） */
async function readTextOrEmpty(callPromise) {
  try {
    const res = await callPromise;
    if (res && typeof res === "object") {
      if (res.ok === false) return "";
      if ("success" in res && "data" in res) return res.success ? res.data : "";
    }
    return res ?? "";
  } catch (err) {
    console.warn("[DeclarativeStack] IPC 调用失败:", err);
    return "";
  }
}

/** 提取宿主 IPC 返回的真实错误信息，避免对象转成 [object Object] */
function extractScreenErrorMessage(rawError, fallback) {
  if (typeof rawError === "string" && rawError.trim()) return rawError;
  if (rawError && typeof rawError === "object") {
    if (typeof rawError.message === "string" && rawError.message.trim()) return rawError.message;
    if (typeof rawError.code === "string" && rawError.code.trim()) return rawError.code;
  }
  return fallback;
}

/** 构造 screen_select_region 参数（仅透传已定义键） */
export function buildSelectScreenRegionPayload(selectOptions = {}) {
  const payload = {
    restoreWindow: selectOptions?.restoreWindow !== false
  };
  if (selectOptions && typeof selectOptions === "object" && selectOptions.autoFinishOnSelect !== undefined) {
    payload.autoFinishOnSelect = Boolean(selectOptions.autoFinishOnSelect);
  }
  return payload;
}

const VALID_CAPTURE_REGION_ACTIONS = new Set(["confirm", "copy", "save-as", "pin", "ocr"]);

/** 构造 screen_capture_region 参数（仅透传已定义键） */
export function buildCaptureScreenRegionPayload(captureOptions = {}) {
  const payload = {};
  if (!captureOptions || typeof captureOptions !== "object") return payload;
  if (captureOptions.restoreWindow !== undefined) payload.restoreWindow = Boolean(captureOptions.restoreWindow);
  if (captureOptions.showToolbar !== undefined) payload.showToolbar = Boolean(captureOptions.showToolbar);
  if (captureOptions.autoFinishOnSelect !== undefined) payload.autoFinishOnSelect = Boolean(captureOptions.autoFinishOnSelect);
  if (captureOptions.allowResize !== undefined) payload.allowResize = Boolean(captureOptions.allowResize);
  if (captureOptions.allowAnnotate !== undefined) payload.allowAnnotate = Boolean(captureOptions.allowAnnotate);
  if (captureOptions.allowPin !== undefined) payload.allowPin = Boolean(captureOptions.allowPin);
  if (captureOptions.allowOcr !== undefined) payload.allowOcr = Boolean(captureOptions.allowOcr);
  if (captureOptions.tools !== undefined) payload.tools = captureOptions.tools;
  if (captureOptions.copyToClipboard !== undefined) payload.copyToClipboard = Boolean(captureOptions.copyToClipboard);
  if (captureOptions.saveToFile !== undefined) payload.saveToFile = Boolean(captureOptions.saveToFile);
  if (captureOptions.returnDataUrl !== undefined) payload.returnDataUrl = Boolean(captureOptions.returnDataUrl);
  return payload;
}

/** 构造 screen_pin_image 参数（path 与 dataUrl 二选一必填，非法入参 Fail-Fast 抛错） */
export function buildPinScreenImagePayload(pinOptions) {
  if (!pinOptions || typeof pinOptions !== "object" || Array.isArray(pinOptions)) {
    throw new Error("Screen pin image requires an options object with path or dataUrl");
  }
  const hasPath = typeof pinOptions.path === "string" && pinOptions.path.trim().length > 0;
  const hasDataUrl = typeof pinOptions.dataUrl === "string" && pinOptions.dataUrl.trim().length > 0;
  if (!hasPath && !hasDataUrl) {
    throw new Error("Screen pin image requires either path or dataUrl");
  }
  if (hasPath && hasDataUrl) {
    throw new Error("Screen pin image accepts either path or dataUrl, not both");
  }
  const payload = {};
  if (hasPath) {
    payload.path = pinOptions.path.trim();
  } else {
    const dataUrl = pinOptions.dataUrl.trim();
    if (!/^data:image\//i.test(dataUrl)) {
      throw new Error("Screen pin image dataUrl must start with data:image/");
    }
    payload.dataUrl = dataUrl;
  }
  if (pinOptions.rect !== undefined) {
    const r = pinOptions.rect;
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
      throw new Error("Screen pin image rect must contain finite x, y and positive width, height");
    }
    payload.rect = { x: r.x, y: r.y, width: r.width, height: r.height };
  }
  if (pinOptions.opacity !== undefined) {
    if (
      typeof pinOptions.opacity !== "number" ||
      !Number.isFinite(pinOptions.opacity) ||
      pinOptions.opacity <= 0 ||
      pinOptions.opacity > 1
    ) {
      throw new Error("Screen pin image opacity must be a finite number in (0, 1]");
    }
    payload.opacity = pinOptions.opacity;
  }
  return payload;
}

/** 统一解包 screen_select_region 返回值（取消返回 null，失败抛错） */
export function unwrapSelectScreenRegionResult(res) {
  if (res?.success === false) {
    throw new Error(extractScreenErrorMessage(res.error, "Screen region selection failed"));
  }
  const data = res && typeof res === "object" && "data" in res ? res.data : res;
  if (data?.canceled) return null;
  if (!data || data.ok === false || !data.rect) {
    throw new Error(extractScreenErrorMessage(data?.error, "Screen region selection failed"));
  }
  return {
    rect: data.rect,
    ...(typeof data.displayId === "number" ? { displayId: data.displayId } : {}),
    scaleFactor: typeof data.scaleFactor === "number" && data.scaleFactor > 0 ? data.scaleFactor : 1
  };
}

/** 统一解包 screen_capture_region 返回值（取消返回 null，失败抛错） */
export function unwrapCaptureScreenRegionResult(res) {
  if (res?.success === false) {
    throw new Error(extractScreenErrorMessage(res.error, "Screen region capture failed"));
  }
  const data = res && typeof res === "object" && "data" in res ? res.data : res;
  if (data?.canceled) return null;
  if (!data || data.ok === false || !data.rect) {
    throw new Error(extractScreenErrorMessage(data?.error, "Screen region capture failed"));
  }
  const filePath = typeof data.path === "string"
    ? data.path
    : typeof data.tempFile === "string"
      ? data.tempFile
      : undefined;
  return {
    ...(filePath !== undefined ? { path: filePath } : {}),
    ...(typeof data.savedAsPath === "string" ? { savedAsPath: data.savedAsPath } : {}),
    ...(typeof data.fileSize === "number" && Number.isFinite(data.fileSize) && data.fileSize >= 0 ? { fileSize: data.fileSize } : {}),
    rect: data.rect,
    width: typeof data.width === "number" && Number.isFinite(data.width) ? data.width : data.rect.width,
    height: typeof data.height === "number" && Number.isFinite(data.height) ? data.height : data.rect.height,
    ...(typeof data.displayId === "number" ? { displayId: data.displayId } : {}),
    ...(typeof data.scaleFactor === "number" && data.scaleFactor > 0 ? { scaleFactor: data.scaleFactor } : {}),
    ...(typeof data.copied === "boolean" ? { copied: data.copied } : {}),
    ...(typeof data.clipboardError === "string" ? { clipboardError: data.clipboardError } : {}),
    ...(typeof data.annotated === "boolean" ? { annotated: data.annotated } : {}),
    ...(typeof data.dataUrl === "string" ? { dataUrl: data.dataUrl } : {}),
    ...(typeof data.action === "string" && VALID_CAPTURE_REGION_ACTIONS.has(data.action) ? { action: data.action } : {}),
    ...(typeof data.pinned === "boolean" ? { pinned: data.pinned } : {}),
    ...(typeof data.pinId === "string" && data.pinId.length > 0 ? { pinId: data.pinId } : {}),
    ...(typeof data.ocrText === "string" ? { ocrText: data.ocrText } : {}),
    ...(typeof data.ocrEmpty === "boolean" ? { ocrEmpty: data.ocrEmpty } : {}),
    ...(typeof data.ocrError === "string" ? { ocrError: data.ocrError } : {})
  };
}

/** 统一解包 screen_pin_image 返回值（失败 Fail-Fast 抛错） */
export function unwrapPinScreenImageResult(res) {
  if (res?.success === false) {
    throw new Error(extractScreenErrorMessage(res.error, "Screen pin image failed"));
  }
  const data = res && typeof res === "object" && "data" in res ? res.data : res;
  if (
    !data ||
    data.ok === false ||
    typeof data.pinId !== "string" ||
    !data.pinId ||
    typeof data.width !== "number" ||
    !Number.isFinite(data.width) ||
    typeof data.height !== "number" ||
    !Number.isFinite(data.height)
  ) {
    throw new Error(extractScreenErrorMessage(data?.error, "Screen pin image failed"));
  }
  return {
    pinId: data.pinId,
    width: data.width,
    height: data.height
  };
}

/** 统一解包 screen_close_pinned_images 返回值（失败 Fail-Fast 抛错） */
export function unwrapClosePinnedImagesResult(res) {
  if (res?.success === false) {
    throw new Error(extractScreenErrorMessage(res.error, "Failed to close pinned images"));
  }
  const data = res && typeof res === "object" && "data" in res ? res.data : res;
  if (
    !data ||
    data.ok === false ||
    typeof data.closedCount !== "number" ||
    !Number.isFinite(data.closedCount) ||
    data.closedCount < 0
  ) {
    throw new Error(extractScreenErrorMessage(data?.error, "Failed to close pinned images"));
  }
  return data.closedCount;
}

/** 插件剪贴板、HUD 与屏幕框选/截图的宿主实现：页面 Bridge 和无界面命令共用（宿主调用失败时 getHostMethods 会抛错） */
export function createHostClipboardBridge(getMethods = getHostMethods) {
  return {
    selectScreenRegion: async (selectOptions = {}) => {
      const methods = getMethods();
      if (!methods?.screen_select_region) {
        throw new Error("Screen region selection requires ZTools desktop host");
      }
      const res = await methods.screen_select_region(buildSelectScreenRegionPayload(selectOptions));
      return unwrapSelectScreenRegionResult(res);
    },
    captureScreenRegion: async (captureOptions = {}) => {
      const methods = getMethods();
      if (!methods?.screen_capture_region) {
        throw new Error("Screen region capture requires ZTools desktop host");
      }
      const res = await methods.screen_capture_region(buildCaptureScreenRegionPayload(captureOptions));
      return unwrapCaptureScreenRegionResult(res);
    },
    pinScreenImage: async (pinOptions) => {
      const payload = buildPinScreenImagePayload(pinOptions);
      const methods = getMethods();
      if (!methods?.screen_pin_image) {
        throw new Error("Screen pin image requires ZTools desktop host");
      }
      const res = await methods.screen_pin_image(payload);
      return unwrapPinScreenImageResult(res);
    },
    closePinnedImages: async (pinId) => {
      let normalizedPinId;
      if (pinId !== undefined) {
        if (typeof pinId !== "string" || pinId.trim().length === 0) {
          throw new Error("Screen closePinnedImages pinId must be a non-empty string when provided");
        }
        normalizedPinId = pinId.trim();
      }
      const methods = getMethods();
      if (!methods?.screen_close_pinned_images) {
        throw new Error("Closing pinned images requires ZTools desktop host");
      }
      const res = await methods.screen_close_pinned_images(normalizedPinId ? { pinId: normalizedPinId } : {});
      return unwrapClosePinnedImagesResult(res);
    },
    // 写剪贴板失败（宿主拒绝、超过上限、系统剪贴板被占用）必须抛给插件，插件才不会提示“已复制”
    copyToClipboard: async (text) => {
      const content = assertClipboardText(text);
      const methods = getMethods();
      if (methods?.clipboard_copy_text) {
        await methods.clipboard_copy_text({ text: content });
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(content);
        return;
      }
      throw Object.assign(new Error(t("declarative.toast.clipboardWriteUnsupported")), { code: "NOT_SUPPORTED" });
    },
    clearClipboard: async () => {
      const methods = getMethods();
      if (methods?.clipboard_clear) {
        await methods.clipboard_clear({});
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText("");
        return;
      }
      throw Object.assign(new Error(t("declarative.toast.clipboardClearUnsupported")), { code: "NOT_SUPPORTED" });
    },
    readClipboardText: async () => {
      const methods = getMethods();
      if (methods?.clipboard_read_text) {
        const res = await readTextOrEmpty(methods.clipboard_read_text({}));
        return typeof res === "string" ? res : String(res?.text ?? "");
      }
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        return await navigator.clipboard.readText();
      }
      return "";
    },
    readClipboardFiles: async () => {
      const methods = getMethods();
      if (methods?.clipboard_read_files) {
        try {
          const res = await methods.clipboard_read_files({});
          const data = res && typeof res === "object" && "data" in res ? res.data : res;
          return Array.isArray(data?.files) ? data.files : Array.isArray(data) ? data : [];
        } catch (err) {
          console.warn("[DeclarativeStack] clipboard_read_files 调用失败:", err);
          return [];
        }
      }
      return [];
    },
    readClipboardImage: async () => {
      const methods = getMethods();
      if (methods?.clipboard_read_image) {
        try {
          const res = await methods.clipboard_read_image({});
          const data = res && typeof res === "object" && "data" in res ? res.data : res;
          if (!data || typeof data !== "object") return null;
          if (!data.useTempFile && !data.image) return null;
          return data;
        } catch (err) {
          console.warn("[DeclarativeStack] clipboard_read_image 调用失败:", err);
          return null;
        }
      }
      return null;
    },
    pasteToActive: async (text) => {
      const methods = getMethods();
      if (methods?.clipboard_hide_and_paste_text) {
        // 粘贴失败（如 macOS 未授权辅助功能）必须抛给插件，不能吞掉后让插件提示“已粘贴”
        await methods.clipboard_hide_and_paste_text({ text: String(text) });
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard) {
        await navigator.clipboard.writeText(String(text));
        throw Object.assign(new Error(t("declarative.toast.autoPasteCopiedFallback")), { code: "NOT_SUPPORTED" });
      }
      throw Object.assign(new Error(t("declarative.toast.autoPasteUnsupported")), { code: "NOT_SUPPORTED" });
    },
    showHUD: async (title, icon) => {
      const methods = getMethods();
      if (methods?.hud_show) {
        try {
          await methods.hud_show({
            message: String(title ?? ""),
            ...(icon ? { icon } : {})
          });
          return;
        } catch (err) {
          console.warn("[HostBridge] hud_show 调用失败:", err);
        }
      }
    }
  };
}

let pageBridgeInstalled = false;

/** 页面注册了完整 Bridge（含剪贴板与 HUD）后调用，之后无界面命令不再覆盖它 */
export function markPageBridgeInstalled() {
  pageBridgeInstalled = true;
}

/**
 * 无界面命令不挂载页面；本窗口还没打开过插件页面时 SDK 没有 Bridge，
 * Clipboard.copy 会退回内存剪贴板并“成功”返回，showHUD 也会丢失系统级独立 HUD 浮窗。
 * 执行前补上宿主剪贴板与 HUD Bridge；页面已注册完整 Bridge 时不覆盖。
 */
export function ensureHostBridge() {
  if (pageBridgeInstalled) return;
  setDeclarativeBridge(createHostClipboardBridge());
}
