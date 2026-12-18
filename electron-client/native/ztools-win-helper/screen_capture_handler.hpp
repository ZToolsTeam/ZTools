#pragma once

#include "win_utf8.hpp"

#include <d3d11.h>
#include <dxgi1_5.h>
#include <wincodec.h>
#include <icm.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <limits>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace ztools::winhelper {

namespace screen_capture_detail {

// 协议魔数与资源硬上限（防止异常载荷撑爆 IPC 内存）
constexpr char kFrameMagic[4] = { 'Z', 'C', 'A', 'P' };
constexpr uint32_t kMaxHeaderBytes = 1024 * 1024;          // 元数据头最大 1 MiB
constexpr uint64_t kMaxTotalPngBytes = 64ULL * 1024 * 1024; // 全部显示器 PNG 总计最大 64 MiB
constexpr int kMaxCaptureDimension = 16384;                 // 单边最大物理像素
constexpr int kAcquireRetries = 10;                         // DXGI 最多重试次数
constexpr int kSdrEarlyGdiTimeoutThreshold = 4;             // SDR 桌面静止连续超时达到该次数即早退走 GDI BitBlt
constexpr UINT kAcquireTimeoutMs = 50;

// Win11 24H2 (Build 26100+) DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO_2 兼容结构
// 显式定义结构体以兼容较旧 Windows SDK 头文件，不会引起编译失败
constexpr int kDisplayConfigGetAdvancedColorInfo2Type = 15;

struct ZToolsAdvancedColorInfo2 {
  DISPLAYCONFIG_DEVICE_INFO_HEADER header;
  UINT32 value;
  UINT32 activeColorMode;      // 0=SDR, 1=WCG(ACM), 2=HDR
  UINT32 colorEncoding;
  UINT32 bitsPerColorChannel;
};

/** 轻量 COM 智能指针，确保所有早退路径零接口泄漏 */
template <typename T>
class ScopedCom {
public:
  ScopedCom() = default;
  explicit ScopedCom(T* ptr) : ptr_(ptr) {}
  ~ScopedCom() { reset(); }

  ScopedCom(const ScopedCom&) = delete;
  ScopedCom& operator=(const ScopedCom&) = delete;

  ScopedCom(ScopedCom&& other) noexcept : ptr_(other.ptr_) { other.ptr_ = nullptr; }
  ScopedCom& operator=(ScopedCom&& other) noexcept {
    if (this != &other) {
      reset();
      ptr_ = other.ptr_;
      other.ptr_ = nullptr;
    }
    return *this;
  }

  void reset(T* next = nullptr) {
    if (ptr_) ptr_->Release();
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

/** 色彩模式枚举 */
enum class DisplayColorMode {
  Sdr = 0,
  Acm = 1,
  Hdr = 2
};

inline const char* ColorModeToString(DisplayColorMode mode) {
  switch (mode) {
    case DisplayColorMode::Hdr: return "hdr";
    case DisplayColorMode::Acm: return "acm";
    case DisplayColorMode::Sdr:
    default: return "sdr";
  }
}

struct DisplayColorState {
  DisplayColorMode mode = DisplayColorMode::Sdr;
  double sdrWhiteNits = 80.0;
};

struct MonitorRectInfo {
  std::wstring deviceName;
  RECT rcMonitor{};
  bool isPrimary = false;
};

struct CapturedDisplay {
  std::string deviceNameUtf8;
  RECT physicalBounds{};
  int pixelWidth = 0;
  int pixelHeight = 0;
  DisplayColorMode colorMode = DisplayColorMode::Sdr;
  double sdrWhiteNits = 80.0;
  bool iccConverted = false;
  std::string captureMethod;
  std::string diag;
  std::vector<uint8_t> pngBytes;
};

/** 启用 Per-Monitor V2 DPI 感知，确保 Win32 与 DXGI 返回真实物理坐标 */
inline void EnablePerMonitorDpiAwareness() {
  using SetProcessDpiAwarenessContextFn = BOOL(WINAPI*)(DPI_AWARENESS_CONTEXT);
  HMODULE user32 = GetModuleHandleW(L"user32.dll");
  if (user32) {
    auto fn = reinterpret_cast<SetProcessDpiAwarenessContextFn>(
      GetProcAddress(user32, "SetProcessDpiAwarenessContext")
    );
    if (fn && fn(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {
      return;
    }
  }
  SetProcessDPIAware();
}

/** 将 IEEE-754 binary16 (FP16) 解码为 float32（NaN/Inf 安全回退为 0） */
inline float DecodeFp16(uint16_t h) {
  const uint32_t sign = static_cast<uint32_t>(h & 0x8000u) << 16;
  const uint32_t exp = (h >> 10) & 0x1Fu;
  const uint32_t mant = h & 0x03FFu;

  uint32_t bits = 0;
  if (exp == 0) {
    if (mant == 0) {
      bits = sign;
    } else {
      // 次正规数归一化
      uint32_t m = mant;
      int32_t e = -14;
      while ((m & 0x0400u) == 0) {
        m <<= 1;
        --e;
      }
      m &= 0x03FFu;
      bits = sign | (static_cast<uint32_t>(e + 127) << 23) | (m << 13);
    }
  } else if (exp == 31) {
    // NaN / Inf 在色彩还原中安全归零
    return 0.0f;
  } else {
    bits = sign | ((exp + 112u) << 23) | (mant << 13);
  }

  float result = 0.0f;
  std::memcpy(&result, &bits, sizeof(result));
  return result;
}

/** 构建 65536 项 FP16 → float32 查表，显著加速 4K 整屏解码 */
inline const std::array<float, 65536>& GetFp16Lut() {
  static const std::array<float, 65536> lut = []() {
    std::array<float, 65536> table{};
    for (uint32_t i = 0; i < 65536; ++i) {
      table[i] = DecodeFp16(static_cast<uint16_t>(i));
    }
    return table;
  }();
  return lut;
}

/** 标准线性光 [0, 1] → sRGB OETF 伽马编码（精确浮点计算） */
inline uint8_t LinearToSrgbByteExact(float linear) {
  if (!std::isfinite(linear) || linear <= 0.0f) return 0;
  if (linear >= 1.0f) return 255;
  const float encoded = (linear <= 0.0031308f)
    ? (12.92f * linear)
    : (1.055f * std::pow(linear, 1.0f / 2.4f) - 0.055f);
  const int v = static_cast<int>(std::lround(encoded * 255.0f));
  return static_cast<uint8_t>(std::clamp(v, 0, 255));
}

/** 4096 项线性光 → sRGB 查表（位于 L1 缓存内，4K 帧仅耗时数毫秒） */
inline const std::array<uint8_t, 4097>& GetLinearToSrgbLut() {
  static const std::array<uint8_t, 4097> lut = []() {
    std::array<uint8_t, 4097> table{};
    for (size_t i = 0; i <= 4096; ++i) {
      const float linear = static_cast<float>(i) / 4096.0f;
      table[i] = LinearToSrgbByteExact(linear);
    }
    return table;
  }();
  return lut;
}

inline uint8_t LinearToSrgbByteFast(float linear, const std::array<uint8_t, 4097>& lut) {
  if (!std::isfinite(linear) || linear <= 0.0f) return 0;
  if (linear >= 1.0f) return 255;
  // 极暗部（接近线性段）走精确计算避免低亮度量化阶梯
  if (linear < 0.01f) {
    return LinearToSrgbByteExact(linear);
  }
  const size_t idx = static_cast<size_t>(linear * 4096.0f + 0.5f);
  return lut[idx <= 4096 ? idx : 4096];
}

/**
 * 将单个 scRGB 线性光像素（1.0 = 80 nits）按 SDR 白点还原并映射到标准 sRGB 8-bit：
 * - 普通 SDR 内容（归一化后 peak <= 1.0）1:1 严格无损直通，确保纯白=255、明黄零压暗；
 * - 真实 HDR 高光（peak > 1.0）保持色相比例缩放到峰值 1.0，并按超亮幅度做轻微自然滚白，避免单通道裁切偏色。
 */
inline void MapScRgbPixelToSrgb(
  float rLin,
  float gLin,
  float bLin,
  float invSdrScale,
  const std::array<uint8_t, 4097>& srgbLut,
  uint8_t& outB,
  uint8_t& outG,
  uint8_t& outR
) {
  float r = std::isfinite(rLin) ? std::max(0.0f, rLin * invSdrScale) : 0.0f;
  float g = std::isfinite(gLin) ? std::max(0.0f, gLin * invSdrScale) : 0.0f;
  float b = std::isfinite(bLin) ? std::max(0.0f, bLin * invSdrScale) : 0.0f;

  const float peak = std::max(r, std::max(g, b));
  if (peak > 1.0f) {
    const float invPeak = 1.0f / peak;
    r *= invPeak;
    g *= invPeak;
    b *= invPeak;
    // 超亮 HDR 高光轻微自然滚白（对 peak <= 1.0 的全部 SDR 内容零影响）
    const float excess = peak - 1.0f;
    const float desat = excess / (excess + 3.0f);
    r = r + (1.0f - r) * desat;
    g = g + (1.0f - g) * desat;
    b = b + (1.0f - b) * desat;
  }

  outR = LinearToSrgbByteFast(r, srgbLut);
  outG = LinearToSrgbByteFast(g, srgbLut);
  outB = LinearToSrgbByteFast(b, srgbLut);
}

/** 查询所有活动显示器的色彩模式（HDR / Win11 ACM / SDR）与 SDR 内容亮度白点 */
inline std::unordered_map<std::wstring, DisplayColorState> QueryDisplayColorStates() {
  std::unordered_map<std::wstring, DisplayColorState> result;

  UINT32 pathCount = 0;
  UINT32 modeCount = 0;
  if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount) != ERROR_SUCCESS || pathCount == 0) {
    return result;
  }

  std::vector<DISPLAYCONFIG_PATH_INFO> paths(pathCount);
  std::vector<DISPLAYCONFIG_MODE_INFO> modes(modeCount);
  if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &pathCount, paths.data(), &modeCount, modes.data(), nullptr) != ERROR_SUCCESS) {
    return result;
  }
  paths.resize(pathCount);

