#pragma once

#ifdef _WIN32

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <winioctl.h>

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include "file_scanner.hpp"

namespace ztools::indexer {

// Windows NTFS 实时 USN Journal 增量监听器：
// 按卷维护 FRN -> DirNode 与 FRN -> FileEntry 映射，捕获创建/删除/重命名/关闭事件，
// 以 500ms 批量防抖生成该卷最新条目集合并回调上层原子切换不可变快照；
// 支持 CancelIoEx 瞬时停止，日志失效或 JournalID 变化时自动触发单卷重扫重建。
class UsnRealtimeWatcher {
public:
  struct VolumeSeed {
    std::wstring drive_prefix; // 例如 L"C:"
    std::string root_utf8;     // 例如 "C:\\"
    uint64_t journal_id = 0;
    int64_t next_usn = 0;
    std::unordered_map<uint64_t, UsnJournalScanner::DirNode> dir_map;
    std::vector<UsnJournalScanner::RawItem> raw_items;
  };

  using VolumeCommitCallback = std::function<void(const std::string& root_utf8, std::vector<FileEntry>&& updated_entries)>;
  using VolumeRescanCallback = std::function<void(const std::string& root_utf8)>;

  UsnRealtimeWatcher(
    VolumeCommitCallback on_commit,
    VolumeRescanCallback on_rescan,
    uint32_t debounce_ms = 500
  ) : on_commit_(std::move(on_commit)),
      on_rescan_(std::move(on_rescan)),
      debounce_ms_(debounce_ms) {}

  ~UsnRealtimeWatcher() {
    StopAll();
  }

  UsnRealtimeWatcher(const UsnRealtimeWatcher&) = delete;
  UsnRealtimeWatcher& operator=(const UsnRealtimeWatcher&) = delete;

  // 基于单卷 MFT 扫描结果直接建立实时监听（返回是否成功启动）
  bool WatchVolumeFromSeed(VolumeSeed&& seed) {
    if (seed.drive_prefix.size() < 2 || seed.journal_id == 0) {
      return false;
    }

    auto ctx = std::make_shared<VolumeContext>();
    ctx->drive_prefix = seed.drive_prefix;
    ctx->drive_root_utf8 = WideToUtf8(seed.drive_prefix);
    ctx->root_utf8 = seed.root_utf8;
    ctx->journal_id = seed.journal_id;
    ctx->next_usn = seed.next_usn;
    ctx->dir_map = std::move(seed.dir_map);
    ctx->raw_by_frn.reserve(seed.raw_items.size());
    for (auto& item : seed.raw_items) {
      ctx->raw_by_frn[item.frn] = std::move(item);
    }

    ctx->stop_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (ctx->stop_event == nullptr) {
      return false;
    }

    const std::wstring volume_path = L"\\\\.\\" + ctx->drive_prefix;
    ctx->vol_handle = CreateFileW(
      volume_path.c_str(),
      GENERIC_READ,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      nullptr,
      OPEN_EXISTING,
      FILE_FLAG_OVERLAPPED,
      nullptr
    );
    if (ctx->vol_handle == INVALID_HANDLE_VALUE) {
      CloseHandle(ctx->stop_event);
      ctx->stop_event = nullptr;
      return false;
    }

    // 若同盘已有旧监听器，先停止再替换
    StopVolume(ctx->root_utf8);

    {
      std::lock_guard<std::mutex> lk(mutex_);
      if (stopping_all_) {
        CloseHandle(ctx->vol_handle);
        CloseHandle(ctx->stop_event);
        ctx->vol_handle = INVALID_HANDLE_VALUE;
        ctx->stop_event = nullptr;
        return false;
      }
      ctx->worker = std::thread([this, ctx]() {
        RunVolumeLoop(ctx);
      });
      volumes_[NormalizeKey(ctx->root_utf8)] = ctx;
    }
    return true;
  }

  void StopVolume(const std::string& root_utf8) {
    std::shared_ptr<VolumeContext> target;
    {
      std::lock_guard<std::mutex> lk(mutex_);
      auto it = volumes_.find(NormalizeKey(root_utf8));
      if (it == volumes_.end()) return;
      target = std::move(it->second);
      volumes_.erase(it);
    }
    TerminateContext(target);
  }

  void StopAll() {
    std::vector<std::shared_ptr<VolumeContext>> list;
    {
      std::lock_guard<std::mutex> lk(mutex_);
      stopping_all_ = true;
      list.reserve(volumes_.size());
      for (auto& [_, ctx] : volumes_) {
        list.push_back(std::move(ctx));
      }
      volumes_.clear();
    }
    for (auto& ctx : list) {
      TerminateContext(ctx);
    }
  }

  void ResetForStart() {
    StopAll();
    std::lock_guard<std::mutex> lk(mutex_);
    stopping_all_ = false;
  }

