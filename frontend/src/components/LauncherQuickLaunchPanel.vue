<template>
  <div
    ref="panelRootRef"
    class="launcher-ql-root custom-scrollbar"
    :class="{
      'is-single-roomy': sections.length === 1,
      'is-two-rows': sections.length === 1 && sections[0]?.rows === 2,
      'is-has-overlay': Boolean(pickerSectionId || customMenuOpen)
    }"
    :aria-label="t('launcher.quickLaunch.panelAria')"
    tabindex="-1"
  >
    <section
      v-for="section in sections"
      :key="section.id"
      class="launcher-ql-section"
      :class="{
        'is-drag-locked': drag.isSectionLocked(section.id),
        'is-file-drop-over': section.id === 'custom' && isFileDropOver
      }"
      :data-section-id="section.id"
      @dragenter="section.id === 'custom' && handleCustomDragEnter($event)"
      @dragover="section.id === 'custom' && handleCustomDragOver($event)"
      @dragleave="section.id === 'custom' && handleCustomDragLeave($event)"
      @drop="section.id === 'custom' && handleCustomDrop($event)"
    >
      <!-- 分栏标题行 -->
      <div class="launcher-ql-header">
        <div class="launcher-ql-header-left">
          <span class="launcher-ql-title">{{ t(`launcher.quickLaunch.sections.${section.id}`) }}</span>
          <span class="launcher-ql-count">{{ section.count }}</span>
        </div>

        <div class="launcher-ql-header-right">
          <span v-if="drag.isSectionLocked(section.id)" class="launcher-ql-lock-badge">
            <svg class="launcher-ql-svg-xs" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" stroke="currentColor" stroke-width="1.3" />
              <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
            </svg>
            {{ t('launcher.quickLaunch.dragLockedHint') }}
          </span>
          <template v-else>
            <span v-if="section.scrollable" class="launcher-ql-scroll-hint">
              {{ t('launcher.quickLaunch.scrollAllHint') }}
            </span>
            <button
              v-if="section.showHeaderAdd"
              type="button"
              class="launcher-ql-header-add"
              :data-testid="`ql-header-add-${section.id}`"
              @click.stop="handleSectionAddClick(section.id, $event)"
            >
              <svg class="launcher-ql-svg-xs" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
              </svg>
              <span>{{ t('launcher.quickLaunch.addHeader') }}</span>
            </button>
          </template>
        </div>
      </div>

      <!-- 栏 1 外部文件拖放高亮提示层 -->
      <div v-if="section.id === 'custom' && isFileDropOver" class="launcher-ql-drop-banner">
        {{ t('launcher.quickLaunch.dropHint') }}
      </div>

      <!-- 空态：保底 1 行 58px 虚线引导，不塌陷 -->
      <div
        v-if="section.empty"
        class="launcher-ql-empty-row"
        :data-testid="`ql-empty-${section.id}`"
      >
        <span class="launcher-ql-empty-text">{{ t(`launcher.quickLaunch.empty.${section.id}`) }}</span>
        <button
          type="button"
          class="launcher-ql-empty-btn"
          :data-testid="`ql-empty-add-${section.id}`"
          @click.stop="handleSectionAddClick(section.id, $event)"
        >
          <svg class="launcher-ql-svg-xs" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          </svg>
          <span>{{ t(`launcher.quickLaunch.emptyAction.${section.id}`) }}</span>
        </button>
      </div>

      <!-- 8 列磁贴网格 -->
      <div
        v-else
        :ref="(el) => setSectionGridRef(section.id, el)"
        class="launcher-ql-grid"
        :class="{
          'is-two-rows': section.rows === 2,
          'is-scrollable': section.scrollable
        }"
        :data-testid="`ql-grid-${section.id}`"
      >
        <div
          v-for="(item, idx) in getRenderedItems(section)"
          :key="item.pinKey || item.key || item.id || idx"
          class="launcher-ql-tile"
          :class="{
            'is-focused': focusedNavIndex === item.navIndex,
            'is-unavailable': item.available === false,
            'is-drag-source': drag.isDragging.value && drag.draggingPinKey.value === item.pinKey
          }"
          :data-nav-index="item.navIndex"
          :data-nav-group="section.id"
          :data-nav-cols="section.id === 'actions' ? 3 : columns"
          :data-pin-key="item.pinKey || ''"
          role="button"
          tabindex="-1"
          :title="resolveTileTooltip(item)"
          @pointerdown="handleTilePointerDown($event, section.id, item)"
          @click="handleTileClick(item)"
        >
          <button
            type="button"
            tabindex="-1"
            class="launcher-ql-unpin"
            :title="t('common.unpin')"
            :aria-label="t('common.unpin')"
            @click.stop="emit('unpin', item)"
          >
            <svg class="launcher-ql-svg-xxs" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M3 3l6 6M9 3L3 9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
            </svg>
          </button>

          <div class="launcher-ql-icon-box" :class="{ 'is-action-squircle': section.id === 'actions' }">
            <img
              v-if="section.id === 'custom' && usesNativeTileIcon(item) && isTileImageIcon(item.icon) && !failedTileIconKeys.has(tileIconKey(item, idx))"
              :src="item.icon"
              width="28"
              height="28"
              class="launcher-ql-app-icon"
              alt=""
              draggable="false"
              @error="markTileIconFailed(tileIconKey(item, idx))"
            />
            <img
              v-else-if="section.id === 'custom' && resolveCustomTileFileIcon(item)"
              :src="resolveCustomTileFileIcon(item)"
              width="28"
              height="28"
              class="launcher-ql-app-icon"
              alt=""
              draggable="false"
            />
            <RcSquircle
              v-else
              class="launcher-ql-squircle"
              :plugin-id="item.pluginId || item.id || ''"
              :glyph="resolveItemGlyph(item)"
              :fallback-glyph="resolveKeywordGlyph(item.name || item.title)"
              :src="!(section.id === 'custom' && usesNativeTileIcon(item)) && isTileImageIcon(item.icon) ? item.icon : ''"
              :size="24"
            />
            <!-- 栏 3 极速动作：右下角余烬橙闪电线性微标 -->
            <span v-if="section.id === 'actions'" class="launcher-ql-bolt-badge" aria-hidden="true">
              <svg class="launcher-ql-bolt-svg" viewBox="0 0 12 12" fill="none">
                <path d="M6.8 1.2L2.8 6.4h2.8L5.2 10.8l4-5.2H6.4l.4-4.4z" fill="currentColor" />
              </svg>
            </span>
          </div>

          <span class="launcher-ql-name">{{ formatLauncherTileName(item, section.id) }}</span>
          <span v-if="item.available === false" class="launcher-ql-unavailable-tag">{{ t('launcher.unavailableTag') }}</span>
        </div>

        <!-- 1 <= N <= 7：行尾紧跟 + 添加 虚线槽位 -->
        <button
          v-if="section.showInlineAdd"
          type="button"
          class="launcher-ql-inline-add"
          :data-testid="`ql-inline-add-${section.id}`"
          @click.stop="handleSectionAddClick(section.id, $event)"
        >
          <svg class="launcher-ql-svg-sm" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 3.5v9M3.5 8h9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          </svg>
          <span class="launcher-ql-inline-add-label">{{ t('launcher.quickLaunch.addTile') }}</span>
        </button>
      </div>
    </section>

    <!-- Windows 栏 1 轻菜单：添加程序或文件 / 添加文件夹 -->
    <div
      v-if="customMenuOpen"
      ref="customMenuRef"
      class="launcher-ql-custom-menu"
      :style="customMenuStyle"
      role="menu"
      data-testid="ql-custom-add-menu"
      @mousedown.stop
    >
      <button
        type="button"
        role="menuitem"
        class="launcher-ql-menu-item"
        data-testid="ql-custom-add-file"
        @click="pickCustomFiles('file')"
      >
        <svg class="launcher-ql-svg-sm" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4 2.5h5l3 3v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
          <path d="M9 2.5v3h3" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
        </svg>
        <span>{{ t('launcher.quickLaunch.customMenu.addFile') }}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        class="launcher-ql-menu-item"
        data-testid="ql-custom-add-folder"
        @click="pickCustomFiles('directory')"
      >
        <svg class="launcher-ql-svg-sm" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2.5 4.2a1 1 0 0 1 1-1h3l1.3 1.5h4.7a1 1 0 0 1 1 1v6.6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V4.2z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
        </svg>
        <span>{{ t('launcher.quickLaunch.customMenu.addFolder') }}</span>
      </button>
    </div>

    <!-- 栏 2 / 栏 3 轻量快捷选择浮层 -->
    <div
      v-if="pickerSectionId"
      class="launcher-ql-picker-backdrop"
      data-testid="ql-picker-overlay"
      @mousedown.stop
      @click.self="closeOverlays()"
    >
      <div
        class="launcher-ql-picker-card"
        role="dialog"
        aria-modal="true"
        :aria-label="pickerTitle"
        @keydown="handlePickerKeydown"
      >
        <div class="launcher-ql-picker-head">
          <span class="launcher-ql-picker-title">{{ pickerTitle }}</span>
          <button
            type="button"
            class="launcher-ql-picker-close"
            :aria-label="t('launcher.quickLaunch.picker.closeAria')"
            @click="closeOverlays()"
          >
            <svg class="launcher-ql-svg-sm" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
            </svg>
          </button>
        </div>

        <div class="launcher-ql-picker-search">
          <input
            ref="pickerInputRef"
            v-model="pickerQuery"
            type="text"
            class="launcher-ql-picker-input"
            :placeholder="pickerSectionId === 'plugins' ? t('launcher.quickLaunch.picker.pluginsSearchPlaceholder') : t('launcher.quickLaunch.picker.searchPlaceholder')"
            autocomplete="off"
            spellcheck="false"
            data-testid="ql-picker-input"
          />
        </div>

        <div class="launcher-ql-picker-list custom-scrollbar" data-testid="ql-picker-list">
          <div v-if="filteredPickerItems.length === 0" class="launcher-ql-picker-empty">
            <div>
              {{
                pickerSectionId === 'plugins'
                  ? (pickerQuery.trim() ? t('launcher.quickLaunch.picker.pluginsEmptySearch') : t('launcher.quickLaunch.picker.pluginsEmpty'))
                  : (pickerQuery.trim() ? t('launcher.quickLaunch.picker.emptySearch') : t('launcher.quickLaunch.picker.empty'))
              }}
            </div>
            <button
              v-if="pickerSectionId === 'plugins'"
              type="button"
              class="launcher-ql-picker-market-btn"
              data-testid="ql-picker-go-market-btn"
              @click="handleOpenMarket(pickerQuery.trim())"
            >
              {{
                pickerQuery.trim()
                  ? t('launcher.quickLaunch.picker.goMarketSearchBtn', { query: pickerQuery.trim() })
                  : t('launcher.quickLaunch.picker.goMarketBtn')
              }}
            </button>
          </div>
          <button
            v-for="(cand, cIdx) in filteredPickerItems"
            :key="cand.pinKey || cand.key || cIdx"
            type="button"
            class="launcher-ql-picker-row"
            :class="{ 'is-active': pickerActiveIndex === cIdx }"
            :data-testid="`ql-picker-item-${cIdx}`"
            @mouseenter="pickerActiveIndex = cIdx"
            @click="selectPickerCandidate(cand)"
          >
            <RcSquircle
              :plugin-id="cand.pluginId || cand.id || ''"
              :glyph="resolveItemGlyph(cand)"
              :fallback-glyph="resolveKeywordGlyph(cand.name || cand.title)"
              :src="isTileImageIcon(cand.icon) ? cand.icon : ''"
              :size="22"
            />
            <span class="launcher-ql-picker-row-main">
              <span class="launcher-ql-picker-row-name">{{ cand.name || cand.title }}</span>
              <span v-if="cand.description || cand.subtitle" class="launcher-ql-picker-row-desc">
                {{ cand.description || cand.subtitle }}
              </span>
            </span>
            <span v-if="cand.badge" class="launcher-ql-picker-row-badge">{{ cand.badge }}</span>
          </button>
        </div>
      </div>
    </div>

    <!-- 拖拽浮起卡（Ghost） -->
    <div
      v-if="drag.isDragging.value && drag.ghost.value"
      class="launcher-ql-ghost"
      :class="{ 'is-out-of-bounds': drag.ghost.value.outOfBounds }"
      :style="ghostStyle"
      aria-hidden="true"
      data-testid="ql-drag-ghost"
    >
      <div class="launcher-ql-icon-box" :class="{ 'is-action-squircle': drag.draggingSectionId.value === 'actions' }">
        <img
          v-if="drag.draggingSectionId.value === 'custom' && usesNativeTileIcon(drag.ghost.value.item) && isTileImageIcon(drag.ghost.value.item?.icon)"
          :src="drag.ghost.value.item.icon"
          width="24"
          height="24"
          class="launcher-ql-app-icon"
          alt=""
        />
        <RcSquircle
          v-else
          class="launcher-ql-squircle"
          :plugin-id="drag.ghost.value.item?.pluginId || drag.ghost.value.item?.id || ''"
          :glyph="resolveItemGlyph(drag.ghost.value.item)"
          :fallback-glyph="resolveKeywordGlyph(drag.ghost.value.item?.name || drag.ghost.value.item?.title)"
          :src="!(drag.draggingSectionId.value === 'custom' && usesNativeTileIcon(drag.ghost.value.item)) && isTileImageIcon(drag.ghost.value.item?.icon) ? drag.ghost.value.item.icon : ''"
          :size="24"
        />
      </div>
      <span class="launcher-ql-name">{{ drag.ghost.value.item?.name || drag.ghost.value.item?.title }}</span>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { RcSquircle } from '@/components/base'
