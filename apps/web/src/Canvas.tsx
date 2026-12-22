import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { DEFAULT_SIZE, boundsOf, connectorSegment, deleteObjects, insertObject, intersects, newId, patchObject, scaleInto, snap as snapTo, withoutVotes } from '@mirro/shared';
import type { BoardObject, Guide, ObjectType, Rect } from '@mirro/shared';
import type { Camera } from './camera.ts';
import { Objects } from './Objects.tsx';
import type { BoardSession } from './session.ts';
import { Signal, useSignal } from './store.ts';

export type Tool = 'select' | 'hand' | ObjectType;
const TOOL_KEYS: Record<string, Tool> = { v: 'select', h: 'hand', n: 'sticky', r: 'rect', o: 'ellipse', t: 'text', c: 'connector', f: 'frame' };

type Point = { x: number; y: number };
type Handle = 'nw' | 'ne' | 'sw' | 'se';
type Drag =
  | { kind: 'pan'; last: Point }
  | { kind: 'marquee'; start: Point; base: ReadonlySet<string> }
  | { kind: 'move'; start: Point; items: { id: string; x: number; y: number }[]; moved: boolean; tapped: string | null; box: Rect | null; others: Rect[] }
  | { kind: 'resize'; items: BoardObject[]; handle: Handle; box: Rect }
  | { kind: 'pinch'; gap: number; mid: Point }
  | { kind: 'create'; type: ObjectType; start: Point; from?: string };

const rectOf = (a: Point, b: Point): Rect => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
const inside = (o: Rect, f: Rect) => { const x = o.x + o.w / 2, y = o.y + o.h / 2; return x > f.x && x < f.x + f.w && y > f.y && y < f.y + f.h; };

/** Moving a frame carries what sits in it. */
function withContents(session: BoardSession, ids: Iterable<string>): BoardObject[] {
  const out = new Map<string, BoardObject>();
  for (const id of ids) { const o = session.store.get(id); if (o) out.set(id, o); }
  const frames = [...out.values()].filter((o) => o.type === 'frame');
  if (frames.length) for (const o of session.store.all()) if (o.type !== 'connector' && frames.some((f) => f.id !== o.id && inside(o, f))) out.set(o.id, o);
  return [...out.values()];
}

let clipboard: BoardObject[] = [];
export function paste(session: BoardSession, source: BoardObject[], offset = 32): void {
  if (!source.length) return;
  const ids = new Map(source.map((o) => [o.id, newId()]));
  session.act((doc) => {
    source.forEach((o, i) => insertObject(doc, {
      ...withoutVotes(o), id: ids.get(o.id)!, x: o.x + offset, y: o.y + offset, z: Date.now() + i, createdBy: session.info.user.id,
      from: o.from && (ids.get(o.from) ?? o.from), to: o.to && (ids.get(o.to) ?? o.to),
    }));
  });
  session.select(ids.values());
}
export const removeSelected = (session: BoardSession): void => {
  const ids = [...session.selection.value];
  if (ids.length) session.act((doc) => deleteObjects(doc, ids));
};

