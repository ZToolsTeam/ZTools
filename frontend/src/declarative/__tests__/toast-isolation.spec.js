import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { ref } from 'vue'
import { setDeclarativeBridge, getDeclarativeBridge } from '@ztools/declarative-ui'
import {
  loadInstalledDeclarativePlugin,
  clearDeclarativePluginCache
} from '@/utils/declarativePluginLoader'
import {
  invalidatePluginSession,
  resetPluginSessionHoldersForTest
} from '@/declarative/pluginSession'

const unmountQueue = vi.hoisted(() => [])

vi.mock('ant-design-vue', () => ({
  Modal: { confirm: vi.fn(() => ({ destroy() {} })) }
}))

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    onUnmounted: (cb) => {
      unmountQueue.push(cb)
    },
    onBeforeUnmount: (cb) => {
      unmountQueue.push(cb)
    }
  }
})

import { useDeclarativePluginSession } from '@/declarative/composables/useDeclarativePluginSession'
import { useDeclarativeStack } from '@/declarative/composables/useDeclarativeStack'

function createPluginReader(pluginId, name) {
  const manifest = JSON.stringify({
    id: pluginId,
    name,
    version: '1.0.0',
    entry: 'dist/index.js'
  })
  const entry = `
    import { showToast, Toast } from '@ztools/declarative-ui'
    export default function Command() {
      return {
        emitToast: (opts) => showToast(opts),
        emitAnimated: (title) => showToast(Toast.Style.Animated, title)
      }
    }
  `
  return async (_pid, relPath) => {
    if (relPath === 'plugin.json') return manifest
    if (relPath === 'dist/index.js') return entry
    throw new Error('Unexpected path: ' + relPath)
  }
}

describe('跨插件 Toast 会话级隔离（P1-#1）', () => {
  beforeEach(() => {
    unmountQueue.length = 0
    clearDeclarativePluginCache()
    resetPluginSessionHoldersForTest()
    setDeclarativeBridge(null)
  })

  afterEach(() => {
    while (unmountQueue.length > 0) {
      const fn = unmountQueue.pop()
      fn?.()
    }
    clearDeclarativePluginCache()
    resetPluginSessionHoldersForTest()
    setDeclarativeBridge(null)
  })

  it('从插件 A 切换到插件 B 后，A 的残余 showToast 及旧 ToastHandle.update/hide 不得串台影响 B', async () => {
    const pluginA = await loadInstalledDeclarativePlugin('plugin-a', {
      readFile: createPluginReader('plugin-a', '插件 A')
    })
    const pluginB = await loadInstalledDeclarativePlugin('plugin-b', {
      readFile: createPluginReader('plugin-b', '插件 B')
    })

    const activePlugin = ref(pluginA)
    useDeclarativePluginSession(activePlugin)
    const stackA = useDeclarativeStack(null)
    const apiA = pluginA.command()

    // 插件 A 在前台时正常弹出 Toast 并拿到句柄
    const handleA = await apiA.emitAnimated('插件 A 正在扫描')
    expect(stackA.toasts.value.map((item) => item.title)).toEqual(['插件 A 正在扫描'])

    // 用户切到插件 B：会话切到 B，视图栈切到 B
    activePlugin.value = pluginB
    const stackB = useDeclarativeStack(null)
    const apiB = pluginB.command()
    await apiB.emitToast({ style: 'SUCCESS', title: '插件 B 就绪' })
    expect(stackB.toasts.value.map((item) => item.title)).toEqual(['插件 B 就绪'])

    // 插件 A 的残余异步回调尝试修改/隐藏旧句柄，或弹出新 Toast：全部静默忽略
    handleA.title = '插件 A 篡改标题'
    handleA.style = 'FAILURE'
    handleA.update({ title: '插件 A update 篡改' })
    await handleA.hide()
    const lateHandle = await apiA.emitToast({ style: 'FAILURE', title: '插件 A 晚到失败提示' })
    expect(lateHandle.id).toBe('')

    // 插件 B 的 Toast 丝毫不受影响
    expect(stackB.toasts.value.map((item) => item.title)).toEqual(['插件 B 就绪'])
    expect(getDeclarativeBridge()).not.toBeNull()
  })

  it('插件 A 退出回工作台（或 session invalidated）后，残余异步 showToast 被彻底拦截', async () => {
    const pluginA = await loadInstalledDeclarativePlugin('plugin-exit', {
      readFile: createPluginReader('plugin-exit', '退出测试插件')
    })

    const activePlugin = ref(pluginA)
    const { releaseHeld } = useDeclarativePluginSession(activePlugin)
    const stack = useDeclarativeStack(null)
    const apiA = pluginA.command()

    await apiA.emitToast({ style: 'SUCCESS', title: '前台提示' })
    expect(stack.toasts.value.map((item) => item.title)).toEqual(['前台提示'])

    // 模拟返回工作台释放会话
    releaseHeld()
    stack.clear()

    const blocked = await apiA.emitToast({ style: 'FAILURE', title: '退出后的残余提示' })
    expect(blocked.id).toBe('')
    expect(stack.toasts.value).toEqual([])

    // 模拟再次打开后又被 invalidatePluginSession 失效
    activePlugin.value = null
    activePlugin.value = pluginA
    invalidatePluginSession('plugin-exit')
    const afterInvalidated = await apiA.emitToast({ style: 'FAILURE', title: '失效后的提示' })
    expect(afterInvalidated.id).toBe('')
    expect(stack.toasts.value).toEqual([])
  })

  it('同一插件关闭后再次打开，旧实例句柄的 hide/setter 不会干扰新打开实例的 Toast', async () => {
    const pluginA = await loadInstalledDeclarativePlugin('plugin-reopen', {
      readFile: createPluginReader('plugin-reopen', '重开测试插件')
    })

    const activePlugin = ref(pluginA)
    useDeclarativePluginSession(activePlugin)
    const stack1 = useDeclarativeStack(null)
    const api = pluginA.command()

    const oldHandle = await api.emitAnimated('第一次打开的加载提示')
    expect(stack1.toasts.value.map((item) => item.title)).toEqual(['第一次打开的加载提示'])

    // 关闭再重新打开同一个插件
    activePlugin.value = null
    stack1.clear()
    activePlugin.value = pluginA
    const stack2 = useDeclarativeStack(null)

    await api.emitToast({ style: 'SUCCESS', title: '第二次打开的新提示' })
    expect(stack2.toasts.value.map((item) => item.title)).toEqual(['第二次打开的新提示'])

    // 第一次打开残留的旧句柄调用 setter / hide 不得影响第二次打开的 Toast
    oldHandle.title = '旧句柄覆盖'
    await oldHandle.hide()
    expect(stack2.toasts.value.map((item) => item.title)).toEqual(['第二次打开的新提示'])
  })
})
