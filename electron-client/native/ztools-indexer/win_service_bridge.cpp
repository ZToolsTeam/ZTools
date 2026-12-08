#ifdef _WIN32

#include "win_service_bridge.hpp"

#include "win_service.hpp"

#include <shellapi.h>
#include <tlhelp32.h>

#include <algorithm>
#include <array>
#include <cstdio>
#include <limits>
#include <string>
#include <vector>

namespace ztools::indexer {
namespace {

class UniqueHandle final {
public:
  explicit UniqueHandle(HANDLE value = nullptr) noexcept : value_(value) {}
  ~UniqueHandle() { reset(); }
  UniqueHandle(const UniqueHandle&) = delete;
  UniqueHandle& operator=(const UniqueHandle&) = delete;
  HANDLE get() const noexcept { return value_; }
  void reset(HANDLE value = nullptr) noexcept {
    if (value_ != nullptr && value_ != INVALID_HANDLE_VALUE) {
      CloseHandle(value_);
    }
    value_ = value;
  }

private:
  HANDLE value_;
};

class UniqueScHandle final {
public:
  explicit UniqueScHandle(SC_HANDLE value = nullptr) noexcept : value_(value) {}
  ~UniqueScHandle() {
    if (value_ != nullptr) CloseServiceHandle(value_);
  }
  UniqueScHandle(const UniqueScHandle&) = delete;
  UniqueScHandle& operator=(const UniqueScHandle&) = delete;
  SC_HANDLE get() const noexcept { return value_; }

private:
  SC_HANDLE value_;
};

bool SameOrdinal(std::wstring_view left, std::wstring_view right) noexcept {
  if (left.empty() || right.empty() ||
      left.size() > static_cast<size_t>((std::numeric_limits<int>::max)()) ||
      right.size() > static_cast<size_t>((std::numeric_limits<int>::max)())) {
    return false;
  }
  return CompareStringOrdinal(
    left.data(), static_cast<int>(left.size()),
    right.data(), static_cast<int>(right.size()),
    TRUE
  ) == CSTR_EQUAL;
}

bool IsCanonicalIndexerImage(std::wstring_view image) noexcept {
  if (image.size() < 3 || image[1] != L':' || image[2] != L'\\' ||
      image.find(L'\0') != std::wstring_view::npos ||
      image.find(L"\\..\\") != std::wstring_view::npos ||
      image.find(L"\\.\\") != std::wstring_view::npos) {
    return false;
  }
  const size_t leaf = image.find_last_of(L'\\');
  return leaf != std::wstring_view::npos && SameOrdinal(image.substr(leaf + 1), L"ztools-indexer.exe");
}

bool WriteAll(HANDLE handle, const void* data, DWORD length) noexcept {
  const auto* bytes = static_cast<const unsigned char*>(data);
  DWORD offset = 0;
  while (offset < length) {
    DWORD written = 0;
    if (WriteFile(handle, bytes + offset, length - offset, &written, nullptr) == FALSE || written == 0) {
      return false;
    }
    offset += written;
  }
  return true;
}

int FailBridge(int exit_code, const char* status_field, const char* code, DWORD win32_err) noexcept {
  std::array<char, 256> text{};
  const int length = std::snprintf(
    text.data(),
    text.size(),
    "{\"status\":\"%s\",\"code\":\"%s\",\"win32\":%lu}\n",
    status_field,
    code,
    static_cast<unsigned long>(win32_err)
  );
  if (length > 0 && static_cast<size_t>(length) < text.size()) {
    WriteAll(GetStdHandle(STD_ERROR_HANDLE), text.data(), static_cast<DWORD>(length));
  }
  return exit_code;
}

bool IsProcessRunning(HANDLE process) noexcept {
  return process != nullptr && process != INVALID_HANDLE_VALUE &&
         WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
}

bool OpenParentProcess(UniqueHandle* parent, DWORD* error) noexcept {
  const DWORD current_id = GetCurrentProcessId();
  UniqueHandle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  if (snapshot.get() == INVALID_HANDLE_VALUE) {
    *error = GetLastError();
    return false;
  }
  PROCESSENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  DWORD parent_id = 0;
  if (Process32FirstW(snapshot.get(), &entry) != FALSE) {
    do {
      if (entry.th32ProcessID == current_id) {
        parent_id = entry.th32ParentProcessID;
        break;
      }
    } while (Process32NextW(snapshot.get(), &entry) != FALSE);
  }
  if (parent_id == 0 || parent_id == current_id) {
    *error = ERROR_INVALID_HANDLE;
    return false;
  }
  parent->reset(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, parent_id));
  if (parent->get() == nullptr) {
    *error = GetLastError();
    return false;
  }
  FILETIME parent_created{}, child_created{}, exited{}, kernel{}, user{};
  if (GetProcessTimes(parent->get(), &parent_created, &exited, &kernel, &user) == FALSE ||
      GetProcessTimes(GetCurrentProcess(), &child_created, &exited, &kernel, &user) == FALSE) {
    *error = GetLastError();
    return false;
  }
  if (CompareFileTime(&parent_created, &child_created) > 0 || !IsProcessRunning(parent->get())) {
    *error = ERROR_CANCELLED;
    return false;
  }
  return true;
}

bool QueryServiceStatusProcess(SC_HANDLE service, SERVICE_STATUS_PROCESS* status, DWORD* error) noexcept {
  DWORD needed = 0;
  if (QueryServiceStatusEx(
        service,
        SC_STATUS_PROCESS_INFO,
        reinterpret_cast<BYTE*>(status),
        sizeof(*status),
        &needed) == FALSE) {
    *error = GetLastError();
    return false;
  }
  return true;
}

bool CanonicalizeImagePath(const std::wstring& image, std::wstring* result, DWORD* error) {
  if (image.size() < 3 || image[1] != L':' || image[2] != L'\\' ||
      image.find(L'\0') != std::wstring::npos) {
    *error = ERROR_INVALID_NAME;
    return false;
  }
  UniqueHandle file(CreateFileW(
    image.c_str(),
    FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    nullptr,
    OPEN_EXISTING,
    FILE_ATTRIBUTE_NORMAL,
    nullptr
  ));
  if (file.get() == INVALID_HANDLE_VALUE) {
    *error = GetLastError();
    return false;
  }
  const DWORD needed = GetFinalPathNameByHandleW(file.get(), nullptr, 0, FILE_NAME_NORMALIZED);
  if (needed == 0 || needed > 32768) {
    *error = needed == 0 ? GetLastError() : ERROR_INVALID_NAME;
    return false;
  }
  std::vector<wchar_t> buffer(static_cast<size_t>(needed) + 1, L'\0');
  const DWORD length = GetFinalPathNameByHandleW(file.get(), buffer.data(), static_cast<DWORD>(buffer.size()), FILE_NAME_NORMALIZED);
  if (length == 0 || length >= buffer.size()) {
    *error = GetLastError();
    return false;
  }
  std::wstring_view canonical(buffer.data(), length);
  if (canonical.rfind(L"\\\\?\\", 0) == 0) {
    canonical.remove_prefix(4);
  }
  if (canonical.size() < 3 || canonical[1] != L':' || canonical[2] != L'\\') {
    *error = ERROR_INVALID_NAME;
    return false;
  }
  result->assign(canonical);
  return true;
}

bool QueryOwnCanonicalImage(std::wstring* out_image, DWORD* error) {
  std::vector<wchar_t> raw(32768, L'\0');
  DWORD len = static_cast<DWORD>(raw.size());
  if (QueryFullProcessImageNameW(GetCurrentProcess(), 0, raw.data(), &len) == FALSE || len == 0) {
    *error = GetLastError();
    return false;
  }
  return CanonicalizeImagePath(std::wstring(raw.data(), len), out_image, error);
}

// 普通权限按需静默唤醒 ZToolsIndexerService 并等待进入 SERVICE_RUNNING
bool EnsureIndexerServiceRunning(
  SC_HANDLE service,
  ULONGLONG deadline,
  HANDLE parent,
  DWORD* error
) noexcept {
  bool start_attempted = false;
  for (;;) {
    if (!IsProcessRunning(parent)) {
      *error = ERROR_CANCELLED;
      return false;
    }
    SERVICE_STATUS_PROCESS status{};
    if (!QueryServiceStatusProcess(service, &status, error)) {
      return false;
    }
    if (status.dwCurrentState == SERVICE_RUNNING) {
      return true;
    }
    if (status.dwCurrentState == SERVICE_STOPPED) {
      if (!start_attempted) {
        start_attempted = true;
        if (StartServiceW(service, 0, nullptr) == FALSE) {
          const DWORD start_err = GetLastError();
          if (start_err != ERROR_SERVICE_ALREADY_RUNNING) {
            *error = start_err;
            return false;
          }
        }
      } else if (GetTickCount64() >= deadline) {
        *error = ERROR_SERVICE_REQUEST_TIMEOUT;
        return false;
      }
    } else if (status.dwCurrentState == SERVICE_STOP_PENDING) {
      // 命中 5 分钟空闲退服过渡窗口：重置 start_attempted，等完全停下后立即重新唤醒
      start_attempted = false;
    }

    if (GetTickCount64() >= deadline) {
      *error = ERROR_SERVICE_REQUEST_TIMEOUT;
      return false;
    }
    Sleep(30);
  }
}

bool ConnectIndexerPipe(
  ULONGLONG deadline,
  HANDLE parent,
  UniqueHandle* pipe,
  DWORD* error
) noexcept {
  for (;;) {
    if (!IsProcessRunning(parent)) {
      *error = ERROR_CANCELLED;
      return false;
    }
    pipe->reset(CreateFileW(
      kIndexerPipeName,
      GENERIC_READ | GENERIC_WRITE,
      0,
      nullptr,
      OPEN_EXISTING,
      SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION | FILE_FLAG_OVERLAPPED,
      nullptr
    ));
    if (pipe->get() != INVALID_HANDLE_VALUE) {
      return true;
    }
    *error = GetLastError();
    if (*error != ERROR_PIPE_BUSY && *error != ERROR_FILE_NOT_FOUND && *error != ERROR_SEM_TIMEOUT) {
      return false;
    }
    const ULONGLONG now = GetTickCount64();
    if (now >= deadline) {
      *error = ERROR_SEM_TIMEOUT;
      return false;
    }
    const DWORD wait = static_cast<DWORD>((std::min)(deadline - now, 25ULL));
    if (*error == ERROR_PIPE_BUSY) {
      WaitNamedPipeW(kIndexerPipeName, wait);
    } else {
      Sleep(wait);
    }
  }
}

// 双重防劫持核验（复刻 ZToolsService VerifyPeer）：防同名管道劫持与 PID 复用 TOCTOU
bool VerifyIndexerServicePeer(
  SC_HANDLE service,
  HANDLE pipe,
  const std::wstring& bridge_image,
  UniqueHandle* service_process,
  DWORD* out_service_pid,
  int* out_fail_code,
  DWORD* error
) {
  *out_fail_code = kBridgeExitAuthenticationFailed;
  *out_service_pid = 0;

  ULONG peer_id = 0;
  if (GetNamedPipeServerProcessId(pipe, &peer_id) == FALSE) {
    *error = GetLastError();
    return false;
  }
  if (peer_id == 0 || peer_id == GetCurrentProcessId()) {
    *error = ERROR_ACCESS_DENIED;
    return false;
  }

  SERVICE_STATUS_PROCESS status{};
  if (!QueryServiceStatusProcess(service, &status, error)) {
    return false;
  }
  if (status.dwCurrentState == SERVICE_STOP_PENDING || status.dwCurrentState == SERVICE_STOPPED) {
    *out_fail_code = kBridgeExitServiceUnavailable;
    *error = ERROR_SERVICE_NOT_ACTIVE;
    return false;
  }
  if (status.dwCurrentState != SERVICE_RUNNING ||
      status.dwProcessId == 0 ||
      status.dwProcessId != peer_id ||
      status.dwServiceType != SERVICE_WIN32_OWN_PROCESS) {
    *error = ERROR_ACCESS_DENIED;
    return false;
  }

  service_process->reset(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, peer_id));
  if (service_process->get() == nullptr) {
    *error = GetLastError();
    return false;
  }
  if (!IsProcessRunning(service_process->get())) {
    *error = ERROR_PROCESS_ABORTED;
    return false;
  }

