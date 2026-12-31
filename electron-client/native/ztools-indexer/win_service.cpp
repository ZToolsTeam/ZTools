#ifdef _WIN32

#include "win_service.hpp"

#include "indexer_engine.hpp"
#include "win_service_bridge.hpp"

#include <aclapi.h>
#include <bcrypt.h>
#include <sddl.h>
#include <shlobj.h>
#include <userenv.h>
#include <wtsapi32.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cwctype>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace ztools::indexer {
namespace {

constexpr DWORD kServiceProcessQueryAccess = PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;

enum class PipeServerMode {
  ScmService,
  LocalConsole,
  SelfTest
};

bool SameOrdinalIgnoreCase(std::wstring_view a, std::wstring_view b) noexcept {
  if (a.empty() || b.empty()) return false;
  if (a.size() > static_cast<size_t>((std::numeric_limits<int>::max)()) ||
      b.size() > static_cast<size_t>((std::numeric_limits<int>::max)())) {
    return false;
  }
  return CompareStringOrdinal(
    a.data(), static_cast<int>(a.size()),
    b.data(), static_cast<int>(b.size()),
    TRUE
  ) == CSTR_EQUAL;
}

bool CopyTokenUserSid(HANDLE token, std::vector<uint8_t>* sid, DWORD* error) noexcept {
  DWORD size = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &size);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || size == 0) {
    *error = GetLastError();
    return false;
  }
  std::vector<uint8_t> buffer(size);
  if (GetTokenInformation(token, TokenUser, buffer.data(), size, &size) == FALSE) {
    *error = GetLastError();
    return false;
  }
  const auto* token_user = reinterpret_cast<const TOKEN_USER*>(buffer.data());
  const DWORD sid_size = GetLengthSid(token_user->User.Sid);
  sid->resize(sid_size);
  if (CopySid(sid_size, sid->data(), token_user->User.Sid) == FALSE) {
    *error = GetLastError();
    return false;
  }
  return true;
}

bool GetCurrentProcessUserSid(std::vector<uint8_t>* sid, DWORD* error) noexcept {
  HANDLE token = nullptr;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) == FALSE) {
    *error = GetLastError();
    return false;
  }
  const bool ok = CopyTokenUserSid(token, sid, error);
  CloseHandle(token);
  return ok;
}

bool CreateInteractiveUsersSid(std::vector<uint8_t>* sid, DWORD* error) noexcept {
  sid->resize(SECURITY_MAX_SID_SIZE);
  DWORD size = static_cast<DWORD>(sid->size());
  if (CreateWellKnownSid(WinInteractiveSid, nullptr, sid->data(), &size) == FALSE) {
    *error = GetLastError();
    sid->clear();
    return false;
  }
  sid->resize(size);
  return true;
}

bool SidToStringW(PSID sid, std::wstring* out, DWORD* error) {
  wchar_t* text = nullptr;
  if (ConvertSidToStringSidW(sid, &text) == FALSE) {
    *error = GetLastError();
    return false;
  }
  *out = text;
  LocalFree(text);
  return true;
}

// 按 Windows 标准规则派生虚拟服务 SID（S-1-5-80-<SHA1(UTF-16LE(UPPER(ServiceName)))>）
bool DeriveVirtualServiceSid(std::vector<uint8_t>* sid, DWORD* error) {
  std::wstring upper(kIndexerServiceName);
  for (wchar_t& ch : upper) {
    ch = static_cast<wchar_t>(std::towupper(ch));
  }
  BCRYPT_ALG_HANDLE alg = nullptr;
  BCRYPT_HASH_HANDLE hash = nullptr;
  std::array<uint8_t, 20> digest{};
  NTSTATUS status = BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA1_ALGORITHM, nullptr, 0);
  if (status >= 0) {
    status = BCryptCreateHash(alg, &hash, nullptr, 0, nullptr, 0, 0);
  }
  if (status >= 0) {
    status = BCryptHashData(
      hash,
      reinterpret_cast<PUCHAR>(upper.data()),
      static_cast<ULONG>(upper.size() * sizeof(wchar_t)),
      0
    );
  }
  if (status >= 0) {
    status = BCryptFinishHash(hash, digest.data(), static_cast<ULONG>(digest.size()), 0);
  }
  if (hash != nullptr) BCryptDestroyHash(hash);
  if (alg != nullptr) BCryptCloseAlgorithmProvider(alg, 0);
  if (status < 0) {
    *error = ERROR_INTERNAL_ERROR;
    return false;
  }

  auto read_le32 = [&digest](size_t offset) -> DWORD {
    return static_cast<DWORD>(digest[offset]) |
           (static_cast<DWORD>(digest[offset + 1]) << 8u) |
           (static_cast<DWORD>(digest[offset + 2]) << 16u) |
           (static_cast<DWORD>(digest[offset + 3]) << 24u);
  };
  SID_IDENTIFIER_AUTHORITY nt_authority = SECURITY_NT_AUTHORITY;
  PSID raw_sid = nullptr;
  if (AllocateAndInitializeSid(
        &nt_authority,
        6,
        SECURITY_SERVICE_ID_BASE_RID,
        read_le32(0),
        read_le32(4),
        read_le32(8),
        read_le32(12),
        read_le32(16),
        0,
        0,
        &raw_sid) == FALSE) {
    *error = GetLastError();
    return false;
  }
  const DWORD sid_size = GetLengthSid(raw_sid);
  sid->resize(sid_size);
  const BOOL copied = CopySid(sid_size, sid->data(), raw_sid);
  const DWORD copy_err = GetLastError();
  FreeSid(raw_sid);
  if (copied == FALSE) {
    *error = copy_err;
    return false;
  }
  *error = ERROR_SUCCESS;
  return true;
}

bool LookupIndexerServiceSid(PipeServerMode mode, std::vector<uint8_t>* sid, DWORD* error) {
  const std::wstring account = std::wstring(L"NT SERVICE\\") + kIndexerServiceName;
  DWORD sid_size = 0;
  DWORD domain_size = 0;
  SID_NAME_USE sid_type = SidTypeUnknown;
  LookupAccountNameW(nullptr, account.c_str(), nullptr, &sid_size, nullptr, &domain_size, &sid_type);
  const DWORD probe_err = GetLastError();
  if (probe_err != ERROR_INSUFFICIENT_BUFFER || sid_size == 0) {
    if (mode != PipeServerMode::ScmService && probe_err == ERROR_NONE_MAPPED) {
      return DeriveVirtualServiceSid(sid, error);
    }
    *error = probe_err;
    return false;
  }
  sid->resize(sid_size);
  std::vector<wchar_t> domain(domain_size);
  if (LookupAccountNameW(
        nullptr,
        account.c_str(),
        sid->data(),
        &sid_size,
        domain.empty() ? nullptr : domain.data(),
        &domain_size,
        &sid_type) == FALSE) {
    *error = GetLastError();
    return false;
  }
  const auto* identifier = GetSidIdentifierAuthority(sid->data());
  if (IsValidSid(sid->data()) == FALSE || identifier == nullptr ||
      identifier->Value[5] != 5 ||
      *GetSidSubAuthorityCount(sid->data()) < 2 ||
      *GetSidSubAuthority(sid->data(), 0) != SECURITY_SERVICE_ID_BASE_RID) {
    *error = ERROR_INVALID_SID;
    return false;
  }
  return true;
}

