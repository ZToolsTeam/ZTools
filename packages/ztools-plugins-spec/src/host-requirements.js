import fs from 'node:fs'
import path from 'node:path'

const ELECTRON_PLATFORMS = Object.freeze(['windows', 'macos'])

function bothPlatforms(version) {
  return Object.freeze({ windows: version, macos: version })
}

/**
 * 插件依赖的宿主接口 → 各平台首个提供该接口的客户端版本。
 *
 * - 双端独立维护 `{ windows, macos }`，某端暂未实现时记为 `null`（将在 PR 校验与构建门禁中阻断发布，除非插件在 `optionalHostApis` 中显式声明降级）；
 * - 插件目录里的 `targets[].minAppVersion` 与顶层兜底 `minAppVersion` 均按此表自动计算；
 * - 新增宿主接口并且有插件离不开它时在此登记；插件自带退路且已在清单声明 `optionalHostApis` 的接口不会抬高门槛。
 */
export const HOST_API_REQUIREMENTS = Object.freeze([
  Object.freeze({ api: 'system_list_volumes', minAppVersion: bothPlatforms('1.1.8.3'), pattern: /\bsystem_list_volumes\b/ }),
  Object.freeze({ api: 'clipboard_history_restore', minAppVersion: bothPlatforms('1.1.8.3'), pattern: /\bclipboard_history_restore\b/ }),
  Object.freeze({ api: 'filesystem_move_file_no_replace', minAppVersion: bothPlatforms('1.1.8.3'), pattern: /\bfilesystem_move_file_no_replace\b/ }),
  Object.freeze({ api: 'browser_bookmarks_scan', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bbrowser_bookmarks_(?:scan|cancel)\b/ }),
  Object.freeze({ api: 'system_power_session', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bsystem_power_session\b/ }),
  Object.freeze({ api: 'keyboard_lock', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bkeyboard_lock\b/ }),
  Object.freeze({ api: 'dns_benchmark', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bdns_benchmark\b/ }),
  Object.freeze({ api: 'docker_manager', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bdocker_manager\b/ }),
  Object.freeze({ api: 'downloads_manager', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bdownloads_manager\b/ }),
  Object.freeze({ api: 'environment_manager', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\benvironment_manager\b/ }),
  Object.freeze({ api: 'file_unlock', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bfile_unlock\b/ }),
  Object.freeze({ api: 'folder_sync', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bfolder_sync(?:_cancel)?\b/ }),
  Object.freeze({ api: 'font_manager', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bfont_manager(?:_cancel)?\b/ }),
  Object.freeze({ api: 'hosts_manager', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bhosts_manager\b/ }),
  Object.freeze({ api: 'hotkey_probe', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bhotkey_probe\b/ }),
  Object.freeze({ api: 'lan_network', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\blan_network\b/ }),
  Object.freeze({ api: 'markdown_document', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bmarkdown_document\b/ }),
  Object.freeze({ api: 'media_metadata', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bmedia_metadata(?:_cancel)?\b/ }),
  Object.freeze({ api: 'monitor_control', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bmonitor_control\b/ }),
  Object.freeze({ api: 'network_speedtest', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bnetwork_speedtest\b/ }),
  Object.freeze({ api: 'office_document', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\boffice_(?:document|cancel)\b/ }),
  Object.freeze({ api: 'recent_projects', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\brecent_projects\b/ }),
  Object.freeze({ api: 'ssh_proxy', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bssh_proxy\b/ }),
  Object.freeze({ api: 'startup_manager', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\bstartup_manager\b/ }),
  Object.freeze({ api: 'tls_inspect', minAppVersion: bothPlatforms('1.1.8.5'), pattern: /\btls_inspect\b/ }),
  Object.freeze({ api: 'image_ocr', minAppVersion: bothPlatforms('1.1.8.9'), pattern: /\bimage_ocr\b/ }),
  Object.freeze({ api: 'tool_runtime', minAppVersion: bothPlatforms('1.3.0.0'), pattern: /\btool_(?:runtime_(?:capabilities|ensure)|task_cancel)\b/ }),
  Object.freeze({ api: 'tool_media', minAppVersion: bothPlatforms('1.3.0.0'), pattern: /\btool_media_(?:probe|transcode_run)\b/ }),
  Object.freeze({ api: 'tool_download', minAppVersion: bothPlatforms('1.3.0.0'), pattern: /\btool_download_(?:stream_(?:probe|run)|transfer_(?:add|pause|resume|cancel|status))\b/ }),
  Object.freeze({ api: 'network_adapter', minAppVersion: bothPlatforms('1.3.0.2'), pattern: /\bnetwork_adapter\b/ }),
  Object.freeze({ api: 'context_menu', minAppVersion: bothPlatforms('1.3.0.2'), pattern: /\bcontext_menu\b/ }),
  Object.freeze({ api: 'browser_history', minAppVersion: bothPlatforms('1.3.0.2'), pattern: /\bbrowser_history_(?:query|cancel)\b/ }),
  Object.freeze({ api: 'tool_media_capture', minAppVersion: bothPlatforms('1.3.0.2'), pattern: /\btool_media_capture_(?:sources|start|stop|status)\b/ }),
  Object.freeze({ api: 'tool_archive', minAppVersion: bothPlatforms('1.3.0.4'), pattern: /\btool_archive_(?:list|extract|create)\b/ }),
  Object.freeze({ api: 'tool_document_pdf', minAppVersion: bothPlatforms('1.3.0.4'), pattern: /\btool_document_pdf_(?:inspect|transform|render)\b/ }),
  Object.freeze({ api: 'tool_image', minAppVersion: bothPlatforms('1.3.0.4'), pattern: /\btool_image_(?:inspect|process)\b/ }),
  Object.freeze({ api: 'system_cancel_shutdown', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bsystem_cancel_shutdown\b/ }),
  Object.freeze({ api: 'system_toggle_dark_mode', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bsystem_toggle_dark_mode\b/ }),
  Object.freeze({ api: 'shell_open_terminal', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bshell_open_terminal\b/ }),
  Object.freeze({ api: 'screen_pick_color', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bscreen_pick_color\b/ }),
  Object.freeze({ api: 'screen_select_region', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bscreen_select_region\b/ }),
  Object.freeze({ api: 'screen_capture_region', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bscreen_capture_region\b/ }),
  Object.freeze({ api: 'screen_pin_image', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bscreen_pin_image\b/ }),
  Object.freeze({ api: 'screen_close_pinned_images', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bscreen_close_pinned_images\b/ }),
  Object.freeze({ api: 'hud_show', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bhud_show\b/ }),
  Object.freeze({ api: 'clipboard_stack', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bclipboard_stack_(?:status|toggle_recording|list|push|pop_and_paste|remove|clear|set_order)\b/ }),
  Object.freeze({ api: 'translator_interactive', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\btranslator_(?:translate_selected|get_config|show_quick_popup)\b/ }),
  Object.freeze({ api: 'screenshots_thumbnail', minAppVersion: bothPlatforms('1.3.1.0'), pattern: /\bscreenshots_thumbnail\b/ }),
  Object.freeze({ api: 'system_recycle_bin', minAppVersion: Object.freeze({ windows: '1.3.1.0', macos: null }), pattern: /\bsystem_(?:list_recycle_bin|restore_recycle_item)\b/ }),
  // 注：仅使用 controls.interactive 而未直接调用 pause/resume 的插件，须在 plugin.json 显式声明 minAppVersion: "1.3.2.0"
  Object.freeze({
    api: 'tool_media_capture_pause_resume',
    minAppVersion: Object.freeze({ windows: '1.3.2.0', macos: null }),
    pattern: /\btool_media_capture_(?:pause|resume)\b/
  }),
  Object.freeze({
    api: 'browser_bookmarks_mutate',
    // 写回引擎随 Windows 1.3.3.2 首发；macOS 尚未发布包含该接口的版本
    minAppVersion: Object.freeze({ windows: '1.3.3.2', macos: null }),
    pattern: /\bbrowser_bookmarks_mutate\b/
  }),
  Object.freeze({
    api: 'browser_history_mutate',
    minAppVersion: Object.freeze({ windows: '1.3.3.2', macos: null }),
    pattern: /\bbrowser_history_mutate\b/
  }),
  Object.freeze({
    api: 'system_power_schedule',
    // 主进程定时电源调度（含 timeMode 与预警弹窗）随 1.3.4.0 正式交付
    minAppVersion: bothPlatforms('1.3.4.0'),
    pattern: /\bsystem_power_schedule\b/
  })
])

