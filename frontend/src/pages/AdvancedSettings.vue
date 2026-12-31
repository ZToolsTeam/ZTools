<script setup>
import { ChevronRightIcon } from '@lucide/vue'
import {
  ref,
  reactive,
  onMounted,
  onActivated,
  onDeactivated,
  onBeforeUnmount,
  watch,
  nextTick,
  computed
} from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useToast } from '@/composables/useToast'
import { track } from '@edition'
import AppearanceSettings from '@/components/settings/AppearanceSettings.vue'
import BundledPluginsSettings, { queueBundledPluginFocus } from '@/components/settings/BundledPluginsSettings.vue'
import CommonLibsSettings from '@/components/settings/CommonLibsSettings.vue'
import { ROUTES } from '@/router/routes'
import { useAppPreferencesApi } from '@/composables/useAppPreferencesApi'
import {
  DEFAULT_GLOBAL_WAKE_HOTKEY,
  DEFAULT_MOUSE_LONG_PRESS_MS,
  MAX_MOUSE_LONG_PRESS_MS,
  MIN_MOUSE_LONG_PRESS_MS,
  MOUSE_WAKE_OPTIONS,
  parseMouseWakeTrigger,
  syncFullscreenDndToTriggers,
  syncGlobalWakeHotkey,
  syncMouseWakeHook
} from '@/utils/globalWakeHotkey'
import { isMacOS } from '@/utils/platform'
import { isHostDevBuild } from '@/utils/hostDevTools'
import { setWakePreference, windowModeState } from '@/utils/windowMode'
import { resolveErrorMessage } from '@/utils/errorMessage'
import { vSwitchKeyboard } from '@/directives/switchKeyboard'
import ScreenPermissionPanel from '@/components/ScreenPermissionPanel.vue'
import HotkeyCaptureField from '@/components/HotkeyCaptureField.vue'
import ShortcutKeys from '@/components/base/ShortcutKeys.vue'
import RcSegmented from '@/components/base/RcSegmented.vue'
import { RcButton, RcSelect } from '@/components/base'
import PluginHotkeyModal from '@/components/PluginHotkeyModal.vue'
import PluginFeatureHotkeyModal from '@/components/PluginFeatureHotkeyModal.vue'
import CustomQuickLaunchHotkeyModal from '@/components/CustomQuickLaunchHotkeyModal.vue'
import {
  CUSTOM_QUICK_LAUNCH_HOTKEY_QUERY_KEY,
  buildCustomQuickLaunchHotkeyMap
} from '@/utils/customQuickLaunchHotkeys'
import { useNavStore } from '@/stores/nav'
import { usePluginsStore } from '@/stores/plugins'
import {
  PLUGIN_FEATURE_HOTKEY_QUERY_KEY,
  buildPluginFeatureHotkeyItems,
  getPluginFeatureHotkeyItemByTrigger,
  isDeprecatedPluginFeatureHotkeyItem
} from '@/utils/pluginFeatureHotkeys'
import {
  getHotkeyHostCapabilities,
  getHotkeyWaitText,
  getShellReserveWarning,
  interpretRecorderKeydown,
  isDoubleModifierHotkey,
  resetHotkeyRecorderState
} from '@/utils/hotkeyRecorder'
import { buildLaunchHotkeyMap } from '@/utils/launchHotkeyTargets'
import {
  BUILTIN_SHORTCUT_HINTS,
  canonicalizeShellShortcut,
  hasCustomizedShellShortcuts,
  refreshShellShortcuts,
  resetAllShellShortcuts,
  saveShellShortcut
} from '@/utils/shellShortcuts'
import { LOCALE_OPTIONS } from '@/utils/locale'
import {
  LAUNCHER_EMPTY_MODES,
  LAUNCHER_EMPTY_SECTION_IDS,
  launcherEmptyDisplayState,
  refreshLauncherEmptyDisplay,
  saveLauncherEmptyDisplay
} from '@/utils/launcherEmptyDisplay'
import { useLocaleStore } from '@/stores/locale'
import { useAppI18n } from '@/i18n'

const { t } = useAppI18n()
const localeStore = useLocaleStore()
const localeSaving = ref(false)
const localeOptions = computed(() =>
  LOCALE_OPTIONS.map((item) => ({
    value: item.value,
    label: t(item.labelKey)
  }))
)

const onLocaleChange = async (nextLocale) => {
  if (localeSaving.value || localeStore.setting === nextLocale) return
  localeSaving.value = true
  try {
    await localeStore.setLocale(nextLocale)
    success(t('settings.language.saved'))
    track('settings_change', '', { type: 'locale', value: nextLocale })
  } catch (err) {
    error(t('settings.language.saveFailed', { reason: resolveErrorMessage(err, 'common.unknownError') }))
  } finally {
    localeSaving.value = false
  }
}

const { success, error, warning } = useToast()
const {
  getAutostart,
  setAutostart,
  getHotkey,
  setHotkey,
  getMinimizeToTray,
  setMinimizeToTray,
  getShowTrayIcon,
  setShowTrayIcon,
  getCloseConfirm,
  setCloseConfirm
} = useAppPreferencesApi()
const router = useRouter()
const route = useRoute()
const hotkeyPlatform = ref('unknown')
const supportsDoubleModifierHotkeys = ref(false)
const supportsMouseTriggers = ref(false)
const showWindowsWakeExtensions = computed(
  () => supportsDoubleModifierHotkeys.value || supportsMouseTriggers.value
)
const autostartStatus = ref('')
const autostartKnown = ref(false)
const autostartSaving = ref(false)
const autostartDescription = computed(() => ({
  unavailable: t('settings.general.autostart.unavailable'),
  'dev-unsupported': t('settings.general.autostart.devUnsupported'),
  'requires-approval': t('settings.general.autostart.requiresApproval'),
  'disabled-by-system': t('settings.general.autostart.disabledBySystem'),
  'not-found': t('settings.general.autostart.notFound'),
  'not-registered': t('settings.general.autostart.notRegistered')
})[autostartStatus.value] || t('settings.general.autostart.defaultDesc'))

const dataRootInfo = ref(null)
const dataRootBusy = ref(false)
const canChangeDataRoot = computed(() =>
  Boolean(dataRootInfo.value) &&
  dataRootInfo.value.source !== 'portable' &&
  dataRootInfo.value.source !== 'cli'
)
const dataRootDescription = computed(() => {
  const info = dataRootInfo.value
  if (!info) return t('settings.general.dataRoot.unavailable')
  if (info.source === 'portable') return t('settings.general.dataRoot.portableDesc', { path: info.currentPath })
  if (info.source === 'cli') return t('settings.general.dataRoot.cliDesc', { path: info.currentPath })
  if (info.pendingRestart) {
    return t('settings.general.dataRoot.pendingRestart', {
      path: info.currentPath,
      nextPath: info.configuredPath || info.defaultPath
    })
  }
  if (info.fallbackWarning) {
    return t('settings.general.dataRoot.fallbackDesc', {
      path: info.currentPath,
      reason: info.fallbackWarning
    })
  }
  return t('settings.general.dataRoot.defaultDesc', { path: info.currentPath })
})

const callHostDataRoot = async (method, params = {}, options = undefined) => {
  const transport = window.__ztoolsElectron?.transport
  if (typeof transport?.call === 'function') {
    const res = await transport.call(method, params, options)
    return res?.data && typeof res.data === 'object' ? res.data : res
  }
  if (typeof transport?.methods?.[method] === 'function') {
    const req = options?.timeout !== undefined
      ? { params, timeoutMs: options.timeout === Infinity ? 'infinite' : options.timeout }
      : params
    const res = await transport.methods[method](req)
    if (res?.success === false) {
      throw new Error(res?.error?.message || res?.message || method)
    }
    return res?.data && typeof res.data === 'object' ? res.data : res
  }
  return null
}

const loadDataRootInfo = async () => {
  try {
    const res = await callHostDataRoot('system_get_data_root_info', {})
    if (!isUnmounted && res && typeof res.currentPath === 'string') {
      dataRootInfo.value = res
    }
  } catch (e) {
    console.warn('[AdvancedSettings] 读取插件与数据目录失败:', e)
  }
}

const handleChangeDataRoot = async () => {
  if (dataRootBusy.value || !canChangeDataRoot.value) return
  dataRootBusy.value = true
  try {
    const res = await callHostDataRoot('system_set_data_root', { pick: true }, { timeout: Infinity })
    if (!res) {
      error(t('settings.general.dataRoot.unavailable'))
      return
    }
    if (!res.cancelled && typeof res.currentPath === 'string') {
      dataRootInfo.value = res
      if (res.pendingRestart) {
        success(t('settings.general.dataRoot.savedToast'))
      } else {
        success(t('settings.general.dataRoot.unchangedToast'))
      }
    }
  } catch (e) {
    error(t('settings.general.dataRoot.saveFailed', { reason: e?.message || String(e) }))
  } finally {
    dataRootBusy.value = false
  }
}

