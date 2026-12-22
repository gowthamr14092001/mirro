import dagre from '@dagrejs/dagre';
import { COLORS, PALETTE, boundsOf, intersects } from './model.ts';
import type { BoardObject, CreateObject, Rect } from './model.ts';
import { newId } from './doc.ts';
import type { EditPlan } from './doc.ts';

/** The wanted spot if nothing is there, otherwise the space to the right of everything. */
export function freeSpot(size: { w: number; h: number }, obstacles: Rect[], want: { x: number; y: number }) {
  if (!obstacles.some((o) => intersects({ ...want, ...size }, o, 24))) return want;
  const all = boundsOf(obstacles)!;
  return { x: Math.round(all.x + all.w + 120), y: Math.round(want.y) };
}

export interface Theme { label: string; ids: string[] }

/** Every selected note lands in exactly one theme, whatever the model returned. */
export function normaliseThemes(themes: Theme[], ids: string[]): Theme[] {
  const left = new Set(ids);
  const out: Theme[] = [];
  for (const t of themes) {
    const mine = t.ids.filter((id) => left.delete(id));
    if (mine.length) out.push({ label: t.label.trim().slice(0, 80) || 'Theme', ids: mine });
  }
  if (left.size) out.push({ label: 'Other', ids: [...left] });
  return out;
}

const PAD = 28, HEAD = 64, GAP = 20;

export function clusterPlan(all: BoardObject[], themes: Theme[]): EditPlan {
  const byId = new Map(all.map((o) => [o.id, o]));
  const groups = themes
    .map((t) => ({ label: t.label, notes: t.ids.map((id) => byId.get(id)).filter((o) => !!o) }))
    .filter((g) => g.notes.length);
  if (!groups.length) return {};
  const moved = new Set(groups.flatMap((g) => g.notes.map((n) => n.id)));
  const cell = {
    w: Math.max(...groups.flatMap((g) => g.notes.map((n) => n.w))),
    h: Math.max(...groups.flatMap((g) => g.notes.map((n) => n.h))),
  };
  const frames = groups.map((g) => {
    const cols = Math.max(2, Math.ceil(Math.sqrt(g.notes.length)));
    const rows = Math.ceil(g.notes.length / cols);
    return { ...g, cols, w: PAD * 2 + cols * cell.w + (cols - 1) * GAP, h: HEAD + PAD + rows * cell.h + (rows - 1) * GAP };
  });
  // Wrap frames into rows about as wide as they are tall overall.
  const area = frames.reduce((s, f) => s + (f.w + 48) * (f.h + 48), 0);
  const rowWidth = Math.max(Math.sqrt(area) * 1.4, ...frames.map((f) => f.w));
  let x = 0, y = 0, rowH = 0, width = 0;
  const placed = frames.map((f) => {
    if (x && x + f.w > rowWidth) { x = 0; y += rowH + 48; rowH = 0; }
    const at = { x, y };
    x += f.w + 48;
    rowH = Math.max(rowH, f.h);
    width = Math.max(width, x - 48);
    return { ...f, ...at };
  });
  const start = boundsOf(groups.flatMap((g) => g.notes))!;
  // Old enclosing frames do not count as obstacles; other content does.
  const obstacles = all.filter((o) => !moved.has(o.id) && o.type !== 'connector');
  const at = freeSpot({ w: width, h: y + rowH }, obstacles, { x: Math.round(start.x), y: Math.round(start.y) });
  const plan = { create: [] as CreateObject[], update: [] as NonNullable<EditPlan['update']> };
  placed.forEach((f, i) => {
    const color = PALETTE[i % (PALETTE.length - 1)]!;
    plan.create.push({ type: 'frame', x: at.x + f.x, y: at.y + f.y, w: f.w, h: f.h, text: f.label, color: COLORS.white });
    f.notes.forEach((n, k) => plan.update.push({
      id: n.id,
      patch: {
        x: at.x + f.x + PAD + (k % f.cols) * (cell.w + GAP),
        y: at.y + f.y + HEAD + Math.floor(k / f.cols) * (cell.h + GAP),
        color,
      },
    }));
  });
  return plan;
}

export interface Diagram {
  title: string;
  nodes: { id: string; label: string; kind: 'actor' | 'service' | 'store' | 'external' }[];
  edges: { from: string; to: string; label: string }[];
}

