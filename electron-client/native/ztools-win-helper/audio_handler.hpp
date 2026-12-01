#pragma once

#include "win_utf8.hpp"

#include <mmdeviceapi.h>
#include <endpointvolume.h>
#include <propsys.h>
#include <mmreg.h>
#include <cmath>
#include <optional>
#include <vector>

namespace ztools::winhelper {

// Windows 未公开的 IPolicyConfig / IPolicyConfigVista COM 契约，用于设置默认音频端点
struct DeviceShareMode;

interface DECLSPEC_UUID("f8679f50-850a-41cf-9c72-430f290290c8") IPolicyConfig : public IUnknown {
  virtual HRESULT STDMETHODCALLTYPE GetMixFormat(PCWSTR, WAVEFORMATEX**) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetDeviceFormat(PCWSTR, INT, WAVEFORMATEX**) = 0;
  virtual HRESULT STDMETHODCALLTYPE ResetDeviceFormat(PCWSTR) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetDeviceFormat(PCWSTR, WAVEFORMATEX*, WAVEFORMATEX*) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetProcessingPeriod(PCWSTR, INT, PINT64, PINT64) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetProcessingPeriod(PCWSTR, PINT64) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetShareMode(PCWSTR, DeviceShareMode*) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetShareMode(PCWSTR, DeviceShareMode*) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetPropertyValue(PCWSTR, const PROPERTYKEY&, PROPVARIANT*) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetPropertyValue(PCWSTR, const PROPERTYKEY&, PROPVARIANT*) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetDefaultEndpoint(PCWSTR wszDeviceId, ERole eRole) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetEndpointVisibility(PCWSTR, INT) = 0;
};

interface DECLSPEC_UUID("568b9108-44bf-40b4-9006-86afe5b5a620") IPolicyConfigVista : public IUnknown {
  virtual HRESULT STDMETHODCALLTYPE GetMixFormat(PCWSTR, WAVEFORMATEX**) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetDeviceFormat(PCWSTR, INT, WAVEFORMATEX**) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetDeviceFormat(PCWSTR, WAVEFORMATEX*, WAVEFORMATEX*) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetProcessingPeriod(PCWSTR, INT, PINT64, PINT64) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetProcessingPeriod(PCWSTR, PINT64) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetShareMode(PCWSTR, DeviceShareMode*) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetShareMode(PCWSTR, DeviceShareMode*) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetPropertyValue(PCWSTR, const PROPERTYKEY&, PROPVARIANT*) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetPropertyValue(PCWSTR, const PROPERTYKEY&, PROPVARIANT*) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetDefaultEndpoint(PCWSTR wszDeviceId, ERole eRole) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetEndpointVisibility(PCWSTR, INT) = 0;
};

static constexpr CLSID kClsidPolicyConfigClient = {
  0x870af99c, 0x171d, 0x4f9e, {0xaf, 0x0d, 0xe6, 0x3d, 0xf4, 0x0c, 0x2b, 0xc9}
};
static constexpr IID kIidPolicyConfig = {
  0xf8679f50, 0x850a, 0x41cf, {0x9c, 0x72, 0x43, 0x0f, 0x29, 0x02, 0x90, 0xc8}
};
static constexpr CLSID kClsidPolicyConfigVistaClient = {
  0x294935ce, 0xf637, 0x4e7c, {0xa4, 0x1b, 0xab, 0x25, 0x54, 0x60, 0xb8, 0x62}
};
static constexpr IID kIidPolicyConfigVista = {
  0x568b9108, 0x44bf, 0x40b4, {0x90, 0x06, 0x86, 0xaf, 0xe5, 0xb5, 0xa6, 0x20}
};

// 显式声明所需 Core Audio 属性键，避免不同 Windows SDK 头的 INITGUID 链接冲突
static constexpr PROPERTYKEY kPkeyDeviceFriendlyName = {
  {0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 14
};
static constexpr PROPERTYKEY kPkeyDeviceDesc = {
  {0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 2
};
static constexpr PROPERTYKEY kPkeyDeviceEnumeratorName = {
  {0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 24
};
static constexpr PROPERTYKEY kPkeyAudioEndpointFormFactor = {
  {0x1da5d803, 0xd492, 0x4edd, {0x8c, 0x23, 0xe0, 0xc0, 0xff, 0xee, 0x7f, 0x0e}}, 0
};
static constexpr PROPERTYKEY kPkeyAudioEngineDeviceFormat = {
  {0xf19f064d, 0x082c, 0x4e27, {0xbc, 0x73, 0x68, 0x82, 0xa1, 0xbb, 0x8e, 0x4c}}, 0
};

struct AudioDeviceInfo {
  std::string id;       // "<type>:<uid>"
  std::string uid;      // Windows IMMDevice endpoint ID
  std::wstring uidWide;
  std::string name;
  std::string type;     // "output" | "input"
  bool isDefault = false;
  bool canSetDefault = true;
  bool canSetVolume = false;
  bool canMute = false;
  std::optional<int> volume;
  std::optional<bool> muted;
  std::string transport;
  int sampleRate = 0;
  int channels = 0;
};

inline std::string ReadPropString(IPropertyStore* store, const PROPERTYKEY& key) {
  if (!store) return {};
  PROPVARIANT var;
  PropVariantInit(&var);
  std::string result;
  if (SUCCEEDED(store->GetValue(key, &var))) {
    if (var.vt == VT_LPWSTR && var.pwszVal != nullptr) {
      result = TrimUtf8(WideToUtf8(var.pwszVal));
    }
    PropVariantClear(&var);
  }
  return result;
}

inline std::string InferAudioTransport(IPropertyStore* store, const std::string& name) {
  std::string enumerator = ToLowerAscii(ReadPropString(store, kPkeyDeviceEnumeratorName));
  std::string lowerName = ToLowerAscii(name);

  if (enumerator.find("bth") != std::string::npos || lowerName.find("bluetooth") != std::string::npos) {
    if (enumerator.find("bthle") != std::string::npos) return "bluetoothle";
    return "bluetooth";
  }
  if (enumerator.find("usb") != std::string::npos) {
    return "usb";
  }

  uint32_t formFactor = 10; // UnknownFormFactor
  if (store) {
    PROPVARIANT var;
    PropVariantInit(&var);
    if (SUCCEEDED(store->GetValue(kPkeyAudioEndpointFormFactor, &var))) {
      if (var.vt == VT_UI4) formFactor = var.ulVal;
      PropVariantClear(&var);
    }
  }
  // 8 = DigitalAudioDisplayDevice (HDMI / DisplayPort)
  if (formFactor == 8 || lowerName.find("hdmi") != std::string::npos) {
    if (lowerName.find("displayport") != std::string::npos) return "displayport";
    return "hdmi";
  }
  if (lowerName.find("displayport") != std::string::npos) {
    return "displayport";
  }
  if (enumerator == "hdaudio" || enumerator == "intelhd" || enumerator == "acpi" || enumerator == "pci") {
    return "builtin";
  }
  if (enumerator == "root" || lowerName.find("vb-audio") != std::string::npos || lowerName.find("virtual") != std::string::npos) {
    return "virtual";
  }
  return {};
}

inline void ReadAudioFormat(IPropertyStore* store, int& sampleRate, int& channels) {
  sampleRate = 0;
  channels = 0;
  if (!store) return;
  PROPVARIANT var;
  PropVariantInit(&var);
  if (SUCCEEDED(store->GetValue(kPkeyAudioEngineDeviceFormat, &var))) {
    if (var.vt == VT_BLOB && var.blob.cbSize >= sizeof(WAVEFORMATEX) && var.blob.pBlobData != nullptr) {
      const auto* wf = reinterpret_cast<const WAVEFORMATEX*>(var.blob.pBlobData);
      if (wf->nSamplesPerSec > 0 && wf->nSamplesPerSec <= 768000) {
        sampleRate = static_cast<int>(wf->nSamplesPerSec);
      }
      if (wf->nChannels > 0 && wf->nChannels <= 64) {
        channels = static_cast<int>(wf->nChannels);
      }
    }
    PropVariantClear(&var);
  }
}

inline std::wstring GetDefaultEndpointId(IMMDeviceEnumerator* enumerator, EDataFlow flow) {
  IMMDevice* dev = nullptr;
  if (FAILED(enumerator->GetDefaultAudioEndpoint(flow, eConsole, &dev)) || !dev) {
    return {};
  }
  LPWSTR rawId = nullptr;
  std::wstring id;
  if (SUCCEEDED(dev->GetId(&rawId)) && rawId) {
    id = rawId;
    CoTaskMemFree(rawId);
  }
  dev->Release();
  return id;
}

inline bool ReadAudioDeviceInfo(
  IMMDevice* dev,
  const std::string& typeStr,
  const std::wstring& defaultUid,
  AudioDeviceInfo& out
) {
  LPWSTR rawId = nullptr;
  if (FAILED(dev->GetId(&rawId)) || !rawId) return false;
  out.uidWide = rawId;
  CoTaskMemFree(rawId);

  out.uid = WideToUtf8(out.uidWide);
  if (out.uid.empty()) return false;
  out.type = typeStr;
  out.id = typeStr + ":" + out.uid;
  out.isDefault = (!defaultUid.empty() && _wcsicmp(out.uidWide.c_str(), defaultUid.c_str()) == 0);
  out.canSetDefault = true;

  IPropertyStore* store = nullptr;
  if (SUCCEEDED(dev->OpenPropertyStore(STGM_READ, &store)) && store) {
    out.name = ReadPropString(store, kPkeyDeviceFriendlyName);
    if (out.name.empty()) {
      out.name = ReadPropString(store, kPkeyDeviceDesc);
    }
    out.transport = InferAudioTransport(store, out.name);
    ReadAudioFormat(store, out.sampleRate, out.channels);
    store->Release();
  }
  if (out.name.empty()) {
    out.name = out.uid;
  }

  IAudioEndpointVolume* epVol = nullptr;
  if (SUCCEEDED(dev->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&epVol))) && epVol) {
    float scalar = 0.0f;
    if (SUCCEEDED(epVol->GetMasterVolumeLevelScalar(&scalar))) {
      int pct = static_cast<int>(std::lround(static_cast<double>(scalar) * 100.0));
      if (pct < 0) pct = 0;
      if (pct > 100) pct = 100;
      out.volume = pct;
      out.canSetVolume = true;
    }
    BOOL muteFlag = FALSE;
    if (SUCCEEDED(epVol->GetMute(&muteFlag))) {
      out.muted = (muteFlag != FALSE);
      out.canMute = true;
    }
    epVol->Release();
  }
  return true;
}

inline JsonValue AudioDeviceToJson(const AudioDeviceInfo& d) {
  JsonValue o = JsonValue::Object();
  o.set("id", JsonValue(d.id));
  o.set("uid", JsonValue(d.uid));
  o.set("name", JsonValue(d.name));
  o.set("type", JsonValue(d.type));
  o.set("isDefault", JsonValue(d.isDefault));
  o.set("canSetDefault", JsonValue(d.canSetDefault));
  o.set("canSetVolume", JsonValue(d.canSetVolume));
  o.set("canMute", JsonValue(d.canMute));
  if (d.volume.has_value()) o.set("volume", JsonValue(*d.volume));
  if (d.muted.has_value()) o.set("muted", JsonValue(*d.muted));
  if (!d.transport.empty()) o.set("transport", JsonValue(d.transport));
  if (d.sampleRate > 0) o.set("sampleRate", JsonValue(d.sampleRate));
  if (d.channels > 0) o.set("channels", JsonValue(d.channels));
  return o;
}

inline bool EnumerateAudioFlow(
  IMMDeviceEnumerator* enumerator,
  EDataFlow flow,
  const std::string& typeStr,
  std::vector<AudioDeviceInfo>& devices
) {
  std::wstring defaultUid = GetDefaultEndpointId(enumerator, flow);
  IMMDeviceCollection* collection = nullptr;
  if (FAILED(enumerator->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &collection)) || !collection) {
    return false;
  }
  UINT count = 0;
  if (SUCCEEDED(collection->GetCount(&count))) {
    for (UINT i = 0; i < count; ++i) {
      IMMDevice* dev = nullptr;
      if (SUCCEEDED(collection->Item(i, &dev)) && dev) {
        AudioDeviceInfo info;
        if (ReadAudioDeviceInfo(dev, typeStr, defaultUid, info)) {
          devices.push_back(std::move(info));
        }
        dev->Release();
      }
    }
  }
  collection->Release();
  return true;
}

inline HRESULT SetSystemDefaultAudioEndpoint(PCWSTR deviceId) {
  IPolicyConfig* policy = nullptr;
  HRESULT hr = CoCreateInstance(
    kClsidPolicyConfigClient, nullptr, CLSCTX_ALL, kIidPolicyConfig, reinterpret_cast<void**>(&policy)
  );
  if (SUCCEEDED(hr) && policy) {
    HRESULT h1 = policy->SetDefaultEndpoint(deviceId, eConsole);
    HRESULT h2 = policy->SetDefaultEndpoint(deviceId, eMultimedia);
    HRESULT h3 = policy->SetDefaultEndpoint(deviceId, eCommunications);
    policy->Release();
    if (SUCCEEDED(h1)) {
      (void)h2;
      (void)h3;
      return S_OK;
    }
    return h1;
  }

  IPolicyConfigVista* vista = nullptr;
  hr = CoCreateInstance(
    kClsidPolicyConfigVistaClient, nullptr, CLSCTX_ALL, kIidPolicyConfigVista, reinterpret_cast<void**>(&vista)
  );
  if (SUCCEEDED(hr) && vista) {
    HRESULT h1 = vista->SetDefaultEndpoint(deviceId, eConsole);
    HRESULT h2 = vista->SetDefaultEndpoint(deviceId, eMultimedia);
    HRESULT h3 = vista->SetDefaultEndpoint(deviceId, eCommunications);
    vista->Release();
    if (SUCCEEDED(h1)) {
      (void)h2;
      (void)h3;
      return S_OK;
    }
    return h1;
  }
  return hr;
}

inline int HandleAudioSubcommand(const std::string& stdinPayload) {
  ScopedComInit com(COINIT_APARTMENTTHREADED);
  if (!com.ok()) {
    return EmitError("AUDIO_COM_INIT_FAILED", "Failed to initialize COM for Core Audio", true);
  }

  JsonValue req = JsonValue::Object();
  if (!TrimUtf8(stdinPayload).empty()) {
    std::string parseErr;
    if (!JsonValue::Parse(stdinPayload, req, parseErr) || !req.is_object()) {
      return EmitError("AUDIO_INVALID_REQUEST", "Invalid audio JSON request: " + parseErr, true);
    }
  }

  // 兼容 action/role/deviceId（新协议）与 operation/type/id（ZToolsMacAudio 协议）
  std::string action = req.get_string("action");
  if (action.empty()) action = req.get_string("operation");
  if (action.empty()) action = "list";
  if (action == "default") action = "set-default";
  else if (action == "volume") action = "set-volume";
  else if (action == "mute") action = "toggle-mute";

  std::string role = req.get_string("role");
  if (role.empty()) role = req.get_string("type");
  if (role.empty()) role = "output";

  std::string requestedId = req.get_string("deviceId");
  if (requestedId.empty()) requestedId = req.get_string("id");

  IMMDeviceEnumerator* enumerator = nullptr;
  HRESULT hr = CoCreateInstance(
    __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator),
    reinterpret_cast<void**>(&enumerator)
  );
  if (FAILED(hr) || !enumerator) {
    return EmitError("AUDIO_ENUMERATOR_FAILED", "Failed to create IMMDeviceEnumerator", true);
  }

