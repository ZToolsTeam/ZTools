const coloredIconCache = new Map()

const FALLBACK_BADGE_PALETTE = [
  ['#2563EB', '#60A5FA'],
  ['#0891B2', '#67E8F9'],
  ['#0D9488', '#5EEAD4'],
  ['#16A34A', '#4ADE80'],
  ['#4F46E5', '#A5B4FC'],
  ['#7C3AED', '#C4B5FD'],
  ['#9333EA', '#D8B4FE'],
  ['#DB2777', '#F9A8D4'],
  ['#EA580C', '#FB923C'],
  ['#B45309', '#FCD34D'],
  ['#475569', '#94A3B8'],
  ['#0284C7', '#7DD3FC']
]

const WORD_EXTS = new Set(['doc', 'docx', 'docm', 'dot', 'dotx', 'dotm', 'rtf', 'wps', 'wpt', 'odt', 'pages'])
const EXCEL_EXTS = new Set(['xls', 'xlsx', 'xlsm', 'xlsb', 'xlt', 'xltx', 'csv', 'tsv', 'et', 'ett', 'ods', 'numbers'])
const PPT_EXTS = new Set(['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'pot', 'potx', 'dps', 'dpt', 'odp', 'key'])
const MD_EXTS = new Set(['md', 'markdown', 'mdx', 'rst', 'org', 'tex', 'latex', 'adoc'])
const TXT_EXTS = new Set(['txt', 'nfo', 'readme', 'license'])
const CFG_EXTS = new Set(['log', 'ini', 'conf', 'cfg', 'env', 'properties', 'toml', 'yaml', 'yml', 'editorconfig', 'gitignore', 'gitattributes', 'dockerignore', 'lock'])
const EBOOK_EXTS = new Set(['epub', 'mobi', 'azw', 'azw3', 'fb2', 'djvu', 'chm', 'cbr', 'cbz'])
const SHORTCUT_EXTS = new Set(['lnk', 'url', 'desktop', 'webloc'])
const DB_EXTS = new Set(['sql', 'db', 'sqlite', 'sqlite3', 'mdb', 'accdb', 'dbf', 'duck', 'duckdb', 'rdb', 'bak'])
const ISO_EXTS = new Set(['iso', 'img', 'bin', 'cue', 'nrg', 'vhd', 'vhdx', 'vmdk', 'vdi', 'qcow2', 'dmg'])
const INSTALLER_EXTS = new Set(['msi', 'msix', 'appx', 'appxbundle', 'pkg', 'deb', 'rpm', 'appimage'])
const APK_EXTS = new Set(['apk', 'xapk', 'aab', 'ipa'])
const LIB_EXTS = new Set(['dll', 'sys', 'drv', 'so', 'dylib', 'ocx'])
const FONT_EXTS = new Set(['ttf', 'otf', 'woff', 'woff2', 'eot', 'fon', 'ttc'])
const KEY_EXTS = new Set(['pem', 'crt', 'cer', 'key', 'pfx', 'p12', 'jks', 'keystore', 'pub', 'gpg', 'asc'])
const MODEL_3D_EXTS = new Set(['obj', 'fbx', 'gltf', 'glb', 'stl', 'ply', 'blend', '3ds', 'dae', 'dwg', 'dxf', 'step', 'stp', 'iges'])
const MIDI_EXTS = new Set(['mid', 'midi', 'kar', 'rmi'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'aac', 'ogg', 'oga', 'm4a', 'wma', 'ape', 'opus', 'aiff', 'aif', 'amr', 'alac', 'ac3', 'mka'])
const VIDEO_EXTS = new Set(['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'rmvb', 'rm', 'mpg', 'mpeg', '3gp', 'ts', 'm2ts', 'vob', 'ogv', 'asf', 'f4v', 'gifv'])
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'svg', 'bmp', 'ico', 'icns', 'tif', 'tiff', 'heic', 'heif', 'avif', 'raw', 'cr2', 'nef', 'arw', 'dng', 'tga', 'dds', 'exr', 'hdr'])
const DESIGN_EXTS = new Set(['psd', 'psb', 'ai', 'eps', 'sketch', 'fig', 'xd', 'cdr', 'xcf'])
const ARCHIVE_EXTS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'tbz2', 'xz', 'txz', 'zst', 'lz', 'lz4', 'lzh', 'cab', 'arj', 'cpio', 'jar', 'war', 'ear', 'crx', 'xpi', 'vsix'])
const CODE_EXTS = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte',
  'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less', 'styl',
  'json', 'jsonc', 'json5', 'xml', 'xsl', 'xsd',
  'py', 'pyw', 'pyi', 'java', 'kt', 'kts', 'scala', 'groovy',
  'c', 'h', 'cpp', 'hpp', 'cc', 'cxx', 'cs', 'fs', 'vb',
  'go', 'rs', 'rb', 'php', 'swift', 'm', 'mm', 'r', 'lua', 'pl', 'pm',
  'dart', 'zig', 'nim', 'ex', 'exs', 'erl', 'hs', 'clj', 'lisp', 'elm',
  'sol', 'wasm', 'proto', 'graphql', 'gql',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'psd1', 'bat', 'cmd', 'vbs', 'awk', 'sed', 'ipynb'
])

