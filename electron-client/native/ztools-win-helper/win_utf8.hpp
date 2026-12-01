#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <objbase.h>
#include <bcrypt.h>
#include <io.h>
#include <fcntl.h>

#include <cstdio>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

#include "json_rpc.hpp"

namespace ztools::winhelper {

using ztools::sidecar::JsonValue;

/** 将 UTF-8 字符串转换为 UTF-16 宽字符串 */
inline std::wstring Utf8ToWide(std::string_view input) {
  if (input.empty()) return {};
  int needed = MultiByteToWideChar(
    CP_UTF8, 0, input.data(), static_cast<int>(input.size()), nullptr, 0
  );
  if (needed <= 0) return {};
  std::wstring out(static_cast<size_t>(needed), L'\0');
  MultiByteToWideChar(
    CP_UTF8, 0, input.data(), static_cast<int>(input.size()), out.data(), needed
  );
  return out;
}

/** 将 UTF-16 宽字符串转换为 UTF-8 字符串 */
inline std::string WideToUtf8(std::wstring_view input) {
  if (input.empty()) return {};
  int needed = WideCharToMultiByte(
    CP_UTF8, 0, input.data(), static_cast<int>(input.size()), nullptr, 0, nullptr, nullptr
  );
  if (needed <= 0) return {};
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(
    CP_UTF8, 0, input.data(), static_cast<int>(input.size()), out.data(), needed, nullptr, nullptr
  );
  return out;
}

/** 去除首尾空白 */
inline std::string TrimUtf8(std::string_view input) {
  size_t start = 0;
  while (start < input.size() && (input[start] == ' ' || input[start] == '\t' || input[start] == '\r' || input[start] == '\n')) {
    ++start;
  }
  size_t end = input.size();
  while (end > start && (input[end - 1] == ' ' || input[end - 1] == '\t' || input[end - 1] == '\r' || input[end - 1] == '\n')) {
    --end;
  }
  return std::string(input.substr(start, end - start));
}

/** 转为大写 ASCII 宽字符串 */
inline std::wstring ToUpperAscii(std::wstring s) {
  for (wchar_t& ch : s) {
    if (ch >= L'a' && ch <= L'z') ch = static_cast<wchar_t>(ch - L'a' + L'A');
  }
  return s;
}

/** 转为小写 ASCII 字符串 */
inline std::string ToLowerAscii(std::string s) {
  for (char& ch : s) {
    if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
  }
  return s;
}

/** 将标准输入/输出切换为二进制模式，避免 CRLF 转换与代码页污染 */
inline void InitBinaryUtf8Stdio() {
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  _setmode(_fileno(stderr), _O_BINARY);
}

/** 从 stdin 读取全部 UTF-8 数据（上限 4MB，防止恶意超大输入） */
inline bool ReadAllStdin(std::string& out, std::string& errorMessage, size_t maxBytes = 4 * 1024 * 1024) {
  out.clear();
  HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
  if (hIn == nullptr || hIn == INVALID_HANDLE_VALUE) {
    return true;
  }
  char buffer[8192];
  DWORD bytesRead = 0;
  while (ReadFile(hIn, buffer, static_cast<DWORD>(sizeof(buffer)), &bytesRead, nullptr)) {
    if (bytesRead == 0) break;
    if (out.size() + bytesRead > maxBytes) {
      errorMessage = "stdin payload exceeds maximum allowed size";
      return false;
    }
    out.append(buffer, bytesRead);
  }
  DWORD err = GetLastError();
  if (err != ERROR_SUCCESS && err != ERROR_BROKEN_PIPE && err != ERROR_HANDLE_EOF) {
    errorMessage = "failed to read stdin";
    return false;
  }
  // 跳过可能存在的 UTF-8 BOM
  if (out.size() >= 3 &&
      static_cast<unsigned char>(out[0]) == 0xEF &&
      static_cast<unsigned char>(out[1]) == 0xBB &&
      static_cast<unsigned char>(out[2]) == 0xBF) {
    out.erase(0, 3);
  }
  return true;
}

/** 输出 UTF-8 JSON 到 stdout 并立即刷新 */
inline void WriteStdoutJson(const JsonValue& value) {
  std::string serialized = value.serialize();
  serialized.push_back('\n');
  std::fwrite(serialized.data(), 1, serialized.size(), stdout);
  std::fflush(stdout);
}

/** 输出统一错误 JSON 并返回非零退出码 */
inline int EmitError(
  std::string_view errorCode,
  std::string_view errorMessage,
  bool includeVersionAndCode = false,
  int exitCode = 1
) {
  JsonValue obj = JsonValue::Object();
  if (includeVersionAndCode) {
    obj.set("version", JsonValue(1));
    obj.set("code", JsonValue(errorCode));
  }
  obj.set("success", JsonValue(false));
  obj.set("errorCode", JsonValue(errorCode));
  obj.set("error", JsonValue(errorMessage));
  WriteStdoutJson(obj);
  return exitCode;
}

/** 使用 Windows CNG BCrypt 计算 SHA-256 十六进制小写摘要 */
inline bool ComputeSha256Hex(std::string_view data, std::string& hexOut) {
  BCRYPT_ALG_HANDLE hAlg = nullptr;
  BCRYPT_HASH_HANDLE hHash = nullptr;
  DWORD hashObjSize = 0;
  DWORD hashLen = 0;
  DWORD cbData = 0;

  if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0) {
    return false;
  }
  bool ok = false;
  do {
    if (BCryptGetProperty(hAlg, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&hashObjSize), sizeof(DWORD), &cbData, 0) != 0) break;
    if (BCryptGetProperty(hAlg, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&hashLen), sizeof(DWORD), &cbData, 0) != 0) break;
    std::vector<UCHAR> hashObj(hashObjSize);
    std::vector<UCHAR> hashVal(hashLen);
    if (BCryptCreateHash(hAlg, &hHash, hashObj.data(), hashObjSize, nullptr, 0, 0) != 0) break;
    if (!data.empty()) {
      if (BCryptHashData(hHash, reinterpret_cast<PUCHAR>(const_cast<char*>(data.data())), static_cast<ULONG>(data.size()), 0) != 0) break;
    }
    if (BCryptFinishHash(hHash, hashVal.data(), hashLen, 0) != 0) break;

    static constexpr char kHex[] = "0123456789abcdef";
    hexOut.clear();
    hexOut.reserve(hashVal.size() * 2);
    for (UCHAR b : hashVal) {
      hexOut.push_back(kHex[(b >> 4) & 0x0F]);
      hexOut.push_back(kHex[b & 0x0F]);
    }
    ok = true;
  } while (false);

  if (hHash) BCryptDestroyHash(hHash);
  if (hAlg) BCryptCloseAlgorithmProvider(hAlg, 0);
  return ok;
}

/** RAII COM 初始化守卫（兼容已初始化模式） */
class ScopedComInit {
public:
  explicit ScopedComInit(DWORD coinit = COINIT_APARTMENTTHREADED) {
    HRESULT hr = CoInitializeEx(nullptr, coinit);
    if (SUCCEEDED(hr)) {
      initialized_ = true;
      ok_ = true;
    } else if (hr == RPC_E_CHANGED_MODE) {
      ok_ = true;
    }
  }
  ~ScopedComInit() {
    if (initialized_) {
      CoUninitialize();
    }
  }
  ScopedComInit(const ScopedComInit&) = delete;
  ScopedComInit& operator=(const ScopedComInit&) = delete;
  bool ok() const { return ok_; }

private:
  bool initialized_ = false;
  bool ok_ = false;
};

} // namespace ztools::winhelper
