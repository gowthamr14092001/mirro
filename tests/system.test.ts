import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteObjects, insertObject, patchObject, toggleServerEdit } from '@mirro/shared';
import { Peer, api, until } from './client.ts';
import { startStack } from './stack.ts';

let stack: Awaited<ReturnType<typeof startStack>>;
let db: pg.Client;
interface Session { board_id: string; owner_token: string; editor_token: string; commenter_token: string; viewer_token: string }
const session = async (): Promise<Session> => (await api(stack.url, null, 'POST', '/eval/session')).body;
const call = (token: string | null, method: string, path: string, body?: unknown) => api(stack.url, token, method, path, body);
const sortById = <T extends { id: string }>(l: T[]) => [...l].sort((a, b) => (a.id < b.id ? -1 : 1));

beforeAll(async () => {
  stack = await startStack(18080, 'test-db');
  db = new pg.Client({ connectionString: stack.dbUrl });
  await db.connect();
}, 90_000);
afterAll(async () => { await db?.end(); await stack?.stop(); }, 30_000);

describe.concurrent('evaluation hooks', () => {
  it('returns exactly the documented session and object shapes', async () => {
    const s = await session();
    expect(Object.keys(s).sort()).toEqual(['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token']);
    const made = await call(s.editor_token, 'POST', `/boards/${s.board_id}/objects`, { type: 'sticky', x: 1, y: 2, w: 100, h: 90, text: 'hi' });
    expect(made.status).toBe(201);
    expect(Object.keys(made.body)).toEqual(['id']);
    expect((await call(s.editor_token, 'PATCH', `/boards/${s.board_id}/objects/${made.body.id}`, { x: 50, text: 'changed' })).status).toBe(200);
    const list = await call(s.viewer_token, 'GET', `/boards/${s.board_id}/objects`);
    expect(list.body.objects).toHaveLength(1);
    expect(list.body.objects[0]).toMatchObject({ id: made.body.id, type: 'sticky', x: 50, y: 2, w: 100, h: 90, text: 'changed' });
  });
});

it('compresses board data', async () => {
  const s = await session();
  const objects = Array.from({ length: 50 }, (_, i) => ({ type: 'sticky', x: i, y: 0, text: 'a note' }));
  await call(s.editor_token, 'POST', `/boards/${s.board_id}/objects/batch`, { objects });
  const res = await fetch(`${stack.url}/api/boards/${s.board_id}/objects`, { headers: { authorization: `Bearer ${s.viewer_token}` } });
  expect(res.headers.get('content-encoding')).toBe('gzip');
  expect(((await res.json()) as any).objects).toHaveLength(50);
});

