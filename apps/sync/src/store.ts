import * as Y from 'yjs';
import { readObjects } from '@mirro/shared';
import { pool, row, rows, tx } from '@mirro/server-kit';

export const boardExists = async (boardId: string): Promise<boolean> => !!(await row('select 1 from boards where id = $1', [boardId]));

/**
 * What a room has not seen: rows with other ids, and the snapshot if it was rewritten since; everything for a new room.
 * One statement, so a compaction in between cannot hide any.
 */
export async function loadNew(boardId: string, seen: number[], snapshotAt: string | null): Promise<{ parts: Uint8Array[]; ids: number[]; snapshotAt: string | null }> {
  const found = await rows(
    `select 0::bigint as id, state as data, updated_at::text as at from board_snapshots where board_id = $1 and updated_at::text is distinct from $3
     union all select id, data, null from board_updates where board_id = $1 and not (id = any($2::bigint[]))`, [boardId, seen, snapshotAt]);
  return {
    parts: found.map((r) => r.data as Uint8Array),
    ids: found.filter((r) => r.id !== '0').map((r) => Number(r.id)),
    snapshotAt: found.find((r) => r.id === '0')?.at ?? snapshotAt,
  };
}

export async function appendUpdate(boardId: string, data: Uint8Array): Promise<number> {
  return Number((await row('insert into board_updates (board_id, data) values ($1, $2) returning id', [boardId, Buffer.from(data)]))!.id);
}

export const readUpdate = async (id: number): Promise<Uint8Array | null> =>
  ((await row('select data from board_updates where id = $1', [id]))?.data as Uint8Array | undefined) ?? null;

/**
 * Folds the update log into the snapshot. Deletes exactly the rows it merged, by id: a row
 * committed late with a lower id is left alone and picked up next time.
 */
export async function compact(boardId: string): Promise<number> {
  return tx(async (db) => {
    await db.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [boardId]);
    const updates = await rows('select id, data from board_updates where board_id = $1', [boardId], db);
    if (!updates.length) return 0;
    const snapshot = await row('select state from board_snapshots where board_id = $1', [boardId], db);
    const doc = new Y.Doc();
    doc.transact(() => {
      if (snapshot) Y.applyUpdate(doc, snapshot.state);
      for (const u of updates) Y.applyUpdate(doc, u.data);
    });
    await db.query(
      `insert into board_snapshots (board_id, state) values ($1, $2)
       on conflict (board_id) do update set state = excluded.state, updated_at = now()`,
      [boardId, Buffer.from(Y.encodeStateAsUpdate(doc))]);
    await db.query('delete from board_updates where id = any($1::bigint[])', [updates.map((u) => u.id)]);
    doc.destroy();
    return updates.length;
  });
}

const AUTO_EVERY = '10 minutes';
const AUTO_KEPT = 50;

/** Saves an automatic version unless a recent one exists, whichever instance made it. */
export async function autoVersion(boardId: string, doc: Y.Doc): Promise<boolean> {
  if (await row(`select 1 from board_versions where board_id = $1 and created_at > now() - interval '${AUTO_EVERY}' limit 1`, [boardId])) return false;
  const objects = readObjects(doc);
  if (!objects.length) return false;
  const made = await pool.query(
    `insert into board_versions (board_id, kind, label, objects, object_count)
     select $1, 'auto', 'Autosave', $2, $3
     where exists (select 1 from boards where id = $1)
       and not exists (select 1 from board_versions where board_id = $1 and created_at > now() - interval '${AUTO_EVERY}')`,
    [boardId, JSON.stringify(objects), objects.length]);
  if (!made.rowCount) return false;
  await pool.query(
    `delete from board_versions where id in (
       select id from board_versions where board_id = $1 and kind = 'auto' order by created_at desc offset ${AUTO_KEPT})`, [boardId]);
  return true;
}
