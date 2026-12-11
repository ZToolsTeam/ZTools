/**
 * 积木 Z 品牌图标库：插件 / 分类统一使用 24 网格线性图标 + 大地色底块。
 * 前 16 个图形来自设计稿「插件与分类图标体系」，其余按同一规范补齐
 * （线宽 1.8、圆角端点、避免实心大色块）。
 *
 * 每个图形是 SVG 子元素描述数组：[标签, 属性]，由 BrandGlyph.vue 渲染，
 * 不使用 v-html，避免把字符串当作 HTML 注入。
 */

import { getCategoryId, isAllCategory } from './pluginCategories'
import { KEYWORD_GLYPHS } from './brandIcons.zh-data'

const p = (d) => ['path', { d }]
const r = (x, y, width, height, rx) => ['rect', { x, y, width, height, rx }]
const c = (cx, cy, rr) => ['circle', { cx, cy, r: rr }]

export const GLYPHS = Object.freeze({
  // ===== 设计稿原有图形 =====
  clipboard: [r(5, 4.5, 14, 16.5, 2.5), r(9, 3, 6, 3.5, 1.2), p('M9 11h6M9 15h4')],
  superclip: [p('M8 3.5h9.5A2.5 2.5 0 0 1 20 6v9.5'), r(4, 7, 12.5, 14, 2.5), p('M7.5 12h5.5M7.5 16h3.5')],
  snippet: [r(3, 4.5, 18, 15, 2.5), p('M13 8l-3.5 4.5h5L11 16.5')],
  filesearch: [p('M10.5 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v2.5'), p('M14 3v5h5'), c(15, 15.5, 3), p('m17.2 17.7 2.8 2.8')],
  window: [r(3, 4, 18, 16, 2.5), p('M11 4v16M11 12h10')],
  json: [p('M8.5 4H8a2.5 2.5 0 0 0-2.5 2.5v3L3.5 12l2 2.5v3A2.5 2.5 0 0 0 8 20h.5'), p('M15.5 4h.5a2.5 2.5 0 0 1 2.5 2.5v3l2 2.5-2 2.5v3A2.5 2.5 0 0 1 16 20h-.5')],
  color: [p('M12 3.5s6.5 6.2 6.5 10.8a6.5 6.5 0 0 1-13 0C5.5 9.7 12 3.5 12 3.5z'), p('M9 14.5a3 3 0 0 0 3 3')],
  process: [r(6, 6, 12, 12, 2), r(9.5, 9.5, 5, 5, 1), p('M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3')],
  translate: [p('M3 5.5h10M8 3.5v2M5 8.5c1 2.5 3.2 4.5 6 5.5M11 5.5c-.6 3.6-2.8 6.6-6.5 8.5'), p('m12 21 4-9 4 9M13.4 18h5.2')],
  ocr: [p('M3 8V5.5A2.5 2.5 0 0 1 5.5 3H8M16 3h2.5A2.5 2.5 0 0 1 21 5.5V8M21 16v2.5a2.5 2.5 0 0 1-2.5 2.5H16M8 21H5.5A2.5 2.5 0 0 1 3 18.5V16'), p('M8 9h8M12 9v7')],
  pdf: [p('M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z'), p('M14 3v5h5M9 13h6M9 17h4')],
  qr: [r(3.5, 3.5, 6.5, 6.5, 1.5), r(14, 3.5, 6.5, 6.5, 1.5), r(3.5, 14, 6.5, 6.5, 1.5), p('M14 14h2.5v2.5M20.5 14v.01M14 20.5h.01M17.5 20.5h3v-3')],
  crop: [p('M6.5 3v12.5a2 2 0 0 0 2 2H21'), p('M3 6.5h12.5a2 2 0 0 1 2 2V21')],
  trash: [p('M4 6.5h16M9.5 6.5v-2h5v2'), p('m6.5 6.5.9 12.6A2 2 0 0 0 9.4 21h5.2a2 2 0 0 0 2-1.9l.9-12.6'), p('M10.5 11v5.5M13.5 11v5.5')],
  plaintext: [p('M5 6.5V5h14v1.5'), p('M12 5v14M9 19h6')],

  // ===== 按同一规范补齐 =====
  calculator: [r(5, 3, 14, 18, 2.5), r(8, 6, 8, 3.5, 1), p('M8.5 13.5h.01M12 13.5h.01M15.5 13.5h.01M8.5 17h.01M12 17h.01M15.5 17h.01')],
  power: [p('M12 3v8'), p('M6.6 6.6a7.5 7.5 0 1 0 10.8 0')],
  link: [p('M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1'), p('M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1')],
  settings: [p('M4 7h9M17 7h3M4 17h3M11 17h9'), c(15, 7, 2), c(9, 17, 2)],
  update: [p('M20 11.5A8 8 0 0 0 5.6 6.6L4 8.2'), p('M4 4v4.2h4.2'), p('M4 12.5a8 8 0 0 0 14.4 4.9l1.6-1.6'), p('M20 20v-4.2h-4.2')],
  user: [c(12, 8.5, 3.5), p('M5 20a7 7 0 0 1 14 0')],
  team: [c(9, 8.5, 3), p('M3.5 19.5a5.5 5.5 0 0 1 11 0'), p('M15.5 5.8a3 3 0 0 1 0 5.4M17 14.2a5.5 5.5 0 0 1 3.5 5.3')],
  chart: [p('M4 4v16h16'), p('M8 15v-3M12 15V8M16 15v-5')],
  spark: [p('M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9z'), p('M18.5 16.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z')],
  terminal: [r(3, 4.5, 18, 15, 2.5), p('m7 9.5 3 2.5-3 2.5M12.5 15h4.5')],
  emoji: [c(12, 12, 8.5), p('M8.5 14.5a4.5 4.5 0 0 0 7 0'), p('M9 9.5h.01M15 9.5h.01')],
  note: [p('M5 5.5A2.5 2.5 0 0 1 7.5 3h9A2.5 2.5 0 0 1 19 5.5V15l-6 6H7.5A2.5 2.5 0 0 1 5 18.5z'), p('M13 21v-4a2 2 0 0 1 2-2h4'), p('M8.5 8h7M8.5 11.5h4')],
  taskbar: [r(3, 4, 18, 16, 2.5), p('M3 16h18M7 18h.01M10 18h.01')],
  apps: [r(3.5, 3.5, 7, 7, 2), r(13.5, 3.5, 7, 7, 2), r(3.5, 13.5, 7, 7, 2), r(13.5, 13.5, 7, 7, 2)],
  book: [p('M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z'), p('M4 20.5A2.5 2.5 0 0 0 6.5 21H20'), p('M8.5 7.5h7')],
  branch: [c(6.5, 5.5, 2), c(6.5, 18.5, 2), c(17.5, 7.5, 2), p('M6.5 7.5v9'), p('M17.5 9.5a6 6 0 0 1-6 6h-3')],
  gauge: [p('M4.5 17a8.5 8.5 0 1 1 15 0'), p('m12 13 4-4.5'), c(12, 13, 1.2)],
  package: [p('M12 3 4 7.2v9.6L12 21l8-4.2V7.2z'), p('M4 7.2 12 11.5l8-4.3M12 11.5V21')],
  currency: [c(12, 12, 8.5), p('M9 7.5l3 4 3-4M12 11.5v5.5M9.5 12.5h5M9.5 15h5')],
  lock: [r(5, 10.5, 14, 10, 2.5), p('M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3'), p('M12 14.5v2.5')],
  wifi: [p('M3 9a13 13 0 0 1 18 0'), p('M6 12.5a8.5 8.5 0 0 1 12 0'), p('M9 16a4 4 0 0 1 6 0'), p('M12 19.5h.01')],
  speaker: [p('M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z'), p('M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11')],
  keyboard: [r(2.5, 6, 19, 12, 2.5), p('M6 10h.01M9.5 10h.01M13 10h.01M16.5 10h.01M8 14h8')],
  download: [p('M12 4v11'), p('m7.5 10.5 4.5 4.5 4.5-4.5'), p('M5 20h14')],
  pulse: [p('M3 12h4l2.5-6 5 12 2.5-6h4')],
  broom: [p('M14.5 3.5l-4 7'), p('M8 10.5h7.5l1.5 10H6.5z'), p('M10 15v5.5M13 15v5.5')],
  disk: [c(12, 12, 8.5), p('M12 3.5V12h8.5')],
  chat: [p('M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.5A7.5 7.5 0 1 1 20 11.5z')],
  shield: [p('M12 21s7-3.5 7-9V5.5L12 3 5 5.5V12c0 5.5 7 9 7 9z')],
  rename: [p('M4 7.5h10M4 12h7M4 16.5h5'), p('m14.5 19.5 5.5-5.5-2-2-5.5 5.5-.5 2.5z')],
  video: [r(3, 6, 13, 12, 2.5), p('m16 10.5 5-3v9l-5-3')],
  audio: [p('M9 18.5V6l11-2.5V16'), c(6.5, 18.5, 2.5), c(17.5, 16, 2.5)],
  cube: [p('M12 3 4 7.2v9.6L12 21l8-4.2V7.2z'), p('M4 7.2 12 11.5l8-4.3M12 11.5V21')],
  folder: [p('M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z')],
  // 导航图标
  home: [p('M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z'), p('M9.5 20v-5.5h5V20')],
  store: [p('M5 8h14l-1.1 11.1a1 1 0 0 1-1 .9H7.1a1 1 0 0 1-1-.9z'), p('M9 10V6.8a3 3 0 0 1 6 0V10')],
  // 分类图标
  wrench: [p('M14.5 6.5a4 4 0 0 0 5 5L13 18a2.1 2.1 0 0 1-3-3l6.5-6.5'), p('M14.5 6.5 17.5 3.5 20.5 6.5 17.5 9.5'), p('M7.5 13 3.5 17a2.1 2.1 0 0 0 3 3l4-4')],
  briefcase: [r(3, 7, 18, 13, 2.5), p('M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7M3 12.5h18')],
  image: [r(3, 4, 18, 16, 2.5), c(9, 10, 1.6), p('m21 16-5-5-8 9')],
  grid: [r(3.5, 3.5, 7, 7, 2), r(13.5, 3.5, 7, 7, 2), r(3.5, 13.5, 7, 7, 2), r(13.5, 13.5, 7, 7, 2)],
  clock: [c(12, 12, 8.5), p('M12 7.5V12l3 2')],
  key: [c(8, 15, 4), p('M10.8 12.2 19 4M15.5 7.5l2.5 2.5M17.5 5.5 20 8')],
  check: [r(4, 4, 16, 16, 3), p('m8.5 12 2.5 2.5 4.5-5')],
  diff: [r(3.5, 4, 7, 16, 2), r(13.5, 4, 7, 16, 2), p('M5.5 9h3M15.5 9h3M17 7.5v3M15.5 15h3')],
  hash: [p('M9.5 4 8 20M16 4l-1.5 16M4.5 9h15M4 15h15')],
  compress: [r(5, 5, 14, 14, 2.5), p('M3 9h3V6M21 9h-3V6M3 15h3v3M21 15h-3v3'), c(9.5, 10, 1.3), p('m18.5 15.5-4-4-5.5 6')],
  archive: [r(4, 4, 16, 4.5, 1.5), p('M5.5 8.5v10a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-10'), p('M12 8.5v7M10.5 11h3M10.5 13.5h3')],
  invoice: [p('M6 3.5h12v17l-2-1.5-2 1.5-2-1.5-2 1.5-2-1.5-2 1.5z'), p('M9.5 8l2.5 2.5L14.5 8M12 10.5v5M9.5 12h5M9.5 14h5')],

  // ===== 阶段二扩充：开发类细分专属线性图形 =====
  docker: [p('M3 13.5h18c-.7 4.2-3.8 6.5-8.5 6.5C7 20 3.7 17.6 3 13.5z'), r(5.5, 9, 4, 4.5, 0.8), r(10, 9, 4, 4.5, 0.8), r(14.5, 9, 4, 4.5, 0.8), r(10, 4.5, 4, 4.5, 0.8)],
  vscode: [p('M16.5 3.5 20.5 5.5v13l-4 2-9-8.5z'), p('M16.5 3.5 4 14.5l2.5 2 10-8'), p('M4 9.5 6.5 7.5l3.5 3')],
  regex: [c(6.5, 16.5, 2.2), p('M15 5v10M10.7 7.5l8.6 5M19.3 7.5l-8.6 5')],
  sql: [p('M5 7c0-1.9 3.1-3.5 7-3.5s7 1.6 7 3.5-3.1 3.5-7 3.5S5 8.9 5 7z'), p('M5 7v10c0 1.9 3.1 3.5 7 3.5s7-1.6 7-3.5V7'), p('M5 12c0 1.9 3.1 3.5 7 3.5s7-1.6 7-3.5')],
  curl: [p('M4.5 8.5h14.5m-3.5-3.5 3.5 3.5-3.5 3.5'), p('M19.5 15.5H5m3.5-3.5L5 15.5 8.5 19')],
  env: [r(3, 4.5, 18, 15, 2.5), p('M7 9.5h3.5M7 14.5h3.5M13 8.5h4M13 11h4M13 14.5h4')],
  jwt: [c(5.5, 12, 2.3), c(12, 12, 2.3), c(18.5, 12, 2.3), p('M7.8 12h1.9M14.3 12h1.9M12 5v2.5M12 16.5V19')],
  chmod: [r(3.5, 3.5, 17, 17, 2.5), p('M3.5 9.2h17M3.5 14.8h17M9.2 3.5v17M14.8 3.5v17')],
  flask: [p('M9.5 3.5h5M10.5 3.5v5.2l-5.2 8.3A2 2 0 0 0 7 20h10a2 2 0 0 0 1.7-3l-5.2-8.3V3.5'), p('M7.5 14.5h9'), c(11, 17.2, 0.7)],
  pen: [p('m12 19 7-7-3-3-7 7-1 4z'), p('m18 13-1.5-7.5L4 4l1.5 12.5L13 18'), p('m4 4 6.5 6.5'), c(11.5, 11.5, 1.5)],
  uuid: [r(3, 5, 18, 14, 2.5), r(6, 8.5, 4, 7, 1), p('M13 9.5h5M13 12h3.5M13 14.5h5')],
  base64: [r(3, 4.5, 18, 15, 2.5), p('M12 4.5v15'), c(7, 9, 1.2), p('M4 16.5l3.5-3.5 3 3'), p('M15 9h3.5M15 12.5h3.5M15 16h2.5')],
  textcode: [p('m8 7.5-4.5 4.5L8 16.5'), p('m16 7.5 4.5 4.5-4.5 4.5'), p('m14 5.5-4 13')],
  markdown: [r(2.5, 5, 19, 14, 2.5), p('M5.5 15V9l3 3.5L11.5 9v6'), p('M16.5 9v6m-2.2-2.2 2.2 2.2 2.2-2.2')],
  port: [p('M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-3l-1.5 2.5h-5L8 17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z'), p('M8.5 8.5v3M12 8.5v3M15.5 8.5v3')],

  // ===== 阶段二扩充：网络类细分专属线性图形 =====
  dns: [c(12, 12, 8.5), p('M3.8 12h16.4M12 3.5a12.5 12.5 0 0 1 0 17M12 3.5a12.5 12.5 0 0 0 0 17')],
  hosts: [r(3.5, 4, 17, 16, 2.5), p('M3.5 9h17M11 9v11M6.5 13h2M14 13h4M6.5 16.5h2M14 16.5h4')],
  radar: [c(12, 12, 8.5), p('M12 12l5.8-5.8'), c(12, 12, 4.5), c(12, 12, 1)],
  tunnel: [p('M5.5 18V9.5a6.5 6.5 0 0 1 13 0V18'), p('M9 18v-6.5a3 3 0 0 1 6 0V18'), p('M3 18h18M12 14v4')],
  cert: [p('M12 21s7-3.5 7-9V5.5L12 3 5 5.5V12c0 5.5 7 9 7 9z'), p('m9 12 2 2 4.5-4.5')],
  beam: [p('M20 4 3.5 10.8l6.5 2.4 2.4 6.5z'), p('M10 13.2 20 4')],
  bookmark: [p('M6 4.5A2 2 0 0 1 8 2.5h8a2 2 0 0 1 2 2V21l-6-4-6 4z')],
  history: [p('M4 12a8 8 0 1 0 2.3-5.6L4 8.5'), p('M4 4v4.5h4.5'), p('M12 7.5V12l3 2')],
  trend: [p('M3.5 17.5 9.5 11.5l4 4 7-8'), p('M15.5 7.5h5v5')],
  adapter: [r(3.5, 6, 17, 11, 2), p('M7 17v2.5M10.5 17v2.5M14 17v2.5M17.5 17v2.5'), r(7.5, 9, 5, 5, 1), p('M15.5 10.5h2M15.5 13h2')],
  rescue: [r(3.5, 4.5, 17, 15, 3), p('M12 8.5v7M8.5 12h7')],

  // ===== 阶段二扩充：效率 / 媒体 / 系统类细分专属线性图形 =====
  pomodoro: [c(12, 13.5, 7), p('M12 6.5c0-2 1.2-3 2.5-3.5M12 6.5C11 5 9.5 4.5 8 5'), p('M12 10.5v3.5l2.5 1.5')],
  worldclock: [p('M12 20a8 8 0 1 1 8-8'), p('M4.5 12h8M12 4a11 11 0 0 0 0 16M12 4a11 11 0 0 1 2.8 5'), c(17, 17, 4), p('M17 15v2l1.5 1')],
  calendar: [r(3.5, 5, 17, 15.5, 2.5), p('M8 3v4M16 3v4M3.5 10h17'), p('M8 14h.01M12 14h.01M16 14h.01M8 17.5h.01M12 17.5h.01')],
  stack: [p('M12 4 3.5 8.5 12 13l8.5-4.5z'), p('M3.5 12.5 12 17l8.5-4.5'), p('M3.5 16.5 12 21l8.5-4.5')],
  watermark: [p('M9.5 12V8.5a2.5 2.5 0 0 1 5 0V12'), r(4.5, 12, 15, 5, 1.8), p('M4 20h16')],
  table: [r(3.5, 4.5, 17, 15, 2.5), p('M3.5 9.5h17M3.5 14.5h17M9.5 9.5v10M15 9.5v10')],
  formula: [p('M18 5.5H6.5l6 6.5-6 6.5H18'), p('M18 5.5v2M18 16.5v2')],
  record: [c(12, 12, 8.5), c(12, 12, 3.8)],
  caffeine: [p('M4.5 9h11.5v5.5a5 5 0 0 1-5 5H9.5a5 5 0 0 1-5-5z'), p('M16 10h2a2.5 2.5 0 0 1 0 5h-2'), p('M8 4.5v2M12 4v2.5')],
  font: [p('M3.5 18 8 6l4.5 12M5.2 14.5h5.6'), p('M15.2 11.2a2.8 2.8 0 0 1 4.8 2V18'), p('M20 14.8h-2.5a2 2 0 1 0 0 3.2H20')],
  unlock: [r(5, 10.5, 14, 10, 2.5), p('M8.5 10.5V7.5a3.5 3.5 0 0 1 6.7-1.4'), p('M12 14.5v2.5')],
  rocket: [p('M12 3.5c3.5 2 5 5.5 5 10l-2.5 2.5h-5L7 13.5c0-4.5 1.5-8 5-10z'), p('M7 13.5 4.5 16v2.5l3-1M17 13.5l2.5 2.5v2.5l-3-1M10 19.5l2 1.5 2-1.5'), c(12, 10.5, 1.6)],
  monitor: [r(3, 4.5, 18, 12.5, 2), p('M8.5 20h7M12 17v3'), c(12, 10.8, 2.2)],
  timer: [c(12, 13.5, 7.5), p('M9.5 3h5M12 3v3M12 13.5l3-3M17.5 8l1.5-1.5')],
  stopcircle: [c(12, 12, 8.5), p('m9 9 6 6m0-6-6 6')],
  sync: [p('M3 7.5A2 2 0 0 1 5 5.5h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'), p('M9 12.5h6m-2-2 2 2-2 2')],
  recover: [p('M5.5 12A6.5 6.5 0 1 0 12 5.5H7.5'), p('M10 3 7.5 5.5 10 8'), p('M12 10v5M9.5 12.5 12 15l2.5-2.5')],
  backup: [r(3.5, 4.5, 17, 15, 2.5), p('M3.5 10h17M12 13v4M9.5 15.5 12 13l2.5 2.5M8 7.2h.01M11 7.2h.01')],
  move: [p('M3 7.5A2 2 0 0 1 5 5.5h3.5l1.5 2H15a2 2 0 0 1 2 2v1'), p('M3 7.5V16a2 2 0 0 0 2 2h6'), p('M13 15h8m-3-3 3 3-3 3')],
  scissors: [c(7, 7, 2.5), c(7, 17, 2.5), p('M9.1 8.4 19.5 17.5M9.1 15.6 19.5 6.5')],
  magic: [p('m4.5 19.5 11-11 2.5 2.5-11 11z'), p('M14.5 4.5v2.5M13.2 5.8h2.6M19.5 10.5v2.5M18.2 11.8h2.6M9 4.5v2M8 5.5h2')],
  filetext: [p('M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z'), p('M14 3v5h5M8.5 12h7M8.5 15.5h7M8.5 18.5h4.5')],
  office: [r(4, 4, 11, 13, 2), p('M15 8h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-1'), p('M7 9h5M7 12.5h3.5')],
  hotkeys: [p('M8.5 8.5H6.5a2 2 0 1 1 2-2v11a2 2 0 1 1-2-2h11a2 2 0 1 1-2 2v-11a2 2 0 1 1 2 2h-11')],
  contextmenu: [r(4, 3.5, 16, 17, 2.5), p('M7.5 8h9M7.5 12h9M7.5 16h5.5'), c(16.5, 16, 1)]
})

