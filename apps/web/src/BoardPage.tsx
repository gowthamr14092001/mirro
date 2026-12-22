import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, ArrowUpRight, BringToFront, Circle, Copy, Download, Frame, Hand, History, Maximize, MessageSquare, Minus, MousePointer2, Plus,
  Redo2, SendToBack, Sparkles, Square, StickyNote, Trash2, Type, Undo2, UserPlus,
} from 'lucide-react';
import { COLORS, PALETTE, boundsOf, insertObject, patchObject, userColor } from '@mirro/shared';
import type { ServerEdit } from '@mirro/shared';
import { ApiError, api, message, signOut } from './api.ts';
import { Camera } from './camera.ts';
import { Canvas, paste, removeSelected } from './Canvas.tsx';
import type { Tool } from './Canvas.tsx';
import { exportBoard } from './export.ts';
import { AddPerson, People } from './Home.tsx';
import type { Person } from './Home.tsx';
import { AiPanel, CommentsPanel, HistoryPanel, VoiceButton, useComments } from './Panels.tsx';
import type { PanelName } from './Panels.tsx';
import { BoardSession, loadBoard } from './session.ts';
import type { BoardInfo } from './session.ts';
import { useSignal } from './store.ts';
import { Dialog, Menu, Notifications } from './ui.tsx';

export function BoardPage({ id }: { id: string }) {
  const [info, setInfo] = useState<BoardInfo | null>(null);
  const [session, setSession] = useState<BoardSession | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    loadBoard(id).then((i) => { if (live) setInfo(i); }, (e) => {
      if (e instanceof ApiError && e.status === 401) { signOut(); return; }
      if (live) setError(message(e));
    });
    return () => { live = false; };
  }, [id]);
  useEffect(() => {
    if (!info) return;
    const s = new BoardSession(info);
    setSession(s);
    // For automated tests and debugging from the console.
    (window as any).mirro = s;
    return () => s.destroy();
  }, [info]);
  if (error) return <main className="notice"><h1>This board cannot be opened</h1><p>{error}</p><a className="btn" href="/">Go to your boards</a></main>;
  if (!session) return <main className="notice"><p>Opening the board…</p></main>;
  return <Board key={session.info.board.id} session={session} />;
}

const TOOLS: [Tool, string, string, typeof Hand][] = [
  ['select', 'Select', 'V', MousePointer2], ['hand', 'Pan', 'H', Hand], ['sticky', 'Sticky note', 'N', StickyNote], ['rect', 'Rectangle', 'R', Square],
  ['ellipse', 'Ellipse', 'O', Circle], ['text', 'Text', 'T', Type], ['connector', 'Connector', 'C', ArrowUpRight], ['frame', 'Frame', 'F', Frame],
];

