// mouse-track 双击判定纯逻辑单测（不依赖 Win32，无需桌面会话）
#include "mouse_click_counter.hpp"

#include <cstdint>
#include <cstdio>

namespace {

using ztools::winhelper::ClickCounterConfig;
using ztools::winhelper::MouseClickCounter;
using ztools::winhelper::MouseTrackButton;

int g_failures = 0;
int g_checks = 0;

void Expect(bool condition, const char* name) {
  ++g_checks;
  if (!condition) {
    ++g_failures;
    std::printf("[FAIL] %s\n", name);
  }
}

ClickCounterConfig DefaultConfig() {
  ClickCounterConfig cfg;
  cfg.doubleClickMs = 500;
  cfg.doubleClickCx = 4;  // 允许 |dx| <= 2
  cfg.doubleClickCy = 4;  // 允许 |dy| <= 2
  return cfg;
}

void TestSingleAndDouble() {
  MouseClickCounter c(DefaultConfig());
  Expect(c.OnButtonDown(MouseTrackButton::Left, 100, 100, 1000) == 1, "首次按下为单击 n=1");
  Expect(c.OnButtonDown(MouseTrackButton::Left, 101, 99, 1200) == 2, "间隔与位移均在阈值内为双击 n=2");
}

void TestTripleIsNewSingle() {
  MouseClickCounter c(DefaultConfig());
  Expect(c.OnButtonDown(MouseTrackButton::Left, 10, 10, 0) == 1, "三击序列第 1 次 n=1");
  Expect(c.OnButtonDown(MouseTrackButton::Left, 10, 10, 100) == 2, "三击序列第 2 次 n=2");
  Expect(c.OnButtonDown(MouseTrackButton::Left, 10, 10, 200) == 1, "三击序列第 3 次视为新单击 n=1");
  Expect(c.OnButtonDown(MouseTrackButton::Left, 10, 10, 300) == 2, "第 4 次与第 3 次构成新双击 n=2");
}

void TestTimeBoundary() {
  MouseClickCounter c(DefaultConfig());
  c.OnButtonDown(MouseTrackButton::Left, 0, 0, 1000);
  Expect(c.OnButtonDown(MouseTrackButton::Left, 0, 0, 1500) == 2, "间隔恰为 dblMs 仍为双击");

  MouseClickCounter c2(DefaultConfig());
  c2.OnButtonDown(MouseTrackButton::Left, 0, 0, 1000);
  Expect(c2.OnButtonDown(MouseTrackButton::Left, 0, 0, 1501) == 1, "间隔超过 dblMs 为单击");
}

void TestDistanceBoundary() {
  MouseClickCounter c(DefaultConfig());
  c.OnButtonDown(MouseTrackButton::Left, 50, 50, 0);
  Expect(c.OnButtonDown(MouseTrackButton::Left, 52, 48, 10) == 2, "位移恰为 cx/2、cy/2 仍为双击");

  MouseClickCounter c2(DefaultConfig());
  c2.OnButtonDown(MouseTrackButton::Left, 50, 50, 0);
  Expect(c2.OnButtonDown(MouseTrackButton::Left, 53, 50, 10) == 1, "水平位移超过 cx/2 为单击");

  MouseClickCounter c3(DefaultConfig());
  c3.OnButtonDown(MouseTrackButton::Left, 50, 50, 0);
  Expect(c3.OnButtonDown(MouseTrackButton::Left, 50, 47, 10) == 1, "垂直位移超过 cy/2 为单击");

  ClickCounterConfig odd = DefaultConfig();
  odd.doubleClickCx = 5;  // 5/2 = 2.5，|dx|=2 允许、|dx|=3 拒绝
  MouseClickCounter c4(odd);
  c4.OnButtonDown(MouseTrackButton::Left, 0, 0, 0);
  Expect(c4.OnButtonDown(MouseTrackButton::Left, 3, 0, 10) == 1, "奇数阈值按 cx/2 实数比较拒绝 3px");
}

void TestDifferentButtons() {
  MouseClickCounter c(DefaultConfig());
  c.OnButtonDown(MouseTrackButton::Left, 0, 0, 0);
  Expect(c.OnButtonDown(MouseTrackButton::Right, 0, 0, 50) == 1, "不同按键不构成双击");
  Expect(c.OnButtonDown(MouseTrackButton::Left, 0, 0, 100) == 1, "中间插入其他按键后左键序列重置");
  Expect(c.OnButtonDown(MouseTrackButton::Left, 0, 0, 150) == 2, "重置后左键可再次双击");

  MouseClickCounter m(DefaultConfig());
  m.OnButtonDown(MouseTrackButton::Middle, 7, 7, 0);
  Expect(m.OnButtonDown(MouseTrackButton::Middle, 7, 7, 100) == 2, "中键双击 n=2");
  MouseClickCounter r(DefaultConfig());
  r.OnButtonDown(MouseTrackButton::Right, 7, 7, 0);
  Expect(r.OnButtonDown(MouseTrackButton::Right, 7, 7, 100) == 2, "右键双击 n=2");
}

void TestTickWrapAndBackwards() {
  MouseClickCounter c(DefaultConfig());
  c.OnButtonDown(MouseTrackButton::Left, 0, 0, 0xFFFFFF00u);
  Expect(c.OnButtonDown(MouseTrackButton::Left, 0, 0, 0x00000010u) == 2, "32 位毫秒计数回绕时按真实间隔判定");

  MouseClickCounter c2(DefaultConfig());
  c2.OnButtonDown(MouseTrackButton::Left, 0, 0, 5000);
  Expect(c2.OnButtonDown(MouseTrackButton::Left, 0, 0, 4900) == 1, "时间倒退不判定为双击");
}

void TestExtremeCoordinates() {
  MouseClickCounter c(DefaultConfig());
  c.OnButtonDown(MouseTrackButton::Left, INT32_MIN, INT32_MIN, 0);
  Expect(c.OnButtonDown(MouseTrackButton::Left, INT32_MAX, INT32_MAX, 10) == 1, "极端坐标差值不溢出且判定为单击");
}

void TestResetAndNegativeConfig() {
  MouseClickCounter c(DefaultConfig());
  c.OnButtonDown(MouseTrackButton::Left, 0, 0, 0);
  c.Reset();
  Expect(c.OnButtonDown(MouseTrackButton::Left, 0, 0, 10) == 1, "Reset 后重新计为单击");

  ClickCounterConfig neg = DefaultConfig();
  neg.doubleClickCx = -10;
  neg.doubleClickCy = -10;
  MouseClickCounter c2(neg);
  c2.OnButtonDown(MouseTrackButton::Left, 0, 0, 0);
  Expect(c2.OnButtonDown(MouseTrackButton::Left, 0, 0, 10) == 2, "负阈值钳制为 0 时同点仍可双击");
  MouseClickCounter c3(neg);
  c3.OnButtonDown(MouseTrackButton::Left, 0, 0, 0);
  Expect(c3.OnButtonDown(MouseTrackButton::Left, 1, 0, 10) == 1, "负阈值钳制为 0 时任何位移均为单击");
}

} // namespace

int main() {
  TestSingleAndDouble();
  TestTripleIsNewSingle();
  TestTimeBoundary();
  TestDistanceBoundary();
  TestDifferentButtons();
  TestTickWrapAndBackwards();
  TestExtremeCoordinates();
  TestResetAndNegativeConfig();
  std::printf("mouse_click_counter_test: %d checks, %d failures\n", g_checks, g_failures);
  return g_failures == 0 ? 0 : 1;
}
