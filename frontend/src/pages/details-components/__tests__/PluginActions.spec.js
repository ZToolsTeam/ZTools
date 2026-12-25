import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'

import PluginActions from '../PluginActions.vue'

// 下拉菜单默认不渲染浮层，这里把 antd Dropdown 换成直接展开浮层的替身，便于检查 RcMenu 的菜单项
const stubs = {
  'a-button': { template: '<button class="a-button"><slot /></button>' },
  'a-tooltip': { template: '<div><slot /></div>' },
  ADropdown: { template: '<div class="a-dropdown"><slot /><slot name="overlay" /></div>' }
}

function menuTexts(wrapper) {
  return wrapper.findAll('.rc-menu-item').map((item) => item.text())
}

describe('插件详情操作菜单', () => {
  it('普通已安装插件（Windows）：显示快捷键、桌面快捷方式与卸载', () => {
    const wrapper = mount(PluginActions, { props: { isInstalled: true }, global: { stubs } })
    const texts = menuTexts(wrapper)
    expect(texts.some((text) => text.includes('设置快捷键'))).toBe(true)
    expect(texts.some((text) => text.includes('生成桌面快捷方式'))).toBe(true)
    expect(texts.some((text) => text.includes('卸载'))).toBe(true)
  })

  it('内置插件：没有卸载项和对应的分隔线', () => {
    const wrapper = mount(PluginActions, {
      props: { isInstalled: true, canUninstall: false },
      global: { stubs }
    })
    expect(menuTexts(wrapper).some((text) => text.includes('卸载'))).toBe(false)
    expect(wrapper.find('.rc-menu-separator').exists()).toBe(false)
  })

  it('随包内置插件提供普通管理入口，普通插件的卸载动作仍保持独立', async () => {
    const wrapper = mount(PluginActions, { props: { isInstalled: true, isBundled: true }, global: { stubs } })
    const item = wrapper.findAll('.rc-menu-item').find((entry) => entry.text().includes('管理内置插件'))
    expect(item.classes()).not.toContain('is-danger')
    expect(menuTexts(wrapper)).not.toContain('卸载')
    await item.trigger('click')
    expect(wrapper.emitted('uninstall')).toHaveLength(1)
  })

  it('非 Windows：没有“生成桌面快捷方式”（宿主在这些平台必然报不支持）', () => {
    const wrapper = mount(PluginActions, {
      props: { isInstalled: true, canCreateShortcut: false },
      global: { stubs }
    })
    const texts = menuTexts(wrapper)
    expect(texts.some((text) => text.includes('生成桌面快捷方式'))).toBe(false)
    expect(texts.some((text) => text.includes('卸载'))).toBe(true)
  })

  it('点击卸载项仍然发出 uninstall 事件', async () => {
    const wrapper = mount(PluginActions, { props: { isInstalled: true }, global: { stubs } })
    const uninstallItem = wrapper.findAll('.rc-menu-item').find((item) => item.text().includes('卸载'))
    await uninstallItem.trigger('click')
    expect(wrapper.emitted('uninstall')).toHaveLength(1)
  })

  it('已绑定快捷键时菜单项显示「修改快捷键」并在右侧按平台渲染组合键帽；点击发出 set-hotkey', async () => {
    const winWrapper = mount(PluginActions, {
      props: { isInstalled: true, hotkeyText: 'Ctrl+Shift+M' },
      global: { stubs }
    })
    const winItem = winWrapper.findAll('.rc-menu-item').find((el) => el.text().includes('修改快捷键'))
    expect(winItem.findAll('kbd').map((k) => k.text())).toEqual(['Ctrl', 'Shift', 'M'])
    await winItem.trigger('click')
    expect(winWrapper.emitted('set-hotkey')).toHaveLength(1)
    winWrapper.unmount()

    globalThis.__ZTOOLS_PLATFORM_OVERRIDE__ = 'darwin'
    try {
      const macWrapper = mount(PluginActions, {
        props: { isInstalled: true, hotkeyText: 'Ctrl+Shift+M' },
        global: { stubs }
      })
      const macItem = macWrapper.findAll('.rc-menu-item').find((el) => el.text().includes('修改快捷键'))
      expect(macItem.findAll('kbd').map((k) => k.text())).toEqual(['⌘', '⇧', 'M'])
      macWrapper.unmount()
    } finally {
      delete globalThis.__ZTOOLS_PLATFORM_OVERRIDE__
    }
  })

  it('正在生成桌面快捷方式时该项禁用，点击不会重复发出事件', async () => {
    const wrapper = mount(PluginActions, { props: { isInstalled: true, creatingShortcut: true }, global: { stubs } })
    const item = wrapper.findAll('.rc-menu-item').find((el) => el.text().includes('正在生成'))
    expect(item.attributes('disabled')).toBeDefined()
    await item.trigger('click')
    expect(wrapper.emitted('create-shortcut')).toBeUndefined()
  })

  describe('已安装插件的主操作', () => {
    const mountActions = (props) => mount(PluginActions, { props: { isInstalled: true, ...props }, global: { stubs } })
    const buttons = (wrapper) => wrapper.findAll('button.rc-btn').filter((el) => /打开|更新/.test(el.text()))

    it('有更新时「更新」为主按钮、「打开」为次按钮，各自发出对应事件', async () => {
      const wrapper = mountActions({ hasUpdate: true })
      const [update, open] = buttons(wrapper)
      expect(buttons(wrapper).map((el) => el.text())).toEqual(['更新', '打开'])
      expect(update.classes()).toContain('rc-btn-primary')
      expect(open.classes()).toContain('rc-btn-secondary')

      await open.trigger('click')
      expect(wrapper.emitted('open')).toHaveLength(1)
      expect(wrapper.emitted('update')).toBeUndefined()
      await update.trigger('click')
      expect(wrapper.emitted('update')).toHaveLength(1)
      expect(wrapper.emitted('open')).toHaveLength(1)
    })

    it('更新进行中两个按钮都不能点，免得打开正在被替换的插件', async () => {
      const wrapper = mountActions({ hasUpdate: true, downloading: true, downloadProgress: 40 })
      const [update, open] = buttons(wrapper)
      expect(update.text()).toContain('40')
      for (const button of [update, open]) {
        expect(button.attributes('disabled')).toBeDefined()
        await button.trigger('click')
      }
      expect(wrapper.emitted('open')).toBeUndefined()
      expect(wrapper.emitted('update')).toBeUndefined()
    })

    it('没有更新时只有一个「打开」主按钮；已下架且不允许打开时两个都没有', () => {
      const [open, ...rest] = buttons(mountActions({}))
      expect(open.text()).toBe('打开')
      expect(open.classes()).toContain('rc-btn-primary')
      expect(rest).toHaveLength(0)
      expect(buttons(mountActions({ hasUpdate: true, isRevoked: true }))).toHaveLength(0)
    })
  })

  it('只有图标的按钮是正方形：宽度等于按钮实际高度', () => {
    const wrapper = mount(PluginActions, { props: { isInstalled: true }, global: { stubs } })
    const heightClass = wrapper.get('.icon-only').classes().find((name) => /^h-\d+$/.test(name))
    const source = readFileSync(path.resolve(process.cwd(), 'src/pages/details-components/PluginActions.vue'), 'utf8')
    const width = Number(source.match(/\.icon-only \{[^}]*?width: (\d+)px/)[1])
    // Tailwind 的 h-N 每格 4px
    expect(width).toBe(Number(heightClass.slice(2)) * 4)
  })
})
