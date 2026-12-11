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
