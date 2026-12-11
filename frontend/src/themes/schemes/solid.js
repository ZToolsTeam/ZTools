/**
 * 纯色方案（Solid）：抽离自 ZTools 原有雾白 / 墨黑极简灰阶体系。
 * 保持 90% 区域克制灰阶 + 6 款固定主题色 + 大地色线性图标，确保既有用户体验 100% 零回归。
 */

import { validateThemeScheme } from '../types'

/** 纯色方案下 6 款固定主题色的 Ant Design Vue Token 映射（与 themes/solid.css 严格对齐） */
export const SOLID_ANTD_TOKENS = Object.freeze({
  ember: {
    light: {
      colorPrimary: '#f0582a',
      colorLink: '#c2410c',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#f4f3f0',
      colorBgContainer: '#ffffff',
      colorBgElevated: '#ffffff',
      colorBorder: '#dbd8d2',
      colorBorderSecondary: '#e7e5e0',
      colorTextBase: '#18181b',
      colorSuccess: '#4b6a30',
      colorWarning: '#8f5b00',
      colorError: '#b42318',
      colorInfo: '#38556f'
    },
    dark: {
      colorPrimary: '#ec5a2d',
      colorLink: '#ff8a63',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#0b0b0c',
      colorBgContainer: '#141416',
      colorBgElevated: '#1a1a1d',
      colorBorder: '#2c2c31',
      colorBorderSecondary: '#202024',
      colorTextBase: '#f2f2f0',
      colorSuccess: '#a3c783',
      colorWarning: '#f0b955',
      colorError: '#f97066',
      colorInfo: '#93b4d6'
    }
  },
  glacier: {
    light: {
      colorPrimary: '#2563eb',
      colorLink: '#1d4ed8',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#f2f5f8',
      colorBgContainer: '#ffffff',
      colorBgElevated: '#ffffff',
      colorBorder: '#cbd5e1',
      colorBorderSecondary: '#dce3ec',
      colorTextBase: '#0f172a',
      colorSuccess: '#4b6a30',
      colorWarning: '#8f5b00',
      colorError: '#b42318',
      colorInfo: '#38556f'
    },
    dark: {
      colorPrimary: '#2563eb',
      colorLink: '#60a5fa',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#0a0d12',
      colorBgContainer: '#131922',
      colorBgElevated: '#19212d',
      colorBorder: '#2a3646',
      colorBorderSecondary: '#212b38',
      colorTextBase: '#f1f5f9',
      colorSuccess: '#a3c783',
      colorWarning: '#f0b955',
      colorError: '#f97066',
      colorInfo: '#93b4d6'
    }
  },
  jade: {
    light: {
      colorPrimary: '#059669',
      colorLink: '#047857',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#f1f5f3',
      colorBgContainer: '#ffffff',
      colorBgElevated: '#ffffff',
      colorBorder: '#cad8d0',
      colorBorderSecondary: '#d8e4dd',
      colorTextBase: '#111c17',
      colorSuccess: '#4b6a30',
      colorWarning: '#8f5b00',
      colorError: '#b42318',
      colorInfo: '#38556f'
    },
    dark: {
      colorPrimary: '#059669',
      colorLink: '#34d399',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#090e0c',
      colorBgContainer: '#121b17',
      colorBgElevated: '#17231e',
      colorBorder: '#283b32',
      colorBorderSecondary: '#1f2e27',
      colorTextBase: '#eef5f1',
      colorSuccess: '#a3c783',
      colorWarning: '#f0b955',
      colorError: '#f97066',
      colorInfo: '#93b4d6'
    }
  },
  iris: {
    light: {
      colorPrimary: '#6d28d9',
      colorLink: '#6d28d9',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#f4f3f8',
      colorBgContainer: '#ffffff',
      colorBgElevated: '#ffffff',
      colorBorder: '#d2cde0',
      colorBorderSecondary: '#dfdbe9',
      colorTextBase: '#171426',
      colorSuccess: '#4b6a30',
      colorWarning: '#8f5b00',
      colorError: '#b42318',
      colorInfo: '#38556f'
    },
    dark: {
      colorPrimary: '#7c3aed',
      colorLink: '#a78bfa',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#0b0a10',
      colorBgContainer: '#15131f',
      colorBgElevated: '#1c1929',
      colorBorder: '#302b46',
      colorBorderSecondary: '#252136',
      colorTextBase: '#f3f1f9',
      colorSuccess: '#a3c783',
      colorWarning: '#f0b955',
      colorError: '#f97066',
      colorInfo: '#93b4d6'
    }
  },
  crimson: {
    light: {
      colorPrimary: '#be123c',
      colorLink: '#be123c',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#f5f3f4',
      colorBgContainer: '#ffffff',
      colorBgElevated: '#ffffff',
      colorBorder: '#d8d0d4',
      colorBorderSecondary: '#e5dfe2',
      colorTextBase: '#191517',
      colorSuccess: '#4b6a30',
      colorWarning: '#8f5b00',
      colorError: '#b42318',
      colorInfo: '#38556f'
    },
    dark: {
      colorPrimary: '#e11d48',
      colorLink: '#fb7185',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#0c0a0b',
      colorBgContainer: '#171315',
      colorBgElevated: '#1f191c',
      colorBorder: '#342b2f',
      colorBorderSecondary: '#282124',
      colorTextBase: '#f5f1f3',
      colorSuccess: '#a3c783',
      colorWarning: '#f0b955',
      colorError: '#f97066',
      colorInfo: '#93b4d6'
    }
  },
  mono: {
    light: {
      colorPrimary: '#18181b',
      colorLink: '#18181b',
      colorTextLightSolid: '#ffffff',
      colorBgBase: '#f4f4f5',
      colorBgContainer: '#ffffff',
      colorBgElevated: '#ffffff',
      colorBorder: '#d4d4d8',
      colorBorderSecondary: '#e4e4e7',
      colorTextBase: '#09090b',
      colorSuccess: '#4b6a30',
      colorWarning: '#8f5b00',
      colorError: '#b42318',
      colorInfo: '#38556f'
    },
    dark: {
      colorPrimary: '#f4f4f5',
      colorLink: '#fafafa',
      colorTextLightSolid: '#09090b',
      colorBgBase: '#09090b',
      colorBgContainer: '#141417',
      colorBgElevated: '#1b1b1f',
      colorBorder: '#2e2e34',
      colorBorderSecondary: '#242429',
      colorTextBase: '#fafafa',
      colorSuccess: '#a3c783',
      colorWarning: '#f0b955',
      colorError: '#f97066',
      colorInfo: '#93b4d6'
    }
  }
})

