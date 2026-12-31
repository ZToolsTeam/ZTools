/**
 * 悬浮条无搜索词展示偏好（单一信源）
 *
 * 支持三种空输入形态：
 * - pinned：固定面板模式，可按区域分别开关（custom / plugins / actions）；三块全关时等效仅显示悬浮条
 * - recent：最近搜索/使用模式（展示旧逻辑的最近使用列表）
 * - none：仅显示悬浮条（无下拉内容区，键入搜索词时自动展开）
 *
 * 持久化存储在 user_settings.json 的 `ui.launcher_empty_display`，并以 localStorage 做同源双窗口实时同步。
 */

import { reactive, readonly } from 'vue'

export const LAUNCHER_EMPTY_MODES = Object.freeze({
  PINNED: 'pinned',
  RECENT: 'recent',
  NONE: 'none'
})

export const LAUNCHER_EMPTY_SECTION_IDS = Object.freeze(['custom', 'plugins', 'actions'])

export const LAUNCHER_EMPTY_DISPLAY_CONFIG_KEY = 'ui.launcher_empty_display'
export const LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY = 'ztools_launcher_empty_display'

const VALID_MODES = new Set(Object.values(LAUNCHER_EMPTY_MODES))

export function createDefaultLauncherEmptyDisplay() {
  return {
    mode: LAUNCHER_EMPTY_MODES.PINNED,
    sections: {
      custom: true,
      plugins: true,
      actions: true
    }
  }
}

/**
 * 规范化任意外部输入（字符串或对象）为受控的悬浮条空态展示配置，防脏数据与原型污染。
 */
export function normalizeLauncherEmptyDisplay(raw) {
  const defaults = createDefaultLauncherEmptyDisplay()
  let parsed = raw
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim()
    if (!trimmed) return defaults
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return defaults
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return defaults
  }

  const rawMode = typeof parsed.mode === 'string' ? parsed.mode.trim() : ''
  const mode = VALID_MODES.has(rawMode) ? rawMode : defaults.mode

  const rawSections = parsed.sections && typeof parsed.sections === 'object' && !Array.isArray(parsed.sections)
    ? parsed.sections
    : {}

  const sections = {
    custom: Object.hasOwn(rawSections, 'custom') && typeof rawSections.custom === 'boolean'
      ? rawSections.custom
      : defaults.sections.custom,
    plugins: Object.hasOwn(rawSections, 'plugins') && typeof rawSections.plugins === 'boolean'
      ? rawSections.plugins
      : defaults.sections.plugins,
    actions: Object.hasOwn(rawSections, 'actions') && typeof rawSections.actions === 'boolean'
      ? rawSections.actions
      : defaults.sections.actions
  }

  return { mode, sections }
}

/**
 * 返回固定模式下已开启的展示区域 ID 列表（保持标准顺序）。
 */
export function getEnabledQuickLaunchSectionIds(config) {
  const normalized = normalizeLauncherEmptyDisplay(config)
  if (normalized.mode !== LAUNCHER_EMPTY_MODES.PINNED) return []
  return LAUNCHER_EMPTY_SECTION_IDS.filter((id) => normalized.sections[id])
}

/**
 * 解析最终生效的空态模式：若固定模式下三块区域全部关闭，则等效为仅显示悬浮条（none）。
 */
export function resolveEffectiveLauncherEmptyMode(config) {
  const normalized = normalizeLauncherEmptyDisplay(config)
  if (normalized.mode === LAUNCHER_EMPTY_MODES.RECENT) return LAUNCHER_EMPTY_MODES.RECENT
  if (normalized.mode === LAUNCHER_EMPTY_MODES.NONE) return LAUNCHER_EMPTY_MODES.NONE
  return getEnabledQuickLaunchSectionIds(normalized).length > 0
    ? LAUNCHER_EMPTY_MODES.PINNED
    : LAUNCHER_EMPTY_MODES.NONE
}

function readLocalStorageRaw() {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage.getItem(LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY)
  } catch {
    return null
  }
}

function writeLocalStorage(config) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY, JSON.stringify(config))
    }
  } catch (err) {
    console.warn('[launcherEmptyDisplay] 写入 localStorage 失败:', err)
  }
}

const initial = normalizeLauncherEmptyDisplay(readLocalStorageRaw())
const state = reactive({
  mode: initial.mode,
  sections: { ...initial.sections }
})

let storageListenerAttached = false

function applyState(next) {
  const normalized = normalizeLauncherEmptyDisplay(next)
  state.mode = normalized.mode
  state.sections.custom = normalized.sections.custom
  state.sections.plugins = normalized.sections.plugins
  state.sections.actions = normalized.sections.actions
  return normalized
}

function handleStorageEvent(event) {
  if (event.key !== null && event.key !== LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY) return
  applyState(readLocalStorageRaw())
}

function ensureStorageListener() {
  if (storageListenerAttached || typeof window === 'undefined') return
  window.addEventListener('storage', handleStorageEvent)
  storageListenerAttached = true
}

/**
 * 从本地缓存与宿主 user_settings.json 同步最新悬浮条空态展示配置（以宿主为权威信源）。
 */
export async function refreshLauncherEmptyDisplay() {
  ensureStorageListener()
  const cachedRaw = readLocalStorageRaw()
  if (cachedRaw !== null) {
    applyState(cachedRaw)
  }

  const getConfig = typeof window !== 'undefined' ? window.ztools?.config?.get : null
  if (typeof getConfig !== 'function') {
    return normalizeLauncherEmptyDisplay(state)
  }

  try {
    const raw = await getConfig(LAUNCHER_EMPTY_DISPLAY_CONFIG_KEY, '__UNSET__')
    if (raw !== '__UNSET__' && raw !== undefined && raw !== null && raw !== '') {
      const normalized = applyState(raw)
      writeLocalStorage(normalized)
      return normalized
    }
  } catch (err) {
    console.warn('[launcherEmptyDisplay] 读取宿主配置失败:', err)
  }
  return normalizeLauncherEmptyDisplay(state)
}

/**
 * 保存悬浮条空态展示配置：同时写入响应式状态、localStorage（触发跨窗口同步）与 user_settings.json。
 */
export async function saveLauncherEmptyDisplay(nextOrPatch) {
  ensureStorageListener()
  const previous = normalizeLauncherEmptyDisplay(state)
  const merged = nextOrPatch && typeof nextOrPatch === 'object'
    ? {
        mode: nextOrPatch.mode !== undefined ? nextOrPatch.mode : previous.mode,
        sections: nextOrPatch.sections && typeof nextOrPatch.sections === 'object'
          ? { ...previous.sections, ...nextOrPatch.sections }
          : { ...previous.sections }
      }
    : previous

  const normalized = applyState(merged)
  writeLocalStorage(normalized)

  const setConfig = typeof window !== 'undefined' ? window.ztools?.config?.set : null
  if (typeof setConfig === 'function') {
    try {
      await setConfig(
        LAUNCHER_EMPTY_DISPLAY_CONFIG_KEY,
        JSON.stringify(normalized),
        true,
        'user_settings.json'
      )
    } catch (err) {
      applyState(previous)
      writeLocalStorage(previous)
      throw err
    }
  }
  return normalized
}

/**
 * 重置模块状态（供单元测试清理）。
 */
export function _resetLauncherEmptyDisplayForTesting() {
  if (storageListenerAttached && typeof window !== 'undefined') {
    window.removeEventListener('storage', handleStorageEvent)
    storageListenerAttached = false
  }
  const defaults = createDefaultLauncherEmptyDisplay()
  applyState(defaults)
}

export const launcherEmptyDisplayState = readonly(state)
