import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const apiMock = vi.hoisted(() => ({ getCategories: vi.fn() }))
vi.mock('@/api/apiserver', () => apiMock)

import { useCategoriesStore, mergeLocalCategories } from '@/stores/categories'
import { getBundledPluginEntries, normalizePluginCategory } from '@/utils/bundledPlugins'

const REMOTE = [
  { id: 1, name: '系统工具', slug: 'system' },
  { id: 2, name: '办公效率', slug: 'office' },
  { id: 3, name: '媒体处理', slug: 'media' },
  { id: 6, name: '安全工具', slug: 'security' }
]
const localNames = () => [...new Set(getBundledPluginEntries().flatMap((e) => e.category.split(' / ')).filter(Boolean))]

describe('分类列表补上内置插件用到的分类', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    apiMock.getCategories.mockReset()
  })

  it('[回归] 远端分类与内置插件分类对不上时，补上内置插件的分类，每个内置插件都有分类可归', async () => {
    apiMock.getCategories.mockResolvedValue(REMOTE)
    const store = useCategoriesStore()
    await store.fetchCategories(true)
    const names = store.items.map((c) => c.name)
    expect(names.slice(0, 2)).toEqual(['办公效率', '系统工具'])
    expect(names).toContain('图像媒体')
    expect(names).toContain('安全隐私')
    for (const name of localNames()) expect(names).toContain(name)
    for (const entry of getBundledPluginEntries()) {
      for (const name of entry.category.split(' / ')) expect(names, entry.pluginId).toContain(name)
    }
    // 侧栏有图标，不出现重复
    expect(new Set(names).size).toBe(names.length)
    expect(store.sidebarCategories.find((c) => c.name === '开发工具')?.icon).toBe('fa-code')
  })

  it('[破坏性] 远端分类接口失败或返回空时，回退分类之外同样补上内置插件分类', async () => {
    for (const behave of [() => apiMock.getCategories.mockRejectedValueOnce(new Error('500')), () => apiMock.getCategories.mockResolvedValueOnce([]), () => apiMock.getCategories.mockResolvedValueOnce(null)]) {
      setActivePinia(createPinia())
      behave()
      const store = useCategoriesStore()
      await store.fetchCategories(true)
      const names = store.items.map((c) => c.name)
      for (const name of localNames()) expect(names).toContain(name)
      expect(store.loaded).toBe(!store.error)
    }
  })

  it('远端已有同名分类时不重复添加；坏数据不崩溃', () => {
    const merged = mergeLocalCategories([...REMOTE, { id: 9, name: '开发工具' }])
    expect(merged.filter((c) => c.name === '开发工具')).toHaveLength(1)
    expect(merged.find((c) => c.name === '开发工具').id).toBe('developer')
    expect(merged.find((c) => c.name === '开发工具').slug).toBe('developer')
    expect(() => mergeLocalCategories(null)).not.toThrow()
    expect(mergeLocalCategories([null, undefined]).every((entry) => entry?.name && entry?.id)).toBe(true)
  })

  it('[回归] 内置插件多分类标签统一收敛为标准四字分类，侧栏绝不出现带斜杠的超长复合分类名', async () => {
    apiMock.getCategories.mockResolvedValue(REMOTE)
    const store = useCategoriesStore()
    await store.fetchCategories(true)
    const names = store.items.map((c) => c.name)
    for (const name of names) {
      expect(name).not.toContain('/')
      expect(name.length).toBeLessThanOrEqual(6)
    }
    expect(normalizePluginCategory(['图像媒体', '办公效率'])).toBe('图像媒体 / 办公效率')
    expect(normalizePluginCategory(['文件管理', '办公效率'])).toBe('文件管理 / 办公效率')
    expect(normalizePluginCategory(['办公效率', '文档处理'])).toBe('办公效率')
    expect(normalizePluginCategory(['办公效率', '文本工具'])).toBe('办公效率')
    expect(normalizePluginCategory(['效率工具', '办公工具'])).toBe('办公效率')
    expect(normalizePluginCategory('图像媒体 / 办公效率')).toBe('图像媒体 / 办公效率')
    expect(normalizePluginCategory('system')).toBe('系统工具')
    expect(normalizePluginCategory('utility')).toBe('办公效率')
    expect(normalizePluginCategory(['文件管理', '系统工具'])).toBe('文件管理 / 系统工具')
    // 异常与边界输入防御
    expect(normalizePluginCategory(null, '系统工具')).toBe('系统工具')
    expect(normalizePluginCategory(undefined)).toBe('')
    expect(normalizePluginCategory([])).toBe('')
    expect(normalizePluginCategory(['', '   '], '办公效率')).toBe('办公效率')
  })

  it('请求还没返回时已经有内置分类可用，目录返回后按目录内容更新', async () => {
    let resolveRemote
    apiMock.getCategories.mockImplementationOnce(() => new Promise((resolve) => { resolveRemote = resolve }))
    const store = useCategoriesStore()
    const pending = store.fetchCategories()

    expect(store.loading).toBe(true)
    expect(store.loaded).toBe(false)
    expect(store.items.map((c) => c.id)).toEqual(mergeLocalCategories([]).map((c) => c.id))
    expect(store.items.length).toBeGreaterThan(0)

    resolveRemote([{ id: 'system', name: '系统工具', pluginsCount: 7 }])
    await pending
    expect(store.loading).toBe(false)
    expect(store.loaded).toBe(true)
    expect(store.items.find((c) => c.id === 'system').pluginsCount).toBe(7)
  })

  it('[故障] 已经拿到过的分类和数量，刷新失败后原样保留', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apiMock.getCategories.mockResolvedValueOnce([{ id: 'system', name: '系统工具', pluginsCount: 7 }])
    const store = useCategoriesStore()
    await store.fetchCategories()
    const before = store.items

    apiMock.getCategories.mockRejectedValueOnce(new Error('目录超时'))
    await store.fetchCategories(true)
    expect(store.error).toBe('目录超时')
    expect(store.items).toEqual(before)
    expect(store.items.find((c) => c.id === 'system').pluginsCount).toBe(7)
    warnSpy.mockRestore()
  })

  it('[故障] 目录失败时仍记为未加载并给出错误，重试成功后恢复；重试期间不清空已有分类', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    apiMock.getCategories.mockRejectedValueOnce(new Error('目录超时'))
    const store = useCategoriesStore()
    await store.fetchCategories()
    expect(store.loaded).toBe(false)
    expect(store.error).toBe('目录超时')

    let resolveRetry
    apiMock.getCategories.mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve }))
    const retry = store.fetchCategories(true)
    expect(store.error).toBe(null)
    expect(store.items.length).toBeGreaterThan(0)
    resolveRetry(REMOTE)
    await retry
    expect(store.loaded).toBe(true)
    expect(store.error).toBe(null)
    expect(apiMock.getCategories).toHaveBeenCalledTimes(2)
    warnSpy.mockRestore()
  })
})