const handleOpenDataRoot = async () => {
  try {
    const res = await callHostDataRoot('system_open_data_root', {})
    if (!res) error(t('settings.general.dataRoot.unavailable'))
  } catch (e) {
    error(t('settings.general.dataRoot.openFailed', { reason: e?.message || String(e) }))
  }
}

const handleRelaunchForDataRoot = async () => {
  if (dataRootBusy.value) return
  dataRootBusy.value = true
  try {
    const res = await callHostDataRoot('system_relaunch_app', {})
    if (!res) {
      error(t('settings.general.dataRoot.unavailable'))
      return
    }
    success(t('settings.general.dataRoot.restartingToast'))
  } catch (e) {
    error(t('settings.general.dataRoot.restartFailed', { reason: e?.message || String(e) }))
  } finally {
    dataRootBusy.value = false
  }
}

const handleResetDataRoot = async () => {
  if (dataRootBusy.value || !canChangeDataRoot.value) return
  dataRootBusy.value = true
  try {
    const res = await callHostDataRoot('system_set_data_root', { path: null })
    if (!res) {
      error(t('settings.general.dataRoot.unavailable'))
      return
    }
    if (typeof res.currentPath === 'string') {
      dataRootInfo.value = res
      success(t('settings.general.dataRoot.resetToast'))
    }
  } catch (e) {
    error(t('settings.general.dataRoot.saveFailed', { reason: e?.message || String(e) }))
  } finally {
    dataRootBusy.value = false
  }
}
const refreshAutostartStatus = async () => {
  try {
    const status = await window.ztools?.config?.get('system.autostartStatus', '')
    autostartStatus.value = ['enabled', 'requires-approval', 'disabled-by-system', 'not-found', 'not-registered'].includes(status) ? status : ''
  } catch { autostartStatus.value = '' }
}

// 设置页 6 个主 Tab 及其查询参数别名映射（唯一信源）
const settingsTabOptions = computed(() => [
  { value: 'general', label: t('settings.tabs.general') },
  { value: 'launcher', label: t('settings.tabs.launcher') },
  { value: 'shortcuts', label: t('settings.tabs.shortcuts') },
  { value: 'bundled', label: t('settings.tabs.bundled') },
  { value: 'privacy', label: t('settings.tabs.privacy') },
  { value: 'storage', label: t('settings.tabs.storage') }
])

const SETTINGS_TAB_ALIASES = Object.freeze({
  general: 'general',
  appearance: 'general',
  launcher: 'launcher',
  shortcuts: 'shortcuts',
  hotkey: 'shortcuts',
  hotkeys: 'shortcuts',
  bundled: 'bundled',
  privacy: 'privacy',
  permission: 'privacy',
  permissions: 'privacy',
  storage: 'storage',
  commonlibs: 'storage',
  tools: 'storage'
})

function resolveSettingsTab(rawTab) {
  if (typeof rawTab !== 'string') return null
  const normalized = rawTab.trim().toLowerCase()
  if (!normalized || !Object.hasOwn(SETTINGS_TAB_ALIASES, normalized)) return null
  return SETTINGS_TAB_ALIASES[normalized]
}

const activeTab = ref(resolveSettingsTab(route?.query?.tab) || 'general')
const activeTabLabel = computed(
  () => settingsTabOptions.value.find((item) => item.value === activeTab.value)?.label || t('settings.tabs.general')
)

const pluginsStore = usePluginsStore()
// 启动快捷键弹窗引用
const pluginHotkeyModalRef = ref(null)
const pluginFeatureHotkeyModalRef = ref(null)
const customQuickLaunchHotkeyModalRef = ref(null)
const launchShortcutButton = ref(null)
const featureShortcutButton = ref(null)
const customQuickLaunchShortcutButton = ref(null)
const bundledPluginsSettingsRef = ref(null)
// 启动快捷键已配置数量（缓存值，避免必须打开弹窗才能显示）
const pluginHotkeyCount = ref(0)
const pluginFeatureHotkeyCount = ref(0)
const customQuickLaunchHotkeyCount = ref(0)
// 启动快捷键映射缓存（仅用于设置页展示已配置数量）
const pluginHotkeyMapCache = ref({})
// 最近一次拉取的原始触发器列表（供已安装插件集合变动时无额外 IPC 重算功能快捷键数量）
const latestFeatureTriggers = ref([])

const settings = reactive({
  autostart: false,
  hotkey: DEFAULT_GLOBAL_WAKE_HOTKEY,
  wakePreference: windowModeState.wakePreference || 'launcher',
  minimizeToTray: true,
  showTrayIcon: true,
  closeConfirm: true,
  mouseWakeMode: 'off',
  mouseLongPressMs: DEFAULT_MOUSE_LONG_PRESS_MS,
  fullscreenDnd: false
})
const wakeHotkeyFieldRef = ref(null)
const hotkeyRecording = ref(false)
const hotkeyRecordingText = ref('')
const hotkeyRecordingIsKeys = ref(false)
const hotkeySaving = ref(false)
const wakeHotkeyInactive = ref(false)
const activeShellShortcutId = ref('')
const shellShortcutRecordingText = ref('')
const shellShortcutRecordingIsKeys = ref(false)
const savingShellShortcutId = ref('')
const restoringShellShortcuts = ref(false)
const shellShortcutFieldRefs = new Map()
const effectiveShellPlatform = computed(() =>
  hotkeyPlatform.value === 'windows' || hotkeyPlatform.value === 'macos'
    ? hotkeyPlatform.value
    : (isMacOS() ? 'macos' : 'windows')
)
const hasShellShortcutChanges = computed(() => hasCustomizedShellShortcuts())
const mouseWakeSaving = ref(false)
const fullscreenDndSaving = ref(false)
const launcherDisplaySaving = ref(false)

const launcherEmptyModeOptions = computed(() => [
  { value: LAUNCHER_EMPTY_MODES.PINNED, label: t('settings.launcher.emptyDisplay.modes.pinned') },
  { value: LAUNCHER_EMPTY_MODES.RECENT, label: t('settings.launcher.emptyDisplay.modes.recent') },
  { value: LAUNCHER_EMPTY_MODES.NONE, label: t('settings.launcher.emptyDisplay.modes.none') }
])

const launcherPinnedSectionItems = computed(() =>
  LAUNCHER_EMPTY_SECTION_IDS.map((id) => ({
    id,
    label: t(`settings.launcher.emptyDisplay.sections.${id}`),
    desc: t(`settings.launcher.emptyDisplay.sections.${id}Desc`),
    checked: Boolean(launcherEmptyDisplayState.sections[id])
  }))
)

const isAllLauncherPinnedSectionsOff = computed(
  () =>
    launcherEmptyDisplayState.mode === LAUNCHER_EMPTY_MODES.PINNED &&
    LAUNCHER_EMPTY_SECTION_IDS.every((id) => !launcherEmptyDisplayState.sections[id])
)

const onLauncherEmptyModeChange = async (nextMode) => {
  if (launcherDisplaySaving.value || launcherEmptyDisplayState.mode === nextMode) return
  launcherDisplaySaving.value = true
  try {
    await saveLauncherEmptyDisplay({ mode: nextMode })
    success(t('settings.launcher.emptyDisplay.saved'))
    track('settings_change', '', { type: 'launcher_empty_mode', value: nextMode })
  } catch (err) {
    error(t('settings.launcher.emptyDisplay.saveFailed', { reason: resolveErrorMessage(err, 'common.unknownError') }))
  } finally {
    launcherDisplaySaving.value = false
  }
}

const onLauncherPinnedSectionToggle = async (sectionId, checked) => {
  if (launcherDisplaySaving.value) return
  launcherDisplaySaving.value = true
  try {
    await saveLauncherEmptyDisplay({
      sections: { [sectionId]: Boolean(checked) }
    })
    success(t('settings.launcher.emptyDisplay.saved'))
    track('settings_change', '', { type: 'launcher_pinned_section', section: sectionId, enabled: Boolean(checked) })
  } catch (err) {
    error(t('settings.launcher.emptyDisplay.saveFailed', { reason: resolveErrorMessage(err, 'common.unknownError') }))
  } finally {
    launcherDisplaySaving.value = false
  }
}

// 读取登录项状态；失败时界面显示错误与「重试」，不用重新打开设置
const loadAutostart = async () => {
  autostartKnown.value = false
  // 开发版（未打包）主进程不修改系统登录项，跨平台统一禁用开关，避免污染 electron.exe 启动项
  if (await isHostDevBuild()) {
    autostartStatus.value = 'dev-unsupported'
    return
  }
  try {
    settings.autostart = await getAutostart()
    autostartKnown.value = true
    await refreshAutostartStatus()
  } catch (e) {
    console.error('Failed to load autostart:', e)
    autostartStatus.value = 'unavailable'
  }
}