/** 每个图形的底块色调（与 theme.css 中 --rc-h-<hue>-bg / -fg 对应） */
export const GLYPH_HUES = Object.freeze({
  clipboard: 'orange', superclip: 'clay', snippet: 'amber', filesearch: 'slate', window: 'slate',
  json: 'olive', color: 'clay', process: 'neutral', translate: 'olive', ocr: 'amber', pdf: 'clay',
  qr: 'neutral', crop: 'orange', trash: 'neutral', plaintext: 'ochre',
  calculator: 'ochre', power: 'neutral', link: 'slate', settings: 'neutral', update: 'olive',
  user: 'neutral', team: 'slate', chart: 'amber', spark: 'orange', terminal: 'neutral',
  emoji: 'amber', note: 'ochre', taskbar: 'slate', apps: 'neutral', book: 'olive', branch: 'neutral',
  gauge: 'slate', package: 'ochre', currency: 'olive', lock: 'clay', wifi: 'slate', speaker: 'ochre',
  keyboard: 'neutral', download: 'slate', pulse: 'clay', broom: 'olive', disk: 'amber', chat: 'olive',
  shield: 'clay', rename: 'ochre', video: 'clay', audio: 'amber', cube: 'neutral', folder: 'ochre',
  wrench: 'neutral', briefcase: 'neutral', image: 'neutral', grid: 'neutral', home: 'neutral', store: 'neutral',
  clock: 'slate', key: 'amber', check: 'olive', diff: 'slate', hash: 'clay',
  compress: 'amber', archive: 'ochre', invoice: 'clay',
  // 阶段二新增图形的大地色兜底（供纯色方案复用）
  docker: 'slate', vscode: 'slate', regex: 'amber', sql: 'slate', curl: 'olive',
  env: 'olive', jwt: 'clay', chmod: 'ochre', flask: 'amber', pen: 'orange',
  uuid: 'slate', base64: 'clay', textcode: 'olive', markdown: 'neutral', port: 'slate',
  dns: 'slate', hosts: 'olive', radar: 'olive', tunnel: 'slate', cert: 'olive',
  beam: 'orange', bookmark: 'amber', history: 'slate', trend: 'orange', adapter: 'slate', rescue: 'clay',
  pomodoro: 'clay', worldclock: 'slate', calendar: 'orange', stack: 'amber', watermark: 'clay',
  table: 'olive', formula: 'amber', record: 'clay', caffeine: 'ochre', font: 'ochre',
  unlock: 'amber', rocket: 'orange', monitor: 'slate', timer: 'clay', stopcircle: 'clay',
  sync: 'olive', recover: 'olive', backup: 'slate', move: 'orange', scissors: 'orange',
  magic: 'amber', filetext: 'ochre', office: 'slate', hotkeys: 'amber', contextmenu: 'neutral'
})

