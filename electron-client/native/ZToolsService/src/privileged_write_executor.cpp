#include "ztools_service/privileged_write_executor.hpp"

#include "ztools_service/console_log.hpp"

#include <Windows.h>
#include <shlobj.h>

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwctype>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace ztools::service {
namespace {

constexpr std::size_t kMaxHostsBytes = 256 * 1024;
constexpr std::size_t kStartupApprovedBytes = 12;

CommandDispatchResult ProtocolFailure(const std::string& code) {
  CommandDispatchResult result;
  result.success = false;
  result.code = code;
  return result;
}

std::string EscapeJson(const std::string_view input) {
  std::string out;
  out.reserve(input.size() + 8);
  for (const unsigned char ch : input) {
    switch (ch) {
      case '"':
        out += "\\\"";
        break;
      case '\\':
        out += "\\\\";
        break;
      case '\b':
        out += "\\b";
        break;
      case '\f':
        out += "\\f";
        break;
      case '\n':
        out += "\\n";
        break;
      case '\r':
        out += "\\r";
        break;
      case '\t':
        out += "\\t";
        break;
      default:
        if (ch < 0x20U) {
          char hex[7] = {};
          constexpr char kHex[] = "0123456789abcdef";
          hex[0] = '\\';
          hex[1] = 'u';
          hex[2] = '0';
          hex[3] = '0';
          hex[4] = kHex[(ch >> 4U) & 0x0fU];
          hex[5] = kHex[ch & 0x0fU];
          out.append(hex, 6);
        } else {
          out.push_back(static_cast<char>(ch));
        }
        break;
    }
  }
  return out;
}

CommandDispatchResult JsonPayload(const std::string& json) {
  CommandDispatchResult result;
  result.success = true;
  result.payload.assign(json.begin(), json.end());
  return result;
}

CommandDispatchResult JsonFailure(
    const std::string_view code,
    const std::string_view message) {
  return JsonPayload(
      "{\"success\":false,\"code\":\"" + EscapeJson(code) +
      "\",\"message\":\"" + EscapeJson(message) + "\"}");
}

bool Utf8ToWide(const std::string_view utf8, std::wstring* const wide) {
  if (wide == nullptr) return false;
  wide->clear();
  if (utf8.empty()) return true;
  if (utf8.size() > static_cast<std::size_t>(INT_MAX)) return false;
  const int required = MultiByteToWideChar(
      CP_UTF8,
      MB_ERR_INVALID_CHARS,
      utf8.data(),
      static_cast<int>(utf8.size()),
      nullptr,
      0);
  if (required <= 0) return false;
  wide->resize(static_cast<std::size_t>(required));
  return MultiByteToWideChar(
             CP_UTF8,
             MB_ERR_INVALID_CHARS,
             utf8.data(),
             static_cast<int>(utf8.size()),
             wide->data(),
             required) == required;
}

std::string WideToUtf8(const std::wstring_view wide) {
  if (wide.empty() || wide.size() > static_cast<std::size_t>(INT_MAX)) {
    return {};
  }
  const int required = WideCharToMultiByte(
      CP_UTF8,
      WC_ERR_INVALID_CHARS,
      wide.data(),
      static_cast<int>(wide.size()),
      nullptr,
      0,
      nullptr,
      nullptr);
  if (required <= 0) return {};
  std::string out(static_cast<std::size_t>(required), '\0');
  if (WideCharToMultiByte(
          CP_UTF8,
          WC_ERR_INVALID_CHARS,
          wide.data(),
          static_cast<int>(wide.size()),
          out.data(),
          required,
          nullptr,
          nullptr) != required) {
    return {};
  }
  return out;
}

std::string ToLowerAscii(const std::string_view value) {
  std::string out(value);
  for (char& ch : out) {
    if (ch >= 'A' && ch <= 'Z') {
      ch = static_cast<char>(ch + ('a' - 'A'));
    }
  }
  return out;
}

bool EqualsIgnoreCaseAscii(const std::string_view a, const std::string_view b) {
  if (a.size() != b.size()) return false;
  for (std::size_t i = 0; i < a.size(); ++i) {
    unsigned char ca = static_cast<unsigned char>(a[i]);
    unsigned char cb = static_cast<unsigned char>(b[i]);
    if (ca >= 'A' && ca <= 'Z') ca = static_cast<unsigned char>(ca + ('a' - 'A'));
    if (cb >= 'A' && cb <= 'Z') cb = static_cast<unsigned char>(cb + ('a' - 'A'));
    if (ca != cb) return false;
  }
  return true;
}

// 轻量严格 JSON 对象解析器：仅接受扁平对象（字符串、布尔、整数、字符串数组），避免引入第三方解析依赖。
struct JsonValue {
  enum class Kind { string_val, bool_val, int_val, string_array };
  Kind kind = Kind::string_val;
  std::string str;
  bool boolean = false;
  std::int64_t integer = 0;
  std::vector<std::string> str_array;
};

class SimpleJsonParser final {
 public:
  explicit SimpleJsonParser(const std::string_view text) : text_(text) {}

  bool ParseObject(std::unordered_map<std::string, JsonValue>* const out) {
    if (out == nullptr) return false;
    out->clear();
    SkipWs();
    if (!Consume('{')) return false;
    SkipWs();
    if (Peek() == '}') {
      ++pos_;
      SkipWs();
      return pos_ == text_.size();
    }
    while (pos_ < text_.size()) {
      SkipWs();
      std::string key;
      if (!ParseString(&key)) return false;
      SkipWs();
      if (!Consume(':')) return false;
      SkipWs();
      JsonValue value;
      if (!ParseValue(&value)) return false;
      if (out->find(key) != out->end()) return false;
      out->emplace(std::move(key), std::move(value));
      SkipWs();
      if (Consume('}')) {
        SkipWs();
        return pos_ == text_.size();
      }
      if (!Consume(',')) return false;
    }
    return false;
  }

 private:
  void SkipWs() noexcept {
    while (pos_ < text_.size()) {
      const char ch = text_[pos_];
      if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') {
        ++pos_;
      } else {
        break;
      }
    }
  }

  char Peek() const noexcept {
    return pos_ < text_.size() ? text_[pos_] : '\0';
  }

  bool Consume(const char expected) noexcept {
    if (pos_ < text_.size() && text_[pos_] == expected) {
      ++pos_;
      return true;
    }
    return false;
  }

  static bool ParseHex4(const std::string_view hex, std::uint32_t* const out) noexcept {
    if (hex.size() != 4 || out == nullptr) return false;
    std::uint32_t value = 0;
    for (const char ch : hex) {
      value <<= 4U;
      if (ch >= '0' && ch <= '9') value |= static_cast<std::uint32_t>(ch - '0');
      else if (ch >= 'a' && ch <= 'f') value |= static_cast<std::uint32_t>(10 + (ch - 'a'));
      else if (ch >= 'A' && ch <= 'F') value |= static_cast<std::uint32_t>(10 + (ch - 'A'));
      else return false;
    }
    *out = value;
    return true;
  }

  static void AppendUtf8CodePoint(std::string* const out, const std::uint32_t cp) {
    if (cp <= 0x7fU) {
      out->push_back(static_cast<char>(cp));
    } else if (cp <= 0x7ffU) {
      out->push_back(static_cast<char>(0xc0U | (cp >> 6U)));
      out->push_back(static_cast<char>(0x80U | (cp & 0x3fU)));
    } else if (cp <= 0xffffU) {
      out->push_back(static_cast<char>(0xe0U | (cp >> 12U)));
      out->push_back(static_cast<char>(0x80U | ((cp >> 6U) & 0x3fU)));
      out->push_back(static_cast<char>(0x80U | (cp & 0x3fU)));
    } else if (cp <= 0x10ffffU) {
      out->push_back(static_cast<char>(0xf0U | (cp >> 18U)));
      out->push_back(static_cast<char>(0x80U | ((cp >> 12U) & 0x3fU)));
      out->push_back(static_cast<char>(0x80U | ((cp >> 6U) & 0x3fU)));
      out->push_back(static_cast<char>(0x80U | (cp & 0x3fU)));
    }
  }

  bool ParseString(std::string* const out) {
    if (!Consume('"')) return false;
    out->clear();
    while (pos_ < text_.size()) {
      const unsigned char ch = static_cast<unsigned char>(text_[pos_++]);
      if (ch == '"') return true;
      if (ch < 0x20U) return false;
      if (ch == '\\') {
        if (pos_ >= text_.size()) return false;
        const char esc = text_[pos_++];
        switch (esc) {
          case '"': out->push_back('"'); break;
          case '\\': out->push_back('\\'); break;
          case '/': out->push_back('/'); break;
          case 'b': out->push_back('\b'); break;
          case 'f': out->push_back('\f'); break;
          case 'n': out->push_back('\n'); break;
          case 'r': out->push_back('\r'); break;
          case 't': out->push_back('\t'); break;
          case 'u': {
            if (pos_ + 4 > text_.size()) return false;
            std::uint32_t cp = 0;
            if (!ParseHex4(text_.substr(pos_, 4), &cp)) return false;
            pos_ += 4;
            if (cp >= 0xd800U && cp <= 0xdbffU) {
              if (pos_ + 6 > text_.size() || text_[pos_] != '\\' || text_[pos_ + 1] != 'u') {
                return false;
              }
              std::uint32_t low = 0;
              if (!ParseHex4(text_.substr(pos_ + 2, 4), &low) ||
                  low < 0xdc00U || low > 0xdfffU) {
                return false;
              }
              pos_ += 6;
              cp = 0x10000U + (((cp - 0xd800U) << 10U) | (low - 0xdc00U));
            } else if (cp >= 0xdc00U && cp <= 0xdfffU) {
              return false;
            }
            AppendUtf8CodePoint(out, cp);
            break;
          }
          default:
            return false;
        }
      } else {
        out->push_back(static_cast<char>(ch));
      }
    }
    return false;
  }

  bool ParseValue(JsonValue* const out) {
    const char ch = Peek();
    if (ch == '"') {
      out->kind = JsonValue::Kind::string_val;
      return ParseString(&out->str);
    }
    if (ch == 't' && text_.substr(pos_, 4) == "true") {
      pos_ += 4;
      out->kind = JsonValue::Kind::bool_val;
      out->boolean = true;
      return true;
    }
    if (ch == 'f' && text_.substr(pos_, 5) == "false") {
      pos_ += 5;
      out->kind = JsonValue::Kind::bool_val;
      out->boolean = false;
      return true;
    }
    if (ch == '[') {
      ++pos_;
      out->kind = JsonValue::Kind::string_array;
      out->str_array.clear();
      SkipWs();
      if (Consume(']')) return true;
      while (pos_ < text_.size()) {
        SkipWs();
        std::string item;
        if (!ParseString(&item)) return false;
        out->str_array.push_back(std::move(item));
        SkipWs();
        if (Consume(']')) return true;
        if (!Consume(',')) return false;
      }
      return false;
    }
    if (ch == '-' || (ch >= '0' && ch <= '9')) {
      const std::size_t start = pos_;
      if (ch == '-') ++pos_;
      if (pos_ >= text_.size() || text_[pos_] < '0' || text_[pos_] > '9') return false;
      while (pos_ < text_.size() && text_[pos_] >= '0' && text_[pos_] <= '9') {
        ++pos_;
      }
      try {
        out->integer = std::stoll(std::string(text_.substr(start, pos_ - start)));
      } catch (...) {
        return false;
      }
      out->kind = JsonValue::Kind::int_val;
      return true;
    }
    return false;
  }

  std::string_view text_;
  std::size_t pos_ = 0;
};

const std::string* GetStringField(
    const std::unordered_map<std::string, JsonValue>& obj,
    const std::string& key) {
  const auto it = obj.find(key);
  if (it == obj.end() || it->second.kind != JsonValue::Kind::string_val) {
    return nullptr;
  }
  return &it->second.str;
}

const std::vector<std::string>* GetStringArrayField(
    const std::unordered_map<std::string, JsonValue>& obj,
    const std::string& key) {
  const auto it = obj.find(key);
  if (it == obj.end() || it->second.kind != JsonValue::Kind::string_array) {
    return nullptr;
  }
  return &it->second.str_array;
}

std::optional<bool> GetBoolField(
    const std::unordered_map<std::string, JsonValue>& obj,
    const std::string& key) {
  const auto it = obj.find(key);
  if (it == obj.end() || it->second.kind != JsonValue::Kind::bool_val) {
    return std::nullopt;
  }
  return it->second.boolean;
}

bool DecodeBase64(const std::string_view input, std::vector<std::uint8_t>* const out) {
  if (out == nullptr) return false;
  out->clear();
  if (input.empty()) return true;
  if (input.size() % 4 != 0) return false;

  auto decode_char = [](const unsigned char ch) -> int {
    if (ch >= 'A' && ch <= 'Z') return ch - 'A';
    if (ch >= 'a' && ch <= 'z') return 26 + (ch - 'a');
    if (ch >= '0' && ch <= '9') return 52 + (ch - '0');
    if (ch == '+') return 62;
    if (ch == '/') return 63;
    return -1;
  };

  out->reserve((input.size() / 4) * 3);
  for (std::size_t i = 0; i < input.size(); i += 4) {
    const unsigned char c0 = static_cast<unsigned char>(input[i]);
    const unsigned char c1 = static_cast<unsigned char>(input[i + 1]);
    const unsigned char c2 = static_cast<unsigned char>(input[i + 2]);
    const unsigned char c3 = static_cast<unsigned char>(input[i + 3]);
    const int v0 = decode_char(c0);
    const int v1 = decode_char(c1);
    if (v0 < 0 || v1 < 0) return false;
    out->push_back(static_cast<std::uint8_t>((v0 << 2) | (v1 >> 4)));
    if (c2 == '=') {
      if (c3 != '=' || i + 4 != input.size()) return false;
      break;
    }
    const int v2 = decode_char(c2);
    if (v2 < 0) return false;
    out->push_back(static_cast<std::uint8_t>(((v1 & 0x0f) << 4) | (v2 >> 2)));
    if (c3 == '=') {
      if (i + 4 != input.size()) return false;
      break;
    }
    const int v3 = decode_char(c3);
    if (v3 < 0) return false;
    out->push_back(static_cast<std::uint8_t>(((v2 & 0x03) << 6) | v3));
  }
  return true;
}

bool IsValidClsidBraced(const std::string_view value) noexcept {
  // 严格匹配 {xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx}
  if (value.size() != 38 || value.front() != '{' || value.back() != '}') {
    return false;
  }
  for (std::size_t i = 1; i + 1 < value.size(); ++i) {
    const char ch = value[i];
    if (i == 9 || i == 14 || i == 19 || i == 24) {
      if (ch != '-') return false;
    } else {
      const bool hex = (ch >= '0' && ch <= '9') ||
                       (ch >= 'a' && ch <= 'f') ||
                       (ch >= 'A' && ch <= 'F');
      if (!hex) return false;
    }
  }
  return true;
}

bool IsValidIpv4Address(const std::string_view value) noexcept {
  if (value.empty() || value.size() > 15) return false;
  int segments = 0;
  std::size_t pos = 0;
  while (pos < value.size()) {
    if (segments >= 4) return false;
    const std::size_t dot = value.find('.', pos);
    const std::string_view part =
        dot == std::string_view::npos ? value.substr(pos) : value.substr(pos, dot - pos);
    if (part.empty() || part.size() > 3) return false;
    if (part.size() > 1 && part[0] == '0') return false;
    int num = 0;
    for (const char ch : part) {
      if (ch < '0' || ch > '9') return false;
      num = num * 10 + (ch - '0');
    }
    if (num < 0 || num > 255) return false;
    ++segments;
    if (dot == std::string_view::npos) break;
    pos = dot + 1;
    if (pos == value.size()) return false;
  }
  return segments == 4;
}

bool IsSafeNetworkInterfaceName(const std::string_view name) noexcept {
  if (name.empty() || name.size() > 128) return false;
  for (const unsigned char ch : name) {
    if (ch < 0x20U || ch == 0x7fU) return false;
    switch (ch) {
      case '&':
      case '|':
      case ';':
      case '>':
      case '<':
      case '^':
      case '%':
      case '!':
      case '"':
      case '\'':
      case '`':
      case '$':
      case '\r':
      case '\n':
      case '\0':
        return false;
      default:
        break;
    }
  }
  return true;
}

bool IsAllowedShellExtensionsBlockedKey(const std::string_view sub_key) noexcept {
  return EqualsIgnoreCaseAscii(
             sub_key,
             "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked") ||
         EqualsIgnoreCaseAscii(
             sub_key,
             "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Shell Extensions\\Blocked");
}

bool IsAllowedStartupApprovedKey(const std::string_view sub_key) noexcept {
  static constexpr std::array<std::string_view, 6> kAllowed = {
      "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run",
      "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32",
      "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder",
      "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run",
      "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32",
      "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder",
  };
  for (const std::string_view candidate : kAllowed) {
    if (EqualsIgnoreCaseAscii(sub_key, candidate)) return true;
  }
  return false;
}

bool IsAllowedStartupRunKey(const std::string_view sub_key) noexcept {
  static constexpr std::array<std::string_view, 4> kAllowed = {
      "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run",
      "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\RunDisabled",
      "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run",
      "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\RunDisabled",
  };
  for (const std::string_view candidate : kAllowed) {
    if (EqualsIgnoreCaseAscii(sub_key, candidate)) return true;
  }
  return false;
}

bool IsSafeLegacyDisableSubKey(
    const std::string_view hive,
    const std::string_view raw_sub_key,
    std::string* const normalized_hklm_sub_key) {
  if (normalized_hklm_sub_key == nullptr) return false;
  if (raw_sub_key.empty() || raw_sub_key.size() > 512) return false;
  for (const unsigned char ch : raw_sub_key) {
    if (ch < 0x20U || ch == 0x7fU || ch == '/') return false;
  }
  if (raw_sub_key.find("..") != std::string_view::npos ||
      raw_sub_key.find("\\\\") != std::string_view::npos ||
      raw_sub_key.front() == '\\' || raw_sub_key.back() == '\\') {
    return false;
  }

  std::string hklm_path;
  if (EqualsIgnoreCaseAscii(hive, "HKCR")) {
    hklm_path = "SOFTWARE\\Classes\\" + std::string(raw_sub_key);
  } else if (EqualsIgnoreCaseAscii(hive, "HKLM")) {
    const std::string lower = ToLowerAscii(raw_sub_key);
    const bool under_classes =
        lower.rfind("software\\classes\\", 0) == 0 ||
        lower.rfind("software\\wow6432node\\classes\\", 0) == 0;
    if (!under_classes) return false;
    hklm_path = std::string(raw_sub_key);
  } else {
    return false;
  }

  const std::string lower = ToLowerAscii(hklm_path);
  // 必须指向 ...\shell\<verb> 的直接动词子键，严禁越级或指向 command 子键
  const std::size_t shell_pos = lower.rfind("\\shell\\");
  if (shell_pos == std::string::npos) return false;
  const std::string_view verb = std::string_view(hklm_path).substr(shell_pos + 7);
  if (verb.empty() || verb.find('\\') != std::string_view::npos) return false;

  *normalized_hklm_sub_key = std::move(hklm_path);
  return true;
}

bool IsSafeServiceName(const std::string_view name) noexcept {
  if (name.empty() || name.size() > 128) return false;
  for (const unsigned char ch : name) {
    const bool allowed = (ch >= 'a' && ch <= 'z') ||
                         (ch >= 'A' && ch <= 'Z') ||
                         (ch >= '0' && ch <= '9') ||
                         ch == '_' || ch == '-' || ch == '.' || ch == ' ';
    if (!allowed) return false;
  }
  return true;
}

bool ReadAllFileBytes(const std::wstring& path, std::vector<std::uint8_t>* const bytes) {
  if (bytes == nullptr) return false;
  bytes->clear();
  const HANDLE handle = CreateFileW(
      path.c_str(),
      GENERIC_READ,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_EXISTING,
      FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
      nullptr);
  if (handle == INVALID_HANDLE_VALUE) return false;

  BY_HANDLE_FILE_INFORMATION info{};
  if (GetFileInformationByHandle(handle, &info) == FALSE ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
    CloseHandle(handle);
    return false;
  }
  const std::uint64_t size =
      (static_cast<std::uint64_t>(info.nFileSizeHigh) << 32U) | info.nFileSizeLow;
  if (size > kMaxHostsBytes) {
    CloseHandle(handle);
    return false;
  }
  bytes->resize(static_cast<std::size_t>(size));
  std::size_t total = 0;
  while (total < bytes->size()) {
    DWORD chunk = 0;
    const DWORD to_read = static_cast<DWORD>(
        std::min<std::size_t>(bytes->size() - total, 64 * 1024));
    if (ReadFile(handle, bytes->data() + total, to_read, &chunk, nullptr) == FALSE) {
      CloseHandle(handle);
      return false;
    }
    if (chunk == 0) break;
    total += chunk;
  }
  CloseHandle(handle);
  bytes->resize(total);
  return true;
}

bool WriteAllFileBytesSync(
    const std::wstring& path,
    const std::vector<std::uint8_t>& bytes,
    const DWORD creation_disposition) {
  const HANDLE handle = CreateFileW(
      path.c_str(),
      GENERIC_WRITE,
      0,
      nullptr,
      creation_disposition,
      FILE_ATTRIBUTE_NORMAL,
      nullptr);
  if (handle == INVALID_HANDLE_VALUE) return false;
  std::size_t written_total = 0;
  while (written_total < bytes.size()) {
    DWORD chunk = 0;
    const DWORD to_write = static_cast<DWORD>(
        std::min<std::size_t>(bytes.size() - written_total, 64 * 1024));
    if (WriteFile(handle, bytes.data() + written_total, to_write, &chunk, nullptr) == FALSE ||
        chunk != to_write) {
      CloseHandle(handle);
      return false;
    }
    written_total += chunk;
  }
  const BOOL flushed = FlushFileBuffers(handle);
  CloseHandle(handle);
  return flushed != FALSE;
}

std::wstring GetSystemHostsPath() {
  wchar_t sys_dir[MAX_PATH] = {};
  const UINT len = GetSystemDirectoryW(sys_dir, MAX_PATH);
  if (len == 0 || len >= MAX_PATH) return {};
  std::wstring path(sys_dir, len);
  if (!path.empty() && path.back() != L'\\') path.push_back(L'\\');
  path += L"drivers\\etc\\hosts";
  return path;
}

CommandDispatchResult ExecuteWriteHosts(
    const std::string_view plugin_id,
    const std::unordered_map<std::string, JsonValue>& obj) {
  std::vector<std::uint8_t> target_bytes;
  if (const std::string* b64 = GetStringField(obj, "contentBase64")) {
    if (!DecodeBase64(*b64, &target_bytes)) {
      AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "INVALID_REQUEST");
      return ProtocolFailure("INVALID_REQUEST");
    }
  } else if (const std::string* text = GetStringField(obj, "content")) {
    target_bytes.assign(text->begin(), text->end());
  } else {
    AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "INVALID_REQUEST");
    return ProtocolFailure("INVALID_REQUEST");
  }

  if (target_bytes.size() > kMaxHostsBytes) {
    AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "COMMAND_TOO_LARGE");
    return ProtocolFailure("COMMAND_TOO_LARGE");
  }
  for (const std::uint8_t byte : target_bytes) {
    if (byte == 0) {
      AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "INVALID_REQUEST");
      return ProtocolFailure("INVALID_REQUEST");
    }
  }

  const std::wstring hosts_path = GetSystemHostsPath();
  if (hosts_path.empty()) {
    AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "HOSTS_PATH_UNAVAILABLE");
    return JsonFailure("HOSTS_PATH_UNAVAILABLE", "Unable to resolve system hosts path");
  }

  // 如果调用方传入了 expectedPath，强制核验与系统 hosts 路径一致（忽略大小写）
  if (const std::string* expected_path = GetStringField(obj, "expectedPath")) {
    if (!EqualsIgnoreCaseAscii(*expected_path, WideToUtf8(hosts_path))) {
      AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "TARGET_NOT_ALLOWED");
      return ProtocolFailure("TARGET_NOT_ALLOWED");
    }
  }

  const DWORD attrs = GetFileAttributesW(hosts_path.c_str());
  const bool existed = (attrs != INVALID_FILE_ATTRIBUTES);
  if (existed && ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
                  (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0)) {
    AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "HOSTS_REPARSE_REJECTED");
    return JsonFailure("HOSTS_REPARSE_REJECTED", "Refusing to write non-regular or symlinked hosts file");
  }

  const std::wstring backup_path = hosts_path + L".ztools.bak";
  if (existed) {
    if (CopyFileW(hosts_path.c_str(), backup_path.c_str(), FALSE) == FALSE) {
      const DWORD err = GetLastError();
      AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "HOSTS_BACKUP_FAILED");
      return JsonFailure(
          "HOSTS_BACKUP_FAILED",
          "Failed to back up system hosts file before write (win32=" + std::to_string(err) + ")");
    }
  }

  const std::wstring temp_path = hosts_path + L".ztools." +
                                 std::to_wstring(GetCurrentProcessId()) + L"." +
                                 std::to_wstring(GetTickCount64()) + L".tmp";
  if (!WriteAllFileBytesSync(temp_path, target_bytes, CREATE_ALWAYS)) {
    DeleteFileW(temp_path.c_str());
    AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "HOSTS_TEMP_WRITE_FAILED");
    return JsonFailure("HOSTS_TEMP_WRITE_FAILED", "Failed to write temporary hosts staging file");
  }

  bool replaced = false;
  if (existed) {
    if (ReplaceFileW(
            hosts_path.c_str(),
            temp_path.c_str(),
            nullptr,
            REPLACEFILE_IGNORE_MERGE_ERRORS,
            nullptr,
            nullptr) != FALSE) {
      replaced = true;
    } else if (MoveFileExW(
                   temp_path.c_str(),
                   hosts_path.c_str(),
                   MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != FALSE) {
      replaced = true;
    }
  } else {
    replaced = MoveFileExW(
                   temp_path.c_str(),
                   hosts_path.c_str(),
                   MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) != FALSE;
  }

  if (!replaced) {
    const DWORD err = GetLastError();
    DeleteFileW(temp_path.c_str());
    AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "HOSTS_REPLACE_FAILED");
    return JsonFailure(
        "HOSTS_REPLACE_FAILED",
        "Failed to atomically replace system hosts file (win32=" + std::to_string(err) + ")");
  }

  // 写入后立即读回逐字节校验；若被 Microsoft Defender HostsFileHijack 拦截/还原，则立即回滚并报明确失败
  std::vector<std::uint8_t> verified;
  if (!ReadAllFileBytes(hosts_path, &verified) || verified != target_bytes) {
    if (existed) {
      CopyFileW(backup_path.c_str(), hosts_path.c_str(), FALSE);
    }
    AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", false, "HOSTS_VERIFY_MISMATCH");
    return JsonFailure(
        "HOSTS_VERIFY_MISMATCH",
        "System hosts file readback mismatch after write (possibly blocked or reverted by Microsoft Defender HostsFileHijack); rolled back from backup");
  }

  AppendPrivilegedWriteAudit(plugin_id, "hosts-file", "file_write", true, "OK");
  return JsonPayload(
      "{\"success\":true,\"target\":\"hosts-file\",\"backupPath\":\"" +
      EscapeJson(WideToUtf8(backup_path)) + "\",\"bytesWritten\":" +
      std::to_string(target_bytes.size()) + "}");
}