export function Canvas({ session, camera, tool, setTool, children }: {
  session: BoardSession; camera: Camera; tool: Tool; setTool: (t: Tool) => void; children?: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const pointer = useRef<Point>({ x: 0, y: 0 });
  const queued = useRef(0);
  const free = useRef(false);
  const touches = useRef(new Map<number, Point>());
  const space = useRef(false);
  const [draft] = useState(() => new Signal<{ rect?: Rect; line?: [Point, Point]; guides?: Guide[] } | null>(null));
  const [panning, setPanning] = useState(false);
  const preview = useSignal(session.preview);
  const store = preview?.store ?? session.store;
  const editable = session.canEdit && !preview;

  useLayoutEffect(() => {
    const el = root.current!;
    const measure = () => { camera.size = { w: el.clientWidth, h: el.clientHeight }; };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    let settle = 0;
    const paint = () => {
      const { x, y, z } = camera.view.value;
      session.moveView({ x: Math.round(x), y: Math.round(y), w: Math.round(camera.size.w / z), h: Math.round(camera.size.h / z) });
      const w = world.current!;
      // While moving, the browser slides one finished texture. Afterwards it redraws sharp text once.
      w.style.willChange = 'transform';
      w.style.transform = `translate(${-x * z}px, ${-y * z}px) scale(${z})`;
      w.classList.toggle('is-far', z < 0.2);
      const grid = z < 0.35 ? 120 : 24;
      el.style.backgroundSize = `${grid * z}px ${grid * z}px`;
      el.style.backgroundPosition = `${-x * z}px ${-y * z}px`;
      clearTimeout(settle);
      settle = window.setTimeout(() => { w.style.willChange = 'auto'; }, 220);
    };
    paint();
    const stop = camera.view.subscribe(paint);
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      session.following.set(null);
      const box = el.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 16 : 1;
      if (e.ctrlKey || e.metaKey) camera.zoom(Math.exp(-Math.max(-60, Math.min(60, e.deltaY * unit)) * 0.01), e.clientX - box.left, e.clientY - box.top);
      else if (e.shiftKey && !e.deltaX) camera.pan(-e.deltaY * unit, 0);
      else camera.pan(-e.deltaX * unit, -e.deltaY * unit);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => { stop(); observer.disconnect(); clearTimeout(settle); el.removeEventListener('wheel', wheel); };
  }, [camera, session]);

  const at = (e: { clientX: number; clientY: number }): Point => {
    const box = root.current!.getBoundingClientRect();
    return camera.toBoard(e.clientX - box.left, e.clientY - box.top);
  };
  const idAt = (e: { clientX: number; clientY: number }): string | null =>
    document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-id]')?.getAttribute('data-id') ?? null;
  const snap = (n: number) => Math.round(n);

  /** Runs at most once per frame with the newest pointer position. */
  const apply = () => {
    queued.current = 0;
    const d = drag.current, p = pointer.current;
    if (!d) return;
    if (d.kind === 'marquee') {
      const rect = rectOf(d.start, p);
      draft.set({ rect });
      const hit = session.store.all().filter((o) => {
        if (o.type !== 'connector') return o.type === 'frame' ? rect.x < o.x && rect.y < o.y && rect.x + rect.w > o.x + o.w && rect.y + rect.h > o.y + o.h : intersects(o, rect);
        const s = connectorSegment(o, (id) => session.store.get(id));
        return intersects(rectOf({ x: s.x1, y: s.y1 }, { x: s.x2, y: s.y2 }), rect);
      });
      session.select([...d.base, ...hit.map((o) => o.id)]);
    } else if (d.kind === 'move') {
      let dx = p.x - d.start.x, dy = p.y - d.start.y;
      if (!d.moved && Math.hypot(dx, dy) * camera.view.value.z < 4) return;
      if (!d.moved) { d.moved = true; session.step(); }
      // Alt moves freely.
      const s = d.box && !free.current ? snapTo({ ...d.box, x: d.box.x + dx, y: d.box.y + dy }, d.others, 6 / camera.view.value.z) : null;
      if (s) { dx += s.dx; dy += s.dy; }
      draft.set(s?.guides.length ? { guides: s.guides } : null);
      session.write((doc) => { for (const i of d.items) patchObject(doc, i.id, { x: snap(i.x + dx), y: snap(i.y + dy) }); });
    } else if (d.kind === 'resize') {
      const { box, handle } = d;
      const fixed = { x: handle.endsWith('w') ? box.x + box.w : box.x, y: handle.startsWith('n') ? box.y + box.h : box.y };
      const w = Math.max(24, handle.endsWith('w') ? fixed.x - p.x : p.x - fixed.x);
      const h = Math.max(24, handle.startsWith('n') ? fixed.y - p.y : p.y - fixed.y);
      const to = { x: handle.endsWith('w') ? fixed.x - w : fixed.x, y: handle.startsWith('n') ? fixed.y - h : fixed.y, w, h };
      session.write((doc) => { for (const m of scaleInto(d.items, box, to)) patchObject(doc, m.id, m.patch); });
    } else if (d.kind === 'create') {
      draft.set(d.type === 'connector' ? { line: [d.start, p] } : d.type === 'sticky' || d.type === 'text' ? null : { rect: rectOf(d.start, p) });
    }
  };

  const pinch = () => {
    const [a, b] = [...touches.current.values()] as [Point, Point];
    return { gap: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    session.following.set(null);
    if (e.pointerType === 'touch') {
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.current.size === 2) {
        // A second finger turns whatever the first was doing into pan and zoom.
        if (queued.current) { cancelAnimationFrame(queued.current); queued.current = 0; }
        draft.set(null);
        root.current!.setPointerCapture(e.pointerId);
        drag.current = { kind: 'pinch', ...pinch() };
        return;
      }
    }
    if (e.button === 2 || drag.current) return;
    const start = at(e);
    pointer.current = start;
    root.current!.setPointerCapture(e.pointerId);
    // Capturing suppresses the blur that would end text editing.
    if (session.editing.value) (document.activeElement as HTMLElement | null)?.blur();
    if (e.button === 1 || space.current || tool === 'hand' || preview) {
      drag.current = { kind: 'pan', last: { x: e.clientX, y: e.clientY } };
      setPanning(true);
      return;
    }
    const handle = (e.target as HTMLElement).dataset.handle as Handle | undefined;
    const id = idAt(e);
    if (editable && handle) {
      const items = session.selected().filter((o) => o.type !== 'connector');
      session.step();
      drag.current = { kind: 'resize', items, handle, box: boundsOf(items)! };
    } else if (editable && tool !== 'select') {
      const hit = id ? session.store.get(id) : undefined;
      drag.current = { kind: 'create', type: tool, start, from: tool === 'connector' && hit && hit.type !== 'connector' ? hit.id : undefined };
    } else if (id) {
      const had = session.selection.value.has(id);
      if (e.shiftKey) { const next = new Set(session.selection.value); if (had) next.delete(id); else next.add(id); session.select(next); return; }
      if (!had) session.select([id]);
      if (!editable) return;
      const items = withContents(session, session.selection.value);
      const moving = new Set(items.map((o) => o.id));
      const a = camera.toBoard(0, 0), b = camera.toBoard(camera.size.w, camera.size.h);
      const others = session.store.all().filter((o) => o.type !== 'connector' && !moving.has(o.id) && intersects(o, rectOf(a, b)));
      drag.current = { kind: 'move', start, items, moved: false, tapped: had ? id : null, box: boundsOf(items.filter((o) => o.type !== 'connector')), others };
    } else {
      const base = e.shiftKey ? session.selection.value : new Set<string>();
      session.select(base);
      drag.current = { kind: 'marquee', start, base };
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    free.current = e.altKey;
    if (touches.current.has(e.pointerId)) touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    pointer.current = at(e);
    session.moveCursor(pointer.current);
    const d = drag.current;
    if (!d) return;
    if (d.kind === 'pinch') {
      if (touches.current.size < 2) return;
      const now = pinch(), box = root.current!.getBoundingClientRect();
      camera.pan(now.mid.x - d.mid.x, now.mid.y - d.mid.y);
      camera.zoom(now.gap / d.gap, now.mid.x - box.left, now.mid.y - box.top);
      Object.assign(d, now);
      return;
    }
    if (d.kind === 'pan') { camera.pan(e.clientX - d.last.x, e.clientY - d.last.y); d.last = { x: e.clientX, y: e.clientY }; return; }
    queued.current ||= requestAnimationFrame(apply);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    touches.current.delete(e.pointerId);
    const d = drag.current;
    if (!d) return;
    pointer.current = at(e);
    if (queued.current) cancelAnimationFrame(queued.current);
    if (d.kind !== 'pan' && d.kind !== 'pinch') apply();
    drag.current = null;
    draft.set(null);
    setPanning(false);
    if (d.kind === 'move' && !d.moved && d.tapped) session.select([d.tapped]);
    if (d.kind === 'move' || d.kind === 'resize') session.step();
    if (d.kind === 'create' && e.type !== 'pointercancel') create(d, pointer.current, idAt(e));
  };

  const create = (d: Extract<Drag, { kind: 'create' }>, end: Point, overId: string | null) => {
    const base = { type: d.type, text: '', createdBy: session.info.user.id };
    const far = Math.hypot(end.x - d.start.x, end.y - d.start.y) * camera.view.value.z > 8;
    let id: string;
    if (d.type === 'connector') {
      const over = overId ? session.store.get(overId) : undefined;
      const to = over && over.type !== 'connector' && over.id !== d.from ? over.id : undefined;
      if (!far) return;
      id = session.act((doc) => insertObject(doc, { ...base, x: snap(d.start.x), y: snap(d.start.y), w: snap(end.x - d.start.x), h: snap(end.y - d.start.y), from: d.from, to }));
    } else {
      const size = DEFAULT_SIZE[d.type];
      const drawn = far && d.type !== 'sticky' && d.type !== 'text' ? rectOf(d.start, end) : null;
      const box = drawn ?? (d.type === 'text' ? { x: d.start.x, y: d.start.y - 20, ...size } : { x: d.start.x - size.w / 2, y: d.start.y - size.h / 2, ...size });
      id = session.act((doc) => insertObject(doc, { ...base, x: snap(box.x), y: snap(box.y), w: Math.max(24, snap(box.w)), h: Math.max(24, snap(box.h)) }));
    }
    setTool('select');
    session.select([id]);
    if (d.type !== 'connector') session.editing.set(id);
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    if (!editable || tool !== 'select') return;
    const id = idAt(e);
    const o = id ? session.store.get(id) : undefined;
    if (o && o.type !== 'connector') { session.select([o.id]); session.editing.set(o.id); return; }
    if (o) {
      const label = prompt('Connector label', o.text);
      if (label !== null) session.act((doc) => patchObject(doc, o.id, { text: label }));
    }
  };

  useEffect(() => {
    const typing = () => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? '') || !!document.querySelector('dialog[open]');
    const down = (e: KeyboardEvent) => {
      if (typing()) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (key === ' ') { if (document.activeElement?.tagName !== 'BUTTON') { space.current = true; setPanning(true); e.preventDefault(); } return; }
      if (mod && (key === '=' || key === '+')) { e.preventDefault(); camera.zoom(1.25); return; }
      if (mod && key === '-') { e.preventDefault(); camera.zoom(0.8); return; }
      if (mod && key === '0') { e.preventDefault(); camera.zoom(1 / camera.view.value.z); return; }
      if (key === 'escape') { session.select([]); setTool('select'); return; }
      if (mod && key === 'a') { e.preventDefault(); session.select(session.store.order.value); return; }
      if (mod && key === 'c') { clipboard = withContents(session, session.selection.value); return; }
      if (!editable) return;
      if (mod && key === 'z') { e.preventDefault(); if (e.shiftKey) session.undo.redo(); else session.undo.undo(); return; }
      if (mod && key === 'y') { e.preventDefault(); session.undo.redo(); return; }
      if (mod && key === 'v') { paste(session, clipboard); clipboard = session.selected(); return; }
      if (mod && key === 'd') { e.preventDefault(); paste(session, withContents(session, session.selection.value)); return; }
      if (mod) return;
      if (key === 'delete' || key === 'backspace') { e.preventDefault(); removeSelected(session); return; }
      const only = session.selected();
      if (key === 'enter' && only.length === 1 && only[0]!.type !== 'connector' && document.activeElement?.tagName !== 'BUTTON') { e.preventDefault(); session.editing.set(only[0]!.id); return; }
      const arrow = ({ arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] } as Record<string, [number, number]>)[key];
      if (arrow && only.length) {
        e.preventDefault();
        const by = e.shiftKey ? 40 : 8;
        const items = withContents(session, session.selection.value);
        if (!e.repeat) session.step();
        session.write((doc) => { for (const o of items) patchObject(doc, o.id, { x: o.x + arrow[0] * by, y: o.y + arrow[1] * by }); });
        return;
      }
      const next = TOOL_KEYS[key];
      if (next) setTool(next);
    };
    const up = (e: KeyboardEvent) => { if (e.key === ' ') { space.current = false; if (drag.current?.kind !== 'pan') setPanning(false); } };
    addEventListener('keydown', down);
    addEventListener('keyup', up);
    return () => { removeEventListener('keydown', down); removeEventListener('keyup', up); };
  }, [session, camera, editable, setTool]);

  return (
    <div
      ref={root} className={`canvas tool-${panning || tool === 'hand' || preview ? 'hand' : tool}${panning ? ' is-panning' : ''}`} data-testid="canvas"
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
      onPointerLeave={() => session.moveCursor(null)} onDoubleClick={onDoubleClick} onContextMenu={(e) => e.preventDefault()}
    >
      <div ref={world} className="world"><Objects store={store} session={session} camera={camera} /></div>
      <Draft draft={draft} camera={camera} />
      {!preview && <Overlay session={session} camera={camera} editable={editable} />}
      {children}
    </div>
  );
}