/** 官方插件 → 图形。第三方插件不在此表中，保留作者自己的图标 */
export const OFFICIAL_PLUGIN_GLYPHS = Object.freeze({
  // 新增插件复用现有品牌图形。
  'file-unlock': 'lock',
  'startup-manager': 'power',
  'monitor-control': 'window',
  'caffeine': 'power',
  'dns-benchmark': 'wifi',
  'hotkey-radar': 'keyboard',
  'folder-sync': 'folder',
  'browser-bookmarks': 'book',
  'paste-stack': 'clipboard',
  'office-slim': 'note',
  'font-manager': 'plaintext',
  'file-inspector': 'filesearch',
  'media-metadata': 'image',
  'id-watermark': 'image',
  'table-converter': 'grid',
  'pomodoro-focus': 'clock',
  'vscode-projects': 'terminal',
  'hosts-switcher': 'wifi',
  'env-manager': 'terminal',
  'docker-manager': 'package',
  'lan-scanner': 'wifi',
  'ssh-proxy-helper': 'lock',
  'regex-cron': 'json',
  'linux-http-dict': 'book',
  'git-helper': 'branch',
  'sql-helper': 'json',
  'mock-data': 'cube',
  'jwt-url-codec': 'key',
  'curl-http': 'terminal',
  'ssl-domain-check': 'shield',
  'svg-icon-studio': 'image',
  'chmod-cidr-calc': 'terminal',

  'clipboard-history': 'clipboard',
  'clipboard-manager': 'clipboard',
  snippets: 'snippet',
  'window-management': 'window',
  'window-manager': 'window',
  'everything-file-search': 'filesearch',
  'everything-search': 'filesearch',
  calculator: 'calculator',
  system: 'power',
  'system-tools': 'power',
  quicklinks: 'link',
  'json-format': 'json',
  'qr-code': 'qr',
  'color-picker': 'color',
  'screen-color-picker': 'color',
  screenshot: 'crop',
  'google-translate': 'translate',
  'raycast-settings': 'settings',
  'raycast-core': 'update',
  'raycast-wrapped': 'chart',
  'trial-nudges': 'spark',
  'windows-shortcuts': 'terminal',
  'emoji-picker': 'emoji',
  translator: 'translate',
  notes: 'note',
  'windows-run': 'terminal',
  'windows-taskbar': 'taskbar',
  screenshots: 'crop',
  applications: 'apps',
  dictionary: 'book',
  github: 'branch',
  obsidian: 'note',
  speedtest: 'gauge',
  winget: 'package',
  'currency-exchange': 'currency',
  'password-vault': 'lock',
  'wifi-password-reveal': 'wifi',
  'audio-device': 'speaker',
  'clean-keyboard': 'keyboard',
  'downloads-manager': 'download',
  'process-monitor': 'pulse',
  'software-manager': 'package',
  cleaner: 'broom',
  'disk-analyzer': 'disk',
  'wechat-cleaner': 'chat',
  'qq-cleaner': 'chat',
  'flow-guard': 'shield',
  'hardware-info': 'process',
  'batch-rename': 'rename',
  'batch-video': 'video',
  'batch-audio': 'audio',
  pdf: 'pdf',
  'multi-download': 'download',
  'video-downloader': 'video',
  ocr: 'ocr',
  'apple-shortcuts': 'spark',
  navigation: 'window',
  homebrew: 'package',
  'script-commands': 'terminal',
  'raycast-focus': 'gauge',
  calendar: 'note',
  'web-searches': 'link',
  'network-adapter': 'wifi',
  'network-rescue': 'shield',
  'context-menu': 'window',
  'wechat-multi': 'chat',
  'lan-share': 'qr',
  mover: 'folder',
  'data-recovery': 'update',
  shredder: 'trash',
  'system-backup': 'package',
  'sqlite-plugin': 'disk',
  'ai-image': 'image',
  'ai-video': 'video',
  record: 'video',
  'file-compare': 'diff',
  timestamp: 'clock',
  base64image: 'image',
  'crypto-tool': 'hash',
  'google-auth': 'key',
  memo: 'note',
  todo: 'check',
  'batch-image': 'compress',
  'archive-manager': 'archive',
  'invoice-assistant': 'invoice',

  // 补齐仓库中活跃官方 / DLL 插件（确保纯色方案同样识别为官方插件）
  'batch-text-convert': 'textcode',
  boost: 'rocket',
  'browser-history': 'history',
  'exchange-rate': 'currency',
  'formula-ocr': 'formula',
  hosts: 'hosts',
  'hot-trends': 'trend',
  'image-editor': 'scissors',
  'image-tool': 'image',
  'kill-process': 'stopcircle',
  'md-to-office': 'office',
  'port-manager': 'port',
  'quick-folders': 'folder',
  screencapture: 'crop',
  'shutdown-timer': 'timer',
  'super-markdown': 'markdown',
  'text-formatter': 'filetext',
  'uuid-generator': 'uuid',
  'world-clock': 'worldclock'
})

