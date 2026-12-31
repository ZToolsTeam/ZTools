import { describe, it, expect } from 'vitest'
import { ref } from 'vue'
import {
  QUICK_LAUNCH_SECTION_IDS,
  QUICK_LAUNCH_COLUMNS,
  classifyPinnedItemSection,
  computeSectionLayoutState,
  computeQuickLaunchWindowHeight,
  useQuickLaunchSections
} from '../useQuickLaunchSections.js'

describe('useQuickLaunchSections 三栏分类器、状态机与高度预算', () => {
  it('导出固定三栏 ID 顺序与 8 列常量', () => {
    expect(QUICK_LAUNCH_SECTION_IDS).toEqual(['custom', 'plugins', 'actions'])
    expect(QUICK_LAUNCH_COLUMNS).toBe(8)
  })

  it('classifyPinnedItemSection 实现互斥完备分类及失效项兜底', () => {
    // 栏 1：自定义程序 / 文件 / 文件夹 / 系统工具
    expect(classifyPinnedItemSection({ pinEntry: { kind: 'file', path: 'C:\\a.exe' }, type: 'file', isApplication: true })).toBe('custom')
    expect(classifyPinnedItemSection({ pinEntry: { kind: 'file', path: 'C:\\docs' }, type: 'file', isDir: true })).toBe('custom')
    expect(classifyPinnedItemSection({ pinEntry: { kind: 'system-tool', toolId: 'calc' }, type: 'system-tool' })).toBe('custom')
    // 无 pinEntry 时按 type 回退
    expect(classifyPinnedItemSection({ type: 'file', path: '/tmp/a.txt' })).toBe('custom')
    expect(classifyPinnedItemSection({ type: 'system-tool', id: 'cmd' })).toBe('custom')

    // 栏 3：极速动作（mode === 'no-view' 的 plugin 或 plugin-feature）
    expect(classifyPinnedItemSection({ pinEntry: { kind: 'plugin', pluginId: 'quick-clean' }, type: 'plugin', mode: 'no-view' })).toBe('actions')
    expect(classifyPinnedItemSection({ pinEntry: { kind: 'plugin-feature', pluginId: 'screenshot', featureCode: 'region' }, type: 'plugin-feature', mode: 'no-view' })).toBe('actions')
    expect(classifyPinnedItemSection({ type: 'plugin-feature', mode: 'no-view' })).toBe('actions')

    // 栏 2：有界面插件、有界面子命令、内置指令、失效无 mode 元数据的 plugin-feature 兜底
    expect(classifyPinnedItemSection({ pinEntry: { kind: 'plugin', pluginId: 'json-fmt' }, type: 'plugin', mode: 'view' })).toBe('plugins')
    expect(classifyPinnedItemSection({ pinEntry: { kind: 'plugin-feature', pluginId: 'qr', featureCode: 'wifi' }, type: 'plugin-feature', mode: 'view' })).toBe('plugins')
    expect(classifyPinnedItemSection({ pinEntry: { kind: 'plugin-feature', pluginId: 'removed', featureCode: 'x' }, type: 'plugin-feature', available: false })).toBe('plugins')
    expect(classifyPinnedItemSection({ pinEntry: { kind: 'builtin', commandKey: 'system-settings' }, type: 'builtin-command' })).toBe('plugins')
    expect(classifyPinnedItemSection(null)).toBe('plugins')
  })

  it('computeSectionLayoutState 严格满足 N=0/1/7/8/9/16/17 临界状态机', () => {
    expect(computeSectionLayoutState(0)).toEqual({
      rows: 1,
      empty: true,
      showInlineAdd: false,
      showHeaderAdd: false,
      scrollable: false
    })
    expect(computeSectionLayoutState(1)).toEqual({
      rows: 1,
      empty: false,
      showInlineAdd: true,
      showHeaderAdd: false,
      scrollable: false
    })
    expect(computeSectionLayoutState(7)).toEqual({
      rows: 1,
      empty: false,
      showInlineAdd: true,
      showHeaderAdd: false,
      scrollable: false
    })
    expect(computeSectionLayoutState(8)).toEqual({
      rows: 1,
      empty: false,
      showInlineAdd: false,
      showHeaderAdd: true,
      scrollable: false
    })
    expect(computeSectionLayoutState(9)).toEqual({
      rows: 2,
      empty: false,
      showInlineAdd: false,
      showHeaderAdd: true,
      scrollable: false
    })
    expect(computeSectionLayoutState(16)).toEqual({
      rows: 2,
      empty: false,
      showInlineAdd: false,
      showHeaderAdd: true,
      scrollable: false
    })
    expect(computeSectionLayoutState(17)).toEqual({
      rows: 2,
      empty: false,
      showInlineAdd: false,
      showHeaderAdd: true,
      scrollable: true
    })
  })

  it('computeQuickLaunchWindowHeight 精确产出 409 / 473 / 537 / 601 四档高度', () => {
    expect(computeQuickLaunchWindowHeight([{ rows: 1 }, { rows: 1 }, { rows: 1 }])).toBe(409)
    expect(computeQuickLaunchWindowHeight([{ rows: 2 }, { rows: 1 }, { rows: 1 }])).toBe(473)
    expect(computeQuickLaunchWindowHeight([{ rows: 2 }, { rows: 2 }, { rows: 1 }])).toBe(537)
    expect(computeQuickLaunchWindowHeight([{ rows: 2 }, { rows: 2 }, { rows: 2 }])).toBe(601)
  })

  it('useQuickLaunchSections 生成连续扁平导航索引、目标高度与分栏反查', () => {
    const pinnedRef = ref([
      { pinKey: 'plugin:json', type: 'plugin', pinEntry: { kind: 'plugin', pluginId: 'json' }, mode: 'view', name: 'JSON' },
      { pinKey: 'file:c:\\app.exe', type: 'file', pinEntry: { kind: 'file', path: 'C:\\app.exe' }, isApplication: true, name: 'App' },
      { pinKey: 'plugin-feature:shot:region', type: 'plugin-feature', pinEntry: { kind: 'plugin-feature', pluginId: 'shot', featureCode: 'region' }, mode: 'no-view', name: '截图' },
      { pinKey: 'system-tool:calc', type: 'system-tool', pinEntry: { kind: 'system-tool', toolId: 'calc' }, name: '计算器' },
      { pinKey: 'builtin:system-settings', type: 'builtin-command', pinEntry: { kind: 'builtin', commandKey: 'system-settings' }, name: '设置' }
    ])

    const { sections, flatNavItems, targetWindowHeight, getSectionForNavIndex, getSectionItemKeys } =
      useQuickLaunchSections(pinnedRef)

    expect(sections.value.map((s) => [s.id, s.count, s.navStartIndex, s.navEndIndex])).toEqual([
      ['custom', 2, 0, 1],
      ['plugins', 2, 2, 3],
      ['actions', 1, 4, 4]
    ])
    expect(flatNavItems.value.map((it) => [it.navIndex, it.sectionId, it.pinKey])).toEqual([
      [0, 'custom', 'file:c:\\app.exe'],
      [1, 'custom', 'system-tool:calc'],
      [2, 'plugins', 'plugin:json'],
      [3, 'plugins', 'builtin:system-settings'],
      [4, 'actions', 'plugin-feature:shot:region']
    ])
    expect(targetWindowHeight.value).toBe(409)
    expect(getSectionForNavIndex(1)?.id).toBe('custom')
    expect(getSectionForNavIndex(3)?.id).toBe('plugins')
    expect(getSectionForNavIndex(4)?.id).toBe('actions')
    expect(getSectionForNavIndex(99)).toBeNull()
    expect(getSectionItemKeys('custom')).toEqual(['file:c:\\app.exe', 'system-tool:calc'])

    // 当 plugins 增至 9 项时，目标窗口高度跃升至 473
    const ninePlugins = Array.from({ length: 9 }, (_, i) => ({
      pinKey: `plugin:p${i}`,
      type: 'plugin',
      pinEntry: { kind: 'plugin', pluginId: `p${i}` },
      name: `P${i}`
    }))
    pinnedRef.value = ninePlugins
    expect(sections.value.find((s) => s.id === 'custom')?.empty).toBe(true)
    expect(sections.value.find((s) => s.id === 'custom')?.navStartIndex).toBe(-1)
    expect(sections.value.find((s) => s.id === 'plugins')?.rows).toBe(2)
    expect(targetWindowHeight.value).toBe(473)
  })

  it('支持通过 enabledSectionIds 动态过滤固定模式下的三块区域并重算导航索引与窗高', () => {
    const pinnedRef = ref([
      { pinKey: 'file:c:\\app.exe', type: 'file', pinEntry: { kind: 'file', path: 'C:\\app.exe' }, isApplication: true, name: 'App' },
      { pinKey: 'plugin:json', type: 'plugin', pinEntry: { kind: 'plugin', pluginId: 'json' }, mode: 'view', name: 'JSON' },
      { pinKey: 'plugin-feature:shot:region', type: 'plugin-feature', pinEntry: { kind: 'plugin-feature', pluginId: 'shot', featureCode: 'region' }, mode: 'no-view', name: '截图' }
    ])
    const enabledRef = ref(['plugins', 'actions'])
    const { sections, flatNavItems, targetWindowHeight } = useQuickLaunchSections(pinnedRef, {
      enabledSectionIds: enabledRef
    })

    expect(sections.value.map((s) => s.id)).toEqual(['plugins', 'actions'])
    expect(flatNavItems.value.map((it) => [it.navIndex, it.sectionId])).toEqual([
      [0, 'plugins'],
      [1, 'actions']
    ])
    // 2 个单行分栏高度：103 + 204 = 307
    expect(targetWindowHeight.value).toBe(307)

    // 全部关闭时返回空分栏与空导航列表
    enabledRef.value = []
    expect(sections.value).toEqual([])
    expect(flatNavItems.value).toEqual([])
  })
})
