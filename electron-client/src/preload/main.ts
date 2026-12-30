import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { SDK_LEGACY_CONTRACT_VERSION } from '../contracts/protocol-versions.js'
import { SDK_LANE_HANDSHAKE_CHANNEL } from '../contracts/sdk-lane-handshake.js'
import { createReferenceTransportBridge } from './reference-transport.js'
import { createNetworkRequestCancellationBridge } from './network-request-cancellation.js'
import { createRuntimeCapabilityRequestCancellationBridge } from './runtime-capability-request-cancellation.js'

const IPC_CALL_CHANNEL = 'ztools:call'
const IPC_EVENT_CHANNEL = 'ztools:event'
const FILE_DROP_CHANNEL = 'ztools:native-file-drop'
const FILE_PASTE_CHANNEL = 'ztools:native-file-paste'
const IPC_LEGACY_FILE_CHANNEL = 'ztools:legacy-file-sync'
let sequence = 0
let messageCallback: ((msgType: string, msgData: unknown) => void) | null = null

type ZToolsResponse =
  | { messageId: string; success: true; data: unknown }
  | { messageId: string; success: false; error: { code: string; message: string } }

type PreloadMethod =
  | 'app_ready'
  | 'diagnostics_get'
  | 'config_get'
  | 'config_set'
  | 'settings_get'
  | 'settings_set'
  | 'features_get'
  | 'features_set'
  | 'user_get_info'
  | 'user_set_token'
  | 'user_logout'
  | 'analytics_report'
  | 'plugin_list_get'
  | 'plugin_refresh'
  | 'plugin_toggle'
  | 'plugin_revoke'
  | 'plugin_window_close'
  | 'plugin_create_shortcut'
  | 'plugin_refresh_icon'
  | 'plugin_open'
  | 'plugin_install'
  | 'plugin_install_status'
  | 'plugin_update'
  | 'plugin_uninstall'
  | 'plugin_data_list'
  | 'plugin_data_restore'
  | 'update_check'
  | 'update_get_version'
  | 'system_get_data_root_info'
  | 'system_set_data_root'
  | 'system_open_data_root'
  | 'system_relaunch_app'
  | 'update_download_start'
  | 'update_install_start'
  | 'update_cancel'
  | 'update_web_status'
  | 'update_web_apply_pending'
  | 'update_web_reset_bundled'
  | 'update_web_confirm_health'
  | 'privileged_execute'
  | 'builtin_reg_write'
  | 'builtin_reg_delete'
  | 'builtin_file_write'
  | 'builtin_restart_explorer'
  | 'trigger_register'
  | 'trigger_unregister'
  | 'trigger_list'
  | 'trigger_set_enabled'
  | 'trigger_check_conflict'
  | 'system_notify'
  | 'system_set_dark_mode'
  | 'get_system_info'
  | 'system_get_native_id'
  | 'system_get_app_name'
  | 'system_get_app_version'
  | 'system_get_autostart'
  | 'system_set_autostart'
  | 'system_get_path'
  | 'system_list_common_folders'
  | 'system_collect_diagnostic_logs'
  | 'filesystem_list_persisted_grants'
  | 'filesystem_clear_persisted_grants'
  | 'system_get_file_icon'
  | 'system_read_current_folder'
  | 'system_read_current_browser_url'
  | 'system_is_dev'
  | 'system_get_platform'
  | 'system_get_runtime_identity'
  | 'runtime_capability_get'
  | 'runtime_capability_request'
  | 'runtime_capability_revoke'
  | 'runtime_capability_grants_list'
  | 'runtime_capability_grant_revoke'
  | 'system_shutdown'
  | 'system_restart'
  | 'system_logout'
  | 'system_lock'
  | 'system_sleep'
  | 'system_hibernate'
  | 'system_prevent_sleep'
  | 'system_power_session'
  | 'system_power_schedule'
  | 'system_simulate_key_press'
  | 'system_simulate_key_combo'
  | 'system_simulate_text'
  | 'system_simulate_mouse_move'
  | 'system_simulate_mouse_click'
  | 'system_simulate_mouse_wheel'
  | 'system_get_hardware_summary'
  | 'system_get_cpu_usage'
  | 'system_get_memory_usage'
  | 'system_list_volumes'
  | 'system_get_disk_usage'
  | 'system_list_recycle_bin'
  | 'system_restore_recycle_item'
  | 'system_get_network_stats'
  | 'system_get_battery_status'
  | 'system_reload_hotkeys'
  | 'system_search_files'
  | 'dllplugin_list'
  | 'dllplugin_call'
  | 'dllplugin_call_async'
  | 'dllplugin_call_with_callback'
  | 'dllplugin_query_task'
  | 'dllplugin_cancel_task'
  | 'dllplugin_clear_callback_task'
  | 'event_subscribe'
  | 'event_unsubscribe'
  | 'event_publish'
  | 'event_request'
  | 'network_http_request'
  | 'network_http_download'
  | 'network_http_upload'
  | 'network_set_cookie'
  | 'network_get_cookie'
  | 'network_clear_cookies'
  | 'network_set_proxy'
  | 'filesystem_read_file'
  | 'filesystem_write_file'
  | 'filesystem_read_cache'
  | 'filesystem_write_cache'
  | 'filesystem_read_file_chunk'
  | 'filesystem_read_cache_chunk'
  | 'filesystem_write_file_start'
  | 'filesystem_write_cache_start'
  | 'filesystem_write_file_chunk'
  | 'filesystem_write_cache_chunk'
  | 'filesystem_write_file_end'
  | 'filesystem_write_cache_end'
  | 'filesystem_write_file_cancel'
  | 'filesystem_write_cache_cancel'
  | 'filesystem_delete_file'
  | 'filesystem_copy_file'
  | 'filesystem_move_file'
  | 'filesystem_move_file_no_replace'
  | 'filesystem_file_exists'
  | 'filesystem_get_file_size'
  | 'filesystem_create_directory'
  | 'filesystem_delete_directory'
  | 'filesystem_directory_exists'
  | 'filesystem_get_directory_contents'
  | 'filesystem_get_current_directory'
  | 'filesystem_set_current_directory'
  | 'filesystem_find_files'
  | 'filesystem_find_directories'
  | 'filesystem_get_full_path'
  | 'filesystem_combine_path'
  | 'filesystem_get_file_name'
  | 'filesystem_get_extension'
  | 'filesystem_get_parent_directory'
  | 'shell_open_path'
  | 'shell_trash_item'
  | 'shell_show_item_in_folder'
  | 'shell_open_external'
  | 'shell_beep'
  | 'shell_exec'
  | 'process_list'
  | 'process_list_ports'
  | 'process_info'
  | 'process_exists'
  | 'process_find'
  | 'process_start'
  | 'process_kill'
  | 'process_kill_by_name'
  | 'process_wait'
  | 'process_get_window'
  | 'process_run_ffmpeg'
  | 'screen_capture'
  | 'screen_get_cursor_pos'
  | 'screen_get_primary_display'
  | 'screen_get_all_displays'
  | 'screen_get_display_nearest'
  | 'screen_get_display_matching'
  | 'clipboard_copy_text'
  | 'clipboard_copy_image'
  | 'clipboard_copy_file'
  | 'clipboard_copy_files'
  | 'clipboard_read_text'
  | 'clipboard_read_image'
  | 'clipboard_read_files'
  | 'clipboard_hide_and_paste_text'
  | 'clipboard_hide_and_paste_image'
  | 'clipboard_hide_and_paste_file'
  | 'clipboard_hide_and_type'
  | 'clipboard_clear'
  | 'clipboard_history_query'
  | 'clipboard_history_restore'
  | 'clipboard_history_toggle_pin'
  | 'clipboard_history_delete'
  | 'clipboard_history_clear_unpinned'
  | 'clipboard_history_paste_sequential'
  | 'clipboard_history_reset_sequence'
  | 'snippets_list'
  | 'snippets_create'
  | 'snippets_update'
  | 'snippets_delete'
  | 'snippets_toggle'
  | 'snippets_match_and_expand'
  | 'snippets_import'
  | 'snippets_export'
  | 'filesearch_query'
  | 'filesearch_open'
  | 'filesearch_reveal'
  | 'filesearch_sha256'
  | 'window_manage_action'
  | 'window_manage_list_actions'
  | 'developer_create_extension'
  | 'developer_import_extension'
  | 'developer_list_extensions'
  | 'developer_toggle_extension'
  | 'developer_remove_extension'
  | 'developer_diagnostics'
  | 'mcp_install_server'
  | 'mcp_manage_servers'
  | 'mcp_toggle_server'
  | 'mcp_remove_server'
  | 'db_put'
  | 'db_compare_and_set'
  | 'db_get'
  | 'db_delete'
  | 'db_exists'
  | 'db_query'
  | 'db_batch'
  | 'db_put_secure'
  | 'db_get_secure'
  | 'credential_v1_status'
  | 'credential_v1_set'
  | 'credential_v1_compare_and_set'
  | 'credential_v1_get'
  | 'credential_v1_delete'
  | 'db_compact'
  | 'declarative_session_open'
  | 'declarative_session_close'
  | 'process_terminate_pid'
  | 'window_open'
  | 'window_popout_handoff_take'
  | 'window_close'
  | 'window_minimize'
  | 'window_maximize'
  | 'window_fullscreen_toggle'
  | 'window_drag'
  | 'window_hide'
  | 'window_show'
  | 'pluginwin_hide'
  | 'pluginwin_show'
  | 'pluginwin_minimize'
  | 'pluginwin_restore'
  | 'window_set_height'
  | 'window_out_plugin'
  | 'window_redirect'
  | 'window_show_open_dialog'
  | 'window_show_save_dialog'
  | 'window_show_select_folder_dialog'
  | 'window_set_size'
  | 'window_get_bounds'
  | 'window_set_opacity'
  | 'window_set_always_on_top'
  | 'window_show_tooltip'
  | 'window_hide_tooltip'
  | 'window_show_record_bar'
  | 'window_update_record_bar'
  | 'window_hide_record_bar'
  | 'window_toggle_devtools'
  | 'ui_close_confirm_result'
  | 'emoji_search'
  | 'emoji_record_usage'
  | 'emoji_toggle_favorite'
  | 'emoji_get_recents'
  | 'emoji_get_favorites'
  | 'translator_translate'
  | 'translator_detect_language'
  | 'translator_get_history'
  | 'notes_list'
  | 'notes_get'
  | 'notes_save'
  | 'notes_delete'
  | 'notes_restore'
  | 'notes_toggle_pin'
  | 'notes_count'
  | 'windows_run_search'
  | 'windows_run_execute'
  | 'windows_run_register_alias'
  | 'windows_run_remove_alias'
  | 'taskbar_toggle'
  | 'taskbar_show'
  | 'taskbar_hide'
  | 'taskbar_status'
  | 'screenshots_scan'
  | 'screenshots_thumbnail'
  | 'screenshots_paste_latest'
  | 'screenshots_toggle_pin'
  | 'screenshots_delete'
  | 'applications_list'
  | 'applications_uninstall'
  | 'dictionary_lookup'
  | 'dictionary_suggestions'
  | 'dictionary_toggle_favorite'
  | 'dictionary_get_favorites'
  | 'dictionary_get_history'
  | 'focus_start'
  | 'focus_toggle'
  | 'focus_pause'
  | 'focus_resume'
  | 'focus_complete'
  | 'focus_cancel'
  | 'focus_get_current'
  | 'focus_list_categories'
  | 'focus_create_category'
  | 'focus_get_stats'
  | 'screen_awareness_selected_text'
  | 'screen_awareness_screen'
  | 'screen_awareness_screen_area'
  | 'screen_awareness_focused_window'
  | 'dictation_start'
  | 'dictation_finish'
  | 'dictation_cancel'
  | 'dictation_get_last'
  | 'dictation_search'
  | 'dictation_add_word'
  | 'dictation_list_words'
  | 'calendar_create_event'
  | 'calendar_upcoming_events'
  | 'calendar_list_events'
  | 'calendar_count_events'
  | 'calendar_delete_event'
  | 'calendar_export_ics'
  | 'navigation_list_windows'
  | 'navigation_activate_window'
  | 'navigation_close_window'
  | 'web_search'
  | 'url_quick_open'
  | 'browser_get_active_tab'
  | 'contacts_list'
  | 'contacts_create'
  | 'contacts_delete'
  | 'games_list'
  | 'games_launch'
  | 'typing_get_challenges'
  | 'typing_evaluate'
  | 'game_2048_create'
  | 'game_2048_move'
  | 'debug_sample_memory'
  | 'debug_create_clipboard_history'
  | 'filesearch_quick_look'
  | 'system_execute_action'
  | 'shortcuts_list'
  | 'shortcuts_run'
  | 'shortcuts_view'
  | 'navigation_search_menu_items'
  | 'navigation_click_menu_item'
  | 'folder_sync'
  | 'folder_sync_cancel'
  | 'font_manager'
  | 'font_manager_cancel'
  | 'recent_projects'
  | 'startup_manager'
  | 'browser_bookmarks_scan'
  | 'browser_bookmarks_mutate'
  | 'browser_history_query'
  | 'browser_history_cancel'
  | 'browser_history_mutate'
  | 'downloads_manager'
  | 'image_ocr'
  | 'formula_ocr'
  | 'keyboard_lock'
  | 'docker_manager'
  | 'environment_manager'
  | 'file_unlock'
  | 'hosts_manager'
  | 'lan_network'
  | 'network_speedtest'
  | 'hotkey_probe'
  | 'dns_benchmark'
  | 'network_adapter'
  | 'context_menu'
  | 'browser_bookmarks_cancel'
  | 'media_metadata'
  | 'media_metadata_cancel'
  | 'office_document'
  | 'markdown_document'
  | 'monitor_control'
  | 'ssh_proxy'
  | 'tls_inspect'
  | 'office_cancel'
  | 'audio_get_devices'
  | 'audio_set_default_device'
  | 'audio_set_volume'
  | 'audio_toggle_mute'
  | 'wifi_get_profiles'
  | 'wifi_get_password'
  | 'dictionary_speak'
  | 'brew_exec'
  | 'taskbar_set_dock_position'
  | 'taskbar_restart_dock'
  | 'script_commands_list'
  | 'script_commands_execute'
  | 'script_commands_create'
  | 'script_commands_reload'
  | 'tool_runtime_capabilities'
  | 'tool_runtime_ensure'
  | 'tool_task_cancel'
  | 'tool_commonlibs_list'
  | 'tool_commonlibs_clean'
  | 'tool_media_probe'
  | 'tool_media_transcode_run'
  | 'tool_media_capture_sources'
  | 'tool_media_capture_start'
  | 'tool_media_capture_stop'
  | 'tool_media_capture_pause'
  | 'tool_media_capture_resume'
  | 'tool_media_capture_status'
  | 'tool_download_stream_probe'
  | 'tool_download_stream_run'
  | 'tool_download_transfer_add'
  | 'tool_download_transfer_pause'
  | 'tool_download_transfer_resume'
  | 'tool_download_transfer_cancel'
  | 'tool_download_transfer_status'
  | 'tool_archive_list'
  | 'tool_archive_extract'
  | 'tool_archive_create'
  | 'tool_document_pdf_inspect'
  | 'tool_document_pdf_transform'
  | 'tool_document_pdf_render'
  | 'tool_image_inspect'
  | 'tool_image_process'
  | 'screen_pick_color'
  | 'screen_select_region'
  | 'screen_capture_region'
  | 'screen_pin_image'
  | 'screen_close_pinned_images'
  | 'hud_show'
  | 'translator_translate_selected'
  | 'translator_get_config'
  | 'translator_set_config'
  | 'translator_show_quick_popup'
  | 'clipboard_stack_status'
  | 'clipboard_stack_toggle_recording'
  | 'clipboard_stack_list'
  | 'clipboard_stack_push'
  | 'clipboard_stack_pop_and_paste'
  | 'clipboard_stack_remove'
  | 'clipboard_stack_clear'
  | 'clipboard_stack_set_order'
  | 'shell_open_terminal'
  | 'system_cancel_shutdown'
  | 'system_toggle_dark_mode'

