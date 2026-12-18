#pragma once

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <unistd.h>
#endif

#include "file_scanner.hpp"
#include "flat_trie.hpp"

namespace ztools::indexer {

// 原子二进制索引快照（.zidx），支持冷启动瞬时恢复；
// ZIDX0003 持久化卷序列号/类型及条目 is_hidden 标记，并向下兼容读取 ZIDX0002。
class IndexSnapshotCache {
public:
  static constexpr char kMagicV2[8] = {'Z', 'I', 'D', 'X', '0', '0', '0', '2'};
  static constexpr char kMagicV3[8] = {'Z', 'I', 'D', 'X', '0', '0', '0', '3'};
  static constexpr char kMagic[8] = {'Z', 'I', 'D', 'X', '0', '0', '0', '3'};
  static constexpr uint32_t kMaxEntries = 5000000u;
  static constexpr uint32_t kMaxStringLen = 32768u;
  // 每条记录最小序列化字节数：path_len(4) + name_len(4) + size(8) + mtime(8) + flags(1) = 25
  static constexpr uint64_t kMinEntrySerializedBytes = 25u;
  static constexpr size_t kInitialReserveCap = 65536u;

  static std::filesystem::path ToFsPath(const std::string& utf8_path) {
#ifdef _WIN32
    return std::filesystem::path(Utf8ToWide(utf8_path));
#else
    return std::filesystem::path(utf8_path);
#endif
  }

  static void RemoveFileUtf8(const std::string& utf8_path) noexcept {
#ifdef _WIN32
    const std::wstring wpath = Utf8ToWide(utf8_path);
    if (!wpath.empty()) {
      DeleteFileW(wpath.c_str());
    }
#else
    std::remove(utf8_path.c_str());
#endif
  }

  static std::string BuildTempPath(const std::string& cache_path) {
    static std::atomic<uint64_t> seq{0};
    const uint64_t id = ++seq;
#ifdef _WIN32
    const unsigned long pid = static_cast<unsigned long>(GetCurrentProcessId());
#else
    const unsigned long pid = static_cast<unsigned long>(getpid());
#endif
    return cache_path + "." + std::to_string(pid) + "." + std::to_string(id) + ".tmp";
  }

  // 直接从紧凑 FlatTrieIndex 流式落盘，零中间 vector<FileEntry> 拷贝
  static bool SaveIndex(
    const std::string& cache_path,
    const FlatTrieIndex& index,
    const std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo>& volumes,
    bool write_through = true
  ) {
    if (cache_path.empty()) return false;

    std::error_code ec;
    const std::filesystem::path dst_fs = ToFsPath(cache_path);
    if (dst_fs.has_parent_path()) {
      std::filesystem::create_directories(dst_fs.parent_path(), ec);
    }

    const std::string tmp_path = BuildTempPath(cache_path);
    const std::filesystem::path tmp_fs = ToFsPath(tmp_path);

    std::ofstream out(tmp_fs, std::ios::binary | std::ios::trunc);
    if (!out.is_open()) return false;

    auto write_u32 = [&](uint32_t v) { out.write(reinterpret_cast<const char*>(&v), sizeof(v)); };
    auto write_u64 = [&](uint64_t v) { out.write(reinterpret_cast<const char*>(&v), sizeof(v)); };
    auto write_u8 = [&](uint8_t v) { out.write(reinterpret_cast<const char*>(&v), sizeof(v)); };
    auto write_sv = [&](std::string_view s) {
      const uint32_t len = static_cast<uint32_t>((std::min)(s.size(), static_cast<size_t>(kMaxStringLen)));
      write_u32(len);
      if (len > 0) out.write(s.data(), static_cast<std::streamsize>(len));
    };
    auto write_joined_path = [&](std::string_view dir_orig, std::string_view name) {
      const size_t full_len = dir_orig.size() + name.size();
      const uint32_t len = static_cast<uint32_t>((std::min)(full_len, static_cast<size_t>(kMaxStringLen)));
      write_u32(len);
      if (len == 0) return;
      const size_t dir_write = (std::min)(dir_orig.size(), static_cast<size_t>(len));
      if (dir_write > 0) {
        out.write(dir_orig.data(), static_cast<std::streamsize>(dir_write));
      }
      const size_t name_write = static_cast<size_t>(len) - dir_write;
      if (name_write > 0) {
        out.write(name.data(), static_cast<std::streamsize>(name_write));
      }
    };

    out.write(kMagicV3, sizeof(kMagicV3));
    const uint32_t vol_count = static_cast<uint32_t>((std::min)(volumes.size(), static_cast<size_t>(128u)));
    write_u32(vol_count);
    for (uint32_t i = 0; i < vol_count; ++i) {
      const auto& v = volumes[i];
      write_sv(v.root_utf8);
      write_sv(v.drive_type);
      write_u32(v.volume_serial);
    }

    const uint32_t count = static_cast<uint32_t>((std::min)(index.Size(), static_cast<size_t>(kMaxEntries)));
    write_u32(count);
    uint32_t written = 0;
    index.ForEachSerializedEntry([&](
      std::string_view dir_orig,
      std::string_view name,
      uint64_t size,
      uint64_t mtime,
      bool is_dir,
      bool is_hidden
    ) {
      if (written >= count) return;
      ++written;
      write_joined_path(dir_orig, name);
      write_sv(name);
      write_u64(size);
      write_u64(mtime);
      const uint8_t flags = static_cast<uint8_t>((is_dir ? 1u : 0u) | (is_hidden ? 2u : 0u));
      write_u8(flags);
    });

    out.flush();
    const bool good = out.good();
    out.close();
    if (!good) {
      RemoveFileUtf8(tmp_path);
      return false;
    }

#ifdef _WIN32
    const std::wstring wtmp = Utf8ToWide(tmp_path);
    const std::wstring wdst = Utf8ToWide(cache_path);
    const DWORD move_flags = MOVEFILE_REPLACE_EXISTING | (write_through ? MOVEFILE_WRITE_THROUGH : 0);
    if (!MoveFileExW(wtmp.c_str(), wdst.c_str(), move_flags)) {
      RemoveFileUtf8(tmp_path);
      return false;
    }
    return true;
#else
    (void)write_through;
    if (std::rename(tmp_path.c_str(), cache_path.c_str()) != 0) {
      RemoveFileUtf8(tmp_path);
      return false;
    }
    return true;
#endif
  }

