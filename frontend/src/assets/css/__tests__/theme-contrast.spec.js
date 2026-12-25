import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { resolveAntdThemeTokens } from '@/constants/themes'

/**
 * 2 套方案 × 亮 / 暗 × 6 款主题色共 24 套配色的可读性底线。
 * 直接读主题 CSS 计算：以后调色或新增主题色，低于底线会在这里失败，而不是等用户说看不清。
 */
const THEME_DIR = path.resolve(__dirname, '../themes')
const ACCENTS = ['ember', 'glacier', 'jade', 'iris', 'crimson', 'mono']
const FLAT_BACKGROUNDS = ['--rc-surface', '--rc-surface-subtle', '--rc-canvas', '--rc-side', '--rc-head']

function readBlocks(file) {
  const css = fs.readFileSync(path.join(THEME_DIR, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
    vars: Object.fromEntries([...m[2].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((v) => [v[1], v[2].trim()]))
  }))
}

const SOLID = readBlocks('solid.css')
const HIGH_CONTRAST = readBlocks('high-contrast.css')

/** 按层叠顺序合并 html 元素上命中的变量块 */
function resolveVars(scheme, dark, accent) {
  const pick = (blocks, selector) => {
    const hits = blocks.filter((b) => b.selectors.includes(selector))
    if (hits.length === 0 && !(accent === 'ember' && selector.includes('ember'))) throw new Error(`主题 CSS 里没有选择器 ${selector}`)
    return Object.assign({}, ...hits.map((b) => b.vars))
  }
  const layers = [pick(SOLID, ':root')]
  if (dark) layers.push(pick(SOLID, '.dark'))
  layers.push(pick(SOLID, `[data-accent='${accent}']`))
  if (dark) layers.push(pick(SOLID, `[data-accent='${accent}'].dark`))
  if (scheme === 'high-contrast') {
    const root = "[data-scheme='high-contrast']"
    layers.push(pick(HIGH_CONTRAST, root))
    if (dark) layers.push(pick(HIGH_CONTRAST, `${root}.dark`))
    layers.push(pick(HIGH_CONTRAST, `${root}[data-accent='${accent}']`))
    if (dark) layers.push(pick(HIGH_CONTRAST, `${root}[data-accent='${accent}'].dark`))
  }
  return Object.assign({}, ...layers)
}

/** 求出颜色的 [r, g, b, a]，支持主题里用到的 #rrggbb / rgba() / var() / color-mix() */
function parseColor(vars, value, depth = 0) {
  if (value === undefined || depth > 10) throw new Error('颜色变量缺失或循环引用')
  if (value === 'transparent') return [0, 0, 0, 0]
  const ref = /^var\((--[\w-]+)\)$/.exec(value)
  if (ref) return parseColor(vars, vars[ref[1]], depth + 1)
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value)
  if (hex) return [...hex.slice(1).map((h) => parseInt(h, 16)), 1]
  const rgba = /^rgba?\(([\d.,\s]+)\)$/.exec(value)
  if (rgba) {
    const [r, g, b, a = 1] = rgba[1].split(',').map(Number)
    return [r, g, b, a]
  }
  const mix = /^color-mix\(in srgb, (\S+) ([\d.]+)%, (\S+)\)$/.exec(value)
  if (mix) {
    const weight = Number(mix[2]) / 100
    const first = parseColor(vars, mix[1], depth + 1)
    const second = parseColor(vars, mix[3], depth + 1)
    const alpha = first[3] * weight + second[3] * (1 - weight)
    const channel = (i) => (first[i] * first[3] * weight + second[i] * second[3] * (1 - weight)) / alpha
    return [channel(0), channel(1), channel(2), alpha]
  }
  throw new Error(`不认识的颜色写法：${value}`)
}

const blend = (front, back) => [0, 1, 2].map((i) => front[i] * front[3] + back[i] * (1 - front[3])).concat(1)

