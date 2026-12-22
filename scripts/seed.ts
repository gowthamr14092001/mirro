import { COLORS, templateObjects } from '../packages/shared/src/index.ts';

/** Creates the public demo accounts and a demo board. Safe to run again. BASE_URL picks the deployment. */
const base = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const password = 'mirro-demo-2026';
const call = async (method: string, path: string, token?: string, body?: unknown): Promise<any> => {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body ?? {}), ...(method === 'GET' && { body: undefined }) });
  const data = await res.json() as any;
  if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${data.error}`), { status: res.status });
  return data;
};
const roles = ['owner', 'editor', 'commenter', 'viewer'] as const;
const tokens: Record<string, string> = {};
for (const role of roles) {
  const login = { email: `${role}@demo.mirro.app`, password };
  const session = await call('POST', '/auth/signup', undefined, { ...login, name: `Demo ${role}` })
    .catch((e) => { if (e.status === 409) return call('POST', '/auth/login', undefined, login); throw e; });
  tokens[role] = session.token;
}
const { workspaces, boards } = await call('GET', '/workspaces', tokens.owner);
const workspace = workspaces[0].id;
for (const role of roles.slice(1)) await call('PUT', `/workspaces/${workspace}/members`, tokens.owner, { email: `${role}@demo.mirro.app`, role });
if (!boards.length) {
  const board = await call('POST', `/workspaces/${workspace}/boards`, tokens.owner, { name: 'Sprint 12 retro' });
  const notes: [number, string][] = [
    [0, 'Pairing on the outage got us back in 20 minutes'], [0, 'New dashboards made the root cause obvious'], [0, 'Design reviews happened before the code'],
    [1, 'Deploys take 40 minutes'], [1, 'Two alerts fired and nobody saw them'], [1, 'Flaky tests hid a real failure'],
    [2, 'Split the deploy pipeline per service @Priya'], [2, 'Route pager alerts to one channel @Sam'], [2, 'Quarantine flaky tests this week'],
  ];
  const frames = templateObjects('retro').filter((o) => o.type === 'frame');
  const colors = [COLORS.mint, COLORS.coral, COLORS.sky];
  await call('POST', `/boards/${board.id}/objects/batch`, tokens.owner, {
    objects: [...frames, ...notes.map(([c, text], i) => ({ type: 'sticky', x: c * 480 + 28 + (i % 3 % 2) * 200, y: 72 + Math.floor((i % 3) / 2) * 200, color: colors[c], text }))],
  });
}
console.log(`Demo ready on ${base}. Sign in as ${roles.map((r) => `${r}@demo.mirro.app`).join(', ')} with password ${password}`);
