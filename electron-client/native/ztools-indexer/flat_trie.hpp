#pragma once

#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <exception>
#include <functional>
#include <future>
#include <iostream>
#include <memory>
#include <mutex>
#include <queue>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "file_scanner.hpp"
#include "query_engine.hpp"

namespace ztools::indexer {

struct SearchResult {
  size_t entry_index = 0;
  int score = 0; // Higher is better
};

struct SearchResponse {
  std::vector<FileEntry> files;
  size_t total_matches = 0;
  size_t offset = 0;
  bool has_more = false;
  uint64_t elapsed_us = 0;
  double elapsed_ms = 0.0;
};

// Reusable ThreadPool to eliminate OS thread creation latency
class IndexerThreadPool {
public:
  IndexerThreadPool(size_t threads = 0) {
    if (threads == 0) threads = std::thread::hardware_concurrency();
    if (threads == 0) threads = 4;
    workers_.reserve(threads);
    for (size_t i = 0; i < threads; ++i) {
      workers_.emplace_back([this]() {
        while (true) {
          std::function<void()> task;
          {
            std::unique_lock<std::mutex> lock(mutex_);
            cv_.wait(lock, [this]() { return stop_ || !tasks_.empty(); });
            if (stop_ && tasks_.empty()) return;
            task = std::move(tasks_.front());
            tasks_.pop();
          }
          task();
        }
      });
    }
  }

  ~IndexerThreadPool() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      stop_ = true;
    }
    cv_.notify_all();
    for (auto& w : workers_) {
      if (w.joinable()) w.join();
    }
  }

  size_t ThreadCount() const { return workers_.size(); }

  void ParallelFor(size_t total_items, std::function<void(size_t start, size_t end)> fn) {
    if (total_items == 0) return;
    size_t count = workers_.size();
    if (count == 0) {
      fn(0, total_items);
      return;
    }
    size_t chunk = (total_items + count - 1) / count;

    std::vector<std::pair<size_t, size_t>> slices;
    slices.reserve(count);
    for (size_t i = 0; i < count; ++i) {
      size_t s = i * chunk;
      if (s >= total_items) break;
      size_t e = (s + chunk < total_items) ? (s + chunk) : total_items;
      slices.emplace_back(s, e);
    }
    if (slices.empty()) return;

    size_t remaining = slices.size();
    std::mutex done_mutex;
    std::condition_variable done_cv;
    std::exception_ptr first_exception;

    // 单次持锁批量入队所有切片，减少锁竞争；RAII 守卫确保抛异常时也必然递减计数防死锁
    {
      std::lock_guard<std::mutex> lock(mutex_);
      for (const auto& [s, e] : slices) {
        tasks_.push([s, e, &fn, &remaining, &done_mutex, &done_cv, &first_exception]() {
          struct CompletionGuard {
            size_t& rem;
            std::mutex& mtx;
            std::condition_variable& cv;
            ~CompletionGuard() {
              std::lock_guard<std::mutex> done_lock(mtx);
              if (--rem == 0) {
                cv.notify_all();
              }
            }
          } guard{remaining, done_mutex, done_cv};

          try {
            fn(s, e);
          } catch (...) {
            std::lock_guard<std::mutex> done_lock(done_mutex);
            if (!first_exception) {
              first_exception = std::current_exception();
            }
          }
        });
      }
    }
    if (slices.size() == 1) {
      cv_.notify_one();
    } else {
      cv_.notify_all();
    }

    std::unique_lock<std::mutex> lock(done_mutex);
    done_cv.wait(lock, [&remaining]() { return remaining == 0; });
    if (first_exception) {
      std::rethrow_exception(first_exception);
    }
  }

private:
  std::vector<std::thread> workers_;
  std::queue<std::function<void()>> tasks_;
  std::mutex mutex_;
  std::condition_variable cv_;
  bool stop_ = false;
};

// High-throughput parallel full-corpus search index with 32-bit ASCII bloom pruning,
// compact directory-deduplicated entry storage (~200B/entry vs ~650B/entry),
// fzf v2 fuzzy scoring, Everything extended query syntax, bitmask content-type filtering,
// engine-level sorting, and real offset/limit pagination.
class FlatTrieIndex {
public:
  explicit FlatTrieIndex(bool create_pool = true)
    : pool_(create_pool ? std::make_unique<IndexerThreadPool>() : nullptr) {
    Clear();
  }

