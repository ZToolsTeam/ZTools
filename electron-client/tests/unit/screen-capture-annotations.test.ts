import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

interface Point {
  x: number
  y: number
}

interface AnnotationItem {
  id: string
  type: string
  color?: string
  strokeWidth?: number
  x?: number
  y?: number
  width?: number
  height?: number
  filled?: boolean
  x1?: number
  y1?: number
  x2?: number
  y2?: number
  arrowStyle?: 'classic' | 'tapered'
  lineStyle?: 'solid' | 'dashed'
  points?: Point[]
  opacity?: number
  shape?: 'rect' | 'brush'
  mode?: 'mosaic' | 'blur'
  blockSize?: number
  text?: string
  fontSize?: number
  lineHeight?: number
  number?: number
  radius?: number
}

interface CaptureCoreApi {
  HIT_HANDLES: string[]
  TOOL_IDS: string[]
  PRESET_COLORS: string[]
  SIZE_PRESETS: Record<string, Record<string, number>>
  DEFAULT_MAX_HISTORY: number
  normalizeRect: (x1: number, y1: number, x2: number, y2: number, bounds?: Rect) => Rect
  hitTestSelection: (rect: Rect, point: Point, handleRadius?: number) => string
  resizeSelectionRect: (
    originRect: Rect,
    handle: string,
    deltaX: number,
    deltaY: number,
    bounds: Rect,
    keepAspect?: boolean
  ) => Rect
  moveSelectionRect: (originRect: Rect, deltaX: number, deltaY: number, bounds: Rect) => Rect
  nudgeSelectionRect: (
    rect: Rect,
    dx: number,
    dy: number,
    resizeBottomRight: boolean,
    bounds: Rect
  ) => Rect
  toDisplayDipRect: (windowRect: Rect, windowBounds: Rect, displayBounds: Rect) => Rect
  computeToolbarPosition: (
    rect: Rect,
    toolbarSize: { width: number; height: number },
    subToolbarSize: { width: number; height: number } | null,
    viewport: { width: number; height: number },
    margin?: number
  ) => {
    placement: 'bottom' | 'top' | 'inset'
    left: number
    top: number
    subToolbarLeft: number
    subToolbarTop: number
  }
  constrainShapeEndpoint: (x1: number, y1: number, x2: number, y2: number) => Point
  snapLineEndpoint: (x1: number, y1: number, x2: number, y2: number) => Point
  simplifyPoints: (points: Point[], minDist?: number) => Point[]
  computeTaperedArrowGeometry: (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    strokeWidth?: number
  ) => {
    angle: number
    dist: number
    headLen: number
    tailHalfW: number
    neckHalfW: number
    headHalfW: number
    tailLeft: Point
    neckLeft: Point
    wingLeft: Point
    tip: Point
    wingRight: Point
    neckRight: Point
    tailRight: Point
  } | null
  getAnnotationBounds: (item: AnnotationItem) => Rect
  hitTestAnnotation: (items: AnnotationItem[], point: Point, tolerance?: number) => AnnotationItem | null
  translateAnnotation: (item: AnnotationItem, dx: number, dy: number) => AnnotationItem
  AnnotationStore: new (options?: { maxHistory?: number }) => {
    add: (input: Partial<AnnotationItem>) => AnnotationItem | null
    update: (id: string, patchOrFn: Partial<AnnotationItem> | ((item: AnnotationItem) => AnnotationItem)) => AnnotationItem | null
    moveAnnotation: (id: string, dx: number, dy: number) => AnnotationItem | null
    deleteAnnotation: (id: string) => boolean
    eraseAt: (point: Point, tolerance?: number) => AnnotationItem | null
    undo: () => boolean
    redo: () => boolean
    canUndo: () => boolean
    canRedo: () => boolean
    clear: (recordHistory?: boolean) => void
    getItems: () => AnnotationItem[]
    getById: (id: string) => AnnotationItem | null
    hasAnnotations: () => boolean
    getNextStepNumber: () => number
    getHistoryStats: () => { undoCount: number; redoCount: number; itemCount: number }
  }
  renderAnnotations: (ctx: unknown, items: AnnotationItem[], options?: Record<string, unknown>) => void
  renderCompositeToCanvas: (
    backdropCanvas: unknown,
    items: AnnotationItem[],
    displayDipRect: Rect,
    windowOffset: Point,
    scaleX: number,
    scaleY: number,
    createCanvasFn?: (w: number, h: number) => unknown
  ) => unknown
  exportCompositePng: (
    backdropCanvas: unknown,
    items: AnnotationItem[],
    displayDipRect: Rect,
    windowOffset: Point,
    scaleX: number,
    scaleY: number,
    createCanvasFn?: (w: number, h: number) => unknown
  ) => Promise<Uint8Array>
}

