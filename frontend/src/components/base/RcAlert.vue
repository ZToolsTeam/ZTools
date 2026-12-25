<script setup>
import { CircleCheckIcon, CircleXIcon, InfoIcon, TriangleAlertIcon, XIcon } from '@lucide/vue'
import { Alert } from 'ant-design-vue'
import { computed, useAttrs } from 'vue'

/**
 * 统一提示条：antd Alert 的薄封装，按 type 换成对应的 Lucide 图标。用法与 a-alert 相同。
 */
defineOptions({ inheritAttrs: false })
const attrs = useAttrs()
const ICONS = { success: CircleCheckIcon, info: InfoIcon, warning: TriangleAlertIcon, error: CircleXIcon }
const icon = computed(() => ICONS[attrs.type] || InfoIcon)
</script>

<template>
  <Alert v-bind="attrs" :class="['rc-alert', attrs.class]">
    <template #icon><component :is="icon" class="rc-alert-icon" aria-hidden="true" /></template>
    <template #closeIcon><XIcon aria-hidden="true" /></template>
    <template v-for="(_, name) in $slots" #[name]="slotProps">
      <slot :name="name" v-bind="slotProps || {}" />
    </template>
  </Alert>
</template>

<style scoped>
/* antd Alert 的内部结构不带本组件的 scoped 标记，选择器用 :global() 并以 .rc-alert 限定范围 */
:global(.rc-alert.ant-alert) {
  border-radius: var(--rc-radius-md);
}

/* 底色与描边直接取语义色：antd 从警告色推算的底色在浅色主题下是一片灰褐，和页面其他提示也对不上 */
:global(.rc-alert.ant-alert-info) {
  background: var(--rc-surface-subtle);
  border-color: var(--rc-border);
}

:global(.rc-alert.ant-alert-success) {
  background: var(--rc-success-subtle);
  border-color: color-mix(in srgb, var(--rc-success) 28%, transparent);
}

:global(.rc-alert.ant-alert-warning) {
  background: var(--rc-warning-subtle);
  border-color: color-mix(in srgb, var(--rc-warning) 28%, transparent);
}

:global(.rc-alert.ant-alert-error) {
  background: var(--rc-error-subtle);
  border-color: color-mix(in srgb, var(--rc-error) 28%, transparent);
}

:global(.rc-alert .rc-alert-icon) {
  flex-shrink: 0;
  margin-inline-end: 8px;
  font-size: var(--rc-fs-emph);
}

/* 带说明的提示条：antd 默认按大号卡片排版，这里收紧到和列表卡片一样的密度 */
:global(.rc-alert.ant-alert-with-description) {
  align-items: flex-start;
  padding: 12px 14px;
}

:global(.rc-alert.ant-alert-with-description .rc-alert-icon) {
  margin-top: 3px;
  margin-inline-end: 10px;
  font-size: 16px;
}

:global(.rc-alert.ant-alert-with-description .ant-alert-message) {
  margin-bottom: 2px;
  color: var(--rc-text-primary);
  font-size: var(--rc-fs-emph);
  font-weight: 500;
}

:global(.rc-alert.ant-alert-with-description .ant-alert-description) {
  color: var(--rc-text-secondary);
  font-size: var(--rc-fs-small);
}

:global(.rc-alert.ant-alert-with-description .ant-alert-action) {
  align-self: center;
}
</style>