  void Clear() {
    entries_.clear();
    entries_.shrink_to_fit();
    hot_.clear();
    hot_.shrink_to_fit();
    unique_dirs_.clear();
    unique_dirs_.shrink_to_fit();
  }

  void SwapData(FlatTrieIndex& other) noexcept {
    entries_.swap(other.entries_);
    hot_.swap(other.hot_);
    unique_dirs_.swap(other.unique_dirs_);
  }

  void Build(std::vector<FileEntry>&& entries) {
    entries_.clear();
    hot_.clear();
    unique_dirs_.clear();

    if (entries.empty()) {
      entries_.shrink_to_fit();
      hot_.shrink_to_fit();
      unique_dirs_.shrink_to_fit();
      return;
    }

    entries_.reserve(entries.size());
    hot_.reserve(entries.size());

    std::unordered_map<std::string_view, uint32_t> dir_lookup;
    dir_lookup.reserve((std::min)(entries.size() / 4 + 16, size_t(65536)));

    AppendFileEntriesLocked(entries, dir_lookup);

    entries_.shrink_to_fit();
    hot_.shrink_to_fit();
    unique_dirs_.shrink_to_fit();
  }

  // 直接基于现有紧凑快照剔除指定根路径并合入新卷条目，避免将保留卷反序列化为全量 FileEntry 引起双倍内存峰值
  void BuildReplacingRoots(
    const FlatTrieIndex& base,
    const std::vector<std::string>& norm_strip_roots,
    std::vector<FileEntry>&& added_entries
  ) {
    entries_.clear();
    hot_.clear();
    unique_dirs_.clear();

    // 1. 在目录表粒度一次性标记被剔除目录，O(unique_dirs) 替代 O(N) 字符串前缀比对
    std::vector<uint8_t> dir_stripped(base.unique_dirs_.size(), 0);
    std::vector<uint32_t> dir_remap(base.unique_dirs_.size(), UINT32_MAX);
    size_t kept_dir_count = 0;

    if (!norm_strip_roots.empty()) {
      for (size_t d = 0; d < base.unique_dirs_.size(); ++d) {
        const auto& ud = base.unique_dirs_[d];
        for (const auto& norm_root : norm_strip_roots) {
          if (DirMatchesNormalizedRoot(ud.dir_lower, norm_root)) {
            dir_stripped[d] = 1;
            break;
          }
        }
        if (!dir_stripped[d]) {
          ++kept_dir_count;
        }
      }
    } else {
      kept_dir_count = base.unique_dirs_.size();
    }

    // 精确统计保留条目数，杜绝过度 reserve 导致的永久尾部空白内存
    size_t kept_entry_count = 0;
    for (size_t i = 0; i < base.entries_.size(); ++i) {
      const uint32_t old_dir_id = base.entries_[i].dir_id;
      if (old_dir_id < dir_stripped.size() && dir_stripped[old_dir_id]) {
        continue;
      }
      // 目录自身条目（位于根下，如 C:\Work）若目录前缀未命中但全路径命中剔除根时也需排除
      if (!norm_strip_roots.empty() && old_dir_id < base.unique_dirs_.size() &&
          EntryMatchesAnyNormalizedRoot(base.unique_dirs_[old_dir_id].dir_lower, base.NameLower(base.entries_[i]), norm_strip_roots)) {
        continue;
      }
      ++kept_entry_count;
    }

    const size_t total_target = kept_entry_count + added_entries.size();
    entries_.reserve(total_target);
    hot_.reserve(total_target);
    unique_dirs_.reserve(kept_dir_count + added_entries.size() / 8 + 16);

    for (size_t d = 0; d < base.unique_dirs_.size(); ++d) {
      if (!dir_stripped[d]) {
        dir_remap[d] = static_cast<uint32_t>(unique_dirs_.size());
        unique_dirs_.push_back(base.unique_dirs_[d]);
      }
    }

    for (size_t i = 0; i < base.entries_.size(); ++i) {
      const auto& src = base.entries_[i];
      if (src.dir_id >= dir_remap.size() || dir_remap[src.dir_id] == UINT32_MAX) {
        continue;
      }
      if (!norm_strip_roots.empty() &&
          EntryMatchesAnyNormalizedRoot(base.unique_dirs_[src.dir_id].dir_lower, base.NameLower(src), norm_strip_roots)) {
        continue;
      }
      CompactEntry copy = src;
      copy.dir_id = dir_remap[src.dir_id];
      HotFilter hf = base.hot_[i];
      hf.dir_id = copy.dir_id;
      entries_.push_back(std::move(copy));
      hot_.push_back(hf);
    }

    if (!added_entries.empty()) {
      std::unordered_map<std::string_view, uint32_t> dir_lookup;
      dir_lookup.reserve(unique_dirs_.size() + added_entries.size() / 4 + 16);
      // 先为已有目录建立索引（使用 stable_dirs 快照副本，避免 unique_dirs_ 扩容令 string_view 悬垂）
      // 由于新卷目录几乎不会与旧卷目录重叠，此处仅需对 added_entries 内部去重即可
      AppendFileEntriesLocked(added_entries, dir_lookup);
    }

    entries_.shrink_to_fit();
    hot_.shrink_to_fit();
    unique_dirs_.shrink_to_fit();
  }

