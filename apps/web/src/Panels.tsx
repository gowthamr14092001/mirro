import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, FileText, History, Mic, MousePointerClick, Redo2, RotateCcw, SearchCheck, Sparkles, Trash2, Undo2, X } from 'lucide-react';
import type { AiProgress, BoardObject } from '@mirro/shared';
import { ago, api, message } from './api.ts';
import type { Camera } from './camera.ts';
import type { BoardSession } from './session.ts';
import { StaticStore, useSignal } from './store.ts';

export interface Comment {
  id: string; objectId: string | null; parentId: string | null; body: string; resolvedAt: string | null; createdAt: string;
  authorId: string; authorName: string; byAi: boolean;
}
export type PanelName = 'ai' | 'comments' | 'history';

export function useComments(session: BoardSession) {
  const [comments, setComments] = useState<Comment[]>([]);
  const path = `/boards/${session.info.board.id}/comments`;
  const load = useCallback(() => { api('GET', path).then((r) => setComments(r.comments), () => {}); }, [path]);
  useEffect(() => { load(); return session.onEvent((e) => { if (e.type === 'comments') load(); }); }, [load, session]);
  return { comments, path, load };
}

function Panel({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return <aside className="panel" aria-label={title}><header><h2>{title}</h2><button className="icon" aria-label={`Close ${title}`} onClick={onClose}><X size={18} /></button></header>{children}</aside>;
}

/* ---------- comments ---------- */

type Member = { id: string; name: string };

function Composer({ people, placeholder, onSend, autoFocus }: { people: Member[]; placeholder: string; onSend: (body: string, mentions: string[]) => Promise<void>; autoFocus?: boolean }) {
  const [body, setBody] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const query = /(?:^|\s)@([^@\n]{0,30})$/.exec(body)?.[1]?.toLowerCase();
  const matches = query === undefined ? [] : people.filter((p) => p.name.toLowerCase().startsWith(query) && p.name.toLowerCase() !== query).slice(0, 5);
  const pick = (p: Member) => { setBody(body.replace(/@[^@\n]*$/, `@${p.name} `)); ref.current!.focus(); };
  const send = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    setError('');
    try { await onSend(body.trim(), people.filter((p) => body.includes(`@${p.name}`)).map((p) => p.id)); setBody(''); } catch (e) { setError(message(e)); }
    setBusy(false);
  };
  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <textarea ref={ref} value={body} placeholder={placeholder} aria-label={placeholder} rows={2} maxLength={4000} autoFocus={autoFocus} onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (matches[0] && query) pick(matches[0]); else void send();
        }} />
      {matches.length > 0 && <ul className="mentions">{matches.map((p) => <li key={p.id}><button type="button" onClick={() => pick(p)}>@{p.name}</button></li>)}</ul>}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn" disabled={busy || !body.trim()}>{placeholder === 'Reply' ? 'Reply' : 'Comment'}</button>
    </form>
  );
}

export function CommentsPanel({ session, camera, data, onClose }: { session: BoardSession; camera: Camera; data: ReturnType<typeof useComments>; onClose: () => void }) {
  const { comments, path, load } = data;
  const [people, setPeople] = useState<Member[]>([]);
  const [showResolved, setShowResolved] = useState(false);
  const [error, setError] = useState('');
  const selection = useSignal(session.selection);
  useSignal(session.store.version);
  const target = selection.size === 1 ? session.selected()[0] : undefined;
  useEffect(() => { api('GET', `/boards/${session.info.board.id}/people`).then((r) => setPeople(r.people), () => {}); }, [session]);
  const run = (p: Promise<unknown>) => { setError(''); p.then(load, (e) => setError(message(e))); };
  const send = async (body: string, mentions: string[], extra: object) => { await api('POST', path, { body, mentions, ...extra }); load(); };
  const threads = comments.filter((c) => !c.parentId && (showResolved || !c.resolvedAt) && (!target || c.objectId === target.id)).reverse();
  const resolved = comments.filter((c) => !c.parentId && c.resolvedAt).length;
  const name = (o: BoardObject) => o.text.split('\n')[0]?.slice(0, 40) || `Untitled ${o.type}`;
  const row = (c: Comment, thread: boolean) => (
    <div className="comment" key={c.id} id={`comment-${c.id}`}>
      <div className="comment-head">
        <strong>{c.authorName}</strong><small>{ago(c.createdAt)}</small>
        {session.canComment && thread && <button className="icon" title={c.resolvedAt ? 'Reopen' : 'Resolve'} aria-label={c.resolvedAt ? 'Reopen thread' : 'Resolve thread'} onClick={() => run(api('PATCH', `${path}/${c.id}`, { resolved: !c.resolvedAt }))}>{c.resolvedAt ? <RotateCcw size={14} /> : <Check size={15} />}</button>}
        {(c.authorId === session.info.user.id || session.info.role === 'owner') && <button className="icon" title="Delete" aria-label="Delete comment" onClick={() => run(api('DELETE', `${path}/${c.id}`))}><Trash2 size={14} /></button>}
      </div>
      <p>{c.body}</p>
    </div>
  );
  return (
    <Panel title="Comments" onClose={onClose}>
      {session.canComment && <Composer key={target?.id ?? 'board'} people={people} placeholder={target ? `Comment on "${name(target)}"` : 'Comment on the board, @ to mention'} onSend={(b, m) => send(b, m, { objectId: target?.id })} />}
      {error && <p className="error" role="alert">{error}</p>}
      {resolved > 0 && <label className="check"><input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} />Show {resolved} resolved</label>}
      <div className="panel-list">
        {threads.map((t) => {
          const o = t.objectId ? session.store.get(t.objectId) : undefined;
          return (
            <article key={t.id} className={`thread${t.resolvedAt ? ' is-resolved' : ''}`}>
              {t.objectId && (o ? <button className="link" onClick={() => { session.select([o.id]); camera.fit([o]); }}>On "{name(o)}"</button> : <small>On something since deleted</small>)}
              {row(t, true)}
              {comments.filter((c) => c.parentId === t.id).map((c) => row(c, false))}
              {session.canComment && !t.resolvedAt && <Composer people={people} placeholder="Reply" onSend={(b, m) => send(b, m, { parentId: t.id })} />}
            </article>
          );
        })}
        {!threads.length && <p className="empty">{target ? 'No open comments on this object.' : 'No open comments. Select an object to comment on it.'}</p>}
      </div>
    </Panel>
  );
}