  DWORD needed = 0;
  QueryServiceConfigW(service, nullptr, 0, &needed);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || needed < sizeof(QUERY_SERVICE_CONFIGW) || needed > 65536) {
    *error = ERROR_INVALID_DATA;
    return false;
  }
  std::vector<BYTE> config_buf(needed);
  auto* config = reinterpret_cast<QUERY_SERVICE_CONFIGW*>(config_buf.data());
  if (QueryServiceConfigW(service, config, needed, &needed) == FALSE) {
    *error = GetLastError();
    return false;
  }
  if (config->lpServiceStartName == nullptr || config->lpBinaryPathName == nullptr ||
      config->dwServiceType != SERVICE_WIN32_OWN_PROCESS) {
    *error = ERROR_INVALID_DATA;
    return false;
  }

  int argc = 0;
  wchar_t** argv = CommandLineToArgvW(config->lpBinaryPathName, &argc);
  if (argv == nullptr) {
    *error = GetLastError();
    return false;
  }
  std::wstring configured_raw;
  if (argc > 0) {
    configured_raw = argv[0];
  }
  LocalFree(argv);

  std::wstring configured_image;
  if (!CanonicalizeImagePath(configured_raw, &configured_image, error)) {
    return false;
  }

  std::vector<wchar_t> proc_path(32768, L'\0');
  DWORD proc_path_len = static_cast<DWORD>(proc_path.size());
  if (QueryFullProcessImageNameW(service_process->get(), 0, proc_path.data(), &proc_path_len) == FALSE) {
    *error = GetLastError();
    return false;
  }
  std::wstring running_image;
  if (!CanonicalizeImagePath(std::wstring(proc_path.data(), proc_path_len), &running_image, error)) {
    return false;
  }

  const IndexerBridgePeerIdentity identity{
    peer_id,
    status.dwProcessId,
    status.dwServiceType,
    status.dwCurrentState,
    config->lpServiceStartName,
    configured_image,
    running_image,
    bridge_image
  };
  if (!IsTrustedIndexerBridgePeer(identity)) {
    *error = ERROR_ACCESS_DENIED;
    return false;
  }

  // 二次核验 SCM 与管道 Server PID 防 TOCTOU / PID 复用
  SERVICE_STATUS_PROCESS confirmed{};
  ULONG confirmed_peer = 0;
  if (!QueryServiceStatusProcess(service, &confirmed, error)) {
    return false;
  }
  if (confirmed.dwCurrentState == SERVICE_STOP_PENDING ||
      confirmed.dwCurrentState == SERVICE_STOPPED ||
      !IsProcessRunning(service_process->get())) {
    *out_fail_code = kBridgeExitServiceUnavailable;
    *error = ERROR_SERVICE_NOT_ACTIVE;
    return false;
  }
  if (GetNamedPipeServerProcessId(pipe, &confirmed_peer) == FALSE) {
    *error = GetLastError();
    return false;
  }
  if (confirmed.dwCurrentState != SERVICE_RUNNING ||
      confirmed.dwServiceType != SERVICE_WIN32_OWN_PROCESS ||
      confirmed.dwProcessId != peer_id ||
      confirmed_peer != peer_id) {
    *error = ERROR_ACCESS_DENIED;
    return false;
  }

  *out_service_pid = peer_id;
  return true;
}

