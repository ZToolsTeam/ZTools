import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ScreenAwarenessService,
  type ClipboardSelectionFallback,
  type ClipboardSnapshot
} from '../../src/main/services/screen-awareness-service.js'
import type { ActiveWindowInfo, SelectedTextInfo, SidecarManager } from '../../src/main/services/sidecar-manager.js'

function createFakeActiveWindow(title = 'Editor - ZTools'): ActiveWindowInfo {
  return {
    active: true,
    hwnd: 123456,
    title,
    pid: 4321,
    process_name: 'Code.exe',
    process_path: 'C:\\Program Files\\VSCode\\Code.exe'
  }
}

function createFakeSidecars(
  selectedTextImpl: () => Promise<SelectedTextInfo>,
  activeWindow: ActiveWindowInfo = createFakeActiveWindow()
): SidecarManager {
  return {
    getSelectedText: selectedTextImpl,
    getActiveWindow: async () => activeWindow
  } as unknown as SidecarManager
}

interface MockClipboardHarness {
  fallback: ClipboardSelectionFallback
  getState: () => ClipboardSnapshot
  getMetrics: () => {
    readSnapshotCalls: number
    writeSnapshotCalls: number
    clearTextCalls: number
    sendCopyCalls: number
    delayCalls: number[]
    restoredSnapshots: ClipboardSnapshot[]
  }
}

function createMockClipboardHarness(options: {
  initial: ClipboardSnapshot
  sendCopyResult?: boolean | undefined
  sendCopyError?: Error | undefined
  /** 第几次 readText（在 sendCopyShortcut 之后）出现新文本；0 表示在 sendCopyShortcut 内同步写入 */
  writeAfterPollChecks?: number | undefined
  copiedSelectionText?: string | undefined
  clearDoesNotEraseText?: boolean | undefined
}): MockClipboardHarness {
  let state: ClipboardSnapshot = { ...options.initial }
  let copyTriggered = false
  let checksSinceCopy = 0

  const metrics = {
    readSnapshotCalls: 0,
    writeSnapshotCalls: 0,
    clearTextCalls: 0,
    sendCopyCalls: 0,
    delayCalls: [] as number[],
    restoredSnapshots: [] as ClipboardSnapshot[]
  }

  const fallback: ClipboardSelectionFallback = {
    readSnapshot: () => {
      metrics.readSnapshotCalls += 1
      return { ...state }
    },
    writeSnapshot: (snap: ClipboardSnapshot) => {
      metrics.writeSnapshotCalls += 1
      state = { ...snap }
      metrics.restoredSnapshots.push({ ...snap })
    },
    clearText: () => {
      metrics.clearTextCalls += 1
      if (!options.clearDoesNotEraseText) {
        state = { text: '' }
      }
    },
    readText: () => {
      if (copyTriggered && options.copiedSelectionText !== undefined) {
        const triggerAt = options.writeAfterPollChecks ?? 0
        if (checksSinceCopy >= triggerAt) {
          state = { text: options.copiedSelectionText }
        }
        checksSinceCopy += 1
      }
      return state.text ?? ''
    },
    sendCopyShortcut: async () => {
      metrics.sendCopyCalls += 1
      if (options.sendCopyError) {
        throw options.sendCopyError
      }
      const ok = options.sendCopyResult ?? true
      if (ok) {
        copyTriggered = true
        checksSinceCopy = 0
        if ((options.writeAfterPollChecks ?? 0) === 0 && options.copiedSelectionText !== undefined) {
          state = { text: options.copiedSelectionText }
        }
      }
      return ok
    },
    delay: async (ms: number) => {
      metrics.delayCalls.push(ms)
    }
  }

  return {
    fallback,
    getState: () => ({ ...state }),
    getMetrics: () => ({
      ...metrics,
      delayCalls: [...metrics.delayCalls],
      restoredSnapshots: metrics.restoredSnapshots.map(s => ({ ...s }))
    })
  }
}

