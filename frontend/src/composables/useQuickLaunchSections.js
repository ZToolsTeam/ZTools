/**
 * 悬浮条空输入三栏快捷启动核心状态机与分类器
 *
 * 单点收口：
 * 1. 三栏互斥完备分类（custom / plugins / actions）；
 * 2. 单栏「最少 1 行、最多 2 行」状态机（cols = 8）；
 * 3. 动态窗高预算（409 / 473 / 537 / 601）；
 * 4. 跨栏扁平视觉导航索引映射。
 */

import { computed, unref } from 'vue'
import { resolvePinKey } from '@/composables/useCommandSearch'

export const QUICK_LAUNCH_SECTION_IDS = Object.freeze(['custom', 'plugins', 'actions'])
export const QUICK_LAUNCH_COLUMNS = 6

/** 窗口固定骨架高度（搜索栏 60px + 发丝线 1px + 底栏 42px） */
export const QUICK_LAUNCH_SHELL_CHROME_HEIGHT = 103
/** 单行分栏高度估算（标题行 + 上下内边距 + 58px 网格） */
export const QUICK_LAUNCH_SINGLE_ROW_SECTION_HEIGHT = 102
/** 双行分栏高度估算（标题行 + 上下内边距 + 122px 网格） */
export const QUICK_LAUNCH_TWO_ROW_SECTION_HEIGHT = 166

/**
 * 互斥完备地将已固定条目归入三栏之一：
 * - custom：file（程序/文件/文件夹）或 system-tool（系统原生工具）
 * - actions：mode === 'no-view' 的 plugin 或 plugin-feature
 * - plugins：其余 plugin、plugin-feature（含失效缺少 mode 元数据的兜底项）、builtin
 */
export function classifyPinnedItemSection(item) {
  if (!item || typeof item !== 'object') return 'plugins'
  const entryKind = item.pinEntry?.kind || item.entry?.kind || ''
  const itemType = item.type || ''

  if (
    entryKind === 'file' ||
    entryKind === 'system-tool' ||
    (!entryKind && (itemType === 'file' || itemType === 'system-tool'))
  ) {
    return 'custom'
  }

  const isPluginOrFeature =
    entryKind === 'plugin' ||
    entryKind === 'plugin-feature' ||
    (!entryKind && (itemType === 'plugin' || itemType === 'plugin-feature'))

  if (item.mode === 'no-view' && isPluginOrFeature) {
    return 'actions'
  }

  return 'plugins'
}

/**
 * 单栏「最少 1 行、最多 2 行」布局状态机（纯函数）
 */
export function computeSectionLayoutState(count, cols = QUICK_LAUNCH_COLUMNS) {
  const n = Math.max(0, Math.floor(Number(count) || 0))
  const c = Math.max(1, Math.floor(Number(cols) || QUICK_LAUNCH_COLUMNS))

  if (n === 0) {
    return {
      rows: 1,
      empty: true,
      showInlineAdd: false,
      showHeaderAdd: false,
      scrollable: false
    }
  }
  if (n < c) {
    return {
      rows: 1,
      empty: false,
      showInlineAdd: true,
      showHeaderAdd: false,
      scrollable: false
    }
  }
  if (n === c) {
    return {
      rows: 1,
      empty: false,
      showInlineAdd: false,
      showHeaderAdd: true,
      scrollable: false
    }
  }
  if (n <= c * 2) {
    return {
      rows: 2,
      empty: false,
      showInlineAdd: false,
      showHeaderAdd: true,
      scrollable: false
    }
  }
  return {
    rows: 2,
    empty: false,
    showInlineAdd: false,
    showHeaderAdd: true,
    scrollable: true
  }
}

/**
 * 按开启区块数与行数计算空输入悬浮条目标窗口高度：
 * - 1 个区块固定保底 316px（杜绝单行 205px 过矮及弹窗压扁）
 * - 2 个区块固定保底 344px（单行无多余滚动条）
 * - 3 个区块固定保底 448px（内容超出时按行撑高，上限 540px）
 */
