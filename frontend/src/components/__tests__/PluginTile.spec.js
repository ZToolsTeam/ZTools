import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import PluginTile from '../PluginTile.vue'
import tileSource from '../PluginTile.vue?raw'

function mountTile(props) {
  return mount(PluginTile, {
    props,
    global: {
      plugins: [createPinia()]
    }
  })
}

function extractCssBlock(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const regex = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`)
  return source.match(regex)?.[1] || ''
}

function readPxValue(block, prop) {
  const match = block.match(new RegExp(`${prop}:\\s*(-?\\d+)px;`))
  return match ? Number(match[1]) : null
}

describe('PluginTile Component', () => {
  const basePlugin = {
    pluginId: 'archive-tool',
    name: '解压与压缩',
    description: '通过宿主归档薄原语快速处理压缩包。',
    category: '文件管理'
  }

  it('开启收藏操作时，无论是否有更新按钮，收藏星标与菜单按钮均保持右缘与宽度一致且同列上下排布', () => {
    // 禁止再次用 :not(.has-update-action) 排除有更新按钮的卡片，否则更新态下两按钮会错列
    expect(tileSource).not.toMatch(/\.plugin-tile\.has-favorite-action\s+\.tile-side:not\(\.has-update-action\)/)

    const sideBlock = extractCssBlock(tileSource, '.plugin-tile.has-favorite-action .tile-side')
    expect(sideBlock).toContain('position: static;')
    expect(sideBlock).toContain('margin-right: 22px;')

    const favBlock = extractCssBlock(tileSource, '.tile-fav-btn')
    const moreBlock = extractCssBlock(tileSource, '.plugin-tile.has-favorite-action .tile-side .tile-more-btn')

    expect(favBlock).toContain('position: absolute;')
    expect(moreBlock).toContain('position: absolute;')
    expect(moreBlock).toContain('top: auto;')
    expect(moreBlock).toContain('transform: none;')

    const favRight = readPxValue(favBlock, 'right')
    const favWidth = readPxValue(favBlock, 'width')
    const favHeight = readPxValue(favBlock, 'height')
    const favTop = readPxValue(favBlock, 'top')

    const moreRight = readPxValue(moreBlock, 'right')
    const moreWidth = readPxValue(moreBlock, 'width')
    const moreHeight = readPxValue(moreBlock, 'height')
    const moreBottom = readPxValue(moreBlock, 'bottom')

    // 同列对齐：right 与 width 必须完全一致
    expect(favRight).toBe(6)
    expect(moreRight).toBe(favRight)
    expect(favWidth).toBe(22)
    expect(moreWidth).toBe(favWidth)

    // 卡片内容盒高度 56px（36px 图标 + 上下各 10px 内边距），两按钮上下不重叠
    const innerHeight = 56
    expect(favTop + favHeight).toBeLessThan(innerHeight - moreBottom - moreHeight)
  })

  it('右侧没有常驻内容时不占位，简介能用到星标下方；有内容时照常留出右槽', () => {
    // 名称仍给星标留出位置，简介所在的第二行不留
    expect(readPxValue(extractCssBlock(tileSource, '.plugin-tile.has-favorite-action .tile-head'), 'padding-right')).toBe(22)
    expect(extractCssBlock(tileSource, '.plugin-tile.has-favorite-action .tile-side.is-empty')).toContain('display: contents;')
    // 「···」出现时（悬停或键盘聚焦）简介让位，不能被按钮切断
    const moreBlock = extractCssBlock(tileSource, '.plugin-tile.has-favorite-action .tile-side .tile-more-btn')
    const yieldBlock = extractCssBlock(tileSource, '.plugin-tile.has-favorite-action:has(.tile-side.is-empty .tile-more-btn:focus-visible) .tile-subline')
    expect(readPxValue(yieldBlock, 'padding-right')).toBeGreaterThanOrEqual(readPxValue(moreBlock, 'width'))

    const sideOf = (props) => mountTile({ plugin: basePlugin, showFavorite: true, ...props }).find('.tile-side')
    for (const props of [{}, { revoked: true }, { revoked: true, hotkey: 'Alt+V' }]) {
      const side = sideOf(props)
      expect(side.classes()).toContain('is-empty')
      expect(side.find('.tile-meta').exists()).toBe(false)
      // 「···」始终可以用键盘聚焦到
      expect(side.find('.tile-more-btn').exists()).toBe(true)
    }
    for (const props of [{ hotkey: 'Alt+V' }, { hotkey: 'DoubleCtrl' }, { installed: false }, { hasUpdate: true }]) {
      expect(sideOf(props).classes()).not.toContain('is-empty')
    }
  })

  it('有可用更新且开启收藏时，同时展示更新、菜单与收藏按钮，且各自点击不误触发打开卡片', async () => {
    const wrapper = mountTile({
      plugin: basePlugin,
      installed: true,
      hasUpdate: true,
      showFavorite: true,
      isFavorite: false
    })

    expect(wrapper.classes()).toContain('has-favorite-action')
    expect(wrapper.find('.tile-side').classes()).toContain('has-update-action')

    const updateBtn = wrapper.find('.tile-update-btn')
    const moreBtn = wrapper.find('.tile-more-btn')
    const favBtn = wrapper.find('.tile-fav-btn')

    expect(updateBtn.exists()).toBe(true)
    expect(moreBtn.exists()).toBe(true)
    expect(favBtn.exists()).toBe(true)

    await favBtn.trigger('click')
    expect(wrapper.emitted('toggle-favorite')).toHaveLength(1)
    expect(wrapper.emitted('open')).toBeUndefined()

    await moreBtn.trigger('click')
    expect(wrapper.emitted('menu')).toHaveLength(1)
    expect(wrapper.emitted('menu')[0][2]).toEqual(expect.objectContaining({ source: 'button' }))
    expect(wrapper.emitted('open')).toBeUndefined()

    await updateBtn.trigger('click')
    expect(wrapper.emitted('update')).toHaveLength(1)
    expect(wrapper.emitted('open')).toBeUndefined()

    // 点击卡片主体触发打开
    await wrapper.trigger('click')
    expect(wrapper.emitted('open')).toHaveLength(1)
  })

  it('更新进行中禁用更新按钮并阻止重复派发 update 事件', async () => {
    const wrapper = mountTile({
      plugin: basePlugin,
      installed: true,
      hasUpdate: true,
      updating: true,
      showFavorite: true
    })

    const updateBtn = wrapper.find('.tile-update-btn')
    expect(updateBtn.exists()).toBe(true)
    expect(updateBtn.attributes('disabled')).toBeDefined()

    await updateBtn.trigger('click')
    expect(wrapper.emitted('update')).toBeUndefined()
  })

  it('已下架或未安装状态下隐藏更新按钮并正确回退状态与缺省文案', () => {
    const revokedWrapper = mountTile({
      plugin: { pluginId: 'legacy-plugin' },
      installed: true,
      hasUpdate: true,
      revoked: true,
      revokedText: '已下架',
      showFavorite: true
    })

    expect(revokedWrapper.find('.tile-update-btn').exists()).toBe(false)
    expect(revokedWrapper.find('.tile-side').classes()).not.toContain('has-update-action')
    expect(revokedWrapper.find('.tile-name').text()).toBe('legacy-plugin')
    expect(revokedWrapper.find('.tile-status').text()).toBe('已下架')

    const uninstalledWrapper = mountTile({
      plugin: basePlugin,
      installed: false,
      hasUpdate: true,
      showFavorite: true,
      isFavorite: true
    })

    expect(uninstalledWrapper.find('.tile-update-btn').exists()).toBe(false)
    expect(uninstalledWrapper.find('.tile-uninstalled-badge').exists()).toBe(true)
    expect(uninstalledWrapper.find('.tile-fav-btn').classes()).toContain('is-active')
  })
})
