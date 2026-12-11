<script setup>
import { computed, getCurrentInstance, inject, ref, unref, watch } from 'vue'
import { getActivePinia } from 'pinia'
import BrandGlyph from './BrandGlyph.vue'
import { glyphHue, isGlyph } from '@/utils/brandIcons'
import { DEFAULT_SCHEME, getThemeScheme } from '@/themes/registry'
import { hashVividTone, isVividTone, resolvePluginVividIdentity } from '@/themes/pluginVividIcons'
import { useThemeStore } from '@/stores/theme'

/**
 * 插件 / 分类图标底块。
 * 优先级：品牌图形 glyph（官方插件）> 插件自带图片 src > 关键词图形 fallbackGlyph > 默认立方体。
 * 视觉样式由主题方案注册中心 iconStyle 驱动：
 * - earth-tinted（纯色方案）：统一低饱和大地色；
 * - vivid-badge（高对比度方案）：1:1 专属鲜亮双色渐变徽章与原图高对比承托。
 * 圆角固定为边长的 28%，与积木 Z 标志的方块比例一致。
 */
const props = defineProps({
  src: { type: String, default: '' },
  glyph: { type: String, default: '' },
  // 没有品牌图形与图片时的同风格线性图形（按插件名称关键词挑选）
  fallbackGlyph: { type: String, default: '' },
  // 插件标识：用于鲜亮模式下第三方无图稳定哈希，并预留阶段二单插件独立色彩注册表接入
  pluginId: { type: String, default: '' },
  // 可选直接指定 18 档鲜亮渐变色（阶段二 1:1 鲜亮注册表直接覆写入口）
  vividTone: { type: String, default: '' },
  size: { type: [Number, String], default: 38 },
  // 兼容旧调用：圆角已统一按尺寸计算，这两个参数不再生效
  rounded: { type: String, default: '' },
  color: { type: String, default: '' }
})

const injectedScheme = inject('themeScheme', null)
const appPinia = getCurrentInstance()?.appContext?.config?.globalProperties?.$pinia || null
// 正常应用直取 $pinia；独立单测未安装 Pinia 插件时在渲染求值阶段兜底读取 activePinia，避免刷出 injection "Symbol(pinia)" not found 警告
const themeStore = computed(() => {
  const pinia = appPinia || getActivePinia()
  return pinia ? useThemeStore(pinia) : null
})

const activeSchemeId = computed(() => {
  const provided = typeof injectedScheme === 'function' ? injectedScheme() : unref(injectedScheme)
  if (typeof provided === 'string' && provided) return provided
  const storeScheme = themeStore.value?.scheme
  if (typeof storeScheme === 'string' && storeScheme) return storeScheme
  return DEFAULT_SCHEME
})

const iconStyle = computed(() => getThemeScheme(activeSchemeId.value).iconStyle)
const isVividBadge = computed(() => iconStyle.value === 'vivid-badge')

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
const vividIdentity = computed(() =>
  isVividBadge.value ? resolvePluginVividIdentity(props.pluginId, props.glyph) : null
)
const effectiveGlyph = computed(() => {
  if (isVividBadge.value) {
    return vividIdentity.value?.glyph || ''
  }
  return isGlyph(props.glyph) ? props.glyph : ''
})
const hasGlyph = computed(() => Boolean(effectiveGlyph.value))
const showImage = computed(() => !hasGlyph.value && !!props.src && !imageFailed.value)
const hue = computed(() => (hasGlyph.value ? glyphHue(effectiveGlyph.value) : 'neutral'))

const resolvedVividTone = computed(() => {
  const explicit = String(props.vividTone || '').trim()
  if (explicit && isVividTone(explicit)) return explicit
  if (vividIdentity.value?.tone) return vividIdentity.value.tone
  return hashVividTone(props.pluginId || props.fallbackGlyph || 'cube')
})

const isVividImage = computed(() => isVividBadge.value && showImage.value)

const tileStyle = computed(() => {
  const base = {
    width: `${sizePx.value}px`,
    height: `${sizePx.value}px`,
    minWidth: `${sizePx.value}px`,
    minHeight: `${sizePx.value}px`,
    borderRadius: `${Math.round(sizePx.value * 0.28)}px`
  }

  if (isVividBadge.value) {
    if (showImage.value) {
      return base
    }
    const tone = resolvedVividTone.value
    return {
      ...base,
      background: `var(--rc-v-${tone}-bg)`,
      color: `var(--rc-v-${tone}-fg)`,
      boxShadow: `inset 0 1px 0 var(--rc-v-${tone}-border), inset 0 0 0 1px var(--rc-v-${tone}-border), var(--rc-v-${tone}-shadow)`
    }
  }

  return {
    ...base,
    background: `var(--rc-h-${hue.value}-bg)`,
    color: `var(--rc-h-${hue.value}-fg)`
  }
})
const glyphSize = computed(() => Math.round(sizePx.value * 0.58))

const onImgError = () => {
  imageFailed.value = true
}

const onImgLoad = () => {
  imageLoaded.value = true
}
</script>

<template>
  <div class="rc-squircle-container" :class="{ 'is-vivid-image': isVividImage }" :style="tileStyle">
    <BrandGlyph v-if="hasGlyph" :kind="effectiveGlyph" :size="glyphSize" />

    <template v-else>
      <!-- 第三方插件自带图标：内缩留白放进底块，避免满铺溢出 -->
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

.rc-squircle-container.is-vivid-image {
  background: var(--rc-vivid-img-bg);
  color: var(--rc-text-muted);
  box-shadow: inset 0 0 0 1px var(--rc-vivid-img-border), var(--rc-vivid-img-shadow);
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