test('captureSelectedText: UIA 命中非空真实选区时直接返回且不触碰剪贴板', async () => {
  const harness = createMockClipboardHarness({
    initial: { text: '原有剪贴板文本', html: '<b>原有</b>' },
    copiedSelectionText: '不应被读取'
  })
  const sidecars = createFakeSidecars(async () => ({
    text: 'UIA 真实选区内容',
    source: 'uia_text_pattern'
  }))

  const service = new ScreenAwarenessService({
    sidecarManager: sidecars,
    clipboardFallback: harness.fallback
  })

  const payload = await service.captureSelectedText()
  assert.equal(payload.type, 'selected_text')
  assert.equal(payload.text, 'UIA 真实选区内容')
  assert.equal(payload.metadata?.selectionSource, 'uia')
  assert.equal(payload.metadata?.uiaSource, 'uia_text_pattern')

  const metrics = harness.getMetrics()
  assert.equal(metrics.readSnapshotCalls, 0)
  assert.equal(metrics.sendCopyCalls, 0)
  assert.equal(metrics.writeSnapshotCalls, 0)
})

test('captureSelectedText: UIA 返回 uia_empty 时降级剪贴板轮询捕获并无损恢复含富文本与图片的快照', async () => {
  const originalSnapshot: ClipboardSnapshot = {
    text: '用户原本复制的文本',
    html: '<p>用户原本复制的 HTML</p>',
    rtf: '{\\rtf1 original}',
    imagePngBase64: Buffer.from('fake-png-bytes').toString('base64'),
    availableFormats: ['text/plain', 'text/html', 'text/rtf', 'image/png']
  }

  const harness = createMockClipboardHarness({
    initial: originalSnapshot,
    writeAfterPollChecks: 3,
    copiedSelectionText: '来自浏览器 Canvas 划词的选区'
  })
  const sidecars = createFakeSidecars(async () => ({
    text: '',
    source: 'uia_empty'
  }))

  const service = new ScreenAwarenessService({
    sidecarManager: sidecars,
    clipboardFallback: harness.fallback,
    pollIntervalMs: 25,
    pollTimeoutMs: 260
  })

  const payload = await service.captureSelectedText()
  assert.equal(payload.text, '来自浏览器 Canvas 划词的选区')
  assert.equal(payload.metadata?.selectionSource, 'clipboard_copy_fallback')

  const metrics = harness.getMetrics()
  assert.equal(metrics.readSnapshotCalls, 1)
  assert.equal(metrics.clearTextCalls, 1)
  assert.equal(metrics.sendCopyCalls, 1)
  assert.equal(metrics.writeSnapshotCalls, 1)
  assert.ok(metrics.delayCalls.length >= 2)
  assert.deepEqual(harness.getState(), originalSnapshot)
})

test('captureSelectedText: UIA 抛错时仍自动降级剪贴板并成功恢复快照', async () => {
  const originalSnapshot: ClipboardSnapshot = { text: 'old-clipboard' }
  const harness = createMockClipboardHarness({
    initial: originalSnapshot,
    writeAfterPollChecks: 0,
    copiedSelectionText: '降级捕获成功'
  })
  const sidecars = createFakeSidecars(async () => {
    throw new Error('UIAccess sidecar crashed')
  })

  const service = new ScreenAwarenessService({
    sidecarManager: sidecars,
    clipboardFallback: harness.fallback
  })

  const payload = await service.captureSelectedText()
  assert.equal(payload.text, '降级捕获成功')
  assert.equal(payload.metadata?.selectionSource, 'clipboard_copy_fallback')
  assert.deepEqual(harness.getState(), originalSnapshot)
})

test('captureSelectedText: 新选中文本与原剪贴板内容相同时仍能可靠捕获并恢复快照', async () => {
  const originalSnapshot: ClipboardSnapshot = { text: 'identical text', html: '<i>identical</i>' }
  const harness = createMockClipboardHarness({
    initial: originalSnapshot,
    writeAfterPollChecks: 1,
    copiedSelectionText: 'identical text'
  })

  const service = new ScreenAwarenessService({
    clipboardFallback: harness.fallback
  })

  const payload = await service.captureSelectedText()
  assert.equal(payload.text, 'identical text')
  assert.equal(payload.metadata?.selectionSource, 'clipboard_copy_fallback')
  assert.deepEqual(harness.getState(), originalSnapshot)
})

