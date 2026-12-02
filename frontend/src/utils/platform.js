/**
 * Platform detection and plugin targeting utilities for Frontend.
 */
import { getBundledPluginEntry } from './bundledPlugins.js'
import { t } from '@/i18n'

export function isMacOS() {
  if (typeof globalThis !== 'undefined' && globalThis.__ZTOOLS_PLATFORM_OVERRIDE__) {
    const ov = String(globalThis.__ZTOOLS_PLATFORM_OVERRIDE__).toLowerCase()
    return ov === 'darwin' || ov === 'macos' || ov === 'mac'
  }
  if (typeof navigator !== 'undefined') {
    if (navigator.userAgentData?.platform) {
      return navigator.userAgentData.platform.toLowerCase().includes('mac')
    }
    const platform = navigator.platform || ''
    const userAgent = navigator.userAgent || ''
    if (platform.toLowerCase().includes('mac') || userAgent.toLowerCase().includes('macintosh')) {
      return true
    }
  }
  return false
}

export function isWindows() {
  if (typeof globalThis !== 'undefined' && globalThis.__ZTOOLS_PLATFORM_OVERRIDE__) {
    const ov = String(globalThis.__ZTOOLS_PLATFORM_OVERRIDE__).toLowerCase()
    return ov === 'win32' || ov === 'windows' || ov === 'win'
  }
  if (typeof navigator !== 'undefined') {
    if (navigator.userAgentData?.platform) {
      return navigator.userAgentData.platform.toLowerCase().includes('win')
    }
    const platform = navigator.platform || ''
    const userAgent = navigator.userAgent || ''
    if (platform.toLowerCase().includes('win') || userAgent.toLowerCase().includes('windows')) {
      return true
    }
  }
  return false
}

const ARCH_ALIASES = Object.freeze({
  x64: 'x64',
  amd64: 'x64',
  x86_64: 'x64',
  arm64: 'arm64',
  aarch64: 'arm64',
  ia32: 'ia32',
  x86: 'ia32',
  universal: 'universal'
})

function normalizeArch(raw) {
  if (typeof raw !== 'string') return undefined
  const key = raw.trim().toLowerCase()
  return key && Object.hasOwn(ARCH_ALIASES, key) ? ARCH_ALIASES[key] : undefined
}

/**
 * 获取当前宿主平台标准名（'windows' | 'macos'）
 * @returns {'windows' | 'macos'}
 */
export function getCurrentPlatform() {
  return isMacOS() ? 'macos' : 'windows'
}

/**
 * 尽力获取当前宿主架构（'x64' | 'arm64' | 'ia32' | 'universal'），无法推断时返回 undefined
 * @returns {string | undefined}
 */
export function getCurrentArch() {
  if (typeof globalThis !== 'undefined' && globalThis.__ZTOOLS_ARCH_OVERRIDE__) {
    const overridden = normalizeArch(String(globalThis.__ZTOOLS_ARCH_OVERRIDE__))
    if (overridden) return overridden
  }
  if (typeof window !== 'undefined' && window.ztools) {
    const hostArch =
      normalizeArch(window.ztools.arch) ||
      normalizeArch(window.ztools.sys?.arch) ||
      normalizeArch(window.ztools.platform?.arch)
    if (hostArch) return hostArch
  }
  if (typeof navigator !== 'undefined' && navigator.userAgentData?.architecture) {
    const rawArch = String(navigator.userAgentData.architecture).trim().toLowerCase()
    const bitness = String(navigator.userAgentData.bitness || '').trim()
    if (rawArch === 'arm') return bitness === '32' ? undefined : 'arm64'
    if (rawArch === 'x86') return bitness === '32' ? 'ia32' : 'x64'
    const normalized = normalizeArch(rawArch)
    if (normalized) return normalized
  }
  return undefined
}

/**
 * Windows-exclusive plugins that must be hidden on macOS (Tier 4).
 */
export const WINDOWS_EXCLUSIVE_PLUGIN_IDS = new Set([
  // 实现完全依赖 Windows（运行对话框 / Windows 快捷方式 / winget）
  'windows-run',
  'windows-shortcuts',
  'winget'
])

/**
 * macOS-exclusive plugins that must be hidden on Windows.
 */
export const MACOS_EXCLUSIVE_PLUGIN_IDS = new Set([
  'homebrew',
  'apple-shortcuts'
])

