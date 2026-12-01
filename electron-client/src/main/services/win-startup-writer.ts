import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import {
  PRIVILEGED_WRITE_ERROR_CODES,
  type PrivilegedWriteService
} from './privileged-write-service.js'
import {
  buildStartupApprovedBinary,
  parseStartupApprovedBinary,
  runWinPowerShell,
  STARTUP_RUN_SUBKEYS,
  type WinPowerShellRunner,
  type WinStartupMetadata,
  type WinStartupSnapshot
} from './win-startup-reader.js'

export interface WinStartupBackupRecord {
  version: 1
  id: string
  createdAt: string
  kind: 'toggle' | 'remove'
  label: string
  scope: WinStartupSnapshot['item']['scope']
  beforeEnabled: boolean
  afterEnabled: boolean
  meta: WinStartupMetadata
  recoveryFilePath: string | null
  checksum: string
}

export interface WinStartupBackupSummary {
  id: string
  kind: 'toggle' | 'remove'
  createdAt: string
  label: string
  beforeEnabled: boolean
  afterEnabled: boolean
}

export interface WinStartupWriterOptions {
  privilegedWrite?: PrivilegedWriteService | null
  backups?: WinStartupBackupStore
  runPowerShell?: WinPowerShellRunner
  recoveryDir?: string
}

const VALID_UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

function digestBackup(body: Omit<WinStartupBackupRecord, 'checksum'>): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex')
}