import { resolveItemGlyph, resolveKeywordGlyph } from '@/utils/brandIcons'
import { resolveColoredFileTypeIcon } from '@/utils/fileTypeIcon'
import { canPinItem, isValidImageDataUrl, resolvePinKey } from '@/composables/useCommandSearch'
import { classifyPinnedItemSection, QUICK_LAUNCH_COLUMNS } from '@/composables/useQuickLaunchSections'
import { useSectionTileDrag } from '@/composables/useSectionTileDrag'
import { isMacOS } from '@/utils/platform'
import { useAppI18n } from '@/i18n'
import { resolveErrorMessage } from '@/utils/errorMessage'

const props = defineProps({
  sections: {
    type: Array,
    default: () => []
  },
  focusedNavIndex: {
    type: Number,
    default: -1
  },
  commandCandidates: {
    type: Array,
    default: () => []
  },
  columns: {
    type: Number,
    default: QUICK_LAUNCH_COLUMNS
  }
})

const emit = defineEmits([
  'execute',
  'unpin',
  'pin-candidate',
  'reorder-section',
  'apply-pinned-entries',
  'feedback',
  'overlay-change',
  'open-market'
])

const { t } = useAppI18n()

const panelRootRef = ref(null)
const customMenuRef = ref(null)
const pickerInputRef = ref(null)
const sectionGridEls = new Map()
const failedTileIconKeys = ref(new Set())

