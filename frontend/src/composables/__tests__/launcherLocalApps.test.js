import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useCommandSearch } from '../useCommandSearch.js'
import { usePluginsStore } from '@/stores/plugins'

const appRecord = (display, english, dir = '/Applications') => ({
  name: `${english}.app`, display_name: display, path: `${dir}/${english}.app`, kind: 'application', is_dir: true, size: 0, mtime: 1
})
const fileRecord = (name, dir = '/Users/demo/Documents', extra = {}) => ({ name, path: `${dir}/${name}`, is_dir: false, size: 1, mtime: 1, ...extra })
const APPS = [appRecord('微信', 'WeChat'), appRecord('系统设置', 'System Settings'), appRecord('Adobe Photoshop 2024', 'Adobe Photoshop 2024')]

let scope
let searchFiles
let getFileIcon
let fileResponses
const create = (options) => scope.run(() => useCommandSearch(options))
const settle = () => vi.advanceTimersByTimeAsync(0)
// 文件检索防抖 80ms
const flushFiles = () => vi.advanceTimersByTimeAsync(100)
const names = (state) => state.filteredItems.value.map((item) => item.name)

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  vi.useFakeTimers()
  scope = effectScope()
  fileResponses = new Map()
  searchFiles = vi.fn(async (query, _limit, options) => {
    if (options?.scope === 'applications') return { files: APPS, scope: 'applications' }
    const files = fileResponses.get(query) ?? []
    return { files, ...(options?.scope ? { scope: options.scope } : {}) }
  })
  getFileIcon = vi.fn().mockResolvedValue('data:image/png;base64,aWNvbg==')
  window.__ztoolsLauncher = { searchFiles }
  window.ztools = { sys: { getFileIcon } }
  const store = usePluginsStore()
  store.installedPlugins = [
    { pluginId: 'wechat-multi', name: '微信多开', entry: 'dist/index.js', isDeclarative: true },
    { pluginId: 'docker-manager', name: 'Docker 管理', keywords: ['docker', 'ps'], entry: 'dist/index.js', isDeclarative: true },
    {
      pluginId: 'json-format', name: 'JSON 格式化', entry: 'dist/index.js', isDeclarative: true,
      features: [{ code: 'json-format', explain: 'JSON 格式化' }, { code: 'json-codegen', explain: 'JSON 生成类型' }]
    }
  ]
})

afterEach(() => {
  scope.stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
  delete window.__ztoolsLauncher
  delete window.ztools
})