function nextMessageId(): string {
  sequence = (sequence + 1) % Number.MAX_SAFE_INTEGER
  return `electron:${Date.now()}:${sequence}`
}

async function invoke(method: PreloadMethod, params: unknown): Promise<ZToolsResponse> {
  return invokeMethod(method, {
    messageId: nextMessageId(),
    params
  }) as Promise<ZToolsResponse>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invokeMethod(method: PreloadMethod, request: unknown): Promise<unknown> {
  const source = isRecord(request) ? request : {}
  const hasEnvelope = 'messageId' in source || 'params' in source
  const messageId = (typeof source.messageId === 'string' && source.messageId)
    ? source.messageId
    : nextMessageId()
  const params = hasEnvelope ? source.params : request

  return ipcRenderer.invoke(IPC_CALL_CHANNEL, {
    messageId,
    method,
    params,
    ...(Object.hasOwn(source, 'timeoutMs') ? { timeoutMs: source.timeoutMs } : {}),
    // 声明式插件会话令牌只在信封里透传，格式与归属由主进程校验
    ...(hasEnvelope && typeof source.pluginSession === 'string' ? { pluginSession: source.pluginSession } : {})
  })
}

ipcRenderer.on(IPC_EVENT_CHANNEL, (_event, value: unknown) => {
  if (!messageCallback || !isRecord(value) || typeof value.msgType !== 'string') return
  messageCallback(value.msgType, value.msgData)
})

let fileInputConfig = { enabled: false, allowImage: false, allowDirectories: false }

const extractTargetFieldId = (target: EventTarget | null): string | undefined => {
  const element = target instanceof Element
    ? target
    : (target && typeof (target as Node).parentElement === 'object' ? (target as Node).parentElement : null)
  const raw = element?.closest?.('[data-decl-field-id]')?.getAttribute('data-decl-field-id')
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 ? raw : undefined
}

// Keep disk File objects inside the isolated world; no path/grant method is exposed.
const onNativeFileDrop = (event: DragEvent): void => {
  if (!event.isTrusted || !event.dataTransfer || event.dataTransfer.files.length === 0) return
  event.preventDefault()
  const targetFieldId = extractTargetFieldId(event.target)
  if (event.dataTransfer.files.length > 100) {
    void ipcRenderer.invoke(FILE_DROP_CHANNEL, {
      overflowCount: event.dataTransfer.files.length,
      ...(targetFieldId ? { targetFieldId } : {})
    }).catch(() => undefined)
    return
  }
  const files = Array.from(event.dataTransfer.files)
  const paths: string[] = []
  for (const file of files) {
    try {
      if (!(file instanceof File)) return
      const diskPath = webUtils.getPathForFile(file)
      if (!diskPath) return
      paths.push(diskPath)
    } catch { return }
  }
  const payload = fileInputConfig.allowDirectories || targetFieldId
    ? {
        paths,
        allowDirectories: fileInputConfig.allowDirectories,
        ...(targetFieldId ? { targetFieldId } : {})
      }
    : paths
  void ipcRenderer.invoke(FILE_DROP_CHANNEL, payload).catch(() => undefined)
}

const onNativeFilePaste = (event: ClipboardEvent): void => {
  if (!event.isTrusted || !fileInputConfig.enabled) return
  const clipboardData = event.clipboardData
  if (!clipboardData) return
  const types = Array.from(clipboardData.types || [])
  const hasFiles = (clipboardData.files && clipboardData.files.length > 0) || types.includes('Files')
  const plainText = clipboardData.getData('text/plain') || ''
  // 四象限同步拦截矩阵：
  // 1. 含 Files（含 macOS Finder 复制文件同时带文件名文本）
  // 2. 纯文本为空（Windows Explorer CF_HDROP 复制非图片文件/目录，或纯截图位图）
  // 3. 纯文本非空且无 Files：同步放行原生文本粘贴（0 次 IPC 调用，不抢夺富文本或输入框粘贴）
  if (!hasFiles && plainText !== '') return
  event.preventDefault()
  const targetFieldId = extractTargetFieldId(event.target)
  void ipcRenderer.invoke(FILE_PASTE_CHANNEL, {
    allowImage: fileInputConfig.allowImage,
    allowDirectories: fileInputConfig.allowDirectories,
    ...(targetFieldId ? { targetFieldId } : {})
  }).catch(() => undefined)
}

document.addEventListener('drop', onNativeFileDrop, true)
document.addEventListener('paste', onNativeFilePaste, true)
window.addEventListener('unload', () => {
  document.removeEventListener('drop', onNativeFileDrop, true)
  document.removeEventListener('paste', onNativeFilePaste, true)
  messageCallback = null
}, { once: true })

const isMainFrame = (() => {
  try { return window.top === window } catch { return false }
})()
let laneHandshake: unknown
if (isMainFrame) {
  try { laneHandshake = ipcRenderer.sendSync(SDK_LANE_HANDSHAKE_CHANNEL) } catch { laneHandshake = undefined }
}
const referenceTransport = createReferenceTransportBridge({
  invoke: (channel, value) => ipcRenderer.invoke(channel, value)
}, laneHandshake, isMainFrame)
const runtimeCapabilityCancellations = createRuntimeCapabilityRequestCancellationBridge({
  invoke: (channel, value) => ipcRenderer.invoke(channel, value)
}, laneHandshake, isMainFrame)
const networkRequestCancellations = createNetworkRequestCancellationBridge({
  invoke: (channel, value) => ipcRenderer.invoke(channel, value)
}, laneHandshake, isMainFrame)
const cancellations = Object.freeze(Object.assign({},
  referenceTransport?.cancellations ?? {},
  runtimeCapabilityCancellations ?? {},
  networkRequestCancellations ?? {}
))

const initialLocaleArg = process.argv
  .find(value => value.startsWith('--ztools-locale='))
  ?.slice('--ztools-locale='.length)
const initialLocale = initialLocaleArg === 'zh-CN' || initialLocaleArg === 'en-US'
  ? initialLocaleArg
  : 'en-US'

const bridge = Object.freeze({
  contractVersion: referenceTransport ? 2 : SDK_LEGACY_CONTRACT_VERSION,
  initialLocale,
  setFileInputInterception: (config: unknown) => {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      fileInputConfig = { enabled: false, allowImage: false, allowDirectories: false }
      return
    }
    const record = config as Record<string, unknown>
    fileInputConfig = {
      enabled: record.enabled === true,
      allowImage: record.allowImage === true,
      allowDirectories: record.allowDirectories === true
    }
  },
  app: Object.freeze({
    ready: (params: unknown = { status: 'initialized' }) => invoke('app_ready', params),
    getDiagnostics: () => invoke('diagnostics_get', {})
  }),
  features: Object.freeze({
    get: (key?: string) => invoke('features_get', key ? { key } : {}),
    getAll: () => invoke('features_get', {})
  }),
  transport: Object.freeze({
    methods: Object.freeze(Object.assign({
      app_ready: (request: unknown) => invokeMethod('app_ready', request),
      diagnostics_get: (request: unknown) => invokeMethod('diagnostics_get', request),
      config_get: (request: unknown) => invokeMethod('config_get', request),
      config_set: (request: unknown) => invokeMethod('config_set', request),
      settings_get: (request: unknown) => invokeMethod('settings_get', request),
      settings_set: (request: unknown) => invokeMethod('settings_set', request),
      features_get: (request: unknown) => invokeMethod('features_get', request),
      features_set: (request: unknown) => invokeMethod('features_set', request),
      user_get_info: (request: unknown) => invokeMethod('user_get_info', request),
      user_set_token: (request: unknown) => invokeMethod('user_set_token', request),
      user_logout: (request: unknown) => invokeMethod('user_logout', request),
      analytics_report: (request: unknown) => invokeMethod('analytics_report', request),
      event_subscribe: (request: unknown) => invokeMethod('event_subscribe', request),
      event_unsubscribe: (request: unknown) => invokeMethod('event_unsubscribe', request),
      event_publish: (request: unknown) => invokeMethod('event_publish', request),
      event_request: (request: unknown) => invokeMethod('event_request', request),
      network_http_request: (request: unknown) => invokeMethod('network_http_request', request),
      network_http_download: (request: unknown) => invokeMethod('network_http_download', request),
      network_http_upload: (request: unknown) => invokeMethod('network_http_upload', request),
      network_set_cookie: (request: unknown) => invokeMethod('network_set_cookie', request),
      network_get_cookie: (request: unknown) => invokeMethod('network_get_cookie', request),
      network_clear_cookies: (request: unknown) => invokeMethod('network_clear_cookies', request),
      network_set_proxy: (request: unknown) => invokeMethod('network_set_proxy', request),
      filesystem_read_file: (request: unknown) => invokeMethod('filesystem_read_file', request),
      filesystem_write_file: (request: unknown) => invokeMethod('filesystem_write_file', request),
      filesystem_read_cache: (request: unknown) => invokeMethod('filesystem_read_cache', request),
      filesystem_write_cache: (request: unknown) => invokeMethod('filesystem_write_cache', request),
      filesystem_read_file_chunk: (request: unknown) => invokeMethod('filesystem_read_file_chunk', request),
      filesystem_read_cache_chunk: (request: unknown) => invokeMethod('filesystem_read_cache_chunk', request),
      filesystem_write_file_start: (request: unknown) => invokeMethod('filesystem_write_file_start', request),
      filesystem_write_cache_start: (request: unknown) => invokeMethod('filesystem_write_cache_start', request),
      filesystem_write_file_chunk: (request: unknown) => invokeMethod('filesystem_write_file_chunk', request),
      filesystem_write_cache_chunk: (request: unknown) => invokeMethod('filesystem_write_cache_chunk', request),
      filesystem_write_file_end: (request: unknown) => invokeMethod('filesystem_write_file_end', request),
      filesystem_write_cache_end: (request: unknown) => invokeMethod('filesystem_write_cache_end', request),
      filesystem_write_file_cancel: (request: unknown) => invokeMethod('filesystem_write_file_cancel', request),
      filesystem_write_cache_cancel: (request: unknown) => invokeMethod('filesystem_write_cache_cancel', request),
      filesystem_delete_file: (request: unknown) => invokeMethod('filesystem_delete_file', request),
      filesystem_copy_file: (request: unknown) => invokeMethod('filesystem_copy_file', request),
      filesystem_move_file: (request: unknown) => invokeMethod('filesystem_move_file', request),
      filesystem_move_file_no_replace: (request: unknown) => invokeMethod('filesystem_move_file_no_replace', request),
      filesystem_file_exists: (request: unknown) => invokeMethod('filesystem_file_exists', request),
      filesystem_get_file_size: (request: unknown) => invokeMethod('filesystem_get_file_size', request),
      filesystem_create_directory: (request: unknown) => invokeMethod('filesystem_create_directory', request),
      filesystem_delete_directory: (request: unknown) => invokeMethod('filesystem_delete_directory', request),
      filesystem_directory_exists: (request: unknown) => invokeMethod('filesystem_directory_exists', request),
      filesystem_get_directory_contents: (request: unknown) => invokeMethod('filesystem_get_directory_contents', request),
      filesystem_get_current_directory: (request: unknown) => invokeMethod('filesystem_get_current_directory', request),
      filesystem_set_current_directory: (request: unknown) => invokeMethod('filesystem_set_current_directory', request),
      filesystem_find_files: (request: unknown) => invokeMethod('filesystem_find_files', request),
      filesystem_find_directories: (request: unknown) => invokeMethod('filesystem_find_directories', request),
      filesystem_get_full_path: (request: unknown) => invokeMethod('filesystem_get_full_path', request),
      filesystem_combine_path: (request: unknown) => invokeMethod('filesystem_combine_path', request),
      filesystem_get_file_name: (request: unknown) => invokeMethod('filesystem_get_file_name', request),
      filesystem_get_extension: (request: unknown) => invokeMethod('filesystem_get_extension', request),
      filesystem_get_parent_directory: (request: unknown) => invokeMethod('filesystem_get_parent_directory', request),
      shell_open_path: (request: unknown) => invokeMethod('shell_open_path', request),
      shell_trash_item: (request: unknown) => invokeMethod('shell_trash_item', request),
      shell_show_item_in_folder: (request: unknown) => invokeMethod('shell_show_item_in_folder', request),
      shell_open_external: (request: unknown) => invokeMethod('shell_open_external', request),
      shell_beep: (request: unknown) => invokeMethod('shell_beep', request),
      shell_exec: (request: unknown) => invokeMethod('shell_exec', request),
      process_list: (request: unknown) => invokeMethod('process_list', request),
      process_list_ports: (request: unknown) => invokeMethod('process_list_ports', request),
      process_info: (request: unknown) => invokeMethod('process_info', request),
      process_exists: (request: unknown) => invokeMethod('process_exists', request),
      process_find: (request: unknown) => invokeMethod('process_find', request),
      process_start: (request: unknown) => invokeMethod('process_start', request),
      process_kill: (request: unknown) => invokeMethod('process_kill', request),
      process_kill_by_name: (request: unknown) => invokeMethod('process_kill_by_name', request),
      process_wait: (request: unknown) => invokeMethod('process_wait', request),
      process_get_window: (request: unknown) => invokeMethod('process_get_window', request),
      process_run_ffmpeg: (request: unknown) => invokeMethod('process_run_ffmpeg', request),
      screen_capture: (request: unknown) => invokeMethod('screen_capture', request),
      screen_get_cursor_pos: (request: unknown) => invokeMethod('screen_get_cursor_pos', request),
      screen_get_primary_display: (request: unknown) => invokeMethod('screen_get_primary_display', request),
      screen_get_all_displays: (request: unknown) => invokeMethod('screen_get_all_displays', request),
      screen_get_display_nearest: (request: unknown) => invokeMethod('screen_get_display_nearest', request),
      screen_get_display_matching: (request: unknown) => invokeMethod('screen_get_display_matching', request),
      clipboard_copy_text: (request: unknown) => invokeMethod('clipboard_copy_text', request),
      clipboard_copy_image: (request: unknown) => invokeMethod('clipboard_copy_image', request),
      clipboard_copy_file: (request: unknown) => invokeMethod('clipboard_copy_file', request),
      clipboard_copy_files: (request: unknown) => invokeMethod('clipboard_copy_files', request),
      clipboard_read_text: (request: unknown) => invokeMethod('clipboard_read_text', request),
      clipboard_read_image: (request: unknown) => invokeMethod('clipboard_read_image', request),
      clipboard_read_files: (request: unknown) => invokeMethod('clipboard_read_files', request),
      clipboard_hide_and_paste_text: (request: unknown) => invokeMethod('clipboard_hide_and_paste_text', request),
      clipboard_hide_and_paste_image: (request: unknown) => invokeMethod('clipboard_hide_and_paste_image', request),
      clipboard_hide_and_paste_file: (request: unknown) => invokeMethod('clipboard_hide_and_paste_file', request),
      clipboard_hide_and_type: (request: unknown) => invokeMethod('clipboard_hide_and_type', request),
      clipboard_clear: (request: unknown) => invokeMethod('clipboard_clear', request),
      clipboard_history_query: (request: unknown) => invokeMethod('clipboard_history_query', request),
      clipboard_history_restore: (request: unknown) => invokeMethod('clipboard_history_restore', request),
      clipboard_history_toggle_pin: (request: unknown) => invokeMethod('clipboard_history_toggle_pin', request),
      clipboard_history_delete: (request: unknown) => invokeMethod('clipboard_history_delete', request),
      clipboard_history_clear_unpinned: (request: unknown) => invokeMethod('clipboard_history_clear_unpinned', request),
      clipboard_history_paste_sequential: (request: unknown) => invokeMethod('clipboard_history_paste_sequential', request),
      clipboard_history_reset_sequence: (request: unknown) => invokeMethod('clipboard_history_reset_sequence', request),
      snippets_list: (request: unknown) => invokeMethod('snippets_list', request),
      snippets_create: (request: unknown) => invokeMethod('snippets_create', request),
      snippets_update: (request: unknown) => invokeMethod('snippets_update', request),
      snippets_delete: (request: unknown) => invokeMethod('snippets_delete', request),
      snippets_toggle: (request: unknown) => invokeMethod('snippets_toggle', request),
      snippets_match_and_expand: (request: unknown) => invokeMethod('snippets_match_and_expand', request),
      snippets_import: (request: unknown) => invokeMethod('snippets_import', request),
      snippets_export: (request: unknown) => invokeMethod('snippets_export', request),
      filesearch_query: (request: unknown) => invokeMethod('filesearch_query', request),
      filesearch_open: (request: unknown) => invokeMethod('filesearch_open', request),
      filesearch_reveal: (request: unknown) => invokeMethod('filesearch_reveal', request),
      filesearch_sha256: (request: unknown) => invokeMethod('filesearch_sha256', request),
      window_manage_action: (request: unknown) => invokeMethod('window_manage_action', request),
      window_manage_list_actions: (request: unknown) => invokeMethod('window_manage_list_actions', request),
      developer_create_extension: (request: unknown) => invokeMethod('developer_create_extension', request),
      developer_import_extension: (request: unknown) => invokeMethod('developer_import_extension', request),
      developer_list_extensions: (request: unknown) => invokeMethod('developer_list_extensions', request),
      developer_toggle_extension: (request: unknown) => invokeMethod('developer_toggle_extension', request),
      developer_remove_extension: (request: unknown) => invokeMethod('developer_remove_extension', request),
      developer_diagnostics: (request: unknown) => invokeMethod('developer_diagnostics', request),
      mcp_install_server: (request: unknown) => invokeMethod('mcp_install_server', request),
      mcp_manage_servers: (request: unknown) => invokeMethod('mcp_manage_servers', request),
      mcp_toggle_server: (request: unknown) => invokeMethod('mcp_toggle_server', request),
      mcp_remove_server: (request: unknown) => invokeMethod('mcp_remove_server', request),
      db_put: (request: unknown) => invokeMethod('db_put', request),
      db_compare_and_set: (request: unknown) => invokeMethod('db_compare_and_set', request),
      db_get: (request: unknown) => invokeMethod('db_get', request),
      db_delete: (request: unknown) => invokeMethod('db_delete', request),
      db_exists: (request: unknown) => invokeMethod('db_exists', request),
      db_query: (request: unknown) => invokeMethod('db_query', request),
      db_batch: (request: unknown) => invokeMethod('db_batch', request),
      db_put_secure: (request: unknown) => invokeMethod('db_put_secure', request),
      db_get_secure: (request: unknown) => invokeMethod('db_get_secure', request),
      credential_v1_status: (request: unknown) => invokeMethod('credential_v1_status', request),
      credential_v1_set: (request: unknown) => invokeMethod('credential_v1_set', request),
      credential_v1_compare_and_set: (request: unknown) => invokeMethod('credential_v1_compare_and_set', request),
      credential_v1_get: (request: unknown) => invokeMethod('credential_v1_get', request),
      credential_v1_delete: (request: unknown) => invokeMethod('credential_v1_delete', request),
      db_compact: (request: unknown) => invokeMethod('db_compact', request),
      declarative_session_open: (request: unknown) => invokeMethod('declarative_session_open', request),
      declarative_session_close: (request: unknown) => invokeMethod('declarative_session_close', request),
      process_terminate_pid: (request: unknown) => invokeMethod('process_terminate_pid', request),
      plugin_list_get: (request: unknown) => invokeMethod('plugin_list_get', request),
      plugin_refresh: (request: unknown) => invokeMethod('plugin_refresh', request),
      plugin_toggle: (request: unknown) => invokeMethod('plugin_toggle', request),
      plugin_revoke: (request: unknown) => invokeMethod('plugin_revoke', request),
      plugin_window_close: (request: unknown) => invokeMethod('plugin_window_close', request),
      plugin_create_shortcut: (request: unknown) => invokeMethod('plugin_create_shortcut', request),
      plugin_refresh_icon: (request: unknown) => invokeMethod('plugin_refresh_icon', request),
      plugin_open: (request: unknown) => invokeMethod('plugin_open', request),
      plugin_install: (request: unknown) => invokeMethod('plugin_install', request),
      plugin_install_status: (request: unknown) => invokeMethod('plugin_install_status', request),
      plugin_update: (request: unknown) => invokeMethod('plugin_update', request),
      plugin_uninstall: (request: unknown) => invokeMethod('plugin_uninstall', request),
      plugin_data_list: (request: unknown) => invokeMethod('plugin_data_list', request),
      plugin_data_restore: (request: unknown) => invokeMethod('plugin_data_restore', request),
      update_check: (request: unknown) => invokeMethod('update_check', request),
      update_get_version: (request: unknown) => invokeMethod('update_get_version', request),
      system_get_data_root_info: (request: unknown) => invokeMethod('system_get_data_root_info', request),
      system_set_data_root: (request: unknown) => invokeMethod('system_set_data_root', request),
      system_open_data_root: (request: unknown) => invokeMethod('system_open_data_root', request),
      system_relaunch_app: (request: unknown) => invokeMethod('system_relaunch_app', request),
      update_download_start: (request: unknown) => invokeMethod('update_download_start', request),
      update_install_start: (request: unknown) => invokeMethod('update_install_start', request),
      update_cancel: (request: unknown) => invokeMethod('update_cancel', request),
      update_web_status: (request: unknown) => invokeMethod('update_web_status', request),
      update_web_apply_pending: (request: unknown) => invokeMethod('update_web_apply_pending', request),
      update_web_reset_bundled: (request: unknown) => invokeMethod('update_web_reset_bundled', request),
      update_web_confirm_health: (request: unknown) => invokeMethod('update_web_confirm_health', request),
      privileged_execute: (request: unknown) => invokeMethod('privileged_execute', request),
      builtin_reg_write: (request: unknown) => invokeMethod('builtin_reg_write', request),
      builtin_reg_delete: (request: unknown) => invokeMethod('builtin_reg_delete', request),
      builtin_file_write: (request: unknown) => invokeMethod('builtin_file_write', request),
      builtin_restart_explorer: (request: unknown) => invokeMethod('builtin_restart_explorer', request),
      trigger_register: (request: unknown) => invokeMethod('trigger_register', request),
      trigger_unregister: (request: unknown) => invokeMethod('trigger_unregister', request),
      trigger_list: (request: unknown) => invokeMethod('trigger_list', request),
      trigger_set_enabled: (request: unknown) => invokeMethod('trigger_set_enabled', request),
      trigger_check_conflict: (request: unknown) => invokeMethod('trigger_check_conflict', request),
      system_notify: (request: unknown) => invokeMethod('system_notify', request),
      system_set_dark_mode: (request: unknown) => invokeMethod('system_set_dark_mode', request),
      get_system_info: (request: unknown) => invokeMethod('get_system_info', request),
      system_get_native_id: (request: unknown) => invokeMethod('system_get_native_id', request),
      system_get_app_name: (request: unknown) => invokeMethod('system_get_app_name', request),
      system_get_app_version: (request: unknown) => invokeMethod('system_get_app_version', request),
      system_get_autostart: (request: unknown) => invokeMethod('system_get_autostart', request),
      system_set_autostart: (request: unknown) => invokeMethod('system_set_autostart', request),
      system_get_path: (request: unknown) => invokeMethod('system_get_path', request),
      system_list_common_folders: (request: unknown) => invokeMethod('system_list_common_folders', request),
      system_collect_diagnostic_logs: (request: unknown) => invokeMethod('system_collect_diagnostic_logs', request),
      filesystem_list_persisted_grants: (request: unknown) => invokeMethod('filesystem_list_persisted_grants', request),
      filesystem_clear_persisted_grants: (request: unknown) => invokeMethod('filesystem_clear_persisted_grants', request),
      system_get_file_icon: (request: unknown) => invokeMethod('system_get_file_icon', request),
      system_read_current_folder: (request: unknown) => invokeMethod('system_read_current_folder', request),
      system_read_current_browser_url: (request: unknown) => invokeMethod('system_read_current_browser_url', request),
      system_is_dev: (request: unknown) => invokeMethod('system_is_dev', request),
      system_get_platform: (request: unknown) => invokeMethod('system_get_platform', request),
      system_get_runtime_identity: (request: unknown) => invokeMethod('system_get_runtime_identity', request),
      runtime_capability_get: (request: unknown) => invokeMethod('runtime_capability_get', request),
      runtime_capability_request: (request: unknown) => invokeMethod('runtime_capability_request', request),
      runtime_capability_revoke: (request: unknown) => invokeMethod('runtime_capability_revoke', request),
      runtime_capability_grants_list: (request: unknown) => invokeMethod('runtime_capability_grants_list', request),
      runtime_capability_grant_revoke: (request: unknown) => invokeMethod('runtime_capability_grant_revoke', request),
      system_shutdown: (request: unknown) => invokeMethod('system_shutdown', request),
      system_restart: (request: unknown) => invokeMethod('system_restart', request),
      system_logout: (request: unknown) => invokeMethod('system_logout', request),
      system_lock: (request: unknown) => invokeMethod('system_lock', request),
      system_sleep: (request: unknown) => invokeMethod('system_sleep', request),
      system_hibernate: (request: unknown) => invokeMethod('system_hibernate', request),
      system_prevent_sleep: (request: unknown) => invokeMethod('system_prevent_sleep', request),
      system_power_session: (request: unknown) => invokeMethod('system_power_session', request),
      system_power_schedule: (request: unknown) => invokeMethod('system_power_schedule', request),
      system_simulate_key_press: (request: unknown) => invokeMethod('system_simulate_key_press', request),
      system_simulate_key_combo: (request: unknown) => invokeMethod('system_simulate_key_combo', request),
      system_simulate_text: (request: unknown) => invokeMethod('system_simulate_text', request),
      system_simulate_mouse_move: (request: unknown) => invokeMethod('system_simulate_mouse_move', request),
      system_simulate_mouse_click: (request: unknown) => invokeMethod('system_simulate_mouse_click', request),
      system_simulate_mouse_wheel: (request: unknown) => invokeMethod('system_simulate_mouse_wheel', request),
      system_get_hardware_summary: (request: unknown) => invokeMethod('system_get_hardware_summary', request),
      system_get_cpu_usage: (request: unknown) => invokeMethod('system_get_cpu_usage', request),
      system_get_memory_usage: (request: unknown) => invokeMethod('system_get_memory_usage', request),
      system_list_volumes: (request: unknown) => invokeMethod('system_list_volumes', request),
      system_get_disk_usage: (request: unknown) => invokeMethod('system_get_disk_usage', request),
      system_list_recycle_bin: (request: unknown) => invokeMethod('system_list_recycle_bin', request),
      system_restore_recycle_item: (request: unknown) => invokeMethod('system_restore_recycle_item', request),
      system_get_network_stats: (request: unknown) => invokeMethod('system_get_network_stats', request),
      system_get_battery_status: (request: unknown) => invokeMethod('system_get_battery_status', request),
      system_reload_hotkeys: (request: unknown) => invokeMethod('system_reload_hotkeys', request),
      system_search_files: (request: unknown) => invokeMethod('system_search_files', request),
      dllplugin_list: (request: unknown) => invokeMethod('dllplugin_list', request),
      dllplugin_call: (request: unknown) => invokeMethod('dllplugin_call', request),
      dllplugin_call_async: (request: unknown) => invokeMethod('dllplugin_call_async', request),
      dllplugin_call_with_callback: (request: unknown) => invokeMethod('dllplugin_call_with_callback', request),
      dllplugin_query_task: (request: unknown) => invokeMethod('dllplugin_query_task', request),
      dllplugin_cancel_task: (request: unknown) => invokeMethod('dllplugin_cancel_task', request),
      dllplugin_clear_callback_task: (request: unknown) => invokeMethod('dllplugin_clear_callback_task', request),
      window_open: (request: unknown) => invokeMethod('window_open', request),
      window_popout_handoff_take: (request: unknown) => invokeMethod('window_popout_handoff_take', request),
      window_close: (request: unknown) => invokeMethod('window_close', request),
      window_minimize: (request: unknown) => invokeMethod('window_minimize', request),
      window_maximize: (request: unknown) => invokeMethod('window_maximize', request),
      window_fullscreen_toggle: (request: unknown) => invokeMethod('window_fullscreen_toggle', request),
      window_drag: (request: unknown) => invokeMethod('window_drag', request),
      window_hide: (request: unknown) => invokeMethod('window_hide', request),
      window_show: (request: unknown) => invokeMethod('window_show', request),
      pluginwin_hide: (request: unknown) => invokeMethod('pluginwin_hide', request),
      pluginwin_show: (request: unknown) => invokeMethod('pluginwin_show', request),
      pluginwin_minimize: (request: unknown) => invokeMethod('pluginwin_minimize', request),
      pluginwin_restore: (request: unknown) => invokeMethod('pluginwin_restore', request),
      window_set_height: (request: unknown) => invokeMethod('window_set_height', request),
      window_out_plugin: (request: unknown) => invokeMethod('window_out_plugin', request),
      window_redirect: (request: unknown) => invokeMethod('window_redirect', request),
      window_show_open_dialog: (request: unknown) => invokeMethod('window_show_open_dialog', request),
      window_show_save_dialog: (request: unknown) => invokeMethod('window_show_save_dialog', request),
      window_show_select_folder_dialog: (request: unknown) => invokeMethod('window_show_select_folder_dialog', request),
      window_set_size: (request: unknown) => invokeMethod('window_set_size', request),
      window_get_bounds: (request: unknown) => invokeMethod('window_get_bounds', request),
      window_set_opacity: (request: unknown) => invokeMethod('window_set_opacity', request),
      window_set_always_on_top: (request: unknown) => invokeMethod('window_set_always_on_top', request),
      window_show_tooltip: (request: unknown) => invokeMethod('window_show_tooltip', request),
      window_hide_tooltip: (request: unknown) => invokeMethod('window_hide_tooltip', request),
      window_show_record_bar: (request: unknown) => invokeMethod('window_show_record_bar', request),
      window_update_record_bar: (request: unknown) => invokeMethod('window_update_record_bar', request),
      window_hide_record_bar: (request: unknown) => invokeMethod('window_hide_record_bar', request),
      window_toggle_devtools: (request: unknown) => invokeMethod('window_toggle_devtools', request),
      ui_close_confirm_result: (request: unknown) => invokeMethod('ui_close_confirm_result', request),
      emoji_search: (request: unknown) => invokeMethod('emoji_search', request),
      emoji_record_usage: (request: unknown) => invokeMethod('emoji_record_usage', request),
      emoji_toggle_favorite: (request: unknown) => invokeMethod('emoji_toggle_favorite', request),
      emoji_get_recents: (request: unknown) => invokeMethod('emoji_get_recents', request),
      emoji_get_favorites: (request: unknown) => invokeMethod('emoji_get_favorites', request),
      translator_translate: (request: unknown) => invokeMethod('translator_translate', request),
      translator_detect_language: (request: unknown) => invokeMethod('translator_detect_language', request),
      translator_get_history: (request: unknown) => invokeMethod('translator_get_history', request),
      notes_list: (request: unknown) => invokeMethod('notes_list', request),
      notes_get: (request: unknown) => invokeMethod('notes_get', request),
      notes_save: (request: unknown) => invokeMethod('notes_save', request),
      notes_delete: (request: unknown) => invokeMethod('notes_delete', request),
      notes_restore: (request: unknown) => invokeMethod('notes_restore', request),
      notes_toggle_pin: (request: unknown) => invokeMethod('notes_toggle_pin', request),
      notes_count: (request: unknown) => invokeMethod('notes_count', request),
      windows_run_search: (request: unknown) => invokeMethod('windows_run_search', request),
      windows_run_execute: (request: unknown) => invokeMethod('windows_run_execute', request),
      windows_run_register_alias: (request: unknown) => invokeMethod('windows_run_register_alias', request),
      windows_run_remove_alias: (request: unknown) => invokeMethod('windows_run_remove_alias', request),
      taskbar_toggle: (request: unknown) => invokeMethod('taskbar_toggle', request),
      taskbar_show: (request: unknown) => invokeMethod('taskbar_show', request),
      taskbar_hide: (request: unknown) => invokeMethod('taskbar_hide', request),
      taskbar_status: (request: unknown) => invokeMethod('taskbar_status', request),
      screenshots_scan: (request: unknown) => invokeMethod('screenshots_scan', request),
      screenshots_thumbnail: (request: unknown) => invokeMethod('screenshots_thumbnail', request),
      screenshots_paste_latest: (request: unknown) => invokeMethod('screenshots_paste_latest', request),
      screenshots_toggle_pin: (request: unknown) => invokeMethod('screenshots_toggle_pin', request),
      screenshots_delete: (request: unknown) => invokeMethod('screenshots_delete', request),
      applications_list: (request: unknown) => invokeMethod('applications_list', request),
      applications_uninstall: (request: unknown) => invokeMethod('applications_uninstall', request),
      dictionary_lookup: (request: unknown) => invokeMethod('dictionary_lookup', request),
      dictionary_suggestions: (request: unknown) => invokeMethod('dictionary_suggestions', request),
      dictionary_toggle_favorite: (request: unknown) => invokeMethod('dictionary_toggle_favorite', request),
      dictionary_get_favorites: (request: unknown) => invokeMethod('dictionary_get_favorites', request),
      dictionary_get_history: (request: unknown) => invokeMethod('dictionary_get_history', request),
      focus_start: (request: unknown) => invokeMethod('focus_start', request),
      focus_toggle: (request: unknown) => invokeMethod('focus_toggle', request),
      focus_pause: (request: unknown) => invokeMethod('focus_pause', request),
      focus_resume: (request: unknown) => invokeMethod('focus_resume', request),
      focus_complete: (request: unknown) => invokeMethod('focus_complete', request),
      focus_cancel: (request: unknown) => invokeMethod('focus_cancel', request),
      focus_get_current: (request: unknown) => invokeMethod('focus_get_current', request),
      focus_list_categories: (request: unknown) => invokeMethod('focus_list_categories', request),
      focus_create_category: (request: unknown) => invokeMethod('focus_create_category', request),
      focus_get_stats: (request: unknown) => invokeMethod('focus_get_stats', request),
      screen_awareness_selected_text: (request: unknown) => invokeMethod('screen_awareness_selected_text', request),
      screen_awareness_screen: (request: unknown) => invokeMethod('screen_awareness_screen', request),
      screen_awareness_screen_area: (request: unknown) => invokeMethod('screen_awareness_screen_area', request),
      screen_awareness_focused_window: (request: unknown) => invokeMethod('screen_awareness_focused_window', request),
      dictation_start: (request: unknown) => invokeMethod('dictation_start', request),
      dictation_finish: (request: unknown) => invokeMethod('dictation_finish', request),
      dictation_cancel: (request: unknown) => invokeMethod('dictation_cancel', request),
      dictation_get_last: (request: unknown) => invokeMethod('dictation_get_last', request),
      dictation_search: (request: unknown) => invokeMethod('dictation_search', request),
      dictation_add_word: (request: unknown) => invokeMethod('dictation_add_word', request),
      dictation_list_words: (request: unknown) => invokeMethod('dictation_list_words', request),
      calendar_create_event: (request: unknown) => invokeMethod('calendar_create_event', request),
      calendar_upcoming_events: (request: unknown) => invokeMethod('calendar_upcoming_events', request),
      calendar_list_events: (request: unknown) => invokeMethod('calendar_list_events', request),
      calendar_count_events: (request: unknown) => invokeMethod('calendar_count_events', request),
      calendar_delete_event: (request: unknown) => invokeMethod('calendar_delete_event', request),
      calendar_export_ics: (request: unknown) => invokeMethod('calendar_export_ics', request),
      navigation_list_windows: (request: unknown) => invokeMethod('navigation_list_windows', request),
      navigation_activate_window: (request: unknown) => invokeMethod('navigation_activate_window', request),
      navigation_close_window: (request: unknown) => invokeMethod('navigation_close_window', request),
      web_search: (request: unknown) => invokeMethod('web_search', request),
      url_quick_open: (request: unknown) => invokeMethod('url_quick_open', request),
      browser_get_active_tab: (request: unknown) => invokeMethod('browser_get_active_tab', request),
      contacts_list: (request: unknown) => invokeMethod('contacts_list', request),
      contacts_create: (request: unknown) => invokeMethod('contacts_create', request),
      contacts_delete: (request: unknown) => invokeMethod('contacts_delete', request),
      games_list: (request: unknown) => invokeMethod('games_list', request),
      games_launch: (request: unknown) => invokeMethod('games_launch', request),
      typing_get_challenges: (request: unknown) => invokeMethod('typing_get_challenges', request),
      typing_evaluate: (request: unknown) => invokeMethod('typing_evaluate', request),
      game_2048_create: (request: unknown) => invokeMethod('game_2048_create', request),
      game_2048_move: (request: unknown) => invokeMethod('game_2048_move', request),
      debug_sample_memory: (request: unknown) => invokeMethod('debug_sample_memory', request),
      debug_create_clipboard_history: (request: unknown) => invokeMethod('debug_create_clipboard_history', request),
      filesearch_quick_look: (request: unknown) => invokeMethod('filesearch_quick_look', request),
      system_execute_action: (request: unknown) => invokeMethod('system_execute_action', request),
      shortcuts_list: (request: unknown) => invokeMethod('shortcuts_list', request),
      shortcuts_run: (request: unknown) => invokeMethod('shortcuts_run', request),
      shortcuts_view: (request: unknown) => invokeMethod('shortcuts_view', request),
      navigation_search_menu_items: (request: unknown) => invokeMethod('navigation_search_menu_items', request),
      navigation_click_menu_item: (request: unknown) => invokeMethod('navigation_click_menu_item', request),
      folder_sync: (request: unknown) => invokeMethod('folder_sync', request),
      folder_sync_cancel: (request: unknown) => invokeMethod('folder_sync_cancel', request),
      font_manager: (request: unknown) => invokeMethod('font_manager', request),
      font_manager_cancel: (request: unknown) => invokeMethod('font_manager_cancel', request),
      recent_projects: (request: unknown) => invokeMethod('recent_projects', request),
      startup_manager: (request: unknown) => invokeMethod('startup_manager', request),
      browser_bookmarks_scan: (request: unknown) => invokeMethod('browser_bookmarks_scan', request),
      browser_bookmarks_mutate: (request: unknown) => invokeMethod('browser_bookmarks_mutate', request),
      browser_history_query: (request: unknown) => invokeMethod('browser_history_query', request),
      browser_history_cancel: (request: unknown) => invokeMethod('browser_history_cancel', request),
      browser_history_mutate: (request: unknown) => invokeMethod('browser_history_mutate', request),
      downloads_manager: (request: unknown) => invokeMethod('downloads_manager', request),
      image_ocr: (request: unknown) => invokeMethod('image_ocr', request),
      formula_ocr: (request: unknown) => invokeMethod('formula_ocr', request),
      keyboard_lock: (request: unknown) => invokeMethod('keyboard_lock', request),
      docker_manager: (request: unknown) => invokeMethod('docker_manager', request),
      environment_manager: (request: unknown) => invokeMethod('environment_manager', request),
      file_unlock: (request: unknown) => invokeMethod('file_unlock', request),
      hosts_manager: (request: unknown) => invokeMethod('hosts_manager', request),
      lan_network: (request: unknown) => invokeMethod('lan_network', request),
      network_speedtest: (request: unknown) => invokeMethod('network_speedtest', request),
      hotkey_probe: (request: unknown) => invokeMethod('hotkey_probe', request),
      dns_benchmark: (request: unknown) => invokeMethod('dns_benchmark', request),
      network_adapter: (request: unknown) => invokeMethod('network_adapter', request),
      context_menu: (request: unknown) => invokeMethod('context_menu', request),
      browser_bookmarks_cancel: (request: unknown) => invokeMethod('browser_bookmarks_cancel', request),
      media_metadata: (request: unknown) => invokeMethod('media_metadata', request),
      media_metadata_cancel: (request: unknown) => invokeMethod('media_metadata_cancel', request),
      office_document: (request: unknown) => invokeMethod('office_document', request),
      markdown_document: (request: unknown) => invokeMethod('markdown_document', request),
      monitor_control: (request: unknown) => invokeMethod('monitor_control', request),
      ssh_proxy: (request: unknown) => invokeMethod('ssh_proxy', request),
      tls_inspect: (request: unknown) => invokeMethod('tls_inspect', request),
      office_cancel: (request: unknown) => invokeMethod('office_cancel', request),
      audio_get_devices: (request: unknown) => invokeMethod('audio_get_devices', request),
      audio_set_default_device: (request: unknown) => invokeMethod('audio_set_default_device', request),
      audio_set_volume: (request: unknown) => invokeMethod('audio_set_volume', request),
      audio_toggle_mute: (request: unknown) => invokeMethod('audio_toggle_mute', request),
      wifi_get_profiles: (request: unknown) => invokeMethod('wifi_get_profiles', request),
      wifi_get_password: (request: unknown) => invokeMethod('wifi_get_password', request),
      dictionary_speak: (request: unknown) => invokeMethod('dictionary_speak', request),
      brew_exec: (request: unknown) => invokeMethod('brew_exec', request),
      taskbar_set_dock_position: (request: unknown) => invokeMethod('taskbar_set_dock_position', request),
      taskbar_restart_dock: (request: unknown) => invokeMethod('taskbar_restart_dock', request),
      script_commands_list: (request: unknown) => invokeMethod('script_commands_list', request),
      script_commands_execute: (request: unknown) => invokeMethod('script_commands_execute', request),
      script_commands_create: (request: unknown) => invokeMethod('script_commands_create', request),
      script_commands_reload: (request: unknown) => invokeMethod('script_commands_reload', request),
      tool_runtime_capabilities: (request: unknown) => invokeMethod('tool_runtime_capabilities', request),
      tool_runtime_ensure: (request: unknown) => invokeMethod('tool_runtime_ensure', request),
      tool_task_cancel: (request: unknown) => invokeMethod('tool_task_cancel', request),
      tool_commonlibs_list: (request: unknown) => invokeMethod('tool_commonlibs_list', request),
      tool_commonlibs_clean: (request: unknown) => invokeMethod('tool_commonlibs_clean', request),
      tool_media_probe: (request: unknown) => invokeMethod('tool_media_probe', request),
      tool_media_transcode_run: (request: unknown) => invokeMethod('tool_media_transcode_run', request),
      tool_media_capture_sources: (request: unknown) => invokeMethod('tool_media_capture_sources', request),
      tool_media_capture_start: (request: unknown) => invokeMethod('tool_media_capture_start', request),
      tool_media_capture_stop: (request: unknown) => invokeMethod('tool_media_capture_stop', request),
      tool_media_capture_pause: (request: unknown) => invokeMethod('tool_media_capture_pause', request),
      tool_media_capture_resume: (request: unknown) => invokeMethod('tool_media_capture_resume', request),
      tool_media_capture_status: (request: unknown) => invokeMethod('tool_media_capture_status', request),
      tool_download_stream_probe: (request: unknown) => invokeMethod('tool_download_stream_probe', request),
      tool_download_stream_run: (request: unknown) => invokeMethod('tool_download_stream_run', request),
      tool_download_transfer_add: (request: unknown) => invokeMethod('tool_download_transfer_add', request),
      tool_download_transfer_pause: (request: unknown) => invokeMethod('tool_download_transfer_pause', request),
      tool_download_transfer_resume: (request: unknown) => invokeMethod('tool_download_transfer_resume', request),
      tool_download_transfer_cancel: (request: unknown) => invokeMethod('tool_download_transfer_cancel', request),
      tool_download_transfer_status: (request: unknown) => invokeMethod('tool_download_transfer_status', request),
      tool_archive_list: (request: unknown) => invokeMethod('tool_archive_list', request),
      tool_archive_extract: (request: unknown) => invokeMethod('tool_archive_extract', request),
      tool_archive_create: (request: unknown) => invokeMethod('tool_archive_create', request),
      tool_document_pdf_inspect: (request: unknown) => invokeMethod('tool_document_pdf_inspect', request),
      tool_document_pdf_transform: (request: unknown) => invokeMethod('tool_document_pdf_transform', request),
      tool_document_pdf_render: (request: unknown) => invokeMethod('tool_document_pdf_render', request),
      tool_image_inspect: (request: unknown) => invokeMethod('tool_image_inspect', request),
      tool_image_process: (request: unknown) => invokeMethod('tool_image_process', request),
      screen_pick_color: (request: unknown) => invokeMethod('screen_pick_color', request),
      screen_select_region: (request: unknown) => invokeMethod('screen_select_region', request),
      screen_capture_region: (request: unknown) => invokeMethod('screen_capture_region', request),
      screen_pin_image: (request: unknown) => invokeMethod('screen_pin_image', request),
      screen_close_pinned_images: (request: unknown) => invokeMethod('screen_close_pinned_images', request),
      hud_show: (request: unknown) => invokeMethod('hud_show', request),
      translator_translate_selected: (request: unknown) => invokeMethod('translator_translate_selected', request),
      translator_get_config: (request: unknown) => invokeMethod('translator_get_config', request),
      translator_set_config: (request: unknown) => invokeMethod('translator_set_config', request),
      translator_show_quick_popup: (request: unknown) => invokeMethod('translator_show_quick_popup', request),
      clipboard_stack_status: (request: unknown) => invokeMethod('clipboard_stack_status', request),
      clipboard_stack_toggle_recording: (request: unknown) => invokeMethod('clipboard_stack_toggle_recording', request),
      clipboard_stack_list: (request: unknown) => invokeMethod('clipboard_stack_list', request),
      clipboard_stack_push: (request: unknown) => invokeMethod('clipboard_stack_push', request),
      clipboard_stack_pop_and_paste: (request: unknown) => invokeMethod('clipboard_stack_pop_and_paste', request),
      clipboard_stack_remove: (request: unknown) => invokeMethod('clipboard_stack_remove', request),
      clipboard_stack_clear: (request: unknown) => invokeMethod('clipboard_stack_clear', request),
      clipboard_stack_set_order: (request: unknown) => invokeMethod('clipboard_stack_set_order', request),
      shell_open_terminal: (request: unknown) => invokeMethod('shell_open_terminal', request),
      system_cancel_shutdown: (request: unknown) => invokeMethod('system_cancel_shutdown', request),
      system_toggle_dark_mode: (request: unknown) => invokeMethod('system_toggle_dark_mode', request)
    }, referenceTransport?.methods ?? {})),
    ...(Object.keys(cancellations).length ? { cancellations } : {}),
    setMessageCallback: (callback: unknown) => {
      messageCallback = typeof callback === 'function'
        ? callback as (msgType: string, msgData: unknown) => void
        : null
    }
  })
})