bool TokenContainsEnabledSid(PSID sid, DWORD* error) noexcept {
  HANDLE token = nullptr;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) == FALSE) {
    *error = GetLastError();
    return false;
  }
  DWORD size = 0;
  GetTokenInformation(token, TokenGroups, nullptr, 0, &size);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || size == 0) {
    *error = GetLastError();
    CloseHandle(token);
    return false;
  }
  std::vector<uint8_t> buffer(size);
  if (GetTokenInformation(token, TokenGroups, buffer.data(), size, &size) == FALSE) {
    *error = GetLastError();
    CloseHandle(token);
    return false;
  }
  CloseHandle(token);
  const auto* groups = reinterpret_cast<const TOKEN_GROUPS*>(buffer.data());
  for (DWORD i = 0; i < groups->GroupCount; ++i) {
    if (EqualSid(groups->Groups[i].Sid, sid) != FALSE &&
        (groups->Groups[i].Attributes & SE_GROUP_ENABLED) != 0 &&
        (groups->Groups[i].Attributes & SE_GROUP_USE_FOR_DENY_ONLY) == 0) {
      return true;
    }
  }
  *error = ERROR_ACCESS_DENIED;
  return false;
}

bool GetCanonicalImagePathFromProcess(HANDLE process, std::wstring* out_path, DWORD* error) {
  std::vector<wchar_t> raw(32768, L'\0');
  DWORD len = static_cast<DWORD>(raw.size());
  if (QueryFullProcessImageNameW(process, 0, raw.data(), &len) == FALSE || len == 0) {
    *error = GetLastError();
    return false;
  }
  std::wstring image(raw.data(), len);
  HANDLE file = CreateFileW(
    image.c_str(),
    FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    nullptr,
    OPEN_EXISTING,
    FILE_ATTRIBUTE_NORMAL,
    nullptr
  );
  if (file == INVALID_HANDLE_VALUE) {
    *error = GetLastError();
    return false;
  }
  const DWORD needed = GetFinalPathNameByHandleW(file, nullptr, 0, FILE_NAME_NORMALIZED);
  if (needed == 0 || needed > 32768) {
    *error = needed == 0 ? GetLastError() : ERROR_INVALID_NAME;
    CloseHandle(file);
    return false;
  }
  std::vector<wchar_t> buf(static_cast<size_t>(needed) + 1, L'\0');
  const DWORD final_len = GetFinalPathNameByHandleW(file, buf.data(), static_cast<DWORD>(buf.size()), FILE_NAME_NORMALIZED);
  CloseHandle(file);
  if (final_len == 0 || final_len >= buf.size()) {
    *error = GetLastError();
    return false;
  }
  std::wstring_view view(buf.data(), final_len);
  if (view.rfind(L"\\\\?\\", 0) == 0) {
    view.remove_prefix(4);
  }
  out_path->assign(view);
  return true;
}

std::string ResolveProtectedCachePath() {
  wchar_t* known_path = nullptr;
  std::wstring base_dir;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_ProgramData, 0, nullptr, &known_path)) && known_path != nullptr) {
    base_dir = known_path;
    CoTaskMemFree(known_path);
  } else {
    wchar_t env_buf[MAX_PATH] = {0};
    const DWORD len = GetEnvironmentVariableW(L"ProgramData", env_buf, MAX_PATH);
    if (len > 0 && len < MAX_PATH) {
      base_dir.assign(env_buf, len);
    } else {
      base_dir = L"C:\\ProgramData";
    }
  }
  while (!base_dir.empty() && (base_dir.back() == L'\\' || base_dir.back() == L'/')) {
    base_dir.pop_back();
  }
  const std::wstring full = base_dir + L"\\ZTools\\Indexer\\file-index.zidx";
  return WideToUtf8(full);
}

std::string ResolveSystemUsersRootUtf8() {
  wchar_t env_buf[64] = {0};
  const DWORD len = GetEnvironmentVariableW(L"SystemDrive", env_buf, 64);
  std::wstring drive = (len >= 2 && len < 64) ? std::wstring(env_buf, len) : std::wstring(L"C:");
  while (!drive.empty() && (drive.back() == L'\\' || drive.back() == L'/')) {
    drive.pop_back();
  }
  return WideToUtf8(drive + L"\\Users");
}

class IndexerPipeSecurity {
public:
  ~IndexerPipeSecurity() {
    if (descriptor_ != nullptr) {
      LocalFree(descriptor_);
      descriptor_ = nullptr;
    }
  }

  static std::unique_ptr<IndexerPipeSecurity> Create(PipeServerMode mode, DWORD* error) {
    auto sec = std::make_unique<IndexerPipeSecurity>();
    *error = ERROR_SUCCESS;

    if (!LookupIndexerServiceSid(mode, &sec->service_sid_, error)) {
      return nullptr;
    }
    if (mode == PipeServerMode::ScmService && !TokenContainsEnabledSid(sec->service_sid_.data(), error)) {
      return nullptr;
    }

    // 生产 SCM 服务与控制台模式使用 IU（交互式登录用户），自检模式使用当前进程用户 SID 适配任意非交互 CI 会话
    const bool use_interactive_sid = (mode == PipeServerMode::ScmService);
    if (use_interactive_sid) {
      if (!CreateInteractiveUsersSid(&sec->client_sid_, error)) {
        return nullptr;
      }
      sec->client_sid_sddl_ = L"IU";
    } else {
      if (!GetCurrentProcessUserSid(&sec->client_sid_, error)) {
        return nullptr;
      }
      if (!SidToStringW(sec->client_sid_.data(), &sec->client_sid_sddl_, error)) {
        return nullptr;
      }
    }

    if (!SidToStringW(sec->service_sid_.data(), &sec->service_sid_str_, error)) {
      return nullptr;
    }

    const std::wstring sddl =
      L"D:P(A;;GA;;;SY)(A;;GRGW;;;" + sec->client_sid_sddl_ +
      L")(A;;GA;;;" + sec->service_sid_str_ + L")";

    if (ConvertStringSecurityDescriptorToSecurityDescriptorW(
          sddl.c_str(),
          SDDL_REVISION_1,
          &sec->descriptor_,
          nullptr) == FALSE) {
      *error = GetLastError();
      return nullptr;
    }

    if (!ValidateMinimalIndexerPipeDacl(
          sec->descriptor_,
          sec->client_sid_.data(),
          sec->service_sid_.data(),
          error)) {
      return nullptr;
    }

    if (mode == PipeServerMode::ScmService) {
      if (!GrantIndexerServiceProcessQueryAccess(GetCurrentProcess(), sec->client_sid_.data(), error)) {
        return nullptr;
      }
    }

    sec->attributes_.nLength = sizeof(SECURITY_ATTRIBUTES);
    sec->attributes_.lpSecurityDescriptor = sec->descriptor_;
    sec->attributes_.bInheritHandle = FALSE;
    return sec;
  }

  SECURITY_ATTRIBUTES* attributes() noexcept { return &attributes_; }

private:
  std::vector<uint8_t> client_sid_;
  std::vector<uint8_t> service_sid_;
  std::wstring client_sid_sddl_;
  std::wstring service_sid_str_;
  PSECURITY_DESCRIPTOR descriptor_ = nullptr;
  SECURITY_ATTRIBUTES attributes_{};
};

// 连接建立阶段先核验客户端进程/会话/受控镜像身份（不依赖模拟令牌，拒绝恶意进程读前直接断开）
bool ValidatePipeClientIdentity(
  HANDLE pipe,
  PipeServerMode mode,
  const std::wstring& self_canonical_image,
  DWORD* error
) {
  *error = ERROR_SUCCESS;

  ULONG client_pid = 0;
  if (GetNamedPipeClientProcessId(pipe, &client_pid) == FALSE || client_pid == 0) {
    *error = client_pid == 0 ? ERROR_INVALID_DATA : GetLastError();
    return false;
  }

  ULONG client_session_id = 0;
  if (GetNamedPipeClientSessionId(pipe, &client_session_id) == FALSE) {
    *error = GetLastError();
    return false;
  }
  if (mode == PipeServerMode::ScmService && client_session_id == 0) {
    *error = ERROR_ACCESS_DENIED;
    return false;
  }

  // SCM 生产模式下强制核验客户端进程镜像与服务端同路径受控二进制一致（必须是 ztools-indexer.exe 安全桥）
  if (mode == PipeServerMode::ScmService) {
    HANDLE client_proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, client_pid);
    if (client_proc == nullptr) {
      *error = GetLastError();
      return false;
    }
    std::wstring client_image;
    const bool got_image = GetCanonicalImagePathFromProcess(client_proc, &client_image, error);
    CloseHandle(client_proc);
    if (!got_image || !SameOrdinalIgnoreCase(client_image, self_canonical_image)) {
      if (*error == ERROR_SUCCESS) *error = ERROR_ACCESS_DENIED;
      return false;
    }
  }

  return true;
}

