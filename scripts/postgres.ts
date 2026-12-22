import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import EmbeddedPostgres from 'embedded-postgres';

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
});

/** A real Postgres for development and tests on machines without one. Data lives outside the repo. */
/** With no fixed port it is throwaway: own port and folder, so an interrupted test run cannot block the next. */
export async function startPostgres(name: string, fixedPort?: number) {
  const persistent = fixedPort !== undefined;
  const port = fixedPort ?? (await freePort());
  const databaseDir = `${process.env.LOCALAPPDATA ?? `${homedir()}/.cache`}/mirro/${persistent ? name : `${name}-${process.pid}`}`;
  const pg = new EmbeddedPostgres({
    databaseDir, port, user: 'mirro', password: 'mirro', persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {},
  });
  const fresh = !existsSync(`${databaseDir}/PG_VERSION`);
  if (fresh) await pg.initialise();
  await pg.start();
  if (fresh) await pg.createDatabase('mirro');
  return { url: `postgres://mirro:mirro@127.0.0.1:${port}/mirro`, async stop() {
    await pg.stop();
    // Windows can hold the files for a moment after Postgres exits, so keep trying for a few seconds.
    if (!persistent) await rm(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } };
}
