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
#include "indexer_engine.hpp"
#include "json_rpc.hpp"
#ifdef _WIN32
#include "usn_watcher.hpp"
#endif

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

void TestCompactMemoryBudgetAndIncrementalReplace() {
  using ztools::indexer::FileEntry;
  using ztools::indexer::FinalizeFileEntryMetadata;
  using ztools::indexer::FlatTrieIndex;
  using ztools::indexer::IndexSnapshotCache;
  using ztools::indexer::SearchOptions;

  // 1. 验证纯 ASCII SSO 零冗余与中文拼音检索 100% 命中
  {
    FileEntry ascii_entry;
    ascii_entry.path = "C:\\Work\\Project\\main.cpp";
    ascii_entry.name = "main.cpp";
    FinalizeFileEntryMetadata(ascii_entry);
    if (!ascii_entry.pinyin_full.empty()) {
      throw std::runtime_error("ASCII filename should not allocate redundant pinyin_full");
    }
    if (ascii_entry.acronym.capacity() > 15) {
      throw std::runtime_error("Short acronym unexpectedly bypassed MSVC SSO heap threshold");
    }

    FileEntry cjk_entry;
    cjk_entry.path = "C:\\Users\\Alice\\Documents\\季度财务报告.pdf";
    cjk_entry.name = "季度财务报告.pdf";
    FinalizeFileEntryMetadata(cjk_entry);
    if (cjk_entry.pinyin_full.find("jiducaiwubaogao") == std::string::npos ||
        cjk_entry.acronym.find("jdcwbg") == std::string::npos) {
      throw std::runtime_error("Chinese filename pinyin/acronym extraction regressed");
    }

    FlatTrieIndex idx(false);
    std::vector<FileEntry> two = {ascii_entry, cjk_entry};
    idx.Build(std::move(two));

    const auto py_res = idx.Search("jdcwbg", 10);
    if (py_res.total_matches != 1 || py_res.files.size() != 1 ||
        py_res.files[0].path != "C:\\Users\\Alice\\Documents\\季度财务报告.pdf") {
      throw std::runtime_error("Pinyin acronym search regressed on CompactEntry");
    }

    const auto ext_res = idx.Search("ext:cpp", 10);
    if (ext_res.total_matches != 1 || ext_res.files[0].name != "main.cpp") {
      throw std::runtime_error("Extension filter regressed on CompactEntry ext_offset");
    }

    SearchOptions prefix_opts;
    prefix_opts.path_prefix = "C:\\Users\\Alice\\Documents";
    const auto pref_res = idx.Search("报告", prefix_opts);
    if (pref_res.total_matches != 1) {
      throw std::runtime_error("Path prefix filter regressed on split dir/name matching");
    }
  }

  // 2. 验证 50,000 条真实嵌套路径的紧凑内存占用（单条必须远低于改造前的 ~650B）
  constexpr size_t kSampleCount = 50000;
  std::vector<FileEntry> sample;
  sample.reserve(kSampleCount);
  for (size_t i = 0; i < kSampleCount; ++i) {
    FileEntry e;
    const char drive = (i % 2 == 0) ? 'C' : 'D';
    const std::string dir = std::string(1, drive) + ":\\Workspace\\Repos\\Module_" + std::to_string(i / 25) + "\\src\\components\\";
    e.name = "component_" + std::to_string(i) + ".ts";
    e.path = dir + e.name;
    e.size = 1024 + i;
    e.mtime = 1710000000000ULL + i;
    FinalizeFileEntryMetadata(e);
    sample.push_back(std::move(e));
  }

  FlatTrieIndex base_idx(false);
  base_idx.Build(std::move(sample));
  const size_t estimated_bytes = base_idx.EstimateMemoryBytes();
  const double bytes_per_entry = static_cast<double>(estimated_bytes) / static_cast<double>(kSampleCount);
  if (bytes_per_entry > 260.0) {
    throw std::runtime_error(
      "CompactEntry memory budget exceeded: " + std::to_string(bytes_per_entry) + " B/entry (limit 260 B)"
    );
  }

  // 3. 验证 BuildReplacingRoots 精确替换单卷且保留另一卷，容量不膨胀
  std::vector<FileEntry> new_c_entries;
  for (size_t i = 0; i < 100; ++i) {
    FileEntry e;
    e.name = "fresh_" + std::to_string(i) + ".md";
    e.path = "C:\\FreshDir\\" + e.name;
    FinalizeFileEntryMetadata(e);
    new_c_entries.push_back(std::move(e));
  }
  FlatTrieIndex replaced_idx(false);
  replaced_idx.BuildReplacingRoots(base_idx, {"c:\\"}, std::move(new_c_entries));
  if (replaced_idx.Size() != (kSampleCount / 2) + 100) {
    throw std::runtime_error("BuildReplacingRoots entry count mismatch: " + std::to_string(replaced_idx.Size()));
  }
  const auto check_old_c = replaced_idx.Search("'component_0.ts", 5);
  if (check_old_c.total_matches != 0) {
    throw std::runtime_error("BuildReplacingRoots failed to strip old C:\\ entries");
  }
  const auto check_old_c_path = replaced_idx.Search("path:c:/workspace", 5);
  if (check_old_c_path.total_matches != 0) {
    throw std::runtime_error("BuildReplacingRoots left stale C:\\Workspace entries");
  }
  const auto check_kept_d = replaced_idx.Search("'component_1.ts", 5);
  if (check_kept_d.total_matches != 1) {
    throw std::runtime_error("BuildReplacingRoots unexpectedly dropped D:\\ entries");
  }
  const auto check_new_c = replaced_idx.Search("'fresh_42.md", 5);
  if (check_new_c.total_matches != 1 || check_new_c.files[0].path != "C:\\FreshDir\\fresh_42.md") {
    throw std::runtime_error("BuildReplacingRoots failed to index replacement C:\\ entries");
  }

  // 4. 验证 IndexSnapshotCache::SaveIndex 流式落盘往返一致性
  const std::filesystem::path tmp_dir =
    std::filesystem::temp_directory_path() / L"ztools_compact_save_index_test";
  std::error_code ec;
  std::filesystem::create_directories(tmp_dir, ec);
  const std::string zidx_path = ztools::indexer::WideToUtf8((tmp_dir / L"compact.zidx").wstring());
  std::vector<ztools::indexer::ConcurrentDirectoryScanner::DriveVolumeInfo> vols = {
    {L"C:\\", "C:\\", "fixed", 111u},
    {L"D:\\", "D:\\", "fixed", 222u}
  };
  if (!IndexSnapshotCache::SaveIndex(zidx_path, replaced_idx, vols)) {
    std::filesystem::remove_all(tmp_dir, ec);
    throw std::runtime_error("IndexSnapshotCache::SaveIndex failed");
  }
  std::vector<FileEntry> reloaded;
  std::vector<ztools::indexer::ConcurrentDirectoryScanner::DriveVolumeInfo> reloaded_vols;
  if (!IndexSnapshotCache::Load(zidx_path, reloaded, reloaded_vols) ||
      reloaded.size() != replaced_idx.Size() ||
      reloaded_vols.size() != 2) {
    std::filesystem::remove_all(tmp_dir, ec);
    throw std::runtime_error("IndexSnapshotCache::SaveIndex round-trip mismatch");
  }
  std::filesystem::remove_all(tmp_dir, ec);

  std::cout << "PASS compact-memory-budget-and-incremental-replace (" << bytes_per_entry << " B/entry)\n";
}

