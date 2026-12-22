import { z } from 'zod';

export const OBJECT_TYPES = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];

export interface BoardObject {
  id: string;
  type: ObjectType;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color?: string;
  z?: number;
  /** Connector endpoints: ids of the shapes it joins. x/y/w/h is the fallback vector. */
  from?: string;
  to?: string;
  createdBy?: string;
  /** One key per person who voted for this note. */
  [vote: `v:${string}`]: true | undefined;
}

const LIMIT = 10_000_000;
const coord = z.number().finite().min(-LIMIT).max(LIMIT);
const size = z.number().finite().min(1).max(LIMIT);
const text = z.string().max(20_000);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const ref = z.string().min(1).max(64);

export const DEFAULT_SIZE: Record<ObjectType, { w: number; h: number }> = {
  sticky: { w: 180, h: 180 },
  rect: { w: 180, h: 100 },
  ellipse: { w: 160, h: 110 },
  text: { w: 240, h: 40 },
  connector: { w: 160, h: 0 },
  frame: { w: 640, h: 440 },
};

/** A connector's w/h is a direction, so it may be zero or negative. Every other shape has a real size. */
const checkSize = (o: { type?: ObjectType; w?: number; h?: number }, ctx: z.RefinementCtx) => {
  if (o.type === 'connector') return;
  for (const key of ['w', 'h'] as const) {
    if (o[key] !== undefined && !size.safeParse(o[key]).success) {
      ctx.addIssue({ code: 'custom', path: [key], message: `${key} must be at least 1` });
    }
  }
};

export const createObjectSchema = z
  .object({
    id: ref.optional(),
    type: z.enum(OBJECT_TYPES),
    x: coord.default(0),
    y: coord.default(0),
    w: coord.optional(),
    h: coord.optional(),
    text: text.default(''),
    color: color.optional(),
    z: z.number().finite().optional(),
    from: ref.optional(),
    to: ref.optional(),
  })
  .superRefine(checkSize);

export const patchObjectSchema = z
  .object({
    x: coord,
    y: coord,
    w: coord,
    h: coord,
    text,
    color,
    z: z.number().finite(),
    from: ref,
    to: ref,
  })
  .partial();

export type CreateObject = z.infer<typeof createObjectSchema>;
export type PatchObject = z.infer<typeof patchObjectSchema>;

export const COLORS = {
  yellow: '#FFE27A',
  coral: '#FFB3A1',
  mint: '#A9E5C5',
  sky: '#A9D3FF',
  lilac: '#D3C1FF',
  sand: '#EADFCB',
  white: '#FFFFFF',
} as const;
export const PALETTE = Object.values(COLORS);

export const defaultColor = (type: ObjectType): string =>
  type === 'sticky' ? COLORS.yellow : type === 'connector' || type === 'text' ? '#26323F' : COLORS.white;

export interface Rect { x: number; y: number; w: number; h: number }

export function boundsOf(objects: Iterable<Rect>): Rect | null {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const o of objects) {
    x1 = Math.min(x1, o.x, o.x + o.w);
    y1 = Math.min(y1, o.y, o.y + o.h);
    x2 = Math.max(x2, o.x, o.x + o.w);
    y2 = Math.max(y2, o.y, o.y + o.h);
  }
  return x1 === Infinity ? null : { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export const intersects = (a: Rect, b: Rect, pad = 0): boolean =>
  a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;

/** Where the straight line from a's centre to b's centre leaves a's box. */
export function edgePoint(a: Rect, b: Rect): { x: number; y: number } {
  const cx = a.x + a.w / 2, cy = a.y + a.h / 2;
  const dx = b.x + b.w / 2 - cx, dy = b.y + b.h / 2 - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const t = Math.min(dx ? a.w / 2 / Math.abs(dx) : Infinity, dy ? a.h / 2 / Math.abs(dy) : Infinity, 1);
  return { x: cx + dx * t, y: cy + dy * t };
}

export interface Segment { x1: number; y1: number; x2: number; y2: number }

/** Bound ends follow their shapes. A missing shape (deleted concurrently) falls back to the stored vector. */
export function connectorSegment(c: BoardObject, get: (id: string) => BoardObject | undefined): Segment {
  const a = c.from ? get(c.from) : undefined;
  const b = c.to ? get(c.to) : undefined;
  const start = { x: c.x, y: c.y, w: 0, h: 0 };
  const end = { x: c.x + c.w, y: c.y + c.h, w: 0, h: 0 };
  const p = a ? edgePoint(a, b ?? end) : start;
  const q = b ? edgePoint(b, a ?? start) : end;
  return { x1: p.x, y1: p.y, x2: q.x, y2: q.y };
}
