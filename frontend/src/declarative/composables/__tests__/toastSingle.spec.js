import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { showToast, Toast, getDeclarativeBridge } from '@ztools/declarative-ui'

const unmountCallbacks = vi.hoisted(() => [])

vi.mock('ant-design-vue', () => ({ Modal: { confirm: vi.fn(() => ({ destroy() {} })) } }))
// 捕获 onUnmounted 回调以便精准验证组件卸载时的 Toast 清理与按引用解绑 Bridge
vi.mock('vue', async (importOriginal) => ({
  ...(await importOriginal()),
  onUnmounted: (cb) => {
    unmountCallbacks.push(cb)
  }
}))

import { useDeclarativeStack } from '../useDeclarativeStack'

describe('声明式 Toast：同一时间只显示一条', () => {
  let toasts
  let pauseToastTimer
  let resumeToastTimer
  let clearStack
  let showStackToast

  beforeEach(() => {
    unmountCallbacks.length = 0
    vi.useFakeTimers()
    ;({
      toasts,
      pauseToastTimer,
      resumeToastTimer,
      clear: clearStack,
      showToast: showStackToast
    } = useDeclarativeStack(null))
  })
  afterEach(() => {
    while (unmountCallbacks.length > 0) {
      const cb = unmountCallbacks.pop()
      cb?.()
    }
    vi.useRealTimers()
  })

  it('加载提示后再弹结果提示：加载提示被替换，不会叠在一起', async () => {
    await showToast({ style: Toast.Style.Animated, title: '正在结束 Python', message: 'PID 1' })
    expect(toasts.value.map((t) => t.title)).toEqual(['正在结束 Python'])

    await showToast({ style: Toast.Style.Success, title: '已结束占用 :8080 的进程' })
    expect(toasts.value.map((t) => t.title)).toEqual(['已结束占用 :8080 的进程'])

    vi.advanceTimersByTime(3000)
    expect(toasts.value).toEqual([])
  })

  it('连续多次结束进程：始终只有一条提示，失败态默认 5 秒后消失', async () => {
    for (let i = 0; i < 5; i++) {
      await showToast({ style: Toast.Style.Animated, title: `正在结束 ${i}` })
      await showToast({ style: Toast.Style.Failure, title: `失败 ${i}` })
    }
    expect(toasts.value.map((t) => t.title)).toEqual(['失败 4'])
    vi.advanceTimersByTime(3000)
    expect(toasts.value.map((t) => t.title)).toEqual(['失败 4'])
    vi.advanceTimersByTime(2000)
    expect(toasts.value).toEqual([])
  })

  it('鼠标悬停在 Toast 上暂停自动消失，移出后按剩余时间继续倒计时', async () => {
    await showToast({ style: Toast.Style.Success, title: '已保存' })
    vi.advanceTimersByTime(1500)
    pauseToastTimer()
    vi.advanceTimersByTime(10_000)
    expect(toasts.value.map((t) => t.title)).toEqual(['已保存'])

    resumeToastTimer()
    vi.advanceTimersByTime(1400)
    expect(toasts.value.map((t) => t.title)).toEqual(['已保存'])
    vi.advanceTimersByTime(150)
    expect(toasts.value).toEqual([])
  })

  it('旧提示悬停暂停期间窗口隐藏未触发 resume 时，弹出新提示仍正常自动消失', async () => {
    await showToast({ style: Toast.Style.Success, title: '旧提示' })
    pauseToastTimer()
    // 模拟隐藏窗口丢失 mouseleave，未调用 resumeToastTimer，随后弹出新提示
    await showToast({ style: Toast.Style.Success, title: '新提示' })
    expect(toasts.value.map((t) => t.title)).toEqual(['新提示'])
    vi.advanceTimersByTime(3000)
    expect(toasts.value).toEqual([])
  })

  it('加载提示单独存在时不会自动消失，插件 hide 后消失', async () => {
    const handle = await showToast({ style: Toast.Style.Animated, title: '正在扫描' })
    vi.advanceTimersByTime(10_000)
    expect(toasts.value).toHaveLength(1)
    await handle.hide()
    expect(toasts.value).toEqual([])
  })

  it('加载提示改成成功后 3 秒自动消失', async () => {
    const handle = await showToast({ style: Toast.Style.Animated, title: '正在扫描' })
    handle.style = Toast.Style.Success
    handle.title = '扫描完成'
    expect(toasts.value.map((t) => t.title)).toEqual(['扫描完成'])
    vi.advanceTimersByTime(3000)
    expect(toasts.value).toEqual([])
  })

  it('旧提示的倒计时不会提前关掉新提示；旧句柄 hide/update 不影响新提示', async () => {
    const old = await showToast({ style: Toast.Style.Success, title: '旧' })
    vi.advanceTimersByTime(2000)
    await showToast({ style: Toast.Style.Success, title: '新' })
    vi.advanceTimersByTime(1500)
    expect(toasts.value.map((t) => t.title)).toEqual(['新'])

    old.title = '旧-改'
    await old.hide()
    expect(toasts.value.map((t) => t.title)).toEqual(['新'])

    vi.advanceTimersByTime(1500)
    expect(toasts.value).toEqual([])
  })

  it('成功提示被加载提示替换后，旧倒计时取消，加载提示一直保留', async () => {
    await showToast({ style: Toast.Style.Success, title: '已复制' })
    await showToast({ style: Toast.Style.Animated, title: '正在结束' })
    vi.advanceTimersByTime(5000)
    expect(toasts.value.map((t) => t.title)).toEqual(['正在结束'])
  })

  it('clear() 会同步清空当前 Toast 与倒计时定时器', async () => {
    await showToast({ style: Toast.Style.Success, title: '等待清理' })
    expect(toasts.value).toHaveLength(1)
    clearStack()
    expect(toasts.value).toEqual([])
    vi.advanceTimersByTime(5000)
    expect(toasts.value).toEqual([])
  })

  it('onUnmounted 后忽略残余 showToast/update/hide，且旧实例 A 晚卸载不误清后挂载实例 B 的 Bridge', async () => {
    const unmountA = unmountCallbacks[0]
    const handleA = showStackToast({ style: Toast.Style.Animated, title: '插件 A 加载中' })
    expect(toasts.value.map((t) => t.title)).toEqual(['插件 A 加载中'])

    // 新插件 B 先挂载，覆盖全局 Bridge
    const stackB = useDeclarativeStack(null)
    const bridgeB = getDeclarativeBridge()
    expect(bridgeB).toBeTruthy()
    await showToast({ style: Toast.Style.Success, title: '插件 B 正常提示' })
    expect(stackB.toasts.value.map((t) => t.title)).toEqual(['插件 B 正常提示'])

    // 旧插件 A 晚于 B 卸载：清空 A 自身 Toast，但绝不误清 B 的全局 Bridge
    unmountA()
    expect(toasts.value).toEqual([])
    expect(getDeclarativeBridge()).toBe(bridgeB)

    // A 卸载后再调用其 showToast 与旧句柄操作均静默忽略，不产生异常也不污染状态
    const noopHandle = showStackToast({ style: Toast.Style.Failure, title: 'A 晚到异常' })
    expect(noopHandle.id).toBe('')
    expect(toasts.value).toEqual([])
    handleA.update({ title: '篡改失败' })
    handleA.hide()
    expect(stackB.toasts.value.map((t) => t.title)).toEqual(['插件 B 正常提示'])

    // B 自己卸载时，按引用匹配安全解绑全局 Bridge 为 null
    const unmountB = unmountCallbacks[unmountCallbacks.length - 1]
    unmountB()
    expect(stackB.toasts.value).toEqual([])
    expect(getDeclarativeBridge()).toBeNull()
  })
})