// 栏 1 外部文件拖入状态
const isFileDropOver = ref(false)
let fileDragDepth = 0

// Windows 栏 1 添加轻菜单状态
const customMenuOpen = ref(false)
const customMenuPos = ref({ top: 0, left: 0 })

// 栏 2 / 栏 3 轻量快捷选择浮层状态
const pickerSectionId = ref('')
const pickerQuery = ref('')
const pickerActiveIndex = ref(0)

const hasOpenOverlay = computed(() => Boolean(customMenuOpen.value || pickerSectionId.value))

watch(hasOpenOverlay, (open) => {
  emit('overlay-change', open)
})

function setSectionGridRef(sectionId, el) {
  if (el) sectionGridEls.set(sectionId, el)
  else sectionGridEls.delete(sectionId)
}

function findSection(sectionId) {
  return (props.sections || []).find((s) => s.id === sectionId) || null
}

const drag = useSectionTileDrag({
  getSectionKeys: (sectionId) => {
    const sec = findSection(sectionId)
    if (!sec) return []
    return (sec.items || []).map((item) => item.pinKey || resolvePinKey(item)).filter(Boolean)
  },
  getSectionGridEl: (sectionId) => sectionGridEls.get(sectionId) || null,
  isSectionScrollable: (sectionId) => Boolean(findSection(sectionId)?.scrollable),
  onCommit: ({ sectionId, initialKeys, nextKeys }) => {
    emit('reorder-section', { sectionId, initialKeys, nextKeys })
  }
})

const ghostStyle = computed(() => {
  const g = drag.ghost.value
  if (!g) return {}
  return {
    transform: `translate3d(${Math.round(g.x)}px, ${Math.round(g.y)}px, 0)`,
    width: `${Math.round(g.width)}px`,
    height: `${Math.round(g.height)}px`
  }
})

