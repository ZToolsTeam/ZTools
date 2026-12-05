import { errorCodes, ZToolsError } from './errors.js'

/** Electron 风格的结构化文件过滤器项 */
export interface DialogFileFilter {
  readonly name: string
  readonly extensions: readonly string[]
}

/** 文件对话框 filters 参数支持历史管道字符串与 Electron FileFilter[] 数组 */
export type DialogFiltersInput = string | readonly DialogFileFilter[]

export const MAX_DIALOG_FILTER_BYTES = 4096
export const MAX_DIALOG_FILTER_GROUPS = 32
export const MAX_DIALOG_FILTER_NAME_LENGTH = 128
export const MAX_DIALOG_FILTER_EXTENSIONS = 64

const FILTER_EXTENSION_PATTERN = /^(?:\*\.|\.)?([A-Za-z0-9][A-Za-z0-9+_-]{0,31})$/

function invalidFilters(message = 'filters is invalid'): never {
  throw new ZToolsError(errorCodes.invalidRequest, message, { path: 'filters' })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  )
}

function normalizeExtension(raw: string): string {
  if (raw.includes('\0')) invalidFilters('Invalid file filter extension')
  const normalized = raw.trim()
  if (normalized === '*' || normalized === '*.*') return '*'
  const match = FILTER_EXTENSION_PATTERN.exec(normalized)
  if (!match?.[1]) {
    // 固定错误文案，严禁回显调用方传入内容
    invalidFilters('Invalid file filter extension')
  }
  return match[1]
}

/**
 * 校验并规范化文件对话框 filters 参数（供 v1/v2 契约校验层与 WindowService 单一咽喉复用）。
 * - `undefined` / `''` / `[]` 返回 `undefined`；
 * - 管道字符串保持原语义：`"名称|*.ext1;*.ext2|..."`，上限 4096 字节；
 * - 对象数组支持 Electron `FileFilter[]`：最多 32 组、每组最多 64 个扩展名，名称与扩展名合计上限 4096 字节。
 */
export function normalizeDialogFilters(
  value: unknown
): { name: string; extensions: string[] }[] | undefined {
  if (value === undefined) return undefined

  if (typeof value === 'string') {
    if (value.includes('\0') || Buffer.byteLength(value, 'utf8') > MAX_DIALOG_FILTER_BYTES) {
      invalidFilters()
    }
    if (!value) return undefined
    const parts = value.split('|').map((item) => item.trim())
    if (parts.length % 2 !== 0) {
      invalidFilters('filters must be name/extension pairs')
    }
    const filters: { name: string; extensions: string[] }[] = []
    for (let index = 0; index < parts.length; index += 2) {
      const name = parts[index]
      const patterns = parts[index + 1]
      if (!name || !patterns) {
        invalidFilters('filters contain an empty item')
      }
      if (name.length > MAX_DIALOG_FILTER_NAME_LENGTH) {
        invalidFilters()
      }
      const extensions = patterns.split(';').map((pattern) => normalizeExtension(pattern))
      filters.push({ name, extensions: [...new Set(extensions)] })
    }
    return filters
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return undefined
    if (value.length > MAX_DIALOG_FILTER_GROUPS) {
      invalidFilters()
    }
    let totalBytes = 0
    const filters: { name: string; extensions: string[] }[] = []
    for (const item of value) {
      if (!isPlainObject(item)) invalidFilters()
      const keys = Object.keys(item)
      if (keys.some((key) => key !== 'name' && key !== 'extensions')) {
        invalidFilters()
      }
      if (typeof item.name !== 'string' || item.name.includes('\0')) {
        invalidFilters()
      }
      const name = item.name.trim()
      if (!name || name.length > MAX_DIALOG_FILTER_NAME_LENGTH) {
        invalidFilters()
      }
      totalBytes += Buffer.byteLength(name, 'utf8')
      if (totalBytes > MAX_DIALOG_FILTER_BYTES) {
        invalidFilters()
      }
      if (
        !Array.isArray(item.extensions) ||
        item.extensions.length === 0 ||
        item.extensions.length > MAX_DIALOG_FILTER_EXTENSIONS
      ) {
        invalidFilters()
      }
      const normalizedExtensions: string[] = []
      for (const ext of item.extensions) {
        if (typeof ext !== 'string') invalidFilters('Invalid file filter extension')
        totalBytes += Buffer.byteLength(ext, 'utf8')
        if (totalBytes > MAX_DIALOG_FILTER_BYTES) {
          invalidFilters()
        }
        normalizedExtensions.push(normalizeExtension(ext))
      }
      filters.push({ name, extensions: [...new Set(normalizedExtensions)] })
    }
    return filters
  }

  invalidFilters()
}