/**
 * 插件声明的 `requiredCapabilities`（13 个薄原语能力枚举）→ 各平台首个提供该能力的客户端版本。
 * 某端暂未实现时可记为 `null`，以阻断错误平台发布。
 */
export const CAPABILITY_MIN_APP_VERSIONS = Object.freeze({
  'media.probe': bothPlatforms('1.3.0.0'),
  'media.transcode': bothPlatforms('1.3.0.0'),
  'download.stream': bothPlatforms('1.3.0.0'),
  'download.transfer': bothPlatforms('1.3.0.0'),
  'media.capture': bothPlatforms('1.3.0.2'),
  'archive.list': bothPlatforms('1.3.0.4'),
  'archive.extract': bothPlatforms('1.3.0.4'),
  'archive.create': bothPlatforms('1.3.0.4'),
  'document.pdf.inspect': bothPlatforms('1.3.0.4'),
  'document.pdf.transform': bothPlatforms('1.3.0.4'),
  'document.pdf.render': bothPlatforms('1.3.0.4'),
  'image.inspect': bothPlatforms('1.3.0.4'),
  'image.process': bothPlatforms('1.3.0.4')
})

export const APP_VERSION_REGEX = /^\d+(?:\.\d+){1,3}$/

/** 比较客户端版本号（2～4 段数字，缺的段按 0）；格式不对返回 null */
export function compareAppVersion(a, b) {
  if (!APP_VERSION_REGEX.test(String(a)) || !APP_VERSION_REGEX.test(String(b))) return null
  const x = String(a).split('.').map(Number)
  const y = String(b).split('.').map(Number)
  for (let i = 0; i < 4; i++) {
    const diff = (x[i] || 0) - (y[i] || 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

function normalizeValidAppVersion(version) {
  return typeof version === 'string' && APP_VERSION_REGEX.test(version) ? version : undefined
}

function pickHigherAppVersion(current, candidate) {
  const validCandidate = normalizeValidAppVersion(candidate)
  if (!validCandidate) return current
  if (!current) return validCandidate
  return compareAppVersion(validCandidate, current) > 0 ? validCandidate : current
}

function pickLowerAppVersion(current, candidate) {
  const validCandidate = normalizeValidAppVersion(candidate)
  if (!validCandidate) return current
  if (!current) return validCandidate
  return compareAppVersion(validCandidate, current) < 0 ? validCandidate : current
}

/** 读取某项版本要求在指定平台上的最低版本：支持 `{ windows, macos }` 与兼容字符串；未实现或缺失返回 null */
function resolvePlatformRequirementVersion(spec, platform) {
  if (typeof spec === 'string') return normalizeValidAppVersion(spec) ?? null
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const value = Object.hasOwn(spec, platform) ? spec[platform] : null
    if (value === null || value === undefined) return null
    return normalizeValidAppVersion(value) ?? null
  }
  return null
}

/** 读取某项版本要求在所有已支持平台上的最高合法版本号（供无 targets 退回分支保持兼容） */
function resolveHighestVersionAcrossPlatforms(spec) {
  if (typeof spec === 'string') return normalizeValidAppVersion(spec)
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    let highest
    for (const platform of ELECTRON_PLATFORMS) {
      highest = pickHigherAppVersion(highest, spec[platform])
    }
    return highest
  }
  return undefined
}

const RUNTIME_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])
const SKIP_DIRS = new Set(['node_modules', '.git', 'tests', '__tests__', 'src'])

