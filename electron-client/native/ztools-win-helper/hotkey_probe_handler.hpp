#pragma once

#include "win_utf8.hpp"

namespace ztools::winhelper {

inline int HandleHotkeyProbeSubcommand(const std::string& stdinPayload) {
  std::string trimmed = TrimUtf8(stdinPayload);
  if (trimmed.empty()) {
    return EmitError("HOTKEY_INVALID_REQUEST", "Empty stdin payload for hotkey-probe");
  }

  JsonValue doc;
  std::string parseErr;
  if (!JsonValue::Parse(trimmed, doc, parseErr)) {
    return EmitError("HOTKEY_INVALID_REQUEST", "Invalid JSON payload for hotkey-probe: " + parseErr);
  }

  const JsonValue* itemsNode = nullptr;
  if (doc.is_object()) {
    itemsNode = doc.find("items");
  } else if (doc.is_array()) {
    itemsNode = &doc;
  }
  if (!itemsNode || !itemsNode->is_array()) {
    return EmitError("HOTKEY_INVALID_REQUEST", "Expected {\"items\":[...]} for hotkey-probe");
  }

  JsonValue resultsArr = JsonValue::Array();
  int hotkeyId = 9100;
  for (const auto& entry : itemsNode->arr_val) {
    if (!entry.is_object()) {
      return EmitError("HOTKEY_INVALID_REQUEST", "Each hotkey probe item must be an object");
    }
    std::string combo = entry.get_string("combo");
    const JsonValue* modsNode = entry.find("mods");
    const JsonValue* vkNode = entry.find("vk");
    if (combo.empty() || !modsNode || !modsNode->is_number() || !vkNode || !vkNode->is_number()) {
      return EmitError("HOTKEY_INVALID_REQUEST", "Each hotkey probe item requires combo, mods, and vk");
    }
    if (modsNode->int_val < 0 || vkNode->int_val <= 0 || vkNode->int_val > 0xFFFF) {
      return EmitError("HOTKEY_INVALID_REQUEST", "Invalid mods or vk value for combo: " + combo);
    }

    ++hotkeyId;
    UINT mods = static_cast<UINT>(modsNode->int_val) | MOD_NOREPEAT;
    UINT vk = static_cast<UINT>(vkNode->int_val);

    BOOL ok = RegisterHotKey(nullptr, hotkeyId, mods, vk);
    std::string status = "occupied";
    if (ok) {
      UnregisterHotKey(nullptr, hotkeyId);
      status = "registered";
    }

    JsonValue resItem = JsonValue::Object();
    resItem.set("combo", JsonValue(combo));
    resItem.set("status", JsonValue(status));
    resultsArr.push_back(resItem);
  }

  JsonValue out = JsonValue::Object();
  out.set("success", JsonValue(true));
  out.set("results", resultsArr);
  WriteStdoutJson(out);
  return 0;
}

} // namespace ztools::winhelper