/** 单次拉取原生触发器列表，供多个子配置加载器复用，避免重复 IPC */
const fetchTriggersList = async () => {
  try {
    if (!window.ztools?.trigger?.list) return null
    const result = await window.ztools.trigger.list()
    if (isUnmounted) return null
    const triggers = result?.data || result || []
    return Array.isArray(triggers) ? triggers : null
  } catch (e) {
    console.warn('[AdvancedSettings] 读取触发器列表失败:', e)
    return null
  }
}

/** 从原生触发器列表同步鼠标快捷唤醒与全屏免打扰状态 */
const loadTriggerWakePreferences = async (prefetchedTriggers) => {
  try {
    let triggers = prefetchedTriggers
    if (triggers === undefined) {
      triggers = await fetchTriggersList()
    }
    if (isUnmounted || !Array.isArray(triggers)) return

    const mouseConfig = parseMouseWakeTrigger(triggers)
    settings.mouseWakeMode = mouseConfig.mode
    settings.mouseLongPressMs = mouseConfig.longPressMs

    const doubleHotkey = triggers.find(
      (trigger) =>
        trigger?.type === 'hotkey' &&
        isDoubleModifierHotkey(trigger?.config?.key)
    )
    if (mouseConfig.exists) {
      settings.fullscreenDnd = mouseConfig.fullscreenDnd
    } else if (doubleHotkey) {
      settings.fullscreenDnd = doubleHotkey.config?.fullscreenDnd !== false
    } else {
      // 默认开启全屏游戏/演示免打扰，与原生钩子默认策略一致
      settings.fullscreenDnd = true
    }
  } catch (e) {
    console.warn('[AdvancedSettings] 读取触发器唤醒扩展配置失败:', e)
  }
}

const loadSettings = async () => {
  let sharedTriggers = null
  try {
    await Promise.all([
      loadAutostart(),
      loadDataRootInfo(),
      // 空串表示用户已关闭全局唤醒，按原样显示「点击设置」，不能套默认值
      (async () => {
        try {
          const val = await getHotkey()
          if (!isUnmounted) settings.hotkey = val
        } catch (e) {
          console.error('Failed to load wake hotkey:', e)
          error(t('settings.shortcuts.wakeHotkey.loadFailed'))
        }
      })(),
      // 以下两项读取失败时保留默认值，开关仍可操作并重新保存
      (async () => {
        try {
          const val = await getMinimizeToTray()
          if (!isUnmounted) settings.minimizeToTray = val
        } catch (e) {
          console.warn('读取最小化到托盘设置失败，使用默认值:', e)
        }
      })(),
      (async () => {
        try {
          const val = await getCloseConfirm()
          if (!isUnmounted) settings.closeConfirm = val
        } catch (e) {
          console.warn('读取退出确认设置失败，使用默认值:', e)
        }
      })(),
      // getShowTrayIcon 读取失败时返回默认值 true，不会抛错
      (async () => {
        const val = await getShowTrayIcon()
        if (!isUnmounted) settings.showTrayIcon = val
      })(),
      (async () => {
        sharedTriggers = await fetchTriggersList()
        if (!isUnmounted && sharedTriggers !== null) {
          await loadTriggerWakePreferences(sharedTriggers)
        }
      })(),
      refreshLauncherEmptyDisplay(),
      refreshShellShortcuts()
    ])
    if (!isUnmounted) {
      settings.wakePreference = windowModeState.wakePreference || 'launcher'
      // 以 TriggerService 真实注册态为准，避免配置有键但底层未生效时产生假生效错觉
      if (Array.isArray(sharedTriggers)) {
        const wakeTrigger = sharedTriggers.find((item) => item?.id === 'global_wake_hotkey')
        if (wakeTrigger) {
          const triggerKey = typeof wakeTrigger.config?.key === 'string' ? wakeTrigger.config.key.trim() : ''
          settings.hotkey = wakeTrigger.enabled !== false ? triggerKey : ''
          wakeHotkeyInactive.value = Boolean(
            wakeTrigger.enabled !== false &&
            triggerKey &&
            wakeTrigger.effectiveEnabled === false
          )
        } else {
          wakeHotkeyInactive.value = Boolean(settings.hotkey)
        }
      } else {
        wakeHotkeyInactive.value = false
      }
    }
  } catch (e) {
    console.error('Failed to load settings:', e)
    error(t('settings.loadFailed'))
  }
  return sharedTriggers
}

const wakeOptions = computed(() => [
  { value: 'launcher', label: t('settings.shortcuts.wakePreference.launcher') },
  { value: 'dashboard', label: t('settings.shortcuts.wakePreference.dashboard') }
])
const mouseWakeOptions = computed(() =>
  MOUSE_WAKE_OPTIONS.map((item) => ({
    ...item,
    label: t(`settings.shortcuts.mouseWake.options.${item.value}`)
  }))
)
const builtinShortcutHints = computed(() =>
  BUILTIN_SHORTCUT_HINTS.map((item) => ({
    id: item.id,
    key: item.key,
    editable: item.editable,
    defaultCombo: item.defaultCombo,
    combo: item.combo,
    label: item.id ? t(`settings.shortcuts.builtins.${item.id}`) : item.label
  }))
)

const registerShellShortcutFieldRef = (id, el) => {
  if (el) {
    shellShortcutFieldRefs.set(id, el)
  } else {
    shellShortcutFieldRefs.delete(id)
  }
}
const onWakePreferenceChange = (val) => {
  try {
    settings.wakePreference = val
    setWakePreference(val)
    success(
      val === 'launcher'
        ? t('settings.shortcuts.wakePreference.savedLauncher')
        : t('settings.shortcuts.wakePreference.savedDashboard')
    )
  } catch (err) {
    error(t('settings.shortcuts.wakePreference.saveFailed', { reason: resolveErrorMessage(err, 'common.unknownError') }))
  }
}

const saveAutostart = async enabled => {
  if (!autostartKnown.value || autostartSaving.value) return
  const target = Boolean(enabled)
  autostartSaving.value = true
  try {
    if (!(await setAutostart(target))) throw new Error('autostart save failed')
    const actual = await getAutostart()
    settings.autostart = actual
    await refreshAutostartStatus()
    if (actual !== target) throw new Error('autostart state mismatch')
    success(
      autostartStatus.value === 'requires-approval'
        ? t('settings.general.autostart.requiresApprovalToast')
        : t('settings.general.autostart.saved')
    )
  } catch {
    try {
      settings.autostart = await getAutostart()
      await refreshAutostartStatus()
    } catch {
      autostartKnown.value = false
      autostartStatus.value = 'unavailable'
    }
    error(t('settings.general.autostart.saveFailed'))
  } finally {
    autostartSaving.value = false
  }
}

/** 刷新宿主托盘与全局热键展示 */
const reloadHostHotkeys = async () => {
  try {
    await window.ztools?.sys?.reloadHotkeys?.()
  } catch (err) {
    console.warn('[AdvancedSettings] 刷新宿主快捷键配置失败:', err)
  }
}

