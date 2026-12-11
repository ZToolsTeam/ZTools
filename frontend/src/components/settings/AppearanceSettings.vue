<script setup>
import { computed, nextTick, ref } from 'vue'
import { storeToRefs } from 'pinia'
import { useToast } from '@/composables/useToast'
import { useThemeStore } from '@/stores/theme'
import { ACCENT_OPTIONS, THEME_MODES, listThemeSchemes } from '@/constants/themes'
import { useAppI18n } from '@/i18n'
import { resolveErrorMessage } from '@/utils/errorMessage'

/** 设置页「外观」卡片：UI 方案（动态注册） + 跟随系统 / 浅色 / 深色 + 6 款固定主题色（无自定义取色器） */
const { t } = useAppI18n()
const themeStore = useThemeStore()
const {
  isDark,
  mode: themeMode,
  accent: accentTheme,
  scheme: schemeTheme,
  accentPolicy
} = storeToRefs(themeStore)
const { error } = useToast()
const schemeSaving = ref(false)
const themeSaving = ref(false)
const accentSaving = ref(false)
const schemeSwitcherRef = ref(null)
const themeSwitcherRef = ref(null)
const accentSwitcherRef = ref(null)

// 从方案注册中心动态枚举全部 UI 方案（禁止硬编码）
const schemeOptions = computed(() =>
  listThemeSchemes().map((item) => ({
    ...item,
    value: item.id,
    label: t(item.nameKey),
    desc: t(item.descKey),
    badges: (item.previewMeta?.badges || ['neutral', 'neutral', 'neutral']).slice(0, 3)
  }))
)

const themeOptions = computed(() =>
  THEME_MODES.map((value) => ({
    value,
    label: t(`settings.appearance.theme.${value}`)
  }))
)

const accentOptions = computed(() =>
  ACCENT_OPTIONS.map((item) => ({
    ...item,
    label: t(`settings.appearance.accents.${item.value}`)
  }))
)

// WAI-ARIA radiogroup 游走焦点下标
const activeSchemeIndex = computed(() => {
  const idx = schemeOptions.value.findIndex((opt) => opt.value === schemeTheme.value)
  return idx >= 0 ? idx : 0
})

const activeThemeIndex = computed(() => {
  const idx = themeOptions.value.findIndex((opt) => opt.value === themeMode.value)
  return idx >= 0 ? idx : 0
})

const activeAccentIndex = computed(() => {
  const idx = accentOptions.value.findIndex((opt) => opt.value === accentTheme.value)
  return idx >= 0 ? idx : 0
})

// 预览卡：浅色、深色固定；“跟随系统”选中时显示当前实际颜色，
// 未选中时显示半浅半深（客户端固定了深浅色时拿不到系统本身的深浅色）
const previewThemes = (value) => {
  if (value === 'light' || value === 'dark') return [value]
  return themeMode.value === value ? [isDark.value ? 'dark' : 'light'] : ['light', 'dark']
}

// 迷你预览画布的小图标块样式：全部经 var(--rc-*) CSS 变量解析，禁止硬编码色值
const getSchemePreviewAccent = (item) =>
  item.accentPolicy === 'locked' && item.lockedAccent ? item.lockedAccent : accentTheme.value

const getPreviewBadgeStyle = (item, badge) => {
  if (item.iconStyle === 'vivid-badge') {
    return {
      background: `var(--rc-v-${badge}-bg, var(--rc-h-${badge}-bg, var(--rc-surface-subtle)))`,
      borderColor: `var(--rc-v-${badge}-border, var(--rc-border))`,
      boxShadow: `var(--rc-v-${badge}-shadow, none)`
    }
  }
  return {
    background: `var(--rc-h-${badge}-bg, var(--rc-surface-subtle))`,
    borderColor: 'var(--rc-h-line, var(--rc-border))'
  }
}

const getPreviewBadgeGlyphStyle = (item, badge) => {
  if (item.iconStyle === 'vivid-badge') {
    return {
      background: `var(--rc-v-${badge}-fg, var(--rc-text-on-color))`
    }
  }
  return {
    background: `var(--rc-h-${badge}-fg, var(--rc-text-muted))`
  }
}

const pickScheme = async (value) => {
  if (schemeTheme.value === value || schemeSaving.value) return
  schemeSaving.value = true
  try {
    await themeStore.setScheme(value)
  } catch (err) {
    error(t('settings.appearance.schemeSaveFailed', { reason: resolveErrorMessage(err, 'common.unknownError') }))
  } finally {
    schemeSaving.value = false
  }
}