CommandDispatchResult ExecuteContextMenuBlocked(
    const ServiceCommandView& command,
    const std::unordered_map<std::string, JsonValue>& obj) {
  const std::string* sub_key = GetStringField(obj, "subKey");
  const std::string* value_name = GetStringField(obj, "valueName");
  if (sub_key == nullptr || value_name == nullptr ||
      !IsAllowedShellExtensionsBlockedKey(*sub_key) ||
      !IsValidClsidBraced(*value_name)) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "registry_blocked", false, "TARGET_NOT_ALLOWED");
    return ProtocolFailure("TARGET_NOT_ALLOWED");
  }

  std::wstring wide_sub_key;
  std::wstring wide_value_name;
  if (!Utf8ToWide(*sub_key, &wide_sub_key) || !Utf8ToWide(*value_name, &wide_value_name)) {
    return ProtocolFailure("INVALID_REQUEST");
  }

  const bool is_delete = (command.type == ServiceCommandType::registry_delete);
  HKEY hkey = nullptr;
  const REGSAM access = KEY_SET_VALUE | KEY_QUERY_VALUE | KEY_WOW64_64KEY;
  LONG status = ERROR_SUCCESS;
  if (is_delete) {
    status = RegOpenKeyExW(HKEY_LOCAL_MACHINE, wide_sub_key.c_str(), 0, access, &hkey);
    if (status == ERROR_FILE_NOT_FOUND) {
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "registry_delete", true, "OK");
      return JsonPayload("{\"success\":true,\"verified\":true}");
    }
  } else {
    status = RegCreateKeyExW(
        HKEY_LOCAL_MACHINE,
        wide_sub_key.c_str(),
        0,
        nullptr,
        REG_OPTION_NON_VOLATILE,
        access,
        nullptr,
        &hkey,
        nullptr);
  }
  if (status != ERROR_SUCCESS || hkey == nullptr) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id,
        is_delete ? "registry_delete" : "registry_write", false, "REGISTRY_OPEN_FAILED");
    return JsonFailure(
        "REGISTRY_OPEN_FAILED",
        "Failed to open Shell Extensions\\Blocked registry key (win32=" + std::to_string(status) + ")");
  }

  if (is_delete) {
    status = RegDeleteValueW(hkey, wide_value_name.c_str());
    if (status != ERROR_SUCCESS && status != ERROR_FILE_NOT_FOUND) {
      RegCloseKey(hkey);
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "registry_delete", false, "REGISTRY_DELETE_FAILED");
      return JsonFailure(
          "REGISTRY_DELETE_FAILED",
          "Failed to delete CLSID from Shell Extensions\\Blocked (win32=" + std::to_string(status) + ")");
    }
    DWORD check_type = 0;
    const LONG verify = RegQueryValueExW(
        hkey, wide_value_name.c_str(), nullptr, &check_type, nullptr, nullptr);
    RegCloseKey(hkey);
    if (verify != ERROR_FILE_NOT_FOUND) {
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "registry_delete", false, "REGISTRY_VERIFY_FAILED");
      return JsonFailure("REGISTRY_VERIFY_FAILED", "CLSID still exists in Shell Extensions\\Blocked after delete");
    }
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "registry_delete", true, "OK");
    return JsonPayload("{\"success\":true,\"verified\":true}");
  }

  std::wstring wide_data;
  if (const std::string* data = GetStringField(obj, "valueData")) {
    if (data->size() > 512 || !Utf8ToWide(*data, &wide_data)) {
      RegCloseKey(hkey);
      return ProtocolFailure("INVALID_REQUEST");
    }
  }
  const DWORD byte_len = static_cast<DWORD>((wide_data.size() + 1) * sizeof(wchar_t));
  status = RegSetValueExW(
      hkey,
      wide_value_name.c_str(),
      0,
      REG_SZ,
      reinterpret_cast<const BYTE*>(wide_data.c_str()),
      byte_len);
  if (status != ERROR_SUCCESS) {
    RegCloseKey(hkey);
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "registry_write", false, "REGISTRY_WRITE_FAILED");
    return JsonFailure(
        "REGISTRY_WRITE_FAILED",
        "Failed to write CLSID to Shell Extensions\\Blocked (win32=" + std::to_string(status) + ")");
  }
  DWORD check_type = 0;
  const LONG verify = RegQueryValueExW(
      hkey, wide_value_name.c_str(), nullptr, &check_type, nullptr, nullptr);
  RegCloseKey(hkey);
  if (verify != ERROR_SUCCESS || check_type != REG_SZ) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "registry_write", false, "REGISTRY_VERIFY_FAILED");
    return JsonFailure("REGISTRY_VERIFY_FAILED", "Failed to verify CLSID entry in Shell Extensions\\Blocked");
  }
  AppendPrivilegedWriteAudit(
      command.plugin_id, command.target_id, "registry_write", true, "OK");
  return JsonPayload("{\"success\":true,\"verified\":true}");
}

