#pragma once

#include "win_utf8.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>

namespace ztools::winhelper {

inline bool IsVirtualKeyDown(int vk) {
  return (GetAsyncKeyState(vk) & 0x8000) != 0;
}

inline int HandleWaitSelectionSubcommand(const std::string& stdinPayload) {
  int64_t timeoutMs = 90000;
  int64_t dragThresholdPx = 6;
  int64_t doubleClickMs = static_cast<int64_t>(GetDoubleClickTime());
  if (doubleClickMs < 250) doubleClickMs = 250;
  if (doubleClickMs > 800) doubleClickMs = 800;

  std::string trimmed = TrimUtf8(stdinPayload);
  if (!trimmed.empty()) {
    JsonValue doc;
    std::string parseErr;
    if (!JsonValue::Parse(trimmed, doc, parseErr) || !doc.is_object()) {
      return EmitError("SELECTION_INVALID_REQUEST", "Invalid JSON payload for wait-selection: " + parseErr);
    }
    if (const JsonValue* node = doc.find("timeoutMs"); node && node->is_number()) {
      timeoutMs = std::clamp<int64_t>(node->int_val, 500, 180000);
    }
    if (const JsonValue* node = doc.find("dragThresholdPx"); node && node->is_number()) {
      dragThresholdPx = std::clamp<int64_t>(node->int_val, 2, 64);
    }
    if (const JsonValue* node = doc.find("doubleClickMs"); node && node->is_number()) {
      doubleClickMs = std::clamp<int64_t>(node->int_val, 100, 1500);
    }
  }

  auto emitOutcome = [](const std::string& status,
                        const std::string& gesture = "",
                        const std::string& reason = "",
                        int x = 0,
                        int y = 0) -> int {
    JsonValue out = JsonValue::Object();
    out.set("success", JsonValue(true));
    out.set("status", JsonValue(status));
    if (!gesture.empty()) {
      out.set("gesture", JsonValue(gesture));
      out.set("x", JsonValue(x));
      out.set("y", JsonValue(y));
    }
    if (!reason.empty()) {
      out.set("reason", JsonValue(reason));
    }
    WriteStdoutJson(out);
    return 0;
  };

  const ULONGLONG startTick = GetTickCount64();

  // 阶段 0：等待触发按钮的左键先完全松开，避免按下按钮的尾帧被误判为划词
  while (IsVirtualKeyDown(VK_LBUTTON)) {
    if (IsVirtualKeyDown(VK_ESCAPE)) {
      return emitOutcome("canceled", "", "escape");
    }
    if (static_cast<int64_t>(GetTickCount64() - startTick) >= timeoutMs) {
      return emitOutcome("timeout");
    }
    Sleep(15);
  }

  bool wasLeftDown = false;
  bool wasRightDown = IsVirtualKeyDown(VK_RBUTTON);
  bool wasEscDown = IsVirtualKeyDown(VK_ESCAPE);

  POINT downPos{0, 0};
  ULONGLONG downTick = 0;

  bool hasLastClick = false;
  POINT lastClickPos{0, 0};
  ULONGLONG lastClickTick = 0;

  const double dragThresholdSq = static_cast<double>(dragThresholdPx * dragThresholdPx);

  while (true) {
    const ULONGLONG now = GetTickCount64();
    if (static_cast<int64_t>(now - startTick) >= timeoutMs) {
      return emitOutcome("timeout");
    }

    const bool escDown = IsVirtualKeyDown(VK_ESCAPE);
    if (escDown && !wasEscDown) {
      return emitOutcome("canceled", "", "escape");
    }
    wasEscDown = escDown;

    const bool rightDown = IsVirtualKeyDown(VK_RBUTTON);
    if (rightDown && !wasRightDown) {
      return emitOutcome("canceled", "", "right_click");
    }
    wasRightDown = rightDown;

    const bool leftDown = IsVirtualKeyDown(VK_LBUTTON);
    if (leftDown && !wasLeftDown) {
      GetCursorPos(&downPos);
      downTick = now;
    } else if (!leftDown && wasLeftDown) {
      POINT upPos{0, 0};
      GetCursorPos(&upPos);
      const double dx = static_cast<double>(upPos.x - downPos.x);
      const double dy = static_cast<double>(upPos.y - downPos.y);
      const double distSq = dx * dx + dy * dy;
      const ULONGLONG holdMs = now >= downTick ? (now - downTick) : 0;

      // 情况 A：鼠标拖选文字（位移达到阈值且不是极短抖动）
      if (distSq >= dragThresholdSq && holdMs >= 30) {
        return emitOutcome("selected", "drag", "", static_cast<int>(upPos.x), static_cast<int>(upPos.y));
      }

      // 情况 B：双击选词（两次点击时间与位置均满足双击条件）
      if (hasLastClick && now >= lastClickTick && static_cast<int64_t>(now - lastClickTick) <= doubleClickMs) {
        const double cdx = static_cast<double>(upPos.x - lastClickPos.x);
        const double cdy = static_cast<double>(upPos.y - lastClickPos.y);
        if (cdx * cdx + cdy * cdy <= dragThresholdSq) {
          return emitOutcome("selected", "double_click", "", static_cast<int>(upPos.x), static_cast<int>(upPos.y));
        }
      }

      // 普通单击（例如切换外部窗口焦点），记录后继续等待真正划词
      hasLastClick = true;
      lastClickPos = upPos;
      lastClickTick = now;
    }

    wasLeftDown = leftDown;
    Sleep(15);
  }
}

} // namespace ztools::winhelper