contextBridge.exposeInMainWorld('__ztoolsElectron', bridge)

if (isMainFrame && window.location?.protocol === 'ztools:' && window.location?.hostname === 'web') {
  contextBridge.exposeInMainWorld('__ztoolsLauncher', Object.freeze({
    show: () => ipcRenderer.invoke('ztools:launcher_call', 'show'),
    hide: () => ipcRenderer.invoke('ztools:launcher_call', 'hide'),
    toggle: () => ipcRenderer.invoke('ztools:launcher_call', 'toggle'),
    expandToDashboard: (route?: string) => typeof route === 'string'
      ? ipcRenderer.invoke('ztools:launcher_call', 'expand_to_dashboard', { route })
      : ipcRenderer.invoke('ztools:launcher_call', 'expand_to_dashboard'),
    searchFiles: async (query: string, limit = 20, options?: { scope?: unknown }) => {
      const scope = options?.scope
      const params = typeof scope === 'string' ? { query, limit, scope } : { query, limit }
      const res = await invoke('system_search_files', params) as { success?: boolean; data?: unknown }
      return res?.data ?? res
    },
    openPath: (targetPath: string) => invoke('shell_open_path', { fullPath: targetPath }),
    showItemInFolder: (targetPath: string) => invoke('shell_show_item_in_folder', { fullPath: targetPath }),
    getPanelData: () => ipcRenderer.invoke('ztools:launcher_call', 'get_panel_data'),
    togglePin: (id: string, itemType: string) =>
      ipcRenderer.invoke('ztools:launcher_call', 'toggle_pin', { id, itemType }),
    setPin: (entry: unknown, pinned: boolean) =>
      ipcRenderer.invoke('ztools:launcher_call', 'set_pin', { entry, pinned }),
    reorderPins: (order: readonly string[]) =>
      ipcRenderer.invoke('ztools:launcher_call', 'reorder_pins', { order }),
    openPanelItem: (id: string, itemType: string, query?: string, action?: 'open' | 'reveal') =>
      ipcRenderer.invoke('ztools:launcher_call', 'open_panel_item', { id, itemType, query, action }),
    resizeHeight: (height: number) =>
      ipcRenderer.invoke('ztools:launcher_call', 'resize_height', { height }),
    pickAndPinFiles: (options?: { mode?: 'file' | 'directory' | 'any' }) =>
      ipcRenderer.invoke(
        'ztools:launcher_call',
        'pick_and_pin_files',
        options && typeof options === 'object' ? { mode: options.mode } : {}
      ),
    pinDroppedFiles: (paths: readonly string[]) =>
      ipcRenderer.invoke('ztools:launcher_call', 'pin_dropped_files', { paths }),
    getPathForFile: (file: File) => {
      try {
        return file && typeof file === 'object' ? String(webUtils.getPathForFile(file) || '') : ''
      } catch {
        return ''
      }
    }
  }))
}

