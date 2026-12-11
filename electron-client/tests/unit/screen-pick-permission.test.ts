import assert from 'node:assert/strict'
import test from 'node:test'
import { errorCodes, ZToolsError } from '../../src/contracts/errors.js'
import { toLocalizedPublicError } from '../../src/main/ipc/error-localizer.js'
import {
  SCREEN_RECORDING_PERMISSION_HOST_CODE,
  assertScreenPickPermission,
  toScreenPickFailure,
  type ScreenMediaAccessStatus
} from '../../src/main/ipc/router.js'

const status = (value: ScreenMediaAccessStatus) => () => value

test('屏幕取色权限预检：macOS denied/restricted 直接返回 PERMISSION_DENIED + 屏幕录制 hostCode，granted/not-determined 与非 macOS 放行', () => {
  for (const denied of ['denied', 'restricted'] as const) {
    assert.throws(() => assertScreenPickPermission('darwin', status(denied)), (error: unknown) => {
      assert.ok(error instanceof ZToolsError)
      assert.equal(error.code, errorCodes.permissionDenied)
      assert.equal(error.details?.hostCode, SCREEN_RECORDING_PERMISSION_HOST_CODE)
      const zh = toLocalizedPublicError(error, 'zh-CN'), en = toLocalizedPublicError(error, 'en-US')
      assert.match(zh.message, /屏幕录制/); assert.match(en.message, /Screen Recording/)
      assert.deepEqual(zh.details, { hostCode: SCREEN_RECORDING_PERMISSION_HOST_CODE })
      return true
    })
  }
  assert.doesNotThrow(() => assertScreenPickPermission('darwin', status('granted')))
  assert.doesNotThrow(() => assertScreenPickPermission('darwin', status('not-determined')))
  let queried = false
  assertScreenPickPermission('win32', () => { queried = true; return 'denied' })
  assert.equal(queried, false, '非 macOS 不查询屏幕录制权限')
})

test('取色底层失败映射：未授权→权限错误，已授权→SCREEN_ERROR，宿主错误原样透传，均不再是 INTERNAL_ERROR', () => {
  const raw = new Error('Failed to get sources.')
  const denied = toScreenPickFailure(raw, 'darwin', status('not-determined'))
  assert.equal(denied.code, errorCodes.permissionDenied)
  assert.equal(denied.details?.hostCode, SCREEN_RECORDING_PERMISSION_HOST_CODE)
  // 非捕获阶段的异常（如取色窗口加载失败）即使尚未授权也不误报为权限问题
  assert.equal(toScreenPickFailure(new Error('ERR_FAILED loading overlay'), 'darwin', status('not-determined')).code, errorCodes.screenError)
  const granted = toScreenPickFailure(raw, 'darwin', status('granted'))
  assert.equal(granted.code, errorCodes.screenError)
  assert.notEqual(toLocalizedPublicError(granted, 'zh-CN').code, errorCodes.internalError)
  assert.match(toLocalizedPublicError(granted, 'zh-CN').message, /屏幕录制权限|屏幕画面/)
  assert.equal(toScreenPickFailure('string failure', 'win32', status('denied')).code, errorCodes.screenError)
  const busy = new ZToolsError(errorCodes.pluginBusy, 'busy')
  assert.equal(toScreenPickFailure(busy, 'darwin', status('denied')), busy)
})
