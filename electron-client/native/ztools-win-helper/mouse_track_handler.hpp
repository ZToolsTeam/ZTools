#pragma once

#include "win_utf8.hpp"
#include "window_target_handler.hpp"
#include "mouse_click_counter.hpp"

#include <dwmapi.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace ztools::winhelper {

namespace mouse_track_detail {

/** 配置首行最大字节数（不含换行） */
constexpr size_t kMaxConfigLineBytes = 4096;
/** 钩子事件队列容量上限（预分配，钩子回调内绝不触发内存分配） */
constexpr size_t kQueueCapacity = 4096;
/** 钩子线程启动等待超时 */
constexpr DWORD kHookStartupTimeoutMs = 3000;
/** 窗口目标矩形定期刷新 / 存活检查间隔 */
constexpr std::chrono::milliseconds kWindowRefreshInterval{100};
/** 写出线程空闲时的最长等待（保证窗口存活检查与停止响应） */
constexpr DWORD kIdleWaitMs = 100;
/** 坐标绝对值与尺寸上限，防止异常配置导致数值溢出 */
constexpr double kMaxCoordinate = 1000000.0;

enum class RawKind : std::uint8_t { Move, Down, Up };

/** 钩子线程采集的原始事件（物理像素坐标） */
struct RawEvent {
  RawKind kind = RawKind::Move;
  MouseTrackButton button = MouseTrackButton::Left;
  LONG x = 0;
  LONG y = 0;
  DWORD timeMs = 0;
};

/** 目标矩形（物理像素、虚拟屏幕坐标系） */
struct TrackRect {
  LONG x = 0;
  LONG y = 0;
  LONG width = 0;
  LONG height = 0;
};

struct MouseTrackConfig {
  bool isWindow = false;
  HWND hwnd = nullptr;
  TrackRect rect;
  int moveHz = 60;
};

/** 钩子线程、stdin 监听线程与写出线程共享的状态 */
struct MouseTrackShared {
  SRWLOCK lock = SRWLOCK_INIT;
  CONDITION_VARIABLE cv = CONDITION_VARIABLE_INIT;
  std::vector<RawEvent> queue;      // 受 lock 保护
  bool stopRequested = false;       // 受 lock 保护
  DWORD hookThreadId = 0;           // 受 lock 保护（与 stopRequested 同锁，消除启动竞态）
  bool hookReady = false;           // 受 lock 保护
  bool hookOk = false;              // 受 lock 保护
  DWORD hookError = ERROR_SUCCESS;  // 受 lock 保护
  size_t droppedEvents = 0;         // 受 lock 保护：队列满时丢弃的事件数
  std::atomic<bool> locationDirty{false};
  HWND targetHwnd = nullptr;        // 初始化后只读
};

/** 低级钩子与 WinEvent 回调无法携带上下文，只能经由进程内唯一指针访问共享状态 */
inline std::atomic<MouseTrackShared*> g_activeShared{nullptr};

/** 钩子回调内调用：仅入队并唤醒写出线程，不分配内存、不抛异常 */
inline void EnqueueRawEvent(MouseTrackShared& shared, const RawEvent& ev) noexcept {
  AcquireSRWLockExclusive(&shared.lock);
  if (ev.kind == RawKind::Move && !shared.queue.empty() && shared.queue.back().kind == RawKind::Move) {
    // 连续 move 只保留最新位置
    shared.queue.back() = ev;
  } else if (shared.queue.size() < kQueueCapacity) {
    shared.queue.push_back(ev);
  } else {
    ++shared.droppedEvents;
  }
  ReleaseSRWLockExclusive(&shared.lock);
  WakeConditionVariable(&shared.cv);
}

/** 请求停止：唤醒写出线程并让钩子线程退出消息循环 */
inline void RequestStop(MouseTrackShared& shared) noexcept {
  DWORD tid = 0;
  AcquireSRWLockExclusive(&shared.lock);
  shared.stopRequested = true;
  tid = shared.hookThreadId;
  ReleaseSRWLockExclusive(&shared.lock);
  WakeAllConditionVariable(&shared.cv);
  if (tid != 0) PostThreadMessageW(tid, WM_QUIT, 0, 0);
}

/** 将鼠标消息归类为追踪事件；滚轮、X 键等返回 false */
inline bool ClassifyMouseMessage(WPARAM message, RawEvent& ev) noexcept {
  switch (message) {
    case WM_MOUSEMOVE: ev.kind = RawKind::Move; return true;
    case WM_LBUTTONDOWN: ev.kind = RawKind::Down; ev.button = MouseTrackButton::Left; return true;
    case WM_LBUTTONUP: ev.kind = RawKind::Up; ev.button = MouseTrackButton::Left; return true;
    case WM_RBUTTONDOWN: ev.kind = RawKind::Down; ev.button = MouseTrackButton::Right; return true;
    case WM_RBUTTONUP: ev.kind = RawKind::Up; ev.button = MouseTrackButton::Right; return true;
    case WM_MBUTTONDOWN: ev.kind = RawKind::Down; ev.button = MouseTrackButton::Middle; return true;
    case WM_MBUTTONUP: ev.kind = RawKind::Up; ev.button = MouseTrackButton::Middle; return true;
    default: return false;
  }
}

/** 低级鼠标钩子：被动监听，永远 CallNextHookEx，绝不吞事件，也不过滤注入事件 */
inline LRESULT CALLBACK MouseTrackHookProc(int code, WPARAM wParam, LPARAM lParam) {
  if (code == HC_ACTION && lParam != 0) {
    MouseTrackShared* shared = g_activeShared.load(std::memory_order_acquire);
    if (shared != nullptr) {
      RawEvent ev{};
      if (ClassifyMouseMessage(wParam, ev)) {
        const auto* info = reinterpret_cast<const MSLLHOOKSTRUCT*>(lParam);
        ev.x = info->pt.x;
        ev.y = info->pt.y;
        ev.timeMs = info->time;
        EnqueueRawEvent(*shared, ev);
      }
    }
  }
  return CallNextHookEx(nullptr, code, wParam, lParam);
}

/** 目标窗口位置/尺寸变化通知：仅置脏标记，由写出线程刷新矩形 */
inline void CALLBACK MouseTrackWinEventProc(
  HWINEVENTHOOK /*hook*/, DWORD /*event*/, HWND hwnd, LONG idObject, LONG idChild,
  DWORD /*eventThread*/, DWORD /*eventTimeMs*/
) {
  if (idObject != OBJID_WINDOW || idChild != CHILDID_SELF) return;
  MouseTrackShared* shared = g_activeShared.load(std::memory_order_acquire);
  if (shared != nullptr && hwnd == shared->targetHwnd) {
    shared->locationDirty.store(true, std::memory_order_release);
    WakeConditionVariable(&shared->cv);
  }
}

/** 钩子线程：安装 WH_MOUSE_LL（及可选 WinEvent）后进入消息循环，收到 WM_QUIT 后卸载 */
inline void HookThreadMain(std::shared_ptr<MouseTrackShared> shared) {
  MSG msg{};
  // 先创建线程消息队列，确保 PostThreadMessage(WM_QUIT) 不会丢失
  PeekMessageW(&msg, nullptr, WM_USER, WM_USER, PM_NOREMOVE);
  const DWORD selfTid = GetCurrentThreadId();
  g_activeShared.store(shared.get(), std::memory_order_release);

  HHOOK mouseHook = SetWindowsHookExW(WH_MOUSE_LL, MouseTrackHookProc, GetModuleHandleW(nullptr), 0);
  if (mouseHook == nullptr) {
    const DWORD err = GetLastError();
    g_activeShared.store(nullptr, std::memory_order_release);
    AcquireSRWLockExclusive(&shared->lock);
    shared->hookError = err;
    shared->hookOk = false;
    shared->hookReady = true;
    ReleaseSRWLockExclusive(&shared->lock);
    WakeAllConditionVariable(&shared->cv);
    return;
  }

  HWINEVENTHOOK winEventHook = nullptr;
  if (shared->targetHwnd != nullptr) {
    DWORD targetPid = 0;
    const DWORD targetTid = GetWindowThreadProcessId(shared->targetHwnd, &targetPid);
    if (targetTid != 0) {
      // 仅订阅目标窗口所属进程/线程；失败不致命，写出线程仍有 100ms 定期刷新兜底
      winEventHook = SetWinEventHook(
        EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE,
        nullptr, MouseTrackWinEventProc, targetPid, targetTid,
        WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS
      );
    }
  }

  bool alreadyStopped = false;
  AcquireSRWLockExclusive(&shared->lock);
  shared->hookThreadId = selfTid;
  shared->hookOk = true;
  shared->hookReady = true;
  alreadyStopped = shared->stopRequested;
  ReleaseSRWLockExclusive(&shared->lock);
  WakeAllConditionVariable(&shared->cv);

  if (!alreadyStopped) {
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }
  }