/** 侧边栏 / 市场分类（标准 categoryId 主键）→ 图形 */
export const CATEGORY_GLYPHS = Object.freeze({
  all: 'grid',
  system: 'wrench',
  productivity: 'briefcase',
  files: 'folder',
  media: 'image',
  developer: 'terminal',
  network: 'wifi',
  security: 'shield',
  other: 'apps'
})

/** 按标准 categoryId 或旧中文分类名解析侧边栏分类图形 */
export function getCategoryGlyph(categoryIdOrName) {
  if (isAllCategory(categoryIdOrName)) return CATEGORY_GLYPHS.all
  if (typeof categoryIdOrName === 'string' && Object.hasOwn(CATEGORY_GLYPHS, categoryIdOrName.trim())) {
    return CATEGORY_GLYPHS[categoryIdOrName.trim()]
  }
  const id = getCategoryId(categoryIdOrName)
  return CATEGORY_GLYPHS[id] || 'folder'
}

export function isGlyph(kind) {
  return typeof kind === 'string' && Object.hasOwn(GLYPHS, kind)
}

/**
 * 解析插件应使用的品牌图形；不是官方插件（或未登记）时返回空字符串，由调用方回退到插件自带图标。
 * @param {object|string|null|undefined} plugin
 */
export function resolvePluginGlyph(plugin) {
  const id = typeof plugin === 'string' ? plugin : (plugin?.pluginId || plugin?.id || '')
  const key = String(id).trim().toLowerCase()
  return Object.hasOwn(OFFICIAL_PLUGIN_GLYPHS, key) ? OFFICIAL_PLUGIN_GLYPHS[key] : ''
}

