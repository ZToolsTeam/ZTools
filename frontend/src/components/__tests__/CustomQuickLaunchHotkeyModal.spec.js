import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { message } from 'ant-design-vue'

import CustomQuickLaunchHotkeyModal from '../CustomQuickLaunchHotkeyModal.vue'
import { buildCustomPinTriggerId, CUSTOM_PIN_BUILTIN_TARGET } from '@/utils/customQuickLaunchHotkeys'
import { setI18nLocale } from '@/i18n'

const PIN_KEY_VSCODE = 'file:c:\\program files\\vscode\\code.exe'
const PIN_KEY_CALC = 'system-tool:calc'
const PIN_KEY_MISSING = 'file:d:\\deleted\\notes.txt'

function mountModal(pinia) {
  return mount(CustomQuickLaunchHotkeyModal, {
    global: {
      plugins: [pinia],
      stubs: {
        AModal: {
          props: ['open'],
          template: '<div v-if="open" class="modal-stub"><slot /></div>'
        },
        'a-input': {
          props: ['value'],
          emits: ['update:value'],
          template: '<input class="search-stub" :value="value" @input="$emit(\'update:value\', $event.target.value)" />'
        },
        'a-switch': {
          props: ['checked', 'loading'],
          emits: ['change'],
          template: '<button type="button" class="switch-stub" :data-checked="String(checked)" @click="$emit(\'change\', !checked)" />'
        }
      }
    }
  })
}