describe.concurrent('permissions', () => {
  it('enforces every role on REST', async () => {
    const s = await session();
    const b = `/boards/${s.board_id}`;
    const sticky = { type: 'sticky', x: 0, y: 0, text: '' };
    const { id } = (await call(s.editor_token, 'POST', `${b}/objects`, sticky)).body;
    for (const t of [s.viewer_token, s.commenter_token]) {
      expect((await call(t, 'POST', `${b}/objects`, sticky)).status).toBe(403);
      expect((await call(t, 'PATCH', `${b}/objects/${id}`, { x: 1 })).status).toBe(403);
      expect((await call(t, 'DELETE', `${b}/objects/${id}`)).status).toBe(403);
      expect((await call(t, 'POST', `${b}/ai`, { kind: 'summary' })).status).toBe(403);
    }
    expect((await call(s.viewer_token, 'POST', `${b}/comments`, { body: 'x' })).status).toBe(403);
    expect((await call(s.commenter_token, 'POST', `${b}/comments`, { body: 'x' })).status).toBe(201);
    expect((await call(s.editor_token, 'POST', `${b}/links`, { role: 'viewer' })).status).toBe(403);
    expect((await call(s.editor_token, 'DELETE', b)).status).toBe(403);
    expect((await call(null, 'GET', `${b}/objects`)).status).toBe(401);
    expect((await call('nonsense', 'GET', `${b}/objects`)).status).toBe(401);
    expect((await call((await session()).owner_token, 'GET', `${b}/objects`)).status).toBe(404);
  });

  it('drops edits a viewer sends straight over the websocket', async () => {
    const s = await session();
    const viewer = await new Peer(stack.url, s.board_id, s.viewer_token).connect();
    const editor = await new Peer(stack.url, s.board_id, s.editor_token).connect();
    insertObject(viewer.doc, { id: 'forged', type: 'rect', x: 0, y: 0, text: '' });
    insertObject(editor.doc, { id: 'real', type: 'rect', x: 0, y: 0, text: '' });
    await until('the real edit to arrive', () => viewer.objects().some((o) => o.id === 'real'));
    expect((await call(s.owner_token, 'GET', `/boards/${s.board_id}/objects`)).body.objects.map((o: any) => o.id)).toEqual(['real']);
    viewer.disconnect(); editor.disconnect();
  });

  it('refuses strangers and disconnects people whose access is removed', async () => {
    const s = await session();
    const stranger = await new Peer(stack.url, s.board_id, (await session()).owner_token).connect();
    expect(stranger.closeCode).toBe(4403);
    const editor = await new Peer(stack.url, s.board_id, s.editor_token).connect();
    const people = (await call(s.owner_token, 'GET', `/boards/${s.board_id}/people`)).body.people;
    await call(s.owner_token, 'DELETE', `/boards/${s.board_id}/people/${people.find((p: any) => p.role === 'editor').id}`);
    await until('the editor to be disconnected', () => editor.closeCode === 4403);
  });

  it('takes write access away even when the message about it is lost', async () => {
    const s = await session();
    const editor = await new Peer(stack.url, s.board_id, s.editor_token).connect();
    // Straight in the database, so nobody announces it.
    await db.query(`update board_members set role = 'viewer' where board_id = $1 and role = 'editor'`, [s.board_id]);
    await until('the editor to be disconnected', () => editor.closeCode === 4409, 16_000);
  }, 25_000);

  it('lets share links grant a role once, never lower one, and stop working when revoked', async () => {
    const s = await session();
    const link = (await call(s.owner_token, 'POST', `/boards/${s.board_id}/links`, { role: 'viewer' })).body;
    const guest = (await call(null, 'POST', '/auth/signup', { name: 'Guest', email: `g${Date.now()}@example.com`, password: 'correct horse' })).body;
    expect((await call(guest.token, 'POST', `/share/${link.token}/join`)).body.boardId).toBe(s.board_id);
    expect((await call(guest.token, 'GET', `/boards/${s.board_id}`)).body.role).toBe('viewer');
    await call(s.editor_token, 'POST', `/share/${link.token}/join`);
    expect((await call(s.editor_token, 'GET', `/boards/${s.board_id}`)).body.role).toBe('editor');
    await call(s.owner_token, 'DELETE', `/boards/${s.board_id}/links/${link.token}`);
    expect((await call(guest.token, 'POST', `/share/${link.token}/join`)).status).toBe(404);
  });
});

