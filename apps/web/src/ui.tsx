import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Bell, X } from 'lucide-react';
import { ago, api, idleMs } from './api.ts';
import type { BoardSession } from './session.ts';

export const Logo = () => (
  <span className="logo"><svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true"><rect x="2" y="6" width="18" height="18" rx="2" fill="#FFD95A" /><rect x="12" y="11" width="18" height="18" rx="2" fill="#2BA79B" /></svg>Mirro</span>
);

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); }, []);
  return (
    <dialog ref={ref} aria-label={title} onClose={onClose} onClick={(e) => { if (e.target === ref.current) ref.current!.close(); }}>
      <div className="dialog-body">
        <header><h2>{title}</h2><button className="icon" aria-label="Close" onClick={() => ref.current!.close()}><X size={18} /></button></header>
        {children}
      </div>
    </dialog>
  );
}

/** A button with a small panel under it that closes on Escape or a click elsewhere. */
export function Menu({ label, icon, badge, children }: { label: string; icon: ReactNode; badge?: number; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', away);
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', away); };
  }, [open]);
  return (
    <div className="menu" ref={ref}>
      <button className="icon" title={label} aria-label={badge ? `${label}, ${badge} new` : label} aria-expanded={open} onClick={() => setOpen(!open)}>
        {icon}{!!badge && <b className="badge">{badge}</b>}
      </button>
      {open && <div className="menu-panel">{children(() => setOpen(false))}</div>}
    </div>
  );
}

interface Notice { id: string; commentId: string; kind: 'mention' | 'reply'; readAt: string | null; createdAt: string; body: string; objectId: string | null; boardId: string; boardName: string; fromName: string }

export function Notifications({ session }: { session?: BoardSession }) {
  const [items, setItems] = useState<Notice[]>([]);
  const load = useCallback(() => { api('GET', '/notifications').then((r) => setItems(r.notifications), () => {}); }, []);
  useEffect(() => {
    load();
    const timer = setInterval(() => { if (!document.hidden && idleMs() < 5 * 60_000) load(); }, 20_000);
    const stop = session?.onEvent((e) => { if (e.type === 'notification') load(); });
    return () => { clearInterval(timer); stop?.(); };
  }, [load, session]);
  const unread = items.filter((n) => !n.readAt).length;
  return (
    <Menu label="Notifications" icon={<Bell size={18} />} badge={unread}>
      {() => <>
        <div className="menu-head"><strong>Notifications</strong>{unread > 0 && <button className="link" onClick={() => api('POST', '/notifications/read').then(load, () => {})}>Mark all read</button>}</div>
        {items.length ? <ul className="notices">{items.map((n) => (
          <li key={n.id} className={n.readAt ? '' : 'is-unread'}>
            <a href={`/board/${n.boardId}#comment=${n.commentId}`} onClick={() => void api('POST', '/notifications/read').catch(() => {})}>
              <span><strong>{n.fromName}</strong> {n.kind === 'mention' ? 'mentioned you' : 'replied'} on {n.boardName}</span>
              <q>{n.body}</q><small>{ago(n.createdAt)}</small>
            </a>
          </li>))}</ul> : <p className="empty">Mentions and replies show up here.</p>}
      </>}
    </Menu>
  );
}
