/** 主进程与文字识别子进程之间的消息格式，以及 PP-OCRv5 模型清单（两边共用） */
import manifest from './paddle-ocr-model.json'
import type { OcrWorkerImageRequest } from './ocr-worker-engine.js'

export interface PaddleOcrModelFile {
  name: string
  sha256: string
  size: number
  upstreamUrl: string
}

/**
 * PP-OCRv5 Mobile（Apache-2.0，ONNX 转换来自 RapidOCR）：
 * 清单在 paddle-ocr-model.json（上传 CDN 的脚本 scripts/publish-ocr-model.mjs 与开发脚本 fetch-ocr-models.mjs 读同一份）；
 * 校验值固定，换模型必须换 id（目录名），避免误用旧模型。
 * 下载优先走官方 CDN（cdn.ztools.cn/models/pp-ocrv5-mobile/），失败时按文件回退至各自的 upstreamUrl。
 */
export const PADDLE_OCR_MODEL: Readonly<{
  id: string
  label: string
  files: readonly PaddleOcrModelFile[]
  sources: readonly string[]
}> = Object.freeze({
  ...manifest,
  files: Object.freeze(manifest.files.map(file => Object.freeze({ ...file }))),
  sources: Object.freeze([...manifest.sources])
})

export const PADDLE_OCR_MODEL_TOTAL_BYTES = PADDLE_OCR_MODEL.files.reduce((sum, file) => sum + file.size, 0)

/** 模型目录里的文件：PP-OCRv5 移动版检测、识别模型与字符字典 */
export const PADDLE_OCR_MODEL_FILES = Object.freeze({
  detection: 'ch_PP-OCRv5_mobile_det.onnx',
  recognition: 'ch_PP-OCRv5_rec_mobile_infer.onnx',
  dictionary: 'ppocrv5_dict.txt'
})

export type PaddleOcrWorkerRequest = OcrWorkerImageRequest

export type PaddleOcrWorkerResponse =
  | { id: number; ok: true; lines: string[] }
  | { id: number; ok: false; error: string }