  size_t ActiveVolumeCount() const {
    std::lock_guard<std::mutex> lk(mutex_);
    return volumes_.size();
  }

  // 供扫描端同时收集 RawItem 与 VolumeSeed（避免重复跑两遍 MFT）
  static bool ScanVolumeForWatch(
    const std::wstring& target,
    std::vector<FileEntry>& out_entries,
    VolumeSeed& out_seed,
    const std::atomic<bool>* cancel_flag = nullptr,
    size_t max_entries = 0
  ) {
    if (cancel_flag && cancel_flag->load(std::memory_order_relaxed)) {
      return false;
    }

    std::wstring drive_prefix = L"C:";
    if (target.size() >= 2 && target[1] == L':') {
      drive_prefix = target.substr(0, 2);
    }
    const std::wstring volume = L"\\\\.\\" + drive_prefix;
    const std::string drive_root_utf8 = WideToUtf8(drive_prefix);

    HANDLE hVol = CreateFileW(
      volume.c_str(),
      GENERIC_READ,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      nullptr,
      OPEN_EXISTING,
      0,
      nullptr
    );
    if (hVol == INVALID_HANDLE_VALUE) {
      return false;
    }

    USN_JOURNAL_DATA journalData{};
    DWORD bytesReturned = 0;
    if (!DeviceIoControl(hVol, FSCTL_QUERY_USN_JOURNAL, nullptr, 0, &journalData, sizeof(journalData), &bytesReturned, nullptr)) {
      CloseHandle(hVol);
      return false;
    }

    MFT_ENUM_DATA_V0 enumData{};
    enumData.StartFileReferenceNumber = 0;
    enumData.LowUsn = 0;
    enumData.HighUsn = journalData.NextUsn;

    constexpr DWORD kBufferSize = 64 * 1024;
    std::vector<BYTE> buffer(kBufferSize);

    std::vector<UsnJournalScanner::RawItem> raw_items;
    std::unordered_map<uint64_t, UsnJournalScanner::DirNode> dir_map;
    bool cancelled = false;

    while (DeviceIoControl(hVol, FSCTL_ENUM_USN_DATA, &enumData, sizeof(enumData), buffer.data(), kBufferSize, &bytesReturned, nullptr)) {
      if (cancel_flag && cancel_flag->load(std::memory_order_relaxed)) {
        cancelled = true;
        break;
      }
      if (bytesReturned <= sizeof(USN)) break;

      UsnJournalScanner::ParseUsnBuffer(buffer.data(), bytesReturned, dir_map, raw_items, cancel_flag);
      enumData.StartFileReferenceNumber = *reinterpret_cast<DWORDLONG*>(buffer.data());
    }

    CloseHandle(hVol);
    if (cancelled) {
      return false;
    }

    const size_t before_count = out_entries.size();
    UsnJournalScanner::ResolveEntries(drive_root_utf8, "", dir_map, raw_items, out_entries, cancel_flag, max_entries);

    out_seed.drive_prefix = drive_prefix;
    out_seed.root_utf8 = drive_root_utf8 + "\\";
    out_seed.journal_id = static_cast<uint64_t>(journalData.UsnJournalID);
    out_seed.next_usn = static_cast<int64_t>(journalData.NextUsn);
    out_seed.dir_map = std::move(dir_map);
    out_seed.raw_items = std::move(raw_items);

    return out_entries.size() > before_count || !out_seed.raw_items.empty();
  }

private:
  struct VolumeContext {
    std::wstring drive_prefix;
    std::string drive_root_utf8;
    std::string root_utf8;
    uint64_t journal_id = 0;
    int64_t next_usn = 0;
    std::unordered_map<uint64_t, UsnJournalScanner::DirNode> dir_map;
    std::unordered_map<uint64_t, UsnJournalScanner::RawItem> raw_by_frn;
    HANDLE vol_handle = INVALID_HANDLE_VALUE;
    HANDLE stop_event = nullptr;
    std::atomic<bool> stop_requested{false};
    std::thread worker;
  };

