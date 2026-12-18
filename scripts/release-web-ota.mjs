#!/usr/bin/env node
/**
 * ZTools 前端渲染层热更新（Renderer OTA）构建、离线 Ed25519 签名与清单生成脚本
 *
 * 用法：
 *   node scripts/release-web-ota.mjs --generate-keypair --out-dir <dir>
 *   node scripts/release-web-ota.mjs --dry-run --min-app 1.3.1.0 --private-key-file <pem>
 *   node scripts/release-web-ota.mjs --rollback --manifest <latest.json> --revoke 1.3.1.2
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { execFileSync, execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const DEFAULT_DIST_DIR = path.join(REPO_ROOT, 'frontend', 'dist')
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'release-web-ota')
const DEFAULT_CDN_BASE = 'https://cdn.ztools.cn/client-v2/web'
const FOUR_PART_VERSION = /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){3}$/
const SIGNATURE_DOMAIN = 'ztools-web-ota-v1'

export function buildWebOtaSignPayload(input) {
  const normalizedSha256 = String(input.sha256).trim().toLowerCase().replace(/^sha256:/, '')
  const maxApp = typeof input.maxAppVersion === 'string' ? input.maxAppVersion.trim() : ''
  return [
    SIGNATURE_DOMAIN,
    `version=${String(input.version).trim()}`,
    `minAppVersion=${String(input.minAppVersion).trim()}`,
    `maxAppVersion=${maxApp}`,
    `sha256=${normalizedSha256}`,
    `size=${String(input.fileSize)}`,
    `publishedAt=${String(input.publishedAt).trim()}`
  ].join('\n')
}

export function signWebOtaManifestPayload(input, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem)
  return sign(null, Buffer.from(buildWebOtaSignPayload(input), 'utf8'), key).toString('base64')
}

export function verifyWebOtaManifestSignature(input, signatureBase64, publicKeyPem) {
  const key = createPublicKey(publicKeyPem)
  return verify(null, Buffer.from(buildWebOtaSignPayload(input), 'utf8'), key, Buffer.from(signatureBase64, 'base64'))
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

function zipDirectoryWithoutMaps(distDir, outputZip) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'ztools-web-ota-'))
  let skippedMaps = 0
  try {
    fs.cpSync(distDir, staging, {
      recursive: true,
      filter: (src) => {
        if (/\.map$/i.test(src) && fs.statSync(src).isFile()) {
          skippedMaps += 1
          return false
        }
        return true
      }
    })
    fs.mkdirSync(path.dirname(outputZip), { recursive: true })
    if (fs.existsSync(outputZip)) fs.unlinkSync(outputZip)
    if (process.platform === 'win32') {
      execFileSync('tar.exe', ['-a', '-cf', outputZip, '-C', staging, '--', ...fs.readdirSync(staging)], {
        stdio: 'pipe',
        windowsHide: true
      })
    } else {
      execSync(`cd "${staging}" && zip -rq "${outputZip}" .`, { stdio: 'pipe' })
    }
    return { skippedMaps }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

export function buildWebOtaReleaseArtifacts(options) {
  const distDir = path.resolve(options.distDir ?? DEFAULT_DIST_DIR)
  const outDir = path.resolve(options.outDir ?? DEFAULT_OUT_DIR)
  const cdnBase = (options.cdnBase ?? DEFAULT_CDN_BASE).replace(/\/+$/, '')
  const minAppVersion = options.minAppVersion
  const maxAppVersion = options.maxAppVersion ?? null
  const urgency = options.urgency === 'urgent' ? 'urgent' : 'normal'
  const rolloutPercent = Number.isInteger(options.rolloutPercent) ? options.rolloutPercent : 100
  const changelog = options.changelog ?? ''

  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error(`Missing index.html in dist directory: ${distDir}`)
  }
  const versionFile = path.join(distDir, 'version.json')
  if (!fs.existsSync(versionFile)) {
    throw new Error(`Missing version.json in dist directory: ${distDir}`)
  }
  const versionJson = JSON.parse(fs.readFileSync(versionFile, 'utf8').replace(/^\uFEFF/, ''))
  const version = options.version ?? versionJson.version
  if (!FOUR_PART_VERSION.test(version)) {
    throw new Error(`Web OTA version must be 4-part numeric version (got: ${version})`)
  }
  if (!FOUR_PART_VERSION.test(minAppVersion)) {
    throw new Error(`minAppVersion must be 4-part numeric version (got: ${minAppVersion})`)
  }
  if (maxAppVersion !== null && !FOUR_PART_VERSION.test(maxAppVersion)) {
    throw new Error(`maxAppVersion must be 4-part numeric version (got: ${maxAppVersion})`)
  }
  if (rolloutPercent < 0 || rolloutPercent > 100) {
    throw new Error(`rolloutPercent must be 0..100 (got: ${rolloutPercent})`)
  }

  const fileName = `ztools-web-${version}.zip`
  const versionOutDir = path.join(outDir, version)
  const zipPath = path.join(versionOutDir, fileName)
  const { skippedMaps } = zipDirectoryWithoutMaps(distDir, zipPath)

  const size = fs.statSync(zipPath).size
  const sha256 = sha256File(zipPath)
  const publishedAt = options.publishedAt ?? new Date().toISOString()

  const privateKeyPem = options.privateKeyPem?.trim()
  if (!privateKeyPem) {
    throw new Error('Ed25519 private key is required (use --private-key-file or ZTOOLS_WEB_OTA_PRIVATE_KEY)')
  }
  const signInput = { version, minAppVersion, maxAppVersion, sha256, fileSize: size, publishedAt }
  const signature = signWebOtaManifestPayload(signInput, privateKeyPem)
  const derivedPublicKeyPem = createPublicKey(createPrivateKey(privateKeyPem))
    .export({ type: 'spki', format: 'pem' })
    .toString()
  if (!verifyWebOtaManifestSignature(signInput, signature, derivedPublicKeyPem)) {
    throw new Error('Self-verification of Ed25519 signature failed')
  }

  const manifest = {
    schemaVersion: 1,
    version,
    minAppVersion,
    maxAppVersion,
    urgency,
    url: `${cdnBase}/${version}/${fileName}`,
    sha256,
    size,
    signature,
    publishedAt,
    rolloutPercent,
    killSwitch: false,
    revokedVersions: [],
    changelog
  }

  const manifestPath = path.join(outDir, 'latest.json')
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return { zipPath, manifestPath, manifest, skippedMaps, publicKeyPem: derivedPublicKeyPem }
}

function parseCliArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--generate-keypair') args.generateKeypair = true
    else if (token === '--dry-run') args.dryRun = true
    else if (token === '--rollback') args.rollback = true
    else if (token === '--kill-switch') args.killSwitch = true
    else if (token === '--dist-dir') args.distDir = argv[++i]
    else if (token === '--out-dir') args.outDir = argv[++i]
    else if (token === '--cdn-base') args.cdnBase = argv[++i]
    else if (token === '--min-app') args.minAppVersion = argv[++i]
    else if (token === '--max-app') args.maxAppVersion = argv[++i]
    else if (token === '--version') args.version = argv[++i]
    else if (token === '--urgency') args.urgency = argv[++i]
    else if (token === '--rollout') args.rolloutPercent = Number.parseInt(argv[++i], 10)
    else if (token === '--private-key-file') args.privateKeyFile = argv[++i]
    else if (token === '--manifest') args.manifest = argv[++i]
    else if (token === '--revoke') args.revoke = argv[++i]
    else if (token === '--changelog') args.changelog = argv[++i]
  }
  return args
}

function main() {
  const args = parseCliArgs(process.argv.slice(2))
  if (args.generateKeypair) {
    const outDir = path.resolve(args.outDir ?? DEFAULT_OUT_DIR)
    fs.mkdirSync(outDir, { recursive: true })
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    const pubPath = path.join(outDir, 'web-ota-public.pem')
    const privPath = path.join(outDir, 'web-ota-private.pem')
    fs.writeFileSync(pubPath, publicKey, { encoding: 'utf8', mode: 0o644 })
    fs.writeFileSync(privPath, privateKey, { encoding: 'utf8', mode: 0o600 })
    console.log(`Generated Ed25519 keypair:\n  Public:  ${pubPath}\n  Private: ${privPath} (DO NOT COMMIT)`)
    return
  }

  if (args.rollback) {
    const manifestPath = path.resolve(args.manifest ?? path.join(DEFAULT_OUT_DIR, 'latest.json'))
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (args.killSwitch) manifest.killSwitch = true
    if (args.revoke) {
      if (!FOUR_PART_VERSION.test(args.revoke)) throw new Error(`Invalid revoke version: ${args.revoke}`)
      const set = new Set(Array.isArray(manifest.revokedVersions) ? manifest.revokedVersions : [])
      set.add(args.revoke)
      manifest.revokedVersions = [...set]
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    console.log(`Updated rollback manifest: ${manifestPath} (killSwitch=${manifest.killSwitch}, revoked=${manifest.revokedVersions.join(',')})`)
    return
  }

  const privateKeyPem = args.privateKeyFile
    ? fs.readFileSync(path.resolve(args.privateKeyFile), 'utf8')
    : process.env.ZTOOLS_WEB_OTA_PRIVATE_KEY
  const result = buildWebOtaReleaseArtifacts({
    distDir: args.distDir,
    outDir: args.outDir,
    cdnBase: args.cdnBase,
    version: args.version,
    minAppVersion: args.minAppVersion,
    maxAppVersion: args.maxAppVersion,
    urgency: args.urgency,
    rolloutPercent: args.rolloutPercent,
    changelog: args.changelog,
    privateKeyPem
  })
  console.log(`Web OTA package built & Ed25519 verified:`)
  console.log(`  Version:  ${result.manifest.version}`)
  console.log(`  ZIP:      ${result.zipPath} (${(result.manifest.size / 1024 / 1024).toFixed(2)} MB, skipped .map: ${result.skippedMaps})`)
  console.log(`  SHA-256:  ${result.manifest.sha256}`)
  console.log(`  Manifest: ${result.manifestPath}`)
  if (args.dryRun) {
    console.log('  Mode:     dry-run (no remote upload performed)')
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
