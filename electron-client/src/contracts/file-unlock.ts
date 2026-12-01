export interface FileLockProcess {
  pid: number; name: string; executablePath: string; userId: number
  paths: string[]; protected: boolean; reason: string
  /** Windows 侧可选附加信息：服务类型标识与用户名 */
  serviceType?: string
  user?: string
}
export interface FileLockScanCoverage {
  checkedFiles: number
  truncated: boolean
  unreadableDirs: number
}
export interface FileLockSnapshot {
  success: true; sessionId: string; targetPath: string; isDirectory: boolean
  processes: FileLockProcess[]; notice: string; mutationBlockedReason: string
  /** 目录仅抽查部分文件或存在不可读子目录时为 true */
  partial?: boolean
  scanCoverage?: FileLockScanCoverage
}
export type FileUnlockRequest = { action: 'info' | 'drives' | 'cancel' | 'close' } |
  { action: 'inspect'; targetPath: string } |
  { action: 'terminate'; sessionId: string; pids: number[]; mode: 'graceful' | 'force' } |
  { action: 'trash'; sessionId: string } | { action: 'rename'; sessionId: string; name: string } |
  { action: 'eject'; drive: string }
export function fileUnlockRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** 校验 POSIX 或 Windows 完整绝对路径（含 UNC），拒绝路径遍历与空字节 */
export function isValidFileUnlockPath(targetPath: string): boolean {
  if (!targetPath || targetPath.length > 4096 || targetPath.includes('\0')) return false
  if (/(^|[\\/])\.\.([\\/]|$)/.test(targetPath)) return false
  const isPosixAbs = targetPath.startsWith('/')
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(targetPath) || /^\\\\[^\\/]+\\[^\\/]+/.test(targetPath)
  return isPosixAbs || isWinAbs
}
export function validateFileUnlockRequest(value: unknown): asserts value is FileUnlockRequest {
  if (!fileUnlockRecord(value) || typeof value.action !== 'string') throw new Error('Invalid file unlock request')
  const fields: Record<string, string[]> = {
    info: [], drives: [], cancel: [], close: [], inspect: ['targetPath'],
    terminate: ['sessionId', 'pids', 'mode'], trash: ['sessionId'], rename: ['sessionId', 'name'],
    eject: ['drive']
  }
  const keys = fields[value.action]
  if (!keys || Object.keys(value).some(k => k !== 'action' && !keys.includes(k)) || keys.some(k => !(k in value))) throw new Error('Invalid file unlock request fields')
  if (keys.includes('sessionId') && (typeof value.sessionId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.sessionId))) throw new Error('Rescan the target first')
  if (value.action === 'inspect' && (typeof value.targetPath !== 'string' || !isValidFileUnlockPath(value.targetPath))) throw new Error('Provide a full absolute path without path traversal')
  if (value.action === 'rename' && (typeof value.name !== 'string' || !value.name || value.name.length > 255 || /[\0/\\:*?"<>|\r\n]/.test(value.name) || ['.', '..'].includes(value.name))) throw new Error('New name must be a valid file name without path separators')
  if (value.action === 'terminate' && (!['graceful', 'force'].includes(String(value.mode)) || typeof value.mode !== 'string' || !Array.isArray(value.pids) || !value.pids.length || value.pids.length > 128 || new Set(value.pids).size !== value.pids.length || value.pids.some(pid => !Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff))) throw new Error('Invalid target processes or termination mode')
  if (value.action === 'eject' && (typeof value.drive !== 'string' || !value.drive.trim() || value.drive.length > 512 || value.drive.includes('\0') || /(^|[\\/])\.\.([\\/]|$)/.test(value.drive) || (!/^[A-Za-z]:\\?$/.test(value.drive.trim()) && !/^\/Volumes\/[^/]+\/?$/.test(value.drive.trim())))) throw new Error('Provide a valid removable drive path')
}