  for (const auto& path : paths) {
    DISPLAYCONFIG_SOURCE_DEVICE_NAME sourceName{};
    sourceName.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
    sourceName.header.size = sizeof(sourceName);
    sourceName.header.adapterId = path.sourceInfo.adapterId;
    sourceName.header.id = path.sourceInfo.id;
    if (DisplayConfigGetDeviceInfo(&sourceName.header) != ERROR_SUCCESS) {
      continue;
    }

    std::wstring devName = ToUpperAscii(std::wstring(sourceName.viewGdiDeviceName));
    if (devName.empty()) continue;

    DisplayColorState state{};

    // 1. 优先尝试 Win11 24H2+ ADVANCED_COLOR_INFO_2，准确区分 HDR / ACM / SDR
    ZToolsAdvancedColorInfo2 colorInfo2{};
    colorInfo2.header.type = static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(kDisplayConfigGetAdvancedColorInfo2Type);
    colorInfo2.header.size = sizeof(colorInfo2);
    colorInfo2.header.adapterId = path.targetInfo.adapterId;
    colorInfo2.header.id = path.targetInfo.id;

    if (DisplayConfigGetDeviceInfo(&colorInfo2.header) == ERROR_SUCCESS) {
      if (colorInfo2.activeColorMode == 2) {
        state.mode = DisplayColorMode::Hdr;
      } else if (colorInfo2.activeColorMode == 1) {
        state.mode = DisplayColorMode::Acm;
      } else {
        state.mode = DisplayColorMode::Sdr;
      }
    } else {
      // 2. 回退至 Win10 / Win11 23H2 标准 ADVANCED_COLOR_INFO
      DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO colorInfo{};
      colorInfo.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO;
      colorInfo.header.size = sizeof(colorInfo);
      colorInfo.header.adapterId = path.targetInfo.adapterId;
      colorInfo.header.id = path.targetInfo.id;
      if (DisplayConfigGetDeviceInfo(&colorInfo.header) == ERROR_SUCCESS) {
        if (colorInfo.advancedColorEnabled) {
          state.mode = colorInfo.wideColorEnforced ? DisplayColorMode::Acm : DisplayColorMode::Hdr;
        }
      }
    }

    // 3. 读取 SDR 内容白点亮度（nits），用于 HDR 下精确还原 SDR 区域亮度
    if (state.mode == DisplayColorMode::Hdr || state.mode == DisplayColorMode::Acm) {
      DISPLAYCONFIG_SDR_WHITE_LEVEL whiteLevel{};
      whiteLevel.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL;
      whiteLevel.header.size = sizeof(whiteLevel);
      whiteLevel.header.adapterId = path.targetInfo.adapterId;
      whiteLevel.header.id = path.targetInfo.id;
      if (DisplayConfigGetDeviceInfo(&whiteLevel.header) == ERROR_SUCCESS && whiteLevel.SDRWhiteLevel > 0) {
        const double nits = (static_cast<double>(whiteLevel.SDRWhiteLevel) * 80.0) / 1000.0;
        if (std::isfinite(nits) && nits >= 80.0 && nits <= 1000.0) {
          state.sdrWhiteNits = nits;
        }
      }
    }

    result[devName] = state;
  }

