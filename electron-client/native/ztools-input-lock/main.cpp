#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <io.h>
#include <fcntl.h>

#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>

namespace {

constexpr int kReasonNone = 0;
constexpr int kReasonTimer = 1;
constexpr int kReasonEmergency = 2;
constexpr int kReasonManual = 3;
constexpr int kReasonConnectionLost = 4;

constexpr uint32_t kModLCtrl  = 1u << 0;
constexpr uint32_t kModRCtrl  = 1u << 1;
constexpr uint32_t kModLAlt   = 1u << 2;
constexpr uint32_t kModRAlt   = 1u << 3;
constexpr uint32_t kModLShift = 1u << 4;
constexpr uint32_t kModRShift = 1u << 5;

std::atomic<int> g_unlockReason{kReasonNone};
std::atomic<uint64_t> g_blockedEvents{0};
std::atomic<uint64_t> g_lastHeartbeatTick{0};
std::atomic<uint32_t> g_modMask{0};
std::atomic<DWORD> g_mainThreadId{0};
std::mutex g_stdoutMutex;

void RequestUnlock(int reason) {
  int expected = kReasonNone;
  if (g_unlockReason.compare_exchange_strong(expected, reason)) {
    DWORD tid = g_mainThreadId.load(std::memory_order_acquire);
    if (tid != 0) {
      PostThreadMessageW(tid, WM_QUIT, 0, 0);
    }
  }
}

const char* ReasonToString(int reason) {
  switch (reason) {
    case kReasonTimer: return "timer";
    case kReasonEmergency: return "emergency";
    case kReasonManual: return "manual";
    case kReasonConnectionLost: return "connection_lost";
    default: return "manual";
  }
}

void EmitEvent(const char* eventName, int remainingSeconds, uint64_t blockedEvents, const char* reason) {
  char buf[256];
  int len = std::snprintf(
    buf, sizeof(buf),
    "{\"version\":1,\"event\":\"%s\",\"remainingSeconds\":%d,\"blockedEvents\":%llu,\"reason\":\"%s\"}\n",
    eventName,
    remainingSeconds,
    static_cast<unsigned long long>(blockedEvents),
    reason
  );
  if (len <= 0) return;
  std::lock_guard<std::mutex> lock(g_stdoutMutex);
  std::fwrite(buf, 1, static_cast<size_t>(len), stdout);
  std::fflush(stdout);
}

void EmitError(const char* code) {
  char buf[160];
  int len = std::snprintf(buf, sizeof(buf), "{\"version\":1,\"event\":\"error\",\"code\":\"%s\"}\n", code);
  if (len <= 0) return;
  std::lock_guard<std::mutex> lock(g_stdoutMutex);
  std::fwrite(buf, 1, static_cast<size_t>(len), stdout);
  std::fflush(stdout);
}

uint32_t ModifierBitForVk(DWORD vk) {
  switch (vk) {
    case VK_LCONTROL: return kModLCtrl;
    case VK_RCONTROL: return kModRCtrl;
    case VK_CONTROL:  return kModLCtrl;
    case VK_LMENU:    return kModLAlt;
    case VK_RMENU:    return kModRAlt;
    case VK_MENU:     return kModLAlt;
    case VK_LSHIFT:   return kModLShift;
    case VK_RSHIFT:   return kModRShift;
    case VK_SHIFT:    return kModLShift;
    default:          return 0;
  }
}

bool IsModifierVk(DWORD vk) {
  return ModifierBitForVk(vk) != 0 || vk == VK_LWIN || vk == VK_RWIN;
}

/** 底层键盘钩子：极简原子判定，严禁 I/O 或阻塞，支持 Ctrl+Alt+Shift+U 本地紧急安全解锁 */
LRESULT CALLBACK LowLevelKeyboardProc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode < 0 || g_unlockReason.load(std::memory_order_relaxed) != kReasonNone) {
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }

  const auto* kb = reinterpret_cast<const KBDLLHOOKSTRUCT*>(lParam);
  const bool isDown = (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN);
  const bool isUp = (wParam == WM_KEYUP || wParam == WM_SYSKEYUP);
  const DWORD vk = kb->vkCode;

  const uint32_t modBit = ModifierBitForVk(vk);
  if (modBit != 0) {
    if (isDown) {
      g_modMask.fetch_or(modBit, std::memory_order_relaxed);
    } else if (isUp) {
      g_modMask.fetch_and(~modBit, std::memory_order_relaxed);
    }
  }

  // 检查本地紧急解锁组合键：Ctrl + Alt + Shift + U
  if (isDown && vk == 'U') {
    const uint32_t mask = g_modMask.load(std::memory_order_relaxed);
    const bool ctrlHeld = ((mask & (kModLCtrl | kModRCtrl)) != 0) || ((GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0);
    const bool altHeld = ((mask & (kModLAlt | kModRAlt)) != 0) || ((GetAsyncKeyState(VK_MENU) & 0x8000) != 0);
    const bool shiftHeld = ((mask & (kModLShift | kModRShift)) != 0) || ((GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0);
    if (ctrlHeld && altHeld && shiftHeld) {
      RequestUnlock(kReasonEmergency);
      return 1;
    }
  }

  // 放行修饰键抬起事件，避免解锁后系统修饰键处于粘滞按下态
  if (isUp && IsModifierVk(vk)) {
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }

  g_blockedEvents.fetch_add(1, std::memory_order_relaxed);
  return 1;
}

/** 底层鼠标钩子：拦截点击与滚轮，放行光标移动避免卡死桌面指针 */
LRESULT CALLBACK LowLevelMouseProc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode < 0 || g_unlockReason.load(std::memory_order_relaxed) != kReasonNone) {
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }
  if (wParam == WM_MOUSEMOVE) {
    return CallNextHookEx(nullptr, nCode, wParam, lParam);
  }
  g_blockedEvents.fetch_add(1, std::memory_order_relaxed);
  return 1;
}

