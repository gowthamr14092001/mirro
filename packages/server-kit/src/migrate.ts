import { readFile, readdir } from 'node:fs/promises';
import { ROOT, log } from './config.ts';
import { pool, tx } from './db.ts';

export async function migrate(): Promise<void> {
  const files = (await readdir(`${ROOT}db`)).filter((f) => f.endsWith('.sql')).sort();
  await tx(async (db) => {
    // Several services may start at once; only one migrates at a time.
    await db.query('select pg_advisory_xact_lock(727001)');
    await db.query('create table if not exists migrations (name text primary key, at timestamptz not null default now())');
    const done = new Set((await db.query('select name from migrations')).rows.map((r) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      await db.query(await readFile(`${ROOT}db/${file}`, 'utf8'));
      await db.query('insert into migrations (name) values ($1)', [file]);
      log('migrate', 'applied', { file });
    }
  });
}

if (import.meta.main) {
  await migrate();
  await pool.end();
}
