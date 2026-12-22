import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { arrange, insertObject, patchObject, readObjects, scaleInto, snap, voteKey, votesOf } from './index.ts';

const box = (id: string, x: number, y: number, w = 100, h = 100) => ({ id, x, y, w, h });

it('snaps to the nearest line and leaves distant boxes alone', () => {
  const r = snap(box('a', 203, 300), [box('b', 200, 0), box('c', 1000, 1000)], 6);
  expect(r).toMatchObject({ dx: -3, dy: 0 });
  expect(r.guides[0]).toEqual({ axis: 'x', at: 200, from: 0, to: 400 });
  expect(snap(box('a', 420, 420), [box('b', 0, 0)], 6)).toEqual({ dx: 0, dy: 0, guides: [] });
});
it('scales a group into a new box, never below the minimum size', () => {
  const items = [box('a', 0, 0), box('b', 200, 0)];
  expect(scaleInto(items, { x: 0, y: 0, w: 300, h: 100 }, { x: 0, y: 0, w: 600, h: 200 })[1]).toEqual({ id: 'b', patch: { x: 400, y: 0, w: 200, h: 200 } });
  expect(scaleInto(items, { x: 0, y: 0, w: 300, h: 100 }, { x: 0, y: 0, w: 30, h: 10 })[0]!.patch).toMatchObject({ w: 24, h: 24 });
});
it('aligns and spreads evenly', () => {
  const items = [box('a', 0, 0), box('b', 120, 30), box('c', 500, 60)];
  expect(arrange(items, 'top').every((m) => m.patch.y === 0)).toBe(true);
  expect(arrange(items, 'across').map((m) => m.patch.x)).toEqual([0, 250, 500]);
});
it('keeps every vote cast at the same time', () => {
  const a = new Y.Doc(), b = new Y.Doc();
  insertObject(a, { id: 'n', type: 'sticky', x: 0, y: 0, text: '' });
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  patchObject(a, 'n', { [voteKey('ann')]: true });
  patchObject(b, 'n', { [voteKey('bo')]: true });
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  expect(votesOf(readObjects(a)[0]!)).toBe(2);
  patchObject(a, 'n', { [voteKey('ann')]: undefined });
  expect(votesOf(readObjects(a)[0]!)).toBe(1);
});