  return result;
}

/** 枚举全部 Win32 物理活动显示器 */
inline std::vector<MonitorRectInfo> EnumerateMonitors() {
  std::vector<MonitorRectInfo> monitors;
  auto callback = [](HMONITOR hMonitor, HDC, LPRECT, LPARAM lParam) -> BOOL {
    auto* list = reinterpret_cast<std::vector<MonitorRectInfo>*>(lParam);
    MONITORINFOEXW info{};
    info.cbSize = sizeof(info);
    if (GetMonitorInfoW(hMonitor, &info)) {
      MonitorRectInfo item;
      item.deviceName = info.szDevice;
      item.rcMonitor = info.rcMonitor;
      item.isPrimary = (info.dwFlags & MONITORINFOF_PRIMARY) != 0;
      list->push_back(std::move(item));
    }
    return TRUE;
  };
  EnumDisplayMonitors(nullptr, nullptr, callback, reinterpret_cast<LPARAM>(&monitors));
  return monitors;
}

/** 按 DXGI 旋转方向映射源像素坐标到桌面正向坐标 */
inline void MapRotatedCoord(
  int dstX,
  int dstY,
  int dstW,
  int dstH,
  DXGI_MODE_ROTATION rotation,
  int& srcX,
  int& srcY
) {
  switch (rotation) {
    case DXGI_MODE_ROTATION_ROTATE90:
      srcX = dstY;
      srcY = dstW - 1 - dstX;
      break;
    case DXGI_MODE_ROTATION_ROTATE180:
      srcX = dstW - 1 - dstX;
      srcY = dstH - 1 - dstY;
      break;
    case DXGI_MODE_ROTATION_ROTATE270:
      srcX = dstH - 1 - dstY;
      srcY = dstX;
      break;
    case DXGI_MODE_ROTATION_IDENTITY:
    case DXGI_MODE_ROTATION_UNSPECIFIED:
    default:
      srcX = dstX;
      srcY = dstY;
      break;
  }
}

/** 判断两个文件名尾部是否为同一标准 sRGB 配置文件 */
inline bool IsStandardSrgbProfilePath(const std::wstring& profilePath, const std::wstring& standardSrgbPath) {
  if (profilePath.empty()) return true;
  if (!standardSrgbPath.empty() && _wcsicmp(profilePath.c_str(), standardSrgbPath.c_str()) == 0) {
    return true;
  }
  const size_t slash = profilePath.find_last_of(L"\\/");
  const std::wstring fileName = (slash == std::wstring::npos) ? profilePath : profilePath.substr(slash + 1);
  return _wcsicmp(fileName.c_str(), L"sRGB Color Space Profile.icm") == 0
      || _wcsicmp(fileName.c_str(), L"sRGB.icm") == 0
      || _wcsicmp(fileName.c_str(), L"sRGB.icc") == 0;
}

/**
 * 快速抽样检查 32bpp BGRA 缓冲是否全为黑像素 (R=0,G=0,B=0)。
 * 仅在所有抽样点均严格等于 0 时返回 true，避免误判深色壁纸/暗黑主题。
 */
inline bool IsImageAllBlackBgra(
  const std::vector<uint8_t>& bgraPixels,
  int width,
  int height,
  uint8_t* outMaxChannel = nullptr
) {
  if (outMaxChannel) *outMaxChannel = 0;
  if (width <= 0 || height <= 0) return true;
  const size_t pixelCount = static_cast<size_t>(width) * static_cast<size_t>(height);
  if (bgraPixels.size() < pixelCount * 4) return true;

  const size_t step = std::max<size_t>(1, pixelCount / 1024);
  uint8_t maxChan = 0;
  bool anyNonZero = false;
  for (size_t px = 0; px < pixelCount; px += step) {
    const size_t off = px * 4;
    const uint8_t b = bgraPixels[off + 0];
    const uint8_t g = bgraPixels[off + 1];
    const uint8_t r = bgraPixels[off + 2];
    const uint8_t localMax = std::max(b, std::max(g, r));
    if (localMax > maxChan) maxChan = localMax;
    if (localMax > 0) {
      anyNonZero = true;
      if (!outMaxChannel) return false;
    }
  }
  if (outMaxChannel) *outMaxChannel = maxChan;
  return !anyNonZero;
}

/**
 * 普通 SDR 模式下将显示器原生 ICC 色彩空间转换回标准 sRGB（使用 Windows 原生 mscms.dll）。
 * 若显示器未绑定自定义 ICC 或已为标准 sRGB，跳过转换并返回 false；
 * 若转换前后检测到非黑图像被意外黑化，立即回滚原始像素并返回 false。
 */
inline bool ConvertMonitorIccToSrgb(
  const std::wstring& deviceName,
  std::vector<uint8_t>& bgraPixels,
  int width,
  int height,
  std::string* outIccDiag = nullptr
) {
  if (outIccDiag) outIccDiag->clear();
  if (deviceName.empty() || width <= 0 || height <= 0) return false;
  const size_t expectedBytes = static_cast<size_t>(width) * static_cast<size_t>(height) * 4;
  if (bgraPixels.size() < expectedBytes) return false;

  HDC hdc = CreateDCW(L"DISPLAY", deviceName.c_str(), nullptr, nullptr);
  if (!hdc) return false;

  DWORD pathChars = 0;
  GetICMProfileW(hdc, &pathChars, nullptr);
  if (pathChars <= 1 || pathChars > 4096) {
    DeleteDC(hdc);
    return false;
  }
  std::wstring monitorIcc(pathChars, L'\0');
  if (!GetICMProfileW(hdc, &pathChars, monitorIcc.data())) {
    DeleteDC(hdc);
    return false;
  }
  DeleteDC(hdc);
  while (!monitorIcc.empty() && monitorIcc.back() == L'\0') monitorIcc.pop_back();

  DWORD srgbBytes = 0;
  GetStandardColorSpaceProfileW(nullptr, LCS_sRGB, nullptr, &srgbBytes);
  std::wstring srgbIcc;
  if (srgbBytes > sizeof(wchar_t) && srgbBytes <= 8192) {
    srgbIcc.resize(srgbBytes / sizeof(wchar_t), L'\0');
    if (GetStandardColorSpaceProfileW(nullptr, LCS_sRGB, srgbIcc.data(), &srgbBytes)) {
      while (!srgbIcc.empty() && srgbIcc.back() == L'\0') srgbIcc.pop_back();
    } else {
      srgbIcc.clear();
    }
  }

  if (IsStandardSrgbProfilePath(monitorIcc, srgbIcc) || srgbIcc.empty()) {
    if (outIccDiag) *outIccDiag = "standard_srgb";
    return false;
  }

  PROFILE srcProf{};
  srcProf.dwType = PROFILE_FILENAME;
  srcProf.pProfileData = const_cast<wchar_t*>(monitorIcc.c_str());
  srcProf.cbDataSize = static_cast<DWORD>((monitorIcc.size() + 1) * sizeof(wchar_t));

  PROFILE dstProf{};
  dstProf.dwType = PROFILE_FILENAME;
  dstProf.pProfileData = const_cast<wchar_t*>(srgbIcc.c_str());
  dstProf.cbDataSize = static_cast<DWORD>((srgbIcc.size() + 1) * sizeof(wchar_t));

  HPROFILE hSrc = OpenColorProfileW(&srcProf, PROFILE_READ, FILE_SHARE_READ, OPEN_EXISTING);
  if (!hSrc) {
    if (outIccDiag) *outIccDiag = "open_src_failed";
    return false;
  }
  HPROFILE hDst = OpenColorProfileW(&dstProf, PROFILE_READ, FILE_SHARE_READ, OPEN_EXISTING);
  if (!hDst) {
    CloseColorProfile(hSrc);
    if (outIccDiag) *outIccDiag = "open_dst_failed";
    return false;
  }

  HPROFILE profiles[2] = { hSrc, hDst };
  DWORD intent = INTENT_RELATIVE_COLORIMETRIC;
  HTRANSFORM hTransform = CreateMultiProfileTransform(
    profiles, 2, &intent, 1, BEST_MODE, INDEX_DONT_CARE
  );

  bool converted = false;
  if (hTransform) {
    const bool wasBlackBefore = IsImageAllBlackBgra(bgraPixels, width, height);
    std::vector<uint8_t> backup;
    if (!wasBlackBefore) {
      backup = bgraPixels;
    }
    const DWORD stride = static_cast<DWORD>(width) * 4;
    if (TranslateBitmapBits(
      hTransform,
      bgraPixels.data(),
      BM_xRGBQUADS,
      static_cast<DWORD>(width),
      static_cast<DWORD>(height),
      stride,
      bgraPixels.data(),
      BM_xRGBQUADS,
      stride,
      nullptr,
      0
    )) {
      // BM_xRGBQUADS 最高字节为未定义 padding，强制补回不透明 Alpha=255
      for (size_t i = 3; i < expectedBytes; i += 4) {
        bgraPixels[i] = 255;
      }
      if (!wasBlackBefore && IsImageAllBlackBgra(bgraPixels, width, height)) {
        // 防止异常 ICC 配置文件将非黑图像错误转换成全黑
        bgraPixels = std::move(backup);
        if (outIccDiag) *outIccDiag = "blackout_reverted";
      } else {
        converted = true;
        if (outIccDiag) *outIccDiag = "converted";
      }
    } else if (outIccDiag) {
      *outIccDiag = "translate_failed";
    }
    DeleteColorTransform(hTransform);
  } else if (outIccDiag) {
    *outIccDiag = "transform_create_failed";
  }

  CloseColorProfile(hDst);
  CloseColorProfile(hSrc);
  return converted;
}

/** 使用 WIC 将 32bpp BGRA sRGB 像素编码为标准 PNG 字节流（附带 sRGB chunk） */
inline bool EncodeBgraToSrgbPng(
  IWICImagingFactory* factory,
  const uint8_t* bgra,
  int width,
  int height,
  std::vector<uint8_t>& outPng
) {
  if (!factory || !bgra || width <= 0 || height <= 0) return false;
  if (width > kMaxCaptureDimension || height > kMaxCaptureDimension) return false;

  ScopedCom<IStream> stream;
  if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, stream.put())) || !stream) {
    return false;
  }

  ScopedCom<IWICBitmapEncoder> encoder;
  if (FAILED(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.put())) || !encoder) {
    return false;
  }
  if (FAILED(encoder->Initialize(stream.get(), WICBitmapEncoderNoCache))) {
    return false;
  }

  ScopedCom<IWICBitmapFrameEncode> frame;
  ScopedCom<IPropertyBag2> props;
  if (FAILED(encoder->CreateNewFrame(frame.put(), props.put())) || !frame) {
    return false;
  }
  if (FAILED(frame->Initialize(props.get()))) {
    return false;
  }
  if (FAILED(frame->SetSize(static_cast<UINT>(width), static_cast<UINT>(height)))) {
    return false;
  }

  WICPixelFormatGUID pixelFormat = GUID_WICPixelFormat32bppBGRA;
  if (FAILED(frame->SetPixelFormat(&pixelFormat))) {
    return false;
  }
  if (pixelFormat != GUID_WICPixelFormat32bppBGRA) {
    return false;
  }

  // 写入标准 PNG sRGB 色彩空间元数据（Relative Colorimetric = 1），避免跨应用二次色彩误判
  ScopedCom<IWICMetadataQueryWriter> metaWriter;
  if (SUCCEEDED(frame->GetMetadataQueryWriter(metaWriter.put())) && metaWriter) {
    PROPVARIANT intentVar;
    PropVariantInit(&intentVar);
    intentVar.vt = VT_UI1;
    intentVar.bVal = 1;
    (void)metaWriter->SetMetadataByName(L"/sRGB/RenderingIntent", &intentVar);
    PropVariantClear(&intentVar);
  }

  const UINT stride = static_cast<UINT>(width) * 4;
  const UINT bufferSize = stride * static_cast<UINT>(height);
  if (FAILED(frame->WritePixels(static_cast<UINT>(height), stride, bufferSize, const_cast<BYTE*>(bgra)))) {
    return false;
  }
  if (FAILED(frame->Commit())) return false;
  if (FAILED(encoder->Commit())) return false;

  HGLOBAL hGlobal = nullptr;
  if (FAILED(GetHGlobalFromStream(stream.get(), &hGlobal)) || !hGlobal) {
    return false;
  }
  const SIZE_T byteSize = GlobalSize(hGlobal);
  if (byteSize < 24 || byteSize > kMaxTotalPngBytes) {
    return false;
  }
  void* locked = GlobalLock(hGlobal);
  if (!locked) return false;
  outPng.resize(byteSize);
  std::memcpy(outPng.data(), locked, byteSize);
  GlobalUnlock(hGlobal);
  return true;
}