function Draft({ draft, camera }: { draft: Signal<{ rect?: Rect; line?: [Point, Point]; guides?: Guide[] } | null>; camera: Camera }) {
  const d = useSignal(draft);
  const v = useSignal(camera.view);
  if (!d) return null;
  const s = (p: Point) => ({ x: (p.x - v.x) * v.z, y: (p.y - v.y) * v.z });
  if (d.guides) return <svg className="draft-line guides">{d.guides.map((g, i) => {
    const [a, b] = g.axis === 'x' ? [s({ x: g.at, y: g.from }), s({ x: g.at, y: g.to })] : [s({ x: g.from, y: g.at }), s({ x: g.to, y: g.at })];
    return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />;
  })}</svg>;
  if (d.line) { const [a, b] = d.line.map(s) as [Point, Point]; return <svg className="draft-line"><line x1={a.x} y1={a.y} x2={b.x} y2={b.y} /></svg>; }
  if (!d.rect) return null;
  const p = s(d.rect);
  return <div className="draft" style={{ transform: `translate(${p.x}px, ${p.y}px)`, width: d.rect.w * v.z, height: d.rect.h * v.z }} />;
}

/** Selection frame and other people's cursors, drawn in screen pixels so they keep their size at any zoom. */
function Overlay({ session, camera, editable }: { session: BoardSession; camera: Camera; editable: boolean }) {
  const v = useSignal(camera.view);
  const selection = useSignal(session.selection);
  const peers = useSignal(session.peers);
  const editing = useSignal(session.editing);
  useSignal(session.store.version);
  const box = selection.size ? boundsOf(session.selected().filter((o) => o.type !== 'connector')) : null;
  const place = (r: Rect) => ({ transform: `translate(${(r.x - v.x) * v.z}px, ${(r.y - v.y) * v.z}px)`, width: r.w * v.z, height: r.h * v.z });
  return (
    <div className="overlay">
      {Object.entries(peers).map(([id, p]) => {
        const theirs = p.selection.length ? boundsOf(p.selection.map((s) => session.store.get(s)).filter((o) => !!o && o.type !== 'connector') as BoardObject[]) : null;
        return theirs && <div key={id} className="peer-selection" style={{ ...place(theirs), borderColor: p.color }} />;
      })}
      {box && !editing && (
        <div className="selection" style={place(box)}>
          {editable && (['nw', 'ne', 'sw', 'se'] as const).map((h) => <i key={h} className={`handle handle-${h}`} data-handle={h} />)}
        </div>
      )}
      {Object.entries(peers).map(([id, p]) => p.cursor && (
        <div key={id} className="cursor" data-testid="cursor" style={{ transform: `translate(${(p.cursor.x - v.x) * v.z}px, ${(p.cursor.y - v.y) * v.z}px)` }}>
          <svg width="16" height="18" viewBox="0 0 16 18" aria-hidden="true"><path d="M1 1l5.2 15 2.4-6.2L15 7.6z" fill={p.color} stroke="#fff" strokeWidth="1.4" /></svg>
          <span style={{ background: p.color }}>{p.name}</span>
        </div>
      ))}
    </div>
  );
}