  if (winEventHook != nullptr) UnhookWinEvent(winEventHook);
  UnhookWindowsHookEx(mouseHook);
  g_activeShared.store(nullptr, std::memory_order_release);
  AcquireSRWLockExclusive(&shared->lock);
  shared->hookThreadId = 0;
  ReleaseSRWLockExclusive(&shared->lock);
}

/** 读取 stdin 第一行配置（缓冲读取到 '\n'，上限 4096 字节；换行之后的字节被丢弃） */
inline bool ReadConfigLine(std::string& line, std::string& errorMessage) {
  line.clear();
  HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
  if (hIn == nullptr || hIn == INVALID_HANDLE_VALUE) {
    errorMessage = "stdin is not available";
    return false;
  }
  char buffer[512];
  bool gotNewline = false;
  while (!gotNewline) {
    DWORD bytesRead = 0;
    if (!ReadFile(hIn, buffer, static_cast<DWORD>(sizeof(buffer)), &bytesRead, nullptr)) {
      const DWORD err = GetLastError();
      if (err == ERROR_BROKEN_PIPE || err == ERROR_HANDLE_EOF) break;
      errorMessage = "failed to read stdin (Win32=" + std::to_string(err) + ")";
      return false;
    }
    if (bytesRead == 0) break;
    std::string_view chunk(buffer, bytesRead);
    const size_t newlinePos = chunk.find('\n');
    if (newlinePos != std::string_view::npos) {
      chunk = chunk.substr(0, newlinePos);
      gotNewline = true;
    }
    if (line.size() + chunk.size() > kMaxConfigLineBytes) {
      errorMessage = "config line exceeds 4096 bytes";
      return false;
    }
    line.append(chunk.data(), chunk.size());
  }
  // 跳过可能存在的 UTF-8 BOM
  if (line.size() >= 3 &&
      static_cast<unsigned char>(line[0]) == 0xEF &&
      static_cast<unsigned char>(line[1]) == 0xBB &&
      static_cast<unsigned char>(line[2]) == 0xBF) {
    line.erase(0, 3);
  }
  line = TrimUtf8(line);
  if (line.empty()) {
    errorMessage = "missing JSON config line on stdin";
    return false;
  }
  return true;
}