describe('CustomQuickLaunchHotkeyModal 栏 1 全局快捷键管理弹窗', () => {
  let pinia
  let originalZtools
  let originalLauncher

  beforeEach(() => {
    setI18nLocale('zh-CN')
    pinia = createPinia()
    setActivePinia(pinia)
    originalZtools = window.ztools
    originalLauncher = window.__ztoolsLauncher

    vi.spyOn(message, 'success').mockImplementation(() => {})
    vi.spyOn(message, 'warning').mockImplementation(() => {})
    vi.spyOn(message, 'error').mockImplementation(() => {})

    window.__ztoolsLauncher = {
      getPanelData: vi.fn().mockResolvedValue({
        items: [
          { id: 'calc', name: '计算器', type: 'system_tool' }
        ],
        pinnedEntries: [
          {
            pinKey: PIN_KEY_VSCODE,
            entry: {
              kind: 'file',
              path: 'C:\\Program Files\\VSCode\\Code.exe',
              name: 'VS Code',
              isDir: false,
              isApplication: true
            },
            available: true,
            iconUrl: ''
          },
          {
            pinKey: PIN_KEY_CALC,
            entry: { kind: 'system-tool', toolId: 'calc' },
            available: true,
            iconUrl: ''
          },
          {
            pinKey: 'plugin:json-fmt',
            entry: { kind: 'plugin', pluginId: 'json-fmt' },
            available: true
          },
          {
            pinKey: PIN_KEY_MISSING,
            entry: {
              kind: 'file',
              path: 'D:\\deleted\\notes.txt',
              name: 'notes.txt',
              isDir: false,
              isApplication: false
            },
            available: false,
            iconUrl: ''
          }
        ]
      })
    }

    window.ztools = {
      config: {
        get: vi.fn().mockResolvedValue('Alt+Space')
      },
      trigger: {
        list: vi.fn().mockResolvedValue([]),
        register: vi.fn().mockImplementation(async (payload) => ({ success: true, triggerId: payload.id })),
        unregister: vi.fn().mockResolvedValue({ success: true }),
        checkConflict: vi.fn().mockResolvedValue({ hasConflict: false, conflicts: [] })
      },
      sys: {
        getInfo: vi.fn().mockResolvedValue({ platform: 'windows' })
      }
    }
  })

  afterEach(() => {
    window.ztools = originalZtools
    window.__ztoolsLauncher = originalLauncher
    vi.restoreAllMocks()
  })

  it('仅展示栏 1 已固定项（file 与 system-tool），排除插件项，并标注目标失效状态', async () => {
    const wrapper = mountModal(pinia)
    await wrapper.vm.show()
    await flushPromises()

    const rows = wrapper.findAll('.custom-hotkey-item')
    expect(rows).toHaveLength(3)
    expect(rows.map((r) => r.attributes('data-pin-key'))).toEqual([
      PIN_KEY_VSCODE,
      PIN_KEY_CALC,
      PIN_KEY_MISSING
    ])
    expect(rows[2].classes()).toContain('is-unavailable')
    expect(rows[2].text()).toContain('目标路径已失效')
  })

  it('录制组合键后按安全 ASCII ID 与 open_pinned_custom 载荷注册触发器', async () => {
    const wrapper = mountModal(pinia)
    await wrapper.vm.show()
    await flushPromises()

    const firstRow = wrapper.findAll('.custom-hotkey-item')[0]
    await firstRow.find('.hotkey-recorder').trigger('click')
    await firstRow.find('.hotkey-hidden-input').trigger('keydown', {
      key: 'v',
      code: 'KeyV',
      ctrlKey: true,
      altKey: true
    })
    await flushPromises()

    expect(window.ztools.trigger.register).toHaveBeenCalledTimes(1)
    const payload = window.ztools.trigger.register.mock.calls[0][0]
    expect(payload.id).toBe(buildCustomPinTriggerId(PIN_KEY_VSCODE))
    expect(payload.id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
    expect(payload).toMatchObject({
      pluginId: 'system',
      type: 'hotkey',
      enabled: true,
      config: { key: 'Ctrl+Alt+V' },
      action: {
        mode: 'builtin',
        target: CUSTOM_PIN_BUILTIN_TARGET,
        params: {
          pinKey: PIN_KEY_VSCODE,
          label: 'VS Code'
        }
      }
    })
    expect(wrapper.vm.configuredCount).toBe(1)
  })

  it('检测到热键冲突时拦截注册并给出警告提示', async () => {
    window.ztools.trigger.checkConflict.mockResolvedValue({
      hasConflict: true,
      conflicts: [{ pluginId: 'json', pluginName: 'JSON 格式化' }]
    })

    const wrapper = mountModal(pinia)
    await wrapper.vm.show()
    await flushPromises()

    const firstRow = wrapper.findAll('.custom-hotkey-item')[0]
    await firstRow.find('.hotkey-recorder').trigger('click')
    await firstRow.find('.hotkey-hidden-input').trigger('keydown', {
      key: 'j',
      code: 'KeyJ',
      ctrlKey: true,
      altKey: true
    })
    await flushPromises()

    expect(window.ztools.trigger.register).not.toHaveBeenCalled()
    expect(message.warning).toHaveBeenCalled()
  })

  it('支持清空已有快捷键、展示孤儿记录清空与深链 pinKey 高亮定位', async () => {
    const triggerId = buildCustomPinTriggerId(PIN_KEY_VSCODE)
    const orphanPinKey = 'file:e:\\removed\\tool.exe'
    const orphanTriggerId = buildCustomPinTriggerId(orphanPinKey)
    window.ztools.trigger.list.mockResolvedValue([
      {
        id: triggerId,
        pluginId: 'system',
        type: 'hotkey',
        enabled: true,
        effectiveEnabled: true,
        config: { key: 'Ctrl+Alt+V' },
        action: {
          mode: 'builtin',
          target: CUSTOM_PIN_BUILTIN_TARGET,
          params: { pinKey: PIN_KEY_VSCODE, label: 'VS Code' }
        }
      },
      {
        id: orphanTriggerId,
        pluginId: 'system',
        type: 'hotkey',
        enabled: true,
        effectiveEnabled: true,
        config: { key: 'Ctrl+Alt+X' },
        action: {
          mode: 'builtin',
          target: CUSTOM_PIN_BUILTIN_TARGET,
          params: { pinKey: orphanPinKey, label: 'OldTool' }
        }
      }
    ])

    const wrapper = mountModal(pinia)
    await wrapper.vm.show({ pinKey: PIN_KEY_VSCODE })
    await flushPromises()

    const rows = wrapper.findAll('.custom-hotkey-item')
    expect(rows).toHaveLength(4)
    expect(rows[0].classes()).toContain('is-highlighted')
    expect(rows[3].attributes('data-pin-key')).toBe(orphanPinKey)
    expect(rows[3].text()).toContain('目标路径已失效')

    // 清空孤儿记录快捷键
    await rows[3].find('.clear-btn').trigger('click')
    await flushPromises()
    expect(window.ztools.trigger.unregister).toHaveBeenCalledWith(orphanTriggerId)
    expect(wrapper.vm.configuredCount).toBe(1)

    // 切换 VS Code 快捷键启用状态
    await rows[0].find('.switch-stub').trigger('click')
    await flushPromises()
    expect(window.ztools.trigger.register).toHaveBeenCalledWith(
      expect.objectContaining({
        id: triggerId,
        enabled: false
      })
    )
  })
})