function defaultWinBackupDir(): string {
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir()
  return path.join(base, 'ZTools', 'startup-backups')
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** Windows 兼容的启动项恢复记录存储（含 SHA-256 完整性校验） */
export class WinStartupBackupStore {
  constructor(readonly directory: string = defaultWinBackupDir()) {}

  async #ensure(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true })
    const stat = await fs.lstat(this.directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Windows startup backup directory is invalid or is a symbolic link')
    }
  }

  async save(
    snapshot: WinStartupSnapshot,
    afterEnabled: boolean,
    kind: 'toggle' | 'remove',
    recoveryFilePath: string | null = null
  ): Promise<WinStartupBackupRecord> {
    await this.#ensure()
    const body: Omit<WinStartupBackupRecord, 'checksum'> = {
      version: 1,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      kind,
      label: snapshot.item.label,
      scope: snapshot.item.scope,
      beforeEnabled: snapshot.item.enabled,
      afterEnabled,
      meta: snapshot.meta,
      recoveryFilePath
    }
    const record: WinStartupBackupRecord = { ...body, checksum: digestBackup(body) }
    const file = path.join(this.directory, `${record.id}.json`)
    const temp = path.join(this.directory, `${record.id}.tmp`)
    await fs.writeFile(temp, JSON.stringify(record), 'utf8')
    await fs.rename(temp, file)
    return this.load(record.id)
  }

  async load(id: string): Promise<WinStartupBackupRecord> {
    if (!VALID_UUID_RE.test(id)) throw new Error('Invalid startup backup ID')
    await this.#ensure()
    const file = path.join(this.directory, `${id}.json`)
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) {
      throw new Error('Startup backup file is invalid or exceeds size limit')
    }
    const raw: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Corrupted startup backup JSON')
    }
    const rec = raw as Record<string, unknown>
    const { checksum, ...body } = rec
    if (
      rec.version !== 1 ||
      rec.id !== id ||
      (rec.kind !== 'toggle' && rec.kind !== 'remove') ||
      typeof rec.createdAt !== 'string' ||
      typeof rec.label !== 'string' ||
      typeof rec.beforeEnabled !== 'boolean' ||
      typeof rec.afterEnabled !== 'boolean' ||
      digestBackup(body as unknown as Omit<WinStartupBackupRecord, 'checksum'>) !== checksum
    ) {
      throw new Error('Startup backup checksum verification failed')
    }
    return raw as unknown as WinStartupBackupRecord
  }

  async list(): Promise<WinStartupBackupSummary[]> {
    await this.#ensure()
    const names = (await fs.readdir(this.directory)).filter((n) => n.endsWith('.json'))
    const result: WinStartupBackupSummary[] = []
    for (const name of names) {
      try {
        const rec = await this.load(name.slice(0, -5))
        result.push({
          id: rec.id,
          kind: rec.kind,
          createdAt: rec.createdAt,
          label: rec.label,
          beforeEnabled: rec.beforeEnabled,
          afterEnabled: rec.afterEnabled
        })
      } catch (error) {
        console.warn('[win-startup-backups] 跳过损坏的恢复记录:', name, error instanceof Error ? error.message : String(error))
      }
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async discard(id: string): Promise<void> {
    if (!VALID_UUID_RE.test(id)) return
    await fs.unlink(path.join(this.directory, `${id}.json`)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}

/**
 * Windows 启动项受控写入器：
 * - 全面使用 Explorer\StartupApproved\Run / Run32 / StartupFolder 12 字节机制（偶数启用、奇数禁用）；
 * - 自动兼容迁移旧 RunDisabled 条目并严格保留 REG_EXPAND_SZ / REG_SZ 值类型；
 * - 系统服务切换记录并恢复原启动类型（含延迟自动启动）；
 * - HKCU 直写，HKLM 与服务切换优先走 PrivilegedWriteService 统一提权原语，无权时 Fail-Fast 报错。
 */
export class WinStartupWriter {
  readonly #privilegedWrite: PrivilegedWriteService | null
  readonly #backups: WinStartupBackupStore
  readonly #runPowerShell: WinPowerShellRunner
  readonly #recoveryDir: string

  constructor(options: WinStartupWriterOptions = {}) {
    this.#privilegedWrite = options.privilegedWrite ?? null
    this.#backups = options.backups ?? new WinStartupBackupStore()
    this.#runPowerShell = options.runPowerShell ?? runWinPowerShell
    this.#recoveryDir = options.recoveryDir ?? path.join(this.#backups.directory, 'removed-files')
  }

  get backups(): WinStartupBackupStore {
    return this.#backups
  }

  async toggle(
    snapshot: WinStartupSnapshot,
    enabled: boolean,
    signal: AbortSignal
  ): Promise<{ success: true; backupId: string; enabled: boolean; message: string }> {
    signal.throwIfAborted()
    if (snapshot.item.enabled === enabled) {
      throw new Error('Startup state unchanged; please rescan')
    }
    const backup = await this.#backups.save(snapshot, enabled, 'toggle')
    try {
      await this.#applyToggle(snapshot.meta, snapshot.item.scope, enabled, snapshot.isAdmin, null, signal)
      return {
        success: true,
        backupId: backup.id,
        enabled,
        message: 'Windows startup state updated and verified; changes take effect on next logon or reboot'
      }
    } catch (error) {
      await this.#backups.discard(backup.id).catch((discardErr) => {
        console.warn('[win-startup] 清理未提交备份失败:', discardErr instanceof Error ? discardErr.message : String(discardErr))
      })
      throw error
    }
  }

  async remove(
    snapshot: WinStartupSnapshot,
    signal: AbortSignal
  ): Promise<{ success: true; removed: true; backupId: string; recoveryPath: string; message: string }> {
    signal.throwIfAborted()
    if (snapshot.item.programState !== 'missing') {
      throw new Error('Only startup items with a confirmed missing target executable can be removed')
    }
    const { scope } = snapshot.item
    const { meta } = snapshot
    let recoveryPath = ''

    if (scope === 'startup-folder' && meta.shortcutPath) {
      await fs.mkdir(this.#recoveryDir, { recursive: true })
      const recoveryName = `${randomUUID()}-${path.basename(meta.shortcutPath)}`
      recoveryPath = path.join(this.#recoveryDir, recoveryName)
      const backup = await this.#backups.save(snapshot, snapshot.item.enabled, 'remove', recoveryPath)
      try {
        await fs.copyFile(meta.shortcutPath, recoveryPath)
        await fs.unlink(meta.shortcutPath)
        return {
          success: true,
          removed: true,
          backupId: backup.id,
          recoveryPath,
          message: 'Broken startup shortcut moved to recovery directory'
        }
      } catch (error) {
        await this.#backups.discard(backup.id).catch((e) => console.warn('[win-startup] discard failed:', e))
        throw error
      }
    }

    if ((scope === 'registry-hkcu' || scope === 'registry-hklm') && meta.runSubKey && meta.hive) {
      const backup = await this.#backups.save(snapshot, snapshot.item.enabled, 'remove', null)
      try {
        await this.#deleteRunValue(meta.hive, meta.runSubKey, meta.valueName, snapshot.isAdmin, signal)
        return {
          success: true,
          removed: true,
          backupId: backup.id,
          recoveryPath: '',
          message: 'Broken startup registry value removed; restorable from backup history'
        }
      } catch (error) {
        await this.#backups.discard(backup.id).catch((e) => console.warn('[win-startup] discard failed:', e))
        throw error
      }
    }

    throw new Error(`Removing startup entries of scope '${scope}' is not supported; disable it instead`)
  }

  async restore(
    backup: WinStartupBackupRecord,
    isAdmin: boolean,
    signal: AbortSignal
  ): Promise<{ success: true; restored: true; backupId: string; enabled: boolean; message: string }> {
    signal.throwIfAborted()
    if (backup.kind === 'remove') {
      if (backup.scope === 'startup-folder' && backup.meta.shortcutPath && backup.recoveryFilePath) {
        await fs.copyFile(backup.recoveryFilePath, backup.meta.shortcutPath)
        return {
          success: true,
          restored: true,
          backupId: backup.id,
          enabled: backup.beforeEnabled,
          message: 'Startup shortcut restored from recovery directory'
        }
      }
      if ((backup.scope === 'registry-hkcu' || backup.scope === 'registry-hklm') && backup.meta.hive && backup.meta.runSubKey) {
        await this.#writeRunValue(
          backup.meta.hive,
          backup.meta.runSubKey,
          backup.meta.valueName,
          backup.meta.rawValueData,
          backup.meta.valueType ?? 'REG_SZ',
          isAdmin,
          signal
        )
        return {
          success: true,
          restored: true,
          backupId: backup.id,
          enabled: backup.beforeEnabled,
          message: 'Startup registry value restored with original value type'
        }
      }
      throw new Error('Cannot restore unsupported startup backup type')
    }

    // kind === 'toggle'：恢复切换前状态（包含服务原启动类型 / 延迟自启）
    await this.#applyToggle(
      backup.meta,
      backup.scope,
      backup.beforeEnabled,
      isAdmin,
      backup.meta.serviceStartType,
      signal
    )
    return {
      success: true,
      restored: true,
      backupId: backup.id,
      enabled: backup.beforeEnabled,
      message: 'Startup state restored to previous configuration'
    }
  }

  async #applyToggle(
    meta: WinStartupMetadata,
    scope: WinStartupSnapshot['item']['scope'],
    enabled: boolean,
    isAdmin: boolean,
    restoreServiceStartType: WinStartupMetadata['serviceStartType'],
    signal: AbortSignal
  ): Promise<void> {
    if (scope === 'registry-hkcu' || scope === 'registry-hklm' || scope === 'startup-folder') {
      const hive = meta.hive ?? (scope === 'registry-hkcu' ? 'HKCU' : 'HKLM')
      // 兼容迁移旧 RunDisabled 条目回 Run 并保留 REG_EXPAND_SZ / REG_SZ 类型
      if (meta.legacyRunDisabled && meta.runSubKey) {
        const targetRunKey = meta.registryView === '32' ? STARTUP_RUN_SUBKEYS.run32 : STARTUP_RUN_SUBKEYS.run64
        await this.#writeRunValue(
          hive,
          targetRunKey,
          meta.valueName,
          meta.rawValueData,
          meta.valueType ?? 'REG_SZ',
          isAdmin,
          signal
        )
        await this.#deleteRunValue(hive, meta.runSubKey, meta.valueName, isAdmin, signal)
      }

      const approvedSubKey = meta.approvedSubKey
      if (!approvedSubKey) {
        throw new Error('Missing StartupApproved registry path for startup item')
      }
      const binary = buildStartupApprovedBinary(enabled)
      await this.#writeStartupApproved(hive, approvedSubKey, meta.valueName, binary, isAdmin, signal)
      return
    }

    if (scope === 'scheduled-task') {
      if (!meta.taskName || !meta.taskPath) {
        throw new Error('Missing scheduled task path or name')
      }
      const cmdVerb = enabled ? 'Enable-ScheduledTask' : 'Disable-ScheduledTask'
      const expectedDisabled = !enabled
      const script = `
$ErrorActionPreference = 'Stop'
try {
  ${cmdVerb} -TaskPath ${psSingleQuote(meta.taskPath)} -TaskName ${psSingleQuote(meta.taskName)} | Out-Null
} catch [System.UnauthorizedAccessException] {
  throw 'ADMIN_PRIVILEGE_REQUIRED'
} catch {
  if ($_.Exception.HResult -eq -2147024891) { throw 'ADMIN_PRIVILEGE_REQUIRED' }
  throw
}
$after = Get-ScheduledTask -TaskPath ${psSingleQuote(meta.taskPath)} -TaskName ${psSingleQuote(meta.taskName)}
$isDisabled = ([string]$after.State -eq 'Disabled')
if ($isDisabled -ne $${expectedDisabled ? 'true' : 'false'}) {
  throw "VERIFY_FAILED: Scheduled task state mismatch after toggle ($($after.State))"
}
'OK'
`
      try {
        await this.#runPowerShell(script, signal, 15_000)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (msg.includes('ADMIN_PRIVILEGE_REQUIRED') || /0x80070005|AccessDenied|UnauthorizedAccess/i.test(msg)) {
          throw new ZToolsError(
            errorCodes.permissionDenied,
            `${PRIVILEGED_WRITE_ERROR_CODES.adminRequired}: Modifying scheduled task requires administrator privilege`,
            { hostCode: PRIVILEGED_WRITE_ERROR_CODES.adminRequired }
          )
        }
        throw error
      }
      return
    }

    if (scope === 'service') {
      if (!meta.serviceName) throw new Error('Missing Windows service name')
      const targetStart: 'auto' | 'demand' | 'disabled' = !enabled
        ? 'disabled'
        : restoreServiceStartType === 'demand'
          ? 'demand'
          : 'auto'
      const delayed = enabled
        ? (restoreServiceStartType === 'auto-delayed' || (restoreServiceStartType === null && meta.delayedAutoStart))
        : false

      if (this.#privilegedWrite && this.#privilegedWrite.isServiceReady()) {
        await this.#privilegedWrite.writeRegistryValue({
          pluginId: 'startup-manager',
          targetId: 'startup-approved',
          operation: 'service-start-type',
          serviceName: meta.serviceName,
          startType: targetStart,
          delayedAutoStart: delayed
        })
        return
      }
      if (!isAdmin) {
        throw new ZToolsError(
          errorCodes.permissionDenied,
          `${PRIVILEGED_WRITE_ERROR_CODES.adminRequired}: Changing Windows service start type requires administrator elevation or ZTools privileged service (${PRIVILEGED_WRITE_ERROR_CODES.unavailable})`,
          { hostCode: PRIVILEGED_WRITE_ERROR_CODES.adminRequired }
        )
      }
      const psType = targetStart === 'disabled' ? 'Disabled' : targetStart === 'demand' ? 'Manual' : 'Automatic'
      const script = `
$ErrorActionPreference = 'Stop'
Set-Service -Name ${psSingleQuote(meta.serviceName)} -StartupType ${psType}
${targetStart === 'auto' ? `Set-ItemProperty -LiteralPath "Registry::HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\${meta.serviceName.replace(/"/g, '')}" -Name 'DelayedAutostart' -Type DWord -Value ${delayed ? 1 : 0}` : ''}
$svc = Get-CimInstance Win32_Service -Filter "Name='${meta.serviceName.replace(/'/g, "''")}'"
if ($null -eq $svc) { throw 'VERIFY_FAILED: Service not found after update' }
'OK'
`
      await this.#runPowerShell(script, signal, 15_000)
      return
    }

    throw new Error(`Unsupported Windows startup scope: ${scope}`)
  }

  async #writeStartupApproved(
    hive: 'HKCU' | 'HKLM',
    subKey: string,
    valueName: string,
    binary: Buffer,
    isAdmin: boolean,
    signal: AbortSignal
  ): Promise<void> {
    if (hive === 'HKLM') {
      if (this.#privilegedWrite && this.#privilegedWrite.isServiceReady()) {
        await this.#privilegedWrite.writeRegistryValue({
          pluginId: 'startup-manager',
          targetId: 'startup-approved',
          operation: 'set-approved',
          subKey,
          valueName,
          valueType: 'REG_BINARY',
          binaryData: binary
        })
        return
      }
      if (!isAdmin) {
        throw new ZToolsError(
          errorCodes.permissionDenied,
          `${PRIVILEGED_WRITE_ERROR_CODES.adminRequired}: Writing HKLM StartupApproved requires administrator elevation or ZTools privileged service (${PRIVILEGED_WRITE_ERROR_CODES.unavailable})`,
          { hostCode: PRIVILEGED_WRITE_ERROR_CODES.adminRequired }
        )
      }
    }

    const expectedB64 = binary.toString('base64')
    const psHive = hive === 'HKCU' ? 'CurrentUser' : 'LocalMachine'
    const script = `