const customMenuStyle = computed(() => ({
  top: `${Math.round(customMenuPos.value.top)}px`,
  left: `${Math.round(customMenuPos.value.left)}px`
}))

function getRenderedItems(section) {
  return drag.getOrderedItems(section.id, section.items)
}

function isTileImageIcon(icon) {
  if (typeof icon !== 'string' || !icon) return false
  if (/^(https?:|ztools:)/i.test(icon)) return true
  if (/^data:image\/svg\+xml;utf8,.+/i.test(icon)) return true
  return isValidImageDataUrl(icon)
}

function usesNativeTileIcon(item) {
  return Boolean(
    item?.isApplication ||
    item?.type === 'system-tool' ||
    (item?.type === 'file' && !item?.isDir && /\.(exe|lnk)$/i.test(String(item?.fileName || item?.name || item?.path || '')))
  )
}

function resolveCustomTileFileIcon(item) {
  if (!item || item.isApplication || item.type === 'system-tool') return ''
  const isLocalFile = item.type === 'file' || Boolean(item.isDir) || Boolean(item.path)
  if (!isLocalFile) return ''
  return resolveColoredFileTypeIcon(item.path || item.fileName || item.name || item.title || '', Boolean(item.isDir))
}

function displayWidth(text) {
  let w = 0
  for (const ch of text) {
    w += ch.charCodeAt(0) > 127 ? 2 : 1
  }
  return w
}

function formatLauncherTileName(item, sectionId) {
  const raw = String(item?.name || item?.title || '').trim()
  if (!raw || sectionId === 'actions') return raw
  // 极速动作横卡完整显示；自定义/插件 6 列宽卡仅对超长文件名做中段省略（保留前缀 + 核心末尾/扩展名）
  if (displayWidth(raw) <= 26) return raw
  const dot = raw.lastIndexOf('.')
  const hasExt = dot > 0 && raw.length - dot <= 8
  const ext = hasExt ? raw.slice(dot) : ''
  const stem = hasExt ? raw.slice(0, dot) : raw
  const sepIdx = Math.max(stem.lastIndexOf('_'), stem.lastIndexOf('-'))
  let tail = ''
  if (sepIdx > 4 && stem.length - sepIdx <= 8) {
    tail = stem.slice(sepIdx) + ext
  } else {
    tail = stem.slice(-Math.min(5, Math.floor(stem.length / 2))) + ext
  }
  const headBudget = Math.max(5, 22 - displayWidth(tail))
  let head = ''
  let w = 0
  for (const ch of stem) {
    const cw = ch.charCodeAt(0) > 127 ? 2 : 1
    if (w + cw > headBudget) break
    head += ch
    w += cw
  }
  if (head.length + tail.length - ext.length >= stem.length) return raw
  return `${head}…${tail}`
}

function resolveTileTooltip(item) {
  const name = String(item?.name || item?.title || '').trim()
  return item?.available === false ? t('launcher.unavailableSuffix', { name }) : name
}

function tileIconKey(item, idx) {
  return `${item?.pinKey || item?.key || idx}:${item?.icon || ''}`
}

function markTileIconFailed(key) {
  if (!key || failedTileIconKeys.value.has(key)) return
  const next = new Set(failedTileIconKeys.value)
  next.add(key)
  failedTileIconKeys.value = next
}

function handleTilePointerDown(event, sectionId, item) {
  const pinKey = item?.pinKey || resolvePinKey(item)
  if (!pinKey) return
  drag.startPointerDown(event, { sectionId, pinKey, item })
}

function handleTileClick(item) {
  if (drag.shouldSuppressClick()) return
  emit('execute', item)
}

// ========== 栏 1 外部拖拽文件添加 ==========

function isExternalFileDrag(event) {
  const dt = event?.dataTransfer
  if (!dt) return false
  if (dt.files && dt.files.length > 0) return true
  if (Array.isArray(dt.types) || typeof dt.types?.includes === 'function') {
    return Array.from(dt.types).includes('Files')
  }
  return false
}

function handleCustomDragEnter(event) {
  if (drag.isDragging.value || !isExternalFileDrag(event)) return
  event.preventDefault()
  fileDragDepth += 1
  isFileDropOver.value = true
}

function handleCustomDragOver(event) {
  if (drag.isDragging.value || !isExternalFileDrag(event)) return
  event.preventDefault()
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy'
  }
  isFileDropOver.value = true
}

function handleCustomDragLeave(event) {
  if (!isFileDropOver.value) return
  event.preventDefault()
  fileDragDepth = Math.max(0, fileDragDepth - 1)
  if (fileDragDepth === 0) {
    isFileDropOver.value = false
  }
}

function reportCustomPinResult(res) {
  const data = res?.data ?? res
  if (!data || res?.success === false || data?.success === false) {
    emit('feedback', {
      text: resolveErrorMessage(data?.error ? data : res, 'launcher.quickLaunch.feedback.addFailed'),
      isError: true
    })
    return
  }
  if (data.canceled) return
  if (Array.isArray(data.pinnedEntries)) {
    emit('apply-pinned-entries', data.pinnedEntries)
  }
  const added = Array.isArray(data.added) ? data.added.length : Number(data.added) || 0
  const skipped = Array.isArray(data.skipped) ? data.skipped.length : Number(data.skipped) || 0
  if (added > 0 && skipped > 0) {
    emit('feedback', {
      text: t('launcher.quickLaunch.feedback.addedWithSkipped', { added, skipped }),
      isError: false
    })
  } else if (added > 0) {
    emit('feedback', {
      text: t('launcher.quickLaunch.feedback.addedCount', { count: added }),
      isError: false
    })
  } else if (skipped > 0) {
    emit('feedback', {
      text: t('launcher.quickLaunch.feedback.allSkipped'),
      isError: true
    })
  }
}

