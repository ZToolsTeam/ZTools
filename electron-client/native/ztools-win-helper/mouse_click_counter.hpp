#pragma once

#include <cstdint>

namespace ztools::winhelper {

/** mouse-track 追踪的鼠标按键（滚轮与 X 键不参与追踪） */
enum class MouseTrackButton : std::uint8_t {
  Left = 0,
  Right = 1,
  Middle = 2,
};

/** 双击判定参数：均来自系统设置（GetDoubleClickTime / SM_CXDOUBLECLK / SM_CYDOUBLECLK） */
struct ClickCounterConfig {
  std::uint32_t doubleClickMs = 500;
  std::int32_t doubleClickCx = 4;
  std::int32_t doubleClickCy = 4;
};

/**
 * 双击判定纯逻辑（无任何 Win32 全局状态，便于单测）：
 * - 同一按键、两次按下间隔 <= doubleClickMs；
 * - 两次按下位移满足 |dx| <= cx/2 且 |dy| <= cy/2；
 * - 且上一次按下判定为 n=1，则本次 n=2；否则 n=1（三击视为新的单击）。
 * - 时间戳使用 32 位毫秒计数（MSLLHOOKSTRUCT.time），按无符号差值计算以兼容回绕。
 */
class MouseClickCounter {
public:
  explicit MouseClickCounter(const ClickCounterConfig& config) noexcept : config_(config) {
    if (config_.doubleClickCx < 0) config_.doubleClickCx = 0;
    if (config_.doubleClickCy < 0) config_.doubleClickCy = 0;
  }

  /** 记录一次按键按下，返回点击序号 1（单击）或 2（双击） */
  int OnButtonDown(MouseTrackButton button, std::int32_t x, std::int32_t y, std::uint32_t timeMs) noexcept {
    int count = 1;
    if (hasLast_ && lastButton_ == button && lastCount_ == 1) {
      // 无符号减法天然处理 49.7 天计数回绕；时间倒退会得到极大差值从而判定为非双击
      const std::uint32_t elapsed = timeMs - lastTimeMs_;
      const std::int64_t dx = AbsDiff(x, lastX_);
      const std::int64_t dy = AbsDiff(y, lastY_);
      const bool withinTime = elapsed <= config_.doubleClickMs;
      const bool withinX = dx * 2 <= static_cast<std::int64_t>(config_.doubleClickCx);
      const bool withinY = dy * 2 <= static_cast<std::int64_t>(config_.doubleClickCy);
      if (withinTime && withinX && withinY) {
        count = 2;
      }
    }
    hasLast_ = true;
    lastButton_ = button;
    lastX_ = x;
    lastY_ = y;
    lastTimeMs_ = timeMs;
    lastCount_ = count;
    return count;
  }

  /** 清空点击序列 */
  void Reset() noexcept {
    hasLast_ = false;
    lastCount_ = 0;
  }

private:
  static std::int64_t AbsDiff(std::int32_t a, std::int32_t b) noexcept {
    const std::int64_t d = static_cast<std::int64_t>(a) - static_cast<std::int64_t>(b);
    return d < 0 ? -d : d;
  }

  ClickCounterConfig config_;
  bool hasLast_ = false;
  MouseTrackButton lastButton_ = MouseTrackButton::Left;
  std::int32_t lastX_ = 0;
  std::int32_t lastY_ = 0;
  std::uint32_t lastTimeMs_ = 0;
  int lastCount_ = 0;
};

} // namespace ztools::winhelper