void TestUsnCorridorFilterAndWatcherQuota() {
  using ztools::indexer::UsnJournalScanner;

  std::unordered_map<uint64_t, UsnJournalScanner::DirNode> dir_map;
  dir_map[10] = {5, "Users", false};
  dir_map[11] = {10, "Alice", false};
  dir_map[12] = {11, "AppData", false};
  dir_map[13] = {12, "Local", false};
  dir_map[14] = {13, "Google", false};
  dir_map[15] = {14, "Cache", false}; // AppData\Local\Google\Cache -> 应排除
  dir_map[16] = {13, "Programs", false};
  dir_map[17] = {16, "VSCode", false}; // AppData\Local\Programs\VSCode -> 应放行
  dir_map[18] = {12, "Roaming", false};
  dir_map[19] = {18, "Microsoft", false};
  dir_map[20] = {19, "Windows", false};
  dir_map[21] = {20, "Start Menu", false}; // Start Menu -> 应放行
  dir_map[30] = {5, "ProgramData", false};
  dir_map[31] = {30, "ZTools", false};
  dir_map[32] = {31, "Indexer", false}; // ProgramData\ZTools\Indexer -> 应排除（防自激）
  dir_map[40] = {5, "Program Files", false};
  dir_map[41] = {40, "Vendor", false};   // depth 1
  dir_map[42] = {41, "App", false};      // depth 2
  dir_map[43] = {42, "Bin", false};      // depth 3 -> 应放行
  dir_map[44] = {43, "Internal", false}; // depth 4 -> 超深排除

  std::vector<UsnJournalScanner::RawItem> raw_items = {
    {101, 15, "f_00001", 100, false, false},          // Chrome cache -> 排除
    {102, 17, "Code.exe", 100, false, false},         // Local\Programs\VSCode -> 放行
    {103, 21, "ZTools.lnk", 100, false, false},       // Start Menu -> 放行
    {104, 32, "file-index.zidx", 100, false, false},  // ProgramData\ZTools -> 排除
    {105, 43, "tool.exe", 100, false, false},         // Program Files depth 3 -> 放行
    {106, 44, "deep_header.h", 100, false, false}     // Program Files depth 4 -> 排除
  };

  std::vector<ztools::indexer::FileEntry> resolved;
  std::vector<UsnJournalScanner::RawItem> kept;
  UsnJournalScanner::ResolveEntries("C:", "", dir_map, raw_items, resolved, nullptr, 0, &kept);
  if (resolved.size() != 3 || kept.size() != 3) {
    throw std::runtime_error(
      "USN corridor/depth filter returned unexpected count: resolved=" + std::to_string(resolved.size()) +
      " kept=" + std::to_string(kept.size())
    );
  }
  for (const auto& e : resolved) {
    if (e.name == "f_00001" || e.name == "file-index.zidx" || e.name == "deep_header.h") {
      throw std::runtime_error("Noisy AppData/ProgramData/deep file leaked into USN index: " + e.path);
    }
  }

#ifdef _WIN32
  // 验证实时监听器：1) 忽略纯 USN_REASON_CLOSE；2) 拦截黑名单/AppData 下新建；3) 强制遵守 max_entries 配额
  auto make_usn_v2 = [](uint64_t frn, uint64_t parent_frn, DWORD reason, DWORD attrs, const std::wstring& wname) {
    const size_t name_bytes = wname.size() * sizeof(wchar_t);
    const size_t total = offsetof(USN_RECORD_V2, FileName) + name_bytes;
    std::vector<BYTE> buf(total, 0);
    auto* rec = reinterpret_cast<USN_RECORD_V2*>(buf.data());
    rec->RecordLength = static_cast<DWORD>(total);
    rec->MajorVersion = 2;
    rec->MinorVersion = 0;
    rec->FileReferenceNumber = frn;
    rec->ParentFileReferenceNumber = parent_frn;
    rec->Reason = reason;
    rec->FileAttributes = attrs;
    rec->FileNameOffset = static_cast<WORD>(offsetof(USN_RECORD_V2, FileName));
    rec->FileNameLength = static_cast<WORD>(name_bytes);
    std::memcpy(buf.data() + rec->FileNameOffset, wname.data(), name_bytes);
    return buf;
  };

  std::unordered_map<uint64_t, UsnJournalScanner::RawItem> raw_by_frn;
  for (const auto& item : kept) {
    raw_by_frn[item.frn] = item;
  }

  // 1) 纯 USN_REASON_CLOSE 必须忽略
  {
    auto rec_buf = make_usn_v2(9001, 17, USN_REASON_CLOSE, FILE_ATTRIBUTE_ARCHIVE, L"log.txt");
    const bool changed = ztools::indexer::UsnRealtimeWatcher::ApplyUsnRecordForTest(
      "C:", 4, dir_map, raw_by_frn, reinterpret_cast<const USN_RECORD_V2*>(rec_buf.data())
    );
    if (changed || raw_by_frn.find(9001) != raw_by_frn.end()) {
      throw std::runtime_error("UsnRealtimeWatcher did not ignore pure USN_REASON_CLOSE noise");
    }
  }

  // 2) AppData\Local\Google\Cache 下新建文件必须被拦截，绝不写入 raw_by_frn
  {
    auto rec_buf = make_usn_v2(9002, 15, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_ARCHIVE, L"cache_blob.dat");
    const bool changed = ztools::indexer::UsnRealtimeWatcher::ApplyUsnRecordForTest(
      "C:", 4, dir_map, raw_by_frn, reinterpret_cast<const USN_RECORD_V2*>(rec_buf.data())
    );
    if (changed || raw_by_frn.find(9002) != raw_by_frn.end()) {
      throw std::runtime_error("UsnRealtimeWatcher leaked excluded AppData cache creation into raw_by_frn");
    }
  }

  // 3) 配额上限 max_entries=4：第 4 条允许入表，第 5 条必须被配额拦截
  {
    auto ok_buf = make_usn_v2(9003, 17, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_ARCHIVE, L"allowed4.exe");
    const bool ok4 = ztools::indexer::UsnRealtimeWatcher::ApplyUsnRecordForTest(
      "C:", 4, dir_map, raw_by_frn, reinterpret_cast<const USN_RECORD_V2*>(ok_buf.data())
    );
    if (!ok4 || raw_by_frn.size() != 4) {
      throw std::runtime_error("UsnRealtimeWatcher failed to accept valid entry under quota");
    }

    auto over_buf = make_usn_v2(9004, 17, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_ARCHIVE, L"overflow5.exe");
    const bool over5 = ztools::indexer::UsnRealtimeWatcher::ApplyUsnRecordForTest(
      "C:", 4, dir_map, raw_by_frn, reinterpret_cast<const USN_RECORD_V2*>(over_buf.data())
    );
    if (over5 || raw_by_frn.size() != 4) {
      throw std::runtime_error("UsnRealtimeWatcher exceeded max_entries quota cap");
    }

    // 删除 1 条后可正常回收并允许再次插入
    auto del_buf = make_usn_v2(9003, 17, USN_REASON_FILE_DELETE, FILE_ATTRIBUTE_ARCHIVE, L"allowed4.exe");
    const bool deleted = ztools::indexer::UsnRealtimeWatcher::ApplyUsnRecordForTest(
      "C:", 4, dir_map, raw_by_frn, reinterpret_cast<const USN_RECORD_V2*>(del_buf.data())
    );
    if (!deleted || raw_by_frn.size() != 3) {
      throw std::runtime_error("UsnRealtimeWatcher failed to delete entry from raw_by_frn");
    }
  }
#endif

  std::cout << "PASS usn-corridor-filter-and-watcher-quota\n";
}