CommandDispatchResult ExecuteContextMenuLegacyDisable(
    const ServiceCommandView& command,
    const std::unordered_map<std::string, JsonValue>& obj) {
  const std::string* hive = GetStringField(obj, "hive");
  const std::string* raw_sub_key = GetStringField(obj, "subKey");
  const std::string* value_name = GetStringField(obj, "valueName");
  const std::string* view = GetStringField(obj, "view");
  if (hive == nullptr || raw_sub_key == nullptr ||
      (value_name != nullptr && !EqualsIgnoreCaseAscii(*value_name, "LegacyDisable"))) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "legacy_disable", false, "TARGET_NOT_ALLOWED");
    return ProtocolFailure("TARGET_NOT_ALLOWED");
  }
  std::string normalized_sub_key;
  if (!IsSafeLegacyDisableSubKey(*hive, *raw_sub_key, &normalized_sub_key)) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "legacy_disable", false, "TARGET_NOT_ALLOWED");
    return ProtocolFailure("TARGET_NOT_ALLOWED");
  }

  REGSAM view_flag = KEY_WOW64_64KEY;
  if (view != nullptr && *view == "32") {
    view_flag = KEY_WOW64_32KEY;
  }

  std::wstring wide_sub_key;
  if (!Utf8ToWide(normalized_sub_key, &wide_sub_key)) {
    return ProtocolFailure("INVALID_REQUEST");
  }

  const bool is_delete = (command.type == ServiceCommandType::registry_delete);
  HKEY hkey = nullptr;
  const LONG open_status = RegOpenKeyExW(
      HKEY_LOCAL_MACHINE,
      wide_sub_key.c_str(),
      0,
      KEY_SET_VALUE | KEY_QUERY_VALUE | view_flag,
      &hkey);
  if (open_status != ERROR_SUCCESS || hkey == nullptr) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id,
        is_delete ? "registry_delete" : "registry_write", false, "ITEM_NOT_FOUND");
    return JsonFailure(
        open_status == ERROR_FILE_NOT_FOUND ? "ITEM_NOT_FOUND" : "REGISTRY_OPEN_FAILED",
        "Failed to open shell verb registry key (win32=" + std::to_string(open_status) + ")");
  }

  if (is_delete) {
    const LONG del_status = RegDeleteValueW(hkey, L"LegacyDisable");
    if (del_status != ERROR_SUCCESS && del_status != ERROR_FILE_NOT_FOUND) {
      RegCloseKey(hkey);
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "registry_delete", false, "REGISTRY_DELETE_FAILED");
      return JsonFailure(
          "REGISTRY_DELETE_FAILED",
          "Failed to delete LegacyDisable value (win32=" + std::to_string(del_status) + ")");
    }
    DWORD check_type = 0;
    const LONG verify = RegQueryValueExW(
        hkey, L"LegacyDisable", nullptr, &check_type, nullptr, nullptr);
    RegCloseKey(hkey);
    if (verify != ERROR_FILE_NOT_FOUND) {
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "registry_delete", false, "REGISTRY_VERIFY_FAILED");
      return JsonFailure("REGISTRY_VERIFY_FAILED", "LegacyDisable still present after delete");
    }
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "registry_delete", true, "OK");
    return JsonPayload("{\"success\":true,\"verified\":true}");
  }

  const wchar_t empty_str[1] = {L'\0'};
  const LONG set_status = RegSetValueExW(
      hkey,
      L"LegacyDisable",
      0,
      REG_SZ,
      reinterpret_cast<const BYTE*>(empty_str),
      sizeof(empty_str));
  if (set_status != ERROR_SUCCESS) {
    RegCloseKey(hkey);
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "registry_write", false, "REGISTRY_WRITE_FAILED");
    return JsonFailure(
        "REGISTRY_WRITE_FAILED",
        "Failed to set LegacyDisable value (win32=" + std::to_string(set_status) + ")");
  }
  DWORD check_type = 0;
  const LONG verify = RegQueryValueExW(
      hkey, L"LegacyDisable", nullptr, &check_type, nullptr, nullptr);
  RegCloseKey(hkey);
  if (verify != ERROR_SUCCESS) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "registry_write", false, "REGISTRY_VERIFY_FAILED");
    return JsonFailure("REGISTRY_VERIFY_FAILED", "LegacyDisable verification failed after write");
  }
  AppendPrivilegedWriteAudit(
      command.plugin_id, command.target_id, "registry_write", true, "OK");
  return JsonPayload("{\"success\":true,\"verified\":true}");
}

