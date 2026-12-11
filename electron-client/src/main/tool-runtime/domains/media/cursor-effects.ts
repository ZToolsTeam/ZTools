import type {
  MediaCaptureCursorEffects,
  MediaCaptureCursorEffectsErrorCode
} from '../../../../contracts/tool-runtime/domains/media.js'

/**
 * 录屏光标特效（media.capture 可选扩展 `cursor-effects`）平台无关核心：
 * - 原生侧车 NDJSON 事件的严格白名单解析与重新序列化（绝不透传原始字节）；
 * - 光标事件追踪器端口（便于集成测试注入伪实现）；
 * - 注入离屏沙箱渲染进程的逐帧合成脚本（纯 JavaScript，严禁混入 TS 语法）。
 */

export type CursorFxButton = 'l' | 'r' | 'm'

export type CursorFxEvent =
  | { readonly t: 'move'; readonly x: number; readonly y: number; readonly in: 0 | 1 }
  | {
      readonly t: 'down'
      readonly b: CursorFxButton
      readonly n: 1 | 2
      readonly x: number
      readonly y: number
      readonly in: 0 | 1
    }
  | { readonly t: 'up'; readonly b: CursorFxButton; readonly x: number; readonly y: number; readonly in: 0 | 1 }
  | { readonly t: 'gone' }

/** 单行 NDJSON 最大字节数（协议约定 ≤ 512，留余量） */
export const CURSOR_FX_MAX_LINE_BYTES = 1024

const CURSOR_FX_BUTTONS: ReadonlySet<string> = new Set(['l', 'r', 'm'])

function readUnitCoordinate(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return undefined
  return value
}

function readInsideFlag(value: unknown): 0 | 1 | undefined {
  return value === 0 || value === 1 ? value : undefined
}

/** 严格解析单行侧车事件：字段缺失、类型不符、越界或未知事件一律返回 null */
export function parseCursorFxLine(line: string): CursorFxEvent | null {
  if (typeof line !== 'string') return null
  const trimmed = line.trim()
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > CURSOR_FX_MAX_LINE_BYTES) return null
  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (rec.t === 'gone') return { t: 'gone' }
  if (rec.t !== 'move' && rec.t !== 'down' && rec.t !== 'up') return null
  const x = readUnitCoordinate(rec.x)
  const y = readUnitCoordinate(rec.y)
  const inside = readInsideFlag(rec.in)
  if (x === undefined || y === undefined || inside === undefined) return null
  if (rec.t === 'move') return { t: 'move', x, y, in: inside }
  if (typeof rec.b !== 'string' || !CURSOR_FX_BUTTONS.has(rec.b)) return null
  const b = rec.b as CursorFxButton
  if (rec.t === 'up') return { t: 'up', b, x, y, in: inside }
  if (rec.n !== 1 && rec.n !== 2) return null
  return { t: 'down', b, n: rec.n, x, y, in: inside }
}

/** 按协议字段顺序重新序列化已校验事件 */
export function serializeCursorFxEvent(evt: CursorFxEvent): string {
  return JSON.stringify(evt)
}

/**
 * 创建 NDJSON 按行切分器：超长行整行丢弃直至下一个换行，防止内存被异常输出撑爆。
 * 返回值为喂入数据块的函数。
 */
export function createNdjsonLineSplitter(
  onLine: (line: string) => void,
  maxLineBytes = CURSOR_FX_MAX_LINE_BYTES
): (chunk: Buffer | string) => void {
  let pending = ''
  let discarding = false
  return (chunk) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    let start = 0
    for (;;) {
      const idx = text.indexOf('\n', start)
      if (idx < 0) break
      const piece = text.slice(start, idx)
      start = idx + 1
      if (discarding) {
        discarding = false
        pending = ''
        continue
      }
      const line = pending + piece
      pending = ''
      if (Buffer.byteLength(line, 'utf8') <= maxLineBytes) {
        onLine(line.endsWith('\r') ? line.slice(0, -1) : line)
      }
    }
    if (discarding) return
    pending += text.slice(start)
    if (Buffer.byteLength(pending, 'utf8') > maxLineBytes) {
      pending = ''
      discarding = true
    }
  }
}

/** 光标追踪目标（坐标均为物理像素、虚拟屏幕坐标系） */
export type CursorTrackTarget =
  | {
      readonly kind: 'screen'
      readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    }
  | { readonly kind: 'window'; readonly hwnd: number }

export interface CursorEventTracker {
  /** 订阅已校验事件，返回取消订阅函数 */
  subscribe(listener: (evt: CursorFxEvent) => void): () => void
  /** 注册非 stop() 触发且非目标窗口销毁导致的意外退出回调 */
  onUnexpectedExit(listener: () => void): void
  /** 幂等停止并回收侧车进程 */
  stop(): Promise<void>
}

export interface CursorTrackerStartOptions {
  readonly moveHz: number
  readonly readyTimeoutMs?: number
}

