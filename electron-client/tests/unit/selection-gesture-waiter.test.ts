import assert from 'node:assert/strict'
import test from 'node:test'
import { parseRequest } from '../../src/contracts/ipc.js'
import { validateMethodParams } from '../../src/contracts/method-params.js'
import {
  InteractiveSelectionCoordinator,
  parseSelectionGesturePayload,
  waitForExternalSelectionGesture,
  type SelectionGestureResult
} from '../../src/main/platform/selection-gesture-waiter.js'
import { resolveExistingWinHelperPath } from '../../src/main/platform/windows/win-helper-path.js'

test('parseSelectionGesturePayload: 正常解析 drag / double_click / canceled / timeout，并拒绝畸形载荷', () => {
  assert.deepEqual(
    parseSelectionGesturePayload('{"success":true,"status":"selected","gesture":"drag","x":120,"y":340}'),
    { status: 'selected', gesture: 'drag', x: 120, y: 340 }
  )
  assert.deepEqual(
    parseSelectionGesturePayload('{"success":true,"status":"selected","gesture":"double_click","x":0,"y":0}'),
    { status: 'selected', gesture: 'double_click', x: 0, y: 0 }
  )
  assert.deepEqual(
    parseSelectionGesturePayload('{"success":true,"status":"canceled","reason":"right_click"}'),
    { status: 'canceled', reason: 'right_click' }
  )
  assert.deepEqual(
    parseSelectionGesturePayload('{"success":true,"status":"timeout"}'),
    { status: 'timeout' }
  )

  for (const bad of [
    '',
    '   ',
    'not-json',
    '[]',
    '{"success":false,"errorCode":"SELECTION_INVALID_REQUEST","errorMessage":"bad json"}',
    '{"success":true,"status":"unknown"}'
  ]) {
    assert.throws(() => parseSelectionGesturePayload(bad))
  }
})

test('parseRequest: translator_translate_selected 交互模式自动分配 180s 长超时，非交互模式维持默认', () => {
  const interactiveReq = parseRequest({
    messageId: 'tr_interactive_1',
    method: 'translator_translate_selected',
    params: { interactive: true }
  })
  assert.equal(interactiveReq.timeoutMs, 180_000)

  const normalReq = parseRequest({
    messageId: 'tr_normal_1',
    method: 'translator_translate_selected',
    params: {}
  })
  assert.equal(normalReq.timeoutMs, undefined)
})

test('validateMethodParams: translator_translate_selected 放行合法交互参数并拒绝非法类型与越界值', () => {
  assert.doesNotThrow(() =>
    validateMethodParams('translator_translate_selected', {
      interactive: true,
      hideWindow: true,
      restoreWindow: true,
      timeoutMs: 15_000
    })
  )

  assert.throws(() => validateMethodParams('translator_translate_selected', { interactive: 'yes' }))
  assert.throws(() => validateMethodParams('translator_translate_selected', { hideWindow: 1 }))
  assert.throws(() => validateMethodParams('translator_translate_selected', { restoreWindow: 0 }))
  assert.throws(() => validateMethodParams('translator_translate_selected', { timeoutMs: 0 }))
  assert.throws(() => validateMethodParams('translator_translate_selected', { timeoutMs: -100 }))
  assert.throws(() => validateMethodParams('translator_translate_selected', { timeoutMs: 999_999 }))
  assert.throws(() => validateMethodParams('translator_translate_selected', { timeoutMs: Number.NaN }))
  assert.throws(() => validateMethodParams('translator_translate_selected', { unknownKey: true }))
})

test('waitForExternalSelectionGesture: 非 Windows 平台返回 unsupported，已中止 signal 返回 aborted', async () => {
  const macRes = await waitForExternalSelectionGesture({ platform: 'darwin', timeoutMs: 1000 })
  assert.deepEqual(macRes, { status: 'unsupported' })

  const ac = new AbortController()
  ac.abort()
  const abortedRes = await waitForExternalSelectionGesture({ platform: 'win32', signal: ac.signal })
  assert.deepEqual(abortedRes, { status: 'canceled', reason: 'aborted' })
})

test('waitForExternalSelectionGesture (真实原生二进制): Windows ztools-win-helper wait-selection 支持超时与 AbortSignal 立即中断', {
  skip: process.platform !== 'win32'
}, async () => {
  const helperPath = resolveExistingWinHelperPath(false)
  assert.ok(helperPath, 'ztools-win-helper.exe 应已编译就绪')

  const timeoutOutcome = await waitForExternalSelectionGesture({
    helperPath,
    timeoutMs: 550
  })
  assert.equal(timeoutOutcome.status, 'timeout')

  const ac = new AbortController()
  setTimeout(() => ac.abort(), 120)
  const started = Date.now()
  const abortOutcome = await waitForExternalSelectionGesture({
    helperPath,
    timeoutMs: 20_000,
    signal: ac.signal
  })
  const elapsed = Date.now() - started
  assert.deepEqual(abortOutcome, { status: 'canceled', reason: 'aborted' })
  assert.ok(elapsed < 4000, `AbortSignal 应立即终止子进程，实际耗时 ${elapsed}ms`)
})

