import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { ROOT } from '../packages/server-kit/src/config.ts';

/**
 * The bundle Vercel runs, twice, with every request going to the other copy than the last: the worst case there.
 * Used by the system tests with STACK=vercel, after `npm run build:vercel`.
 */
export async function startVercelCopies(port: number, databaseUrl: string) {
  const ports = [port + 1, port + 3];
  const env = { ...process.env, DATABASE_URL: databaseUrl, VERCEL: '1', EVAL_HOOKS: '1', COMPACT_ROWS: '40', ANTHROPIC_API_KEY: '', NODE_ENV: 'test' };
  const stdio = process.env.DEBUG_STACK ? 'inherit' : 'ignore';
  await new Promise<void>((resolve, reject) => spawn(process.execPath, [`${ROOT}packages/server-kit/src/migrate.ts`], { env, stdio })
    .once('exit', (code) => (code ? reject(new Error('migration failed')) : resolve())));
  const run = `const { default: server } = await import(process.argv[1]); server.listen(Number(process.argv[2]), '127.0.0.1');`;
  const children: ChildProcess[] = ports.map((p) => spawn(process.execPath,
    ['--input-type=module', '-e', run, new URL('.vercel/output/functions/server.func/index.mjs', `file:///${ROOT.replaceAll('\\', '/').replace(/^\//, '')}`).href, String(p)],
    { env: { ...env, SYNC_PORT: String(p + 1) }, stdio }));

  let turn = 0;
  const next = () => ports[turn++ % ports.length]!;
  const front = createServer((req, res) => {
    const up = request({ host: '127.0.0.1', port: next(), path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode!, r.headers);
      r.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('{"sync":[false]}'); });
    req.pipe(up);
  });
  front.on('upgrade', (req, socket, head) => {
    const up = connect(next(), '127.0.0.1', () => {
      const headers = req.rawHeaders.reduce((s, v, k) => s + (k % 2 ? `${v}\r\n` : `${v}: `), '');
      up.write(`GET ${req.url} HTTP/1.1\r\n${headers}\r\n`);
      up.write(head);
      up.pipe(socket).pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  await new Promise<void>((r) => front.listen(port, '127.0.0.1', r));
  return {
    async stop() {
      for (const c of children) c.kill();
      front.close();
      front.closeAllConnections();
    },
  };
}
