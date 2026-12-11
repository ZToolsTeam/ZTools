<template>
  <div
    v-if="accessory.progress !== undefined"
    class="decl-acc-progress decl-progress-track bg-[var(--rc-border)]"
    role="progressbar"
    :aria-valuenow="progressValue"
    aria-valuemin="0"
    aria-valuemax="100"
  >
    <div class="decl-acc-progress-fill" :style="{ width: `${progressValue <= 0 ? 0 : Math.max(6, progressValue)}%`, backgroundColor: 'var(--rc-text-muted)' }" />
  </div>
  <span v-else-if="hasTag" class="decl-acc decl-acc-tag" :style="tagStyle" :title="displayText(tagText)">{{ displayText(tagText) }}</span>
  <span v-else-if="hasText" class="decl-acc decl-acc-text" :title="displayText(textValue)">{{ displayText(textValue) }}</span>
</template>

<script setup>
// 列表行右侧附件：单色进度条 / 中性或风险标签 / 文本。左右两栏共用，正文字体 + 等宽数字
import { computed } from "vue";
import { resolveThemeColor } from "../colors.js";
import { displayText } from "../uiText.js";

const props = defineProps({
  accessory: {
    type: Object,
    required: true
  }
});

const progressValue = computed(() => {
  const raw = props.accessory.progress;
  const n = Number(typeof raw === "object" && raw !== null ? raw.value : raw);
  if (!Number.isFinite(n)) return 0;
  // 兼容 0~1 小数比例（严格小数）与标准 0~100 百分比
  const normalized = n > 0 && n < 1 ? n * 100 : n;
  return Math.min(100, Math.max(0, normalized));
});

const hasTag = computed(() => Boolean(props.accessory.tag));
const tagText = computed(() => {
  const tag = props.accessory.tag;
  return typeof tag === "object" && tag !== null ? tag.value : tag;
});

const hasText = computed(() => Boolean(props.accessory.text));
const textValue = computed(() => {
  const text = props.accessory.text;
  return typeof text === "object" && text !== null ? text.value : text;
});

// 与图标共用 resolveThemeColor：Color.Red、"red"、"raycast-red" 都按风险色显示；其余颜色保持灰阶（颜色只用来表示风险）
const tagStyle = computed(() => {
  const tag = props.accessory.tag;
  const rawColor = typeof tag === "object" && typeof tag?.color === "string" ? tag.color.toLowerCase() : "";
  const isDanger = resolveThemeColor(rawColor) === "var(--rc-error)" || rawColor.includes("danger") || rawColor.includes("ef4444");
  if (isDanger) {
    return {
      backgroundColor: "var(--rc-btn-danger-bg)",
      borderColor: "var(--rc-btn-danger-border)",
      color: "var(--rc-error)"
    };
  }
  return {
    backgroundColor: "var(--rc-state-hover-bg)",
    borderColor: "var(--rc-card-border)",
    color: "var(--rc-text-secondary)"
  };
});
</script>

<style scoped>
.decl-acc {
  /* 使用 inline-block 确保 text-overflow: ellipsis 正常生效，避免 inline-flex 下文字被硬裁切 */
  display: inline-block;
  vertical-align: middle;
  max-width: 180px;
  padding: 1px 6px;
  border-radius: var(--rc-radius-sm);
  border: 1px solid transparent;
  font-family: var(--rc-font-sans);
  font-size: var(--rc-fs-caption);
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex-shrink: 0;
}

.decl-acc-tag {
  font-weight: 500;
}

.decl-acc-text {
  color: var(--rc-text-muted);
  background: transparent;
}

.decl-acc-progress {
  width: 56px;
  height: 6px;
  border: 1px solid var(--rc-card-border);
  border-radius: var(--rc-radius-full);
  overflow: hidden;
  flex-shrink: 0;
}

.decl-acc-progress-fill {
  height: 100%;
  border-radius: var(--rc-radius-full);
  transition: width 0.3s ease;
}
</style>
