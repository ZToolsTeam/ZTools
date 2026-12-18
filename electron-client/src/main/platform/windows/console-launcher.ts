import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

export interface WindowsConsoleLaunchOptions {
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly systemRoot?: string | undefined
  readonly isFile?: ((filePath: string) => Promise<boolean>) | undefined
  readonly spawnImpl?: typeof spawn | undefined
}

const SAFE_PLAIN_ARG_RE = /^[A-Za-z0-9_.,:=@/\\-]+$/
const FORBIDDEN_CMD_CHARS_RE = /[\0\r\n"%]/

function assertSafeConsoleToken(value: string, label: string, allowEmpty = false): string {
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string`)
  }
  if (!allowEmpty && value.trim().length === 0) {
    throw new Error(`${label} cannot be empty`)
  }
  if (FORBIDDEN_CMD_CHARS_RE.test(value)) {
    throw new Error(`${label} contains unsupported control or shell characters`)
  }
  return value
}

function formatCmdStartArg(arg: string): string {
  if (arg.length === 0) return '""'
  if (SAFE_PLAIN_ARG_RE.test(arg)) return arg
  return `"${arg}"`
}

async function defaultIsFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile()
  } catch {
    return false
  }
}

/**
 * 构造供 Windows `cmd.exe /d /s /c` 执行的独立可见控制台启动命令行。
 * 通过 `start "" "<file>" ...` 由系统为控制台程序分配全新的 CONIN$/CONOUT$ 句柄，
 * 避免 GUI 主进程使用 `stdio: 'ignore'` 时将子进程 stdin 绑定到 NUL 导致立即 EOF 退出。
 */
export function buildWindowsConsoleStartCommandLine(
  file: string,
  args: readonly string[] = []
): string {
  const safeFile = assertSafeConsoleToken(file, 'Executable file')
  const formattedArgs = args.map((arg, index) => {
    const safeArg = assertSafeConsoleToken(arg, `Argument[${index}]`, true)
    return formatCmdStartArg(safeArg)
  })
  const tail = formattedArgs.length > 0 ? ` ${formattedArgs.join(' ')}` : ''
  return `/d /s /c "start "" "${safeFile}"${tail}"`
}

/**
 * 在 Windows 上为交互式控制台程序（powershell.exe / cmd.exe / ssh.exe）分配并显示独立控制台窗口。
 * 中转 cmd.exe 自身使用 windowsHide: true 防止额外黑框闪现，并等待其退出码确认拉起成功。
 */
export async function launchWindowsConsoleProcess(
  file: string,
  args: readonly string[] = [],
  options: WindowsConsoleLaunchOptions = {}
): Promise<void> {
  const safeFile = assertSafeConsoleToken(file, 'Executable file')
  const commandLine = buildWindowsConsoleStartCommandLine(safeFile, args)
  const isFile = options.isFile ?? defaultIsFile
  const spawnImpl = options.spawnImpl ?? spawn

  // 显式路径在进入 cmd start 前预先核验文件存在，避免触发 Windows 图形化“找不到文件”弹窗
  if (path.win32.isAbsolute(safeFile) || /[\\/]/.test(safeFile)) {
    const exists = await isFile(safeFile)
    if (!exists) {
      throw new Error(`Target executable does not exist: ${safeFile}`)
    }
  }

  const rawSystemRoot = (options.systemRoot ?? process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows').trim()
  const systemRoot = assertSafeConsoleToken(rawSystemRoot || 'C:\\Windows', 'SystemRoot')
  const cmdExe = path.win32.join(systemRoot, 'System32', 'cmd.exe')
  if (!(await isFile(cmdExe))) {
    throw new Error(`Windows command processor does not exist: ${cmdExe}`)
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve()
    }

    try {
      const child = spawnImpl(cmdExe, [commandLine], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
        shell: false,
        ...(options.env ? { env: options.env } : {})
      })

      child.once('error', (error) => {
        finish(error instanceof Error ? error : new Error(String(error)))
      })
      child.once('exit', (code, signal) => {
        if (code === 0 && signal === null) {
          child.unref()
          finish()
          return
        }
        finish(new Error(`Windows console launcher exited abnormally (code=${String(code)}, signal=${String(signal)})`))
      })
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