void TestUsnBrokenChainAndRootFrnRegression() {
  using ztools::indexer::UsnJournalScanner;

  constexpr uint64_t kRootFrnPlain = 5ULL;
  constexpr uint64_t kRootFrnWithSeq = 0x0005000000000005ULL;

  if (!UsnJournalScanner::IsNtfsVolumeRootFrn(kRootFrnPlain) ||
      !UsnJournalScanner::IsNtfsVolumeRootFrn(kRootFrnWithSeq) ||
      UsnJournalScanner::IsNtfsVolumeRootFrn(0ULL) ||
      UsnJournalScanner::IsNtfsVolumeRootFrn(5000ULL)) {
    throw std::runtime_error("IsNtfsVolumeRootFrn returned unexpected result");
  }

  // a) 模拟 #287 完整链路：WindowsApps（黑名单）-> OpenAI.ChatGPT-Desktop（第 1 层跳过哨兵）
  //    -> app（第 2 层子目录）-> ChatGPT.exe，绝不能被拼成 C:\app\ChatGPT.exe
  std::unordered_map<uint64_t, UsnJournalScanner::DirNode> dir_map;
  dir_map[100] = {kRootFrnWithSeq, "Program Files", false};
  dir_map[101] = {100, "", true}; // C:\Program Files\WindowsApps (excluded sentinel)
  dir_map[200] = {kRootFrnWithSeq, "Users", false};
  dir_map[201] = {200, "Alice", false};
  dir_map[202] = {201, "TempFolder", false};
  dir_map[203] = {202, "Nested", false};

  // b) 合法根目录文件（parent_frn 低 48 位 = 5，含带序列号与不带序列号）必须正常拼出 C:\foo.txt / C:\bar.txt
  {
    std::string root_parent_path;
    const auto p1 = UsnJournalScanner::EvaluateParentFrnPolicy(kRootFrnPlain, "C:", dir_map, &root_parent_path);
    if (p1 != UsnJournalScanner::DirPathPolicy::AllowAll || root_parent_path != "C:") {
      throw std::runtime_error("EvaluateParentFrnPolicy failed for plain root FRN 5");
    }
    const auto p2 = UsnJournalScanner::EvaluateParentFrnPolicy(kRootFrnWithSeq, "C:", dir_map, &root_parent_path);
    if (p2 != UsnJournalScanner::DirPathPolicy::AllowAll || root_parent_path != "C:") {
      throw std::runtime_error("EvaluateParentFrnPolicy failed for sequenced root FRN");
    }

    std::vector<UsnJournalScanner::RawItem> root_items = {
      {901, kRootFrnPlain, "foo.txt", 100, false, false},
      {902, kRootFrnWithSeq, "bar.txt", 100, false, false},
      {903, 0ULL, "zero_parent_orphan.txt", 100, false, false}
    };
    std::vector<ztools::indexer::FileEntry> resolved;
    UsnJournalScanner::ResolveEntries("C:", "", dir_map, root_items, resolved);
    if (resolved.size() != 2 ||
        resolved[0].path != "C:\\foo.txt" ||
        resolved[1].path != "C:\\bar.txt") {
      throw std::runtime_error("ResolveEntries failed for valid volume root files or leaked FRN=0 orphan");
    }
  }

#ifdef _WIN32
  auto make_usn_v2 = [](uint64_t frn, uint64_t parent_frn, DWORD reason, DWORD attrs, const std::wstring& wname) {
    const size_t name_bytes = wname.size() * sizeof(wchar_t);
    const size_t total = offsetof(USN_RECORD_V2, FileName) + name_bytes;
    std::vector<BYTE> buf(total, 0);
    auto* rec = reinterpret_cast<USN_RECORD_V2*>(buf.data());
    rec->RecordLength = static_cast<DWORD>(total);
    rec->MajorVersion = 2;
    rec->MinorVersion = 0;
    rec->FileReferenceNumber = frn;
    rec->ParentFileReferenceNumber = parent_frn;
    rec->Reason = reason;
    rec->FileAttributes = attrs;
    rec->FileNameOffset = static_cast<WORD>(offsetof(USN_RECORD_V2, FileName));
    rec->FileNameLength = static_cast<WORD>(name_bytes);
    std::memcpy(buf.data() + rec->FileNameOffset, wname.data(), name_bytes);
    return buf;
  };

  std::unordered_map<uint64_t, UsnJournalScanner::RawItem> raw_by_frn;
  raw_by_frn[203] = {203, 202, "Nested", 100, true, false};
  raw_by_frn[204] = {204, 203, "ephemeral.txt", 100, false, false};

  // 第 1 层：WindowsApps 下新建 OpenAI.ChatGPT-Desktop_1.0（父已排除，不写 dir_map 哨兵）
  {
    auto rec_pkg = make_usn_v2(
      102, 101, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_DIRECTORY, L"OpenAI.ChatGPT-Desktop_1.0"
    );
    ztools::indexer::UsnRealtimeWatcher::ApplyUsnRecordForTest(
      "C:", 100, dir_map, raw_by_frn, reinterpret_cast<const USN_RECORD_V2*>(rec_pkg.data())
    );
    if (dir_map.find(102) != dir_map.end() || raw_by_frn.find(102) != raw_by_frn.end()) {
      throw std::runtime_error("Excluded subtree child directory unexpectedly entered dir_map/raw_by_frn");
    }
  }

  // 第 2 层：OpenAI.ChatGPT-Desktop_1.0 (102) 下新建 app (103)
  {
    auto rec_app = make_usn_v2(103, 102, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_DIRECTORY, L"app");
    ztools::indexer::UsnRealtimeWatcher::ApplyUsnRecordForTest(
      "C:", 100, dir_map, raw_by_frn, reinterpret_cast<const USN_RECORD_V2*>(rec_app.data())
    );
    if (dir_map.find(103) != dir_map.end() || raw_by_frn.find(103) != raw_by_frn.end()) {
      throw std::runtime_error("Second-level directory 'app' under excluded subtree leaked into dir_map/raw_by_frn");
    }
  }

  // 第 3 层：app (103) 下新建 ChatGPT.exe (104)
  {
    auto rec_exe = make_usn_v2(104, 103, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_ARCHIVE, L"ChatGPT.exe");
    ztools::indexer::UsnRealtimeWatcher::ApplyUsnRecordForTest(
      "C:", 100, dir_map, raw_by_frn, reinterpret_cast<const USN_RECORD_V2*>(rec_exe.data())
    );
    if (raw_by_frn.find(104) != raw_by_frn.end()) {
      throw std::runtime_error("ChatGPT.exe under broken excluded chain leaked into raw_by_frn");
    }
  }

  // 即使 ResolveEntries 直接收到断链项（app->102, ChatGPT.exe->103），也必须丢弃而非拼成 C:\app\ChatGPT.exe
  {
    std::vector<UsnJournalScanner::RawItem> orphan_items = {
      {103, 102, "app", 100, true, false},
      {104, 103, "ChatGPT.exe", 100, false, false}
    };
    std::vector<ztools::indexer::FileEntry> resolved;
    UsnJournalScanner::ResolveEntries("C:", "", dir_map, orphan_items, resolved);
    if (!resolved.empty()) {
      throw std::runtime_error("ResolveEntries grafted broken-chain item onto drive root: " + resolved[0].path);
    }
  }

  // c) 父目录 TempFolder (202) 被 USN_REASON_FILE_DELETE 删除导致 Nested (203) 与 ephemeral.txt (204) 断链
  {
    auto rec_del = make_usn_v2(202, 201, USN_REASON_FILE_DELETE, FILE_ATTRIBUTE_DIRECTORY, L"TempFolder");
    ztools::indexer::UsnRealtimeWatcher::ApplyUsnRecordForTest(
      "C:", 100, dir_map, raw_by_frn, reinterpret_cast<const USN_RECORD_V2*>(rec_del.data())
    );
    if (UsnJournalScanner::EvaluateParentFrnPolicy(203, "C:", dir_map) !=
        UsnJournalScanner::DirPathPolicy::ExcludeSubtree) {
      throw std::runtime_error("Deleted-parent orphan directory did not evaluate to ExcludeSubtree");
    }

    std::vector<UsnJournalScanner::RawItem> remaining;
    for (const auto& [_, item] : raw_by_frn) {
      remaining.push_back(item);
    }
    std::vector<ztools::indexer::FileEntry> resolved;
    UsnJournalScanner::ResolveEntries("C:", "", dir_map, remaining, resolved);
    if (!resolved.empty()) {
      throw std::runtime_error("Orphan items after parent deletion were grafted onto C:\\: " + resolved[0].path);
    }
  }
#endif

  // d) 环路目录（A -> B -> A 与自环 C -> C）必须安全排除，绝不死循环或拼出伪路径
  {
    std::unordered_map<uint64_t, UsnJournalScanner::DirNode> cycle_map;
    cycle_map[701] = {702, "LoopA", false};
    cycle_map[702] = {701, "LoopB", false};
    cycle_map[703] = {703, "SelfLoop", false};
    if (UsnJournalScanner::EvaluateParentFrnPolicy(701, "C:", cycle_map) !=
        UsnJournalScanner::DirPathPolicy::ExcludeSubtree ||
        UsnJournalScanner::EvaluateParentFrnPolicy(703, "C:", cycle_map) !=
        UsnJournalScanner::DirPathPolicy::ExcludeSubtree) {
      throw std::runtime_error("Cycle in dir_map was not rejected by EvaluateParentFrnPolicy");
    }
    std::vector<UsnJournalScanner::RawItem> cycle_items = {
      {801, 701, "a.txt", 100, false, false},
      {802, 703, "b.txt", 100, false, false}
    };
    std::vector<ztools::indexer::FileEntry> resolved;
    UsnJournalScanner::ResolveEntries("C:", "", cycle_map, cycle_items, resolved);
    if (!resolved.empty()) {
      throw std::runtime_error("ResolveEntries did not discard cyclic dir_map items");
    }
  }

  std::cout << "PASS usn-broken-chain-and-root-frn-regression\n";
}