// 全局唤醒快捷键单独保存：其它设置保存时不能连带改写它
const saveWakeHotkey = async (nextHotkey = settings.hotkey) => {
  if (hotkeySaving.value) return false
  const previousHotkey = settings.hotkey
  const targetHotkey = typeof nextHotkey === 'string' ? nextHotkey : ''
  hotkeySaving.value = true
  try {
    // 双向冲突预检：检查是否与已注册的插件快捷键或系统内置热键冲突
    if (targetHotkey && window.ztools?.trigger?.checkConflict) {
      const conflictResult = await window.ztools.trigger.checkConflict(
        targetHotkey,
        'system',
        'global_wake_hotkey'
      )
      const conflictData = conflictResult?.data || conflictResult || {}
      if (conflictData.hasConflict && conflictData.conflicts?.length > 0) {
        const names = conflictData.conflicts
          .map((item) => item.pluginName || item.pluginId || t('settings.shortcuts.wakeHotkey.builtinFallbackName'))
          .join(t('settings.shortcuts.wakeHotkey.listSeparator'))
        error(t('settings.shortcuts.wakeHotkey.conflict', { names }))
        return false
      }
    }

    settings.hotkey = targetHotkey
    if (!(await setHotkey(targetHotkey))) {
      settings.hotkey = previousHotkey
      error(t('settings.shortcuts.wakeHotkey.saveFailed'))
      return false
    }
    let result
    try {
      result = await syncGlobalWakeHotkey({
        hotkey: targetHotkey,
        fullscreenDnd: settings.fullscreenDnd
      })
    } catch (err) {
      settings.hotkey = previousHotkey
      await setHotkey(previousHotkey)
      console.error('同步全局快捷键失败:', err)
      error(t('settings.shortcuts.wakeHotkey.registerFailed', { reason: resolveErrorMessage(err, 'common.unknownError') }))
      return false
    }
    if (!result.success) {
      settings.hotkey = previousHotkey
      await setHotkey(previousHotkey)
      const reasonMessages = {
        trigger_unavailable: t('settings.shortcuts.wakeHotkey.reasons.trigger_unavailable'),
        trigger_list_failed: t('settings.shortcuts.wakeHotkey.reasons.trigger_list_failed'),
        trigger_register_failed: t('settings.shortcuts.wakeHotkey.reasons.trigger_register_failed'),
        trigger_unregister_failed: t('settings.shortcuts.wakeHotkey.reasons.trigger_unregister_failed')
      }
      const rawDetail = result.message
        ? resolveErrorMessage({ error: result.message }, 'common.unknownError')
        : ''
      const detail = rawDetail && rawDetail !== t('common.unknownError') ? rawDetail : ''
      let message
      if (result.reason === 'trigger_register_failed') {
        if (result.rollbackFailed) {
          message = detail || reasonMessages.trigger_register_failed
          message += t('settings.shortcuts.wakeHotkey.rollbackFailedSuffix')
        } else {
          const hint = supportsDoubleModifierHotkeys.value
            ? t('settings.shortcuts.wakeHotkey.registerFailedHintWithDoubleTap')
            : t('settings.shortcuts.wakeHotkey.registerFailedHint')
          if (previousHotkey) {
            message = detail
              ? t('settings.shortcuts.wakeHotkey.registerFailedKeptWithDetail', { detail, hint })
              : t('settings.shortcuts.wakeHotkey.registerFailedKept', { hint })
          } else {
            message = detail
              ? t('settings.shortcuts.wakeHotkey.registerFailedWithDetail', { detail, hint })
              : t('settings.shortcuts.wakeHotkey.registerFailedNoPrevious', { hint })
          }
        }
      } else {
        const baseReason = reasonMessages[result.reason] || t('settings.shortcuts.wakeHotkey.reasons.default')
        message = detail
          ? t('settings.shortcuts.wakeHotkey.reasonDetailFormat', { reason: baseReason, detail })
          : baseReason
        if (result.rollbackFailed) message += t('settings.shortcuts.wakeHotkey.rollbackFailedSuffix')
      }
      console.warn('全局唤醒快捷键同步失败:', result)
      error(t('settings.shortcuts.wakeHotkey.syncFailed', { reason: message }))
      return false
    }
    wakeHotkeyInactive.value = false
    await reloadHostHotkeys()
    success(targetHotkey ? t('settings.shortcuts.wakeHotkey.saved') : t('settings.shortcuts.wakeHotkey.disabled'))
    const reserveWarning = getShellReserveWarning(targetHotkey)
    if (reserveWarning) {
      warning(reserveWarning)
    }
    track('settings_change', '', { type: 'wake_hotkey' })
    return true
  } finally {
    hotkeySaving.value = false
  }
}

/** 恢复全局唤醒快捷键为默认 Alt+Space */
const restoreDefaultHotkey = async () => {
  await saveWakeHotkey(DEFAULT_GLOBAL_WAKE_HOTKEY)
}

/** 保存 Windows 鼠标快捷唤醒设置 */
const saveMouseWakeSetting = async () => {
  if (mouseWakeSaving.value) return
  mouseWakeSaving.value = true
  try {
    const result = await syncMouseWakeHook({
      mode: settings.mouseWakeMode,
      longPressMs: settings.mouseLongPressMs,
      fullscreenDnd: settings.fullscreenDnd
    })
    if (!result.success) {
      await loadTriggerWakePreferences()
      const detail = result.message ? resolveErrorMessage({ error: result.message }, 'common.unknownError') : ''
      const hasDetail = Boolean(detail && detail !== t('common.unknownError'))
      error(
        hasDetail
          ? t('settings.shortcuts.mouseWake.saveFailedWithReason', { reason: detail })
          : t('settings.shortcuts.mouseWake.saveFailed')
      )
      return
    }
    await reloadHostHotkeys()
    success(
      settings.mouseWakeMode === 'off'
        ? t('settings.shortcuts.mouseWake.disabled')
        : t('settings.shortcuts.mouseWake.saved')
    )
    track('settings_change', '', { type: 'mouse_wake_hook' })
  } catch (err) {
    console.error('保存鼠标快捷唤醒失败:', err)
    await loadTriggerWakePreferences()
    error(t('settings.shortcuts.mouseWake.saveFailedWithReason', { reason: resolveErrorMessage(err, 'common.unknownError') }))
  } finally {
    mouseWakeSaving.value = false
  }
}

/** 保存全屏游戏 / 演示免打扰设置并同步到相关触发器 */
const saveFullscreenDnd = async (checked) => {
  if (fullscreenDndSaving.value) return
  const enabled = Boolean(checked)
  const previous = !enabled
  fullscreenDndSaving.value = true
  try {
    const result = await syncFullscreenDndToTriggers(enabled)
    if (!result.success) {
      settings.fullscreenDnd = previous
      const detail = result.message ? resolveErrorMessage({ error: result.message }, 'common.unknownError') : ''
      const hasDetail = Boolean(detail && detail !== t('common.unknownError'))
      error(
        hasDetail
          ? t('settings.shortcuts.fullscreenDnd.saveFailedWithReason', { reason: detail })
          : t('settings.shortcuts.fullscreenDnd.saveFailed')
      )
      return
    }
    settings.fullscreenDnd = enabled
    await reloadHostHotkeys()
    success(
      enabled
        ? t('settings.shortcuts.fullscreenDnd.enabled')
        : t('settings.shortcuts.fullscreenDnd.disabled')
    )
    track('settings_change', '', { type: 'fullscreen_dnd' })
  } catch (err) {
    console.error('保存全屏免打扰设置失败:', err)
    settings.fullscreenDnd = previous
    error(t('settings.shortcuts.fullscreenDnd.saveFailedWithReason', { reason: resolveErrorMessage(err, 'common.unknownError') }))
  } finally {
    fullscreenDndSaving.value = false
  }
}

// 托盘图标的叫法随系统：macOS 是顶部菜单栏，Windows 是任务栏右下角
const trayIconLabel = computed(() =>
  isMacOS() ? t('settings.general.tray.iconLabelMac') : t('settings.general.tray.iconLabelWin')
)
const trayIconDesc = computed(() =>
  isMacOS() ? t('settings.general.tray.iconDescMac') : t('settings.general.tray.iconDescWin')
)
const minimizeToTrayLabel = computed(() =>
  isMacOS() ? t('settings.general.tray.minimizeLabelMac') : t('settings.general.tray.minimizeLabelWin')
)
const closeConfirmDesc = computed(() =>
  isMacOS() ? t('settings.general.tray.closeConfirmDescMac') : t('settings.general.tray.closeConfirmDescWin')
)

const saveShowTrayIcon = async (checked) => {
  const ok = await setShowTrayIcon(!!checked)
  if (!ok) {
    settings.showTrayIcon = !checked
    error(t('settings.general.tray.iconSaveFailed', { label: trayIconLabel.value }))
    return
  }
  success(
    checked
      ? t('settings.general.tray.iconShown', { label: trayIconLabel.value })
      : t('settings.general.tray.iconHidden', { label: trayIconLabel.value })
  )
  track('settings_change', '', { type: 'tray_icon' })
}

// 两个 setter 失败时返回 false 而不抛错，必须检查返回值；失败后从配置重新读取，界面与实际保存的值保持一致
const saveTraySettings = async () => {
  const saved = await setMinimizeToTray(!!settings.minimizeToTray) &&
    await setCloseConfirm(!!settings.closeConfirm)
  if (!saved) {
    settings.minimizeToTray = await getMinimizeToTray()
    settings.closeConfirm = await getCloseConfirm()
    error(t('settings.general.tray.windowCloseSaveFailed'))
    return
  }
  success(t('settings.general.tray.windowCloseSaved'))
  track('settings_change', '', { type: 'tray' })
}

const handleWakeHotkeyKeydown = async (event) => {
  event?.preventDefault?.()
  event?.stopPropagation?.()
  if (!hotkeyRecording.value || hotkeySaving.value) return

  const result = interpretRecorderKeydown(event, {
    platform: hotkeyPlatform.value,
    allowDoubleTap: supportsDoubleModifierHotkeys.value
  })
  if (result.action === 'cancel') {
    stopHotkeyRecording(true)
    return
  }
  if (result.action === 'clear') {
    stopHotkeyRecording(true)
    if (settings.hotkey) {
      await clearHotkey()
    }
    return
  }
  hotkeyRecordingText.value = result.text
  hotkeyRecordingIsKeys.value = result.isKeys
  if (result.action !== 'valid') return
  stopHotkeyRecording(true)
  await saveWakeHotkey(result.hotkey)
}

const clearHotkey = async () => {
  await saveWakeHotkey('')
}

const startHotkeyRecording = () => {
  if (hotkeySaving.value) return
  stopShellShortcutRecording(false)
  resetHotkeyRecorderState()
  hotkeyRecording.value = true
  hotkeyRecordingText.value = ''
  hotkeyRecordingIsKeys.value = false
}

const checkShellGlobalOverlapWarning = (combo) => {
  const canonical = canonicalizeShellShortcut(combo)
  if (!canonical) return
  if (settings.hotkey && canonicalizeShellShortcut(settings.hotkey) === canonical) {
    warning(
      t('settings.shortcuts.common.globalOverlapWarning', {
        target: t('settings.shortcuts.wakeHotkey.label')
      })
    )
  }
}

