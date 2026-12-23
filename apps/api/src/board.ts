import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createObjectSchema, patchObjectSchema } from '@mirro/shared';
import { boardRole, isUuid, row, rows, syncClient, tx } from '@mirro/server-kit';
import type { Bus } from '@mirro/server-kit';
import { HttpError, announce, requireBoard, requireUser } from './http.ts';

const COMMENT = `c.id, c.object_id as "objectId", c.parent_id as "parentId", c.body, c.mentions, c.resolved_at as "resolvedAt",
  c.created_at as "createdAt", c.author_id as "authorId", u.name as "authorName", u.is_bot as "byAi"`;
const JOB = `id, kind, status, stage, progress, error, engine, user_id as "userId", created_at as "createdAt"`;

export function boardRoutes(app: FastifyInstance, bus: Bus, onJob: () => void): void {
  /* ---------- objects: all through the live CRDT document ---------- */

  app.get('/api/boards/:boardId/objects', async (req) => {
    const { boardId } = await requireBoard(req, 'viewer');
    return { objects: await syncClient.objects(boardId) };
  });

  /** The document for a browser that is just opening the board: compressed, and without waiting for a websocket. */
  app.get('/api/boards/:boardId/state', async (req, reply) => {
    const { boardId } = await requireBoard(req, 'viewer');
    const packed = await promisify(gzip)(await syncClient.state(boardId), { level: 4 });
    return reply.header('content-type', 'application/octet-stream').header('content-encoding', 'gzip').header('cache-control', 'no-store').send(packed);
  });

  app.post('/api/boards/:boardId/objects', async (req, reply) => {
    const { boardId, user } = await requireBoard(req, 'editor');
    const body = createObjectSchema.parse(req.body);
    const { ids } = await syncClient.create(boardId, [{ ...body, createdBy: user.id }]);
    return reply.code(201).send({ id: ids[0] });
  });

  app.post('/api/boards/:boardId/objects/batch', async (req, reply) => {
    const { boardId, user } = await requireBoard(req, 'editor');
    const body = z.object({ objects: z.array(createObjectSchema).min(1).max(2000) }).parse(req.body);
    return reply.code(201).send(await syncClient.create(boardId, body.objects.map((o) => ({ ...o, createdBy: user.id }))));
  });

  app.patch('/api/boards/:boardId/objects/:objectId', async (req) => {
    const { boardId } = await requireBoard(req, 'editor');
    const patch = patchObjectSchema.parse(req.body);
    return (await syncClient.patch(boardId, (req.params as { objectId: string }).objectId, patch)).object;
  });

  app.delete('/api/boards/:boardId/objects/:objectId', async (req) => {
    const { boardId } = await requireBoard(req, 'editor');
    return syncClient.remove(boardId, [(req.params as { objectId: string }).objectId]);
  });

  /* ---------- versions ---------- */

  app.get('/api/boards/:boardId/versions', async (req) => {
    const { boardId } = await requireBoard(req, 'viewer');
    return { versions: await rows(
      `select v.id, v.kind, v.label, v.object_count as "objectCount", v.created_at as "createdAt", u.name as "createdBy"
       from board_versions v left join users u on u.id = v.created_by where v.board_id = $1 order by v.created_at desc limit 200`, [boardId]) };
  });

  const saveVersion = async (boardId: string, userId: string, kind: 'manual' | 'before_restore', label: string) => {
    const objects = await syncClient.objects(boardId);
    const made = await row(
      `insert into board_versions (board_id, kind, label, created_by, objects, object_count) values ($1, $2, $3, $4, $5, $6) returning id`,
      [boardId, kind, label, userId, JSON.stringify(objects), objects.length]);
    announce(bus, boardId, { type: 'versions' });
    return made!;
  };

  app.post('/api/boards/:boardId/versions', async (req, reply) => {
    const { boardId, user } = await requireBoard(req, 'editor');
    const body = z.object({ label: z.string().trim().min(1).max(80) }).parse(req.body);
    return reply.code(201).send(await saveVersion(boardId, user.id, 'manual', body.label));
  });

  const findVersion = async (boardId: string, id: string) => {
    const found = isUuid(id) && (await row('select id, label, objects from board_versions where id = $1 and board_id = $2', [id, boardId]));
    if (!found) throw new HttpError(404, 'Version not found');
    return found;
  };

  app.get('/api/boards/:boardId/versions/:versionId', async (req) => {
    const { boardId } = await requireBoard(req, 'viewer');
    return findVersion(boardId, (req.params as { versionId: string }).versionId);
  });

  app.post('/api/boards/:boardId/versions/:versionId/restore', async (req) => {
    const { boardId, user } = await requireBoard(req, 'editor');
    const version = await findVersion(boardId, (req.params as { versionId: string }).versionId);
    await saveVersion(boardId, user.id, 'before_restore', `Before restoring "${version.label}"`.slice(0, 80));
    await syncClient.restore(boardId, { id: randomUUID(), kind: 'restore', label: `Restored "${version.label}"`, userId: user.id }, version.objects);
    return { ok: true };
  });

  /* ---------- comments and notifications ---------- */

  app.get('/api/boards/:boardId/comments', async (req) => {
    const { boardId } = await requireBoard(req, 'viewer');
    return { comments: await rows(
      `select ${COMMENT} from comments c join users u on u.id = c.author_id where c.board_id = $1 order by c.created_at limit 2000`, [boardId]) };
  });

  app.post('/api/boards/:boardId/comments', async (req, reply) => {
    const { boardId, user } = await requireBoard(req, 'commenter');
    const body = z.object({
      body: z.string().trim().min(1).max(4000),
      objectId: z.string().min(1).max(64).nullish(),
      parentId: z.uuid().nullish(),
      mentions: z.array(z.uuid()).max(20).default([]),
    }).parse(req.body);
    const parent = body.parentId
      ? await row('select id, object_id, author_id from comments where id = $1 and board_id = $2 and parent_id is null', [body.parentId, boardId])
      : null;
    if (body.parentId && !parent) throw new HttpError(404, 'The thread you are replying to was deleted');
    // Only people who can open the board may be mentioned.
    const mentions: string[] = [];
    for (const id of new Set(body.mentions)) if (id !== user.id && (await boardRole(id, boardId))) mentions.push(id);

    const { id, notified } = await tx(async (db) => {
      const made = (await row(
        'insert into comments (board_id, object_id, parent_id, author_id, body, mentions) values ($1, $2, $3, $4, $5, $6) returning id',
        [boardId, parent ? parent.object_id : body.objectId ?? null, parent?.id ?? null, user.id, body.body, mentions], db))!;
      const kinds = new Map<string, string>();
      if (parent) {
        const thread = await rows(
          `select distinct c.author_id as id from comments c join users u on u.id = c.author_id and not u.is_bot
           where c.id = $1 or c.parent_id = $1`, [parent.id], db);
        for (const t of thread) if (t.id !== user.id && (await boardRole(t.id, boardId))) kinds.set(t.id, 'reply');
      }
      for (const m of mentions) kinds.set(m, 'mention');
      for (const [userId, kind] of kinds) {
        await db.query('insert into notifications (user_id, comment_id, kind) values ($1, $2, $3)', [userId, made.id, kind]);
      }
      return { id: made.id as string, notified: [...kinds.keys()] };
    });
    announce(bus, boardId, { type: 'comments' });
    for (const userId of notified) announce(bus, boardId, { type: 'notification', userId });
    return reply.code(201).send({ id });
  });

  app.patch('/api/boards/:boardId/comments/:commentId', async (req) => {
    const { boardId } = await requireBoard(req, 'commenter');
    const body = z.object({ resolved: z.boolean() }).parse(req.body);
    const { commentId } = req.params as { commentId: string };
    const done = isUuid(commentId) && (await row(
      `update comments set resolved_at = case when $3 then now() end where id = $1 and board_id = $2 and parent_id is null returning id`,
      [commentId, boardId, body.resolved]));
    if (!done) throw new HttpError(404, 'Comment not found');
    announce(bus, boardId, { type: 'comments' });
    return { ok: true };
  });

  app.delete('/api/boards/:boardId/comments/:commentId', async (req) => {
    const { boardId, user, role } = await requireBoard(req, 'commenter');
    const { commentId } = req.params as { commentId: string };
    const found = isUuid(commentId) && (await row('select author_id from comments where id = $1 and board_id = $2', [commentId, boardId]));
    if (!found) throw new HttpError(404, 'Comment not found');
    if (found.author_id !== user.id && role !== 'owner') throw new HttpError(403, 'Only the author or a board owner can delete a comment');
    await row('delete from comments where id = $1', [commentId]);
    announce(bus, boardId, { type: 'comments' });
    return { ok: true };
  });

  app.get('/api/notifications', async (req) => {
    const user = await requireUser(req);
    return { notifications: await rows(
      `select n.id, n.kind, n.read_at as "readAt", n.created_at as "createdAt", c.id as "commentId", c.body, c.object_id as "objectId",
              c.board_id as "boardId", b.name as "boardName", u.name as "fromName"
       from notifications n join comments c on c.id = n.comment_id join boards b on b.id = c.board_id join users u on u.id = c.author_id
       where n.user_id = $1 order by n.created_at desc limit 50`, [user.id]) };
  });

  app.post('/api/notifications/read', async (req) => {
    const user = await requireUser(req);
    await row('update notifications set read_at = now() where user_id = $1 and read_at is null', [user.id]);
    return { ok: true };
  });

  /* ---------- AI jobs ---------- */

  const near = z.object({ x: z.number().finite(), y: z.number().finite() }).default({ x: 0, y: 0 });
  const jobSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('cluster'), objectIds: z.array(z.string().max(64)).min(2, 'Select at least two sticky notes').max(400) }),
    z.object({ kind: z.literal('diagram'), prompt: z.string().trim().min(3, 'Describe the diagram first').max(4000), near }),
    z.object({ kind: z.literal('summary'), near }),
    z.object({ kind: z.literal('critique') }),
  ]);

  app.post('/api/boards/:boardId/ai', async (req, reply) => {
    const { boardId, user } = await requireBoard(req, 'editor');
    const { kind, ...input } = jobSchema.parse(req.body);
    const active = await row(`select count(*)::int as n from ai_jobs where user_id = $1 and status in ('queued', 'running')`, [user.id]);
    if (active!.n >= 5) throw new HttpError(429, 'Five AI jobs are already running for you. Wait for one to finish.');
    const job = (await row(`insert into ai_jobs (board_id, user_id, kind, input) values ($1, $2, $3, $4) returning ${JOB}`, [boardId, user.id, kind, input]))!;
    announce(bus, boardId, { type: 'ai', job: job as never });
    void bus.publish('ai-jobs', {}).catch(() => {});
    onJob();
    return reply.code(202).send({ job });
  });

  app.get('/api/boards/:boardId/ai', async (req) => {
    const { boardId } = await requireBoard(req, 'viewer');
    const jobs = await rows(`select ${JOB} from ai_jobs where board_id = $1 order by created_at desc limit 20`, [boardId]);
    // Someone is waiting: pick up a job whose worker went away.
    if (jobs.some((j) => j.status === 'queued' || j.status === 'running')) onJob();
    return { jobs };
  });

  app.get('/api/boards/:boardId/ai/:jobId', async (req) => {
    const { boardId } = await requireBoard(req, 'viewer');
    const { jobId } = req.params as { jobId: string };
    const job = isUuid(jobId) && (await row(`select ${JOB} from ai_jobs where id = $1 and board_id = $2`, [jobId, boardId]));
    if (!job) throw new HttpError(404, 'Job not found');
    return { job };
  });
}
