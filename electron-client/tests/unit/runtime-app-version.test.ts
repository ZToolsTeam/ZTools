import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveRuntimeAppVersion } from '../../src/main/runtime/runtime-app-version.js'

function createTempRepo(content?: string): { root: string; appPath: string; filePath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-runtime-ver-'))
  const appPath = path.join(root, 'electron-client')
  fs.mkdirSync(appPath, { recursive: true })
  const filePath = path.join(root, 'release-versions.json')
  if (content !== undefined) {
    fs.writeFileSync(filePath, content, 'utf8')
  }
  return { root, appPath, filePath }
}

test('打包态始终返回 packageVersion，忽略外部 release-versions.json', () => {
  const repo = createTempRepo(JSON.stringify({ windows: '1.3.0.4', macos: '1.3.0.9' }))
  try {
    assert.equal(
      resolveRuntimeAppVersion({
        isPackaged: true,
        packageVersion: '1.3.0.3',
        platform: 'win32',
        appPath: repo.appPath
      }),
      '1.3.0.3'
    )
    assert.equal(
      resolveRuntimeAppVersion({
        isPackaged: true,
        packageVersion: '1.3.0.3',
        platform: 'darwin',
        releaseVersionsPath: repo.filePath
      }),
      '1.3.0.3'
    )
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true })
  }
})

test('开发态按平台读取仓库根目录 release-versions.json 四段式版本号（含 BOM 兼容）', () => {
  const repo = createTempRepo(`\uFEFF${JSON.stringify({ windows: '1.3.0.4', macos: '1.3.0.5' })}`)
  try {
    assert.equal(
      resolveRuntimeAppVersion({
        isPackaged: false,
        packageVersion: '1.3.0.3',
        platform: 'win32',
        appPath: repo.appPath
      }),
      '1.3.0.4'
    )
    assert.equal(
      resolveRuntimeAppVersion({
        isPackaged: false,
        packageVersion: '1.3.0.3',
        platform: 'darwin',
        appPath: repo.appPath
      }),
      '1.3.0.5'
    )
    assert.equal(
      resolveRuntimeAppVersion({
        isPackaged: false,
        packageVersion: '1.3.0.3',
        platform: 'linux',
        appPath: repo.appPath
      }),
      '1.3.0.3'
    )
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true })
  }
})

test('开发态遇到缺失、损坏或非法版本格式时安全回退 packageVersion', () => {
  const missing = createTempRepo(undefined)
  try {
    assert.equal(
      resolveRuntimeAppVersion({
        isPackaged: false,
        packageVersion: '1.3.0.3',
        platform: 'win32',
        appPath: missing.appPath
      }),
      '1.3.0.3'
    )
  } finally {
    fs.rmSync(missing.root, { recursive: true, force: true })
  }

  const invalidSamples = [
    '{broken-json',
    '[]',
    'null',
    JSON.stringify({ macos: '1.3.0.4' }),
    JSON.stringify({ windows: '1.3.0' }),
    JSON.stringify({ windows: '1.3.0.4-beta.1' }),
    JSON.stringify({ windows: 1304 }),
    JSON.stringify({ windows: '' })
  ]
  for (const sample of invalidSamples) {
    const repo = createTempRepo(sample)
    try {
      assert.equal(
        resolveRuntimeAppVersion({
          isPackaged: false,
          packageVersion: '1.3.0.3',
          platform: 'win32',
          appPath: repo.appPath
        }),
        '1.3.0.3'
      )
    } finally {
      fs.rmSync(repo.root, { recursive: true, force: true })
    }
  }
})
