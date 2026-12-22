import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  applyServerEdit, clusterPlan, createObjectSchema, deleteObjects, diagramPlan, insertObject, intersects, normaliseThemes,
  objectsOf, patchObject, readObjects, restorePlan, summaryPlan, toSvg, toggleServerEdit,
} from './index.ts';
import type { BoardObject } from './index.ts';

const sync = (a: Y.Doc, b: Y.Doc) => {
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
};
const one = (doc: Y.Doc, id: string) => readObjects(doc).find((o) => o.id === id)!;
const meta = { id: 'e1', kind: 'cluster', label: 'Clustered', userId: 'u' };

describe('conflicts', () => {
  const pair = () => {
    const a = new Y.Doc(), b = new Y.Doc();
    insertObject(a, { id: 'n', type: 'sticky', x: 0, y: 0, text: 'hello world' });
    sync(a, b);
    return [a, b] as const;
  };
  it('keeps both sides when different fields change', () => {
    const [a, b] = pair();
    patchObject(a, 'n', { x: 50 });
    patchObject(b, 'n', { w: 300, color: '#A9E5C5' });
    sync(a, b);
    expect(one(a, 'n')).toMatchObject({ x: 50, w: 300, color: '#A9E5C5' });
    expect(readObjects(a)).toEqual(readObjects(b));
  });
  it('merges typing in the same note', () => {
    const [a, b] = pair();
    patchObject(a, 'n', { text: 'hello brave world' });
    patchObject(b, 'n', { text: 'hello world!' });
    sync(a, b);
    expect(one(a, 'n').text).toBe('hello brave world!');
    expect(one(b, 'n').text).toBe('hello brave world!');
  });
  it('converges when both move the same note', () => {
    const [a, b] = pair();
    patchObject(a, 'n', { x: 1, y: 1 });
    patchObject(b, 'n', { x: 2, y: 2 });
    sync(a, b);
    const { x, y } = one(a, 'n');
    expect(x).toBe(y);
    expect(readObjects(a)).toEqual(readObjects(b));
  });
  it('does not break emoji when diffing text', () => {
    const [a] = pair();
    patchObject(a, 'n', { text: 'ok 😀' });
    patchObject(a, 'n', { text: 'ok 😁' });
    const c = new Y.Doc();
    Y.applyUpdate(c, Y.encodeStateAsUpdate(a));
    expect(one(c, 'n').text).toBe('ok 😁');
  });
});

describe('server edits', () => {
  const board = () => {
    const doc = new Y.Doc();
    for (let i = 0; i < 6; i++) insertObject(doc, { id: `n${i}`, type: 'sticky', x: i * 200, y: 0, text: `note ${i}`, z: i });
    return doc;
  };
  it('is undone by another client, keeping work done on top', () => {
    const doc = board(), other = new Y.Doc();
    const before = readObjects(doc);
    applyServerEdit(doc, meta, clusterPlan(before, [{ label: 'A', ids: ['n0', 'n1', 'n2'] }, { label: 'B', ids: ['n3', 'n4', 'n5'] }]));
    sync(doc, other);
    expect(readObjects(other).filter((o) => o.type === 'frame')).toHaveLength(2);
    patchObject(other, 'n0', { x: 9999 });
    toggleServerEdit(other, 'e1');
    sync(doc, other);
    const after = readObjects(doc);
    expect(after.filter((o) => o.type === 'frame')).toHaveLength(0);
    expect(one(doc, 'n0').x).toBe(9999);
    for (const o of before.slice(1)) expect(one(doc, o.id)).toEqual(o);
    toggleServerEdit(doc, 'e1');
    expect(readObjects(doc).filter((o) => o.type === 'frame')).toHaveLength(2);
  });
  it('applies a retried edit once', () => {
    const doc = board();
    const plan = { create: [{ type: 'rect' as const, x: 0, y: 0, text: '' }] };
    applyServerEdit(doc, meta, plan);
    applyServerEdit(doc, meta, plan);
    expect(objectsOf(doc).size).toBe(7);
  });
  it('restores an old version as a forward edit that can itself be undone', () => {
    const doc = board();
    const old = readObjects(doc);
    deleteObjects(doc, ['n0']);
    patchObject(doc, 'n1', { text: 'changed' });
    insertObject(doc, { id: 'new', type: 'rect', x: 0, y: 0, text: '' });
    const changed = readObjects(doc);
    applyServerEdit(doc, { ...meta, kind: 'restore' }, restorePlan(changed, old));
    const byId = (l: BoardObject[]) => [...l].sort((p, q) => p.id.localeCompare(q.id));
    expect(byId(readObjects(doc))).toEqual(byId(old));
    toggleServerEdit(doc, 'e1');
    expect(byId(readObjects(doc))).toEqual(byId(changed));
  });
});

describe('layout', () => {
  it('puts every note in exactly one theme', () => {
    expect(normaliseThemes([{ label: 'A', ids: ['1', '1', 'ghost'] }, { label: 'B', ids: ['1', '2'] }], ['1', '2', '3']))
      .toEqual([{ label: 'A', ids: ['1'] }, { label: 'B', ids: ['2'] }, { label: 'Other', ids: ['3'] }]);
  });
  it('places diagrams and summaries clear of existing work, with bound connectors', () => {
    const wall: BoardObject = { id: 'w', type: 'rect', x: -500, y: -500, w: 1000, h: 1000, text: '' };
    const d = diagramPlan([wall], {
      title: 'T', nodes: [{ id: 'a', label: 'Client', kind: 'actor' }, { id: 'b', label: 'API', kind: 'service' }],
      edges: [{ from: 'a', to: 'b', label: 'HTTP' }, { from: 'a', to: 'missing', label: '' }],
    }, { x: 0, y: 0 }).create!;
    const link = d.filter((o) => o.type === 'connector');
    expect(link).toHaveLength(1);
    expect(d.map((o) => o.id)).toEqual(expect.arrayContaining([link[0]!.from, link[0]!.to]));
    const s = summaryPlan([wall], { title: 'S', points: ['p'], actions: [{ task: 't', owner: '' }] }, { x: 0, y: 0 }).create!;
    for (const o of [...d, ...s]) if (o.type !== 'connector') expect(intersects(o as BoardObject, wall)).toBe(false);
  });
});

it('escapes text in exported SVG', () => {
  const { svg } = toSvg([{ id: '1', type: 'sticky', x: 0, y: 0, w: 200, h: 200, text: '<script>&' }]);
  expect(svg).toContain('&lt;script&gt;&amp;');
});
it('rejects bad sizes but allows a connector pointing left', () => {
  expect(createObjectSchema.safeParse({ type: 'rect', w: -5, h: 5 }).success).toBe(false);
  expect(createObjectSchema.safeParse({ type: 'connector', w: -5, h: 0 }).success).toBe(true);
});