function Board({ session }: { session: BoardSession }) {
  const [camera] = useState(() => new Camera());
  const [tool, setTool] = useState<Tool>('select');
  const [panel, setPanel] = useState<PanelName | null>(null);
  const [sharing, setSharing] = useState(false);
  const [name, setName] = useState(session.info.board.name);
  const [error, setError] = useState('');
  const [toast, setToast] = useState<ServerEdit | null>(null);
  const ready = useSignal(session.ready);
  const lost = useSignal(session.lost);
  const preview = useSignal(session.preview);
  const undoable = useSignal(session.history);
  const comments = useComments(session);
  const fitted = useRef(false);
  const boardId = session.info.board.id;

  useEffect(() => { document.title = `${name} · Mirro`; }, [name]);
  useEffect(() => {
    if (!ready || fitted.current) return;
    fitted.current = true;
    camera.fit(session.store.all());
  }, [ready, camera, session]);
  useEffect(() => { camera.covered = panel && innerWidth > 820 ? 342 : 0; }, [panel, camera]);
  useEffect(() => session.onEvent((e) => {
    if (e.type === 'board') api('GET', `/boards/${boardId}`).then((r) => setName(r.board.name), () => {});
  }), [session, boardId]);
  // Tell everyone when an AI edit lands while they are here, with the undo next to it.
  useEffect(() => {
    const opened = Date.now();
    const seen = new Set<string>();
    return session.edits.subscribe(() => {
      const newest = session.edits.value[0];
      if (newest && !newest.undone && newest.at > opened - 2000 && !seen.has(newest.id)) { seen.add(newest.id); setToast(newest); }
      else setToast((t) => (t && session.edits.value.some((x) => x.id === t.id && !x.undone) ? t : null));
    });
  }, [session]);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 12_000); return () => clearTimeout(t); }, [toast]);
  useEffect(() => {
    const id = new URLSearchParams(location.hash.slice(1)).get('comment');
    if (!id) return;
    setPanel('comments');
    const t = setTimeout(() => document.getElementById(`comment-${id}`)?.scrollIntoView({ block: 'center' }), 800);
    return () => clearTimeout(t);
  }, []);

  const speak = useCallback((text: string) => {
    const { x, y } = camera.centre();
    const taken = session.store.all().filter((o) => o.type === 'sticky' && Math.abs(o.y - (y - 90)) < 1).length;
    const id = session.act((doc) => insertObject(doc, { type: 'sticky', x: Math.round(x - 90 + taken * 200), y: Math.round(y - 90), text, createdBy: session.info.user.id }));
    session.select([id]);
  }, [camera, session]);
  const rename = (next: string) => {
    const value = next.trim();
    if (!value || value === name) return;
    setName(value);
    api('PATCH', `/boards/${boardId}`, { name: value }).catch((e) => { setName(name); setError(message(e)); });
  };
  const toggle = (p: PanelName) => setPanel(panel === p ? null : p);
  const open = comments.comments.filter((c) => !c.parentId && !c.resolvedAt);

  return (
    <div className="board">
      <Canvas session={session} camera={camera} tool={tool} setTool={setTool}>
        {!preview && <>
          <Pins session={session} camera={camera} objects={open.map((c) => c.objectId)} onOpen={(id) => { session.select([id]); setPanel('comments'); }} />
          <ContextBar session={session} camera={camera} onComment={() => setPanel('comments')} onError={setError} onAi={() => setPanel('ai')} />
        </>}
      </Canvas>

      <header className="bar bar-top-left">
        <a className="icon" href="/" title="All boards" aria-label="All boards"><ArrowLeft size={18} /></a>
        {session.canEdit
          ? <input key={name} className="board-name" defaultValue={name} maxLength={80} aria-label="Board name" onBlur={(e) => rename(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
          : <strong className="board-name">{name}</strong>}
        <Sync session={session} />
        {!session.canEdit && <span className="role">You can {session.canComment ? 'comment' : 'view'}</span>}
      </header>

      <div className="bar bar-top-right">
        <Faces session={session} />
        <Notifications session={session} />
        <Menu label="Export" icon={<Download size={18} />}>
          {(close) => <div className="menu-items">{(['png', 'svg', 'pdf'] as const).map((f) => (
            <button key={f} onClick={() => { close(); exportBoard((preview?.store ?? session.store).all(), name, f).catch((e) => setError(message(e))); }}>Export as {f.toUpperCase()}</button>
          ))}</div>}
        </Menu>
        <button className="icon" title="Version history" aria-label="Version history" aria-pressed={panel === 'history'} onClick={() => toggle('history')}><History size={18} /></button>
        <button className="icon" title="Comments" aria-label="Comments" aria-pressed={panel === 'comments'} onClick={() => toggle('comments')}><MessageSquare size={18} />{open.length > 0 && <b className="badge badge-quiet">{open.length}</b>}</button>
        <button className="btn" aria-pressed={panel === 'ai'} onClick={() => toggle('ai')}><Sparkles size={16} />AI</button>
        {session.info.role === 'owner' && <button className="btn btn-primary" onClick={() => setSharing(true)}><UserPlus size={16} />Share</button>}
      </div>

      {session.canEdit && !preview && (
        <nav className="bar tools" aria-label="Tools">
          {TOOLS.map(([id, label, key, Icon]) => (
            <button key={id} className="tool" title={`${label} (${key})`} aria-label={label} aria-pressed={tool === id} onClick={() => setTool(id)}><Icon size={19} /></button>
          ))}
          <VoiceButton onText={speak} />
          <hr />
          <button className="tool" title="Undo (Ctrl Z)" aria-label="Undo" disabled={!undoable.undo} onClick={() => session.undo.undo()}><Undo2 size={19} /></button>
          <button className="tool" title="Redo (Ctrl Shift Z)" aria-label="Redo" disabled={!undoable.redo} onClick={() => session.undo.redo()}><Redo2 size={19} /></button>
        </nav>
      )}
      <Zoom camera={camera} onFit={() => camera.fit((preview?.store ?? session.store).all())} />

      {preview && <div className="banner" role="status">Viewing "{preview.label}". The live board is unchanged.</div>}
      {lost && <div className="banner banner-bad" role="alert">{lost} <a href="/login">Sign in</a></div>}
      {error && <div className="banner banner-bad" role="alert">{error}<button className="link" onClick={() => setError('')}>Dismiss</button></div>}
      {!ready && !lost && <div className="banner" role="status">Loading the board…</div>}
      {toast && !error && !lost && (
        <div className="toast" role="status">{toast.label}{session.canEdit && <button className="btn" onClick={() => session.toggleEdit(toast.id)}><Undo2 size={14} />Undo</button>}</div>
      )}

      {panel === 'ai' && <AiPanel session={session} camera={camera} onClose={() => setPanel(null)} onShowComments={() => { session.select([]); setPanel('comments'); }} />}
      {panel === 'comments' && <CommentsPanel session={session} camera={camera} data={comments} onClose={() => setPanel(null)} />}
      {panel === 'history' && <HistoryPanel session={session} camera={camera} onClose={() => setPanel(null)} />}
      {sharing && <Share boardId={boardId} onClose={() => setSharing(false)} />}
    </div>
  );
}

const STATUS = { connecting: 'Connecting…', saving: 'Saving…', saved: 'Saved', offline: 'Offline, changes kept here' } as const;
function Sync({ session }: { session: BoardSession }) {
  const status = useSignal(session.status);
  const instance = useSignal(session.instance);
  return <span className={`sync sync-${status}`} role="status" data-testid="sync-status" data-status={status} data-instance={instance} title={instance && `Connected through ${instance}`}>
    {session.canEdit || status === 'connecting' ? STATUS[status] : status === 'offline' ? 'Offline' : 'Live'}
  </span>;
}

function Faces({ session }: { session: BoardSession }) {
  const peers = useSignal(session.peers);
  const people = new Map(Object.values(peers).filter((p) => p.userId !== session.info.user.id).map((p) => [p.userId, p]));
  const shown = [...people.values()].slice(0, 5);
  const face = (id: string, name: string) => <span key={id} className="face" title={name} style={{ background: userColor(id) }}>{name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase()}</span>;
  return <div className="faces" aria-label={`${people.size + 1} people here`}>
    {shown.map((p) => face(p.userId, p.name))}{people.size > 5 && <span className="face face-more">+{people.size - 5}</span>}
    {face(session.info.user.id, session.info.user.name)}
  </div>;
}

function Zoom({ camera, onFit }: { camera: Camera; onFit: () => void }) {
  const v = useSignal(camera.view);
  return <div className="bar zoom">
    <button className="icon" title="Zoom out" aria-label="Zoom out" onClick={() => camera.zoom(0.8)}><Minus size={16} /></button>
    <button className="zoom-value" title="Zoom to 100%" onClick={() => camera.zoom(1 / v.z)}>{Math.round(v.z * 100)}%</button>
    <button className="icon" title="Zoom in" aria-label="Zoom in" onClick={() => camera.zoom(1.25)}><Plus size={16} /></button>
    <button className="icon" title="Fit everything" aria-label="Fit everything" onClick={onFit}><Maximize size={16} /></button>
  </div>;
}

function Pins({ session, camera, objects, onOpen }: { session: BoardSession; camera: Camera; objects: (string | null)[]; onOpen: (id: string) => void }) {
  const v = useSignal(camera.view);
  useSignal(session.store.version);
  const count = new Map<string, number>();
  for (const id of objects) if (id) count.set(id, (count.get(id) ?? 0) + 1);
  return <>{[...count].map(([id, n]) => {
    const o = session.store.get(id);
    if (!o) return null;
    const x = (o.x + Math.max(o.w, 0) - v.x) * v.z, y = (o.y - v.y) * v.z;
    if (x < -40 || y < -40 || x > camera.size.w + 40 || y > camera.size.h + 40) return null;
    return <button key={id} className="pin" aria-label={`${n} open comments`} style={{ transform: `translate(${x}px, ${y}px)` }} onPointerDown={(e) => e.stopPropagation()} onClick={() => onOpen(id)}>{n}</button>;
  })}</>;
}

function ContextBar({ session, camera, onComment, onAi, onError }: { session: BoardSession; camera: Camera; onComment: () => void; onAi: () => void; onError: (m: string) => void }) {
  const v = useSignal(camera.view);
  const selection = useSignal(session.selection);
  const editing = useSignal(session.editing);
  useSignal(session.store.version);
  const objects = session.selected();
  const box = boundsOf(objects);
  if (!selection.size || !box || editing) return null;
  const notes = objects.filter((o) => o.type === 'sticky' && o.text.trim());
  const colorable = objects.filter((o) => o.type !== 'connector' && o.type !== 'text');
  const left = Math.min(Math.max((box.x + box.w / 2 - v.x) * v.z, 230), Math.max(230, camera.size.w - 230));
  const above = (box.y - v.y) * v.z - 56;
  const top = Math.min(above > 64 ? above : (box.y + box.h - v.y) * v.z + 14, camera.size.h - 60);
  const order = (front: boolean) => {
    const zs = session.store.all().map((o) => o.z ?? 0);
    const edge = front ? Math.max(...zs) : Math.min(...zs) - objects.length - 1;
    session.act((doc) => [...objects].sort((a, b) => (a.z ?? 0) - (b.z ?? 0)).forEach((o, i) => patchObject(doc, o.id, { z: edge + i + 1 })));
  };
  const cluster = () => {
    onAi();
    api('POST', `/boards/${session.info.board.id}/ai`, { kind: 'cluster', objectIds: notes.slice(0, 400).map((n) => n.id) }).catch((e) => onError(message(e)));
  };
  return (
    <div className="context" style={{ transform: `translate(${left}px, ${Math.max(64, top)}px) translateX(-50%)` }} onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {session.canEdit && <>
        {colorable.length > 0 && PALETTE.map((c) => <button key={c} className="swatch" style={{ background: c }} title={Object.entries(COLORS).find(([, x]) => x === c)![0]} aria-label={`Colour ${Object.entries(COLORS).find(([, x]) => x === c)![0]}`} onClick={() => session.act((doc) => colorable.forEach((o) => patchObject(doc, o.id, { color: c })))} />)}
        {notes.length >= 2 && <button className="btn" onClick={cluster}><Sparkles size={14} />Cluster</button>}
      </>}
      {session.canComment && objects.length === 1 && <button className="icon" title="Comment" aria-label="Comment on this" onClick={onComment}><MessageSquare size={16} /></button>}
      {session.canEdit && <>
        <button className="icon" title="Bring to front" aria-label="Bring to front" onClick={() => order(true)}><BringToFront size={16} /></button>
        <button className="icon" title="Send to back" aria-label="Send to back" onClick={() => order(false)}><SendToBack size={16} /></button>
        <button className="icon" title="Duplicate (Ctrl D)" aria-label="Duplicate" onClick={() => paste(session, objects)}><Copy size={16} /></button>
        <button className="icon" title="Delete" aria-label="Delete selection" onClick={() => removeSelected(session)}><Trash2 size={16} /></button>
      </>}
    </div>
  );
}

function Share({ boardId, onClose }: { boardId: string; onClose: () => void }) {
  const [people, setPeople] = useState<Person[]>([]);
  const [links, setLinks] = useState<{ token: string; role: string }[]>([]);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const load = useCallback(() => {
    Promise.all([api('GET', `/boards/${boardId}/people`), api('GET', `/boards/${boardId}/links`)])
      .then(([p, l]) => { setPeople(p.people); setLinks(l.links); }, (e) => setError(message(e)));
  }, [boardId]);
  useEffect(load, [load]);
  const run = (p: Promise<unknown>) => { setError(''); p.then(load, (e) => setError(message(e))); };
  const url = useMemo(() => (token: string) => `${location.origin}/share/${token}`, []);
  return (
    <Dialog title="Share this board" onClose={onClose}>
      <AddPerson onAdd={(email, role) => run(api('PUT', `/boards/${boardId}/people`, { email, role }))} />
      <People people={people} canManage onRole={(p, role) => run(api('PUT', `/boards/${boardId}/people`, { email: p.email, role }))} onRemove={(p) => run(api('DELETE', `/boards/${boardId}/people/${p.id}`))} />
      <h3>Links</h3>
      <p className="hint">Anyone signed in who opens a link joins with its role.</p>
      <ul className="people">
        {links.map((l) => (
          <li key={l.token}>
            <input readOnly value={url(l.token)} aria-label={`${l.role} link`} onFocus={(e) => e.target.select()} /><small>{l.role}</small>
            <button className="btn" onClick={() => navigator.clipboard.writeText(url(l.token)).then(() => setCopied(l.token), () => setError('Copying was blocked. Select the link and copy it.'))}>{copied === l.token ? 'Copied' : 'Copy'}</button>
            <button className="icon" title="Turn off" aria-label={`Turn off ${l.role} link`} onClick={() => run(api('DELETE', `/boards/${boardId}/links/${l.token}`))}><Trash2 size={15} /></button>
          </li>
        ))}
      </ul>
      <div className="row">{(['viewer', 'commenter', 'editor'] as const).map((r) => <button key={r} className="btn" onClick={() => run(api('POST', `/boards/${boardId}/links`, { role: r }))}>New {r} link</button>)}</div>
      {error && <p className="error" role="alert">{error}</p>}
    </Dialog>
  );
}
