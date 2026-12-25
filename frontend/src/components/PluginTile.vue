<script setup>
import { DownloadIcon, EllipsisIcon, PinIcon, RotateCwIcon, StarIcon } from '@lucide/vue'
import { StarFilledIcon } from '@/utils/appIcons'
import { computed } from 'vue'
import { RcButton, RcSquircle, RcTag } from '@/components/base'
import ShortcutKeys from '@/components/base/ShortcutKeys.vue'
import { usePluginIcon } from '@/composables/usePluginIcon'
import { useAppI18n } from '@/i18n'
import { getLocalizedPluginName, getLocalizedPluginDescription, getLocalizedCategoryName } from '@/utils/pluginI18n'

const { t } = useAppI18n()

/**
 * 工作台「已安装 / 收藏」横向紧凑启动卡（方案 A）：
 * 左侧图标，名称独占首行，状态与简介在第二行；右侧显示更新按钮（有可用更新时）、快捷键和更多操作。
 * 点击卡片即打开（未安装收藏项进入详情页），有更新时可直接点击更新按钮，悬停或聚焦右侧按钮可呼出快捷操作菜单。
 */
const props = defineProps({
  plugin: { type: Object, required: true },
  focused: { type: Boolean, default: false },
  pinned: { type: Boolean, default: false },
  revoked: { type: Boolean, default: false },
  /** 禁用时的标签文字（官方下架为「已下架」，新版本不支持当前系统时为「不支持当前系统」） */
  revokedText: { type: String, default: '' },
  hasUpdate: { type: Boolean, default: false },
  updating: { type: Boolean, default: false },
  installed: { type: Boolean, default: true },
  showFavorite: { type: Boolean, default: false },
  isFavorite: { type: Boolean, default: false },
  /** 插件启动快捷键（触发器中保存的写法，如 'Alt+V'、'CommandOrControl+Shift+J'、'DoubleCtrl'） */
  hotkey: { type: String, default: '' }
})

const emit = defineEmits(['open', 'menu', 'update', 'toggle-favorite'])

const { pluginGlyph, fallbackGlyph, displayIconUrl, iconFailed } = usePluginIcon(() => props.plugin)

const pluginName = computed(() => getLocalizedPluginName(props.plugin) || props.plugin?.pluginId || '')
const pluginDesc = computed(() => getLocalizedPluginDescription(props.plugin))

// 已安装、未禁用且存在兼容更新时，直接在卡片右侧展示更新按钮
const canUpdate = computed(() => props.installed && props.hasUpdate && !props.revoked)

// 副标题状态仅保留禁用/下架告警，避免与右侧更新按钮重复回显
const badgeStatus = computed(() => {
  if (props.revoked) return { text: props.revokedText || t('market.card.revoked'), tone: 'error' }
  return null
})

// 双击修饰键无法拆成键帽，用文字表达
const doubleTapLabel = computed(() => {
  const match = /^double\s*\+?\s*(ctrl|control|alt|option|shift|cmd|command)$/i.exec(props.hotkey.trim())
  return match ? t('myPage.tile.doubleTap', { key: `${match[1][0].toUpperCase()}${match[1].slice(1).toLowerCase()}` }) : ''
})

// 右侧槽位有没有常驻内容：更新按钮、未安装标记、双击修饰键文字或键帽；悬停才出现的「···」不算
const hasSideContent = computed(
  () => canUpdate.value || (!badgeStatus.value && (!props.installed || Boolean(doubleTapLabel.value || props.hotkey)))
)

// 第二行副标题：未安装收藏项明确提示，已安装优先显示插件简介，缺失时回退分类名保持双行高度稳定
const subtitle = computed(() => {
  if (!props.installed && !props.revoked) {
    return t('myPage.tile.uninstalledHint')
  }
  const desc = pluginDesc.value
  if (desc) return desc.split(/(?<=[。！？])|(?<=[.!?])\s+/u, 1)[0]
  const cat = props.plugin?.categoryId || String(props.plugin?.category || '').trim()
  return (cat ? getLocalizedCategoryName(cat) : '') || t('myPage.tile.clickToOpen')
})