/** 纯色方案下 6 款固定主题色的背景与表面层级色表（与 themes/solid.css 严格对齐） */
export const SOLID_SURFACE_PALETTES = Object.freeze({
  ember: {
    light: { canvas: '#f4f3f0', side: '#efeeea', head: '#f7f6f3', surface: '#ffffff', surfaceSubtle: '#f8f7f4', border: '#e7e5e0', borderHighlight: '#dbd8d2' },
    dark: { canvas: '#0b0b0c', side: '#0e0e10', head: '#0e0e10', surface: '#141416', surfaceSubtle: '#1a1a1d', border: '#202024', borderHighlight: '#2c2c31' }
  },
  glacier: {
    light: { canvas: '#f2f5f8', side: '#eaeff5', head: '#f5f8fb', surface: '#ffffff', surfaceSubtle: '#f7f9fc', border: '#dce3ec', borderHighlight: '#cbd5e1' },
    dark: { canvas: '#0a0d12', side: '#0d1117', head: '#0d1117', surface: '#131922', surfaceSubtle: '#19212d', border: '#212b38', borderHighlight: '#2a3646' }
  },
  jade: {
    light: { canvas: '#f1f5f3', side: '#e9efec', head: '#f4f8f6', surface: '#ffffff', surfaceSubtle: '#f6faf8', border: '#d8e4dd', borderHighlight: '#cad8d0' },
    dark: { canvas: '#090e0c', side: '#0c1310', head: '#0c1310', surface: '#121b17', surfaceSubtle: '#17231e', border: '#1f2e27', borderHighlight: '#283b32' }
  },
  iris: {
    light: { canvas: '#f4f3f8', side: '#eceaf3', head: '#f6f5fa', surface: '#ffffff', surfaceSubtle: '#f8f7fc', border: '#dfdbe9', borderHighlight: '#d2cde0' },
    dark: { canvas: '#0b0a10', side: '#0f0d16', head: '#0f0d16', surface: '#15131f', surfaceSubtle: '#1c1929', border: '#252136', borderHighlight: '#302b46' }
  },
  crimson: {
    light: { canvas: '#f5f3f4', side: '#efecee', head: '#f8f6f7', surface: '#ffffff', surfaceSubtle: '#faf8f9', border: '#e5dfe2', borderHighlight: '#d8d0d4' },
    dark: { canvas: '#0c0a0b', side: '#100d0f', head: '#100d0f', surface: '#171315', surfaceSubtle: '#1f191c', border: '#282124', borderHighlight: '#342b2f' }
  },
  mono: {
    light: { canvas: '#f4f4f5', side: '#ececee', head: '#f7f7f8', surface: '#ffffff', surfaceSubtle: '#fafafa', border: '#e4e4e7', borderHighlight: '#d4d4d8' },
    dark: { canvas: '#09090b', side: '#0c0c0e', head: '#0c0c0e', surface: '#141417', surfaceSubtle: '#1b1b1f', border: '#242429', borderHighlight: '#2e2e34' }
  }
})

