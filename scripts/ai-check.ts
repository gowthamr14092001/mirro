/**
 * npm run ai:check: asks the real model for all four facilitator results once and checks them.
 * Needs ANTHROPIC_API_KEY in .env, and spends a little on it. The other tests never call the model.
 */
import type { BoardObject } from '../packages/shared/src/index.ts';
import '../packages/server-kit/src/config.ts';
import { claudeEngine } from '../apps/worker/src/claude.ts';

if (!process.env.ANTHROPIC_API_KEY) { console.error('Put ANTHROPIC_API_KEY in .env first.'); process.exit(1); }

const note = (id: string, text: string, i: number): BoardObject => ({ id, type: 'sticky', x: i * 200, y: 0, w: 160, h: 160, text });
const groups = {
  speed: ['Deploys take 40 minutes', 'CI is painfully slow', 'Waiting on builds all day'],
  people: ['Pairing on the outage helped', 'Onboarding buddy was great', 'Team lunch was fun'],
  alerts: ['Two alerts fired and nobody saw them', 'Pager is too noisy', 'Alert routing is broken. @Sam to fix it by Friday'],
};
const notes = Object.entries(groups).flatMap(([g, texts]) => texts.map((t, i) => note(`${g}-${i}`, t, i)));
const box = (id: string, text: string, i: number): BoardObject => ({ ...note(id, text, i), type: 'rect' });
const design: BoardObject[] = [
  box('web', 'Web app', 0), box('api', 'API (one server)', 1), box('db', 'Postgres (one server)', 2),
  { id: 'c1', type: 'connector', x: 0, y: 0, w: 1, h: 1, text: '', from: 'web', to: 'api' },
  { id: 'c2', type: 'connector', x: 0, y: 0, w: 1, h: 1, text: '', from: 'api', to: 'db' },
];

const engine = claudeEngine();
let failed = false;
const check = async <T>(name: string, run: () => Promise<T>, problem: (r: T) => string | false) => {
  const start = Date.now();
  try {
    const result = await run();
    const wrong = problem(result);
    failed ||= !!wrong;
    console.log(`\n${wrong ? `FAILED (${wrong})` : 'ok'}: ${name}, ${((Date.now() - start) / 1000).toFixed(1)} s\n${JSON.stringify(result, null, 2)}`);
  } catch (error) {
    failed = true;
    console.log(`\nFAILED: ${name}\n${String(error)}`);
  }
};

await Promise.all([
  check('cluster', () => engine.cluster(notes), (t) =>
    t.length < 2 ? 'fewer than two themes' : new Set(t.flatMap((x) => x.ids)).size !== notes.length && 'some notes were left out'),
  check('diagram', () => engine.diagram('Draw the architecture of a URL shortener'), (d) => {
    const ids = new Set(d.nodes.map((n) => n.id));
    return d.nodes.length < 4 ? 'too few parts' : d.edges.some((e) => !ids.has(e.from) || !ids.has(e.to)) && 'an arrow points at nothing';
  }),
  check('summary', () => engine.summary(notes), (s) =>
    !s.points.length ? 'no points' : !s.actions.some((a) => /sam/i.test(a.owner)) && 'missed the action for Sam'),
  check('critique', () => engine.critique(design), (i) =>
    !i.length ? 'no issues' : !i.some((x) => x.objectId) && 'no issue points at a shape'),
]);
process.exit(failed ? 1 : 0);
