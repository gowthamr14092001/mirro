import * as Y from 'yjs';
import { DEFAULT_SIZE, defaultColor } from './model.ts';
import type { BoardObject, CreateObject, PatchObject } from './model.ts';

/**
 * Document layout
 *   objects: Y.Map<id, Y.Map<field, value>>   one nested map per shape, so two people changing
 *                                             different fields of one shape both win
 *     text is a Y.Text, so concurrent typing merges per character
 *   edits:   Y.Map<editId, ServerEdit>        journal of AI edits and restores, used to undo them
 */
export type ObjectMap = Y.Map<unknown>;
export const objectsOf = (doc: Y.Doc): Y.Map<ObjectMap> => doc.getMap('objects');
export const editsOf = (doc: Y.Doc): Y.Map<ServerEdit> => doc.getMap('edits');

export type Fields = Partial<Omit<BoardObject, 'id'>>;

export interface ServerEdit {
  id: string;
  kind: string;
  label: string;
  userId: string;
  at: number;
  undone: boolean;
  created: BoardObject[];
  deleted: BoardObject[];
  changed: { id: string; before: Fields; after: Fields }[];
}

export const newId = (): string => crypto.randomUUID();

export function readObject(id: string, map: ObjectMap): BoardObject {
  const out: Record<string, unknown> = { id };
  map.forEach((value, key) => { out[key] = value instanceof Y.Text ? value.toString() : value; });
  out.text ??= '';
  return out as unknown as BoardObject;
}

export const readObjects = (doc: Y.Doc): BoardObject[] => {
  const out: BoardObject[] = [];
  objectsOf(doc).forEach((map, id) => out.push(readObject(id, map)));
  return out;
};

/** Smallest single splice turning the Y.Text into `next`, so untouched characters keep their identity. */
export function setText(target: Y.Text, next: string): void {
  const prev = target.toString();
  if (prev === next) return;
  let start = 0;
  const max = Math.min(prev.length, next.length);
  while (start < max && prev[start] === next[start]) start++;
  let end = 0;
  while (end < max - start && prev[prev.length - 1 - end] === next[next.length - 1 - end]) end++;
  // Never split a surrogate pair: half an emoji cannot be encoded.
  if (start > 0 && /[\uD800-\uDBFF]/.test(prev[start - 1]!)) start--;
  if (end > 0 && /[\uDC00-\uDFFF]/.test(prev[prev.length - end]!)) end--;
  const removed = prev.length - start - end;
  if (removed) target.delete(start, removed);
  if (next.length - end > start) target.insert(start, next.slice(start, next.length - end));
}

export function insertObject(doc: Y.Doc, input: CreateObject & { createdBy?: string }): string {
  const id = input.id ?? newId();
  const map: ObjectMap = new Y.Map();
  const size = DEFAULT_SIZE[input.type];
  const fields = {
    ...input,
    w: input.w ?? size.w,
    h: input.h ?? size.h,
    color: input.color ?? defaultColor(input.type),
    z: input.z ?? Date.now(),
  };
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'id' || key === 'text' || value === undefined) continue;
    map.set(key, value);
  }
  map.set('text', new Y.Text(input.text ?? ''));
  objectsOf(doc).set(id, map);
  return id;
}

export function patchObject(doc: Y.Doc, id: string, patch: PatchObject | Fields): boolean {
  const map = objectsOf(doc).get(id);
  if (!map) return false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) { map.delete(key); continue; }
    if (key === 'text') {
      const current = map.get('text');
      if (current instanceof Y.Text) setText(current, value as string);
      else map.set('text', new Y.Text(value as string));
    } else if (map.get(key) !== value) map.set(key, value);
  }
  return true;
}

/** Deletes shapes together with connectors bound to them. Returns every id removed. */
export function deleteObjects(doc: Y.Doc, ids: Iterable<string>): string[] {
  const objects = objectsOf(doc);
  const doomed = new Set([...ids].filter((id) => objects.has(id)));
  if (!doomed.size) return [];
  objects.forEach((map, id) => {
    if (map.get('type') !== 'connector') return;
    if (doomed.has(map.get('from') as string) || doomed.has(map.get('to') as string)) doomed.add(id);
  });
  for (const id of doomed) objects.delete(id);
  return [...doomed];
}

