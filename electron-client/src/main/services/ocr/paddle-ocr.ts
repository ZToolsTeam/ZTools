/**
 * 本机文字识别（PP-OCRv5）：模型按需下载管理、模型检查、图片解码与子进程入口。
 * 子进程的启动、排队、超时与暂停见 ocr-worker-engine.ts；模型未就绪或连续失败时调用方无缝回退系统 WinRT OCR。
 */
import fs from 'node:fs'
import path from 'node:path'
import { errorCodes, ZToolsError } from '../../../contracts/errors.js'
import type { FormulaModelStore } from './formula-model-store.js'
import { OcrWorkerEngine, wrapUtilityProcess, type BgraImage, type OcrWorkerEngineOptions, type UtilityProcessLike } from './ocr-worker-engine.js'
import { PADDLE_OCR_MODEL_FILES } from './paddle-ocr-protocol.js'

export type { OcrWorkerProcess } from './ocr-worker-engine.js'

/** 后台下载失败后的默认退避冷却时长（10 分钟），避免纯离线机器每次 OCR 都重复请求网络 */
export const DEFAULT_OCR_DOWNLOAD_RETRY_COOLDOWN_MS = 10 * 60 * 1000

/** 识别图片文件，返回按阅读顺序排好的文字行 */
export interface LocalOcrPort {
  /** 同步检查模型目录是否已就绪，供 info 动态回报引擎名称以及识别前决定是否回退系统 OCR（缺省视为已就绪以兼容旧替身） */
  isReady?(): boolean
  /** 模型未就绪时非阻塞触发后台下载（内置失败退避冷却），不阻塞当前识别 */
  triggerBackgroundDownload?(): void
  recognizeImage(imagePath: string, signal?: AbortSignal): Promise<string[]>
  /** 宿主退出时结束识别进程并取消进行中的模型下载 */
  stop(): void
}

export type PaddleOcrEngineOptions = Omit<OcrWorkerEngineOptions<string[]>, 'label' | 'parseResult'>

/** 文字识别子进程：成功响应带按阅读顺序排好的文字行 */
export class PaddleOcrEngine extends OcrWorkerEngine<string[]> {
  constructor(options: PaddleOcrEngineOptions) {
    super({
      ...options,
      label: 'Text OCR',
      parseResult: response => Array.isArray(response.lines) && response.lines.every(line => typeof line === 'string')
        ? response.lines as string[]
        : undefined
    })
  }
}

/** 解码后的像素超过这个数先缩小，避免几十 MB 的位图在进程间复制 */
const MAX_DECODED_PIXELS = 25_000_000

/** 模型文件齐全才启用本机识别；缺文件时调用方改用系统识别 */
export function paddleOcrModelsPresent(modelDirectory: string): boolean {
  return Object.values(PADDLE_OCR_MODEL_FILES).every(name => {
    try { return fs.statSync(path.join(modelDirectory, name)).isFile() } catch { return false }
  })
}

/** 模型目录：开发时在 out/ocr-models（由 npm run fetch:ocr-models 手动拉取），打包版优先走 FormulaModelStore 按需下载 */
export function paddleOcrModelDirectory(isPackaged: boolean, resourcesPath: string): string {
  return isPackaged ? path.join(resourcesPath, 'ocr') : path.resolve(__dirname, '../../../ocr-models')
}

/** Electron nativeImage 的最小接口（便于测试替换） */
export interface DecodableImage {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(options: { width: number; height: number; quality: 'best' }): DecodableImage
  toBitmap(): Buffer
}

/** 读取图片为 BGRA 像素；无法解码（格式不支持、文件损坏）时返回 undefined */
export function decodeImage(image: DecodableImage): BgraImage | undefined {
  if (image.isEmpty()) return undefined
  let current = image
  let { width, height } = current.getSize()
  if (width * height > MAX_DECODED_PIXELS) {
    const ratio = Math.sqrt(MAX_DECODED_PIXELS / (width * height))
    current = current.resize({ width: Math.max(1, Math.floor(width * ratio)), height: Math.max(1, Math.floor(height * ratio)), quality: 'best' })
    ;({ width, height } = current.getSize())
  }
  const data = current.toBitmap()
  if (width < 1 || height < 1 || data.length !== width * height * 4) return undefined
  return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, data.length) }
}

export interface CreateLocalOcrStoreDependencies {
  /** 按需下载模型存储（存放于 <dataRoot>/Models/pp-ocrv5-mobile） */
  store: FormulaModelStore
  /** 开发态可选预置模型目录（如 out/ocr-models）：已存在时直接复用 */
  modelDirectory?: string
  createImageFromPath(imagePath: string): DecodableImage
  forkUtilityProcess(modulePath: string, args: string[], options: { serviceName: string }): UtilityProcessLike
  /** 下载失败后的退避冷却时间（毫秒，默认 10 分钟） */
  downloadRetryCooldownMs?: number
  /** 当前时间戳获取函数（便于测试注入虚拟时钟） */
  now?: () => number
}

export interface CreateLocalOcrDirectoryDependencies {
  /** 纯目录模式：直接加载已有模型目录（开发态或单元测试） */
  modelDirectory: string
  store?: undefined
  createImageFromPath(imagePath: string): DecodableImage
  forkUtilityProcess(modulePath: string, args: string[], options: { serviceName: string }): UtilityProcessLike
}

export type CreateLocalOcrDependencies = CreateLocalOcrStoreDependencies | CreateLocalOcrDirectoryDependencies

