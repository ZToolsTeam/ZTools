import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ execute: vi.fn() }))
vi.mock('@/utils/declarativePluginLoader', () => ({
  executeDeclarativeNoViewCommand: (...args) => mocks.execute(...args)
}))

import { setI18nLocale } from '@/i18n'
import {
  RUNNING_HINT_DELAY_MS,
  RUNNING_LIMIT_MS,
  executeNoViewCommandOnce,
  isNoViewCommandRunning,
  runNoViewHotkey
} from '../noViewCommand'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const item = (featureCode = 'ocr-clipboard') => ({ pluginId: 'ocr', featureCode, mode: 'no-view', name: '识别剪贴板图片' })

beforeEach(() => {
  mocks.execute.mockReset().mockResolvedValue({ success: true, message: '已执行', result: undefined })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('执行一次无界面命令', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('150ms 内完成不显示「正在执行」；超过才显示，结束时先收起再返回结果', async () => {
    const hide = vi.fn()
    const onRunning = vi.fn(() => hide)
    await executeNoViewCommandOnce(item(), { onRunning })
    await vi.advanceTimersByTimeAsync(1000)
    expect(onRunning).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    const slow = deferred()
    mocks.execute.mockReturnValueOnce(slow.promise)
    const run = executeNoViewCommandOnce(item(), { query: '发票', onRunning })
    expect(mocks.execute).toHaveBeenLastCalledWith('ocr', { featureCode: 'ocr-clipboard', query: '发票' })
    await vi.advanceTimersByTimeAsync(RUNNING_HINT_DELAY_MS - 1)
    expect(onRunning).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(onRunning).toHaveBeenCalledOnce()
    expect(hide).not.toHaveBeenCalled()

    slow.resolve({ success: true, message: '已复制 12 个字符' })
    expect(await run).toEqual({ success: true, message: '已复制 12 个字符' })
    expect(hide).toHaveBeenCalledOnce()
  })

  it('同一条命令没结束时重复触发直接忽略；同插件的另一条命令不受影响；结束后可以再执行', async () => {
    const slow = deferred()
    mocks.execute.mockReturnValueOnce(slow.promise)
    const markRecent = vi.fn()
    const first = executeNoViewCommandOnce(item(), { markRecent })
    expect(isNoViewCommandRunning(item())).toBe(true)
    expect(await executeNoViewCommandOnce(item(), { markRecent })).toBeNull()
    expect(await executeNoViewCommandOnce(item(), { markRecent })).toBeNull()
    expect(mocks.execute).toHaveBeenCalledTimes(1)
    expect(markRecent).toHaveBeenCalledTimes(1)

    expect(isNoViewCommandRunning(item('ocr-region'))).toBe(false)
    expect(await executeNoViewCommandOnce(item('ocr-region'))).not.toBeNull()
    // 中间执行过别的命令，也不能让第一条的防重复失效
    expect(await executeNoViewCommandOnce(item())).toBeNull()

    slow.resolve({ success: true })
    await first
    expect(isNoViewCommandRunning(item())).toBe(false)
    expect(await executeNoViewCommandOnce(item())).not.toBeNull()
  })

  it('普通插件条目与正在执行的命令同名也不算在执行', async () => {
    const slow = deferred()
    mocks.execute.mockReturnValueOnce(slow.promise)
    const run = executeNoViewCommandOnce(item())
    expect(isNoViewCommandRunning({ ...item(), mode: 'view' })).toBe(false)
    expect(isNoViewCommandRunning(null)).toBe(false)
    slow.resolve({ success: true })
    await run
  })

  it('命令抛错时原样抛出，收起「正在执行」并解除防重复', async () => {
    const slow = deferred()
    const hide = vi.fn()
    mocks.execute.mockReturnValueOnce(slow.promise)
    const run = executeNoViewCommandOnce(item(), { onRunning: () => hide })
    const failure = expect(run).rejects.toThrow('剪贴板里没有图片')
    await vi.advanceTimersByTimeAsync(RUNNING_HINT_DELAY_MS)
    slow.reject(new Error('剪贴板里没有图片'))
    await failure
    expect(hide).toHaveBeenCalledOnce()
    expect(isNoViewCommandRunning(item())).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('命令卡住一直不结束：到时限就说明情况、收起「正在执行」并允许重试；之后再返回或报错都不影响新的一次', async () => {
    const stuck = deferred()
    const hide = vi.fn()
    mocks.execute.mockReturnValueOnce(stuck.promise)
    const failure = expect(executeNoViewCommandOnce(item(), { onRunning: () => hide }))
      .rejects.toThrow('「识别剪贴板图片」过了 5 分钟还没有结束，不再等待，可以重新执行')
    await vi.advanceTimersByTimeAsync(RUNNING_LIMIT_MS - 1)
    expect(hide).not.toHaveBeenCalled()
    expect(isNoViewCommandRunning(item())).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    await failure
    expect(hide).toHaveBeenCalledOnce()
    expect(isNoViewCommandRunning(item())).toBe(false)

    const retry = deferred()
    mocks.execute.mockReturnValueOnce(retry.promise)
    const second = executeNoViewCommandOnce(item())
    stuck.reject(new Error('太晚了'))
    await vi.advanceTimersByTimeAsync(0)
    expect(isNoViewCommandRunning(item())).toBe(true)
    retry.resolve({ success: true })
    expect(await second).toEqual({ success: true })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('不等「最近使用」写完就执行；写入失败不影响命令', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const never = vi.fn(() => new Promise(() => {}))
    expect(await executeNoViewCommandOnce(item(), { markRecent: never })).toMatchObject({ success: true })
    expect(never).toHaveBeenCalledWith('ocr')

    const broken = vi.fn(() => { throw new Error('磁盘已满') })
    expect(await executeNoViewCommandOnce(item(), { markRecent: broken })).toMatchObject({ success: true })
    expect(warn).toHaveBeenCalledOnce()
  })
})

describe('快捷键触发的无界面命令', () => {
  let hud
  let toast
  const event = (payload = {}) => ({ payload: { pluginId: 'ocr', featureCode: 'ocr-clipboard', ...payload } })
  const run = (payload, options) => runNoViewHotkey(event(payload), { resolveName: () => '文字识别', ...options })

  beforeEach(() => {
    hud = vi.fn().mockResolvedValue({ success: true, data: {} })
    toast = vi.fn()
    window.__ztoolsElectron = { transport: { methods: { hud_show: hud } } }
    window.__ztoolsToast = toast
  })
  afterEach(() => {
    delete window.__ztoolsElectron
    delete window.__ztoolsToast
  })
  const hudParams = () => hud.mock.calls.map(([request]) => request.params)

  it('命令返回文字时用系统 HUD 报告，不再弹主窗口里看不到的提示', async () => {
    const markRecent = vi.fn()
    mocks.execute.mockResolvedValueOnce({ success: true, message: '已复制 12 个字符', result: ' 已复制 12 个字符 ' })
    await run({}, { markRecent })
    expect(mocks.execute).toHaveBeenCalledWith('ocr', { featureCode: 'ocr-clipboard' })
    expect(markRecent).toHaveBeenCalledWith('ocr')
    expect(hudParams()).toEqual([{ message: '已复制 12 个字符' }])
    expect(toast).not.toHaveBeenCalled()
  })

  it.each([
    ['没有返回值', undefined],
    ['返回空白文字', '  '],
    ['返回对象', { ok: true, message: '剩余 3 条' }]
  ])('命令%s时不报告，避免盖掉插件自己弹的 HUD', async (_, result) => {
    mocks.execute.mockResolvedValueOnce({ success: true, message: '区域文字识别 已执行', result })
    await run()
    expect(hud).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
  })

  it('命令抛错时 HUD 直接给出原因，不重复写两遍「执行失败」，并多停留一会儿', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const wrapped = Object.assign(new Error('执行极速命令 [识别剪贴板图片] 失败: 剪贴板里没有图片'), {
      code: 'NO_VIEW_EXECUTION_ERROR',
      cause: new Error('剪贴板里没有图片')
    })
    mocks.execute.mockRejectedValueOnce(wrapped)
    await run()
    expect(hudParams()).toEqual([
      { message: '执行「文字识别」快捷键命令失败: 剪贴板里没有图片', durationMs: 3000 }
    ])
    expect(toast).not.toHaveBeenCalled()
  })

  it('加载阶段的错误自带底层原因时，仍显示给用户看的那一层', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.execute.mockRejectedValueOnce(new Error('插件文件损坏', { cause: new Error('Unexpected token') }))
    await run()
    expect(hudParams()[0].message).toBe('执行「文字识别」快捷键命令失败: 插件文件损坏')
  })

  it('返回 success: false 也按失败报告；取不到名称时用插件标识', async () => {
    mocks.execute.mockResolvedValueOnce({ success: false, error: '没有权限' })
    await run({}, { resolveName: undefined })
    expect(hudParams()[0].message).toBe('执行「ocr」快捷键命令失败: 没有权限')
  })

  it('HUD 调用失败时退回窗口内提示，成功和失败都不丢', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    hud.mockResolvedValueOnce({ success: false, error: { code: 'INVALID_REQUEST', message: '参数无效' } })
    mocks.execute.mockResolvedValueOnce({ success: true, result: '已静音' })
    await run()
    expect(toast).toHaveBeenLastCalledWith('success', '已静音')

    hud.mockRejectedValueOnce(new Error('IPC 通道已关闭'))
    mocks.execute.mockRejectedValueOnce(new Error('设备已断开'))
    await run()
    expect(toast).toHaveBeenLastCalledWith('error', '执行「文字识别」快捷键命令失败: 设备已断开')
  })

  it.each([
    ['宿主不可用', undefined],
    ['旧版宿主没有 HUD', { transport: { methods: {} } }]
  ])('%s时用窗口内提示', async (_, host) => {
    window.__ztoolsElectron = host
    mocks.execute.mockResolvedValueOnce({ success: true, result: '已静音' })
    await run()
    expect(toast).toHaveBeenCalledExactlyOnceWith('success', '已静音')
  })

  it('超长的结果截到宿主允许的长度，不会被整条拒绝', async () => {
    mocks.execute.mockResolvedValueOnce({ success: true, result: '字'.repeat(5000) })
    await run()
    expect(hudParams()[0].message).toHaveLength(1000)
  })

  it('英文界面不直接显示插件返回的中文', async () => {
    setI18nLocale('en-US')
    mocks.execute.mockResolvedValueOnce({ success: true, result: '已静音' })
    await run({}, { resolveName: () => 'OCR' })
    expect(hudParams()).toEqual([{ message: 'OCR executed' }])
  })

  it('连按几次就执行几次：连续出栈粘贴不能被当成重复触发', async () => {
    const first = deferred()
    mocks.execute.mockReturnValueOnce(first.promise)
    const runs = [run(), run(), run()]
    expect(mocks.execute).toHaveBeenCalledTimes(3)
    first.resolve({ success: true })
    await Promise.all(runs)
  })

  it.each([null, {}, { payload: { pluginId: 'ocr' } }, { payload: { pluginId: 1, featureCode: 'x' } }])(
    '事件内容不完整（%j）时不执行', async (bad) => {
      await runNoViewHotkey(bad)
      expect(mocks.execute).not.toHaveBeenCalled()
    }
  )
})
