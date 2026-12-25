<script setup>
import { computed, ref, watch } from 'vue'
import { RcSquircle } from '@/components/base'
import { isValidImageDataUrl } from '@/composables/useCommandSearch'
import { resolveItemGlyph, resolveKeywordGlyph } from '@/utils/brandIcons'
import { getLocalizedPluginName, getLocalizedPluginDescription } from '@/utils/pluginI18n'
import { useAppI18n } from '@/i18n'

const { t } = useAppI18n()

// 悬浮条与工作台搜索下拉共用的一行结果：名称独占一行，路径或说明在第二行，类型标签靠右
const props = defineProps({
  item: { type: Object, required: true },
  active: { type: Boolean, default: false },
  /** 名称的高亮片段（搜索内核排序时已算好命中区间） */
  parts: { type: Array, default: () => [] }
})

// 显式声明并在根节点转发：父组件每次渲染都会产生新的监听函数，不声明的话按一次方向键整列行都要跟着更新
const emit = defineEmits(['click', 'mousedown', 'mousemove'])

const displayTitle = computed(() =>
  getLocalizedPluginName(props.item) || props.item.name || props.item.title || ''
)

const displayDesc = computed(() =>
  getLocalizedPluginDescription(props.item) || props.item.description || props.item.subtitle || ''
)

const iconFailed = ref(false)
watch(() => props.item?.icon, () => {
  iconFailed.value = false
})

/** 校验是否为合法图片图标地址（兼容 https/ztools/非空 SVG UTF-8 与有效 base64 Data URL，拦截空载荷） */
function isImageIcon(icon) {
  if (typeof icon !== 'string' || !icon) return false
  if (/^(https?:|ztools:)/i.test(icon)) return true
  if (/^data:image\/svg\+xml;utf8,.+/i.test(icon)) return true
  return isValidImageDataUrl(icon)
}

/** 判断条目是否应直出原生系统图标（已安装应用、系统工具、普通 .exe / .lnk 文件） */
function usesNativeIcon(item) {
  return Boolean(
    item?.isApplication ||
    item?.type === 'system-tool' ||
    (item?.type === 'file' && !item?.isDir && /\.(exe|lnk)$/i.test(String(item?.fileName || item?.name || item?.path || '')))
  )
}

const showsNativeIcon = computed(() => usesNativeIcon(props.item) && isImageIcon(props.item.icon) && !iconFailed.value)
const squircleSrc = computed(() => (!usesNativeIcon(props.item) && isImageIcon(props.item.icon) ? props.item.icon : ''))
</script>

<template>
  <div
    class="launcher-row"
    :class="{ 'is-active': active }"
    @click="emit('click', $event)"
    @mousedown="emit('mousedown', $event)"
    @mousemove="emit('mousemove', $event)"
  >
    <span class="launcher-marker" aria-hidden="true"></span>
    <img
      v-if="showsNativeIcon"
      :src="item.icon"
      class="launcher-app-icon"
      alt=""
      @error="iconFailed = true"
    />
    <RcSquircle
      v-else
      :plugin-id="item.pluginId || item.id || ''"
      :glyph="resolveItemGlyph(item)"
      :fallback-glyph="resolveKeywordGlyph(item.name || item.title)"
      :src="squircleSrc"
      :size="28"
    />
    <div class="launcher-row-text">
      <!-- 片段写在同一行，避免模板换行产生多余空格 -->
      <span class="launcher-row-title" :class="{ 'has-hit': parts.some(part => part.hit) }" :title="displayTitle"><template v-for="(part, partIndex) in (parts.length ? parts : [{ text: displayTitle, hit: false }])" :key="partIndex"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
      <span v-if="displayDesc" class="launcher-row-desc" :title="item.path || displayDesc">
        {{ displayDesc }}
      </span>
    </div>
    <span v-if="item.pinned" class="launcher-row-pin" :title="t('launcher.pinnedTooltip')">{{ t('common.pinned') }}</span>
    <span v-if="item.badge" class="launcher-row-tag" :class="{ 'is-quiet': item.badgeQuiet }">{{ item.badge }}</span>
  </div>
</template>

<style scoped>
.launcher-row {
  height: 46px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 14px 0 8px;
  border: 1px solid transparent;
  border-radius: var(--rc-radius-md);
  cursor: pointer;
  transition:
    background-color var(--rc-dur-fast) ease,
    border-color var(--rc-dur-fast) ease,
    box-shadow var(--rc-dur-fast) ease;
}

.launcher-row:hover {
  background: var(--rc-state-hover-bg);
  border-color: var(--rc-state-hover-border);
}

.launcher-row.is-active,
.launcher-row.is-active:hover {
  background: var(--rc-state-selected-bg);
  border-color: var(--rc-state-selected-border);
  box-shadow: var(--rc-state-selected-shadow);
}

/* 最弱一档文字只保证在静止底色上看得清；悬停、选中时底色变深，整行提一档（其他列表行同样处理） */
.launcher-row:hover,
.launcher-row.is-active {
  --rc-text-faint: var(--rc-text-muted);
}

.launcher-marker {
  width: 6px;
  height: 6px;
  border-radius: var(--rc-marker-radius);
  flex-shrink: 0;
  background: transparent;
  transition: background-color var(--rc-dur-fast) ease, box-shadow var(--rc-dur-fast) ease;
}

.launcher-row.is-active .launcher-marker {
  background: var(--rc-state-selected-bar);
  box-shadow: var(--rc-marker-glow);
}

.launcher-app-icon {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  object-fit: contain;
}

.launcher-row-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
}

.launcher-row-title {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 18px;
  font-size: var(--rc-fs-emph);
  font-weight: 500;
  color: var(--rc-text-primary);
  white-space: nowrap;
}

/* 命中字用「主文字色 + 粗体」对比未命中部分的次要色区分；橙色留给左侧选中标记，避免每行都有橙字抢注意力 */
.launcher-row-title.has-hit {
  color: var(--rc-text-secondary);
}

.launcher-row-title mark {
  padding: 0;
  background: transparent;
  color: var(--rc-text-primary);
  font-weight: 700;
}

.launcher-row.is-active .launcher-row-title,
.launcher-row.is-active .launcher-row-title mark {
  color: var(--rc-state-selected-text);
}

.launcher-row-desc {
  max-width: 100%;
  line-height: 15px;
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.launcher-row-pin {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: var(--rc-radius-xs);
  background: var(--rc-surface-hover);
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-secondary);
}

.launcher-row-tag {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--rc-fs-small);
  color: var(--rc-text-muted);
}

/* 来源名（子命令所属插件）比类型标签低一档：副标题里已写过来源，这里只作弱提示 */
.launcher-row-tag.is-quiet {
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-faint);
}
</style>
