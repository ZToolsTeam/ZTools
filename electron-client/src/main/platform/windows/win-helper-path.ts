import fs from 'node:fs'
import path from 'node:path'

export const WIN_HELPER_BINARY_NAME = 'ztools-win-helper.exe'
export const WIN_INPUT_LOCK_BINARY_NAME = 'ztools-input-lock.exe'

/** 判断给定路径是否为可用的本地普通可执行文件（必须是绝对路径且非符号链接） */
export function isUsableWinBinary(executable?: string): executable is string {
  if (!executable || typeof executable !== 'string') return false
  if (!path.win32.isAbsolute(executable) && !path.isAbsolute(executable)) return false
  const stat = fs.lstatSync(executable, { throwIfNoEntry: false })
  return Boolean(stat && stat.isFile() && !stat.isSymbolicLink())
}

/** 判断路径是否指向统一的 Windows 原生助手 ztools-win-helper.exe */
export function isWinHelperExecutable(executable?: string): boolean {
  if (!executable || typeof executable !== 'string') return false
  return path.win32.basename(executable).toLowerCase() === WIN_HELPER_BINARY_NAME
}

/**
 * 解析开发态下的 Windows x64 原生侧车绝对路径：
 * 兼容正式编译目录（out/main/platform/windows）、测试编译目录（out-test/src/main/platform/windows）
 * 以及仓库根目录/electron-client 目录启动。
 */
function resolveDevWinSidecarPath(binaryName: string): string {
  const candidates = [
    path.resolve(__dirname, '../../../../out/native/win32-x64/bin', binaryName),
    path.resolve(__dirname, '../../../../../out/native/win32-x64/bin', binaryName),
    path.resolve(__dirname, '../../../out/native/win32-x64/bin', binaryName),
    path.resolve(process.cwd(), 'out/native/win32-x64/bin', binaryName),
    path.resolve(process.cwd(), 'electron-client/out/native/win32-x64/bin', binaryName)
  ]
  for (const candidate of candidates) {
    if (isUsableWinBinary(candidate)) {
      return candidate
    }
  }
  return candidates[0]!
}

/** 解析 ztools-win-helper.exe 的开发态或打包态绝对路径 */
export function winHelperPath(isPackaged: boolean, resourcesPath: string): string {
  if (isPackaged) {
    return path.join(resourcesPath, 'native', WIN_HELPER_BINARY_NAME)
  }
  return resolveDevWinSidecarPath(WIN_HELPER_BINARY_NAME)
}

/** 解析 ztools-input-lock.exe 的开发态或打包态绝对路径 */
export function winInputLockPath(isPackaged: boolean, resourcesPath: string): string {
  if (isPackaged) {
    return path.join(resourcesPath, 'native', WIN_INPUT_LOCK_BINARY_NAME)
  }
  return resolveDevWinSidecarPath(WIN_INPUT_LOCK_BINARY_NAME)
}

/**
 * 探测当前运行环境中已就绪的 ztools-win-helper.exe 绝对路径；
 * 若尚未编译或文件不可用则返回 undefined，供调用方平滑回退。
 */
export function resolveExistingWinHelperPath(
  isPackaged?: boolean,
  resourcesPath = process.resourcesPath ?? ''
): string | undefined {
  if (isPackaged === true) {
    const packagedPath = winHelperPath(true, resourcesPath)
    return isUsableWinBinary(packagedPath) ? packagedPath : undefined
  }
  if (isPackaged === false) {
    const devPath = winHelperPath(false, resourcesPath)
    return isUsableWinBinary(devPath) ? devPath : undefined
  }
  if (resourcesPath) {
    const packagedCandidate = winHelperPath(true, resourcesPath)
    if (isUsableWinBinary(packagedCandidate)) return packagedCandidate
  }
  const devCandidate = winHelperPath(false, resourcesPath)
  return isUsableWinBinary(devCandidate) ? devCandidate : undefined
}
