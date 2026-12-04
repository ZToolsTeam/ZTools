import { dialog, type BrowserWindow } from 'electron'
import fs from 'node:fs/promises'
import type { CallerIdentity } from '../../contracts/capabilities.js'
import type { DialogFiltersInput } from '../../contracts/dialog-filters.js'
import { errorCodes, ZToolsError } from '../../contracts/errors.js'
import { t } from '../i18n/index.js'
import type { ReferenceDialogProvider } from '../services/path-reference-dialogs.js'
interface DialogDependencies {
  open?: (window: BrowserWindow, options: Electron.OpenDialogOptions) => Promise<Electron.OpenDialogReturnValue>
  save?: (window: BrowserWindow, options: Electron.SaveDialogOptions) => Promise<Electron.SaveDialogReturnValue>
  inspect?: (selectedPath: string) => Promise<{ isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean }>
}

/** Reuse WindowService's existing trusted window/filter/property policies at the native UI boundary. */
export function createElectronReferenceDialogProvider(resolveWindow: (caller: CallerIdentity) => BrowserWindow,
  parseFilters: (value?: DialogFiltersInput) => Electron.FileFilter[] | undefined,
  normalizeProperties: (value?: string[]) => NonNullable<Electron.OpenDialogOptions['properties']>, dependencies: DialogDependencies = {}): ReferenceDialogProvider {
  return {
    async select(mode, options, caller) {
      const window = resolveWindow(caller)
      const access = mode === 'save'
        ? t('dialog.reference.access.write')
        : mode === 'folder' && options.access === 'read-write'
          ? t('dialog.reference.access.readWrite')
          : t('dialog.reference.access.readOnly')
      const baseTitle = options.title ?? (
        mode === 'save'
          ? t('dialog.reference.defaultTitle.save')
          : mode === 'folder'
            ? t('dialog.reference.defaultTitle.folder')
            : t('dialog.reference.defaultTitle.file')
      )
      const title = t('dialog.reference.titleWithAccess', { title: baseTitle, access })
      const filters = parseFilters(options.filters)
      if (mode === 'save') {
        const result = await (dependencies.save ?? ((target, params) => dialog.showSaveDialog(target, params)))(window, { title, ...(filters ? { filters } : {}),
          ...(options.defaultName ? { defaultPath: options.defaultName } : {}) })
        if (result.canceled || window.isDestroyed()) return { canceled: true, selections: [] }
        if (!result.filePath) {
          throw new ZToolsError(errorCodes.fileError, t('dialog.reference.error.saveNoTarget'), {
            i18nKey: 'dialog.reference.error.saveNoTarget'
          })
        }
        return { canceled: false, selections: [{ absolutePath: result.filePath, kind: 'save' }] }
      }
      const result = await (dependencies.open ?? ((target, params) => dialog.showOpenDialog(target, params)))(window, { title, ...(filters ? { filters } : {}),
        properties: mode === 'folder' ? ['openDirectory'] : normalizeProperties(options.properties ? [...options.properties] : undefined) })
      if (result.canceled || window.isDestroyed()) return { canceled: true, selections: [] }
      if (!result.filePaths.length || result.filePaths.length > 64) {
        throw new ZToolsError(errorCodes.fileError, t('dialog.reference.error.invalidSelectionCount'), {
          i18nKey: 'dialog.reference.error.invalidSelectionCount'
        })
      }
      const selections: { absolutePath: string; kind: 'file' | 'directory' }[] = []
      for (const selected of result.filePaths) {
        // Classification only; authorization and I/O are still performed by the native pinned object bridge.
        const metadata = await (dependencies.inspect ?? (selectedPath => fs.lstat(selectedPath)))(selected).catch(() => {
          throw new ZToolsError(errorCodes.fileError, t('dialog.reference.error.cannotInspectTarget'), {
            i18nKey: 'dialog.reference.error.cannotInspectTarget'
          })
        })
        if (metadata.isSymbolicLink() || (!metadata.isFile() && !metadata.isDirectory())) {
          throw new ZToolsError(errorCodes.permissionDenied, t('dialog.reference.error.symlinkOrSpecialForbidden'), {
            i18nKey: 'dialog.reference.error.symlinkOrSpecialForbidden'
          })
        }
        selections.push({ absolutePath: selected, kind: metadata.isDirectory() ? 'directory' : 'file' })
      }
      if (window.isDestroyed()) return { canceled: true, selections: [] }
      return { canceled: false, selections }
    }
  }
}