export type CursorTrackerFactory = (
  target: CursorTrackTarget,
  options: CursorTrackerStartOptions
) => Promise<CursorEventTracker>

/** 携带稳定错误码的光标特效错误 */
export class CursorEffectsError extends Error {
  readonly code: MediaCaptureCursorEffectsErrorCode

  constructor(code: MediaCaptureCursorEffectsErrorCode, message: string) {
    super(message)
    this.name = 'CursorEffectsError'
    this.code = code
  }
}

/** 特效在本次录制中的实际生效状态 */
export interface CursorEffectsRuntimeStatus {
  readonly active: boolean
  readonly error?: MediaCaptureCursorEffectsErrorCode
}

/** 注入渲染进程的特效配置（scale 为 DPI 缩放倍率，用于保持视觉尺寸一致） */
export interface CursorFxRendererConfig extends MediaCaptureCursorEffects {
  readonly scale: number
}

/** 将任意错误归一化为稳定错误码 */
export function toCursorEffectsErrorCode(error: unknown): MediaCaptureCursorEffectsErrorCode {
  return error instanceof CursorEffectsError ? error.code : 'CURSOR_FX_TRACKER_FAILED'
}

/** 录制帧率映射到侧车 move 事件节流频率（钳制 [30, 120]） */
export function resolveCursorMoveHz(frameRate: number | undefined): number {
  const fps = typeof frameRate === 'number' && Number.isFinite(frameRate) ? frameRate : 30
  return Math.min(120, Math.max(30, Math.round(fps)))
}

/**
 * 构造离屏渲染进程内的光标特效合成器源码（纯 JavaScript）：
 * 定义 `__ztoolsCreateCursorFx(cfg, rawTrack, fxConfig, headers)`，返回 `{ track, error, stop }`。
 * - MediaStreamTrackProcessor → OffscreenCanvas 2D 叠加特效 → MediaStreamTrackGenerator；
 * - 无特效需绘制时原帧直通，省去合成开销；
 * - 通过同源 GET /cursor-events 流式接收主进程转发的已校验事件。
 */