export type ManagedLocalOcrPort = LocalOcrPort & { isReady(): boolean }

export function createLocalOcr(dependencies: CreateLocalOcrStoreDependencies): ManagedLocalOcrPort
export function createLocalOcr(dependencies: CreateLocalOcrDirectoryDependencies): ManagedLocalOcrPort | undefined
export function createLocalOcr(dependencies: CreateLocalOcrDependencies): ManagedLocalOcrPort | undefined
/**
 * Windows 本机识别：
 * - 注入 store 模式（生产主路径）：模型未就绪时非阻塞后台按需下载（带失败退避冷却），当前识别由调用方无缝回退系统 WinRT OCR；
 *   下载就绪后下次识别自动启用 PP-OCRv5 子进程；若运行中模型文件被删（ENOENT）自动失效并允许回退。
 * - 纯 modelDirectory 模式（开发态/测试兼容）：模型文件不齐时返回 undefined。
 */
export function createLocalOcr(dependencies: CreateLocalOcrDependencies): ManagedLocalOcrPort | undefined {
  if (!dependencies.store) {
    const fixedDirectory = dependencies.modelDirectory
    if (!paddleOcrModelsPresent(fixedDirectory)) {
      console.warn(`[PaddleOcr] OCR model files are incomplete; falling back to system OCR: ${fixedDirectory}`)
      return undefined
    }
    const engine = new PaddleOcrEngine({
      spawnWorker: () => wrapUtilityProcess(
        dependencies.forkUtilityProcess(path.join(__dirname, 'paddle-ocr-worker.js'), [fixedDirectory], { serviceName: 'ztools-ocr' }))
    })
    return {
      isReady: () => paddleOcrModelsPresent(fixedDirectory),
      async recognizeImage(imagePath, signal) {
        const image = decodeImage(dependencies.createImageFromPath(imagePath))
        if (!image) throw new ZToolsError(errorCodes.fileError, 'Unable to read image; ensure the file is intact and in a supported format')
        return engine.recognize(image, signal)
      },
      stop: () => engine.stop()
    }
  }

  const { store } = dependencies
  const fallbackDirectory = dependencies.modelDirectory
  const cooldownMs = dependencies.downloadRetryCooldownMs ?? DEFAULT_OCR_DOWNLOAD_RETRY_COOLDOWN_MS
  const now = dependencies.now ?? Date.now
  let stopped = false
  let downloading = false
  let nextRetryAt = 0
  let activeModelDirectory = ''

  const resolveReadyDirectory = (): string | undefined => {
    if (store.isReadySync()) return store.directory
    if (fallbackDirectory && paddleOcrModelsPresent(fallbackDirectory)) return fallbackDirectory
    return undefined
  }

  const engine = new PaddleOcrEngine({
    spawnWorker: () => {
      const targetDirectory = activeModelDirectory || resolveReadyDirectory() || store.directory
      return wrapUtilityProcess(
        dependencies.forkUtilityProcess(path.join(__dirname, 'paddle-ocr-worker.js'), [targetDirectory], { serviceName: 'ztools-ocr' }))
    }
  })

  const triggerBackgroundDownload = (): void => {
    if (stopped || downloading || resolveReadyDirectory() !== undefined) return
    if (now() < nextRetryAt) return
    downloading = true
    void store.download().then(async () => {
      await store.settled()
      if (stopped) return
      const finalStatus = await store.status()
      if (finalStatus.state === 'failed') {
        nextRetryAt = now() + cooldownMs
        console.warn(`[PaddleOcr] 模型后台下载失败，${Math.round(cooldownMs / 1000)} 秒内不再重复拉起: ${finalStatus.error}`)
      } else if (finalStatus.state === 'ready') {
        nextRetryAt = 0
      }
    }).catch((error: unknown) => {
      if (stopped) return
      nextRetryAt = now() + cooldownMs
      console.warn('[PaddleOcr] 模型后台下载异常:', error instanceof Error ? error.message : String(error))
    }).finally(() => {
      downloading = false
    })
  }

  return {
    isReady: () => resolveReadyDirectory() !== undefined,
    triggerBackgroundDownload,
    async recognizeImage(imagePath, signal) {
      const readyDir = resolveReadyDirectory()
      if (!readyDir) {
        triggerBackgroundDownload()
        throw new ZToolsError(errorCodes.serviceUnavailable, 'PP-OCRv5 model is not ready yet')
      }
      const image = decodeImage(dependencies.createImageFromPath(imagePath))
      if (!image) throw new ZToolsError(errorCodes.fileError, 'Unable to read image; ensure the file is intact and in a supported format')
      if (activeModelDirectory && activeModelDirectory !== readyDir) {
        engine.stop()
      }
      activeModelDirectory = readyDir
      try {
        return await engine.recognize(image, signal)
      } catch (error) {
        // 子进程读不到模型文件（运行中被手动删除或清理）：失效标记、关闭旧子进程，并允许上层回退系统 OCR
        if (error instanceof Error && /ENOENT|no such file/i.test(error.message)) {
          engine.stop()
          if (readyDir === store.directory) {
            store.invalidate()
            triggerBackgroundDownload()
          }
          throw new ZToolsError(errorCodes.fileError, 'PP-OCRv5 model files are missing')
        }
        throw error
      }
    },
    stop: () => {
      stopped = true
      store.stop()
      engine.stop()
    }
  }
}