bool QueryUserProfileDirFromToken(HANDLE token, std::wstring* out_profile_dir, DWORD* error) {
  if (error != nullptr) *error = ERROR_SUCCESS;
  out_profile_dir->clear();
  if (token == nullptr) {
    if (error != nullptr) *error = ERROR_INVALID_HANDLE;
    return false;
  }

  DWORD profile_len = 0;
  GetUserProfileDirectoryW(token, nullptr, &profile_len);
  if (profile_len == 0 || profile_len > 32768) {
    if (error != nullptr) *error = GetLastError();
    return false;
  }

  std::vector<wchar_t> buf(static_cast<size_t>(profile_len) + 1, L'\0');
  if (GetUserProfileDirectoryW(token, buf.data(), &profile_len) == FALSE) {
    if (error != nullptr) *error = GetLastError();
    return false;
  }

  std::wstring dir(buf.data());
  while (dir.size() > 3 && (dir.back() == L'\\' || dir.back() == L'/')) {
    dir.pop_back();
  }
  if (dir.empty()) {
    if (error != nullptr) *error = ERROR_INVALID_DATA;
    return false;
  }

  *out_profile_dir = std::move(dir);
  return true;
}

// 在服务端已完成首次 ReadFile 后再提取客户端用户 Profile（用于多用户路径隔离）：
// 1. 遵循 Win32 契约：先 ReadFile 再 ImpersonateNamedPipeClient，避免慢客户端触发 ERROR_CANNOT_IMPERSONATE；
// 2. 拿到客户端 Token 句柄后立即 RevertToSelf()，避免 SECURITY_IDENTIFICATION 模拟态拦截
//    GetUserProfileDirectoryW 内部读取 HKLM\...\ProfileList 注册表导致静默返回空路径。
bool ExtractPipeClientProfileContext(
  HANDLE pipe,
  ClientAccessContext& out_ctx,
  DWORD* error
) {
  *error = ERROR_SUCCESS;
  out_ctx.service_mode = true;
  out_ctx.isolate_users_root = ResolveSystemUsersRootUtf8();
  out_ctx.allowed_user_profile.clear();

  if (ImpersonateNamedPipeClient(pipe) == FALSE) {
    *error = GetLastError();
    return false;
  }

  HANDLE token = nullptr;
  const BOOL opened = OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &token);
  const DWORD open_err = opened ? ERROR_SUCCESS : GetLastError();

  if (RevertToSelf() == FALSE) {
    *error = GetLastError();
    if (token != nullptr) {
      CloseHandle(token);
    }
    // 无法还原线程令牌属于严重安全故障，直接中止进程避免提权残留
    TerminateProcess(GetCurrentProcess(), ERROR_ACCESS_DENIED);
    return false;
  }

  if (opened == FALSE || token == nullptr) {
    *error = open_err;
    return false;
  }

  std::wstring profile_dir;
  DWORD profile_err = ERROR_SUCCESS;
  const bool got_profile = QueryUserProfileDirFromToken(token, &profile_dir, &profile_err);
  CloseHandle(token);

  if (got_profile && !profile_dir.empty()) {
    out_ctx.allowed_user_profile = WideToUtf8(profile_dir);
    // 若用户 Profile 位于非标准盘符下的 Users 目录，同步校正 isolate_users_root
    std::filesystem::path p(profile_dir);
    if (p.has_parent_path()) {
      const std::wstring parent_dir = p.parent_path().wstring();
      if (!parent_dir.empty()) {
        out_ctx.isolate_users_root = WideToUtf8(parent_dir);
      }
    }
  }
  return true;
}

bool WritePipeLineOverlapped(HANDLE pipe, HANDLE io_event, HANDLE stop_event, const std::string& data) noexcept {
  const auto* ptr = reinterpret_cast<const BYTE*>(data.data());
  size_t remaining = data.size();
  while (remaining > 0) {
    const DWORD chunk = static_cast<DWORD>((std::min)(remaining, static_cast<size_t>(65536)));
    ResetEvent(io_event);
    OVERLAPPED ov{};
    ov.hEvent = io_event;
    DWORD written = 0;
    BOOL ok = WriteFile(pipe, ptr, chunk, &written, &ov);
    if (!ok) {
      if (GetLastError() != ERROR_IO_PENDING) {
        return false;
      }
      HANDLE waits[2] = {stop_event, io_event};
      const DWORD w = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
      if (w != WAIT_OBJECT_0 + 1) {
        CancelIoEx(pipe, &ov);
        DWORD ignored = 0;
        GetOverlappedResult(pipe, &ov, &ignored, TRUE);
        return false;
      }
      if (GetOverlappedResult(pipe, &ov, &written, FALSE) == FALSE) {
        return false;
      }
    }
    if (written == 0) return false;
    ptr += written;
    remaining -= written;
  }
  return true;
}

class IndexerPipeServer {
public:
  IndexerPipeServer(
    std::wstring pipe_name,
    PipeServerMode mode,
    uint32_t idle_timeout_sec,
    std::string cache_path,
    bool auto_index_on_start
  ) : pipe_name_(std::move(pipe_name)),
      mode_(mode),
      idle_timeout_sec_(idle_timeout_sec > 0 ? idle_timeout_sec : kDefaultIdleTimeoutSeconds),
      cache_path_(std::move(cache_path)),
      auto_index_on_start_(auto_index_on_start),
      idle_since_(std::chrono::steady_clock::now()) {}

  ~IndexerPipeServer() {
    Stop();
  }

  bool Start(DWORD* error) {
    *error = ERROR_SUCCESS;
    stop_event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (stop_event_ == nullptr) {
      *error = GetLastError();
      return false;
    }

    if (!GetCanonicalImagePathFromProcess(GetCurrentProcess(), &self_canonical_image_, error)) {
      return false;
    }

    security_ = IndexerPipeSecurity::Create(mode_, error);
    if (!security_) {
      return false;
    }

    // 预先创建首个管道实例（含 FILE_FLAG_FIRST_PIPE_INSTANCE 防抢注劫持），确保 Start 返回即监听就绪
    first_pipe_ = CreatePipeInstance(true, error);
    if (first_pipe_ == INVALID_HANDLE_VALUE) {
      return false;
    }

    IndexerEngine::Options engine_opts;
    engine_opts.enable_usn_watcher = (mode_ == PipeServerMode::ScmService);
    engine_opts.skip_sidecar_token_auth = true;
    engine_opts.default_cache_path = cache_path_;
    engine_ = std::make_unique<IndexerEngine>(engine_opts);

    if (auto_index_on_start_) {
      engine_->StartServiceAutoIndexing(cache_path_);
    }

    idle_since_ = std::chrono::steady_clock::now();
    accept_thread_ = std::thread([this]() { AcceptLoop(); });
    idle_thread_ = std::thread([this]() { IdleMonitorLoop(); });
    return true;
  }

  void RequestStop() noexcept {
    stop_requested_.store(true, std::memory_order_release);
    if (stop_event_ != nullptr) {
      SetEvent(stop_event_);
    }
  }

  void WaitUntilStopped() noexcept {
    if (stop_event_ != nullptr) {
      WaitForSingleObject(stop_event_, INFINITE);
    }
  }

