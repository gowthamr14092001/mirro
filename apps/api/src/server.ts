import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import compress from '@fastify/compress';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import { ROOT, SyncError, config, createBus, log, pool } from '@mirro/server-kit';
import { accountRoutes } from './accounts.ts';
import { boardRoutes } from './board.ts';
import { HttpError } from './http.ts';
import { proxySync } from './proxy.ts';

export const CSP = [
  "default-src 'self'", "img-src 'self' data: blob:", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
  "connect-src 'self' ws: wss:", "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'",
].join('; ');

/** With no port the server is returned without listening, for a host that does that itself. */
export async function startApi(port: number | null = config.port, onJob: () => void = () => {}) {
  const app = Fastify({ trustProxy: true, bodyLimit: 8 * 1024 * 1024, forceCloseConnections: true });
  const bus = await createBus();
  await app.register(rateLimit, { global: false });
  // Script, styles and board JSON shrink to about a third, which decides the load time on a real connection.
  await app.register(compress, { encodings: ['gzip'] });

  // An empty JSON body is fine for POSTs that need none.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (!body) return done(null, {});
    try { done(null, JSON.parse(body as string)); } catch { done(new HttpError(400, 'The request body is not valid JSON')); }
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, req, reply) => {
    if (error instanceof ZodError) {
      const issue = error.issues[0]!;
      return reply.code(400).send({ error: `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}` });
    }
    const status = error instanceof HttpError || error instanceof SyncError ? error.status : error.statusCode ?? 500;
    if (status >= 500) log('api', 'request failed', { method: req.method, url: req.routeOptions.url, status, error: error.stack });
    return reply.code(status).send({ error: status === 500 ? 'Something went wrong on our side. Try again.' : error.message });
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer').header('content-security-policy', CSP);
  });

  app.get('/healthz', async (_req, reply) => {
    await pool.query('select 1');
    const sync = await Promise.all(config.syncUrls.map((u) => fetch(`${u}/healthz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false)));
    return reply.code(sync.some(Boolean) ? 200 : 503).send({ ok: sync.some(Boolean), sync });
  });
  accountRoutes(app, bus);
  boardRoutes(app, bus, onJob);

  const dist = `${ROOT}apps/web/dist`;
  if (existsSync(dist)) {
    await app.register(fastifyStatic, {
      root: dist,
      cacheControl: false,
      setHeaders: (res, path) => {
        // Hashed asset names never change content; everything else must be revalidated.
        res.header('cache-control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/assets/') && existsSync(dist)) return reply.sendFile('index.html');
    return reply.code(404).send({ error: 'Not found' });
  });

  proxySync(app.server);
  if (port === null) await app.ready(); else await app.listen({ port, host: '0.0.0.0' });
  log('api', 'listening', { port, evalHooks: config.evalHooks });
  return { server: app.server, async stop() { await app.close(); await bus.close(); } };
}

if (import.meta.main) {
  const server = await startApi();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void server.stop().finally(() => process.exit(0)));
}
