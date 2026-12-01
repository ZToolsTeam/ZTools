#pragma once

#include "win_utf8.hpp"

#include <physicalmonitorenumerationapi.h>
#include <highlevelmonitorconfigurationapi.h>
#include <lowlevelmonitorconfigurationapi.h>
#include <wbemidl.h>
#include <comdef.h>

#include <algorithm>
#include <cmath>
#include <map>
#include <optional>
#include <set>
#include <vector>

namespace ztools::winhelper {

struct WmiBacklightEntry {
  std::wstring instanceName;
  int step = 0; // 0 表示步进不规则，无法校验
};

struct MonitorEntry {
  std::string id;
  std::string name;
  std::wstring deviceName;
  std::wstring wmiInstance;
  bool primary = false;
  bool mirror = false;
  int width = 0;
  int height = 0;
  int wmiStep = 0;
  int fallbackIndex = 0;
  HANDLE physicalHandle = nullptr;
};

struct MonitorChangeSpec {
  MonitorEntry* target = nullptr;
  std::string control; // "brightness" | "contrast"
  BYTE vcpCode = 0x10;
  double expected = 0.0;
  double value = 0.0;
  double tolerance = 2.0;
  int maximum = 100;
  bool useHighLevelBrightness = false;
  DWORD hlMin = 0;
  DWORD hlMax = 100;
};

inline std::string FormatWinDisplayId(const std::wstring& rawKey) {
  std::string upperUtf8 = WideToUtf8(ToUpperAscii(rawKey));
  std::string hash;
  if (!ComputeSha256Hex(upperUtf8, hash) || hash.size() < 32) {
    return {};
  }
  return "win:" + hash.substr(0, 8) + "-" + hash.substr(8, 4) + "-" +
         hash.substr(12, 4) + "-" + hash.substr(16, 4) + "-" + hash.substr(20, 12);
}

inline std::wstring DisplayDeviceKey(const std::wstring& interfacePath) {
  std::wstring p = ToUpperAscii(interfacePath);
  if (p.rfind(L"\\\\?\\", 0) == 0) p = p.substr(4);
  size_t brace = p.rfind(L"#{");
  if (brace != std::wstring::npos && brace > 0) p = p.substr(0, brace);
  for (wchar_t& ch : p) {
    if (ch == L'#') ch = L'\\';
  }
  return p;
}

inline std::wstring WmiInstanceKey(const std::wstring& instance) {
  std::wstring s = ToUpperAscii(instance);
  size_t cut = s.rfind(L'_');
  if (cut != std::wstring::npos && cut > 0 && cut + 1 < s.size()) {
    bool allDigits = true;
    for (size_t i = cut + 1; i < s.size(); ++i) {
      if (s[i] < L'0' || s[i] > L'9') {
        allDigits = false;
        break;
      }
    }
    if (allDigits) s = s.substr(0, cut);
  }
  return s;
}

inline int ComputeWmiStep(const std::vector<uint8_t>& levels) {
  if (levels.size() < 2) return 0;
  std::vector<int> sorted;
  sorted.reserve(levels.size());
  for (uint8_t lv : levels) sorted.push_back(static_cast<int>(lv));
  std::sort(sorted.begin(), sorted.end());
  sorted.erase(std::unique(sorted.begin(), sorted.end()), sorted.end());
  if (sorted.size() < 2 || sorted.front() != 0 || sorted.back() != 100) return 0;
  int step = sorted[1];
  if (step <= 0 || (100 % step) != 0 || static_cast<int>(sorted.size()) != (100 / step + 1)) return 0;
  for (size_t i = 0; i < sorted.size(); ++i) {
    if (sorted[i] != static_cast<int>(i) * step) return 0;
  }
  return step;
}

inline bool ConnectWmiNamespace(IWbemServices** outSvc) {
  *outSvc = nullptr;
  // 忽略 RPC_E_TOO_LATE
  (void)CoInitializeSecurity(
    nullptr, -1, nullptr, nullptr,
    RPC_C_AUTHN_LEVEL_DEFAULT, RPC_C_IMP_LEVEL_IMPERSONATE,
    nullptr, EOAC_NONE, nullptr
  );
  IWbemLocator* locator = nullptr;
  HRESULT hr = CoCreateInstance(
    CLSID_WbemLocator, nullptr, CLSCTX_INPROC_SERVER, IID_IWbemLocator,
    reinterpret_cast<void**>(&locator)
  );
  if (FAILED(hr) || !locator) return false;

  BSTR ns = SysAllocString(L"ROOT\\WMI");
  IWbemServices* svc = nullptr;
  hr = locator->ConnectServer(ns, nullptr, nullptr, nullptr, 0, nullptr, nullptr, &svc);
  SysFreeString(ns);
  locator->Release();
  if (FAILED(hr) || !svc) return false;

  hr = CoSetProxyBlanket(
    svc, RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE, nullptr,
    RPC_C_AUTHN_LEVEL_CALL, RPC_C_IMP_LEVEL_IMPERSONATE,
    nullptr, EOAC_NONE
  );
  if (FAILED(hr)) {
    svc->Release();
    return false;
  }
  *outSvc = svc;
  return true;
}

inline void LoadWmiMonitorMetadata(
  IWbemServices* svc,
  std::map<std::wstring, std::string>& friendlyNames,
  std::map<std::wstring, WmiBacklightEntry>& backlights
) {
  if (!svc) return;

  // 1. WmiMonitorID -> 友好名称
  {
    BSTR lang = SysAllocString(L"WQL");
    BSTR query = SysAllocString(L"SELECT InstanceName, UserFriendlyName FROM WmiMonitorID");
    IEnumWbemClassObject* enumerator = nullptr;
    HRESULT hr = svc->ExecQuery(lang, query, WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY, nullptr, &enumerator);
    SysFreeString(lang);
    SysFreeString(query);
    if (SUCCEEDED(hr) && enumerator) {
      IWbemClassObject* obj = nullptr;
      ULONG ret = 0;
      while (enumerator->Next(WBEM_INFINITE, 1, &obj, &ret) == S_OK && obj) {
        VARIANT vInst, vName;
        VariantInit(&vInst);
        VariantInit(&vName);
        if (SUCCEEDED(obj->Get(L"InstanceName", 0, &vInst, nullptr, nullptr)) && vInst.vt == VT_BSTR && vInst.bstrVal &&
            SUCCEEDED(obj->Get(L"UserFriendlyName", 0, &vName, nullptr, nullptr)) && (vName.vt & VT_ARRAY) && vName.parray) {
          LONG lBound = 0, uBound = -1;
          SafeArrayGetLBound(vName.parray, 1, &lBound);
          SafeArrayGetUBound(vName.parray, 1, &uBound);
          std::wstring decoded;
          for (LONG i = lBound; i <= uBound; ++i) {
            LONG val = 0;
            if ((vName.vt & VT_TYPEMASK) == VT_I4 || (vName.vt & VT_TYPEMASK) == VT_UI4) {
              SafeArrayGetElement(vName.parray, &i, &val);
            } else if ((vName.vt & VT_TYPEMASK) == VT_I2 || (vName.vt & VT_TYPEMASK) == VT_UI2) {
              unsigned short sVal = 0;
              SafeArrayGetElement(vName.parray, &i, &sVal);
              val = sVal;
            }
            if (val == 0) break;
            decoded.push_back(static_cast<wchar_t>(val));
          }
          std::string utf8Name = TrimUtf8(WideToUtf8(decoded));
          if (!utf8Name.empty()) {
            friendlyNames[WmiInstanceKey(vInst.bstrVal)] = utf8Name;
          }
        }
        VariantClear(&vInst);
        VariantClear(&vName);
        obj->Release();
      }
      enumerator->Release();
    }
  }

  // 2. WmiMonitorBrightness -> 内置屏背光实例与步进
  {
    BSTR lang = SysAllocString(L"WQL");
    BSTR query = SysAllocString(L"SELECT InstanceName, Level, Active FROM WmiMonitorBrightness");
    IEnumWbemClassObject* enumerator = nullptr;
    HRESULT hr = svc->ExecQuery(lang, query, WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY, nullptr, &enumerator);
    SysFreeString(lang);
    SysFreeString(query);
    if (SUCCEEDED(hr) && enumerator) {
      IWbemClassObject* obj = nullptr;
      ULONG ret = 0;
      while (enumerator->Next(WBEM_INFINITE, 1, &obj, &ret) == S_OK && obj) {
        VARIANT vInst, vLevel, vActive;
        VariantInit(&vInst);
        VariantInit(&vLevel);
        VariantInit(&vActive);
        bool active = true;
        if (SUCCEEDED(obj->Get(L"Active", 0, &vActive, nullptr, nullptr)) && vActive.vt == VT_BOOL) {
          active = (vActive.boolVal != VARIANT_FALSE);
        }
        if (active && SUCCEEDED(obj->Get(L"InstanceName", 0, &vInst, nullptr, nullptr)) && vInst.vt == VT_BSTR && vInst.bstrVal) {
          std::vector<uint8_t> levels;
          if (SUCCEEDED(obj->Get(L"Level", 0, &vLevel, nullptr, nullptr)) && (vLevel.vt & VT_ARRAY) && vLevel.parray) {
            LONG lBound = 0, uBound = -1;
            SafeArrayGetLBound(vLevel.parray, 1, &lBound);
            SafeArrayGetUBound(vLevel.parray, 1, &uBound);
            for (LONG i = lBound; i <= uBound; ++i) {
              uint8_t b = 0;
              if (SUCCEEDED(SafeArrayGetElement(vLevel.parray, &i, &b))) {
                levels.push_back(b);
              }
            }
          }
          WmiBacklightEntry entry;
          entry.instanceName = vInst.bstrVal;
          entry.step = ComputeWmiStep(levels);
          backlights[WmiInstanceKey(entry.instanceName)] = std::move(entry);
        }
        VariantClear(&vInst);
        VariantClear(&vLevel);
        VariantClear(&vActive);
        obj->Release();
      }
      enumerator->Release();
    }
  }
}

inline bool ReadWmiCurrentBrightness(IWbemServices* svc, const std::wstring& instanceName, int& outBrightness) {
  if (!svc) return false;
  BSTR lang = SysAllocString(L"WQL");
  BSTR query = SysAllocString(L"SELECT InstanceName, CurrentBrightness FROM WmiMonitorBrightness");
  IEnumWbemClassObject* enumerator = nullptr;
  HRESULT hr = svc->ExecQuery(lang, query, WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY, nullptr, &enumerator);
  SysFreeString(lang);
  SysFreeString(query);
  if (FAILED(hr) || !enumerator) return false;

  bool found = false;
  IWbemClassObject* obj = nullptr;
  ULONG ret = 0;
  while (enumerator->Next(WBEM_INFINITE, 1, &obj, &ret) == S_OK && obj) {
    VARIANT vInst, vCur;
    VariantInit(&vInst);
    VariantInit(&vCur);
    if (SUCCEEDED(obj->Get(L"InstanceName", 0, &vInst, nullptr, nullptr)) && vInst.vt == VT_BSTR && vInst.bstrVal &&
        _wcsicmp(vInst.bstrVal, instanceName.c_str()) == 0) {
      if (SUCCEEDED(obj->Get(L"CurrentBrightness", 0, &vCur, nullptr, nullptr))) {
        if (vCur.vt == VT_UI1) { outBrightness = vCur.bVal; found = true; }
        else if (vCur.vt == VT_I4) { outBrightness = vCur.lVal; found = true; }
        else if (vCur.vt == VT_UI4) { outBrightness = static_cast<int>(vCur.ulVal); found = true; }
      }
    }
    VariantClear(&vInst);
    VariantClear(&vCur);
    obj->Release();
    if (found) break;
  }
  enumerator->Release();
  return found;
}

inline bool WriteWmiBrightness(IWbemServices* svc, const std::wstring& instanceName, uint8_t level) {
  if (!svc) return false;
  BSTR className = SysAllocString(L"WmiMonitorBrightnessMethods");
  IWbemClassObject* cls = nullptr;
  HRESULT hr = svc->GetObject(className, 0, nullptr, &cls, nullptr);
  SysFreeString(className);
  if (FAILED(hr) || !cls) return false;

  IWbemClassObject* inSig = nullptr;
  hr = cls->GetMethod(L"WmiSetBrightness", 0, &inSig, nullptr);
  cls->Release();
  if (FAILED(hr) || !inSig) return false;

  // 查出实际对象路径 __PATH
  BSTR lang = SysAllocString(L"WQL");
  BSTR query = SysAllocString(L"SELECT * FROM WmiMonitorBrightnessMethods");
  IEnumWbemClassObject* enumerator = nullptr;
  hr = svc->ExecQuery(lang, query, WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY, nullptr, &enumerator);
  SysFreeString(lang);
  SysFreeString(query);
  if (FAILED(hr) || !enumerator) {
    inSig->Release();
    return false;
  }

  bool ok = false;
  IWbemClassObject* obj = nullptr;
  ULONG ret = 0;
  while (enumerator->Next(WBEM_INFINITE, 1, &obj, &ret) == S_OK && obj) {
    VARIANT vInst, vPath;
    VariantInit(&vInst);
    VariantInit(&vPath);
    if (SUCCEEDED(obj->Get(L"InstanceName", 0, &vInst, nullptr, nullptr)) && vInst.vt == VT_BSTR && vInst.bstrVal &&
        _wcsicmp(vInst.bstrVal, instanceName.c_str()) == 0 &&
        SUCCEEDED(obj->Get(L"__PATH", 0, &vPath, nullptr, nullptr)) && vPath.vt == VT_BSTR && vPath.bstrVal) {
      IWbemClassObject* inParams = nullptr;
      if (SUCCEEDED(inSig->SpawnInstance(0, &inParams)) && inParams) {
        VARIANT vTimeout, vBright;
        VariantInit(&vTimeout);
        VariantInit(&vBright);
        vTimeout.vt = VT_I4;
        vTimeout.lVal = 1;
        vBright.vt = VT_UI1;
        vBright.bVal = level;
        inParams->Put(L"Timeout", 0, &vTimeout, 0);
        inParams->Put(L"Brightness", 0, &vBright, 0);
        IWbemClassObject* outParams = nullptr;
        BSTR methodName = SysAllocString(L"WmiSetBrightness");
        HRESULT execHr = svc->ExecMethod(vPath.bstrVal, methodName, 0, nullptr, inParams, &outParams, nullptr);
        SysFreeString(methodName);
        if (outParams) outParams->Release();
        inParams->Release();
        if (SUCCEEDED(execHr)) ok = true;
      }
    }
    VariantClear(&vInst);
    VariantClear(&vPath);
    obj->Release();
    if (ok) break;
  }
  enumerator->Release();
  inSig->Release();
  return ok;
}

inline std::vector<HMONITOR> EnumerateHMonitors() {
  std::vector<HMONITOR> list;
  auto proc = [](HMONITOR h, HDC, LPRECT, LPARAM data) -> BOOL {
    auto* vec = reinterpret_cast<std::vector<HMONITOR>*>(data);
    vec->push_back(h);
    return TRUE;
  };
  if (!EnumDisplayMonitors(nullptr, nullptr, proc, reinterpret_cast<LPARAM>(&list))) {
    list.clear();
  }
  return list;
}

inline std::vector<DISPLAY_DEVICEW> AttachedDisplayDevices(const wchar_t* deviceName) {
  std::vector<DISPLAY_DEVICEW> result;
  for (DWORD i = 0; i < 16; ++i) {
    DISPLAY_DEVICEW dd{};
    dd.cb = sizeof(dd);
    if (!EnumDisplayDevicesW(deviceName, i, &dd, EDD_GET_DEVICE_INTERFACE_NAME)) break;
    if ((dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) != 0) {
      result.push_back(dd);
    }
  }
  return result;
}

inline DWORD GetPhysicalMonitorCount(HMONITOR h) {
  DWORD count = 0;
  return GetNumberOfPhysicalMonitorsFromHMONITOR(h, &count) ? count : 0;
}

inline bool ComputeDisplayTopology(std::string& topologyOut) {
  auto monitors = EnumerateHMonitors();
  if (monitors.empty() || monitors.size() >= 32) return false;
  std::vector<std::string> parts;
  parts.reserve(monitors.size());
  for (HMONITOR h : monitors) {
    MONITORINFOEXW info{};
    info.cbSize = sizeof(info);
    if (!GetMonitorInfoW(h, &info)) return false;
    auto attached = AttachedDisplayDevices(info.szDevice);
    std::string pathsJoined;
    for (size_t i = 0; i < attached.size(); ++i) {
      if (i > 0) pathsJoined.push_back(',');
      pathsJoined += WideToUtf8(ToUpperAscii(attached[i].DeviceID));
    }
    std::string line = WideToUtf8(info.szDevice) + "|" + pathsJoined + "|" +
      std::to_string(info.rcMonitor.left) + "," + std::to_string(info.rcMonitor.top) + "," +
      std::to_string(info.rcMonitor.right) + "," + std::to_string(info.rcMonitor.bottom) + "|" +
      std::to_string(info.dwFlags) + "|" + std::to_string(GetPhysicalMonitorCount(h));
    parts.push_back(std::move(line));
  }
  std::sort(parts.begin(), parts.end());
  std::string joined;
  for (size_t i = 0; i < parts.size(); ++i) {
    if (i > 0) joined.push_back('\n');
    joined += parts[i];
  }
  return ComputeSha256Hex(joined, topologyOut);
}

inline bool ReadVcpFeature(HANDLE hPhysical, BYTE code, DWORD& current, DWORD& maximum) {
  current = 0;
  maximum = 0;
  if (!hPhysical) return false;
  for (int attempt = 0; attempt < 3; ++attempt) {
    MC_VCP_CODE_TYPE vcpType = MC_MOMENTARY;
    if (GetVCPFeatureAndVCPFeatureReply(hPhysical, code, &vcpType, &current, &maximum) &&
        maximum > 0 && maximum <= 65535 && current <= maximum) {
      return true;
    }
    Sleep(40);
  }
  return false;
}

inline bool ReadHighLevelBrightness(HANDLE hPhysical, DWORD& minVal, DWORD& curVal, DWORD& maxVal) {
  minVal = curVal = maxVal = 0;
  if (!hPhysical) return false;
  for (int attempt = 0; attempt < 2; ++attempt) {
    if (GetMonitorBrightness(hPhysical, &minVal, &curVal, &maxVal) &&
        maxVal > minVal && curVal >= minVal && curVal <= maxVal) {
      return true;
    }
    Sleep(40);
  }
  return false;
}

struct OpenedPhysicalMonitors {
  std::vector<std::vector<PHYSICAL_MONITOR>> groups;
  ~OpenedPhysicalMonitors() {
    for (auto& g : groups) {
      if (!g.empty()) {
        DestroyPhysicalMonitors(static_cast<DWORD>(g.size()), g.data());
      }
    }
  }
};

inline bool CollectDisplays(
  IWbemServices* wmiSvc,
  OpenedPhysicalMonitors& opened,
  std::vector<MonitorEntry>& outDisplays,
  std::string& errorCode
) {
  std::map<std::wstring, std::string> friendlyNames;
  std::map<std::wstring, WmiBacklightEntry> backlights;
  LoadWmiMonitorMetadata(wmiSvc, friendlyNames, backlights);

  auto monitors = EnumerateHMonitors();
  if (monitors.size() >= 32) {
    errorCode = "DISPLAY_LIST_FAILED";
    return false;
  }

  std::set<std::string> seenIds;
  int index = 0;
  for (HMONITOR h : monitors) {
    ++index;
    MONITORINFOEXW info{};
    info.cbSize = sizeof(info);
    if (!GetMonitorInfoW(h, &info)) {
      errorCode = "DISPLAY_READ_FAILED";
      return false;
    }
    auto attached = AttachedDisplayDevices(info.szDevice);
    DWORD physicalCount = GetPhysicalMonitorCount(h);
    std::wstring devPath = !attached.empty() ? std::wstring(attached[0].DeviceID) : std::wstring();

    MonitorEntry d;
    d.deviceName = info.szDevice;
    d.primary = (info.dwFlags & MONITORINFOF_PRIMARY) != 0;
    d.width = info.rcMonitor.right - info.rcMonitor.left;
    d.height = info.rcMonitor.bottom - info.rcMonitor.top;
    d.id = FormatWinDisplayId(!devPath.empty() ? devPath : std::wstring(info.szDevice));
    if (d.id.empty() || seenIds.count(d.id) > 0) {
      errorCode = "DISPLAY_ID_AMBIGUOUS";
      return false;
    }
    seenIds.insert(d.id);
    d.mirror = (attached.size() > 1) || (physicalCount > 1);

    std::wstring key = !devPath.empty() ? DisplayDeviceKey(devPath) : std::wstring();
    auto nameIt = !key.empty() ? friendlyNames.find(key) : friendlyNames.end();
    if (nameIt != friendlyNames.end()) {
      d.name = nameIt->second;
    } else if (!attached.empty() && !TrimUtf8(WideToUtf8(attached[0].DeviceString)).empty()) {
      d.name = TrimUtf8(WideToUtf8(attached[0].DeviceString));
    } else {
      d.name = "Display " + std::to_string(index);
      d.fallbackIndex = index;
    }

    auto wmiIt = !key.empty() ? backlights.find(key) : backlights.end();
    if (wmiIt != backlights.end()) {
      d.wmiInstance = wmiIt->second.instanceName;
      d.wmiStep = wmiIt->second.step;
    }

    if (!d.mirror && d.wmiInstance.empty() && physicalCount == 1) {
      std::vector<PHYSICAL_MONITOR> arr(1);
      if (GetPhysicalMonitorsFromHMONITOR(h, 1, arr.data())) {
        d.physicalHandle = arr[0].hPhysicalMonitor;
        // 如果尚未从 WMI 拿到名称，尝试读取物理显示器描述
        if (d.fallbackIndex > 0) {
          std::string desc = TrimUtf8(WideToUtf8(arr[0].szPhysicalMonitorDescription));
          if (!desc.empty() && desc != "Generic PnP Monitor") {
            d.name = desc;
            d.fallbackIndex = 0;
          }
        }
        opened.groups.push_back(std::move(arr));
      }
    }
    outDisplays.push_back(std::move(d));
  }
  return true;
}

inline JsonValue DescribeDisplayJson(const MonitorEntry& d, IWbemServices* wmiSvc) {
  JsonValue o = JsonValue::Object();
  o.set("id", JsonValue(d.id));
  o.set("name", JsonValue(d.name));
  o.set("isPrimary", JsonValue(d.primary));
  o.set("builtIn", JsonValue(!d.wmiInstance.empty()));
  if (d.fallbackIndex > 0) {
    o.set("fallbackDisplayIndex", JsonValue(d.fallbackIndex));
  }
  o.set("width", JsonValue(d.width));
  o.set("height", JsonValue(d.height));

  bool canBrightness = false;
  bool canContrast = false;
  std::string reasonCode;
  std::string reason;

  if (d.mirror) {
    reasonCode = "MIRROR_UNSUPPORTED";
    reason = "Cannot confirm an independent control target in mirror mode; switch to extended mode and scan again";
  } else if (!d.wmiInstance.empty()) {
    int cur = 0;
    if (d.wmiStep > 0 && ReadWmiCurrentBrightness(wmiSvc, d.wmiInstance, cur)) {
      o.set("brightness", JsonValue(static_cast<double>(cur)));
      canBrightness = true;
    } else {
      reasonCode = "BRIGHTNESS_UNREADABLE";
      reason = "System backlight levels are irregular; unable to verify brightness adjustments";
    }
  } else {
    DWORD cur = 0, maximum = 0;
    if (ReadVcpFeature(d.physicalHandle, 0x10, cur, maximum)) {
      o.set("brightness", JsonValue(100.0 * static_cast<double>(cur) / static_cast<double>(maximum)));
      canBrightness = true;
    } else {
      DWORD hlMin = 0, hlCur = 0, hlMax = 0;
      if (ReadHighLevelBrightness(d.physicalHandle, hlMin, hlCur, hlMax)) {
        o.set("brightness", JsonValue(100.0 * static_cast<double>(hlCur - hlMin) / static_cast<double>(hlMax - hlMin)));
        canBrightness = true;
      }
    }
    if (ReadVcpFeature(d.physicalHandle, 0x12, cur, maximum)) {
      o.set("contrast", JsonValue(100.0 * static_cast<double>(cur) / static_cast<double>(maximum)));
      canContrast = true;
    }
    if (!canBrightness) {
      reasonCode = "BRIGHTNESS_UNREADABLE";
      reason = "Unable to read hardware brightness; DDC/CI may be disabled or unsupported by the adapter or dock";
    }
  }

  std::string protocol = (canBrightness || canContrast)
    ? (!d.wmiInstance.empty() ? "wmi" : "ddcci")
    : "unsupported";
  o.set("protocol", JsonValue(protocol));
  o.set("canBrightness", JsonValue(canBrightness));
  o.set("brightnessSupported", JsonValue(canBrightness));
  o.set("canContrast", JsonValue(canContrast));
  if (!reasonCode.empty()) o.set("reasonCode", JsonValue(reasonCode));
  if (!reason.empty()) o.set("reason", JsonValue(reason));
  return o;
}

inline bool ReadChangeCurrentValue(const MonitorChangeSpec& c, IWbemServices* wmiSvc, double& outVal, std::string& errCode) {
  if (!c.target->wmiInstance.empty()) {
    int cur = 0;
    if (!ReadWmiCurrentBrightness(wmiSvc, c.target->wmiInstance, cur)) {
      errCode = "DISPLAY_DISCONNECTED";
      return false;
    }
    outVal = static_cast<double>(cur);
    return true;
  }
  if (c.useHighLevelBrightness) {
    DWORD hlMin = 0, hlCur = 0, hlMax = 0;
    if (!ReadHighLevelBrightness(c.target->physicalHandle, hlMin, hlCur, hlMax)) {
      errCode = "DISPLAY_READ_FAILED";
      return false;
    }
    if (hlMin != c.hlMin || hlMax != c.hlMax) {
      errCode = "DISPLAY_STATE_CHANGED";
      return false;
    }
    outVal = 100.0 * static_cast<double>(hlCur - hlMin) / static_cast<double>(hlMax - hlMin);
    return true;
  }
  DWORD cur = 0, maximum = 0;
  if (!ReadVcpFeature(c.target->physicalHandle, c.vcpCode, cur, maximum)) {
    errCode = "DISPLAY_READ_FAILED";
    return false;
  }
  if (static_cast<int>(maximum) != c.maximum) {
    errCode = "DISPLAY_STATE_CHANGED";
    return false;
  }
  outVal = 100.0 * static_cast<double>(cur) / static_cast<double>(maximum);
  return true;
}

inline bool WriteChangeValue(const MonitorChangeSpec& c, IWbemServices* wmiSvc, double percent, std::string& errCode) {
  if (!c.target->wmiInstance.empty()) {
    int rounded = static_cast<int>(std::lround(percent));
    if (rounded < 0) rounded = 0;
    if (rounded > 100) rounded = 100;
    if (!WriteWmiBrightness(wmiSvc, c.target->wmiInstance, static_cast<uint8_t>(rounded))) {
      errCode = "DISPLAY_DISCONNECTED";
      return false;
    }
  } else if (c.useHighLevelBrightness) {
    DWORD targetRaw = c.hlMin + static_cast<DWORD>(std::lround(percent * static_cast<double>(c.hlMax - c.hlMin) / 100.0));
    if (!SetMonitorBrightness(c.target->physicalHandle, targetRaw)) {
      errCode = "DISPLAY_WRITE_FAILED";
      return false;
    }
  } else {
    DWORD targetRaw = static_cast<DWORD>(std::lround(percent * static_cast<double>(c.maximum) / 100.0));
    if (!SetVCPFeature(c.target->physicalHandle, c.vcpCode, targetRaw)) {
      errCode = "DISPLAY_WRITE_FAILED";
      return false;
    }
  }

  for (int i = 0; i < 15; ++i) {
    Sleep(100);
    double actual = 0.0;
    std::string ignoredErr;
    if (ReadChangeCurrentValue(c, wmiSvc, actual, ignoredErr) && std::fabs(actual - percent) <= c.tolerance) {
      return true;
    }
  }
  return true;
}

inline int HandleDdcSubcommand(const std::string& stdinPayload) {
  ScopedComInit com(COINIT_MULTITHREADED);
  if (!com.ok()) {
    return EmitError("DISPLAY_HELPER_FAILED", "Failed to initialize COM for DDC/WMI", true);
  }

  JsonValue req = JsonValue::Object();
  if (!TrimUtf8(stdinPayload).empty()) {
    std::string parseErr;
    if (!JsonValue::Parse(stdinPayload, req, parseErr) || !req.is_object()) {
      return EmitError("DISPLAY_REQUEST_INVALID", "Invalid DDC JSON request: " + parseErr, true);
    }
  }

  std::string action = req.get_string("action");
  if (action.empty()) action = "list";

  if (action == "sleep") {
    BOOL sent = PostMessageW(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, static_cast<LPARAM>(2));
    if (!sent) {
      return EmitError("DISPLAY_SLEEP_REJECTED", "PostMessageW(SC_MONITORPOWER) rejected by OS", true);
    }
    JsonValue out = JsonValue::Object();
    out.set("version", JsonValue(1));
    out.set("success", JsonValue(true));
    out.set("requested", JsonValue(true));
    WriteStdoutJson(out);
    return 0;
  }

  IWbemServices* wmiSvc = nullptr;
  ConnectWmiNamespace(&wmiSvc);
  struct WmiGuard {
    IWbemServices* ptr;
    ~WmiGuard() { if (ptr) ptr->Release(); }
  } wmiGuard{wmiSvc};

  OpenedPhysicalMonitors opened;
  std::string currentTopology;
  if (!ComputeDisplayTopology(currentTopology)) {
    return EmitError("DISPLAY_LIST_FAILED", "Failed to compute display topology", true);
  }

  std::vector<MonitorEntry> displays;
  std::string collectErr;
  if (!CollectDisplays(wmiSvc, opened, displays, collectErr)) {
    return EmitError(collectErr.empty() ? "DISPLAY_LIST_FAILED" : collectErr, "Failed to enumerate displays", true);
  }

  if (action == "list") {
    JsonValue listArr = JsonValue::Array();
    for (const auto& d : displays) {
      listArr.push_back(DescribeDisplayJson(d, wmiSvc));
    }
    std::string verifyTopology;
    if (!ComputeDisplayTopology(verifyTopology) || verifyTopology != currentTopology) {
      return EmitError("DISPLAY_STATE_CHANGED", "Display topology changed during enumeration", true);
    }
    JsonValue out = JsonValue::Object();
    out.set("version", JsonValue(1));
    out.set("success", JsonValue(true));
    out.set("topology", JsonValue(currentTopology));
    out.set("displays", listArr);
    WriteStdoutJson(out);
    return 0;
  }

  // 快捷协议：{"action":"set-brightness","monitorId":"...","brightness":0..100}
  if (action == "set-brightness") {
    std::string monitorId = req.get_string("monitorId");
    const JsonValue* bNode = req.find("brightness");
    if (monitorId.empty() || !bNode || !bNode->is_number() ||
        !std::isfinite(bNode->num_val) || bNode->num_val < 0.0 || bNode->num_val > 100.0) {
      return EmitError("DISPLAY_REQUEST_INVALID", "monitorId and brightness (0..100) are required", true);
    }
    MonitorEntry* target = nullptr;
    for (auto& d : displays) {
      if (d.id == monitorId) { target = &d; break; }
    }
    if (!target) return EmitError("DISPLAY_DISCONNECTED", "Monitor not found", true);
    if (target->mirror) return EmitError("DISPLAY_MIRROR_UNSUPPORTED", "Cannot adjust brightness in mirror mode", true);

    MonitorChangeSpec spec;
    spec.target = target;
    spec.control = "brightness";
    spec.vcpCode = 0x10;
    if (!target->wmiInstance.empty()) {
      if (target->wmiStep <= 0) return EmitError("DISPLAY_CONTROL_UNAVAILABLE", "WMI backlight levels irregular", true);
      spec.maximum = 100 / target->wmiStep;
    } else {
      DWORD cur = 0, maximum = 0;
      if (ReadVcpFeature(target->physicalHandle, 0x10, cur, maximum)) {
        spec.maximum = static_cast<int>(maximum);
      } else {
        DWORD hlMin = 0, hlCur = 0, hlMax = 0;
        if (!ReadHighLevelBrightness(target->physicalHandle, hlMin, hlCur, hlMax)) {
          return EmitError("DISPLAY_CONTROL_UNAVAILABLE", "Monitor does not support DDC/CI brightness", true);
        }
        spec.useHighLevelBrightness = true;
        spec.hlMin = hlMin;
        spec.hlMax = hlMax;
        spec.maximum = static_cast<int>(hlMax - hlMin);
      }
    }
    spec.tolerance = std::min(2.0, 10.0 / static_cast<double>(spec.maximum));
    spec.value = std::round(bNode->num_val * spec.maximum / 100.0) * 100.0 / spec.maximum;

    std::string writeErr;
    if (!WriteChangeValue(spec, wmiSvc, spec.value, writeErr)) {
      return EmitError(writeErr.empty() ? "DISPLAY_WRITE_FAILED" : writeErr, "Failed to apply monitor brightness", true);
    }
    double readback = 0.0;
    std::string readErr;
    if (!ReadChangeCurrentValue(spec, wmiSvc, readback, readErr)) {
      return EmitError(readErr.empty() ? "DISPLAY_READ_FAILED" : readErr, "Failed to verify monitor brightness", true);
    }
    JsonValue out = JsonValue::Object();
    out.set("version", JsonValue(1));
    out.set("success", JsonValue(true));
    out.set("monitorId", JsonValue(target->id));
    out.set("brightness", JsonValue(readback));
    out.set("maximum", JsonValue(spec.maximum));
    WriteStdoutJson(out);
    return 0;
  }

  // MonitorControlService 完整事务协议：{"action":"set","topology":"...","changes":[...]}
  if (action == "set") {
    std::string reqTopology = req.get_string("topology");
    if (reqTopology != currentTopology) {
      return EmitError("DISPLAY_STATE_CHANGED", "Display topology changed before set", true);
    }
    const JsonValue* changesNode = req.find("changes");
    if (!changesNode || !changesNode->is_array() || changesNode->arr_val.empty() || changesNode->arr_val.size() > 16) {
      return EmitError("DISPLAY_REQUEST_INVALID", "Invalid changes array", true);
    }

    std::vector<MonitorChangeSpec> changes;
    std::set<std::string> seenKeys;
    for (const auto& item : changesNode->arr_val) {
      if (!item.is_object()) return EmitError("DISPLAY_REQUEST_INVALID", "Invalid change entry", true);
      std::string id = item.get_string("id");
      std::string ctrl = item.get_string("control");
      const JsonValue* valNode = item.find("value");
      const JsonValue* expNode = item.find("expected");
      if (id.empty() || (ctrl != "brightness" && ctrl != "contrast") ||
          !valNode || !valNode->is_number() || !expNode || !expNode->is_number()) {
        return EmitError("DISPLAY_REQUEST_INVALID", "Incomplete change entry", true);
      }
      double reqVal = valNode->num_val;
      double reqExp = expNode->num_val;
      if (!std::isfinite(reqVal) || reqVal < 0.0 || reqVal > 100.0 ||
          !std::isfinite(reqExp) || reqExp < 0.0 || reqExp > 100.0) {
        return EmitError("DISPLAY_REQUEST_INVALID", "Change percentage out of range", true);
      }
      std::string dedupKey = id + ":" + ctrl;
      if (seenKeys.count(dedupKey) > 0) {
        return EmitError("DISPLAY_REQUEST_INVALID", "Duplicate change target", true);
      }
      seenKeys.insert(dedupKey);

      MonitorEntry* target = nullptr;
      for (auto& d : displays) {
        if (d.id == id) { target = &d; break; }
      }
      if (!target) return EmitError("DISPLAY_DISCONNECTED", "Target display disconnected", true);
      if (target->mirror) return EmitError("DISPLAY_MIRROR_UNSUPPORTED", "Display is in mirror mode", true);

      MonitorChangeSpec spec;
      spec.target = target;
      spec.control = ctrl;
      spec.vcpCode = (ctrl == "brightness") ? 0x10 : 0x12;
      spec.expected = reqExp;

      if (!target->wmiInstance.empty()) {
        if (spec.vcpCode != 0x10 || target->wmiStep <= 0) {
          return EmitError("DISPLAY_CONTROL_UNAVAILABLE", "Control unavailable for WMI display", true);
        }
        spec.maximum = 100 / target->wmiStep;
      } else {
        DWORD cur = 0, maximum = 0;
        if (ReadVcpFeature(target->physicalHandle, spec.vcpCode, cur, maximum)) {
          spec.maximum = static_cast<int>(maximum);
        } else if (spec.vcpCode == 0x10) {
          DWORD hlMin = 0, hlCur = 0, hlMax = 0;
          if (!ReadHighLevelBrightness(target->physicalHandle, hlMin, hlCur, hlMax)) {
            return EmitError("DISPLAY_CONTROL_UNAVAILABLE", "Hardware control unavailable", true);
          }
          spec.useHighLevelBrightness = true;
          spec.hlMin = hlMin;
          spec.hlMax = hlMax;
          spec.maximum = static_cast<int>(hlMax - hlMin);
        } else {
          return EmitError("DISPLAY_CONTROL_UNAVAILABLE", "Hardware contrast control unavailable", true);
        }
      }
      spec.tolerance = std::min(2.0, 10.0 / static_cast<double>(spec.maximum));
      spec.value = std::round(reqVal * spec.maximum / 100.0) * 100.0 / spec.maximum;
      changes.push_back(spec);
    }

    // 读取前校验所有目标的原值是否匹配 expected
    std::vector<double> beforeVals;
    beforeVals.reserve(changes.size());
    for (const auto& c : changes) {
      double curVal = 0.0;
      std::string errCode;
      if (!ReadChangeCurrentValue(c, wmiSvc, curVal, errCode)) {
        return EmitError(errCode.empty() ? "DISPLAY_READ_FAILED" : errCode, "Failed to read current display state", true);
      }
      if (std::fabs(curVal - c.expected) > c.tolerance) {
        return EmitError("DISPLAY_STATE_CHANGED", "Display value changed externally before adjustment", true);
      }
      beforeVals.push_back(curVal);
    }

    std::vector<double> afterVals;
    afterVals.reserve(changes.size());
    size_t touched = 0;
    std::string failCode;

    for (size_t i = 0; i < changes.size(); ++i) {
      std::string nowTopo;
      if (!ComputeDisplayTopology(nowTopo) || nowTopo != currentTopology) {
        failCode = "DISPLAY_STATE_CHANGED";
        break;
      }
      double checkVal = 0.0;
      std::string readErr;
      if (!ReadChangeCurrentValue(changes[i], wmiSvc, checkVal, readErr) ||
          std::fabs(checkVal - beforeVals[i]) > changes[i].tolerance) {
        failCode = "DISPLAY_STATE_CHANGED";
        break;
      }
      touched = i + 1;
      std::string writeErr;
      if (!WriteChangeValue(changes[i], wmiSvc, changes[i].value, writeErr)) {
        failCode = writeErr.empty() ? "DISPLAY_WRITE_FAILED" : writeErr;
        break;
      }
      double actual = 0.0;
      if (!ReadChangeCurrentValue(changes[i], wmiSvc, actual, readErr) ||
          std::fabs(actual - changes[i].value) > changes[i].tolerance) {
        failCode = "DISPLAY_READBACK_MISMATCH";
        break;
      }
      afterVals.push_back(actual);
    }

    if (!failCode.empty()) {
      if (touched == 0) {
        return EmitError(failCode, "Display adjustment aborted before write", true);
      }
      bool restored = true;
      while (touched > 0) {
        size_t i = --touched;
        const auto& c = changes[i];
        double curVal = 0.0;
        std::string rErr;
        if (!ReadChangeCurrentValue(c, wmiSvc, curVal, rErr)) {
          restored = false;
          continue;
        }
        if (std::fabs(curVal - beforeVals[i]) <= c.tolerance) continue;
        // 若已被外部程序修改，不盲目覆盖
        if (std::fabs(curVal - c.value) > c.tolerance) {
          restored = false;
          continue;
        }
        std::string wErr;
        if (!WriteChangeValue(c, wmiSvc, beforeVals[i], wErr)) {
          restored = false;
          continue;
        }
        double verifyVal = 0.0;
        if (!ReadChangeCurrentValue(c, wmiSvc, verifyVal, rErr) ||
            std::fabs(verifyVal - beforeVals[i]) > c.tolerance) {
          restored = false;
        }
      }
      return EmitError(
        restored ? "DISPLAY_WRITE_FAILED_RESTORED" : "DISPLAY_WRITE_OUTCOME_UNKNOWN",
        restored ? "Adjustment rolled back and verified" : "Adjustment failed and rollback could not be confirmed",
        true
      );
    }

    JsonValue changedArr = JsonValue::Array();
    for (size_t i = 0; i < changes.size(); ++i) {
      JsonValue item = JsonValue::Object();
      item.set("id", JsonValue(changes[i].target->id));
      item.set("control", JsonValue(changes[i].control));
      item.set("value", JsonValue(afterVals[i]));
      item.set("maximum", JsonValue(changes[i].maximum));
      changedArr.push_back(item);
    }
    JsonValue out = JsonValue::Object();
    out.set("version", JsonValue(1));
    out.set("success", JsonValue(true));
    out.set("changed", changedArr);
    WriteStdoutJson(out);
    return 0;
  }

  return EmitError("DISPLAY_REQUEST_INVALID", "Unsupported DDC action: " + action, true);
}

} // namespace ztools::winhelper
