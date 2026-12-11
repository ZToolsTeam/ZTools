<script setup>
import { computed } from 'vue'
import { GLYPHS, isGlyph } from '@/utils/brandIcons'

/** 渲染品牌线性图形（不含底块）。线宽由主题方案 Token --rc-icon-stroke-width 驱动（纯色 1.75 / 高对比度 2.05） */
const props = defineProps({
  kind: { type: String, required: true },
  size: { type: Number, default: 16 }
})

const elements = computed(() => (isGlyph(props.kind) ? GLYPHS[props.kind] : GLYPHS.cube))
</script>

<template>
  <svg
    class="brand-glyph"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <component :is="tag" v-for="([tag, attrs], index) in elements" :key="index" v-bind="attrs" />
  </svg>
</template>

<style scoped>
.brand-glyph {
  stroke-width: var(--rc-icon-stroke-width, 1.75);
}
</style>