/** 对单块屏幕执行 GDI BitBlt 兜底抓屏（仅用于普通 SDR 屏幕 DXGI 不可用时） */
inline bool CaptureMonitorWithGdi(
  const RECT& rcMonitor,
  std::vector<uint8_t>& outBgra,
  int& outWidth,
  int& outHeight
) {
  const int width = rcMonitor.right - rcMonitor.left;
  const int height = rcMonitor.bottom - rcMonitor.top;
  if (width <= 0 || height <= 0 || width > kMaxCaptureDimension || height > kMaxCaptureDimension) {
    return false;
  }

  HDC screenDc = GetDC(nullptr);
  if (!screenDc) return false;
  HDC memDc = CreateCompatibleDC(screenDc);
  if (!memDc) {
    ReleaseDC(nullptr, screenDc);
    return false;
  }

  BITMAPINFO bmi{};
  bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bmi.bmiHeader.biWidth = width;
  bmi.bmiHeader.biHeight = -height;  // top-down
  bmi.bmiHeader.biPlanes = 1;
  bmi.bmiHeader.biBitCount = 32;
  bmi.bmiHeader.biCompression = BI_RGB;

  void* dibBits = nullptr;
  HBITMAP hBitmap = CreateDIBSection(screenDc, &bmi, DIB_RGB_COLORS, &dibBits, nullptr, 0);
  if (!hBitmap || !dibBits) {
    if (hBitmap) DeleteObject(hBitmap);
    DeleteDC(memDc);
    ReleaseDC(nullptr, screenDc);
    return false;
  }

  HGDIOBJ oldObj = SelectObject(memDc, hBitmap);
  const BOOL bltOk = BitBlt(
    memDc, 0, 0, width, height,
    screenDc, rcMonitor.left, rcMonitor.top,
    SRCCOPY | CAPTUREBLT
  );
  SelectObject(memDc, oldObj);

  bool ok = false;
  if (bltOk) {
    const size_t totalBytes = static_cast<size_t>(width) * static_cast<size_t>(height) * 4;
    outBgra.resize(totalBytes);
    std::memcpy(outBgra.data(), dibBits, totalBytes);
    for (size_t i = 3; i < totalBytes; i += 4) {
      outBgra[i] = 255;
    }
    outWidth = width;
    outHeight = height;
    ok = true;
  }

  DeleteObject(hBitmap);
  DeleteDC(memDc);
  ReleaseDC(nullptr, screenDc);
  return ok;
}