CommandDispatchResult ExecuteStartupApproved(
    const ServiceCommandView& command,
    const std::unordered_map<std::string, JsonValue>& obj) {
  const std::string* op_field = GetStringField(obj, "operation");
  const std::string op = op_field != nullptr ? *op_field : "set-approved";

  // 1. 服务启动类型受控切换（仅限 startup-manager 启停第三方系统服务）
  if (op == "service-start-type") {
    const std::string* svc_name = GetStringField(obj, "serviceName");
    const std::string* start_type = GetStringField(obj, "startType");
    const std::optional<bool> delayed = GetBoolField(obj, "delayedAutoStart");
    if (svc_name == nullptr || start_type == nullptr || !IsSafeServiceName(*svc_name)) {
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "service-start-type", false, "INVALID_REQUEST");
      return ProtocolFailure("INVALID_REQUEST");
    }
    DWORD dw_start = SERVICE_NO_CHANGE;
    if (*start_type == "auto") dw_start = SERVICE_AUTO_START;
    else if (*start_type == "demand") dw_start = SERVICE_DEMAND_START;
    else if (*start_type == "disabled") dw_start = SERVICE_DISABLED;
    else {
      return ProtocolFailure("INVALID_REQUEST");
    }
    std::wstring wide_svc;
    if (!Utf8ToWide(*svc_name, &wide_svc)) return ProtocolFailure("INVALID_REQUEST");
    const SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (scm == nullptr) {
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "service-start-type", false, "SCM_OPEN_FAILED");
      return JsonFailure("SCM_OPEN_FAILED", "Failed to open Service Control Manager");
    }
    const SC_HANDLE svc = OpenServiceW(
        scm, wide_svc.c_str(), SERVICE_CHANGE_CONFIG | SERVICE_QUERY_CONFIG);
    if (svc == nullptr) {
      const DWORD err = GetLastError();
      CloseServiceHandle(scm);
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "service-start-type", false, "SERVICE_OPEN_FAILED");
      return JsonFailure(
          "SERVICE_OPEN_FAILED",
          "Failed to open Windows service (win32=" + std::to_string(err) + ")");
    }
    const BOOL changed = ChangeServiceConfigW(
        svc,
        SERVICE_NO_CHANGE,
        dw_start,
        SERVICE_NO_CHANGE,
        nullptr,
        nullptr,
        nullptr,
        nullptr,
        nullptr,
        nullptr,
        nullptr);
    if (changed == FALSE) {
      const DWORD err = GetLastError();
      CloseServiceHandle(svc);
      CloseServiceHandle(scm);
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "service-start-type", false, "SERVICE_CONFIG_FAILED");
      return JsonFailure(
          "SERVICE_CONFIG_FAILED",
          "Failed to update Windows service start type (win32=" + std::to_string(err) + ")");
    }
    if (dw_start == SERVICE_AUTO_START && delayed.has_value()) {
      SERVICE_DELAYED_AUTO_START_INFO info{};
      info.fDelayedAutostart = *delayed ? TRUE : FALSE;
      ChangeServiceConfig2W(svc, SERVICE_CONFIG_DELAYED_AUTO_START_INFO, &info);
    }
    CloseServiceHandle(svc);
    CloseServiceHandle(scm);
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "service-start-type", true, "OK");
    return JsonPayload("{\"success\":true,\"verified\":true}");
  }

  // 2. 受控 Run / RunDisabled 值写/删（保留 REG_SZ / REG_EXPAND_SZ 类型）
  if (op == "run-value" || op == "migrate-run" || op == "delete-run") {
    const std::string* sub_key = GetStringField(obj, "subKey");
    const std::string* value_name = GetStringField(obj, "valueName");
    if (sub_key == nullptr || value_name == nullptr ||
        value_name->empty() || value_name->size() > 256 ||
        !IsAllowedStartupRunKey(*sub_key)) {
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, op, false, "TARGET_NOT_ALLOWED");
      return ProtocolFailure("TARGET_NOT_ALLOWED");
    }
    std::wstring wide_sub_key;
    std::wstring wide_value_name;
    if (!Utf8ToWide(*sub_key, &wide_sub_key) || !Utf8ToWide(*value_name, &wide_value_name)) {
      return ProtocolFailure("INVALID_REQUEST");
    }
    const bool is_delete =
        (command.type == ServiceCommandType::registry_delete) || (op == "delete-run");
    HKEY hkey = nullptr;
    const LONG open_status = is_delete
        ? RegOpenKeyExW(
              HKEY_LOCAL_MACHINE,
              wide_sub_key.c_str(),
              0,
              KEY_SET_VALUE | KEY_QUERY_VALUE | KEY_WOW64_64KEY,
              &hkey)
        : RegCreateKeyExW(
              HKEY_LOCAL_MACHINE,
              wide_sub_key.c_str(),
              0,
              nullptr,
              REG_OPTION_NON_VOLATILE,
              KEY_SET_VALUE | KEY_QUERY_VALUE | KEY_WOW64_64KEY,
              nullptr,
              &hkey,
              nullptr);
    if (is_delete && open_status == ERROR_FILE_NOT_FOUND) {
      AppendPrivilegedWriteAudit(command.plugin_id, command.target_id, op, true, "OK");
      return JsonPayload("{\"success\":true,\"verified\":true}");
    }
    if (open_status != ERROR_SUCCESS || hkey == nullptr) {
      AppendPrivilegedWriteAudit(command.plugin_id, command.target_id, op, false, "REGISTRY_OPEN_FAILED");
      return JsonFailure("REGISTRY_OPEN_FAILED", "Failed to open HKLM Run registry key");
    }
    if (is_delete) {
      const LONG del_status = RegDeleteValueW(hkey, wide_value_name.c_str());
      RegCloseKey(hkey);
      if (del_status != ERROR_SUCCESS && del_status != ERROR_FILE_NOT_FOUND) {
        AppendPrivilegedWriteAudit(command.plugin_id, command.target_id, op, false, "REGISTRY_DELETE_FAILED");
        return JsonFailure("REGISTRY_DELETE_FAILED", "Failed to delete HKLM Run registry value");
      }
      AppendPrivilegedWriteAudit(command.plugin_id, command.target_id, op, true, "OK");
      return JsonPayload("{\"success\":true,\"verified\":true}");
    }
    const std::string* value_data = GetStringField(obj, "valueData");
    const std::string* value_type = GetStringField(obj, "valueType");
    if (value_data == nullptr || value_data->size() > 8192) {
      RegCloseKey(hkey);
      return ProtocolFailure("INVALID_REQUEST");
    }
    DWORD reg_type = REG_SZ;
    if (value_type != nullptr && EqualsIgnoreCaseAscii(*value_type, "REG_EXPAND_SZ")) {
      reg_type = REG_EXPAND_SZ;
    } else if (value_type != nullptr && !EqualsIgnoreCaseAscii(*value_type, "REG_SZ")) {
      RegCloseKey(hkey);
      return ProtocolFailure("INVALID_REQUEST");
    }
    std::wstring wide_data;
    if (!Utf8ToWide(*value_data, &wide_data)) {
      RegCloseKey(hkey);
      return ProtocolFailure("INVALID_REQUEST");
    }
    const LONG set_status = RegSetValueExW(
        hkey,
        wide_value_name.c_str(),
        0,
        reg_type,
        reinterpret_cast<const BYTE*>(wide_data.c_str()),
        static_cast<DWORD>((wide_data.size() + 1) * sizeof(wchar_t)));
    RegCloseKey(hkey);
    if (set_status != ERROR_SUCCESS) {
      AppendPrivilegedWriteAudit(command.plugin_id, command.target_id, op, false, "REGISTRY_WRITE_FAILED");
      return JsonFailure("REGISTRY_WRITE_FAILED", "Failed to write HKLM Run registry value");
    }
    AppendPrivilegedWriteAudit(command.plugin_id, command.target_id, op, true, "OK");
    return JsonPayload("{\"success\":true,\"verified\":true}");
  }

  // 3. 标准 StartupApproved 12 字节 REG_BINARY 写入与读回校验
  if (op != "set-approved") {
    return ProtocolFailure("INVALID_REQUEST");
  }
  const std::string* sub_key = GetStringField(obj, "subKey");
  const std::string* value_name = GetStringField(obj, "valueName");
  const std::string* binary_b64 = GetStringField(obj, "binaryBase64");
  if (sub_key == nullptr || value_name == nullptr || binary_b64 == nullptr ||
      value_name->empty() || value_name->size() > 256 ||
      !IsAllowedStartupApprovedKey(*sub_key)) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "set-approved", false, "TARGET_NOT_ALLOWED");
    return ProtocolFailure("TARGET_NOT_ALLOWED");
  }
  std::vector<std::uint8_t> binary;
  if (!DecodeBase64(*binary_b64, &binary) || binary.size() != kStartupApprovedBytes) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "set-approved", false, "INVALID_REQUEST");
    return ProtocolFailure("INVALID_REQUEST");
  }

  std::wstring wide_sub_key;
  std::wstring wide_value_name;
  if (!Utf8ToWide(*sub_key, &wide_sub_key) || !Utf8ToWide(*value_name, &wide_value_name)) {
    return ProtocolFailure("INVALID_REQUEST");
  }

  HKEY hkey = nullptr;
  const LONG create_status = RegCreateKeyExW(
      HKEY_LOCAL_MACHINE,
      wide_sub_key.c_str(),
      0,
      nullptr,
      REG_OPTION_NON_VOLATILE,
      KEY_SET_VALUE | KEY_QUERY_VALUE | KEY_WOW64_64KEY,
      nullptr,
      &hkey,
      nullptr);
  if (create_status != ERROR_SUCCESS || hkey == nullptr) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "set-approved", false, "REGISTRY_OPEN_FAILED");
    return JsonFailure(
        "REGISTRY_OPEN_FAILED",
        "Failed to open StartupApproved registry key (win32=" + std::to_string(create_status) + ")");
  }

  const LONG set_status = RegSetValueExW(
      hkey,
      wide_value_name.c_str(),
      0,
      REG_BINARY,
      binary.data(),
      static_cast<DWORD>(binary.size()));
  if (set_status != ERROR_SUCCESS) {
    RegCloseKey(hkey);
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "set-approved", false, "REGISTRY_WRITE_FAILED");
    return JsonFailure(
        "REGISTRY_WRITE_FAILED",
        "Failed to write StartupApproved binary value (win32=" + std::to_string(set_status) + ")");
  }

  std::array<std::uint8_t, kStartupApprovedBytes> readback{};
  DWORD read_type = 0;
  DWORD read_size = static_cast<DWORD>(readback.size());
  const LONG query_status = RegQueryValueExW(
      hkey,
      wide_value_name.c_str(),
      nullptr,
      &read_type,
      readback.data(),
      &read_size);
  RegCloseKey(hkey);
  if (query_status != ERROR_SUCCESS || read_type != REG_BINARY ||
      read_size != kStartupApprovedBytes ||
      std::memcmp(readback.data(), binary.data(), kStartupApprovedBytes) != 0) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "set-approved", false, "REGISTRY_VERIFY_FAILED");
    return JsonFailure("REGISTRY_VERIFY_FAILED", "StartupApproved readback mismatch after write");
  }

  AppendPrivilegedWriteAudit(
      command.plugin_id, command.target_id, "set-approved", true, "OK");
  return JsonPayload("{\"success\":true,\"verified\":true}");
}

