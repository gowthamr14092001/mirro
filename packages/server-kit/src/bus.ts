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
  const pub = new Redis(url), sub = new Redis(url);
  const topics = new Topics();
  let ready = false;
  for (const c of [pub, sub]) c.on('error', (e: Error) => log('bus', 'redis error', { error: e.message }));
  sub.on('message', (channel: string, raw: string) => topics.emit(channel.slice(6), raw));
  sub.on('ready', () => { if (ready) topics.reconnected.forEach((f) => f()); ready = true; });
  return {
    maxBytes: 512_000,
    async publish(topic, message) { await pub.publish(`mirro:${topic}`, JSON.stringify(message)); },
    async subscribe(topic, fn) {
      if (topics.add(topic, fn)) await sub.subscribe(`mirro:${topic}`);
      return () => { if (topics.remove(topic, fn)) void sub.unsubscribe(`mirro:${topic}`).catch(() => {}); };
    },
    onReconnect: (fn) => void topics.reconnected.add(fn),
    async close() { pub.disconnect(); sub.disconnect(); },
  };
}

/** Same contract over LISTEN/NOTIFY, so a small deployment needs no Redis. */
async function postgresBus(): Promise<Bus> {
  const topics = new Topics();
  let client: pg.Client, closed = false;
  const connect = async () => {
    client = new pg.Client({ connectionString: config.databaseUrl, keepAlive: true });
    client.on('notification', (n) => {
      const raw = n.payload ?? '';
      const cut = raw.indexOf(' ');
      topics.emit(raw.slice(0, cut), raw.slice(cut + 1));
    });
    let lost = false;
    const retry = () => {
      if (closed || lost) return;
      lost = true;
      setTimeout(() => connect().then(() => topics.reconnected.forEach((f) => f()), () => { lost = false; retry(); }), 1000);
    };
    client.on('error', retry);
    client.on('end', retry);
    await client.connect();
    await client.query('listen mirro');
  };
  await connect();
  return {
    maxBytes: 7000,
    async publish(topic, message) { await pool.query(`select pg_notify('mirro', $1)`, [`${topic} ${JSON.stringify(message)}`]); },
    async subscribe(topic, fn) { topics.add(topic, fn); return () => void topics.remove(topic, fn); },
    onReconnect: (fn) => void topics.reconnected.add(fn),
    async close() { closed = true; await client.end().catch(() => {}); },
  };
}

export const createBus = async (): Promise<Bus> => (config.redisUrl ? redisBus(config.redisUrl) : postgresBus());
