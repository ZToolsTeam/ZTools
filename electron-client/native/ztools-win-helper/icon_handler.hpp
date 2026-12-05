#pragma once

#include "win_utf8.hpp"

#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <propsys.h>
#include <propkey.h>
#include <wincodec.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <limits>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

namespace ztools::winhelper {

namespace icon_detail {

// 图标提取参数与输出限制常量
constexpr size_t kMaxTargets = 128;
constexpr size_t kMaxTargetLength = 4096;
constexpr int kDefaultIconSize = 64;
constexpr int kMinIconSize = 16;
constexpr int kMaxIconSize = 128;
constexpr int kMaxDecodeDimension = 8192;
constexpr size_t kMinPngBytes = 33;          // 必须大于 32 字节
constexpr size_t kMaxPngBytes = 128 * 1024;  // 上限 128 KiB

// 显式定义 PKEY_AppUserModel_ID（与 propkey.h 一致），避免未定义 INITGUID 时的链接符号缺失风险
static constexpr PROPERTYKEY kPkeyAppUserModelId = {
  {0x9F4C2855, 0x9F79, 0x4B39, {0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3}},
  5
};

/** 轻量级 COM 智能指针，确保异常与早退路径下零泄漏 */
template <typename T>
class ScopedComPtr {
public:
  ScopedComPtr() = default;
  explicit ScopedComPtr(T* ptr) : ptr_(ptr) {}
  ~ScopedComPtr() { reset(); }

  ScopedComPtr(const ScopedComPtr&) = delete;
  ScopedComPtr& operator=(const ScopedComPtr&) = delete;

  ScopedComPtr(ScopedComPtr&& other) noexcept : ptr_(other.ptr_) {
    other.ptr_ = nullptr;
  }
  ScopedComPtr& operator=(ScopedComPtr&& other) noexcept {
    if (this != &other) {
      reset();
      ptr_ = other.ptr_;
      other.ptr_ = nullptr;
    }
    return *this;
  }

  void reset(T* next = nullptr) {
    if (ptr_) {
      ptr_->Release();
    }
    ptr_ = next;
  }

  T** put() {
    reset();
    return &ptr_;
  }

  void** put_void() {
    reset();
    return reinterpret_cast<void**>(&ptr_);
  }

  T* get() const { return ptr_; }
  T* operator->() const { return ptr_; }
  explicit operator bool() const { return ptr_ != nullptr; }

private:
  T* ptr_ = nullptr;
};

/** HICON 句柄 RAII 守卫 */
class ScopedHIcon {
public:
  ScopedHIcon() = default;
  explicit ScopedHIcon(HICON h) : handle_(h) {}
  ~ScopedHIcon() { reset(); }

  ScopedHIcon(const ScopedHIcon&) = delete;
  ScopedHIcon& operator=(const ScopedHIcon&) = delete;

  void reset(HICON next = nullptr) {
    if (handle_) {
      DestroyIcon(handle_);
    }
    handle_ = next;
  }

  HICON* put() {
    reset();
    return &handle_;
  }

  HICON get() const { return handle_; }
  explicit operator bool() const { return handle_ != nullptr; }

private:
  HICON handle_ = nullptr;
};

/** HBITMAP 句柄 RAII 守卫 */
class ScopedHBitmap {
public:
  ScopedHBitmap() = default;
  explicit ScopedHBitmap(HBITMAP h) : handle_(h) {}
  ~ScopedHBitmap() { reset(); }

  ScopedHBitmap(const ScopedHBitmap&) = delete;
  ScopedHBitmap& operator=(const ScopedHBitmap&) = delete;

  void reset(HBITMAP next = nullptr) {
    if (handle_) {
      DeleteObject(handle_);
    }
    handle_ = next;
  }

  HBITMAP* put() {
    reset();
    return &handle_;
  }

  HBITMAP get() const { return handle_; }
  explicit operator bool() const { return handle_ != nullptr; }

private:
  HBITMAP handle_ = nullptr;
};

/** 屏幕 DC RAII 守卫 */
class ScopedScreenDC {
public:
  ScopedScreenDC() : hdc_(GetDC(nullptr)) {}
  ~ScopedScreenDC() {
    if (hdc_) {
      ReleaseDC(nullptr, hdc_);
    }
  }

  ScopedScreenDC(const ScopedScreenDC&) = delete;
  ScopedScreenDC& operator=(const ScopedScreenDC&) = delete;

  HDC get() const { return hdc_; }
  explicit operator bool() const { return hdc_ != nullptr; }

private:
  HDC hdc_ = nullptr;
};

/** PROPVARIANT RAII 守卫 */
class ScopedPropVariant {
public:
  ScopedPropVariant() { PropVariantInit(&var_); }
  ~ScopedPropVariant() { PropVariantClear(&var_); }

  ScopedPropVariant(const ScopedPropVariant&) = delete;
  ScopedPropVariant& operator=(const ScopedPropVariant&) = delete;

  PROPVARIANT* put() {
    PropVariantClear(&var_);
    PropVariantInit(&var_);
    return &var_;
  }

  const PROPVARIANT& get() const { return var_; }

private:
  PROPVARIANT var_{};
};

/** HGLOBAL 内存锁 RAII 守卫 */
class ScopedGlobalLock {
public:
  explicit ScopedGlobalLock(HGLOBAL hGlobal) : hGlobal_(hGlobal) {
    if (hGlobal_) {
      ptr_ = GlobalLock(hGlobal_);
    }
  }
  ~ScopedGlobalLock() {
    if (hGlobal_ && ptr_) {
      GlobalUnlock(hGlobal_);
    }
  }

  ScopedGlobalLock(const ScopedGlobalLock&) = delete;
  ScopedGlobalLock& operator=(const ScopedGlobalLock&) = delete;

