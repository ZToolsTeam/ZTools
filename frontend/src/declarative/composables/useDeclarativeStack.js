import { confirmDialog } from "@/utils/confirmDialog";
import { ref, computed, shallowRef, onUnmounted, toRaw, h } from "vue";
import { setDeclarativeBridge, getDeclarativeBridge, renderDeclarativeRoot, getComponentFactory } from "@ztools/declarative-ui";
import { createScreenColorPicker } from "../screenColorPicker.js";
import { getHostMethods } from "../hostMethods.js";
import {
  buildCaptureScreenRegionPayload,
  buildPinScreenImagePayload,
  buildSelectScreenRegionPayload,
  createHostClipboardBridge,
  markPageBridgeInstalled,
  unwrapCaptureScreenRegionResult,
  unwrapClosePinnedImagesResult,
  unwrapPinScreenImageResult,
  unwrapSelectScreenRegionResult
} from "../hostClipboardBridge.js";
import { t } from "@/i18n";

export { assertClipboardText } from "../hostClipboardBridge.js";


/** 当前打开着的确认框，按打开顺序；最上面的才处理按键。插件页面卸载时一并关闭 */
const openConfirms = [];

/** 是否有插件确认框正打开着（此时不能把焦点抢回页面） */
export function hasOpenConfirm() {
  return openConfirms.length > 0;
}

/** 关闭所有插件确认框，按取消处理 */
export function closeAllConfirms() {
  for (const cancel of [...openConfirms].reverse()) cancel();
}

/** 按钮文字包一层 span：Ant Design 会在两个汉字的按钮文字中间插空格（「取 消」） */
function buttonText(text) {
  return h("span", text);
}

/**
 * 插件 confirmAlert 的宿主实现：用站内 Modal 确认框，返回用户是否点了主操作。
 * - 危险操作默认聚焦「取消」，误按回车不会执行；Esc、点遮罩都按取消处理；只结算一次
 * - 确认框打开期间先拦下键盘事件：Esc 只关确认框，其余按键也不再触发页面快捷键（如 Esc 返回、⌘K）
 */
export function showInAppConfirm(options = {}) {
  const title = typeof options.title === "string" && options.title.trim() ? options.title : t("declarative.confirm.defaultTitle");
  const primary = options.primaryAction || {};
  const dismiss = options.dismissAction || {};
  const destructive = primary.style === "destructive";
  return new Promise((resolve) => {
    let settled = false;
    let instance = null;
    const onKeydown = (event) => {
      // 叠了多个确认框时只由最上面的处理（先注册的监听先执行，不是最上面就放行）
      if (openConfirms[openConfirms.length - 1] !== cancel) return;
      event.stopImmediatePropagation();
      // 按住 Esc 时系统会连续发送重复按键，不能把刚弹出的确认框又关掉
      if (event.key === "Escape" && !event.repeat) {
        event.preventDefault();
        cancel();
      }
    };
    const cleanup = () => {
      const index = openConfirms.indexOf(cancel);
      if (index !== -1) openConfirms.splice(index, 1);
      if (typeof window !== "undefined") window.removeEventListener("keydown", onKeydown, true);
    };
    const settle = (ok) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        if (ok) primary.onAction?.();
        else dismiss.onAction?.();
      } catch (error) {
        console.warn("[declarative] 确认框回调执行失败:", error);
      }
      resolve(ok);
    };
    function cancel() {
      try {
        instance?.destroy?.();
      } catch (err) {
        console.warn("[declarative] 销毁确认框实例异常:", err);
      }
      settle(false);
    }
    try {
      instance = confirmDialog({
        title,
        content: typeof options.message === "string" ? options.message : undefined,
        okText: buttonText(primary.title || t("declarative.confirm.ok")),
        cancelText: buttonText(dismiss.title || t("declarative.confirm.cancel")),
        okButtonProps: destructive ? { danger: true } : undefined,
        autoFocusButton: destructive ? "cancel" : "ok",
        maskClosable: true,
        keyboard: false,
        onOk: () => settle(true),
        onCancel: () => settle(false),
        afterClose: () => settle(false)
      });
      openConfirms.push(cancel);
      if (typeof window !== "undefined") window.addEventListener("keydown", onKeydown, true);
    } catch (error) {
      console.warn("[declarative] 无法弹出确认框，按取消处理:", error);
      settle(false);
    }
  });
}

