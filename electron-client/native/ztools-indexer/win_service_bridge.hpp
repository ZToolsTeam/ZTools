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

// --service-bridge 专用进程退出码契约：
// 10 = 服务未安装 / 普通用户无权唤醒 / 已禁用 -> Electron 无感降级至本地侧车
// 20 = SCM 服务端身份核验失败（疑似管道劫持） -> Electron Fail-Fast 记录安全告警，绝不信任该管道
inline constexpr int kBridgeExitServiceUnavailable = 10;
inline constexpr int kBridgeExitAuthenticationFailed = 20;

struct IndexerBridgePeerIdentity {
  DWORD pipe_server_pid = 0;
  DWORD service_pid = 0;
  DWORD service_type = 0;
  DWORD service_state = 0;
  std::wstring service_account;
  std::wstring configured_image;
  std::wstring running_image;
  std::wstring bridge_image;
};

// 纯策略函数：校验对端管道服务端是否确为同安装目录受控 ZToolsIndexerService
bool IsTrustedIndexerBridgePeer(const IndexerBridgePeerIdentity& identity) noexcept;

// 运行客户端安全桥：按需无 UAC 静默唤醒服务 -> 连接受保护命名管道 -> 双重防劫持核验 -> stdin/stdout 全双工转发
int RunIndexerServiceBridge(uint32_t timeout_ms = 5000) noexcept;

} // namespace ztools::indexer

#endif // _WIN32
