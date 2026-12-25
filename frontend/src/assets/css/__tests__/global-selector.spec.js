import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { compileStyle } from '@vue/compiler-sfc'

// :global(.dark) .rc-card 编译后只剩 .dark，样式会直接落到 html 上，编译时没有任何提示；这里静态兜底
const SRC = path.resolve(__dirname, '../../..')

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.name.endsWith('.vue')) out.push(full)
  }
  return out
}

/** 按顶层逗号拆开选择器列表，:is(a, b) 这类括号里的逗号不算 */
function splitSelectors(prelude) {
  const parts = ['']
  let depth = 0
  for (const ch of prelude) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) parts.push('')
    else parts[parts.length - 1] += ch
  }
  return parts.map((part) => part.trim())
}

/** :global(...) 必须包住整个选择器，前后多写的部分都会被编译器丢掉 */
function isWholeGlobal(selector) {
  if (!selector.startsWith(':global(')) return false
  let depth = 0
  for (let i = ':global'.length; i < selector.length; i++) {
    if (selector[i] === '(') depth++
    if (selector[i] === ')' && --depth === 0) return i === selector.length - 1
  }
  return false
}

function findPartialGlobals(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  return [...text.matchAll(/([^{};]+)\{/g)]
    .flatMap((m) => splitSelectors(m[1]))
    .filter((selector) => selector.includes(':global(') && !isWholeGlobal(selector))
}

describe('scoped 样式里的 :global()', () => {
  it('编译器确实会丢掉 :global() 括号外的选择器（检查规则的依据）', () => {
    const compiledSelector = (source) =>
      compileStyle({ source, filename: 'x.vue', id: 'data-v-x', scoped: true }).code.split('{')[0].trim()
    expect(compiledSelector(':global(.dark) .rc-card { color: red }')).toBe('.dark')
    expect(compiledSelector(':global(.dark .rc-card) { color: red }')).toBe('.dark .rc-card')
  })

  it('能认出括号外还跟着选择器的写法，不误报正确写法', () => {
    expect(findPartialGlobals(':global(.dark) .a {}')).toEqual([':global(.dark) .a'])
    expect(findPartialGlobals('.a :global(.b), .c {}')).toEqual(['.a :global(.b)'])
    expect(findPartialGlobals(':global(.a):hover {}')).toEqual([':global(.a):hover'])
    expect(findPartialGlobals('@media print { :global(.a) > .b {} }')).toEqual([':global(.a) > .b'])
    expect(findPartialGlobals(':global(.a .b:not(.c)), :global(.d) {} /* :global(.x) .y {} */')).toEqual([])
  })

  it('全部组件都把整个选择器写在 :global() 括号里', () => {
    const files = walk(SRC)
    const bad = []
    let globals = 0
    for (const file of files) {
      const styles = [...fs.readFileSync(file, 'utf8').matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
      globals += styles.split(':global(').length - 1
      for (const selector of findPartialGlobals(styles)) bad.push(`${path.relative(SRC, file)}: ${selector}`)
    }
    // 防止目录或正则失效后空跑通过
    expect(globals).toBeGreaterThan(10)
    expect(bad).toEqual([])
  })
})
