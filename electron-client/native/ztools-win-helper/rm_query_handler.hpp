#pragma once

#include "win_utf8.hpp"

#include <restartmanager.h>
#include <cstdio>
#include <set>
#include <vector>

namespace ztools::winhelper {

inline std::string RmAppTypeToString(RM_APP_TYPE appType) {
  switch (appType) {
    case RmUnknownApp: return "UnknownApp";
    case RmMainWindow: return "MainWindow";
    case RmOtherWindow: return "OtherWindow";
    case RmService: return "Service";
    case RmExplorer: return "Explorer";
    case RmConsole: return "Console";
    case RmCritical: return "Critical";
    default: return std::to_string(static_cast<int>(appType));
  }
}

inline std::string FileTimeToIsoUtc(const FILETIME& ft) {
  SYSTEMTIME st{};
  if (!FileTimeToSystemTime(&ft, &st)) return {};
  char buf[64];
  int n = std::snprintf(
    buf, sizeof(buf),
    "%04u-%02u-%02uT%02u:%02u:%02u.%03uZ",
    st.wYear, st.wMonth, st.wDay,
    st.wHour, st.wMinute, st.wSecond, st.wMilliseconds
  );
  return (n > 0) ? std::string(buf, static_cast<size_t>(n)) : std::string{};
}

inline void QueryProcessImageAndStart(DWORD pid, std::string& exePath, std::string& imageBaseName, std::string& startedIso) {
  HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!hProc) return;

  wchar_t pathBuf[32768];
  DWORD size = static_cast<DWORD>(sizeof(pathBuf) / sizeof(pathBuf[0]));
  if (QueryFullProcessImageNameW(hProc, 0, pathBuf, &size) && size > 0) {
    std::wstring full(pathBuf, size);
    exePath = WideToUtf8(full);
    size_t slash = full.find_last_of(L"\\/");
    std::wstring base = (slash != std::wstring::npos) ? full.substr(slash + 1) : full;
    imageBaseName = WideToUtf8(base);
  }

  FILETIME createTime{}, exitTime{}, kernelTime{}, userTime{};
  if (GetProcessTimes(hProc, &createTime, &exitTime, &kernelTime, &userTime)) {
    startedIso = FileTimeToIsoUtc(createTime);
  }
  CloseHandle(hProc);
}

