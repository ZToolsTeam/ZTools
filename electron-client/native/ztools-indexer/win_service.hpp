#pragma once

#ifdef _WIN32

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdint>
#include <string>
#include <string_view>

namespace ztools::indexer {

inline constexpr wchar_t kIndexerServiceName[] = L"ZToolsIndexerService";
inline constexpr wchar_t kIndexerServiceDisplayName[] = L"ZTools File Indexer Service";
inline constexpr wchar_t kIndexerPipeName[] = L"\\\\.\\pipe\\ZToolsIndexerService.v1";
inline constexpr uint32_t kDefaultIdleTimeoutSeconds = 300;
inline constexpr uint32_t kMaxConcurrentPipeClients = 8;
inline constexpr int kExitCodeOutsideScm = 3;

// 以 Windows SCM 服务模式运行（SCM 外部直接调用返回退出码 3 Fail-Closed）
int RunIndexerWindowsService(uint32_t idle_timeout_sec = kDefaultIdleTimeoutSeconds) noexcept;

// 本地调试控制台模式运行（不经 SCM，使用当前用户令牌与受保护管道）
int RunIndexerServiceConsole(
  uint32_t idle_timeout_sec = kDefaultIdleTimeoutSeconds,
  const std::wstring& custom_pipe_name = L""
) noexcept;

// 产后内建自检模式：校验最小权限 DACL、多用户路径隔离、桥身份防劫持策略及空闲自动落盘退服
int RunIndexerServiceSelfTest() noexcept;

// 供测试复用的最小权限管道 DACL 校验函数
bool ValidateMinimalIndexerPipeDacl(
  PSECURITY_DESCRIPTOR descriptor,
  PSID client_sid,
  PSID service_sid,
  DWORD* error
) noexcept;

// 供客户端桥校验服务进程路径使用的最小进程查询权授权
bool GrantIndexerServiceProcessQueryAccess(HANDLE process, PSID sid, DWORD* error) noexcept;

} // namespace ztools::indexer

#endif // _WIN32
