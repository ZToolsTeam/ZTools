import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  buildSpotlightFilterQuery,
  extractSpotlightPrimaryTerm,
  filterSortAndPaginateFileRecords
} from '../../src/main/services/file-search-query.js'
import { buildMdfindArgs, collectSpotlightPaths } from '../../src/main/platform/macos/spotlight-search.js'
import { searchFilesOnMacos } from '../../src/main/platform/macos/file-indexer.js'
import type { FileRecord } from '../../src/main/services/sidecar-manager.js'

const NOW = new Date(2026, 11, 11, 15, 30, 0).getTime()
const iso = (ms: number) => `$time.iso(${new Date(ms).toISOString()})`

test('纯过滤查询转成 Spotlight 元数据谓词：扩展名、修改时间、大小、通配符与类型', () => {
  assert.equal(buildSpotlightFilterQuery('ext:png', NOW), 'kMDItemFSName == "*.png"c')
  assert.equal(buildSpotlightFilterQuery('EXT:.Docx;pdf', NOW), '(kMDItemFSName == "*.docx"c || kMDItemFSName == "*.pdf"c)')
  const midnight = new Date(NOW); midnight.setHours(0, 0, 0, 0)
  assert.equal(buildSpotlightFilterQuery('dm:today', NOW), `(kMDItemFSContentChangeDate >= ${iso(midnight.getTime())})`)
  assert.equal(
    buildSpotlightFilterQuery('modified:yesterday', NOW),
    `(kMDItemFSContentChangeDate >= ${iso(midnight.getTime() - 86400000)} && kMDItemFSContentChangeDate <= ${iso(midnight.getTime())})`
  )
  assert.equal(buildSpotlightFilterQuery('dm:7d', NOW), `(kMDItemFSContentChangeDate >= ${iso(NOW - 7 * 86400000)})`)
  assert.equal(buildSpotlightFilterQuery('size:>50mb', NOW), `(kMDItemFSSize >= ${50 * 1024 * 1024 + 1})`)
  assert.equal(buildSpotlightFilterQuery('size:1kb..2kb', NOW), '(kMDItemFSSize >= 1024 && kMDItemFSSize <= 2048)')
  // size:0 允许 0，不能被当作缺省值
  assert.equal(buildSpotlightFilterQuery('size:0', NOW), '(kMDItemFSSize >= 0 && kMDItemFSSize <= 0)')
  assert.equal(buildSpotlightFilterQuery('*.pdf', NOW), 'kMDItemFSName == "*.pdf"c')
  assert.equal(buildSpotlightFilterQuery('report-??.txt', NOW), 'kMDItemFSName == "report-*.txt"c')
  assert.equal(buildSpotlightFilterQuery('folder:', NOW), 'kMDItemContentType == "public.folder"')
  assert.equal(buildSpotlightFilterQuery('file: ext:md', NOW), '(kMDItemContentType != "public.folder" && kMDItemFSName == "*.md"c)')
  // 排除词与 path: 不下推，由统一查询语义二次过滤
  assert.equal(buildSpotlightFilterQuery('ext:jpg !thumb path:/Users', NOW), 'kMDItemFSName == "*.jpg"c')
  assert.equal(buildSpotlightFilterQuery('ext:png | ext:jpg dm:today', NOW),
    `(kMDItemFSName == "*.png"c) || (kMDItemFSName == "*.jpg"c && (kMDItemFSContentChangeDate >= ${iso(midnight.getTime())}))`)
})

test('含普通关键词、非法值或无正向条件时返回 null，继续按文件名检索', () => {
  for (const query of [
    '', '   ', 'README', 'README ext:md', 'ext:md README.md', '"季度 报告"', '^report', 'report$', "'exact",
    '/Users/x', 'path:/tmp', '!ztools', '-foo', 'ext:', 'ext:p"ng', 'ext:a/b', 'size:abc', 'size:', 'dm:someday',
    'size:2kb..1kb', '*', '**', 'a*"b', 'a*\\b', 'ext:png | README', 'unknown:x'
  ]) {
    assert.equal(buildSpotlightFilterQuery(query, NOW), null, query)
  }
})

