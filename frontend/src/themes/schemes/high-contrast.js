/**
 * 高对比度方案（High Contrast）：专为浅色与深色双形态独立精调的高辨识度 UI 方案。
 * 背景与表面色系完整纳入配色方案：按 6 款固定主题色分别匹配同色温协调背景阶梯
 * （如余烬橙配暖砂/暖炭底，冰川蓝配冰雾/深海靛），消除冷硬背景与鲜亮色彩的割裂突兀感。
 */

import { validateThemeScheme } from '../types'

/** 高对比度方案下 6 款固定主题色的同色温背景与表面层级色表（单一信源，与 themes/high-contrast.css 严格对齐） */
export const HIGH_CONTRAST_SURFACE_PALETTES = Object.freeze({
  ember: {
    light: {
      canvas: '#f1ece6',
      side: '#e8e0d7',
      head: '#f7f4ef',
      surface: '#fffdfb',
      surfaceSubtle: '#f4efe9',
      border: '#d8cec3',
      borderHighlight: '#b7a898'
    },
    dark: {
      canvas: '#141210',
      side: '#1a1715',
      head: '#1c1916',
      surface: '#23201d',
      surfaceSubtle: '#2b2723',
      border: '#38322d',
      borderHighlight: '#554c44'
    }
  },
  glacier: {
    light: {
      canvas: '#eaf0f8',
      side: '#dfe8f4',
      head: '#f4f7fc',
      surface: '#fcfdff',
      surfaceSubtle: '#eff4fa',
      border: '#c7d6ea',
      borderHighlight: '#99b2d1'
    },
    dark: {
      canvas: '#0c111a',
      side: '#111824',
      head: '#131b29',
      surface: '#192334',
      surfaceSubtle: '#202d42',
      border: '#2d3f5c',
      borderHighlight: '#49628a'
    }
  },
  jade: {
    light: {
      canvas: '#eaf2ee',
      side: '#dfebe5',
      head: '#f3f8f5',
      surface: '#fcfffd',
      surfaceSubtle: '#eef5f1',
      border: '#c5dbd0',
      borderHighlight: '#95b8a8'
    },
    dark: {
      canvas: '#0c1411',
      side: '#111c18',
      head: '#13201b',
      surface: '#192923',
      surfaceSubtle: '#20342d',
      border: '#2c493e',
      borderHighlight: '#477363'
    }
  },
  iris: {
    light: {
      canvas: '#efecf8',
      side: '#e5e0f3',
      head: '#f6f4fc',
      surface: '#fdfcff',
      surfaceSubtle: '#f2effa',
      border: '#d1c9e8',
      borderHighlight: '#a89bd1'
    },
    dark: {
      canvas: '#100e18',
      side: '#161321',
      head: '#191626',
      surface: '#201c31',
      surfaceSubtle: '#29243e',
      border: '#393257',
      borderHighlight: '#594e87'
    }
  },
  crimson: {
    light: {
      canvas: '#f4ecee',
      side: '#ece0e4',
      head: '#faf4f6',
      surface: '#fffcfd',
      surfaceSubtle: '#f7eff1',
      border: '#decad0',
      borderHighlight: '#bd9ca6'
    },
    dark: {
      canvas: '#150e11',
      side: '#1d1418',
      head: '#20161a',
      surface: '#291c22',
      surfaceSubtle: '#33232b',
      border: '#47313b',
      borderHighlight: '#6e4b5b'
    }
  },
  mono: {
    light: {
      canvas: '#eceef1',
      side: '#e2e5ea',
      head: '#f5f6f8',
      surface: '#ffffff',
      surfaceSubtle: '#f1f3f6',
      border: '#cdd3dc',
      borderHighlight: '#9fa8b7'
    },
    dark: {
      canvas: '#0d0e11',
      side: '#131519',
      head: '#15171c',
      surface: '#1c1f26',
      surfaceSubtle: '#242831',
      border: '#343a47',
      borderHighlight: '#525a6c'
    }
  }
})