describe.concurrent('realtime', () => {
  it('loses nothing with 12 editors on two instances plus concurrent REST writers', async () => {
    const s = await session();
    const peers = await Promise.all(Array.from({ length: 12 }, () => new Peer(stack.url, s.board_id, s.editor_token).connect()));
    expect(new Set(peers.map((p) => p.instance)).size).toBe(2);
    insertObject(peers[0]!.doc, { id: 'shared', type: 'sticky', x: 0, y: 0, text: '' });
    await until('the shared note', () => peers.every((p) => p.objects().length === 1));
    await Promise.all([
      ...peers.map(async (p, i) => {
        for (let k = 0; k < 20; k++) {
          insertObject(p.doc, { id: `p${i}-${k}`, type: 'sticky', x: i * 200, y: k * 200, text: `${i}/${k}` });
          patchObject(p.doc, 'shared', { x: i * 100 + k, text: `${p.objects().find((o) => o.id === 'shared')!.text}<${i}.${k}>` });
          await new Promise((r) => setTimeout(r, 5));
        }
      }),
      ...Array.from({ length: 60 }, (_, i) => call(s.owner_token, 'POST', `/boards/${s.board_id}/objects`, { type: 'rect', x: i, y: 0, w: 10, h: 10, text: `r${i}` })
        .then((r) => expect(r.status).toBe(201))),
    ]);
    const total = 1 + 12 * 20 + 60;
    await until('every peer to hold every object', () => peers.every((p) => p.objects().length === total), 15_000);
    await until('all peers to agree', () => {
      const first = JSON.stringify(sortById(peers[0]!.objects()));
      return peers.every((p) => JSON.stringify(sortById(p.objects())) === first);
    });
    const text = peers[0]!.objects().find((o) => o.id === 'shared')!.text;
    for (let i = 0; i < 12; i++) for (let k = 0; k < 20; k++) expect(text.match(new RegExp(`\\b${i}\\.${k}\\b`))).not.toBeNull();
    await until('every update to be acknowledged', () => peers.every((p) => p.acked === p.sent));
    peers.forEach((p) => p.disconnect());
  }, 40_000);

  it('merges offline edits from two people', async () => {
    const s = await session();
    const a = await new Peer(stack.url, s.board_id, s.editor_token).connect();
    const b = await new Peer(stack.url, s.board_id, s.owner_token).connect();
    insertObject(a.doc, { id: 'n', type: 'sticky', x: 0, y: 0, text: 'plan' });
    await until('b to see it', () => b.objects().length === 1);
    a.disconnect(); b.disconnect();
    patchObject(a.doc, 'n', { x: 500 });
    insertObject(a.doc, { id: 'a-offline', type: 'rect', x: 0, y: 0, text: '' });
    patchObject(b.doc, 'n', { text: 'plan B' });
    insertObject(b.doc, { id: 'b-offline', type: 'rect', x: 0, y: 0, text: '' });
    await a.connect(); await b.connect();
    await until('both to merge', () => a.objects().length === 3 && b.objects().length === 3);
    expect(a.objects().find((o) => o.id === 'n')).toMatchObject({ x: 500, text: 'plan B' });
    a.disconnect(); b.disconnect();
  });

  it('shows cursors across instances with the name from the token', async () => {
    const s = await session();
    const a = await new Peer(stack.url, s.board_id, s.editor_token).connect();
    let b = await new Peer(stack.url, s.board_id, s.viewer_token).connect();
    // Connections go to the instances in turn, and other tests are connecting too.
    while (b.instance === a.instance) { b.disconnect(); b = await new Peer(stack.url, s.board_id, s.viewer_token).connect(); }
    const { jsonFrame } = await import('../apps/sync/src/room.ts');
    a.ws.send(jsonFrame(3, { cursor: { x: 7, y: 8 }, selection: [], name: 'Forged' }));
    await until('the cursor', () => Object.values(b.presence).some((p) => p?.cursor?.x === 7 && p.name === 'Eval editor'));
    a.disconnect();
    await until('the cursor to leave', () => !Object.values(b.presence).some((p) => p?.name === 'Eval editor'));
    b.disconnect();
  });
});

describe('persistence', () => {
  it('compacts the log without losing anything and restores versions', async () => {
    const s = await session();
    const path = `/boards/${s.board_id}`;
    for (let i = 0; i < 60; i++) await call(s.editor_token, 'POST', `${path}/objects`, { type: 'sticky', x: i, y: 0, text: `n${i}` });
    await until('compaction', async () =>
      (await db.query('select 1 from board_snapshots where board_id = $1', [s.board_id])).rowCount === 1);
    expect((await db.query('select count(*)::int as n from board_updates where board_id = $1', [s.board_id])).rows[0].n).toBeLessThan(40);
    const saved = await call(s.editor_token, 'POST', `${path}/versions`, { label: 'Sixty notes' });

    const peer = await new Peer(stack.url, s.board_id, s.editor_token).connect();
    expect(peer.objects()).toHaveLength(60);
    const before = sortById(peer.objects());
    deleteObjects(peer.doc, before.slice(0, 50).map((o) => o.id));
    patchObject(peer.doc, before[55]!.id, { text: 'edited' });
    await until('the deletion to be saved', () => peer.acked === peer.sent);
    expect((await call(s.viewer_token, 'POST', `${path}/versions/${saved.body.id}/restore`)).status).toBe(403);
    expect((await call(s.editor_token, 'POST', `${path}/versions/${saved.body.id}/restore`)).status).toBe(200);
    await until('the restore to reach open browsers', () => peer.objects().length === 60);
    expect(sortById(peer.objects())).toEqual(before);
    const versions = (await call(s.viewer_token, 'GET', `${path}/versions`)).body.versions;
    expect(versions.map((v: any) => v.kind)).toContain('before_restore');
    peer.disconnect();
  }, 30_000);

  it('serves a 2,000-object board well under two seconds', async () => {
    const s = await session();
    const objects = Array.from({ length: 2000 }, (_, i) => ({ type: 'sticky', x: (i % 50) * 200, y: Math.floor(i / 50) * 200, text: `Note ${i}` }));
    expect((await call(s.editor_token, 'POST', `/boards/${s.board_id}/objects/batch`, { objects })).status).toBe(201);
    const start = performance.now();
    const peer = await new Peer(stack.url, s.board_id, s.viewer_token).connect();
    expect(peer.objects()).toHaveLength(2000);
    expect(performance.now() - start).toBeLessThan(1000);
    peer.disconnect();
  });
});

