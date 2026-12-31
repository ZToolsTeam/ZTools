import assert from 'node:assert/strict'
import test from 'node:test'
import {
  handleLauncherCall,
  normalizeDashboardRoute,
  normalizeLauncherHeight,
  type LauncherCallTarget
} from '../../src/main/windows/launcher-controller.js'

function createTarget(): LauncherCallTarget & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    hide: () => { calls.push('hide') },
    show: () => { calls.push('show') },
    toggle: () => { calls.push('toggle') },
    showMainWindow: () => { calls.push('showMain') },
    navigateMainWindow: (route) => { calls.push(`navigate:${route}`) }
  }
}

test('悬浮条展开到工作台：可附带目标页面，路由按不可信输入校验', async (t) => {
  await t.test('不带目标页面时只收起悬浮条并显示主窗口', () => {
    const target = createTarget()
    assert.deepEqual(handleLauncherCall(target, 'expand_to_dashboard'), { success: true })
    assert.deepEqual(target.calls, ['hide', 'showMain'])
  })

  await t.test('带合法目标页面时先显示主窗口再跳转', () => {
    const target = createTarget()
    assert.deepEqual(handleLauncherCall(target, 'expand_to_dashboard', { route: '/details/json-format' }), { success: true })
    assert.deepEqual(target.calls, ['hide', 'showMain', 'navigate:/details/json-format'])
    const query = createTarget()
    handleLauncherCall(query, 'expand_to_dashboard', { route: '/list?q=%E8%AE%A1%E7%AE%97' })
    assert.equal(query.calls.at(-1), 'navigate:/list?q=%E8%AE%A1%E7%AE%97')
  })

  await t.test('[破坏性] 畸形或恶意路由一律拒绝，且不改变任何窗口状态', () => {
    const bad: unknown[] = [
      { route: 'https://evil.example/' },
      { route: '//evil.example/x' },
      { route: 'javascript:alert(1)' },
      { route: '/details/<script>' },
      { route: '/a b' },
      { route: '/x\n/y' },
      { route: `/${'a'.repeat(600)}` },
      { route: 42 },
      { route: null },
      {},
      'just-a-string',
      ['/details/x']
    ]
    for (const payload of bad) {
      const target = createTarget()
      const result = handleLauncherCall(target, 'expand_to_dashboard', payload)
      assert.equal(result.success, false, JSON.stringify(payload))
      assert.deepEqual(target.calls, [], JSON.stringify(payload))
    }
  })

  await t.test('主窗口不支持跳转时仍能展开，不抛错', () => {
    const target = createTarget()
    delete target.navigateMainWindow
    assert.deepEqual(handleLauncherCall(target, 'expand_to_dashboard', { route: '/details/x' }), { success: true })
    assert.deepEqual(target.calls, ['hide', 'showMain'])
  })

  await t.test('其余动作保持原有行为，未知动作返回错误', () => {
    for (const action of ['hide', 'show', 'toggle']) {
      const target = createTarget()
      assert.deepEqual(handleLauncherCall(target, action), { success: true })
      assert.deepEqual(target.calls, [action])
    }
    const target = createTarget()
    assert.deepEqual(handleLauncherCall(target, 'rm -rf'), { success: false, error: '未知动作' })
    assert.deepEqual(handleLauncherCall(target, undefined), { success: false, error: '未知动作' })
    assert.deepEqual(target.calls, [])
  })

  await t.test('normalizeDashboardRoute 边界：恰好 512 字符可用，513 拒绝', () => {
    assert.equal(normalizeDashboardRoute(`/${'a'.repeat(511)}`)?.length, 512)
    assert.equal(normalizeDashboardRoute(`/${'a'.repeat(512)}`), null)
    assert.equal(normalizeDashboardRoute('/'), '/')
    assert.equal(normalizeDashboardRoute(''), null)
  })
})

test('悬浮条动态高度：normalizeLauncherHeight 与 handleLauncherCall resize_height 边界校验', async (t) => {
  await t.test('正常区间、下限 60（支持紧凑悬浮条与 1~2 栏固定）、上限 min(620, floor(workArea.height * 0.75))', () => {
    assert.deepEqual(normalizeLauncherHeight(60, 1080), { height: 60, maxHeight: 620 })
    assert.deepEqual(normalizeLauncherHeight(62, 1080), { height: 62, maxHeight: 620 })
    assert.deepEqual(normalizeLauncherHeight(205, 1080), { height: 205, maxHeight: 620 })
    assert.deepEqual(normalizeLauncherHeight(473, 1080), { height: 473, maxHeight: 620 })
    assert.deepEqual(normalizeLauncherHeight(473.6, 1080), { height: 474, maxHeight: 620 })
    assert.deepEqual(normalizeLauncherHeight(30, 1080), { height: 60, maxHeight: 620 })
    assert.deepEqual(normalizeLauncherHeight(900, 1080), { height: 620, maxHeight: 620 })
    // 矮屏 720px -> 75% = 540px
    assert.deepEqual(normalizeLauncherHeight(601, 720), { height: 540, maxHeight: 540 })
    // 极矮屏 480px -> 75% = 360px
    assert.deepEqual(normalizeLauncherHeight(500, 480), { height: 360, maxHeight: 360 })
    // 极端矮屏 60px -> max(60, min(620, 45)) = 60
    assert.deepEqual(normalizeLauncherHeight(500, 60), { height: 60, maxHeight: 60 })
  })

  await t.test('[破坏性] NaN/Infinity/0/负数/非数字/非对象载荷一律拒绝', () => {
    for (const bad of [NaN, Infinity, -Infinity, 0, -1, -480, '480', null, undefined, {}, []]) {
      assert.equal(normalizeLauncherHeight(bad, 1080), null, String(bad))
    }
    const badPayloads: unknown[] = [
      undefined,
      null,
      480,
      '480',
      [],
      {},
      { height: NaN },
      { height: Infinity },
      { height: -Infinity },
      { height: 0 },
      { height: -100 },
      { height: '480' }
    ]
    for (const payload of badPayloads) {
      const target = createTarget()
      const res = handleLauncherCall(target, 'resize_height', payload)
      assert.equal(res.success, false, JSON.stringify(payload))
      assert.equal(target.calls.length, 0)
    }
  })

  await t.test('合法 resize_height 委托给 target.resizeHeight 或使用默认回退钳制', () => {
    const received: unknown[] = []
    const target = createTarget()
    target.resizeHeight = (height) => {
      received.push(height)
      return { success: true, height: 537, maxHeight: 620 }
    }
    assert.deepEqual(handleLauncherCall(target, 'resize_height', { height: 537 }), {
      success: true,
      height: 537,
      maxHeight: 620
    })
    assert.deepEqual(received, [537])

    const fallbackTarget = createTarget()
    assert.deepEqual(handleLauncherCall(fallbackTarget, 'resize_height', { height: 700 }), {
      success: true,
      height: 620,
      maxHeight: 620
    })
  })
})
