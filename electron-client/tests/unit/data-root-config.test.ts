import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildDataRootInfo,
  getDataRootConfigPath,
  getDefaultBusinessDataRoot,
  readConfiguredDataRoot,
  resolveStartupCustomDataRoot,
  resolveStartupRuntimePaths,
  validateWritableDataRoot,
  writeConfiguredDataRoot
} from '../../src/main/runtime/data-root-config.js'

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-data-root-test-'))
  try {
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('data-root-config: 默认无配置文件时返回 default 且无 pendingRestart', () => {
  withTempDir(appData => {
    const defaultRoot = getDefaultBusinessDataRoot(appData)
    assert.equal(readConfiguredDataRoot(appData), null)
    const info = buildDataRootInfo({ appDataRoot: appData, currentPath: defaultRoot, source: 'default' })
    assert.equal(info.source, 'default')
    assert.equal(info.configuredPath, null)
    assert.equal(info.pendingRestart, false)
  })
})

test('data-root-config: 写入合法可写目录后触发 pendingRestart，清空后恢复默认', () => {
  withTempDir(appData => {
    const customDir = path.join(appData, 'CustomDataV2')
    const defaultRoot = getDefaultBusinessDataRoot(appData)

    const saved = writeConfiguredDataRoot(appData, customDir)
    assert.equal(saved.ok, true)
    assert.equal(readConfiguredDataRoot(appData), path.normalize(customDir))
    assert.equal(fs.existsSync(getDataRootConfigPath(appData)), true)

    const pending = buildDataRootInfo({ appDataRoot: appData, currentPath: defaultRoot, source: 'default' })
    assert.equal(pending.pendingRestart, true)
    assert.equal(pending.configuredPath, path.normalize(customDir))

    const startup = resolveStartupCustomDataRoot(appData)
    assert.equal(startup.businessDataRoot, path.normalize(customDir))
    assert.equal(startup.fallbackWarning, undefined)

    const reset = writeConfiguredDataRoot(appData, null)
    assert.equal(reset.ok, true)
    assert.equal(readConfiguredDataRoot(appData), null)
    assert.equal(fs.existsSync(getDataRootConfigPath(appData)), false)
  })
})

test('data-root-config: 拒绝相对路径与系统受保护目录', () => {
  assert.equal(validateWritableDataRoot('relative/path').ok, false)
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files'
    assert.equal(validateWritableDataRoot(path.join(pf, 'ZTools', 'DataV2'), 'win32').ok, false)
    assert.equal(validateWritableDataRoot('C:\\Windows\\ZTools', 'win32').ok, false)
  }
})

test('data-root-config: 启动期配置损坏或不可写时回退默认并给出告警', () => {
  withTempDir(appData => {
    const cfgPath = getDataRootConfigPath(appData)
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
    const fileAsDir = path.join(appData, 'not-a-dir')
    fs.writeFileSync(fileAsDir, 'x', 'utf8')
    fs.writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 1, businessDataRoot: fileAsDir }), 'utf8')

    const startup = resolveStartupCustomDataRoot(appData)
    assert.equal(startup.businessDataRoot, null)
    assert.ok(startup.fallbackWarning && startup.fallbackWarning.includes('falling back'))
  })
})

test('data-root-config: portable / cli 模式不报告 pendingRestart', () => {
  withTempDir(appData => {
    const customDir = path.join(appData, 'OtherCustom')
    const portableDir = path.join(appData, 'PortableData', 'DataV2')
    writeConfiguredDataRoot(appData, customDir)

    const portableInfo = buildDataRootInfo({ appDataRoot: appData, currentPath: portableDir, source: 'portable' })
    assert.equal(portableInfo.pendingRestart, false)
    const cliInfo = buildDataRootInfo({ appDataRoot: appData, currentPath: portableDir, source: 'cli' })
    assert.equal(cliInfo.pendingRestart, false)
  })
})

test('data-root-config: 选择默认目录时等价于恢复默认，不写入冗余配置', () => {
  withTempDir(appData => {
    const defaultRoot = getDefaultBusinessDataRoot(appData)
    const customDir = path.join(appData, 'CustomDataV2')
    assert.equal(writeConfiguredDataRoot(appData, customDir).ok, true)
    assert.equal(fs.existsSync(getDataRootConfigPath(appData)), true)

    const saved = writeConfiguredDataRoot(appData, defaultRoot)
    assert.equal(saved.ok, true)
    assert.equal(saved.configuredPath, null)
    assert.equal(readConfiguredDataRoot(appData), null)
    assert.equal(fs.existsSync(getDataRootConfigPath(appData)), false)
  })
})

