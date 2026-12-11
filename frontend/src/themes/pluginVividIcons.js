/**
 * 高对比度方案（High Contrast）1:1 插件鲜亮图标注册表。
 * 为全部官方声明式插件（plugins/*）、原生 DLL 插件（DLLPlugins/*）、内置命令及历史别名
 * 分配专属高辨识度线性图形（glyph）与 18 档鲜亮双色渐变色板（tone），
 * 仅在 iconStyle === 'vivid-badge' 时生效，不影响纯色方案的大地色体系。
 */

import { isGlyph } from '@/utils/brandIcons'

/** 18 档鲜亮双色渐变徽章色板标识（与 themes/high-contrast.css 中 --rc-v-* 严格对齐） */
export const VIVID_ICON_TONES = Object.freeze([
  'flame',
  'sunset',
  'amber',
  'coral',
  'crimson',
  'rose',
  'cobalt',
  'azure',
  'cyan',
  'teal',
  'indigo',
  'sky',
  'emerald',
  'lime',
  'violet',
  'magenta',
  'plum',
  'graphite'
])

const VIVID_TONE_SET = new Set(VIVID_ICON_TONES)

/** 第三方无图插件稳定哈希色池（排除偏暗的 graphite，保持鲜亮高辨识度） */
const VIVID_HASH_TONES = Object.freeze(VIVID_ICON_TONES.filter((tone) => tone !== 'graphite'))

/**
 * 1:1 全量高对比度鲜亮图标注册表。
 * 同分类内优先使用独立专属图形并错开 18 档色板，降低网格与搜索列表中的视觉撞衫率。
 */