/** 独立后台线程读取宿主 stdin 心跳与解锁指令（H\n 刷新心跳，U\n 主动解锁，EOF 立即失联解锁） */
void StdinControlThread(HANDLE hStdin) {
  char buf[64];
  DWORD bytesRead = 0;
  while (ReadFile(hStdin, buf, static_cast<DWORD>(sizeof(buf)), &bytesRead, nullptr)) {
    if (bytesRead == 0) {
      break;
    }
    for (DWORD i = 0; i < bytesRead; ++i) {
      char c = buf[i];
      if (c == 'H' || c == 'h') {
        g_lastHeartbeatTick.store(GetTickCount64(), std::memory_order_release);
      } else if (c == 'U' || c == 'u') {
        RequestUnlock(kReasonManual);
        return;
      }
    }
  }
  RequestUnlock(kReasonConnectionLost);
}

bool ParseIntStrict(const char* text, int& outValue) {
  if (!text || text[0] == '\0') return false;
  char* endPtr = nullptr;
  long val = std::strtol(text, &endPtr, 10);
  if (!endPtr || *endPtr != '\0') return false;
  if (val < 0 || val > 1000000) return false;
  outValue = static_cast<int>(val);
  return true;
}

} // namespace

int main(int argc, char* argv[]) {
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  _setmode(_fileno(stderr), _O_BINARY);

  if (argc != 4 || std::strcmp(argv[1], "--lock") != 0) {
    EmitError("INVALID_REQUEST");
    return 1;
  }

  int durationSeconds = 0;
  int lockPointerFlag = 0;
  if (!ParseIntStrict(argv[2], durationSeconds) || durationSeconds < 1 || durationSeconds > 300 ||
      !ParseIntStrict(argv[3], lockPointerFlag) || (lockPointerFlag != 0 && lockPointerFlag != 1)) {
    EmitError("INVALID_REQUEST");
    return 1;
  }

  HANDLE hStdin = GetStdHandle(STD_INPUT_HANDLE);
  if (hStdin == nullptr || hStdin == INVALID_HANDLE_VALUE) {
    EmitError("OWNER_PIPE_REQUIRED");
    return 1;
  }

  g_mainThreadId.store(GetCurrentThreadId(), std::memory_order_release);

  // 强制创建当前线程 Win32 消息队列，防止后台线程在消息循环启动前调用 PostThreadMessageW 丢失
  MSG initMsg{};
  PeekMessageW(&initMsg, nullptr, WM_USER, WM_USER, PM_NOREMOVE);

  HINSTANCE hInstance = GetModuleHandleW(nullptr);
  HHOOK kbHook = SetWindowsHookExW(WH_KEYBOARD_LL, LowLevelKeyboardProc, hInstance, 0);
  if (!kbHook) {
    EmitError("INPUT_FILTER_UNAVAILABLE");
    return 1;
  }

  HHOOK mouseHook = nullptr;
  if (lockPointerFlag == 1) {
    mouseHook = SetWindowsHookExW(WH_MOUSE_LL, LowLevelMouseProc, hInstance, 0);
    if (!mouseHook) {
      UnhookWindowsHookEx(kbHook);
      EmitError("INPUT_FILTER_UNAVAILABLE");
      return 1;
    }
  }

  const ULONGLONG startTick = GetTickCount64();
  const ULONGLONG deadlineTick = startTick + static_cast<ULONGLONG>(durationSeconds) * 1000ULL;
  g_lastHeartbeatTick.store(startTick, std::memory_order_release);

  std::thread stdinThread(StdinControlThread, hStdin);
  stdinThread.detach();

  EmitEvent("locked", durationSeconds, 0, "");

  UINT_PTR timerId = SetTimer(nullptr, 0, 250, nullptr);
  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    if (msg.message == WM_TIMER) {
      const ULONGLONG now = GetTickCount64();
      const ULONGLONG lastHb = g_lastHeartbeatTick.load(std::memory_order_acquire);
      if (now >= lastHb && (now - lastHb) > 1500ULL) {
        RequestUnlock(kReasonConnectionLost);
        continue;
      }
      if (now >= deadlineTick) {
        RequestUnlock(kReasonTimer);
        continue;
      }
      ULONGLONG remMs = deadlineTick - now;
      int remSec = static_cast<int>((remMs + 999ULL) / 1000ULL);
      if (remSec < 1) remSec = 1;
      if (remSec > durationSeconds) remSec = durationSeconds;
      EmitEvent("status", remSec, g_blockedEvents.load(std::memory_order_relaxed), "");
      continue;
    }
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  if (timerId != 0) {
    KillTimer(nullptr, timerId);
  }
  if (mouseHook) {
    UnhookWindowsHookEx(mouseHook);
  }
  UnhookWindowsHookEx(kbHook);

  const int finalReason = g_unlockReason.load(std::memory_order_acquire);
  EmitEvent("unlocked", 0, g_blockedEvents.load(std::memory_order_relaxed), ReasonToString(finalReason));
  // stdin 线程可能阻塞在 ReadFile，确保 stdout 刷新后直接安全退出进程
  std::_Exit(0);
}