/** 读取有限数值字段，转换为四舍五入后的整数像素 */
inline bool ReadPixelField(const JsonValue& obj, const char* key, LONG& out) {
  const JsonValue* node = obj.find(key);
  if (node == nullptr || !node->is_number()) return false;
  const double value = node->is_integer ? static_cast<double>(node->int_val) : node->num_val;
  if (!std::isfinite(value) || value < -kMaxCoordinate || value > kMaxCoordinate) return false;
  out = static_cast<LONG>(std::llround(value));
  return true;
}

/** 获取窗口物理像素边界：优先 DWM 扩展边框（不含阴影），失败回退 GetWindowRect */
inline bool QueryWindowRect(HWND hwnd, TrackRect& out) {
  RECT rc{};
  bool ok = SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &rc, static_cast<DWORD>(sizeof(rc))));
  if (!ok || rc.right <= rc.left || rc.bottom <= rc.top) {
    ok = GetWindowRect(hwnd, &rc) != FALSE;
  }
  if (!ok || rc.right <= rc.left || rc.bottom <= rc.top) return false;
  out.x = rc.left;
  out.y = rc.top;
  out.width = rc.right - rc.left;
  out.height = rc.bottom - rc.top;
  return true;
}

/**
 * 解析并校验配置；失败时写入错误码与说明并返回 false。
 * 错误码：MOUSE_TRACK_INVALID_REQUEST / MOUSE_TRACK_WINDOW_NOT_FOUND
 */