/**
 * 在所有系统上都暂不可用、不展示的内置页面或依赖外部 Store 配置的扩展。
 */
export const UNAVAILABLE_PLUGIN_IDS = new Set([
  // 不是插件：客户端自身的设置、更新、推广页面
  'raycast-settings',
  'raycast-core',
  'raycast-wrapped',
  'trial-nudges',
  // 独立 Store 扩展（通过插件市场按需安装配置）
  'github',
  'obsidian',
  'currency-exchange'
])

/**
 * Check if a plugin is supported on the current platform.
 * @param {string|object} plugin - Plugin ID string or plugin object
 * @returns {boolean}
 */
const PLATFORM_ALIASES = Object.freeze({
  windows: 'windows', win: 'windows', win32: 'windows',
  macos: 'macos', mac: 'macos', darwin: 'macos', osx: 'macos'
})
const PLATFORM_ORDER = ['windows', 'macos']

/**
 * 插件声明支持的平台（'windows' / 'macos' 的子集）。
 * 以 plugin.json 的 targets 为准（只看 electron 运行时目标，与主进程安装校验一致）；仅在没有 targets 字段时兼容旧的 platforms 字符串数组。
 * 未声明时返回 null；声明了但没有可用的 electron 目标时返回 []。
 * @param {object} plugin
 * @returns {string[] | null}
 */
export function getPluginPlatforms(plugin) {
  if (!plugin || typeof plugin !== 'object') return null
  const found = new Set()
  let declared = false
  if (Object.hasOwn(plugin, 'targets')) {
    declared = true
    if (!Array.isArray(plugin.targets)) return []
    for (const target of plugin.targets) {
      if (!target || typeof target !== 'object' || target.runtime !== 'electron') continue
      const platform = PLATFORM_ALIASES[String(target.platform || '').trim().toLowerCase()]
      if (platform) found.add(platform)
    }
  } else if (Array.isArray(plugin.platforms) && plugin.platforms.length > 0) {
    declared = true
    for (const item of plugin.platforms) {
      const platform = PLATFORM_ALIASES[String(item || '').trim().toLowerCase()]
      if (platform) found.add(platform)
    }
  }
  if (!declared) return null
  return PLATFORM_ORDER.filter((p) => found.has(p))
}

/**
 * 按平台与架构优先级筛选当前平台的 electron target：
 * 精确匹配 currentArch > 'universal' > 'any' > 首个匹配项
 */
function selectPlatformElectronTarget(plugin, currentPlatform, currentArch) {
  if (!plugin || typeof plugin !== 'object' || !Array.isArray(plugin.targets)) {
    return null
  }
  const normalizedInputPlatform =
    typeof currentPlatform === 'string' && currentPlatform.trim()
      ? PLATFORM_ALIASES[currentPlatform.trim().toLowerCase()]
      : undefined
  const plat = normalizedInputPlatform || getCurrentPlatform()
  const arch = normalizeArch(currentArch) || getCurrentArch()

  const candidates = plugin.targets.filter((target) => {
    if (!target || typeof target !== 'object' || target.runtime !== 'electron') return false
    const targetPlatform = PLATFORM_ALIASES[String(target.platform || '').trim().toLowerCase()]
    return targetPlatform === plat
  })
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]

  if (arch) {
    const exactMatch = candidates.find((target) => normalizeArch(target.arch) === arch)
    if (exactMatch) return exactMatch
  }
  const universalMatch = candidates.find((target) => String(target.arch || '').trim().toLowerCase() === 'universal')
  if (universalMatch) return universalMatch
  const anyMatch = candidates.find((target) => String(target.arch || '').trim().toLowerCase() === 'any')
  if (anyMatch) return anyMatch
  return candidates[0]
}

/**
 * 解析当前平台生效的最低客户端版本号：
 * 优先取匹配的 electron target 声明的 minAppVersion，否则回退顶层 plugin.minAppVersion，无值返回 undefined。
 * @param {object} plugin
 * @param {'windows'|'macos'|string} [currentPlatform]
 * @param {string} [currentArch]
 * @returns {string | undefined}
 */