test('InteractiveSelectionCoordinator: 空选区自动提示重试并在二次拖选成功捕获，finally 对称隐藏 HUD', async () => {
  const coordinator = new InteractiveSelectionCoordinator()
  const hudShown: string[] = []
  let hudHiddenCount = 0
  let attempt = 0

  const outcome = await coordinator.captureInteractive(
    {
      waitForGesture: async () => {
        attempt += 1
        return { status: 'selected', gesture: attempt === 1 ? 'drag' : 'double_click', x: 100, y: 200 }
      },
      captureSelectedText: async () => {
        if (attempt === 1) {
          return { text: '   ', metadata: { selectionSource: 'none' } }
        }
        return { text: 'selected phrase', metadata: { selectionSource: 'uia' } }
      },
      showHud: (msg) => { hudShown.push(msg) },
      hideHud: () => { hudHiddenCount += 1 },
      delay: async () => undefined,
      messages: {
        guideHud: 'GUIDE',
        retryHud: 'RETRY',
        unsupported: 'UNSUPPORTED'
      }
    },
    { timeoutMs: 10_000, postGestureSettleMs: 0 }
  )

  assert.deepEqual(outcome, {
    ok: true,
    text: 'selected phrase',
    selectionSource: 'uia',
    gesture: 'double_click'
  })
  assert.deepEqual(hudShown, ['GUIDE', 'RETRY'])
  assert.equal(hudHiddenCount, 1)
})

test('InteractiveSelectionCoordinator: 并发新会话自动中止旧会话，旧会话退出不误关新会话 HUD', async () => {
  const coordinator = new InteractiveSelectionCoordinator()
  let hudHiddenCount = 0
  const secondGate: { resolve?: (v: SelectionGestureResult) => void } = {}

  const firstPromise = coordinator.captureInteractive(
    {
      waitForGesture: ({ signal }) =>
        new Promise((resolve) => {
          if (signal?.aborted) {
            resolve({ status: 'canceled', reason: 'aborted' })
            return
          }
          signal?.addEventListener('abort', () => resolve({ status: 'canceled', reason: 'aborted' }), { once: true })
        }),
      captureSelectedText: async () => ({ text: 'never' }),
      showHud: () => undefined,
      hideHud: () => { hudHiddenCount += 1 },
      delay: async () => undefined,
      messages: { guideHud: 'G1', retryHud: 'R1', unsupported: 'U1' }
    },
    { timeoutMs: 10_000, postGestureSettleMs: 0 }
  )

  const secondPromise = coordinator.captureInteractive(
    {
      waitForGesture: () =>
        new Promise((resolve) => {
          secondGate.resolve = resolve
        }),
      captureSelectedText: async () => ({ text: 'second selection', metadata: { selectionSource: 'uia' } }),
      showHud: () => undefined,
      hideHud: () => { hudHiddenCount += 1 },
      delay: async () => undefined,
      messages: { guideHud: 'G2', retryHud: 'R2', unsupported: 'U2' }
    },
    { timeoutMs: 10_000, postGestureSettleMs: 0 }
  )

  const firstOutcome = await firstPromise
  assert.deepEqual(firstOutcome, { ok: false, canceled: true, reason: 'superseded' })
  assert.equal(hudHiddenCount, 0, '旧会话被顶替时不能误关闭新会话的 HUD')

  assert.ok(secondGate.resolve)
  secondGate.resolve({ status: 'selected', gesture: 'drag', x: 10, y: 20 })
  const secondOutcome = await secondPromise
  assert.equal(secondOutcome.ok, true)
  assert.equal(hudHiddenCount, 1)
})

test('InteractiveSelectionCoordinator: Esc 取消、不支持与异常抛出均能安全清理 HUD', async () => {
  const coordinator = new InteractiveSelectionCoordinator()
  let hidden = 0

  const escOutcome = await coordinator.captureInteractive(
    {
      waitForGesture: async () => ({ status: 'canceled', reason: 'escape' }),
      captureSelectedText: async () => ({ text: '' }),
      showHud: () => undefined,
      hideHud: () => { hidden += 1 },
      delay: async () => undefined,
      messages: { guideHud: 'G', retryHud: 'R', unsupported: 'UNSUPPORTED' }
    },
    { timeoutMs: 5000, postGestureSettleMs: 0 }
  )
  assert.deepEqual(escOutcome, { ok: false, canceled: true, reason: 'escape' })
  assert.equal(hidden, 1)

  const unsupOutcome = await coordinator.captureInteractive(
    {
      waitForGesture: async () => ({ status: 'unsupported' }),
      captureSelectedText: async () => ({ text: '' }),
      showHud: () => undefined,
      hideHud: () => { hidden += 1 },
      delay: async () => undefined,
      messages: { guideHud: 'G', retryHud: 'R', unsupported: 'UNSUPPORTED' }
    },
    { timeoutMs: 5000, postGestureSettleMs: 0 }
  )
  assert.deepEqual(unsupOutcome, { ok: false, canceled: true, reason: 'unsupported', message: 'UNSUPPORTED' })
  assert.equal(hidden, 2)

  await assert.rejects(
    () =>
      coordinator.captureInteractive(
        {
          waitForGesture: async () => {
            throw new Error('helper crashed')
          },
          captureSelectedText: async () => ({ text: '' }),
          showHud: () => undefined,
          hideHud: () => { hidden += 1 },
          delay: async () => undefined,
          messages: { guideHud: 'G', retryHud: 'R', unsupported: 'UNSUPPORTED' }
        },
        { timeoutMs: 5000, postGestureSettleMs: 0 }
      ),
    /helper crashed/
  )
  assert.equal(hidden, 3)
})