function collectRuntimeFiles(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectRuntimeFiles(path.join(dir, entry.name), out)
    } else if (entry.isFile() && RUNTIME_EXTENSIONS.has(path.extname(entry.name)) && !/\.test\.[cm]?js$/.test(entry.name)) {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

function mergeUnique(base, extras) {
  const seen = new Set(base)
  for (const item of extras) {
    if (!seen.has(item)) {
      seen.add(item)
      base.push(item)
    }
  }
  return base
}

/**
 * 按插件声明的各 Electron 平台 target 分别计算最低客户端版本门槛、命中接口/能力与平台未支持阻断项。
 *
 * - 支持 `manifest.optionalHostApis` 与 `target.optionalHostApis` 合并降级集合（命中的可选 API 不抬高门槛也不计入 `unsupported`）；
 * - 顶层兼容兜底 `minAppVersion` 仅当全部 electron target 都有 `minAppVersion` 时取其中最小值，否则取 `manifest.minAppVersion`（若有）；
 * - 当 `manifest.targets` 未声明（如纯目录单测）时，退回按双端版本较高者计算顶层 `minAppVersion` 以保持向后兼容。
 *
 * @param {string} pluginDir
 * @param {object} [manifest]
 * @param {{ requirements?: ReadonlyArray<object>, capabilityVersions?: Record<string, object> }} [options]
 * @returns {{
 *   targets: Record<string, { minAppVersion?: string, apis: string[], capabilities: string[], unsupportedApis: string[] }>,
 *   targetEntries: Array<{ id?: string, platform: string, runtime: string, arch?: string, minAppVersion?: string, apis: string[], capabilities: string[], unsupportedApis: string[] }>,
 *   minAppVersion?: string,
 *   apis: string[],
 *   unsupported: Array<{ platform: string, targetId?: string, api: string, capability?: string }>
 * }}
 */
export function resolvePluginTargetMinAppVersions(pluginDir, manifest = {}, options = {}) {
  const safeManifest = manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : {}
  const requirements = Array.isArray(options.requirements) ? options.requirements : HOST_API_REQUIREMENTS
  const capabilityVersions =
    options.capabilityVersions && typeof options.capabilityVersions === 'object'
      ? options.capabilityVersions
      : CAPABILITY_MIN_APP_VERSIONS

  const sources = collectRuntimeFiles(pluginDir).map((file) => fs.readFileSync(file, 'utf8'))
  const matchedRequirements = []
  const apis = []
  for (const requirement of requirements) {
    if (!requirement?.pattern || !sources.some((source) => requirement.pattern.test(source))) continue
    matchedRequirements.push(requirement)
    apis.push(requirement.api)
  }

  const manifestMinAppVersion = normalizeValidAppVersion(safeManifest.minAppVersion)
  const manifestOptionalApis = Array.isArray(safeManifest.optionalHostApis)
    ? safeManifest.optionalHostApis.filter((item) => typeof item === 'string')
    : []
  const requiredCapabilities = Array.isArray(safeManifest.requiredCapabilities)
    ? safeManifest.requiredCapabilities.filter((item) => typeof item === 'string')
    : []

  const electronTargets = Array.isArray(safeManifest.targets)
    ? safeManifest.targets.filter(
      (target) =>
        target &&
        typeof target === 'object' &&
        !Array.isArray(target) &&
        target.runtime === 'electron' &&
        ELECTRON_PLATFORMS.includes(target.platform)
    )
    : []

  const targetsByPlatform = {}
  const targetEntries = []
  const unsupported = []

  // 无显式 electron targets 时退回顶层计算（保持纯目录单测与历史调用方语义一致）
  if (electronTargets.length === 0) {
    const optionalSet = new Set(manifestOptionalApis)
    let fallbackMinAppVersion = manifestMinAppVersion
    for (const requirement of matchedRequirements) {
      if (optionalSet.has(requirement.api)) continue
      fallbackMinAppVersion = pickHigherAppVersion(
        fallbackMinAppVersion,
        resolveHighestVersionAcrossPlatforms(requirement.minAppVersion)
      )
    }
    for (const capability of requiredCapabilities) {
      const capSpec = Object.hasOwn(capabilityVersions, capability) ? capabilityVersions[capability] : null
      const capVersion = capSpec ? resolveHighestVersionAcrossPlatforms(capSpec) : '1.3.0.0'
      fallbackMinAppVersion = pickHigherAppVersion(fallbackMinAppVersion, capVersion)
    }
    return {
      targets: targetsByPlatform,
      targetEntries,
      minAppVersion: fallbackMinAppVersion,
      apis,
      unsupported
    }
  }

  for (const target of electronTargets) {
    const platform = target.platform
    const targetOptionalApis = Array.isArray(target.optionalHostApis)
      ? target.optionalHostApis.filter((item) => typeof item === 'string')
      : []
    const optionalSet = new Set([...manifestOptionalApis, ...targetOptionalApis])

    let targetMinAppVersion = pickHigherAppVersion(manifestMinAppVersion, target.minAppVersion)
    const targetApis = []
    const targetCapabilities = []
    const targetUnsupportedApis = []

    for (const requirement of matchedRequirements) {
      if (optionalSet.has(requirement.api)) continue
      const platformVersion = resolvePlatformRequirementVersion(requirement.minAppVersion, platform)
      if (platformVersion === null) {
        targetUnsupportedApis.push(requirement.api)
        unsupported.push({ platform, targetId: target.id, api: requirement.api })
        continue
      }
      targetApis.push(requirement.api)
      targetMinAppVersion = pickHigherAppVersion(targetMinAppVersion, platformVersion)
    }

    for (const capability of requiredCapabilities) {
      if (Object.hasOwn(capabilityVersions, capability)) {
        const capVersion = resolvePlatformRequirementVersion(capabilityVersions[capability], platform)
        if (capVersion === null) {
          targetUnsupportedApis.push(capability)
          unsupported.push({ platform, targetId: target.id, api: capability, capability })
          continue
        }
        targetCapabilities.push(capability)
        targetMinAppVersion = pickHigherAppVersion(targetMinAppVersion, capVersion)
      } else {
        targetCapabilities.push(capability)
        targetMinAppVersion = pickHigherAppVersion(targetMinAppVersion, '1.3.0.0')
      }
    }

    const entry = {
      ...(typeof target.id === 'string' ? { id: target.id } : {}),
      platform,
      runtime: target.runtime,
      ...(typeof target.arch === 'string' ? { arch: target.arch } : {}),
      minAppVersion: targetMinAppVersion,
      apis: targetApis,
      capabilities: targetCapabilities,
      unsupportedApis: targetUnsupportedApis
    }
    targetEntries.push(entry)

    if (!targetsByPlatform[platform]) {
      targetsByPlatform[platform] = {
        minAppVersion: targetMinAppVersion,
        apis: [...targetApis],
        capabilities: [...targetCapabilities],
        unsupportedApis: [...targetUnsupportedApis]
      }
    } else {
      const existing = targetsByPlatform[platform]
      existing.minAppVersion = pickHigherAppVersion(existing.minAppVersion, targetMinAppVersion)
      mergeUnique(existing.apis, targetApis)
      mergeUnique(existing.capabilities, targetCapabilities)
      mergeUnique(existing.unsupportedApis, targetUnsupportedApis)
    }
  }

  // 顶层兼容兜底：仅当全部 electron target 均存在 minAppVersion 时取其中最小值，否则回退为 manifest.minAppVersion（避免旧客户端误拒无门槛平台）
  let minAppVersion = manifestMinAppVersion
  if (targetEntries.every((entry) => Boolean(entry.minAppVersion))) {
    let lowest
    for (const entry of targetEntries) {
      lowest = pickLowerAppVersion(lowest, entry.minAppVersion)
    }
    minAppVersion = lowest
  }

  return {
    targets: targetsByPlatform,
    targetEntries,
    minAppVersion,
    apis,
    unsupported
  }
}

/**
 * 计算插件要求的最低客户端版本（向后兼容入口）：
 * 基于 `resolvePluginTargetMinAppVersions` 返回顶层与分平台门槛明细。
 * @param {string} pluginDir
 * @param {object} [manifest]
 * @param {object} [options]
 * @returns {{ minAppVersion?: string, apis: string[], targets: Record<string, object>, targetEntries: Array<object>, unsupported: Array<object> }}
 */
export function resolvePluginMinAppVersion(pluginDir, manifest = {}, options = {}) {
  const resolved = resolvePluginTargetMinAppVersions(pluginDir, manifest, options)
  return {
    minAppVersion: resolved.minAppVersion,
    apis: resolved.apis,
    targets: resolved.targets,
    targetEntries: resolved.targetEntries,
    unsupported: resolved.unsupported
  }
}

/**
 * 格式化分平台最低宿主版本摘要（供 PR 校验报告与日志复用）：
 * - 双端版本不同返回 `Win ≥ X / Mac ≥ Y`（某端无门槛显示 `-`）；
 * - 双端相同或单端返回 `≥ X`；
 * - 无门槛返回 `-`。
 * @param {{ targets?: Record<string, { minAppVersion?: string }>, minAppVersion?: string }} result
 * @returns {string}
 */
export function formatTargetMinAppVersionsSummary(result) {
  const targets = result?.targets && typeof result.targets === 'object' ? result.targets : {}
  const hasWin = Object.hasOwn(targets, 'windows')
  const hasMac = Object.hasOwn(targets, 'macos')

  if (hasWin && hasMac) {
    const winVer = normalizeValidAppVersion(targets.windows?.minAppVersion)
    const macVer = normalizeValidAppVersion(targets.macos?.minAppVersion)
    if (!winVer && !macVer) return '-'
    if (winVer && macVer && compareAppVersion(winVer, macVer) === 0 && winVer === macVer) {
      return `≥ ${winVer}`
    }
    const winLabel = winVer ? `Win ≥ ${winVer}` : 'Win -'
    const macLabel = macVer ? `Mac ≥ ${macVer}` : 'Mac -'
    return `${winLabel} / ${macLabel}`
  }

  if (hasWin || hasMac) {
    const singleVer = normalizeValidAppVersion((hasWin ? targets.windows : targets.macos)?.minAppVersion)
    return singleVer ? `≥ ${singleVer}` : '-'
  }

  const fallbackVer = normalizeValidAppVersion(result?.minAppVersion)
  return fallbackVer ? `≥ ${fallbackVer}` : '-'
}
