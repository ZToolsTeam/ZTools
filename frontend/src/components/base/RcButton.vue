<script setup>
import { SpinnerIcon } from '@/utils/appIcons'
import { computed } from 'vue'
import ShortcutKeys from './ShortcutKeys.vue'

const props = defineProps({
  variant: {
    type: String,
    default: 'ghost',
    validator: (v) => ['ghost', 'primary', 'soft', 'secondary', 'danger'].includes(v)
  },
  size: {
    type: String,
    default: 'sm',
    validator: (v) => ['xs', 'sm', 'md'].includes(v)
  },
  icon: { type: [Object, Function], default: null },
  kbd: { type: String, default: '' },
  loading: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false }
})

const emit = defineEmits(['click'])

const sizeClasses = computed(() => {
  switch (props.size) {
    case 'xs':
      return 'h-6 px-2 text-[length:var(--rc-fs-caption)] leading-4 gap-1 rounded-[var(--rc-radius-sm)]'
    case 'md':
      return 'h-9 px-3.5 text-[length:var(--rc-fs-emph)] leading-5 gap-2 rounded-[var(--rc-radius-md)] font-medium'
    case 'sm':
    default:
      return 'h-7 px-2.5 text-[length:var(--rc-fs-small)] leading-4 gap-1.5 rounded-[var(--rc-radius-sm)] font-medium'
  }
})

const variantClasses = computed(() => {
  switch (props.variant) {
    case 'primary':
      return 'rc-btn-primary'
    // 淡强调：浅底强调色，用于需要醒目但不必用实心主按钮的入口（登录、插件底栏主动作）
    case 'soft':
      return 'rc-btn-soft'
    case 'danger':
      return 'rc-btn-danger'
    // 次按钮：描边比卡片深一档，放在卡片、灰色面板或暗色底上都有清晰轮廓
    case 'secondary':
      return 'rc-btn-secondary'
    case 'ghost':
    default:
      return 'rc-btn-ghost'
  }
})

// 键帽全站保持中性灰（淡强调、危险按钮也一样）；只有实心主按钮的键帽跟随按钮上的白字着色，否则灰键帽压在橙底上看不清
const kbdTone = computed(() => (props.variant === 'primary' ? 'onAccent' : 'default'))

const handleClick = (e) => {
  if (props.disabled || props.loading) {
    e.preventDefault()
    e.stopPropagation()
    return
  }
  emit('click', e)
}
</script>

<template>
  <button
    type="button"
    class="rc-btn inline-flex items-center justify-center select-none border transition-all duration-150 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
    :class="[sizeClasses, variantClasses]"
    :disabled="disabled || loading"
    @click="handleClick"
  >
    <SpinnerIcon v-if="loading" class="text-xs" />
    <component :is="icon" v-else-if="icon" aria-hidden="true" />
    <slot></slot>
    <ShortcutKeys v-if="kbd" :combo="kbd" :tone="kbdTone" />
  </button>
</template>

<style scoped>
/* 主按钮 */
.rc-btn-primary {
  background: var(--rc-btn-primary-bg);
  color: var(--rc-btn-primary-text);
  border-color: var(--rc-btn-primary-border);
  box-shadow: var(--rc-btn-primary-shadow);
}

.rc-btn-primary:hover:not(:disabled) {
  background: var(--rc-btn-primary-bg-hover);
  box-shadow: var(--rc-btn-primary-shadow-hover);
}

/* 淡强调按钮 */
.rc-btn-soft {
  background: var(--rc-btn-soft-bg);
  color: var(--rc-btn-soft-text);
  border-color: var(--rc-btn-soft-border);
}

.rc-btn-soft:hover:not(:disabled) {
  background: var(--rc-btn-soft-bg-hover);
  border-color: var(--rc-btn-soft-border-hover);
}

/* 次按钮 */
.rc-btn-secondary {
  background: var(--rc-btn-secondary-bg);
  color: var(--rc-btn-secondary-text);
  border-color: var(--rc-btn-secondary-border);
  box-shadow: var(--rc-btn-secondary-shadow);
}

.rc-btn-secondary:hover:not(:disabled) {
  background: var(--rc-btn-secondary-bg-hover);
  border-color: var(--rc-btn-secondary-border-hover);
}

/* 幽灵按钮 */
.rc-btn-ghost {
  background: var(--rc-btn-ghost-bg);
  color: var(--rc-btn-ghost-text);
  border-color: var(--rc-btn-ghost-border);
}

.rc-btn-ghost:hover:not(:disabled) {
  background: var(--rc-btn-ghost-bg-hover);
  border-color: var(--rc-btn-ghost-border-hover);
}

/* 危险按钮 */
.rc-btn-danger {
  background: var(--rc-btn-danger-bg);
  color: var(--rc-btn-danger-text);
  border-color: var(--rc-btn-danger-border);
}

.rc-btn-danger:hover:not(:disabled) {
  background: var(--rc-btn-danger-bg-hover);
  color: var(--rc-btn-danger-text-hover);
  border-color: var(--rc-btn-danger-border-hover);
}

/* 轻微按压反馈 */
.rc-btn:active:not(:disabled) {
  transform: translateY(0.5px);
}

/* 键盘聚焦可见 */
.rc-btn:focus-visible {
  outline: none;
  box-shadow: var(--rc-focus-ring);
}
</style>