const commitShellShortcut = async (item, nextCombo) => {
  if (!item?.editable || savingShellShortcutId.value || restoringShellShortcuts.value) return false
  savingShellShortcutId.value = item.id
  try {
    const result = await saveShellShortcut(item.id, nextCombo)
    if (!result.success) {
      if (result.reason === 'conflict' && result.conflict?.label) {
        error(t('settings.shortcuts.common.conflict', { label: result.conflict.label }))
      } else {
        error(t('settings.shortcuts.common.saveFailed'))
      }
      return false
    }
    if (!result.unchanged) {
      success(
        result.combo
          ? t('settings.shortcuts.common.saved', { label: item.label })
          : t('settings.shortcuts.common.cleared', { label: item.label })
      )
      if (result.combo) {
        checkShellGlobalOverlapWarning(result.combo)
      }
      track('settings_change', '', { type: 'shell_shortcut', id: item.id })
    }
    return true
  } finally {
    savingShellShortcutId.value = ''
  }
}

const clearShellShortcut = async (item) => {
  if (!item?.editable || !item.combo) return
  await commitShellShortcut(item, '')
}

const startShellShortcutRecording = (item) => {
  if (!item?.editable || savingShellShortcutId.value || restoringShellShortcuts.value) return
  stopHotkeyRecording(false)
  if (activeShellShortcutId.value && activeShellShortcutId.value !== item.id) {
    stopShellShortcutRecording(false)
  }
  resetHotkeyRecorderState()
  activeShellShortcutId.value = item.id
  shellShortcutRecordingText.value = ''
  shellShortcutRecordingIsKeys.value = false
}

const handleShellShortcutKeydown = async (item, event) => {
  event?.preventDefault?.()
  event?.stopPropagation?.()
  if (activeShellShortcutId.value !== item.id || savingShellShortcutId.value) return

  const result = interpretRecorderKeydown(event, {
    platform: effectiveShellPlatform.value,
    allowDoubleTap: false,
    allowShellKeys: true
  })
  if (result.action === 'cancel') {
    stopShellShortcutRecording(true)
    return
  }
  if (result.action === 'clear') {
    stopShellShortcutRecording(true)
    if (item.combo) {
      await clearShellShortcut(item)
    }
    return
  }
  shellShortcutRecordingText.value = result.text
  shellShortcutRecordingIsKeys.value = result.isKeys
  if (result.action !== 'valid') return
  stopShellShortcutRecording(true)
  await commitShellShortcut(item, result.hotkey)
}

const restoreDefaultShellShortcuts = async () => {
  if (restoringShellShortcuts.value || savingShellShortcutId.value || !hasShellShortcutChanges.value) return
  stopShellShortcutRecording(false)
  restoringShellShortcuts.value = true
  try {
    const result = await resetAllShellShortcuts()
    if (!result.success) {
      error(t('settings.shortcuts.common.saveFailed'))
      return
    }
    success(t('settings.shortcuts.common.restored'))
    track('settings_change', '', { type: 'shell_shortcut_reset' })
  } finally {
    restoringShellShortcuts.value = false
  }
}

/** 从 Delphi 端加载插件的启动快捷键数据并缓存（支持复用外部已拉取的 triggers） */
async function loadPluginHotkeyCount(prefetchedTriggers) {
  try {
    let triggers = prefetchedTriggers
    if (triggers === undefined) {
      if (!window.ztools?.trigger) return
      const result = await window.ztools.trigger.list()
      if (isUnmounted) return
      triggers = result?.data || result || []
    }
    if (!Array.isArray(triggers)) return
    const map = buildLaunchHotkeyMap(
      triggers,
      getPluginFeatureHotkeyItemByTrigger
    )
    pluginHotkeyMapCache.value = map
    pluginHotkeyCount.value = Object.keys(map).length
    // 如果弹窗已打开（详情页跳转场景），通知弹窗更新数据
    pluginHotkeyModalRef.value?.updateMap(map)
  } catch (e) {
    console.warn('[AdvancedSettings] 加载启动快捷键数量失败:', e)
  }
}

function recalculatePluginFeatureHotkeyCount(triggers) {
  if (!Array.isArray(triggers)) return
  const visibleItems = buildPluginFeatureHotkeyItems(pluginsStore.installedPlugins)
  const visibleItemIds = new Set(visibleItems.map((item) => item.id))
  let count = 0

  for (const trigger of triggers) {
    const item = getPluginFeatureHotkeyItemByTrigger(trigger, visibleItems)
    if (item && !isDeprecatedPluginFeatureHotkeyItem(item) && visibleItemIds.has(item.id)) {
      count += 1
    }
  }

  pluginFeatureHotkeyCount.value = count
}

async function loadPluginFeatureHotkeyCount(prefetchedTriggers) {
  try {
    let triggers = prefetchedTriggers
    if (triggers === undefined) {
      if (!window.ztools?.trigger) return
      const result = await window.ztools.trigger.list()
      if (isUnmounted) return
      triggers = result?.data || result || []
    }
    if (!Array.isArray(triggers)) return
    latestFeatureTriggers.value = triggers
    recalculatePluginFeatureHotkeyCount(triggers)
  } catch (e) {
    console.warn('[AdvancedSettings] 加载功能快捷键数量失败:', e)
  }
}

async function loadCustomQuickLaunchHotkeyCount(prefetchedTriggers) {
  try {
    let triggers = prefetchedTriggers
    if (triggers === undefined) {
      if (!window.ztools?.trigger) return
      const result = await window.ztools.trigger.list()
      if (isUnmounted) return
      triggers = result?.data || result || []
    }
    if (!Array.isArray(triggers)) return
    const map = buildCustomQuickLaunchHotkeyMap(triggers)
    customQuickLaunchHotkeyCount.value = Object.values(map).filter((entry) => Boolean(entry?.key)).length
  } catch (e) {
    console.warn('[AdvancedSettings] 加载自定义快捷项快捷键数量失败:', e)
  }
}

watch(
  () => (pluginsStore.installedPlugins || []).map((p) => String(p?.pluginId || p?.id || '').toLowerCase()).join('|'),
  () => {
    if (isUnmounted || !isPageActive.value || !hasCompletedInitialMount) return
    if (latestFeatureTriggers.value.length > 0) {
      recalculatePluginFeatureHotkeyCount(latestFeatureTriggers.value)
    }
  }
)

// 弹窗是从插件详情页的「设置快捷键」打开的：关闭后回到详情，中途离开设置页即作废
let returnToDetailsOnClose = false

/** 打开插件快捷键弹窗；支持传入 pluginId 自动筛选定位目标插件，只有详情页跳转过来时会带 */
function openPluginHotkeyModal(pluginId = '') {
  returnToDetailsOnClose = Boolean(pluginId) && isPageActive.value
  pluginHotkeyModalRef.value?.show(pluginId ? { pluginId } : undefined)
}

function onPluginHotkeyModalClosed() {
  if (returnToDetailsOnClose) {
    returnToDetailsOnClose = false
    router.back()
    return
  }
  launchShortcutButton.value?.focus({ preventScroll: true })
}

function openPluginFeatureHotkeyModal() {
  pluginFeatureHotkeyModalRef.value?.show()
}

function openCustomQuickLaunchHotkeyModal(pinKey = '') {
  customQuickLaunchHotkeyModalRef.value?.show(pinKey ? { pinKey } : undefined)
}

/** 弹窗内增删快捷键后更新缓存数量 */
function onPluginHotkeyCountUpdate(count) {
  pluginHotkeyCount.value = count
}

function onPluginFeatureHotkeyCountUpdate(count) {
  pluginFeatureHotkeyCount.value = count
}

function onCustomQuickLaunchHotkeyCountUpdate(count) {
  customQuickLaunchHotkeyCount.value = count
}

const stopHotkeyRecording = (restoreFocus = false) => {
  if (hotkeyRecording.value) {
    hotkeyRecording.value = false
    hotkeyRecordingText.value = ''
    hotkeyRecordingIsKeys.value = false
    wakeHotkeyFieldRef.value?.blurInput?.({ restoreFocus })
  }
  resetHotkeyRecorderState()
}

const stopShellShortcutRecording = (restoreFocus = false) => {
  const currentId = activeShellShortcutId.value
  if (currentId) {
    activeShellShortcutId.value = ''
    shellShortcutRecordingText.value = ''
    shellShortcutRecordingIsKeys.value = false
    shellShortcutFieldRefs.get(currentId)?.blurInput?.({ restoreFocus })
  }
  resetHotkeyRecorderState()
}

const stopAllHotkeyRecording = () => {
  stopHotkeyRecording(false)
  stopShellShortcutRecording(false)
}

watch(activeTab, (tab) => {
  if (tab !== 'shortcuts') {
    stopAllHotkeyRecording()
  }
})

let hasCompletedInitialMount = false
let isConsumingRouteQuery = false
let isUnmounted = false
const isPageActive = ref(true)

