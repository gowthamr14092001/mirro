import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ROLES } from '@mirro/shared';
import { checkPassword, config, hashPassword, isUuid, row, rows, signToken, tx } from '@mirro/server-kit';
import type { Bus, Queryable } from '@mirro/server-kit';
import { HttpError, announce, requireBoard, requireUser, requireWorkspace } from './http.ts';

const name = z.string().trim().min(1).max(80);
const email = z.string().trim().toLowerCase().pipe(z.email().max(200));
const role = z.enum(ROLES);
const shareRole = z.enum(['viewer', 'commenter', 'editor']);

const createWorkspace = async (db: Queryable, title: string, ownerId: string): Promise<string> => {
  const id = (await row('insert into workspaces (name) values ($1) returning id', [title], db))!.id;
  await db.query(`insert into workspace_members values ($1, $2, 'owner')`, [id, ownerId]);
  return id;
};

export function accountRoutes(app: FastifyInstance, bus: Bus): void {
  const authLimit = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

  app.post('/api/auth/signup', authLimit, async (req, reply) => {
    const body = z.object({ name, email, password: z.string().min(8).max(200) }).parse(req.body);
    const hash = await hashPassword(body.password);
    const user = await tx(async (db) => {
      const made = await row(
        'insert into users (name, email, password_hash) values ($1, $2, $3) on conflict (email) do nothing returning id, name, email',
        [body.name, body.email, hash], db);
      if (!made) throw new HttpError(409, 'An account with this email already exists');
      await createWorkspace(db, `${body.name}'s workspace`, made.id);
      return made;
    });
    return reply.code(201).send({ token: await signToken(user.id), user });
  });

  app.post('/api/auth/login', authLimit, async (req) => {
    const body = z.object({ email, password: z.string().max(200) }).parse(req.body);
    const user = await row('select id, name, email, password_hash from users where email = $1', [body.email]);
    if (!(await checkPassword(body.password, user?.password_hash)) || !user) throw new HttpError(401, 'Email or password is wrong');
    return { token: await signToken(user.id), user: { id: user.id, name: user.name, email: user.email } };
  });

  app.get('/api/me', async (req) => ({ user: await requireUser(req) }));

  /* ---------- workspaces ---------- */

  app.get('/api/workspaces', async (req) => {
    const user = await requireUser(req);
    const workspaces = await rows(
      `select w.id, w.name, m.role from workspaces w join workspace_members m on m.workspace_id = w.id
       where m.user_id = $1 order by w.created_at`, [user.id]);
    const boards = await rows(
      `select b.id, b.name, b.workspace_id as "workspaceId", b.updated_at as "updatedAt", greatest(wm.role, bm.role) as role
       from boards b
       left join workspace_members wm on wm.workspace_id = b.workspace_id and wm.user_id = $1
       left join board_members bm on bm.board_id = b.id and bm.user_id = $1
       where wm.role is not null or bm.role is not null
       order by b.updated_at desc limit 500`, [user.id]);
    return { workspaces, boards };
  });

  app.post('/api/workspaces', async (req, reply) => {
    const user = await requireUser(req);
    const body = z.object({ name }).parse(req.body);
    return reply.code(201).send({ id: await tx((db) => createWorkspace(db, body.name, user.id)) });
  });

  app.get('/api/workspaces/:workspaceId/members', async (req) => {
    const { workspaceId } = await requireWorkspace(req, 'viewer');
    return { members: await rows(
      `select u.id, u.name, u.email, m.role from workspace_members m join users u on u.id = m.user_id
       where m.workspace_id = $1 order by m.role desc, u.name`, [workspaceId]) };
  });

  /** Tells every board of the workspace to re-check who may do what. */
  const accessChanged = async (workspaceId: string) => {
    for (const b of await rows('select id from boards where workspace_id = $1', [workspaceId])) announce(bus, b.id, { type: 'access' });
  };

  app.put('/api/workspaces/:workspaceId/members', async (req) => {
    const { workspaceId } = await requireWorkspace(req, 'owner');
    const body = z.object({ email, role }).parse(req.body);
    const target = await row('select id from users where email = $1 and not is_bot', [body.email]);
    if (!target) throw new HttpError(404, 'No account uses this email. Ask them to sign up, or send a board share link.');
    await tx(async (db) => {
      await db.query(
        `insert into workspace_members values ($1, $2, $3)
         on conflict (workspace_id, user_id) do update set role = excluded.role`, [workspaceId, target.id, body.role]);
      await keepOneOwner(db, workspaceId);
    });
    await accessChanged(workspaceId);
    return { ok: true };
  });

  app.delete('/api/workspaces/:workspaceId/members/:userId', async (req) => {
    const { workspaceId } = await requireWorkspace(req, 'owner');
    const { userId } = req.params as { userId: string };
    if (!isUuid(userId)) throw new HttpError(404, 'Member not found');
    await tx(async (db) => {
      await db.query('delete from workspace_members where workspace_id = $1 and user_id = $2', [workspaceId, userId]);
      await keepOneOwner(db, workspaceId);
    });
    await accessChanged(workspaceId);
    return { ok: true };
  });

  const keepOneOwner = async (db: Queryable, workspaceId: string) => {
    // Lock the workspace, so two owners demoting each other cannot both pass the check.
    await db.query('select 1 from workspaces where id = $1 for update', [workspaceId]);
    if (!(await row(`select 1 from workspace_members where workspace_id = $1 and role = 'owner'`, [workspaceId], db))) {
      throw new HttpError(409, 'A workspace needs at least one owner');
    }
  };

  /* ---------- boards ---------- */

  app.post('/api/workspaces/:workspaceId/boards', async (req, reply) => {
    const { workspaceId } = await requireWorkspace(req, 'editor');
    const body = z.object({ name }).parse(req.body);
    return reply.code(201).send(await row('insert into boards (workspace_id, name) values ($1, $2) returning id, name', [workspaceId, body.name]));
  });

  app.get('/api/boards/:boardId', async (req) => {
    const { boardId, role: mine, user } = await requireBoard(req, 'viewer');
    const board = await row('select id, name, workspace_id as "workspaceId" from boards where id = $1', [boardId]);
    return { board, role: mine, user };
  });

  app.patch('/api/boards/:boardId', async (req) => {
    const { boardId } = await requireBoard(req, 'editor');
    const body = z.object({ name }).parse(req.body);
    await row('update boards set name = $2 where id = $1', [boardId, body.name]);
    announce(bus, boardId, { type: 'board' });
    return { ok: true };
  });

  app.delete('/api/boards/:boardId', async (req) => {
    const { boardId } = await requireBoard(req, 'owner');
    await row('delete from boards where id = $1', [boardId]);
    announce(bus, boardId, { type: 'access' });
    return { ok: true };
  });

  app.get('/api/boards/:boardId/people', async (req) => {
    const { boardId, role: mine } = await requireBoard(req, 'viewer');
    const people = await rows(
      `select u.id, u.name, u.email, greatest(wm.role, bm.role) as role, wm.role is not null as "viaWorkspace"
       from boards b join users u on not u.is_bot
       left join workspace_members wm on wm.workspace_id = b.workspace_id and wm.user_id = u.id
       left join board_members bm on bm.board_id = b.id and bm.user_id = u.id
       where b.id = $1 and (wm.role is not null or bm.role is not null) order by role desc, u.name`, [boardId]);
    return { people: mine === 'owner' ? people : people.map(({ email: _hidden, ...p }) => p) };
  });

  app.put('/api/boards/:boardId/people', async (req) => {
    const { boardId } = await requireBoard(req, 'owner');
    const body = z.object({ email, role }).parse(req.body);
    const target = await row('select id from users where email = $1 and not is_bot', [body.email]);
    if (!target) throw new HttpError(404, 'No account uses this email. Send them a share link instead.');
    await row(
      `insert into board_members values ($1, $2, $3)
       on conflict (board_id, user_id) do update set role = excluded.role`, [boardId, target.id, body.role]);
    announce(bus, boardId, { type: 'access' });
    return { ok: true };
  });

  app.delete('/api/boards/:boardId/people/:userId', async (req) => {
    const { boardId } = await requireBoard(req, 'owner');
    const { userId } = req.params as { userId: string };
    if (!isUuid(userId)) throw new HttpError(404, 'Person not found');
    await row('delete from board_members where board_id = $1 and user_id = $2', [boardId, userId]);
    announce(bus, boardId, { type: 'access' });
    return { ok: true };
  });

  /* ---------- share links ---------- */

  app.get('/api/boards/:boardId/links', async (req) => {
    const { boardId } = await requireBoard(req, 'owner');
    return { links: await rows('select token, role from share_links where board_id = $1 order by created_at', [boardId]) };
  });

  app.post('/api/boards/:boardId/links', async (req, reply) => {
    const { boardId } = await requireBoard(req, 'owner');
    const body = z.object({ role: shareRole }).parse(req.body);
    const token = randomBytes(18).toString('base64url');
    await row('insert into share_links (token, board_id, role) values ($1, $2, $3)', [token, boardId, body.role]);
    return reply.code(201).send({ token, role: body.role });
  });

  app.delete('/api/boards/:boardId/links/:token', async (req) => {
    const { boardId } = await requireBoard(req, 'owner');
    await row('delete from share_links where board_id = $1 and token = $2', [boardId, (req.params as { token: string }).token]);
    return { ok: true };
  });

  app.post('/api/share/:token/join', async (req) => {
    const user = await requireUser(req);
    const link = await row('select board_id, role from share_links where token = $1', [(req.params as { token: string }).token]);
    if (!link) throw new HttpError(404, 'This share link was turned off or never existed');
    // Opening a weaker link never lowers the role someone already has.
    await row(
      `insert into board_members values ($1, $2, $3)
       on conflict (board_id, user_id) do update set role = greatest(board_members.role, excluded.role)`,
      [link.board_id, user.id, link.role]);
    return { boardId: link.board_id };
  });

  /* ---------- evaluation hook ---------- */

  if (config.evalHooks) {
    app.post('/api/eval/session', async (_req, reply) => {
      const roles = ['owner', 'editor', 'commenter', 'viewer'] as const;
      const { boardId, ids } = await tx(async (db) => {
        const tag = randomBytes(6).toString('hex');
        const users = await rows(
          `insert into users (email, name) select * from unnest($1::text[], $2::text[]) returning id, name`,
          [roles.map((r) => `eval-${tag}-${r}@mirro.invalid`), roles.map((r) => `Eval ${r}`)], db);
        const byRole = Object.fromEntries(roles.map((r) => [r, users.find((u) => u.name === `Eval ${r}`)!.id as string]));
        const workspaceId = await createWorkspace(db, `Eval ${tag}`, byRole.owner!);
        const board = (await row(`insert into boards (workspace_id, name) values ($1, 'Eval board') returning id`, [workspaceId], db))!;
        for (const r of roles.slice(1)) await db.query('insert into board_members values ($1, $2, $3)', [board.id, byRole[r], r]);
        return { boardId: board.id as string, ids: byRole };
      });
      const [owner, editor, commenter, viewer] = await Promise.all(roles.map((r) => signToken(ids[r]!)));
      return reply.code(201).send({
        board_id: boardId, owner_token: owner, editor_token: editor, commenter_token: commenter, viewer_token: viewer,
      });
    });
  }
}