const title = computed(() => {
  const name = pluginName.value
  const desc = pluginDesc.value
  return desc ? `${name}\n${desc}` : name
})

function onTileOpen(event) {
  if (event?.target?.closest?.('button')) return
  emit('open', props.plugin)
}

function onContextMenu(event) {
  emit('menu', props.plugin, event)
}

function onMoreClick(event) {
  const rect = event.currentTarget?.getBoundingClientRect?.()
  emit('menu', props.plugin, event, { anchorRect: rect || null, source: 'button' })
}

function onUpdateClick(event) {
  event?.stopPropagation?.()
  event?.preventDefault?.()
  if (!canUpdate.value || props.updating) return
  emit('update', props.plugin)
}

function onFavoriteClick(event) {
  event?.stopPropagation?.()
  event?.preventDefault?.()
  emit('toggle-favorite', props.plugin)
}
</script>

<template>
  <div
    role="button"
    tabindex="0"
    class="plugin-tile"
    :class="{
      'is-focused': focused,
      'is-revoked': revoked,
      'is-uninstalled': !installed && !revoked,
      'has-favorite-action': showFavorite
    }"
    :title="title"
    @click="onTileOpen"
    @keydown.enter.prevent="onTileOpen"
    @keydown.space.prevent="onTileOpen"
    @contextmenu.prevent="onContextMenu"
  >
    <span class="tile-icon-wrap">
      <RcSquircle
        :plugin-id="plugin.pluginId || plugin.id || ''"
        :glyph="pluginGlyph"
        :fallback-glyph="fallbackGlyph"
        :src="displayIconUrl && !iconFailed ? displayIconUrl : ''"
        :size="36"
      />
    </span>

    <span class="tile-body">
      <span class="tile-head">
        <span class="tile-name">{{ pluginName }}</span>
        <span v-if="pinned" class="tile-pin" :title="t('common.pinned')" :aria-label="t('common.pinned')">
          <PinIcon class="w-3 h-3" style="stroke-width: 2.2" aria-hidden="true" />
        </span>
      </span>
      <span class="tile-subline">
        <RcTag v-if="badgeStatus" variant="text" :tone="badgeStatus.tone" class="tile-status">{{ badgeStatus.text }}</RcTag>
        <span class="tile-desc">{{ subtitle }}</span>
      </span>
    </span>

    <span class="tile-side" :class="{ 'has-update-action': canUpdate, 'is-empty': !hasSideContent }">
      <RcButton
        v-if="canUpdate"
        class="tile-update-btn"
        variant="soft"
        size="xs"
        :icon="RotateCwIcon"
        :loading="updating"
        :disabled="updating"
        :title="updating ? t('myPage.tile.updating') : t('common.update')"
        :aria-label="updating ? t('myPage.tile.updating') : t('common.update')"
        @click="onUpdateClick"
        @keydown.enter.stop
        @keydown.space.stop
      >
        {{ updating ? t('myPage.tile.updating') : t('common.update') }}
      </RcButton>

      <span v-else-if="hasSideContent" class="tile-meta">
        <span
          v-if="!installed"
          class="tile-uninstalled-badge"
          :title="t('myPage.tile.notInstalled')"
          aria-hidden="true"
        >
          <DownloadIcon class="w-3 h-3" />
        </span>
        <RcTag v-else-if="doubleTapLabel" variant="text" class="tile-status">
          {{ doubleTapLabel }}
        </RcTag>
        <ShortcutKeys v-else-if="hotkey" class="tile-hotkey" :combo="hotkey" />
      </span>

      <button
        type="button"
        class="tile-more-btn"
        :title="t('common.moreActions')"
        :aria-label="t('common.moreActions')"
        @click.stop="onMoreClick"
        @keydown.enter.stop
        @keydown.space.stop
      >
        <EllipsisIcon class="w-3.5 h-3.5" aria-hidden="true" />
      </button>
    </span>

    <button
      v-if="showFavorite"
      type="button"
      class="tile-fav-btn"
      :class="{ 'is-active': isFavorite }"
      :title="isFavorite ? t('common.unfavorite') : t('market.card.addFavorite')"
      :aria-label="isFavorite ? t('common.unfavorite') : t('market.card.addFavorite')"
      :aria-pressed="isFavorite"
      @click.stop="onFavoriteClick"
      @keydown.enter.stop
      @keydown.space.stop
    >
      <component :is="isFavorite ? StarFilledIcon : StarIcon" class="w-3.5 h-3.5" aria-hidden="true" />
    </button>
  </div>
