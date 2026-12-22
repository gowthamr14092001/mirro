import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
if (existsSync(`${ROOT}.env`)) process.loadEnvFile(`${ROOT}.env`);

const env = process.env;
const secret = (name: string): string => {
  // A pasted value often brings a space or line end along, which HTTP headers then drop.
  const value = env[name]?.trim();
  if (value && value.length >= 16) return value;
  if (env.NODE_ENV === 'production') throw new Error(`${name} must be set to at least 16 characters`);
  return `dev-only-${name}-not-for-production`;
};

/** On Vercel every copy of the app holds all services, and is frozen whenever it has no open request. */
const serverless = !!env.VERCEL;

export const config = {
  serverless,
  databaseUrl: env.DATABASE_URL ?? 'postgres://mirro:mirro@127.0.0.1:54329/mirro',
  /** LISTEN needs a connection of its own, which a transaction pooler does not give. */
  listenUrl: env.DATABASE_URL_UNPOOLED || env.DATABASE_URL || 'postgres://mirro:mirro@127.0.0.1:54329/mirro',
  redisUrl: env.REDIS_URL || null,
  jwtSecret: secret('JWT_SECRET'),
  internalSecret: secret('INTERNAL_SECRET'),
  port: Number(env.PORT ?? 8080),
  syncPort: Number(env.SYNC_PORT ?? 8081),
  /** Every sync instance. More than one turns on cross-instance fan-out. */
  syncUrls: (env.SYNC_URLS ?? `http://127.0.0.1:${env.SYNC_PORT ?? 8081}`).split(',').map((s) => s.trim()).filter(Boolean),
  instance: env.INSTANCE_NAME ?? `sync-${serverless ? randomBytes(4).toString('hex') : process.pid}`,
  evalHooks: env.EVAL_HOOKS === '1' || env.EVAL_HOOKS === 'true',
  aiModel: env.AI_MODEL || 'claude-opus-5-6',
  aiDailyLimit: Number(env.AI_DAILY_LIMIT ?? 300),
  maxCompactRows: Number(env.COMPACT_ROWS ?? 200),
};
export const clustered = (): boolean => config.serverless || config.syncUrls.length > 1;
export const AI_USER_ID = '00000000-0000-4000-8000-0000000000a1';

export function log(service: string, message: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), service, message, ...extra }));
}
