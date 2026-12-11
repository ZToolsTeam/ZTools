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
// 按卷维护裁剪后的 FRN -> DirNode 与有界 FRN -> RawItem 映射，仅响应创建/删除/重命名事件，
// 实时拦截黑名单与 AppData/ProgramData 非走廊子树噪声，以防抖批量生成有界配额条目并回调原子切换快照；
// 支持 CancelIoEx 瞬时停止，线程退出时立即归还常驻容器内存与句柄，日志失效时触发带配额单卷重扫。
class UsnRealtimeWatcher {
public:
  struct VolumeSeed {
    std::wstring drive_prefix; // 例如 L"C:"
    std::string root_utf8;     // 例如 "C:\\"
    uint64_t journal_id = 0;
    int64_t next_usn = 0;
    size_t max_entries = 0;    // 单卷配额上限（0 表示仅用于单测无界场景，生产必传正数配额）
    std::unordered_map<uint64_t, UsnJournalScanner::DirNode> dir_map;
    std::vector<UsnJournalScanner::RawItem> raw_items;
  };

  using VolumeCommitCallback = std::function<void(const std::string& root_utf8, std::vector<FileEntry>&& updated_entries)>;
  using VolumeRescanCallback = std::function<void(const std::string& root_utf8)>;

  UsnRealtimeWatcher(
    VolumeCommitCallback on_commit,
    VolumeRescanCallback on_rescan,
    uint32_t debounce_ms = 1500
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

    ReapExitedVolumes();

    auto ctx = std::make_shared<VolumeContext>();
    ctx->drive_prefix = seed.drive_prefix;
    ctx->drive_root_utf8 = WideToUtf8(seed.drive_prefix);
    ctx->root_utf8 = seed.root_utf8;
    ctx->journal_id = seed.journal_id;
    ctx->next_usn = seed.next_usn;
    ctx->max_entries = seed.max_entries;
    ctx->dir_map = std::move(seed.dir_map);
    ctx->raw_by_frn.reserve(seed.raw_items.size());
    for (auto& item : seed.raw_items) {
      ctx->raw_by_frn[item.frn] = std::move(item);
    }
    // 立即释放已转存的临时向量内存
    {
      std::vector<UsnJournalScanner::RawItem>().swap(seed.raw_items);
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
    ReapExitedVolumes();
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

  void StopAll(bool permanent = false) {
    std::vector<std::shared_ptr<VolumeContext>> list;
    {
      std::lock_guard<std::mutex> lk(mutex_);
      stopping_all_ = true;
      if (permanent) {
        permanently_stopped_ = true;
      }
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
    StopAll(false);
    std::lock_guard<std::mutex> lk(mutex_);
    if (!permanently_stopped_) {
      stopping_all_ = false;
    }
  }

  size_t ActiveVolumeCount() const {
    std::lock_guard<std::mutex> lk(mutex_);
    size_t active = 0;
    for (const auto& [_, ctx] : volumes_) {
      if (ctx && !ctx->loop_exited.load(std::memory_order_acquire)) {
        ++active;
      }
    }
    return active;
  }

  // 供扫描端同时收集裁剪后的有效 RawItem 与 VolumeSeed（避免重复跑两遍 MFT，也绝不缓存黑名单子树下的垃圾项）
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
    // 仅将通过黑名单/走廊/深度与配额过滤的存活 RawItem 交给监听器常驻，立斩 70%+ 冗余内存
    std::vector<UsnJournalScanner::RawItem> kept_raw_items;
    UsnJournalScanner::ResolveEntries(
      drive_root_utf8,
      "",
      dir_map,
      raw_items,
      out_entries,
      cancel_flag,
      max_entries,
      &kept_raw_items
    );
    // 立即释放未剪枝的原始 raw_items（可能达数百万条）
    {
      std::vector<UsnJournalScanner::RawItem>().swap(raw_items);
    }

    // 对 dir_map 同步标记位于 AppData/ProgramData 非走廊或 Program Files 超深子树中的目录为 excluded 并清空名称，减少常驻内存
    for (auto& [frn, node] : dir_map) {
      if (node.excluded) continue;
      if (UsnJournalScanner::EvaluateParentFrnPolicy(frn, drive_root_utf8, dir_map) ==
          UsnJournalScanner::DirPathPolicy::ExcludeSubtree) {
        node.excluded = true;
        std::string().swap(node.name);
      }
    }

    out_seed.drive_prefix = drive_prefix;
    out_seed.root_utf8 = drive_root_utf8 + "\\";
    out_seed.journal_id = static_cast<uint64_t>(journalData.UsnJournalID);
    out_seed.next_usn = static_cast<int64_t>(journalData.NextUsn);
    out_seed.max_entries = max_entries;
    out_seed.dir_map = std::move(dir_map);
    out_seed.raw_items = std::move(kept_raw_items);

    return out_entries.size() > before_count || !out_seed.raw_items.empty();
  }

  // 供单元测试直接验证单条增量记录的排除/配额与删除回收策略
  static bool ApplyUsnRecordForTest(
    const std::string& drive_root_utf8,
    size_t max_entries,
    std::unordered_map<uint64_t, UsnJournalScanner::DirNode>& dir_map,
    std::unordered_map<uint64_t, UsnJournalScanner::RawItem>& raw_by_frn,
    const USN_RECORD_V2* record
  ) {
    VolumeContext ctx;
    ctx.drive_root_utf8 = drive_root_utf8;
    ctx.max_entries = max_entries;
    ctx.dir_map = std::move(dir_map);
    ctx.raw_by_frn = std::move(raw_by_frn);
    const bool changed = ApplyUsnRecordStatic(ctx, record);
    dir_map = std::move(ctx.dir_map);
    raw_by_frn = std::move(ctx.raw_by_frn);
    return changed;
  }

private:
  struct VolumeContext {
    std::wstring drive_prefix;
    std::string drive_root_utf8;
    std::string root_utf8;
    uint64_t journal_id = 0;
    int64_t next_usn = 0;
    size_t max_entries = 0;
    std::unordered_map<uint64_t, UsnJournalScanner::DirNode> dir_map;
    std::unordered_map<uint64_t, UsnJournalScanner::RawItem> raw_by_frn;
    HANDLE vol_handle = INVALID_HANDLE_VALUE;
    HANDLE stop_event = nullptr;
    std::atomic<bool> stop_requested{false};
    std::atomic<bool> loop_exited{false};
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

  void ReapExitedVolumes() {
    std::vector<std::shared_ptr<VolumeContext>> dead;
    {
      std::lock_guard<std::mutex> lk(mutex_);
      for (auto it = volumes_.begin(); it != volumes_.end();) {
        if (!it->second || it->second->loop_exited.load(std::memory_order_acquire)) {
          dead.push_back(std::move(it->second));
          it = volumes_.erase(it);
        } else {
          ++it;
        }
      }
    }
    for (auto& ctx : dead) {
      TerminateContext(ctx);
    }
  }

  static void ReleaseContextContainers(VolumeContext& ctx) noexcept {
    std::unordered_map<uint64_t, UsnJournalScanner::RawItem>().swap(ctx.raw_by_frn);
    std::unordered_map<uint64_t, UsnJournalScanner::DirNode>().swap(ctx.dir_map);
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
    if (ctx->worker.joinable() && ctx->worker.get_id() != std::this_thread::get_id()) {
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
    ReleaseContextContainers(*ctx);
  }

  static bool ApplyUsnRecordStatic(VolumeContext& ctx, const USN_RECORD_V2* record) {
    if (record == nullptr) return false;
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
      if (removed_raw && ctx.raw_by_frn.bucket_count() > 65536 && ctx.raw_by_frn.load_factor() < 0.25f) {
        ctx.raw_by_frn.rehash(0);
      }
      return removed_raw || removed_dir;
    }

    // 仅处理真正影响名称/路径拓扑的创建与重命名新名事件，彻底剔除纯 USN_REASON_CLOSE 写入/扫描噪声
    constexpr DWORD kInterestingMask =
      USN_REASON_FILE_CREATE |
      USN_REASON_RENAME_NEW_NAME;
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

    std::string parent_path;
    const auto parent_policy = UsnJournalScanner::EvaluateParentFrnPolicy(
      parent_frn,
      ctx.drive_root_utf8,
      ctx.dir_map,
      &parent_path
    );

    if (is_dir) {
      bool excluded = UsnJournalScanner::ShouldExcludeDirectoryName(name, attrs) ||
                      parent_policy == UsnJournalScanner::DirPathPolicy::ExcludeSubtree;
      if (!excluded) {
        const std::string full_dir = parent_path + "\\" + name;
        if (UsnJournalScanner::EvaluateDirectoryPathPolicy(full_dir) ==
            UsnJournalScanner::DirPathPolicy::ExcludeSubtree) {
          excluded = true;
        }
      }
      if (excluded) {
        // 若父目录本身已排除，无需为深层子目录无限膨胀 dir_map（仅顶层被排除目录需保留哨兵）
        if (parent_policy != UsnJournalScanner::DirPathPolicy::ExcludeSubtree) {
          ctx.dir_map[frn] = UsnJournalScanner::DirNode{parent_frn, std::string(), true};
        } else {
          ctx.dir_map.erase(frn);
        }
        return ctx.raw_by_frn.erase(frn) > 0;
      }

      ctx.dir_map[frn] = UsnJournalScanner::DirNode{parent_frn, name, false};
      const bool already_exists = (ctx.raw_by_frn.find(frn) != ctx.raw_by_frn.end());
      if (!already_exists && ctx.max_entries > 0 && ctx.raw_by_frn.size() >= ctx.max_entries) {
        return false;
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

    if (parent_policy != UsnJournalScanner::DirPathPolicy::AllowAll) {
      return ctx.raw_by_frn.erase(frn) > 0;
    }

    if (is_system || (attrs & (FILE_ATTRIBUTE_TEMPORARY | FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_VIRTUAL)) != 0) {
      return ctx.raw_by_frn.erase(frn) > 0;
    }

    const bool already_exists = (ctx.raw_by_frn.find(frn) != ctx.raw_by_frn.end());
    if (!already_exists && ctx.max_entries > 0 && ctx.raw_by_frn.size() >= ctx.max_entries) {
      return false;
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
    // 严格传入单卷配额 ctx.max_entries，彻底封死无上限膨胀漏洞
    UsnJournalScanner::ResolveEntries(
      ctx.drive_root_utf8,
      "",
      ctx.dir_map,
      items,
      entries,
      &ctx.stop_requested,
      ctx.max_entries
    );
    if (!ctx.stop_requested.load(std::memory_order_acquire)) {
      on_commit_(ctx.root_utf8, std::move(entries));
    }
  }

  void RunVolumeLoop(const std::shared_ptr<VolumeContext>& ctx) {
    // 退出守卫：无论正常停止、日志失效或异常退出，立刻归还数百 MB 的 raw_by_frn / dir_map，杜绝上下文滞留泄漏
    struct LoopExitGuard {
      std::shared_ptr<VolumeContext> c;
      ~LoopExitGuard() {
        if (c) {
          ReleaseContextContainers(*c);
          c->loop_exited.store(true, std::memory_order_release);
        }
      }
    } exit_guard{ctx};

    HANDLE io_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (io_event == nullptr) {
      return;
    }

    constexpr DWORD kBufferSize = 64 * 1024;
    std::vector<BYTE> buffer(kBufferSize);

    bool dirty = false;
    size_t pending_changes = 0;
    auto last_change_time = std::chrono::steady_clock::now();

    // 仅订阅影响文件存在性与路径名称的事件，屏蔽高频文件内容写入/关闭噪声
    constexpr DWORD kReasonMask =
      USN_REASON_FILE_CREATE |
      USN_REASON_FILE_DELETE |
      USN_REASON_RENAME_NEW_NAME |
      USN_REASON_RENAME_OLD_NAME;

    try {
      while (!ctx->stop_requested.load(std::memory_order_acquire)) {
        READ_USN_JOURNAL_DATA_V0 read_data{};
        read_data.StartUsn = ctx->next_usn;
        read_data.ReasonMask = kReasonMask;
        read_data.ReturnOnlyOnClose = FALSE;
        // 若已有待防抖提交的变更，采用短超时保证防抖窗到期及时刷出；空闲期 500ms 轮询等待
        read_data.Timeout = dirty ? 2000000ULL : 5000000ULL; // 200ms / 500ms（单位 100ns）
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
              if (ApplyUsnRecordStatic(*ctx, record)) {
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
  uint32_t debounce_ms_ = 1500;
  mutable std::mutex mutex_;
  bool stopping_all_ = false;
  bool permanently_stopped_ = false;
  std::unordered_map<std::string, std::shared_ptr<VolumeContext>> volumes_;
};

} // namespace ztools::indexer

#endif // _WIN32
