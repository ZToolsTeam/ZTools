import { beforeEach, describe, expect, it, vi } from 'vitest'

const lookups = vi.hoisted(() => [])
vi.mock('pinyin-pro', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    pinyin: (text, options) => {
      lookups.push(text)
      return actual.pinyin(text, options)
    }
  }
})

describe('拼音切分结果的缓存上限', () => {
  let getPinyinFull
  beforeEach(async () => {
    // 缓存是模块级的，每个用例重新加载一份，条数才数得准
    vi.resetModules()
    ;({ getPinyinFull } = await import('../pinyinSearch.js'))
  })

  /** 再查一遍，返回这段文字有没有被重新切分 */
  const isRecomputed = (text) => {
    lookups.length = 0
    getPinyinFull(text)
    return lookups.includes(text)
  }
  // 纯英文的填充条目不用查拼音，写满缓存很快
  const fill = (count, tag) => {
    for (let i = 0; i < count; i++) getPinyinFull(`${tag} ${i}`)
  }

  it('装了很多程序（超过原来的 5000 条）时，最早的条目不用重新切分', () => {
    expect(getPinyinFull('截图历史')).toBe('jietulishi')
    fill(12000, 'filler')
    expect(isRecomputed('截图历史')).toBe(false)
  })

  it('写满 20000 条后每次只淘汰最旧的一条，不会整表清空', () => {
    getPinyinFull('第一条')
    getPinyinFull('第二条')
    fill(19998, 'filler')
    expect(isRecomputed('第一条')).toBe(false)
    getPinyinFull('one more')
    expect(isRecomputed('第二条')).toBe(false)
    expect(isRecomputed('第一条')).toBe(true)
    // 被淘汰的重新算出来，结果与之前一致
    expect(getPinyinFull('第一条')).toBe('diyitiao')
  })

  it('多音字共用读音数组后互不影响：同一个字在不同词里各用各的读音', () => {
    expect(getPinyinFull('重复')).toBe('chongfu')
    expect(getPinyinFull('重量')).toBe('zhongliang')
    expect(getPinyinFull('重复')).toBe('chongfu')
    expect(getPinyinFull('音乐')).toBe('yinyue')
    expect(getPinyinFull('快乐')).toBe('kuaile')
    expect(getPinyinFull('音乐')).toBe('yinyue')
  })
})