/* ---------- versions ---------- */

interface Version { id: string; kind: string; label: string; objectCount: number; createdAt: string; createdBy: string | null }

export function HistoryPanel({ session, camera, onClose }: { session: BoardSession; camera: Camera; onClose: () => void }) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const preview = useSignal(session.preview);
  const path = `/boards/${session.info.board.id}/versions`;
  const load = useCallback(() => { api('GET', path).then((r) => setVersions(r.versions), (e) => setError(message(e))); }, [path]);
  useEffect(() => { load(); const stop = session.onEvent((e) => { if (e.type === 'versions') load(); }); return () => { stop(); session.preview.set(null); }; }, [load, session]);
  const run = async (work: () => Promise<unknown>) => { setBusy(true); setError(''); try { await work(); } catch (e) { setError(message(e)); } setBusy(false); };
  return (
    <Panel title="Version history" onClose={onClose}>
      {session.canEdit && <form className="row" onSubmit={(e) => {
        e.preventDefault();
        const form = e.currentTarget;
        void run(async () => { await api('POST', path, { label: new FormData(form).get('label') }); form.reset(); load(); });
      }}><input name="label" required maxLength={80} placeholder="Name this version" aria-label="Name this version" /><button className="btn" disabled={busy}>Save</button></form>}
      {error && <p className="error" role="alert">{error}</p>}
      <ul className="panel-list versions">
        {versions?.map((v) => (
          <li key={v.id} className={preview?.id === v.id ? 'is-open' : ''}>
            <button className="version" disabled={busy} onClick={() => void run(async () => {
              const { objects } = await api<{ objects: BoardObject[] }>('GET', `${path}/${v.id}`);
              session.editing.set(null);
              session.preview.set({ id: v.id, label: v.label, store: new StaticStore(objects) });
              camera.fit(objects);
            })}><strong>{v.label}</strong><small>{ago(v.createdAt)}{v.createdBy && ` by ${v.createdBy}`}, {v.objectCount} objects</small></button>
            {preview?.id === v.id && <div className="row">
              {session.canEdit && <button className="btn btn-primary" disabled={busy} onClick={() => void run(async () => { await api('POST', `${path}/${v.id}/restore`); session.preview.set(null); })}>Restore this version</button>}
              <button className="btn" onClick={() => session.preview.set(null)}>Back to now</button>
            </div>}
          </li>
        ))}
      </ul>
      {versions?.length === 0 && <p className="empty"><History size={16} /> Versions are saved every 10 minutes while people edit. Save one yourself at any time.</p>}
    </Panel>
  );
}

/* ---------- AI ---------- */

const KIND: Record<string, string> = { cluster: 'Cluster notes', diagram: 'Draw a diagram', summary: 'Summarise the board', critique: 'Critique the design' };

