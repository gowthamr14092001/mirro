import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { boundsOf, connectorSegment, intersects, patchObject, votesOf } from '@mirro/shared';
import type { BoardObject, Rect } from '@mirro/shared';
import type { Camera } from './camera.ts';
import type { BoardSession } from './session.ts';
import { useObject, useSignal } from './store.ts';
import type { ObjectStore } from './store.ts';

/** Live text field: every keystroke is a character-level CRDT edit, and others' typing appears without moving the caret. */
function Editor({ session, object }: { session: BoardSession; object: BoardObject }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const pause = useRef(0);
  useEffect(() => {
    const el = ref.current!;
    session.step();
    el.focus({ preventScroll: true });
    el.select();
    return () => { clearTimeout(pause.current); session.step(); };
  }, [session]);
  useLayoutEffect(() => {
    const el = ref.current!;
    if (el.value !== object.text) {
      const [from, to, old] = [el.selectionStart, el.selectionEnd, el.value];
      let same = 0;
      while (same < old.length && old[same] === object.text[same]) same++;
      const shift = (at: number) => (at <= same ? at : Math.max(same, at + object.text.length - old.length));
      el.value = object.text;
      el.setSelectionRange(shift(from), shift(to));
    }
    if (object.type !== 'text') { el.style.height = '0'; el.style.height = `${el.scrollHeight}px`; }
  }, [object.text, object.type, object.w]);
  return (
    <textarea
      ref={ref} className="obj-editor" defaultValue={object.text} aria-label={`Text of this ${object.type}`} maxLength={20000}
      onChange={(e) => {
        const text = e.target.value;
        session.write((doc) => patchObject(doc, object.id, { text }));
        // A pause ends the undo step, so undo removes a phrase and not everything typed.
        clearTimeout(pause.current);
        pause.current = window.setTimeout(() => session.step(), 900);
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' || (e.key === 'Enter' && (object.type === 'frame' || e.ctrlKey || e.metaKey))) { e.preventDefault(); session.editing.set(null); }
      }}
      onBlur={() => { if (session.editing.value === object.id) session.editing.set(null); }}
    />
  );
}

const Shape = memo(function Shape({ store, session, id, selected, editing }: {
  store: ObjectStore; session: BoardSession; id: string; selected: boolean; editing: boolean;
}) {
  const o = useObject(store, id);
  if (!o) return null;
  const votes = votesOf(o);
  // left/top and no clipping by default: a transform or clip on each of 2,000 shapes gives the browser
  // 2,000 paint nodes to revisit on every pan frame. Only text that may not fit gets clipped.
  const long = o.text.length + (o.text.split('\n').length - 1) * (o.w / 9) > (o.w / 9) * (o.h / 22) * 0.55;
  return (
    <div
      className={`obj obj-${o.type}${selected ? ' is-selected' : ''}${long ? ' is-long' : ''}`} data-id={id} data-object-id={id} data-type={o.type}
      style={{ left: o.x, top: o.y, width: o.w, height: o.h, ...(o.type === 'text' ? { color: o.color } : { backgroundColor: o.color }) }}
    >
      {editing ? <Editor session={session} object={o} /> : <span className="obj-text">{o.text || (o.type === 'frame' ? 'Frame' : '')}</span>}
      {votes > 0 && <b className="votes" title={`${votes} ${votes === 1 ? 'vote' : 'votes'}`}>{votes}</b>}
    </div>
  );
});

const Connector = memo(function Connector({ store, id, selected }: { store: ObjectStore; id: string; selected: boolean }) {
  const o = useObject(store, id);
  const a = useObject(store, o?.from);
  const b = useObject(store, o?.to);
  if (!o) return null;
  const s = connectorSegment(o, (ref) => (ref === o.from ? a : b));
  const path = `M${s.x1} ${s.y1}L${s.x2} ${s.y2}`;
  return (
    <g className={`connector${selected ? ' is-selected' : ''}`} data-id={id} data-object-id={id} data-type="connector">
      <path className="connector-hit" d={path} />
      <path className="connector-line" d={path} markerEnd="url(#arrow)" />
      {o.text && <text x={(s.x1 + s.x2) / 2} y={(s.y1 + s.y2) / 2 - 7}>{o.text}</text>}
    </g>
  );
});

/** Small boards are always fully in the page. Large ones keep what is near the viewport. */
const CULL_ABOVE = 400;

/** Ids worth rendering. Changes only when the view nears the edge of the prepared area, not on every pan. */
function useNearby(store: ObjectStore, camera: Camera): string[] {
  const order = useSignal(store.order);
  const [ids, setIds] = useState(order);
  const area = useRef<Rect & { z: number }>(undefined);
  useLayoutEffect(() => {
    const view = (): Rect => { const v = camera.view.value; return { x: v.x, y: v.y, w: camera.size.w / v.z, h: camera.size.h / v.z }; };
    const near = (id: string): boolean => {
      const o = store.get(id);
      if (!o) return false;
      if (o.type !== 'connector') return intersects(o, area.current!);
      const s = connectorSegment(o, (ref) => store.get(ref));
      return intersects(boundsOf([{ x: s.x1, y: s.y1, w: s.x2 - s.x1, h: s.y2 - s.y1 }])!, area.current!);
    };
    const update = () => {
      if (order.length <= CULL_ABOVE) { setIds(order); return; }
      const v = view();
      area.current = { x: v.x - v.w * 0.3, y: v.y - v.h * 0.3, w: v.w * 1.6, h: v.h * 1.6, z: camera.view.value.z };
      const next = order.filter(near);
      setIds((old) => (old.length === next.length && old.every((id, i) => id === next[i]) ? old : next));
    };
    update();
    if (order.length <= CULL_ABOVE) return;
    let timer = 0;
    const stopView = camera.view.subscribe(() => {
      const v = view(), a = area.current!;
      const covered = v.x >= a.x && v.y >= a.y && v.x + v.w <= a.x + a.w && v.y + v.h <= a.y + a.h;
      if (!covered || camera.view.value.z > a.z * 1.6) update();
    });
    const stopEdits = store.version.subscribe(() => { timer ||= window.setTimeout(() => { timer = 0; update(); }, 100); });
    return () => { stopView(); stopEdits(); clearTimeout(timer); };
  }, [order, store, camera]);
  return ids;
}

/** Pan and zoom only change a transform above this, so nothing here re-renders while moving around. */
export const Objects = memo(function Objects({ store, session, camera }: { store: ObjectStore; session: BoardSession; camera: Camera }) {
  const order = useNearby(store, camera);
  const selection = useSignal(session.selection);
  const editing = useSignal(session.editing);
  const [frames, links, shapes] = useMemo(() => {
    const of = (f: (t: string) => boolean) => order.filter((id) => f(store.get(id)?.type ?? ''));
    return [of((t) => t === 'frame'), of((t) => t === 'connector'), of((t) => t !== 'frame' && t !== 'connector')];
  }, [order, store]);
  const shape = (id: string) => <Shape key={id} store={store} session={session} id={id} selected={selection.has(id)} editing={editing === id} />;
  return (
    <>
      {frames.map(shape)}
      <svg className="connectors" aria-hidden="true">
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0 10 5 0 10z" fill="#4A5866" />
          </marker>
        </defs>
        {links.map((id) => <Connector key={id} store={store} id={id} selected={selection.has(id)} />)}
      </svg>
      {shapes.map(shape)}
    </>
  );
});
