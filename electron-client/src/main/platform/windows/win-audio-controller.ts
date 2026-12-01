import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { errorCodes, ZToolsError } from '../../../contracts/errors.js'
import { t } from '../../i18n/index.js'
import {
  parseAudioDevice,
  type AudioController,
  type AudioRequest,
  type SystemAudioDevice
} from '../macos/audio-controller.js'

export interface WinAudioHelperRequest extends Record<string, unknown> {
  action: 'list' | 'set-default' | 'set-volume' | 'toggle-mute'
  deviceId?: string
  role?: 'output' | 'input'
  volume?: number
  muted?: boolean
}

export type WinAudioRunner = (
  executable: string,
  request: WinAudioHelperRequest
) => Promise<{ stdout: string; exitCode: number }>

const AUDIO_ERROR_KEYS: Record<string, string> = {
  AUDIO_DEVICE_MISSING: 'macosAudio.error.AUDIO_DEVICE_MISSING',
  AUDIO_DEVICE_CHANGED: 'macosAudio.error.AUDIO_DEVICE_CHANGED',
  AUDIO_DEVICE_AMBIGUOUS: 'macosAudio.error.AUDIO_DEVICE_AMBIGUOUS',
  AUDIO_CONTROL_UNSUPPORTED: 'macosAudio.error.AUDIO_CONTROL_UNSUPPORTED',
  AUDIO_PARTIAL_CHANGE: 'macosAudio.error.AUDIO_PARTIAL_CHANGE',
  AUDIO_READBACK_MISMATCH: 'macosAudio.error.AUDIO_READBACK_MISMATCH',
  AUDIO_DEFAULT_MISSING: 'macosAudio.error.AUDIO_DEFAULT_MISSING'
}

const defaultExecuteWinAudio: WinAudioRunner = (executable, request) => new Promise((resolve, reject) => {
  const child = execFile(
    executable,
    ['audio'],
    { encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, windowsHide: true },
    (error, stdout) => {
      if (error && !stdout) {
        reject(new ZToolsError(errorCodes.notSupported, t('macosAudio.error.helperFailed'), {
          i18nKey: 'macosAudio.error.helperFailed'
        }))
      } else {
        resolve({ stdout, exitCode: error ? 1 : 0 })
      }
    }
  )
  child.stdin?.on('error', () => {
    // 子进程提前结束时由 execFile 回调统一报告
  })
  child.stdin?.end(JSON.stringify(request))
})

function ensureRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(t('macosAudio.error.invalidData'))
  }
  return value as Record<string, unknown>
}

function toWinHelperRequest(request: AudioRequest): WinAudioHelperRequest {
  if (request.operation === 'list') {
    return { action: 'list' }
  }
  if (request.operation === 'default') {
    return {
      action: 'set-default',
      role: request.type,
      ...(request.id !== undefined ? { deviceId: request.id } : {})
    }
  }
  if (request.operation === 'volume') {
    return {
      action: 'set-volume',
      role: request.type,
      ...(request.id !== undefined ? { deviceId: request.id } : {}),
      ...(request.volume !== undefined ? { volume: request.volume } : {})
    }
  }
  return {
    action: 'toggle-mute',
    role: request.type,
    ...(request.id !== undefined ? { deviceId: request.id } : {}),
    ...(request.muted !== undefined ? { muted: request.muted } : {})
  }
}

/**
 * Windows Core Audio 控制器：调用 ztools-win-helper.exe audio，
 * 复用与 macOS ZToolsMacAudio 完全一致的 AudioController 契约与读回校验。
 */
export class WinAudioController implements AudioController {
  #changing = false

  constructor(
    private readonly executable: string,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly runner: WinAudioRunner = defaultExecuteWinAudio
  ) {}

  async #run(request: AudioRequest): Promise<Record<string, unknown>> {
    if (this.platform !== 'win32') {
      throw new ZToolsError(errorCodes.notSupported, t('macosAudio.error.unsupportedPlatform'), {
        i18nKey: 'macosAudio.error.unsupportedPlatform'
      })
    }
    if (!path.win32.isAbsolute(this.executable) && !path.isAbsolute(this.executable)) {
      throw new ZToolsError(errorCodes.notSupported, t('macosAudio.error.invalidHelperPath'), {
        i18nKey: 'macosAudio.error.invalidHelperPath'
      })
    }
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(this.executable)
    } catch {
      throw new ZToolsError(errorCodes.notSupported, t('macosAudio.error.helperNotBuilt'), {
        i18nKey: 'macosAudio.error.helperNotBuilt'
      })
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ZToolsError(errorCodes.notSupported, t('macosAudio.error.helperInvalid'), {
        i18nKey: 'macosAudio.error.helperInvalid'
      })
    }

    const result = await this.runner(this.executable, toWinHelperRequest(request))
    const response = ensureRecord(JSON.parse(result.stdout))
    if (response.success !== true || result.exitCode !== 0) {
      const code = typeof response.errorCode === 'string'
        ? response.errorCode
        : typeof response.code === 'string'
          ? response.code
          : ''
      if (code && Object.hasOwn(AUDIO_ERROR_KEYS, code)) {
        throw new Error(t(AUDIO_ERROR_KEYS[code]!))
      }
      const message = typeof response.error === 'string' && response.error.trim()
        ? response.error.trim()
        : t('macosAudio.error.operationFailed')
      throw new Error(message)
    }
    return response
  }

  async list(): Promise<SystemAudioDevice[]> {
    const response = await this.#run({ version: 1, operation: 'list' })
    if (!Array.isArray(response.devices)) {
      throw new Error(t('macosAudio.error.invalidDeviceList'))
    }
    const devices = response.devices.map(parseAudioDevice)
    if (new Set(devices.map(device => device.id)).size !== devices.length) {
      throw new Error(t('macosAudio.error.duplicateDeviceId'))
    }
    return devices
  }

  async change(request: Exclude<AudioRequest, { operation: 'list' }>): Promise<SystemAudioDevice> {
    if (this.#changing) {
      throw new Error(t('macosAudio.error.operationInProgress'))
    }
    this.#changing = true
    try {
      const response = await this.#run(request)
      const device = parseAudioDevice(response.device)
      if (device.type !== request.type || (request.id && ![device.id, device.uid, device.name].includes(request.id))) {
        throw new Error(t('macosAudio.error.deviceMismatch'))
      }
      if (request.operation === 'default' && !device.isDefault) {
        throw new Error(t('macosAudio.error.defaultSwitchFailed'))
      }
      if (
        request.operation === 'volume' &&
        (device.volume === undefined || request.volume === undefined || Math.abs(device.volume - request.volume) > 1)
      ) {
        throw new Error(t('macosAudio.error.volumeReadbackMismatch'))
      }
      if (
        request.operation === 'mute' &&
        (device.muted === undefined || (request.muted !== undefined && device.muted !== request.muted))
      ) {
        throw new Error(t('macosAudio.error.muteReadbackMismatch'))
      }
      return device
    } finally {
      this.#changing = false
    }
  }
}
