import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { h, nextTick, ref } from 'vue'
import SearchResultRow from '../SearchResultRow.vue'

const PNG_A = 'data:image/png;base64,aWNvbkE='
const PNG_B = 'data:image/png;base64,aWNvbkI='
const app = (icon = '') => ({ key: 'file:/a', type: 'file', isApplication: true, name: '微信', path: '/a', icon })

describe('SearchResultRow 事件转发', () => {
  let wrapper
  afterEach(() => { wrapper?.unmount(); wrapper = null })

  it('点击、按下、移动各只触发一次并带上原事件，父组件写的 .prevent 仍然生效', async () => {
    const calls = []
    wrapper = mount({
      components: { SearchResultRow },
      setup: () => ({ item: app(), record: (event) => calls.push(event) }),
      template: '<SearchResultRow :item="item" @click="record" @mousedown.prevent="record" @mousemove="record" />'
    })
    const row = wrapper.find('.launcher-row')
    for (const type of ['click', 'mousedown', 'mousemove']) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, screenX: 7 })
      // 从行内的文字上触发，和真实点击一样经冒泡到根节点
      row.find('.launcher-row-title').element.dispatchEvent(event)
      expect(calls.splice(0)).toEqual([event])
      expect(event.defaultPrevented).toBe(type === 'mousedown')
    }
  })

  it('没有声明的 class、style、data-* 与其他监听仍落在根节点', async () => {
    const onContextmenu = vi.fn()
    wrapper = mount(SearchResultRow, { props: { item: app(), active: true }, attrs: { class: 'extra', style: 'order: 2', 'data-index': '3', onContextmenu } })
    expect(wrapper.classes()).toEqual(expect.arrayContaining(['launcher-row', 'is-active', 'extra']))
    expect(wrapper.attributes()).toMatchObject({ 'data-index': '3', style: 'order: 2;' })
    await wrapper.trigger('contextmenu')
    expect(onContextmenu).toHaveBeenCalledTimes(1)
  })

  it('父组件重新渲染换了监听函数时，行不跟着更新，但触发的是最新的函数', async () => {
    let updates = 0
    const calls = []
    const version = ref(1)
    const item = app()
    const parts = [{ text: '微信', hit: false }]
    wrapper = mount({
      render() {
        const current = version.value
        const listener = (name) => () => calls.push(`${name}${current}`)
        return h('div', { 'data-version': current }, [
          h(SearchResultRow, { item, parts, active: false, onClick: listener('click'), onMousedown: listener('down'), onMousemove: listener('move') })
        ])
      }
    }, { global: { mixins: [{ updated() { if (this.$options.__name === 'SearchResultRow') updates++ } }] } })

    version.value = 2
    await nextTick()
    expect(wrapper.attributes('data-version')).toBe('2')
    expect(updates).toBe(0)
    const row = wrapper.find('.launcher-row')
    await row.trigger('mousemove')
    await row.trigger('mousedown')
    await row.trigger('click')
    expect(calls).toEqual(['move2', 'down2', 'click2'])
  })
})

describe('SearchResultRow 图标', () => {
  let wrapper
  afterEach(() => { wrapper?.unmount(); wrapper = null })
  const nativeIcon = () => wrapper.find('img.launcher-app-icon')
  const squircle = () => wrapper.findComponent({ name: 'RcSquircle' })

  it.each([
    ['空字符串', ''],
    ['空载荷', 'data:image/png;base64,'],
    ['含非法字符的 base64', 'data:image/png;base64,@@@@@@'],
    ['不是图片', 'data:text/html;base64,aWNvbkE='],
    ['脚本地址', 'javascript:alert(1)'],
    ['null', null]
  ])('程序图标数据无效（%s）时显示默认图形', (_label, icon) => {
    wrapper = mount(SearchResultRow, { props: { item: app(icon) } })
    expect(nativeIcon().exists()).toBe(false)
    expect(squircle().exists()).toBe(true)
    expect(squircle().props('src')).toBe('')
  })

  it('图标加载失败退回默认图形，换成新图标后重新显示', async () => {
    wrapper = mount(SearchResultRow, { props: { item: app(PNG_A) } })
    expect(nativeIcon().attributes('src')).toBe(PNG_A)
    await nativeIcon().trigger('error')
    expect(nativeIcon().exists()).toBe(false)
    expect(squircle().exists()).toBe(true)

    await wrapper.setProps({ item: app(PNG_B) })
    expect(nativeIcon().attributes('src')).toBe(PNG_B)
  })

  it('插件图标交给圆角底图组件显示，不当作程序图标直出；清单里写成对象的图标忽略', async () => {
    const plugin = (icon) => ({ key: 'p', pluginId: 'p', type: 'plugin', name: '插件', icon })
    wrapper = mount(SearchResultRow, { props: { item: plugin(PNG_A) } })
    expect(nativeIcon().exists()).toBe(false)
    expect(squircle().props('src')).toBe(PNG_A)
    await wrapper.setProps({ item: plugin({ src: PNG_A }) })
    expect(nativeIcon().exists()).toBe(false)
    expect(squircle().props('src')).toBe('')
  })
})