  const void* data() const { return ptr_; }
  explicit operator bool() const { return ptr_ != nullptr; }

private:
  HGLOBAL hGlobal_ = nullptr;
  void* ptr_ = nullptr;
};

/** 32bpp 像素缓冲区（行优先，每像素 4 字节 BGRA 或 PBGRA） */
struct PixelBuffer {
  int width = 0;
  int height = 0;
  bool premultiplied = false;
  std::vector<uint8_t> data;
};

/** 去除宽字符串首尾空白 */
inline std::wstring TrimWide(std::wstring_view input) {
  size_t start = 0;
  while (start < input.size() && (input[start] == L' ' || input[start] == L'\t' || input[start] == L'\r' || input[start] == L'\n')) {
    ++start;
  }
  size_t end = input.size();
  while (end > start && (input[end - 1] == L' ' || input[end - 1] == L'\t' || input[end - 1] == L'\r' || input[end - 1] == L'\n')) {
    --end;
  }
  return std::wstring(input.substr(start, end - start));
}

/** 去除首尾空白及成对外层双引号 */
inline std::wstring UnquoteWide(std::wstring_view input) {
  std::wstring trimmed = TrimWide(input);
  if (trimmed.size() >= 2 && trimmed.front() == L'"' && trimmed.back() == L'"') {
    return trimmed.substr(1, trimmed.size() - 2);
  }
  return trimmed;
}

/** 转为小写 ASCII 宽字符串 */
inline std::wstring ToLowerAsciiWide(std::wstring s) {
  for (wchar_t& ch : s) {
    if (ch >= L'A' && ch <= L'Z') {
      ch = static_cast<wchar_t>(ch - L'A' + L'a');
    }
  }
  return s;
}

/** 判断前缀是否忽略大小写匹配 */
inline bool StartsWithCaseInsensitive(std::wstring_view text, std::wstring_view prefix) {
  if (text.size() < prefix.size()) return false;
  return _wcsnicmp(text.data(), prefix.data(), prefix.size()) == 0;
}

/** 展开字符串中的 Windows 环境变量（如 %SystemRoot%、%LOCALAPPDATA% 等） */
inline std::wstring ExpandEnvStrings(const std::wstring& input) {
  if (input.empty() || input.find(L'%') == std::wstring::npos) {
    return input;
  }
  DWORD needed = ExpandEnvironmentStringsW(input.c_str(), nullptr, 0);
  if (needed == 0 || needed > 32768) {
    return input;
  }
  std::wstring buffer(static_cast<size_t>(needed), L'\0');
  DWORD written = ExpandEnvironmentStringsW(input.c_str(), buffer.data(), needed);
  if (written == 0 || written > needed) {
    return input;
  }
  buffer.resize(static_cast<size_t>(written - 1));
  return buffer;
}

/** 提取小写扩展名（含点号，如 ".lnk"） */
inline std::wstring GetLowerExtension(std::wstring_view path) {
  size_t lastSlash = path.find_last_of(L"\\/");
  size_t lastDot = path.find_last_of(L'.');
  if (lastDot == std::wstring_view::npos) return {};
  if (lastSlash != std::wstring_view::npos && lastDot < lastSlash) return {};
  return ToLowerAsciiWide(std::wstring(path.substr(lastDot)));
}

/** 判断扩展名是否为常见静态栅格图片格式 */
inline bool IsRasterImageExtension(std::wstring_view ext) {
  return ext == L".png" || ext == L".bmp" || ext == L".jpg" || ext == L".jpeg" || ext == L".webp";
}

/** 判断扩展名是否为 PE 图标容器（可执行文件/动态库等） */
inline bool IsExecutableIconContainer(std::wstring_view ext) {
  return ext == L".exe" || ext == L".dll" || ext == L".ocx" || ext == L".cpl" || ext == L".scr" || ext == L".icl" || ext == L".mun";
}

/** 判断普通文件是否存在（排除目录） */
inline bool RegularFileExists(const std::wstring& path) {
  if (path.empty()) return false;
  DWORD attrs = GetFileAttributesW(path.c_str());
  return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

/** 判断普通文件存在且字节数大于 0（用于过滤 0 字节 UWP AppExeLink 占位文件） */
inline bool NonEmptyRegularFileExists(const std::wstring& path) {
  if (path.empty()) return false;
  WIN32_FILE_ATTRIBUTE_DATA fad{};
  if (!GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &fad)) {
    return false;
  }
  if ((fad.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
    return false;
  }
  return fad.nFileSizeHigh > 0 || fad.nFileSizeLow > 0;
}

/** 解析已存在文件路径；对不含目录分隔符的系统库裸名（如 imageres.dll）通过 SearchPathW 定位 */
inline std::wstring ResolveExistingFilePath(const std::wstring& rawPath) {
  std::wstring cleaned = UnquoteWide(ExpandEnvStrings(rawPath));
  if (cleaned.empty()) return {};
  if (RegularFileExists(cleaned)) {
    return cleaned;
  }
  // 仅文件名（不含盘符和路径分隔符）时通过系统搜索路径查找
  if (cleaned.find_first_of(L"\\/:") == std::wstring::npos) {
    DWORD needed = SearchPathW(nullptr, cleaned.c_str(), nullptr, 0, nullptr, nullptr);
    if (needed > 0 && needed <= 32768) {
      std::wstring found(static_cast<size_t>(needed), L'\0');
      DWORD written = SearchPathW(nullptr, cleaned.c_str(), nullptr, needed, found.data(), nullptr);
      if (written > 0 && written < needed) {
        found.resize(static_cast<size_t>(written));
        if (RegularFileExists(found)) {
          return found;
        }
      }
    }
  }
  return {};
}

/** 解析 "path,index" 资源索引语法（支持正索引与负资源 ID） */
inline bool ParseResourceIndexLocation(const std::wstring& expanded, std::wstring& outResolvedPath, int& outIndex) {
  if (expanded.empty() || StartsWithCaseInsensitive(expanded, L"shell:")) {
    return false;
  }
  // 若完整字符串本身已是现存文件，不按 ",index" 拆分
  if (RegularFileExists(UnquoteWide(expanded))) {
    return false;
  }
  size_t commaPos = expanded.find_last_of(L',');
  if (commaPos == std::wstring::npos || commaPos == 0 || commaPos + 1 >= expanded.size()) {
    return false;
  }

  std::wstring indexPart = TrimWide(std::wstring_view(expanded).substr(commaPos + 1));
  if (indexPart.empty()) return false;

  size_t pos = 0;
  bool negative = false;
  if (indexPart[0] == L'-') {
    negative = true;
    pos = 1;
  } else if (indexPart[0] == L'+') {
    pos = 1;
  }
  if (pos >= indexPart.size()) return false;

  int64_t value = 0;
  for (; pos < indexPart.size(); ++pos) {
    wchar_t ch = indexPart[pos];
    if (ch < L'0' || ch > L'9') return false;
    value = value * 10 + static_cast<int64_t>(ch - L'0');
    if (value > static_cast<int64_t>(std::numeric_limits<int>::max()) + 1LL) {
      return false;
    }
  }
  if (negative) {
    value = -value;
  }
  if (value < static_cast<int64_t>(std::numeric_limits<int>::min()) ||
      value > static_cast<int64_t>(std::numeric_limits<int>::max())) {
    return false;
  }

  std::wstring pathPart = expanded.substr(0, commaPos);
  std::wstring resolved = ResolveExistingFilePath(pathPart);
  if (resolved.empty()) {
    return false;
  }

  outResolvedPath = std::move(resolved);
  outIndex = static_cast<int>(value);
  return true;
}

/** 标准 Base64 编码（不含换行符） */
inline std::string Base64Encode(const uint8_t* data, size_t len) {
  static constexpr char kAlphabet[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((len + 2) / 3) * 4);
  size_t i = 0;
  while (i + 3 <= len) {
    uint32_t triple = (static_cast<uint32_t>(data[i]) << 16) |
                      (static_cast<uint32_t>(data[i + 1]) << 8) |
                      static_cast<uint32_t>(data[i + 2]);
    out.push_back(kAlphabet[(triple >> 18) & 0x3Fu]);
    out.push_back(kAlphabet[(triple >> 12) & 0x3Fu]);
    out.push_back(kAlphabet[(triple >> 6) & 0x3Fu]);
    out.push_back(kAlphabet[triple & 0x3Fu]);
    i += 3;
  }
  size_t rem = len - i;
  if (rem == 1) {
    uint32_t v = static_cast<uint32_t>(data[i]) << 16;
    out.push_back(kAlphabet[(v >> 18) & 0x3Fu]);
    out.push_back(kAlphabet[(v >> 12) & 0x3Fu]);
    out.push_back('=');
    out.push_back('=');
  } else if (rem == 2) {
    uint32_t v = (static_cast<uint32_t>(data[i]) << 16) |
                 (static_cast<uint32_t>(data[i + 1]) << 8);
    out.push_back(kAlphabet[(v >> 18) & 0x3Fu]);
    out.push_back(kAlphabet[(v >> 12) & 0x3Fu]);
    out.push_back(kAlphabet[(v >> 6) & 0x3Fu]);
    out.push_back('=');
  }
  return out;
}

/** 将 PBGRA 像素缓冲区原地解预乘为 straight BGRA（消除半透明暗边） */
inline void UnpremultiplyInPlace(PixelBuffer& buf) {
  if (!buf.premultiplied) return;
  const size_t totalBytes = buf.data.size();
  for (size_t i = 0; i + 3 < totalBytes; i += 4) {
    uint8_t a = buf.data[i + 3];
    if (a == 0) {
      buf.data[i] = 0;
      buf.data[i + 1] = 0;
      buf.data[i + 2] = 0;
    } else if (a < 255) {
      uint32_t au = static_cast<uint32_t>(a);
      uint32_t half = au / 2u;
      buf.data[i] = static_cast<uint8_t>(std::min<uint32_t>(255u, (static_cast<uint32_t>(buf.data[i]) * 255u + half) / au));
      buf.data[i + 1] = static_cast<uint8_t>(std::min<uint32_t>(255u, (static_cast<uint32_t>(buf.data[i + 1]) * 255u + half) / au));
      buf.data[i + 2] = static_cast<uint8_t>(std::min<uint32_t>(255u, (static_cast<uint32_t>(buf.data[i + 2]) * 255u + half) / au));
    }
  }
  buf.premultiplied = false;
}

/** 校验像素缓冲区是否包含至少一个可见像素（A > 0） */
inline bool HasAnyOpaqueOrSemiOpaquePixel(const PixelBuffer& buf) {
  if (buf.width <= 0 || buf.height <= 0) return false;
  const size_t expected = static_cast<size_t>(buf.width) * static_cast<size_t>(buf.height) * 4u;
  if (buf.data.size() < expected) return false;
  for (size_t i = 3; i < expected; i += 4) {
    if (buf.data[i] > 0) return true;
  }
  return false;
}

/** 将像素缓冲区按比例高质量缩放到 targetSize x targetSize（非正方形居中适配） */
inline bool ScaleAndFitPixelBuffer(
  IWICImagingFactory* wicFactory,
  const PixelBuffer& src,
  int targetSize,
  PixelBuffer& out
) {
  if (!wicFactory || src.width <= 0 || src.height <= 0 || targetSize <= 0) {
    return false;
  }
  if (src.width == targetSize && src.height == targetSize) {
    out = src;
    return true;
  }

  // 计算保持宽高比的目标适配尺寸
  int fitW = targetSize;
  int fitH = targetSize;
  if (src.width > src.height) {
    fitW = targetSize;
    fitH = std::max(1, static_cast<int>(std::lround(static_cast<double>(src.height) * targetSize / src.width)));
  } else if (src.height > src.width) {
    fitH = targetSize;
    fitW = std::max(1, static_cast<int>(std::lround(static_cast<double>(src.width) * targetSize / src.height)));
  }

  const UINT srcStride = static_cast<UINT>(src.width) * 4u;
  const UINT srcSize = srcStride * static_cast<UINT>(src.height);
  const WICPixelFormatGUID srcFormat = src.premultiplied
    ? GUID_WICPixelFormat32bppPBGRA
    : GUID_WICPixelFormat32bppBGRA;

  ScopedComPtr<IWICBitmap> wicBitmap;
  HRESULT hr = wicFactory->CreateBitmapFromMemory(
    static_cast<UINT>(src.width),
    static_cast<UINT>(src.height),
    srcFormat,
    srcStride,
    srcSize,
    const_cast<BYTE*>(src.data.data()),
    wicBitmap.put()
  );
  if (FAILED(hr) || !wicBitmap) {
    return false;
  }

  // 在预乘 Alpha 空间执行缩放，避免透明边缘产生黑边或彩边
  IWICBitmapSource* scaleInput = wicBitmap.get();
  ScopedComPtr<IWICFormatConverter> toPremul;
  if (!src.premultiplied) {
    hr = wicFactory->CreateFormatConverter(toPremul.put());
    if (FAILED(hr) || !toPremul) return false;
    hr = toPremul->Initialize(
      wicBitmap.get(),
      GUID_WICPixelFormat32bppPBGRA,
      WICBitmapDitherTypeNone,
      nullptr,
      0.0,
      WICBitmapPaletteTypeCustom
    );
    if (FAILED(hr)) return false;
    scaleInput = toPremul.get();
  }

  ScopedComPtr<IWICBitmapScaler> scaler;
  hr = wicFactory->CreateBitmapScaler(scaler.put());
  if (FAILED(hr) || !scaler) return false;

  // 下采样采用 Fant 面积滤波防振铃，上采样采用高质量三次插值
  const WICBitmapInterpolationMode mode = (fitW < src.width || fitH < src.height)
    ? WICBitmapInterpolationModeFant
    : WICBitmapInterpolationModeHighQualityCubic;
  hr = scaler->Initialize(scaleInput, static_cast<UINT>(fitW), static_cast<UINT>(fitH), mode);
  if (FAILED(hr)) return false;

  const UINT fitStride = static_cast<UINT>(fitW) * 4u;
  std::vector<uint8_t> scaledBytes(static_cast<size_t>(fitStride) * static_cast<size_t>(fitH), 0);
  hr = scaler->CopyPixels(nullptr, fitStride, static_cast<UINT>(scaledBytes.size()), scaledBytes.data());
  if (FAILED(hr)) return false;

  out.width = targetSize;
  out.height = targetSize;
  out.premultiplied = true;
  if (fitW == targetSize && fitH == targetSize) {
    out.data = std::move(scaledBytes);
  } else {
    out.data.assign(static_cast<size_t>(targetSize) * static_cast<size_t>(targetSize) * 4u, 0);
    const int offsetX = (targetSize - fitW) / 2;
    const int offsetY = (targetSize - fitH) / 2;
    const size_t dstStride = static_cast<size_t>(targetSize) * 4u;
    for (int y = 0; y < fitH; ++y) {
      const uint8_t* srcRow = scaledBytes.data() + static_cast<size_t>(y) * fitStride;
      uint8_t* dstRow = out.data.data() + static_cast<size_t>(offsetY + y) * dstStride + static_cast<size_t>(offsetX) * 4u;
      std::memcpy(dstRow, srcRow, fitStride);
    }
  }
  return true;
}

/** 将像素缓冲区编码为 PNG 并返回纯 Base64 字符串（严格校验 PNG 签名与大小边界） */
inline bool EncodePixelBufferToPngBase64(
  IWICImagingFactory* wicFactory,
  const PixelBuffer& rawBuf,
  int targetSize,
  std::string& outBase64
) {
  if (!wicFactory || !HasAnyOpaqueOrSemiOpaquePixel(rawBuf)) {
    return false;
  }

  PixelBuffer prepared;
  if (!ScaleAndFitPixelBuffer(wicFactory, rawBuf, targetSize, prepared)) {
    return false;
  }
  UnpremultiplyInPlace(prepared);
  if (!HasAnyOpaqueOrSemiOpaquePixel(prepared)) {
    return false;
  }

  ScopedComPtr<IStream> stream;
  HRESULT hr = CreateStreamOnHGlobal(nullptr, TRUE, stream.put());
  if (FAILED(hr) || !stream) return false;

  ScopedComPtr<IWICBitmapEncoder> encoder;
  hr = wicFactory->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.put());
  if (FAILED(hr) || !encoder) return false;

  hr = encoder->Initialize(stream.get(), WICBitmapEncoderNoCache);
  if (FAILED(hr)) return false;

  ScopedComPtr<IWICBitmapFrameEncode> frame;
  hr = encoder->CreateNewFrame(frame.put(), nullptr);
  if (FAILED(hr) || !frame) return false;

  hr = frame->Initialize(nullptr);
  if (FAILED(hr)) return false;

  const UINT width = static_cast<UINT>(prepared.width);
  const UINT height = static_cast<UINT>(prepared.height);
  hr = frame->SetSize(width, height);
  if (FAILED(hr)) return false;

  WICPixelFormatGUID pixelFormat = GUID_WICPixelFormat32bppBGRA;
  hr = frame->SetPixelFormat(&pixelFormat);
  if (FAILED(hr) || pixelFormat != GUID_WICPixelFormat32bppBGRA) return false;

  const UINT stride = width * 4u;
  const UINT totalSize = stride * height;
  hr = frame->WritePixels(height, stride, totalSize, prepared.data.data());
  if (FAILED(hr)) return false;

  hr = frame->Commit();
  if (FAILED(hr)) return false;

  hr = encoder->Commit();
  if (FAILED(hr)) return false;

  STATSTG stat{};
  hr = stream->Stat(&stat, STATFLAG_NONAME);
  if (FAILED(hr)) return false;

  const uint64_t pngSize64 = stat.cbSize.QuadPart;
  if (pngSize64 < kMinPngBytes || pngSize64 > kMaxPngBytes) {
    return false;
  }
  const size_t pngSize = static_cast<size_t>(pngSize64);

  HGLOBAL hGlobal = nullptr;
  hr = GetHGlobalFromStream(stream.get(), &hGlobal);
  if (FAILED(hr) || !hGlobal) return false;
  if (GlobalSize(hGlobal) < pngSize) return false;

  ScopedGlobalLock lock(hGlobal);
  if (!lock) return false;

  const auto* pngBytes = static_cast<const uint8_t*>(lock.data());
  static constexpr uint8_t kPngSignature[8] = {0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
  if (std::memcmp(pngBytes, kPngSignature, sizeof(kPngSignature)) != 0) {
    return false;
  }

  outBase64 = Base64Encode(pngBytes, pngSize);
  return !outBase64.empty();
}

/** 读取 HBITMAP 为 32bpp top-down 原始像素（不做 Alpha 语义修补） */
inline bool ReadBitmap32TopDown(HBITMAP hbm, int& outW, int& outH, std::vector<uint8_t>& outPixels) {
  if (!hbm) return false;
  BITMAP bm{};
  if (GetObjectW(hbm, sizeof(bm), &bm) == 0) return false;
  if (bm.bmWidth <= 0 || bm.bmHeight <= 0 || bm.bmWidth > kMaxDecodeDimension || bm.bmHeight > kMaxDecodeDimension) {
    return false;
  }

  ScopedScreenDC hdc;
  if (!hdc) return false;

  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = bm.bmWidth;
  bmi.bmiHeader.biHeight = -bm.bmHeight; // top-down DIB
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;

  const size_t byteCount = static_cast<size_t>(bm.bmWidth) * static_cast<size_t>(bm.bmHeight) * 4u;
  outPixels.assign(byteCount, 0);
  int lines = GetDIBits(
    hdc.get(),
    hbm,
    0,
    static_cast<UINT>(bm.bmHeight),
    outPixels.data(),
    &bmi,
    DIB_RGB_COLORS
  );
  if (lines == 0) {
    outPixels.clear();
    return false;
  }

  outW = bm.bmWidth;
  outH = bm.bmHeight;
  return true;
}

/** 将 HBITMAP 转换为 32bpp 像素缓冲区并做全透明坏图拦截与 Alpha 修补 */
inline bool HBitmapToPixelBuffer(HBITMAP hbm, bool assumePremultiplied, PixelBuffer& out) {
  int width = 0;
  int height = 0;
  std::vector<uint8_t> pixels;
  if (!ReadBitmap32TopDown(hbm, width, height, pixels)) {
    return false;
  }

  bool anyNonZeroAlpha = false;
  bool anyNonZeroRgb = false;
  const size_t totalBytes = pixels.size();
  for (size_t i = 0; i + 3 < totalBytes; i += 4) {
    if (pixels[i + 3] > 0) {
      anyNonZeroAlpha = true;
    }
    if (pixels[i] > 0 || pixels[i + 1] > 0 || pixels[i + 2] > 0) {
      anyNonZeroRgb = true;
    }
    if (anyNonZeroAlpha && anyNonZeroRgb) {
      break;
    }
  }

  // 全透明空图直接判无效
  if (!anyNonZeroAlpha && !anyNonZeroRgb) {
    return false;
  }

  out.width = width;
  out.height = height;
  if (!anyNonZeroAlpha) {
    // 旧 GDI 位图无 Alpha 通道，将全部像素 Alpha 补齐为 255
    for (size_t i = 3; i < totalBytes; i += 4) {
      pixels[i] = 255;
    }
    out.premultiplied = false;
  } else {
    out.premultiplied = assumePremultiplied;
  }
  out.data = std::move(pixels);
  return true;
}

/** 将 HICON 转换为 32bpp straight BGRA 像素缓冲区（精准还原 hbmColor/hbmMask 透明通道） */
inline bool HIconToPixelBuffer(HICON hIcon, PixelBuffer& out) {
  if (!hIcon) return false;
  ICONINFO ii{};
  if (!GetIconInfo(hIcon, &ii)) {
    return false;
  }
  ScopedHBitmap colorGuard(ii.hbmColor);
  ScopedHBitmap maskGuard(ii.hbmMask);

  if (colorGuard) {
    int colorW = 0;
    int colorH = 0;
    std::vector<uint8_t> colorPixels;
    if (!ReadBitmap32TopDown(colorGuard.get(), colorW, colorH, colorPixels)) {
      return false;
    }

    bool anyColorAlpha = false;
    bool anyColorRgb = false;
    for (size_t i = 0; i + 3 < colorPixels.size(); i += 4) {
      if (colorPixels[i + 3] > 0) anyColorAlpha = true;
      if (colorPixels[i] > 0 || colorPixels[i + 1] > 0 || colorPixels[i + 2] > 0) anyColorRgb = true;
      if (anyColorAlpha && anyColorRgb) break;
    }

    if (!anyColorAlpha) {
      bool appliedMask = false;
      if (maskGuard) {
        int maskW = 0;
        int maskH = 0;
        std::vector<uint8_t> maskPixels;
        if (ReadBitmap32TopDown(maskGuard.get(), maskW, maskH, maskPixels) &&
            maskW == colorW && maskH >= colorH) {
          const size_t pixelCount = static_cast<size_t>(colorW) * static_cast<size_t>(colorH);
          for (size_t p = 0; p < pixelCount; ++p) {
            const size_t idx = p * 4u;
            // mask 为黑色（RGB 全 0）表示不透明，非 0（白色）表示透明
            const bool isTransparent = (maskPixels[idx] != 0 || maskPixels[idx + 1] != 0 || maskPixels[idx + 2] != 0);
            if (isTransparent) {
              colorPixels[idx] = 0;
              colorPixels[idx + 1] = 0;
              colorPixels[idx + 2] = 0;
              colorPixels[idx + 3] = 0;
            } else {
              colorPixels[idx + 3] = 255;
            }
          }
          appliedMask = true;
        }
      }
      if (!appliedMask) {
        if (!anyColorRgb) return false;
        for (size_t i = 3; i < colorPixels.size(); i += 4) {
          colorPixels[i] = 255;
        }
      }
    }

    out.width = colorW;
    out.height = colorH;
    out.premultiplied = false;
    out.data = std::move(colorPixels);
    return HasAnyOpaqueOrSemiOpaquePixel(out);
  }

  // 单色图标兜底（仅存在 hbmMask，上半为 AND 掩码，下半为 XOR 图像）
  if (maskGuard) {
    int maskW = 0;
    int maskH = 0;
    std::vector<uint8_t> maskPixels;
    if (!ReadBitmap32TopDown(maskGuard.get(), maskW, maskH, maskPixels)) {
      return false;
    }
    const int iconH = maskH / 2;
    if (maskW <= 0 || iconH <= 0) {
      return false;
    }

    const size_t rowBytes = static_cast<size_t>(maskW) * 4u;
    std::vector<uint8_t> pixels(rowBytes * static_cast<size_t>(iconH), 0);
    for (int y = 0; y < iconH; ++y) {
      const size_t andRowOffset = static_cast<size_t>(y) * rowBytes;
      const size_t xorRowOffset = static_cast<size_t>(y + iconH) * rowBytes;
      const size_t dstRowOffset = static_cast<size_t>(y) * rowBytes;
      for (int x = 0; x < maskW; ++x) {
        const size_t col = static_cast<size_t>(x) * 4u;
        const bool isTransparent = (maskPixels[andRowOffset + col] != 0 ||
                                    maskPixels[andRowOffset + col + 1] != 0 ||
                                    maskPixels[andRowOffset + col + 2] != 0);
        if (!isTransparent) {
          pixels[dstRowOffset + col] = maskPixels[xorRowOffset + col];
          pixels[dstRowOffset + col + 1] = maskPixels[xorRowOffset + col + 1];
          pixels[dstRowOffset + col + 2] = maskPixels[xorRowOffset + col + 2];
          pixels[dstRowOffset + col + 3] = 255;
        }
      }
    }

    out.width = maskW;
    out.height = iconH;
    out.premultiplied = false;
    out.data = std::move(pixels);
    return HasAnyOpaqueOrSemiOpaquePixel(out);
  }

  return false;
}

/** 通过 PrivateExtractIconsW 从 PE/ICO 提取指定索引的无小箭头高清图标 */
inline bool ExtractViaPrivateExtractIcons(
  IWICImagingFactory* wicFactory,
  const std::wstring& path,
  int iconIndex,
  int targetSize,
  std::string& outBase64
) {
  if (path.empty()) return false;
  ScopedHIcon hIcon;
  UINT iconId = 0;
  UINT extracted = PrivateExtractIconsW(
    path.c_str(),
    iconIndex,
    targetSize,
    targetSize,
    hIcon.put(),
    &iconId,
    1,
    LR_DEFAULTCOLOR
  );
  if (extracted == 0 || extracted == 0xFFFFFFFFu || !hIcon) {
    return false;
  }

  PixelBuffer buf;
  if (!HIconToPixelBuffer(hIcon.get(), buf)) {
    return false;
  }
  return EncodePixelBufferToPngBase64(wicFactory, buf, targetSize, outBase64);
}

/** 通过 WIC 直接解码静态图片或 ICO 文件（多帧时择优选择最接近且 >= targetSize 的帧） */
inline bool ExtractViaWicFile(
  IWICImagingFactory* wicFactory,
  const std::wstring& path,
  int targetSize,
  std::string& outBase64
) {
  if (!wicFactory || path.empty()) return false;

  ScopedComPtr<IWICBitmapDecoder> decoder;
  HRESULT hr = wicFactory->CreateDecoderFromFilename(
    path.c_str(),
    nullptr,
    GENERIC_READ,
    WICDecodeMetadataCacheOnDemand,
    decoder.put()
  );
  if (FAILED(hr) || !decoder) return false;

  UINT frameCount = 0;
  if (FAILED(decoder->GetFrameCount(&frameCount)) || frameCount == 0) {
    return false;
  }

  // 选择最适合目标尺寸的帧（优先 >= targetSize 且最接近的帧，其次选最大帧）
  UINT bestFrameIndex = 0;
  int bestScore = std::numeric_limits<int>::max();
  bool foundAtLeastTarget = false;
  UINT maxDimFound = 0;

  for (UINT i = 0; i < frameCount; ++i) {
    ScopedComPtr<IWICBitmapFrameDecode> probe;
    if (FAILED(decoder->GetFrame(i, probe.put())) || !probe) continue;
    UINT fw = 0;
    UINT fh = 0;
    if (FAILED(probe->GetSize(&fw, &fh)) || fw == 0 || fh == 0) continue;
    const UINT dim = std::max(fw, fh);
    if (dim >= static_cast<UINT>(targetSize)) {
      const int diff = static_cast<int>(dim) - targetSize;
      if (!foundAtLeastTarget || diff < bestScore) {
        foundAtLeastTarget = true;
        bestScore = diff;
        bestFrameIndex = i;
      }
    } else if (!foundAtLeastTarget && dim > maxDimFound) {
      maxDimFound = dim;
      bestFrameIndex = i;
    }
  }

  ScopedComPtr<IWICBitmapFrameDecode> frame;
  hr = decoder->GetFrame(bestFrameIndex, frame.put());
  if (FAILED(hr) || !frame) return false;

  UINT fw = 0;
  UINT fh = 0;
  if (FAILED(frame->GetSize(&fw, &fh)) || fw == 0 || fh == 0 ||
      fw > static_cast<UINT>(kMaxDecodeDimension) || fh > static_cast<UINT>(kMaxDecodeDimension)) {
    return false;
  }

  ScopedComPtr<IWICFormatConverter> converter;
  hr = wicFactory->CreateFormatConverter(converter.put());
  if (FAILED(hr) || !converter) return false;

  hr = converter->Initialize(
    frame.get(),
    GUID_WICPixelFormat32bppBGRA,
    WICBitmapDitherTypeNone,
    nullptr,
    0.0,
    WICBitmapPaletteTypeCustom
  );
  if (FAILED(hr)) return false;

  const UINT stride = fw * 4u;
  PixelBuffer buf;
  buf.width = static_cast<int>(fw);
  buf.height = static_cast<int>(fh);
  buf.premultiplied = false;
  buf.data.assign(static_cast<size_t>(stride) * static_cast<size_t>(fh), 0);

  hr = converter->CopyPixels(nullptr, stride, static_cast<UINT>(buf.data.size()), buf.data.data());
  if (FAILED(hr)) return false;

  return EncodePixelBufferToPngBase64(wicFactory, buf, targetSize, outBase64);
}

/** 通过 IShellItemImageFactory::GetImage 提取图标（支持 shell: 路径、UWP 与普通文件） */
inline bool ExtractViaShellItemImageFactory(
  IWICImagingFactory* wicFactory,
  const std::wstring& parsingName,
  int targetSize,
  std::string& outBase64
) {
  if (parsingName.empty()) return false;

  ScopedComPtr<IShellItemImageFactory> factory;
  HRESULT hr = SHCreateItemFromParsingName(
    parsingName.c_str(),
    nullptr,
    IID_PPV_ARGS(factory.put())
  );
  if (FAILED(hr) || !factory) return false;

  ScopedHBitmap hbm;
  SIZE reqSize{targetSize, targetSize};
  hr = factory->GetImage(reqSize, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK, hbm.put());
  if (FAILED(hr) || !hbm) return false;

  PixelBuffer buf;
  // IShellItemImageFactory 返回的 32bpp DIB 通常为预乘 Alpha（PBGRA）
  if (!HBitmapToPixelBuffer(hbm.get(), true, buf)) {
    return false;
  }
  return EncodePixelBufferToPngBase64(wicFactory, buf, targetSize, outBase64);
}

/** 通过 SHGetFileInfoW 兜底提取文件图标 */
inline bool ExtractViaShellFileInfo(
  IWICImagingFactory* wicFactory,
  const std::wstring& path,
  int targetSize,
  std::string& outBase64
) {
  if (path.empty()) return false;
  SHFILEINFOW sfi{};
  DWORD_PTR res = SHGetFileInfoW(
    path.c_str(),
    0,
    &sfi,
    static_cast<UINT>(sizeof(sfi)),
    SHGFI_ICON | SHGFI_LARGEICON
  );
  ScopedHIcon hIcon(sfi.hIcon);
  if (res == 0 || !hIcon) {
    return false;
  }

  PixelBuffer buf;
  if (!HIconToPixelBuffer(hIcon.get(), buf)) {
    return false;
  }
  return EncodePixelBufferToPngBase64(wicFactory, buf, targetSize, outBase64);
}

/** 情况 B：针对 .lnk 快捷方式的多级无小箭头提取状态机 */
inline bool ExtractLnkIcon(
  IWICImagingFactory* wicFactory,
  const std::wstring& lnkPath,
  int targetSize,
  std::string& outBase64
) {
  ScopedComPtr<IShellLinkW> shellLink;
  HRESULT hr = CoCreateInstance(
    CLSID_ShellLink,
    nullptr,
    CLSCTX_INPROC_SERVER,
    IID_PPV_ARGS(shellLink.put())
  );
  if (SUCCEEDED(hr) && shellLink) {
    ScopedComPtr<IPersistFile> persistFile;
    if (SUCCEEDED(shellLink->QueryInterface(IID_PPV_ARGS(persistFile.put()))) && persistFile) {
      if (SUCCEEDED(persistFile->Load(lnkPath.c_str(), STGM_READ))) {
        // 1) 优先读取自定义图标位置 GetIconLocation
        wchar_t iconLocBuf[1024] = {};
        int iconIndex = 0;
        if (SUCCEEDED(shellLink->GetIconLocation(iconLocBuf, static_cast<int>(std::size(iconLocBuf)), &iconIndex)) &&
            iconLocBuf[0] != L'\0') {
          std::wstring resolvedIconPath = ResolveExistingFilePath(iconLocBuf);
          if (!resolvedIconPath.empty()) {
            std::wstring ext = GetLowerExtension(resolvedIconPath);
            if (IsRasterImageExtension(ext)) {
              if (ExtractViaWicFile(wicFactory, resolvedIconPath, targetSize, outBase64)) {
                return true;
              }
            } else if (ext == L".ico") {
              if (ExtractViaPrivateExtractIcons(wicFactory, resolvedIconPath, iconIndex, targetSize, outBase64)) {
                return true;
              }
              if (ExtractViaWicFile(wicFactory, resolvedIconPath, targetSize, outBase64)) {
                return true;
              }
            } else if (IsExecutableIconContainer(ext)) {
              if (ExtractViaPrivateExtractIcons(wicFactory, resolvedIconPath, iconIndex, targetSize, outBase64)) {
                return true;
              }
            } else {
              // 其他图标载体先尝试 PrivateExtractIconsW，再尝试 WIC
              if (ExtractViaPrivateExtractIcons(wicFactory, resolvedIconPath, iconIndex, targetSize, outBase64)) {
                return true;
              }
              if (ExtractViaWicFile(wicFactory, resolvedIconPath, targetSize, outBase64)) {
                return true;
              }
            }
          }
        }

        // 2) 检查 UWP / 打包应用的 PKEY_AppUserModel_ID 属性
        ScopedComPtr<IPropertyStore> propStore;
        if (SUCCEEDED(shellLink->QueryInterface(IID_PPV_ARGS(propStore.put()))) && propStore) {
          ScopedPropVariant var;
          if (SUCCEEDED(propStore->GetValue(kPkeyAppUserModelId, var.put()))) {
            const PROPVARIANT& pv = var.get();
            if (pv.vt == VT_LPWSTR && pv.pwszVal != nullptr && pv.pwszVal[0] != L'\0') {
              std::wstring aumid = TrimWide(pv.pwszVal);
              if (!aumid.empty()) {
                std::wstring appsFolderTarget = L"shell:AppsFolder\\" + aumid;
                if (ExtractViaShellItemImageFactory(wicFactory, appsFolderTarget, targetSize, outBase64)) {
                  return true;
                }
              }
            }
          }
        }

        // 3) 读取目标可执行文件路径（过滤 0 字节 UWP AppExeLink 占位文件，避免白窗口通用图标）
        wchar_t targetPathBuf[1024] = {};
        if (SUCCEEDED(shellLink->GetPath(targetPathBuf, static_cast<int>(std::size(targetPathBuf)), nullptr, SLGP_RAWPATH)) &&
            targetPathBuf[0] != L'\0') {
          std::wstring expandedTarget = UnquoteWide(ExpandEnvStrings(targetPathBuf));
          if (NonEmptyRegularFileExists(expandedTarget)) {
            if (ExtractViaShellItemImageFactory(wicFactory, expandedTarget, targetSize, outBase64)) {
              return true;
            }
            if (ExtractViaPrivateExtractIcons(wicFactory, expandedTarget, 0, targetSize, outBase64)) {
              return true;
            }
          }
        }
      }
    }
  }

  // 4) 兜底：直接对 .lnk 本身调用 IShellItemImageFactory
  return ExtractViaShellItemImageFactory(wicFactory, lnkPath, targetSize, outBase64);
}

/** 单个目标图标提取入口（按 A -> B -> C 优先级状态机派发） */
inline bool ExtractSingleIconBase64(
  IWICImagingFactory* wicFactory,
  std::string_view rawTargetUtf8,
  int targetSize,
  std::string& outBase64
) {
  outBase64.clear();
  std::wstring rawWide = Utf8ToWide(rawTargetUtf8);
  if (rawWide.empty()) return false;

  std::wstring expanded = TrimWide(ExpandEnvStrings(rawWide));
  if (expanded.empty()) return false;

  // 情况 A：带 ",index" 资源索引语法（如 C:\Windows\System32\Taskmgr.exe,-30651 或 imageres.dll,-114）
  std::wstring resourcePath;
  int resourceIndex = 0;
  if (ParseResourceIndexLocation(expanded, resourcePath, resourceIndex)) {
    if (ExtractViaPrivateExtractIcons(wicFactory, resourcePath, resourceIndex, targetSize, outBase64)) {
      return true;
    }
    return false;
  }

  std::wstring cleaned = UnquoteWide(expanded);
  if (cleaned.empty()) return false;

  // 情况 B：.lnk 快捷方式文件
  if (!StartsWithCaseInsensitive(cleaned, L"shell:") &&
      GetLowerExtension(cleaned) == L".lnk" &&
      RegularFileExists(cleaned)) {
    return ExtractLnkIcon(wicFactory, cleaned, targetSize, outBase64);
  }

  // 情况 C：shell: 虚拟路径及普通 .exe / .msc / .cpl / 文件
  if (ExtractViaShellItemImageFactory(wicFactory, cleaned, targetSize, outBase64)) {
    return true;
  }

  // 若为本地文件或系统库裸名，继续回退 PrivateExtractIconsW 与 SHGetFileInfoW
  std::wstring fallbackPath = StartsWithCaseInsensitive(cleaned, L"shell:")
    ? std::wstring{}
    : ResolveExistingFilePath(cleaned);
  const std::wstring& effectivePath = fallbackPath.empty() ? cleaned : fallbackPath;

  if (!StartsWithCaseInsensitive(effectivePath, L"shell:")) {
    if (ExtractViaPrivateExtractIcons(wicFactory, effectivePath, 0, targetSize, outBase64)) {
      return true;
    }
    if (ExtractViaShellFileInfo(wicFactory, effectivePath, targetSize, outBase64)) {
      return true;
    }
  }

  return false;
}

} // namespace icon_detail

/** 批量图标提取子命令入口：icon */
inline int HandleIconSubcommand(const std::string& stdinPayload) {
  if (TrimUtf8(stdinPayload).empty()) {
    return EmitError("INVALID_PARAMS", "Request JSON payload is required");
  }

  JsonValue req;
  std::string parseErr;
  if (!JsonValue::Parse(stdinPayload, req, parseErr) || !req.is_object()) {
    return EmitError("INVALID_PARAMS", "Invalid JSON object payload: " + parseErr);
  }

  // 校验 targets 数组（1..128 项，非空字符串，<= 4096 字节，不含 '\0'）
  const JsonValue* targetsNode = req.find("targets");
  if (!targetsNode || !targetsNode->is_array()) {
    return EmitError("INVALID_PARAMS", "'targets' must be a non-empty array of strings");
  }
  const auto& targetItems = targetsNode->arr_val;
  if (targetItems.empty() || targetItems.size() > icon_detail::kMaxTargets) {
    return EmitError("INVALID_PARAMS", "'targets' length must be between 1 and 128");
  }

  std::vector<std::string> targets;
  targets.reserve(targetItems.size());
  for (const auto& item : targetItems) {
    if (!item.is_string()) {
      return EmitError("INVALID_PARAMS", "Each element in 'targets' must be a string");
    }
    const std::string& raw = item.str_val;
    if (raw.empty() || raw.size() > icon_detail::kMaxTargetLength) {
      return EmitError("INVALID_PARAMS", "Each target string must be non-empty and <= 4096 bytes");
    }
    if (raw.find('\0') != std::string::npos) {
      return EmitError("INVALID_PARAMS", "Target string must not contain NUL character");
    }
    targets.push_back(raw);
  }

  // 校验可选参数 size（默认 64，若提供必须为整数 16..128）
  int iconSize = icon_detail::kDefaultIconSize;
  const JsonValue* sizeNode = req.find("size");
  if (sizeNode != nullptr) {
    if (!sizeNode->is_number() || !sizeNode->is_integer) {
      return EmitError("INVALID_PARAMS", "'size' must be an integer between 16 and 128");
    }
    if (sizeNode->int_val < icon_detail::kMinIconSize || sizeNode->int_val > icon_detail::kMaxIconSize) {
      return EmitError("INVALID_PARAMS", "'size' must be between 16 and 128");
    }
    iconSize = static_cast<int>(sizeNode->int_val);
  }

  // 使用 STA 模式初始化 COM，确保 Shell 与 UWP 图标提取稳定工作
  ScopedComInit com(COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
  if (!com.ok()) {
    return EmitError("ICON_COM_INIT_FAILED", "Failed to initialize STA COM for icon extraction");
  }

  // 整批复用单个 IWICImagingFactory 实例
  icon_detail::ScopedComPtr<IWICImagingFactory> wicFactory;
  HRESULT wicHr = CoCreateInstance(
    CLSID_WICImagingFactory,
    nullptr,
    CLSCTX_INPROC_SERVER,
    IID_PPV_ARGS(wicFactory.put())
  );
  if (FAILED(wicHr) || !wicFactory) {
    return EmitError("ICON_WIC_INIT_FAILED", "Failed to create IWICImagingFactory");
  }

  JsonValue iconsObj = JsonValue::Object();
  std::unordered_set<std::string> processed;
  processed.reserve(targets.size());

  for (const std::string& rawTarget : targets) {
    if (!processed.insert(rawTarget).second) {
      continue;
    }
    std::string base64Png;
    if (icon_detail::ExtractSingleIconBase64(wicFactory.get(), rawTarget, iconSize, base64Png)) {
      iconsObj.set(rawTarget, JsonValue(base64Png));
    }
  }

  JsonValue out = JsonValue::Object();
  out.set("success", JsonValue(true));
  out.set("icons", iconsObj);
  WriteStdoutJson(out);
  return 0;
}

} // namespace ztools::winhelper