void TestHydrateWindowsFileStatsAndCachePersistPolicy() {
  using ztools::indexer::FileEntry;
  using ztools::indexer::FlatTrieIndex;
  using ztools::indexer::IndexerEngine;
  using ztools::indexer::IndexSnapshotCache;

  static_assert(IndexerEngine::kDebouncedCachePersistIntervalSec == 1800,
                "Debounced cache persist interval must be 1800 seconds (30 minutes)");

  const std::filesystem::path tmp_dir =
    std::filesystem::temp_directory_path() / L"ztools_hydrate_and_cache_regression";
  std::error_code ec;
  std::filesystem::remove_all(tmp_dir, ec);
  std::filesystem::create_directories(tmp_dir, ec);

  const std::filesystem::path real_file = tmp_dir / L"real.txt";
  {
    std::ofstream out(real_file, std::ios::binary | std::ios::trunc);
    out << "hello ztools";
  }
  const std::filesystem::path real_subdir = tmp_dir / L"real_dir";
  std::filesystem::create_directories(real_subdir, ec);

  const std::string real_file_utf8 = ztools::indexer::WideToUtf8(real_file.wstring());
  const std::string real_dir_utf8 = ztools::indexer::WideToUtf8(real_subdir.wstring());
  const std::string ghost_file_utf8 = ztools::indexer::WideToUtf8((tmp_dir / L"ghost_chatgpt.exe").wstring());
  const std::string ghost_dir_utf8 = ztools::indexer::WideToUtf8((tmp_dir / L"ghost_app_dir").wstring());

#ifdef _WIN32
  std::vector<FileEntry> entries;
  {
    FileEntry e;
    e.path = real_file_utf8;
    e.name = "real.txt";
    e.is_dir = false;
    e.size = 0; // 触发懒补齐
    entries.push_back(std::move(e));
  }
  {
    FileEntry e;
    e.path = ghost_file_utf8;
    e.name = "ghost_chatgpt.exe";
    e.is_dir = false;
    e.size = 123456; // 即使 size != 0 也必须核验存在性并剔除
    entries.push_back(std::move(e));
  }
  {
    FileEntry e;
    e.path = real_dir_utf8;
    e.name = "real_dir";
    e.is_dir = true;
    entries.push_back(std::move(e));
  }
  {
    FileEntry e;
    e.path = ghost_dir_utf8;
    e.name = "ghost_app_dir";
    e.is_dir = true; // 目录不存在时也必须剔除
    entries.push_back(std::move(e));
  }

  IndexerEngine::HydrateWindowsFileStats(entries);
  if (entries.size() != 2 ||
      entries[0].path != real_file_utf8 ||
      entries[0].size != 12 ||
      entries[0].mtime == 0 ||
      entries[1].path != real_dir_utf8) {
    std::filesystem::remove_all(tmp_dir, ec);
    throw std::runtime_error("HydrateWindowsFileStats failed to prune ghost entries or hydrate real file stats");
  }
#endif

  // 验证 SaveIndex(write_through=false) 与 SaveIndex(write_through=true) 均可正常落盘并往返读取
  FlatTrieIndex idx(false);
  FileEntry sample;
  sample.path = real_file_utf8;
  sample.name = "real.txt";
  sample.size = 12;
  ztools::indexer::FinalizeFileEntryMetadata(sample);
  idx.Build({sample});

  const std::string zidx_path = ztools::indexer::WideToUtf8((tmp_dir / L"persist_policy.zidx").wstring());
  std::vector<ztools::indexer::ConcurrentDirectoryScanner::DriveVolumeInfo> vols = {
    {L"C:\\", "C:\\", "fixed", 999u}
  };
  if (!IndexSnapshotCache::SaveIndex(zidx_path, idx, vols, false) ||
      !IndexSnapshotCache::SaveIndex(zidx_path, idx, vols, true)) {
    std::filesystem::remove_all(tmp_dir, ec);
    throw std::runtime_error("IndexSnapshotCache::SaveIndex failed with write_through toggle");
  }

  std::vector<FileEntry> reloaded;
  std::vector<ztools::indexer::ConcurrentDirectoryScanner::DriveVolumeInfo> reloaded_vols;
  if (!IndexSnapshotCache::Load(zidx_path, reloaded, reloaded_vols) || reloaded.size() != 1) {
    std::filesystem::remove_all(tmp_dir, ec);
    throw std::runtime_error("IndexSnapshotCache::Load failed after write_through toggle");
  }

  std::filesystem::remove_all(tmp_dir, ec);
  std::cout << "PASS hydrate-windows-file-stats-and-cache-persist-policy\n";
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
    TestCompactMemoryBudgetAndIncrementalReplace();
    TestUsnCorridorFilterAndWatcherQuota();
    TestUsnBrokenChainAndRootFrnRegression();
    TestHydrateWindowsFileStatsAndCachePersistPolicy();
    return 0;
  } catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