const isLauncherWindow = process.argv.includes('--ztools-window-mode=launcher')
contextBridge.exposeInMainWorld('__ztoolsWindowMode', isLauncherWindow ? 'launcher' : 'dashboard')

// Internal selector windows stay outside WindowRegistry, so they have no public SDK caller identity.
const regionToken = process.argv.find(value => value.startsWith('--ztools-region-selection='))?.slice('--ztools-region-selection='.length)
if (regionToken && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(regionToken)) {
  contextBridge.exposeInMainWorld('__ztoolsRegionSelection', Object.freeze({
    submit: (value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return
      const rect = value as Record<string, unknown>
      if (Object.keys(rect).some(key => !['x', 'y', 'width', 'height'].includes(key)) ||
          !['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(rect[key]) && Number(rect[key]) >= 0 && Number(rect[key]) <= 32768) || Number(rect.width) < 1 || Number(rect.height) < 1) return
      ipcRenderer.send('ztools:region-selection', { nonce: regionToken, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } })
    },
    cancel: () => ipcRenderer.send('ztools:region-selection', { nonce: regionToken, cancel: true })
  }))
}

// 跨平台全屏放大镜取色遮罩安全通道（独立于 WindowRegistry，靠单次 UUID nonce 校验）
const colorPickerToken = process.argv.find(value => value.startsWith('--ztools-color-picker='))?.slice('--ztools-color-picker='.length)
if (colorPickerToken && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(colorPickerToken)) {
  contextBridge.exposeInMainWorld('__ztoolsColorPicker', Object.freeze({
    ready: () => ipcRenderer.send('ztools:color-picker-ready', { nonce: colorPickerToken }),
    onInit: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== colorPickerToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:color-picker-init', listener)
      return () => ipcRenderer.removeListener('ztools:color-picker-init', listener)
    },
    submit: (value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return
      const picked = value as Record<string, unknown>
      if (typeof picked.hex !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(picked.hex)) return
      if (!['r', 'g', 'b'].every(k => Number.isSafeInteger(picked[k]) && Number(picked[k]) >= 0 && Number(picked[k]) <= 255)) return
      if (!['x', 'y'].every(k => Number.isSafeInteger(picked[k]) && Math.abs(Number(picked[k])) <= 100000)) return
      ipcRenderer.send('ztools:color-picker', {
        nonce: colorPickerToken,
        picked: {
          hex: picked.hex.toUpperCase(),
          r: picked.r,
          g: picked.g,
          b: picked.b,
          x: picked.x,
          y: picked.y
        }
      })
    },
    cancel: () => ipcRenderer.send('ztools:color-picker', { nonce: colorPickerToken, cancel: true })
  }))
}