struct RelayState {
  HANDLE input;
  HANDLE output;
  HANDLE pipe;
  HANDLE gate;
  HANDLE stop;
};

struct RelayDirection {
  RelayState* state;
  bool to_service;
};

bool ReadPipeOverlapped(HANDLE pipe, HANDLE event, void* buffer, DWORD size, DWORD* bytes_read) noexcept {
  *bytes_read = 0;
  ResetEvent(event);
  OVERLAPPED ov{};
  ov.hEvent = event;
  if (ReadFile(pipe, buffer, size, bytes_read, &ov) != FALSE) {
    return *bytes_read > 0;
  }
  if (GetLastError() != ERROR_IO_PENDING) {
    return false;
  }
  return GetOverlappedResult(pipe, &ov, bytes_read, TRUE) != FALSE && *bytes_read > 0;
}

bool WritePipeOverlapped(HANDLE pipe, HANDLE event, const void* data, DWORD length) noexcept {
  const auto* bytes = static_cast<const unsigned char*>(data);
  DWORD offset = 0;
  while (offset < length) {
    ResetEvent(event);
    OVERLAPPED ov{};
    ov.hEvent = event;
    DWORD written = 0;
    if (WriteFile(pipe, bytes + offset, length - offset, &written, &ov) == FALSE) {
      if (GetLastError() != ERROR_IO_PENDING) {
        return false;
      }
      if (GetOverlappedResult(pipe, &ov, &written, TRUE) == FALSE) {
        return false;
      }
    }
    if (written == 0) return false;
    offset += written;
  }
  return true;
}