/** 将单张 D3D11 staging 纹理映射解码为标准 32bpp BGRA 像素 */
inline bool DecodeStagingTextureToBgra(
  ID3D11DeviceContext* context,
  ID3D11Texture2D* stagingTex,
  const DXGI_OUTPUT_DESC& outDesc,
  const DXGI_OUTDUPL_DESC& duplDesc,
  const DisplayColorState& colorState,
  std::vector<uint8_t>& outBgra,
  int& outWidth,
  int& outHeight,
  std::string& outCaptureMethod
) {
  if (!context || !stagingTex) return false;

  D3D11_TEXTURE2D_DESC texDesc{};
  stagingTex->GetDesc(&texDesc);
  const int srcW = static_cast<int>(texDesc.Width);
  const int srcH = static_cast<int>(texDesc.Height);
  if (srcW <= 0 || srcH <= 0 || srcW > kMaxCaptureDimension || srcH > kMaxCaptureDimension) {
    return false;
  }

  // 判定旋转：部分驱动返回的纹理已是桌面正向尺寸，仅在维度或旋转标志需要时旋正
  const int monW = outDesc.DesktopCoordinates.right - outDesc.DesktopCoordinates.left;
  const int monH = outDesc.DesktopCoordinates.bottom - outDesc.DesktopCoordinates.top;
  DXGI_MODE_ROTATION effectiveRotation = duplDesc.Rotation;
  if ((effectiveRotation == DXGI_MODE_ROTATION_ROTATE90 || effectiveRotation == DXGI_MODE_ROTATION_ROTATE270)
      && srcW == monW && srcH == monH) {
    effectiveRotation = DXGI_MODE_ROTATION_IDENTITY;
  }

  const bool swapped = (effectiveRotation == DXGI_MODE_ROTATION_ROTATE90 || effectiveRotation == DXGI_MODE_ROTATION_ROTATE270);
  const int dstW = swapped ? srcH : srcW;
  const int dstH = swapped ? srcW : srcH;

  D3D11_MAPPED_SUBRESOURCE mapped{};
  const HRESULT hr = context->Map(stagingTex, 0, D3D11_MAP_READ, 0, &mapped);
  if (FAILED(hr) || !mapped.pData) {
    return false;
  }

  outBgra.resize(static_cast<size_t>(dstW) * static_cast<size_t>(dstH) * 4);
  const uint8_t* srcBase = static_cast<const uint8_t*>(mapped.pData);
  bool decoded = false;

  if (texDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT) {
    const auto& fp16Lut = GetFp16Lut();
    const auto& srgbLut = GetLinearToSrgbLut();
    const double sdrScale = std::clamp(colorState.sdrWhiteNits / 80.0, 1.0, 12.5);
    const float invSdrScale = static_cast<float>(1.0 / sdrScale);

    if (effectiveRotation == DXGI_MODE_ROTATION_IDENTITY || effectiveRotation == DXGI_MODE_ROTATION_UNSPECIFIED) {
      for (int y = 0; y < dstH; ++y) {
        const uint16_t* rowSrc = reinterpret_cast<const uint16_t*>(srcBase + static_cast<size_t>(y) * mapped.RowPitch);
        uint8_t* rowDst = outBgra.data() + static_cast<size_t>(y) * static_cast<size_t>(dstW) * 4;
        for (int x = 0; x < dstW; ++x) {
          const float rLin = fp16Lut[rowSrc[x * 4 + 0]];
          const float gLin = fp16Lut[rowSrc[x * 4 + 1]];
          const float bLin = fp16Lut[rowSrc[x * 4 + 2]];
          MapScRgbPixelToSrgb(
            rLin, gLin, bLin, invSdrScale, srgbLut,
            rowDst[x * 4 + 0], rowDst[x * 4 + 1], rowDst[x * 4 + 2]
          );
          rowDst[x * 4 + 3] = 255;
        }
      }
    } else {
      for (int y = 0; y < dstH; ++y) {
        uint8_t* rowDst = outBgra.data() + static_cast<size_t>(y) * static_cast<size_t>(dstW) * 4;
        for (int x = 0; x < dstW; ++x) {
          int sx = 0, sy = 0;
          MapRotatedCoord(x, y, dstW, dstH, effectiveRotation, sx, sy);
          const uint16_t* px = reinterpret_cast<const uint16_t*>(
            srcBase + static_cast<size_t>(sy) * mapped.RowPitch + static_cast<size_t>(sx) * 8
          );
          MapScRgbPixelToSrgb(
            fp16Lut[px[0]], fp16Lut[px[1]], fp16Lut[px[2]], invSdrScale, srgbLut,
            rowDst[x * 4 + 0], rowDst[x * 4 + 1], rowDst[x * 4 + 2]
          );
          rowDst[x * 4 + 3] = 255;
        }
      }
    }
    outCaptureMethod = "dxgi-fp16";
    decoded = true;
  } else if (texDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM || texDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB) {
    if (effectiveRotation == DXGI_MODE_ROTATION_IDENTITY || effectiveRotation == DXGI_MODE_ROTATION_UNSPECIFIED) {
      for (int y = 0; y < dstH; ++y) {
        const uint8_t* rowSrc = srcBase + static_cast<size_t>(y) * mapped.RowPitch;
        uint8_t* rowDst = outBgra.data() + static_cast<size_t>(y) * static_cast<size_t>(dstW) * 4;
        std::memcpy(rowDst, rowSrc, static_cast<size_t>(dstW) * 4);
        for (int x = 0; x < dstW; ++x) {
          rowDst[x * 4 + 3] = 255;
        }
      }
    } else {
      for (int y = 0; y < dstH; ++y) {
        uint8_t* rowDst = outBgra.data() + static_cast<size_t>(y) * static_cast<size_t>(dstW) * 4;
        for (int x = 0; x < dstW; ++x) {
          int sx = 0, sy = 0;
          MapRotatedCoord(x, y, dstW, dstH, effectiveRotation, sx, sy);
          const uint8_t* px = srcBase + static_cast<size_t>(sy) * mapped.RowPitch + static_cast<size_t>(sx) * 4;
          rowDst[x * 4 + 0] = px[0];
          rowDst[x * 4 + 1] = px[1];
          rowDst[x * 4 + 2] = px[2];
          rowDst[x * 4 + 3] = 255;
        }
      }
    }
    outCaptureMethod = "dxgi-bgra8";
    decoded = true;
  } else if (texDesc.Format == DXGI_FORMAT_R10G10B10A2_UNORM) {
    for (int y = 0; y < dstH; ++y) {
      uint8_t* rowDst = outBgra.data() + static_cast<size_t>(y) * static_cast<size_t>(dstW) * 4;
      for (int x = 0; x < dstW; ++x) {
        int sx = x, sy = y;
        if (effectiveRotation != DXGI_MODE_ROTATION_IDENTITY && effectiveRotation != DXGI_MODE_ROTATION_UNSPECIFIED) {
          MapRotatedCoord(x, y, dstW, dstH, effectiveRotation, sx, sy);
        }
        const uint32_t packed = *reinterpret_cast<const uint32_t*>(
          srcBase + static_cast<size_t>(sy) * mapped.RowPitch + static_cast<size_t>(sx) * 4
        );
        const uint32_t r10 = packed & 0x3FFu;
        const uint32_t g10 = (packed >> 10) & 0x3FFu;
        const uint32_t b10 = (packed >> 20) & 0x3FFu;
        rowDst[x * 4 + 0] = static_cast<uint8_t>((b10 * 255u + 511u) / 1023u);
        rowDst[x * 4 + 1] = static_cast<uint8_t>((g10 * 255u + 511u) / 1023u);
        rowDst[x * 4 + 2] = static_cast<uint8_t>((r10 * 255u + 511u) / 1023u);
        rowDst[x * 4 + 3] = 255;
      }
    }
    outCaptureMethod = "dxgi-rgb10a2";
    decoded = true;
  }

  context->Unmap(stagingTex, 0);
  if (!decoded) {
    outBgra.clear();
    return false;
  }

  outWidth = dstW;
  outHeight = dstH;
  return true;
}

/**
 * 通过 DXGI DuplicateOutput1 抓取单个显示器（支持 HDR/ACM FP16 scRGB 与 SDR BGRA8）。
 * 严格拒绝未呈现任何桌面画面的 DXGI 初始化空黑帧（LastPresentTime == 0 && AccumulatedFrames == 0），
 * 并对解码帧执行快速像素抽样防黑校验；SDR 屏幕遇到无桌面更新或可疑全黑帧时早退交由 GDI BitBlt 兜底。
 */