// 跨平台全屏冻屏交互式截图遮罩安全通道（独立于 WindowRegistry，靠单次 UUID nonce 校验）
const screenCaptureToken = process.argv.find(value => value.startsWith('--ztools-screen-capture='))?.slice('--ztools-screen-capture='.length)
if (screenCaptureToken && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(screenCaptureToken)) {
  contextBridge.exposeInMainWorld('__ztoolsScreenCapture', Object.freeze({
    ready: () => ipcRenderer.send('ztools:screen-capture-ready', { nonce: screenCaptureToken }),
    onInit: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== screenCaptureToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:screen-capture-init', listener)
      return () => ipcRenderer.removeListener('ztools:screen-capture-init', listener)
    },
    onClearSelection: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== screenCaptureToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:screen-capture-clear-selection', listener)
      return () => ipcRenderer.removeListener('ztools:screen-capture-clear-selection', listener)
    },
    notifySelectionStarted: () => ipcRenderer.send('ztools:screen-capture-active-display', { nonce: screenCaptureToken }),
    submit: (payload: unknown) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return Promise.resolve({ ok: false, error: 'Invalid submit payload' })
      }
      const record = payload as Record<string, unknown>
      const rect = record.rect as Record<string, unknown> | undefined
      if (
        !rect ||
        typeof rect !== 'object' ||
        Array.isArray(rect) ||
        !['x', 'y', 'width', 'height'].every(k => Number.isSafeInteger(rect[k]) && Number(rect[k]) >= 0 && Number(rect[k]) <= 32768) ||
        Number(rect.width) < 1 ||
        Number(rect.height) < 1
      ) {
        return Promise.resolve({ ok: false, error: 'Invalid selection rectangle' })
      }
      const action = record.action
      if (action !== 'confirm' && action !== 'copy' && action !== 'save-as' && action !== 'pin' && action !== 'ocr') {
        return Promise.resolve({ ok: false, error: 'Invalid capture action' })
      }
      if (record.annotated !== undefined && typeof record.annotated !== 'boolean') {
        return Promise.resolve({ ok: false, error: 'Invalid annotated flag' })
      }
      let pngBytes: Uint8Array | undefined
      if (record.pngBytes !== undefined) {
        if (record.pngBytes instanceof Uint8Array) {
          pngBytes = record.pngBytes
        } else if (ArrayBuffer.isView(record.pngBytes) && (record.pngBytes as Uint8Array).BYTES_PER_ELEMENT === 1) {
          pngBytes = new Uint8Array(record.pngBytes.buffer, record.pngBytes.byteOffset, record.pngBytes.byteLength)
        } else {
          return Promise.resolve({ ok: false, error: 'Invalid pngBytes payload' })
        }
      }
      return ipcRenderer.invoke('ztools:screen-capture-submit', {
        nonce: screenCaptureToken,
        rect: {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height
        },
        action,
        annotated: record.annotated === true,
        ...(pngBytes ? { pngBytes } : {})
      })
    },
    reportDiag: (stage: unknown, detail?: unknown, level?: unknown) => {
      if (typeof stage !== 'string' || !stage.trim()) return
      ipcRenderer.send('ztools:screen-capture-diag', {
        nonce: screenCaptureToken,
        stage: stage.slice(0, 64),
        level: level === 'warn' ? 'warn' : 'info',
        detail: detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {}
      })
    },
    cancel: () => ipcRenderer.send('ztools:screen-capture-cancel', { nonce: screenCaptureToken })
  }))
}

