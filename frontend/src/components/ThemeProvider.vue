<script setup>
import { ref, computed, onMounted, onUnmounted, provide } from 'vue'
import { getActivePinia } from 'pinia'
import { ConfigProvider, theme as antdTheme } from 'ant-design-vue'
import zhCN from 'ant-design-vue/es/locale/zh_CN'
import enUS from 'ant-design-vue/es/locale/en_US'
import { normalizeAccent, normalizeScheme, resolveAntdThemeTokens } from '@/constants/themes'
import { useLocaleStore } from '@/stores/locale'
import { i18n } from '@/i18n'

const localeStore = getActivePinia() ? useLocaleStore() : null
const antdLocale = computed(() => {
  const current = localeStore ? localeStore.locale : i18n.global.locale.value
  return current === 'en-US' ? enUS : zhCN
})

// 检测当前暗黑模式、UI 方案与固定主题色
const isDarkMode = ref(document.documentElement.classList.contains('dark'))
const currentAccent = ref(normalizeAccent(document.documentElement.dataset.accent))
const currentScheme = ref(normalizeScheme(document.documentElement.dataset.scheme))

// 使用 MutationObserver 监听 document.documentElement 的 class、data-accent 与 data-scheme 变化
let observer = null

const syncFromDom = () => {
  isDarkMode.value = document.documentElement.classList.contains('dark')
  currentAccent.value = normalizeAccent(document.documentElement.dataset.accent)
  currentScheme.value = normalizeScheme(document.documentElement.dataset.scheme)
}

onMounted(() => {
  syncFromDom()
  observer = new MutationObserver(syncFromDom)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-accent', 'data-scheme']
  })
})

onUnmounted(() => {
  if (observer) {
    observer.disconnect()
    observer = null
  }
})

// 实心控件直接取 CSS 变量，不用 antd 由 colorPrimary 推算的色阶：推算出的悬停色会变浅（白字看不清），
// 深色算法还会把主色再压暗一档，和旁边的 RcButton 对不上。
// colorPrimaryBorder 是 antd 键盘焦点描边的颜色；这些都只能按组件覆盖，不能写进全局 token：滑块轨道也取它
const SOLID_CONTROL_TOKEN = {
  colorPrimary: 'var(--rc-accent-fill)',
  colorPrimaryHover: 'var(--rc-accent-fill-hover)',
  colorPrimaryActive: 'var(--rc-accent-fill-hover)',
  colorPrimaryBorder: 'var(--rc-focus-ring-color)'
}

// 计算 Ant Design 主题配置（随 UI 方案、深浅模式与 6 款固定主题色联动）
const themeConfig = computed(() => {
  const modeTokens = resolveAntdThemeTokens(
    currentScheme.value,
    isDarkMode.value,
    currentAccent.value
  ) || {}
  return {
    algorithm: isDarkMode.value
      ? antdTheme.darkAlgorithm
      : antdTheme.defaultAlgorithm,
    token: {
      colorPrimary: modeTokens.colorPrimary,
      colorLink: modeTokens.colorLink,
      colorTextLightSolid: modeTokens.colorTextLightSolid,
      borderRadius: 8,
      // 控件高度只用 24 / 28 / 32 三档：antd 默认的小尺寸是 24，和旁边 28 的 RcButton 对不齐
      controlHeightSM: 28,
      fontSize: 13,
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif',
      colorBgBase: modeTokens.colorBgBase,
      colorBgContainer: modeTokens.colorBgContainer,
      colorBgElevated: modeTokens.colorBgElevated,
      colorBorder: modeTokens.colorBorder,
      colorBorderSecondary: modeTokens.colorBorderSecondary,
      colorTextBase: modeTokens.colorTextBase,
      colorSuccess: modeTokens.colorSuccess,
      colorWarning: modeTokens.colorWarning,
      colorError: modeTokens.colorError,
      colorInfo: modeTokens.colorInfo
    },
    components: {
      Button: SOLID_CONTROL_TOKEN,
      // 勾默认是纯白，落在钛金灰深色的近白填充上看不见
      Checkbox: { ...SOLID_CONTROL_TOKEN, colorWhite: 'var(--rc-accent-contrast)' },
      Switch: SOLID_CONTROL_TOKEN,
      Pagination: { colorPrimaryBorder: SOLID_CONTROL_TOKEN.colorPrimaryBorder }
    }
  }
})

// 向子组件提供 isDarkMode 与 themeScheme 状态
provide('isDarkMode', isDarkMode)
provide('themeScheme', currentScheme)
</script>

<template>
  <ConfigProvider :locale="antdLocale" :theme="themeConfig">
    <slot></slot>
  </ConfigProvider>
</template>