DWORD WINAPI RelayWorker(void* param) noexcept {
  auto& dir = *static_cast<RelayDirection*>(param);
  auto& state = *dir.state;
  UniqueHandle io_event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  if (io_event.get() == nullptr || WaitForSingleObject(state.gate, INFINITE) != WAIT_OBJECT_0) {
    SetEvent(state.stop);
    return 1;
  }
  std::array<unsigned char, 16384> buffer{};
  while (WaitForSingleObject(state.stop, 0) == WAIT_TIMEOUT) {
    DWORD read_bytes = 0;
    const bool read_ok = dir.to_service
      ? (ReadFile(state.input, buffer.data(), static_cast<DWORD>(buffer.size()), &read_bytes, nullptr) != FALSE && read_bytes > 0)
      : ReadPipeOverlapped(state.pipe, io_event.get(), buffer.data(), static_cast<DWORD>(buffer.size()), &read_bytes);
    if (!read_ok || WaitForSingleObject(state.stop, 0) != WAIT_TIMEOUT) {
      break;
    }
    const bool write_ok = dir.to_service
      ? WritePipeOverlapped(state.pipe, io_event.get(), buffer.data(), read_bytes)
      : WriteAll(state.output, buffer.data(), read_bytes);
    if (!write_ok) {
      break;
    }
  }
  SetEvent(state.stop);
  return 0;
}