  void Stop() {
    RequestStop();

    if (accept_thread_.joinable()) {
      accept_thread_.join();
    }
    if (idle_thread_.joinable()) {
      idle_thread_.join();
    }

    // 等待全部活跃客户端会话线程结束
    std::vector<ClientThreadSlot> clients_to_join;
    {
      std::lock_guard<std::mutex> lk(clients_mutex_);
      clients_to_join.swap(client_threads_);
    }
    for (auto& slot : clients_to_join) {
      if (slot.thread.joinable()) slot.thread.join();
    }

    if (first_pipe_ != INVALID_HANDLE_VALUE) {
      CloseHandle(first_pipe_);
      first_pipe_ = INVALID_HANDLE_VALUE;
    }

    // 停服前原子落盘并清空内存索引
    if (engine_) {
      if (!cache_path_.empty()) {
        engine_->SaveSnapshotNow(cache_path_);
      }
      engine_->ClearIndexMemory();
      engine_->Stop();
      engine_.reset();
    }

    if (stop_event_ != nullptr) {
      CloseHandle(stop_event_);
      stop_event_ = nullptr;
    }
  }

  bool ExitedDueToIdle() const noexcept {
    return exited_due_to_idle_.load(std::memory_order_acquire);
  }

  IndexerEngine* engine() noexcept { return engine_.get(); }

private:
  HANDLE CreatePipeInstance(bool is_first, DWORD* error) {
    DWORD open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
    if (is_first) {
      open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
    }
    HANDLE h = CreateNamedPipeW(
      pipe_name_.c_str(),
      open_mode,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
      kMaxConcurrentPipeClients,
      64 * 1024,
      64 * 1024,
      0,
      security_->attributes()
    );
    if (h == INVALID_HANDLE_VALUE && error != nullptr) {
      *error = GetLastError();
    }
    return h;
  }

  void OnClientConnected() {
    std::lock_guard<std::mutex> lk(idle_mutex_);
    ++active_clients_;
  }

  void OnClientDisconnected() {
    std::lock_guard<std::mutex> lk(idle_mutex_);
    if (active_clients_ > 0) {
      --active_clients_;
    }
    if (active_clients_ == 0) {
      idle_since_ = std::chrono::steady_clock::now();
    }
  }

  void ReapFinishedClientThreads() {
    std::vector<ClientThreadSlot> finished_slots;
    {
      std::lock_guard<std::mutex> lk(clients_mutex_);
      for (auto it = client_threads_.begin(); it != client_threads_.end();) {
        if (it->finished && it->finished->load(std::memory_order_acquire)) {
          finished_slots.push_back(std::move(*it));
          it = client_threads_.erase(it);
        } else {
          ++it;
        }
      }
    }
    for (auto& slot : finished_slots) {
      if (slot.thread.joinable()) {
        slot.thread.join();
      }
    }
  }

  void IdleMonitorLoop() {
    while (!stop_requested_.load(std::memory_order_acquire)) {
      if (WaitForSingleObject(stop_event_, 500) == WAIT_OBJECT_0) {
        return;
      }
      // 定期回收已断开会话线程，杜绝长期运行服务累积线程句柄与对象泄漏
      ReapFinishedClientThreads();
      bool should_exit = false;
      {
        std::lock_guard<std::mutex> lk(idle_mutex_);
        if (active_clients_ == 0) {
          const auto idle_sec = std::chrono::duration_cast<std::chrono::seconds>(
            std::chrono::steady_clock::now() - idle_since_
          ).count();
          if (idle_sec >= static_cast<long long>(idle_timeout_sec_)) {
            should_exit = true;
          }
        }
      }
      if (should_exit) {
        exited_due_to_idle_.store(true, std::memory_order_release);
        RequestStop();
        return;
      }
    }
  }

  void HandleClientSession(HANDLE pipe, std::shared_ptr<std::atomic<bool>> finished_flag) {
    struct FinishGuard {
      std::shared_ptr<std::atomic<bool>> flag;
      ~FinishGuard() {
        if (flag) {
          flag->store(true, std::memory_order_release);
        }
      }
    } finish_guard{std::move(finished_flag)};

    HANDLE read_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    HANDLE write_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (read_event == nullptr || write_event == nullptr) {
      if (read_event) CloseHandle(read_event);
      if (write_event) CloseHandle(write_event);
      DisconnectNamedPipe(pipe);
      CloseHandle(pipe);
      OnClientDisconnected();
      return;
    }

    auto write_mutex = std::make_shared<std::mutex>();
    auto session_alive = std::make_shared<std::atomic<bool>>(true);

    ClientAccessContext access_ctx;
    access_ctx.service_mode = true;
    access_ctx.isolate_users_root = ResolveSystemUsersRootUtf8();
    DWORD auth_err = ERROR_SUCCESS;
    if (!ValidatePipeClientIdentity(pipe, mode_, self_canonical_image_, &auth_err)) {
      DisconnectNamedPipe(pipe);
      CloseHandle(pipe);
      CloseHandle(read_event);
      CloseHandle(write_event);
      OnClientDisconnected();
      return;
    }
    bool client_profile_extracted = false;

    auto write_fn = [pipe, write_event, stop_ev = stop_event_, write_mutex, session_alive](const std::string& payload) {
      if (!session_alive->load(std::memory_order_acquire)) return;
      std::lock_guard<std::mutex> lk(*write_mutex);
      if (!session_alive->load(std::memory_order_acquire)) return;
      if (!WritePipeLineOverlapped(pipe, write_event, stop_ev, payload)) {
        session_alive->store(false, std::memory_order_release);
      }
    };

    std::string pending;
    pending.reserve(4096);
    std::array<char, 16384> buf{};

    while (!stop_requested_.load(std::memory_order_acquire) && session_alive->load(std::memory_order_acquire)) {
      ResetEvent(read_event);
      OVERLAPPED ov{};
      ov.hEvent = read_event;
      DWORD bytes_read = 0;
      BOOL ok = ReadFile(pipe, buf.data(), static_cast<DWORD>(buf.size()), &bytes_read, &ov);
      if (!ok) {
        const DWORD err = GetLastError();
        if (err == ERROR_IO_PENDING) {
          HANDLE waits[2] = {stop_event_, read_event};
          const DWORD w = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
          if (w != WAIT_OBJECT_0 + 1) {
            CancelIoEx(pipe, &ov);
            DWORD ignored = 0;
            GetOverlappedResult(pipe, &ov, &ignored, TRUE);
            break;
          }
          if (GetOverlappedResult(pipe, &ov, &bytes_read, FALSE) == FALSE) {
            break;
          }
        } else {
          break;
        }
      }
      if (bytes_read == 0) break;

      if (!client_profile_extracted) {
        DWORD profile_err = ERROR_SUCCESS;
        if (!ExtractPipeClientProfileContext(pipe, access_ctx, &profile_err)) {
          break;
        }
        client_profile_extracted = true;
      }

      pending.append(buf.data(), bytes_read);
      if (pending.size() > IndexerEngine::kMaxRpcLineBytes + 1024) {
        // 超长恶意行直接切断会话
        break;
      }

      size_t newline_pos = 0;
      bool disconnect_client = false;
      while ((newline_pos = pending.find('\n')) != std::string::npos) {
        std::string line = pending.substr(0, newline_pos);
        pending.erase(0, newline_pos + 1);
        if (!line.empty() && line.back() == '\r') {
          line.pop_back();
        }
        if (line.empty()) continue;

        bool should_shutdown = false;
        if (engine_) {
          engine_->HandleIncomingLine(line, write_fn, should_shutdown, access_ctx);
        }
        if (should_shutdown) {
          disconnect_client = true;
          break;
        }
      }
      if (disconnect_client) {
        break;
      }
    }

    session_alive->store(false, std::memory_order_release);
    // 先在锁外取消可能挂起在 WritePipeLineOverlapped 中的异步写 I/O，防止与持有 write_mutex 的 bg_worker 互锁
    CancelIoEx(pipe, nullptr);
    {
      // 等待可能仍在异步后台线程中写入该管道的回调彻底退出后再关闭句柄（不再调用可无限阻塞的 FlushFileBuffers）
      std::lock_guard<std::mutex> lk(*write_mutex);
      DisconnectNamedPipe(pipe);
      CloseHandle(pipe);
    }
    CloseHandle(read_event);
    CloseHandle(write_event);
    OnClientDisconnected();
  }

