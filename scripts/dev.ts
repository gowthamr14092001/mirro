import { spawn } from 'node:child_process';
import { ROOT } from '../packages/server-kit/src/config.ts';
import { startPostgres } from './postgres.ts';

const own = process.env.DATABASE_URL ? null : await startPostgres(54329, 'dev-db', true);
const env = { EVAL_HOOKS: '1', ...process.env, ...(own && { DATABASE_URL: own.url }) } as NodeJS.ProcessEnv;
const services = spawn(process.execPath, [`${ROOT}scripts/start.ts`], { env, stdio: 'inherit' });
const web = spawn(process.execPath, [`${ROOT}node_modules/vite/bin/vite.js`, `${ROOT}apps/web`], { env, stdio: 'inherit' });

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  web.kill();
  services.kill('SIGTERM');
  await new Promise((r) => (services.exitCode === null ? services.once('exit', r) : r(null)));
  await own?.stop();
  process.exit(0);
};
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
services.once('exit', () => void stop());