inline bool CaptureOutputWithDxgi(
  IDXGIAdapter1* adapter,
  IDXGIOutput* output,
  const DXGI_OUTPUT_DESC& outDesc,
  const DisplayColorState& colorState,
  std::vector<uint8_t>& outBgra,
  int& outWidth,
  int& outHeight,
  std::string& outCaptureMethod,
  std::string& outDiag
) {
  if (!adapter || !output) {
    outDiag = "null adapter/output";
    return false;
  }

  std::string adapterName = "unknown";
  DXGI_ADAPTER_DESC1 adapterDesc{};
  if (SUCCEEDED(adapter->GetDesc1(&adapterDesc))) {
    adapterName = WideToUtf8(adapterDesc.Description);
  }

  auto fmtHr = [](const char* stage, HRESULT code) -> std::string {
    char buf[96];
    snprintf(buf, sizeof(buf), "%s(hr=0x%08lX)", stage, static_cast<unsigned long>(code));
    return std::string(buf);
  };

  const D3D_FEATURE_LEVEL featureLevels[] = {
    D3D_FEATURE_LEVEL_11_1,
    D3D_FEATURE_LEVEL_11_0,
    D3D_FEATURE_LEVEL_10_1,
    D3D_FEATURE_LEVEL_10_0
  };
  ScopedCom<ID3D11Device> device;
  ScopedCom<ID3D11DeviceContext> context;
  D3D_FEATURE_LEVEL actualLevel = D3D_FEATURE_LEVEL_11_0;

  HRESULT hr = D3D11CreateDevice(
    adapter,
    D3D_DRIVER_TYPE_UNKNOWN,
    nullptr,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    featureLevels,
    static_cast<UINT>(std::size(featureLevels)),
    D3D11_SDK_VERSION,
    device.put(),
    &actualLevel,
    context.put()
  );
  if (FAILED(hr) || !device || !context) {
    outDiag = fmtHr("D3D11CreateDevice", hr) + " adapter=" + adapterName;
    return false;
  }

  ScopedCom<IDXGIOutputDuplication> dupl;
  ScopedCom<IDXGIOutput5> output5;
  const bool wantFp16 = (colorState.mode == DisplayColorMode::Hdr || colorState.mode == DisplayColorMode::Acm);
  if (SUCCEEDED(output->QueryInterface(__uuidof(IDXGIOutput5), output5.put_void())) && output5) {
    const DXGI_FORMAT hdrFormats[] = {
      DXGI_FORMAT_R16G16B16A16_FLOAT,
      DXGI_FORMAT_B8G8R8A8_UNORM
    };
    const DXGI_FORMAT sdrFormats[] = {
      DXGI_FORMAT_B8G8R8A8_UNORM
    };
    hr = output5->DuplicateOutput1(
      device.get(),
      0,
      wantFp16 ? static_cast<UINT>(std::size(hdrFormats)) : static_cast<UINT>(std::size(sdrFormats)),
      wantFp16 ? hdrFormats : sdrFormats,
      dupl.put()
    );
    if (FAILED(hr)) {
      outDiag = fmtHr("DuplicateOutput1", hr) + " adapter=" + adapterName;
    }
  } else {
    ScopedCom<IDXGIOutput1> output1;
    if (SUCCEEDED(output->QueryInterface(__uuidof(IDXGIOutput1), output1.put_void())) && output1) {
      hr = output1->DuplicateOutput(device.get(), dupl.put());
      if (FAILED(hr)) {
        outDiag = fmtHr("DuplicateOutput", hr) + " adapter=" + adapterName;
      }
    }
  }
  if (FAILED(hr) || !dupl) {
    if (outDiag.empty()) outDiag = fmtHr("DuplicateOutputInit", hr) + " adapter=" + adapterName;
    return false;
  }

  DXGI_OUTDUPL_DESC duplDesc{};
  dupl->GetDesc(&duplDesc);

  int attempts = 0;
  int timeouts = 0;
  int emptyFrames = 0;
  int blackPresentFrames = 0;
  int64_t lastPresentTime = 0;
  UINT lastAccFrames = 0;
  HRESULT lastAcquireHr = S_OK;
  bool frameAcquired = false;
  std::vector<uint8_t> blackFallbackBgra;
  int blackFallbackW = 0;
  int blackFallbackH = 0;
  std::string blackFallbackMethod;

  auto buildLoopSummary = [&](const char* status) -> std::string {
    char buf[512];
    snprintf(
      buf,
      sizeof(buf),
      "%s(adapter=%s,wantFp16=%d,attempts=%d,timeouts=%d,empty=%d,blackPresent=%d,present=%lld,acc=%u,lastHr=0x%08lX)",
      status,
      adapterName.c_str(),
      wantFp16 ? 1 : 0,
      attempts,
      timeouts,
      emptyFrames,
      blackPresentFrames,
      static_cast<long long>(lastPresentTime),
      lastAccFrames,
      static_cast<unsigned long>(lastAcquireHr)
    );
    return std::string(buf);
  };

  for (int attempt = 0; attempt < kAcquireRetries; ++attempt) {
    attempts = attempt + 1;
    DXGI_OUTDUPL_FRAME_INFO frameInfo{};
    ScopedCom<IDXGIResource> desktopResource;
    hr = dupl->AcquireNextFrame(kAcquireTimeoutMs, &frameInfo, desktopResource.put());
    lastAcquireHr = hr;
    if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
      ++timeouts;
      // SDR 静止桌面下（例如开启 PSR 面板自刷新），DXGI 不会主动重投递帧；早退交由 GDI BitBlt 极速抓取
      if (!wantFp16 && timeouts >= kSdrEarlyGdiTimeoutThreshold && blackPresentFrames == 0) {
        outDiag = buildLoopSummary("DxgiTimeoutEarlyGdi");
        return false;
      }
      continue;
    }
    if (FAILED(hr)) {
      outDiag = buildLoopSummary(fmtHr("AcquireNextFrame", hr).c_str());
      return false;
    }

    lastPresentTime = frameInfo.LastPresentTime.QuadPart;
    lastAccFrames = frameInfo.AccumulatedFrames;
    const bool hasDesktopImage = (frameInfo.LastPresentTime.QuadPart != 0)
                              || (frameInfo.AccumulatedFrames > 0);
    if (!hasDesktopImage || !desktopResource) {
      ++emptyFrames;
      dupl->ReleaseFrame();
      // SDR 下连续收到空帧说明桌面尚无有效渲染帧提交，早退走 GDI 避免把初始化空表面当有效帧
      if (!wantFp16 && emptyFrames >= 2 && timeouts + emptyFrames >= 4) {
        outDiag = buildLoopSummary("DxgiEmptyFramesEarlyGdi");
        return false;
      }
      continue;
    }

    ScopedCom<ID3D11Texture2D> staging;
    {
      ScopedCom<ID3D11Texture2D> frameTex;
      if (SUCCEEDED(desktopResource->QueryInterface(__uuidof(ID3D11Texture2D), frameTex.put_void())) && frameTex) {
        D3D11_TEXTURE2D_DESC desc{};
        frameTex->GetDesc(&desc);
        D3D11_TEXTURE2D_DESC stagingDesc = desc;
        stagingDesc.Usage = D3D11_USAGE_STAGING;
        stagingDesc.BindFlags = 0;
        stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        stagingDesc.MiscFlags = 0;
        stagingDesc.MipLevels = 1;
        stagingDesc.ArraySize = 1;
        stagingDesc.SampleDesc.Count = 1;
        stagingDesc.SampleDesc.Quality = 0;

        if (SUCCEEDED(device->CreateTexture2D(&stagingDesc, nullptr, staging.put())) && staging) {
          context->CopyResource(staging.get(), frameTex.get());
        }
      }
    }
    dupl->ReleaseFrame();

    if (!staging) {
      continue;
    }

    std::vector<uint8_t> candidateBgra;
    int candW = 0;
    int candH = 0;
    std::string candMethod;
    if (!DecodeStagingTextureToBgra(
          context.get(), staging.get(), outDesc, duplDesc, colorState,
          candidateBgra, candW, candH, candMethod)) {
      outDiag = buildLoopSummary("DecodeFailed");
      return false;
    }

    uint8_t maxChan = 0;
    const bool allBlack = IsImageAllBlackBgra(candidateBgra, candW, candH, &maxChan);
    if (!allBlack) {
      outBgra = std::move(candidateBgra);
      outWidth = candW;
      outHeight = candH;
      outCaptureMethod = std::move(candMethod);
      frameAcquired = true;
      char okBuf[64];
      snprintf(okBuf, sizeof(okBuf), ";maxChan=%u", static_cast<unsigned>(maxChan));
      outDiag = buildLoopSummary("DxgiOk") + okBuf;
      break;
    }

    // 拿到有时间戳的帧但抽样全黑：先暂存并尝试等待下一帧，排除冷启动首帧全黑纹理
    ++blackPresentFrames;
    blackFallbackBgra = std::move(candidateBgra);
    blackFallbackW = candW;
    blackFallbackH = candH;
    blackFallbackMethod = std::move(candMethod);
    if (blackPresentFrames >= 2 && !wantFp16) {
      // SDR 连续全黑交由 GDI BitBlt 交叉验证/兜底
      outDiag = buildLoopSummary("DxgiAllBlackEarlyGdi");
      return false;
    }
  }

  if (frameAcquired) {
    return true;
  }

  // HDR/ACM 屏幕无法走 GDI，若确实拿到了带时间戳的全黑帧（如用户桌面真为纯黑），回传给上层做交叉验证
  if (wantFp16 && !blackFallbackBgra.empty()) {
    outBgra = std::move(blackFallbackBgra);
    outWidth = blackFallbackW;
    outHeight = blackFallbackH;
    outCaptureMethod = std::move(blackFallbackMethod);
    outDiag = buildLoopSummary("DxgiHdrBlackFallback");
    return true;
  }

  if (blackPresentFrames > 0) {
    outDiag = buildLoopSummary("DxgiRejectedAllBlack");
  } else {
    outDiag = buildLoopSummary("NoDesktopImage");
  }
  return false;
}

