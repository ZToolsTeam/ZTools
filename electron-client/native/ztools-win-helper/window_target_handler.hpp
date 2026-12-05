#pragma once

#include "win_utf8.hpp"

#include <dwmapi.h>

#include <cstdint>
#include <string>
#include <string_view>

namespace ztools::winhelper {

namespace window_target_detail {

/** 启用 Per-Monitor V2 DPI 感知（兼容未导出该 API 的旧版系统） */
inline void EnablePerMonitorV2DpiAwareness() {
  using SetProcessDpiAwarenessContextFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
  HMODULE hUser32 = GetModuleHandleW(L"user32.dll");
  if (!hUser32) return;
  auto fn = reinterpret_cast<SetProcessDpiAwarenessContextFn>(
    GetProcAddress(hUser32, "SetProcessDpiAwarenessContext")
  );
  if (fn) {
    fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  }
}

/** RAII 线程输入队列绑定守卫，确保任意退出路径均解除 AttachThreadInput */
class ScopedThreadInputAttach {
public:
  ScopedThreadInputAttach(DWORD fromTid, DWORD toTid) : fromTid_(fromTid), toTid_(toTid) {
    if (fromTid_ != 0 && toTid_ != 0 && fromTid_ != toTid_) {
      attached_ = AttachThreadInput(fromTid_, toTid_, TRUE) != FALSE;
    }
  }

  ~ScopedThreadInputAttach() {
    if (attached_) {
      AttachThreadInput(fromTid_, toTid_, FALSE);
    }
  }

  ScopedThreadInputAttach(const ScopedThreadInputAttach&) = delete;
  ScopedThreadInputAttach& operator=(const ScopedThreadInputAttach&) = delete;

private:
  DWORD fromTid_ = 0;
  DWORD toTid_ = 0;
  bool attached_ = false;
};

} // namespace window_target_detail

/**
 * 窗口录制目标验活、置前与物理边界测量子命令：
 * - stdin JSON: { "hwnd": <正整数 HWND>, "activate": true|false (默认 true) }
 * - stdout JSON: { "alive": bool, "activated"?: bool, "iconic"?: bool, "left"?: int, "top"?: int, "right"?: int, "bottom"?: int }
 */
inline int HandleWindowTargetSubcommand(std::string_view stdinPayload) {
  std::string trimmed = TrimUtf8(stdinPayload);
  if (trimmed.empty()) {
    return EmitError("INVALID_PARAMS", "Missing JSON payload for window-target");
  }

  JsonValue req;
  std::string parseErr;
  if (!JsonValue::Parse(trimmed, req, parseErr) || !req.is_object()) {
    return EmitError("INVALID_JSON", parseErr.empty() ? "Expected JSON object" : parseErr);
  }

  const JsonValue* hwndField = req.find("hwnd");
  if (!hwndField || !hwndField->is_number() || !hwndField->is_integer || hwndField->int_val <= 0) {
    return EmitError("INVALID_PARAMS", "hwnd must be a positive integer");
  }

  const bool shouldActivate = req.get_bool("activate", true);
  window_target_detail::EnablePerMonitorV2DpiAwareness();

  HWND hWnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(hwndField->int_val));
  if (!IsWindow(hWnd)) {
    JsonValue out = JsonValue::Object();
    out.set("alive", JsonValue(false));
    WriteStdoutJson(out);
    return 0;
  }

  bool activated = false;
  if (shouldActivate) {
    const bool wasIconic = IsIconic(hWnd) != FALSE;
    const bool wasVisible = IsWindowVisible(hWnd) != FALSE;
    if (wasIconic) {
      ShowWindow(hWnd, SW_RESTORE);
    } else if (!wasVisible) {
      ShowWindow(hWnd, SW_SHOW);
    }

    HWND fgWnd = GetForegroundWindow();
    if (fgWnd == hWnd && !wasIconic && wasVisible) {
      activated = true;
    } else {
      const DWORD curTid = GetCurrentThreadId();
      DWORD dummyPid = 0;
      const DWORD fgTid = fgWnd ? GetWindowThreadProcessId(fgWnd, &dummyPid) : 0;
      const DWORD targetTid = GetWindowThreadProcessId(hWnd, &dummyPid);

      window_target_detail::ScopedThreadInputAttach attachFg(curTid, fgTid);
      window_target_detail::ScopedThreadInputAttach attachTarget(
        curTid,
        (targetTid != fgTid) ? targetTid : 0
      );

      BringWindowToTop(hWnd);
      activated = SetForegroundWindow(hWnd) != FALSE;

      // 仅在最小化恢复或从后台切入前台时短暂等待 DWM 边界稳定，前台就绪窗口零等待
      if (wasIconic) {
        Sleep(120);
      } else {
        Sleep(15);
      }
    }
  } else {
    activated = (GetForegroundWindow() == hWnd);
  }

  const bool iconicNow = IsIconic(hWnd) != FALSE;
  RECT rect{};
  bool gotRect = SUCCEEDED(DwmGetWindowAttribute(
    hWnd,
    DWMWA_EXTENDED_FRAME_BOUNDS,
    &rect,
    static_cast<DWORD>(sizeof(rect))
  ));
  if (!gotRect || rect.right <= rect.left || rect.bottom <= rect.top) {
    gotRect = GetWindowRect(hWnd, &rect) != FALSE;
  }

  JsonValue out = JsonValue::Object();
  out.set("alive", JsonValue(true));
  out.set("activated", JsonValue(activated));
  out.set("iconic", JsonValue(iconicNow));
  if (gotRect) {
    out.set("left", JsonValue(static_cast<int64_t>(rect.left)));
    out.set("top", JsonValue(static_cast<int64_t>(rect.top)));
    out.set("right", JsonValue(static_cast<int64_t>(rect.right)));
    out.set("bottom", JsonValue(static_cast<int64_t>(rect.bottom)));
  }
  WriteStdoutJson(out);
  return 0;
}

} // namespace ztools::winhelper