  static std::string NormalizeKey(const std::string& raw) {
    std::string out = raw;
    for (char& c : out) {
      if (c == '/') c = '\\';
      if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    if (out.size() == 2 && out[1] == ':') out.push_back('\\');
    return out;
  }

  static void TerminateContext(const std::shared_ptr<VolumeContext>& ctx) {
    if (!ctx) return;
    ctx->stop_requested.store(true, std::memory_order_release);
    if (ctx->stop_event != nullptr) {
      SetEvent(ctx->stop_event);
    }
    if (ctx->vol_handle != INVALID_HANDLE_VALUE) {
      CancelIoEx(ctx->vol_handle, nullptr);
    }
    if (ctx->worker.joinable()) {
      ctx->worker.join();
    }
    if (ctx->vol_handle != INVALID_HANDLE_VALUE) {
      CloseHandle(ctx->vol_handle);
      ctx->vol_handle = INVALID_HANDLE_VALUE;
    }
    if (ctx->stop_event != nullptr) {
      CloseHandle(ctx->stop_event);
      ctx->stop_event = nullptr;
    }
  }

  bool ApplyUsnRecord(VolumeContext& ctx, const USN_RECORD_V2* record) {
    const DWORD reason = record->Reason;
    const uint64_t frn = static_cast<uint64_t>(record->FileReferenceNumber);
    const uint64_t parent_frn = static_cast<uint64_t>(record->ParentFileReferenceNumber);
    const DWORD attrs = record->FileAttributes;
    const bool is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
    const bool is_hidden = (attrs & FILE_ATTRIBUTE_HIDDEN) != 0;
    const bool is_system = (attrs & FILE_ATTRIBUTE_SYSTEM) != 0;

    if ((reason & USN_REASON_FILE_DELETE) != 0) {
      const bool removed_raw = ctx.raw_by_frn.erase(frn) > 0;
      const bool removed_dir = ctx.dir_map.erase(frn) > 0;
      return removed_raw || removed_dir;
    }

    // 仅处理创建、重命名新名或关闭事件，忽略旧名与纯数据写入噪声
    constexpr DWORD kInterestingMask =
      USN_REASON_FILE_CREATE |
      USN_REASON_RENAME_NEW_NAME |
      USN_REASON_CLOSE;
    if ((reason & kInterestingMask) == 0) {
      return false;
    }

    const DWORD fn_offset = record->FileNameOffset;
    const DWORD fn_length = record->FileNameLength;
    if (fn_offset < offsetof(USN_RECORD_V2, FileName) ||
        fn_offset > record->RecordLength ||
        fn_length > record->RecordLength - fn_offset ||
        (fn_length % sizeof(wchar_t)) != 0) {
      return false;
    }

    std::wstring wname(
      reinterpret_cast<const wchar_t*>(reinterpret_cast<const BYTE*>(record) + fn_offset),
      fn_length / sizeof(wchar_t)
    );
    std::string name = WideToUtf8(wname);
    if (name.empty() || name[0] == '$') {
      return false;
    }

    if (is_dir) {
      const bool excluded = UsnJournalScanner::ShouldExcludeDirectoryName(name, attrs);
      ctx.dir_map[frn] = UsnJournalScanner::DirNode{parent_frn, excluded ? std::string() : name, excluded};
      if (excluded) {
        return ctx.raw_by_frn.erase(frn) > 0;
      }
      ctx.raw_by_frn[frn] = UsnJournalScanner::RawItem{
        frn,
        parent_frn,
        std::move(name),
        static_cast<uint64_t>(record->TimeStamp.QuadPart),
        true,
        is_hidden
      };
      return true;
    }

    if (is_system || (attrs & (FILE_ATTRIBUTE_TEMPORARY | FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_VIRTUAL)) != 0) {
      return ctx.raw_by_frn.erase(frn) > 0;
    }

    ctx.raw_by_frn[frn] = UsnJournalScanner::RawItem{
      frn,
      parent_frn,
      std::move(name),
      static_cast<uint64_t>(record->TimeStamp.QuadPart),
      false,
      is_hidden
    };
    return true;
  }

  void CommitVolumeSnapshot(VolumeContext& ctx) {
    if (!on_commit_ || ctx.stop_requested.load(std::memory_order_acquire)) {
      return;
    }
    std::vector<UsnJournalScanner::RawItem> items;
    items.reserve(ctx.raw_by_frn.size());
    for (const auto& [_, item] : ctx.raw_by_frn) {
      items.push_back(item);
    }

    std::vector<FileEntry> entries;
    UsnJournalScanner::ResolveEntries(
      ctx.drive_root_utf8,
      "",
      ctx.dir_map,
      items,
      entries,
      &ctx.stop_requested,
      0
    );
    if (!ctx.stop_requested.load(std::memory_order_acquire)) {
      on_commit_(ctx.root_utf8, std::move(entries));
    }
  }

  void RunVolumeLoop(const std::shared_ptr<VolumeContext>& ctx) {
    HANDLE io_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (io_event == nullptr) {
      return;
    }

    constexpr DWORD kBufferSize = 64 * 1024;
    std::vector<BYTE> buffer(kBufferSize);

    bool dirty = false;
    size_t pending_changes = 0;
    auto last_change_time = std::chrono::steady_clock::now();

    constexpr DWORD kReasonMask =
      USN_REASON_FILE_CREATE |
      USN_REASON_FILE_DELETE |
      USN_REASON_RENAME_NEW_NAME |
      USN_REASON_RENAME_OLD_NAME |
      USN_REASON_CLOSE;

    try {
      while (!ctx->stop_requested.load(std::memory_order_acquire)) {
        READ_USN_JOURNAL_DATA_V0 read_data{};
        read_data.StartUsn = ctx->next_usn;
        read_data.ReasonMask = kReasonMask;
        read_data.ReturnOnlyOnClose = FALSE;
        // 若已有待防抖提交的变更，采用短超时保证 500ms 内及时刷出；空闲期 500ms 轮询等待
        read_data.Timeout = dirty ? 1000000ULL : 5000000ULL; // 100ms / 500ms（单位 100ns）
        read_data.BytesToWaitFor = 1;
        read_data.UsnJournalID = ctx->journal_id;

        ResetEvent(io_event);
        OVERLAPPED ov{};
        ov.hEvent = io_event;
        DWORD bytes_returned = 0;
        BOOL ok = DeviceIoControl(
          ctx->vol_handle,
          FSCTL_READ_USN_JOURNAL,
          &read_data,
          sizeof(read_data),
          buffer.data(),
          kBufferSize,
          &bytes_returned,
          &ov
        );

        DWORD err = ok ? ERROR_SUCCESS : GetLastError();
        if (!ok && err == ERROR_IO_PENDING) {
          HANDLE waits[2] = {ctx->stop_event, io_event};
          const DWORD w = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
          if (w != WAIT_OBJECT_0 + 1 || ctx->stop_requested.load(std::memory_order_acquire)) {
            // 任何非 I/O 完成分支退出前必须取消并同步等待内核释放对栈上 ov 与 buffer 的引用
            CancelIoEx(ctx->vol_handle, &ov);
            DWORD ignored = 0;
            GetOverlappedResult(ctx->vol_handle, &ov, &ignored, TRUE);
            break;
          }
          ok = GetOverlappedResult(ctx->vol_handle, &ov, &bytes_returned, FALSE);
          err = ok ? ERROR_SUCCESS : GetLastError();
        }

        if (!ok) {
          if (err == ERROR_OPERATION_ABORTED || ctx->stop_requested.load(std::memory_order_acquire)) {
            break;
          }
          if (err == ERROR_JOURNAL_ENTRY_DELETED ||
              err == ERROR_JOURNAL_NOT_ACTIVE ||
              err == ERROR_JOURNAL_DELETE_IN_PROGRESS ||
              err == ERROR_INVALID_PARAMETER) {
            if (on_rescan_ && !ctx->stop_requested.load(std::memory_order_acquire)) {
              on_rescan_(ctx->root_utf8);
            }
            break;
          }
          // 短暂 I/O 抖动退避等待，可被 stop_event 瞬时打断
          if (WaitForSingleObject(ctx->stop_event, 500) == WAIT_OBJECT_0) {
            break;
          }
          continue;
        }

        if (bytes_returned >= sizeof(USN)) {
          ctx->next_usn = *reinterpret_cast<const USN*>(buffer.data());
          DWORD offset = sizeof(USN);
          while (offset < bytes_returned) {
            if (bytes_returned - offset < sizeof(USN_RECORD_COMMON_HEADER)) break;
            const auto* header = reinterpret_cast<const USN_RECORD_COMMON_HEADER*>(buffer.data() + offset);
            if (header->RecordLength < sizeof(USN_RECORD_COMMON_HEADER) ||
                header->RecordLength > bytes_returned - offset) {
              break;
            }
            if (header->MajorVersion == 2 && header->RecordLength >= offsetof(USN_RECORD_V2, FileName)) {
              const auto* record = reinterpret_cast<const USN_RECORD_V2*>(buffer.data() + offset);
              if (ApplyUsnRecord(*ctx, record)) {
                dirty = true;
                ++pending_changes;
                last_change_time = std::chrono::steady_clock::now();
              }
            }
            offset += header->RecordLength;
          }
        }

        if (dirty) {
          const auto elapsed_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - last_change_time
          ).count();
          if (elapsed_ms >= static_cast<long long>(debounce_ms_) || pending_changes >= 2000) {
            CommitVolumeSnapshot(*ctx);
            dirty = false;
            pending_changes = 0;
          }
        }
      }
    } catch (...) {
      // 监听线程异常隔离，不拖垮服务进程
    }

    CloseHandle(io_event);
  }

  VolumeCommitCallback on_commit_;
  VolumeRescanCallback on_rescan_;
  uint32_t debounce_ms_ = 500;
  mutable std::mutex mutex_;
  bool stopping_all_ = false;
  std::unordered_map<std::string, std::shared_ptr<VolumeContext>> volumes_;
};

} // namespace ztools::indexer

#endif // _WIN32