inline bool ParseMouseTrackConfig(
  const std::string& line, MouseTrackConfig& cfg, std::string& errorCode, std::string& errorMessage
) {
  errorCode = "MOUSE_TRACK_INVALID_REQUEST";
  JsonValue doc;
  std::string parseErr;
  if (!JsonValue::Parse(line, doc, parseErr) || !doc.is_object()) {
    errorMessage = "invalid JSON config: " + (parseErr.empty() ? std::string("expected JSON object") : parseErr);
    return false;
  }

  if (const JsonValue* hzNode = doc.find("moveHz"); hzNode != nullptr) {
    if (!hzNode->is_number()) {
      errorMessage = "moveHz must be a number";
      return false;
    }
    const double hz = hzNode->is_integer ? static_cast<double>(hzNode->int_val) : hzNode->num_val;
    if (!std::isfinite(hz)) {
      errorMessage = "moveHz must be finite";
      return false;
    }
    const double clamped = hz < 15.0 ? 15.0 : (hz > 120.0 ? 120.0 : hz);
    cfg.moveHz = static_cast<int>(std::lround(clamped));
  }

  const JsonValue* target = doc.find("target");
  if (target == nullptr || !target->is_object()) {
    errorMessage = "target must be an object";
    return false;
  }
  const JsonValue* kind = target->find("kind");
  if (kind == nullptr || !kind->is_string()) {
    errorMessage = "target.kind must be \"screen\" or \"window\"";
    return false;
  }

  if (kind->str_val == "screen") {
    const JsonValue* rect = target->find("rect");
    if (rect == nullptr || !rect->is_object()) {
      errorMessage = "target.rect must be an object";
      return false;
    }
    TrackRect r;
    if (!ReadPixelField(*rect, "x", r.x) || !ReadPixelField(*rect, "y", r.y) ||
        !ReadPixelField(*rect, "width", r.width) || !ReadPixelField(*rect, "height", r.height)) {
      errorMessage = "target.rect.x/y/width/height must be finite numbers";
      return false;
    }
    if (r.width < 1 || r.height < 1) {
      errorMessage = "target.rect.width/height must be >= 1";
      return false;
    }
    cfg.isWindow = false;
    cfg.rect = r;
    return true;
  }

  if (kind->str_val == "window") {
    const JsonValue* hwndNode = target->find("hwnd");
    if (hwndNode == nullptr || !hwndNode->is_number() || !hwndNode->is_integer || hwndNode->int_val <= 0) {
      errorMessage = "target.hwnd must be a positive integer";
      return false;
    }
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(hwndNode->int_val));
    if (!IsWindow(hwnd)) {
      errorCode = "MOUSE_TRACK_WINDOW_NOT_FOUND";
      errorMessage = "target window does not exist";
      return false;
    }
    TrackRect r;
    if (!QueryWindowRect(hwnd, r)) {
      errorCode = "MOUSE_TRACK_WINDOW_NOT_FOUND";
      errorMessage = "failed to resolve target window bounds";
      return false;
    }
    cfg.isWindow = true;
    cfg.hwnd = hwnd;
    cfg.rect = r;
    return true;
  }

  errorMessage = "target.kind must be \"screen\" or \"window\"";
  return false;
}