export const PLUGIN_VIVID_IDENTITY = Object.freeze({
  // ===== 开发工具（developer） =====
  'json-format': Object.freeze({ glyph: 'json', tone: 'emerald' }),
  'regex-cron': Object.freeze({ glyph: 'regex', tone: 'amber' }),
  'sql-helper': Object.freeze({ glyph: 'sql', tone: 'cobalt' }),
  'sqlite-plugin': Object.freeze({ glyph: 'disk', tone: 'cyan' }),
  'curl-http': Object.freeze({ glyph: 'curl', tone: 'flame' }),
  'docker-manager': Object.freeze({ glyph: 'docker', tone: 'azure' }),
  'vscode-projects': Object.freeze({ glyph: 'vscode', tone: 'sky' }),
  'env-manager': Object.freeze({ glyph: 'env', tone: 'lime' }),
  'jwt-url-codec': Object.freeze({ glyph: 'jwt', tone: 'magenta' }),
  'chmod-cidr-calc': Object.freeze({ glyph: 'chmod', tone: 'sunset' }),
  'mock-data': Object.freeze({ glyph: 'flask', tone: 'violet' }),
  'git-helper': Object.freeze({ glyph: 'branch', tone: 'coral' }),
  'linux-http-dict': Object.freeze({ glyph: 'book', tone: 'graphite' }),
  'file-compare': Object.freeze({ glyph: 'diff', tone: 'indigo' }),
  'crypto-tool': Object.freeze({ glyph: 'hash', tone: 'crimson' }),
  base64image: Object.freeze({ glyph: 'base64', tone: 'plum' }),
  'batch-text-convert': Object.freeze({ glyph: 'textcode', tone: 'teal' }),
  'uuid-generator': Object.freeze({ glyph: 'uuid', tone: 'rose' }),
  timestamp: Object.freeze({ glyph: 'clock', tone: 'cyan' }),
  'svg-icon-studio': Object.freeze({ glyph: 'pen', tone: 'flame' }),
  'port-manager': Object.freeze({ glyph: 'port', tone: 'amber' }),

  // ===== 网络工具（network） =====
  'dns-benchmark': Object.freeze({ glyph: 'dns', tone: 'cobalt' }),
  'hosts-switcher': Object.freeze({ glyph: 'hosts', tone: 'emerald' }),
  hosts: Object.freeze({ glyph: 'hosts', tone: 'teal' }),
  'lan-scanner': Object.freeze({ glyph: 'radar', tone: 'cyan' }),
  'ssh-proxy-helper': Object.freeze({ glyph: 'tunnel', tone: 'indigo' }),
  'ssl-domain-check': Object.freeze({ glyph: 'cert', tone: 'lime' }),
  'lan-share': Object.freeze({ glyph: 'beam', tone: 'flame' }),
  'browser-bookmarks': Object.freeze({ glyph: 'bookmark', tone: 'amber' }),
  'browser-history': Object.freeze({ glyph: 'history', tone: 'violet' }),
  'hot-trends': Object.freeze({ glyph: 'trend', tone: 'crimson' }),
  speedtest: Object.freeze({ glyph: 'gauge', tone: 'azure' }),
  'multi-download': Object.freeze({ glyph: 'download', tone: 'sky' }),
  'network-adapter': Object.freeze({ glyph: 'adapter', tone: 'graphite' }),
  'network-rescue': Object.freeze({ glyph: 'rescue', tone: 'coral' }),
  'wifi-password-reveal': Object.freeze({ glyph: 'wifi', tone: 'plum' }),
  'flow-guard': Object.freeze({ glyph: 'shield', tone: 'rose' }),

  // ===== 办公效率（productivity） =====
  calculator: Object.freeze({ glyph: 'calculator', tone: 'sunset' }),
  calendar: Object.freeze({ glyph: 'calendar', tone: 'crimson' }),
  'exchange-rate': Object.freeze({ glyph: 'currency', tone: 'emerald' }),
  'formula-ocr': Object.freeze({ glyph: 'formula', tone: 'violet' }),
  'invoice-assistant': Object.freeze({ glyph: 'invoice', tone: 'coral' }),
  'md-to-office': Object.freeze({ glyph: 'office', tone: 'cobalt' }),
  memo: Object.freeze({ glyph: 'note', tone: 'amber' }),
  ocr: Object.freeze({ glyph: 'ocr', tone: 'flame' }),
  'office-slim': Object.freeze({ glyph: 'compress', tone: 'teal' }),
  'paste-stack': Object.freeze({ glyph: 'stack', tone: 'plum' }),
  pdf: Object.freeze({ glyph: 'pdf', tone: 'rose' }),
  'pomodoro-focus': Object.freeze({ glyph: 'pomodoro', tone: 'coral' }),
  'qr-code': Object.freeze({ glyph: 'qr', tone: 'graphite' }),
  quicklinks: Object.freeze({ glyph: 'link', tone: 'azure' }),
  snippets: Object.freeze({ glyph: 'snippet', tone: 'sunset' }),
  'super-markdown': Object.freeze({ glyph: 'markdown', tone: 'indigo' }),
  'table-converter': Object.freeze({ glyph: 'table', tone: 'lime' }),
  'text-formatter': Object.freeze({ glyph: 'filetext', tone: 'sky' }),
  todo: Object.freeze({ glyph: 'check', tone: 'emerald' }),
  translator: Object.freeze({ glyph: 'translate', tone: 'cyan' }),
  'world-clock': Object.freeze({ glyph: 'worldclock', tone: 'cobalt' }),
  'wechat-multi': Object.freeze({ glyph: 'chat', tone: 'emerald' }),

  // ===== 图像媒体（media） =====
  'ai-image': Object.freeze({ glyph: 'magic', tone: 'magenta' }),
  'ai-video': Object.freeze({ glyph: 'spark', tone: 'violet' }),
  'batch-audio': Object.freeze({ glyph: 'audio', tone: 'amber' }),
  'batch-image': Object.freeze({ glyph: 'compress', tone: 'teal' }),
  'batch-video': Object.freeze({ glyph: 'video', tone: 'crimson' }),
  'color-picker': Object.freeze({ glyph: 'color', tone: 'rose' }),
  'screen-color-picker': Object.freeze({ glyph: 'color', tone: 'magenta' }),
  'id-watermark': Object.freeze({ glyph: 'watermark', tone: 'indigo' }),
  'image-editor': Object.freeze({ glyph: 'scissors', tone: 'flame' }),
  'image-tool': Object.freeze({ glyph: 'image', tone: 'azure' }),
  'media-metadata': Object.freeze({ glyph: 'filesearch', tone: 'cyan' }),
  record: Object.freeze({ glyph: 'record', tone: 'coral' }),
  screenshot: Object.freeze({ glyph: 'crop', tone: 'sunset' }),
  screencapture: Object.freeze({ glyph: 'crop', tone: 'flame' }),
  'video-downloader': Object.freeze({ glyph: 'download', tone: 'cobalt' }),

  // ===== 文件管理（files） =====
  'archive-manager': Object.freeze({ glyph: 'archive', tone: 'amber' }),
  'batch-rename': Object.freeze({ glyph: 'rename', tone: 'sunset' }),
  'data-recovery': Object.freeze({ glyph: 'recover', tone: 'emerald' }),
  'disk-analyzer': Object.freeze({ glyph: 'disk', tone: 'violet' }),
  'downloads-manager': Object.freeze({ glyph: 'download', tone: 'azure' }),
  'everything-file-search': Object.freeze({ glyph: 'filesearch', tone: 'cobalt' }),
  'file-inspector': Object.freeze({ glyph: 'filetext', tone: 'teal' }),
  'file-unlock': Object.freeze({ glyph: 'unlock', tone: 'flame' }),
  'folder-sync': Object.freeze({ glyph: 'sync', tone: 'cyan' }),
  mover: Object.freeze({ glyph: 'move', tone: 'coral' }),
  'quick-folders': Object.freeze({ glyph: 'folder', tone: 'lime' }),

  // ===== 系统工具（system） =====
  'audio-device': Object.freeze({ glyph: 'speaker', tone: 'indigo' }),
  boost: Object.freeze({ glyph: 'rocket', tone: 'flame' }),
  caffeine: Object.freeze({ glyph: 'caffeine', tone: 'amber' }),
  'clean-keyboard': Object.freeze({ glyph: 'keyboard', tone: 'cyan' }),
  cleaner: Object.freeze({ glyph: 'broom', tone: 'emerald' }),
  'clipboard-manager': Object.freeze({ glyph: 'clipboard', tone: 'sunset' }),
  'context-menu': Object.freeze({ glyph: 'contextmenu', tone: 'graphite' }),
  'font-manager': Object.freeze({ glyph: 'font', tone: 'plum' }),
  'hardware-info': Object.freeze({ glyph: 'process', tone: 'cobalt' }),
  'hotkey-radar': Object.freeze({ glyph: 'hotkeys', tone: 'violet' }),
  'kill-process': Object.freeze({ glyph: 'stopcircle', tone: 'crimson' }),
  'monitor-control': Object.freeze({ glyph: 'monitor', tone: 'sky' }),
  'process-monitor': Object.freeze({ glyph: 'pulse', tone: 'rose' }),
  'qq-cleaner': Object.freeze({ glyph: 'chat', tone: 'azure' }),
  'shutdown-timer': Object.freeze({ glyph: 'timer', tone: 'coral' }),
  'software-manager': Object.freeze({ glyph: 'package', tone: 'teal' }),
  'startup-manager': Object.freeze({ glyph: 'rocket', tone: 'amber' }),
  'system-backup': Object.freeze({ glyph: 'backup', tone: 'indigo' }),
  'system-tools': Object.freeze({ glyph: 'power', tone: 'graphite' }),
  'wechat-cleaner': Object.freeze({ glyph: 'chat', tone: 'lime' }),
  'window-manager': Object.freeze({ glyph: 'window', tone: 'cobalt' }),

  // ===== 安全隐私（security） =====
  'google-auth': Object.freeze({ glyph: 'key', tone: 'cobalt' }),
  'password-vault': Object.freeze({ glyph: 'lock', tone: 'crimson' }),
  shredder: Object.freeze({ glyph: 'trash', tone: 'coral' }),

  // ===== 内置命令（COMMAND_GLYPHS） =====
  'system-settings': Object.freeze({ glyph: 'settings', tone: 'graphite' }),
  'everything-search': Object.freeze({ glyph: 'filesearch', tone: 'cobalt' }),
  'system-dashboard': Object.freeze({ glyph: 'apps', tone: 'indigo' }),
  'developer-create-extension': Object.freeze({ glyph: 'terminal', tone: 'violet' }),
  'developer-github-repo': Object.freeze({ glyph: 'branch', tone: 'graphite' }),

  // ===== 历史别名与内置兼容 ID =====
  'clipboard-history': Object.freeze({ glyph: 'clipboard', tone: 'sunset' }),
  'window-management': Object.freeze({ glyph: 'window', tone: 'cobalt' }),
  system: Object.freeze({ glyph: 'power', tone: 'graphite' }),
  'google-translate': Object.freeze({ glyph: 'translate', tone: 'cyan' }),
  'raycast-settings': Object.freeze({ glyph: 'settings', tone: 'graphite' }),
  'raycast-core': Object.freeze({ glyph: 'update', tone: 'emerald' }),
  'raycast-wrapped': Object.freeze({ glyph: 'chart', tone: 'amber' }),
  'trial-nudges': Object.freeze({ glyph: 'spark', tone: 'flame' }),
  'windows-shortcuts': Object.freeze({ glyph: 'terminal', tone: 'indigo' }),
  'emoji-picker': Object.freeze({ glyph: 'emoji', tone: 'amber' }),
  notes: Object.freeze({ glyph: 'note', tone: 'amber' }),
  'windows-run': Object.freeze({ glyph: 'terminal', tone: 'cobalt' }),
  'windows-taskbar': Object.freeze({ glyph: 'taskbar', tone: 'azure' }),
  screenshots: Object.freeze({ glyph: 'crop', tone: 'sunset' }),
  applications: Object.freeze({ glyph: 'apps', tone: 'sky' }),
  dictionary: Object.freeze({ glyph: 'book', tone: 'teal' }),
  github: Object.freeze({ glyph: 'branch', tone: 'graphite' }),
  obsidian: Object.freeze({ glyph: 'note', tone: 'violet' }),
  winget: Object.freeze({ glyph: 'package', tone: 'azure' }),
  'currency-exchange': Object.freeze({ glyph: 'currency', tone: 'emerald' }),
  'apple-shortcuts': Object.freeze({ glyph: 'spark', tone: 'magenta' }),
  navigation: Object.freeze({ glyph: 'window', tone: 'sky' }),
  homebrew: Object.freeze({ glyph: 'package', tone: 'amber' }),
  'script-commands': Object.freeze({ glyph: 'terminal', tone: 'lime' }),
  'raycast-focus': Object.freeze({ glyph: 'gauge', tone: 'plum' }),
  'web-searches': Object.freeze({ glyph: 'link', tone: 'sky' })
})

