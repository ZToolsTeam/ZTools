<template>
  <span
    class="inline-flex items-center justify-center flex-shrink-0"
    :class="isThumbnail ? 'rounded-[5px] overflow-hidden border border-[var(--rc-border)] bg-[var(--rc-surface-hover)] decl-icon-thumbnail' : ''"
    :style="customStyle"
  >
    <!-- DataURL 或外链图片（禁用 Referer 以兼容视频平台封面图防盗链；加载失败自动回退默认图标） -->
    <img
      v-if="showImage"
      :src="imageUrl"
      referrerpolicy="no-referrer"
      :width="isThumbnail ? 48 : size"
      :height="isThumbnail ? 32 : size"
      :class="isThumbnail ? 'w-full h-full object-cover' : 'w-full h-full object-contain'"
      alt=""
      @error="handleImageError"
    />
    <!-- 内置图标（线性描边；圆点类为实心）；未知图标名显示中性圆角方块轮廓 -->
    <svg
      v-else
      class="decl-icon-glyph"
      :class="isThumbnail ? 'w-4 h-4' : 'w-full h-full'"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      :data-icon="shape.fallback ? 'fallback' : iconKey"
    >
      <path v-if="shape.fill" :d="shape.fill" fill="currentColor" stroke="none" />
      <path v-for="(d, i) in shape.strokes" :key="i" :d="d" />
    </svg>
  </span>
</template>

<script setup>
import { computed, ref, watch } from "vue";
import { normalizeIconName, resolveIconShape } from "../icons.js";
import { resolveThemeColor } from "../colors.js";

const props = defineProps({
  icon: {
    type: [String, Object],
    default: ""
  },
  size: {
    type: Number,
    default: 18
  },
  tintColor: {
    type: String,
    default: ""
  }
});

const imageFailed = ref(false);

const rawSource = computed(() => {
  if (!props.icon) return "";
  if (typeof props.icon === "string") return props.icon;
  if (typeof props.icon === "object" && typeof props.icon.source === "string") return props.icon.source;
  return "";
});

const rawFallback = computed(() => {
  if (props.icon && typeof props.icon === "object" && typeof props.icon.fallback === "string") {
    return props.icon.fallback;
  }
  return "";
});

const isThumbnail = computed(
  () => Boolean(props.icon && typeof props.icon === "object" && props.icon.variant === "thumbnail")
);

watch(rawSource, () => {
  imageFailed.value = false;
});

function handleImageError() {
  imageFailed.value = true;
}

const isImageSource = computed(() => {
  const k = rawSource.value.trim().toLowerCase();
  return k.startsWith("data:") || k.startsWith("http://") || k.startsWith("https://");
});

const showImage = computed(() => isImageSource.value && !imageFailed.value);

const imageUrl = computed(() => rawSource.value.trim());

const effectiveSvgSource = computed(() => {
  if (isImageSource.value) return rawFallback.value;
  return rawSource.value.trim() ? rawSource.value : rawFallback.value;
});

const iconKey = computed(() => normalizeIconName(effectiveSvgSource.value));

const shape = computed(() => resolveIconShape(effectiveSvgSource.value));

// Color.* 语义色按深色主题写死，必须经 resolveThemeColor 换成跟随主题的变量
const tint = computed(
  () =>
    resolveThemeColor(props.tintColor) ||
    (props.icon && typeof props.icon === "object" ? resolveThemeColor(props.icon.tintColor) : "")
);

const customStyle = computed(() => ({
  width: isThumbnail.value ? "48px" : `${props.size}px`,
  height: isThumbnail.value ? "32px" : `${props.size}px`,
  color: tint.value || "inherit"
}));
</script>

<style scoped>
/* 线宽跟随主题方案，与旁边的 Lucide 图标、品牌图形一致（SVG 属性里不能写变量） */
.decl-icon-glyph {
  stroke-width: var(--rc-icon-stroke-width);
}
</style>
