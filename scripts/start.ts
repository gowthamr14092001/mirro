import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { ROOT, config, log, pool } from '../packages/server-kit/src/index.ts';
import { migrate } from '../packages/server-kit/src/migrate.ts';

/**
 * Runs every service on one machine as separate processes: api, N sync instances, worker.
 * A process that dies is restarted. On several machines, run the services directly instead.
 */
const count = Math.max(1, Number(process.env.SYNC_INSTANCES ?? 2));
const ports = Array.from({ length: count }, (_, i) => config.syncPort + i);
const shared = { ...process.env, SYNC_URLS: ports.map((p) => `http://127.0.0.1:${p}`).join(',') };

for (let attempt = 1; ; attempt++) {
  try { await migrate(); break; } catch (error) {
    if (attempt >= 20) throw error;
    log('start', 'waiting for the database', { error: String(error) });
    await new Promise((r) => setTimeout(r, 1500));
  }
}
await pool.end();

const children = new Map<string, ChildProcess>();
let stopping = false;
const run = (name: string, file: string, extra: Record<string, string> = {}, delay = 500) => {
  const started = Date.now();
  const child = spawn(process.execPath, [`${ROOT}${file}`], { env: { ...shared, ...extra }, stdio: 'inherit' });
  children.set(name, child);
  child.once('exit', (code) => {
    children.delete(name);
    if (stopping) return;
    const next = Date.now() - started > 30_000 ? 500 : Math.min(delay * 2, 15_000);
    log('start', 'service exited, restarting', { name, code, inMs: next });
    setTimeout(() => { if (!stopping) run(name, file, extra, next); }, next);
  });
};
ports.forEach((port, i) => run(`sync-${i + 1}`, 'apps/sync/src/server.ts', { SYNC_PORT: String(port), INSTANCE_NAME: `sync-${i + 1}` }));
run('api', 'apps/api/src/server.ts');
run('worker', 'apps/worker/src/server.ts');

const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const child of children.values()) child.kill('SIGTERM');
  const timer = setInterval(() => { if (!children.size) process.exit(0); }, 100);
  setTimeout(() => { clearInterval(timer); process.exit(1); }, 12_000);
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