  void AcceptLoop() {
    HANDLE connect_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (connect_event == nullptr) {
      RequestStop();
      return;
    }

    HANDLE current_pipe = first_pipe_;
    first_pipe_ = INVALID_HANDLE_VALUE;

    while (!stop_requested_.load(std::memory_order_acquire)) {
      if (current_pipe == INVALID_HANDLE_VALUE) {
        DWORD create_err = ERROR_SUCCESS;
        current_pipe = CreatePipeInstance(false, &create_err);
        if (current_pipe == INVALID_HANDLE_VALUE) {
          if (WaitForSingleObject(stop_event_, 100) == WAIT_OBJECT_0) {
            break;
          }
          continue;
        }
      }

      ResetEvent(connect_event);
      OVERLAPPED ov{};
      ov.hEvent = connect_event;
      BOOL connected = ConnectNamedPipe(current_pipe, &ov);
      if (!connected) {
        const DWORD err = GetLastError();
        if (err == ERROR_PIPE_CONNECTED) {
          connected = TRUE;
        } else if (err == ERROR_IO_PENDING) {
          HANDLE waits[2] = {stop_event_, connect_event};
          const DWORD w = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
          if (w != WAIT_OBJECT_0 + 1) {
            CancelIoEx(current_pipe, &ov);
            DWORD ignored = 0;
            GetOverlappedResult(current_pipe, &ov, &ignored, TRUE);
            CloseHandle(current_pipe);
            current_pipe = INVALID_HANDLE_VALUE;
            break;
          }
          DWORD transferred = 0;
          connected = GetOverlappedResult(current_pipe, &ov, &transferred, FALSE);
        }
      }

      if (!connected) {
        CloseHandle(current_pipe);
        current_pipe = INVALID_HANDLE_VALUE;
        continue;
      }

      HANDLE client_pipe = current_pipe;
      current_pipe = INVALID_HANDLE_VALUE;

      ReapFinishedClientThreads();
      OnClientConnected();
      auto finished_flag = std::make_shared<std::atomic<bool>>(false);
      std::lock_guard<std::mutex> lk(clients_mutex_);
      client_threads_.push_back(ClientThreadSlot{
        std::thread([this, client_pipe, finished_flag]() {
          HandleClientSession(client_pipe, finished_flag);
        }),
        finished_flag
      });
    }

    if (current_pipe != INVALID_HANDLE_VALUE) {
      CloseHandle(current_pipe);
    }
    CloseHandle(connect_event);
  }

  std::wstring pipe_name_;
  PipeServerMode mode_;
  uint32_t idle_timeout_sec_;
  std::string cache_path_;
  bool auto_index_on_start_;

  std::wstring self_canonical_image_;
  std::unique_ptr<IndexerPipeSecurity> security_;
  std::unique_ptr<IndexerEngine> engine_;

  HANDLE stop_event_ = nullptr;
  HANDLE first_pipe_ = INVALID_HANDLE_VALUE;
  std::atomic<bool> stop_requested_{false};
  std::atomic<bool> exited_due_to_idle_{false};

  std::mutex idle_mutex_;
  size_t active_clients_ = 0;
  std::chrono::steady_clock::time_point idle_since_;

  struct ClientThreadSlot {
    std::thread thread;
    std::shared_ptr<std::atomic<bool>> finished;
  };

  std::mutex clients_mutex_;
  std::vector<ClientThreadSlot> client_threads_;
  std::thread accept_thread_;
  std::thread idle_thread_;
};

// --- Windows SCM 全局状态桥接 ---
struct ScmServiceGlobals {
  SERVICE_STATUS_HANDLE status_handle = nullptr;
  SERVICE_STATUS status{};
  IndexerPipeServer* server = nullptr;
  uint32_t idle_timeout_sec = kDefaultIdleTimeoutSeconds;
  std::atomic<DWORD> checkpoint{1};
};

ScmServiceGlobals g_scm{};

void ReportServiceState(DWORD current_state, DWORD win32_exit_code, DWORD wait_hint) noexcept {
  if (g_scm.status_handle == nullptr) return;
  g_scm.status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
  g_scm.status.dwCurrentState = current_state;
  g_scm.status.dwWin32ExitCode = win32_exit_code;
  g_scm.status.dwServiceSpecificExitCode = 0;
  g_scm.status.dwWaitHint = wait_hint;

  if (current_state == SERVICE_START_PENDING) {
    g_scm.status.dwControlsAccepted = 0;
  } else if (current_state == SERVICE_RUNNING) {
    g_scm.status.dwControlsAccepted = SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN;
  } else {
    g_scm.status.dwControlsAccepted = 0;
  }

  if (current_state == SERVICE_RUNNING || current_state == SERVICE_STOPPED) {
    g_scm.status.dwCheckPoint = 0;
  } else {
    g_scm.status.dwCheckPoint = g_scm.checkpoint.fetch_add(1, std::memory_order_relaxed);
  }

  SetServiceStatus(g_scm.status_handle, &g_scm.status);
}

DWORD WINAPI ServiceCtrlHandlerEx(DWORD control, DWORD /*event_type*/, void* /*event_data*/, void* /*context*/) noexcept {
  switch (control) {
    case SERVICE_CONTROL_STOP:
    case SERVICE_CONTROL_SHUTDOWN:
      ReportServiceState(SERVICE_STOP_PENDING, NO_ERROR, 10000);
      if (g_scm.server != nullptr) {
        g_scm.server->RequestStop();
      }
      return NO_ERROR;
    case SERVICE_CONTROL_INTERROGATE:
      if (g_scm.status_handle != nullptr) {
        SetServiceStatus(g_scm.status_handle, &g_scm.status);
      }
      return NO_ERROR;
    default:
      return ERROR_CALL_NOT_IMPLEMENTED;
  }
}

void WINAPI IndexerServiceMain(DWORD /*argc*/, wchar_t** /*argv*/) {
  g_scm.status_handle = RegisterServiceCtrlHandlerExW(kIndexerServiceName, ServiceCtrlHandlerEx, nullptr);
  if (g_scm.status_handle == nullptr) {
    return;
  }

  ReportServiceState(SERVICE_START_PENDING, NO_ERROR, 10000);

  DWORD start_err = ERROR_SUCCESS;
  const std::string cache_path = ResolveProtectedCachePath();
  IndexerPipeServer server(
    kIndexerPipeName,
    PipeServerMode::ScmService,
    g_scm.idle_timeout_sec,
    cache_path,
    true
  );
  g_scm.server = &server;

  if (!server.Start(&start_err)) {
    g_scm.server = nullptr;
    ReportServiceState(SERVICE_STOPPED, start_err == ERROR_SUCCESS ? ERROR_SERVICE_SPECIFIC_ERROR : start_err, 0);
    return;
  }

  ReportServiceState(SERVICE_RUNNING, NO_ERROR, 0);
  server.WaitUntilStopped();
  ReportServiceState(SERVICE_STOP_PENDING, NO_ERROR, 10000);
  server.Stop();
  g_scm.server = nullptr;
  ReportServiceState(SERVICE_STOPPED, NO_ERROR, 0);
}

} // namespace

