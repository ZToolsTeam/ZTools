import fs from 'node:fs/promises'
import path from 'node:path'
import { validateFontRequest } from '../../contracts/font-manager.js'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import type { FontProvider } from './font-provider.js'

function createCancelledError(): ZToolsError {
  return new ZToolsError(errorCodes.cancelled, 'Font operation was cancelled', {
    i18nKey: 'error.CANCELLED'
  })
}

function createStoppingError(): ZToolsError {
  return new ZToolsError(errorCodes.appStopping, 'Font service is stopping', {
    i18nKey: 'error.APP_STOPPING'
  })
}

export class FontManagerService {
  #jobs = new Set<{ caller: CallerIdentity; id: string; controller: AbortController }>()
  #stopped = false
  constructor(private readonly provider: FontProvider, private readonly reveal: (file: string) => void) {}
  stop() {
    this.#stopped = true
    for (const job of this.#jobs) job.controller.abort(createStoppingError())
  }
  cancel(id: string, caller: CallerIdentity) {
    const job = [...this.#jobs].find(job => job.id === id && job.caller.webContentsId === caller.webContentsId && job.caller.pluginId === caller.pluginId)
    job?.controller.abort(createCancelledError())
    return { success: true, cancelRequested: Boolean(job) }
  }
  async execute(value: unknown, caller: CallerIdentity, signal: AbortSignal) {
    validateFontRequest(value)
    if (this.#stopped || this.#jobs.size >= 4) throw new Error('Font service is busy; try again later')
    if ([...this.#jobs].some(job => job.id === value.operationId && job.caller.webContentsId === caller.webContentsId && job.caller.pluginId === caller.pluginId)) throw new Error('Duplicate font operation ID')
    const job = { caller, id: value.operationId, controller: new AbortController() }
    const combinedSignal = AbortSignal.any([signal, job.controller.signal])
    combinedSignal.throwIfAborted()
    this.#jobs.add(job)
    try {
      if (value.action === 'preview') {
        const preview = await this.provider.preview(value.id!, value.text!, combinedSignal)
        combinedSignal.throwIfAborted(); return { success: true, preview }
      }
      const fonts = await this.provider.list(combinedSignal); combinedSignal.throwIfAborted()
      if (value.action === 'list') return { success: true, fonts }
      const file = fonts.find(font => font.id === value.id)?.filePath
      if (!file || !path.isAbsolute(file) || !(await fs.stat(file)).isFile()) throw new Error('Font has no locatable local file; rescan and retry')
      combinedSignal.throwIfAborted(); this.reveal(file)
      return { success: true, revealRequested: true }
    } catch (failure) {
      if (failure instanceof ZToolsError) throw failure
      if (job.controller.signal.aborted) {
        throw job.controller.signal.reason instanceof ZToolsError
          ? job.controller.signal.reason
          : this.#stopped
            ? createStoppingError()
            : createCancelledError()
      }
      throw failure
    } finally { this.#jobs.delete(job) }
  }
}
