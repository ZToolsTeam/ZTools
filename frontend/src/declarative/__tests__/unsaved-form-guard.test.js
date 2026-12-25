import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { Action, ActionPanel, Form, List, Toast, showToast, useNavigation, useState } from '@ztools/declarative-ui'

const dialog = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('@/utils/confirmDialog', () => ({ confirmDialog: dialog.open }))

import DeclarativeView from '../DeclarativeView.vue'
import { closeAllConfirms } from '../composables/useDeclarativeStack.js'
import { setI18nLocale } from '@/i18n'
import { _resetKeymapForTesting } from '@/utils/keymap.js'

const mounted = []
const destroy = vi.fn()
const lastDialog = () => dialog.open.mock.calls.at(-1)[0]
const buttonText = (node) => (typeof node === 'string' ? node : node?.children)

async function settle() {
  for (let i = 0; i < 3; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

/** 便签表单：提交时交给 onSubmit 决定保存成功、失败还是一直没有结果 */
function noteForm(onSubmit = ({ pop }) => pop(), initialText = '') {
  return () => {
    const { pop, push } = useNavigation()
    const [text, setText] = useState(initialText)
    const [pinned, setPinned] = useState(false)
    const [hint, setHint] = useState('')
    return Form({
      navigationTitle: '编辑便签',
      actions: ActionPanel({}, [
        Action.SubmitForm({ title: '保存', onSubmit: (values) => onSubmit({ values, pop, push, setHint }) }),
        Action({ title: '填入示例', shortcut: { modifiers: ['ctrl'], key: 'j' }, onAction: () => setText('示例内容') }),
        Action({ title: '取消', shortcut: { modifiers: ['ctrl'], key: 'g' }, onAction: () => pop() })
      ])
    }, [
      Form.TextArea({ id: 'text', title: '内容', value: text, onChange: setText }),
      Form.Checkbox({ id: 'pinned', label: '置顶', value: pinned, onChange: setPinned }),
      Form.Description({ title: '说明', text: hint || '写点什么' })
    ])
  }
}

/** 列表里按回车打开表单 */
async function openForm(Editor, props = {}) {
  const Root = () => {
    const { push } = useNavigation()
    return List({ navigationTitle: '便签列表' }, [
      List.Item({ id: 'new', title: '新建一条', actions: ActionPanel({}, [Action({ title: '新建便签', onAction: () => push(Editor) })]) })
    ])
  }
  const wrapper = mount(DeclarativeView, { props: { rootComponent: Root, ...props }, attachTo: document.body })
  mounted.push(wrapper)
  await settle()
  await wrapper.trigger('keydown', { key: 'Enter' })
  await settle()
  expect(wrapper.find('textarea').exists()).toBe(true)
  return wrapper
}

const type = async (wrapper, text) => {
  await wrapper.find('textarea').setValue(text)
  await settle()
}
const press = async (wrapper, init) => {
  await wrapper.find('textarea').trigger('keydown', init)
  await settle()
}
const pressEscape = (wrapper, init = {}) => press(wrapper, { key: 'Escape', ...init })
const save = (wrapper) => press(wrapper, { key: 'Enter', ctrlKey: true })
const isOnList = (wrapper) => !wrapper.find('textarea').exists() && wrapper.text().includes('新建一条')

beforeEach(() => {
  globalThis.__ZTOOLS_PLATFORM_OVERRIDE__ = 'win32'
  setI18nLocale('zh-CN')
  destroy.mockReset()
  dialog.open.mockReset()
  dialog.open.mockImplementation(() => ({ destroy }))
})

afterEach(() => {
  closeAllConfirms()
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  _resetKeymapForTesting()
  delete globalThis.__ZTOOLS_PLATFORM_OVERRIDE__
  document.body.innerHTML = ''
})

describe('表单里打了字还没保存，离开前先问一次', () => {
  it('按 Esc 先弹确认框；继续编辑内容还在，放弃才返回列表', async () => {
    const wrapper = await openForm(noteForm())
    await type(wrapper, '写到一半的便签')

    await pressEscape(wrapper)
    expect(dialog.open).toHaveBeenCalledTimes(1)
    expect(lastDialog()).toMatchObject({ title: '放弃未保存的内容？', autoFocusButton: 'cancel' })
    expect(buttonText(lastDialog().okText)).toBe('放弃')
    expect(buttonText(lastDialog().cancelText)).toBe('继续编辑')

    lastDialog().onCancel()
    await settle()
    expect(wrapper.find('textarea').element.value).toBe('写到一半的便签')

    await pressEscape(wrapper)
    expect(dialog.open).toHaveBeenCalledTimes(2)
    lastDialog().onOk()
    await settle()
    expect(isOnList(wrapper)).toBe(true)
  })

  it('点底栏「返回」同样会问；继续编辑时光标回到刚才打字的地方，不用再点一下输入框', async () => {
    const wrapper = await openForm(noteForm())
    const input = wrapper.find('textarea').element
    input.focus()
    await type(wrapper, '写到一半的便签')
    input.setSelectionRange(4, 4)

    const back = wrapper.find('[data-decl-back]')
    back.element.focus()
    await back.trigger('click')
    expect(dialog.open).toHaveBeenCalledTimes(1)
    // 真实的确认框打开后焦点在它的按钮上，关闭后按钮消失，焦点落到空白处
    document.activeElement.blur()
    lastDialog().onCancel()
    await settle()
    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBe(4)
  })

  it('独立窗口里从列表打开的表单也一样', async () => {
    const wrapper = await openForm(noteForm(), { isPopout: true })
    await type(wrapper, '写到一半的便签')
    await pressEscape(wrapper)
    expect(dialog.open).toHaveBeenCalledTimes(1)
    expect(wrapper.find('textarea').exists()).toBe(true)
  })

  it('英文界面用英文文案', async () => {
    setI18nLocale('en-US')
    const wrapper = await openForm(noteForm())
    await type(wrapper, 'half written')
    await pressEscape(wrapper)
    expect(lastDialog().title).toBe('Discard unsaved changes?')
    expect(buttonText(lastDialog().okText)).toBe('Discard')
    expect(buttonText(lastDialog().cancelText)).toBe('Keep Editing')
  })

  it('确认框还没画出来时连按两次 Esc：只问一次，放弃后只退一层', async () => {
    const wrapper = mount(DeclarativeView, {
      props: { rootComponent: () => List({ navigationTitle: '第一层' }, [List.Item({ id: 'a', title: '第一层条目' })]) },
      attachTo: document.body
    })
    mounted.push(wrapper)
    wrapper.vm.push(() => List({ navigationTitle: '第二层' }, [List.Item({ id: 'b', title: '第二层条目' })]))
    wrapper.vm.push(noteForm())
    await settle()
    await type(wrapper, '写到一半的便签')

    // 确认框按键拦截挂在 window 捕获阶段；直接再次请求返回，模拟第二次按键抢在它前面
    await wrapper.find('[data-decl-back]').trigger('click')
    await wrapper.find('[data-decl-back]').trigger('click')
    expect(dialog.open).toHaveBeenCalledTimes(1)
    lastDialog().onOk()
    await settle()
    expect(wrapper.vm.getStack()).toHaveLength(2)
    expect(wrapper.text()).toContain('第二层条目')
  })
})

describe('没有可丢的内容时直接返回', () => {
  const cases = {
    没动过: async () => {},
    打了字又删回原样: async (wrapper) => {
      await type(wrapper, '原来的内容，改一下')
      await type(wrapper, '原来的内容')
    },
    只勾选了选项: async (wrapper) => {
      await wrapper.find('[role="checkbox"], input[type="checkbox"]').trigger('click')
      await settle()
    },
    内容由插件动作填入: async (wrapper) => {
      await press(wrapper, { key: 'j', ctrlKey: true })
      expect(wrapper.find('textarea').element.value).toBe('示例内容')
    }
  }
  for (const [name, act] of Object.entries(cases)) {
    it(name, async () => {
      const wrapper = await openForm(noteForm(undefined, '原来的内容'))
      await act(wrapper)
      await pressEscape(wrapper)
      expect(dialog.open).not.toHaveBeenCalled()
      expect(isOnList(wrapper)).toBe(true)
    })
  }

  it('根页面就是表单的工具（如 JSON 格式化）随用随走，不问', async () => {
    const wrapper = mount(DeclarativeView, { props: { rootComponent: noteForm() }, attachTo: document.body })
    mounted.push(wrapper)
    await settle()
    await type(wrapper, '{"a":1}')
    await pressEscape(wrapper)
    expect(dialog.open).not.toHaveBeenCalled()
    expect(wrapper.emitted('exit')).toHaveLength(1)
  })

  it('插件自己关闭表单（取消动作、保存成功）不问', async () => {
    const wrapper = await openForm(noteForm())
    await type(wrapper, '不要了')
    await press(wrapper, { key: 'g', ctrlKey: true })
    expect(isOnList(wrapper)).toBe(true)

    await wrapper.trigger('keydown', { key: 'Enter' })
    await settle()
    await type(wrapper, '要保存')
    await save(wrapper)
    expect(isOnList(wrapper)).toBe(true)
    expect(dialog.open).not.toHaveBeenCalled()
  })
})

describe('提交之后', () => {
  const failures = {
    弹失败提示: () => showToast({ style: Toast.Style.Failure, title: '保存失败' }),
    只把错误写进说明文字: ({ setHint }) => setHint('保存失败，请重试'),
    抛出错误: () => { throw new Error('磁盘已满') }
  }
  for (const [name, onSubmit] of Object.entries(failures)) {
    it(`保存失败（${name}）后按 Esc 仍然会问`, async () => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
      const wrapper = await openForm(noteForm(onSubmit))
      await type(wrapper, '写了很久的内容')
      await save(wrapper)
      await pressEscape(wrapper)
      expect(dialog.open).toHaveBeenCalledTimes(1)
      expect(wrapper.find('textarea').element.value).toBe('写了很久的内容')
      quiet.mockRestore()
    })
  }

  it('提交成功但表单留在原地（如「命令已复制」）不再问；接着又打字才问', async () => {
    const wrapper = await openForm(noteForm(() => showToast({ style: Toast.Style.Success, title: '命令已复制' })))
    await type(wrapper, 'feat: 新功能')
    await save(wrapper)
    await type(wrapper, 'feat: 新功能，补一句')
    await pressEscape(wrapper)
    expect(dialog.open).toHaveBeenCalledTimes(1)
    lastDialog().onCancel()
    await settle()

    await save(wrapper)
    await pressEscape(wrapper)
    expect(dialog.open).toHaveBeenCalledTimes(1)
    expect(isOnList(wrapper)).toBe(true)
  })

  it('提交成功后插件清空表单接着录下一条：空表单按 Esc 不问，又打了字才问', async () => {
    const Editor = () => {
      const [text, setText] = useState('')
      return Form({ navigationTitle: '快速记账', actions: ActionPanel({}, [
        Action.SubmitForm({ title: '记一笔', onSubmit: async () => { setText(''); await showToast({ style: Toast.Style.Success, title: '已记下' }) } })
      ]) }, [Form.TextArea({ id: 'text', title: '内容', value: text, onChange: setText })])
    }
    const wrapper = await openForm(Editor)
    await type(wrapper, '午饭 25')
    await save(wrapper)
    expect(wrapper.find('textarea').element.value).toBe('')
    expect(wrapper.vm.confirmLeave()).toBe(true)

    await type(wrapper, '咖啡 18')
    await pressEscape(wrapper)
    expect(dialog.open).toHaveBeenCalledTimes(1)
  })

  it('第一次保存失败、第二次成功（表单留在原地）后不再问', async () => {
    let attempt = 0
    const wrapper = await openForm(noteForm(() => showToast(++attempt === 1
      ? { style: Toast.Style.Failure, title: '复制失败' }
      : { style: Toast.Style.Success, title: '命令已复制' })))
    await type(wrapper, 'fix: 修复')
    await save(wrapper)
    expect(wrapper.vm.confirmLeave()).not.toBe(true)
    lastDialog().onCancel()
    await settle()
    await save(wrapper)
    expect(wrapper.vm.confirmLeave()).toBe(true)
  })

  it('用普通主动作保存的表单（如日历）同样认成功提示', async () => {
    const Editor = () => {
      const [title, setTitle] = useState('')
      return Form({ navigationTitle: '新建日程', actions: ActionPanel({}, [
        Action({ title: '保存日程', onAction: () => showToast({ style: Toast.Style.Success, title: '已保存' }) })
      ]) }, [Form.TextArea({ id: 'title', title: '标题', value: title, onChange: setTitle })])
    }
    const wrapper = await openForm(Editor)
    await type(wrapper, '周会')
    await save(wrapper)
    await pressEscape(wrapper)
    expect(dialog.open).not.toHaveBeenCalled()
    expect(isOnList(wrapper)).toBe(true)
  })

  it('与提交无关的成功提示不算保存（如「已生成密码」）', async () => {
    const Editor = () => {
      const [text, setText] = useState('')
      return Form({ navigationTitle: '新建密码', actions: ActionPanel({}, [
        Action.SubmitForm({ title: '保存', onSubmit: () => {} }),
        Action({ title: '生成密码', shortcut: { modifiers: ['ctrl'], key: 'j' }, onAction: () => showToast({ style: Toast.Style.Success, title: '已生成密码' }) })
      ]) }, [Form.TextArea({ id: 'text', title: '名称', value: text, onChange: setText })])
    }
    const wrapper = await openForm(Editor)
    await type(wrapper, '邮箱账号')
    await press(wrapper, { key: 'j', ctrlKey: true })
    await pressEscape(wrapper)
    expect(dialog.open).toHaveBeenCalledTimes(1)
    lastDialog().onCancel()
    await settle()

    // 保存没成功也没弹提示，接着又生成了一次密码：这条成功提示同样不能算在保存头上
    await save(wrapper)
    await press(wrapper, { key: 'j', ctrlKey: true })
    await pressEscape(wrapper)
    expect(dialog.open).toHaveBeenCalledTimes(2)
  })

  it('保存还没返回结果：按 Esc 直接返回；期间又打了字才问，保存完成后确认框自动收起', async () => {
    let finish
    const pending = () => new Promise((resolve) => { finish = resolve })
    const onSubmit = async ({ pop }) => { await pending(); pop() }
    const wrapper = await openForm(noteForm(onSubmit))
    await type(wrapper, '第一版')
    await save(wrapper)
    await pressEscape(wrapper)
    expect(dialog.open).not.toHaveBeenCalled()
    expect(isOnList(wrapper)).toBe(true)

    await wrapper.trigger('keydown', { key: 'Enter' })
    await settle()
    await type(wrapper, '第一版')
    await save(wrapper)
    await type(wrapper, '第一版，又补了一句')
    await pressEscape(wrapper)
    expect(dialog.open).toHaveBeenCalledTimes(1)
    const asked = lastDialog()

    finish()
    await settle()
    expect(isOnList(wrapper)).toBe(true)
    expect(destroy).toHaveBeenCalled()
    // 迟到的点击不能再把列表也关掉
    asked.onOk()
    await settle()
    expect(isOnList(wrapper)).toBe(true)
    expect(wrapper.emitted('exit')).toBeUndefined()
  })
})

describe('confirmLeave：宿主关闭插件视图前调用', () => {
  it('没有未保存的输入返回 true；有则先问，同意放弃后不再重复问', async () => {
    const wrapper = await openForm(noteForm())
    expect(wrapper.vm.confirmLeave()).toBe(true)

    await type(wrapper, '写到一半的便签')
    const first = wrapper.vm.confirmLeave()
    expect(dialog.open).toHaveBeenCalledTimes(1)
    lastDialog().onCancel()
    await expect(first).resolves.toBe(false)

    const second = wrapper.vm.confirmLeave()
    lastDialog().onOk()
    await expect(second).resolves.toBe(true)
    // 弹出独立窗口要分两步离开，第二步不能再问一遍
    expect(wrapper.vm.confirmLeave()).toBe(true)
    expect(dialog.open).toHaveBeenCalledTimes(2)
  })
})