bool RunNetshCommand(const std::wstring& args, DWORD* const exit_code) {
  if (exit_code == nullptr) return false;
  wchar_t sys_dir[MAX_PATH] = {};
  const UINT len = GetSystemDirectoryW(sys_dir, MAX_PATH);
  if (len == 0 || len >= MAX_PATH) return false;
  std::wstring exe(sys_dir, len);
  if (!exe.empty() && exe.back() != L'\\') exe.push_back(L'\\');
  exe += L"netsh.exe";

  std::wstring cmdline = L"\"" + exe + L"\" " + args;
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION pi{};
  const BOOL created = CreateProcessW(
      exe.c_str(),
      cmdline.data(),
      nullptr,
      nullptr,
      FALSE,
      CREATE_NO_WINDOW,
      nullptr,
      nullptr,
      &si,
      &pi);
  if (created == FALSE) return false;

  const DWORD wait = WaitForSingleObject(pi.hProcess, 15000);
  if (wait != WAIT_OBJECT_0) {
    TerminateProcess(pi.hProcess, 1);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return false;
  }
  DWORD code = 1;
  const BOOL got = GetExitCodeProcess(pi.hProcess, &code);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  if (got == FALSE) return false;
  *exit_code = code;
  return true;
}

CommandDispatchResult ExecuteNetworkDns(
    const ServiceCommandView& command,
    const std::unordered_map<std::string, JsonValue>& obj) {
  const std::string* iface = GetStringField(obj, "interfaceName");
  const std::string* mode = GetStringField(obj, "mode");
  if (iface == nullptr || mode == nullptr || !IsSafeNetworkInterfaceName(*iface)) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "network-dns", false, "INVALID_REQUEST");
    return ProtocolFailure("INVALID_REQUEST");
  }
  std::wstring wide_iface;
  if (!Utf8ToWide(*iface, &wide_iface)) {
    return ProtocolFailure("INVALID_REQUEST");
  }

  if (*mode == "dhcp") {
    DWORD exit_code = 1;
    const std::wstring args =
        L"interface ipv4 set dnsservers name=\"" + wide_iface + L"\" source=dhcp";
    if (!RunNetshCommand(args, &exit_code) || exit_code != 0) {
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "network-dns-dhcp", false, "DNS_SET_FAILED");
      return JsonFailure(
          "DNS_SET_FAILED",
          "netsh failed to restore DHCP DNS (exit=" + std::to_string(exit_code) + ")");
    }
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "network-dns-dhcp", true, "OK");
    return JsonPayload("{\"success\":true,\"mode\":\"dhcp\"}");
  }

  if (*mode != "static") {
    return ProtocolFailure("INVALID_REQUEST");
  }

  const std::vector<std::string>* servers = GetStringArrayField(obj, "servers");
  if (servers == nullptr || servers->empty() || servers->size() > 4) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "network-dns-static", false, "INVALID_REQUEST");
    return ProtocolFailure("INVALID_REQUEST");
  }
  for (const std::string& ip : *servers) {
    if (!IsValidIpv4Address(ip)) {
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "network-dns-static", false, "INVALID_REQUEST");
      return ProtocolFailure("INVALID_REQUEST");
    }
  }

  std::wstring primary_ip;
  if (!Utf8ToWide((*servers)[0], &primary_ip)) return ProtocolFailure("INVALID_REQUEST");
  DWORD exit_code = 1;
  const std::wstring primary_args =
      L"interface ipv4 set dnsservers name=\"" + wide_iface +
      L"\" source=static address=" + primary_ip + L" register=primary validate=no";
  if (!RunNetshCommand(primary_args, &exit_code) || exit_code != 0) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "network-dns-static", false, "DNS_SET_FAILED");
    return JsonFailure(
        "DNS_SET_FAILED",
        "netsh failed to set primary DNS (exit=" + std::to_string(exit_code) + ")");
  }

  for (std::size_t idx = 1; idx < servers->size(); ++idx) {
    std::wstring secondary_ip;
    if (!Utf8ToWide((*servers)[idx], &secondary_ip)) return ProtocolFailure("INVALID_REQUEST");
    const std::wstring add_args =
        L"interface ipv4 add dnsservers name=\"" + wide_iface +
        L"\" address=" + secondary_ip + L" index=" + std::to_wstring(idx + 1) + L" validate=no";
    DWORD add_code = 1;
    if (!RunNetshCommand(add_args, &add_code) || add_code != 0) {
      AppendPrivilegedWriteAudit(
          command.plugin_id, command.target_id, "network-dns-static", false, "DNS_SET_FAILED");
      return JsonFailure(
          "DNS_SET_FAILED",
          "netsh failed to add secondary DNS (exit=" + std::to_string(add_code) + ")");
    }
  }

  AppendPrivilegedWriteAudit(
      command.plugin_id, command.target_id, "network-dns-static", true, "OK");
  return JsonPayload("{\"success\":true,\"mode\":\"static\"}");
}