  size_t Size() const noexcept {
    return entries_.size();
  }

  size_t UniqueDirCount() const noexcept {
    return unique_dirs_.size();
  }

  // 估算当前索引实际堆 + 容器总占用字节数（供诊断与内存回归单测断言）
  size_t EstimateMemoryBytes() const noexcept {
    size_t total = entries_.capacity() * sizeof(CompactEntry) +
                   hot_.capacity() * sizeof(HotFilter) +
                   unique_dirs_.capacity() * sizeof(UniqueDir);
    auto heap_str_bytes = [](const std::string& s) noexcept -> size_t {
      // MSVC SSO <= 15B 存于对象内部不额外占堆，仅统计堆分配容量
      return (s.capacity() > 15) ? (s.capacity() + 1) : 0;
    };
    for (const auto& ud : unique_dirs_) {
      total += heap_str_bytes(ud.dir_orig);
      total += heap_str_bytes(ud.dir_lower);
    }
    for (const auto& ce : entries_) {
      total += heap_str_bytes(ce.name);
      total += heap_str_bytes(ce.name_lower);
      total += heap_str_bytes(ce.acronym);
      total += heap_str_bytes(ce.pinyin_full);
    }
    return total;
  }

  // 供 IndexSnapshotCache 流式写入磁盘，零中间 vector<FileEntry> 内存拷贝
  template <typename Fn>
  void ForEachSerializedEntry(Fn&& fn) const {
    for (const auto& ce : entries_) {
      const std::string_view dir_orig = (ce.dir_id < unique_dirs_.size())
        ? std::string_view(unique_dirs_[ce.dir_id].dir_orig)
        : std::string_view{};
      fn(
        dir_orig,
        std::string_view(ce.name),
        ce.size,
        ce.mtime,
        (ce.flags & 1u) != 0,
        (ce.flags & 2u) != 0
      );
    }
  }

  // Backward-compatible overload
  SearchResponse Search(std::string_view query, size_t limit = 50) const {
    SearchOptions opts;
    opts.limit = (limit == 0) ? 50 : limit;
    return Search(query, opts);
  }

  SearchResponse Search(std::string_view query, const SearchOptions& opts) const {
    return Search(query, opts, pool_.get());
  }

