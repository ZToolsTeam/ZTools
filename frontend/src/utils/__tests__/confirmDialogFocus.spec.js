import { afterEach, describe, expect, it, vi } from 'vitest'
import { confirmDialog } from '../confirmDialog'

// 用真实的 antd 确认框：它一打开就聚焦按钮，来不及记住原来的焦点，关闭后不会自己归还
const dialogButtons = () => [...document.querySelectorAll('.rc-confirm-wrap .ant-btn')]
const inDialog = () => Boolean(document.activeElement?.closest('.rc-confirm-wrap'))

const mountTrigger = ({ byKeyboard }) => {
  const trigger = document.body.appendChild(document.createElement('button'))
  // 测试环境分不清焦点来自键盘还是鼠标，由这里指定
  trigger.matches = (selector) => selector === ':focus-visible' && byKeyboard
  trigger.focus()
  return trigger
}

const openConfirm = async (options) => {
  const afterClose = vi.fn()
  confirmDialog({ title: '确认卸载插件？', cancelText: '取消', afterClose, ...options })
  await vi.waitFor(() => expect(inDialog()).toBe(true))
  return {
    cancel: () => dialogButtons()[0].click(),
    ok: () => dialogButtons()[1].click(),
    closed: () => vi.waitFor(() => {
      expect(afterClose).toHaveBeenCalledTimes(1)
      expect(dialogButtons()).toHaveLength(0)
    })
  }
}

describe('确认框关闭后的焦点', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('用键盘打开的，取消后焦点回到原来的按钮', async () => {
    const trigger = mountTrigger({ byKeyboard: true })
    const dialog = await openConfirm()
    dialog.cancel()
    await dialog.closed()
    expect(document.activeElement).toBe(trigger)
  })

  it('用鼠标点开的不放回按钮上，方向键和回车仍归页面处理', async () => {
    mountTrigger({ byKeyboard: false })
    const dialog = await openConfirm()
    dialog.cancel()
    await dialog.closed()
    expect(document.activeElement).toBe(document.body)
  })

  it('关闭过程中焦点已经有了去处，不抢回来', async () => {
    mountTrigger({ byKeyboard: true })
    const search = document.body.appendChild(document.createElement('input'))
    const dialog = await openConfirm()
    dialog.cancel()
    search.focus()
    await dialog.closed()
    expect(document.activeElement).toBe(search)
  })

  it('确认后又弹出一个确认框，焦点留在新的确认框里', async () => {
    mountTrigger({ byKeyboard: true })
    const second = vi.fn(() => confirmDialog({ title: '还有未保存的内容', autoFocusButton: 'ok' }))
    const dialog = await openConfirm({ onOk: () => { second() } })
    dialog.ok()
    await vi.waitFor(() => expect(document.querySelectorAll('.rc-confirm-wrap')).toHaveLength(1))
    expect(second).toHaveBeenCalledTimes(1)
    expect(inDialog()).toBe(true)
  })
})