std::wstring ResolveAuditLogPath() {
  wchar_t program_data[MAX_PATH] = {};
  const DWORD len = GetEnvironmentVariableW(L"ProgramData", program_data, MAX_PATH);
  std::wstring base;
  if (len > 0 && len < MAX_PATH) {
    base.assign(program_data, len);
  } else {
    wchar_t temp_dir[MAX_PATH] = {};
    const DWORD tlen = GetTempPathW(MAX_PATH, temp_dir);
    if (tlen > 0 && tlen < MAX_PATH) {
      base.assign(temp_dir, tlen);
    }
  }
  if (base.empty()) return {};
  if (base.back() == L'\\') base.pop_back();
  const std::wstring ztools_dir = base + L"\\ZTools";
  const std::wstring service_dir = ztools_dir + L"\\service";
  CreateDirectoryW(ztools_dir.c_str(), nullptr);
  CreateDirectoryW(service_dir.c_str(), nullptr);
  return service_dir + L"\\privileged-write-audit.jsonl";
}

}  // namespace

void AppendPrivilegedWriteAudit(
    const std::string_view plugin_id,
    const std::string_view target_id,
    const std::string_view operation,
    const bool success,
    const std::string_view code) noexcept {
  try {
    SYSTEMTIME st{};
    GetSystemTime(&st);
    char ts[32] = {};
    std::snprintf(
        ts,
        sizeof(ts),
        "%04u-%02u-%02uT%02u:%02u:%02u.%03uZ",
        static_cast<unsigned>(st.wYear),
        static_cast<unsigned>(st.wMonth),
        static_cast<unsigned>(st.wDay),
        static_cast<unsigned>(st.wHour),
        static_cast<unsigned>(st.wMinute),
        static_cast<unsigned>(st.wSecond),
        static_cast<unsigned>(st.wMilliseconds));
    const std::string line =
        "{\"timestamp\":\"" + std::string(ts) +
        "\",\"pluginId\":\"" + EscapeJson(plugin_id) +
        "\",\"targetId\":\"" + EscapeJson(target_id) +
        "\",\"operation\":\"" + EscapeJson(operation) +
        "\",\"success\":" + (success ? "true" : "false") +
        ",\"code\":\"" + EscapeJson(code) + "\"}\n";
    ConsoleLog("PrivilegedWriteAudit: ", line);

    const std::wstring log_path = ResolveAuditLogPath();
    if (log_path.empty()) return;
    const HANDLE handle = CreateFileW(
        log_path.c_str(),
        FILE_APPEND_DATA,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        nullptr,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
    if (handle == INVALID_HANDLE_VALUE) return;
    DWORD written = 0;
    WriteFile(
        handle,
        line.data(),
        static_cast<DWORD>(line.size()),
        &written,
        nullptr);
    CloseHandle(handle);
  } catch (...) {
    // 审计日志不可中断受控提权写结果返回
  }
}

CommandDispatchResult ExecutePrivilegedWriteCommand(
    const ServiceCommandView& command) {
  const std::string_view payload_text(
      reinterpret_cast<const char*>(command.payload.data()),
      command.payload.size());
  std::unordered_map<std::string, JsonValue> obj;
  SimpleJsonParser parser(payload_text);
  if (!parser.ParseObject(&obj)) {
    AppendPrivilegedWriteAudit(
        command.plugin_id, command.target_id, "parse_payload", false, "INVALID_REQUEST");
    return ProtocolFailure("INVALID_REQUEST");
  }

  if (command.type == ServiceCommandType::file_write &&
      command.target_id == "hosts-file") {
    return ExecuteWriteHosts(command.plugin_id, obj);
  }
  if ((command.type == ServiceCommandType::registry_write ||
       command.type == ServiceCommandType::registry_delete) &&
      command.target_id == "context-menu-blocked") {
    return ExecuteContextMenuBlocked(command, obj);
  }
  if ((command.type == ServiceCommandType::registry_write ||
       command.type == ServiceCommandType::registry_delete) &&
      command.target_id == "context-menu-legacy-disable") {
    return ExecuteContextMenuLegacyDisable(command, obj);
  }
  if ((command.type == ServiceCommandType::registry_write ||
       command.type == ServiceCommandType::registry_delete) &&
      command.target_id == "startup-approved") {
    return ExecuteStartupApproved(command, obj);
  }
  if (command.type == ServiceCommandType::system_action &&
      command.target_id == "network-dns") {
    return ExecuteNetworkDns(command, obj);
  }

  AppendPrivilegedWriteAudit(
      command.plugin_id, command.target_id, "dispatch", false, "TARGET_NOT_ALLOWED");
  return ProtocolFailure("TARGET_NOT_ALLOWED");
}

}  // namespace ztools::service
