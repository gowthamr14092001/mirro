import { createServer } from 'node:http';
import { background, log } from '../../packages/server-kit/src/index.ts';
import { startApi } from '../../apps/api/src/server.ts';
import { startSync } from '../../apps/sync/src/server.ts';
import { startWorker } from '../../apps/worker/src/server.ts';

/**
 * Every service in one Vercel function. Vercel runs as many copies as it needs, and freezes a copy with no open
 * request, so a copy trusts only Postgres: it reads what is new before it answers (see config.serverless).
 */
const boot = async () => {
  await startSync();
  const worker = await startWorker();
  return (await startApi(null, () => background(worker.drain()))).server;
};

// Vercel opens the port of the exported server itself, and ignores listen() while this module loads. The sync
// server inside needs its own port, so everything starts with the first request.
let services: ReturnType<typeof boot> | undefined;
const ready = () => (services ??= boot().catch((error) => {
  log('vercel', 'could not start', { error: String(error) });
  // Half a set of services cannot be started again in this process; the next request gets a new one.
  setTimeout(() => process.exit(1), 200);
  throw error;
}));

const front = createServer((req, res) => {
  ready().then((api) => api.emit('request', req, res), () => {
    res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' }).end('{"error":"Starting up failed. Try again."}');
  });
});
front.on('upgrade', (req, socket, head) => {
  ready().then((api) => api.emit('upgrade', req, socket, head), () => socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'));
});
export default front;
