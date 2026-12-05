#!/usr/bin/env node
/**
 * ZTools 插件名实一致与静态卫生防回归门禁脚本
 *
 * 校验项：
 * 1. 活跃插件（bundledPlugins.json 中的 ids + storeOfficialIds）之间不存在相同的 feature.cmds 冲突（忽略大小写，按语言分别校验顶层与 i18n）；
 * 2. 活跃插件 src/ 中通过 callHostTransport('...') / transport.call('...') / callHostMethod('...') / transport('...')
 *    调用的宿主方法字面量，必须全部存在于 electron-client/src/contracts/capabilities.ts 的 methodCapabilities 白名单中；
 * 3. bundledPlugins.json 中 unreleasedOfficialIds 对应的 plugin.json 必须明确标记 revoked: true 或 draft: true。
 *
 * 用法：
 *   node scripts/check-plugin-hygiene.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')

const BUNDLED_CONFIG_PATH = path.join(REPO_ROOT, 'frontend', 'src', 'config', 'bundledPlugins.json')
const CAPABILITIES_PATH = path.join(REPO_ROOT, 'electron-client', 'src', 'contracts', 'capabilities.ts')
const PLUGINS_DIR = path.join(REPO_ROOT, 'plugins')

/**
 * 仅限各插件共享桥接模板 src/native-ipc.ts 内用于单元测试 hostOverride 兼容的伪方法名。
 * 真实业务代码若直接调用 plugin_invoke 仍会被严格拦截。
 */
const NATIVE_IPC_TEST_STUB_METHODS = new Set(['plugin_invoke'])

/**
 * 从 capabilities.ts 中提取 methodCapabilities 的全部白名单方法名
 */
