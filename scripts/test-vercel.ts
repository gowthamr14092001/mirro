import { spawnSync } from 'node:child_process';

/** The system tests, against two copies of the bundle that Vercel runs. */
const { status } = spawnSync('npx vitest run tests', { shell: true, stdio: 'inherit', env: { ...process.env, STACK: 'vercel' } });
process.exit(status ?? 1);