  static bool Save(
    const std::string& cache_path,
    const std::vector<FileEntry>& entries,
    const std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo>& volumes,
    bool write_through = true
  ) {
    if (cache_path.empty()) return false;

    // 确保父目录存在（支持中文路径）
    std::error_code ec;
    const std::filesystem::path dst_fs = ToFsPath(cache_path);
    if (dst_fs.has_parent_path()) {
      std::filesystem::create_directories(dst_fs.parent_path(), ec);
    }

    const std::string tmp_path = BuildTempPath(cache_path);
    const std::filesystem::path tmp_fs = ToFsPath(tmp_path);

    std::ofstream out(tmp_fs, std::ios::binary | std::ios::trunc);
    if (!out.is_open()) return false;

    auto write_u32 = [&](uint32_t v) { out.write(reinterpret_cast<const char*>(&v), sizeof(v)); };
    auto write_u64 = [&](uint64_t v) { out.write(reinterpret_cast<const char*>(&v), sizeof(v)); };
    auto write_u8 = [&](uint8_t v) { out.write(reinterpret_cast<const char*>(&v), sizeof(v)); };
    auto write_str = [&](const std::string& s) {
      const uint32_t len = static_cast<uint32_t>((std::min)(s.size(), static_cast<size_t>(kMaxStringLen)));
      write_u32(len);
      if (len > 0) out.write(s.data(), static_cast<std::streamsize>(len));
    };

    out.write(kMagicV3, sizeof(kMagicV3));
    const uint32_t vol_count = static_cast<uint32_t>((std::min)(volumes.size(), static_cast<size_t>(128u)));
    write_u32(vol_count);
    for (uint32_t i = 0; i < vol_count; ++i) {
      const auto& v = volumes[i];
      write_str(v.root_utf8);
      write_str(v.drive_type);
      write_u32(v.volume_serial);
    }

    const uint32_t count = static_cast<uint32_t>((std::min)(entries.size(), static_cast<size_t>(kMaxEntries)));
    write_u32(count);
    for (uint32_t i = 0; i < count; ++i) {
      const auto& e = entries[i];
      write_str(e.path);
      write_str(e.name);
      write_u64(e.size);
      write_u64(e.mtime);
      const uint8_t flags = static_cast<uint8_t>((e.is_dir ? 1u : 0u) | (e.is_hidden ? 2u : 0u));
      write_u8(flags);
    }

    out.flush();
    const bool good = out.good();
    out.close();
    if (!good) {
      RemoveFileUtf8(tmp_path);
      return false;
    }

#ifdef _WIN32
    const std::wstring wtmp = Utf8ToWide(tmp_path);
    const std::wstring wdst = Utf8ToWide(cache_path);
    const DWORD move_flags = MOVEFILE_REPLACE_EXISTING | (write_through ? MOVEFILE_WRITE_THROUGH : 0);
    if (!MoveFileExW(wtmp.c_str(), wdst.c_str(), move_flags)) {
      RemoveFileUtf8(tmp_path);
      return false;
    }
    return true;
#else
    (void)write_through;
    if (std::rename(tmp_path.c_str(), cache_path.c_str()) != 0) {
      RemoveFileUtf8(tmp_path);
      return false;
    }
    return true;
#endif
  }

  // 向下兼容旧签名：仅传入字符串卷根列表
  static bool Save(
    const std::string& cache_path,
    const std::vector<FileEntry>& entries,
    const std::vector<std::string>& drive_roots
  ) {
    std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo> vols;
    vols.reserve(drive_roots.size());
    for (const auto& root : drive_roots) {
      ConcurrentDirectoryScanner::DriveVolumeInfo info;
      info.root = Utf8ToWide(root);
      info.root_utf8 = root;
      info.drive_type = "cached";
      info.volume_serial = 0;
      vols.push_back(std::move(info));
    }
    return Save(cache_path, entries, vols);
  }

