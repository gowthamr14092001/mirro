import { useCallback, useEffect, useState } from 'react';
import { LogOut, Plus, Trash2, Users } from 'lucide-react';
import { ROLES, TEMPLATES, atLeast, templateObjects } from '@mirro/shared';
import type { Role, TemplateId } from '@mirro/shared';
import { ago, api, message, signOut } from './api.ts';
import { Dialog, Notifications } from './ui.tsx';

interface Workspace { id: string; name: string; role: Role }
interface Board { id: string; name: string; workspaceId: string; updatedAt: string; role: Role }

export function Home() {
  const [data, setData] = useState<{ workspaces: Workspace[]; boards: Board[] } | null>(null);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState<Workspace | null>(null);
  const [members, setMembers] = useState<Workspace | null>(null);
  const load = useCallback(() => {
    api('GET', '/workspaces').then(setData, (e) => { if (e.status === 401) signOut(); else setError(message(e)); });
  }, []);
  useEffect(() => { document.title = 'Boards · Mirro'; load(); }, [load]);
  const guest = data?.boards.filter((b) => !data.workspaces.some((w) => w.id === b.workspaceId)) ?? [];
  const list = (boards: Board[]) => (
    <ul className="boards">
      {boards.map((b) => (
        <li key={b.id}>
          <a href={`/board/${b.id}`}><strong>{b.name}</strong><span>Edited {ago(b.updatedAt)}{b.role !== 'owner' && `, you are ${b.role === 'viewer' || b.role === 'commenter' ? 'a' : 'an'} ${b.role}`}</span></a>
          {b.role === 'owner' && (
            <button className="icon" title={`Delete ${b.name}`} aria-label={`Delete ${b.name}`} onClick={() => {
              if (confirm(`Delete "${b.name}" for everyone? This cannot be undone.`)) api('DELETE', `/boards/${b.id}`).then(load, (e) => setError(message(e)));
            }}><Trash2 size={16} /></button>
          )}
        </li>
      ))}
    </ul>
  );
  return (
    <div className="home">
      <header><h1>Mirro</h1><div><Notifications /><button className="btn" onClick={signOut}><LogOut size={16} />Sign out</button></div></header>
      {error && <p className="error" role="alert">{error}</p>}
      {!data && !error && <p>Loading your boards…</p>}
      {data?.workspaces.map((w) => {
        const boards = data.boards.filter((b) => b.workspaceId === w.id);
        return (
          <section key={w.id}>
            <div className="section-head">
              <h2>{w.name}</h2>
              <button className="btn" onClick={() => setMembers(w)}><Users size={16} />Members</button>
              {atLeast(w.role, 'editor') && <button className="btn btn-primary" onClick={() => setCreating(w)}><Plus size={16} />New board</button>}
            </div>
            {boards.length ? list(boards) : <p className="empty">No boards here yet.{atLeast(w.role, 'editor') && ' Create one to start.'}</p>}
          </section>
        );
      })}
      {guest.length > 0 && <section><div className="section-head"><h2>Shared with you</h2></div>{list(guest)}</section>}
      {data && <button className="link" onClick={() => {
        const name = prompt('Name of the new workspace');
        if (name?.trim()) api('POST', '/workspaces', { name }).then(load, (e) => setError(message(e)));
      }}>Create another workspace</button>}
      {creating && <NewBoard workspace={creating} onClose={() => setCreating(null)} />}
      {members && <Members workspace={members} onClose={() => { setMembers(null); load(); }} />}
    </div>
  );
}

function NewBoard({ workspace, onClose }: { workspace: Workspace; onClose: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    try {
      const { id } = await api('POST', `/workspaces/${workspace.id}/boards`, { name: form.get('name') });
      const template = form.get('template') as TemplateId | 'blank';
      if (template !== 'blank') await api('POST', `/boards/${id}/objects/batch`, { objects: templateObjects(template) });
      location.assign(`/board/${id}`);
    } catch (err) { setError(message(err)); setBusy(false); }
  };
  return (
    <Dialog title="New board" onClose={onClose}>
      <form onSubmit={submit}>
        <label>Name<input name="name" required maxLength={80} autoFocus defaultValue="Untitled board" onFocus={(e) => e.target.select()} /></label>
        <fieldset className="templates">
          <legend>Start from</legend>
          <label><input type="radio" name="template" value="blank" defaultChecked /><span><strong>Blank</strong>An empty canvas</span></label>
          {Object.entries(TEMPLATES).map(([id, t]) => <label key={id}><input type="radio" name="template" value={id} /><span><strong>{t.name}</strong>{t.about}</span></label>)}
        </fieldset>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn btn-primary" disabled={busy}>Create board</button>
      </form>
    </Dialog>
  );
}

function Members({ workspace, onClose }: { workspace: Workspace; onClose: () => void }) {
  const [members, setMembers] = useState<{ id: string; name: string; email: string; role: Role }[]>([]);
  const [error, setError] = useState('');
  const path = `/workspaces/${workspace.id}/members`;
  const load = useCallback(() => { api('GET', path).then((r) => setMembers(r.members), (e) => setError(message(e))); }, [path]);
  useEffect(load, [load]);
  const run = (p: Promise<unknown>) => { setError(''); p.then(load, (e) => { setError(message(e)); load(); }); };
  const owner = workspace.role === 'owner';
  return (
    <Dialog title={`Members of ${workspace.name}`} onClose={onClose}>
      <People people={members} canManage={owner} onRole={(m, role) => run(api('PUT', path, { email: m.email, role }))} onRemove={(m) => run(api('DELETE', `${path}/${m.id}`))} />
      {owner && <AddPerson onAdd={(email, role) => run(api('PUT', path, { email, role }))} />}
      {error && <p className="error" role="alert">{error}</p>}
    </Dialog>
  );
}

export interface Person { id: string; name: string; email?: string; role: Role; viaWorkspace?: boolean }
export function People<P extends Person>({ people, canManage, onRole, onRemove }: { people: P[]; canManage: boolean; onRole: (p: P, r: Role) => void; onRemove: (p: P) => void }) {
  return (
    <ul className="people">
      {people.map((p) => (
        <li key={p.id}>
          <span><strong>{p.name}</strong>{p.email && <small>{p.email}</small>}</span>
          {canManage && !p.viaWorkspace ? <>
            <select value={p.role} aria-label={`Role of ${p.name}`} onChange={(e) => onRole(p, e.target.value as Role)}>{ROLES.map((r) => <option key={r}>{r}</option>)}</select>
            <button className="icon" aria-label={`Remove ${p.name}`} title="Remove" onClick={() => onRemove(p)}><Trash2 size={15} /></button>
          </> : <small>{p.role}{p.viaWorkspace && ' (workspace)'}</small>}
        </li>
      ))}
    </ul>
  );
}
export function AddPerson({ onAdd }: { onAdd: (email: string, role: Role) => void }) {
  return (
    <form className="row" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); onAdd(String(f.get('email')), f.get('role') as Role); e.currentTarget.reset(); }}>
      <input name="email" type="email" required placeholder="name@company.com" aria-label="Email of the person to add" />
      <select name="role" defaultValue="editor" aria-label="Role">{ROLES.map((r) => <option key={r}>{r}</option>)}</select>
      <button className="btn">Add</button>
    </form>
  );
}