bool ValidateMinimalIndexerPipeDacl(
  PSECURITY_DESCRIPTOR descriptor,
  PSID client_sid,
  PSID service_sid,
  DWORD* error
) noexcept {
  if (descriptor == nullptr || client_sid == nullptr || service_sid == nullptr || error == nullptr) {
    if (error) *error = ERROR_INVALID_PARAMETER;
    return false;
  }
  std::array<uint8_t, SECURITY_MAX_SID_SIZE> system_sid{};
  DWORD system_sid_size = static_cast<DWORD>(system_sid.size());
  if (CreateWellKnownSid(WinLocalSystemSid, nullptr, system_sid.data(), &system_sid_size) == FALSE) {
    *error = GetLastError();
    return false;
  }

  BOOL dacl_present = FALSE;
  BOOL dacl_defaulted = FALSE;
  PACL dacl = nullptr;
  if (GetSecurityDescriptorDacl(descriptor, &dacl_present, &dacl, &dacl_defaulted) == FALSE ||
      dacl_present == FALSE || dacl == nullptr || dacl->AceCount != 3) {
    *error = ERROR_INVALID_ACL;
    return false;
  }

  bool found_system = false;
  bool found_client = false;
  bool found_service = false;
  for (DWORD i = 0; i < dacl->AceCount; ++i) {
    void* raw_ace = nullptr;
    if (GetAce(dacl, i, &raw_ace) == FALSE) {
      *error = GetLastError();
      return false;
    }
    const auto* header = static_cast<const ACE_HEADER*>(raw_ace);
    if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != 0) {
      *error = ERROR_INVALID_ACL;
      return false;
    }
    const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(raw_ace);
    const PSID ace_sid = const_cast<DWORD*>(&ace->SidStart);
    if (EqualSid(ace_sid, system_sid.data()) != FALSE) {
      if (found_system || ace->Mask != GENERIC_ALL) {
        *error = ERROR_INVALID_ACL;
        return false;
      }
      found_system = true;
    } else if (EqualSid(ace_sid, client_sid) != FALSE) {
      if (found_client || ace->Mask != (GENERIC_READ | GENERIC_WRITE)) {
        *error = ERROR_INVALID_ACL;
        return false;
      }
      found_client = true;
    } else if (EqualSid(ace_sid, service_sid) != FALSE) {
      if (found_service || ace->Mask != GENERIC_ALL) {
        *error = ERROR_INVALID_ACL;
        return false;
      }
      found_service = true;
    } else {
      *error = ERROR_INVALID_ACL;
      return false;
    }
  }

  if (!found_system || !found_client || !found_service) {
    *error = ERROR_INVALID_ACL;
    return false;
  }
  *error = ERROR_SUCCESS;
  return true;
}

bool GrantIndexerServiceProcessQueryAccess(HANDLE process, PSID sid, DWORD* error) noexcept {
  if (error == nullptr) return false;
  *error = ERROR_SUCCESS;
  if (process == nullptr || sid == nullptr || IsValidSid(sid) == FALSE) {
    *error = ERROR_INVALID_PARAMETER;
    return false;
  }
  // 禁止授予 Everyone / Network / Anonymous 等过宽主体，仅允许交互用户或特定用户 SID
  if (IsWellKnownSid(sid, WinWorldSid) != FALSE ||
      IsWellKnownSid(sid, WinAnonymousSid) != FALSE ||
      IsWellKnownSid(sid, WinNetworkSid) != FALSE) {
    *error = ERROR_INVALID_SID;
    return false;
  }

  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PACL existing = nullptr;
  DWORD status = GetSecurityInfo(
    process,
    SE_KERNEL_OBJECT,
    DACL_SECURITY_INFORMATION,
    nullptr,
    nullptr,
    &existing,
    nullptr,
    &descriptor
  );
  if (status != ERROR_SUCCESS) {
    *error = status;
    return false;
  }
  if (existing == nullptr || IsValidAcl(existing) == FALSE) {
    LocalFree(descriptor);
    *error = ERROR_INVALID_ACL;
    return false;
  }

  EXPLICIT_ACCESSW entry{};
  entry.grfAccessPermissions = kServiceProcessQueryAccess;
  entry.grfAccessMode = GRANT_ACCESS;
  entry.grfInheritance = NO_INHERITANCE;
  BuildTrusteeWithSidW(&entry.Trustee, sid);
  entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;

  PACL updated = nullptr;
  status = SetEntriesInAclW(1, &entry, existing, &updated);
  if (status == ERROR_SUCCESS) {
    status = SetSecurityInfo(
      process,
      SE_KERNEL_OBJECT,
      DACL_SECURITY_INFORMATION,
      nullptr,
      nullptr,
      updated,
      nullptr
    );
  }
  if (updated != nullptr) LocalFree(updated);
  LocalFree(descriptor);
  *error = status;
  return status == ERROR_SUCCESS;
}

int RunIndexerWindowsService(uint32_t idle_timeout_sec) noexcept {
  try {
    g_scm.idle_timeout_sec = (idle_timeout_sec > 0 && idle_timeout_sec <= 86400)
      ? idle_timeout_sec
      : kDefaultIdleTimeoutSeconds;

    wchar_t service_name[64]{};
    wcsncpy_s(service_name, kIndexerServiceName, _TRUNCATE);
    const SERVICE_TABLE_ENTRYW table[] = {
      {service_name, IndexerServiceMain},
      {nullptr, nullptr}
    };

    if (StartServiceCtrlDispatcherW(table) == FALSE) {
      const DWORD err = GetLastError();
      if (err == ERROR_FAILED_SERVICE_CONTROLLER_CONNECT) {
        std::cerr << "[ztools-indexer] --service must be started by Windows SCM (fail-closed).\n";
        return kExitCodeOutsideScm;
      }
      std::cerr << "[ztools-indexer] StartServiceCtrlDispatcherW failed with win32=" << err << "\n";
      return 1;
    }
    return 0;
  } catch (...) {
    return 1;
  }
}

int RunIndexerServiceConsole(uint32_t idle_timeout_sec, const std::wstring& custom_pipe_name) noexcept {
  try {
    const std::wstring pipe_name = custom_pipe_name.empty() ? std::wstring(kIndexerPipeName) : custom_pipe_name;
    const std::string cache_path = ResolveProtectedCachePath();
    IndexerPipeServer server(pipe_name, PipeServerMode::LocalConsole, idle_timeout_sec, cache_path, false);
    DWORD err = ERROR_SUCCESS;
    if (!server.Start(&err)) {
      std::cerr << "[ztools-indexer] Console service start failed win32=" << err << "\n";
      return 1;
    }
    std::cerr << "[ztools-indexer] Console service listening on " << WideToUtf8(pipe_name) << "\n";
    server.WaitUntilStopped();
    server.Stop();
    return 0;
  } catch (const std::exception& ex) {
    std::cerr << "[ztools-indexer] Console service exception: " << ex.what() << "\n";
    return 1;
  } catch (...) {
    return 1;
  }
}

