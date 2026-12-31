#pragma once

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <exception>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <utility>
#include <vector>

#include "file_scanner.hpp"
#include "flat_trie.hpp"
#include "index_cache.hpp"
#include "../shared/json_rpc.hpp"

#ifdef _WIN32
#include "usn_watcher.hpp"
#endif

namespace ztools::indexer {

// 客户端访问上下文（服务模式下传入当前管道客户端的 Profile 路径实现多用户隔离）
struct ClientAccessContext {
  bool service_mode = false;
  std::string isolate_users_root;
  std::string allowed_user_profile;
};

struct IndexSnapshot {
  FlatTrieIndex index;
  std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo> tracked_volumes;

  IndexSnapshot() : index(false) {}
};

// 跨模式统一文件索引内核：同时服务于本地 stdin/stdout 侧车与 Windows 64 位 ZToolsIndexerService
class IndexerEngine {
public:
  static constexpr size_t kMaxRpcLineBytes = 4u * 1024u * 1024u;

  struct Options {
    bool enable_usn_watcher = false;
    bool skip_sidecar_token_auth = false;
    std::string default_cache_path;
  };

  explicit IndexerEngine(const Options& options)
      : options_(options),
        snapshot_(std::make_shared<const IndexSnapshot>()),
        active_cache_path_(options.default_cache_path),
        last_drive_mask_(ConcurrentDirectoryScanner::GetLogicalDriveMask()) {
#ifdef _WIN32
    if (options_.enable_usn_watcher) {
      usn_watcher_ = std::make_unique<UsnRealtimeWatcher>(
        [this](const std::string& root_utf8, std::vector<FileEntry>&& updated_entries) {
          EnqueueUsnVolumeUpdate(root_utf8, std::move(updated_entries));
        },
        [this](const std::string& root_utf8) {
          EnqueueUsnVolumeRescan(root_utf8);
        },
        1500
      );
    }
#endif
    bg_worker_ = std::thread([this]() { RunBackgroundLoop(); });
  }

  ~IndexerEngine() {
    Stop();
  }

  IndexerEngine(const IndexerEngine&) = delete;
  IndexerEngine& operator=(const IndexerEngine&) = delete;

  void Stop() {
    bool expected = false;
    if (!stopped_.compare_exchange_strong(expected, true, std::memory_order_acq_rel)) {
      return;
    }

    global_stop_.store(true, std::memory_order_release);
    all_drives_mode_.store(false, std::memory_order_release);
    CancelActiveScan();

#ifdef _WIN32
    if (usn_watcher_) {
      usn_watcher_->StopAll(true);
    }
#endif

    {
      std::lock_guard<std::mutex> lk(bg_mutex_);
      bg_stop_ = true;
      bg_queue_.clear();
    }
    bg_cv_.notify_all();
    if (bg_worker_.joinable()) {
      bg_worker_.join();
    }
  }

  // 服务启动后自动触发一次：先尝试从受保护路径秒载缓存，再异步执行全盘 MFT/USN 索引并开启实时增量
  void StartServiceAutoIndexing(const std::string& cache_path) {
    if (!cache_path.empty()) {
      std::lock_guard<std::mutex> lk(cache_path_mutex_);
      active_cache_path_ = cache_path;
    }

    std::lock_guard<std::mutex> lk(bg_mutex_);
    if (bg_stop_) return;

    if (!cache_path.empty()) {
      BackgroundTask load_task;
      load_task.kind = TaskKind::LoadCache;
      load_task.run = [this, cache_path]() {
        LoadCacheInternal(cache_path);
      };
      bg_queue_.push_back(std::move(load_task));
    }

    BackgroundTask scan_task;
    scan_task.kind = TaskKind::IndexPath;
    auto cancel_token = ReplaceActiveScanTokenLocked();
    scan_task.cancel_token = cancel_token;
    scan_task.run = [this, cache_path, cancel_token]() {
      ztools::sidecar::JsonRpcRequest req;
      req.method = "index_path";
      req.is_notification = true;
      req.params = ztools::sidecar::JsonValue::Object();
      req.params.set("path", ztools::sidecar::JsonValue("*"));
      if (!cache_path.empty()) {
        req.params.set("cache_path", ztools::sidecar::JsonValue(cache_path));
      }
      ExecuteIndexPath(req, cancel_token);
    };
    bg_queue_.push_back(std::move(scan_task));
    bg_cv_.notify_one();
  }

  // 运行期非强制落盘最小间隔：30 分钟（全盘扫描完成与停服/空闲退出前已有 force 强制落盘）
  static constexpr int64_t kDebouncedCachePersistIntervalSec = 1800;

  // 对分页后的 Top-K 命中结果（默认 <= 50 条）核验磁盘存在性（剔除不存在的幽灵条目），并按需懒补齐真实文件大小与修改时间
  static void HydrateWindowsFileStats(std::vector<FileEntry>& files) {
#ifdef _WIN32
    size_t write_idx = 0;
    for (size_t read_idx = 0; read_idx < files.size(); ++read_idx) {
      auto& f = files[read_idx];
      const std::wstring wpath = ToWindowsLongPath(Utf8ToWide(f.path));
      if (!wpath.empty()) {
        WIN32_FILE_ATTRIBUTE_DATA attr{};
        if (GetFileAttributesExW(wpath.c_str(), GetFileExInfoStandard, &attr) != FALSE) {
          const bool need_hydrate = !f.is_dir && f.size == 0;
          if (need_hydrate && (attr.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
            f.size = (static_cast<uint64_t>(attr.nFileSizeHigh) << 32) | attr.nFileSizeLow;
          }
          if (need_hydrate || f.mtime == 0) {
            const uint64_t ft = (static_cast<uint64_t>(attr.ftLastWriteTime.dwHighDateTime) << 32) |
                                attr.ftLastWriteTime.dwLowDateTime;
            if (ft > 0) {
              f.mtime = ft;
            }
          }
        } else {
          const DWORD err = GetLastError();
          if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
            continue;
          }
        }
      }
      if (write_idx != read_idx) {
        files[write_idx] = std::move(f);
      }
      ++write_idx;
    }
    files.resize(write_idx);
#else
    (void)files;
#endif
  }

  // 立即将当前不可变快照原子落盘（供服务空闲 5 分钟退出或 SCM 停服前调用）
  bool SaveSnapshotNow(const std::string& override_cache_path = "") {
    std::string target_path = override_cache_path;
    if (target_path.empty()) {
      std::lock_guard<std::mutex> lk(cache_path_mutex_);
      target_path = active_cache_path_;
    }
    if (target_path.empty()) return false;

    const auto snap = GetSnapshot();
    if (!snap || snap->index.Size() == 0) return false;
    return IndexSnapshotCache::SaveIndex(target_path, snap->index, snap->tracked_volumes);
  }

  // 清空内存快照与 USN 监听器，释放常驻内存
  void ClearIndexMemory() {
    CancelActiveScan();
    all_drives_mode_.store(false, std::memory_order_release);
#ifdef _WIN32
    if (usn_watcher_) {
      usn_watcher_->StopAll(false);
    }
#endif
    SetSnapshot(std::make_shared<const IndexSnapshot>());
  }