const pickTheme = async (value) => {
  if (themeMode.value === value || themeSaving.value) return
  themeSaving.value = true
  try {
    await themeStore.setTheme(value)
  } catch (err) {
    error(t('settings.appearance.themeSaveFailed', { reason: resolveErrorMessage(err, 'common.unknownError') }))
  } finally {
    themeSaving.value = false
  }
}

const pickAccent = async (value) => {
  if (accentTheme.value === value || accentSaving.value) return
  accentSaving.value = true
  try {
    await themeStore.setAccent(value)
  } catch (err) {
    error(t('settings.appearance.accentSaveFailed', { reason: resolveErrorMessage(err, 'common.unknownError') }))
  } finally {
    accentSaving.value = false
  }
}

// 统一处理单选组方向键循环导航与按钮焦点跟随（保存禁用期间忽略）
const handleRadioGroupKeydown = async (event, { containerRef, options, activeIndex, saving, onPick }) => {
  if (saving || !options.length || event.ctrlKey || event.metaKey || event.altKey) return

  const container = containerRef.value
  const buttons = container ? Array.from(container.querySelectorAll('button[role="radio"]')) : []
  const targetBtn = event.target?.closest?.('button[role="radio"]')
  const currentIndex = targetBtn ? buttons.indexOf(targetBtn) : -1
  const idx = currentIndex >= 0 ? currentIndex : activeIndex

  let nextIndex = -1
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowDown':
      nextIndex = (idx + 1) % options.length
      break
    case 'ArrowLeft':
    case 'ArrowUp':
      nextIndex = (idx - 1 + options.length) % options.length
      break
    case 'Home':
      nextIndex = 0
      break
    case 'End':
      nextIndex = options.length - 1
      break
    default:
      return
  }

  event.preventDefault()
  event.stopPropagation()
  buttons[nextIndex]?.focus?.()

  const nextOpt = options[nextIndex]
  if (nextOpt) {
    await onPick(nextOpt.value)
    // 保存期间按钮短暂进入 disabled 会导致浏览器重置焦点，保存完成后恢复当前聚焦按钮
    await nextTick()
    const currentContainer = containerRef.value
    if (
      currentContainer &&
      typeof document !== 'undefined' &&
      (!document.activeElement ||
        document.activeElement === document.body ||
        currentContainer.contains(document.activeElement))
    ) {
      const updatedButtons = currentContainer.querySelectorAll('button[role="radio"]')
      updatedButtons[nextIndex]?.focus?.()
    }
  }
}

const onSchemeKeydown = (event) => {
  void handleRadioGroupKeydown(event, {
    containerRef: schemeSwitcherRef,
    options: schemeOptions.value,
    activeIndex: activeSchemeIndex.value,
    saving: schemeSaving.value,
    onPick: pickScheme
  })
}

const onThemeKeydown = (event) => {
  void handleRadioGroupKeydown(event, {
    containerRef: themeSwitcherRef,
    options: themeOptions.value,
    activeIndex: activeThemeIndex.value,
    saving: themeSaving.value,
    onPick: pickTheme
  })
}

const onAccentKeydown = (event) => {
  void handleRadioGroupKeydown(event, {
    containerRef: accentSwitcherRef,
    options: accentOptions.value,
    activeIndex: activeAccentIndex.value,
    saving: accentSaving.value,
    onPick: pickAccent
  })
}
</script>

