import { IndexeddbPersistence, clearDocument } from 'y-indexeddb';
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import { CLOSE, MSG, atLeast, editsOf, objectsOf, toggleServerEdit } from '@mirro/shared';
import type { AiProgress, BoardEvent, BoardObject, PresenceState, Rect, Role, ServerEdit } from '@mirro/shared';
import { ApiError, api, boardState, getToken, idleMs, tokenUser } from './api.ts';
import { DocStore, Signal, StaticStore } from './store.ts';

export type Status = 'connecting' | 'saving' | 'saved' | 'offline';
export interface BoardInfo { board: { id: string; name: string; workspaceId: string }; role: Role; user: { id: string; name: string } }

/** Origins this tab's undo stack follows: my own edits, and AI edits or restores I asked for. */
const LOCAL = Symbol('local'), MY_SERVER_EDIT = Symbol('my server edit'), REMOTE = Symbol('remote');

const frame = (type: number, write: (e: encoding.Encoder) => void) => {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, type);
  write(e);
  return encoding.toUint8Array(e);
};
const WAKE = ['visibilitychange', 'pointermove', 'pointerdown', 'keydown', 'focus'] as const;
const cacheKey = (id: string) => `mirro:board:${tokenUser()}:${id}`;
const dbName = (id: string) => `mirro:${tokenUser()}:${id}`;

export async function loadBoard(id: string): Promise<BoardInfo> {
  try {
    const info = await api<BoardInfo>('GET', `/boards/${id}`);
    localStorage.setItem(cacheKey(id), JSON.stringify(info));
    return info;
  } catch (error) {
    const cached = localStorage.getItem(cacheKey(id));
    // Only an unreachable server falls back to the copy. "No access" means no access.
    if (cached && error instanceof ApiError && (error.status === 0 || error.status >= 502)) return JSON.parse(cached);
    if (error instanceof ApiError && error.status === 404) { localStorage.removeItem(cacheKey(id)); void clearDocument(dbName(id)); }
    throw error;
  }
}

export class BoardSession {
  info: BoardInfo;
  doc = new Y.Doc();
  store: DocStore;
  undo: Y.UndoManager;
  canEdit: boolean;
  canComment: boolean;
  status = new Signal<Status>('connecting');
  /** True once there is something real to show: local data or the first sync. */
  ready = new Signal(false);
  lost = new Signal<string | null>(null);
  peers = new Signal<Record<string, PresenceState>>({});
  instance = new Signal('');
  selection = new Signal<ReadonlySet<string>>(new Set());
  /** User whose screen this one mirrors. */
  following = new Signal<string | null>(null);
  editing = new Signal<string | null>(null);
  jobs = new Signal<AiProgress[]>([]);
  edits = new Signal<ServerEdit[]>([]);
  history = new Signal({ undo: false, redo: false });
  preview = new Signal<{ id: string; label: string; store: StaticStore } | null>(null);
  private events = new Set<(e: BoardEvent) => void>();
  private ws: WebSocket | null = null;
  private idb: IndexeddbPersistence | null = null;
  private connId = '';
  private synced = false;
  private sent = 0;
  private acked = 0;
  private attempt = 0;
  private retry = 0;
  private closed = false;
  private cursor: { x: number; y: number } | null = null;
  private view: Rect | null = null;
  private presenceTimer = 0;
  private asleep = false;
  private sleepTimer = 0;
  private jobTimer = 0;
  private met = false;
  /** Settles when the early copy of the board is in, or is taking too long to wait for. */
  private head: Promise<unknown>;

