import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import { WebSocket } from 'ws';
import { MSG, readObjects } from '@mirro/shared';
import type { BoardEvent, PresenceState } from '@mirro/shared';
import { frame, jsonFrame } from '../apps/sync/src/room.ts';

export const until = async (what: string, test: () => boolean | Promise<boolean>, ms = 8000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

export async function api(base: string, token: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** A headless browser tab: real websocket, real Yjs document. */
export class Peer {
  doc = new Y.Doc();
  ws!: WebSocket;
  instance = '';
  synced = false;
  closeCode = 0;
  sent = 0;
  acked = 0;
  presence: Record<string, PresenceState | null> = {};
  events: BoardEvent[] = [];
  serverEditsBy: string[] = [];
  private url: string;
  private token: string;

  constructor(base: string, boardId: string, token: string) {
    this.url = `${base.replace('http', 'ws')}/sync/${boardId}`;
    this.token = token;
    this.doc.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin !== this && this.ws?.readyState === WebSocket.OPEN && this.synced) { this.sent++; this.ws.send(frame(MSG.SYNC, (e) => syncProtocol.writeUpdate(e, u))); }
    });
  }
  async connect(): Promise<this> {
    this.synced = false; this.closeCode = 0; this.sent = 0; this.acked = 0;
    const ws = (this.ws = new WebSocket(this.url));
    ws.on('open', () => {
      ws.send(jsonFrame(MSG.AUTH, { token: this.token }));
      ws.send(frame(MSG.SYNC, (e) => syncProtocol.writeSyncStep1(e, this.doc)));
    });
    ws.on('error', () => {});
    ws.on('close', (code) => { this.closeCode = code; this.synced = false; });
    ws.on('message', (raw: Buffer) => {
      const d = decoding.createDecoder(new Uint8Array(raw));
      const type = decoding.readVarUint(d);
      if (type === MSG.WELCOME) this.instance = JSON.parse(decoding.readVarString(d)).instance;
      else if (type === MSG.PRESENCE) Object.assign(this.presence, JSON.parse(decoding.readVarString(d)));
      else if (type === MSG.EVENT) this.events.push(JSON.parse(decoding.readVarString(d)));
      else if (type === MSG.ACK) this.acked = decoding.readVarUint(d);
      else if (type === MSG.SERVER_EDIT) { this.serverEditsBy.push(decoding.readVarString(d)); Y.applyUpdate(this.doc, decoding.readVarUint8Array(d), this); }
      else if (type === MSG.SYNC) {
        const kind = decoding.readVarUint(d);
        const data = decoding.readVarUint8Array(d);
        if (kind === 0) { this.sent++; ws.send(frame(MSG.SYNC, (e) => syncProtocol.writeSyncStep2(e, this.doc, data))); }
        else { Y.applyUpdate(this.doc, data, this); if (kind === 1) this.synced = true; }
      }
    });
    await until('peer to sync or be refused', () => this.synced || this.closeCode > 0);
    return this;
  }
  objects() { return readObjects(this.doc); }
  disconnect() { this.ws.close(); this.synced = false; }
}
