import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, DOMWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import UpdateNotification from '../UpdateNotification.vue'
import UpdateAPI from '../../../public/js/cef-ipc/src/api/update'
import ShellAPI from '../../../public/js/cef-ipc/src/api/shell'
import { getCurrentLocale, setI18nLocale } from '@/i18n'

const macInfo = {
  version: '1.1.8.3', changelog: '更新说明 <script>test</script>',
  downloadUrl: 'https://cdn.ztools.cn/client-v2/1.1.8.3/ZTools-1.1.8.3-darwin-universal.dmg',
  checksum: 'a'.repeat(64), fileSize: 4096
}
let wrapper
const body = () => new DOMWrapper(document.body)
let transport
const originalLocale = getCurrentLocale()

beforeEach(() => {
  setActivePinia(createPinia())
  setI18nLocale('zh-CN')
  transport = { call: vi.fn().mockResolvedValue({ success: true }) }
  window.ztools = { update: new UpdateAPI(transport), shell: new ShellAPI(transport) }
  window.__ztoolsToast = vi.fn()
})
afterEach(() => {
  setI18nLocale(originalLocale)
  wrapper?.unmount()
  wrapper = null
  document.body.replaceChildren()
  delete window.ztools
  delete window.__ztoolsToast
})

async function show(info) {
  wrapper = mount(UpdateNotification, { attachTo: document.body })
  await wrapper.vm.show('app', info)
  await flushPromises()
}