export interface EditPlan {
  create?: (CreateObject & { createdBy?: string })[];
  update?: { id: string; patch: PatchObject }[];
  delete?: string[];
}
export interface EditMeta { id: string; kind: string; label: string; userId: string }

const pick = (o: BoardObject, keys: string[]): Fields =>
  Object.fromEntries(keys.map((k) => [k, o[k as keyof BoardObject]])) as Fields;

/**
 * Applies a server-made edit (AI result or version restore) in one transaction and journals
 * what changed. Replaying the same edit id is a no-op, so a retried job cannot land twice.
 */
export function applyServerEdit(doc: Y.Doc, meta: EditMeta, plan: EditPlan, origin?: unknown): ServerEdit {
  const existing = editsOf(doc).get(meta.id);
  if (existing) return existing;
  const edit: ServerEdit = { ...meta, at: Date.now(), undone: false, created: [], deleted: [], changed: [] };
  doc.transact(() => {
    const objects = objectsOf(doc);
    const before = new Map<string, BoardObject>();
    objects.forEach((map, id) => before.set(id, readObject(id, map)));
    for (const id of deleteObjects(doc, plan.delete ?? [])) edit.deleted.push(before.get(id)!);
    for (const { id, patch } of plan.update ?? []) {
      const old = before.get(id);
      if (!old || !patchObject(doc, id, patch)) continue;
      const keys = Object.keys(patch);
      edit.changed.push({ id, before: pick(old, keys), after: pick(readObject(id, objects.get(id)!), keys) });
    }
    for (const item of plan.create ?? []) {
      const id = insertObject(doc, item);
      edit.created.push(readObject(id, objects.get(id)!));
    }
    editsOf(doc).set(meta.id, edit);
    pruneJournal(doc);
  }, origin);
  return edit;
}

const JOURNAL_SIZE = 20;
function pruneJournal(doc: Y.Doc): void {
  const edits = editsOf(doc);
  const old = [...edits.values()].sort((a, b) => b.at - a.at).slice(JOURNAL_SIZE);
  for (const e of old) edits.delete(e.id);
}

/**
 * Undo or redo a journalled edit, from any client, at any later time.
 * A field is only put back if it still holds the value the edit left there, so work people
 * did on top of the edit is kept.
 */
export function toggleServerEdit(doc: Y.Doc, editId: string, origin?: unknown): boolean {
  const edits = editsOf(doc);
  const edit = edits.get(editId);
  if (!edit) return false;
  const undo = !edit.undone;
  const objects = objectsOf(doc);
  doc.transact(() => {
    deleteObjects(doc, (undo ? edit.created : edit.deleted).map((o) => o.id));
    for (const o of undo ? edit.deleted : edit.created) if (!objects.has(o.id)) insertObject(doc, o);
    for (const c of edit.changed) {
      const map = objects.get(c.id);
      if (!map) continue;
      const current = readObject(c.id, map);
      const [have, want] = undo ? [c.after, c.before] : [c.before, c.after];
      const patch: Record<string, unknown> = {};
      for (const key of Object.keys(want) as (keyof Fields)[]) {
        if (current[key] === have[key]) patch[key] = want[key];
      }
      patchObject(doc, c.id, patch as Fields);
    }
    edits.set(editId, { ...edit, undone: undo });
  }, origin);
  return true;
}

/** The plan that turns the current board into `target`: a forward edit, never a history rewrite. */
export function restorePlan(current: BoardObject[], target: BoardObject[]): EditPlan {
  const now = new Map(current.map((o) => [o.id, o]));
  const then = new Map(target.map((o) => [o.id, o]));
  const update: { id: string; patch: Fields }[] = [];
  for (const [id, want] of then) {
    const have = now.get(id);
    if (!have) continue;
    const patch: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(want), ...Object.keys(have)]) as Set<keyof BoardObject>) {
      if (key !== 'id' && want[key] !== have[key]) patch[key] = want[key];
    }
    if (Object.keys(patch).length) update.push({ id, patch: patch as Fields });
  }
  return {
    delete: [...now.keys()].filter((id) => !then.has(id)),
    create: target.filter((o) => !now.has(o.id)),
    update: update as EditPlan['update'],
  };
}
