import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PasteStackService } from '../../src/main/services/paste-stack-service.js'

test('PasteStackService: 基础入栈、去重相邻同文、上限100条、preview格式化与删除清空', () => {
  const service = new PasteStackService()

  assert.deepEqual(service.getStatus(), {
    recording: false,
    order: 'fifo',
    count: 0,
    maxItems: 100,
    items: []
  })

  // 忽略空与纯空白文本
  assert.equal(service.push(''), null)
  assert.equal(service.push('   \n\t  '), null)
  assert.equal(service.list().length, 0)

  // 相邻同文自动去重，非相邻同文允许再次入栈
  const first = service.push('first item')
  assert.ok(first)
  const dup = service.push('first item')
  assert.equal(dup?.id, first.id)
  assert.equal(service.list().length, 1)

  const second = service.push('second\n\n   multiline   item')
  assert.ok(second)
  assert.equal(second.preview, 'second multiline item')

  const third = service.push('first item')
  assert.ok(third)
  assert.notEqual(third.id, first.id)
  assert.equal(service.list().length, 3)

  // 按 id 移除
  assert.equal(service.remove(second.id), true)
  assert.equal(service.remove('non-existent-id'), false)
  assert.deepEqual(service.list().map(i => i.text), ['first item', 'first item'])

  // 清空并验证上限 100 条（超限时淘汰最旧条目）
  service.clear()
  assert.equal(service.list().length, 0)
  for (let i = 1; i <= 105; i += 1) {
    service.push(`entry-${i}`)
  }
  const all = service.list()
  assert.equal(all.length, 100)
  assert.equal(all[0]?.text, 'entry-6')
  assert.equal(all[99]?.text, 'entry-105')
})

test('PasteStackService: FIFO 与 LIFO 出栈顺序正确', async () => {
  const service = new PasteStackService()
  service.push('A')
  service.push('B')
  service.push('C')

  const pasted: string[] = []
  const pasteFn = async (text: string) => {
    pasted.push(text)
  }

  // 默认 FIFO：先出 A
  const res1 = await service.popAndPaste(pasteFn)
  assert.equal(res1.success, true)
  assert.equal(res1.item?.text, 'A')
  assert.equal(res1.remaining, 2)

  // 切换 LIFO：先出 C
  service.setOrder('lifo')
  const res2 = await service.popAndPaste(pasteFn)
  assert.equal(res2.success, true)
  assert.equal(res2.item?.text, 'C')
  assert.equal(res2.remaining, 1)

  // 仅剩 B
  const res3 = await service.popAndPaste(pasteFn)
  assert.equal(res3.success, true)
  assert.equal(res3.item?.text, 'B')
  assert.equal(res3.remaining, 0)

  assert.deepEqual(pasted, ['A', 'C', 'B'])
})

test('PasteStackService: 录制开关控制与自身出栈粘贴回声抑制防回环', async () => {
  let fakeNow = 10_000
  const service = new PasteStackService({
    suppressWindowMs: 1000,
    now: () => fakeNow
  })

  // 未开启录制时忽略剪贴板事件
  assert.equal(service.onClipboardText('ignored-while-stopped'), null)
  assert.equal(service.list().length, 0)

  // 开启录制
  const status = service.toggleRecording(true)
  assert.equal(status.recording, true)

  assert.ok(service.onClipboardText('clip-1'))
  assert.ok(service.onClipboardText('clip-2'))
  assert.equal(service.list().length, 2)

  // 出栈粘贴 clip-1，同时在 pasteFn 内部模拟剪贴板监听立即回调 onClipboardText('clip-1')
  const popResult = await service.popAndPaste(async (text) => {
    // 模拟粘贴前写入系统剪贴板触发的回声
    const echoed = service.onClipboardText(text)
    assert.equal(echoed, null)
  })
  assert.equal(popResult.success, true)
  assert.equal(popResult.item?.text, 'clip-1')
  assert.deepEqual(service.list().map(i => i.text), ['clip-2'])

  // 出栈粘贴 clip-2，在窗口期内延迟 500ms 触发回声也应被抑制
  const popResult2 = await service.popAndPaste(async () => {})
  assert.equal(popResult2.success, true)
  fakeNow += 500
  assert.equal(service.onClipboardText('clip-2'), null)
  assert.equal(service.list().length, 0)

  // 超过抑制窗口后再手动复制相同文本，应正常录制入栈
  const popEmpty = await service.popAndPaste(async () => {})
  assert.equal(popEmpty.success, false)

  service.push('clip-3')
  await service.popAndPaste(async () => {})
  fakeNow += 2000
  const reRecorded = service.onClipboardText('clip-3')
  assert.ok(reRecorded)
  assert.equal(reRecorded.text, 'clip-3')
  assert.equal(service.list().length, 1)
})