// 交互式屏幕录制遮罩与独立控制浮窗安全通道（独立于截图桥与 WindowRegistry，靠单次 UUID nonce 校验）
const screenRecordOverlayToken = process.argv
  .find(value => value.startsWith('--ztools-screen-record-overlay='))
  ?.slice('--ztools-screen-record-overlay='.length)
if (screenRecordOverlayToken && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(screenRecordOverlayToken)) {
  const isValidLocalRect = (rect: unknown): rect is { x: number; y: number; width: number; height: number } => {
    if (!rect || typeof rect !== 'object' || Array.isArray(rect)) return false
    const rec = rect as Record<string, unknown>
    return (
      ['x', 'y', 'width', 'height'].every(
        k => Number.isSafeInteger(rec[k]) && Number(rec[k]) >= 0 && Number(rec[k]) <= 32768
      ) &&
      Number(rec.width) >= 1 &&
      Number(rec.height) >= 1
    )
  }
  const isValidGlobalRect = (rect: unknown): rect is { x: number; y: number; width: number; height: number } => {
    if (!rect || typeof rect !== 'object' || Array.isArray(rect)) return false
    const rec = rect as Record<string, unknown>
    return (
      ['x', 'y'].every(k => Number.isSafeInteger(rec[k]) && Math.abs(Number(rec[k])) <= 65536) &&
      ['width', 'height'].every(k => Number.isSafeInteger(rec[k]) && Number(rec[k]) >= 1 && Number(rec[k]) <= 32768)
    )
  }
  contextBridge.exposeInMainWorld('__ztoolsScreenRecordOverlay', Object.freeze({
    ready: () => ipcRenderer.send('ztools:screen-record-overlay-ready', { nonce: screenRecordOverlayToken }),
    onInit: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== screenRecordOverlayToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:screen-record-overlay-init', listener)
      return () => ipcRenderer.removeListener('ztools:screen-record-overlay-init', listener)
    },
    onState: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== screenRecordOverlayToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:screen-record-overlay-state', listener)
      return () => ipcRenderer.removeListener('ztools:screen-record-overlay-state', listener)
    },
    onClearSelection: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== screenRecordOverlayToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:screen-record-overlay-clear-selection', listener)
      return () => ipcRenderer.removeListener('ztools:screen-record-overlay-clear-selection', listener)
    },
    notifySelectionStarted: () =>
      ipcRenderer.send('ztools:screen-record-overlay-active-display', { nonce: screenRecordOverlayToken }),
    setPassthrough: (ignoreMouse: unknown) => {
      if (typeof ignoreMouse !== 'boolean') return
      ipcRenderer.send('ztools:screen-record-overlay-passthrough', {
        nonce: screenRecordOverlayToken,
        ignoreMouse
      })
    },
    moveWindow: (dx: unknown, dy: unknown) => {
      if (typeof dx !== 'number' || typeof dy !== 'number' || !Number.isFinite(dx) || !Number.isFinite(dy)) return
      if (Math.abs(dx) > 8192 || Math.abs(dy) > 8192) return
      ipcRenderer.send('ztools:screen-record-overlay-move', {
        nonce: screenRecordOverlayToken,
        dx: Math.round(dx),
        dy: Math.round(dy)
      })
    },
    recordAction: (payload: unknown) => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
      const rec = payload as Record<string, unknown>
      const action = rec.action
      if (action === 'arm' || action === 'region') {
        if (!isValidLocalRect(rec.localRect) || !isValidGlobalRect(rec.globalRect)) return
        const displayId = typeof rec.displayId === 'string' && rec.displayId.trim() ? rec.displayId.trim().slice(0, 64) : ''
        const scaleFactor =
          typeof rec.scaleFactor === 'number' && Number.isFinite(rec.scaleFactor) && rec.scaleFactor >= 0.5 && rec.scaleFactor <= 4
            ? rec.scaleFactor
            : 1
        let toolbarAnchor: { x: number; y: number; width: number; height: number } | undefined
        if (rec.toolbarAnchor && typeof rec.toolbarAnchor === 'object' && !Array.isArray(rec.toolbarAnchor)) {
          const anchor = rec.toolbarAnchor as Record<string, unknown>
          if (
            ['x', 'y'].every(k => Number.isSafeInteger(anchor[k]) && Math.abs(Number(anchor[k])) <= 65536) &&
            ['width', 'height'].every(k => Number.isSafeInteger(anchor[k]) && Number(anchor[k]) >= 1 && Number(anchor[k]) <= 4096)
          ) {
            toolbarAnchor = {
              x: Number(anchor.x),
              y: Number(anchor.y),
              width: Number(anchor.width),
              height: Number(anchor.height)
            }
          }
        }
        ipcRenderer.send('ztools:screen-record-overlay-action', {
          nonce: screenRecordOverlayToken,
          action,
          localRect: {
            x: rec.localRect.x,
            y: rec.localRect.y,
            width: rec.localRect.width,
            height: rec.localRect.height
          },
          globalRect: {
            x: rec.globalRect.x,
            y: rec.globalRect.y,
            width: rec.globalRect.width,
            height: rec.globalRect.height
          },
          displayId,
          scaleFactor,
          ...(toolbarAnchor ? { toolbarAnchor } : {})
        })
        return
      }
      if (action === 'audio') {
        if (typeof rec.systemAudio !== 'boolean' || typeof rec.microphone !== 'boolean') return
        ipcRenderer.send('ztools:screen-record-overlay-action', {
          nonce: screenRecordOverlayToken,
          action,
          systemAudio: rec.systemAudio,
          microphone: rec.microphone
        })
        return
      }
      if (action === 'start' || action === 'pause-toggle' || action === 'finish' || action === 'cancel') {
        let toolbarAnchor: { x: number; y: number; width: number; height: number } | undefined
        if (action === 'start' && rec.toolbarAnchor && typeof rec.toolbarAnchor === 'object' && !Array.isArray(rec.toolbarAnchor)) {
          const anchor = rec.toolbarAnchor as Record<string, unknown>
          if (
            ['x', 'y'].every(k => Number.isSafeInteger(anchor[k]) && Math.abs(Number(anchor[k])) <= 65536) &&
            ['width', 'height'].every(k => Number.isSafeInteger(anchor[k]) && Number(anchor[k]) >= 1 && Number(anchor[k]) <= 4096)
          ) {
            toolbarAnchor = {
              x: Number(anchor.x),
              y: Number(anchor.y),
              width: Number(anchor.width),
              height: Number(anchor.height)
            }
          }
        }
        ipcRenderer.send('ztools:screen-record-overlay-action', {
          nonce: screenRecordOverlayToken,
          action,
          ...(toolbarAnchor ? { toolbarAnchor } : {})
        })
      }
    }
  }))
}

