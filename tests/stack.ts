import { spawn } from 'node:child_process';
import { ROOT } from '../packages/server-kit/src/config.ts';
import { startPostgres } from '../scripts/postgres.ts';
import { startVercelCopies } from './vercel-stack.ts';

/** The whole system as it runs in production: Postgres, api, two sync instances, worker. */
export async function startStack(port: number, name: string) {
  const db = process.env.TEST_DATABASE_URL ? { url: process.env.TEST_DATABASE_URL, stop: async () => {} } : await startPostgres(name);
  const vercel = process.env.STACK === 'vercel' ? await startVercelCopies(port, db.url) : null;
  const child = vercel ? null : spawn(process.execPath, [`${ROOT}scripts/start.ts`], {
    env: {
      ...process.env, DATABASE_URL: db.url, PORT: String(port), SYNC_PORT: String(port + 1), SYNC_INSTANCES: '2',
      EVAL_HOOKS: '1', COMPACT_ROWS: '40', ANTHROPIC_API_KEY: '', NODE_ENV: 'test',
    },
    stdio: process.env.DEBUG_STACK ? 'inherit' : 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    const up = await fetch(`${url}/healthz`).then(async (r) => ((await r.json()) as { sync: boolean[] }).sync.every(Boolean), () => false);
    if (up) break;
    if (i > 150) throw new Error('The stack did not start');
    await new Promise((r) => setTimeout(r, 200));
  }
  return {
    url, dbUrl: db.url,
    async stop() {
      if (!child) await vercel!.stop();
      // Windows has no SIGTERM: end the process tree we started.
      else if (process.platform === 'win32') await new Promise((r) => spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' }).once('exit', r));
      else { child.kill('SIGTERM'); await new Promise((r) => child.once('exit', r)); }
      await db.stop();
    },
  };
}