it('threads comments, notifies the people mentioned and replied to', async () => {
  const s = await session();
  const path = `/boards/${s.board_id}`;
  const viewer = await new Peer(stack.url, s.board_id, s.viewer_token).connect();
  const people = (await call(s.viewer_token, 'GET', `${path}/people`)).body.people;
  expect(people[0].email).toBeUndefined();
  const id = (role: string) => people.find((p: any) => p.role === role).id;
  const first = await call(s.commenter_token, 'POST', `${path}/comments`, { body: 'Look @Eval viewer', mentions: [id('viewer')] });
  await until('the live notification', () => viewer.events.some((e) => e.type === 'notification'));
  await call(s.editor_token, 'POST', `${path}/comments`, { body: 'Agreed', parentId: first.body.id });
  expect((await call(s.viewer_token, 'GET', '/notifications')).body.notifications).toMatchObject([{ kind: 'mention', fromName: 'Eval commenter' }]);
  expect((await call(s.commenter_token, 'GET', '/notifications')).body.notifications).toMatchObject([{ kind: 'reply', fromName: 'Eval editor' }]);
  viewer.disconnect();
});

describe.concurrent('AI facilitator', () => {
  const finish = async (s: Session, input: unknown) => {
    const { status, body } = await call(s.editor_token, 'POST', `/boards/${s.board_id}/ai`, input);
    expect(status).toBe(202);
    let job: any;
    await until('the job to end', async () => {
      job = (await call(s.viewer_token, 'GET', `/boards/${s.board_id}/ai/${body.job.id}`)).body.job;
      return job.status === 'done' || job.status === 'failed';
    }, 15_000);
    return job;
  };
  it('clusters as a CRDT edit that reaches everyone and that anyone can undo', async () => {
    const s = await session();
    const [asker, other] = [await new Peer(stack.url, s.board_id, s.editor_token).connect(), await new Peer(stack.url, s.board_id, s.owner_token).connect()];
    const ids = ['slow deploy pipeline', 'deploy failed twice', 'great teamwork', 'teamwork on launch'].map((text, i) =>
      insertObject(asker.doc, { type: 'sticky', x: i * 200, y: 0, text }));
    await until('notes to be saved', () => asker.acked === asker.sent);
    await until('notes to reach the other person', () => other.objects().length === 4);
    const before = sortById(other.objects());
    const job = await finish(s, { kind: 'cluster', objectIds: ids });
    expect(job).toMatchObject({ status: 'done', progress: 100, engine: 'basic' });
    for (const p of [asker, other]) await until('themes', () => p.objects().filter((o) => o.type === 'frame').length === 2);
    expect(asker.events.filter((e) => e.type === 'ai').length).toBeGreaterThan(3);
    expect(asker.serverEditsBy).toHaveLength(1);
    toggleServerEdit(other.doc, job.id);
    await until('the undo to reach the asker', () => asker.objects().length === 4);
    expect(sortById(asker.objects())).toEqual(before);
    asker.disconnect(); other.disconnect();
  }, 30_000);
  it('draws diagrams with bound connectors, summarises, critiques and explains failures', async () => {
    const s = await session();
    expect(await finish(s, { kind: 'summary' })).toMatchObject({ status: 'failed', error: expect.stringContaining('no text') });
    expect((await finish(s, { kind: 'diagram', prompt: 'draw the architecture of a URL shortener' })).status).toBe('done');
    const objects = (await call(s.viewer_token, 'GET', `/boards/${s.board_id}/objects`)).body.objects;
    const links = objects.filter((o: any) => o.type === 'connector');
    expect(links.length).toBeGreaterThan(3);
    for (const l of links) expect(objects.some((o: any) => o.id === l.from) && objects.some((o: any) => o.id === l.to)).toBe(true);
    const [summary, critique] = await Promise.all([finish(s, { kind: 'summary' }), finish(s, { kind: 'critique' })]);
    expect([summary.status, critique.status]).toEqual(['done', 'done']);
    const { comments } = (await call(s.viewer_token, 'GET', `/boards/${s.board_id}/comments`)).body;
    expect(comments.length).toBeGreaterThan(0);
    expect(comments[0].byAi).toBe(true);
  }, 30_000);
});