/** 纯色方案下 Electron 窗口首帧底色与标题栏按钮色（与 window-theme-palettes.ts 对齐） */
export const SOLID_WINDOW_PALETTES = Object.freeze({
  ember: { lightCanvas: '#f4f3f0', darkCanvas: '#0b0b0c', lightSymbol: '#55555c', darkSymbol: '#a0a0a8' },
  glacier: { lightCanvas: '#f2f5f8', darkCanvas: '#0a0d12', lightSymbol: '#475569', darkSymbol: '#94a3b8' },
  jade: { lightCanvas: '#f1f5f3', darkCanvas: '#090e0c', lightSymbol: '#495a52', darkSymbol: '#9ab0a5' },
  iris: { lightCanvas: '#f4f3f8', darkCanvas: '#0b0a10', lightSymbol: '#534d69', darkSymbol: '#a59fbd' },
  crimson: { lightCanvas: '#f5f3f4', darkCanvas: '#0c0a0b', lightSymbol: '#574f53', darkSymbol: '#aba0a5' },
  mono: { lightCanvas: '#f4f4f5', darkCanvas: '#09090b', lightSymbol: '#52525b', darkSymbol: '#a1a1aa' }
})

export const SOLID_SCHEME = validateThemeScheme({
  id: 'solid',
  nameKey: 'settings.appearance.schemes.solid.name',
  descKey: 'settings.appearance.schemes.solid.desc',
  order: 10,
  accentPolicy: 'inherit',
  supportedModes: ['light', 'dark'],
  iconStyle: 'earth-tinted',
  supportsPerPluginColor: false,
  previewMeta: {
    badges: ['orange', 'olive', 'slate']
  },
  getSurfacePalette(isDark, accent) {
    const palette = Object.hasOwn(SOLID_SURFACE_PALETTES, accent)
      ? SOLID_SURFACE_PALETTES[accent]
      : SOLID_SURFACE_PALETTES.ember
    return isDark ? palette.dark : palette.light
  },
  getAntdTokens(isDark, accent) {
    const palette = Object.hasOwn(SOLID_ANTD_TOKENS, accent)
      ? SOLID_ANTD_TOKENS[accent]
      : SOLID_ANTD_TOKENS.ember
    return isDark ? palette.dark : palette.light
  },
  getWindowPalette(isDark, accent) {
    const palette = Object.hasOwn(SOLID_WINDOW_PALETTES, accent)
      ? SOLID_WINDOW_PALETTES[accent]
      : SOLID_WINDOW_PALETTES.ember
    return {
      canvas: isDark ? palette.darkCanvas : palette.lightCanvas,
      symbol: isDark ? palette.darkSymbol : palette.lightSymbol
    }
  }
})
