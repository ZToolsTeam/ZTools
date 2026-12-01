#pragma once

#include "ztools_service/command_dispatcher.hpp"
#include "ztools_service/service_command_protocol.hpp"

#include <string_view>

namespace ztools::service {

// 写入单条本地提权写审计日志（JSONL 格式，追加到受保护服务日志目录）。
void AppendPrivilegedWriteAudit(
    std::string_view plugin_id,
    std::string_view target_id,
    std::string_view operation,
    bool success,
    std::string_view code) noexcept;

// 执行已经过 CommandPolicy 校验的白名单受控提权写命令。
CommandDispatchResult ExecutePrivilegedWriteCommand(
    const ServiceCommandView& command);

}  // namespace ztools::service