void JoinRelayThreads(HANDLE first, HANDLE second, RelayState* state) noexcept {
  SetEvent(state->stop);
  SetEvent(state->gate);
  for (;;) {
    const bool first_done = (first == nullptr || WaitForSingleObject(first, 0) == WAIT_OBJECT_0);
    const bool second_done = (second == nullptr || WaitForSingleObject(second, 0) == WAIT_OBJECT_0);
    if (first_done && second_done) return;
    if (!first_done) CancelSynchronousIo(first);
    if (!second_done) CancelSynchronousIo(second);
    CancelIoEx(state->pipe, nullptr);
    if (!first_done) WaitForSingleObject(first, 10);
    if (!second_done) WaitForSingleObject(second, 10);
  }
}

int ForwardBidirectional(HANDLE pipe, HANDLE parent, HANDLE service_proc, DWORD service_pid) noexcept {
  UniqueHandle gate(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  UniqueHandle stop(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  if (gate.get() == nullptr || stop.get() == nullptr) {
    return FailBridge(kBridgeExitServiceUnavailable, "service_unavailable", "BRIDGE_INIT_FAILED", GetLastError());
  }

  RelayState state{
    GetStdHandle(STD_INPUT_HANDLE),
    GetStdHandle(STD_OUTPUT_HANDLE),
    pipe,
    gate.get(),
    stop.get()
  };
  RelayDirection to_service{&state, true};
  RelayDirection from_service{&state, false};

  UniqueHandle first(CreateThread(nullptr, 0, RelayWorker, &to_service, 0, nullptr));
  if (first.get() == nullptr) {
    return FailBridge(kBridgeExitServiceUnavailable, "service_unavailable", "BRIDGE_THREAD_FAILED", GetLastError());
  }
  UniqueHandle second(CreateThread(nullptr, 0, RelayWorker, &from_service, 0, nullptr));
  if (second.get() == nullptr) {
    const DWORD err = GetLastError();
    JoinRelayThreads(first.get(), nullptr, &state);
    return FailBridge(kBridgeExitServiceUnavailable, "service_unavailable", "BRIDGE_THREAD_FAILED", err);
  }

  std::array<char, 128> ready{};
  const int length = std::snprintf(
    ready.data(),
    ready.size(),
    "{\"status\":\"ready\",\"servicePid\":%lu,\"bridgePid\":%lu}\n",
    static_cast<unsigned long>(service_pid),
    static_cast<unsigned long>(GetCurrentProcessId())
  );
  if (length <= 0 || static_cast<size_t>(length) >= ready.size() ||
      !WriteAll(GetStdHandle(STD_ERROR_HANDLE), ready.data(), static_cast<DWORD>(length))) {
    JoinRelayThreads(first.get(), second.get(), &state);
    return 1;
  }

  SetEvent(gate.get());
  const std::array<HANDLE, 3> waits{stop.get(), parent, service_proc};
  const DWORD waited = WaitForMultipleObjects(static_cast<DWORD>(waits.size()), waits.data(), FALSE, INFINITE);
  JoinRelayThreads(first.get(), second.get(), &state);
  return waited == WAIT_FAILED ? 1 : 0;
}

} // namespace

bool IsTrustedIndexerBridgePeer(const IndexerBridgePeerIdentity& identity) noexcept {
  return identity.pipe_server_pid != 0 &&
         identity.pipe_server_pid == identity.service_pid &&
         identity.service_type == SERVICE_WIN32_OWN_PROCESS &&
         identity.service_state == SERVICE_RUNNING &&
         (SameOrdinal(identity.service_account, L"LocalSystem") ||
          SameOrdinal(identity.service_account, L"NT AUTHORITY\\SYSTEM")) &&
         IsCanonicalIndexerImage(identity.configured_image) &&
         IsCanonicalIndexerImage(identity.running_image) &&
         IsCanonicalIndexerImage(identity.bridge_image) &&
         SameOrdinal(identity.configured_image, identity.running_image) &&
         SameOrdinal(identity.configured_image, identity.bridge_image);
}

int RunIndexerServiceBridge(uint32_t timeout_ms) noexcept {
  try {
    const DWORD effective_timeout = (timeout_ms > 0 && timeout_ms <= 60000) ? timeout_ms : 5000;
    const ULONGLONG deadline = GetTickCount64() + effective_timeout;

    DWORD err = ERROR_SUCCESS;
    UniqueHandle parent;
    if (!OpenParentProcess(&parent, &err)) {
      return FailBridge(kBridgeExitServiceUnavailable, "service_unavailable", "PARENT_PROCESS_UNAVAILABLE", err);
    }

    std::wstring bridge_image;
    if (!QueryOwnCanonicalImage(&bridge_image, &err)) {
      return FailBridge(kBridgeExitAuthenticationFailed, "error", "BRIDGE_IMAGE_RESOLVE_FAILED", err);
    }

    UniqueScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT));
    if (scm.get() == nullptr) {
      return FailBridge(kBridgeExitServiceUnavailable, "service_not_installed", "SCM_CONNECT_FAILED", GetLastError());
    }

    UniqueScHandle service(OpenServiceW(
      scm.get(),
      kIndexerServiceName,
      SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG | SERVICE_START
    ));
    if (service.get() == nullptr) {
      const DWORD open_err = GetLastError();
      const char* code = (open_err == ERROR_SERVICE_DOES_NOT_EXIST)
        ? "SERVICE_NOT_INSTALLED"
        : "SERVICE_OPEN_DENIED";
      return FailBridge(kBridgeExitServiceUnavailable, "service_not_installed", code, open_err);
    }

    if (!EnsureIndexerServiceRunning(service.get(), deadline, parent.get(), &err)) {
      return FailBridge(kBridgeExitServiceUnavailable, "service_not_installed", "SERVICE_START_FAILED", err);
    }

    UniqueHandle pipe;
    if (!ConnectIndexerPipe(deadline, parent.get(), &pipe, &err)) {
      return FailBridge(kBridgeExitServiceUnavailable, "service_unavailable", "PIPE_CONNECT_FAILED", err);
    }

    UniqueHandle service_process;
    DWORD service_pid = 0;
    int fail_code = kBridgeExitAuthenticationFailed;
    if (!VerifyIndexerServicePeer(
          service.get(),
          pipe.get(),
          bridge_image,
          &service_process,
          &service_pid,
          &fail_code,
          &err)) {
      const char* status_field = (fail_code == kBridgeExitAuthenticationFailed) ? "error" : "service_unavailable";
      const char* code = (fail_code == kBridgeExitAuthenticationFailed)
        ? "SERVICE_AUTHENTICATION_FAILED"
        : "SERVICE_NOT_ACTIVE";
      return FailBridge(fail_code, status_field, code, err);
    }

    return ForwardBidirectional(pipe.get(), parent.get(), service_process.get(), service_pid);
  } catch (...) {
    return FailBridge(kBridgeExitAuthenticationFailed, "error", "BRIDGE_INTERNAL_EXCEPTION", ERROR_NOT_ENOUGH_MEMORY);
  }
}

} // namespace ztools::indexer

#endif // _WIN32
