import { insertObject } from '../packages/shared/src/index.ts';
import { Peer, api, until } from '../tests/client.ts';

/** node scripts/load.ts [url] [editors]: many live editors plus REST writers on one board, then checks every copy. */
const base = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const editors = Number(process.argv[3] ?? 20), each = 25;
const s = (await api(base, null, 'POST', '/eval/session')).body;
const peers = await Promise.all(Array.from({ length: editors }, () => new Peer(base, s.board_id, s.editor_token).connect()));
const instances = new Set(peers.map((p) => p.instance));
const start = performance.now();
const times: number[] = [];
await Promise.all([
  ...peers.map(async (p, i) => { for (let k = 0; k < each; k++) { insertObject(p.doc, { type: 'sticky', x: i * 200, y: k * 200, text: `${i}/${k}` }); await new Promise((r) => setTimeout(r, 40)); } }),
  ...Array.from({ length: editors }, async (_, i) => { for (let k = 0; k < 10; k++) {
    const t = performance.now();
    const r = await api(base, s.owner_token, 'POST', `/boards/${s.board_id}/objects`, { type: 'rect', x: i, y: k, w: 10, h: 10, text: '' });
    if (r.status !== 201) throw new Error(`REST write failed: ${r.status} ${JSON.stringify(r.body)}`);
    times.push(performance.now() - t);
  } }),
]);
const total = editors * (each + 10);
await until(`every editor to hold ${total} objects (have ${peers.map((p) => p.objects().length)})`, () => peers.every((p) => p.objects().length === total), 30_000).catch(async (error) => {
  // Say where it went wrong: a dropped connection, or an edit that never arrived.
  const held = (await api(base, s.viewer_token, 'GET', `/boards/${s.board_id}/objects`)).body.objects.length;
  console.log(`server holds ${held} of ${total}; closed connections: ${peers.filter((p) => p.closeCode).map((p) => `${p.closeCode} holding ${p.objects().length}`).join(', ') || 'none'}; unconfirmed edits: ${peers.reduce((n, p) => n + p.sent - p.acked, 0)}`);
  throw error;
});
const sorted = (o: { id: string }[]) => JSON.stringify([...o].sort((a, b) => (a.id < b.id ? -1 : 1)));
const copies = new Set(peers.map((p) => sorted(p.objects())));
const saved = (await api(base, s.viewer_token, 'GET', `/boards/${s.board_id}/objects`)).body.objects.length;
times.sort((a, b) => a - b);
console.log(`${editors} editors on ${[...instances].join(' and ')}: ${total} edits, ${saved} on the server, ${copies.size === 1 ? 'all copies identical' : `${copies.size} DIFFERENT COPIES`}, ${((performance.now() - start) / 1000).toFixed(1)} s`);
console.log(`REST write: median ${times[times.length >> 1]!.toFixed(0)} ms, p95 ${times[Math.floor(times.length * 0.95)]!.toFixed(0)} ms`);
peers.forEach((p) => p.disconnect());
process.exit(copies.size === 1 && saved === total ? 0 : 1);