/** 将物理像素坐标归一化到 [0,1]（消除 -0.0） */
inline double NormalizeAxis(LONG value, LONG origin, LONG size) {
  const double v = (static_cast<double>(value) - static_cast<double>(origin)) / static_cast<double>(size);
  if (!(v > 0.0)) return 0.0;
  if (v > 1.0) return 1.0;
  return v;
}

/** 光标是否位于目标矩形内（右/下边界开区间） */
inline bool IsInsideRect(LONG x, LONG y, const TrackRect& r) {
  const LONGLONG right = static_cast<LONGLONG>(r.x) + r.width;
  const LONGLONG bottom = static_cast<LONGLONG>(r.y) + r.height;
  return x >= r.x && y >= r.y && static_cast<LONGLONG>(x) < right && static_cast<LONGLONG>(y) < bottom;
}

inline const char* ButtonCode(MouseTrackButton button) {
  switch (button) {
    case MouseTrackButton::Right: return "r";
    case MouseTrackButton::Middle: return "m";
    default: return "l";
  }
}

/** stdout 行写出器：直接 WriteFile 无缓冲写出（等价于逐行 flush），失败即视为管道断开 */
class LineWriter {
public:
  LineWriter() : out_(GetStdHandle(STD_OUTPUT_HANDLE)) {}

  bool Write(const char* data, size_t length) {
    if (out_ == nullptr || out_ == INVALID_HANDLE_VALUE) return false;
    while (length > 0) {
      DWORD written = 0;
      const DWORD chunk = static_cast<DWORD>(length > 65536 ? 65536 : length);
      if (!WriteFile(out_, data, chunk, &written, nullptr) || written == 0) return false;
      data += written;
      length -= written;
    }
    return true;
  }

private:
  HANDLE out_;
};

/** 格式化一行 NDJSON（单行恒远小于 512 字节） */
inline int FormatPointerLine(
  char* buf, size_t size, const char* type, const char* button, int count,
  const RawEvent& ev, const TrackRect& rect
) {
  const double nx = NormalizeAxis(ev.x, rect.x, rect.width);
  const double ny = NormalizeAxis(ev.y, rect.y, rect.height);
  const int inside = IsInsideRect(ev.x, ev.y, rect) ? 1 : 0;
  if (button == nullptr) {
    return std::snprintf(buf, size, "{\"t\":\"%s\",\"x\":%.5f,\"y\":%.5f,\"in\":%d}\n", type, nx, ny, inside);
  }
  if (count > 0) {
    return std::snprintf(buf, size, "{\"t\":\"%s\",\"b\":\"%s\",\"n\":%d,\"x\":%.5f,\"y\":%.5f,\"in\":%d}\n",
                         type, button, count, nx, ny, inside);
  }
  return std::snprintf(buf, size, "{\"t\":\"%s\",\"b\":\"%s\",\"x\":%.5f,\"y\":%.5f,\"in\":%d}\n",
                       type, button, nx, ny, inside);
}

} // namespace mouse_track_detail

/**
 * 录屏鼠标特效常驻流式子命令 mouse-track：
 * - stdin 第一行：{"target":{"kind":"screen","rect":{...}}|{"kind":"window","hwnd":N},"moveHz":60}
 * - 之后 stdin 作为生命周期管道，EOF / 断开即卸载钩子并以 0 退出；
 * - stdout NDJSON：ready / move / down / up / gone（详见共享契约）。
 * 注意：必须在 main 读取全部 stdin 之前分流调用。
 */