/** 色彩数学内核自检（供自动化侧车测试在无 HDR 硬件环境下验证色彩映射正确性） */
inline int RunColorMathSelfTest() {
  const auto& srgbLut = GetLinearToSrgbLut();
  const auto& fp16Lut = GetFp16Lut();

  // 1. 验证 FP16 解码关键值：1.0 (0x3C00)、3.0 (0x4200)、0.5 (0x3800)、NaN (0x7E00)、-Inf (0xFC00)
  const bool fp16Ok =
    std::fabs(fp16Lut[0x3C00] - 1.0f) < 1e-4f &&
    std::fabs(fp16Lut[0x4200] - 3.0f) < 1e-4f &&
    std::fabs(fp16Lut[0x3800] - 0.5f) < 1e-4f &&
    fp16Lut[0x7E00] == 0.0f &&
    fp16Lut[0xFC00] == 0.0f;

  // 2. 验证 HDR 240 nits (sdrScale=3.0) 下 SDR 纯白 (3.0, 3.0, 3.0) 精确还原为 (255, 255, 255)
  uint8_t wB = 0, wG = 0, wR = 0;
  MapScRgbPixelToSrgb(3.0f, 3.0f, 3.0f, 1.0f / 3.0f, srgbLut, wB, wG, wR);
  const bool whiteOk = (wR == 255 && wG == 255 && wB == 255);

  // 3. 验证明黄色 sRGB(252, 209, 22) 经 240 nits HDR 线性缩放后往返还原误差 <= 1
  auto srgbToLin = [](uint8_t c) -> float {
    const float v = static_cast<float>(c) / 255.0f;
    return v <= 0.04045f ? (v / 12.92f) : std::pow((v + 0.055f) / 1.055f, 2.4f);
  };
  uint8_t yB = 0, yG = 0, yR = 0;
  MapScRgbPixelToSrgb(
    srgbToLin(252) * 3.0f,
    srgbToLin(209) * 3.0f,
    srgbToLin(22) * 3.0f,
    1.0f / 3.0f,
    srgbLut,
    yB, yG, yR
  );
  const bool yellowOk =
    std::abs(static_cast<int>(yR) - 252) <= 1 &&
    std::abs(static_cast<int>(yG) - 209) <= 1 &&
    std::abs(static_cast<int>(yB) - 22) <= 1;

  // 4. 验证超亮 HDR 高光 (12.0, 6.0, 0.0) 在 240 nits 下保持色相顺序 R >= G >= B 且无溢出
  uint8_t hB = 0, hG = 0, hR = 0;
  MapScRgbPixelToSrgb(12.0f, 6.0f, 0.0f, 1.0f / 3.0f, srgbLut, hB, hG, hR);
  const bool hdrHighlightOk = (hR == 255 && hG > hB && hG < 255);

  // 5. 验证负值色域与 NaN 防御不崩溃且安全输出 0
  uint8_t nB = 1, nG = 1, nR = 1;
  MapScRgbPixelToSrgb(-0.25f, std::numeric_limits<float>::quiet_NaN(), -10.0f, 1.0f, srgbLut, nB, nG, nR);
  const bool negSafeOk = (nR == 0 && nG == 0 && nB == 0);

  // 6. 验证全黑采样器：全零判黑、单像素微亮 (1,0,0) 不误判为全黑
  std::vector<uint8_t> blackBuf(16 * 16 * 4, 0);
  std::vector<uint8_t> darkBuf(16 * 16 * 4, 0);
  darkBuf[0] = 1;
  const bool blackCheckOk = IsImageAllBlackBgra(blackBuf, 16, 16) && !IsImageAllBlackBgra(darkBuf, 16, 16);

  JsonValue out = JsonValue::Object();
  const bool passed = fp16Ok && whiteOk && yellowOk && hdrHighlightOk && negSafeOk && blackCheckOk;
  out.set("version", JsonValue(1));
  out.set("success", JsonValue(passed));
  out.set("selfTest", JsonValue(true));
  out.set("fp16Ok", JsonValue(fp16Ok));
  out.set("whiteOk", JsonValue(whiteOk));
  out.set("yellowOk", JsonValue(yellowOk));
  out.set("hdrHighlightOk", JsonValue(hdrHighlightOk));
  out.set("negSafeOk", JsonValue(negSafeOk));
  out.set("blackCheckOk", JsonValue(blackCheckOk));
  WriteStdoutJson(out);
  return passed ? 0 : 1;
}

}  // namespace screen_capture_detail