/**
 * 校验色调名是否属于 18 档鲜亮色板
 * @param {unknown} tone
 * @returns {boolean}
 */
export function isVividTone(tone) {
  return typeof tone === 'string' && VIVID_TONE_SET.has(tone)
}

/**
 * 基于 FNV-1a 对第三方无图插件或回退标识确定性映射至鲜亮色板
 * @param {unknown} seed
 * @returns {string}
 */
export function hashVividTone(seed) {
  const text = String(seed || 'cube').trim().toLowerCase() || 'cube'
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return VIVID_HASH_TONES[(hash >>> 0) % VIVID_HASH_TONES.length]
}

/**
 * 解析插件在高对比度方案下的专属鲜亮身份（图形 + 色调）。
 * - 命中 1:1 注册表返回 { glyph, tone, isDedicated: true }；
 * - 未命中但 fallbackGlyph 合法时返回 { glyph: fallbackGlyph, tone: hashVividTone(...), isDedicated: false }；
 * - 否则返回 null（交由调用方决定展示原图或默认立方体）。
 * @param {unknown} pluginId
 * @param {unknown} [fallbackGlyph]
 * @returns {{ glyph: string, tone: string, isDedicated: boolean } | null}
 */
export function resolvePluginVividIdentity(pluginId, fallbackGlyph = '') {
  const key = typeof pluginId === 'string' ? pluginId.trim().toLowerCase() : ''
  if (key && Object.hasOwn(PLUGIN_VIVID_IDENTITY, key)) {
    const entry = PLUGIN_VIVID_IDENTITY[key]
    if (entry && isGlyph(entry.glyph) && isVividTone(entry.tone)) {
      return {
        glyph: entry.glyph,
        tone: entry.tone,
        isDedicated: true
      }
    }
  }

  const normalizedFallback = typeof fallbackGlyph === 'string' ? fallbackGlyph.trim() : ''
  if (isGlyph(normalizedFallback)) {
    return {
      glyph: normalizedFallback,
      tone: hashVividTone(key || normalizedFallback),
      isDedicated: false
    }
  }

  return null
}