describe('悬浮条本地程序列表：程序随按键当场出结果，文件晚到排在下面', () => {
  it('程序列表加载后按键同步出程序（不等文件检索），文件检索只要文件，晚到的文件排在下面且不重复程序', async () => {
    fileResponses.set('微信', [fileRecord('微信账单.csv'), { ...APPS[0] }])
    const state = create()
    await settle()
    expect(searchFiles).toHaveBeenCalledWith('', 12, { scope: 'applications' })

    state.search('微信')
    // 同一帧：程序与插件已经排好，文件检索还没发出
    expect(names(state).slice(0, 2)).toEqual(['微信', '微信多开'])
    expect(state.filteredItems.value[0].isApplication).toBe(true)
    expect(state.isSearching.value).toBe(true)

    await flushFiles()
    expect(searchFiles).toHaveBeenLastCalledWith('微信', 12, { scope: 'files' })
    expect(names(state)).toEqual(['微信', '微信多开', '微信账单.csv'])
    expect(state.isSearching.value).toBe(false)
  })

  it('同一档里按全局分类权重排序（2B 已安装软件 > 3A 插件 > 宿主内置指令）；英文名也能搜到程序；高亮区间来自排序结果', async () => {
    const state = create()
    await settle()
    state.search('设置')
    // 2B 已安装软件 (System Settings.app) 排第 1，宿主内置指令 (system-settings) 排第 2（最低）
    expect(state.filteredItems.value[0]).toMatchObject({ name: '系统设置', isApplication: true })
    expect(state.filteredItems.value[1]).toMatchObject({ key: 'system-settings', name: '系统设置' })
    expect(state.highlightParts(state.filteredItems.value[0])).toEqual([
      { text: '系统', hit: false }, { text: '设置', hit: true }
    ])

    state.search('wechat')
    expect(state.filteredItems.value[0].name).toBe('微信')
  })

  it('程序与文件所在路径不当作描述参与匹配（ys 不会命中 /System/Applications 下的程序）', async () => {
    fileResponses.set('ys', [fileRecord('notes.txt', '/Users/demo/system-files')])
    const state = create()
    await settle()
    state.search('ys')
    await flushFiles()
    expect(names(state).some((name) => ['微信', '系统设置', 'Adobe Photoshop 2024'].includes(name))).toBe(false)
    // 主进程按路径命中的文件仍保留在文件段末尾，不被丢弃
    expect(names(state)).toContain('notes.txt')
  })

  it('与插件同名的默认子命令只出现一次', async () => {
    const state = create({ enableFileSearch: false })
    state.search('json')
    expect(names(state).filter((name) => name === 'JSON 格式化')).toHaveLength(1)
    expect(names(state)).toContain('JSON 生成类型')
  })

  it('输入同一个词时选中的那一项排第一（ps：Photoshop 只是单词内字母命中，选 1 次不置顶防误点，选 2 次后排在触发词完全一致的插件前）', async () => {
    const state = create()
    await settle()
    state.search('ps')
    expect(state.filteredItems.value[0].name).toBe('Docker 管理')
    const photoshop = state.filteredItems.value.find((item) => item.name === 'Adobe Photoshop 2024')
    expect(photoshop).toBeTruthy()
    state.recordUsage(photoshop.key)

    state.search('')
    state.search('ps')
    expect(state.filteredItems.value[0].name).toBe('Docker 管理')

    state.recordUsage(photoshop.key)
    state.search('')
    state.search('ps')
    expect(state.filteredItems.value[0].name).toBe('Adobe Photoshop 2024')
    // 别的词不受影响
    state.search('docker')
    expect(state.filteredItems.value[0].name).toBe('Docker 管理')
  })

  it('只输入一个英文字母不发文件检索，程序与插件照常出现', async () => {
    const state = create()
    await settle()
    searchFiles.mockClear()
    state.search('w')
    await flushFiles()
    expect(searchFiles).not.toHaveBeenCalled()
    expect(state.isSearching.value).toBe(false)
    expect(names(state)).toContain('微信')
    // 单个汉字照常检索文件
    state.search('图')
    await flushFiles()
    expect(searchFiles).toHaveBeenCalledWith('图', 12, { scope: 'files' })
  })

  it('继续输入时保留仍然匹配的旧文件，新结果到达再替换；不再匹配的先去掉；同档时文件夹、最近修改的在前', async () => {
    fileResponses.set('rep', [
      fileRecord('report-old.pdf', '/Users/demo', { mtime: 10 }),
      fileRecord('reports', '/Users/demo', { is_dir: true, mtime: 1 }),
      fileRecord('report-new.pdf', '/Users/demo', { mtime: 99 }),
      fileRecord('rep.txt', '/Users/demo/a/b')
    ])
    const state = create()
    await settle()
    state.search('rep')
    await flushFiles()
    expect(names(state)).toEqual(['rep.txt', 'reports', 'report-new.pdf', 'report-old.pdf'])

    let release
    searchFiles.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    state.search('repo')
    expect(names(state)).toEqual(['reports', 'report-new.pdf', 'report-old.pdf'])
    await flushFiles()
    release({ files: [fileRecord('repository')], scope: 'files' })
    await settle()
    expect(names(state)).toEqual(['repository'])
  })

  it('[兼容] 旧版主进程不认识范围：程序随文件结果返回并与插件混排，文件检索不带范围', async () => {
    searchFiles.mockImplementation(async (query) => (query === '微信'
      ? { files: [{ ...APPS[0] }, fileRecord('微信账单.csv')] }
      : { files: [fileRecord('recent.txt')] }))
    const state = create()
    await settle()
    state.search('微信')
    expect(names(state)).toEqual(['微信多开'])
    await flushFiles()
    expect(searchFiles).toHaveBeenLastCalledWith('微信', 12)
    expect(names(state)).toEqual(['微信', '微信多开', '微信账单.csv'])
  })

  it('[故障] 读取程序列表失败：如实告警并退回旧行为；获得焦点后节流重试，成功后改为本地匹配', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    searchFiles.mockImplementationOnce(async () => ({ success: false, error: { message: 'IPC disconnected' } }))
    const state = create()
    await settle()
    expect(warn).toHaveBeenCalledWith('[useCommandSearch] 读取程序列表失败:', expect.any(Error))

    state.search('微信')
    expect(names(state)).toEqual(['微信多开'])
    await flushFiles()
    expect(searchFiles).toHaveBeenLastCalledWith('微信', 12)

    window.dispatchEvent(new Event('focus'))
    await settle()
    state.search('微信')
    expect(names(state)[0]).toBe('微信')

    // 5 秒内再次获得焦点不重复读取
    const calls = searchFiles.mock.calls.filter(([, , options]) => options?.scope === 'applications').length
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(searchFiles.mock.calls.filter(([, , options]) => options?.scope === 'applications')).toHaveLength(calls)
    await vi.advanceTimersByTimeAsync(5001)
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(searchFiles.mock.calls.filter(([, , options]) => options?.scope === 'applications')).toHaveLength(calls + 1)
  })

  it('窗口开着时每 10 分钟刷新一次程序列表（打开授权 30 分钟过期），销毁后停止', async () => {
    create()
    await settle()
    const listCalls = () => searchFiles.mock.calls.filter(([, , options]) => options?.scope === 'applications').length
    expect(listCalls()).toBe(1)
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(listCalls()).toBe(2)
    scope.stop()
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    expect(listCalls()).toBe(2)
  })

  it('排在前面的程序按需取图标，同一程序只取一次；取不到的本次不再重试', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    getFileIcon.mockImplementation(async (path) => {
      if (path.includes('System Settings')) throw new Error('unavailable')
      return 'data:image/png;base64,aWNvbg=='
    })
    const state = create()
    await settle()
    state.search('wx')
    await settle()
    expect(state.filteredItems.value[0].icon).toBe('data:image/png;base64,aWNvbg==')
    state.search('weixin')
    await settle()
    expect(getFileIcon.mock.calls.filter(([path]) => path.includes('WeChat'))).toHaveLength(1)

    state.search('设置')
    await settle()
    state.search('xtsz')
    await settle()
    expect(getFileIcon.mock.calls.filter(([path]) => path.includes('System Settings'))).toHaveLength(1)
    const sysSettingsApp = state.filteredItems.value.find((item) => item.isApplication && item.name === '系统设置')
    expect(sysSettingsApp?.icon).toBe('')
  })

  it('空查询不展示未使用过的系统程序，但展示用过的系统程序；作用域销毁后晚到的程序列表与文件结果都不写回', async () => {
    let releaseApps
    searchFiles.mockImplementationOnce(() => new Promise((resolve) => { releaseApps = resolve }))
    const state = create()
    expect(names(state).some((name) => name === '微信')).toBe(false)
    scope.stop()
    releaseApps({ files: APPS, scope: 'applications' })
    await settle()
    state.search('微信')
    expect(names(state)).toEqual(['微信多开'])
  })

  it('延迟返回应用图标后，filteredItems 产生新引用并响应更新（覆盖 withPinState 浅拷贝场景）', async () => {
    let resolveIcon
    getFileIcon.mockImplementationOnce(() => new Promise((resolve) => { resolveIcon = resolve }))
    // 固定微信以强制触发 withPinState 返回浅拷贝新对象
    window.__ztoolsLauncher.getPanelData = vi.fn().mockResolvedValue({
      items: [],
      pinnedEntries: [
        {
          pinKey: 'file:/Applications/WeChat.app',
          entry: { kind: 'file', path: '/Applications/WeChat.app', name: '微信', isDir: true, isApplication: true },
          available: true
        }
      ]
    })

    const state = create()
    await settle()
    state.search('wechat')
    await settle()

    const beforeList = state.filteredItems.value
    const beforeItem = beforeList.find((item) => item.path === '/Applications/WeChat.app')
    expect(beforeItem).toBeTruthy()
    expect(beforeItem.pinned).toBe(true)
    expect(beforeItem.icon).toBe('')

    resolveIcon('data:image/png;base64,aWNvbg==')
    await settle()

    const afterList = state.filteredItems.value
    const afterItem = afterList.find((item) => item.path === '/Applications/WeChat.app')
    expect(afterList).not.toBe(beforeList)
    expect(afterItem).not.toBe(beforeItem)
    expect(afterItem?.icon).toBe('data:image/png;base64,aWNvbg==')
  })

  it('普通文件结果中的 .exe/.lnk 触发 getFileIcon 并响应更新，非 .exe/.lnk 文件（如 .csv/.txt）不触发', async () => {
    let resolveExeIcon
    let resolveLnkIcon
    getFileIcon.mockImplementation((filePath) => {
      if (filePath.endsWith('geek.exe')) return new Promise((resolve) => { resolveExeIcon = resolve })
      if (filePath.endsWith('tool.lnk')) return new Promise((resolve) => { resolveLnkIcon = resolve })
      return Promise.resolve('data:image/png;base64,aWNvbg==')
    })

    fileResponses.set('工具', [
      fileRecord('geek.exe', 'D:\\Tools'),
      fileRecord('tool.lnk', 'D:\\Tools'),
      fileRecord('工具清单.csv', 'D:\\Docs'),
      fileRecord('工具说明.txt', 'D:\\Docs')
    ])

    const state = create()
    await settle()
    getFileIcon.mockClear()

    state.search('工具')
    await flushFiles()

    const calledPaths = getFileIcon.mock.calls.map(([p]) => p)
    expect(calledPaths).toContain('D:\\Tools/geek.exe')
    expect(calledPaths).toContain('D:\\Tools/tool.lnk')
    expect(calledPaths.some((p) => p.endsWith('.csv') || p.endsWith('.txt'))).toBe(false)

    const beforeList = state.filteredItems.value
    resolveExeIcon('data:image/png;base64,ZXhlSWNvbg==')
    resolveLnkIcon('data:image/png;base64,bG5rSWNvbg==')
    await settle()

    expect(state.filteredItems.value).not.toBe(beforeList)
    expect(state.filteredItems.value.find((item) => item.fileName === 'geek.exe')?.icon).toBe('data:image/png;base64,ZXhlSWNvbg==')
    expect(state.filteredItems.value.find((item) => item.fileName === 'tool.lnk')?.icon).toBe('data:image/png;base64,bG5rSWNvbg==')
    expect(state.filteredItems.value.find((item) => item.fileName === '工具清单.csv')?.icon).toBe('')
    expect(state.filteredItems.value.find((item) => item.fileName === '工具说明.txt')?.icon).toBe('')
  })

  it('空载荷 data:image/png;base64, 被严格拦截且不写入 item.icon', async () => {
    getFileIcon.mockResolvedValue('data:image/png;base64,')
    const state = create()
    await settle()

    state.search('wechat')
    await settle()

    const wechat = state.filteredItems.value.find((item) => item.path === '/Applications/WeChat.app')
    expect(wechat).toBeTruthy()
    expect(wechat.icon).toBe('')
  })

  it('中文系统工具（含英文 altNames）成功去重英文开始菜单快捷方式 Task Manager.lnk', async () => {
    searchFiles.mockImplementation(async (query, _limit, options) => {
      if (options?.scope === 'applications') {
        return {
          scope: 'applications',
          files: [
            ...APPS,
            {
              name: 'Task Manager.lnk',
              display_name: 'Task Manager',
              path: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\System Tools\\Task Manager.lnk',
              kind: 'application',
              is_dir: false,
              size: 1024,
              mtime: 1
            }
          ]
        }
      }
      return { files: fileResponses.get(query) ?? [], ...(options?.scope ? { scope: options.scope } : {}) }
    })
    window.__ztoolsLauncher.getPanelData = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'taskmgr',
          type: 'system_tool',
          name: '任务管理器',
          altNames: ['Task Manager'],
          keywords: ['taskmgr', 'task manager'],
          iconUrl: 'data:image/png;base64,dGFza21ncg=='
        }
      ],
      pinnedEntries: []
    })

    const state = create()
    await settle()

    state.search('Task Manager')
    await settle()

    const matchedTools = state.filteredItems.value.filter(
      (item) => item.name === '任务管理器' || item.name === 'Task Manager'
    )
    expect(matchedTools).toHaveLength(1)
    expect(matchedTools[0].type).toBe('system-tool')
    expect(matchedTools[0].name).toBe('任务管理器')
    expect(matchedTools[0].icon).toBe('data:image/png;base64,dGFza21ncg==')
  })

  it('窗口获得焦点触发 refreshApplications 后已解析的应用图标不丢失', async () => {
    const state = create()
    await settle()

    state.search('wechat')
    await settle()
    expect(state.filteredItems.value[0].icon).toBe('data:image/png;base64,aWNvbg==')

    // 推进超过 5s 节流间隔后触发窗口焦点刷新，验证已解析图标完整保留且不重复请求
    getFileIcon.mockClear()
    await vi.advanceTimersByTimeAsync(5001)
    window.dispatchEvent(new Event('focus'))
    await settle()

    const wechat = state.filteredItems.value.find((item) => item.path === '/Applications/WeChat.app')
    expect(wechat?.icon).toBe('data:image/png;base64,aWNvbg==')
    expect(getFileIcon).not.toHaveBeenCalled()
  })

  it('图标拉取失败后在 30s 冷却期内不重试，冷却期满后允许重试恢复', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let attempt = 0
    getFileIcon.mockImplementation(async (filePath) => {
      if (filePath.includes('System Settings')) {
        attempt++
        if (attempt === 1) throw new Error('temporary icon error')
        return 'data:image/png;base64,cmVjb3ZlcmVk'
      }
      return 'data:image/png;base64,aWNvbg=='
    })

    const state = create()
    await settle()

    state.search('设置')
    await settle()
    expect(attempt).toBe(1)
    expect(state.filteredItems.value.find((item) => item.isApplication && item.name === '系统设置')?.icon).toBe('')

    // 冷却期（< 30s）内再次搜索不重试
    await vi.advanceTimersByTimeAsync(15_000)
    state.search('xtsz')
    await settle()
    expect(attempt).toBe(1)

    // 冷却期（> 30s）满后再次搜索自动重试并成功展示图标
    await vi.advanceTimersByTimeAsync(16_000)
    state.search('设置')
    await settle()
    expect(attempt).toBe(2)
    expect(state.filteredItems.value.find((item) => item.isApplication && item.name === '系统设置')?.icon).toBe(
      'data:image/png;base64,cmVjb3ZlcmVk'
    )
  })

  it('[性能] 图标到达只换掉对应的条目，不重新排序；其余条目与高亮片段沿用原来的引用', async () => {
    const icons = new Map()
    getFileIcon.mockImplementation((path) => new Promise((resolve) => icons.set(path, resolve)))
    fileResponses.set('工具', [fileRecord('工具甲.exe', '/Tools'), fileRecord('工具乙.lnk', '/Tools'), fileRecord('工具清单.csv', '/Docs')])
    const state = create()
    await settle()
    state.search('工具')
    await flushFiles()

    const before = state.filteredItems.value
    const partsBefore = before.map(state.highlightParts)
    const rankedCommands = state.matchedPlugins.value
    icons.get('/Tools/工具甲.exe')('data:image/png;base64,Z2Vlaw==')
    // 另一个返回空载荷，不能影响已取到的那个
    icons.get('/Tools/工具乙.lnk')('data:image/png;base64,')
    await settle()

    const after = state.filteredItems.value
    expect(after.map((item) => item.path)).toEqual(before.map((item) => item.path))
    after.forEach((item, index) => {
      if (item.path === '/Tools/工具甲.exe') {
        expect(item).toEqual({ ...before[index], icon: 'data:image/png;base64,Z2Vlaw==' })
      } else {
        expect(item).toBe(before[index])
      }
      expect(state.highlightParts(item)).toBe(partsBefore[index])
    })
    expect(state.matchedPlugins.value).toBe(rankedCommands)
    expect(state.fileResults.value.map((item) => Boolean(item.icon))).toEqual([true, false, false])

    // 同一个词再搜一次，主进程返回全新的条目，图标直接贴上，不再请求
    getFileIcon.mockClear()
    state.search('工具')
    await flushFiles()
    expect(state.filteredItems.value.find((item) => item.path === '/Tools/工具甲.exe')).toEqual(after.find((item) => item.path === '/Tools/工具甲.exe'))
    expect(getFileIcon).not.toHaveBeenCalled()
  })

  it.each([
    ['空载荷', 'data:image/png;base64,'],
    ['不是图片', 'data:text/plain;base64,aWNvbg=='],
    ['空值', null],
    ['对象', { icon: 'x' }]
  ])('图标数据无效（%s）时结果列表原样不动，也不会反复请求', async (_label, invalid) => {
    let resolveIcon
    getFileIcon.mockImplementation(() => new Promise((resolve) => { resolveIcon = resolve }))
    const state = create()
    await settle()
    state.search('wechat')
    await settle()
    const before = state.filteredItems.value
    resolveIcon(invalid)
    await settle()
    expect(state.filteredItems.value).toBe(before)
    expect(before[0]).toMatchObject({ path: '/Applications/WeChat.app', icon: '' })
    expect(getFileIcon).toHaveBeenCalledTimes(1)
  })

  it('高亮片段随搜索词变化；换回原来的词时结果不变，缓存写满后仍然正确', async () => {
    const state = create()
    await settle()
    const hits = () => state.highlightParts(state.filteredItems.value.find((item) => item.path === '/Applications/WeChat.app'))
    state.search('微')
    expect(hits()).toEqual([{ text: '微', hit: true }, { text: '信', hit: false }])
    state.search('wx')
    expect(hits()).toEqual([{ text: '微信', hit: true }])
    for (let i = 0; i < 600; i++) state.highlightParts({ name: `填充 ${i}` })
    expect(hits()).toEqual([{ text: '微信', hit: true }])
    state.search('微')
    expect(hits()).toEqual([{ text: '微', hit: true }, { text: '信', hit: false }])
    expect(state.highlightParts(null)).toEqual([{ text: '', hit: false }])
  })

  it('固定磁贴：固定时存下的图标优先，没有的贴现取的原生图标且不影响其他磁贴；失效后不再贴', async () => {
    const saved = 'data:image/png;base64,c2F2ZWQ='
    const native = 'data:image/png;base64,bmF0aXZl'
    const pin = (path, extra = {}) => ({ pinKey: `file:${path}`, entry: { kind: 'file', path, name: path.split('/').pop(), isDir: false, isApplication: true }, available: true, ...extra })
    const panel = { items: [], pinnedEntries: [pin('/Applications/WeChat.app', { iconUrl: saved }), pin('/Applications/System Settings.app')] }
    window.__ztoolsLauncher.getPanelData = vi.fn(async () => panel)
    let resolveIcon
    getFileIcon.mockImplementation(() => new Promise((resolve) => { resolveIcon = resolve }))
    const state = create()
    await settle()
    const icons = () => state.pinnedItems.value.map((item) => item.icon)
    expect(icons()).toEqual([saved, ''])
    expect(getFileIcon.mock.calls).toEqual([['/Applications/System Settings.app']])

    const [firstTile] = state.pinnedItems.value
    resolveIcon(native)
    await settle()
    expect(icons()).toEqual([saved, native])
    expect(state.pinnedItems.value[0]).toBe(firstTile)

    panel.pinnedEntries = [panel.pinnedEntries[0], pin('/Applications/System Settings.app', { available: false })]
    await state.refreshPanelData()
    await settle()
    expect(state.pinnedItems.value[1].available).toBe(false)
    expect(icons()).toEqual([saved, ''])
  })
})