<template>
  <div class="settings-card">
    <div class="card-header">
      <h2 class="card-title">{{ t('settings.appearance.title') }}</h2>
    </div>

    <div class="settings-list">
      <div class="scheme-switcher-section">
        <div class="scheme-section-header">
          <span class="setting-label">{{ t('settings.appearance.schemeLabel') }}</span>
          <span class="setting-desc">{{ t('settings.appearance.schemeDesc') }}</span>
        </div>

        <div
          ref="schemeSwitcherRef"
          class="scheme-switcher"
          role="radiogroup"
          :aria-label="t('settings.appearance.schemeAriaLabel')"
          @keydown="onSchemeKeydown"
        >
          <button
            v-for="(item, index) in schemeOptions"
            :key="item.id"
            type="button"
            role="radio"
            class="scheme-btn"
            :class="{ active: schemeTheme === item.id }"
            :aria-checked="schemeTheme === item.id"
            :tabindex="index === activeSchemeIndex ? 0 : -1"
            :disabled="schemeSaving"
            :data-testid="`scheme-option-${item.id}`"
            @click="pickScheme(item.id)"
          >
            <div
              class="scheme-preview"
              :data-scheme="item.id"
              :data-theme="isDark ? 'dark' : 'light'"
              :data-accent="getSchemePreviewAccent(item)"
              aria-hidden="true"
            >
              <div class="scheme-preview-sidebar">
                <div class="scheme-preview-nav-item is-selected">
                  <span class="scheme-preview-nav-bar"></span>
                  <span class="scheme-preview-nav-line"></span>
                </div>
                <div class="scheme-preview-nav-item">
                  <span class="scheme-preview-nav-line short"></span>
                </div>
                <div class="scheme-preview-nav-item">
                  <span class="scheme-preview-nav-line medium"></span>
                </div>
              </div>

              <div class="scheme-preview-main">
                <div class="scheme-preview-badges">
                  <span
                    v-for="(badge, badgeIdx) in item.badges"
                    :key="`${item.id}-${badge}-${badgeIdx}`"
                    class="scheme-preview-badge"
                    :style="getPreviewBadgeStyle(item, badge)"
                  >
                    <span
                      class="scheme-preview-badge-glyph"
                      :style="getPreviewBadgeGlyphStyle(item, badge)"
                    ></span>
                  </span>
                </div>

                <div class="scheme-preview-footer">
                  <span class="scheme-preview-text-line"></span>
                  <span class="scheme-preview-cta"></span>
                </div>
              </div>
            </div>

            <div class="scheme-meta">
              <span class="scheme-name">
                <span class="theme-marker" aria-hidden="true"></span>
                {{ item.label }}
              </span>
              <span class="scheme-desc">{{ item.desc }}</span>
            </div>
          </button>
        </div>
      </div>

      <div class="theme-switcher-section">
        <div
          ref="themeSwitcherRef"
          class="theme-switcher"
          role="radiogroup"
          :aria-label="t('settings.appearance.themeAriaLabel')"
          @keydown="onThemeKeydown"
        >
          <button
            v-for="(option, index) in themeOptions"
            :key="option.value"
            type="button"
            role="radio"
            class="theme-btn"
            :class="{ active: themeMode === option.value }"
            :aria-checked="themeMode === option.value"
            :tabindex="index === activeThemeIndex ? 0 : -1"
            :disabled="themeSaving"
            @click="pickTheme(option.value)"
          >
            <div class="theme-preview-row" aria-hidden="true">
              <div
                v-for="preview in previewThemes(option.value)"
                :key="preview"
                class="theme-preview"
                :class="`${preview}-preview`"
                :data-scheme="schemeTheme"
                :data-theme="preview"
                :data-accent="accentTheme"
              >
                <div class="preview-bar"><span class="preview-mark"></span></div>
                <div class="preview-line" style="width: 70%"></div>
                <div class="preview-line" style="width: 45%"></div>
              </div>
            </div>
            <span class="theme-name"><span class="theme-marker" aria-hidden="true"></span>{{ option.label }}</span>
          </button>
        </div>
      </div>

      <div class="setting-item accent-setting-item">
        <div class="setting-info">
          <div class="setting-text">
            <span class="setting-label">{{ t('settings.appearance.accentLabel') }}</span>
            <span class="setting-desc">{{ t('settings.appearance.accentDesc') }}</span>
          </div>
        </div>
        <Transition name="accent-fade" mode="out-in">
          <div
            v-if="accentPolicy !== 'locked'"
            key="accent-options"
            ref="accentSwitcherRef"
            class="accent-switcher"
            role="radiogroup"
            :aria-label="t('settings.appearance.accentAriaLabel')"
            @keydown="onAccentKeydown"
          >
            <button
              v-for="(item, index) in accentOptions"
              :key="item.value"
              type="button"
              role="radio"
              class="accent-btn"
              :class="{ active: accentTheme === item.value }"
              :aria-checked="accentTheme === item.value"
              :tabindex="index === activeAccentIndex ? 0 : -1"
              :disabled="accentSaving"
              :data-testid="`accent-option-${item.value}`"
              @click="pickAccent(item.value)"
            >
              <span class="accent-swatch" :data-accent="item.value" aria-hidden="true"></span>
              <span class="accent-label">{{ item.label }}</span>
            </button>
          </div>
          <span
            v-else
            key="accent-locked"
            class="accent-locked-hint"
            data-testid="accent-locked-hint"
          >
            {{ t('settings.appearance.accentLockedHint') }}
          </span>
        </Transition>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 界面方案选择区块 */
