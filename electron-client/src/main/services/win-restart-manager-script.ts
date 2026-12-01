/**
 * Windows Restart Manager（rstrtmgr.dll）共享检测脚本模块：
 * - 统一维护 ZToolsRmDetector C# P/Invoke 源码与结果归一化 PowerShell 模板；
 * - 供 win-file-locks.ts 与 system-registry-host.ts 复用，避免跨文件重复维护。
 */

/** Restart Manager C# P/Invoke 检测器定义 */
export const RESTART_MANAGER_DETECTOR_CS = String.raw`
using System;
using System.Runtime.InteropServices;

public static class ZToolsRmDetector {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS {
    public int dwProcessId;
    public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
    public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
    public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, string strSessionKey);
  [DllImport("rstrtmgr.dll")]
  public static extern int RmEndSession(uint pSessionHandle);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames, uint nApplications, [In] RM_UNIQUE_PROCESS[] rgApplications, uint nServices, string[] rgsServiceNames);
  [DllImport("rstrtmgr.dll")]
  public static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);

  public static RM_PROCESS_INFO[] QueryLocked(string[] files) {
    if (files == null || files.Length == 0) return new RM_PROCESS_INFO[0];
    uint handle;
    string key = Guid.NewGuid().ToString();
    int started = RmStartSession(out handle, 0, key);
    if (started != 0) throw new InvalidOperationException("RmStartSession failed: " + started);
    try {
      int registered = RmRegisterResources(handle, (uint)files.Length, files, 0, null, 0, null);
      if (registered != 0) throw new InvalidOperationException("RmRegisterResources failed: " + registered);
      uint needed = 0, count = 0, reasons = 0;
      int res = RmGetList(handle, out needed, ref count, null, ref reasons);
      if (res == 0) return new RM_PROCESS_INFO[0];
      if (res != 234) throw new InvalidOperationException("RmGetList failed: " + res);
      count = needed;
      RM_PROCESS_INFO[] infos = new RM_PROCESS_INFO[count];
      int listed = RmGetList(handle, out needed, ref count, infos, ref reasons);
      if (listed != 0) throw new InvalidOperationException("RmGetList failed: " + listed);
      return infos;
    } finally {
      RmEndSession(handle);
    }
  }
}
`.trim()

export interface BuildRestartManagerQueryPsScriptOptions {
  /** 在调用 Add-Type 之前准备 `$files` 的 PowerShell 前置语句（例如从 stdin 读取 JSON） */
  readonly filesPreamble?: string
  /** 在 Add-Type 之后为 `$files` 赋值的 PowerShell 表达式（未提供 filesPreamble 时使用） */
  readonly filesExpression?: string
  /** 是否在结果对象中附带进程 ISO UTC 启动时间 `started` 字段 */
  readonly includeStartTime?: boolean
}

/**
 * 构造调用 Restart Manager 查询文件占用进程的 PowerShell 脚本，统一输出 `{ processes: [...] }` JSON。
 */
export function buildRestartManagerQueryPsScript(options: BuildRestartManagerQueryPsScriptOptions): string {
  const preambleBlock = options.filesPreamble ? `${options.filesPreamble.trim()}\n` : ''
  const filesInitBlock = options.filesExpression ? `$files = ${options.filesExpression}\n` : ''
  const startTimeInit = options.includeStartTime ? `      $started = ''\n` : ''
  const startTimeTry = options.includeStartTime
    ? `        try { $started = $pObj.StartTime.ToUniversalTime().ToString('o') } catch {}\n`
    : ''
  const startTimeField = options.includeStartTime ? `        started = $started\n` : ''

  return [
    `$ErrorActionPreference = 'Stop'`,
    preambleBlock.trimEnd(),
    `Add-Type -TypeDefinition @"`,
    RESTART_MANAGER_DETECTOR_CS,
    `"@`,
    `$results = @()`,
    filesInitBlock.trimEnd(),
    `if ($files.Length -gt 0) {`,
    `  $rmList = [ZToolsRmDetector]::QueryLocked($files)`,
    `  foreach ($info in $rmList) {`,
    `    $procId = [int]$info.Process.dwProcessId`,
    `    if ($procId -gt 0 -and $procId -ne $PID) {`,
    `      $pObj = Get-Process -Id $procId -ErrorAction SilentlyContinue`,
    `      $procName = if ($pObj -and $pObj.ProcessName) { "$($pObj.ProcessName).exe" } elseif ($info.strAppName) { $info.strAppName } else { "PID-$procId" }`,
    `      $exePath = ''`,
    startTimeInit.trimEnd(),
    `      if ($pObj) {`,
    `        try { if ($pObj.Path) { $exePath = [string]$pObj.Path } } catch {}`,
    startTimeTry.trimEnd(),
    `      }`,
    `      if (-not $exePath) { $exePath = $procName }`,
    `      $results += [PSCustomObject]@{`,
    `        pid = $procId`,
    `        name = $procName`,
    `        executablePath = $exePath`,
    `        serviceType = [string]$info.ApplicationType`,
    startTimeField.trimEnd(),
    `      }`,
    `    }`,
    `  }`,
    `}`,
    `@{ processes = @($results) } | ConvertTo-Json -Compress -Depth 4`
  ]
    .filter((line) => line.length > 0)
    .join('\n')
}