const NODE_STYLE = {
  actor: { type: 'ellipse', color: COLORS.sky },
  service: { type: 'rect', color: COLORS.white },
  store: { type: 'rect', color: COLORS.mint },
  external: { type: 'rect', color: COLORS.sand },
} as const;

export function diagramPlan(all: BoardObject[], d: Diagram, near: { x: number; y: number }): EditPlan {
  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: 'LR', nodesep: 56, ranksep: 150, marginx: 40, marginy: 40 });
  g.setDefaultEdgeLabel(() => ({}));
  const ids = new Map<string, string>();
  for (const n of d.nodes) {
    if (ids.has(n.id)) continue;
    ids.set(n.id, newId());
    g.setNode(n.id, { width: 190, height: n.label.length > 40 ? 116 : 88 });
  }
  const edges = d.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  edges.forEach((e, i) => g.setEdge(e.from, e.to, {}, String(i)));
  dagre.layout(g);
  const graph = g.graph();
  const w = Math.max(graph.width ?? 0, 400), h = (graph.height ?? 0) + 40;
  const at = freeSpot({ w, h }, all.filter((o) => o.type !== 'connector'), {
    x: Math.round(near.x - w / 2), y: Math.round(near.y - h / 2),
  });
  const create: CreateObject[] = [{ type: 'frame', x: at.x, y: at.y, w, h, text: d.title, color: COLORS.white }];
  const boxes = new Map<string, Rect>();
  for (const n of d.nodes) {
    if (boxes.has(n.id)) continue;
    const p = g.node(n.id);
    const box = { x: Math.round(at.x + p.x - p.width / 2), y: Math.round(at.y + 40 + p.y - p.height / 2), w: p.width, h: p.height };
    boxes.set(n.id, box);
    create.push({ id: ids.get(n.id)!, ...NODE_STYLE[n.kind], ...box, text: n.label });
  }
  for (const e of edges) {
    const a = boxes.get(e.from)!, b = boxes.get(e.to)!;
    create.push({
      type: 'connector', from: ids.get(e.from)!, to: ids.get(e.to)!, text: e.label,
      x: a.x + a.w / 2, y: a.y + a.h / 2, w: b.x + b.w / 2 - a.x - a.w / 2, h: b.y + b.h / 2 - a.y - a.h / 2,
    });
  }
  return { create };
}

export interface Summary { title: string; points: string[]; actions: { task: string; owner: string }[] }

export function summaryPlan(all: BoardObject[], s: Summary, near: { x: number; y: number }): EditPlan {
  const cols = 3, cell = 190, width = PAD * 2 + cols * cell + (cols - 1) * GAP;
  const body = s.points.map((p) => `• ${p}`).join('\n');
  // About 62 characters fit on a line at this width.
  const lines = s.points.reduce((n, p) => n + Math.ceil((p.length + 2) / 62), 0);
  const bodyH = Math.max(60, lines * 25 + 16);
  const rows = Math.ceil(s.actions.length / cols);
  const h = HEAD + bodyH + (rows ? 52 + rows * (cell + GAP) : 0) + PAD;
  const at = freeSpot({ w: width, h }, all.filter((o) => o.type !== 'connector'), {
    x: Math.round(near.x - width / 2), y: Math.round(near.y - h / 2),
  });
  const create: CreateObject[] = [
    { type: 'frame', x: at.x, y: at.y, w: width, h, text: s.title, color: COLORS.white },
    { type: 'text', x: at.x + PAD, y: at.y + HEAD, w: width - PAD * 2, h: bodyH, text: body },
  ];
  if (rows) create.push({ type: 'text', x: at.x + PAD, y: at.y + HEAD + bodyH + 8, w: 300, h: 36, text: 'Action items' });
  s.actions.forEach((a, i) => create.push({
    type: 'sticky', color: COLORS.mint, w: cell, h: cell,
    x: at.x + PAD + (i % cols) * (cell + GAP),
    y: at.y + HEAD + bodyH + 52 + Math.floor(i / cols) * (cell + GAP),
    text: a.owner ? `${a.task}\n\n@${a.owner}` : a.task,
  }));
  return { create };
}
