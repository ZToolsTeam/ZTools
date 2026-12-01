import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { methodCapabilities } from '../../src/contracts/capabilities.js'

// 编译后位于 out-test/tests/unit/，向上三级定位 electron-client/src；兼容直接从 tests/unit/ 运行
const srcRoot = fs.existsSync(path.resolve(__dirname, '../../../src'))
  ? path.resolve(__dirname, '../../../src')
  : path.resolve(__dirname, '../../src')

const readSource = (relativePath: string): string =>
  fs.readFileSync(path.join(srcRoot, relativePath), 'utf8')

/** 解析 PreloadMethod 联合类型中声明的全部方法名（保留重复项以便检测重复定义） */
function parsePreloadMethodUnion(source: string): string[] {
  const match = source.match(/type\s+PreloadMethod\s*=([\s\S]*?)\r?\n\r?\n/)
  assert.ok(match && match[1], '未能在 preload/main.ts 中解析到 PreloadMethod 联合类型')
  const methods: string[] = []
  for (const item of match[1].matchAll(/\|\s*'([a-z0-9_]+)'/g)) {
    const methodName = item[1]
    if (methodName) methods.push(methodName)
  }
  return methods
}

/** 解析 transport.methods 对象中注册的全部方法名，并校验键名与 invokeMethod 调用参数一致 */
function parseTransportMethods(source: string): string[] {
  const match = source.match(
    /methods:\s*Object\.freeze\(Object\.assign\(\{([\s\S]*?)\},\s*referenceTransport\?\.methods/
  )
  assert.ok(match && match[1], '未能在 preload/main.ts 中解析到 transport.methods 注册块')
  const methods: string[] = []
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('//')) continue
    const entry = line.match(
      /^([a-z0-9_]+)\s*:\s*\(request:\s*unknown\)\s*=>\s*invokeMethod\('([a-z0-9_]+)',\s*request\),?$/
    )
    const keyName = entry?.[1]
    const invokeName = entry?.[2]
    assert.ok(keyName && invokeName, `transport.methods 存在无法识别的条目格式: ${line}`)
    assert.equal(
      keyName,
      invokeName,
      `transport.methods 键名与 invokeMethod 参数不一致: ${keyName} !== ${invokeName}`
    )
    methods.push(keyName)
  }
  return methods
}

/** 查找数组中的重复元素 */
function findDuplicates(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const item of items) {
    if (seen.has(item)) duplicates.add(item)
    else seen.add(item)
  }
  return [...duplicates].sort()
}

/** 计算两个字符串集合的双向差集 */
function diffSets(expected: readonly string[], actual: readonly string[]): {
  missing: string[]
  extra: string[]
} {
  const expectedSet = new Set(expected)
  const actualSet = new Set(actual)
  return {
    missing: expected.filter((item) => !actualSet.has(item)).sort(),
    extra: actual.filter((item) => !expectedSet.has(item)).sort()
  }
}

test('preload/main.ts 的 PreloadMethod 与 capabilities.methodCapabilities 100% 双向一致且无重复', () => {
  const capabilityMethods = Object.keys(methodCapabilities)
  assert.ok(capabilityMethods.length > 0, 'methodCapabilities 不能为空')

  const preloadSource = readSource(path.join('preload', 'main.ts'))
  const preloadUnionMethods = parsePreloadMethodUnion(preloadSource)

  assert.deepEqual(
    findDuplicates(preloadUnionMethods),
    [],
    'PreloadMethod 联合类型存在重复定义的方法名'
  )

  const { missing, extra } = diffSets(capabilityMethods, preloadUnionMethods)
  assert.deepEqual(missing, [], `PreloadMethod 缺失以下方法: ${missing.join(', ')}`)
  assert.deepEqual(extra, [], `PreloadMethod 存在未在 methodCapabilities 声明的方法: ${extra.join(', ')}`)
})

test('preload/main.ts 的 transport.methods 与 capabilities.methodCapabilities 100% 双向一致且无重复', () => {
  const capabilityMethods = Object.keys(methodCapabilities)
  const preloadSource = readSource(path.join('preload', 'main.ts'))
  const transportMethods = parseTransportMethods(preloadSource)

  assert.deepEqual(
    findDuplicates(transportMethods),
    [],
    'transport.methods 存在重复注册的方法名'
  )

  const { missing, extra } = diffSets(capabilityMethods, transportMethods)
  assert.deepEqual(missing, [], `transport.methods 缺失以下方法: ${missing.join(', ')}`)
  assert.deepEqual(extra, [], `transport.methods 存在未在 methodCapabilities 声明的方法: ${extra.join(', ')}`)
})

test('contracts/method-params.ts 覆盖 capabilities.methodCapabilities 中全部方法的 case 分支', () => {
  const capabilityMethods = Object.keys(methodCapabilities)
  const methodParamsSource = readSource(path.join('contracts', 'method-params.ts'))
  const caseMethods = new Set<string>()
  for (const match of methodParamsSource.matchAll(/\bcase\s+'([a-z0-9_]+)'\s*:/g)) {
    const methodName = match[1]
    if (methodName) caseMethods.add(methodName)
  }

  const missingCases = capabilityMethods.filter((method) => !caseMethods.has(method)).sort()
  assert.deepEqual(
    missingCases,
    [],
    `method-params.ts 缺失以下方法的 case 分支: ${missingCases.join(', ')}`
  )
})