function resolvePlatformAsset(filename: string): string {
  const candidates = [
    path.resolve(__dirname, '../../../frontend/public/platform', filename),
    path.resolve(__dirname, '../../../../frontend/public/platform', filename),
    path.resolve(process.cwd(), '../frontend/public/platform', filename),
    path.resolve(process.cwd(), 'frontend/public/platform', filename)
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error(`未找到平台前端资源文件: ${filename}`)
}

function loadCoreViaBrowserGlobal(): CaptureCoreApi {
  const filePath = resolvePlatformAsset('screen-capture-annotations.js')
  const source = fs.readFileSync(filePath, 'utf8')
  const fakeWindow: Record<string, unknown> = {}
  const runner = vm.runInThisContext(
    `(function(window, globalThis, module, exports) {\n${source}\n})`,
    { filename: filePath }
  ) as (win: Record<string, unknown>, g: Record<string, unknown>, mod: undefined, exp: undefined) => void
  runner(fakeWindow, fakeWindow, undefined, undefined)
  return fakeWindow.__ZToolsCaptureCore as CaptureCoreApi
}

function loadCoreViaCommonJs(): CaptureCoreApi {
  const filePath = resolvePlatformAsset('screen-capture-annotations.js')
  const source = fs.readFileSync(filePath, 'utf8')
  const mod = { exports: {} as unknown }
  const runner = vm.runInThisContext(
    `(function(window, globalThis, module, exports) {\n${source}\n})`,
    { filename: filePath }
  ) as (win: undefined, g: undefined, m: { exports: unknown }, exp: unknown) => void
  runner(undefined, undefined, mod, mod.exports)
  return mod.exports as CaptureCoreApi
}

const core = loadCoreViaBrowserGlobal()
const SCREEN_BOUNDS: Rect = { x: 0, y: 0, width: 1920, height: 1080 }

describe('screen-capture-annotations 双环境加载与安全约束', () => {
  it('同时支持浏览器全局 __ZToolsCaptureCore 与 CommonJS module.exports 导出', () => {
    const cjsCore = loadCoreViaCommonJs()
    assert.equal(typeof core.AnnotationStore, 'function')
    assert.equal(typeof cjsCore.AnnotationStore, 'function')
    assert.deepEqual(core.HIT_HANDLES, ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'])
    assert.equal(core.TOOL_IDS.length, 10)
    assert.equal(core.PRESET_COLORS.length, 8)
  })

  it('覆盖层 HTML 严格满足 CSP（无内联脚本、无内联事件属性、无彩色 Emoji）', () => {
    const htmlPath = resolvePlatformAsset('screen-capture-overlay.html')
    const html = fs.readFileSync(htmlPath, 'utf8')

    // 严禁内联 <script> 代码块
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    assert.equal(scriptTags.length, 2, '应仅通过两个外置 defer script 引入核心引擎与覆盖层逻辑')
    for (const match of scriptTags) {
      assert.match(match[1] || '', /src="ztools:\/\/web\/platform\/screen-capture-/, '脚本必须来自 ztools://web/platform/')
      assert.equal((match[2] || '').trim(), '', '禁止存在任何内联脚本内容')
    }

    // 严禁内联 on* 事件属性
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, '禁止内联 HTML 事件属性')

    // 严禁彩色 Emoji（扩展象形符号区间）
    assert.equal(/\p{Extended_Pictographic}/u.test(html), false, '禁止在覆盖层 HTML 中使用彩色 Emoji')

    // Phase 2：验证 #btn-pin 与 #btn-ocr 位于 #btn-save 与 #btn-cancel 之间
    const saveIdx = html.indexOf('id="btn-save"')
    const pinIdx = html.indexOf('id="btn-pin"')
    const ocrIdx = html.indexOf('id="btn-ocr"')
    const cancelIdx = html.indexOf('id="btn-cancel"')
    assert.ok(saveIdx !== -1 && pinIdx !== -1 && ocrIdx !== -1 && cancelIdx !== -1, '覆盖层必须包含 btn-save / btn-pin / btn-ocr / btn-cancel')
    assert.ok(saveIdx < pinIdx && pinIdx < ocrIdx && ocrIdx < cancelIdx, 'btn-pin 与 btn-ocr 必须位于 btn-save 之后、btn-cancel 之前')

    // 工具栏整合结构：一级栏 7 组 + 二级栏形状/线条箭头(含渐宽箭头与虚线)/画笔切换 + 马赛克 2×2 交叉切换
    for (const group of ['shape', 'line', 'pen', 'mosaic', 'text', 'step', 'eraser']) {
      assert.ok(html.includes(`data-tool-group="${group}"`), `主工具栏必须包含 ${group} 分组按钮`)
    }
    for (const variant of ['rect', 'ellipse', 'arrow', 'tapered-arrow', 'line', 'dashed-line', 'brush', 'highlighter']) {
      assert.ok(html.includes(`data-variant="${variant}"`), `二级栏必须包含 ${variant} 子形态切换按钮`)
    }
    assert.ok(html.includes('data-mosaic="mosaic"') && html.includes('data-mosaic="blur"'), '二级栏必须包含马赛克/模糊切换按钮')
    assert.ok(html.includes('data-mosaic-shape="rect"') && html.includes('data-mosaic-shape="brush"'), '二级栏必须包含框选/涂抹切换按钮')

    // 验证覆盖层 JS 语法合法且零彩色 Emoji
    const overlayJsPath = resolvePlatformAsset('screen-capture-overlay.js')
    const overlayJs = fs.readFileSync(overlayJsPath, 'utf8')
    assert.equal(/\p{Extended_Pictographic}/u.test(overlayJs), false, '禁止在覆盖层 JS 中使用彩色 Emoji')
    assert.match(overlayJs, /allowPin:\s*false/, '默认配置必须关闭 allowPin')
    assert.match(overlayJs, /allowOcr:\s*false/, '默认配置必须关闭 allowOcr')
    assert.match(overlayJs, /submitSelection\('pin'\)/, '覆盖层必须支持提交 pin 动作')
    assert.match(overlayJs, /submitSelection\('ocr'\)/, '覆盖层必须支持提交 ocr 动作')
    execFileSync(process.execPath, ['--check', overlayJsPath], { stdio: 'pipe' })
  })

  it('贴图置顶浮窗 HTML 与 JS 严格满足 CSP（无内联脚本、无内联事件属性、无彩色 Emoji 且语法合法）', () => {
    const htmlPath = resolvePlatformAsset('pinned-image-window.html')
    const jsPath = resolvePlatformAsset('pinned-image-window.js')
    const html = fs.readFileSync(htmlPath, 'utf8')
    const js = fs.readFileSync(jsPath, 'utf8')

    // 严禁内联 <script> 代码块，仅允许 screen-capture-annotations.js 与 pinned-image-window.js 两个外置 defer script
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    assert.equal(scriptTags.length, 2, '贴图窗口应仅通过两个外置 defer script 引入标注引擎与窗口逻辑')
    assert.match(scriptTags[0]?.[1] || '', /src="ztools:\/\/web\/platform\/screen-capture-annotations\.js"/, '首脚本必须来自 ztools://web/platform/screen-capture-annotations.js')
    assert.match(scriptTags[1]?.[1] || '', /src="ztools:\/\/web\/platform\/pinned-image-window\.js"/, '次脚本必须来自 ztools://web/platform/pinned-image-window.js')
    for (const tag of scriptTags) {
      assert.match(tag[1] || '', /\bdefer\b/, '贴图外置脚本必须携带 defer')
      assert.equal((tag[2] || '').trim(), '', '禁止存在任何内联脚本内容')
    }

    // 严禁内联 on* 事件属性
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, '贴图窗口禁止内联 HTML 事件属性')

    // 严禁彩色 Emoji（HTML 与 JS 双重检查）
    assert.equal(/\p{Extended_Pictographic}/u.test(html), false, '禁止在贴图窗口 HTML 中使用彩色 Emoji')
    assert.equal(/\p{Extended_Pictographic}/u.test(js), false, '禁止在贴图窗口 JS 中使用彩色 Emoji')

    // 核心交互元素与编辑工具栏契约检查
    for (const id of [
      'image-stage',
      'canvas',
      'annotation-stage',
      'floating-bar',
      'btn-copy',
      'btn-ocr',
      'btn-save',
      'btn-edit-toggle',
      'btn-reset',
      'btn-close',
      'edit-toolbar',
      'edit-sub-toolbar',
      'btn-undo',
      'btn-redo',
      'text-editor',
      'brush-cursor',
      'menu-edit-toggle',
      'context-menu',
      'status-pill',
      'toast'
    ]) {
      assert.ok(html.includes(`id="${id}"`), `贴图窗口必须包含 #${id} 元素`)
    }
    for (const group of ['shape', 'line', 'pen', 'mosaic', 'text', 'step', 'eraser']) {
      assert.ok(html.includes(`data-tool-group="${group}"`), `贴图编辑工具栏必须包含 ${group} 分组按钮`)
    }
    for (const variant of ['rect', 'ellipse', 'arrow', 'tapered-arrow', 'line', 'dashed-line', 'brush', 'highlighter']) {
      assert.ok(html.includes(`data-variant="${variant}"`), `贴图二级属性条必须包含 ${variant} 子形态按钮`)
    }
    assert.match(js, /window\.__ztoolsPinnedImage/, '贴图脚本必须对接 window.__ztoolsPinnedImage 桥接对象')
    assert.match(js, /api\.ready\(\)/, '贴图脚本加载完成后必须调用 api.ready()')
    assert.match(js, /api\.moveBy\(/, '贴图脚本必须支持 moveBy 拖拽平移')
    assert.match(js, /api\.setScale\(/, '贴图脚本必须支持 setScale 缩放')
    assert.match(js, /api\.setOpacity\(/, '贴图脚本必须支持 setOpacity 调透明度')
    assert.match(js, /api\.setEditToolbarVisible\(/, '贴图脚本必须支持 setEditToolbarVisible 开关持久化')
    assert.match(js, /api\.setChromeLayout\(/, '贴图脚本必须支持 setChromeLayout 外置工具栏布局上报')
    assert.match(js, /api\.setPassthrough\(/, '贴图脚本必须支持 setPassthrough 空白区鼠标穿透')
    assert.match(js, /core\.exportCompositePng\(/, '贴图脚本必须复用 exportCompositePng 合成标注图片')

    // node --check 语法校验
    execFileSync(process.execPath, ['--check', jsPath], { stdio: 'pipe' })
  })
})

describe('选区几何算法（8 向控制点命中、缩放翻转、等比缩放、平移与微调）', () => {
  it('hitTestSelection 精准识别 8 向手柄、内部移动区与外部区域', () => {
    const rect: Rect = { x: 100, y: 200, width: 300, height: 200 }
    assert.equal(core.hitTestSelection(rect, { x: 100, y: 200 }), 'nw')
    assert.equal(core.hitTestSelection(rect, { x: 250, y: 200 }), 'n')
    assert.equal(core.hitTestSelection(rect, { x: 400, y: 200 }), 'ne')
    assert.equal(core.hitTestSelection(rect, { x: 400, y: 300 }), 'e')
    assert.equal(core.hitTestSelection(rect, { x: 400, y: 400 }), 'se')
    assert.equal(core.hitTestSelection(rect, { x: 250, y: 400 }), 's')
    assert.equal(core.hitTestSelection(rect, { x: 100, y: 400 }), 'sw')
    assert.equal(core.hitTestSelection(rect, { x: 100, y: 300 }), 'w')
    assert.equal(core.hitTestSelection(rect, { x: 240, y: 310 }), 'move')
    assert.equal(core.hitTestSelection(rect, { x: 20, y: 20 }), 'none')
    assert.equal(core.hitTestSelection({ x: 0, y: 0, width: 0, height: 0 }, { x: 0, y: 0 }), 'none')
  })

  it('resizeSelectionRect 支持 8 向缩放与拖穿对边自动规范化翻转', () => {
    const origin: Rect = { x: 200, y: 200, width: 100, height: 80 }

    // 常规 8 向调整
    assert.deepEqual(core.resizeSelectionRect(origin, 'se', 50, 20, SCREEN_BOUNDS), { x: 200, y: 200, width: 150, height: 100 })
    assert.deepEqual(core.resizeSelectionRect(origin, 'nw', -30, -20, SCREEN_BOUNDS), { x: 170, y: 180, width: 130, height: 100 })
    assert.deepEqual(core.resizeSelectionRect(origin, 'n', 99, -50, SCREEN_BOUNDS), { x: 200, y: 150, width: 100, height: 130 })
    assert.deepEqual(core.resizeSelectionRect(origin, 'e', 40, 99, SCREEN_BOUNDS), { x: 200, y: 200, width: 140, height: 80 })
    assert.deepEqual(core.resizeSelectionRect(origin, 'w', -20, 0, SCREEN_BOUNDS), { x: 180, y: 200, width: 120, height: 80 })
    assert.deepEqual(core.resizeSelectionRect(origin, 's', 0, 30, SCREEN_BOUNDS), { x: 200, y: 200, width: 100, height: 110 })

    // 拖穿对边翻转：se (300, 280) 向左上拖 -180, -140 到达 (120, 140)，与锚点 (200, 200) 构成翻转矩形
    assert.deepEqual(core.resizeSelectionRect(origin, 'se', -180, -140, SCREEN_BOUNDS), {
      x: 120,
      y: 140,
      width: 80,
      height: 60
    })

    // 拖穿对边翻转：w (200) 向右拖 +160 到达 360，越过东边 300
    assert.deepEqual(core.resizeSelectionRect(origin, 'w', 160, 0, SCREEN_BOUNDS), {
      x: 300,
      y: 200,
      width: 60,
      height: 80
    })
  })

  it('resizeSelectionRect 支持 Shift 等比缩放并严格钳制在屏幕边界内', () => {
    const origin: Rect = { x: 200, y: 100, width: 200, height: 100 } // 2:1 纵横比

    // 拖 se 横向增加 100（宽度 300），等比高度应自动变为 150
    const scaled = core.resizeSelectionRect(origin, 'se', 100, 10, SCREEN_BOUNDS, true)
    assert.deepEqual(scaled, { x: 200, y: 100, width: 300, height: 150 })

    // 拖到超远右下边界，仍严格钳制在 1920x1080 内且维持 2:1 纵横比
    const clamped = core.resizeSelectionRect(origin, 'se', 5000, 5000, SCREEN_BOUNDS, true)
    assert.ok(clamped.x + clamped.width <= SCREEN_BOUNDS.width)
    assert.ok(clamped.y + clamped.height <= SCREEN_BOUNDS.height)
    assert.ok(Math.abs(clamped.width / clamped.height - 2) < 0.02)

    // 拖 nw 超过屏幕左上角（非等比）必须钳制到 0
    const clampedNW = core.resizeSelectionRect(origin, 'nw', -500, -500, SCREEN_BOUNDS, false)
    assert.deepEqual(clampedNW, { x: 0, y: 0, width: 400, height: 200 })
  })

  it('moveSelectionRect、nudgeSelectionRect 与 toDisplayDipRect 正确处理平移、微调与任务栏偏移', () => {
    const origin: Rect = { x: 1800, y: 950, width: 200, height: 150 }

    // 正常平移并钳制不越界
    const movedOut = core.moveSelectionRect(origin, 500, 500, SCREEN_BOUNDS)
    assert.deepEqual(movedOut, { x: 1720, y: 930, width: 200, height: 150 })
    const movedNeg = core.moveSelectionRect(origin, -3000, -3000, SCREEN_BOUNDS)
    assert.deepEqual(movedNeg, { x: 0, y: 0, width: 200, height: 150 })

    // 键盘 1px / 10px 平移与 Alt 调整右下边
    const base: Rect = { x: 100, y: 100, width: 200, height: 100 }
    assert.deepEqual(core.nudgeSelectionRect(base, 1, -1, false, SCREEN_BOUNDS), { x: 101, y: 99, width: 200, height: 100 })
    assert.deepEqual(core.nudgeSelectionRect(base, 10, 10, false, SCREEN_BOUNDS), { x: 110, y: 110, width: 200, height: 100 })
    assert.deepEqual(core.nudgeSelectionRect(base, 10, -10, true, SCREEN_BOUNDS), { x: 100, y: 100, width: 210, height: 90 })
    // Alt 缩小右下边不低于 1px
    assert.deepEqual(core.nudgeSelectionRect(base, -500, -500, true, SCREEN_BOUNDS), { x: 100, y: 100, width: 1, height: 1 })

    // 窗口因顶部菜单栏/任务栏下移 40px 时，DIP 选区必须自动补回 displayBounds 本地偏移并安全钳制
    const displayBounds: Rect = { x: 1920, y: 0, width: 1920, height: 1080 }
    const windowBounds: Rect = { x: 1920, y: 40, width: 1920, height: 1040 }
    const dip = core.toDisplayDipRect({ x: 100, y: 50, width: 400, height: 300 }, windowBounds, displayBounds)
    assert.deepEqual(dip, { x: 100, y: 90, width: 400, height: 300 })
  })
})

describe('工具栏四向自适应避让定位 computeToolbarPosition', () => {
  const toolbarSize = { width: 420, height: 40 }
  const subSize = { width: 300, height: 36 }
  const viewport = { width: 1280, height: 720 }

  it('默认紧贴选区底边右对齐，二级属性条紧随其下', () => {
    const pos = core.computeToolbarPosition({ x: 300, y: 150, width: 500, height: 300 }, toolbarSize, subSize, viewport, 8)
    assert.equal(pos.placement, 'bottom')
    assert.equal(pos.left, 800 - 420)
    assert.equal(pos.top, 450 + 8)
    assert.equal(pos.subToolbarLeft, 800 - 300)
    assert.equal(pos.subToolbarTop, 458 + 40 + 6)
  })

  it('下方空间不足时自动翻转至选区顶边，二级属性条翻到主栏上方', () => {
    const pos = core.computeToolbarPosition({ x: 300, y: 360, width: 500, height: 330 }, toolbarSize, subSize, viewport, 8)
    assert.equal(pos.placement, 'top')
    assert.equal(pos.top, 360 - 8 - 40)
    assert.equal(pos.subToolbarTop, 360 - 8 - 40 - 6 - 36)
  })

  it('全屏选区上下均空间不足时，内嵌在选区底部内侧且不超出视口', () => {
    const pos = core.computeToolbarPosition({ x: 0, y: 0, width: 1280, height: 720 }, toolbarSize, subSize, viewport, 8)
    assert.equal(pos.placement, 'inset')
    assert.equal(pos.top, 720 - 8 - 40)
    assert.equal(pos.subToolbarTop, 720 - 8 - 40 - 6 - 36)
    assert.equal(pos.left, 1280 - 420 - 8)
  })

  it('选区紧靠最左端时水平严格 clamp 在 [margin, viewport.width - toolbarWidth - margin]', () => {
    const pos = core.computeToolbarPosition({ x: 10, y: 100, width: 80, height: 80 }, toolbarSize, subSize, viewport, 8)
    assert.equal(pos.left, 8)
    assert.equal(pos.subToolbarLeft, 8)
  })
})

describe('AnnotationStore 矢量标注状态机、历史栈、橡皮擦、编号与坐标解耦', () => {
  it('完整支持全部 10 类工具语义、Shift 约束及非法输入拦截', () => {
    const store = new core.AnnotationStore()

    assert.ok(store.add({ type: 'rect', x: 10, y: 20, width: 80, height: 50, color: '#EF4444', strokeWidth: 4, filled: false }))
    assert.ok(store.add({ type: 'ellipse', x: 120, y: 20, width: 60, height: 60, color: '#3B82F6', strokeWidth: 2, filled: true }))
    assert.ok(store.add({ type: 'arrow', x1: 10, y1: 100, x2: 110, y2: 150, color: '#22C55E', strokeWidth: 4 }))
    assert.ok(store.add({ type: 'line', x1: 10, y1: 180, x2: 200, y2: 180, color: '#EAB308', strokeWidth: 2 }))
    const brush = store.add({
      type: 'brush',
      points: [{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 10, y: 12 }, { x: 25, y: 30 }],
      color: '#A855F7',
      strokeWidth: 4
    })
    assert.ok(brush && brush.points && brush.points.length === 3, '过密采样点应被自动抽稀')
    const hl = store.add({ type: 'highlighter', points: [{ x: 10, y: 220 }, { x: 140, y: 220 }], color: '#EAB308', strokeWidth: 22 })
    assert.ok(hl && hl.opacity === 0.35)
    const mosaic = store.add({ type: 'mosaic', x: 200, y: 200, width: 80, height: 40, mode: 'blur', blockSize: 14 })
    assert.ok(mosaic && mosaic.mode === 'blur')
    const txt = store.add({ type: 'text', x: 30, y: 300, text: '第一行\n第二行', color: '#FFFFFF', fontSize: 20 })
    assert.ok(txt && txt.text === '第一行\n第二行')
    const step = store.add({ type: 'step', x: 300, y: 300, color: '#EF4444', radius: 15 })
    assert.ok(step && step.number === 1)

    // 非法输入拦截
    assert.equal(store.add({ type: 'text', x: 0, y: 0, text: '   \n  ' }), null)
    assert.equal(store.add({ type: 'rect', x: 0, y: 0, width: 0, height: 0 }), null)
    assert.equal(store.add({ type: 'eraser', x: 0, y: 0 }), null)
    assert.equal(store.getItems().length, 9)

    // Shift 几何辅助校验
    assert.deepEqual(core.constrainShapeEndpoint(100, 100, 180, 130), { x: 180, y: 180 })
    const snapped = core.snapLineEndpoint(0, 0, 100, 12)
    assert.ok(Math.abs(snapped.y) < 1e-6 && Math.abs(snapped.x - Math.hypot(100, 12)) < 1e-6)
  })

  it('Undo / Redo 不可变快照与历史栈上限严格生效', () => {
    const store = new core.AnnotationStore({ maxHistory: 5 })
    const first = store.add({ type: 'rect', x: 10, y: 10, width: 50, height: 50 })!

    // 修改返回副本绝不污染内部状态
    first.x = 9999
    assert.equal(store.getItems()[0]!.x, 10)

    store.add({ type: 'step', x: 100, y: 100 })
    assert.equal(store.getItems().length, 2)
    assert.equal(store.undo(), true)
    assert.equal(store.getItems().length, 1)
    assert.equal(store.canRedo(), true)
    assert.equal(store.redo(), true)
    assert.equal(store.getItems().length, 2)

    // Undo 后新增新操作，清空 future
    store.undo()
    store.add({ type: 'line', x1: 0, y1: 0, x2: 50, y2: 50 })
    assert.equal(store.canRedo(), false)

    // 超过上限 5 步后自动淘汰最老历史
    for (let i = 0; i < 10; i++) {
      store.add({ type: 'step', x: i * 10, y: 10 })
    }
    assert.equal(store.getHistoryStats().undoCount, 5)
    let undoSteps = 0
    while (store.undo()) undoSteps++
    assert.equal(undoSteps, 5)
  })

  it('步骤编号自动递增并在删除/撤销后正确复用最小可用序号', () => {
    const store = new core.AnnotationStore()
    const s1 = store.add({ type: 'step', x: 50, y: 50 })!
    const s2 = store.add({ type: 'step', x: 100, y: 50 })!
    const s3 = store.add({ type: 'step', x: 150, y: 50 })!
    assert.deepEqual([s1.number, s2.number, s3.number], [1, 2, 3])

    // 删除编号 2 后，下一个新建步骤自动复用 2
    assert.equal(store.deleteAnnotation(s2.id), true)
    const sReuse = store.add({ type: 'step', x: 200, y: 50 })!
    assert.equal(sReuse.number, 2)

    // 再新增应为 4
    const s4 = store.add({ type: 'step', x: 250, y: 50 })!
    assert.equal(s4.number, 4)

    // 连续撤销回到删除 s2 前的状态
    store.undo()
    store.undo()
    store.undo()
    assert.deepEqual(store.getItems().map(it => it.number), [1, 2, 3])
  })

  it('橡皮擦按对象几何精准命中顶层对象并可完整撤销', () => {
    const store = new core.AnnotationStore()
    // 底层描边矩形
    const rect = store.add({ type: 'rect', x: 100, y: 100, width: 200, height: 150, filled: false, strokeWidth: 4 })!
    // 顶层横穿其上的箭头
    const arrow = store.add({ type: 'arrow', x1: 100, y1: 100, x2: 300, y2: 100, strokeWidth: 4 })!

    // 描边矩形内部空白处不应误命中
    assert.equal(store.eraseAt({ x: 200, y: 175 }, 6), null)

    // 点击顶边同时重叠箭头和矩形：优先擦除顶层箭头
    const erasedTop = store.eraseAt({ x: 200, y: 100 }, 6)
    assert.ok(erasedTop && erasedTop.id === arrow.id)
    assert.equal(store.getItems().length, 1)

    // 再次点击顶边命中底层矩形
    const erasedBottom = store.eraseAt({ x: 200, y: 100 }, 6)
    assert.ok(erasedBottom && erasedBottom.id === rect.id)
    assert.equal(store.getItems().length, 0)

    // 撤销两次全部恢复
    assert.equal(store.undo(), true)
    assert.equal(store.undo(), true)
    assert.equal(store.getItems().length, 2)
  })

  it('拖拽移动标注更新对应坐标，且选区尺寸改变后已有标注画布坐标绝不漂移', () => {
    const store = new core.AnnotationStore()
    const rectItem = store.add({ type: 'rect', x: 220, y: 180, width: 80, height: 60, color: '#EF4444', strokeWidth: 4 })!
    const lineItem = store.add({ type: 'line', x1: 210, y1: 170, x2: 290, y2: 230, color: '#3B82F6', strokeWidth: 2 })!

    // 移动标注本身
    const moved = store.moveAnnotation(rectItem.id, 30, -20)!
    assert.equal(moved.x, 250)
    assert.equal(moved.y, 160)
    const movedLine = store.moveAnnotation(lineItem.id, 10, 15)!
    assert.equal(movedLine.x1, 220)
    assert.equal(movedLine.y2, 245)

    // 记录渲染指令的轻量模拟 2D 上下文
    const createMockCtx = () => {
      const calls: Array<{ op: string; args: number[] }> = []
      return {
        calls,
        save: () => {},
        restore: () => {},
        beginPath: () => {},
        rect: (x: number, y: number, w: number, h: number) => calls.push({ op: 'rect', args: [x, y, w, h] }),
        clip: () => calls.push({ op: 'clip', args: [] }),
        strokeRect: (x: number, y: number, w: number, h: number) => calls.push({ op: 'strokeRect', args: [x, y, w, h] }),
        fillRect: () => {},
        moveTo: (x: number, y: number) => calls.push({ op: 'moveTo', args: [x, y] }),
        lineTo: (x: number, y: number) => calls.push({ op: 'lineTo', args: [x, y] }),
        stroke: () => {},
        fill: () => {},
        setLineDash: () => {}
      }
    }

    const selA: Rect = { x: 150, y: 120, width: 300, height: 240 }
    const ctxA = createMockCtx()
    core.renderAnnotations(ctxA, store.getItems(), { clipRect: selA })

    // 拖动选区控制点改变选区边界为 selB
    const selB = core.resizeSelectionRect(selA, 'nw', -40, -30, SCREEN_BOUNDS)
    const ctxB = createMockCtx()
    core.renderAnnotations(ctxB, store.getItems(), { clipRect: selB })

    // 裁剪框随新选区更新
    assert.deepEqual(ctxA.calls.find(c => c.op === 'rect')?.args, [150, 120, 300, 240])
    assert.deepEqual(ctxB.calls.find(c => c.op === 'rect')?.args, [110, 90, 340, 270])

    // 标注自身绘制坐标保持死锁原位置，零漂移
    assert.deepEqual(ctxA.calls.find(c => c.op === 'strokeRect')?.args, [250, 160, 80, 60])
    assert.deepEqual(ctxB.calls.find(c => c.op === 'strokeRect')?.args, [250, 160, 80, 60])
    assert.deepEqual(ctxA.calls.find(c => c.op === 'moveTo')?.args, [220, 185])
    assert.deepEqual(ctxB.calls.find(c => c.op === 'moveTo')?.args, [220, 185])
  })

  it('renderCompositeToCanvas 与 exportCompositePng 按物理分辨率 1:1 裁切并导出 PNG 字节', async () => {
    const fakeBackdrop = { width: 3840, height: 2160 }
    const drawImageCalls: number[][] = []
    const transformCalls: Array<{ op: string; args: number[] }> = []
    const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

    const createMockCanvas = (w: number, h: number) => ({
      width: w,
      height: h,
      getContext: () => ({
        save: () => {},
        restore: () => {},
        scale: (sx: number, sy: number) => transformCalls.push({ op: 'scale', args: [sx, sy] }),
        translate: (tx: number, ty: number) => transformCalls.push({ op: 'translate', args: [tx, ty] }),
        drawImage: (_img: unknown, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number) => {
          drawImageCalls.push([sx, sy, sw, sh, dx, dy, dw, dh])
        },
        beginPath: () => {},
        strokeRect: () => {},
        stroke: () => {}
      }),
      toBuffer: () => fakePng
    })

    const bytes = await core.exportCompositePng(
      fakeBackdrop,
      [{ id: 'ann-1', type: 'rect', x: 120, y: 120, width: 60, height: 40, color: '#EF4444', strokeWidth: 3 }],
      { x: 100, y: 140, width: 200, height: 100 },
      { x: 0, y: 40 },
      2,
      2,
      createMockCanvas
    )

    assert.ok(bytes instanceof Uint8Array)
    assert.deepEqual(Array.from(bytes), Array.from(fakePng))
    // 2x DPI 下，DIP (100, 140, 200, 100) 对应物理像素裁切 (200, 280, 400, 200)
    assert.deepEqual(drawImageCalls[0], [200, 280, 400, 200, 0, 0, 400, 200])
    assert.deepEqual(transformCalls[0], { op: 'scale', args: [2, 2] })
    // 窗口坐标映射：winSelX = 100 - 0 = 100, winSelY = 140 - 40 = 100
    assert.deepEqual(transformCalls[1], { op: 'translate', args: [-100, -100] })
  })

  it('渐宽箭头（由小变大）与虚线支持几何廓形、命中检测、包围盒与渲染管线', () => {
    const store = new core.AnnotationStore()
    const tapered = store.add({
      type: 'arrow',
      x1: 20,
      y1: 100,
      x2: 220,
      y2: 100,
      color: '#EF4444',
      strokeWidth: 4,
      arrowStyle: 'tapered'
    })!
    assert.equal(tapered.arrowStyle, 'tapered')

    // 几何验证：由小变大满足 tailHalfW < neckHalfW < headHalfW，且极短退化返回 null
    const geom = core.computeTaperedArrowGeometry(20, 100, 220, 100, 4)!
    assert.ok(geom && geom.tailHalfW < geom.neckHalfW && geom.neckHalfW < geom.headHalfW)
    assert.equal(core.computeTaperedArrowGeometry(10, 10, 10.1, 10.1, 4), null)

    // 包围盒需完整包含箭头两翼宽度
    const bounds = core.getAnnotationBounds(tapered)
    assert.ok(bounds.height >= geom.headHalfW * 2 - 0.1)

    // 箭头翼处命中检测（距中轴线 8px，位于箭翼内部）必须命中
    const hitWing = core.hitTestAnnotation(store.getItems(), { x: 205, y: 108 }, 4)
    assert.ok(hitWing && hitWing.id === tapered.id)

    // 虚线规范化与 setLineDash 渲染验证
    const dashed = store.add({
      type: 'line',
      x1: 30,
      y1: 200,
      x2: 200,
      y2: 200,
      color: '#3B82F6',
      strokeWidth: 4,
      lineStyle: 'dashed'
    })!
    assert.equal(dashed.lineStyle, 'dashed')

    const ops: string[] = []
    let dashPattern: number[] = []
    const mockCtx = {
      save: () => {},
      restore: () => {},
      beginPath: () => ops.push('beginPath'),
      moveTo: () => ops.push('moveTo'),
      lineTo: () => ops.push('lineTo'),
      arc: () => ops.push('arc'),
      closePath: () => ops.push('closePath'),
      fill: () => ops.push('fill'),
      stroke: () => ops.push('stroke'),
      setLineDash: (pattern: number[]) => {
        dashPattern = pattern
        ops.push('setLineDash')
      }
    }
    core.renderAnnotations(mockCtx, store.getItems())
    assert.ok(ops.includes('arc') && ops.includes('fill'), '渐宽箭头必须以闭合多边形 + 圆弧尾帽填充绘制')
    assert.ok(ops.includes('setLineDash') && dashPattern.length === 2, '虚线必须调用 setLineDash 绘制')
  })

  it('马赛克完整支持（马赛克/模糊 × 框选/涂抹）4 种交叉组合的存取、命中、平移、擦除与离屏蒙版渲染', () => {
    const store = new core.AnnotationStore()

    // 1. 马赛克 + 框选（默认 shape 兼容）
    const mRect = store.add({ type: 'mosaic', x: 10, y: 10, width: 60, height: 40, mode: 'mosaic', blockSize: 14 })!
    assert.equal(mRect.shape, 'rect')
    assert.equal(mRect.mode, 'mosaic')

    // 2. 模糊 + 框选
    const bRect = store.add({ type: 'mosaic', shape: 'rect', x: 100, y: 10, width: 60, height: 40, mode: 'blur', blockSize: 14 })!
    assert.equal(bRect.shape, 'rect')
    assert.equal(bRect.mode, 'blur')

    // 3. 马赛克 + 涂抹
    const mBrush = store.add({
      type: 'mosaic',
      shape: 'brush',
      mode: 'mosaic',
      points: [{ x: 20, y: 120 }, { x: 20.5, y: 120.2 }, { x: 80, y: 120 }, { x: 140, y: 140 }],
      strokeWidth: 28,
      blockSize: 14
    })!
    assert.equal(mBrush.shape, 'brush')
    assert.equal(mBrush.mode, 'mosaic')
    assert.equal(mBrush.points?.length, 3, '涂抹马赛克采样点应自动抽稀')

    // 4. 模糊 + 涂抹
    const bBrush = store.add({
      type: 'mosaic',
      shape: 'brush',
      mode: 'blur',
      points: [{ x: 200, y: 120 }, { x: 260, y: 160 }],
      strokeWidth: 44,
      blockSize: 22
    })!
    assert.equal(bBrush.shape, 'brush')
    assert.equal(bBrush.mode, 'blur')

    // 涂抹空点集拦截
    assert.equal(store.add({ type: 'mosaic', shape: 'brush', mode: 'mosaic', points: [] }), null)

    // 涂抹包围盒、平移与命中检测
    const brushBounds = core.getAnnotationBounds(mBrush)
    assert.ok(brushBounds.x <= 6 && brushBounds.width >= 148)
    const movedBrush = store.moveAnnotation(mBrush.id, 10, 5)!
    assert.equal(movedBrush.points?.[0]?.x, 30)
    assert.equal(movedBrush.points?.[0]?.y, 125)
    const hitBrush = core.hitTestAnnotation(store.getItems(), { x: 60, y: 132 }, 4)
    assert.ok(hitBrush && hitBrush.id === mBrush.id, '涂抹笔迹半径内必须命中')

    // 离屏 source-in 蒙版渲染管线验证（覆盖涂抹马赛克网格对齐 + 涂抹模糊 filter）
    const fakeBackdrop = { width: 1920, height: 1080 }
    const createdCanvases: Array<{ w: number; h: number; composites: string[]; filters: string[]; draws: number }> = []
    const createMockCanvas = (w: number, h: number) => {
      const record = { w, h, composites: [] as string[], filters: [] as string[], draws: 0 }
      createdCanvases.push(record)
      let gco = 'source-over'
      let filterVal = 'none'
      return {
        width: w,
        height: h,
        getContext: () => ({
          get globalCompositeOperation() { return gco },
          set globalCompositeOperation(v: string) { gco = v; record.composites.push(v) },
          get filter() { return filterVal },
          set filter(v: string) { filterVal = v; record.filters.push(v) },
          save: () => {},
          restore: () => {},
          scale: () => {},
          translate: () => {},
          setTransform: () => {},
          beginPath: () => {},
          moveTo: () => {},
          lineTo: () => {},
          quadraticCurveTo: () => {},
          stroke: () => {},
          drawImage: () => { record.draws++ }
        })
      }
    }

    let mainDraws = 0
    const mainCtx = {
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      rect: () => {},
      clip: () => {},
      drawImage: () => { mainDraws++ }
    }
    core.renderAnnotations(mainCtx, [movedBrush, bBrush], {
      backdropCanvas: fakeBackdrop,
      windowOffset: { x: 0, y: 0 },
      scaleX: 1,
      scaleY: 1,
      createCanvas: createMockCanvas
    })
    assert.equal(mainDraws, 2, '两条涂抹马赛克/模糊均应合成输出至主画布')
    assert.ok(
      createdCanvases.filter(c => c.composites.includes('source-in')).length === 2,
      '两条涂抹笔迹均应使用 source-in 离屏蒙版裁剪'
    )
    assert.ok(
      createdCanvases.some(c => c.filters.some(f => f.startsWith('blur('))),
      '涂抹模糊模式必须应用 blur 滤镜'
    )

    // 橡皮擦命中涂抹模糊并支持撤销恢复
    const erased = store.eraseAt({ x: 230, y: 140 }, 4)
    assert.ok(erased && erased.id === bBrush.id)
    assert.equal(store.getItems().length, 3)
    assert.equal(store.undo(), true)
    assert.equal(store.getItems().length, 4)
  })
})
