#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <iostream>
#include <memory>
#include <mutex>
#include <queue>
#include <stdexcept>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "file_scanner.hpp"
#include "flat_trie.hpp"
#include "index_cache.hpp"
#include "json_rpc.hpp"

namespace {

void CheckCompletions(ztools::indexer::IndexerThreadPool& pool, const size_t items) {
  std::vector<std::atomic<unsigned>> visits(items);
  for (size_t round = 0; round < 1000; ++round) {
    for (auto& visit : visits) visit.store(0);
    std::atomic<size_t> callbacks{0};
    std::atomic<bool> invalid_range{false};
    pool.ParallelFor(items, [&](const size_t start, const size_t end) {
      callbacks.fetch_add(1);
      if (start >= end || end > items) {
        invalid_range.store(true);
        return;
      }
      for (size_t index = start; index < end; ++index) visits[index].fetch_add(1);
    });
    if (invalid_range.load() || (items == 0 && callbacks.load() != 0) ||
        (items > 0 && (callbacks.load() == 0 || callbacks.load() > pool.ThreadCount()))) {
      throw std::runtime_error("ParallelFor emitted an invalid range or callback count");
    }
    for (const auto& visit : visits) {
      if (visit.load() != 1) {
        throw std::runtime_error("ParallelFor returned before each item completed exactly once");
      }
    }
  }
}

void TestParallelForExceptionSafety() {
  ztools::indexer::IndexerThreadPool pool(4);
  bool caught = false;
  try {
    pool.ParallelFor(64, [](size_t start, size_t end) {
      if (start <= 16 && end > 16) {
        throw std::runtime_error("simulated worker failure");
      }
    });
  } catch (const std::runtime_error& ex) {
    caught = (std::string(ex.what()) == "simulated worker failure");
  }
  if (!caught) {
    throw std::runtime_error("ParallelFor failed to propagate exception without deadlocking");
  }
  // 抛异常后线程池必须保持健康可复用
  std::atomic<size_t> sum{0};
  pool.ParallelFor(100, [&](size_t start, size_t end) {
    for (size_t i = start; i < end; ++i) sum.fetch_add(1);
  });
  if (sum.load() != 100) {
    throw std::runtime_error("ParallelFor pool corrupted after exception");
  }
  std::cout << "PASS exception-safety\n";
}

void TestIndexCacheChinesePathAndOomGuard() {
  const std::filesystem::path base_dir =
    std::filesystem::temp_directory_path() / ztools::indexer::IndexSnapshotCache::ToFsPath("ztools_缓存测试_中文路径");
  std::error_code ec;
  std::filesystem::create_directories(base_dir, ec);

  const std::string cache_path = ztools::indexer::WideToUtf8((base_dir / L"文件索引快照_测试.zidx").wstring());

  std::vector<ztools::indexer::FileEntry> src_entries;
  {
    ztools::indexer::FileEntry e1;
    e1.path = "C:\\Users\\测试用户\\桌面\\季度报告.pdf";
    e1.name = "季度报告.pdf";
    e1.size = 4096;
    e1.mtime = 1710000000000ULL;
    e1.is_dir = false;
    e1.is_hidden = false;
    ztools::indexer::FinalizeFileEntryMetadata(e1);
    src_entries.push_back(std::move(e1));

    ztools::indexer::FileEntry e2;
    e2.path = "C:\\Users\\测试用户\\.env.local";
    e2.name = ".env.local";
    e2.size = 128;
    e2.mtime = 1710000001000ULL;
    e2.is_dir = false;
    e2.is_hidden = true;
    ztools::indexer::FinalizeFileEntryMetadata(e2);
    src_entries.push_back(std::move(e2));
  }

  std::vector<ztools::indexer::ConcurrentDirectoryScanner::DriveVolumeInfo> src_vols;
  src_vols.push_back({L"C:\\", "C:\\", "fixed", 0x1234ABCDu});

  if (!ztools::indexer::IndexSnapshotCache::Save(cache_path, src_entries, src_vols)) {
    std::filesystem::remove_all(base_dir, ec);
    throw std::runtime_error("IndexSnapshotCache::Save failed on Chinese UTF-8 path");
  }

  std::vector<ztools::indexer::FileEntry> loaded_entries;
  std::vector<ztools::indexer::ConcurrentDirectoryScanner::DriveVolumeInfo> loaded_vols;
  if (!ztools::indexer::IndexSnapshotCache::Load(cache_path, loaded_entries, loaded_vols)) {
    std::filesystem::remove_all(base_dir, ec);
    throw std::runtime_error("IndexSnapshotCache::Load failed on Chinese UTF-8 path");
  }
  if (loaded_entries.size() != 2 || loaded_vols.size() != 1 ||
      loaded_vols[0].volume_serial != 0x1234ABCDu ||
      loaded_vols[0].drive_type != "fixed" ||
      loaded_entries[0].is_hidden != false ||
      loaded_entries[1].is_hidden != true) {
    std::filesystem::remove_all(base_dir, ec);
    throw std::runtime_error("IndexSnapshotCache ZIDX0003 round-trip metadata mismatch");
  }

  // 构造恶意伪造超大 count 的损坏快照，校验必须直接拒载且不发生 bad_alloc
  const std::string corrupt_path = ztools::indexer::WideToUtf8((base_dir / L"corrupt_oom.zidx").wstring());
  {
    std::ofstream out(ztools::indexer::IndexSnapshotCache::ToFsPath(corrupt_path), std::ios::binary | std::ios::trunc);
    out.write(ztools::indexer::IndexSnapshotCache::kMagicV3, 8);
    uint32_t root_count = 0;
    uint32_t huge_count = 4999999u;
    out.write(reinterpret_cast<const char*>(&root_count), sizeof(root_count));
    out.write(reinterpret_cast<const char*>(&huge_count), sizeof(huge_count));
  }
  std::vector<ztools::indexer::FileEntry> corrupt_entries;
  std::vector<ztools::indexer::ConcurrentDirectoryScanner::DriveVolumeInfo> corrupt_vols;
  if (ztools::indexer::IndexSnapshotCache::Load(corrupt_path, corrupt_entries, corrupt_vols)) {
    std::filesystem::remove_all(base_dir, ec);
    throw std::runtime_error("IndexSnapshotCache accepted malformed huge-count file!");
  }

  std::filesystem::remove_all(base_dir, ec);
  std::cout << "PASS index-cache-chinese-path-and-oom-guard\n";
}

void TestUsnOrphanIsolationAndBoundsGuard() {
  using ztools::indexer::UsnJournalScanner;

  std::unordered_map<uint64_t, UsnJournalScanner::DirNode> dir_map;
  // 模拟 $RECYCLE.BIN 与 node_modules 哨兵排除目录及其嵌套子目录
  dir_map[100] = {5, "", true};                      // $RECYCLE.BIN (excluded)
  dir_map[101] = {100, "S-1-5-21-xxx", false};       // 回收站内部子目录
  dir_map[200] = {5, "Work", false};                 // C:\Work
  dir_map[201] = {200, "", true};                    // C:\Work\node_modules (excluded)
  dir_map[202] = {200, "Docs", false};               // C:\Work\Docs

  std::vector<UsnJournalScanner::RawItem> raw_items = {
    {301, 101, "deleted_secret.txt", 100, false, false},
    {302, 201, "lodash.js", 100, false, false},
    {303, 202, "plan.md", 100, false, false},
    {304, 202, "hidden_note.txt", 100, false, true},
    {305, 200, "root_work.txt", 100, false, false}
  };

  std::vector<ztools::indexer::FileEntry> resolved_all;
  UsnJournalScanner::ResolveEntries("C:", "", dir_map, raw_items, resolved_all);
  if (resolved_all.size() != 3) {
    throw std::runtime_error("UsnJournalScanner failed to exclude orphan $ / blacklisted subtrees");
  }
  for (const auto& e : resolved_all) {
    if (e.name == "deleted_secret.txt" || e.name == "lodash.js") {
      throw std::runtime_error("Excluded subtree file leaked into USN results: " + e.path);
    }
    if (e.name == "hidden_note.txt" && !e.is_hidden) {
      throw std::runtime_error("UsnJournalScanner lost is_hidden attribute");
    }
  }

  // 测试子目录前缀过滤
  std::vector<ztools::indexer::FileEntry> resolved_sub;
  UsnJournalScanner::ResolveEntries("C:", "C:\\Work\\Docs", dir_map, raw_items, resolved_sub);
  if (resolved_sub.size() != 2) {
    throw std::runtime_error("UsnJournalScanner subdirectory filter returned wrong count");
  }

#ifdef _WIN32
  // 构造截断与越界 USN 缓冲区，验证 ParseUsnBuffer 安全拒载不崩溃
  std::vector<BYTE> malformed(sizeof(USN) + sizeof(USN_RECORD_V2), 0);
  auto* rec = reinterpret_cast<USN_RECORD_V2*>(malformed.data() + sizeof(USN));
  rec->RecordLength = sizeof(USN_RECORD_V2) + 256; // 故意大于缓冲区剩余长度
  rec->MajorVersion = 2;
  rec->FileNameOffset = offsetof(USN_RECORD_V2, FileName);
  rec->FileNameLength = 64;

  std::unordered_map<uint64_t, UsnJournalScanner::DirNode> dm;
  std::vector<UsnJournalScanner::RawItem> ri;
  const size_t parsed_bad = UsnJournalScanner::ParseUsnBuffer(
    malformed.data(),
    static_cast<DWORD>(malformed.size()),
    dm,
    ri
  );
  if (parsed_bad != 0 || !ri.empty()) {
    throw std::runtime_error("ParseUsnBuffer did not reject out-of-bounds record");
  }

  // 测试 MajorVersion != 2（如 V3 记录）被安全跳过而不误强转
  rec->RecordLength = sizeof(USN_RECORD_V2);
  rec->MajorVersion = 3;
  const size_t parsed_v3 = UsnJournalScanner::ParseUsnBuffer(
    malformed.data(),
    static_cast<DWORD>(malformed.size()),
    dm,
    ri
  );
  if (parsed_v3 != 0 || !ri.empty()) {
    throw std::runtime_error("ParseUsnBuffer did not skip non-V2 record");
  }
#endif

  std::cout << "PASS usn-orphan-isolation-and-bounds-guard\n";
}

void TestJsonRpcSurrogateAndDepthLimit() {
  using ztools::sidecar::JsonValue;

  // UTF-16 代理对：\uD83D\uDE80 -> U+1F680 (F0 9F 9A 80)
  JsonValue val;
  std::string err;
  if (!JsonValue::Parse("\"hi\\uD83D\\uDE80ok\"", val, err) || !val.is_string()) {
    throw std::runtime_error("JSON surrogate pair parse failed: " + err);
  }
  const std::string expected = std::string("hi") + "\xF0\x9F\x9A\x80" + "ok";
  if (val.str_val != expected) {
    throw std::runtime_error("JSON surrogate pair decoded to wrong UTF-8 bytes");
  }

  // 超深嵌套拒载（> 64 层）
  std::string deep(80, '[');
  deep.append(80, ']');
  JsonValue deep_val;
  if (JsonValue::Parse(deep, deep_val, err)) {
    throw std::runtime_error("JSON parser did not reject excessive nesting depth");
  }

  std::cout << "PASS json-rpc-surrogate-and-depth-limit\n";
}

}  // namespace

int main() {
  try {
    for (const size_t workers : {1U, 2U, 8U, 32U}) {
      {
        ztools::indexer::IndexerThreadPool pool(workers);
        for (const size_t items : {0U, 1U, 2U, 7U, 24U, 33U}) CheckCompletions(pool, items);
      }
      std::cout << "PASS workers=" << workers << " items=0,1,2,7,24,33 rounds=1000 shutdown=joined\n";
    }
    TestParallelForExceptionSafety();
    TestIndexCacheChinesePathAndOomGuard();
    TestUsnOrphanIsolationAndBoundsGuard();
    TestJsonRpcSurrogateAndDepthLimit();
    return 0;
  } catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
