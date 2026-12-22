import { background } from '../../packages/server-kit/src/index.ts';
import { startApi } from '../../apps/api/src/server.ts';
import { startSync } from '../../apps/sync/src/server.ts';
import { startWorker } from '../../apps/worker/src/server.ts';

/**
 * Every service in one Vercel function. Vercel runs as many copies as it needs, and freezes a copy with no open
 * request, so a copy trusts only Postgres: it reads what is new before it answers (see config.serverless).
 */
await startSync();
const worker = await startWorker();
const api = await startApi(null, () => background(worker.drain()));
export default api.server;