// 跨平台贴图置顶窗（Pin to Screen）安全通道（独立于 WindowRegistry，靠单次 UUID nonce 校验）
const pinnedImageToken = process.argv.find(value => value.startsWith('--ztools-pinned-image='))?.slice('--ztools-pinned-image='.length)
if (pinnedImageToken && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(pinnedImageToken)) {
  const MAX_PINNED_PNG_BYTES = 32 * 1024 * 1024
  const MAX_CHROME_DIMENSION = 1600
  const sanitizePngBytes = (raw: unknown): Uint8Array | undefined => {
    if (raw === undefined || raw === null) return undefined
    if (!(raw instanceof Uint8Array)) return undefined
    if (raw.byteLength === 0 || raw.byteLength > MAX_PINNED_PNG_BYTES) return undefined
    return raw
  }
  const sanitizeChromeNumber = (raw: unknown): number | null => {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > MAX_CHROME_DIMENSION) return null
    return Math.round(raw)
  }
  contextBridge.exposeInMainWorld('__ztoolsPinnedImage', Object.freeze({
    ready: () => ipcRenderer.send('ztools:pinned-image-ready', { nonce: pinnedImageToken }),
    onInit: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== pinnedImageToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:pinned-image-init', listener)
      return () => ipcRenderer.removeListener('ztools:pinned-image-init', listener)
    },
    onLayout: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== pinnedImageToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:pinned-image-layout', listener)
      return () => ipcRenderer.removeListener('ztools:pinned-image-layout', listener)
    },
    moveBy: (dx: unknown, dy: unknown) => {
      if (
        typeof dx !== 'number' ||
        typeof dy !== 'number' ||
        !Number.isFinite(dx) ||
        !Number.isFinite(dy) ||
        Math.abs(dx) > 10000 ||
        Math.abs(dy) > 10000
      ) {
        return
      }
      ipcRenderer.send('ztools:pinned-image-action', { nonce: pinnedImageToken, type: 'move-by', dx, dy })
    },
    setScale: (scale: unknown) => {
      if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) return
      ipcRenderer.send('ztools:pinned-image-action', { nonce: pinnedImageToken, type: 'set-scale', scale })
    },
    setOpacity: (opacity: unknown) => {
      if (typeof opacity !== 'number' || !Number.isFinite(opacity)) return
      ipcRenderer.send('ztools:pinned-image-action', { nonce: pinnedImageToken, type: 'set-opacity', opacity })
    },
    setChromeLayout: (layout: unknown) => {
      if (layout === null) {
        ipcRenderer.send('ztools:pinned-image-action', { nonce: pinnedImageToken, type: 'set-chrome-layout', layout: null })
        return
      }
      if (!layout || typeof layout !== 'object' || Array.isArray(layout)) return
      const rec = layout as Record<string, unknown>
      const barWidth = sanitizeChromeNumber(rec.barWidth)
      const barHeight = sanitizeChromeNumber(rec.barHeight)
      const subBarWidth = sanitizeChromeNumber(rec.subBarWidth ?? 0)
      const subBarHeight = sanitizeChromeNumber(rec.subBarHeight ?? 0)
      if (barWidth === null || barHeight === null || subBarWidth === null || subBarHeight === null) return
      ipcRenderer.send('ztools:pinned-image-action', {
        nonce: pinnedImageToken,
        type: 'set-chrome-layout',
        layout: { barWidth, barHeight, subBarWidth, subBarHeight }
      })
    },
    syncLayout: () => {
      ipcRenderer.send('ztools:pinned-image-action', { nonce: pinnedImageToken, type: 'sync-layout' })
    },
    setPassthrough: (ignore: unknown) => {
      if (typeof ignore !== 'boolean') return
      ipcRenderer.send('ztools:pinned-image-action', { nonce: pinnedImageToken, type: 'set-passthrough', ignore })
    },
    setEditToolbarVisible: (visible: unknown) => {
      if (typeof visible !== 'boolean') {
        return Promise.resolve({ ok: false, error: 'INVALID_VISIBLE' })
      }
      return ipcRenderer.invoke('ztools:pinned-image-invoke', {
        nonce: pinnedImageToken,
        type: 'set-edit-toolbar-visible',
        visible
      })
    },
    copy: (pngBytes?: unknown) => {
      if (pngBytes !== undefined && pngBytes !== null) {
        const valid = sanitizePngBytes(pngBytes)
        if (!valid) return Promise.resolve({ ok: false, error: 'INVALID_PNG_BYTES' })
        return ipcRenderer.invoke('ztools:pinned-image-invoke', { nonce: pinnedImageToken, type: 'copy', pngBytes: valid })
      }
      return ipcRenderer.invoke('ztools:pinned-image-invoke', { nonce: pinnedImageToken, type: 'copy' })
    },
    saveAs: (pngBytes?: unknown) => {
      if (pngBytes !== undefined && pngBytes !== null) {
        const valid = sanitizePngBytes(pngBytes)
        if (!valid) return Promise.resolve({ ok: false, error: 'INVALID_PNG_BYTES' })
        return ipcRenderer.invoke('ztools:pinned-image-invoke', { nonce: pinnedImageToken, type: 'save-as', pngBytes: valid })
      }
      return ipcRenderer.invoke('ztools:pinned-image-invoke', { nonce: pinnedImageToken, type: 'save-as' })
    },
    ocr: (pngBytes?: unknown) => {
      if (pngBytes !== undefined && pngBytes !== null) {
        const valid = sanitizePngBytes(pngBytes)
        if (!valid) return Promise.resolve({ ok: false, error: 'INVALID_PNG_BYTES' })
        return ipcRenderer.invoke('ztools:pinned-image-invoke', { nonce: pinnedImageToken, type: 'ocr', pngBytes: valid })
      }
      return ipcRenderer.invoke('ztools:pinned-image-invoke', { nonce: pinnedImageToken, type: 'ocr' })
    },
    close: () => ipcRenderer.invoke('ztools:pinned-image-invoke', { nonce: pinnedImageToken, type: 'close' }),
    closeAll: () => ipcRenderer.invoke('ztools:pinned-image-invoke', { nonce: pinnedImageToken, type: 'close-all' })
  }))
}

