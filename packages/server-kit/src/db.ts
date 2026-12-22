import { attachDatabasePool } from '@vercel/functions';
import pg from 'pg';
import type { Role } from '@mirro/shared';
import { config } from './config.ts';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.PG_POOL ?? 10),
  connectionTimeoutMillis: 10_000,
});
// Closes idle connections before the copy is frozen; they would be dead when it wakes.
if (config.serverless) attachDatabasePool(pool);
// An idle connection dropped by the database must not crash the process; the pool replaces it.
pool.on('error', (error) => console.error('postgres pool:', error.message));

export type Row = Record<string, any>;
export type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }> };

export const rows = async (text: string, params: unknown[] = [], db: Queryable = pool): Promise<Row[]> =>
  (await db.query(text, params)).rows;
export const row = async (text: string, params: unknown[] = [], db: Queryable = pool): Promise<Row | undefined> =>
  (await db.query(text, params)).rows[0];

export async function tx<T>(run: (db: Queryable) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await run(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID.test(s);

/** The higher of the person's workspace role and board role. Null means no access. */
export async function boardRole(userId: string, boardId: string): Promise<Role | null> {
  if (!isUuid(boardId) || !isUuid(userId)) return null;
  const found = await row(
    `select greatest(wm.role, bm.role) as role from boards b
     left join workspace_members wm on wm.workspace_id = b.workspace_id and wm.user_id = $1
     left join board_members bm on bm.board_id = b.id and bm.user_id = $1
     where b.id = $2`, [userId, boardId]);
  return (found?.role as Role | undefined) ?? null;
}
