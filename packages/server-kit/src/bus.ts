import { Redis } from 'ioredis';
import pg from 'pg';
import { config, log } from './config.ts';
import { pool } from './db.ts';

/**
 * Best-effort fan-out between processes. Nothing depends on it for durability: Postgres holds
 * every update, and rooms re-read it after a reconnect and on a timer.
 */
export interface Bus {
  publish(topic: string, message: unknown): Promise<void>;
  subscribe(topic: string, handler: (message: any) => void): Promise<() => void>;
  /** Called after the connection was lost and re-established, when messages may have been missed. */
  onReconnect(handler: () => void): void;
  /** False while messages are certainly being missed. */
  connected(): boolean;
  /** Largest message, in bytes, that may be published. */
  maxBytes: number;
  close(): Promise<void>;
}

class Topics {
  handlers = new Map<string, Set<(m: any) => void>>();
  reconnected = new Set<() => void>();
  add(topic: string, fn: (m: any) => void): boolean {
    const set = this.handlers.get(topic);
    if (set) { set.add(fn); return false; }
    this.handlers.set(topic, new Set([fn]));
    return true;
  }
  remove(topic: string, fn: (m: any) => void): boolean {
    const set = this.handlers.get(topic);
    set?.delete(fn);
    if (set?.size) return false;
    return this.handlers.delete(topic);
  }
  emit(topic: string, raw: string): void {
    for (const fn of this.handlers.get(topic) ?? []) {
      try { fn(JSON.parse(raw)); } catch (error) { log('bus', 'handler failed', { topic, error: String(error) }); }
    }
  }
}

function redisBus(url: string): Bus {
  // While Redis is away, publishing fails at once and subscriptions wait. Boards keep working meanwhile:
  // rooms re-read Postgres on a timer, and again when Redis is back.
  const pub = new Redis(url, { enableOfflineQueue: false });
  const sub = new Redis(url, { maxRetriesPerRequest: null, autoResubscribe: false });
  const topics = new Topics();
  for (const c of [pub, sub]) c.on('error', (e: Error) => log('bus', 'redis error', { error: e.message }));
  sub.on('message', (channel: string, raw: string) => topics.emit(channel.slice(6), raw));
  sub.on('ready', () => {
    const names = [...topics.handlers.keys()].map((t) => `mirro:${t}`);
    if (names.length) void sub.subscribe(...names).then(() => topics.reconnected.forEach((f) => f()), () => {});
  });
  return {
    maxBytes: 512_000,
    async publish(topic, message) { await pub.publish(`mirro:${topic}`, JSON.stringify(message)); },
    async subscribe(topic, fn) {
      // Not connected: 'ready' subscribes to everything listed here.
      if (topics.add(topic, fn) && sub.status === 'ready') await sub.subscribe(`mirro:${topic}`).catch(() => {});
      return () => { if (topics.remove(topic, fn)) void sub.unsubscribe(`mirro:${topic}`).catch(() => {}); };
    },
    onReconnect: (fn) => void topics.reconnected.add(fn),
    connected: () => pub.status === 'ready' && sub.status === 'ready',
    async close() { pub.disconnect(); sub.disconnect(); },
  };
}

/** Same contract over LISTEN/NOTIFY, so a small deployment needs no Redis. */
async function postgresBus(): Promise<Bus> {
  const topics = new Topics();
  let client: pg.Client, closed = false, listening = false;
  const connect = async () => {
    client = new pg.Client({ connectionString: config.listenUrl, keepAlive: true });
    client.on('notification', (n) => {
      const raw = n.payload ?? '';
      const cut = raw.indexOf(' ');
      topics.emit(raw.slice(0, cut), raw.slice(cut + 1));
    });
    let lost = false;
    const retry = () => {
      if (closed || lost) return;
      lost = true;
      listening = false;
      setTimeout(() => connect().then(() => topics.reconnected.forEach((f) => f()), () => { lost = false; retry(); }), 1000);
    };
    client.on('error', retry);
    client.on('end', retry);
    await client.connect();
    await client.query('listen mirro');
    listening = true;
  };
  await connect();
  return {
    maxBytes: 7000,
    async publish(topic, message) { await pool.query(`select pg_notify('mirro', $1)`, [`${topic} ${JSON.stringify(message)}`]); },
    async subscribe(topic, fn) { topics.add(topic, fn); return () => void topics.remove(topic, fn); },
    onReconnect: (fn) => void topics.reconnected.add(fn),
    connected: () => listening,
    async close() { closed = true; await client.end().catch(() => {}); },
  };
}

const connectBus = async (): Promise<Bus> => (config.redisUrl ? redisBus(config.redisUrl) : postgresBus());
let shared: Promise<Bus> | undefined;
/** Services that share a process share the connection too. */
export const createBus = (): Promise<Bus> => (config.serverless ? (shared ??= connectBus()) : connectBus());