const clearRouteQueries = async (keys) => {
  const currentQuery = route?.query || {}
  const nextQuery = { ...currentQuery }
  let changed = false
  for (const key of keys) {
    if (nextQuery[key] !== undefined) {
      nextQuery[key] = undefined
      changed = true
    }
  }
  if (!changed) return
  try {
    await router.replace({ query: nextQuery })
  } catch (err) {
    console.warn('[AdvancedSettings] 清理设置页查询参数失败:', err)
  }
}

const focusBundledTarget = async (targetId) => {
  activeTab.value = 'bundled'
  await clearRouteQueries(['manageBundled'])
  if (isUnmounted) return
  await nextTick()
  if (isUnmounted) return
  if (bundledPluginsSettingsRef.value?.focusPlugin) {
    queueBundledPluginFocus('')
    await bundledPluginsSettingsRef.value.focusPlugin(targetId)
  } else {
    queueBundledPluginFocus(targetId)
  }
}

const consumeRouteQuery = async () => {
  if (isConsumingRouteQuery || isUnmounted) return
  const query = route?.query || {}
  const resolvedTab = resolveSettingsTab(query.tab)
  const shouldOpenPluginHotkey = query.openPluginHotkey === 'true'
  const targetPluginId = typeof query.pluginId === 'string' ? query.pluginId.trim() : ''
  const shouldOpenFeatureHotkey = query[PLUGIN_FEATURE_HOTKEY_QUERY_KEY] === 'true'
  const shouldOpenCustomQuickLaunchHotkey = query[CUSTOM_QUICK_LAUNCH_HOTKEY_QUERY_KEY] === 'true'
  const targetPinKey = typeof query.pinKey === 'string' ? query.pinKey.trim() : ''
  const manageBundledId = typeof query.manageBundled === 'string' ? query.manageBundled.trim() : ''

  if (
    !resolvedTab &&
    !shouldOpenPluginHotkey &&
    !shouldOpenFeatureHotkey &&
    !shouldOpenCustomQuickLaunchHotkey &&
    !manageBundledId
  ) {
    return
  }

  isConsumingRouteQuery = true
  try {
    if (resolvedTab) {
      activeTab.value = resolvedTab
    }

    if (shouldOpenPluginHotkey || shouldOpenFeatureHotkey || shouldOpenCustomQuickLaunchHotkey) {
      activeTab.value = 'shortcuts'
      await clearRouteQueries([
        'openPluginHotkey',
        'pluginId',
        PLUGIN_FEATURE_HOTKEY_QUERY_KEY,
        CUSTOM_QUICK_LAUNCH_HOTKEY_QUERY_KEY,
        'pinKey'
      ])
      if (isUnmounted) return
      await nextTick()
      if (isUnmounted) return
      if (shouldOpenPluginHotkey) {
        openPluginHotkeyModal(targetPluginId)
      }
      if (shouldOpenFeatureHotkey) {
        openPluginFeatureHotkeyModal()
      }
      if (shouldOpenCustomQuickLaunchHotkey) {
        openCustomQuickLaunchHotkeyModal(targetPinKey)
      }
    }

    if (manageBundledId && !isUnmounted) {
      await focusBundledTarget(manageBundledId)
    }
  } finally {
    isConsumingRouteQuery = false
  }
}

watch(
  () => [
    route?.query?.tab,
    route?.query?.openPluginHotkey,
    route?.query?.pluginId,
    route?.query?.[PLUGIN_FEATURE_HOTKEY_QUERY_KEY],
    route?.query?.[CUSTOM_QUICK_LAUNCH_HOTKEY_QUERY_KEY],
    route?.query?.pinKey,
    route?.query?.manageBundled
  ],
  () => {
    if (isPageActive.value && hasCompletedInitialMount && !isUnmounted) {
      void consumeRouteQuery()
    }
  }
)

onMounted(async () => {
  isUnmounted = false
  isPageActive.value = true
  // 在首个 await 前同步绑定监听器并设置导航激活态，确保快速卸载时能与 onBeforeUnmount 对称注销
  useNavStore().setPage('advanced-settings')
  window.addEventListener('ztools-settings-changed', onSettingsChanged)

  const capabilities = await getHotkeyHostCapabilities()
  if (isUnmounted) return
  hotkeyPlatform.value = capabilities.platform
  supportsDoubleModifierHotkeys.value = capabilities.supportsDoubleModifierHotkeys
  supportsMouseTriggers.value = capabilities.supportsMouseTriggers
  const sharedTriggers = await loadSettings()
  if (isUnmounted) return

  // 复用单次 trigger.list() 结果，避免重复 IPC 拉取
  if (Array.isArray(sharedTriggers)) {
    void loadPluginHotkeyCount(sharedTriggers)
    void loadPluginFeatureHotkeyCount(sharedTriggers)
    void loadCustomQuickLaunchHotkeyCount(sharedTriggers)
  }

  hasCompletedInitialMount = true
  await consumeRouteQuery()
})

onActivated(() => {
  isPageActive.value = true
  if (isUnmounted) return
  useNavStore().setPage('advanced-settings')
  if (!hasCompletedInitialMount) return
  void loadSettings().then((sharedTriggers) => {
    if (isUnmounted || !Array.isArray(sharedTriggers)) return
    void loadPluginHotkeyCount(sharedTriggers)
    void loadPluginFeatureHotkeyCount(sharedTriggers)
    void loadCustomQuickLaunchHotkeyCount(sharedTriggers)
  })
  void consumeRouteQuery()
})

onDeactivated(() => {
  isPageActive.value = false
  returnToDetailsOnClose = false
  pluginHotkeyModalRef.value?.hide()
  customQuickLaunchHotkeyModalRef.value?.hide()
  stopAllHotkeyRecording()
})

const onSettingsChanged = () => {
  if (!isUnmounted && isPageActive.value) {
    void loadSettings()
  }
}

onBeforeUnmount(() => {
  isUnmounted = true
  isPageActive.value = false
  returnToDetailsOnClose = false
  stopAllHotkeyRecording()
  window.removeEventListener('ztools-settings-changed', onSettingsChanged)
})
</script>