describe('更新通知的真实 SDK 链路', () => {
  it('更新说明渲染标题、列表和加粗，兼容旧换行并阻止脚本注入', async () => {
    await show({ ...macInfo, changelog: '## 修复\\n\\n- **窗口唤醒**已修复\\n- 安装更顺畅\\n\\n<script>alert(1)</script>\n[恶意链接](javascript:alert(1))' })
    expect(body().get('.update-changelog h2').text()).toBe('修复')
    expect(body().get('.update-changelog strong').text()).toBe('窗口唤醒')
    expect(body().get('.update-changelog').text()).not.toContain('##')
    expect(body().find('.update-changelog script').exists()).toBe(false)
    expect(body().find('.update-changelog a[href^="javascript:"]').exists()).toBe(false)
    expect(body().find('[role="dialog"]').exists()).toBe(true)
  })

  it('强制更新保留主动作，不提供跳过、稍后和关闭入口', async () => {
    await show({ ...macInfo, force: true, changelog: '' })
    expect(body().text()).toContain('新版本已就绪')
    expect(body().find('.update-skip').exists()).toBe(false)
    expect(body().find('.update-btn-ghost').exists()).toBe(false)
    expect(body().find('.rc-dialog-close').exists()).toBe(false)
    expect(body().get('.update-btn-primary').text()).toBe('立即更新')
  })

  it('Mac 检查结果经 SDK 下载并交给安装器，不打开浏览器', async () => {
    transport.call.mockImplementation(async method => method === 'update_check'
      ? { success: true, app: macInfo, web: null } : { success: true })
    const result = await window.ztools.update.check()
    await show(result.app)
    expect(body().text()).toContain('自动重启')
    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    expect(transport.call.mock.calls.map(([method]) => method)).toEqual(['update_check', 'update_download_start', 'update_install_start'])
    expect(transport.call).toHaveBeenCalledWith('update_download_start', expect.objectContaining({ downloadUrl: macInfo.downloadUrl }), { timeout: Infinity })
    expect(window.__ztoolsToast).toHaveBeenCalledWith('success', expect.stringContaining('即将重启'))
  })

  it('Mac 安装准备失败保留错误与重试按钮，不声称已完成', async () => {
    transport.call.mockImplementation(async method => {
      if (method === 'update_install_start') throw new Error('更新包签名不一致')
      return { success: true }
    })
    await show(macInfo)
    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    expect(body().text()).toContain('更新包签名不一致')
    expect(body().get('.update-btn-primary').text()).toBe('立即更新')
    expect(window.__ztoolsToast).not.toHaveBeenCalledWith('success', expect.anything())
    transport.call.mockResolvedValue({ success: true })
    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    expect(window.__ztoolsToast).toHaveBeenCalledWith('success', expect.any(String))
  })

  it('下载期间不重复请求，取消后迟到的下载成功不会继续安装或提示成功', async () => {
    let finish
    transport.call.mockImplementation(method => method === 'update_download_start'
      ? new Promise(resolve => { finish = resolve }) : Promise.resolve({ success: true, installing: false }))
    await show(macInfo)
    const button = body().get('.update-btn-primary')
    await button.trigger('click')
    await button.trigger('click')
    expect(transport.call).toHaveBeenCalledTimes(1)
    expect(body().find('.update-progress').exists()).toBe(true)
    await body().get('.update-btn-ghost').trigger('click')
    finish({ success: true })
    await flushPromises()
    expect(transport.call.mock.calls.map(([method]) => method)).toEqual(['update_download_start', 'update_cancel'])
    expect(window.__ztoolsToast).not.toHaveBeenCalled()
  })

  it('原生安装已接管时取消被拒绝，界面继续显示准备重启', async () => {
    let finish
    transport.call.mockImplementation(method => method === 'update_install_start'
      ? new Promise(resolve => { finish = resolve }) : Promise.resolve({ success: true, installing: method === 'update_cancel' }))
    await show(macInfo)
    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    await body().get('.update-btn-ghost').trigger('click')
    await flushPromises()
    expect(body().text()).toContain('正在校验并准备重启')
    expect(body().find('.update-btn-ghost').exists()).toBe(false)
    finish({ success: true })
    await flushPromises()
    expect(window.__ztoolsToast).toHaveBeenCalledWith('success', expect.any(String))
  })

  it.each(['failed', 'installing'])('安装先失败、取消随后 %s 时仍显示安装错误并允许重试', async outcome => {
    let failInstall
    let finishCancel
    transport.call.mockImplementation(method => {
      if (method === 'update_install_start') return new Promise((_resolve, reject) => { failInstall = reject })
      if (method === 'update_cancel') return new Promise((resolve, reject) => { finishCancel = () => outcome === 'failed' ? reject(new Error('取消失败')) : resolve({ success: true, installing: true }) })
      return Promise.resolve({ success: true })
    })
    await show(macInfo)
    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    await body().get('.update-btn-ghost').trigger('click')
    failInstall(new Error('安装准备失败'))
    await flushPromises()
    finishCancel()
    await flushPromises()
    expect(body().text()).toContain('安装准备失败')
    expect(body().get('.update-btn-primary').text()).toBe('立即更新')
  })

  it('首次下载失败后直接重试，接受新任务进度并在完成下载后关闭取消入口', async () => {
    let progressHandler
    let failDownload
    let finishDownload
    window.ztools.events = {
      subscribe: vi.fn().mockResolvedValue(true),
      on: (name, handler) => {
        if (name === 'update_download_progress') progressHandler = handler
      },
      off: vi.fn()
    }
    transport.call.mockImplementationOnce(() => new Promise((_resolve, reject) => { failDownload = reject }))
      .mockImplementationOnce(() => new Promise(resolve => { finishDownload = resolve }))
      .mockResolvedValue({ success: true })
    await show(macInfo)
    await body().get('.update-btn-primary').trigger('click')
    progressHandler({ payload: { type: 'app', operationId: 'first', percent: 40 } })
    failDownload(new Error('下载中断'))
    await flushPromises()
    await body().get('.update-btn-primary').trigger('click')
    progressHandler({ payload: { type: 'app', operationId: 'retry', percent: 30 } })
    await flushPromises()
    expect(body().get('.update-progress').text()).toContain('30%')
    progressHandler({ payload: { type: 'app', operationId: 'retry', percent: 100 } })
    await flushPromises()
    expect(body().text()).toContain('正在校验并准备重启')
    expect(body().find('.update-btn-ghost').exists()).toBe(false)
    finishDownload({ success: true })
    await flushPromises()
  })

  it('Windows 下载失败时不调用安装器，也不显示成功', async () => {
    transport.call.mockResolvedValue({ success: false, message: '下载校验失败' })
    await show({ ...macInfo, manualUpdate: false, downloadUrl: 'https://cdn.ztools.cn/client-v2/1.1.8.3/ZTools-1.1.8.3-windows-x64.exe' })
    expect(body().get('.update-btn-primary').text()).toBe('立即更新')
    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    expect(transport.call.mock.calls.map(([method]) => method)).toEqual(['update_download_start'])
    expect(body().text()).toContain('下载校验失败')
    expect(window.__ztoolsToast).not.toHaveBeenCalledWith('success', expect.anything())
  })

  it('Windows 下载和安装均成功后才提示安装器启动', async () => {
    await show({ ...macInfo, manualUpdate: false, downloadUrl: 'https://cdn.ztools.cn/client-v2/1.1.8.3/ZTools-1.1.8.3-windows-x64.exe' })
    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    expect(transport.call.mock.calls.map(([method]) => method)).toEqual(['update_download_start', 'update_install_start'])
    expect(window.__ztoolsToast).toHaveBeenCalledWith('success', expect.stringContaining('更新已准备完成'))
  })

  it('Windows 在清理偏好期间取消，随后恢复也不会开始下载安装', async () => {
    let finish
    window.ztools.db = {
      get: vi.fn().mockResolvedValue(null),
      delete: vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValue(null)
    }
    await show({ ...macInfo, manualUpdate: false })
    await body().get('.update-btn-primary').trigger('click')
    await body().get('.update-btn-ghost').trigger('click')
    finish()
    await flushPromises()
    expect(transport.call.mock.calls.map(([method]) => method)).toEqual(['update_cancel'])
    expect(window.__ztoolsToast).not.toHaveBeenCalled()
  })

  it('优先按当前响应式 locale 渲染 changelogI18n，并在热切换语言后实时更新', async () => {
    setI18nLocale('en-US')
    await show({
      ...macInfo,
      changelog: '## 默认说明\n- 默认内容',
      changelogI18n: {
        'zh-CN': '## 本次更新\n- **修复** 窗口焦点问题',
        'en-US': '## What is New\n- **Fixed** window focus handling'
      }
    })
    expect(body().get('.update-changelog h2').text()).toBe('What is New')
    expect(body().get('.update-changelog strong').text()).toBe('Fixed')
    expect(body().get('.update-changelog').text()).not.toContain('本次更新')

    // 打开期间热切换到简体中文，日志内容实时刷新
    setI18nLocale('zh-CN')
    await flushPromises()
    expect(body().get('.update-changelog h2').text()).toBe('本次更新')
    expect(body().get('.update-changelog strong').text()).toBe('修复')
  })

  it('changelogI18n 缺失当前语种或为空时安全回退默认 changelog', async () => {
    setI18nLocale('en-US')
    await show({
      ...macInfo,
      changelog: '## Release Notes\n- Fallback changelog item',
      changelogI18n: {
        'zh-CN': '## 中文说明\n- 仅有中文'
      }
    })
    expect(body().get('.update-changelog h2').text()).toBe('Release Notes')
    expect(body().get('.update-changelog').text()).toContain('Fallback changelog item')
  })

  it('更新进度、重启提示与错误提示固定在日志滚动容器外部，浏览长日志时持续可见', async () => {
    let failDownload
    transport.call.mockImplementation(method => {
      if (method === 'update_download_start') return new Promise((_resolve, reject) => { failDownload = reject })
      if (method === 'update_cancel') return Promise.reject(new Error('取消请求超时'))
      return Promise.resolve({ success: true })
    })
    await show(macInfo)

    const scrollContainer = body().get('.update-notes-scroll')
    const statusArea = body().get('.update-status')
    expect(scrollContainer.find('.update-changelog').exists()).toBe(true)
    expect(scrollContainer.find('.update-install-hint').exists()).toBe(false)
    expect(statusArea.find('.update-install-hint').exists()).toBe(true)

    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    expect(scrollContainer.find('.update-progress').exists()).toBe(false)
    expect(statusArea.find('.update-progress').exists()).toBe(true)
    expect(statusArea.find('.update-install-hint').exists()).toBe(false)

    // 取消失败时，进度与错误提示同时固定在状态区内
    await body().get('.update-btn-ghost').trigger('click')
    await flushPromises()
    expect(statusArea.find('.update-progress').exists()).toBe(true)
    expect(statusArea.find('.update-error').text()).toContain('取消请求超时')
    expect(scrollContainer.find('.update-error').exists()).toBe(false)

    failDownload(new Error('网络中断'))
    await flushPromises()
    expect(scrollContainer.find('.update-error').exists()).toBe(false)
    expect(statusArea.find('.update-error').text()).toContain('网络中断')
  })

  it('空日志占位留在滚动容器内，Web 更新且无错误时不渲染空的状态分隔区', async () => {
    wrapper = mount(UpdateNotification, { attachTo: document.body })
    await wrapper.vm.show('web', { version: '1.1.8.4', changelog: '' })
    await flushPromises()
    expect(body().find('.update-notes-scroll .update-empty').exists()).toBe(true)
    expect(body().find('.update-status').exists()).toBe(false)
  })

  it('应用退出交接导致 update_install_start 返回 APP_STOPPING 时静默收尾，不弹出更新失败错误提示', async () => {
    transport.call.mockImplementation(async method => {
      if (method === 'update_install_start') {
        throw Object.assign(new Error('Application is exiting'), { code: 'APP_STOPPING' })
      }
      return { success: true }
    })
    await show({ ...macInfo, manualUpdate: false, downloadUrl: 'https://cdn.ztools.cn/client-v2/1.1.8.3/ZTools-1.1.8.3-windows-x64.exe' })
    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    expect(window.__ztoolsToast).not.toHaveBeenCalled()
    expect(body().find('.update-error').exists()).toBe(false)
  })

  it('App 更新失败时在更新弹窗内展示失败原因与官网下载按钮，点击可打开官网下载页', async () => {
    transport.call.mockImplementation(async method => {
      if (method === 'update_install_start') throw new Error('安装包数字签名校验失败')
      return { success: true }
    })
    await show({ ...macInfo, manualUpdate: false, downloadUrl: 'https://cdn.ztools.cn/client-v2/1.1.8.3/ZTools-1.1.8.3-windows-x64.exe' })
    expect(body().find('.update-btn-download').exists()).toBe(false)

    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()

    expect(body().get('.update-error').text()).toContain('安装包数字签名校验失败')
    expect(body().get('.update-fallback-hint').text()).toContain('官网')
    const downloadBtn = body().get('.update-btn-download')
    expect(downloadBtn.text()).toContain('前往官网下载')

    await downloadBtn.trigger('click')
    await flushPromises()
    expect(transport.call).toHaveBeenCalledWith('shell_open_external', { url: 'https://www.ztools.cn/download.html' })
  })

  it('Web 更新失败与主进程 update_complete 异步失败事件均在更新弹窗展示并显示官网下载按钮', async () => {
    const listeners = {}
    window.ztools.events = {
      subscribe: vi.fn().mockResolvedValue(true),
      on: (name, handler) => { listeners[name] = handler },
      off: vi.fn()
    }
    window.ztools.sys = {
      getAppVersion: vi.fn().mockResolvedValue('1.3.0.3'),
      performUpdate: vi.fn().mockRejectedValue(new Error('资源包解压校验失败'))
    }
    wrapper = mount(UpdateNotification, { attachTo: document.body })
    await wrapper.vm.show('web', {
      version: '1.3.0.4',
      changelog: '界面修复',
      downloadUrl: 'https://cdn.ztools.cn/web-1.3.0.4.zip',
      checksum: 'b'.repeat(64),
      fileSize: 2048
    })
    await flushPromises()

    await body().get('.update-btn-primary').trigger('click')
    await flushPromises()
    expect(body().get('.update-error').text()).toContain('资源包解压校验失败')
    expect(body().find('.update-btn-download').exists()).toBe(true)

    // 关闭弹窗后收到宿主异步推送的 update_complete 失败事件（仅含 version 无下载地址），自动进入纯失败兜底弹窗
    await wrapper.vm.dismiss()
    await flushPromises()
    listeners.update_complete({
      payload: { type: 'web', success: false, version: '1.3.0.4', message: '主界面健康检查超时，已自动回滚' }
    })
    await flushPromises()
    expect(body().text()).toContain('更新失败')
    expect(body().text()).toContain('v1.3.0.4')
    expect(body().get('.update-error').text()).toContain('主界面健康检查超时，已自动回滚')
    expect(body().find('.update-btn-primary').exists()).toBe(false)
    expect(body().get('.update-btn-download').text()).toContain('前往官网下载')
  })

  it('showFailure 纯失败兜底模式直接打开弹窗展示错误，并处理打开官网外链异常', async () => {
    transport.call.mockImplementation(async method => {
      if (method === 'shell_open_external') throw new Error('系统浏览器未配置')
      return { success: true }
    })
    wrapper = mount(UpdateNotification, { attachTo: document.body })
    wrapper.vm.showFailure('app', '网络超时，无法连接更新服务器')
    await flushPromises()

    expect(body().text()).toContain('更新失败')
    expect(body().get('.update-error').text()).toContain('网络超时，无法连接更新服务器')
    expect(body().find('.update-btn-primary').exists()).toBe(false)
    const downloadBtn = body().get('.update-btn-download')
    expect(downloadBtn.text()).toContain('前往官网下载')

    await downloadBtn.trigger('click')
    await flushPromises()
    expect(body().get('.update-error').text()).toContain('系统浏览器未配置')
    expect(window.__ztoolsToast).toHaveBeenCalledWith('error', '系统浏览器未配置')
  })
})