export function buildCursorFxCompositorSource(): string {
  return `const __ztoolsCreateCursorFx = (cfg, rawTrack, fxConfig, headers) => {
      if (typeof MediaStreamTrackProcessor !== 'function' || typeof MediaStreamTrackGenerator !== 'function' ||
          typeof OffscreenCanvas !== 'function' || typeof VideoFrame !== 'function' || !rawTrack) {
        return { track: rawTrack, error: 'CURSOR_FX_COMPOSITOR_UNSUPPORTED', stop: () => {} };
      }
      const scale = Math.max(0.5, Math.min(4, Number(fxConfig.scale) || 1));
      const fx = { x: 0, y: 0, inside: false, seen: false, gone: false, pressedAt: -1, ripples: [] };
      const now = () => performance.now();
      const TAU = Math.PI * 2;
      const PRESS_DELAY_MS = 120;
      const RIPPLE_LIMIT = 16;
      const DURATION = { single: 450, double: 550, right: 450 };
      const COLOR = {
        halo: '255, 214, 10',
        single: '37, 99, 235',
        double: '249, 115, 22',
        right: '147, 51, 234',
        press: '37, 99, 235'
      };
      const addRipple = (kind, x, y) => {
        if (kind === 'double') {
          fx.ripples = fx.ripples.filter((r) => r.kind !== 'single');
        }
        fx.ripples.push({ kind, x, y, t0: now() });
        if (fx.ripples.length > RIPPLE_LIMIT) fx.ripples.shift();
      };
      const onEvent = (e) => {
        if (!e || typeof e !== 'object') return;
        if (e.t === 'gone') {
          fx.gone = true;
          fx.ripples = [];
          fx.pressedAt = -1;
          return;
        }
        if (typeof e.x !== 'number' || typeof e.y !== 'number') return;
        fx.x = e.x;
        fx.y = e.y;
        fx.inside = e.in === 1;
        fx.seen = true;
        if (e.t === 'down') {
          if (e.b === 'l') fx.pressedAt = now();
          if (fxConfig.clicks && fx.inside) {
            addRipple(e.b === 'r' ? 'right' : e.n === 2 ? 'double' : 'single', e.x, e.y);
          }
        } else if (e.t === 'up' && e.b === 'l') {
          fx.pressedAt = -1;
        }
      };
      const pressVisible = (t) =>
        fxConfig.clicks && fx.pressedAt >= 0 && fx.inside && !fx.gone && t - fx.pressedAt >= PRESS_DELAY_MS;
      const haloVisible = () => fxConfig.highlight && fx.seen && fx.inside && !fx.gone;
      const needsDraw = (t) => {
        fx.ripples = fx.ripples.filter((r) => t - r.t0 < DURATION[r.kind]);
        return haloVisible() || pressVisible(t) || fx.ripples.length > 0;
      };
      const ring = (ctx, x, y, radius, rgb, alpha, width) => {
        if (alpha <= 0 || radius <= 0) return;
        ctx.strokeStyle = 'rgba(' + rgb + ', ' + alpha.toFixed(3) + ')';
        ctx.lineWidth = width;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, TAU);
        ctx.stroke();
      };
      const easeOut = (p) => 1 - Math.pow(1 - p, 3);
      const draw = (ctx, w, h, t) => {
        if (haloVisible()) {
          const px = fx.x * w;
          const py = fx.y * h;
          const r = 26 * scale;
          const g = ctx.createRadialGradient(px, py, 0, px, py, r);
          g.addColorStop(0, 'rgba(' + COLOR.halo + ', 0.45)');
          g.addColorStop(0.65, 'rgba(' + COLOR.halo + ', 0.25)');
          g.addColorStop(1, 'rgba(' + COLOR.halo + ', 0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(px, py, r, 0, TAU);
          ctx.fill();
        }
        if (pressVisible(t)) {
          const px = fx.x * w;
          const py = fx.y * h;
          ctx.fillStyle = 'rgba(' + COLOR.press + ', 0.22)';
          ctx.beginPath();
          ctx.arc(px, py, 14 * scale, 0, TAU);
          ctx.fill();
          ring(ctx, px, py, 14 * scale, COLOR.press, 0.95, 3 * scale);
        }
        for (const r of fx.ripples) {
          const age = t - r.t0;
          const dur = DURATION[r.kind];
          const p = Math.min(1, Math.max(0, age / dur));
          const px = r.x * w;
          const py = r.y * h;
          if (r.kind === 'single') {
            ring(ctx, px, py, (8 + 30 * easeOut(p)) * scale, COLOR.single, 0.9 * (1 - p), 3 * scale);
          } else if (r.kind === 'double') {
            if (age < 200) {
              ctx.fillStyle = 'rgba(' + COLOR.double + ', ' + (0.5 * (1 - age / 200)).toFixed(3) + ')';
              ctx.beginPath();
              ctx.arc(px, py, 12 * scale, 0, TAU);
              ctx.fill();
            }
            ring(ctx, px, py, (8 + 34 * easeOut(p)) * scale, COLOR.double, 0.95 * (1 - p), 3.5 * scale);
            const p2 = Math.min(1, Math.max(0, (age - 80) / (dur - 80)));
            if (age >= 80) {
              ring(ctx, px, py, (6 + 22 * easeOut(p2)) * scale, COLOR.double, 0.95 * (1 - p2), 3 * scale);
            }
          } else {
            ctx.save();
            ctx.setLineDash([6 * scale, 5 * scale]);
            ring(ctx, px, py, (8 + 30 * easeOut(p)) * scale, COLOR.right, 0.9 * (1 - p), 3 * scale);
            ctx.restore();
          }
        }
      };
      const pumpAbort = new AbortController();
      const pump = async () => {
        try {
          const res = await fetch(cfg.baseUrl + '/cursor-events', { headers, signal: pumpAbort.signal, cache: 'no-store' });
          if (!res.ok || !res.body) return;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buf += decoder.decode(chunk.value, { stream: true });
            let idx = buf.indexOf('\\n');
            while (idx >= 0) {
              const line = buf.slice(0, idx);
              buf = buf.slice(idx + 1);
              if (line) {
                try { onEvent(JSON.parse(line)); } catch (parseErr) { void parseErr; }
              }
              idx = buf.indexOf('\\n');
            }
            if (buf.length > 4096) buf = '';
          }
        } catch (pumpErr) {
          void pumpErr;
        }
      };
      void pump();
      const processor = new MediaStreamTrackProcessor({ track: rawTrack });
      const generator = new MediaStreamTrackGenerator({ kind: 'video' });
      const canvas = new OffscreenCanvas(2, 2);
      const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      const transformer = new TransformStream({
        transform(frame, controller) {
          const t = now();
          if (!ctx || !needsDraw(t)) {
            controller.enqueue(frame);
            return;
          }
          const w = frame.displayWidth;
          const h = frame.displayHeight;
          let composed = null;
          try {
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w;
              canvas.height = h;
            }
            ctx.drawImage(frame, 0, 0, w, h);
            draw(ctx, w, h, t);
            const init = { timestamp: frame.timestamp };
            if (typeof frame.duration === 'number') init.duration = frame.duration;
            composed = new VideoFrame(canvas, init);
          } catch (drawErr) {
            void drawErr;
            composed = null;
          }
          if (composed) {
            frame.close();
            controller.enqueue(composed);
          } else {
            controller.enqueue(frame);
          }
        }
      });
      processor.readable.pipeThrough(transformer).pipeTo(generator.writable).catch(() => {});
      return { track: generator, error: null, stop: () => pumpAbort.abort() };
    };
    `
}