/** 按表面色板派生 Ant Design Vue Token，确保背景与边框单一信源零漂移 */
function buildAntdTokens(surface, overrides) {
  return Object.freeze({
    colorBgBase: surface.canvas,
    colorBgContainer: surface.surface,
    colorBgElevated: surface.surfaceSubtle,
    colorBorder: surface.borderHighlight,
    colorBorderSecondary: surface.border,
    ...overrides
  })
}

/** 高对比度方案下 6 款固定主题色的 Ant Design Vue Token 映射 */
export const HIGH_CONTRAST_ANTD_TOKENS = Object.freeze({
  ember: {
    light: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.ember.light, {
      colorPrimary: '#e34c1c',
      colorLink: '#be3a10',
      colorTextLightSolid: '#ffffff',
      colorBgElevated: '#fffdfb',
      colorTextBase: '#1c1714',
      colorSuccess: '#047857',
      colorWarning: '#c2410c',
      colorError: '#dc2626',
      colorInfo: '#1d4ed8'
    }),
    dark: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.ember.dark, {
      colorPrimary: '#ff5d2a',
      colorLink: '#ff9a73',
      colorTextLightSolid: '#ffffff',
      colorTextBase: '#f8f5f1',
      colorSuccess: '#22c55e',
      colorWarning: '#f59e0b',
      colorError: '#ff5763',
      colorInfo: '#38bdf8'
    })
  },
  glacier: {
    light: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.glacier.light, {
      colorPrimary: '#1d4ed8',
      colorLink: '#1e40af',
      colorTextLightSolid: '#ffffff',
      colorBgElevated: '#fcfdff',
      colorTextBase: '#0d1829',
      colorSuccess: '#047857',
      colorWarning: '#c2410c',
      colorError: '#dc2626',
      colorInfo: '#1d4ed8'
    }),
    dark: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.glacier.dark, {
      colorPrimary: '#2563eb',
      colorLink: '#60a5fa',
      colorTextLightSolid: '#ffffff',
      colorTextBase: '#f3f7fc',
      colorSuccess: '#22c55e',
      colorWarning: '#f59e0b',
      colorError: '#ff5763',
      colorInfo: '#38bdf8'
    })
  },
  jade: {
    light: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.jade.light, {
      colorPrimary: '#047857',
      colorLink: '#065f46',
      colorTextLightSolid: '#ffffff',
      colorBgElevated: '#fcfffd',
      colorTextBase: '#0c1f18',
      colorSuccess: '#047857',
      colorWarning: '#c2410c',
      colorError: '#dc2626',
      colorInfo: '#0284c7'
    }),
    dark: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.jade.dark, {
      colorPrimary: '#059669',
      colorLink: '#34d399',
      colorTextLightSolid: '#ffffff',
      colorTextBase: '#f1faf6',
      colorSuccess: '#22c55e',
      colorWarning: '#f59e0b',
      colorError: '#ff5763',
      colorInfo: '#38bdf8'
    })
  },
  iris: {
    light: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.iris.light, {
      colorPrimary: '#6d28d9',
      colorLink: '#5b21b6',
      colorTextLightSolid: '#ffffff',
      colorBgElevated: '#fdfcff',
      colorTextBase: '#161029',
      colorSuccess: '#047857',
      colorWarning: '#c2410c',
      colorError: '#dc2626',
      colorInfo: '#2563eb'
    }),
    dark: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.iris.dark, {
      colorPrimary: '#7c3aed',
      colorLink: '#c4b5fd',
      colorTextLightSolid: '#ffffff',
      colorTextBase: '#f5f2fc',
      colorSuccess: '#22c55e',
      colorWarning: '#f59e0b',
      colorError: '#ff5763',
      colorInfo: '#38bdf8'
    })
  },
  crimson: {
    light: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.crimson.light, {
      colorPrimary: '#be123c',
      colorLink: '#9f1239',
      colorTextLightSolid: '#ffffff',
      colorBgElevated: '#fffcfd',
      colorTextBase: '#211017',
      colorSuccess: '#047857',
      colorWarning: '#c2410c',
      colorError: '#dc2626',
      colorInfo: '#2563eb'
    }),
    dark: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.crimson.dark, {
      colorPrimary: '#e11d48',
      colorLink: '#fda4af',
      colorTextLightSolid: '#ffffff',
      colorTextBase: '#faf2f5',
      colorSuccess: '#22c55e',
      colorWarning: '#f59e0b',
      colorError: '#ff5763',
      colorInfo: '#38bdf8'
    })
  },
  mono: {
    light: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.mono.light, {
      colorPrimary: '#09090b',
      colorLink: '#09090b',
      colorTextLightSolid: '#ffffff',
      colorBgElevated: '#ffffff',
      colorTextBase: '#09090b',
      colorSuccess: '#047857',
      colorWarning: '#c2410c',
      colorError: '#dc2626',
      colorInfo: '#1d4ed8'
    }),
    dark: buildAntdTokens(HIGH_CONTRAST_SURFACE_PALETTES.mono.dark, {
      colorPrimary: '#f8fafc',
      colorLink: '#ffffff',
      colorTextLightSolid: '#09090b',
      colorTextBase: '#f8fafc',
      colorSuccess: '#22c55e',
      colorWarning: '#f59e0b',
      colorError: '#ff5763',
      colorInfo: '#38bdf8'
    })
  }
})

