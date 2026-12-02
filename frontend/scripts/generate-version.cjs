const fs = require('fs')
const path = require('path')

const RELEASE_VERSION_PATTERN = /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/

/**
 * 解析构建期前端版本号：优先读取环境变量 ZTOOLS_RELEASE_VERSION（非空时强校验格式，非法即 Fail-Fast），
 * 未设置时回退读取 frontend/package.json 的 version，绝不改写源码树中的 package.json。
 */
function resolveReleaseVersion({
  env = process.env,
  packageJsonPath = path.join(__dirname, '../package.json')
} = {}) {
  const rawEnvVersion = env?.ZTOOLS_RELEASE_VERSION
  if (rawEnvVersion !== undefined && String(rawEnvVersion).trim() !== '') {
    const trimmed = String(rawEnvVersion).trim()
    if (!RELEASE_VERSION_PATTERN.test(trimmed)) {
      throw new Error(`ZTOOLS_RELEASE_VERSION 格式非法: ${rawEnvVersion}`)
    }
    return trimmed
  }

  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
  const fallbackVersion = typeof pkg.version === 'string' ? pkg.version.trim() : ''
  if (!RELEASE_VERSION_PATTERN.test(fallbackVersion)) {
    throw new Error(`package.json version 格式非法: ${pkg.version}`)
  }
  return fallbackVersion
}

function generateVersionFile({
  env = process.env,
  packageJsonPath = path.join(__dirname, '../package.json'),
  outputPath = path.join(__dirname, '../public/version.json'),
  now = new Date()
} = {}) {
  const version = resolveReleaseVersion({ env, packageJsonPath })
  // 从环境变量获取更新日志，如果没有则使用默认值
  const changelog = env?.CHANGELOG || '常规更新'

  const versionData = {
    version,
    build_date: now.toISOString(),
    changelog
  }

  // 写入 public/version.json，由 vite 打包进 dist（prebuild 阶段执行，dist 尚未生成）
  fs.writeFileSync(outputPath, JSON.stringify(versionData, null, 2), 'utf8')
  return versionData
}

if (require.main === module) {
  const versionData = generateVersionFile()
  console.log(`✓ Generated version.json: ${versionData.version}`)
  console.log(`  Build date: ${versionData.build_date}`)
  console.log(`  Changelog: ${versionData.changelog}`)
}

module.exports = {
  RELEASE_VERSION_PATTERN,
  resolveReleaseVersion,
  generateVersionFile
}