test('captureSelectedText 破坏性断言: 超时未检测到变化时绝不伪造或返回原剪贴板内容，且无损恢复', async () => {
  const originalSnapshot: ClipboardSnapshot = {
    text: '绝对不能被当成选区返回的旧剪贴板',
    html: '<p>old</p>'
  }
  const harness = createMockClipboardHarness({
    initial: originalSnapshot,
    copiedSelectionText: undefined
  })

  const service = new ScreenAwarenessService({
    sidecarManager: createFakeSidecars(async () => ({ text: '', source: 'uia_empty' })),
    clipboardFallback: harness.fallback,
    pollIntervalMs: 25,
    pollTimeoutMs: 100
  })

  const payload = await service.captureSelectedText()
  assert.equal(payload.text, '')
  assert.equal(payload.metadata?.selectionSource, 'none')
  assert.deepEqual(harness.getState(), originalSnapshot)

  const metrics = harness.getMetrics()
  assert.equal(metrics.writeSnapshotCalls, 1)
  const totalSlept = metrics.delayCalls.reduce((sum, ms) => sum + ms, 0)
  assert.equal(totalSlept, 100)
})

test('captureSelectedText 破坏性断言: sendCopyShortcut 抛出异常时 finally 仍必须无条件恢复原剪贴板快照', async () => {
  const originalSnapshot: ClipboardSnapshot = {
    text: '珍贵的原剪贴板内容',
    rtf: '{\\rtf1 precious}'
  }
  const harness = createMockClipboardHarness({
    initial: originalSnapshot,
    sendCopyError: new Error('NativeHost32 IPC broken')
  })

  const service = new ScreenAwarenessService({
    clipboardFallback: harness.fallback
  })

  const payload = await service.captureSelectedText()
  assert.equal(payload.text, '')
  assert.equal(payload.metadata?.selectionSource, 'none')
  assert.equal(harness.getMetrics().writeSnapshotCalls, 1)
  assert.deepEqual(harness.getState(), originalSnapshot)
})

test('captureSelectedText 破坏性断言: sendCopyShortcut 返回 false 时立即跳过轮询并恢复原剪贴板', async () => {
  const originalSnapshot: ClipboardSnapshot = { text: 'keep-me' }
  const harness = createMockClipboardHarness({
    initial: originalSnapshot,
    sendCopyResult: false,
    copiedSelectionText: 'should-never-be-read'
  })

  const service = new ScreenAwarenessService({
    clipboardFallback: harness.fallback
  })

  const payload = await service.captureSelectedText()
  assert.equal(payload.text, '')
  assert.equal(payload.metadata?.selectionSource, 'none')
  assert.equal(harness.getMetrics().delayCalls.length, 0)
  assert.equal(harness.getMetrics().writeSnapshotCalls, 1)
  assert.deepEqual(harness.getState(), originalSnapshot)
})

test('captureSelectedText 破坏性断言: 并发调用剪贴板兜底时串行互斥执行不互相踩踏快照', async () => {
  let activeInCriticalSection = 0
  let maxConcurrent = 0
  let callIndex = 0
  let state: ClipboardSnapshot = { text: 'initial-shared' }

  const fallback: ClipboardSelectionFallback = {
    readSnapshot: () => ({ ...state }),
    writeSnapshot: (snap) => {
      state = { ...snap }
    },
    clearText: () => {
      state = { text: '' }
    },
    readText: () => state.text ?? '',
    sendCopyShortcut: async () => {
      activeInCriticalSection += 1
      maxConcurrent = Math.max(maxConcurrent, activeInCriticalSection)
      callIndex += 1
      const currentCall = callIndex
      await new Promise(resolve => setTimeout(resolve, 15))
      state = { text: `selection-${currentCall}` }
      activeInCriticalSection -= 1
      return true
    },
    delay: async () => {}
  }

  const service = new ScreenAwarenessService({ clipboardFallback: fallback })
  const [first, second] = await Promise.all([
    service.captureSelectedText(),
    service.captureSelectedText()
  ])

  assert.equal(maxConcurrent, 1)
  assert.equal(first.text, 'selection-1')
  assert.equal(second.text, 'selection-2')
  assert.equal(state.text, 'initial-shared')
})

test('captureSelectedText: 无 sidecar 且无剪贴板回退时安全返回空文本与 none', async () => {
  const service = new ScreenAwarenessService({
    sidecarManager: null,
    clipboardFallback: null
  })
  const payload = await service.captureSelectedText()
  assert.equal(payload.text, '')
  assert.equal(payload.metadata?.selectionSource, 'none')
})