inline int HandleMouseTrackSubcommand() {
  using namespace mouse_track_detail;
  using Clock = std::chrono::steady_clock;

  // 保证 MSLLHOOKSTRUCT.pt 与 DWM 矩形同为物理像素
  window_target_detail::EnablePerMonitorV2DpiAwareness();

  std::string line;
  std::string readErr;
  if (!ReadConfigLine(line, readErr)) {
    return EmitError("MOUSE_TRACK_INVALID_REQUEST", readErr);
  }

  MouseTrackConfig cfg;
  std::string errorCode;
  std::string errorMessage;
  if (!ParseMouseTrackConfig(line, cfg, errorCode, errorMessage)) {
    return EmitError(errorCode, errorMessage);
  }

  // 共享状态由 shared_ptr 持有：stdin 监听线程分离运行，需在进程退出前保持有效
  auto shared = std::make_shared<MouseTrackShared>();
  shared->queue.reserve(kQueueCapacity);
  shared->targetHwnd = cfg.isWindow ? cfg.hwnd : nullptr;

  std::thread hookThread(HookThreadMain, shared);
  bool hookReady = false;
  bool hookOk = false;
  DWORD hookError = ERROR_SUCCESS;
  {
    const auto deadline = Clock::now() + std::chrono::milliseconds(kHookStartupTimeoutMs);
    AcquireSRWLockExclusive(&shared->lock);
    while (!shared->hookReady) {
      const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - Clock::now()).count();
      if (remaining <= 0) break;
      if (!SleepConditionVariableSRW(&shared->cv, &shared->lock, static_cast<DWORD>(remaining), 0) &&
          GetLastError() == ERROR_TIMEOUT) {
        break;
      }
    }
    hookReady = shared->hookReady;
    hookOk = shared->hookOk;
    hookError = shared->hookError;
    ReleaseSRWLockExclusive(&shared->lock);
  }
  if (!hookReady || !hookOk) {
    RequestStop(*shared);
    hookThread.join();
    const std::string detail = !hookReady
      ? std::string("mouse hook startup timed out")
      : "SetWindowsHookExW(WH_MOUSE_LL) failed (Win32=" + std::to_string(hookError) + ")";
    return EmitError("MOUSE_TRACK_HOOK_FAILED", detail);
  }

  // 此后全部经 WriteFile 直写，先清空 CRT 缓冲避免交错
  std::fflush(stdout);
  LineWriter writer;
  char buf[512];
  bool alive = true;

  const UINT dblMs = GetDoubleClickTime();
  {
    const int n = std::snprintf(buf, sizeof(buf), "{\"t\":\"ready\",\"dblMs\":%u}\n", dblMs);
    alive = n > 0 && writer.Write(buf, static_cast<size_t>(n));
  }

  // stdin 生命周期监听：读到 EOF / 错误即请求停止（线程分离，进程退出时由系统回收）
  if (alive) {
    std::thread([shared]() {
      HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
      char drain[256];
      DWORD bytesRead = 0;
      while (hIn != nullptr && hIn != INVALID_HANDLE_VALUE &&
             ReadFile(hIn, drain, static_cast<DWORD>(sizeof(drain)), &bytesRead, nullptr) && bytesRead > 0) {
        // 配置行之后的输入无意义，直接丢弃
      }
      RequestStop(*shared);
    }).detach();
  }

  ClickCounterConfig clickCfg;
  clickCfg.doubleClickMs = dblMs;
  clickCfg.doubleClickCx = GetSystemMetrics(SM_CXDOUBLECLK);
  clickCfg.doubleClickCy = GetSystemMetrics(SM_CYDOUBLECLK);
  MouseClickCounter clickCounter(clickCfg);

  const auto moveInterval = std::chrono::duration_cast<Clock::duration>(
    std::chrono::duration<double, std::milli>(1000.0 / static_cast<double>(cfg.moveHz))
  );
  TrackRect rect = cfg.rect;
  auto lastRefresh = Clock::now();
  auto lastMoveEmit = Clock::now() - moveInterval;
  bool hasPendingMove = false;
  RawEvent pendingMove{};
  std::string lastMoveLine;
  std::vector<RawEvent> batch;
  batch.reserve(kQueueCapacity);

  // 输出合并后的 move（与上一条完全相同则跳过）
  auto emitPendingMove = [&]() -> bool {
    hasPendingMove = false;
    const int n = FormatPointerLine(buf, sizeof(buf), "move", nullptr, 0, pendingMove, rect);
    if (n <= 0 || static_cast<size_t>(n) >= sizeof(buf)) return true;
    std::string_view current(buf, static_cast<size_t>(n));
    if (current == lastMoveLine) return true;
    lastMoveEmit = Clock::now();
    lastMoveLine.assign(current.data(), current.size());
    return writer.Write(buf, static_cast<size_t>(n));
  };

  while (alive) {
    bool stop = false;
    {
      DWORD waitMs = kIdleWaitMs;
      if (hasPendingMove) {
        const auto remaining = lastMoveEmit + moveInterval - Clock::now();
        const auto remainingMs = std::chrono::ceil<std::chrono::milliseconds>(remaining).count();
        if (remainingMs <= 0) {
          waitMs = 0;
        } else if (remainingMs < static_cast<long long>(kIdleWaitMs)) {
          waitMs = static_cast<DWORD>(remainingMs);
        }
      }
      AcquireSRWLockExclusive(&shared->lock);
      if (shared->queue.empty() && !shared->stopRequested && waitMs > 0 &&
          !shared->locationDirty.load(std::memory_order_acquire)) {
        SleepConditionVariableSRW(&shared->cv, &shared->lock, waitMs, 0);
      }
      batch.swap(shared->queue);
      stop = shared->stopRequested;
      ReleaseSRWLockExclusive(&shared->lock);
    }
    if (stop) break;

    // 窗口目标：收到位置变化通知或距上次刷新超过 100ms 时刷新矩形并检查存活
    if (cfg.isWindow) {
      const auto now = Clock::now();
      const bool dirty = shared->locationDirty.exchange(false, std::memory_order_acq_rel);
      if (dirty || now - lastRefresh >= kWindowRefreshInterval) {
        lastRefresh = now;
        if (!IsWindow(cfg.hwnd)) {
          static constexpr char kGone[] = "{\"t\":\"gone\"}\n";
          writer.Write(kGone, sizeof(kGone) - 1);
          break;
        }
        TrackRect latest;
        if (QueryWindowRect(cfg.hwnd, latest)) {
          rect = latest;
        }
      }
    }

    for (const RawEvent& ev : batch) {
      if (!alive) break;
      if (ev.kind == RawKind::Move) {
        pendingMove = ev;
        hasPendingMove = true;
        continue;
      }
      // down/up 之前先冲刷待发 move，保证事件顺序
      if (hasPendingMove && !emitPendingMove()) {
        alive = false;
        break;
      }
      int count = 0;
      const char* type = "up";
      if (ev.kind == RawKind::Down) {
        type = "down";
        count = clickCounter.OnButtonDown(ev.button, static_cast<std::int32_t>(ev.x),
                                          static_cast<std::int32_t>(ev.y), static_cast<std::uint32_t>(ev.timeMs));
      }
      const int n = FormatPointerLine(buf, sizeof(buf), type, ButtonCode(ev.button), count, ev, rect);
      if (n > 0 && static_cast<size_t>(n) < sizeof(buf) && !writer.Write(buf, static_cast<size_t>(n))) {
        alive = false;
      }
    }
    batch.clear();
    if (!alive) break;

    if (hasPendingMove && Clock::now() - lastMoveEmit >= moveInterval) {
      if (!emitPendingMove()) break;
    }
  }

  // 卸载钩子并回收钩子线程；stdout 断开或 stdin EOF 均视为正常结束
  RequestStop(*shared);
  hookThread.join();
  return 0;
}

} // namespace ztools::winhelper