  // 仅供服务端内置自检（--service-self-test）注入内存快照，不对外暴露为 RPC 方法
  void ReplaceSnapshotForSelfTest(std::vector<FileEntry>&& entries) {
    auto next = std::make_shared<IndexSnapshot>();
    next->index.Build(std::move(entries));
    SetSnapshot(std::move(next));
  }

#ifdef ZTOOLS_ENABLE_SIDECAR_MOCK
  void SeedMockDataset(size_t count) {
    if (count == 0) return;
    std::vector<FileEntry> entries;
    MockDatasetGenerator::Generate(count, entries);
    auto next = std::make_shared<IndexSnapshot>();
    next->index.Build(std::move(entries));
    SetSnapshot(std::move(next));
  }
#endif

  // 处理单条 JSON-RPC 请求行
  void HandleIncomingLine(
    const std::string& line,
    std::function<void(const std::string&)> write_fn,
    bool& should_shutdown,
    const ClientAccessContext& access_ctx = {}
  ) {
    should_shutdown = false;
    try {
      if (line.size() > kMaxRpcLineBytes) {
        auto err_resp = ztools::sidecar::JsonRpcResponse::Error(
          ztools::sidecar::JsonValue(),
          -32600,
          "Request payload exceeds maximum allowed size"
        );
        write_fn(err_resp.serialize() + "\n");
        return;
      }

      ztools::sidecar::JsonRpcRequest req;
      std::string err;
      if (!ztools::sidecar::ParseJsonRpcRequest(line, req, err)) {
        auto err_resp = ztools::sidecar::JsonRpcResponse::Error(
          ztools::sidecar::JsonValue(),
          -32700,
          "Parse error: " + err
        );
        write_fn(err_resp.serialize() + "\n");
        return;
      }

      // 服务模式下单客户端 shutdown 只断开自身连接，绝不关闭全局 Windows 服务
      if (req.method == "shutdown") {
        if (!req.is_notification) {
          auto ok_resp = ztools::sidecar::JsonRpcResponse::Success(
            req.id,
            ztools::sidecar::JsonValue("bye")
          );
          write_fn(ok_resp.serialize() + "\n");
        }
        should_shutdown = true;
        return;
      }

      if (req.method == "handshake") {
        if (options_.skip_sidecar_token_auth || access_ctx.service_mode) {
          auto auth_res = ztools::sidecar::JsonValue::Object();
          auth_res.set("authenticated", ztools::sidecar::JsonValue(true));
          auth_res.set("protocol", ztools::sidecar::JsonValue("ztools-sidecar-v1"));
          if (access_ctx.service_mode) {
            auth_res.set("mode", ztools::sidecar::JsonValue("service"));
          }
          if (!req.is_notification) {
            write_fn(ztools::sidecar::JsonRpcResponse::Success(req.id, auth_res).serialize() + "\n");
          }
          return;
        }
        std::string token = req.params.get_string("token");
        ztools::sidecar::JsonRpcResponse resp;
        if (ztools::sidecar::SidecarSecurityGuard::Instance().Authenticate(token)) {
          auto auth_res = ztools::sidecar::JsonValue::Object();
          auth_res.set("authenticated", ztools::sidecar::JsonValue(true));
          auth_res.set("protocol", ztools::sidecar::JsonValue("ztools-sidecar-v1"));
          resp = ztools::sidecar::JsonRpcResponse::Success(req.id, auth_res);
        } else {
          resp = ztools::sidecar::JsonRpcResponse::Error(req.id, -32002, "Invalid handshake token");
        }
        if (!req.is_notification) {
          write_fn(resp.serialize() + "\n");
        }
        return;
      }

      if (!options_.skip_sidecar_token_auth && !access_ctx.service_mode &&
          !ztools::sidecar::SidecarSecurityGuard::Instance().CheckAccess(req.method)) {
        if (!req.is_notification) {
          auto err_resp = ztools::sidecar::JsonRpcResponse::Error(
            req.id,
            -32001,
            "Access denied: Sidecar authentication required"
          );
          write_fn(err_resp.serialize() + "\n");
        }
        return;
      }

      // 服务模式下（LOCAL SYSTEM）严禁低权限客户端控制任意落盘路径或用局部目录/自定义 roots 篡改全局多用户索引
      if (access_ctx.service_mode) {
        if (req.method == "load_cache") {
          if (!req.is_notification) {
            auto err_resp = ztools::sidecar::JsonRpcResponse::Error(
              req.id,
              -32001,
              "load_cache is managed internally by ZToolsIndexerService"
            );
            write_fn(err_resp.serialize() + "\n");
          }
          return;
        }
        if (req.method == "index_path") {
          const std::string requested_path = req.params.get_string("path", "");
          if (requested_path != "*" && requested_path != "all") {
            if (!req.is_notification) {
              auto err_resp = ztools::sidecar::JsonRpcResponse::Error(
                req.id,
                -32001,
                "Service mode only permits full-system rebuild (path='*')"
              );
              write_fn(err_resp.serialize() + "\n");
            }
            return;
          }
          if (req.params.find("cache_path") != nullptr) {
            req.params.obj_val.erase("cache_path");
          }
        }
        if (req.method == "sync_drives" && req.params.find("roots") != nullptr) {
          if (!req.is_notification) {
            auto err_resp = ztools::sidecar::JsonRpcResponse::Error(
              req.id,
              -32001,
              "Service mode does not allow custom sync_drives roots"
            );
            write_fn(err_resp.serialize() + "\n");
          }
          return;
        }
      }

      // 将所有重耗时 I/O 与建库方法（含 load_cache）异步投递至 bg_worker，绝不阻塞 ping 与 search_files
      const bool is_heavy_method =
        req.method == "load_cache" ||
        req.method == "index_path" ||
        req.method == "sync_drives"
#ifdef ZTOOLS_ENABLE_SIDECAR_MOCK
        || req.method == "generate_mock_dataset"
#endif
        ;

      if (is_heavy_method) {
        EnqueueHeavyRpc(std::move(req), std::move(write_fn));
        return;
      }

      ztools::sidecar::JsonRpcResponse resp = HandleFastRpc(req, access_ctx);
      if (!req.is_notification) {
        write_fn(resp.serialize() + "\n");
      }
    } catch (const std::exception& ex) {
      try {
        auto err_resp = ztools::sidecar::JsonRpcResponse::Error(
          ztools::sidecar::JsonValue(),
          -32603,
          std::string("Internal error: ") + ex.what()
        );
        write_fn(err_resp.serialize() + "\n");
      } catch (...) {
      }
    } catch (...) {
      try {
        auto err_resp = ztools::sidecar::JsonRpcResponse::Error(
          ztools::sidecar::JsonValue(),
          -32603,
          "Internal unknown error"
        );
        write_fn(err_resp.serialize() + "\n");
      } catch (...) {
      }
    }
  }

  size_t GetIndexedCount() const {
    const auto snap = GetSnapshot();
    return snap ? snap->index.Size() : 0;
  }

private:
  enum class TaskKind {
    LoadCache,
    IndexPath,
    SyncDrives,
    MockDataset,
    UsnUpdate,
    UsnRescan
  };

  struct BackgroundTask {
    TaskKind kind = TaskKind::SyncDrives;
    std::string volume_key;
    std::shared_ptr<std::atomic<bool>> cancel_token;
    std::function<void()> on_superseded;
    std::function<void()> run;
  };