function makeSvgDataUrl(key, svgBody) {
  const cached = coloredIconCache.get(key)
  if (cached) return cached
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">${svgBody}</svg>`
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  coloredIconCache.set(key, url)
  return url
}

function makeDocBadgeIcon(key, bg, foldBg, label, fontSize = 9.5) {
  return makeSvgDataUrl(
    key,
    `<path d="M5 2.5h9l5 5v14a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 21.5v-17.5A1.5 1.5 0 0 1 5 2.5z" fill="${bg}"/>` +
      `<path d="M14 2.5v3.5a1.5 1.5 0 0 0 1.5 1.5H19l-5-5z" fill="${foldBg}"/>` +
      `<text x="11.5" y="18.2" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-weight="800" font-size="${fontSize}" fill="#FFFFFF">${label}</text>`
  )
}

function makeDynamicExtBadge(ext) {
  let hash = 0
  for (let i = 0; i < ext.length; i++) hash = (hash * 31 + ext.charCodeAt(i)) >>> 0
  const [bg, fold] = FALLBACK_BADGE_PALETTE[hash % FALLBACK_BADGE_PALETTE.length]
  const label = ext.toUpperCase()
  const fontSize = label.length <= 1 ? 11.2 : label.length === 2 ? 8.6 : label.length === 3 ? 7.2 : 5.8
  return makeDocBadgeIcon(`ext:${label}`, bg, fold, label, fontSize)
}

/**
 * 解析本地文件或文件夹的彩色语义 SVG 图标（与文件秒搜、下载管理统一）
 */