  static bool Load(
    const std::string& cache_path,
    std::vector<FileEntry>& out_entries,
    std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo>& out_volumes
  ) {
    out_entries.clear();
    out_volumes.clear();
    if (cache_path.empty()) return false;

    const std::filesystem::path src_fs = ToFsPath(cache_path);
    std::error_code size_ec;
    const uint64_t file_size = std::filesystem::file_size(src_fs, size_ec);
    if (size_ec || file_size < sizeof(kMagicV3) + sizeof(uint32_t) * 2) {
      return false;
    }

    std::ifstream in(src_fs, std::ios::binary);
    if (!in.is_open()) return false;

    char magic[8]{};
    if (!in.read(magic, sizeof(magic))) {
      return false;
    }
    const bool is_v3 = (std::memcmp(magic, kMagicV3, sizeof(kMagicV3)) == 0);
    const bool is_v2 = !is_v3 && (std::memcmp(magic, kMagicV2, sizeof(kMagicV2)) == 0);
    if (!is_v3 && !is_v2) {
      return false;
    }

    auto read_u32 = [&](uint32_t& v) -> bool {
      return static_cast<bool>(in.read(reinterpret_cast<char*>(&v), sizeof(v)));
    };
    auto read_u64 = [&](uint64_t& v) -> bool {
      return static_cast<bool>(in.read(reinterpret_cast<char*>(&v), sizeof(v)));
    };
    auto read_u8 = [&](uint8_t& v) -> bool {
      return static_cast<bool>(in.read(reinterpret_cast<char*>(&v), sizeof(v)));
    };
    auto read_str = [&](std::string& s) -> bool {
      uint32_t len = 0;
      if (!read_u32(len) || len > kMaxStringLen) return false;
      const auto cur_pos = in.tellg();
      if (cur_pos < 0 || static_cast<uint64_t>(cur_pos) + len > file_size) {
        return false;
      }
      s.resize(len);
      if (len == 0) return true;
      return static_cast<bool>(in.read(s.data(), static_cast<std::streamsize>(len)));
    };

    uint32_t root_count = 0;
    if (!read_u32(root_count) || root_count > 128u) return false;
    out_volumes.reserve(root_count);
    for (uint32_t i = 0; i < root_count; ++i) {
      ConcurrentDirectoryScanner::DriveVolumeInfo vol;
      if (!read_str(vol.root_utf8)) {
        out_volumes.clear();
        return false;
      }
      vol.root = Utf8ToWide(vol.root_utf8);
      if (is_v3) {
        if (!read_str(vol.drive_type) || !read_u32(vol.volume_serial)) {
          out_volumes.clear();
          return false;
        }
      } else {
        vol.drive_type = "cached";
        vol.volume_serial = 0;
      }
      out_volumes.push_back(std::move(vol));
    }

    uint32_t count = 0;
    if (!read_u32(count) || count > kMaxEntries) {
      out_volumes.clear();
      return false;
    }

    // 防损坏/恶意文件 OOM：先根据文件剩余字节数校验条目数量上限，并采取渐进扩容
    const auto entries_pos = in.tellg();
    if (entries_pos < 0 || static_cast<uint64_t>(entries_pos) > file_size) {
      out_volumes.clear();
      return false;
    }
    const uint64_t remaining_bytes = file_size - static_cast<uint64_t>(entries_pos);
    if (static_cast<uint64_t>(count) > remaining_bytes / kMinEntrySerializedBytes) {
      out_volumes.clear();
      return false;
    }

    out_entries.reserve((std::min)(static_cast<size_t>(count), kInitialReserveCap));

    for (uint32_t i = 0; i < count; ++i) {
      FileEntry e;
      uint8_t flags = 0;
      if (!read_str(e.path) || !read_str(e.name) || !read_u64(e.size) || !read_u64(e.mtime) || !read_u8(flags)) {
        out_entries.clear();
        out_volumes.clear();
        return false;
      }
      e.is_dir = (flags & 1u) != 0;
      e.is_hidden = is_v3 ? ((flags & 2u) != 0) : false;
      FinalizeFileEntryMetadata(e);
      out_entries.push_back(std::move(e));
    }
    out_entries.shrink_to_fit();
    return true;
  }

  // 向下兼容旧签名：输出卷根字符串列表
  static bool Load(
    const std::string& cache_path,
    std::vector<FileEntry>& out_entries,
    std::vector<std::string>& out_drive_roots
  ) {
    out_drive_roots.clear();
    std::vector<ConcurrentDirectoryScanner::DriveVolumeInfo> vols;
    if (!Load(cache_path, out_entries, vols)) {
      return false;
    }
    out_drive_roots.reserve(vols.size());
    for (auto& v : vols) {
      out_drive_roots.push_back(std::move(v.root_utf8));
    }
    return true;
  }
};

} // namespace ztools::indexer