async function handleCustomDrop(event) {
  fileDragDepth = 0
  isFileDropOver.value = false
  if (drag.isDragging.value) return
  event.preventDefault()

  const files = Array.from(event?.dataTransfer?.files || [])
  if (files.length === 0) return

  const bridge = typeof window !== 'undefined' ? window.__ztoolsLauncher : null
  if (typeof bridge?.pinDroppedFiles !== 'function' || typeof bridge?.getPathForFile !== 'function') {
    emit('feedback', {
      text: t('launcher.quickLaunch.feedback.bridgeUnavailable'),
      isError: true
    })
    return
  }

  const paths = []
  const seen = new Set()
  for (const file of files) {
    try {
      const p = String(bridge.getPathForFile(file) || '').trim()
      if (p && !seen.has(p)) {
        seen.add(p)
        paths.push(p)
      }
    } catch (err) {
      console.warn('[LauncherQuickLaunchPanel] 读取拖入文件路径失败:', err)
    }
  }

  if (paths.length === 0) {
    emit('feedback', {
      text: t('launcher.quickLaunch.feedback.dropEmpty'),
      isError: true
    })
    return
  }

  try {
    const res = await bridge.pinDroppedFiles(paths)
    reportCustomPinResult(res)
  } catch (err) {
    console.warn('[LauncherQuickLaunchPanel] 拖入固定本地路径失败:', err)
    emit('feedback', {
      text: resolveErrorMessage(err, 'launcher.quickLaunch.feedback.addFailed'),
      isError: true
    })
  }
}

// ========== 栏 1 选择弹窗与轻菜单 ==========

async function pickCustomFiles(mode) {
  customMenuOpen.value = false
  const bridge = typeof window !== 'undefined' ? window.__ztoolsLauncher : null
  if (typeof bridge?.pickAndPinFiles !== 'function') {
    emit('feedback', {
      text: t('launcher.quickLaunch.feedback.bridgeUnavailable'),
      isError: true
    })
    return
  }
  try {
    const res = await bridge.pickAndPinFiles({ mode })
    reportCustomPinResult(res)
  } catch (err) {
    console.warn('[LauncherQuickLaunchPanel] 选择固定本地文件失败:', err)
    emit('feedback', {
      text: resolveErrorMessage(err, 'launcher.quickLaunch.feedback.addFailed'),
      isError: true
    })
  }
}

function openCustomAddMenu(event) {
  if (isMacOS()) {
    void pickCustomFiles('any')
    return
  }
  pickerSectionId.value = ''
  const target = event?.currentTarget
  const root = panelRootRef.value
  if (target && root && typeof target.getBoundingClientRect === 'function' && typeof root.getBoundingClientRect === 'function') {
    const btnRect = target.getBoundingClientRect()
    const rootRect = root.getBoundingClientRect()
    const menuWidth = 172
    const menuHeight = 84
    const spaceRight = rootRect.right - 8 - btnRect.right
    const openRight = spaceRight >= menuWidth + 6
    const rawLeft = openRight
      ? (btnRect.right - rootRect.left + 6)
      : (btnRect.left - rootRect.left - menuWidth - 6)
    const maxLeft = Math.max(8, rootRect.width - menuWidth - 8)
    const minTop = root.scrollTop + 6
    const maxTop = Math.max(minTop, root.scrollTop + rootRect.height - menuHeight - 6)
    const idealTop = (btnRect.top - rootRect.top + root.scrollTop) + (btnRect.height - menuHeight) / 2
    customMenuPos.value = {
      top: Math.max(minTop, Math.min(idealTop, maxTop)),
      left: Math.min(Math.max(8, rawLeft), maxLeft)
    }
  } else {
    customMenuPos.value = { top: 36, left: 16 }
  }
  customMenuOpen.value = true
}

// ========== 栏 2 / 栏 3 轻量快捷选择浮层 ==========

const pickerTitle = computed(() =>
  pickerSectionId.value === 'actions'
    ? t('launcher.quickLaunch.picker.actionsTitle')
    : t('launcher.quickLaunch.picker.pluginsTitle')
)

const pickerCandidates = computed(() => {
  const secId = pickerSectionId.value
  if (secId !== 'plugins' && secId !== 'actions') return []
  const list = Array.isArray(props.commandCandidates) ? props.commandCandidates : []
  const existingKeys = new Set(
    (findSection(secId)?.items || []).map((it) => it.pinKey || resolvePinKey(it)).filter(Boolean)
  )
  return list.filter((cand) => {
    if (!cand || cand.pinned || !canPinItem(cand)) return false
    const pk = cand.pinKey || resolvePinKey(cand)
    if (pk && existingKeys.has(pk)) return false
    return classifyPinnedItemSection(cand) === secId
  })
})

const filteredPickerItems = computed(() => {
  const kw = pickerQuery.value.trim().toLowerCase()
  const base = pickerCandidates.value
  if (!kw) return base
  return base.filter((cand) => {
    const name = String(cand.name || cand.title || '').toLowerCase()
    const desc = String(cand.description || cand.subtitle || '').toLowerCase()
    const id = String(cand.pluginId || cand.key || '').toLowerCase()
    const alts = Array.isArray(cand.altNames) ? cand.altNames.join(' ').toLowerCase() : ''
    const kws = Array.isArray(cand.keywords) ? cand.keywords.join(' ').toLowerCase() : ''
    return name.includes(kw) || desc.includes(kw) || id.includes(kw) || alts.includes(kw) || kws.includes(kw)
  })
})