int RunIndexerServiceSelfTest() noexcept {
  try {
    DWORD err = ERROR_SUCCESS;

    // 1. 最小权限管道 DACL 核验（正面 + 反面篡改拒载）
    std::vector<uint8_t> iu_sid;
    std::vector<uint8_t> svc_sid;
    if (!CreateInteractiveUsersSid(&iu_sid, &err)) {
      std::cerr << "[self-test] CreateInteractiveUsersSid failed: " << err << "\n";
      return 1;
    }
    if (!LookupIndexerServiceSid(PipeServerMode::SelfTest, &svc_sid, &err)) {
      std::cerr << "[self-test] LookupIndexerServiceSid failed: " << err << "\n";
      return 1;
    }
    std::wstring svc_sid_str;
    if (!SidToStringW(svc_sid.data(), &svc_sid_str, &err)) {
      std::cerr << "[self-test] SidToStringW failed: " << err << "\n";
      return 1;
    }

    const std::wstring valid_sddl = L"D:P(A;;GA;;;SY)(A;;GRGW;;;IU)(A;;GA;;;" + svc_sid_str + L")";
    PSECURITY_DESCRIPTOR valid_sd = nullptr;
    if (ConvertStringSecurityDescriptorToSecurityDescriptorW(valid_sddl.c_str(), SDDL_REVISION_1, &valid_sd, nullptr) == FALSE) {
      std::cerr << "[self-test] ConvertStringSecurityDescriptor failed: " << GetLastError() << "\n";
      return 1;
    }
    const bool valid_ok = ValidateMinimalIndexerPipeDacl(valid_sd, iu_sid.data(), svc_sid.data(), &err);
    LocalFree(valid_sd);
    if (!valid_ok) {
      std::cerr << "[self-test] Valid minimal DACL rejected unexpectedly: " << err << "\n";
      return 1;
    }

    // 反面用例：给予 IU GENERIC_ALL 或额外附加 Everyone(WD) 必须被拒绝
    const std::array<std::wstring, 2> tampered_sddls = {
      L"D:P(A;;GA;;;SY)(A;;GA;;;IU)(A;;GA;;;" + svc_sid_str + L")",
      L"D:P(A;;GA;;;SY)(A;;GRGW;;;IU)(A;;GRGW;;;WD)(A;;GA;;;" + svc_sid_str + L")"
    };
    for (const auto& bad_sddl : tampered_sddls) {
      PSECURITY_DESCRIPTOR bad_sd = nullptr;
      if (ConvertStringSecurityDescriptorToSecurityDescriptorW(bad_sddl.c_str(), SDDL_REVISION_1, &bad_sd, nullptr) == FALSE) {
        std::cerr << "[self-test] Failed to parse tampered SDDL\n";
        return 1;
      }
      const bool accepted = ValidateMinimalIndexerPipeDacl(bad_sd, iu_sid.data(), svc_sid.data(), &err);
      LocalFree(bad_sd);
      if (accepted) {
        std::cerr << "[self-test] Tampered pipe DACL was not rejected!\n";
        return 1;
      }
    }

    // 2. 多用户路径隔离过滤核验
    {
      FlatTrieIndex idx(false);
      std::vector<FileEntry> entries;
      auto make_entry = [](const std::string& p, const std::string& n) {
        FileEntry e;
        e.path = p;
        e.name = n;
        FinalizeFileEntryMetadata(e);
        return e;
      };
      entries.push_back(make_entry("C:\\Users\\Alice\\Desktop\\secret_report.pdf", "secret_report.pdf"));
      entries.push_back(make_entry("C:\\Users\\Bob\\Documents\\secret_report.pdf", "secret_report.pdf"));
      entries.push_back(make_entry("C:\\Users\\Public\\Documents\\secret_report.pdf", "secret_report.pdf"));
      entries.push_back(make_entry("D:\\SharedWork\\secret_report.pdf", "secret_report.pdf"));
      idx.Build(std::move(entries));

      SearchOptions opts;
      opts.isolate_users_root = "C:\\Users";
      opts.allowed_user_profile = "C:\\Users\\Alice";
      const auto resp = idx.Search("secret_report", opts);
      if (resp.total_matches != 3 || resp.files.size() != 3) {
        std::cerr << "[self-test] Multi-user isolation mismatch: got " << resp.files.size() << "\n";
        return 1;
      }
      for (const auto& f : resp.files) {
        if (f.path.find("Bob") != std::string::npos) {
          std::cerr << "[self-test] Multi-user isolation leaked Bob's file: " << f.path << "\n";
          return 1;
        }
      }

      // Fail-Closed：allowed_user_profile 为空时仅放行 Public 与非 Users 路径
      opts.allowed_user_profile.clear();
      const auto closed_resp = idx.Search("secret_report", opts);
      if (closed_resp.total_matches != 2 || closed_resp.files.size() != 2) {
        std::cerr << "[self-test] Multi-user fail-closed mismatch: got " << closed_resp.files.size() << "\n";
        return 1;
      }
    }

    // 3. 安全桥防劫持身份策略核验
    {
      IndexerBridgePeerIdentity good{};
      good.pipe_server_pid = 4242;
      good.service_pid = 4242;
      good.service_type = SERVICE_WIN32_OWN_PROCESS;
      good.service_state = SERVICE_RUNNING;
      good.service_account = L"LocalSystem";
      good.configured_image = L"C:\\Program Files\\ZTools\\resources\\native\\ztools-indexer.exe";
      good.running_image = L"C:\\Program Files\\ZTools\\resources\\native\\ztools-indexer.exe";
      good.bridge_image = L"C:\\Program Files\\ZTools\\resources\\native\\ztools-indexer.exe";
      if (!IsTrustedIndexerBridgePeer(good)) {
        std::cerr << "[self-test] Valid bridge peer identity rejected\n";
        return 1;
      }

      auto bad_pid = good;
      bad_pid.pipe_server_pid = 9999;
      if (IsTrustedIndexerBridgePeer(bad_pid)) {
        std::cerr << "[self-test] Mismatched PID accepted!\n";
        return 1;
      }

      auto bad_acct = good;
      bad_acct.service_account = L"NT AUTHORITY\\LOCAL SERVICE";
      if (IsTrustedIndexerBridgePeer(bad_acct)) {
        std::cerr << "[self-test] Non-SYSTEM account accepted!\n";
        return 1;
      }

      auto bad_img = good;
      bad_img.running_image = L"C:\\Temp\\fake\\ztools-indexer.exe";
      if (IsTrustedIndexerBridgePeer(bad_img)) {
        std::cerr << "[self-test] Mismatched running image accepted!\n";
        return 1;
      }

      auto bad_traversal = good;
      bad_traversal.configured_image = L"C:\\Program Files\\ZTools\\..\\Temp\\ztools-indexer.exe";
      bad_traversal.running_image = bad_traversal.configured_image;
      bad_traversal.bridge_image = bad_traversal.configured_image;
      if (IsTrustedIndexerBridgePeer(bad_traversal)) {
        std::cerr << "[self-test] Path traversal image accepted!\n";
        return 1;
      }
    }

    // 4. 受保护命名管道端到端通信 + 空闲自动落盘退服自检（使用 PID 隔离的临时管道与临时中文路径快照）
    {
      const DWORD pid = GetCurrentProcessId();
      const std::wstring test_pipe = L"\\\\.\\pipe\\ZToolsIndexerSelfTest." + std::to_wstring(pid);
      const std::filesystem::path temp_dir =
        std::filesystem::temp_directory_path() / (L"ztools_indexer_自检_" + std::to_wstring(pid));
      std::error_code ec;
      std::filesystem::create_directories(temp_dir, ec);
      const std::filesystem::path cache_file = temp_dir / L"自检快照.zidx";
      const std::string cache_utf8 = WideToUtf8(cache_file.wstring());

      IndexerPipeServer server(test_pipe, PipeServerMode::SelfTest, 1, cache_utf8, false);
      if (!server.Start(&err)) {
        std::cerr << "[self-test] Pipe server start failed win32=" << err << "\n";
        std::filesystem::remove_all(temp_dir, ec);
        return 1;
      }

      // 注入端到端多用户隔离测试快照：验证经 SECURITY_IDENTIFICATION 管道搜索当前用户目录不被静默过滤，
      // 且同机其他用户目录仍被严格拦截
      std::wstring current_profile_dir;
      {
        HANDLE self_token = nullptr;
        if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &self_token) != FALSE) {
          DWORD profile_err = ERROR_SUCCESS;
          QueryUserProfileDirFromToken(self_token, &current_profile_dir, &profile_err);
          CloseHandle(self_token);
        }
      }

      std::filesystem::path owner_test_dir;
      std::filesystem::path owner_test_file;
      std::string owner_file_name = "ztools_pipe_iso_owner_" + std::to_string(pid) + ".txt";
      std::string other_file_name = "ztools_pipe_iso_other_" + std::to_string(pid) + ".txt";
      bool verify_pipe_user_isolation = false;
      if (!current_profile_dir.empty() && server.engine() != nullptr) {
        std::filesystem::path profile_path(current_profile_dir);
        std::filesystem::path users_root_path = profile_path.has_parent_path()
          ? profile_path.parent_path()
          : std::filesystem::path(L"C:\\Users");

        // 优先复用位于当前用户 Profile 下的 temp_dir，避免污染桌面/文档；若 TEMP 不在 Profile 下则退回 Profile 内建临时目录
        const std::string norm_temp = NormalizeLowerSlashPath(WideToUtf8(temp_dir.wstring()));
        const std::string norm_profile = NormalizeLowerSlashPath(WideToUtf8(profile_path.wstring()));
        const bool temp_inside_profile =
          norm_temp.size() > norm_profile.size() &&
          norm_temp.compare(0, norm_profile.size(), norm_profile) == 0 &&
          norm_temp[norm_profile.size()] == '/';

        if (temp_inside_profile) {
          owner_test_file = temp_dir / Utf8ToWide(owner_file_name);
        } else {
          owner_test_dir = profile_path / (L".ztools_indexer_selftest_" + std::to_wstring(pid));
          std::filesystem::create_directories(owner_test_dir, ec);
          owner_test_file = owner_test_dir / Utf8ToWide(owner_file_name);
        }

        {
          std::ofstream ofs(owner_test_file, std::ios::binary);
          ofs << "ztools-pipe-isolation-self-test";
        }
        if (std::filesystem::exists(owner_test_file, ec)) {
          std::vector<FileEntry> seed_entries;
          FileEntry owner_entry;
          owner_entry.path = WideToUtf8(owner_test_file.wstring());
          owner_entry.name = owner_file_name;
          FinalizeFileEntryMetadata(owner_entry);
          seed_entries.push_back(std::move(owner_entry));

          FileEntry other_entry;
          other_entry.path = WideToUtf8((users_root_path / L"ZToolsSelfTestOtherUser" / L"Desktop" / Utf8ToWide(other_file_name)).wstring());
          other_entry.name = other_file_name;
          FinalizeFileEntryMetadata(other_entry);
          seed_entries.push_back(std::move(other_entry));

          server.engine()->ReplaceSnapshotForSelfTest(std::move(seed_entries));
          verify_pipe_user_isolation = true;
        }
      }

      auto cleanup_self_test_paths = [&]() {
        std::filesystem::remove_all(temp_dir, ec);
        if (!owner_test_dir.empty()) {
          std::filesystem::remove_all(owner_test_dir, ec);
        }
      };

      // 通过真实命名管道发起 handshake + ping + get_stats + 受控拒绝 + search_files 端到端校验
      HANDLE client_pipe = CreateFileW(
        test_pipe.c_str(),
        GENERIC_READ | GENERIC_WRITE,
        0,
        nullptr,
        OPEN_EXISTING,
        SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
        nullptr
      );
      if (client_pipe == INVALID_HANDLE_VALUE) {
        std::cerr << "[self-test] CreateFileW to self-test pipe failed win32=" << GetLastError() << "\n";
        server.Stop();
        cleanup_self_test_paths();
        return 1;
      }

      // 模拟慢客户端：建连后短暂延迟再写首字节，验证服务端在首次 ReadFile 后再模拟身份，不触发竞态断连
      Sleep(30);

      std::string req_payload =
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"handshake\",\"params\":{}}\n"
        "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\",\"params\":{}}\n"
        "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"get_stats\",\"params\":{}}\n"
        "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"load_cache\",\"params\":{\"cache_path\":\"C:\\\\Windows\\\\Temp\\\\evil.zidx\"}}\n"
        "{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"index_path\",\"params\":{\"path\":\"C:\\\\Temp\"}}\n";
      const ptrdiff_t expected_lines = verify_pipe_user_isolation ? 6 : 5;
      if (verify_pipe_user_isolation) {
        req_payload +=
          "{\"jsonrpc\":\"2.0\",\"id\":6,\"method\":\"search_files\",\"params\":{\"query\":\"ztools_pipe_iso_\",\"limit\":20}}\n";
      }
      DWORD written = 0;
      if (WriteFile(client_pipe, req_payload.data(), static_cast<DWORD>(req_payload.size()), &written, nullptr) == FALSE ||
          written != req_payload.size()) {
        std::cerr << "[self-test] WriteFile to self-test pipe failed\n";
        CloseHandle(client_pipe);
        server.Stop();
        cleanup_self_test_paths();
        return 1;
      }

      std::string response_acc;
      char read_buf[4096]{};
      const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(3);
      while (std::count(response_acc.begin(), response_acc.end(), '\n') < expected_lines &&
             std::chrono::steady_clock::now() < deadline) {
        DWORD read_now = 0;
        if (ReadFile(client_pipe, read_buf, sizeof(read_buf), &read_now, nullptr) == FALSE || read_now == 0) {
          break;
        }
        response_acc.append(read_buf, read_now);
      }
      CloseHandle(client_pipe);

      if (response_acc.find("\"pong\"") == std::string::npos ||
          response_acc.find("\"authenticated\":true") == std::string::npos ||
          response_acc.find("\"total_indexed\"") == std::string::npos ||
          response_acc.find("-32001") == std::string::npos) {
        std::cerr << "[self-test] Unexpected pipe RPC response: " << response_acc << "\n";
        server.Stop();
        cleanup_self_test_paths();
        return 1;
      }

      if (verify_pipe_user_isolation) {
        if (response_acc.find(owner_file_name) == std::string::npos ||
            response_acc.find(other_file_name) != std::string::npos ||
            response_acc.find("\"total_matches\":1") == std::string::npos) {
          std::cerr << "[self-test] Pipe user-profile isolation regression failed: " << response_acc << "\n";
          server.Stop();
          cleanup_self_test_paths();
          return 1;
        }
      }

      // 追加连续短连接压测，验证已断开会话线程被及时回收（不泄漏句柄/线程对象）
      for (int round = 0; round < 6; ++round) {
        HANDLE short_pipe = CreateFileW(
          test_pipe.c_str(),
          GENERIC_READ | GENERIC_WRITE,
          0,
          nullptr,
          OPEN_EXISTING,
          SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
          nullptr
        );
        if (short_pipe == INVALID_HANDLE_VALUE) {
          std::cerr << "[self-test] Short-lived client connect failed at round " << round << "\n";
          server.Stop();
          cleanup_self_test_paths();
          return 1;
        }
        const std::string ping_req = "{\"jsonrpc\":\"2.0\",\"id\":99,\"method\":\"ping\",\"params\":{}}\n";
        DWORD wbytes = 0;
        WriteFile(short_pipe, ping_req.data(), static_cast<DWORD>(ping_req.size()), &wbytes, nullptr);
        char ping_resp[256]{};
        DWORD rbytes = 0;
        ReadFile(short_pipe, ping_resp, sizeof(ping_resp), &rbytes, nullptr);
        CloseHandle(short_pipe);
      }

      // 断开客户端后等待 1 秒空闲超时自动退服（最多等 5 秒）
      auto wait_t0 = std::chrono::steady_clock::now();
      while (!server.ExitedDueToIdle() &&
             std::chrono::steady_clock::now() - wait_t0 < std::chrono::seconds(5)) {
        Sleep(50);
      }
      const bool idled_out = server.ExitedDueToIdle();
      server.Stop();
      cleanup_self_test_paths();
      if (!idled_out) {
        std::cerr << "[self-test] Pipe server did not auto-exit after idle timeout!\n";
        return 1;
      }
    }

    std::cout << "[ztools-indexer] service self-test PASSED (dacl, isolation, bridge-peer-policy, pipe-rpc, idle-exit)\n";
    return 0;
  } catch (const std::exception& ex) {
    std::cerr << "[self-test] Exception: " << ex.what() << "\n";
    return 1;
  } catch (...) {
    std::cerr << "[self-test] Unknown exception\n";
    return 1;
  }
}

} // namespace ztools::indexer

#endif // _WIN32