</template>

<style scoped>
.plugin-tile {
  position: relative;
  width: 100%;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 10px 10px 12px;
  border-radius: var(--rc-radius-lg);
  border: 1px solid var(--rc-card-border);
  background: var(--rc-surface);
  box-shadow: var(--rc-card-shadow);
  color: var(--rc-text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  user-select: none;
  transition:
    border-color var(--rc-dur) ease,
    background-color var(--rc-dur) ease,
    box-shadow var(--rc-dur) ease;
}

.plugin-tile:hover {
  border-color: var(--rc-card-hover-border);
  background: var(--rc-card-hover-bg);
  box-shadow: var(--rc-card-hover-shadow);
}

/* 收藏页未安装插件：虚线发丝边框 + 微降对比度表面，与已安装卡片一眼区分 */
.plugin-tile.is-uninstalled {
  border-style: dashed;
  border-color: var(--rc-border-highlight);
  background: var(--rc-surface-subtle);
  box-shadow: none;
}

.plugin-tile.is-uninstalled:hover {
  background: var(--rc-surface);
  box-shadow: var(--rc-shadow-sm);
}

.plugin-tile.is-uninstalled .tile-icon-wrap {
  opacity: 0.78;
  transition: opacity var(--rc-dur) ease;
}

.plugin-tile.is-uninstalled:hover .tile-icon-wrap {
  opacity: 1;
}

/* 当前项（回车会打开它）用细环；真正的键盘焦点由全局焦点环加粗一档 */
.plugin-tile.is-focused,
.plugin-tile.is-focused:hover {
  border-color: var(--rc-state-selected-border);
  background: var(--rc-state-selected-bg);
  box-shadow: var(--rc-current-ring);
  --rc-text-faint: var(--rc-text-muted);
}

.plugin-tile.is-revoked {
  opacity: 0.6;
}

.tile-icon-wrap {
  flex-shrink: 0;
  display: inline-flex;
}

.tile-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tile-head {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 5px;
}

.tile-name {
  min-width: 0;
  font-size: var(--rc-fs-body);
  font-weight: 600;
  line-height: 18px;
  color: var(--rc-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.plugin-tile.is-focused .tile-name {
  color: var(--rc-state-selected-text);
}

.tile-pin {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  color: var(--rc-text-faint);
}

.tile-subline {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.tile-desc {
  min-width: 0;
  font-size: var(--rc-fs-small);
  line-height: 16px;
  color: var(--rc-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.is-uninstalled .tile-desc {
  color: var(--rc-text-faint);
}

/* 右侧状态与悬浮更多按钮同槽叠放：常态展示标签/键帽，悬停切换为「···」快捷菜单入口。
   没有状态/键帽时右槽不占宽度，把空间让给简介；悬停或聚焦时才撑出按钮位 */
.tile-side {
  position: relative;
  flex-shrink: 0;
  /* 常态不占宽度，把空间留给描述；悬停出现的「···」按钮绝对定位盖在右侧，
     不改变槽宽，描述的省略位置就不会随悬停跳动 */
  min-width: 0;
  min-height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
}

.tile-side.has-update-action {
  gap: 4px;
}

.tile-update-btn {
  flex-shrink: 0;
  white-space: nowrap;
}

.tile-update-btn :deep(svg) {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
}

.tile-meta {
  display: inline-flex;
  align-items: center;
  transition: opacity var(--rc-dur) ease;
}

.tile-hotkey {
  flex-shrink: 0;
}

.tile-uninstalled-badge {
  width: 22px;
  height: 22px;
  border-radius: var(--rc-radius-sm);
  background: var(--rc-kbd-bg);
  border: 1px solid var(--rc-border);
  color: var(--rc-text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.tile-more-btn {
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: var(--rc-radius-sm);
  border: 1px solid transparent;
  background: var(--rc-kbd-bg);
  color: var(--rc-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition:
    opacity var(--rc-dur) ease,
    background-color var(--rc-dur) ease,
    border-color var(--rc-dur) ease,
    color var(--rc-dur) ease;
}

/* 有更新按钮且无收藏星标时与「···」并排占位；有收藏星标时下方规则将「···」收口至右下角与星标同列 */
.tile-side.has-update-action .tile-more-btn {
  position: static;
  transform: none;
  background: transparent;
  opacity: 0.55;
  pointer-events: auto;
}

.plugin-tile:hover .tile-side.has-update-action .tile-more-btn:not(:hover),
.tile-side.has-update-action .tile-more-btn:focus-visible {
  background: var(--rc-kbd-bg);
  opacity: 1;
}

.plugin-tile:hover .tile-meta,
.tile-side:focus-within .tile-meta {
  opacity: 0;
}

.plugin-tile:hover .tile-more-btn,
.tile-more-btn:focus-visible {
  opacity: 1;
  pointer-events: auto;
}

.tile-more-btn:hover {
  background: var(--rc-surface-active);
  border-color: var(--rc-border-highlight);
  color: var(--rc-text-primary);
}

.tile-more-btn:focus-visible {
  color: var(--rc-text-primary);
}

/* 右上角收藏星标按钮：常驻可见、点击即时切换收藏，无论是否有更新按钮均与右下「···」同列上下对齐、零重叠 */
.plugin-tile.has-favorite-action .tile-head {
  padding-right: 22px;
}

.plugin-tile.has-favorite-action .tile-side {
  position: static;
  margin-right: 22px;
}

/* 右槽没有常驻内容时不参与排版，简介可以用到星标下方 */
.plugin-tile.has-favorite-action .tile-side.is-empty {
  display: contents;
}

/* 「···」出现时简介让出它的宽度，省略号停在按钮左侧而不是被按钮切断 */
.plugin-tile.has-favorite-action:hover:has(.tile-side.is-empty) .tile-subline,
.plugin-tile.has-favorite-action:has(.tile-side.is-empty .tile-more-btn:focus-visible) .tile-subline {
  padding-right: 22px;
}

.plugin-tile.has-favorite-action .tile-side .tile-more-btn {
  position: absolute;
  top: auto;
  bottom: 5px;
  right: 6px;
  transform: none;
  width: 22px;
  height: 22px;
}

.tile-fav-btn {
  position: absolute;
  top: 5px;
  right: 6px;
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: var(--rc-radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--rc-text-faint);
  opacity: 0.72;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition:
    opacity var(--rc-dur) ease,
    color var(--rc-dur) ease,
    background-color var(--rc-dur) ease,
    border-color var(--rc-dur) ease,
    transform var(--rc-dur) ease;
}

.plugin-tile:hover .tile-fav-btn,
.tile-fav-btn:focus-visible {
  opacity: 1;
}

.tile-fav-btn:hover {
  background: var(--rc-surface-hover);
  border-color: var(--rc-border);
  color: var(--rc-warning);
}

.tile-fav-btn.is-active {
  color: var(--rc-warning);
  opacity: 1;
}

.tile-fav-btn.is-active:hover {
  color: var(--rc-warning);
}
</style>
