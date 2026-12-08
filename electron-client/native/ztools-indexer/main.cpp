#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#endif

#include <cstdint>
#include <exception>
#include <iostream>
#include <mutex>
#include <string>

#include "indexer_engine.hpp"

#ifdef _WIN32
#include "win_service.hpp"
#include "win_service_bridge.hpp"
#endif

using namespace ztools::sidecar;
using namespace ztools::indexer;

namespace {

bool ParsePositiveU32Arg(const std::string& raw, uint32_t max_val, uint32_t& out) {
  if (raw.empty() || raw.size() > 10) return false;
  uint64_t val = 0;
  for (char c : raw) {
    if (c < '0' || c > '9') return false;
    val = val * 10u + static_cast<uint64_t>(c - '0');
    if (val > max_val) return false;
  }
  if (val == 0) return false;
  out = static_cast<uint32_t>(val);
  return true;
}

} // namespace

int main(int argc, char* argv[]) {
  try {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);

    bool run_service = false;
    bool run_service_bridge = false;
    bool run_service_console = false;
    bool run_service_self_test = false;
    uint32_t idle_timeout_sec = kDefaultIdleTimeoutSeconds;
    uint32_t bridge_timeout_ms = 5000;
#endif

#ifdef ZTOOLS_ENABLE_SIDECAR_MOCK
    size_t auto_mock_count = 0;
#endif

    for (int i = 1; i < argc; ++i) {
      const std::string arg = argv[i];
      if (arg == "--pipe" || arg.rfind("--pipe=", 0) == 0) {
        // 安全加固：彻底移除无 DACL 鉴权的 Named Pipe 调试入口，遇该参数直接 Fail-Closed 退出
        std::cerr << "[ztools-indexer] Named pipe transport (--pipe) is disabled for security reasons. Use stdin/stdout JSON-RPC transport.\n";
        return 2;
      } else if (arg.rfind("--mock-count=", 0) == 0) {
#ifdef ZTOOLS_ENABLE_SIDECAR_MOCK
        auto_mock_count = std::stoull(arg.substr(13));
#else
        std::cerr << "[ztools-indexer] Mock mode (--mock-count) is disabled in release builds.\n";
        return 2;
#endif
      }
#ifdef _WIN32
      else if (arg == "--service") {
        run_service = true;
      } else if (arg == "--service-bridge") {
        run_service_bridge = true;
      } else if (arg == "--service-console") {
        run_service_console = true;
      } else if (arg == "--service-self-test") {
        run_service_self_test = true;
      } else if (arg.rfind("--idle-timeout-sec=", 0) == 0) {
        uint32_t parsed = 0;
        if (ParsePositiveU32Arg(arg.substr(19), 86400, parsed)) {
          idle_timeout_sec = parsed;
        }
      } else if (arg.rfind("--timeout-ms=", 0) == 0) {
        uint32_t parsed = 0;
        if (ParsePositiveU32Arg(arg.substr(13), 60000, parsed)) {
          bridge_timeout_ms = parsed;
        }
      }
#endif
    }

#ifdef _WIN32
    if (run_service_self_test) {
      return RunIndexerServiceSelfTest();
    }
    if (run_service) {
      return RunIndexerWindowsService(idle_timeout_sec);
    }
    if (run_service_bridge) {
      return RunIndexerServiceBridge(bridge_timeout_ms);
    }
    if (run_service_console) {
      return RunIndexerServiceConsole(idle_timeout_sec);
    }
#endif

    // 无参本地侧车模式（stdin/stdout 匿名管道 JSON-RPC，供便携版 / 非提权安装 / macOS 使用）
    IndexerEngine::Options opts;
    opts.enable_usn_watcher = false;
    opts.skip_sidecar_token_auth = false;
    IndexerEngine engine(opts);

#ifdef ZTOOLS_ENABLE_SIDECAR_MOCK
    if (auto_mock_count > 0) {
      engine.SeedMockDataset(auto_mock_count);
    }
#endif

    std::mutex write_mutex;
    auto stdout_write = [&](const std::string& out) {
      std::lock_guard<std::mutex> lk(write_mutex);
      std::cout << out;
      std::cout.flush();
    };

    std::string line;
    while (std::getline(std::cin, line)) {
      if (line.empty() || line == "\r") continue;
      if (!line.empty() && line.back() == '\r') line.pop_back();

      bool should_shutdown = false;
      engine.HandleIncomingLine(line, stdout_write, should_shutdown);
      if (should_shutdown) {
        break;
      }
    }

    engine.Stop();
    return 0;
  } catch (const std::exception& ex) {
    std::cerr << "[ztools-indexer] Unhandled exception: " << ex.what() << "\n";
    return 1;
  } catch (...) {
    std::cerr << "[ztools-indexer] Unhandled unknown exception\n";
    return 1;
  }
}