watch(filteredPickerItems, (items) => {
  if (pickerActiveIndex.value >= items.length) {
    pickerActiveIndex.value = Math.max(0, items.length - 1)
  }
})

function openSectionPicker(sectionId) {
  customMenuOpen.value = false
  pickerSectionId.value = sectionId
  pickerQuery.value = ''
  pickerActiveIndex.value = 0
  nextTick(() => {
    pickerInputRef.value?.focus?.()
  })
}

function handleSectionAddClick(sectionId, event) {
  if (sectionId === 'custom') {
    openCustomAddMenu(event)
    return
  }
  openSectionPicker(sectionId)
}

function selectPickerCandidate(cand) {
  if (!cand) return
  emit('pin-candidate', cand)
  closeOverlays()
}

function handleOpenMarket(keyword) {
  closeOverlays()
  emit('open-market', String(keyword || '').trim())
}

function handlePickerKeydown(event) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeOverlays()
    return
  }
  const len = filteredPickerItems.value.length
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    event.stopPropagation()
    if (len > 0) pickerActiveIndex.value = (pickerActiveIndex.value + 1) % len
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    event.stopPropagation()
    if (len > 0) pickerActiveIndex.value = (pickerActiveIndex.value - 1 + len) % len
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    event.stopPropagation()
    const chosen = filteredPickerItems.value[pickerActiveIndex.value]
    if (chosen) selectPickerCandidate(chosen)
  }
}

function closeOverlays() {
  const wasOpen = hasOpenOverlay.value
  customMenuOpen.value = false
  pickerSectionId.value = ''
  pickerQuery.value = ''
  pickerActiveIndex.value = 0
  return wasOpen
}

function handleDocumentPointerDown(event) {
  if (!customMenuOpen.value) return
  if (customMenuRef.value && customMenuRef.value.contains(event.target)) return
  customMenuOpen.value = false
}

function getGridContainer() {
  return panelRootRef.value
}

function scrollNavIndexIntoView(navIndex) {
  if (navIndex < 0 || !panelRootRef.value) return
  const el = panelRootRef.value.querySelector?.(`[data-nav-index="${navIndex}"]`)
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  }
}

function resetScroll() {
  if (panelRootRef.value) {
    panelRootRef.value.scrollTop = 0
  }
  for (const el of sectionGridEls.values()) {
    if (el) el.scrollTop = 0
  }
}

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('mousedown', handleDocumentPointerDown)
  }
})

onBeforeUnmount(() => {
  drag.cancelDrag()
  if (typeof document !== 'undefined') {
    document.removeEventListener('mousedown', handleDocumentPointerDown)
  }
})

defineExpose({
  isDragging: drag.isDragging,
  cancelDrag: drag.cancelDrag,
  hasOpenOverlay,
  closeOverlays,
  getGridContainer,
  scrollNavIndexIntoView,
  resetScroll
})
</script>

<style scoped>
.launcher-ql-root {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  outline: none;
  display: flex;
  flex-direction: column;
}

.launcher-ql-root.is-has-overlay {
  overflow-y: hidden;
}

.launcher-ql-root.is-single-roomy .launcher-ql-section {
  flex: 1;
  display: flex;
  flex-direction: column;
}

.launcher-ql-root.is-single-roomy .launcher-ql-header {
  height: auto;
  margin-top: 2px;
  margin-bottom: 0;
}

.launcher-ql-root.is-single-roomy .launcher-ql-title {
  font-size: 15px;
  font-weight: 400;
  color: var(--rc-text-secondary);
}

.launcher-ql-root.is-single-roomy .launcher-ql-grid,
.launcher-ql-root.is-single-roomy .launcher-ql-empty {
  margin: auto 0;
}

.launcher-ql-root.is-single-roomy .launcher-ql-tile {
  height: 92px;
}

.launcher-ql-root.is-single-roomy .launcher-ql-section[data-section-id='actions'] .launcher-ql-tile {
  height: 78px;
}

.launcher-ql-root.is-single-roomy.is-two-rows .launcher-ql-tile {
  height: 80px;
}

.launcher-ql-section {
  position: relative;
  flex-shrink: 0;
  padding: 7px 14px 8px;
  border-bottom: 1px solid var(--rc-border);
  background: var(--rc-surface);
  transition: opacity var(--rc-dur-fast) ease, border-color var(--rc-dur-fast) ease, background-color var(--rc-dur-fast) ease;
}

.launcher-ql-section:last-of-type {
  padding-bottom: 9px;
  border-bottom: none;
}

.launcher-ql-section.is-drag-locked {
  opacity: 0.42;
}

.launcher-ql-section.is-file-drop-over {
  background: var(--rc-accent-subtle);
  box-shadow: inset 0 0 0 1.5px var(--rc-accent);
}

.launcher-ql-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 20px;
  margin-bottom: 6px;
  padding: 0 2px;
}

.launcher-ql-header-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.launcher-ql-title {
  font-size: var(--rc-fs-caption);
  font-weight: 600;
  color: var(--rc-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.launcher-ql-count {
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-faint);
  font-variant-numeric: tabular-nums;
}

.launcher-ql-header-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.launcher-ql-scroll-hint {
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-faint);
}

.launcher-ql-lock-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-muted);
}

.launcher-ql-header-add {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 20px;
  padding: 0 7px;
  border: 1px solid var(--rc-border);
  border-radius: var(--rc-radius-sm);
  background: var(--rc-surface-subtle);
  color: var(--rc-text-secondary);
  font: inherit;
  font-size: var(--rc-fs-caption);
  cursor: pointer;
  transition: background-color var(--rc-dur-fast) ease, border-color var(--rc-dur-fast) ease, color var(--rc-dur-fast) ease;
}

