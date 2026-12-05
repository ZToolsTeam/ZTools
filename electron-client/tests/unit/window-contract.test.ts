import assert from 'node:assert/strict'
import test from 'node:test'
import { errorCodes, toPublicError, ZToolsError } from '../../src/contracts/errors.js'
import { parseReferenceDialog } from '../../src/contracts/path-dialog.js'
import {
  normalizeOpenDialogProperties,
  parseDialogFilters
} from '../../src/main/services/window-service.js'

test('dialog filters convert Delphi pairs to Electron extensions', () => {
  assert.deepEqual(parseDialogFilters('文本文件 (*.txt)|*.txt;TXT|所有文件 (*.*)|*.*'), [
    { name: '文本文件 (*.txt)', extensions: ['txt', 'TXT'] },
    { name: '所有文件 (*.*)', extensions: ['*'] }
  ])
})

test('dialog filters reject malformed and path-like patterns', () => {
  for (const value of ['文本文件', '文本文件|../*.txt']) {
    assert.throws(
      () => parseDialogFilters(value),
      (error) => error instanceof ZToolsError && error.code === errorCodes.invalidRequest
    )
  }
})

test('dialog filter errors do not echo attacker-controlled extensions', () => {
  const untrusted = 'Bearer secret-token\r\nforged.log'
  assert.throws(
    () => parseDialogFilters(`文件|${untrusted}`),
    (error) => {
      if (!(error instanceof ZToolsError) || error.code !== errorCodes.invalidRequest) return false
      const publicError = toPublicError(error)
      return publicError.message === 'Invalid file filter extension' &&
        !publicError.message.includes('secret-token') &&
        !publicError.message.includes('forged.log')
    }
  )
})

test('multi-selection keeps the Delphi implicit open-file behavior', () => {
  assert.deepEqual(normalizeOpenDialogProperties(['multiSelections']), [
    'openFile',
    'multiSelections'
  ])
  assert.deepEqual(normalizeOpenDialogProperties(['openDirectory']), ['openDirectory'])
})

test('dialog filters accept Electron FileFilter arrays and normalize prefixes/duplicates', () => {
  assert.equal(parseDialogFilters([]), undefined)
  assert.deepEqual(
    parseDialogFilters([
      { name: 'Images', extensions: ['png', '.jpg', '*.webp', 'png'] },
      { name: 'All Files', extensions: ['*.*', '*'] }
    ]),
    [
      { name: 'Images', extensions: ['png', 'jpg', 'webp'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  )
  // v2 路径引用对话框同步支持数组 filters
  const refOpen = parseReferenceDialog(
    {
      title: 'Pick Images',
      filters: [{ name: 'Images', extensions: ['png', 'jpg'] }],
      properties: ['openFile', 'multiSelections']
    },
    'open'
  )
  assert.deepEqual(refOpen.filters, [{ name: 'Images', extensions: ['png', 'jpg'] }])
})

test('dialog filters reject malformed array inputs, budget overflow, and never echo untrusted extensions', () => {
  const oversizedGroups = Array.from({ length: 33 }, (_, i) => ({ name: `G${i}`, extensions: ['txt'] }))
  const oversizedExtensions = [{ name: 'Many', extensions: Array.from({ length: 65 }, (_, i) => `e${i}`) }]
  const overBudget = Array.from({ length: 20 }, (_, i) => ({
    name: `Group-${i}-${'x'.repeat(100)}`,
    extensions: Array.from({ length: 10 }, (_, j) => `ext${j}abcdefgh`)
  }))
  const badInputs: unknown[] = [
    123,
    true,
    null,
    { name: 'NotArray', extensions: ['png'] },
    [{ name: '', extensions: ['png'] }],
    [{ name: '   ', extensions: ['png'] }],
    [{ name: 'Images\0', extensions: ['png'] }],
    [{ name: 'Images', extensions: [] }],
    [{ name: 'Images', extensions: ['..png'] }],
    [{ name: 'Images', extensions: ['../exe'] }],
    [{ name: 'Images', extensions: ['png\0'] }],
    [{ name: 'Images', extensions: ['png'], extra: true }],
    oversizedGroups,
    oversizedExtensions,
    overBudget
  ]
  for (const input of badInputs) {
    assert.throws(
      () => parseDialogFilters(input as never),
      (error) => error instanceof ZToolsError && error.code === errorCodes.invalidRequest
    )
    assert.throws(
      () => parseReferenceDialog({ filters: input }, 'open'),
      (error) => error instanceof ZToolsError && error.code === errorCodes.invalidRequest
    )
  }

  const secret = 'Bearer secret-token\r\nforged.log'
  assert.throws(
    () => parseDialogFilters([{ name: 'Images', extensions: [secret] }]),
    (error) => {
      if (!(error instanceof ZToolsError) || error.code !== errorCodes.invalidRequest) return false
      const publicError = toPublicError(error)
      return publicError.message === 'Invalid file filter extension' &&
        !publicError.message.includes('secret-token') &&
        !publicError.message.includes('forged.log')
    }
  )
})