  SearchResponse Search(std::string_view query, const SearchOptions& opts, IndexerThreadPool* external_pool) const {
    auto start_time = std::chrono::high_resolution_clock::now();

    SearchResponse resp;
    resp.offset = opts.offset;
    if (entries_.empty()) {
      return resp;
    }

    const ParsedQuery pq = ParseSearchQuery(query);
    const std::string norm_prefix = NormalizePathPrefixFilter(opts.path_prefix);
    const std::string norm_users_root = NormalizeLowerSlashPath(opts.isolate_users_root);
    const std::string norm_allowed_profile = NormalizeLowerSlashPath(opts.allowed_user_profile);

    // Keep legacy empty-query contract when no filter or path scope is active
    if (pq.is_empty &&
        opts.content_type_mask == kContentTypeAll &&
        opts.kind == SearchKind::All &&
        norm_prefix.empty()) {
      return resp;
    }

    const size_t safe_limit = (opts.limit == 0) ? 50 : (std::min)(opts.limit, size_t(500));
    const size_t safe_offset = (std::min)(opts.offset, size_t(4500));
    const size_t top_k = safe_offset + safe_limit;

    // Comparator: returns true if `a` should rank BEFORE `b`
    auto is_better = [this, sort_by = opts.sort_by](const SearchResult& a, const SearchResult& b) noexcept -> bool {
      const CompactEntry& ea = entries_[a.entry_index];
      const CompactEntry& eb = entries_[b.entry_index];
      const std::string_view na = NameLower(ea);
      const std::string_view nb = NameLower(eb);
      const std::string_view da = unique_dirs_[ea.dir_id].dir_lower;
      const std::string_view db = unique_dirs_[eb.dir_id].dir_lower;
      switch (sort_by) {
        case SearchSortBy::NameAsc:
          if (na != nb) return na < nb;
          return da < db;
        case SearchSortBy::NameDesc:
          if (na != nb) return na > nb;
          return da > db;
        case SearchSortBy::SizeDesc:
          if (ea.size != eb.size) return ea.size > eb.size;
          return na < nb;
        case SearchSortBy::SizeAsc:
          if (ea.size != eb.size) return ea.size < eb.size;
          return na < nb;
        case SearchSortBy::MtimeDesc:
          if (ea.mtime_ms != eb.mtime_ms) return ea.mtime_ms > eb.mtime_ms;
          return na < nb;
        case SearchSortBy::MtimeAsc:
          if (ea.mtime_ms != eb.mtime_ms) return ea.mtime_ms < eb.mtime_ms;
          return na < nb;
        case SearchSortBy::Relevance:
        default: {
          if (a.score != b.score) return a.score > b.score;
          if (ea.mtime_ms != eb.mtime_ms) return ea.mtime_ms > eb.mtime_ms;
          const size_t len_a = unique_dirs_[ea.dir_id].dir_orig.size() + ea.name.size();
          const size_t len_b = unique_dirs_[eb.dir_id].dir_orig.size() + eb.name.size();
          if (len_a != len_b) return len_a < len_b;
          return na < nb;
        }
      }
    };

    // Precompute query-level required masks & per-unique-directory flags for single-branch queries
    // For single positive SmartTerm (the hottest 90% case), precompute which unique directories actually
    // contain the term so non-matching directories only check name_pinyin_mask in the 16-byte L3 hot array!
    uint32_t name_only_ascii_mask = 0;
    uint32_t name_only_cjk_mask = 0;
    uint32_t single_term_ascii_mask = 0;
    uint32_t single_term_cjk_mask = 0;
    bool use_dir_fast_prune = false;
    std::vector<uint8_t> dir_can_satisfy_term;
    if (pq.or_branches.size() == 1) {
      for (const auto& c : pq.or_branches[0].clauses) {
        if (c.negated) continue;
        if (!c.match_full_path &&
            (c.kind == ClauseKind::Glob || c.kind == ClauseKind::Prefix ||
             c.kind == ClauseKind::Suffix || c.kind == ClauseKind::ExactSubstr)) {
          name_only_ascii_mask |= c.ascii_mask;
          name_only_cjk_mask |= c.cjk_mask;
        } else if (c.kind == ClauseKind::SmartTerm && !use_dir_fast_prune) {
          single_term_ascii_mask = c.ascii_mask;
          single_term_cjk_mask = c.cjk_mask;
          use_dir_fast_prune = (single_term_ascii_mask != 0 || single_term_cjk_mask != 0);
          if (use_dir_fast_prune) {
            dir_can_satisfy_term.resize(unique_dirs_.size(), 0);
            for (size_t d = 0; d < unique_dirs_.size(); ++d) {
              const auto& ud = unique_dirs_[d];
              if ((ud.ascii_mask & single_term_ascii_mask) == single_term_ascii_mask &&
                  (ud.cjk_mask & single_term_cjk_mask) == single_term_cjk_mask &&
                  ud.dir_lower.find(c.value) != std::string::npos) {
                dir_can_satisfy_term[d] = 1;
              }
            }
          }
        }
      }
    }

    auto scan_range = [&](size_t start_idx, size_t end_idx, std::vector<SearchResult>& out_top, size_t& out_matches) {
      out_matches = 0;
      out_top.clear();
      DirMatchMemo dir_memo{};
      // Heap where top() is the WORST element among the current top_k best candidates
      std::priority_queue<SearchResult, std::vector<SearchResult>, decltype(is_better)> heap(is_better);

      for (size_t i = start_idx; i < end_idx; ++i) {
        // Ultra-fast 16-byte SoA hot filter (stays in L3 cache)
        const HotFilter& hf = hot_[i];
        if (!opts.include_hidden && (hf.flags & 2u) != 0) continue;
        if (opts.kind == SearchKind::File && (hf.flags & 1u) != 0) continue;
        if (opts.kind == SearchKind::Directory && (hf.flags & 1u) == 0) continue;
        if (opts.content_type_mask != kContentTypeAll && (hf.content_type & opts.content_type_mask) == 0) continue;
        if (name_only_ascii_mask != 0 && (hf.name_pinyin_mask & name_only_ascii_mask) != name_only_ascii_mask) continue;
        if (name_only_cjk_mask != 0 && (hf.name_cjk_mask & name_only_cjk_mask) != name_only_cjk_mask) continue;
        if (use_dir_fast_prune && !dir_can_satisfy_term[hf.dir_id]) {
          if (single_term_ascii_mask != 0 && (hf.name_pinyin_mask & single_term_ascii_mask) != single_term_ascii_mask) continue;
          if (single_term_cjk_mask != 0 && (hf.name_cjk_mask & single_term_cjk_mask) != single_term_cjk_mask) continue;
        }

        const CompactEntry& ce = entries_[i];
        const UniqueDir& ud = unique_dirs_[ce.dir_id];
        const std::string_view nl = NameLower(ce);
        if (!norm_prefix.empty() && !MatchesPathPrefixSplit(ud.dir_lower, nl, norm_prefix)) continue;
        if (!norm_users_root.empty() &&
            !IsSplitPathAllowedForUserProfile(ud.dir_lower, nl, norm_users_root, norm_allowed_profile)) {
          continue;
        }

        QueryEntryView view;
        view.dir_lower = ud.dir_lower;
        view.name = ce.name;
        view.name_lower = nl;
        view.ext_lower = ExtLower(ce, nl);
        view.acronym = ce.acronym;
        view.pinyin_full = ce.pinyin_full;
        view.size = ce.size;
        view.mtime_ms = ce.mtime_ms;
        view.name_mask = ce.name_mask;
        view.path_mask = ud.ascii_mask | ce.name_mask;
        view.pinyin_mask = ce.pinyin_mask;
        view.combined_mask = view.path_mask | ce.pinyin_mask;
        view.name_cjk_mask = ce.name_cjk_mask;
        view.path_cjk_mask = ud.cjk_mask | ce.name_cjk_mask;
        view.is_dir = (ce.flags & 1u) != 0;

        int score = 0;
        if (!EvaluateEntryViewAgainstQuery(view, pq, score, &dir_memo)) continue;

        ++out_matches;
        const SearchResult cand{ i, score };
        if (heap.size() < top_k) {
          heap.push(cand);
        } else if (is_better(cand, heap.top())) {
          heap.pop();
          heap.push(cand);
        }
      }

      out_top.reserve(heap.size());
      while (!heap.empty()) {
        out_top.push_back(heap.top());
        heap.pop();
      }
    };

    std::vector<SearchResult> merged;
    size_t total_matches = 0;

    // Avoid thread-pool dispatch overhead on small datasets (< 4096 entries)
    IndexerThreadPool* active_pool = external_pool ? external_pool : pool_.get();
    if (!active_pool || entries_.size() < 4096) {
      scan_range(0, entries_.size(), merged, total_matches);
    } else {
      std::mutex merge_mutex;
      active_pool->ParallelFor(entries_.size(), [&](size_t start_idx, size_t end_idx) {
        std::vector<SearchResult> local_top;
        size_t local_matches = 0;
        scan_range(start_idx, end_idx, local_top, local_matches);
        std::lock_guard<std::mutex> lk(merge_mutex);
        total_matches += local_matches;
        merged.insert(merged.end(), local_top.begin(), local_top.end());
      });
    }

    if (merged.size() > top_k) {
      std::partial_sort(merged.begin(), merged.begin() + static_cast<std::ptrdiff_t>(top_k), merged.end(), is_better);
      merged.resize(top_k);
    } else {
      std::sort(merged.begin(), merged.end(), is_better);
    }

    if (safe_offset < merged.size()) {
      const size_t avail = merged.size() - safe_offset;
      const size_t result_count = (std::min)(avail, safe_limit);
      resp.files.reserve(result_count);
      for (size_t i = 0; i < result_count; ++i) {
        resp.files.push_back(MaterializeEntry(merged[safe_offset + i].entry_index));
      }
    }

    resp.total_matches = total_matches;
    resp.offset = safe_offset;
    resp.has_more = (safe_offset + resp.files.size()) < total_matches;

    auto end_time = std::chrono::high_resolution_clock::now();
    resp.elapsed_us = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::microseconds>(end_time - start_time).count());
    resp.elapsed_ms = static_cast<double>(resp.elapsed_us) / 1000.0;

