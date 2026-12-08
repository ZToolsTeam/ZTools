import { WindowsFileClipboardAdapter } from './file-clipboard.js'
import { WindowsScreenCaptureFallback } from './screen-capture-fallback.js'
import {
  captureWindowsDisplaySnapshots,
  type NativeCaptureImageLike
} from './native-screen-capture.js'
import {
  createElectronScreenAdapter,
  type ElectronScreenClipboardApi
} from '../common/electron-screen-adapter.js'
import type { ScreenClipboardAdapters } from '../screen-clipboard.js'
import type { ScreenRectangle } from '../../services/screen-service.js'

export interface WindowsScreenClipboardOptions {
  readonly enableNativeColorCapture?: boolean
  readonly resolveHelperPath?: () => string | undefined
}

export function createWindowsScreenClipboardAdapters(
  electron: ElectronScreenClipboardApi,
  options: WindowsScreenClipboardOptions = {}
): ScreenClipboardAdapters {
  const baseScreen = createElectronScreenAdapter(electron)
  const useNativeCapture =
    options.enableNativeColorCapture !== false &&
    typeof electron.nativeImage.createFromBuffer === 'function'

  const screen = useNativeCapture
    ? {
        ...baseScreen,
        async getSources(thumbnailSize: { width: number; height: number }) {
          try {
            const createFromBuffer = electron.nativeImage.createFromBuffer!
            const snapshots = await captureWindowsDisplaySnapshots({
              ...(options.resolveHelperPath ? { resolveHelperPath: options.resolveHelperPath } : {}),
              getAllDisplays: () => electron.screen.getAllDisplays(),
              screenToDipRect: (physicalRect: ScreenRectangle) =>
                typeof electron.screen.screenToDipRect === 'function'
                  ? electron.screen.screenToDipRect(null, physicalRect)
                  : physicalRect,
              createNativeImage: (buf: Buffer) => createFromBuffer(buf) as unknown as NativeCaptureImageLike
            })
            if (snapshots && snapshots.length > 0) {
              return snapshots.map(snap => ({
                displayId: String(snap.displayId),
                image: snap.image
              }))
            }
          } catch (err) {
            console.warn(
              '[WindowsScreenAdapter] 原生色彩抓屏失败，回退至 desktopCapturer:',
              err instanceof Error ? err.message : String(err)
            )
          }
          return baseScreen.getSources(thumbnailSize)
        }
      }
    : baseScreen

  return {
    screen,
    screenCaptureFallback: new WindowsScreenCaptureFallback(),
    fileClipboard: new WindowsFileClipboardAdapter()
  }
}