/**
 * @param {Function|Object} initialRoot
 * @param {object} [options]
 * @param {() => void} [options.onOverlayClosed] 站内确认框关闭后回调（宿主据此把焦点还给当前视图）
 * @param {() => object|null} [options.captureViewState] 推入新页面前读取当前页面的界面状态（搜索词、选中项），返回时恢复
 * @param {object|null} [options.handoffSeed] 独立窗口交接来的 usePopoutState 初值：只给第一次挂载的根页面用一次
 */
export function useDeclarativeStack(initialRoot, options = {}) {
  const screenColorPicker = createScreenColorPicker(
    () => globalThis.EyeDropper,
    () => getHostMethods()
  );
  const onOverlayClosed = typeof options?.onOverlayClosed === "function" ? options.onOverlayClosed : null;
  const captureViewState = typeof options?.captureViewState === "function" ? options.captureViewState : null;
  let pendingHandoffSeed =
    options?.handoffSeed && typeof options.handoffSeed === "object" && !Array.isArray(options.handoffSeed)
      ? options.handoffSeed
      : null;
  // 导航栈数组，每一项存储当前层级的 { descriptor, component, root }
  const stack = ref([]);
  const currentDescriptor = shallowRef(null);
  const activeIndex = computed(() => stack.value.length - 1);
  const currentLevel = computed(() => stack.value[activeIndex.value] || null);
  let disposed = false;

  // 当前 Toast：与 Raycast 一致，同一时间只显示一条，新提示替换旧提示（避免加载提示叠在一起）
  const toasts = ref([]);
  const TOAST_AUTO_HIDE_MS = 3000;
  const TOAST_FAILURE_AUTO_HIDE_MS = 5000;
  let toastTimer = null;
  let activeToastId = null;
  let activeToastStyle = null;
  let toastPaused = false;
  let toastRemainingMs = 0;
  let toastStartedAt = 0;

  function clearToastTimer() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  }

  function getToastDuration(style) {
    return style === "FAILURE" ? TOAST_FAILURE_AUTO_HIDE_MS : TOAST_AUTO_HIDE_MS;
  }

  // ANIMATED（加载中）一直显示，直到插件 hide 或被新提示替换；失败提示 5 秒、其余 3 秒后自动消失；悬停时暂停计时
  function scheduleToastHide(id, style, customDelayMs) {
    clearToastTimer();
    activeToastId = id;
    activeToastStyle = style;
    if (style === "ANIMATED") {
      toastRemainingMs = 0;
      return;
    }
    const delay = typeof customDelayMs === "number" ? Math.max(0, customDelayMs) : getToastDuration(style);
    toastRemainingMs = delay;
    if (toastPaused) return;
    toastStartedAt = Date.now();
    toastTimer = setTimeout(() => {
      toastTimer = null;
      hideToast(id);
    }, delay);
  }

  function pauseToastTimer() {
    if (toastPaused) return;
    toastPaused = true;
    if (toastTimer) {
      const elapsed = Math.max(0, Date.now() - toastStartedAt);
      toastRemainingMs = Math.max(0, toastRemainingMs - elapsed);
      clearToastTimer();
    }
  }

  function resumeToastTimer() {
    if (!toastPaused) return;
    toastPaused = false;
    if (!activeToastId || activeToastStyle === "ANIMATED" || toasts.value.length === 0) return;
    scheduleToastHide(activeToastId, activeToastStyle, toastRemainingMs);
  }

  function clearAllToasts() {
    clearToastTimer();
    toasts.value = [];
    activeToastId = null;
    activeToastStyle = null;
    toastPaused = false;
    toastRemainingMs = 0;
  }

  function createNoopToastHandle() {
    return {
      id: "",
      update: () => {},
      hide: () => {}
    };
  }

  let toastSeq = 0;
  function showToast(options) {
    if (disposed) return createNoopToastHandle();
    const id = "toast_" + (++toastSeq).toString(36);
    const toastItem = {
      id,
      title: options.title,
      message: options.message,
      style: options.style
    };

    // 弹出新提示时重置悬停暂停态，避免窗口隐藏丢失 mouseleave 导致新提示永不自动消失
    toastPaused = false;
    toasts.value = [toastItem];
    scheduleToastHide(id, options.style);

    return {
      id,
      update: (u) => {
        if (disposed) return;
        const item = toasts.value.find((t) => t.id === id);
        if (!item) return;
        Object.assign(item, u);
        // 加载提示改成成功/失败后要能自动消失；改回 ANIMATED 则取消倒计时
        if (u && Object.prototype.hasOwnProperty.call(u, "style")) {
          scheduleToastHide(id, item.style);
        }
      },
      hide: () => {
        if (disposed) return;
        hideToast(id);
      }
    };
  }

  function hideToast(id) {
    const idx = toasts.value.findIndex((t) => t.id === id);
    if (idx !== -1) {
      toasts.value.splice(idx, 1);
      if (toasts.value.length === 0) {
        clearAllToasts();
      }
    }
  }

  function clear() {
    screenColorPicker.cancel();
    closeAllConfirms();
    clearAllToasts();
    while (stack.value.length > 0) {
      const item = stack.value.pop();
      const rawItem = toRaw(item);
      rawItem?.root?.unmount();
    }
    currentDescriptor.value = null;
  }

  function push(target) {
    if (disposed) return;
    let descriptor = null;
    let component = null;
    let root = null;

    // 记下当前页面的搜索词与选中项，pop 回来时原样恢复（存在栈帧原始对象上）
    const below = stack.value[stack.value.length - 1];
    if (below?.root && captureViewState) {
      try {
        const snapshot = captureViewState();
        below.savedViewState = snapshot && typeof snapshot === "object" ? { ...snapshot, fromStack: true } : null;
      } catch (error) {
        console.warn("[DeclarativeStack] 保存页面状态失败:", error);
      }
    }

    const rawTarget = toRaw(target);
    const targetFn =
      typeof rawTarget === "function"
        ? rawTarget
        : typeof getComponentFactory === "function"
          ? getComponentFactory(rawTarget)
          : undefined;

    if (typeof targetFn === "function") {
      component = targetFn;
      // 交接初值只属于根页面（栈为空时推入的那一页），用过即清，推入的二级页面与换根后都不再使用
      const handoffSeed = stack.value.length === 0 ? pendingHandoffSeed : null;
      if (handoffSeed) pendingHandoffSeed = null;
      const startIndex = stack.value.length;
      try {
        const node = {
          descriptor: null,
          component,
          root: null
        };
        // 首次渲染会同步执行 useEffect；先登记父层，effect 推入的子层才能留在栈顶。
        stack.value.push(node);
        root = renderDeclarativeRoot(targetFn, {
          onUpdate: (newDesc) => {
            node.descriptor = newDesc;
            const top = stack.value[stack.value.length - 1];
            if (top && toRaw(top) === node) {
              currentDescriptor.value = newDesc;
            }
          },
          // 视图树 JSON 不变、只有回调闭包变化（例如只改了选中项 state）时 SDK 不发 onUpdate；
          // 宿主若继续持有首帧描述符，Enter / 顶栏按钮 / onSelectionChange 会执行旧闭包。
          // SDK 的描述符是冻结对象，不能就地替换回调，这里换成最新描述符（内容相同，界面不变）。
          onRenderEmpty: () => {
            const latest = node.root?.getLatest?.();
            if (!latest || latest === node.descriptor) return;
            node.descriptor = latest;
            const top = stack.value[stack.value.length - 1];
            if (top && toRaw(top) === node) currentDescriptor.value = latest;
          },
          navigation: {
            push: (next) => {
              if (!disposed && toRaw(stack.value[stack.value.length - 1]) === node) push(next);
            },
            pop: () => {
              if (!disposed && toRaw(stack.value[stack.value.length - 1]) === node) return pop();
              return false;
            }
          },
          ...(handoffSeed ? { handoffSeed } : {})
        });
        if (!stack.value.some((frame) => toRaw(frame) === node)) {
          root.unmount();
          return;
        }
        descriptor = root.getLatest();
        node.descriptor = descriptor;
        node.root = root;
        if (toRaw(stack.value[stack.value.length - 1]) === node) currentDescriptor.value = descriptor;
        return;
      } catch (e) {
        for (const frame of stack.value.splice(startIndex).reverse()) toRaw(frame)?.root?.unmount();
        console.error("[DeclarativeStack] Error executing target component:", e);
      }
    } else {
      descriptor = target;
    }

    stack.value.push({
      descriptor,
      component,
      root: null
    });
    currentDescriptor.value = descriptor;
  }

  function pop() {
    if (stack.value.length > 1) {
      const item = stack.value.pop();
      const rawItem = toRaw(item);
      rawItem?.root?.unmount();
      const top = stack.value[stack.value.length - 1];
      const rawTop = toRaw(top);
      currentDescriptor.value = rawTop?.descriptor || null;
      return true;
    }
    return false;
  }

  /** 根页面（导航栈第一层）usePopoutState 登记的最新值；没有根页面或 SDK 不支持时返回 null */
  function collectRootPopoutState() {
    const rootLevel = toRaw(stack.value[0]);
    const root = rootLevel?.root ? toRaw(rootLevel.root) : null;
    if (!root || typeof root.collectPopoutState !== "function") return null;
    try {
      return root.collectPopoutState();
    } catch (error) {
      console.warn("[DeclarativeStack] 读取独立窗口交接状态失败:", error);
      return null;
    }
  }

  function replaceTopDescriptor(newDesc) {
    if (currentLevel.value) {
      currentLevel.value.descriptor = newDesc;
      currentDescriptor.value = newDesc;
    }
  }

  // 注册全局 Bridge，使子组件无论直接调用 showToast、useNavigation 还是内置服务都能与宿主连通
  const getElectronMethods = () => getHostMethods();

  const unwrapIpc = async (callPromise, fallback) => {
    try {
      const res = await callPromise;
      if (res && typeof res === "object") {
        if (res.ok === false) {
          console.warn("[DeclarativeStack] IPC 调用失败:", res?.error || res);
          return fallback;
        }
        if ("success" in res && "data" in res) {
          if (!res.success) {
            console.warn("[DeclarativeStack] IPC 调用失败:", res?.error || res);
          }
          return res.success ? res.data : fallback;
        }
      }
      return res ?? fallback;
    } catch (err) {
      console.warn("[DeclarativeStack] IPC 调用失败:", err);
      return fallback;
    }
  };

  markPageBridgeInstalled();
  const bridgeInstance = {
    showToast,
    navigation: {
      push,
      pop
    },
    ...createHostClipboardBridge(getElectronMethods),
    pickScreenColor: (pickOptions) => screenColorPicker.pick(pickOptions),
    selectScreenRegion: async (selectOptions = {}) => {
      const methods = getElectronMethods();
      if (!methods?.screen_select_region) {
        throw new Error("Screen region selection requires ZTools desktop host");
      }
      const res = await methods.screen_select_region(buildSelectScreenRegionPayload(selectOptions));
      return unwrapSelectScreenRegionResult(res);
    },
    captureScreenRegion: async (captureOptions = {}) => {
      const methods = getElectronMethods();
      if (!methods?.screen_capture_region) {
        throw new Error("Screen region capture requires ZTools desktop host");
      }
      const res = await methods.screen_capture_region(buildCaptureScreenRegionPayload(captureOptions));
      return unwrapCaptureScreenRegionResult(res);
    },
    pinScreenImage: async (pinOptions) => {
      const payload = buildPinScreenImagePayload(pinOptions);
      const methods = getElectronMethods();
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
      const methods = getElectronMethods();
      if (!methods?.screen_close_pinned_images) {
        throw new Error("Closing pinned images requires ZTools desktop host");
      }
      const res = await methods.screen_close_pinned_images(normalizedPinId ? { pinId: normalizedPinId } : {});
      return unwrapClosePinnedImagesResult(res);
    },
    showHUD: async (title, icon) => {
      const methods = getElectronMethods();
      if (methods?.hud_show) {
        try {
          await methods.hud_show({ message: String(title ?? ""), ...(icon ? { icon } : {}) });
          return;
        } catch (err) {
          console.warn("[DeclarativeStack] hud_show 调用失败，降级为 Toast:", err);
        }
      }
      showToast({ style: "SUCCESS", title: String(title ?? "") });
    },
    manageWindow: async (action) => {
      const methods = getElectronMethods();
      if (methods?.window_manage_action) {
        const res = await unwrapIpc(methods.window_manage_action({ action }), null);
        return Boolean(res?.applied ?? res?.success ?? res);
      }
      return false;
    },
    clipboardHistory: {
      query: async (options = {}) => {
        const methods = getElectronMethods();
        if (!methods?.clipboard_history_query) return [];
        const res = await unwrapIpc(methods.clipboard_history_query(options), []);
        return Array.isArray(res) ? res : [];
      },
      togglePin: async (id) => {
        const methods = getElectronMethods();
        if (!methods?.clipboard_history_toggle_pin) return false;
        const res = await unwrapIpc(methods.clipboard_history_toggle_pin({ id }), null);
        return Boolean(res?.success ?? res);
      },
      delete: async (id) => {
        const methods = getElectronMethods();
        if (!methods?.clipboard_history_delete) return false;
        const res = await unwrapIpc(methods.clipboard_history_delete({ id }), null);
        return Boolean(res?.success ?? res);
      },
      clearUnpinned: async () => {
        const methods = getElectronMethods();
        if (!methods?.clipboard_history_clear_unpinned) return 0;
        const res = await unwrapIpc(methods.clipboard_history_clear_unpinned({}), null);
        return Number(res?.count ?? res ?? 0);
      },
      pasteSequential: async () => {
        const methods = getElectronMethods();
        if (!methods?.clipboard_history_paste_sequential) return { success: false };
        return await unwrapIpc(methods.clipboard_history_paste_sequential({}), { success: false });
      },
      resetSequence: async () => {
        const methods = getElectronMethods();
        if (!methods?.clipboard_history_reset_sequence) return { success: false };
        return await unwrapIpc(methods.clipboard_history_reset_sequence({}), { success: false });
      }
    },
    snippets: {
      list: async (query) => {
        const methods = getElectronMethods();
        if (!methods?.snippets_list) return [];
        const res = await unwrapIpc(methods.snippets_list(query ? { query } : {}), []);
        return Array.isArray(res) ? res : [];
      },
      create: async (snippet) => {
        const methods = getElectronMethods();
        if (!methods?.snippets_create) return null;
        return await unwrapIpc(methods.snippets_create(snippet), null);
      },
      update: async (id, snippet) => {
        const methods = getElectronMethods();
        if (!methods?.snippets_update) return null;
        return await unwrapIpc(methods.snippets_update({ id, ...snippet }), null);
      },
      delete: async (id) => {
        const methods = getElectronMethods();
        if (!methods?.snippets_delete) return false;
        const res = await unwrapIpc(methods.snippets_delete({ id }), null);
        return Boolean(res?.success ?? res);
      },
      toggle: async (id) => {
        const methods = getElectronMethods();
        if (!methods?.snippets_toggle) return false;
        const res = await unwrapIpc(methods.snippets_toggle({ id }), null);
        return Boolean(res?.success ?? res);
      },
      matchAndExpand: async (typedText, clipboardContent) => {
        const methods = getElectronMethods();
        if (!methods?.snippets_match_and_expand) return { matched: false };
        return await unwrapIpc(
          methods.snippets_match_and_expand({ typedText, clipboardContent }),
          { matched: false }
        );
      },
      import: async (data) => {
        const methods = getElectronMethods();
        if (!methods?.snippets_import) return { total: 0, imported: 0, updated: 0, failed: 0 };
        return await unwrapIpc(methods.snippets_import({ snippets: data }), {
          total: 0,
          imported: 0,
          updated: 0,
          failed: 0
        });
      },
      export: async () => {
        const methods = getElectronMethods();
        if (!methods?.snippets_export) return [];
        const res = await unwrapIpc(methods.snippets_export({}), []);
        return Array.isArray(res) ? res : [];
      }
    },
    // 站内确认框（跟随主题），不用系统原生 window.confirm
    confirmAlert: async (confirmOptions) => {
      try {
        return await showInAppConfirm(confirmOptions);
      } finally {
        try {
          onOverlayClosed?.();
        } catch (error) {
          console.warn("[declarative] 确认框关闭回调执行失败:", error);
        }
      }
    }
  };
  setDeclarativeBridge(bridgeInstance);

  if (initialRoot) {
    push(initialRoot);
  }

  onUnmounted(() => {
    disposed = true;
    clearAllToasts();
    clear();
    // 按当前实例引用比对解绑，避免后挂载的新插件 B 被旧插件 A 晚卸载时误清
    if (typeof getDeclarativeBridge === "function" && getDeclarativeBridge() === bridgeInstance) {
      setDeclarativeBridge(null);
    }
  });

  return {
    stack,
    currentDescriptor,
    currentLevel,
    toasts,
    showToast,
    pauseToastTimer,
    resumeToastTimer,
    push,
    pop,
    clear,
    replaceTopDescriptor,
    collectRootPopoutState
  };
}