.scheme-switcher-section {
  padding: 14px 0 16px;
  border-bottom: 1px solid var(--rc-border);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.scheme-section-header {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.scheme-switcher {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 12px;
}

.scheme-btn {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 8px 8px 10px;
  border-radius: var(--rc-radius-lg);
  border: 1px solid var(--rc-card-border);
  background: var(--rc-surface);
  color: var(--rc-text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  box-shadow: var(--rc-card-shadow);
  transition:
    border-color var(--rc-dur) ease,
    box-shadow var(--rc-dur) ease,
    background-color var(--rc-dur) ease;
}

.scheme-btn:hover:not(:disabled) {
  border-color: var(--rc-border-highlight);
}

.scheme-btn.active {
  border-color: var(--rc-accent);
  box-shadow: var(--rc-state-selected-shadow);
}

.scheme-btn:focus-visible {
  outline: none;
  box-shadow: var(--rc-focus-ring);
}

.scheme-btn:disabled {
  opacity: 0.65;
  cursor: not-allowed;
}

/* 局部隔离迷你预览画布：直接受自身 data-scheme / data-theme / data-accent 驱动 */
.scheme-preview {
  width: 100%;
  height: 88px;
  border-radius: var(--rc-radius-md);
  background: var(--rc-canvas);
  border: 1px solid var(--rc-border);
  overflow: hidden;
  display: grid;
  grid-template-columns: 34% 1fr;
  box-sizing: border-box;
}

.scheme-preview-sidebar {
  background: var(--rc-side);
  border-right: 1px solid var(--rc-border);
  padding: 8px 6px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.scheme-preview-nav-item {
  height: 16px;
  border-radius: var(--rc-radius-xs);
  padding: 0 5px;
  display: flex;
  align-items: center;
  gap: 5px;
  border: 1px solid transparent;
}

.scheme-preview-nav-item.is-selected {
  background: var(--rc-state-selected-bg);
  border-color: var(--rc-state-selected-border);
  box-shadow: var(--rc-state-selected-shadow);
}

.scheme-preview-nav-bar {
  width: 3px;
  height: 8px;
  border-radius: var(--rc-marker-radius);
  background: var(--rc-state-selected-bar);
  flex-shrink: 0;
}

.scheme-preview-nav-line {
  display: block;
  height: 4px;
  flex: 1;
  border-radius: var(--rc-radius-full);
  background: var(--rc-text-muted);
  opacity: 0.55;
}

.scheme-preview-nav-item.is-selected .scheme-preview-nav-line {
  background: var(--rc-state-selected-text);
  opacity: 0.9;
}

.scheme-preview-nav-line.short {
  max-width: 62%;
}

.scheme-preview-nav-line.medium {
  max-width: 78%;
}

.scheme-preview-main {
  padding: 9px 10px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.scheme-preview-badges {
  display: flex;
  align-items: center;
  gap: 8px;
}

.scheme-preview-badge {
  width: 26px;
  height: 26px;
  border-radius: var(--rc-radius-sm);
  border: 1px solid var(--rc-border);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.scheme-preview-badge-glyph {
  width: 10px;
  height: 10px;
  border-radius: var(--rc-radius-xs);
}

.scheme-preview-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 7px;
  border-radius: var(--rc-radius-sm);
  background: var(--rc-surface);
  border: 1px solid var(--rc-card-border);
  box-shadow: var(--rc-card-shadow);
}

.scheme-preview-text-line {
  height: 5px;
  width: 50%;
  border-radius: var(--rc-radius-full);
  background: var(--rc-border-highlight);
}

.scheme-preview-cta {
  width: 34px;
  height: 14px;
  border-radius: var(--rc-radius-xs);
  background: var(--rc-btn-primary-bg);
  border: 1px solid var(--rc-btn-primary-border);
  box-shadow: var(--rc-btn-primary-shadow);
  flex-shrink: 0;
}

.scheme-meta {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 0 2px;
}

.scheme-name {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--rc-fs-body);
  color: var(--rc-text-secondary);
}

.scheme-btn.active .scheme-name {
  color: var(--rc-text-primary);
  font-weight: 600;
}

.scheme-btn.active .theme-marker {
  background: var(--rc-accent);
  box-shadow: var(--rc-marker-glow);
}

.scheme-desc {
  font-size: var(--rc-fs-caption);
  color: var(--rc-text-muted);
  line-height: 1.4;
  padding-left: 14px;
}

.theme-switcher-section {
  padding: 12px 0 16px;
  border-bottom: 1px solid var(--rc-border);
}

/* 主题选择：选中项用强调色边框 + 名称前的积木标记（与侧边栏、分段标签同一套选中语言） */
.theme-switcher {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 10px;
}

.theme-btn {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 8px 8px 10px;
  border-radius: var(--rc-radius-lg);
  border: 1px solid var(--rc-border);
  background: var(--rc-surface);
  color: var(--rc-text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--rc-dur) ease;
}

.theme-btn:hover {
  border-color: var(--rc-border-highlight);
}

.theme-btn.active {
  border-color: var(--rc-accent);
}

.theme-btn:focus-visible {
  outline: 2px solid var(--rc-accent);
  outline-offset: 2px;
}

.theme-preview-row {
  display: flex;
}

.theme-preview {
  flex: 1;
  min-width: 0;
  height: 78px;
  border-radius: var(--rc-radius-md);
  padding: 10px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 6px;
  background: var(--rc-canvas);
  box-shadow: inset 0 0 0 1px var(--rc-border);
}

/* 半浅半深：两块拼成一张卡 */
.theme-preview + .theme-preview {
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

.theme-preview:has(+ .theme-preview) {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.preview-bar {
  height: 14px;
  border-radius: var(--rc-radius-xs);
  display: flex;
  align-items: center;
  padding-left: 5px;
  background: var(--rc-surface);
}

.preview-mark {
  width: 4px;
  height: 4px;
  border-radius: var(--rc-marker-radius);
  background: var(--rc-accent);
}

.preview-line {
  height: 6px;
  border-radius: var(--rc-radius-full);
  background: var(--rc-border-highlight);
}

.theme-name {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 2px;
  font-size: var(--rc-fs-body);
}

.theme-btn.active .theme-name {
  color: var(--rc-text-primary);
  font-weight: 600;
}

.theme-marker {
  width: 6px;
  height: 6px;
  border-radius: var(--rc-marker-radius);
  flex-shrink: 0;
  background: transparent;
}

.theme-btn.active .theme-marker {
  background: var(--rc-accent);
  box-shadow: var(--rc-marker-glow);
}

/* 6 款固定主题色选择器 */
.accent-switcher {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.accent-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--rc-radius-md);
  border: 1px solid var(--rc-border);
  background: var(--rc-surface);
  color: var(--rc-text-secondary);
  font: inherit;
  font-size: var(--rc-fs-small);
  cursor: pointer;
  transition: border-color var(--rc-dur) ease, background-color var(--rc-dur) ease, color var(--rc-dur) ease;
}

.accent-btn:hover:not(:disabled) {
  border-color: var(--rc-border-highlight);
  color: var(--rc-text-primary);
}

.accent-btn.active {
  /* 与主题预览卡同一种选中写法：强调色描边，不铺浅橙底 */
  border-color: var(--rc-accent);
  background: var(--rc-surface);
  color: var(--rc-text-primary);
  font-weight: 600;
}

.accent-btn:focus-visible {
  outline: none;
  box-shadow: var(--rc-focus-ring);
}

.accent-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.accent-swatch {
  width: 11px;
  height: 11px;
  border-radius: var(--rc-radius-full);
  flex-shrink: 0;
  background: var(--rc-accent);
  box-shadow: inset 0 0 0 1px var(--rc-h-line);
}

.accent-label {
  line-height: 1;
}

.accent-locked-hint {
  font-size: var(--rc-fs-small);
  color: var(--rc-text-muted);
  padding: 6px 10px;
  border-radius: var(--rc-radius-md);
  background: var(--rc-surface-subtle);
  border: 1px solid var(--rc-border);
}

.accent-fade-enter-active,
.accent-fade-leave-active {
  transition: opacity var(--rc-dur) ease, transform var(--rc-dur) ease;
}

.accent-fade-enter-from,
.accent-fade-leave-to {
  opacity: 0;
  transform: translateY(-2px);
}
</style>