test('data-root-config: 透传 fallbackWarning 且区分平台大小写比较', () => {
  withTempDir(appData => {
    const defaultRoot = getDefaultBusinessDataRoot(appData)
    const warning = 'Configured custom data root unavailable'
    const info = buildDataRootInfo({
      appDataRoot: appData,
      currentPath: defaultRoot,
      source: 'default',
      fallbackWarning: warning
    })
    assert.equal(info.fallbackWarning, warning)

    const cfgPath = getDataRootConfigPath(appData)
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
    const upperDefault = defaultRoot.toUpperCase()
    fs.writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 1, businessDataRoot: upperDefault }), 'utf8')

    const winInfo = buildDataRootInfo({ appDataRoot: appData, currentPath: defaultRoot, source: 'default', platform: 'win32' })
    assert.equal(winInfo.pendingRestart, false)

    const linuxInfo = buildDataRootInfo({ appDataRoot: appData, currentPath: defaultRoot, source: 'default', platform: 'linux' })
    if (defaultRoot !== upperDefault) {
      assert.equal(linuxInfo.pendingRestart, true)
    }
  })
})

test('data-root-config: 方案 A 自定义目录仅迁移 businessDataRoot，运行目录固定在 ZTools 不溢出父目录', () => {
  withTempDir(appData => {
    const installRoot = path.join(appData, 'Install')
    const customDir = path.join(path.parse(appData).root, 'ZToolsCustomData')
    const expectedProductRoot = path.join(appData, 'ZTools')

    const custom = resolveStartupRuntimePaths({
      mode: 'production',
      appDataRoot: appData,
      installRoot,
      customBusinessDataRoot: customDir,
      ownerId: 'test-owner'
    })
    assert.equal(custom.dataRootSource, 'custom')
    assert.equal(custom.runtimePaths.businessDataRoot, path.normalize(customDir))
    assert.equal(custom.runtimePaths.browserProfileRoot, path.join(expectedProductRoot, 'ElectronProfile'))
    assert.equal(custom.runtimePaths.cacheRoot, path.join(expectedProductRoot, 'Cache'))
    assert.equal(custom.runtimePaths.logRoot, path.join(expectedProductRoot, 'Logs'))
    assert.equal(custom.runtimePaths.transactionRoot, path.join(expectedProductRoot, 'Migration', 'Transactions'))
    assert.equal(custom.runtimePaths.backupRoot, path.join(expectedProductRoot, 'Migration', 'Backups'))

    // CLI --data-root 显式覆写继续保持隔离到父目录
    const cliDir = path.join(appData, 'IsolatedInstance', 'DataV2')
    const cli = resolveStartupRuntimePaths({
      mode: 'production',
      appDataRoot: appData,
      installRoot,
      requestedDataRoot: cliDir,
      customBusinessDataRoot: customDir,
      ownerId: 'test-owner'
    })
    assert.equal(cli.dataRootSource, 'cli')
    assert.equal(cli.runtimePaths.businessDataRoot, path.normalize(cliDir))
    assert.equal(cli.runtimePaths.transactionRoot, path.join(appData, 'IsolatedInstance', 'Migration', 'Transactions'))
  })
})

test('data-root-config: 拒绝与安装目录重叠，且指向默认目录的外部手改配置按默认处理', () => {
  withTempDir(appData => {
    const installRoot = path.join(appData, 'ProgramRoot', 'ZTools')
    fs.mkdirSync(installRoot, { recursive: true })

    assert.equal(validateWritableDataRoot(installRoot, process.platform, installRoot).ok, false)
    assert.equal(validateWritableDataRoot(path.join(installRoot, 'Data'), process.platform, installRoot).ok, false)
    assert.equal(validateWritableDataRoot(path.dirname(installRoot), process.platform, installRoot).ok, false)
    assert.equal(writeConfiguredDataRoot(appData, path.join(installRoot, 'Data'), process.platform, installRoot).ok, false)

    // 外部手工写入等于默认 DataV2 的配置时，与安装器保持一致按默认处理（返回 null）
    const cfgPath = getDataRootConfigPath(appData)
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ schemaVersion: 1, businessDataRoot: getDefaultBusinessDataRoot(appData) }),
      'utf8'
    )
    assert.equal(readConfiguredDataRoot(appData), null)
  })
})
