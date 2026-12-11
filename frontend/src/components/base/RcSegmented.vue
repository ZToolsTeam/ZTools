<script setup>
import { computed, ref } from 'vue'
import { useAppI18n } from '@/i18n'

const { t } = useAppI18n()

/**
 * 分段切换，所有页面的标签切换都用它。两种版式：
 * - chips（默认）：无外框的一排标签（主页已安装 / 收藏、插件市场分类与来源、反馈类型），选中项带余烬橙方块标记；
 * - marker：带外框的分段按钮（设置页的选项），选中项带余烬橙方块标记。
 * 选项可带 count（数量）、hint（补充说明）与 dot（标签右上角的提醒小圆点，如「有新回复」，dotLabel 给读屏用）。
 * 选中项文字加粗时宽度会变，标签用隐藏的粗体副本预留宽度，切换时按钮尺寸始终不变。
 */
const props = defineProps({
  modelValue: { type: [String, Number, Boolean], required: true },
  options: {
    type: Array,
    required: true,
    // [ { label: '已安装', value: 'installed', count: 7, hint: '400×300' }, ... ]
  },
  variant: { type: String, default: 'chips', validator: (v) => ['chips', 'marker'].includes(v) },
  ariaLabel: { type: String, default: '' }
})

const emit = defineEmits(['update:modelValue', 'change'])
const groupRef = ref(null)

// WAI-ARIA radiogroup 游走焦点下标：激活项可 Tab 进入，无匹配时回退至首项
const focusableIndex = computed(() => {
  const idx = props.options.findIndex((opt) => opt.value === props.modelValue)
  return idx >= 0 ? idx : 0
})

const selectOption = (opt) => {
  if (opt.value === props.modelValue) return
  emit('update:modelValue', opt.value)
  emit('change', opt.value)
}

const onGroupKeydown = (event) => {
  const len = props.options.length
  if (!len || event.ctrlKey || event.metaKey || event.altKey) return

  const buttons = groupRef.value
    ? Array.from(groupRef.value.querySelectorAll('button[role="radio"]'))
    : []
  const targetBtn = event.target?.closest?.('button[role="radio"]')
  const currentIndex = targetBtn ? buttons.indexOf(targetBtn) : -1
  const idx = currentIndex >= 0 ? currentIndex : focusableIndex.value

  let nextIndex = -1
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowDown':
      nextIndex = (idx + 1) % len
      break
    case 'ArrowLeft':
    case 'ArrowUp':
      nextIndex = (idx - 1 + len) % len
      break
    case 'Home':
      nextIndex = 0
      break
    case 'End':
      nextIndex = len - 1
      break
    default:
      return
  }

  event.preventDefault()
  event.stopPropagation()
  const nextOpt = props.options[nextIndex]
  if (nextOpt) {
    selectOption(nextOpt)
  }
  buttons[nextIndex]?.focus?.()
}
</script>

<template>
  <div
    ref="groupRef"
    class="seg-group"
    :class="`is-${variant}`"
    role="radiogroup"
    :aria-label="ariaLabel || undefined"
    @keydown="onGroupKeydown"
  >
    <button
      v-for="(opt, index) in options"
      :key="String(opt.value)"
      type="button"
      role="radio"
      class="seg-btn"
      :class="{ active: modelValue === opt.value }"
      :aria-checked="modelValue === opt.value"
      :tabindex="index === focusableIndex ? 0 : -1"
      @click="selectOption(opt)"
    >
      <span class="seg-marker" aria-hidden="true"></span>
      <span class="seg-label" :data-label="opt.label">{{ opt.label }}</span>
      <span v-if="opt.dot" class="seg-dot" role="img" :aria-label="opt.dotLabel || t('common.newContent')"></span>
      <!-- count 为 null 表示数量还在统计：先占住位置，数字出来时按钮不跳动 -->
      <span v-if="opt.count === null" class="seg-count is-pending" aria-hidden="true"></span>
      <span v-else-if="opt.count !== undefined" class="seg-count">{{ opt.count }}</span>
      <span v-if="opt.hint" class="seg-hint">{{ opt.hint }}</span>
    </button>
  </div>