  struct ScopedAtomicFlag {
    std::atomic<bool>& flag;
    explicit ScopedAtomicFlag(std::atomic<bool>& f) : flag(f) {
      flag.store(true, std::memory_order_relaxed);
    }
    ~ScopedAtomicFlag() {
      flag.store(false, std::memory_order_relaxed);
    }
  };

  static std::string NormalizeRootKey(const std::string& raw) {
    std::string out = raw;
    while (out.size() > 1 && (out.back() == '\\' || out.back() == '/')) {
      if (out.size() == 3 && out[1] == ':') break;
      out.pop_back();
    }
    if (out.size() == 2 && out[1] == ':') {
      out.push_back('\\');
    }
#ifdef _WIN32
    for (char& c : out) {
      if (c == '/') c = '\\';
      c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
#endif
    return out;
  }

  static bool PathMatchesNormalizedRoot(std::string_view file_path, std::string_view norm_root) noexcept {
    if (file_path.size() < norm_root.size() || norm_root.empty()) return false;
    for (size_t i = 0; i < norm_root.size(); ++i) {
      char p = file_path[i];
#ifdef _WIN32
      if (p == '/') p = '\\';
      p = static_cast<char>(std::tolower(static_cast<unsigned char>(p)));
#endif
      if (p != norm_root[i]) return false;
    }
    if (file_path.size() == norm_root.size()) return true;
    if (norm_root.back() == '\\' || norm_root.back() == '/') return true;
    const char next = file_path[norm_root.size()];
    return next == '\\' || next == '/';
  }

  static size_t ComputePerDriveQuota(size_t drive_count) noexcept {
    static constexpr size_t kAllDrivesTotalBudget = 1200000;
    static constexpr size_t kMinPerDrive = 150000;
    static constexpr size_t kMaxPerDrive = 350000;
    if (drive_count == 0) return kMinPerDrive;
    size_t quota = kAllDrivesTotalBudget / drive_count;
    return (std::clamp)(quota, kMinPerDrive, kMaxPerDrive);
  }

  std::shared_ptr<const IndexSnapshot> GetSnapshot() const {
    std::lock_guard<std::mutex> lk(snapshot_mutex_);
    return snapshot_;
  }

  void SetSnapshot(std::shared_ptr<const IndexSnapshot> next) {
    std::shared_ptr<const IndexSnapshot> old;
    {
      std::lock_guard<std::mutex> lk(snapshot_mutex_);
      old = std::move(snapshot_);
      snapshot_ = std::move(next);
    }
    // 锁外析构旧快照，避免释放数十万字符串期间阻塞并发搜索，并在 Windows 下整理进程堆碎片
    old.reset();
#ifdef _WIN32
    HeapCompact(GetProcessHeap(), 0);
#endif
  }

  static ztools::sidecar::JsonValue BuildDrivesJson(const std::shared_ptr<const IndexSnapshot>& snap) {
    auto arr = ztools::sidecar::JsonValue::Array();
    if (!snap) return arr;
    for (const auto& vol : snap->tracked_volumes) {
      arr.push_back(ztools::sidecar::JsonValue(vol.root_utf8));
    }
    return arr;
  }

  bool IsScanCancelled(const std::shared_ptr<std::atomic<bool>>& token) const noexcept {
    return global_stop_.load(std::memory_order_acquire) ||
           (token && token->load(std::memory_order_relaxed));
  }

  std::shared_ptr<std::atomic<bool>> ReplaceActiveScanTokenLocked() {
    if (active_scan_token_) {
      active_scan_token_->store(true, std::memory_order_relaxed);
    }
    active_scan_token_ = std::make_shared<std::atomic<bool>>(false);
    return active_scan_token_;
  }

  void CancelActiveScan() {
    std::lock_guard<std::mutex> lk(bg_mutex_);
    if (active_scan_token_) {
      active_scan_token_->store(true, std::memory_order_relaxed);
    }
  }

  ztools::sidecar::JsonRpcResponse HandleFastRpc(
    const ztools::sidecar::JsonRpcRequest& req,
    const ClientAccessContext& access_ctx
  ) {
    if (req.method == "ping") {
      return ztools::sidecar::JsonRpcResponse::Success(req.id, ztools::sidecar::JsonValue("pong"));
    }

    if (req.method == "search_files") {
      std::string query = req.params.get_string("query", "");
      SearchOptions opts;
      int64_t raw_limit = req.params.get_int("limit", 50);
      opts.limit = (raw_limit > 0) ? static_cast<size_t>(raw_limit) : 50;
      int64_t raw_offset = req.params.get_int("offset", 0);
      opts.offset = (raw_offset > 0) ? static_cast<size_t>(raw_offset) : 0;

      if (const auto* ct_val = req.params.find("content_type")) {
        if (ct_val->is_number() && ct_val->int_val >= 0) {
          opts.content_type_mask = static_cast<uint16_t>(ct_val->int_val & 0xFFFF);
        } else if (ct_val->is_string()) {
          opts.content_type_mask = ParseContentTypeMaskString(ct_val->str_val);
        }
      }
      opts.kind = ParseSearchKind(req.params.get_string("kind", "all"));
      opts.sort_by = ParseSearchSortBy(req.params.get_string("sort_by", "relevance"));
      opts.include_hidden = req.params.get_bool("include_hidden", true);
      opts.path_prefix = req.params.get_string("path_prefix", "");

      if (!access_ctx.isolate_users_root.empty()) {
        opts.isolate_users_root = access_ctx.isolate_users_root;
        opts.allowed_user_profile = access_ctx.allowed_user_profile;
      }

      // 极短持锁拷贝不可变快照指针，随后完全无锁执行搜索
      const auto snap = GetSnapshot();
      SearchResponse sresp = snap->index.Search(query, opts, &search_pool_);
      HydrateWindowsFileStats(sresp.files);

      auto res = ztools::sidecar::JsonValue::Object();
      auto filesArr = ztools::sidecar::JsonValue::Array();
      for (const auto& f : sresp.files) {
        auto item = ztools::sidecar::JsonValue::Object();
        item.set("name", ztools::sidecar::JsonValue(f.name));
        item.set("path", ztools::sidecar::JsonValue(f.path));
        item.set("is_dir", ztools::sidecar::JsonValue(f.is_dir));
        item.set("size", ztools::sidecar::JsonValue(static_cast<int64_t>(f.size)));
        item.set("mtime", ztools::sidecar::JsonValue(static_cast<int64_t>(f.mtime)));
        item.set("acronym", ztools::sidecar::JsonValue(f.acronym));
        item.set("pinyin", ztools::sidecar::JsonValue(f.pinyin_full.empty() ? f.name_lower : f.pinyin_full));
        filesArr.push_back(item);
      }
      res.set("files", filesArr);
      res.set("count", ztools::sidecar::JsonValue(static_cast<int64_t>(sresp.files.size())));
      res.set("total_matches", ztools::sidecar::JsonValue(static_cast<int64_t>(sresp.total_matches)));
      res.set("offset", ztools::sidecar::JsonValue(static_cast<int64_t>(sresp.offset)));
      res.set("has_more", ztools::sidecar::JsonValue(sresp.has_more));
      res.set("elapsed_us", ztools::sidecar::JsonValue(static_cast<int64_t>(sresp.elapsed_us)));
      res.set("elapsed_ms", ztools::sidecar::JsonValue(sresp.elapsed_ms));
      res.set("total_indexed", ztools::sidecar::JsonValue(static_cast<int64_t>(snap->index.Size())));
      res.set("indexing", ztools::sidecar::JsonValue(is_indexing_.load(std::memory_order_relaxed)));
      res.set("indexed_drives", BuildDrivesJson(snap));

      return ztools::sidecar::JsonRpcResponse::Success(req.id, res);
    }

    if (req.method == "get_stats") {
      const auto snap = GetSnapshot();
      auto res = ztools::sidecar::JsonValue::Object();
      res.set("total_indexed", ztools::sidecar::JsonValue(static_cast<int64_t>(snap->index.Size())));
      res.set("index_type", ztools::sidecar::JsonValue("fzf_v2_bloom_parallel"));
      res.set("indexing", ztools::sidecar::JsonValue(is_indexing_.load(std::memory_order_relaxed)));
      res.set("indexed_drives", BuildDrivesJson(snap));
#ifdef _WIN32
      if (usn_watcher_) {
        res.set("usn_watched_volumes", ztools::sidecar::JsonValue(static_cast<int64_t>(usn_watcher_->ActiveVolumeCount())));
      }
#endif
      return ztools::sidecar::JsonRpcResponse::Success(req.id, res);
    }

#ifndef ZTOOLS_ENABLE_SIDECAR_MOCK
    if (req.method == "generate_mock_dataset") {
      return ztools::sidecar::JsonRpcResponse::Error(
        req.id,
        -32601,
        "Mock dataset generation is disabled in release builds"
      );
    }
#endif

    return ztools::sidecar::JsonRpcResponse::Error(req.id, -32601, "Method not found: " + req.method);
  }

  void EnqueueHeavyRpc(
    ztools::sidecar::JsonRpcRequest req,
    std::function<void(const std::string&)> write_fn
  ) {
    std::vector<std::function<void()>> superseded_callbacks;
    {
      std::lock_guard<std::mutex> lk(bg_mutex_);
      if (bg_stop_) {
        if (!req.is_notification) {
          auto err_resp = ztools::sidecar::JsonRpcResponse::Error(req.id, -32000, "Indexer engine is stopping");
          write_fn(err_resp.serialize() + "\n");
        }
        return;
      }

      BackgroundTask task;
      if (req.method == "index_path") {
        task.kind = TaskKind::IndexPath;
        // 取消进行中的旧扫描，并丢弃队列里积压的旧 index_path 及陈旧 USN 增量任务避免重复扫盘与内存堆积
        auto cancel_token = ReplaceActiveScanTokenLocked();
        task.cancel_token = cancel_token;
        for (auto it = bg_queue_.begin(); it != bg_queue_.end();) {
          if (it->kind == TaskKind::IndexPath ||
              it->kind == TaskKind::UsnUpdate ||
              it->kind == TaskKind::UsnRescan) {
            if (it->cancel_token) {
              it->cancel_token->store(true, std::memory_order_relaxed);
            }
            if (it->on_superseded) {
              superseded_callbacks.push_back(std::move(it->on_superseded));
            }
            it = bg_queue_.erase(it);
          } else {
            ++it;
          }
        }
        auto id_copy = req.id;
        const bool is_notif = req.is_notification;
        task.on_superseded = [id_copy, is_notif, write_fn]() {
          if (!is_notif) {
            auto resp = ztools::sidecar::JsonRpcResponse::Error(id_copy, -32005, "Superseded by newer index_path request");
            write_fn(resp.serialize() + "\n");
          }
        };
        task.run = [this, req = std::move(req), write_fn, cancel_token]() {
          auto resp = ExecuteIndexPath(req, cancel_token);
          if (!req.is_notification) {
            write_fn(resp.serialize() + "\n");
          }
        };
      } else if (req.method == "load_cache") {
        task.kind = TaskKind::LoadCache;
        task.run = [this, req = std::move(req), write_fn]() {
          auto resp = ExecuteLoadCache(req);
          if (!req.is_notification) {
            write_fn(resp.serialize() + "\n");
          }
        };
      } else if (req.method == "sync_drives") {
        task.kind = TaskKind::SyncDrives;
        task.run = [this, req = std::move(req), write_fn]() {
          auto resp = ExecuteSyncDrives(req);
          if (!req.is_notification) {
            write_fn(resp.serialize() + "\n");
          }
        };
      } else {
        task.kind = TaskKind::MockDataset;
        task.run = [this, req = std::move(req), write_fn]() {
          auto resp = ExecuteMockDataset(req);
          if (!req.is_notification) {
            write_fn(resp.serialize() + "\n");
          }
        };
      }

      bg_queue_.push_back(std::move(task));
    }
    bg_cv_.notify_one();

    for (auto& cb : superseded_callbacks) {
      try {
        cb();
      } catch (...) {
      }
    }
  }

  void EnqueueUsnVolumeUpdate(const std::string& root_utf8, std::vector<FileEntry>&& updated_entries) {
    const std::string vol_key = NormalizeRootKey(root_utf8);
    auto shared_entries = std::make_shared<std::vector<FileEntry>>(std::move(updated_entries));
    std::vector<BackgroundTask> evicted_tasks;
    {
      std::lock_guard<std::mutex> lk(bg_mutex_);
      if (bg_stop_) return;
      // 同卷去重覆盖：每卷在后台队列中至多保留最新 1 份快照，彻底杜绝高频 I/O 下队列堆积数 GB 副本
      for (auto it = bg_queue_.begin(); it != bg_queue_.end();) {
        if (it->kind == TaskKind::UsnUpdate && it->volume_key == vol_key) {
          evicted_tasks.push_back(std::move(*it));
          it = bg_queue_.erase(it);
        } else {
          ++it;
        }
      }
      BackgroundTask task;
      task.kind = TaskKind::UsnUpdate;
      task.volume_key = vol_key;
      task.run = [this, root_utf8, shared_entries]() {
        ApplySingleVolumeEntries(root_utf8, std::move(*shared_entries));
      };
      bg_queue_.push_back(std::move(task));
    }
    bg_cv_.notify_one();
    // 锁外立即销毁被覆盖的旧任务及其 shared_entries
    evicted_tasks.clear();
  }

  void EnqueueUsnVolumeRescan(const std::string& root_utf8) {
    const std::string vol_key = NormalizeRootKey(root_utf8);
    std::lock_guard<std::mutex> lk(bg_mutex_);
    if (bg_stop_) return;
    // 同卷重扫任务去重，并顺带丢弃已过期的该卷 UsnUpdate
    bool already_queued = false;
    for (auto it = bg_queue_.begin(); it != bg_queue_.end();) {
      if (it->kind == TaskKind::UsnUpdate && it->volume_key == vol_key) {
        it = bg_queue_.erase(it);
      } else if (it->kind == TaskKind::UsnRescan && it->volume_key == vol_key) {
        already_queued = true;
        ++it;
      } else {
        ++it;
      }
    }
    if (already_queued) return;
    BackgroundTask task;
    task.kind = TaskKind::UsnRescan;
    task.volume_key = vol_key;
    task.run = [this, root_utf8]() {
      RescanSingleUsnVolume(root_utf8);
    };
    bg_queue_.push_back(std::move(task));
    bg_cv_.notify_one();
  }

  void RunStagedConcurrentScan(
    const std::vector<ConcurrentDirectoryScanner::RootTarget>& root_targets,
    size_t per_group_max_entries,
    std::vector<FileEntry>& out_entries,
    bool publish_quick_stage,
    const std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo>* quick_volumes,
    const std::shared_ptr<std::atomic<bool>>& cancel_token
  ) {
    if (root_targets.empty() || IsScanCancelled(cancel_token)) return;

    ConcurrentDirectoryScanner::GroupQuotaTracker quota(root_targets.size(), per_group_max_entries);
    ConcurrentDirectoryScanner::VisitedDirTracker visited_tracker;

    if (publish_quick_stage) {
      static constexpr size_t kQuickStageMaxDepth = 4;
      std::vector<ConcurrentDirectoryScanner::RootTarget> boundary_dirs;
      ConcurrentDirectoryScanner quickScanner(0, 0, cancel_token.get(), kQuickStageMaxDepth);
      quickScanner.ScanGroupedRoots(root_targets, out_entries, quota, &boundary_dirs, &visited_tracker);

      if (!out_entries.empty() && !IsScanCancelled(cancel_token)) {
        std::vector<FileEntry> quick_copy = out_entries;
        auto quick_snap = std::make_shared<IndexSnapshot>();
        quick_snap->index.Build(std::move(quick_copy));
        if (quick_volumes != nullptr) {
          quick_snap->tracked_volumes = *quick_volumes;
        }
        SetSnapshot(std::move(quick_snap));
      }

      if (!boundary_dirs.empty() && !IsScanCancelled(cancel_token)) {
        std::vector<FileEntry> stage2_entries;
        ConcurrentDirectoryScanner deepScanner(0, 0, cancel_token.get(), 0);
        deepScanner.ScanGroupedRoots(boundary_dirs, stage2_entries, quota, nullptr, &visited_tracker);
        if (!stage2_entries.empty()) {
          out_entries.reserve(out_entries.size() + stage2_entries.size());
          out_entries.insert(
            out_entries.end(),
            std::make_move_iterator(stage2_entries.begin()),
            std::make_move_iterator(stage2_entries.end())
          );
        }
      }
    } else {
      ConcurrentDirectoryScanner fullScanner(0, 0, cancel_token.get(), 0);
      fullScanner.ScanGroupedRoots(root_targets, out_entries, quota, nullptr, &visited_tracker);
    }
  }

  void MaybePersistCacheDebounced(const std::shared_ptr<const IndexSnapshot>& snap, bool force) {
    if (!snap || snap->index.Size() == 0 || global_stop_.load(std::memory_order_acquire)) return;

    const auto now = std::chrono::steady_clock::now();
    std::string target_path;
    {
      std::lock_guard<std::mutex> lk(cache_path_mutex_);
      target_path = active_cache_path_;
      if (target_path.empty()) return;
      if (!force) {
        const auto since_last = std::chrono::duration_cast<std::chrono::seconds>(now - last_cache_save_time_).count();
        if (since_last < kDebouncedCachePersistIntervalSec) {
          return;
        }
      }
    }
    if (IndexSnapshotCache::SaveIndex(target_path, snap->index, snap->tracked_volumes, force)) {
      std::lock_guard<std::mutex> lk(cache_path_mutex_);
      last_cache_save_time_ = now;
    }
  }

  void ApplySingleVolumeEntries(const std::string& root_utf8, std::vector<FileEntry>&& volume_entries) {
    if (global_stop_.load(std::memory_order_acquire)) return;

    const auto cur_snap = GetSnapshot();
    const std::vector<std::string> strip_roots = {NormalizeRootKey(root_utf8)};

    auto next_snap = std::make_shared<IndexSnapshot>();
    next_snap->index.BuildReplacingRoots(cur_snap->index, strip_roots, std::move(volume_entries));
    next_snap->tracked_volumes = cur_snap->tracked_volumes;
    SetSnapshot(next_snap);
    MaybePersistCacheDebounced(next_snap, false);
  }

  void RescanSingleUsnVolume(const std::string& root_utf8) {
#ifdef _WIN32
    if (global_stop_.load(std::memory_order_acquire)) return;
    const auto snap = GetSnapshot();
    const size_t vol_count = (snap && !snap->tracked_volumes.empty()) ? snap->tracked_volumes.size() : 1;
    const size_t per_drive_quota = ComputePerDriveQuota(vol_count);

    std::vector<FileEntry> entries;
    UsnRealtimeWatcher::VolumeSeed seed;
    const std::wstring wroot = Utf8ToWide(root_utf8);
    if (UsnRealtimeWatcher::ScanVolumeForWatch(wroot, entries, seed, &global_stop_, per_drive_quota)) {
      ApplySingleVolumeEntries(root_utf8, std::move(entries));
      if (usn_watcher_ && !global_stop_.load(std::memory_order_acquire)) {
        usn_watcher_->WatchVolumeFromSeed(std::move(seed));
      }
    }
#else
    (void)root_utf8;
#endif
  }

  struct VolumeSyncSummary {
    bool changed = false;
    size_t added_count = 0;
    size_t removed_count = 0;
    size_t total_indexed = 0;
    double elapsed_ms = 0.0;
  };

  VolumeSyncSummary SyncVolumesIncremental(
    const std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo>& desired
  ) {
    VolumeSyncSummary summary;
    if (global_stop_.load(std::memory_order_acquire)) return summary;

    auto t0 = std::chrono::high_resolution_clock::now();
    const auto cur_snap = GetSnapshot();
    const auto& current = cur_snap->tracked_volumes;
    summary.total_indexed = cur_snap->index.Size();

    std::unordered_map<std::string, ConcurrentDirectoryScanner::DriveVolumeInfo> current_map;
    for (const auto& vol : current) {
      current_map[NormalizeRootKey(vol.root_utf8)] = vol;
    }

    std::unordered_map<std::string, ConcurrentDirectoryScanner::DriveVolumeInfo> desired_map;
    for (const auto& vol : desired) {
      desired_map[NormalizeRootKey(vol.root_utf8)] = vol;
    }

    std::vector<std::string> strip_roots;
    std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo> added_vols;

    for (const auto& [key, cur_vol] : current_map) {
      auto it = desired_map.find(key);
      if (it == desired_map.end()) {
        strip_roots.push_back(cur_vol.root_utf8);
        ++summary.removed_count;
      } else if ((cur_vol.volume_serial != 0 && cur_vol.volume_serial != it->second.volume_serial) ||
                 (cur_vol.drive_type != "cached" && cur_vol.drive_type != it->second.drive_type)) {
        strip_roots.push_back(cur_vol.root_utf8);
        added_vols.push_back(it->second);
        ++summary.removed_count;
        ++summary.added_count;
      }
    }

    for (const auto& vol : desired) {
      std::string key = NormalizeRootKey(vol.root_utf8);
      if (current_map.find(key) == current_map.end()) {
        added_vols.push_back(vol);
        ++summary.added_count;
      }
    }

    if (strip_roots.empty() && added_vols.empty()) {
      return summary;
    }

    ScopedAtomicFlag indexing_guard(is_indexing_);
    summary.changed = true;

#ifdef _WIN32
    if (usn_watcher_) {
      for (const auto& root : strip_roots) {
        usn_watcher_->StopVolume(root);
      }
    }
#endif

    std::vector<std::string> norm_strip_roots;
    norm_strip_roots.reserve(strip_roots.size());
    for (const auto& root : strip_roots) {
      norm_strip_roots.push_back(NormalizeRootKey(root));
    }

    std::vector<FileEntry> new_entries;
#ifdef _WIN32
    std::vector<UsnRealtimeWatcher::VolumeSeed> pending_usn_seeds;
#endif
    if (!added_vols.empty() && !global_stop_.load(std::memory_order_acquire)) {
      const size_t per_drive_quota = ComputePerDriveQuota(desired.size());
      std::vector<ConcurrentDirectoryScanner::RootTarget> fallback_targets;

      for (size_t i = 0; i < added_vols.size(); ++i) {
        if (global_stop_.load(std::memory_order_acquire)) break;
        bool usn_ok = false;
#ifdef _WIN32
        if (added_vols[i].drive_type == "fixed") {
          if (usn_watcher_) {
            UsnRealtimeWatcher::VolumeSeed seed;
            if (UsnRealtimeWatcher::ScanVolumeForWatch(added_vols[i].root, new_entries, seed, &global_stop_, per_drive_quota)) {
              pending_usn_seeds.push_back(std::move(seed));
              usn_ok = true;
            }
          } else {
            UsnJournalScanner usn(&global_stop_, per_drive_quota);
            if (usn.Scan(added_vols[i].root, new_entries)) {
              usn_ok = true;
            }
          }
        }
#endif
        if (!usn_ok) {
          fallback_targets.push_back({added_vols[i].root, fallback_targets.size(), -1});
        }
      }

      if (!fallback_targets.empty() && !global_stop_.load(std::memory_order_acquire)) {
        ConcurrentDirectoryScanner::GroupQuotaTracker quota(fallback_targets.size(), per_drive_quota);
        ConcurrentDirectoryScanner::VisitedDirTracker visited_tracker;
        static constexpr size_t kHotplugQuickDepth = 4;
        std::vector<ConcurrentDirectoryScanner::RootTarget> boundary_dirs;
        std::vector<FileEntry> dir_entries;
        ConcurrentDirectoryScanner quickScanner(0, 0, &global_stop_, kHotplugQuickDepth);
        quickScanner.ScanGroupedRoots(fallback_targets, dir_entries, quota, &boundary_dirs, &visited_tracker);

        if (!boundary_dirs.empty() && !dir_entries.empty() && !global_stop_.load(std::memory_order_acquire)) {
          std::vector<FileEntry> quick_added;
          quick_added.reserve(new_entries.size() + dir_entries.size());
          quick_added.insert(quick_added.end(), new_entries.begin(), new_entries.end());
          quick_added.insert(quick_added.end(), dir_entries.begin(), dir_entries.end());
          auto quick_snap = std::make_shared<IndexSnapshot>();
          quick_snap->index.BuildReplacingRoots(cur_snap->index, norm_strip_roots, std::move(quick_added));
          quick_snap->tracked_volumes = desired;
          SetSnapshot(std::move(quick_snap));
        }

        if (!boundary_dirs.empty() && !global_stop_.load(std::memory_order_acquire)) {
          std::vector<FileEntry> deep_entries;
          ConcurrentDirectoryScanner deepScanner(0, 0, &global_stop_, 0);
          deepScanner.ScanGroupedRoots(boundary_dirs, deep_entries, quota, nullptr, &visited_tracker);
          if (!deep_entries.empty()) {
            dir_entries.reserve(dir_entries.size() + deep_entries.size());
            dir_entries.insert(
              dir_entries.end(),
              std::make_move_iterator(deep_entries.begin()),
              std::make_move_iterator(deep_entries.end())
            );
          }
        }

        if (!dir_entries.empty()) {
          new_entries.reserve(new_entries.size() + dir_entries.size());
          new_entries.insert(
            new_entries.end(),
            std::make_move_iterator(dir_entries.begin()),
            std::make_move_iterator(dir_entries.end())
          );
        }
      }
    }

    if (global_stop_.load(std::memory_order_acquire)) {
      return summary;
    }

    auto next_snap = std::make_shared<IndexSnapshot>();
    next_snap->index.BuildReplacingRoots(cur_snap->index, norm_strip_roots, std::move(new_entries));
    next_snap->tracked_volumes = desired;
    summary.total_indexed = next_snap->index.Size();
    SetSnapshot(next_snap);
#ifdef _WIN32
    if (usn_watcher_) {
      for (auto& seed : pending_usn_seeds) {
        if (global_stop_.load(std::memory_order_acquire)) break;
        usn_watcher_->WatchVolumeFromSeed(std::move(seed));
      }
    }
#endif
    MaybePersistCacheDebounced(next_snap, false);

    auto t1 = std::chrono::high_resolution_clock::now();
    summary.elapsed_ms = std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count() / 1000.0;
    return summary;
  }

  bool LoadCacheInternal(const std::string& cache_path) {
    if (cache_path.empty()) return false;

    const auto current = GetSnapshot();
    if (current && current->index.Size() > 0) {
      return false;
    }

    if (!options_.skip_sidecar_token_auth) {
      std::lock_guard<std::mutex> lk(cache_path_mutex_);
      active_cache_path_ = cache_path;
    }

    std::vector<FileEntry> cached_entries;
    std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo> cached_volumes;
    if (!IndexSnapshotCache::Load(cache_path, cached_entries, cached_volumes) || cached_entries.empty()) {
      return false;
    }

    // 再次检查防止加载期间已有更新的扫描完成
    const auto latest = GetSnapshot();
    if (latest && latest->index.Size() > 0) {
      return false;
    }

    auto next_snap = std::make_shared<IndexSnapshot>();
    next_snap->index.Build(std::move(cached_entries));
    next_snap->tracked_volumes = std::move(cached_volumes);
    SetSnapshot(std::move(next_snap));
    return true;
  }

  ztools::sidecar::JsonRpcResponse ExecuteLoadCache(const ztools::sidecar::JsonRpcRequest& req) {
    auto t0 = std::chrono::high_resolution_clock::now();
    const std::string cache_path = req.params.get_string("cache_path", "");
    const bool loaded = LoadCacheInternal(cache_path);
    const auto snap = GetSnapshot();
    auto t1 = std::chrono::high_resolution_clock::now();
    const double ms = std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count() / 1000.0;

    auto res = ztools::sidecar::JsonValue::Object();
    res.set("loaded", ztools::sidecar::JsonValue(loaded));
    res.set("total_indexed", ztools::sidecar::JsonValue(static_cast<int64_t>(snap->index.Size())));
    res.set("elapsed_ms", ztools::sidecar::JsonValue(ms));
    res.set("indexed_drives", BuildDrivesJson(snap));
    return ztools::sidecar::JsonRpcResponse::Success(req.id, res);
  }

  ztools::sidecar::JsonRpcResponse ExecuteSyncDrives(const ztools::sidecar::JsonRpcRequest& req) {
    std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo> desired;
    const auto* roots_val = req.params.find("roots");
    if (roots_val != nullptr && roots_val->is_array()) {
      all_drives_mode_.store(false, std::memory_order_relaxed);
      for (const auto& item : roots_val->arr_val) {
        if (item.is_string() && !item.str_val.empty()) {
          ConcurrentDirectoryScanner::DriveVolumeInfo info;
          info.root = Utf8ToWide(item.str_val);
          info.root_utf8 = item.str_val;
          info.drive_type = "directory";
          info.volume_serial = 0;
          desired.push_back(std::move(info));
        }
      }
    } else {
      const uint32_t pre_sync_mask = ConcurrentDirectoryScanner::GetLogicalDriveMask();
      desired = ConcurrentDirectoryScanner::EnumerateIndexableDrives();
      last_drive_mask_.store(pre_sync_mask, std::memory_order_relaxed);
      all_drives_mode_.store(true, std::memory_order_relaxed);
    }

    VolumeSyncSummary summary = SyncVolumesIncremental(desired);
    const auto snap = GetSnapshot();
    auto res = ztools::sidecar::JsonValue::Object();
    res.set("changed", ztools::sidecar::JsonValue(summary.changed));
    res.set("added_count", ztools::sidecar::JsonValue(static_cast<int64_t>(summary.added_count)));
    res.set("removed_count", ztools::sidecar::JsonValue(static_cast<int64_t>(summary.removed_count)));
    res.set("total_indexed", ztools::sidecar::JsonValue(static_cast<int64_t>(summary.total_indexed)));
    res.set("elapsed_ms", ztools::sidecar::JsonValue(summary.elapsed_ms));
    res.set("indexed_drives", BuildDrivesJson(snap));
    return ztools::sidecar::JsonRpcResponse::Success(req.id, res);
  }

  ztools::sidecar::JsonRpcResponse ExecuteMockDataset(const ztools::sidecar::JsonRpcRequest& req) {
#ifdef ZTOOLS_ENABLE_SIDECAR_MOCK
    ScopedAtomicFlag indexing_guard(is_indexing_);
    all_drives_mode_.store(false, std::memory_order_relaxed);
    size_t count = static_cast<size_t>(req.params.get_int("count", 1000000));
    auto t0 = std::chrono::high_resolution_clock::now();
    std::vector<FileEntry> entries;
    MockDatasetGenerator::Generate(count, entries);
    auto next_snap = std::make_shared<IndexSnapshot>();
    next_snap->index.Build(std::move(entries));
    const size_t total_indexed = next_snap->index.Size();
    SetSnapshot(std::move(next_snap));
    auto t1 = std::chrono::high_resolution_clock::now();
    const double ms = std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count() / 1000.0;

    auto res = ztools::sidecar::JsonValue::Object();
    res.set("total_indexed", ztools::sidecar::JsonValue(static_cast<int64_t>(total_indexed)));
    res.set("elapsed_ms", ztools::sidecar::JsonValue(ms));
    return ztools::sidecar::JsonRpcResponse::Success(req.id, res);
#else
    return ztools::sidecar::JsonRpcResponse::Error(
      req.id,
      -32601,
      "Mock dataset generation is disabled in release builds"
    );
#endif
  }

  ztools::sidecar::JsonRpcResponse ExecuteIndexPath(
    const ztools::sidecar::JsonRpcRequest& req,
    const std::shared_ptr<std::atomic<bool>>& cancel_token
  ) {
    ScopedAtomicFlag indexing_guard(is_indexing_);
    const std::string path_str = req.params.get_string("path", ".");
    const std::string scanner_pref = req.params.get_string("scanner", "auto");
    const std::string cache_path = options_.skip_sidecar_token_auth ? std::string() : req.params.get_string("cache_path", "");
    const bool force_staged = req.params.get_bool("staged", false);
    if (!cache_path.empty()) {
      std::lock_guard<std::mutex> lk(cache_path_mutex_);
      active_cache_path_ = cache_path;
    }

    auto t0 = std::chrono::high_resolution_clock::now();
    std::vector<FileEntry> entries;
    std::string scanner_used = "concurrent_directory";
    std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo> scanned_volumes;
#ifdef _WIN32
    std::vector<UsnRealtimeWatcher::VolumeSeed> pending_usn_seeds;
#endif

    if (path_str == "*" || path_str == "all") {
      const uint32_t pre_scan_mask = ConcurrentDirectoryScanner::GetLogicalDriveMask();
      scanned_volumes = ConcurrentDirectoryScanner::EnumerateIndexableDrives();
      const bool is_empty = (GetSnapshot()->index.Size() == 0);
      const size_t per_drive_max_entries = ComputePerDriveQuota(scanned_volumes.size());

      std::vector<ConcurrentDirectoryScanner::RootTarget> fallback_targets;
      size_t usn_volume_count = 0;

#ifdef _WIN32
      if (usn_watcher_ && !IsScanCancelled(cancel_token)) {
        usn_watcher_->ResetForStart();
      }
#endif

      for (size_t i = 0; i < scanned_volumes.size(); ++i) {
        if (IsScanCancelled(cancel_token)) break;
        bool usn_ok = false;
#ifdef _WIN32
        if (!force_staged && scanner_pref != "directory" && scanned_volumes[i].drive_type == "fixed") {
          if (usn_watcher_) {
            UsnRealtimeWatcher::VolumeSeed seed;
            if (UsnRealtimeWatcher::ScanVolumeForWatch(
                  scanned_volumes[i].root,
                  entries,
                  seed,
                  cancel_token.get(),
                  per_drive_max_entries
                )) {
              // 暂存裁剪后的种子，待全盘快照切换完毕后再统一拉起 USN 监听线程，防止扫盘中途过早触发增量更新
              pending_usn_seeds.push_back(std::move(seed));
              usn_ok = true;
              ++usn_volume_count;
            }
          } else {
            UsnJournalScanner usn(cancel_token.get(), per_drive_max_entries);
            if (usn.Scan(scanned_volumes[i].root, entries)) {
              usn_ok = true;
              ++usn_volume_count;
            }
          }
        }
#endif
        if (!usn_ok) {
          fallback_targets.push_back({scanned_volumes[i].root, fallback_targets.size(), -1});
        }
      }

      if (!fallback_targets.empty() && !IsScanCancelled(cancel_token)) {
        std::vector<FileEntry> dir_entries;
        RunStagedConcurrentScan(
          fallback_targets,
          per_drive_max_entries,
          dir_entries,
          (is_empty && entries.empty()) || force_staged,
          &scanned_volumes,
          cancel_token
        );
        if (!dir_entries.empty()) {
          entries.reserve(entries.size() + dir_entries.size());
          entries.insert(
            entries.end(),
            std::make_move_iterator(dir_entries.begin()),
            std::make_move_iterator(dir_entries.end())
          );
        }
      }

      if (usn_volume_count > 0 && fallback_targets.empty()) {
        scanner_used = "usn_journal";
      } else if (usn_volume_count > 0) {
        scanner_used = "usn_hybrid";
      } else {
        scanner_used = "all_drives_concurrent";
      }

      last_drive_mask_.store(pre_scan_mask, std::memory_order_relaxed);
      all_drives_mode_.store(true, std::memory_order_relaxed);
    } else {
      all_drives_mode_.store(false, std::memory_order_relaxed);
      const std::wstring wpath = Utf8ToWide(path_str);
      scanned_volumes.push_back({wpath, path_str, "directory", 0});
      const bool is_drive_root = (wpath.size() <= 3) || (wpath.size() == 2 && wpath[1] == L':');
      if (!force_staged && (scanner_pref == "usn" || (scanner_pref == "auto" && is_drive_root))) {
        UsnJournalScanner usn(cancel_token.get(), ConcurrentDirectoryScanner::kDefaultMaxEntries);
        if (usn.Scan(wpath, entries)) {
          scanner_used = "usn_journal";
        }
      }

      if (entries.empty() && !IsScanCancelled(cancel_token)) {
        if (force_staged) {
          std::vector<ConcurrentDirectoryScanner::RootTarget> targets = {{wpath, 0, -1}};
          RunStagedConcurrentScan(
            targets,
            ConcurrentDirectoryScanner::kDefaultMaxEntries,
            entries,
            true,
            &scanned_volumes,
            cancel_token
          );
        } else {
          ConcurrentDirectoryScanner dirScanner(0, ConcurrentDirectoryScanner::kDefaultMaxEntries, cancel_token.get());
          dirScanner.Scan(wpath, entries);
#ifdef __APPLE__
          if (path_str.rfind("/Users/", 0) == 0 && !IsScanCancelled(cancel_token)) {
            dirScanner.Scan(Utf8ToWide("/Applications"), entries);
            dirScanner.Scan(Utf8ToWide("/System/Applications"), entries);
          }
#endif
        }
        scanner_used = "concurrent_directory";
      }
    }

    if (IsScanCancelled(cancel_token)) {
      const auto snap = GetSnapshot();
      auto t1 = std::chrono::high_resolution_clock::now();
      const double ms = std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count() / 1000.0;
      auto res = ztools::sidecar::JsonValue::Object();
      res.set("total_indexed", ztools::sidecar::JsonValue(static_cast<int64_t>(snap->index.Size())));
      res.set("scanner_used", ztools::sidecar::JsonValue("cancelled"));
      res.set("cancelled", ztools::sidecar::JsonValue(true));
      res.set("elapsed_ms", ztools::sidecar::JsonValue(ms));
      res.set("indexed_drives", BuildDrivesJson(snap));
      return ztools::sidecar::JsonRpcResponse::Success(req.id, res);
    }

    auto next_snap = std::make_shared<IndexSnapshot>();
    next_snap->index.Build(std::move(entries));
    next_snap->tracked_volumes = std::move(scanned_volumes);
    const size_t total_indexed = next_snap->index.Size();
    SetSnapshot(next_snap);

#ifdef _WIN32
    if (usn_watcher_ && !IsScanCancelled(cancel_token)) {
      for (auto& seed : pending_usn_seeds) {
        if (IsScanCancelled(cancel_token)) break;
        usn_watcher_->WatchVolumeFromSeed(std::move(seed));
      }
    }
#endif

    if (total_indexed > 0 && !IsScanCancelled(cancel_token)) {
      MaybePersistCacheDebounced(next_snap, true);
    }

    auto t1 = std::chrono::high_resolution_clock::now();
    const double ms = std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count() / 1000.0;

    auto res = ztools::sidecar::JsonValue::Object();
    res.set("total_indexed", ztools::sidecar::JsonValue(static_cast<int64_t>(total_indexed)));
    res.set("scanner_used", ztools::sidecar::JsonValue(scanner_used));
    res.set("elapsed_ms", ztools::sidecar::JsonValue(ms));
    res.set("indexed_drives", BuildDrivesJson(next_snap));
    return ztools::sidecar::JsonRpcResponse::Success(req.id, res);
  }

  void RunBackgroundLoop() {
    int removable_poll_ticks = 0;
    while (true) {
      BackgroundTask task;
      bool has_task = false;
      bool should_poll_drives = false;
      {
        std::unique_lock<std::mutex> lk(bg_mutex_);
        if (all_drives_mode_.load(std::memory_order_relaxed)) {
          const bool woke = bg_cv_.wait_for(lk, std::chrono::seconds(3), [this]() {
            return bg_stop_ || !bg_queue_.empty();
          });
          if (bg_stop_ && bg_queue_.empty()) {
            return;
          }
          if (!woke && bg_queue_.empty()) {
            should_poll_drives = all_drives_mode_.load(std::memory_order_relaxed);
          } else if (!bg_queue_.empty()) {
            task = std::move(bg_queue_.front());
            bg_queue_.pop_front();
            has_task = true;
          }
        } else {
          bg_cv_.wait(lk, [this]() { return bg_stop_ || !bg_queue_.empty(); });
          if (bg_stop_ && bg_queue_.empty()) {
            return;
          }
          task = std::move(bg_queue_.front());
          bg_queue_.pop_front();
          has_task = true;
        }
      }

      if (has_task) {
        removable_poll_ticks = 0;
        try {
          if (task.run) {
            task.run();
          }
        } catch (...) {
          // 后台任务异常隔离，确保工作线程持续健康运行
        }
      } else if (should_poll_drives && !global_stop_.load(std::memory_order_acquire)) {
        try {
#ifdef _WIN32
          const uint32_t current_mask = ConcurrentDirectoryScanner::GetLogicalDriveMask();
          const uint32_t prev_mask = last_drive_mask_.load(std::memory_order_relaxed);
          if (current_mask != prev_mask) {
            last_drive_mask_.store(current_mask, std::memory_order_relaxed);
            removable_poll_ticks = 0;
            auto current_drives = ConcurrentDirectoryScanner::EnumerateIndexableDrives();
            SyncVolumesIncremental(current_drives);
          } else if (++removable_poll_ticks >= 5) {
            removable_poll_ticks = 0;
            if (ConcurrentDirectoryScanner::HasRemovableDriveLetter(current_mask)) {
              auto ready_removables = ConcurrentDirectoryScanner::EnumerateReadyRemovableDrives();
              std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo> desired;
              const auto snap = GetSnapshot();
              for (const auto& vol : snap->tracked_volumes) {
                if (vol.drive_type != "removable") {
                  desired.push_back(vol);
                }
              }
              for (auto& rv : ready_removables) {
                desired.push_back(std::move(rv));
              }
              SyncVolumesIncremental(desired);
            }
          }
#else
          auto current_drives = ConcurrentDirectoryScanner::EnumerateIndexableDrives();
          SyncVolumesIncremental(current_drives);
#endif
        } catch (...) {
          // 卷轮询异常隔离
        }
      }
    }
  }

  Options options_;
  mutable std::mutex snapshot_mutex_;
  std::shared_ptr<const IndexSnapshot> snapshot_;
  IndexerThreadPool search_pool_;

  std::mutex cache_path_mutex_;
  std::string active_cache_path_;
  std::chrono::steady_clock::time_point last_cache_save_time_{};

  std::atomic<bool> stopped_{false};
  std::atomic<bool> global_stop_{false};
  std::atomic<bool> is_indexing_{false};
  std::atomic<bool> all_drives_mode_{false};
  std::atomic<uint32_t> last_drive_mask_{0};

  std::mutex bg_mutex_;
  std::condition_variable bg_cv_;
  std::deque<BackgroundTask> bg_queue_;
  std::shared_ptr<std::atomic<bool>> active_scan_token_;
  bool bg_stop_ = false;
  std::thread bg_worker_;

#ifdef _WIN32
  std::unique_ptr<UsnRealtimeWatcher> usn_watcher_;
#endif
};

} // namespace ztools::indexer
