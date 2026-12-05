<script setup>
import { computed, ref, watch } from 'vue'
import BrandGlyph from './BrandGlyph.vue'
import { glyphHue, isGlyph } from '@/utils/brandIcons'

/**
 * 插件 / 分类图标底块。
 * 优先级：品牌图形 glyph（官方插件，统一线性 + 大地色）> 插件自带图片 src > 关键词图形 fallbackGlyph（中性底块）> 默认立方体。
 * 圆角固定为边长的 28%，与积木 Z 标志的方块比例一致。
 */
const props = defineProps({
  src: { type: String, default: '' },
  glyph: { type: String, default: '' },
  // 没有品牌图形与图片时的同风格线性图形（按插件名称关键词挑选），显示在中性底块里
  fallbackGlyph: { type: String, default: '' },
  size: { type: [Number, String], default: 38 },
  // 兼容旧调用：圆角已统一按尺寸计算，这两个参数不再生效
  rounded: { type: String, default: '' },
  color: { type: String, default: '' }
})

const imageFailed = ref(false)
const imageLoaded = ref(false)

// 列表项复用切换图片地址时重置加载与失败状态，防止永久卡死在旧状态
watch(() => props.src, () => {
  imageFailed.value = false
  imageLoaded.value = false
})

const sizePx = computed(() => {
  const n = typeof props.size === 'number' ? props.size : parseFloat(props.size)
  return Number.isFinite(n) && n > 0 ? n : 38
})
const hasGlyph = computed(() => isGlyph(props.glyph))
const showImage = computed(() => !hasGlyph.value && !!props.src && !imageFailed.value)
const hue = computed(() => (hasGlyph.value ? glyphHue(props.glyph) : 'neutral'))

const tileStyle = computed(() => ({
  width: `${sizePx.value}px`,
  height: `${sizePx.value}px`,
  minWidth: `${sizePx.value}px`,
  minHeight: `${sizePx.value}px`,
  borderRadius: `${Math.round(sizePx.value * 0.28)}px`,
  background: `var(--rc-h-${hue.value}-bg)`,
  color: `var(--rc-h-${hue.value}-fg)`
}))
const glyphSize = computed(() => Math.round(sizePx.value * 0.58))

const onImgError = () => {
  imageFailed.value = true
}

const onImgLoad = () => {
  imageLoaded.value = true
}
</script>

<template>
  <div class="rc-squircle-container" :style="tileStyle">
    <BrandGlyph v-if="hasGlyph" :kind="glyph" :size="glyphSize" />

    <template v-else>
      <!-- 第三方插件自带图标：内缩留白放进中性底块，避免满铺溢出 -->
      <img
        v-if="showImage"
        :src="src"
        class="rc-squircle-img"
        :class="{ 'is-loaded': imageLoaded }"
        alt=""
        loading="lazy"
        @load="onImgLoad"
        @error="onImgError"
      />
      <div v-if="!showImage || !imageLoaded" class="rc-squircle-fallback">
        <BrandGlyph :kind="isGlyph(fallbackGlyph) ? fallbackGlyph : 'cube'" :size="glyphSize" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.rc-squircle-container {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  overflow: hidden;
  user-select: none;
  box-shadow: inset 0 0 0 1px var(--rc-h-line);
}

.rc-squircle-img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  padding: 18%;
  opacity: 0;
  transition: opacity var(--rc-dur) ease;
}

.rc-squircle-img.is-loaded {
  opacity: 1;
}

.rc-squircle-fallback {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
</style>