export function computeQuickLaunchWindowHeight(sections) {
  const list = Array.isArray(sections) ? sections : []
  const sectionsHeight = list.reduce(
    (sum, section) => sum + (section?.rows === 2 ? QUICK_LAUNCH_TWO_ROW_SECTION_HEIGHT : QUICK_LAUNCH_SINGLE_ROW_SECTION_HEIGHT),
    0
  )
  const natural = QUICK_LAUNCH_SHELL_CHROME_HEIGHT + sectionsHeight
  const count = list.length
  const baseByCount = count <= 1 ? 316 : (count === 2 ? 344 : 448)
  return Math.min(540, Math.max(baseByCount, natural))
}

/**
 * 三栏快捷启动组合式函数
 * @param {import('vue').Ref<Array<object>> | import('vue').ComputedRef<Array<object>> | Array<object>} pinnedItemsRef
 * @param {{ columns?: number, enabledSectionIds?: import('vue').Ref<string[]> | import('vue').ComputedRef<string[]> | string[] }} [options]
 */
export function useQuickLaunchSections(pinnedItemsRef, options = {}) {
  const columns = Math.max(1, Math.floor(Number(options.columns) || QUICK_LAUNCH_COLUMNS))

  const activeSectionIds = computed(() => {
    if (options.enabledSectionIds === undefined) return QUICK_LAUNCH_SECTION_IDS
    const raw = unref(options.enabledSectionIds)
    if (!Array.isArray(raw)) return QUICK_LAUNCH_SECTION_IDS
    const allowed = new Set(raw)
    return QUICK_LAUNCH_SECTION_IDS.filter((id) => allowed.has(id))
  })

  const grouped = computed(() => {
    const source = unref(pinnedItemsRef)
    const list = Array.isArray(source) ? source : []
    const buckets = {
      custom: [],
      plugins: [],
      actions: []
    }
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const sectionId = classifyPinnedItemSection(item)
      buckets[sectionId].push(item)
    }
    return buckets
  })

  const sectionBundle = computed(() => {
    const buckets = grouped.value
    const sections = []
    const flatNavItems = []
    let cursor = 0

    for (const id of activeSectionIds.value) {
      const rawItems = buckets[id] || []
      const count = rawItems.length
      const layout = computeSectionLayoutState(count, columns)
      const navStartIndex = count > 0 ? cursor : -1
      const itemsWithNav = rawItems.map((item) => {
        const navIndex = cursor++
        const wrapped = {
          ...item,
          navIndex,
          sectionId: id
        }
        flatNavItems.push(wrapped)
        return wrapped
      })
      const navEndIndex = count > 0 ? cursor - 1 : -1

      sections.push({
        id,
        items: itemsWithNav,
        count,
        ...layout,
        navStartIndex,
        navEndIndex
      })
    }

    return { sections, flatNavItems }
  })

  const sections = computed(() => sectionBundle.value.sections)
  const flatNavItems = computed(() => sectionBundle.value.flatNavItems)
  const targetWindowHeight = computed(() => computeQuickLaunchWindowHeight(sections.value))

  function getSectionForNavIndex(navIndex) {
    const idx = Number(navIndex)
    if (!Number.isInteger(idx) || idx < 0) return null
    for (const section of sections.value) {
      if (section.count > 0 && idx >= section.navStartIndex && idx <= section.navEndIndex) {
        return section
      }
    }
    return null
  }

  function getSectionItemKeys(sectionId) {
    const section = sections.value.find((s) => s.id === sectionId)
    if (!section) return []
    return section.items
      .map((item) => item.pinKey || resolvePinKey(item))
      .filter(Boolean)
  }

  return {
    sections,
    flatNavItems,
    targetWindowHeight,
    getSectionForNavIndex,
    getSectionItemKeys
  }
}