$ErrorActionPreference = 'Stop'
$bytes = [Convert]::FromBase64String(${psSingleQuote(expectedB64)})
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::${psHive}, [Microsoft.Win32.RegistryView]::Registry64)
$key = $base.CreateSubKey(${psSingleQuote(subKey)}, $true)
$key.SetValue(${psSingleQuote(valueName)}, $bytes, [Microsoft.Win32.RegistryValueKind]::Binary)
$readback = $key.GetValue(${psSingleQuote(valueName)}, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$key.Close()
$base.Close()
if ($null -eq $readback -or -not ($readback -is [byte[]])) { throw 'VERIFY_FAILED: Missing StartupApproved value after write' }
[Convert]::ToBase64String($readback)
`
    const readbackB64 = (await this.#runPowerShell(script, signal, 12_000)).trim()
    const readbackBuf = Buffer.from(readbackB64, 'base64')
    if (!readbackBuf.equals(binary)) {
      throw new Error('VERIFY_FAILED: StartupApproved 12-byte readback mismatch after write')
    }
    const parsed = parseStartupApprovedBinary(readbackBuf)
    const expectedEnabled = parseStartupApprovedBinary(binary).enabled
    if (parsed.enabled !== expectedEnabled) {
      throw new Error('VERIFY_FAILED: StartupApproved parity check mismatch after write')
    }
  }

  async #writeRunValue(
    hive: 'HKCU' | 'HKLM',
    subKey: string,
    valueName: string,
    valueData: string,
    valueType: 'REG_SZ' | 'REG_EXPAND_SZ',
    isAdmin: boolean,
    signal: AbortSignal
  ): Promise<void> {
    if (hive === 'HKLM') {
      if (this.#privilegedWrite && this.#privilegedWrite.isServiceReady()) {
        await this.#privilegedWrite.writeRegistryValue({
          pluginId: 'startup-manager',
          targetId: 'startup-approved',
          operation: 'migrate-run',
          subKey,
          valueName,
          valueData,
          valueType
        })
        return
      }
      if (!isAdmin) {
        throw new ZToolsError(
          errorCodes.permissionDenied,
          `${PRIVILEGED_WRITE_ERROR_CODES.adminRequired}: Writing HKLM Run key requires administrator elevation or ZTools privileged service (${PRIVILEGED_WRITE_ERROR_CODES.unavailable})`,
          { hostCode: PRIVILEGED_WRITE_ERROR_CODES.adminRequired }
        )
      }
    }

    const psHive = hive === 'HKCU' ? 'CurrentUser' : 'LocalMachine'
    const psKind = valueType === 'REG_EXPAND_SZ' ? 'ExpandString' : 'String'
    const script = `
$ErrorActionPreference = 'Stop'
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::${psHive}, [Microsoft.Win32.RegistryView]::Registry64)
$key = $base.CreateSubKey(${psSingleQuote(subKey)}, $true)
$key.SetValue(${psSingleQuote(valueName)}, ${psSingleQuote(valueData)}, [Microsoft.Win32.RegistryValueKind]::${psKind})
$key.Close()
$base.Close()
'OK'
`
    await this.#runPowerShell(script, signal, 12_000)
  }

  async #deleteRunValue(
    hive: 'HKCU' | 'HKLM',
    subKey: string,
    valueName: string,
    isAdmin: boolean,
    signal: AbortSignal
  ): Promise<void> {
    if (hive === 'HKLM') {
      if (this.#privilegedWrite && this.#privilegedWrite.isServiceReady()) {
        await this.#privilegedWrite.deleteRegistryValue({
          pluginId: 'startup-manager',
          targetId: 'startup-approved',
          operation: 'delete-run',
          subKey,
          valueName
        })
        return
      }
      if (!isAdmin) {
        throw new ZToolsError(
          errorCodes.permissionDenied,
          `${PRIVILEGED_WRITE_ERROR_CODES.adminRequired}: Deleting HKLM Run key requires administrator elevation or ZTools privileged service (${PRIVILEGED_WRITE_ERROR_CODES.unavailable})`,
          { hostCode: PRIVILEGED_WRITE_ERROR_CODES.adminRequired }
        )
      }
    }

    const psHive = hive === 'HKCU' ? 'CurrentUser' : 'LocalMachine'
    const script = `
$ErrorActionPreference = 'Stop'
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::${psHive}, [Microsoft.Win32.RegistryView]::Registry64)
$key = $base.OpenSubKey(${psSingleQuote(subKey)}, $true)
if ($null -ne $key) {
  $key.DeleteValue(${psSingleQuote(valueName)}, $false)
  $key.Close()
}
$base.Close()
'OK'
`
    await this.#runPowerShell(script, signal, 12_000)
  }
}