  struct EnumeratorGuard {
    IMMDeviceEnumerator* ptr;
    ~EnumeratorGuard() { if (ptr) ptr->Release(); }
  } guard{enumerator};

  if (action == "list") {
    std::vector<AudioDeviceInfo> devices;
    bool okOut = EnumerateAudioFlow(enumerator, eRender, "output", devices);
    bool okIn = EnumerateAudioFlow(enumerator, eCapture, "input", devices);
    if (!okOut && !okIn) {
      return EmitError("AUDIO_LIST_FAILED", "Failed to enumerate Core Audio endpoints", true);
    }
    JsonValue arr = JsonValue::Array();
    for (const auto& d : devices) {
      arr.push_back(AudioDeviceToJson(d));
    }
    JsonValue out = JsonValue::Object();
    out.set("version", JsonValue(1));
    out.set("success", JsonValue(true));
    out.set("devices", arr);
    WriteStdoutJson(out);
    return 0;
  }

  if (role != "output" && role != "input") {
    return EmitError("AUDIO_INVALID_REQUEST", "role must be 'output' or 'input'", true);
  }
  EDataFlow flow = (role == "output") ? eRender : eCapture;

  std::vector<AudioDeviceInfo> candidates;
  if (!EnumerateAudioFlow(enumerator, flow, role, candidates)) {
    return EmitError("AUDIO_LIST_FAILED", "Failed to enumerate audio endpoints for requested role", true);
  }

