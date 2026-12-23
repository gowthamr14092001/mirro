import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import {
  CLOSE, MSG, applyServerEdit, atLeast, deleteObjects, insertObject, objectsOf, patchObject, readObject, readObjects,
  restorePlan, userColor,
} from '@mirro/shared';
import type { PresenceUpdate } from '@mirro/shared';
import { background, boardRole, config, createBus, isUuid, log, row, sameSecret, verifyToken } from '@mirro/server-kit';
import { Room, ServerOrigin, frame, jsonFrame } from './room.ts';
import type { Conn } from './room.ts';

const MAX_MESSAGE = 24 * 1024 * 1024;
/** Vercel ends every request, websockets included, after 300 s. Ask clients to reconnect just before. */
const SERVERLESS_LIFE = 280_000;

export async function startSync(port = config.syncPort) {
  const bus = await createBus();
  const rooms = new Map<string, Promise<Room | null>>();
  bus.onReconnect(() => { for (const r of rooms.values()) void r.then((room) => room?.resync()); });

  const getRoom = (id: string): Promise<Room | null> => {
    const existing = rooms.get(id);
    if (existing) return existing;
    const opening = (async () => {
      const room = new Room(id, bus, () => {
        // Unlist first: anyone arriving now opens a fresh room, which is safe because rooms only share Postgres.
        if (rooms.get(id) === opening) rooms.delete(id);
        void room.close();
      });
      if (await room.open()) return room;
      rooms.delete(id);
      return null;
    })();
    opening.catch(() => rooms.delete(id));
    rooms.set(id, opening);
    return opening;
  };

  /* ---------- internal HTTP: writes from the API and the AI worker ---------- */

  const readBody = async (req: IncomingMessage): Promise<any> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) { size += (c as Buffer).length; if (size > MAX_MESSAGE) throw new Error('too large'); chunks.push(c as Buffer); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };

  const internal = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/healthz') return reply(200, { ok: true, instance: config.instance, rooms: rooms.size });
    if (!sameSecret(req.headers['x-internal-secret'])) return reply(401, { error: 'Unauthorized' });
    const [, boardId, action] = /^\/internal\/boards\/([^/]+)\/(\w+)$/.exec(req.url ?? '') ?? [];
    if (!isUuid(boardId)) return reply(404, { error: 'Not found' });
    // Read the body before taking the room, so nothing awaits between getting it and editing it.
    const body = req.method === 'POST' ? await readBody(req) : null;
    const room = await getRoom(boardId);
    if (!room) return reply(404, { error: 'Board not found' });
    room.touch();
    // This copy may have been frozen, or another one may have taken the previous write.
    if (config.serverless) { await room.refresh(); room.touch(); }
    const { doc } = room;
    if (action === 'objects') return reply(200, { objects: readObjects(doc) });
    if (action === 'state') { res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Y.encodeStateAsUpdate(doc)); return; }

    let result: unknown = { ok: true };
    if (action === 'create') {
      const ids: string[] = [];
      for (const item of body.items) if (item.id && objectsOf(doc).has(item.id)) return reply(409, { error: `Object ${item.id} already exists` });
      doc.transact(() => { for (const item of body.items) ids.push(insertObject(doc, item)); });
      result = { ids };
    } else if (action === 'patch') {
      const map = objectsOf(doc).get(body.id);
      if (!map) return reply(404, { error: 'Object not found' });
      if (map.get('type') !== 'connector' && ((body.patch.w ?? 1) < 1 || (body.patch.h ?? 1) < 1)) {
        return reply(400, { error: 'w and h must be at least 1' });
      }
      doc.transact(() => patchObject(doc, body.id, body.patch));
      result = { object: readObject(body.id, map) };
    } else if (action === 'delete') {
      let ids: string[] = [];
      doc.transact(() => { ids = deleteObjects(doc, body.ids); });
      if (!ids.length) return reply(404, { error: 'Object not found' });
      result = { ids };
    } else if (action === 'edit') {
      applyServerEdit(doc, body.meta, body.plan, new ServerOrigin(body.meta.userId));
    } else if (action === 'restore') {
      applyServerEdit(doc, body.meta, restorePlan(readObjects(doc), body.objects), new ServerOrigin(body.meta.userId));
    } else return reply(404, { error: 'Not found' });
    // A 2xx means the edit is on disk, not just in memory.
    await room.persisted();
    reply(200, result);
  };

  const http = createServer((req, res) => {
    internal(req, res).catch((error) => {
      log('sync', 'internal request failed', { url: req.url, error: String(error) });
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Sync server error' }));
    });
  });

  /* ---------- websocket: browsers ---------- */

  const wss = new WebSocketServer({
    server: http, maxPayload: MAX_MESSAGE,
    // Compresses the first copy of a big board. Small edits and cursors stay as they are, and no memory is held per person.
    perMessageDeflate: { threshold: 8192, serverNoContextTakeover: true, clientNoContextTakeover: true },
  });

  const join = async (ws: WebSocket, boardId: string, token: string): Promise<{ room: Room; conn: Conn } | null> => {
    const userId = await verifyToken(token);
    if (!userId) { ws.close(CLOSE.UNAUTHORIZED, 'sign in again'); return null; }
    const [role, user] = await Promise.all([boardRole(userId, boardId), row('select name from users where id = $1', [userId])]);
    if (!role || !user) { ws.close(CLOSE.FORBIDDEN, 'no access'); return null; }
    const room = await getRoom(boardId);
    if (!room) { ws.close(CLOSE.FORBIDDEN, 'no access'); return null; }
    if (ws.readyState !== ws.OPEN) return null;
    const conn: Conn = {
      id: randomUUID(), ws, userId, name: user.name, color: userColor(userId), role, presence: null, received: 0, acked: 0,
    };
    room.conns.add(conn);
    room.touch();
    room.send(conn, jsonFrame(MSG.WELCOME, {
      connId: conn.id, role, instance: config.instance, user: { id: userId, name: conn.name, color: conn.color },
    }));
    room.send(conn, frame(MSG.SYNC, (e) => syncProtocol.writeSyncStep1(e, room.doc)));
    room.send(conn, jsonFrame(MSG.PRESENCE, room.allPresence()));
    room.setPresence(conn, { userId, name: conn.name, color: conn.color, cursor: null, selection: [] });
    return { room, conn };
  };

  const onMessage = (room: Room, conn: Conn, data: Uint8Array): void => {
    const decoder = decoding.createDecoder(data);
    const type = decoding.readVarUint(decoder);
    if (type === MSG.PRESENCE) {
      const p = JSON.parse(decoding.readVarString(decoder)) as PresenceUpdate;
      const at = p.cursor && Number.isFinite(p.cursor.x) && Number.isFinite(p.cursor.y) ? { x: p.cursor.x, y: p.cursor.y } : null;
      const selection = Array.isArray(p.selection) ? p.selection.filter((s) => typeof s === 'string').slice(0, 200) : [];
      const v = p.view;
      const view = v && [v.x, v.y, v.w, v.h].every(Number.isFinite) && v.w > 0 && v.h > 0 ? { x: v.x, y: v.y, w: v.w, h: v.h } : null;
      // Identity always comes from the token, never from the message.
      room.setPresence(conn, { userId: conn.userId, name: conn.name, color: conn.color, cursor: at, selection, view });
      return;
    }
    if (type !== MSG.SYNC) return;
    const kind = decoding.readVarUint(decoder);
    if (kind === syncProtocol.messageYjsSyncStep1) {
      const vector = decoding.readVarUint8Array(decoder);
      room.send(conn, frame(MSG.SYNC, (e) => syncProtocol.writeSyncStep2(e, room.doc, vector)));
      return;
    }
    // Step 2 and updates both carry edits. Viewers and commenters cannot edit, whatever they send.
    if (!atLeast(conn.role, 'editor')) return;
    Y.applyUpdate(room.doc, decoding.readVarUint8Array(decoder), conn);
    conn.received++;
    room.scheduleFlush();
  };

  wss.on('connection', (ws, req) => {
    const boardId = /^\/sync\/([^/?]+)/.exec(req.url ?? '')?.[1] ?? '';
    let session: { room: Room; conn: Conn } | null = null;
    let joining = false;
    let alive = true;
    const early: Uint8Array[] = [];
    const authTimer = setTimeout(() => { if (!session) ws.close(CLOSE.UNAUTHORIZED, 'no token'); }, 10_000);
    const ping = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, 25_000);
    const move = config.serverless ? setTimeout(() => ws.close(CLOSE.MOVE, 'reconnect'), SERVERLESS_LIFE) : undefined;
    ws.on('pong', () => { alive = true; });
    ws.on('error', () => ws.terminate());

    const handle = (data: Uint8Array) => {
      try { onMessage(session!.room, session!.conn, data); } catch (error) {
        log('sync', 'bad message', { board: boardId, error: String(error) });
        ws.close(1008, 'bad message');
      }
    };
    ws.on('message', (raw: Buffer) => {
      const data = new Uint8Array(raw);
      if (session) return handle(data);
      if (joining) { if (early.length < 100) early.push(data); return; }
      joining = true;
      void (async () => {
        const decoder = decoding.createDecoder(data);
        if (decoding.readVarUint(decoder) !== MSG.AUTH) return ws.close(CLOSE.UNAUTHORIZED, 'no token');
        const { token } = JSON.parse(decoding.readVarString(decoder)) as { token: string };
        session = await join(ws, boardId, String(token));
        if (session) for (const m of early.splice(0)) handle(m);
      })().catch((error) => { log('sync', 'join failed', { error: String(error) }); ws.close(1011, 'try again'); });
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(ping);
      clearTimeout(move);
      if (!session) return;
      background(session.room.persisted());
      session.room.conns.delete(session.conn);
      session.room.setPresence(session.conn, null);
      session.room.touch();
    });
  });

  // Longer than any caller keeps an idle connection, so a write is never sent into one that is closing.
  http.keepAliveTimeout = 15 * 60_000;
  await new Promise<void>((resolve) => http.listen(port, resolve));
  log('sync', 'listening', { port, instance: config.instance, bus: config.redisUrl ? 'redis' : 'postgres', instances: config.syncUrls.length });

  return {
    async stop() {
      for (const ws of wss.clients) ws.close(1012, 'restarting');
      await Promise.all([...rooms.values()].map(async (r) => (await r)?.close()));
      for (const ws of wss.clients) ws.terminate();
      await new Promise((resolve) => { http.close(resolve); http.closeAllConnections(); });
      await bus.close();
    },
  };
}

if (import.meta.main) {
  const server = await startSync();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void server.stop().finally(() => process.exit(0)));
}
