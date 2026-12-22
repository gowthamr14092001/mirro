import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { rolldown } from 'rolldown';
import { CSP } from '../../apps/api/src/server.ts';
import { pool } from '../../packages/server-kit/src/index.ts';
import { migrate } from '../../packages/server-kit/src/migrate.ts';

/** Writes .vercel/output (Vercel's Build Output API) after `npm run build`: the web app as static files, the rest as one function. */
const out = '.vercel/output', fn = `${out}/functions/server.func`;
await rm(out, { recursive: true, force: true });
await mkdir(fn, { recursive: true });
await cp('apps/web/dist', `${out}/static`, { recursive: true });

const bundle = await rolldown({ input: 'deploy/vercel/server.ts', platform: 'node', external: ['pg-native'] });
await bundle.write({ file: `${fn}/index.mjs`, format: 'esm', codeSplitting: false });
await writeFile(`${fn}/.vc-config.json`, JSON.stringify({
  runtime: 'nodejs24.x', handler: 'index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false, supportsResponseStreaming: true,
  maxDuration: 300, regions: ['sin1'],
}));
const headers = { 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
await writeFile(`${out}/config.json`, JSON.stringify({
  version: 3,
  routes: [
    { src: '/(?:(?:api|sync)/.*|healthz)', dest: '/server' },
    { src: '/.*', headers, continue: true },
    { src: '/assets/.*', headers: { 'cache-control': 'public, max-age=31536000, immutable' }, continue: true },
    { handle: 'filesystem' },
    { src: '/(?!assets/).*', dest: '/index.html' },
  ],
}));
if (process.env.VERCEL) await migrate();
await pool.end();
