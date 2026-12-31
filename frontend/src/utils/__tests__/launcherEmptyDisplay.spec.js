import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  LAUNCHER_EMPTY_MODES,
  LAUNCHER_EMPTY_SECTION_IDS,
  LAUNCHER_EMPTY_DISPLAY_CONFIG_KEY,
  LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY,
  createDefaultLauncherEmptyDisplay,
  normalizeLauncherEmptyDisplay,
  getEnabledQuickLaunchSectionIds,
  resolveEffectiveLauncherEmptyMode,
  launcherEmptyDisplayState,
  refreshLauncherEmptyDisplay,
  saveLauncherEmptyDisplay,
  _resetLauncherEmptyDisplayForTesting
} from '../launcherEmptyDisplay'

describe('launcherEmptyDisplay 悬浮条空态展示配置单一信源', () => {
  beforeEach(() => {
    localStorage.clear()
    _resetLauncherEmptyDisplayForTesting()
  })

  afterEach(() => {
    delete window.ztools
    localStorage.clear()
    _resetLauncherEmptyDisplayForTesting()
    vi.restoreAllMocks()
  })

  it('默认配置为固定面板且三块区域全开', () => {
    expect(createDefaultLauncherEmptyDisplay()).toEqual({
      mode: LAUNCHER_EMPTY_MODES.PINNED,
      sections: { custom: true, plugins: true, actions: true }
    })
    expect(getEnabledQuickLaunchSectionIds(launcherEmptyDisplayState)).toEqual(['custom', 'plugins', 'actions'])
    expect(resolveEffectiveLauncherEmptyMode(launcherEmptyDisplayState)).toBe(LAUNCHER_EMPTY_MODES.PINNED)
  })

  it('[破坏性] 非法 JSON、非法 mode、非布尔 section 与原型污染字段均安全归一化回退', () => {
    for (const bad of [null, undefined, '', '   ', '{invalid', '[]', 123, []]) {
      expect(normalizeLauncherEmptyDisplay(bad)).toEqual(createDefaultLauncherEmptyDisplay())
    }
    const polluted = JSON.parse('{"mode":"__proto__","sections":{"custom":"yes","plugins":false,"actions":null,"__proto__":{"polluted":true}}}')
    const normalized = normalizeLauncherEmptyDisplay(polluted)
    expect(normalized).toEqual({
      mode: LAUNCHER_EMPTY_MODES.PINNED,
      sections: { custom: true, plugins: false, actions: true }
    })
    expect(({}).polluted).toBeUndefined()
  })

  it('固定模式下三块区域全关时，resolveEffectiveLauncherEmptyMode 等效回落为 none（仅悬浮条）', () => {
    const allOff = { mode: LAUNCHER_EMPTY_MODES.PINNED, sections: { custom: false, plugins: false, actions: false } }
    expect(getEnabledQuickLaunchSectionIds(allOff)).toEqual([])
    expect(resolveEffectiveLauncherEmptyMode(allOff)).toBe(LAUNCHER_EMPTY_MODES.NONE)

    const onlyPlugins = { mode: LAUNCHER_EMPTY_MODES.PINNED, sections: { custom: false, plugins: true, actions: false } }
    expect(getEnabledQuickLaunchSectionIds(onlyPlugins)).toEqual(['plugins'])
    expect(resolveEffectiveLauncherEmptyMode(onlyPlugins)).toBe(LAUNCHER_EMPTY_MODES.PINNED)

    expect(resolveEffectiveLauncherEmptyMode({ mode: LAUNCHER_EMPTY_MODES.RECENT })).toBe(LAUNCHER_EMPTY_MODES.RECENT)
    expect(resolveEffectiveLauncherEmptyMode({ mode: LAUNCHER_EMPTY_MODES.NONE })).toBe(LAUNCHER_EMPTY_MODES.NONE)
  })

  it('saveLauncherEmptyDisplay 同步更新状态、localStorage 与 user_settings.json；落盘失败时回滚', async () => {
    const setMock = vi.fn().mockResolvedValue(true)
    window.ztools = { config: { get: vi.fn(), set: setMock } }

    await saveLauncherEmptyDisplay({ mode: LAUNCHER_EMPTY_MODES.RECENT })
    expect(launcherEmptyDisplayState.mode).toBe(LAUNCHER_EMPTY_MODES.RECENT)
    expect(setMock).toHaveBeenCalledWith(
      LAUNCHER_EMPTY_DISPLAY_CONFIG_KEY,
      JSON.stringify({ mode: 'recent', sections: { custom: true, plugins: true, actions: true } }),
      true,
      'user_settings.json'
    )
    expect(JSON.parse(localStorage.getItem(LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY))).toEqual({
      mode: 'recent',
      sections: { custom: true, plugins: true, actions: true }
    })

    // 写入失败时回滚到 recent
    setMock.mockRejectedValueOnce(new Error('disk full'))
    await expect(saveLauncherEmptyDisplay({ mode: LAUNCHER_EMPTY_MODES.NONE })).rejects.toThrow('disk full')
    expect(launcherEmptyDisplayState.mode).toBe(LAUNCHER_EMPTY_MODES.RECENT)
    expect(JSON.parse(localStorage.getItem(LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY)).mode).toBe('recent')
  })

  it('refreshLauncherEmptyDisplay 以宿主 user_settings.json 为权威信源，并响应跨窗口 storage 事件', async () => {
    const getMock = vi.fn().mockResolvedValue(JSON.stringify({
      mode: 'pinned',
      sections: { custom: false, plugins: true, actions: false }
    }))
    window.ztools = { config: { get: getMock, set: vi.fn() } }

    await refreshLauncherEmptyDisplay()
    expect(launcherEmptyDisplayState.mode).toBe('pinned')
    expect(launcherEmptyDisplayState.sections).toEqual({ custom: false, plugins: true, actions: false })

    // 模拟另一个窗口修改 localStorage 触发 storage 事件
    localStorage.setItem(LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY, JSON.stringify({
      mode: 'none',
      sections: { custom: false, plugins: true, actions: false }
    }))
    window.dispatchEvent(new StorageEvent('storage', { key: LAUNCHER_EMPTY_DISPLAY_STORAGE_KEY }))
    expect(launcherEmptyDisplayState.mode).toBe('none')
    expect(LAUNCHER_EMPTY_SECTION_IDS).toEqual(['custom', 'plugins', 'actions'])
  })
})