.launcher-ql-header-add:hover {
  border-color: var(--rc-accent);
  color: var(--rc-accent-text);
  background: var(--rc-accent-subtle);
}

.launcher-ql-drop-banner {
  margin-bottom: 6px;
  padding: 4px 10px;
  border-radius: var(--rc-radius-sm);
  border: 1px dashed var(--rc-accent);
  background: var(--rc-surface);
  color: var(--rc-accent-text);
  font-size: var(--rc-fs-caption);
  text-align: center;
}

.launcher-ql-empty-row {
  height: 58px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 12px;
  border-radius: var(--rc-radius-md);
  border: 1px dashed var(--rc-border);
  background: var(--rc-surface-subtle);
}

.launcher-ql-empty-text {
  font-size: var(--rc-fs-small);
  color: var(--rc-text-faint);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.launcher-ql-empty-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--rc-border);
  border-radius: var(--rc-radius-sm);
  background: var(--rc-surface);
  color: var(--rc-text-secondary);
  font: inherit;
  font-size: var(--rc-fs-caption);
  cursor: pointer;
  transition: background-color var(--rc-dur-fast) ease, border-color var(--rc-dur-fast) ease, color var(--rc-dur-fast) ease;
}

.launcher-ql-empty-btn:hover {
  border-color: var(--rc-accent);
  color: var(--rc-accent-text);
  background: var(--rc-accent-subtle);
}

.launcher-ql-grid {
  --ql-tile-h: 70px;
  --ql-grid-pad: 4px;
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  grid-auto-rows: minmax(var(--ql-tile-h), auto);
  gap: 8px;
  box-sizing: border-box;
  padding: var(--ql-grid-pad);
  margin: calc(var(--ql-grid-pad) * -1);
  outline: none;
}

.launcher-ql-section[data-section-id='actions'] .launcher-ql-grid {
  --ql-tile-h: 48px;
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.launcher-ql-grid.is-two-rows {
  max-height: none;
}

.launcher-ql-grid.is-scrollable {
  max-height: 240px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}

.launcher-ql-tile {
  position: relative;
  height: 100%;
  min-height: var(--ql-tile-h);
  min-width: 0;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 10px 6px 8px;
  border-radius: var(--rc-radius-md);
  border: 1px solid var(--rc-card-border);
  background: var(--rc-surface-subtle);
  box-shadow: var(--rc-card-shadow);
  cursor: pointer;
  user-select: none;
  transition: background-color var(--rc-dur-fast) ease, border-color var(--rc-dur-fast) ease, box-shadow var(--rc-dur-fast) ease;
}

.launcher-ql-tile:hover {
  border-color: var(--rc-card-hover-border);
  background: var(--rc-state-hover-bg);
}

.launcher-ql-tile.is-focused,
.launcher-ql-tile.is-focused:hover {
  outline: none;
  border-color: var(--rc-state-selected-border);
  background: var(--rc-state-selected-bg);
  box-shadow: var(--rc-current-ring);
}

.launcher-ql-tile.is-focused .launcher-ql-name {
  color: var(--rc-state-selected-text);
  font-weight: 600;
}

.launcher-ql-tile.is-unavailable {
  opacity: 0.56;
}

.launcher-ql-tile.is-unavailable .launcher-ql-icon-box {
  filter: grayscale(1);
}

.launcher-ql-tile.is-drag-source {
  border-style: dashed;
  border-color: var(--rc-accent);
  background: var(--rc-accent-subtle);
  opacity: 0.45;
  box-shadow: none;
}

.launcher-ql-icon-box {
  position: relative;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.launcher-ql-icon-box.is-action-squircle :deep(.rc-squircle-container) {
  box-shadow: inset 0 0 0 1px var(--rc-accent);
}

.launcher-ql-app-icon {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  object-fit: contain;
}

.launcher-ql-bolt-badge {
  position: absolute;
  right: -3px;
  bottom: -3px;
  width: 12px;
  height: 12px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--rc-surface);
  color: var(--rc-accent);
  border: 1px solid var(--rc-border);
  pointer-events: none;
}

.launcher-ql-bolt-svg {
  width: 8px;
  height: 8px;
}

.launcher-ql-section[data-section-id='actions'] .launcher-ql-tile {
  flex-direction: row;
  align-items: center;
  justify-content: flex-start;
  gap: 9px;
  padding: 9px 11px;
}

.launcher-ql-name {
  width: 100%;
  max-width: 100%;
  font-size: var(--rc-fs-caption);
  line-height: 13.5px;
  color: var(--rc-text-primary);
  text-align: center;
  text-wrap: balance;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.launcher-ql-section[data-section-id='actions'] .launcher-ql-name {
  text-align: left;
  font-size: var(--rc-fs-small);
  line-height: 16px;
}

.launcher-ql-unavailable-tag {
  position: absolute;
  top: 2px;
  left: 3px;
  padding: 0 3px;
  border-radius: var(--rc-radius-xs);
  border: 1px solid var(--rc-border);
  background: var(--rc-surface);
  font-size: var(--rc-fs-caption);
  line-height: 12px;
  color: var(--rc-text-faint);
  pointer-events: none;
}

.launcher-ql-unpin {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--rc-radius-xs);
  background: transparent;
  color: var(--rc-text-faint);
  opacity: 0;
  cursor: pointer;
}

.launcher-ql-tile:hover .launcher-ql-unpin,
.launcher-ql-tile.is-unavailable .launcher-ql-unpin {
  opacity: 1;
}

.launcher-ql-unpin:hover {
  background: var(--rc-surface);
  color: var(--rc-text-primary);
}

.launcher-ql-inline-add {
  height: 100%;
  min-width: 0;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  padding: 4px;
  border-radius: var(--rc-radius-md);
  border: 1px dashed var(--rc-border);
  background: transparent;
  color: var(--rc-text-faint);
  font: inherit;
  cursor: pointer;
  transition: background-color var(--rc-dur-fast) ease, border-color var(--rc-dur-fast) ease, color var(--rc-dur-fast) ease;
}

.launcher-ql-inline-add:hover {
  border-color: var(--rc-accent);
  background: var(--rc-accent-subtle);
  color: var(--rc-accent-text);
}

.launcher-ql-inline-add-label {
  font-size: var(--rc-fs-caption);
  line-height: 14px;
}

.launcher-ql-svg-xxs {
  width: 10px;
  height: 10px;
}

.launcher-ql-svg-xs {
  width: 12px;
  height: 12px;
}

.launcher-ql-svg-sm {
  width: 14px;
  height: 14px;
}

/* Windows 栏 1 轻菜单 */
.launcher-ql-custom-menu {
  position: absolute;
  z-index: 40;
  min-width: 168px;
  padding: 4px;
  border-radius: var(--rc-radius-md);
  border: 1px solid var(--rc-border-highlight);
  background: var(--rc-surface);
  box-shadow: var(--rc-shadow-lg, 0 8px 24px rgba(0, 0, 0, 0.16));
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.launcher-ql-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: var(--rc-radius-sm);
  background: transparent;
  color: var(--rc-text-primary);
  font: inherit;
  font-size: var(--rc-fs-small);
  text-align: left;
  cursor: pointer;
}

.launcher-ql-menu-item:hover {
  background: var(--rc-surface-hover);
  color: var(--rc-accent-text);
}

/* 栏 2 / 栏 3 轻量快捷选择浮层：fixed 锚定在搜索栏与底栏之间，不随背景列表滚动错位 */
.launcher-ql-picker-backdrop {
  position: fixed;
  top: 61px;
  right: 1px;
  bottom: 42px;
  left: 1px;
  z-index: 45;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--rc-surface) 74%, transparent);
  backdrop-filter: blur(2px);
}