test('extractSpotlightPrimaryTerm：纯过滤查询原样交给后端，含关键词时仍取最长普通词', () => {
  assert.equal(extractSpotlightPrimaryTerm('ext:docx'), 'ext:docx')
  assert.equal(extractSpotlightPrimaryTerm('  dm:today  '), 'dm:today')
  assert.equal(extractSpotlightPrimaryTerm('*.pdf'), '*.pdf')
  assert.equal(extractSpotlightPrimaryTerm('README ext:md'), 'README')
  assert.equal(extractSpotlightPrimaryTerm('README.md !ztools'), 'README.md')
  assert.equal(extractSpotlightPrimaryTerm(''), '')
})

test('mdfind 参数：谓词模式不带 -name，文件名模式保持 -name', () => {
  const named = buildMdfindArgs('README')
  assert.deepEqual(named.slice(-2), ['-name', 'README'])
  const predicate = buildMdfindArgs('kMDItemFSName == "*.png"c', true)
  assert.equal(predicate.includes('-name'), false)
  assert.equal(predicate[predicate.length - 1], 'kMDItemFSName == "*.png"c')
  assert.equal(predicate[0], '-0')
})

test('谓词召回的记录与统一查询语义一致：二次过滤不会放过不满足条件的记录', () => {
  const now = Date.now()
  const records: FileRecord[] = [
    { name: 'a.png', path: '/u/a.png', is_dir: false, size: 0, mtime: now, acronym: '', pinyin: '' },
    { name: 'big.png', path: '/u/big.png', is_dir: false, size: 60 * 1024 * 1024, mtime: now - 40 * 86400000, acronym: '', pinyin: '' },
    { name: 'dir.png', path: '/u/dir.png', is_dir: true, size: 0, mtime: now, acronym: '', pinyin: '' },
    { name: 'b.jpg', path: '/u/b.jpg', is_dir: false, size: 10, mtime: now, acronym: '', pinyin: '' }
  ]
  assert.deepEqual(filterSortAndPaginateFileRecords(records, 'ext:png').files.map(r => r.name).sort(), ['a.png', 'big.png'])
  assert.deepEqual(filterSortAndPaginateFileRecords(records, 'dm:today').files.map(r => r.name).sort(), ['a.png', 'b.jpg', 'dir.png'])
  assert.deepEqual(filterSortAndPaginateFileRecords(records, 'size:>50mb').files.map(r => r.name), ['big.png'])
  assert.deepEqual(filterSortAndPaginateFileRecords(records, 'size:0').files.map(r => r.name), ['a.png'])
})

test('真实 mdfind 谓词检索：扩展名查询返回真实存在且扩展名匹配的路径', { skip: process.platform !== 'darwin' }, async () => {
  const predicate = buildSpotlightFilterQuery('ext:app')
  assert.ok(predicate)
  const result = await collectSpotlightPaths(predicate, 40, { predicate: true, cancelPrevious: false, timeoutMs: 8000 })
  assert.equal(result.degraded, false, 'mdfind 谓词语法必须被接受（非零退出会标记 degraded）')
  for (const candidate of result.paths) {
    assert.match(path.basename(candidate), /\.app$/i, candidate)
  }
  // 非法谓词：mdfind 非零退出如实标记 degraded，不伪造结果
  const broken = await collectSpotlightPaths('kMDItemFSName ==', 10, { predicate: true, cancelPrevious: false, timeoutMs: 8000 })
  assert.equal(broken.paths.length, 0)
})

test('searchFilesOnMacos：纯过滤查询不对语法串做文件名子串匹配，结果全部满足过滤条件', { skip: process.platform !== 'darwin' }, async () => {
  const decoy: FileRecord = { name: 'ext:app notes.txt', path: '/nonexistent/ext:app notes.txt', is_dir: false, size: 1, mtime: Date.now(), acronym: '', pinyin: '' }
  const result = await searchFilesOnMacos('ext:app', 30, [decoy])
  assert.equal(result.files.some(file => file.path === decoy.path), false)
  for (const file of result.files) {
    assert.match(file.name, /\.app$/i, file.path)
    await fs.access(file.path)
  }
  // 本机 /System/Applications 一定有系统程序，Spotlight 可用时应召回到真实结果
  if (result.source === 'macos-spotlight') assert.ok(result.files.length > 0)
})
