import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import type { WebSocket } from 'ws';
import { CLOSE, MSG } from '@mirro/shared';
import type { BoardEvent, PresenceState, Role } from '@mirro/shared';
import { boardRole, clustered, config, log, pool } from '@mirro/server-kit';
import type { Bus } from '@mirro/server-kit';
import { appendUpdate, autoVersion, boardExists, compact, loadNew, readUpdate } from './store.ts';

export interface Conn {
  id: string;
  ws: WebSocket;
  userId: string;
  name: string;
  color: string;
  role: Role;
  presence: PresenceState | null;
  /** Updates taken from this connection, and how many of them it was told are durable. */
  received: number;
  acked: number;
}

/** Transaction origin for edits made by the server for a user (AI results, restores). */
export class ServerOrigin {
  userId: string;
  constructor(userId: string) { this.userId = userId; }
}
/** Transaction origin for data that is already in Postgres. */
const STORED = Symbol('stored');

const FLUSH_MS = 15, PRESENCE_MS = 40, IDLE_MS = 30_000, RESYNC_MS = 20_000, ACCESS_MS = 10_000, PRESENCE_TTL = 12_000;
const MAX_BUFFERED = 16 * 1024 * 1024;

type BusMessage =
  | { from: string; seq: number; by?: string; data?: string }
  | { from: string; presence: Record<string, PresenceState | null> }
  | { event: BoardEvent };

export function frame(type: number, write: (e: encoding.Encoder) => void): Uint8Array {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, type);
  write(e);
  return encoding.toUint8Array(e);
}
export const jsonFrame = (type: number, value: unknown) => frame(type, (e) => encoding.writeVarString(e, JSON.stringify(value)));

