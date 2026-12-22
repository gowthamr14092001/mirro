import { boundsOf } from './model.ts';
import type { BoardObject, Rect } from './model.ts';

type Moved = { id: string; patch: Partial<Rect> };
type Item = Rect & { id: string };

export interface Guide { axis: 'x' | 'y'; at: number; from: number; to: number }

/** Nudges a moving box onto the nearest edge or centre line of its neighbours, and says which lines to draw. */
export function snap(box: Rect, others: Rect[], tolerance: number): { dx: number; dy: number; guides: Guide[] } {
  const along = (pos: 'x' | 'y', size: 'w' | 'h') => {
    const mine = [box[pos], box[pos] + box[size] / 2, box[pos] + box[size]];
    let best: number | null = null;
    for (const o of others) for (const line of [o[pos], o[pos] + o[size] / 2, o[pos] + o[size]]) for (const m of mine) {
      const d = line - m;
      if (Math.abs(d) <= tolerance && (best === null || Math.abs(d) < Math.abs(best))) best = d;
    }
    return best;
  };
  const sx = along('x', 'w'), sy = along('y', 'h');
  const at = { ...box, x: box.x + (sx ?? 0), y: box.y + (sy ?? 0) };
  const guides: Guide[] = [];
  const draw = (axis: 'x' | 'y', size: 'w' | 'h', cross: 'x' | 'y', length: 'w' | 'h') => {
    for (const line of [at[axis], at[axis] + at[size] / 2, at[axis] + at[size]]) {
      const hits = others.filter((o) => [o[axis], o[axis] + o[size] / 2, o[axis] + o[size]].some((l) => Math.abs(l - line) < 0.01));
      if (hits.length) guides.push({ axis, at: line, from: Math.min(at[cross], ...hits.map((o) => o[cross])), to: Math.max(at[cross] + at[length], ...hits.map((o) => o[cross] + o[length])) });
    }
  };
  if (sx !== null) draw('x', 'w', 'y', 'h');
  if (sy !== null) draw('y', 'h', 'x', 'w');
  return { dx: sx ?? 0, dy: sy ?? 0, guides };
}

/** Moves and resizes everything in `from` so the group fills `to`. */
export function scaleInto(items: Item[], from: Rect, to: Rect, min = 24): Moved[] {
  const sx = to.w / Math.max(from.w, 1), sy = to.h / Math.max(from.h, 1);
  return items.map((i) => ({ id: i.id, patch: {
    x: Math.round(to.x + (i.x - from.x) * sx), y: Math.round(to.y + (i.y - from.y) * sy),
    w: Math.max(min, Math.round(i.w * sx)), h: Math.max(min, Math.round(i.h * sy)),
  } }));
}

export type Arrangement = 'left' | 'centre' | 'right' | 'top' | 'middle' | 'bottom' | 'across' | 'down';

export function arrange(items: Item[], how: Arrangement): Moved[] {
  const b = boundsOf(items);
  if (!b || items.length < 2) return [];
  if (how === 'across' || how === 'down') {
    const [pos, size] = how === 'across' ? (['x', 'w'] as const) : (['y', 'h'] as const);
    const sorted = [...items].sort((p, q) => p[pos] - q[pos]);
    // Equal gaps; when they do not fit in the current span, a small gap makes the row grow instead of overlap.
    const gap = Math.max(16, (b[size] - sorted.reduce((s, i) => s + i[size], 0)) / (sorted.length - 1));
    let at = b[pos];
    return sorted.map((i) => { const patch = { [pos]: Math.round(at) }; at += i[size] + gap; return { id: i.id, patch }; });
  }
  return items.map((i) => ({ id: i.id, patch: {
    left: { x: b.x }, centre: { x: Math.round(b.x + (b.w - i.w) / 2) }, right: { x: b.x + b.w - i.w },
    top: { y: b.y }, middle: { y: Math.round(b.y + (b.h - i.h) / 2) }, bottom: { y: b.y + b.h - i.h },
  }[how] }));
}

/** One key per voter: two people voting at once write different keys, so no vote is ever lost. */
export const voteKey = (userId: string) => `v:${userId}` as const;
export const votesOf = (o: BoardObject): number => Object.keys(o).filter((k) => k.startsWith('v:')).length;
export const withoutVotes = (o: BoardObject): BoardObject =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('v:'))) as unknown as BoardObject;