  constructor(info: BoardInfo) {
    this.info = info;
    this.canEdit = atLeast(info.role, 'editor');
    this.canComment = atLeast(info.role, 'commenter');
    this.store = new DocStore(this.doc);
    // Steps are cut by hand at the start of every action, so a slow drag is still one undo.
    this.undo = new Y.UndoManager([objectsOf(this.doc), editsOf(this.doc)], {
      trackedOrigins: new Set([LOCAL, MY_SERVER_EDIT]), captureTimeout: Number.MAX_SAFE_INTEGER,
    });
    const stack = () => this.history.set({ undo: this.undo.undoStack.length > 0, redo: this.undo.redoStack.length > 0 });
    for (const e of ['stack-item-added', 'stack-item-popped', 'stack-cleared'] as const) this.undo.on(e, stack);
    editsOf(this.doc).observe(() => this.edits.set([...editsOf(this.doc).values()].sort((a, b) => b.at - a.at)));
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE || origin === MY_SERVER_EDIT || origin === this.idb) return;
      if (this.synced) { this.sent++; this.send(frame(MSG.SYNC, (e) => syncProtocol.writeUpdate(e, update))); this.refreshStatus(); }
    });
    this.store.version.subscribe(() => this.dropMissing());
    this.selection.subscribe(() => this.sharePresence());
    // People who cannot edit have nothing to keep offline, and must not carry old unsent edits.
    if (this.canEdit) {
      this.idb = new IndexeddbPersistence(dbName(info.board.id), this.doc);
      void this.idb.whenSynced.then(() => { if (this.store.order.value.length) this.ready.set(true); });
    }
    this.head = Promise.race([
      boardState(info.board.id).then((state) => {
        if (!state || this.closed) return;
        Y.applyUpdate(this.doc, state, REMOTE);
        this.ready.set(true);
      }),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
    addEventListener('online', this.online);
    addEventListener('offline', this.offline);
    for (const e of WAKE) addEventListener(e, this.wake, { passive: true });
    this.sleepTimer = window.setInterval(() => this.maybeSleep(), 15_000);
    this.connect();
    this.loadJobs();
    // Progress arrives as messages, which can get lost. A result must not.
    this.jobTimer = window.setInterval(() => { if (this.jobRunning() && !this.asleep) this.loadJobs(); }, 4000);
  }

  /* ---------- editing ---------- */

  /** One user action: one transaction, one undo step. */
  act<T>(change: (doc: Y.Doc) => T): T { this.step(); return this.write(change); }
  /** Starts a new undo step; writes until the next one belong together. */
  step(): void { this.undo.stopCapturing(); }
  write<T>(change: (doc: Y.Doc) => T): T { return this.doc.transact(() => change(this.doc), LOCAL); }
  toggleEdit(id: string): void { this.act((doc) => toggleServerEdit(doc, id)); }
  select(ids: Iterable<string>): void { this.selection.set(new Set(ids)); }
  selected(): BoardObject[] { return [...this.selection.value].map((id) => this.store.get(id)).filter((o) => !!o); }

  private dropMissing(): void {
    const kept = [...this.selection.value].filter((id) => this.store.get(id));
    if (kept.length !== this.selection.value.size) this.selection.set(new Set(kept));
    if (this.editing.value && !this.store.get(this.editing.value)) this.editing.set(null);
  }

  /* ---------- connection ---------- */

  onEvent(f: (e: BoardEvent) => void): () => void { this.events.add(f); return () => { this.events.delete(f); }; }

  private jobRunning(): boolean { return this.jobs.value.some((j) => j.status === 'queued' || j.status === 'running'); }
  private loadJobs(): void {
    const before = this.jobRunning();
    void api('GET', `/boards/${this.info.board.id}/ai`).then((r) => {
      this.jobs.set(r.jobs);
      if (before && !this.jobRunning()) this.emit({ type: 'comments' });
    }, () => {});
  }
  private emit(event: BoardEvent): void { this.events.forEach((f) => f(event)); }

  /** An open connection keeps a server running. A tab nobody uses lets go of it, and catches up when touched. */
  private maybeSleep(): void {
    const forgotten = idleMs() > (document.hidden ? 3 : 20) * 60_000;
    const busy = this.sent > this.acked || this.jobRunning();
    if (!forgotten || busy || !this.synced) return;
    this.asleep = true;
    this.ws?.close();
  }
  private wake = () => { if (this.asleep && !document.hidden) { this.asleep = false; this.attempt = 0; this.connect(); } };
  private online = () => { this.attempt = 0; clearTimeout(this.retry); this.connect(); };
  private offline = () => { this.ws?.close(); this.dropped(); };
  private send(data: Uint8Array): void { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data as Uint8Array<ArrayBuffer>); }

  private refreshStatus(): void {
    this.status.set(!this.synced ? (this.attempt > 0 || !navigator.onLine ? 'offline' : 'connecting') : this.sent > this.acked ? 'saving' : 'saved');
  }

  private connect(): void {
    if (this.closed || this.asleep || this.lost.value || (this.ws && this.ws.readyState <= WebSocket.OPEN)) return;
    const ws = (this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/sync/${this.info.board.id}`));
    ws.binaryType = 'arraybuffer';
    this.synced = false;
    this.sent = this.acked = 0;
    ws.onopen = () => {
      ws.send(frame(MSG.AUTH, (e) => encoding.writeVarString(e, JSON.stringify({ token: getToken() }))) as Uint8Array<ArrayBuffer>);
      // With the early copy in place, the answer to "what am I missing" is short.
      void this.head.then(() => { if (this.ws === ws) this.send(frame(MSG.SYNC, (e) => syncProtocol.writeSyncStep1(e, this.doc))); });
    };
    ws.onmessage = (m) => { if (this.ws === ws) this.receive(new Uint8Array(m.data as ArrayBuffer)); };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      if (e.code === CLOSE.ACCESS_CHANGED) return location.reload();
      if (e.code === CLOSE.MOVE || this.asleep) { this.ws = null; this.synced = false; this.refreshStatus(); return this.connect(); }
      if (e.code === CLOSE.UNAUTHORIZED) this.lost.set('Your session ended. Sign in again to keep editing. Unsent changes are kept in this browser.');
      if (e.code === CLOSE.FORBIDDEN) this.lost.set('You no longer have access to this board, or it was deleted.');
      this.dropped();
    };
  }

  private dropped(): void {
    this.ws = null;
    this.synced = false;
    this.peers.set({});
    this.attempt++;
    this.refreshStatus();
    clearTimeout(this.retry);
    if (this.closed || this.lost.value) return;
    // Jitter, so a restarted server is not hit by everyone in the same instant.
    this.retry = window.setTimeout(() => this.connect(), Math.min(8000, 300 * 2 ** this.attempt) * (0.5 + Math.random() / 2));
  }

  /** After a gap, what is not in the document has to be asked for again. */
  private caughtUp(): void {
    if (this.met) { this.loadJobs(); for (const type of ['comments', 'versions', 'board'] as const) this.emit({ type }); }
    this.met = true;
  }

  private receive(data: Uint8Array): void {
    const d = decoding.createDecoder(data);
    const type = decoding.readVarUint(d);
    if (type === MSG.SYNC) {
      const kind = decoding.readVarUint(d);
      const payload = decoding.readVarUint8Array(d);
      if (kind === syncProtocol.messageYjsSyncStep1) {
        // Everything made offline goes up here, in one update. Readers have nothing to send.
        if (!this.canEdit) return;
        this.sent++;
        this.send(frame(MSG.SYNC, (e) => syncProtocol.writeSyncStep2(e, this.doc, payload)));
      } else {
        Y.applyUpdate(this.doc, payload, REMOTE);
        if (kind === syncProtocol.messageYjsSyncStep2) { this.synced = true; this.attempt = 0; this.ready.set(true); this.sharePresence(); this.caughtUp(); }
      }
    } else if (type === MSG.SERVER_EDIT) {
      const by = decoding.readVarString(d);
      const update = decoding.readVarUint8Array(d);
      const mine = by === this.info.user.id;
      if (mine) this.step();
      Y.applyUpdate(this.doc, update, mine ? MY_SERVER_EDIT : REMOTE);
      if (mine) this.step();
    } else if (type === MSG.ACK) this.acked = decoding.readVarUint(d);
    else if (type === MSG.WELCOME) {
      const w = JSON.parse(decoding.readVarString(d));
      this.connId = w.connId;
      this.instance.set(w.instance);
    } else if (type === MSG.PRESENCE) {
      const next = { ...this.peers.value };
      for (const [id, p] of Object.entries(JSON.parse(decoding.readVarString(d)) as Record<string, PresenceState | null>)) {
        if (p && id !== this.connId) next[id] = p; else delete next[id];
      }
      this.peers.set(next);
    } else if (type === MSG.EVENT) {
      const event = JSON.parse(decoding.readVarString(d)) as BoardEvent;
      if (event.type === 'ai') this.jobs.set([event.job, ...this.jobs.value.filter((j) => j.id !== event.job.id)].slice(0, 20));
      this.emit(event);
    }
    this.refreshStatus();
  }

  moveCursor(at: { x: number; y: number } | null): void { this.cursor = at && { x: Math.round(at.x), y: Math.round(at.y) }; this.sharePresence(); }
  /** Not shared while following, or two people following each other would chase forever. */
  moveView(view: Rect): void { if (this.following.value) return; this.view = view; this.sharePresence(); }
  private sharePresence(): void {
    if (this.presenceTimer) return;
    this.presenceTimer = window.setTimeout(() => {
      this.presenceTimer = 0;
      if (this.synced) this.send(frame(MSG.PRESENCE, (e) => encoding.writeVarString(e, JSON.stringify({ cursor: this.cursor, selection: [...this.selection.value].slice(0, 200), view: this.view }))));
    }, 45);
  }

  destroy(): void {
    this.closed = true;
    clearTimeout(this.retry);
    clearTimeout(this.presenceTimer);
    removeEventListener('online', this.online);
    removeEventListener('offline', this.offline);
    for (const e of WAKE) removeEventListener(e, this.wake);
    clearInterval(this.sleepTimer);
    clearInterval(this.jobTimer);
    this.ws?.close();
    this.ws = null;
    void this.idb?.destroy();
    this.undo.destroy();
  }
}