export function glyphHue(kind) {
  return Object.hasOwn(GLYPH_HUES, kind) ? GLYPH_HUES[kind] : 'neutral'
}

/** 内置命令（useCommandSearch 中的静态条目）→ 图形 */
export const COMMAND_GLYPHS = Object.freeze({
  'system-settings': 'settings',
  'everything-search': 'filesearch',
  'system-dashboard': 'apps',
  'developer-create-extension': 'terminal',
  'developer-github-repo': 'branch'
})

/**
 * 搜索结果条目（插件 / 命令 / 文件）应使用的图形：官方插件 > 内置命令 > 文件夹 / 文件；其余返回空字符串。
 * @param {object|null|undefined} item
 */
export function resolveItemGlyph(item) {
  if (!item || typeof item !== 'object') return ''
  const fromPlugin = resolvePluginGlyph(item.pluginId || '')
  if (fromPlugin) return fromPlugin
  const key = typeof item.key === 'string' ? item.key : ''
  if (Object.hasOwn(COMMAND_GLYPHS, key)) return COMMAND_GLYPHS[key]
  // 文件结果：文件夹 / 通用文档（pdf 图形即带折角的文档轮廓）
  if (item.type === 'file') {
    if (item.isApplication) return item.icon?.startsWith('data:image/') ? '' : 'apps'
    if (item.isDir) return 'folder'
    const fileGlyphs = { 'fa-file-image-o': 'image', 'fa-file-audio-o': 'audio', 'fa-file-video-o': 'video', 'fa-file-code-o': 'terminal' }
    return fileGlyphs[item.faIcon] || 'pdf'
  }
  return ''
}

/**
 * 没有自带图标的第三方插件：按名称关键词挑一个同风格的线性图形（放在中性底块里，与官方插件的彩色底块区分）。
 * 静态关键词表独立维护在 brandIcons.zh-data.js 中；都不匹配时返回空字符串，由调用方显示默认立方体。
 */
export function resolveKeywordGlyph(name) {
  const text = String(name || '').toLowerCase()
  if (!text) return ''
  for (const [keyword, glyph] of KEYWORD_GLYPHS) {
    if (text.includes(keyword)) return glyph
  }
  return ''
}