</template>

<style scoped>
/* ---------- 共用 ---------- */
.seg-group {
  display: inline-flex;
  flex-wrap: wrap;
}

.seg-btn {
  display: inline-flex;
  align-items: center;
  border: 1px solid transparent;
  background: transparent;
  color: var(--rc-text-muted);
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background-color var(--rc-dur) ease,
    border-color var(--rc-dur) ease,
    color var(--rc-dur) ease,
    box-shadow var(--rc-dur) ease;
}

.seg-btn:hover {
  background: var(--rc-state-hover-bg);
  border-color: var(--rc-state-hover-border);
  color: var(--rc-text-primary);
}

.seg-btn.active,
.seg-btn.active:hover {
  background: var(--rc-state-selected-bg);
  border-color: var(--rc-state-selected-border);
  color: var(--rc-state-selected-text);
  box-shadow: var(--rc-state-selected-shadow);
  font-weight: 600;
}

.seg-btn:focus-visible {
  outline: 2px solid var(--rc-accent);
  outline-offset: 1px;
}

/* 粗体占位：按粗体宽度撑开标签，选中加粗时不改变按钮宽度 */
.seg-label {
  display: inline-flex;
  flex-direction: column;
}

.seg-label::after {
  content: attr(data-label);
  height: 0;
  overflow: hidden;
  visibility: hidden;
  font-weight: 600;
  user-select: none;
  pointer-events: none;
}

.seg-marker {
  width: 6px;
  height: 6px;
  border-radius: var(--rc-marker-radius);
  flex-shrink: 0;
  background: transparent;
  transition: background-color var(--rc-dur) ease, box-shadow var(--rc-dur) ease;
}

.seg-btn.active .seg-marker {
  background: var(--rc-state-selected-bar);
  box-shadow: var(--rc-marker-glow);
}

/* 数量按 3 位数预留宽度、等宽数字：999 以内数字变化不会改变按钮宽度 */
.seg-count {
  box-sizing: border-box;
  min-width: calc(3ch + 10px);
  padding: 0 5px;
  border-radius: var(--rc-radius-full);
  background: var(--rc-surface-hover);
  color: var(--rc-text-muted);
  font-size: var(--rc-fs-caption);
  font-weight: 500;
  line-height: 16px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.seg-count.is-pending {
  visibility: hidden;
}

.seg-hint {
  font-size: var(--rc-fs-caption);
  font-weight: 400;
  color: var(--rc-text-faint);
  font-variant-numeric: tabular-nums;
}

/* ---------- chips：无外框标签 ---------- */
.is-chips {
  gap: 2px;
}

.is-chips .seg-btn {
  height: 32px;
  gap: 8px;
  padding: 0 12px 0 8px;
  border-radius: var(--rc-radius-md);
  color: var(--rc-text-secondary);
  font-size: var(--rc-fs-body);
}

.is-chips .seg-btn:hover {
  color: var(--rc-text-primary);
}

.is-chips .seg-btn.active,
.is-chips .seg-btn.active:hover {
  color: var(--rc-state-selected-text);
}

/* ---------- marker：带外框分段 ---------- */
.is-marker {
  padding: 3px;
  gap: 2px;
  border-radius: var(--rc-radius-md);
  border: 1px solid var(--rc-border-highlight);
}

.is-marker .seg-btn {
  height: 28px;
  gap: 7px;
  padding: 0 12px 0 9px;
  border-radius: var(--rc-radius-sm);
  font-size: var(--rc-fs-body);
}

/* 提醒小圆点：贴在标签右上角，不占宽度，出现 / 消失时按钮不跳动 */
.seg-btn {
  position: relative;
}

.seg-dot {
  position: absolute;
  top: 5px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--rc-error);
}
</style>