// 轻量划词译文浮窗安全通道
const translatePopupToken = process.argv.find(value => value.startsWith('--ztools-translate-popup='))?.slice('--ztools-translate-popup='.length)
if (translatePopupToken && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(translatePopupToken)) {
  contextBridge.exposeInMainWorld('__ztoolsTranslatePopup', Object.freeze({
    ready: () => ipcRenderer.send('ztools:translate-popup-action', { nonce: translatePopupToken, action: 'ready' }),
    onUpdate: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== translatePopupToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:translate-popup-update', listener)
      return () => ipcRenderer.removeListener('ztools:translate-popup-update', listener)
    },
    copy: (text: unknown) => {
      if (typeof text !== 'string' || !text.trim()) return
      ipcRenderer.send('ztools:translate-popup-action', { nonce: translatePopupToken, action: 'copy', text })
    },
    openFull: (text: unknown) => {
      ipcRenderer.send('ztools:translate-popup-action', {
        nonce: translatePopupToken,
        action: 'open-full',
        text: typeof text === 'string' ? text : ''
      })
    },
    close: () => ipcRenderer.send('ztools:translate-popup-action', { nonce: translatePopupToken, action: 'close' })
  }))
}

// 系统级独立 HUD 浮窗安全通道
const hudOverlayToken = process.argv.find(value => value.startsWith('--ztools-hud-overlay='))?.slice('--ztools-hud-overlay='.length)
if (hudOverlayToken && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(hudOverlayToken)) {
  contextBridge.exposeInMainWorld('__ztoolsHudOverlay', Object.freeze({
    onMessage: (callback: (payload: unknown) => void) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object' || (payload as Record<string, unknown>).nonce !== hudOverlayToken) return
        callback(payload)
      }
      ipcRenderer.on('ztools:hud-overlay-message', listener)
      return () => ipcRenderer.removeListener('ztools:hud-overlay-message', listener)
    }
  }))
}
// Old plugin packages call these V8 bindings directly and require synchronous results.
function legacyFileCall(method: PreloadMethod, params: unknown): Record<string, unknown> {
  const response = ipcRenderer.sendSync(IPC_LEGACY_FILE_CHANNEL, {
    messageId: nextMessageId(), method, params
  }) as ZToolsResponse
  if (!response.success) throw new Error(`${response.error.code}: ${response.error.message}`)
  return response.data as Record<string, unknown>
}

function legacyRead(method: PreloadMethod, params: unknown): ArrayBuffer {
  const data = legacyFileCall(method, params)
  if (typeof data.content !== 'string' || data.content.length > 24 * 1024 * 1024) throw new Error('Invalid file data')
  return Uint8Array.from(atob(data.content), character => character.charCodeAt(0)).buffer
}

if (!referenceTransport && isMainFrame && window.location?.protocol === 'ztools:' && ['web', 'plugins'].includes(window.location.hostname)) {
contextBridge.exposeInMainWorld('_getFileSize', (path: string) =>
  legacyFileCall('filesystem_get_file_size', { path }).size)
contextBridge.exposeInMainWorld('_readFileArrayBuffer', (path: string) =>
  legacyRead('filesystem_read_file', { path, encoding: 'base64' }))
contextBridge.exposeInMainWorld('_readFileArrayBufferChunk', (path: string, offset: number, length: number) =>
  legacyRead('filesystem_read_file_chunk', { path, offset, length }))
contextBridge.exposeInMainWorld('_writeFileArrayBuffer', (path: string, bytes: unknown) => {
  if (!Array.isArray(bytes) || bytes.length > 16 * 1024 * 1024 ||
      !bytes.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)) {
    throw new Error('File content must be a byte array not exceeding 16 MiB')
  }
  return legacyFileCall('filesystem_write_file', {
    path, content: btoa(bytes.map(value => String.fromCharCode(value)).join('')), encoding: 'base64'
  }).success
})
}