<template>
  <div class="settings-page">
    <div class="settings-container">
      <!-- 页面标题 -->
      <div class="page-header settings-page-header">
        <h1 class="page-title">{{ t('settings.title') }}</h1>
        <p class="page-subtitle">{{ t('settings.subtitle') }}</p>
      </div>

      <!-- 顶部 Tab 分段槽 -->
      <div class="settings-tabs-bar">
        <RcSegmented
          v-model="activeTab"
          variant="marker"
          :aria-label="t('settings.tabs.ariaLabel')"
          data-testid="settings-tabs"
          :options="settingsTabOptions"
        />
      </div>

      <!-- 设置内容面板 -->
      <div class="settings-grid" role="tabpanel" :aria-label="activeTabLabel">
        <!-- Tab 1: 常规与外观 -->
        <template v-if="activeTab === 'general'">
          <!-- 外观设置卡片 -->
          <AppearanceSettings />

          <!-- 常规设置卡片 -->
          <div class="settings-card">
            <div class="card-header">
              <h2 class="card-title">{{ t('settings.general.title') }}</h2>
            </div>

            <div class="settings-list">
              <!-- 界面语言 -->
              <div class="setting-item">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.language.label') }}</span>
                    <span class="setting-desc">{{ t('settings.language.desc') }}</span>
                  </div>
                </div>
                <div class="setting-control locale-select-control">
                  <RcSelect
                    :value="localeStore.setting"
                    :options="localeOptions"
                    :disabled="localeSaving"
                    :aria-label="t('settings.language.ariaLabel')"
                    data-testid="locale-select"
                    @update:value="onLocaleChange"
                  />
                </div>
              </div>

              <!-- 开机自动启动 -->
              <div class="setting-item">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.general.autostart.label') }}</span>
                    <span
                      class="setting-desc"
                      :class="{ 'is-error': autostartStatus === 'unavailable' }"
                      data-testid="autostart-status"
                    >
                      {{ autostartDescription }}
                      <button
                        v-if="autostartStatus === 'unavailable'"
                        type="button"
                        class="setting-inline-link"
                        data-testid="autostart-retry"
                        @click="loadAutostart"
                      >{{ t('common.retry') }}</button>
                    </span>
                  </div>
                </div>
                <a-switch
                  v-switch-keyboard
                  size="small"
                  v-model:checked="settings.autostart"
                  :disabled="!autostartKnown"
                  :loading="autostartSaving"
                  data-testid="autostart-switch"
                  @change="saveAutostart"
                />
              </div>

              <!-- 插件与数据目录 -->
              <div class="setting-item" data-testid="data-root-row">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.general.dataRoot.label') }}</span>
                    <span class="setting-desc" data-testid="data-root-desc">{{ dataRootDescription }}</span>
                  </div>
                </div>
                <div class="flex items-center gap-1.5 flex-shrink-0">
                  <RcButton
                    v-if="dataRootInfo?.pendingRestart"
                    size="small"
                    type="primary"
                    :disabled="dataRootBusy"
                    data-testid="data-root-restart-btn"
                    @click="handleRelaunchForDataRoot"
                  >
                    {{ t('settings.general.dataRoot.restartBtn') }}
                  </RcButton>
                  <RcButton
                    size="small"
                    :disabled="!canChangeDataRoot || dataRootBusy"
                    data-testid="data-root-change-btn"
                    @click="handleChangeDataRoot"
                  >
                    {{ t('settings.general.dataRoot.changeBtn') }}
                  </RcButton>
                  <RcButton
                    size="small"
                    :disabled="!dataRootInfo"
                    data-testid="data-root-open-btn"
                    @click="handleOpenDataRoot"
                  >
                    {{ t('settings.general.dataRoot.openBtn') }}
                  </RcButton>
                  <RcButton
                    v-if="dataRootInfo?.source === 'custom' || dataRootInfo?.configuredPath"
                    size="small"
                    :disabled="!canChangeDataRoot || dataRootBusy"
                    data-testid="data-root-reset-btn"
                    @click="handleResetDataRoot"
                  >
                    {{ t('settings.general.dataRoot.resetBtn') }}
                  </RcButton>
                </div>
              </div>

              <!-- 托盘图标（Windows 通知区域 / macOS 菜单栏） -->
              <div class="setting-item">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ trayIconLabel }}</span>
                    <span class="setting-desc">{{ trayIconDesc }}</span>
                  </div>
                </div>
                <a-switch
                  v-switch-keyboard
                  size="small"
                  v-model:checked="settings.showTrayIcon"
                  data-testid="tray-icon-switch"
                  @change="saveShowTrayIcon"
                />
              </div>

              <!-- 退出确认 -->
              <div class="setting-item">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.general.tray.closeConfirmLabel') }}</span>
                    <span class="setting-desc">{{ closeConfirmDesc }}</span>
                  </div>
                </div>
                <a-switch
                  v-switch-keyboard
                  size="small"
                  v-model:checked="settings.closeConfirm"
                  @change="saveTraySettings"
                />
              </div>

              <!-- 最小化到托盘 -->
              <div v-if="!settings.closeConfirm" class="setting-item animate-in">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ minimizeToTrayLabel }}</span>
                    <span class="setting-desc">{{ t('settings.general.tray.minimizeDesc') }}</span>
                  </div>
                </div>
                <a-switch
                  v-switch-keyboard
                  size="small"
                  v-model:checked="settings.minimizeToTray"
                  @change="saveTraySettings"
                />
              </div>
            </div>
          </div>
        </template>

        <!-- Tab 2: 悬浮条 -->
        <template v-else-if="activeTab === 'launcher'">
          <!-- 悬浮条设置卡片 -->
          <div class="settings-card wide-card" data-testid="launcher-display-settings-card">
            <div class="card-header">
              <h2 class="card-title">{{ t('settings.launcher.title') }}</h2>
            </div>

            <div class="settings-list">
              <!-- 无搜索词时展示模式 -->
              <div class="setting-item" data-testid="launcher-empty-mode-row">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.launcher.emptyDisplay.label') }}</span>
                    <span class="setting-desc">{{ t('settings.launcher.emptyDisplay.desc') }}</span>
                    <span
                      v-if="isAllLauncherPinnedSectionsOff"
                      class="setting-desc setting-warn"
                      data-testid="launcher-all-sections-off-hint"
                    >
                      {{ t('settings.launcher.emptyDisplay.allSectionsOffHint') }}
                    </span>
                  </div>
                </div>
                <div class="setting-control">
                  <RcSegmented
                    variant="marker"
                    :aria-label="t('settings.launcher.emptyDisplay.ariaLabel')"
                    :model-value="launcherEmptyDisplayState.mode"
                    :options="launcherEmptyModeOptions"
                    :disabled="launcherDisplaySaving"
                    data-testid="launcher-empty-mode-segmented"
                    @change="onLauncherEmptyModeChange"
                  />
                </div>
              </div>

              <!-- 固定模式三块区域独立开关 -->
              <template v-if="launcherEmptyDisplayState.mode === LAUNCHER_EMPTY_MODES.PINNED">
                <div
                  v-for="section in launcherPinnedSectionItems"
                  :key="section.id"
                  class="setting-item launcher-section-subitem animate-in"
                  :data-testid="`launcher-pinned-section-row-${section.id}`"
                >
                  <div class="setting-info">
                    <div class="setting-text">
                      <span class="setting-label">{{ section.label }}</span>
                      <span class="setting-desc">{{ section.desc }}</span>
                    </div>
                  </div>
                  <a-switch
                    v-switch-keyboard
                    size="small"
                    :checked="section.checked"
                    :loading="launcherDisplaySaving"
                    :data-testid="`launcher-pinned-section-switch-${section.id}`"
                    @change="(val) => onLauncherPinnedSectionToggle(section.id, val)"
                  />
                </div>
              </template>
            </div>
          </div>
        </template>

        <!-- Tab 3: 快捷键 -->
        <template v-else-if="activeTab === 'shortcuts'">
          <!-- 快捷键设置卡片 -->
          <div class="settings-card wide-card">
            <div class="card-header">
              <h2 class="card-title">{{ t('settings.shortcuts.title') }}</h2>
            </div>

            <div class="settings-list">
              <!-- 全局唤醒快捷键 -->
              <div class="setting-item hotkey-item">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.shortcuts.wakeHotkey.label') }}</span>
                    <span class="setting-desc">{{ t('settings.shortcuts.wakeHotkey.desc') }}</span>
                    <span
                      v-if="wakeHotkeyInactive"
                      class="setting-desc setting-warn"
                      data-testid="wake-hotkey-inactive-hint"
                    >
                      {{ t('settings.shortcuts.wakeHotkey.inactiveHint') }}
                    </span>
                  </div>
                </div>
                <div class="hotkey-input-group">
                  <HotkeyCaptureField
                    ref="wakeHotkeyFieldRef"
                    :hotkey="settings.hotkey"
                    :recording="hotkeyRecording"
                    :loading="hotkeySaving"
                    :platform="hotkeyPlatform"
                    :supports-double-modifier="supportsDoubleModifierHotkeys"
                    :recording-text="hotkeyRecordingText"
                    :recording-is-keys="hotkeyRecordingIsKeys"
                    :wait-text="getHotkeyWaitText(hotkeyPlatform, supportsDoubleModifierHotkeys)"
                    :empty-text="t('settings.shortcuts.wakeHotkey.emptyText')"
                    @start="startHotkeyRecording"
                    @cancel="stopHotkeyRecording(false)"
                    @keydown="handleWakeHotkeyKeydown"
                    @clear="clearHotkey"
                  />
                  <RcButton
                    variant="secondary"
                    size="sm"
                    data-testid="restore-default-wake-hotkey"
                    :disabled="settings.hotkey === DEFAULT_GLOBAL_WAKE_HOTKEY && !wakeHotkeyInactive || hotkeySaving"
                    @click="restoreDefaultHotkey"
                  >
                    {{ t('settings.shortcuts.wakeHotkey.restoreDefault') }}
                  </RcButton>
                </div>
              </div>

              <!-- 呼出形态偏好设置（紧跟全局唤醒快捷键：决定按全局热键弹悬浮条还是主工作台） -->
              <div class="setting-item" data-testid="wake-preference-setting">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.shortcuts.wakePreference.label') }}</span>
                    <span class="setting-desc">{{ t('settings.shortcuts.wakePreference.desc') }}</span>
                  </div>
                </div>
                <div class="setting-control">
                  <RcSegmented
                    variant="marker"
                    :aria-label="t('settings.shortcuts.wakePreference.ariaLabel')"
                    :model-value="settings.wakePreference"
                    :options="wakeOptions"
                    @change="onWakePreferenceChange"
                  />
                </div>
              </div>

              <!-- Windows 原生鼠标快捷唤醒（仅支持的宿主显示，不提供右键单击） -->
              <div v-if="showWindowsWakeExtensions && supportsMouseTriggers" class="setting-item">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.shortcuts.mouseWake.label') }}</span>
                    <span class="setting-desc">{{ t('settings.shortcuts.mouseWake.desc') }}</span>
                  </div>
                </div>
                <div class="setting-control mouse-wake-control">
                  <RcSelect
                    v-model:value="settings.mouseWakeMode"
                    :options="mouseWakeOptions"
                    :disabled="mouseWakeSaving"
                    :aria-label="t('settings.shortcuts.mouseWake.ariaLabel')"
                    data-testid="mouse-wake-select"
                    @change="saveMouseWakeSetting"
                  />
                </div>
              </div>

              <!-- 鼠标长按阈值（仅选中长按模式时显示，范围 200~500ms） -->
              <div
                v-if="showWindowsWakeExtensions && supportsMouseTriggers && settings.mouseWakeMode.endsWith(':long')"
                class="setting-item animate-in"
              >
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.shortcuts.mouseWake.longPressLabel') }}</span>
                    <span class="setting-desc">{{ t('settings.shortcuts.mouseWake.longPressDesc') }}</span>
                  </div>
                </div>
                <div class="setting-control slider-control">
                  <a-slider
                    v-model:value="settings.mouseLongPressMs"
                    :min="MIN_MOUSE_LONG_PRESS_MS"
                    :max="MAX_MOUSE_LONG_PRESS_MS"
                    :step="50"
                    :disabled="mouseWakeSaving"
                    data-testid="mouse-long-press-slider"
                    @after-change="saveMouseWakeSetting"
                  />
                  <span class="slider-value">{{ settings.mouseLongPressMs }} ms</span>
                </div>
              </div>

              <!-- 全屏游戏 / 演示免打扰（仅 Windows 扩展唤醒宿主显示） -->
              <div v-if="showWindowsWakeExtensions" class="setting-item">
                <div class="setting-info">
                  <div class="setting-text">
                    <span class="setting-label">{{ t('settings.shortcuts.fullscreenDnd.label') }}</span>
                    <span class="setting-desc">{{ t('settings.shortcuts.fullscreenDnd.desc') }}</span>
                  </div>
                </div>
                <a-switch
                  v-switch-keyboard
                  size="small"
                  v-model:checked="settings.fullscreenDnd"
                  :loading="fullscreenDndSaving"
                  data-testid="fullscreen-dnd-switch"
                  @change="saveFullscreenDnd"
                />
              </div>

              <!-- 启动快捷键（独立项） -->
              <button
                ref="launchShortcutButton"
                type="button"
                class="setting-item setting-action"
                aria-haspopup="dialog"
                @click="openPluginHotkeyModal()"
              >
                <span class="setting-text">
                  <span class="setting-label">{{ t('settings.shortcuts.pluginLaunch.label') }}</span>
                  <span class="setting-desc">{{ t('settings.shortcuts.pluginLaunch.desc') }}</span>
                </span>
                <span class="setting-meta">
                  {{ t('settings.shortcuts.pluginLaunch.configuredCount', { count: pluginHotkeyCount }) }}
                  <ChevronRightIcon class="setting-meta-icon" aria-hidden="true" />
                </span>
              </button>
              <button
                ref="featureShortcutButton"
                type="button"
                class="setting-item setting-action"
                aria-haspopup="dialog"
                @click="openPluginFeatureHotkeyModal"
              >
                <span class="setting-text">
                  <span class="setting-label">{{ t('settings.shortcuts.pluginFeature.label') }}</span>
                  <span class="setting-desc">{{ t('settings.shortcuts.pluginFeature.desc') }}</span>
                </span>
                <span class="setting-meta">
                  {{ t('settings.shortcuts.pluginFeature.configuredCount', { count: pluginFeatureHotkeyCount }) }}
                  <ChevronRightIcon class="setting-meta-icon" aria-hidden="true" />
                </span>
              </button>
              <button
                ref="customQuickLaunchShortcutButton"
                type="button"
                class="setting-item setting-action"
                aria-haspopup="dialog"
                data-testid="custom-quick-launch-shortcut-btn"
                @click="openCustomQuickLaunchHotkeyModal()"
              >
                <span class="setting-text">
                  <span class="setting-label">{{ t('settings.shortcuts.customQuickLaunch.label') }}</span>
                  <span class="setting-desc">{{ t('settings.shortcuts.customQuickLaunch.desc') }}</span>
                </span>
                <span class="setting-meta">
                  {{ t('settings.shortcuts.customQuickLaunch.configuredCount', { count: customQuickLaunchHotkeyCount }) }}
                  <ChevronRightIcon class="setting-meta-icon" aria-hidden="true" />
                </span>
              </button>
            </div>
          </div>

          <!-- 常用快捷键：除 Esc 外其余 5 项均支持修改、清空与一键恢复默认 -->
          <div class="settings-card">
            <div class="card-header card-header-with-action">
              <h2 class="card-title">{{ t('settings.shortcuts.commonTitle') }}</h2>
              <RcButton
                variant="secondary"
                size="sm"
                data-testid="restore-default-shell-shortcuts"
                :disabled="!hasShellShortcutChanges || Boolean(savingShellShortcutId) || restoringShellShortcuts"
                @click="restoreDefaultShellShortcuts"
              >
                {{ t('settings.shortcuts.common.restoreDefault') }}
              </RcButton>
            </div>
            <div class="settings-list">
              <div
                v-for="item in builtinShortcutHints"
                :key="item.id || item.combo"
                class="setting-item compact"
                :data-testid="`common-shortcut-row-${item.id}`"
              >
                <span class="setting-label">{{ item.label }}</span>
                <HotkeyCaptureField
                  v-if="item.editable"
                  :ref="(el) => registerShellShortcutFieldRef(item.id, el)"
                  :data-testid="`shell-shortcut-field-${item.id}`"
                  :hotkey="item.combo"
                  :recording="activeShellShortcutId === item.id"
                  :loading="savingShellShortcutId === item.id"
                  :disabled="restoringShellShortcuts || (Boolean(savingShellShortcutId) && savingShellShortcutId !== item.id)"
                  :platform="effectiveShellPlatform"
                  :supports-double-modifier="false"
                  :recording-text="activeShellShortcutId === item.id ? shellShortcutRecordingText : ''"
                  :recording-is-keys="activeShellShortcutId === item.id ? shellShortcutRecordingIsKeys : false"
                  :wait-text="getHotkeyWaitText(effectiveShellPlatform, false)"
                  :empty-text="t('settings.shortcuts.common.emptyText')"
                  @start="startShellShortcutRecording(item)"
                  @cancel="stopShellShortcutRecording(false)"
                  @keydown="handleShellShortcutKeydown(item, $event)"
                  @clear="clearShellShortcut(item)"
                />
                <ShortcutKeys v-else :combo="item.combo" />
              </div>
            </div>
          </div>
        </template>

        <!-- Tab 4: 内置插件 -->
        <BundledPluginsSettings
          v-else-if="activeTab === 'bundled'"
          ref="bundledPluginsSettingsRef"
          class="wide-card"
        />

        <!-- Tab 5: 隐私与权限 -->
        <ScreenPermissionPanel
          v-else-if="activeTab === 'privacy'"
          class="wide-card"
        />

        <!-- Tab 6: 工具与存储 -->
        <CommonLibsSettings
          v-else-if="activeTab === 'storage'"
          class="wide-card"
        />
      </div>
    </div>
    <PluginHotkeyModal
      ref="pluginHotkeyModalRef"
      @closed="onPluginHotkeyModalClosed"
      @update:count="onPluginHotkeyCountUpdate"
    />
    <PluginFeatureHotkeyModal
      ref="pluginFeatureHotkeyModalRef"
      @closed="featureShortcutButton?.focus({ preventScroll: true })"
      @update:count="onPluginFeatureHotkeyCountUpdate"
    />
    <CustomQuickLaunchHotkeyModal
      ref="customQuickLaunchHotkeyModalRef"
      @closed="customQuickLaunchShortcutButton?.focus({ preventScroll: true })"
      @update:count="onCustomQuickLaunchHotkeyCountUpdate"
    />
  </div>