.launcher-ql-picker-card {
  width: 100%;
  max-width: 460px;
  max-height: 100%;
  display: flex;
  flex-direction: column;
  border-radius: var(--rc-radius-lg);
  border: 1px solid var(--rc-border-highlight);
  background: var(--rc-surface);
  box-shadow: var(--rc-shadow-lg, 0 12px 28px rgba(0, 0, 0, 0.2));
  overflow: hidden;
}

.launcher-ql-picker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px 8px;
  border-bottom: 1px solid var(--rc-border);
}

.launcher-ql-picker-title {
  font-size: var(--rc-fs-small);
  font-weight: 600;
  color: var(--rc-text-primary);
}

.launcher-ql-picker-close {
  width: 24px;
  height: 24px;
  border: none;
  border-radius: var(--rc-radius-sm);
  background: transparent;
  color: var(--rc-text-faint);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.launcher-ql-picker-close:hover {
  background: var(--rc-surface-hover);
  color: var(--rc-text-primary);
}

.launcher-ql-picker-search {
  padding: 8px 12px;
  border-bottom: 1px solid var(--rc-border);
}

.launcher-ql-picker-input {
  width: 100%;
  height: 30px;
  padding: 0 10px;
  box-sizing: border-box;
  border: 1px solid var(--rc-border);
  border-radius: var(--rc-radius-sm);
  background: var(--rc-surface-subtle);
  color: var(--rc-text-primary);
  font: inherit;
  font-size: var(--rc-fs-small);
  outline: none;
}

.launcher-ql-picker-input:focus {
  border-color: var(--rc-accent);
}

.launcher-ql-picker-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.launcher-ql-picker-empty {
  padding: 24px 12px;
  text-align: center;
  font-size: var(--rc-fs-small);
  color: var(--rc-text-faint);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

.launcher-ql-picker-market-btn {
  padding: 6px 14px;
  border-radius: var(--rc-radius-md);
  border: 1px solid var(--rc-accent);
  background: var(--rc-accent-subtle);
  color: var(--rc-accent-text);
  font-size: var(--rc-fs-caption);
  font-weight: 500;
  cursor: pointer;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: opacity var(--rc-dur-fast) ease;
}

.launcher-ql-picker-market-btn:hover {
  opacity: 0.9;
}

.launcher-ql-picker-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: var(--rc-radius-sm);
  background: transparent;
  color: var(--rc-text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.launcher-ql-picker-row.is-active,
.launcher-ql-picker-row:hover {
  background: var(--rc-state-selected-bg);
}

.launcher-ql-picker-row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.launcher-ql-picker-row-name {
  font-size: var(--rc-fs-small);
  color: var(--rc-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.launcher-ql-picker-row-desc {
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.launcher-ql-picker-row-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--rc-radius-xs);
  border: 1px solid var(--rc-border);
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-muted);
}

/* 拖拽浮起卡 */
.launcher-ql-ghost {
  position: fixed;
  top: 0;
  left: 0;
  z-index: 60;
  pointer-events: none;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 6px 4px 5px;
  border-radius: var(--rc-radius-md);
  border: 1px solid var(--rc-accent);
  background: var(--rc-surface);
  box-shadow: var(--rc-shadow-lg, 0 10px 24px rgba(0, 0, 0, 0.22));
  transition: opacity var(--rc-dur-fast) ease;
}

.launcher-ql-ghost.is-out-of-bounds {
  opacity: 0.45;
  border-style: dashed;
}
</style>
