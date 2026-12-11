#include "win_utf8.hpp"
#include "audio_handler.hpp"
#include "rm_query_handler.hpp"
#include "hotkey_probe_handler.hpp"
#include "ddc_handler.hpp"
#include "selection_gesture_handler.hpp"
#include "icon_handler.hpp"
#include "window_target_handler.hpp"
#include "screen_capture_handler.hpp"
#include "mouse_track_handler.hpp"

#include <exception>
#include <string>

int main(int argc, char* argv[]) {
  using namespace ztools::winhelper;
  InitBinaryUtf8Stdio();

  try {
    if (argc < 2) {
      return EmitError("INVALID_SUBCOMMAND", "Usage: ztools-win-helper.exe <audio|rm-query|hotkey-probe|ddc|wait-selection|icon|window-target|screen-capture|mouse-track>");
    }
    std::string subcommand = argv[1];
    // mouse-track 为常驻流式子命令：stdin 首行为配置、其后作为生命周期管道，
    // 必须在读取全部 stdin（读到 EOF 才返回）之前单独分流
    if (subcommand == "mouse-track") {
      return HandleMouseTrackSubcommand();
    }
    std::string stdinPayload;
    std::string readErr;
    if (!ReadAllStdin(stdinPayload, readErr)) {
      return EmitError("STDIN_READ_ERROR", readErr);
    }

    if (subcommand == "audio") {
      return HandleAudioSubcommand(stdinPayload);
    }
    if (subcommand == "rm-query") {
      return HandleRmQuerySubcommand(stdinPayload);
    }
    if (subcommand == "hotkey-probe") {
      return HandleHotkeyProbeSubcommand(stdinPayload);
    }
    if (subcommand == "ddc") {
      return HandleDdcSubcommand(stdinPayload);
    }
    if (subcommand == "wait-selection") {
      return HandleWaitSelectionSubcommand(stdinPayload);
    }
    if (subcommand == "icon") {
      return HandleIconSubcommand(stdinPayload);
    }
    if (subcommand == "window-target") {
      return HandleWindowTargetSubcommand(stdinPayload);
    }
    if (subcommand == "screen-capture") {
      return HandleScreenCaptureSubcommand(stdinPayload);
    }
    return EmitError("UNKNOWN_SUBCOMMAND", "Unknown subcommand: " + subcommand);
  } catch (const std::exception& ex) {
    return EmitError("UNHANDLED_EXCEPTION", ex.what());
  } catch (...) {
    return EmitError("UNHANDLED_EXCEPTION", "Unknown native exception");
  }
}