</template>

<style scoped>
/* 分段 Tab 槽：标题区间距沿用全局 .page-header（20px），Tab 下留 24px 进入内容 */
.settings-tabs-bar {
  margin-bottom: 24px;
}

/* 快捷键录入与扩展控制 */
.card-header-with-action {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.hotkey-item {
  flex-wrap: wrap;
  gap: 12px;
}

.hotkey-input-group {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mouse-wake-control,
.locale-select-control {
  min-width: 180px;
}

.slider-control {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 220px;
}

.slider-control :deep(.ant-slider) {
  flex: 1;
  margin: 0;
}

.setting-action {
  width: 100%;
  text-align: start;
}

.setting-action:hover .setting-label {
  color: var(--rc-accent);
}

.setting-action:focus-visible {
  outline-offset: -2px;
  border-radius: var(--rc-radius-sm);
}

.setting-meta {
  font-size: var(--rc-fs-small);
  color: var(--rc-text-secondary);
}

.setting-warn {
  color: var(--rc-warning);
  margin-top: 2px;
}

.launcher-section-subitem {
  padding-left: 14px;
}

.setting-meta-icon {
  margin-left: 4px;
  font-size: 10px; /* 图标字形尺寸 */
}

.slider-value {
  min-width: 52px;
  font-size: var(--rc-fs-small);
  color: var(--rc-text-secondary);
  text-align: right;
  font-variant-numeric: tabular-nums;
}

/* 动画 */
@keyframes slideDown {
  from {
    opacity: 0;
    transform: translateY(-10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.animate-in {
  animation: slideDown 0.3s ease-out forwards;
}

/* 响应式 */
@media (max-width: 768px) {
  .hotkey-item {
    flex-direction: column;
    align-items: flex-start;
  }

  .hotkey-input-group {
    width: 100%;
    justify-content: flex-end;
  }
}
</style>