export function resolveColoredFileTypeIcon(fileNameOrPath, isDir = false) {
  if (isDir) {
    return makeSvgDataUrl(
      'folder',
      `<path d="M2.5 6.5A2 2 0 0 1 4.5 4.5h4.3a2 2 0 0 1 1.4.6L11.6 6.5H19.5a2 2 0 0 1 2 2v9.5a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2v-11.5z" fill="#F59E0B"/>` +
        `<rect x="2.5" y="8.5" width="19" height="11.5" rx="2" fill="#FBBF24"/>` +
        `<path d="M4.5 9.5h15" stroke="#FEF3C7" stroke-width="0.9" stroke-opacity="0.7" stroke-linecap="round"/>`
    )
  }
  const base = String(fileNameOrPath || '').split(/[\\/]/).pop() || ''
  const dot = base.lastIndexOf('.')
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : ''

  if (WORD_EXTS.has(ext)) return makeDocBadgeIcon('word', '#2563EB', '#60A5FA', 'W', 11.2)
  if (EXCEL_EXTS.has(ext)) return makeDocBadgeIcon('excel', '#16A34A', '#4ADE80', 'X', 11.2)
  if (PPT_EXTS.has(ext)) return makeDocBadgeIcon('ppt', '#EA580C', '#FB923C', 'P', 11.2)
  if (ext === 'pdf') return makeDocBadgeIcon('pdf', '#DC2626', '#F87171', 'PDF', 7.2)
  if (SHORTCUT_EXTS.has(ext)) {
    return makeSvgDataUrl(
      'shortcut',
      `<rect x="2.5" y="3.5" width="19" height="17" rx="2.5" fill="#0EA5E9"/>` +
        `<path d="M8 15.5c0-3.2 2.4-5.2 6.2-5.2h1.6M13.2 7.5l3 2.8-3 2.8" stroke="#FFFFFF" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`
    )
  }
  if (MD_EXTS.has(ext)) return makeDocBadgeIcon('md', '#334155', '#94A3B8', 'MD', 8.6)
  if (TXT_EXTS.has(ext)) return makeDocBadgeIcon('txt', '#475569', '#94A3B8', 'TXT', 7.2)
  if (CFG_EXTS.has(ext)) return makeDocBadgeIcon('cfg', '#57534E', '#A8A29E', ext.length <= 3 ? ext.toUpperCase() : 'CFG', 7.2)
  if (EBOOK_EXTS.has(ext)) return makeDocBadgeIcon('ebook', '#92400E', '#FBBF24', 'BK', 8.6)
  if (DB_EXTS.has(ext)) return makeDocBadgeIcon('db', '#6366F1', '#A5B4FC', 'DB', 8.6)
  if (ISO_EXTS.has(ext)) return makeDocBadgeIcon('iso', '#0284C7', '#7DD3FC', 'ISO', 7.2)
  if (ext === 'exe') return makeDocBadgeIcon('exe', '#0D9488', '#5EEAD4', 'EXE', 7.2)
  if (INSTALLER_EXTS.has(ext)) return makeDocBadgeIcon('msi', '#0F766E', '#5EEAD4', ['pkg', 'deb', 'rpm'].includes(ext) ? ext.toUpperCase() : 'MSI', 7.2)
  if (APK_EXTS.has(ext)) return makeDocBadgeIcon('apk', '#15803D', '#4ADE80', ext === 'ipa' ? 'IPA' : 'APK', 7.2)
  if (LIB_EXTS.has(ext)) return makeDocBadgeIcon('lib', '#334155', '#94A3B8', ext.length <= 3 ? ext.toUpperCase() : 'LIB', 7.2)
  if (FONT_EXTS.has(ext)) return makeDocBadgeIcon('font', '#BE185D', '#F472B6', 'Aa', 9.2)
  if (KEY_EXTS.has(ext)) return makeDocBadgeIcon('key', '#047857', '#6EE7B7', 'KEY', 7.2)
  if (MODEL_3D_EXTS.has(ext)) return makeDocBadgeIcon('3d', '#0369A1', '#7DD3FC', '3D', 8.6)
  if (MIDI_EXTS.has(ext)) return makeDocBadgeIcon('midi', '#0E7490', '#67E8F9', 'MID', 7.2)
  if (DESIGN_EXTS.has(ext)) return makeDynamicExtBadge(ext)
  if (IMAGE_EXTS.has(ext)) {
    return makeSvgDataUrl(
      'image',
      `<rect x="2.5" y="4" width="19" height="16" rx="2.5" fill="#9333EA"/>` +
        `<circle cx="8.2" cy="9.2" r="1.8" fill="#FDE68A"/>` +
        `<path d="M4.5 17.5l4.8-5.2 3.4 3.6 2.8-3 4 4.6H4.5z" fill="#E9D5FF"/>`
    )
  }
  if (VIDEO_EXTS.has(ext)) {
    return makeSvgDataUrl(
      'video',
      `<rect x="2.5" y="4.5" width="19" height="15" rx="2.5" fill="#DB2777"/>` +
        `<path d="M10 8.6l6 3.4-6 3.4V8.6z" fill="#FFFFFF"/>`
    )
  }
  if (AUDIO_EXTS.has(ext)) {
    return makeSvgDataUrl(
      'audio',
      `<rect x="2.5" y="4" width="19" height="16" rx="2.5" fill="#0891B2"/>` +
        `<path d="M14.5 8v6.2a2.2 2.2 0 1 1-1.5-2.1V9.5l-4 1v5a2.2 2.2 0 1 1-1.5-2.1V9.2l7-1.2z" fill="#FFFFFF"/>`
    )
  }
  if (CODE_EXTS.has(ext)) {
    return makeSvgDataUrl(
      'code',
      `<rect x="2.5" y="4" width="19" height="16" rx="2.5" fill="#4F46E5"/>` +
        `<path d="M9.2 9.2L6.2 12l3 2.8M14.8 9.2l3 2.8-3 2.8M12.8 8.4l-1.6 7.2" stroke="#FFFFFF" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`
    )
  }
  if (ARCHIVE_EXTS.has(ext)) {
    return makeSvgDataUrl(
      'archive',
      `<rect x="3" y="3.5" width="18" height="17" rx="2.5" fill="#B45309"/>` +
        `<path d="M11 3.5h2v2.2h-2zM11 6.8h2V9h-2zM11 10.1h2v2.2h-2z" fill="#FEF3C7"/>` +
        `<rect x="10.2" y="13.2" width="3.6" height="4.2" rx="0.8" fill="#FFFFFF"/>`
    )
  }
  if (/^[a-z0-9]{1,4}$/.test(ext)) return makeDynamicExtBadge(ext)
  return makeSvgDataUrl(
    'file',
    `<path d="M5 2.5h9l5 5v14a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 21.5v-17.5A1.5 1.5 0 0 1 5 2.5z" fill="#94A3B8"/>` +
      `<path d="M14 2.5v3.5a1.5 1.5 0 0 0 1.5 1.5H19l-5-5z" fill="#CBD5E1"/>` +
      `<path d="M7.5 12.5h8M7.5 16h5" stroke="#FFFFFF" stroke-width="1.4" stroke-linecap="round"/>`
  )
}
