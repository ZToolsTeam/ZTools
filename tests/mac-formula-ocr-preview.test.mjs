import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import {
  formulaMarkdown,
  formulaPreviewMarkdown,
  getCopyFormats,
  toOutcome
} from '../plugins/formula-ocr/dist/formula-service.js'

const katex = createRequire(new URL('../frontend/package.json', import.meta.url))('katex')

function preview(markdown) {
  const block = markdown.match(/^(`{3,})math\n([\s\S]*?)\n\1$/m)
  assert.ok(block, '预览必须使用独立的 math 围栏')
  return block[2]
}

function render(latex) {
  return katex.renderToString(latex, {
    displayMode: true, throwOnError: true, trust: false, strict: 'ignore', maxExpand: 500, maxSize: 20
  })
}

test('公式识别的排版和编辑预览兼容小型大写文本，识别原文和全部复制格式保持不变', () => {
  const source = '\\textsc { x } + \\textsc { 2 } = 5'
  const result = toOutcome({ ok: true, latex: source })
  assert.equal(result.ok, true)
  assert.equal(result.latex, source)
  const detail = formulaMarkdown(result.latex, false)
  const display = preview(detail)
  assert.match(render(display), /class="katex-display"/)
  assert.equal(display, '\\text { x } + \\text { 2 } = 5')
  assert.equal(preview(formulaPreviewMarkdown(source)), display)
  assert.ok(detail.includes('```latex\n' + source + '\n```'))
  assert.deepEqual(getCopyFormats().map(format => format.wrap(result.latex)), [
    '$' + source + '$', '$$' + source + '$$', source
  ])
})

test('只转换完整的样式命令，保留转义、逐字文本、相邻命令、嵌套分组和未知命令', () => {
  const edit = source => preview(formulaPreviewMarkdown(source))
  for (const latex of [
    '\\text', '\\textsc', '\\textscMore{ABC}', '\\textsc x', '\\textbf{A B}', '\\vec{x}^{2}',
    '\\\\textsc{A}', '\\verb|\\textsc{literal}|', '\\verb*+\\textsc{literal}+'
  ]) assert.equal(edit(latex), latex)
  assert.equal(edit('\\\\\\textsc{A}'), '\\\\\\text{A}')
  const nested = edit('\\frac{\\textsc{Model {A}}}{\\textsc{Model B}}')
  assert.equal(nested, '\\frac{\\text{Model {A}}}{\\text{Model B}}')
  assert.match(render(nested), /class="katex-display"/)
  const invalid = '\\frac{0}{'
  assert.equal(edit(invalid), invalid)
  assert.throws(() => render(edit(invalid)), /KaTeX parse error/)
})

test('公式预览继续隔离 Markdown 围栏和不受信任的外部资源', () => {
  const injected = '\\textsc{a}\n```\n![b](https://example.invalid/b)'
  const markdown = formulaPreviewMarkdown(injected, 'https://example.invalid/preview')
  assert.equal(preview(markdown), injected.replace('\\textsc', '\\text'))
  assert.doesNotMatch(markdown, /example\.invalid\/preview/)
  const untrusted = '\\textsc{\\href{javascript:alert(1)}{x}}'
  assert.doesNotMatch(render(preview(formulaPreviewMarkdown(untrusted))), /<a\b|<img\b/)
})
