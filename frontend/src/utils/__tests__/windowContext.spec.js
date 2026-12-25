import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAuxiliaryWindowContext, isLauncherWindowContext, isPopoutWindowContext } from '../windowContext'

const visit = (address) => window.history.replaceState(null, '', address)

describe('窗口识别', () => {
  afterEach(() => {
    delete window.__ztoolsWindowMode
    visit('/')
  })

  it.each([
    '/?mode=launcher#/launcher',
    '/?mode=launcher&nativeCorners=1#/launcher',
    '/?nativeCorners=1&mode=launcher',
    '/#/launcher',
    '/#/launcher?q=json',
    '/#/launcher/'
  ])('宿主加载悬浮条的地址 %s 识别为悬浮条', (address) => {
    visit(address)
    expect(isLauncherWindowContext()).toBe(true)
    expect(isPopoutWindowContext()).toBe(false)
    expect(isAuxiliaryWindowContext()).toBe(true)
  })

  it.each([
    '/#/popout/json-format',
    '/#/popout/launcher-tools?feature=format&query=launcher',
    '/?popout=1#/declarative/json-format'
  ])('独立弹出窗的地址 %s 识别为弹出窗，不当成悬浮条', (address) => {
    visit(address)
    expect(isPopoutWindowContext()).toBe(true)
    expect(isLauncherWindowContext()).toBe(false)
    expect(isAuxiliaryWindowContext()).toBe(true)
  })

  it.each([
    '/',
    '/#/',
    '/#/list?q=launcher',
    '/#/list?q=%2Flauncher',
    '/#/list?q=/launcher',
    '/#/list?q=/popout/',
    '/#/list?q=#/launcher',
    '/#/details/launcher',
    '/#/launcher-tools',
    '/?mode=launcher-preview#/',
    '/?theme-mode=launcher#/',
    '/?q=mode%3Dlauncher#/',
    '/?popout=10#/'
  ])('工作台地址 %s 不会被当成悬浮条或弹出窗', (address) => {
    visit(address)
    window.__ztoolsWindowMode = 'dashboard'
    expect(isLauncherWindowContext()).toBe(false)
    expect(isPopoutWindowContext()).toBe(false)
    expect(isAuxiliaryWindowContext()).toBe(false)
  })

  it('宿主给出的窗口标记优先于地址', () => {
    visit('/#/list')
    window.__ztoolsWindowMode = 'launcher'
    expect(isLauncherWindowContext()).toBe(true)
    window.__ztoolsWindowMode = 'popout'
    expect(isLauncherWindowContext()).toBe(false)
    expect(isPopoutWindowContext()).toBe(true)
  })

  it('是不是独立窗口只看打开时的地址：主窗口后来临时显示弹出页面不算，独立窗口里换了页面仍然算', async () => {
    const openWindowAt = (address) => {
      visit(address)
      vi.resetModules()
      return import('../windowContext')
    }
    const main = await openWindowAt('/#/')
    visit('/#/popout/todo')
    expect(main.isPopoutWindowContext()).toBe(true)
    expect(main.isStandalonePopoutWindow()).toBe(false)

    const popout = await openWindowAt('/#/popout/todo')
    visit('/#/declarative/todo')
    expect(popout.isStandalonePopoutWindow()).toBe(true)
  })
})