function contrast(a, b) {
  const luminance = (color) => {
    const [r, g, bl] = color.slice(0, 3).map((v) => {
      const c = v / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const PALETTES = ['solid', 'high-contrast'].flatMap((scheme) =>
  [false, true].flatMap((dark) =>
    ACCENTS.map((accent) => [`${scheme} / ${dark ? 'dark' : 'light'} / ${accent}`, { scheme, dark, accent }])
  )
)

describe.each(PALETTES)('主题对比度：%s', (_name, { scheme, dark, accent }) => {
  const vars = resolveVars(scheme, dark, accent)
  const color = (name) => parseColor(vars, vars[name])
  const backgrounds = FLAT_BACKGROUNDS.map(color)
  const lowest = (name) => Math.min(...backgrounds.map((bg) => contrast(color(name), bg)))

  it('弱文字在五种底色上都不低于 4.5，四档层次仍然分得开', () => {
    expect(lowest('--rc-text-muted')).toBeGreaterThanOrEqual(4.5)
    expect(lowest('--rc-text-faint')).toBeGreaterThanOrEqual(4.5)
    const [primary, secondary, muted, faint] = ['primary', 'secondary', 'muted', 'faint'].map((t) =>
      contrast(color(`--rc-text-${t}`), color('--rc-surface'))
    )
    expect(primary / secondary).toBeGreaterThan(1.15)
    expect(secondary / muted).toBeGreaterThan(1.15)
    expect(muted / faint).toBeGreaterThan(1.1)
  })

  it('悬停底色上：列表行把最弱一档换成 muted，菜单行换成 secondary，都不低于 4.5', () => {
    for (const bg of backgrounds) {
      for (const hover of ['--rc-state-hover-bg', '--rc-surface-hover']) {
        expect(contrast(color('--rc-text-muted'), blend(color(hover), bg))).toBeGreaterThanOrEqual(4.5)
      }
      expect(contrast(color('--rc-text-secondary'), blend(color('--rc-surface-active'), bg))).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('选中底色上的弱文字不低于 4.5；纯色方案的选中态、幽灵按钮悬停都比普通悬停明显', () => {
    for (const base of ['--rc-surface', '--rc-side']) {
      const bg = color(base)
      const selected = blend(color('--rc-state-selected-bg'), bg)
      expect(contrast(color('--rc-text-muted'), selected)).toBeGreaterThanOrEqual(4.5)
      // 高对比度方案靠描边和强调色染底区分，不比底色深浅
      if (scheme === 'solid') {
        expect(contrast(selected, bg)).toBeGreaterThan(contrast(blend(color('--rc-state-hover-bg'), bg), bg))
      }
    }
    const ghost = blend(color('--rc-btn-ghost-bg'), color('--rc-surface'))
    const ghostHover = blend(color('--rc-btn-ghost-bg-hover'), color('--rc-surface'))
    expect(contrast(ghostHover, ghost)).toBeGreaterThan(1.1)
  })

  it('主按钮文字在常态与悬停下都不低于 4.5，焦点环对底色不低于 3', () => {
    const text = color('--rc-btn-primary-text')
    expect(contrast(text, color('--rc-btn-primary-bg'))).toBeGreaterThanOrEqual(4.5)
    expect(contrast(text, color('--rc-btn-primary-bg-hover'))).toBeGreaterThanOrEqual(4.5)
    expect(lowest('--rc-focus-ring-color')).toBeGreaterThanOrEqual(3)
  })

  it('Ant Design 的主色与状态色和 CSS 变量一致', () => {
    const tokens = resolveAntdThemeTokens(scheme, dark, accent)
    expect(tokens.colorPrimary).toBe(vars['--rc-accent-fill'])
    expect(tokens.colorSuccess).toBe(vars['--rc-success'])
    expect(tokens.colorWarning).toBe(vars['--rc-warning'])
    expect(tokens.colorError).toBe(vars['--rc-error'])
  })
})