function loadAllowedHostMethods(filePath) {
  const source = fs.readFileSync(filePath, 'utf8')
  const match = source.match(/export\s+const\s+methodCapabilities\s*=\s*\{([\s\S]*?)\}\s*as\s+const/)
  if (!match) {
    throw new Error(`无法在 ${path.relative(REPO_ROOT, filePath)} 中定位 methodCapabilities 定义`)
  }
  const body = match[1]
  // 移除行注释与块注释，避免注释里出现冒号造成误提取
  const stripped = body
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
  const methods = new Set()
  const keyRegex = /^\s*(['"]?)([a-zA-Z0-9_]+)\1\s*:/gm
  let item
  while ((item = keyRegex.exec(stripped)) !== null) {
    methods.add(item[2])
  }
  if (methods.size === 0) {
    throw new Error(`从 ${path.relative(REPO_ROOT, filePath)} 解析到的 methodCapabilities 为空`)
  }
  return methods
}

/**
 * 递归收集目录下所有 .ts / .tsx / .js / .mjs 源码文件
 */
function collectSourceFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return []
  const result = []
  const stack = [dirPath]
  while (stack.length > 0) {
    const current = stack.pop()
    const entries = fs.readdirSync(current, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue
        stack.push(fullPath)
      } else if (entry.isFile() && /\.(?:ts|tsx|js|mjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        result.push(fullPath)
      }
    }
  }
  return result.sort()
}

/**
 * 去掉注释后扫描源码中的宿主 IPC 字面量调用，返回命中的方法名及行号
 */
function scanHostMethodCalls(sourceText) {
  // 保留换行符替换注释，确保行号精确
  const withoutComments = sourceText
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (line, prefix) => prefix + ' '.repeat(line.length - prefix.length))

  const patterns = [
    // callHostTransport('method', ...) / callHostTransport<T>('method', ...)
    /\bcallHostTransport\s*(?:<[^>\n]*>)?\s*\(\s*(['"`])([a-z][a-z0-9_]*)\1/g,
    // transport.call('method', ...) / hostTransport.call('method', ...)
    /\b[a-zA-Z_$][\w$]*[Tt]ransport\s*\??\.\s*call\s*(?:<[^>\n]*>)?\s*\(\s*(['"`])([a-z][a-z0-9_]*)\1/g,
    /\btransport\s*\??\.\s*call\s*(?:<[^>\n]*>)?\s*\(\s*(['"`])([a-z][a-z0-9_]*)\1/g,
    // callHostMethod('method', ...)
    /\bcallHostMethod\s*(?:<[^>\n]*>)?\s*\(\s*(['"`])([a-z][a-z0-9_]*)\1/g,
    // transport('method', ...)（排除函数定义 function transport(...)）
    /(?<!function\s)(?<!\.)\btransport\s*\(\s*(['"`])([a-z][a-z0-9_]*)\1/g
  ]

  const hits = []
  const seen = new Set()

  for (const regex of patterns) {
    let match
    while ((match = regex.exec(withoutComments)) !== null) {
      const method = match[2]
      const index = match.index
      const line = withoutComments.slice(0, index).split('\n').length
      const dedupeKey = `${line}:${method}`
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey)
        hits.push({ method, line })
      }
    }
  }

  return hits
}

/**
 * 提取单个插件清单按语言分组的 feature.cmds
 * 返回 Map<localeKey, Array<{ featureCode: string, cmd: string, normalized: string }>>
 */
function extractFeatureCmdsByLocale(manifest) {
  const byLocale = new Map()
  const pushCmd = (localeKey, featureCode, rawCmd) => {
    if (typeof rawCmd !== 'string') return
    const trimmed = rawCmd.trim()
    if (!trimmed) return
    const normalized = trimmed.toLowerCase()
    if (!byLocale.has(localeKey)) byLocale.set(localeKey, [])
    byLocale.get(localeKey).push({ featureCode, cmd: trimmed, normalized })
  }

  if (Array.isArray(manifest.features)) {
    for (const feature of manifest.features) {
      if (!feature || typeof feature !== 'object' || !Array.isArray(feature.cmds)) continue
      const code = typeof feature.code === 'string' ? feature.code : '(unknown)'
      for (const cmd of feature.cmds) {
        pushCmd('default', code, cmd)
      }
    }
  }

  if (manifest.i18n && typeof manifest.i18n === 'object' && !Array.isArray(manifest.i18n)) {
    for (const [locale, entry] of Object.entries(manifest.i18n)) {
      if (!entry || typeof entry !== 'object' || !entry.features || typeof entry.features !== 'object') continue
      for (const [code, feat] of Object.entries(entry.features)) {
        if (!feat || typeof feat !== 'object' || !Array.isArray(feat.cmds)) continue
        for (const cmd of feat.cmds) {
          pushCmd(`i18n:${locale}`, code, cmd)
        }
      }
    }
  }

  return byLocale
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function main() {
  if (!fs.existsSync(BUNDLED_CONFIG_PATH)) {
    console.error(`[插件卫生门禁] 未找到配置文件: ${BUNDLED_CONFIG_PATH}`)
    process.exit(1)
  }

  const bundledConfig = readJson(BUNDLED_CONFIG_PATH)
  const bundledIds = Array.isArray(bundledConfig.ids) ? bundledConfig.ids : []
  const storeOfficialIds = Array.isArray(bundledConfig.storeOfficialIds) ? bundledConfig.storeOfficialIds : []
  const unreleasedOfficialIds = Array.isArray(bundledConfig.unreleasedOfficialIds) ? bundledConfig.unreleasedOfficialIds : []

  const activeIds = Array.from(new Set([...bundledIds, ...storeOfficialIds]))
  const allowedMethods = loadAllowedHostMethods(CAPABILITIES_PATH)

  const cmdConflicts = []
  const invalidHostCalls = []
  const unreleasedViolations = []
  const manifestErrors = []

  // locale -> Map<normalizedCmd, Array<{ pluginId, featureCode, cmd }>>
  const cmdRegistry = new Map()
  let scannedSourceFileCount = 0
  let scannedHostCallCount = 0

  for (const pluginId of activeIds) {
    const pluginDir = path.join(PLUGINS_DIR, pluginId)
    const manifestPath = path.join(pluginDir, 'plugin.json')
    if (!fs.existsSync(manifestPath)) {
      manifestErrors.push(`活跃插件 "${pluginId}" 缺少清单文件: plugins/${pluginId}/plugin.json`)
      continue
    }

    let manifest
    try {
      manifest = readJson(manifestPath)
    } catch (error) {
      manifestErrors.push(`活跃插件 "${pluginId}" 清单解析失败: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }

    // 1. 收集 feature.cmds（单插件内部同一 locale 去重，只检测跨插件碰撞）
    const byLocale = extractFeatureCmdsByLocale(manifest)
    for (const [localeKey, entries] of byLocale.entries()) {
      if (!cmdRegistry.has(localeKey)) cmdRegistry.set(localeKey, new Map())
      const localeMap = cmdRegistry.get(localeKey)
      const seenInPlugin = new Set()
      for (const entry of entries) {
        if (seenInPlugin.has(entry.normalized)) continue
        seenInPlugin.add(entry.normalized)
        if (!localeMap.has(entry.normalized)) localeMap.set(entry.normalized, [])
        localeMap.get(entry.normalized).push({
          pluginId,
          featureCode: entry.featureCode,
          cmd: entry.cmd
        })
      }
    }

    // 2. 扫描插件 src/ 中的宿主 IPC 字面量调用
    const srcDir = path.join(pluginDir, 'src')
    const sourceFiles = collectSourceFiles(srcDir)
    scannedSourceFileCount += sourceFiles.length
    for (const sourceFile of sourceFiles) {
      const content = fs.readFileSync(sourceFile, 'utf8')
      const hits = scanHostMethodCalls(content)
      scannedHostCallCount += hits.length
      for (const hit of hits) {
        const isNativeIpcTestStub =
          path.basename(sourceFile) === 'native-ipc.ts' && NATIVE_IPC_TEST_STUB_METHODS.has(hit.method)
        if (!allowedMethods.has(hit.method) && !isNativeIpcTestStub) {
          invalidHostCalls.push({
            pluginId,
            file: path.relative(REPO_ROOT, sourceFile).replace(/\\/g, '/'),
            line: hit.line,
            method: hit.method
          })
        }
      }
    }
  }

  // 汇总 feature.cmds 跨插件碰撞
  for (const [localeKey, localeMap] of cmdRegistry.entries()) {
    for (const [normalizedCmd, owners] of localeMap.entries()) {
      if (owners.length > 1) {
        cmdConflicts.push({
          locale: localeKey,
          normalizedCmd,
          owners
        })
      }
    }
  }

  // 3. 校验 unreleasedOfficialIds 均已标记 revoked: true 或 draft: true
  for (const pluginId of unreleasedOfficialIds) {
    const manifestPath = path.join(PLUGINS_DIR, pluginId, 'plugin.json')
    if (!fs.existsSync(manifestPath)) {
      unreleasedViolations.push({
        pluginId,
        reason: `未找到清单文件 plugins/${pluginId}/plugin.json`
      })
      continue
    }
    let manifest
    try {
      manifest = readJson(manifestPath)
    } catch (error) {
      unreleasedViolations.push({
        pluginId,
        reason: `清单 JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`
      })
      continue
    }
    const isRevoked = manifest.revoked === true
    const isDraft = manifest.draft === true
    if (!isRevoked && !isDraft) {
      unreleasedViolations.push({
        pluginId,
        reason: '未标记 revoked: true 或 draft: true'
      })
    } else if (isRevoked && (typeof manifest.revokedReason !== 'string' || manifest.revokedReason.trim().length === 0)) {
      unreleasedViolations.push({
        pluginId,
        reason: '已标记 revoked: true 但缺少非空 revokedReason'
      })
    } else if (isDraft && !isRevoked && (typeof manifest.draftReason !== 'string' || manifest.draftReason.trim().length === 0)) {
      unreleasedViolations.push({
        pluginId,
        reason: '已标记 draft: true 但缺少非空 draftReason'
      })
    }
  }

  // 输出清晰中文汇总
  console.log('=== ZTools 插件静态卫生门禁检查报告 ===')
  console.log(`活跃插件总数: ${activeIds.length}（内置 ${bundledIds.length} + 市场官方 ${storeOfficialIds.length}）`)
  console.log(`未上架/已退役官方插件数: ${unreleasedOfficialIds.length}`)
  console.log(`已扫描活跃插件源码文件: ${scannedSourceFileCount} 个，宿主 IPC 调用字面量: ${scannedHostCallCount} 处（白名单方法数: ${allowedMethods.size}）`)
  console.log('')

  let totalViolations = 0

  if (manifestErrors.length > 0) {
    totalViolations += manifestErrors.length
    console.error(`[失败] 活跃插件清单异常（${manifestErrors.length} 项）:`)
    for (const err of manifestErrors) {
      console.error(`  - ${err}`)
    }
    console.error('')
  }

  if (cmdConflicts.length > 0) {
    totalViolations += cmdConflicts.length
    console.error(`[失败] 活跃插件 feature.cmds 存在跨插件冲突（${cmdConflicts.length} 项）:`)
    for (const conflict of cmdConflicts) {
      const scopeLabel = conflict.locale === 'default' ? '顶层中文/默认' : conflict.locale
      const ownerDesc = conflict.owners.map((o) => `${o.pluginId}#${o.featureCode}("${o.cmd}")`).join(' <-> ')
      console.error(`  - [${scopeLabel}] "${conflict.normalizedCmd}": ${ownerDesc}`)
    }
    console.error('')
  } else {
    console.log('[通过] 活跃插件 feature.cmds 无跨插件冲突')
  }

  if (invalidHostCalls.length > 0) {
    totalViolations += invalidHostCalls.length
    console.error(`[失败] 活跃插件存在未注册的宿主 IPC 调用（${invalidHostCalls.length} 处）:`)
    for (const item of invalidHostCalls) {
      console.error(`  - ${item.pluginId} (${item.file}:${item.line}): 调用了未在 methodCapabilities 注册的 "${item.method}"`)
    }
    console.error('')
  } else {
    console.log('[通过] 活跃插件所有宿主 IPC 字面量调用均存在于 capabilities.ts 白名单')
  }

  if (unreleasedViolations.length > 0) {
    totalViolations += unreleasedViolations.length
    console.error(`[失败] unreleasedOfficialIds 退役/草稿标记不合规（${unreleasedViolations.length} 项）:`)
    for (const item of unreleasedViolations) {
      console.error(`  - ${item.pluginId}: ${item.reason}`)
    }
    console.error('')
  } else {
    console.log('[通过] unreleasedOfficialIds 全部插件均已规范标记 revoked / draft')
  }

  console.log('')
  if (totalViolations > 0) {
    console.error(`插件静态卫生门禁未通过，共发现 ${totalViolations} 项违规。`)
    process.exit(1)
  }

  console.log('插件静态卫生门禁全部通过（0 项违规）。')
}

main()