    return resp;
  }

private:
  struct UniqueDir {
    std::string dir_orig;
    std::string dir_lower;
    uint32_t ascii_mask = 0;
    uint32_t cjk_mask = 0;
  };

  struct CompactEntry {
    uint32_t dir_id = 0;
    std::string name;
    // 若 name 已全小写与 name_lower 完全一致则留空，零冗余堆分配
    std::string name_lower;
    std::string acronym;
    // 仅当文件名包含汉字时非空，纯 ASCII 文件名留空省去冗余堆分配
    std::string pinyin_full;
    uint64_t size = 0;
    uint64_t mtime = 0;
    uint64_t mtime_ms = 0;
    uint32_t name_mask = 0;
    uint32_t pinyin_mask = 0;
    uint32_t name_cjk_mask = 0;
    uint16_t content_type = 0;
    uint16_t ext_offset = 0; // 0 表示无扩展名，>0 表示在 name_lower 中的起始偏移
    uint8_t flags = 0;       // bit 0: is_dir, bit 1: is_hidden
  };

  struct HotFilter {
    uint32_t name_pinyin_mask = 0;
    uint32_t name_cjk_mask = 0;
    uint32_t dir_id = 0;
    uint16_t content_type = 0;
    uint8_t flags = 0; // bit 0: is_dir, bit 1: is_hidden
    uint8_t reserved = 0;
  };

  static std::string_view NameLower(const CompactEntry& ce) noexcept {
    return ce.name_lower.empty() ? std::string_view(ce.name) : std::string_view(ce.name_lower);
  }

  static std::string_view ExtLower(const CompactEntry& ce, std::string_view name_lower) noexcept {
    if (ce.ext_offset == 0 || ce.ext_offset >= name_lower.size()) return {};
    return name_lower.substr(ce.ext_offset);
  }

  FileEntry MaterializeEntry(size_t idx) const {
    const CompactEntry& ce = entries_[idx];
    const UniqueDir& ud = unique_dirs_[ce.dir_id];
    const std::string_view nl = NameLower(ce);

    FileEntry out;
    out.path.reserve(ud.dir_orig.size() + ce.name.size());
    out.path.append(ud.dir_orig);
    out.path.append(ce.name);
    out.path_lower.reserve(ud.dir_lower.size() + nl.size());
    out.path_lower.append(ud.dir_lower);
    out.path_lower.append(nl);
    out.name = ce.name;
    out.name_lower.assign(nl);
    out.ext_lower.assign(ExtLower(ce, nl));
    out.acronym = ce.acronym;
    out.pinyin_full = ce.pinyin_full;
    out.size = ce.size;
    out.mtime = ce.mtime;
    out.mtime_ms = ce.mtime_ms;
    out.name_mask = ce.name_mask;
    out.path_mask = ud.ascii_mask | ce.name_mask;
    out.pinyin_mask = ce.pinyin_mask;
    out.combined_mask = out.path_mask | ce.pinyin_mask;
    out.name_cjk_mask = ce.name_cjk_mask;
    out.path_cjk_mask = ud.cjk_mask | ce.name_cjk_mask;
    out.content_type = ce.content_type;
    out.is_dir = (ce.flags & 1u) != 0;
    out.is_hidden = (ce.flags & 2u) != 0;
    return out;
  }

  void AppendFileEntriesLocked(
    std::vector<FileEntry>& entries,
    std::unordered_map<std::string_view, uint32_t>& dir_lookup
  ) {
    for (auto& e : entries) {
      if (e.name_lower.empty() && !e.name.empty()) {
        FinalizeFileEntryMetadata(e);
      } else if (e.combined_mask == 0 && (!e.name_lower.empty() || !e.path_lower.empty())) {
        e.ext_lower = PinyinEngine::ExtractExtLower(e.name_lower, e.is_dir);
        e.content_type = ClassifyContentType(e.ext_lower, e.is_dir);
        e.mtime_ms = NormalizeMtimeToUnixMs(e.mtime);
        e.name_mask = PinyinEngine::ComputeAsciiBitmask(e.name_lower);
        e.path_mask = PinyinEngine::ComputeAsciiBitmask(e.path_lower);
        e.pinyin_mask = PinyinEngine::ComputeAsciiBitmask(e.pinyin_full) | PinyinEngine::ComputeAsciiBitmask(e.acronym);
        e.combined_mask = e.name_mask | e.path_mask | e.pinyin_mask;
        e.name_cjk_mask = PinyinEngine::ComputeCjkBitmask(e.name_lower);
        e.path_cjk_mask = PinyinEngine::ComputeCjkBitmask(e.path_lower);
      }

      // 优先按 e.path 末尾与 e.name 对齐拆分父目录前缀，确保 dir_orig + name 字节级无损还原
      size_t dir_orig_len = 0;
      if (e.path.size() >= e.name.size() &&
          e.path.compare(e.path.size() - e.name.size(), e.name.size(), e.name) == 0) {
        dir_orig_len = e.path.size() - e.name.size();
      } else {
        const size_t slash = e.path.find_last_of("\\/");
        dir_orig_len = (slash != std::string::npos) ? (slash + 1) : 0;
      }
      // 注意：e.path 在本次循环期间不被 move/修改，因此指向它的 string_view 始终稳定有效
      const std::string_view dir_orig_sv(e.path.data(), dir_orig_len);

      uint32_t dir_id = 0;
      auto it = dir_lookup.find(dir_orig_sv);
      if (it != dir_lookup.end()) {
        dir_id = it->second;
      } else {
        dir_id = static_cast<uint32_t>(unique_dirs_.size());
        UniqueDir ud;
        ud.dir_orig.assign(dir_orig_sv.data(), dir_orig_sv.size());
        PinyinEngine::NormalizePathLower(dir_orig_sv, ud.dir_lower);
        ud.ascii_mask = PinyinEngine::ComputeAsciiBitmask(ud.dir_lower);
        ud.cjk_mask = PinyinEngine::ComputeCjkBitmask(ud.dir_lower);
        unique_dirs_.push_back(std::move(ud));
        dir_lookup.emplace(dir_orig_sv, dir_id);
      }

      CompactEntry ce;
      ce.dir_id = dir_id;
      const bool same_lower = (e.name_lower == e.name);
      const std::string_view nl_view = e.name_lower;
      uint16_t ext_off = 0;
      if (!e.is_dir && !nl_view.empty()) {
        const size_t dot = nl_view.rfind('.');
        if (dot != std::string_view::npos && dot > 0 && dot + 1 < nl_view.size() && dot + 1 <= 65535u) {
          ext_off = static_cast<uint16_t>(dot + 1);
        }
      }
      ce.ext_offset = ext_off;
      ce.name = std::move(e.name);
      if (!same_lower) {
        ce.name_lower = std::move(e.name_lower);
      }
      ce.acronym = std::move(e.acronym);
      ce.pinyin_full = std::move(e.pinyin_full);
      ce.size = e.size;
      ce.mtime = e.mtime;
      ce.mtime_ms = e.mtime_ms;
      ce.name_mask = e.name_mask;
      ce.pinyin_mask = e.pinyin_mask;
      ce.name_cjk_mask = e.name_cjk_mask;
      ce.content_type = e.content_type;
      ce.flags = static_cast<uint8_t>((e.is_dir ? 1u : 0u) | (e.is_hidden ? 2u : 0u));

      HotFilter hf{};
      hf.name_pinyin_mask = ce.name_mask | ce.pinyin_mask;
      hf.name_cjk_mask = ce.name_cjk_mask;
      hf.dir_id = dir_id;
      hf.content_type = ce.content_type;
      hf.flags = ce.flags;

      entries_.push_back(std::move(ce));
      hot_.push_back(hf);
    }
  }

  static bool DirMatchesNormalizedRoot(std::string_view dir_lower, std::string_view norm_root) noexcept {
    if (norm_root.empty() || dir_lower.size() < norm_root.size()) return false;
    for (size_t i = 0; i < norm_root.size(); ++i) {
      char r = norm_root[i];
      if (r == '\\') r = '/';
      if (dir_lower[i] != r) return false;
    }
    if (dir_lower.size() == norm_root.size()) return true;
    const char last_r = (norm_root.back() == '\\') ? '/' : norm_root.back();
    if (last_r == '/') return true;
    return dir_lower[norm_root.size()] == '/';
  }

  static bool EntryMatchesAnyNormalizedRoot(
    std::string_view dir_lower,
    std::string_view name_lower,
    const std::vector<std::string>& norm_roots
  ) noexcept {
    const size_t total = dir_lower.size() + name_lower.size();
    for (const auto& norm_root : norm_roots) {
      if (norm_root.empty() || total < norm_root.size()) continue;
      bool match = true;
      for (size_t i = 0; i < norm_root.size(); ++i) {
        char r = norm_root[i];
        if (r == '\\') r = '/';
        const char ch = (i < dir_lower.size()) ? dir_lower[i] : name_lower[i - dir_lower.size()];
        if (ch != r) {
          match = false;
          break;
        }
      }
      if (!match) continue;
      if (total == norm_root.size()) return true;
      const char last_r = (norm_root.back() == '\\') ? '/' : norm_root.back();
      if (last_r == '/') return true;
      const char next = (norm_root.size() < dir_lower.size())
        ? dir_lower[norm_root.size()]
        : name_lower[norm_root.size() - dir_lower.size()];
      if (next == '/') return true;
    }
    return false;
  }

  static std::string NormalizePathPrefixFilter(std::string_view raw) {
    while (!raw.empty() && std::isspace(static_cast<unsigned char>(raw.front()))) raw.remove_prefix(1);
    while (!raw.empty() && std::isspace(static_cast<unsigned char>(raw.back()))) raw.remove_suffix(1);
    if (raw.empty()) return {};
    std::string out = ToLowerAsciiAndSlashes(raw, true);
    while (out.size() > 1 && out.back() == '/') {
      if (out.size() == 3 && out[1] == ':') break;
      out.pop_back();
    }
    return out;
  }

  static bool MatchesPathPrefixSplit(
    std::string_view dir_lower,
    std::string_view name_lower,
    std::string_view norm_prefix
  ) noexcept {
    const size_t total = dir_lower.size() + name_lower.size();
    if (total <= norm_prefix.size()) return false; // Exclude the directory itself when browsing inside it
    const size_t dir_part = (std::min)(dir_lower.size(), norm_prefix.size());
    if (dir_lower.compare(0, dir_part, norm_prefix.data(), dir_part) != 0) return false;
    if (norm_prefix.size() > dir_part) {
      const size_t name_part = norm_prefix.size() - dir_part;
      if (name_lower.compare(0, name_part, norm_prefix.data() + dir_part, name_part) != 0) return false;
    }
    if (norm_prefix.back() == '/') return true;
    const char next = (norm_prefix.size() < dir_lower.size())
      ? dir_lower[norm_prefix.size()]
      : name_lower[norm_prefix.size() - dir_lower.size()];
    return next == '/';
  }

  static bool IsSplitPathAllowedForUserProfile(
    std::string_view dir_lower,
    std::string_view name_lower,
    std::string_view users_root_lower,
    std::string_view allowed_profile_lower
  ) noexcept {
    if (users_root_lower.empty()) return true;
    // 快速路径：大多数文件父目录已包含完整的 users_root + "/" + account + "/"
    if (dir_lower.size() > users_root_lower.size()) {
      if (dir_lower.compare(0, users_root_lower.size(), users_root_lower) != 0) return true;
      if (dir_lower[users_root_lower.size()] != '/') return true;
      // 若 dir_lower 恰好是 "c:/users/"，则账号名在 name_lower 中
      if (dir_lower.size() == users_root_lower.size() + 1) {
        std::string full;
        full.reserve(dir_lower.size() + name_lower.size());
        full.append(dir_lower);
        full.append(name_lower);
        return IsPathAllowedForUserProfile(full, users_root_lower, allowed_profile_lower);
      }
      return IsPathAllowedForUserProfile(dir_lower, users_root_lower, allowed_profile_lower);
    }
    // 极少数情况（如目录项本身位于根目录，dir_lower="c:/"）
    const size_t total = dir_lower.size() + name_lower.size();
    if (total <= users_root_lower.size()) return true;
    std::string full;
    full.reserve(total);
    full.append(dir_lower);
    full.append(name_lower);
    return IsPathAllowedForUserProfile(full, users_root_lower, allowed_profile_lower);
  }

  std::vector<CompactEntry> entries_;
  std::vector<UniqueDir> unique_dirs_;
  std::vector<HotFilter> hot_;
  std::unique_ptr<IndexerThreadPool> pool_;
};

} // namespace ztools::indexer