/** 高对比度方案下 Electron 窗口首帧底色与标题栏按钮色（与 window-theme-palettes.ts 严格对齐） */
export const HIGH_CONTRAST_WINDOW_PALETTES = Object.freeze({
  ember: { lightCanvas: '#f1ece6', darkCanvas: '#141210', lightSymbol: '#3f352e', darkSymbol: '#dcd4cc' },
  glacier: { lightCanvas: '#eaf0f8', darkCanvas: '#0c111a', lightSymbol: '#263854', darkSymbol: '#d4e2f5' },
  jade: { lightCanvas: '#eaf2ee', darkCanvas: '#0c1411', lightSymbol: '#1c4a39', darkSymbol: '#d2ece0' },
  iris: { lightCanvas: '#efecf8', darkCanvas: '#100e18', lightSymbol: '#382a63', darkSymbol: '#ddd6f7' },
  crimson: { lightCanvas: '#f4ecee', darkCanvas: '#150e11', lightSymbol: '#542435', darkSymbol: '#f0d4de' },
  mono: { lightCanvas: '#eceef1', darkCanvas: '#0d0e11', lightSymbol: '#18181b', darkSymbol: '#e4e4e7' }
})

export const HIGH_CONTRAST_SCHEME = validateThemeScheme({
  id: 'high-contrast',
  nameKey: 'settings.appearance.schemes.high-contrast.name',
  descKey: 'settings.appearance.schemes.high-contrast.desc',
  order: 20,
  accentPolicy: 'override',
  supportedModes: ['light', 'dark'],
  iconStyle: 'vivid-badge',
  supportsPerPluginColor: true,
  previewMeta: {
    badges: ['cobalt', 'flame', 'emerald']
  },
  getSurfacePalette(isDark, accent) {
    const palette = Object.hasOwn(HIGH_CONTRAST_SURFACE_PALETTES, accent)
      ? HIGH_CONTRAST_SURFACE_PALETTES[accent]
      : HIGH_CONTRAST_SURFACE_PALETTES.ember
    return isDark ? palette.dark : palette.light
  },
  getAntdTokens(isDark, accent) {
    const palette = Object.hasOwn(HIGH_CONTRAST_ANTD_TOKENS, accent)
      ? HIGH_CONTRAST_ANTD_TOKENS[accent]
      : HIGH_CONTRAST_ANTD_TOKENS.ember
    return isDark ? palette.dark : palette.light
  },
  getWindowPalette(isDark, accent) {
    const palette = Object.hasOwn(HIGH_CONTRAST_WINDOW_PALETTES, accent)
      ? HIGH_CONTRAST_WINDOW_PALETTES[accent]
      : HIGH_CONTRAST_WINDOW_PALETTES.ember
    return {
      canvas: isDark ? palette.darkCanvas : palette.lightCanvas,
      symbol: isDark ? palette.darkSymbol : palette.lightSymbol
    }
  }
})