/** 处理 ztools-win-helper.exe screen-capture 子命令 */
inline int HandleScreenCaptureSubcommand(const std::string& stdinPayload) {
  using namespace screen_capture_detail;

  const ULONGLONG totalStartTick = GetTickCount64();
  bool includeIccConversion = true;
  bool selfTest = false;

  const std::string trimmed = TrimUtf8(stdinPayload);
  if (!trimmed.empty()) {
    JsonValue req;
    std::string parseErr;
    if (!JsonValue::Parse(trimmed, req, parseErr) || !req.is_object()) {
      return EmitError("INVALID_REQUEST", "Invalid JSON payload for screen-capture: " + parseErr);
    }
    includeIccConversion = req.get_bool("includeIccConversion", true);
    selfTest = req.get_bool("selfTest", false);
  }

  if (selfTest) {
    return RunColorMathSelfTest();
  }

  EnablePerMonitorDpiAwareness();

  ScopedComInit comInit;

  ScopedCom<IWICImagingFactory> wicFactory;
  if (FAILED(CoCreateInstance(
        CLSID_WICImagingFactory,
        nullptr,
        CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(wicFactory.put()))) || !wicFactory) {
    return EmitError("WIC_INIT_FAILED", "Failed to initialize WIC imaging factory");
  }

  const auto colorStates = QueryDisplayColorStates();
  const auto monitors = EnumerateMonitors();
  if (monitors.empty()) {
    return EmitError("NO_DISPLAY", "No active display monitors detected");
  }

  // 构建 DXGI 设备名 → (adapter, output, desc) 映射表，支持多显卡笔记本混合输出
  struct DxgiTarget {
    ScopedCom<IDXGIAdapter1> adapter;
    ScopedCom<IDXGIOutput> output;
    DXGI_OUTPUT_DESC desc{};
  };
  std::unordered_map<std::wstring, DxgiTarget> dxgiTargets;

  ScopedCom<IDXGIFactory1> dxgiFactory;
  if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(dxgiFactory.put()))) && dxgiFactory) {
    for (UINT aIdx = 0; ; ++aIdx) {
      ScopedCom<IDXGIAdapter1> adapter;
      if (dxgiFactory->EnumAdapters1(aIdx, adapter.put()) == DXGI_ERROR_NOT_FOUND) break;
      if (!adapter) continue;

      for (UINT oIdx = 0; ; ++oIdx) {
        ScopedCom<IDXGIOutput> output;
        if (adapter->EnumOutputs(oIdx, output.put()) == DXGI_ERROR_NOT_FOUND) break;
        if (!output) continue;

        DXGI_OUTPUT_DESC desc{};
        if (FAILED(output->GetDesc(&desc)) || !desc.AttachedToDesktop) continue;

        const std::wstring key = ToUpperAscii(std::wstring(desc.DeviceName));
        if (!key.empty() && dxgiTargets.find(key) == dxgiTargets.end()) {
          // 保留引用供后续按显示器抓取
          adapter->AddRef();
          DxgiTarget target;
          target.adapter.reset(adapter.get());
          target.output = std::move(output);
          target.desc = desc;
          dxgiTargets.emplace(key, std::move(target));
        }
      }
    }
  }

  std::vector<CapturedDisplay> captured;
  captured.reserve(monitors.size());
  uint64_t totalPngBytes = 0;

  for (const auto& mon : monitors) {
    const ULONGLONG monStartTick = GetTickCount64();
    const std::wstring key = ToUpperAscii(mon.deviceName);
    DisplayColorState colorState{};
    if (auto it = colorStates.find(key); it != colorStates.end()) {
      colorState = it->second;
    }

    std::vector<uint8_t> bgra;
    int width = 0;
    int height = 0;
    std::string captureMethod;
    std::string dxgiDiag;
    std::string gdiDiag;
    bool gotPixels = false;

    if (auto it = dxgiTargets.find(key); it != dxgiTargets.end()) {
      gotPixels = CaptureOutputWithDxgi(
        it->second.adapter.get(),
        it->second.output.get(),
        it->second.desc,
        colorState,
        bgra,
        width,
        height,
        captureMethod,
        dxgiDiag
      );
    } else {
      dxgiDiag = "dxgi_output_not_found";
    }

    // HDR/ACM 屏幕不能盲目用 GDI 兜底（GDI 无法读 HDR scRGB，留给上层回退或报错）
    if (!gotPixels && colorState.mode == DisplayColorMode::Sdr) {
      const ULONGLONG gdiStart = GetTickCount64();
      gotPixels = CaptureMonitorWithGdi(mon.rcMonitor, bgra, width, height);
      const ULONGLONG gdiMs = GetTickCount64() - gdiStart;
      if (gotPixels) {
        captureMethod = "gdi-bgra8";
        uint8_t gdiMaxChan = 0;
        const bool gdiBlack = IsImageAllBlackBgra(bgra, width, height, &gdiMaxChan);
        char buf[96];
        snprintf(
          buf, sizeof(buf),
          "gdiFallback(ok=1,allBlack=%d,maxChan=%u,ms=%llu)",
          gdiBlack ? 1 : 0,
          static_cast<unsigned>(gdiMaxChan),
          static_cast<unsigned long long>(gdiMs)
        );
        gdiDiag = buf;
      } else {
        char buf[64];
        snprintf(buf, sizeof(buf), "gdiFallback(ok=0,err=%lu,ms=%llu)", GetLastError(), static_cast<unsigned long long>(gdiMs));
        gdiDiag = buf;
      }
    }

    if (!gotPixels || bgra.empty() || width <= 0 || height <= 0) {
      return EmitError(
        "CAPTURE_FAILED",
        "Failed to capture monitor " + WideToUtf8(mon.deviceName)
          + " (mode=" + std::string(ColorModeToString(colorState.mode))
          + ", dxgi=" + dxgiDiag
          + (gdiDiag.empty() ? "" : ", " + gdiDiag) + ")"
      );
    }

    bool iccConverted = false;
    std::string iccDiag = "skipped";
    // 仅普通 SDR 屏幕需要执行显示器 ICC → sRGB 转换；HDR/ACM 已经从 scRGB 精准还原到 sRGB
    if (includeIccConversion && colorState.mode == DisplayColorMode::Sdr && captureMethod != "dxgi-fp16") {
      iccConverted = ConvertMonitorIccToSrgb(mon.deviceName, bgra, width, height, &iccDiag);
    }

    const ULONGLONG encStart = GetTickCount64();
    std::vector<uint8_t> png;
    if (!EncodeBgraToSrgbPng(wicFactory.get(), bgra.data(), width, height, png)) {
      return EmitError("PNG_ENCODE_FAILED", "Failed to encode PNG for monitor: " + WideToUtf8(mon.deviceName));
    }
    const ULONGLONG encMs = GetTickCount64() - encStart;
    const ULONGLONG monMs = GetTickCount64() - monStartTick;

    if (totalPngBytes + png.size() > kMaxTotalPngBytes) {
      return EmitError("PAYLOAD_TOO_LARGE", "Total captured PNG payload exceeds 64 MiB limit");
    }
    totalPngBytes += png.size();

    char tailBuf[128];
    snprintf(
      tailBuf,
      sizeof(tailBuf),
      "icc=%s;encMs=%llu;monMs=%llu",
      iccDiag.c_str(),
      static_cast<unsigned long long>(encMs),
      static_cast<unsigned long long>(monMs)
    );
    std::string monDiag = dxgiDiag;
    if (!gdiDiag.empty()) {
      monDiag += " -> " + gdiDiag;
    }
    monDiag += ";";
    monDiag += tailBuf;

    CapturedDisplay item;
    item.deviceNameUtf8 = WideToUtf8(mon.deviceName);
    item.physicalBounds = mon.rcMonitor;
    item.pixelWidth = width;
    item.pixelHeight = height;
    item.colorMode = colorState.mode;
    item.sdrWhiteNits = colorState.sdrWhiteNits;
    item.iccConverted = iccConverted;
    item.captureMethod = std::move(captureMethod);
    item.diag = std::move(monDiag);
    item.pngBytes = std::move(png);
    captured.push_back(std::move(item));
  }

  // 构建 JSON 元数据头与连续二进制 PNG 载荷
  JsonValue header = JsonValue::Object();
  header.set("version", JsonValue(1));
  header.set("success", JsonValue(true));
  header.set("helperMs", JsonValue(static_cast<int64_t>(GetTickCount64() - totalStartTick)));

  JsonValue displaysArr = JsonValue::Array();
  uint64_t offset = 0;
  for (const auto& item : captured) {
    JsonValue d = JsonValue::Object();
    d.set("deviceName", JsonValue(item.deviceNameUtf8));

    JsonValue bounds = JsonValue::Object();
    bounds.set("x", JsonValue(static_cast<int64_t>(item.physicalBounds.left)));
    bounds.set("y", JsonValue(static_cast<int64_t>(item.physicalBounds.top)));
    bounds.set("width", JsonValue(static_cast<int64_t>(item.physicalBounds.right - item.physicalBounds.left)));
    bounds.set("height", JsonValue(static_cast<int64_t>(item.physicalBounds.bottom - item.physicalBounds.top)));
    d.set("physicalBounds", bounds);

    d.set("pixelWidth", JsonValue(item.pixelWidth));
    d.set("pixelHeight", JsonValue(item.pixelHeight));
    d.set("colorMode", JsonValue(ColorModeToString(item.colorMode)));
    d.set("sdrWhiteNits", JsonValue(item.sdrWhiteNits));
    d.set("iccConverted", JsonValue(item.iccConverted));
    d.set("captureMethod", JsonValue(item.captureMethod));
    d.set("diag", JsonValue(item.diag));
    d.set("pngOffset", JsonValue(offset));
    d.set("pngByteLength", JsonValue(static_cast<uint64_t>(item.pngBytes.size())));
    displaysArr.push_back(d);

    offset += item.pngBytes.size();
  }
  header.set("displays", displaysArr);

  const std::string headerJson = header.serialize();
  if (headerJson.size() > kMaxHeaderBytes) {
    return EmitError("HEADER_TOO_LARGE", "Metadata header exceeds maximum allowed size");
  }

  const uint32_t headerLen = static_cast<uint32_t>(headerJson.size());
  std::fwrite(kFrameMagic, 1, sizeof(kFrameMagic), stdout);
  std::fwrite(&headerLen, sizeof(headerLen), 1, stdout);
  std::fwrite(headerJson.data(), 1, headerJson.size(), stdout);
  for (const auto& item : captured) {
    if (!item.pngBytes.empty()) {
      std::fwrite(item.pngBytes.data(), 1, item.pngBytes.size(), stdout);
    }
  }
  std::fflush(stdout);
  return 0;
}

}  // namespace ztools::winhelper