export class Room {
  id: string;
  bus: Bus;
  doc = new Y.Doc();
  conns = new Set<Conn>();
  onEmpty: () => void;
  private pending: { update: Uint8Array; by?: string }[] = [];
  private waiters: (() => void)[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private retryMs = 0;
  private logRows = 0;
  private compacting = false;
  private dirtySinceVersion = false;
  private lastTouch = Date.now();
  private touchedBoardAt = 0;
  private presenceOut = new Map<string, PresenceState | null>();
  private presenceTimer: NodeJS.Timeout | null = null;
  private remotePresence = new Map<string, { state: PresenceState; at: number }>();
  private unsubscribe: () => void = () => {};
  private timer: NodeJS.Timeout | null = null;
  private resyncAt = Date.now();
  private accessAt = Date.now();
  /** Update rows already in this copy, and which snapshot, so a refresh reads only what is new. */
  private seen = new Set<number>();
  private snapshotAt: string | null = null;
  private refreshing: Promise<void> = Promise.resolve();
  private nextRefresh: Promise<void> | null = null;
  closed = false;

  constructor(id: string, bus: Bus, onEmpty: () => void) {
    this.id = id;
    this.bus = bus;
    this.onEmpty = onEmpty;
  }

  /** Subscribe first, then load: whatever is committed in between arrives by one route or both. */
  async open(): Promise<boolean> {
    this.unsubscribe = await this.bus.subscribe(`board:${this.id}`, (m: BusMessage) => void this.onBus(m));
    if (!(await boardExists(this.id))) { this.unsubscribe(); return false; }
    await this.refresh();
    this.doc.on('update', (update: Uint8Array, origin: unknown) => this.onUpdate(update, origin));
    this.timer = setInterval(() => void this.tick(), 3000);
    return true;
  }

  touch(): void { this.lastTouch = Date.now(); }

  private onUpdate(update: Uint8Array, origin: unknown): void {
    if (origin === STORED) return;
    this.pending.push({ update, by: origin instanceof ServerOrigin ? origin.userId : undefined });
    this.broadcastUpdate(update, origin instanceof ServerOrigin ? origin.userId : undefined, origin);
    this.scheduleFlush();
  }

  private broadcastUpdate(update: Uint8Array, by: string | undefined, except: unknown): void {
    const message = by
      ? frame(MSG.SERVER_EDIT, (e) => { encoding.writeVarString(e, by); encoding.writeVarUint8Array(e, update); })
      : frame(MSG.SYNC, (e) => syncProtocol.writeUpdate(e, update));
    for (const conn of this.conns) if (conn !== except) this.send(conn, message);
  }

  send(conn: Conn, data: Uint8Array): void {
    if (conn.ws.readyState !== conn.ws.OPEN) return;
    // A client this far behind recovers faster by reconnecting and syncing the difference.
    if (conn.ws.bufferedAmount > MAX_BUFFERED) { conn.ws.terminate(); return; }
    conn.ws.send(data);
  }

  /* ---------- durability ---------- */

  scheduleFlush(): void {
    this.flushTimer ??= setTimeout(() => { this.flushTimer = null; void this.flush(); }, this.retryMs || FLUSH_MS);
  }

  /** Resolves once everything applied so far is committed to Postgres. */
  persisted(): Promise<void> {
    if (!this.pending.length && !this.flushing) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      // Someone is waiting, so do not hold the batch open. Writes that arrive meanwhile form the next batch.
      if (this.flushTimer && !this.retryMs) { clearTimeout(this.flushTimer); this.flushTimer = null; }
      if (this.flushing || this.retryMs) this.scheduleFlush(); else void this.flush();
    });
  }

  flush(): Promise<void> {
    this.flushing ??= this.writePending().finally(() => {
      this.flushing = null;
      if (this.pending.length || this.waiters.length) this.scheduleFlush();
    });
    return this.flushing;
  }

  private async writePending(): Promise<void> {
    const waiters = this.waiters;
    this.waiters = [];
    const acks = [...this.conns].filter((c) => c.received > c.acked).map((c) => [c, c.received] as const);
    const batch = this.pending;
    this.pending = [];
    while (batch.length) {
      // One row per run of updates with the same author tag, so other instances can keep the tag.
      const by = batch[0]!.by;
      let n = 1;
      while (n < batch.length && batch[n]!.by === by) n++;
      const run = batch.slice(0, n).map((p) => p.update);
      const data = run.length === 1 ? run[0]! : Y.mergeUpdates(run);
      let seq: number;
      try {
        seq = await appendUpdate(this.id, data);
      } catch (error) {
        if ((error as { code?: string }).code === '23503') { this.boardDeleted(); return; }
        log('sync', 'flush failed, will retry', { board: this.id, error: String(error) });
        this.pending = [...batch, ...this.pending];
        this.waiters = [...waiters, ...this.waiters];
        this.retryMs = Math.min(5000, (this.retryMs || 100) * 2);
        return;
      }
      batch.splice(0, n);
      this.seen.add(seq);
      this.retryMs = 0;
      this.logRows++;
      this.dirtySinceVersion = true;
      if (clustered()) this.publishUpdate(seq, by, data);
    }
    for (const [conn, count] of acks) {
      conn.acked = count;
      this.send(conn, frame(MSG.ACK, (e) => encoding.writeVarUint(e, count)));
    }
    waiters.forEach((w) => w());
    if (Date.now() - this.touchedBoardAt > 10_000) {
      this.touchedBoardAt = Date.now();
      void pool.query('update boards set updated_at = now() where id = $1', [this.id]).catch(() => {});
    }
    if (this.logRows >= config.maxCompactRows) void this.compact();
  }

  private async compact(): Promise<void> {
    if (this.compacting) return;
    this.compacting = true;
    try {
      const merged = await compact(this.id);
      this.logRows = 0;
      if (merged) log('sync', 'compacted', { board: this.id, merged });
    } catch (error) {
      log('sync', 'compaction failed', { board: this.id, error: String(error) });
    } finally {
      this.compacting = false;
    }
  }

  /* ---------- other instances ---------- */

  private publishUpdate(seq: number, by: string | undefined, data: Uint8Array): void {
    const inline = data.length * 1.4 < this.bus.maxBytes - 300;
    const message: BusMessage = { from: config.instance, seq, by, data: inline ? Buffer.from(data).toString('base64') : undefined };
    void this.bus.publish(`board:${this.id}`, message).catch((e) => log('sync', 'publish failed', { error: String(e) }));
  }

  private async onBus(m: BusMessage): Promise<void> {
    if ('event' in m) { this.onEvent(m.event); return; }
    if (m.from === config.instance) return;
    if ('presence' in m) {
      for (const [id, state] of Object.entries(m.presence)) {
        if (state) this.remotePresence.set(id, { state, at: Date.now() });
        else this.remotePresence.delete(id);
        this.queuePresence(id, state, false);
      }
      return;
    }
    // Too big for the bus, or already compacted away: read it back from Postgres.
    const data = m.data ? new Uint8Array(Buffer.from(m.data, 'base64')) : await readUpdate(m.seq);
    if (!data) return this.resync();
    this.applyStored(data, m.by);
    if (!this.seen.has(m.seq)) { this.seen.add(m.seq); this.logRows++; }
  }

  private applyStored(data: Uint8Array, by?: string): void {
    // Forward only what was new here, not the raw input: resync re-reads rows already applied.
    const forward = (update: Uint8Array, origin: unknown) => { if (origin === STORED) this.broadcastUpdate(update, by, null); };
    this.doc.on('update', forward);
    try { Y.applyUpdate(this.doc, data, STORED); } finally { this.doc.off('update', forward); }
  }

  /** Repairs anything the bus dropped. Yjs ignores what it already has. */
  async resync(): Promise<void> {
    this.resyncAt = Date.now();
    await this.refresh().catch((error) => log('sync', 'refresh failed', { board: this.id, error: String(error) }));
  }

  /** Resolves once this copy holds everything that was committed when it was called. Callers share one query. */
  refresh(): Promise<void> {
    this.nextRefresh ??= this.refreshing.then(() => {
      this.nextRefresh = null;
      const run = this.readNew();
      this.refreshing = run.catch(() => {});
      return run;
    });
    return this.nextRefresh;
  }
  private async readNew(): Promise<void> {
    // Forgetting old ids only means reading a few rows again.
    if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-1000));
    const found = await loadNew(this.id, [...this.seen], this.snapshotAt);
    if (this.closed) return;
    if (found.parts.length) this.applyStored(Y.mergeUpdates(found.parts));
    for (const id of found.ids) this.seen.add(id);
    // Rows written by other copies count too, or a log shared by many would never be folded.
    this.logRows = (found.snapshotAt === this.snapshotAt ? this.logRows : 0) + found.ids.length;
    this.snapshotAt = found.snapshotAt;
    if (this.logRows >= config.maxCompactRows) void this.compact();
  }

  /* ---------- presence ---------- */

  setPresence(conn: Conn, state: PresenceState | null): void {
    conn.presence = state;
    this.queuePresence(conn.id, state, true);
  }

  private presenceShared = new Set<string>();
  private queuePresence(id: string, state: PresenceState | null, local: boolean): void {
    this.presenceOut.set(id, state);
    if (local) this.presenceShared.add(id);
    this.presenceTimer ??= setTimeout(() => {
      this.presenceTimer = null;
      const out = Object.fromEntries(this.presenceOut);
      const mine = Object.fromEntries([...this.presenceShared].map((k) => [k, this.presenceOut.get(k) ?? null]));
      this.presenceOut.clear();
      this.presenceShared.clear();
      const message = jsonFrame(MSG.PRESENCE, out);
      for (const c of this.conns) this.send(c, message);
      if (clustered() && Object.keys(mine).length) this.sharePresence(mine);
    }, PRESENCE_MS);
  }
  private sharePresence(presence: Record<string, PresenceState | null>): void {
    // Selections can be long; drop them rather than exceed the bus limit.
    const slim = Object.fromEntries(Object.entries(presence).map(([k, s]) => [k, s && { ...s, selection: s.selection.slice(0, 20) }]));
    void this.bus.publish(`board:${this.id}`, { from: config.instance, presence: slim }).catch(() => {});
  }
  allPresence(): Record<string, PresenceState> {
    const all: Record<string, PresenceState> = {};
    for (const [id, p] of this.remotePresence) all[id] = p.state;
    for (const c of this.conns) if (c.presence) all[c.id] = c.presence;
    return all;
  }

  /* ---------- events and lifecycle ---------- */

  private onEvent(event: BoardEvent): void {
    if (event.type === 'access') { void this.recheckAccess(); return; }
    const message = jsonFrame(MSG.EVENT, event);
    for (const c of this.conns) {
      if (event.type === 'notification' && c.userId !== event.userId) continue;
      this.send(c, message);
    }
  }

  private async recheckAccess(): Promise<void> {
    for (const conn of [...this.conns]) {
      const role = await boardRole(conn.userId, this.id).catch(() => conn.role);
      if (role === conn.role) continue;
      // Take write access away now; the socket may take a moment to close.
      conn.role = role ?? 'viewer';
      conn.ws.close(role ? CLOSE.ACCESS_CHANGED : CLOSE.FORBIDDEN, 'access changed');
    }
  }

  private boardDeleted(): void {
    this.pending = [];
    this.waiters.forEach((w) => w());
    this.waiters = [];
    for (const c of this.conns) c.ws.close(CLOSE.FORBIDDEN, 'board deleted');
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    for (const [id, p] of this.remotePresence) {
      if (now - p.at > PRESENCE_TTL) { this.remotePresence.delete(id); this.queuePresence(id, null, false); }
    }
    // The message that announces a change can get lost, so removed access never lasts longer than this.
    const cutOff = !this.bus.connected();
    if (this.conns.size && (cutOff || now - this.accessAt > ACCESS_MS)) { this.accessAt = now; await this.recheckAccess(); }
    if (clustered()) {
      const mine = Object.fromEntries([...this.conns].filter((c) => c.presence).map((c) => [c.id, c.presence]));
      if (Object.keys(mine).length) this.sharePresence(mine);
      if (cutOff || config.serverless || now - this.resyncAt > RESYNC_MS) await this.resync();
    }
    if (this.dirtySinceVersion) {
      const saved = await autoVersion(this.id, this.doc).catch(() => false);
      if (saved) { this.dirtySinceVersion = false; this.onEvent({ type: 'versions' }); }
    }
    if (!this.conns.size && now - this.lastTouch > IDLE_MS) this.onEmpty();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    await this.persisted();
    if (this.logRows > 20) await this.compact();
    this.unsubscribe();
    this.doc.destroy();
  }
}
