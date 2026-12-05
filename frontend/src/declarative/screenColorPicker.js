import { t } from "@/i18n";

/**
 * 宿主跨平台交互式屏幕取色器：
 * 优先走主进程全屏冻结像素放大镜（screen_pick_color，支持先隐窗、多屏高 DPI、1px 微调、无手势限制）；
 * 仅在非 Electron 浏览器/单测环境下才回落到 Web EyeDropper API。
 */
export function createScreenColorPicker(
  getEyeDropper = () => globalThis.EyeDropper,
  getElectronMethods = () => null
) {
  let active = null;
  return {
    async pick(options = {}) {
      if (active) throw new Error(t("declarative.colorPicker.inProgress"));
      const methods = typeof getElectronMethods === "function" ? getElectronMethods() : null;
      if (methods && typeof methods.screen_pick_color === "function") {
        const controller = new AbortController();
        active = controller;
        try {
          const response = await methods.screen_pick_color({
            restoreWindow: options?.restoreWindow !== false
          });
          if (response?.success === false) {
            throw new Error(t("declarative.colorPicker.unsupported"));
          }
          const data = response && typeof response === "object" && "data" in response ? response.data : response;
          if (data?.canceled || data?.ok === false && data?.canceled) {
            return null;
          }
          if (!data || data.ok === false || typeof data.hex !== "string" || !/^#[0-9a-f]{6}$/i.test(data.hex)) {
            throw new Error(t("declarative.colorPicker.invalidColor"));
          }
          return {
            hex: data.hex.toUpperCase(),
            ...(data.rgb ? { rgb: data.rgb } : {}),
            ...(data.hsl ? { hsl: data.hsl } : {}),
            ...(typeof data.x === "number" ? { x: data.x } : {}),
            ...(typeof data.y === "number" ? { y: data.y } : {}),
            ...(typeof data.displayId === "number" ? { displayId: data.displayId } : {})
          };
        } finally {
          if (active === controller) active = null;
        }
      }

      const EyeDropper = getEyeDropper();
      if (typeof EyeDropper !== "function") throw new Error(t("declarative.colorPicker.unsupported"));
      const controller = new AbortController();
      active = controller;
      try {
        const result = await new EyeDropper().open({ signal: controller.signal });
        if (typeof result?.sRGBHex !== "string" || !/^#[0-9a-f]{6}$/i.test(result.sRGBHex)) {
          throw new Error(t("declarative.colorPicker.invalidColor"));
        }
        return { hex: result.sRGBHex.toUpperCase() };
      } finally {
        if (active === controller) active = null;
      }
    },
    cancel() {
      active?.abort();
    }
  };
}