export function resolvePlatformMinAppVersion(plugin, currentPlatform, currentArch) {
  if (!plugin || typeof plugin !== 'object') return undefined
  const matchedTarget = selectPlatformElectronTarget(plugin, currentPlatform, currentArch)
  if (matchedTarget && typeof matchedTarget.minAppVersion === 'string') {
    const trimmed = matchedTarget.minAppVersion.trim()
    if (trimmed !== '') return trimmed
  }
  if (typeof plugin.minAppVersion === 'string') {
    const trimmed = plugin.minAppVersion.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

/**
 * 解析当前平台原始最低客户端版本值（保留空白或非字符串损坏值，供 checkCompat 执行 Fail-Closed 校验）。
 * @param {object} plugin
 * @param {'windows'|'macos'|string} [currentPlatform]
 * @param {string} [currentArch]
 * @returns {unknown}
 */
export function resolveRawPlatformMinAppVersion(plugin, currentPlatform, currentArch) {
  if (!plugin || typeof plugin !== 'object') return undefined
  const matchedTarget = selectPlatformElectronTarget(plugin, currentPlatform, currentArch)
  if (matchedTarget && Object.hasOwn(matchedTarget, 'minAppVersion')) {
    const rawTarget = matchedTarget.minAppVersion
    if (rawTarget !== undefined && rawTarget !== null && rawTarget !== '') {
      return rawTarget
    }
  }
  if (Object.hasOwn(plugin, 'minAppVersion')) {
    const rawTop = plugin.minAppVersion
    if (rawTop !== undefined && rawTop !== null && rawTop !== '') {
      return rawTop
    }
  }
  return undefined
}

/**
 * 平台标签文字：跨平台 / 仅 Windows / 仅 macOS；未声明时返回空字符串（不显示标签）
 * @param {object} plugin
 */
export function getPluginPlatformLabel(plugin) {
  const platforms = getPluginPlatforms(plugin)
  if (!platforms || platforms.length === 0) return ''
  if (platforms.length === PLATFORM_ORDER.length) return t('platform.crossPlatform')
  return platforms[0] === 'windows' ? t('platform.windowsOnly') : t('platform.macosOnly')
}

export function isPluginSupportedOnCurrentPlatform(plugin) {
  if (!plugin) return false
  const pluginId = typeof plugin === 'string'
    ? plugin
    : (plugin.pluginId || plugin.id || '')
  const normalizedId = String(pluginId).trim().toLowerCase()

  if (UNAVAILABLE_PLUGIN_IDS.has(normalizedId)) return false

  // On macOS, Tier 4 Windows-exclusive plugins are never supported
  if (isMacOS() && WINDOWS_EXCLUSIVE_PLUGIN_IDS.has(normalizedId)) {
    return false
  }

  // On Windows, macOS-exclusive plugins (Homebrew, Apple Shortcuts) are hidden
  if (isWindows() && MACOS_EXCLUSIVE_PLUGIN_IDS.has(normalizedId)) {
    return false
  }

  // 插件在 plugin.json（targets）里声明了支持的平台时，按声明判断当前系统能否运行；
  // 只有 ID、没带平台声明时（旧快捷方式、深链接、别名跳转），内置插件按随客户端打包的 plugin.json 判断
  const ownPlatforms = typeof plugin === 'object' ? getPluginPlatforms(plugin) : null
  const bundledEntry = ownPlatforms ? null : getBundledPluginEntry(normalizedId)
  const platforms = ownPlatforms || (bundledEntry ? getPluginPlatforms(bundledEntry) : null)
  if (platforms) {
    // 声明了目标、但没有任何可用的 electron 目标：哪个客户端都跑不了
    if (platforms.length === 0) return false
    if (isMacOS()) return platforms.includes('macos')
    if (isWindows()) return platforms.includes('windows')
    // 识别不出当前系统（如网页预览、测试环境）时不按平台过滤，交给主进程安装校验把关
    return true
  }

  return true
}

const MAC_SHORTCUT_SYMBOLS = Object.freeze({
  ctrl: '⌘',
  commandorcontrol: '⌘',
  cmd: '⌘',
  meta: '⌘',
  control: '⌃',
  alt: '⌥',
  option: '⌥',
  shift: '⇧',
  enter: '↵',
  escape: 'Esc',
  esc: 'Esc',
  plus: '+'
})

const DOUBLE_MODIFIER_KEYS = Object.freeze({
  doublectrl: { mac: '⌃', win: 'Ctrl' },
  doublecontrol: { mac: '⌃', win: 'Ctrl' },
  doublealt: { mac: '⌥', win: 'Alt' },
  doubleshift: { mac: '⇧', win: 'Shift' }
})

function formatDoubleModifierLabel(compact, mac) {
  const key = DOUBLE_MODIFIER_KEYS[compact][mac ? 'mac' : 'win']
  return t('platform.doubleTap', { key })
}

/**
 * 界面快捷键提示文案：内部统一用 Windows 写法（Ctrl / Alt），
 * macOS 上按系统习惯显示符号且不带加号，例如 Ctrl+K → ⌘K、Alt+Space → ⌥Space。
 * keymap 会把 ⌘ 归一化为 Ctrl，因此展示与实际触发保持一致。
 * @param {string} combo - 例如 'Ctrl+K'
 * @param {boolean} [mac] - 是否按 macOS 展示，默认自动检测
 */
export function shortcutLabel(combo, mac = isMacOS()) {
  if (typeof combo !== 'string' || !combo.trim()) return ''
  const compact = combo.replace(/[+\s]/g, '').toLowerCase()
  if (Object.hasOwn(DOUBLE_MODIFIER_KEYS, compact)) {
    return formatDoubleModifierLabel(compact, mac)
  }
  const tokens = combo.split('+').map((token) => token.trim()).filter(Boolean)
  if (!mac) {
    return tokens.map((token) => (token.toLowerCase() === 'plus' ? '+' : token)).join('+')
  }
  // 用 hasOwn 查表，避免 constructor / __proto__ 等键名命中原型属性
  return tokens
    .map((token) => {
      const key = token.toLowerCase()
      return Object.hasOwn(MAC_SHORTCUT_SYMBOLS, key) ? MAC_SHORTCUT_SYMBOLS[key] : token
    })
    .join('')
}

const KEY_NAMES = Object.freeze({
  // Electron 加速键写法（触发器里保存的快捷键可能是这种形式）
  commandorcontrol: { mac: '⌘', win: 'Ctrl' },
  cmdorctrl: { mac: '⌘', win: 'Ctrl' },
  control: { mac: '⌃', win: 'Ctrl' },
  option: { mac: '⌥', win: 'Alt' },
  meta: { mac: '⌘', win: 'Win' },
  super: { mac: '⌘', win: 'Win' },
  enter: { mac: '↵', win: 'Enter' },
  return: { mac: '↵', win: 'Enter' },
  escape: { mac: 'Esc', win: 'Esc' },
  esc: { mac: 'Esc', win: 'Esc' },
  space: { mac: 'Space', win: 'Space' },
  arrowup: { mac: '↑', win: '↑' },
  arrowdown: { mac: '↓', win: '↓' },
  arrowleft: { mac: '←', win: '←' },
  arrowright: { mac: '→', win: '→' },
  backspace: { mac: '⌫', win: 'Backspace' },
  delete: { mac: '⌦', win: 'Del' },
  tab: { mac: '⇥', win: 'Tab' },
  plus: { mac: '+', win: '+' }
})

/**
 * 把组合键拆成逐个键帽的展示文本（每个键单独一枚键帽，比「⌘K」挤在一起更易读）。
 * macOS：Ctrl+K → ['⌘', 'K']；Windows：Ctrl+K → ['Ctrl', 'K']。
 * @param {string} combo - 内部统一写法，如 'Ctrl+Shift+O'、'Enter'、'Escape'
 * @param {boolean} [mac] - 是否按 macOS 展示，默认自动检测
 * @returns {string[]}
 */
export function shortcutKeys(combo, mac = isMacOS()) {
  if (typeof combo !== 'string' || !combo.trim()) return []
  const compact = combo.replace(/[+\s]/g, '').toLowerCase()
  if (Object.hasOwn(DOUBLE_MODIFIER_KEYS, compact)) {
    return [formatDoubleModifierLabel(compact, mac)]
  }
  return combo.split('+').map((token) => token.trim()).filter(Boolean).map((token) => {
    const key = token.toLowerCase()
    if (Object.hasOwn(KEY_NAMES, key)) return KEY_NAMES[key][mac ? 'mac' : 'win']
    if (mac && Object.hasOwn(MAC_SHORTCUT_SYMBOLS, key)) return MAC_SHORTCUT_SYMBOLS[key]
    return token.length === 1 ? token.toUpperCase() : token
  })
}

/** 单字符的系统符号键（⌘ ⌥ ⇧ ⌃ ↵ 等），渲染时字号略大以保证清晰 */
export function isSymbolKey(label) {
  return typeof label === 'string' && /^[⌘⌥⇧⌃↵⌫⌦⇥↑↓←→]$/.test(label)
}