test('PasteStackService 破坏性断言: pasteFn 粘贴失败时必须保留该条绝不出栈，重试成功后再移出', async () => {
  const service = new PasteStackService()
  service.push('important-secret-1')
  service.push('important-secret-2')

  const failed = await service.popAndPaste(async () => {
    throw new Error('Target window rejected synthetic Ctrl+V')
  })

  assert.equal(failed.success, false)
  assert.equal(failed.item?.text, 'important-secret-1')
  assert.equal(failed.remaining, 2)
  assert.match(failed.error ?? '', /Target window rejected/)
  // 条目完整保留在原位
  assert.deepEqual(service.list().map(i => i.text), ['important-secret-1', 'important-secret-2'])

  // 重试粘贴成功才出栈
  const retried = await service.popAndPaste(async (text) => {
    assert.equal(text, 'important-secret-1')
  })
  assert.equal(retried.success, true)
  assert.equal(retried.item?.text, 'important-secret-1')
  assert.equal(retried.remaining, 1)
  assert.deepEqual(service.list().map(i => i.text), ['important-secret-2'])
})

test('PasteStackService 破坏性断言: LIFO 异步粘贴期间新入栈条目不会被误删，且非法参数显式报错', async () => {
  const service = new PasteStackService()
  service.setOrder('lifo')
  service.push('first')
  service.push('second')

  const result = await service.popAndPaste(async (text) => {
    assert.equal(text, 'second')
    // 异步粘贴期间插入新条目
    service.push('arrived-during-paste')
  })

  assert.equal(result.success, true)
  assert.equal(result.item?.text, 'second')
  assert.deepEqual(service.list().map(i => i.text), ['first', 'arrived-during-paste'])

  assert.throws(() => service.setOrder('random' as unknown as 'fifo'), /无效的粘贴栈顺序/)
  await assert.rejects(() => service.popAndPaste(null as unknown as (t: string) => Promise<void>))
})

test('PasteStackService: JSON 文件持久化恢复与损坏文件容错', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ztools-paste-stack-'))
  const storageFile = path.join(tmpDir, 'nested', 'paste-stack.json')

  try {
    const s1 = new PasteStackService({ storageFilePath: storageFile })
    s1.toggleRecording(true)
    s1.setOrder('lifo')
    s1.push('persisted-1', 'manual')
    s1.onClipboardText('persisted-2')

    // 重建实例应恢复全部状态与条目
    const s2 = new PasteStackService({ storageFilePath: storageFile })
    const status = s2.getStatus()
    assert.equal(status.recording, true)
    assert.equal(status.order, 'lifo')
    assert.deepEqual(status.items.map(i => i.text), ['persisted-1', 'persisted-2'])

    // 破坏性：写入损坏 JSON，构造期安全降级为空栈不崩溃
    await fs.writeFile(storageFile, '{corrupted json!!!', 'utf8')
    const s3 = new PasteStackService({ storageFilePath: storageFile })
    assert.equal(s3.getStatus().recording, false)
    assert.equal(s3.getStatus().order, 'fifo')
    assert.equal(s3.list().length, 0)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