export function AiPanel({ session, camera, onClose, onShowComments }: { session: BoardSession; camera: Camera; onClose: () => void; onShowComments: () => void }) {
  const jobs = useSignal(session.jobs);
  const edits = useSignal(session.edits);
  const selection = useSignal(session.selection);
  const version = useSignal(session.store.version);
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const notes = useMemo(() => session.store.all().filter((o) => o.type === 'sticky' && o.text.trim()), [session, version]);
  const picked = notes.filter((n) => selection.has(n.id));
  const toCluster = picked.length >= 2 ? picked : notes;
  const start = async (input: object) => {
    setStarting(true);
    setError('');
    try { await api('POST', `/boards/${session.info.board.id}/ai`, { ...input, near: camera.centre() }); return true; } catch (e) { setError(message(e)); return false; } finally { setStarting(false); }
  };
  const show = (id: string) => { const e = edits.find((x) => x.id === id); if (e?.created.length) camera.fit(e.created); };
  const results = edits.filter((e) => e.kind !== 'restore' || !e.undone);
  return (
    <Panel title="AI facilitator" onClose={onClose}>
      {session.canEdit ? <div className="ai-actions">
        <button className="btn" disabled={starting || toCluster.length < 2} onClick={() => void start({ kind: 'cluster', objectIds: toCluster.slice(0, 400).map((n) => n.id) })}>
          <MousePointerClick size={16} />{picked.length >= 2 ? `Cluster ${picked.length} selected notes` : notes.length >= 2 ? `Cluster all ${notes.length} notes` : 'Cluster notes (write at least two)'}
        </button>
        <button className="btn" disabled={starting} onClick={() => void start({ kind: 'summary' })}><FileText size={16} />Summarise the board</button>
        <button className="btn" disabled={starting} onClick={() => void start({ kind: 'critique' })}><SearchCheck size={16} />Critique my system design</button>
        <form onSubmit={(e) => { e.preventDefault(); void start({ kind: 'diagram', prompt }).then((ok) => { if (ok) setPrompt(''); }); }}>
          <label>Draw a diagram<textarea value={prompt} rows={3} maxLength={4000} placeholder="Draw the architecture of a URL shortener" onChange={(e) => setPrompt(e.target.value)} /></label>
          <button className="btn btn-primary" disabled={starting || prompt.trim().length < 3}>Draw</button>
        </form>
      </div> : <p className="empty">Editors can ask the AI to work on this board.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="panel-list">
        {jobs.slice(0, 8).map((j) => <Job key={j.id} job={j} onShow={j.kind === 'critique' ? onShowComments : () => show(j.id)} hasResult={j.kind === 'critique' || edits.some((e) => e.id === j.id && !e.undone)} />)}
      </div>
      {results.length > 0 && <><h3>Changes made by the server</h3><ul className="panel-list edits">
        {results.slice(0, 10).map((e) => (
          <li key={e.id}><span className={e.undone ? 'is-undone' : ''}>{e.label}<small>{ago(e.at)}</small></span>
            {session.canEdit && <button className="btn" onClick={() => session.toggleEdit(e.id)}>{e.undone ? <><Redo2 size={14} />Redo</> : <><Undo2 size={14} />Undo</>}</button>}</li>
        ))}
      </ul></>}
    </Panel>
  );
}

function Job({ job, onShow, hasResult }: { job: AiProgress; onShow: () => void; hasResult: boolean }) {
  const active = job.status === 'queued' || job.status === 'running';
  return (
    <div className={`job job-${job.status}`} data-testid="ai-job">
      <div><Sparkles size={14} /><strong>{KIND[job.kind]}</strong>{job.status === 'done' && hasResult && <button className="link" onClick={onShow}>Show</button>}</div>
      <p role="status">{job.status === 'failed' ? job.error : job.stage}</p>
      {active && <progress max={100} value={job.progress} />}
      {job.engine === 'basic' && <small>Made with basic rules, because the AI model was not available.</small>}
    </div>
  );
}

/* ---------- voice ---------- */

export function VoiceButton({ onText }: { onText: (text: string) => void }) {
  const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
  const [on, setOn] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<any>(null);
  useEffect(() => () => active.current?.abort(), []);
  const toggle = () => {
    if (on) { active.current.stop(); return; }
    setError('');
    const r = (active.current = new Recognition());
    r.lang = navigator.language;
    r.continuous = true;
    r.onresult = (e: any) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const text = e.results[i].isFinal ? String(e.results[i][0].transcript).trim() : '';
        if (text) onText(text.charAt(0).toUpperCase() + text.slice(1));
      }
    };
    r.onerror = (e: any) => { if (e.error !== 'no-speech' && e.error !== 'aborted') setError(e.error === 'not-allowed' ? 'Allow the microphone to dictate notes.' : 'Dictation stopped. Try again.'); };
    r.onend = () => setOn(false);
    r.start();
    setOn(true);
  };
  const label = !Recognition ? 'Dictation needs Chrome, Edge or Safari' : on ? 'Stop dictating' : 'Dictate sticky notes';
  return <>
    <button className={`tool${on ? ' is-live' : ''}`} disabled={!Recognition} title={label} aria-label={label} aria-pressed={on} onClick={toggle}><Mic size={19} /></button>
    {(on || error) && <span className="voice-hint" role="status">{error || 'Listening. Each sentence becomes a note.'}</span>}
  </>;
}
