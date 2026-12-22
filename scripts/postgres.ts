import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import EmbeddedPostgres from 'embedded-postgres';

/** A real Postgres for development and tests on machines without one. Data lives outside the repo. */
export async function startPostgres(port: number, name: string, persistent: boolean) {
  const databaseDir = `${process.env.LOCALAPPDATA ?? `${homedir()}/.cache`}/mirro/${name}`;
  const pg = new EmbeddedPostgres({
    databaseDir, port, user: 'mirro', password: 'mirro', persistent,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {},
  });
  const fresh = !existsSync(`${databaseDir}/PG_VERSION`);
  if (fresh) await pg.initialise();
  await pg.start();
  if (fresh) await pg.createDatabase('mirro');
  return { url: `postgres://mirro:mirro@127.0.0.1:${port}/mirro`, stop: () => pg.stop() };
}
