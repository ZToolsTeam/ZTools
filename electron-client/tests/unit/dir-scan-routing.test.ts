import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { extractDirectoryScanTarget } from '../../src/main/services/file-search-query.js'
import { SidecarManager } from '../../src/main/services/sidecar-manager.js'

describe('dir: 目录树扫描路由契约（防 hasAdvancedFileSearchSyntax 误杀路径分隔符）', () => {
  it('正确识别 Windows 盘符、带空格路径、POSIX 绝对路径与 ~ 路径', () => {
    assert.equal(extractDirectoryScanTarget('dir:D:\\'), 'D:\\')
    assert.equal(extractDirectoryScanTarget('dir:C:\\Users\\dev\\Downloads'), 'C:\\Users\\dev\\Downloads')
    assert.equal(extractDirectoryScanTarget('dir:C:\\Program Files\\ZTools'), 'C:\\Program Files\\ZTools')
    assert.equal(extractDirectoryScanTarget('dir:/Users/dev/Downloads'), '/Users/dev/Downloads')
    assert.equal(extractDirectoryScanTarget('dir:~/Downloads'), '~/Downloads')
    assert.equal(extractDirectoryScanTarget('DIR:\\\\server\\share'), '\\\\server\\share')
  })

  it('不误伤全局搜索框的 dir: 高级过滤语法或通配符组合查询', () => {
    assert.equal(extractDirectoryScanTarget('dir: invoice'), null)
    assert.equal(extractDirectoryScanTarget('dir:'), null)
    assert.equal(extractDirectoryScanTarget('dir:D:\\ ext:mp4'), null)
    assert.equal(extractDirectoryScanTarget('dir:D:\\*.iso'), null)
    assert.equal(extractDirectoryScanTarget('dir:foo|bar'), null)
    assert.equal(extractDirectoryScanTarget('readme.md'), null)
  })

  it('真实装配 SidecarManager.searchFiles(dir:<真实目录>) 返回真实文件与子目录体积而非空数组', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-dir-scan-'))
    const subDir = path.join(tmpRoot, 'big folder')
    fs.mkdirSync(subDir, { recursive: true })
    const fileA = path.join(tmpRoot, 'root-sample.bin')
    const fileB = path.join(subDir, 'nested-video.mp4')
    fs.writeFileSync(fileA, Buffer.alloc(4096, 1))
    fs.writeFileSync(fileB, Buffer.alloc(8192, 2))

    try {
      const manager = new SidecarManager()
      const res = await manager.searchFiles(`dir:${tmpRoot}`, 50)
      assert.ok(res.files.length >= 2)
      assert.equal(res.files.some((f) => f.name === 'nested-video.mp4' && f.size === 8192), true)
      assert.equal(Array.isArray(res.subdirs), true)
      assert.equal(res.subdirs?.some((d) => d.name === 'big folder' && (d.total_bytes ?? 0) >= 8192), true)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
