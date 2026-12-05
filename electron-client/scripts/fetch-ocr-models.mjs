/**
 * 下载 Windows 本机文字识别用的 PP-OCRv5 模型到 out/ocr-models（供开发与测试手动拉取；已存在且校验通过则跳过）。
 * 清单唯一真源为 src/main/services/ocr/paddle-ocr-model.json（与客户端按需下载和 CDN 发布脚本共用）；
 * 优先从官方 CDN 拉取，失败时回退到各文件 upstreamUrl，严格校验字节数与 SHA-256。
 * 用法：node scripts/fetch-ocr-models.mjs [目标目录]
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_OCR_MODEL_DIRECTORY = path.join(root, 'out', 'ocr-models')

const MANIFEST_PATH = path.join(root, 'src', 'main', 'services', 'ocr', 'paddle-ocr-model.json')
export const PADDLE_OCR_MODEL = Object.freeze(JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')))

/** 文件清单与 src/main/services/ocr/paddle-ocr-model.json 保持唯一真源一致 */
export const OCR_MODEL_FILES = Object.freeze(
  PADDLE_OCR_MODEL.files.map(file => Object.freeze({
    name: file.name,
    url: file.upstreamUrl,
    sha256: file.sha256,
    size: file.size
  }))
)

const NOTICE = `PP-OCRv5 文字识别模型
来源：PaddleOCR（https://github.com/PaddlePaddle/PaddleOCR），Apache License 2.0
ONNX 转换：RapidOCR（https://github.com/RapidAI/RapidOCR），Apache License 2.0
许可证全文：https://www.apache.org/licenses/LICENSE-2.0
`

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function isValid(file, expected) {
  try {
    const stat = fs.statSync(file)
    return stat.isFile() && stat.size === expected.size && sha256(file) === expected.sha256
  } catch {
    return false
  }
}

async function downloadFromCandidates(candidates, target, expected) {
  const errors = []
  for (const url of candidates) {
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length !== expected.size) throw new Error(`大小不符（期望 ${expected.size}，实际 ${bytes.length}）`)
      const actual = createHash('sha256').update(bytes).digest('hex')
      if (actual !== expected.sha256) throw new Error(`校验不一致（期望 ${expected.sha256}，实际 ${actual}）`)
      const temporary = `${target}.download`
      fs.writeFileSync(temporary, bytes)
      fs.renameSync(temporary, target)
      return
    } catch (error) {
      errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`下载 ${expected.name} 失败：\n  ${errors.join('\n  ')}`)
}

/** 确保模型齐全且校验通过，返回模型目录 */
export async function ensureOcrModels(directory = DEFAULT_OCR_MODEL_DIRECTORY) {
  fs.mkdirSync(directory, { recursive: true })
  const sources = Array.isArray(PADDLE_OCR_MODEL.sources) ? PADDLE_OCR_MODEL.sources : []
  for (const file of OCR_MODEL_FILES) {
    const target = path.join(directory, file.name)
    if (isValid(target, file)) continue
    console.log(`下载 ${file.name} …`)
    const candidates = [...sources.map(source => source + file.name), file.url].filter(Boolean)
    await downloadFromCandidates(candidates, target, file)
  }
  fs.writeFileSync(path.join(directory, 'NOTICE.txt'), NOTICE)
  return directory
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const directory = await ensureOcrModels(process.argv[2] ? path.resolve(process.argv[2]) : undefined)
  console.log(`文字识别模型已就绪：${directory}`)
}