inline int HandleRmQuerySubcommand(const std::string& stdinPayload) {
  std::string trimmed = TrimUtf8(stdinPayload);
  if (trimmed.empty()) {
    return EmitError("RM_INVALID_REQUEST", "Empty stdin payload for rm-query");
  }

  JsonValue doc;
  std::string parseErr;
  if (!JsonValue::Parse(trimmed, doc, parseErr)) {
    return EmitError("RM_INVALID_REQUEST", "Invalid JSON payload for rm-query: " + parseErr);
  }

  const JsonValue* pathsNode = nullptr;
  if (doc.is_object()) {
    pathsNode = doc.find("paths");
  } else if (doc.is_array()) {
    pathsNode = &doc;
  }
  if (!pathsNode || !pathsNode->is_array()) {
    return EmitError("RM_INVALID_REQUEST", "Expected {\"paths\":[...]} or string array for rm-query");
  }

  std::vector<std::wstring> widePaths;
  widePaths.reserve(pathsNode->arr_val.size());
  for (const auto& entry : pathsNode->arr_val) {
    if (!entry.is_string()) continue;
    std::string p = TrimUtf8(entry.str_val);
    if (p.empty()) continue;
    widePaths.push_back(Utf8ToWide(p));
  }

  JsonValue processesArr = JsonValue::Array();
  if (widePaths.empty()) {
    JsonValue out = JsonValue::Object();
    out.set("success", JsonValue(true));
    out.set("processes", processesArr);
    WriteStdoutJson(out);
    return 0;
  }

  DWORD sessionHandle = 0;
  wchar_t sessionKey[CCH_RM_SESSION_KEY + 1] = {};
  DWORD startRes = RmStartSession(&sessionHandle, 0, sessionKey);
  if (startRes != ERROR_SUCCESS) {
    return EmitError("RM_START_FAILED", "RmStartSession failed with error " + std::to_string(startRes));
  }

  struct RmSessionGuard {
    DWORD handle;
    ~RmSessionGuard() { RmEndSession(handle); }
  } guard{sessionHandle};

  std::vector<LPCWSTR> filePtrs;
  filePtrs.reserve(widePaths.size());
  for (const auto& w : widePaths) {
    filePtrs.push_back(w.c_str());
  }

  DWORD regRes = RmRegisterResources(
    sessionHandle,
    static_cast<UINT>(filePtrs.size()),
    filePtrs.data(),
    0, nullptr,
    0, nullptr
  );
  if (regRes != ERROR_SUCCESS) {
    return EmitError("RM_REGISTER_FAILED", "RmRegisterResources failed with error " + std::to_string(regRes));
  }

  UINT procInfoNeeded = 0;
  UINT procInfoCount = 0;
  DWORD rebootReasons = RmRebootReasonNone;
  std::vector<RM_PROCESS_INFO> infos;
  DWORD listRes = ERROR_SUCCESS;

  for (int attempt = 0; attempt < 5; ++attempt) {
    procInfoCount = static_cast<UINT>(infos.size());
    listRes = RmGetList(
      sessionHandle,
      &procInfoNeeded,
      &procInfoCount,
      infos.empty() ? nullptr : infos.data(),
      &rebootReasons
    );
    if (listRes == ERROR_SUCCESS) {
      infos.resize(procInfoCount);
      break;
    }
    if (listRes == ERROR_MORE_DATA) {
      infos.resize(procInfoNeeded + 8);
      continue;
    }
    return EmitError("RM_GET_LIST_FAILED", "RmGetList failed with error " + std::to_string(listRes));
  }
  if (listRes != ERROR_SUCCESS) {
    return EmitError("RM_GET_LIST_FAILED", "RmGetList did not converge after retries");
  }

  DWORD selfPid = GetCurrentProcessId();
  std::set<DWORD> seenPids;
  for (const auto& info : infos) {
    DWORD pid = info.Process.dwProcessId;
    if (pid == 0 || pid == selfPid || seenPids.count(pid) > 0) continue;
    seenPids.insert(pid);

    std::string exePath;
    std::string imageBaseName;
    std::string startedIso;
    QueryProcessImageAndStart(pid, exePath, imageBaseName, startedIso);
    if (startedIso.empty() && (info.Process.ProcessStartTime.dwLowDateTime != 0 || info.Process.ProcessStartTime.dwHighDateTime != 0)) {
      startedIso = FileTimeToIsoUtc(info.Process.ProcessStartTime);
    }

    std::string appName = TrimUtf8(WideToUtf8(info.strAppName));
    std::string procName = !imageBaseName.empty()
      ? imageBaseName
      : (!appName.empty() ? appName : ("PID-" + std::to_string(pid)));
    if (exePath.empty()) {
      exePath = procName;
    }

    std::string appTypeStr = RmAppTypeToString(info.ApplicationType);
    std::string serviceShort = TrimUtf8(WideToUtf8(info.strServiceShortName));

    JsonValue item = JsonValue::Object();
    item.set("pid", JsonValue(static_cast<int64_t>(pid)));
    item.set("name", JsonValue(procName));
    item.set("executablePath", JsonValue(exePath));
    item.set("appType", JsonValue(appTypeStr));
    item.set("serviceType", JsonValue(serviceShort.empty() ? appTypeStr : serviceShort));
    if (!startedIso.empty()) {
      item.set("started", JsonValue(startedIso));
    }
    processesArr.push_back(item);
  }

  JsonValue out = JsonValue::Object();
  out.set("success", JsonValue(true));
  out.set("processes", processesArr);
  WriteStdoutJson(out);
  return 0;
}

} // namespace ztools::winhelper