  // 解析目标设备（支持 id / uid / name，缺省则取该方向的当前默认设备）
  const AudioDeviceInfo* target = nullptr;
  if (!requestedId.empty()) {
    int matches = 0;
    for (const auto& item : candidates) {
      if (item.id == requestedId || item.uid == requestedId || item.name == requestedId) {
        target = &item;
        ++matches;
      }
    }
    if (matches == 0) {
      return EmitError("AUDIO_DEVICE_MISSING", "Audio device not found", true);
    }
    if (matches > 1) {
      return EmitError("AUDIO_DEVICE_AMBIGUOUS", "Audio device identifier matched multiple endpoints", true);
    }
  } else {
    for (const auto& item : candidates) {
      if (item.isDefault) {
        target = &item;
        break;
      }
    }
    if (!target) {
      return EmitError("AUDIO_DEFAULT_MISSING", "No default audio device available for requested role", true);
    }
  }

  std::wstring targetUidWide = target->uidWide;

  if (action == "set-default") {
    if (requestedId.empty()) {
      return EmitError("AUDIO_INVALID_REQUEST", "deviceId is required for set-default", true);
    }
    HRESULT setHr = SetSystemDefaultAudioEndpoint(targetUidWide.c_str());
    if (FAILED(setHr)) {
      return EmitError("AUDIO_DEFAULT_SET_FAILED", "IPolicyConfig::SetDefaultEndpoint failed", true);
    }
  } else if (action == "set-volume") {
    const JsonValue* volNode = req.find("volume");
    if (!volNode || !volNode->is_number()) {
      return EmitError("AUDIO_INVALID_REQUEST", "volume must be a number between 0 and 100", true);
    }
    double volPct = volNode->num_val;
    if (!std::isfinite(volPct) || volPct < 0.0 || volPct > 100.0) {
      return EmitError("AUDIO_INVALID_REQUEST", "volume must be between 0 and 100", true);
    }
    IMMDevice* dev = nullptr;
    if (FAILED(enumerator->GetDevice(targetUidWide.c_str(), &dev)) || !dev) {
      return EmitError("AUDIO_DEVICE_MISSING", "Audio device disconnected before volume update", true);
    }
    IAudioEndpointVolume* epVol = nullptr;
    HRESULT actHr = dev->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&epVol));
    dev->Release();
    if (FAILED(actHr) || !epVol) {
      return EmitError("AUDIO_CONTROL_UNSUPPORTED", "Device does not expose IAudioEndpointVolume", true);
    }
    float scalar = static_cast<float>(volPct / 100.0);
    HRESULT setHr = epVol->SetMasterVolumeLevelScalar(scalar, nullptr);
    epVol->Release();
    if (FAILED(setHr)) {
      return EmitError("AUDIO_CONTROL_UNSUPPORTED", "Failed to set endpoint volume", true);
    }
  } else if (action == "toggle-mute") {
    IMMDevice* dev = nullptr;
    if (FAILED(enumerator->GetDevice(targetUidWide.c_str(), &dev)) || !dev) {
      return EmitError("AUDIO_DEVICE_MISSING", "Audio device disconnected before mute update", true);
    }
    IAudioEndpointVolume* epVol = nullptr;
    HRESULT actHr = dev->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&epVol));
    dev->Release();
    if (FAILED(actHr) || !epVol) {
      return EmitError("AUDIO_CONTROL_UNSUPPORTED", "Device does not expose IAudioEndpointVolume", true);
    }
    BOOL nextMute = FALSE;
    const JsonValue* mutedNode = req.find("muted");
    if (mutedNode && mutedNode->is_bool()) {
      nextMute = mutedNode->bool_val ? TRUE : FALSE;
    } else {
      BOOL currentMute = FALSE;
      if (FAILED(epVol->GetMute(&currentMute))) {
        epVol->Release();
        return EmitError("AUDIO_CONTROL_UNSUPPORTED", "Failed to read current mute state", true);
      }
      nextMute = currentMute ? FALSE : TRUE;
    }
    HRESULT setHr = epVol->SetMute(nextMute, nullptr);
    epVol->Release();
    if (FAILED(setHr)) {
      return EmitError("AUDIO_CONTROL_UNSUPPORTED", "Failed to update endpoint mute state", true);
    }
  } else {
    return EmitError("AUDIO_INVALID_REQUEST", "Unsupported audio action: " + action, true);
  }

  // 操作后回读最新端点状态，保证返回给上层的是真实硬件状态
  IMMDevice* refreshed = nullptr;
  if (FAILED(enumerator->GetDevice(targetUidWide.c_str(), &refreshed)) || !refreshed) {
    return EmitError("AUDIO_DEVICE_CHANGED", "Audio device became unavailable during readback", true);
  }
  AudioDeviceInfo updated;
  std::wstring latestDefault = GetDefaultEndpointId(enumerator, flow);
  bool readOk = ReadAudioDeviceInfo(refreshed, role, latestDefault, updated);
  refreshed->Release();
  if (!readOk) {
    return EmitError("AUDIO_READBACK_MISMATCH", "Failed to read back updated audio device state", true);
  }

  if (action == "set-default" && !updated.isDefault) {
    return EmitError("AUDIO_READBACK_MISMATCH", "Default audio device did not switch after SetDefaultEndpoint", true);
  }

  JsonValue out = JsonValue::Object();
  out.set("version", JsonValue(1));
  out.set("success", JsonValue(true));
  out.set("device", AudioDeviceToJson(updated));
  WriteStdoutJson(out);
  return 0;
}

} // namespace ztools::winhelper
