import { createPublicKey, createPrivateKey, sign, verify } from 'node:crypto'

export const WEB_OTA_SIGNATURE_DOMAIN = 'ztools-web-ota-v1'

export interface WebOtaSignaturePayload {
  version: string
  minAppVersion: string
  maxAppVersion?: string | null
  sha256: string
  fileSize: number
  publishedAt: string
}

/**
 * 构造确定性的规范化待签名载荷（发布脚本与客户端共用同一格式，防止字段重排或拼串歧义）。
 */
export function buildWebOtaSignPayload(input: WebOtaSignaturePayload): string {
  const normalizedSha256 = input.sha256.trim().toLowerCase().replace(/^sha256:/, '')
  const maxApp = typeof input.maxAppVersion === 'string' ? input.maxAppVersion.trim() : ''
  return [
    WEB_OTA_SIGNATURE_DOMAIN,
    `version=${input.version.trim()}`,
    `minAppVersion=${input.minAppVersion.trim()}`,
    `maxAppVersion=${maxApp}`,
    `sha256=${normalizedSha256}`,
    `size=${String(input.fileSize)}`,
    `publishedAt=${input.publishedAt.trim()}`
  ].join('\n')
}

/** 使用 Ed25519 私钥对热更包清单载荷签名（供测试与发布工具链使用） */
export function signWebOtaPayload(input: WebOtaSignaturePayload, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem)
  const payload = Buffer.from(buildWebOtaSignPayload(input), 'utf8')
  return sign(null, payload, key).toString('base64')
}

/**
 * 使用内置 Ed25519 公钥校验热更包签名（Fail-Closed：公钥无效、签名非法或验签失败一律返回 false）。
 */
export function verifyWebOtaSignature(
  input: WebOtaSignaturePayload,
  signatureBase64: string,
  publicKeyPem: string
): boolean {
  if (typeof signatureBase64 !== 'string' || signatureBase64.trim() === '') return false
  if (typeof publicKeyPem !== 'string' || publicKeyPem.trim() === '') return false
  try {
    const sigBuffer = Buffer.from(signatureBase64.trim(), 'base64')
    // Ed25519 签名长度固定为 64 字节
    if (sigBuffer.length !== 64) return false
    const key = createPublicKey(publicKeyPem)
    const payload = Buffer.from(buildWebOtaSignPayload(input), 'utf8')
    return verify(null, payload, key, sigBuffer)
  } catch {
    return false
  }
}
