import { useCallback, useSyncExternalStore } from 'react';
import type * as Y from 'yjs';
import { objectsOf, paintOrder, readObject } from '@mirro/shared';
import type { BoardObject, ObjectMap } from '@mirro/shared';

/** A value React can subscribe to. */
export class Signal<T> {
  value: T;
  private subs = new Set<() => void>();
  constructor(value: T) { this.value = value; }
  set(value: T): void { if (value !== this.value) { this.value = value; this.subs.forEach((f) => f()); } }
  subscribe = (f: () => void) => { this.subs.add(f); return () => { this.subs.delete(f); }; };
}
export const useSignal = <T>(s: Signal<T>): T => useSyncExternalStore(s.subscribe, () => s.value);

export interface ObjectStore {
  get(id: string): BoardObject | undefined;
  all(): BoardObject[];
  /** Ids in paint order. The array changes identity only when the order or membership does. */
  order: Signal<string[]>;
  /** Changes on every edit. */
  version: Signal<number>;
  watch(id: string, f: () => void): () => void;
}

/** Plain copies of the Yjs maps, with per-object subscriptions so one moving note re-renders one component. */
export class DocStore implements ObjectStore {
  order = new Signal<string[]>([]);
  version = new Signal(0);
  private items = new Map<string, BoardObject>();
  private watchers = new Map<string, Set<() => void>>();

  constructor(doc: Y.Doc) {
    const objects = objectsOf(doc);
    objects.forEach((map, id) => this.items.set(id, readObject(id, map)));
    this.sort();
    objects.observeDeep((events) => {
      const changed = new Set<string>();
      let reorder = false;
      for (const e of events) {
        if (e.target === (objects as unknown)) { for (const id of (e as Y.YMapEvent<ObjectMap>).keysChanged) changed.add(id as string); reorder = true; }
        else {
          changed.add(e.path[0] as string);
          if (e.path.length === 1 && (e as Y.YMapEvent<unknown>).keysChanged.has('z')) reorder = true;
        }
      }
      for (const id of changed) {
        const map = objects.get(id);
        if (map) this.items.set(id, readObject(id, map)); else this.items.delete(id);
      }
      if (reorder) this.sort();
      for (const id of changed) this.watchers.get(id)?.forEach((f) => f());
      this.version.set(this.version.value + 1);
    });
  }
  private sort(): void { this.order.set([...this.items.values()].sort(paintOrder).map((o) => o.id)); }
  get(id: string) { return this.items.get(id); }
  all() { return [...this.items.values()]; }
  watch(id: string, f: () => void) {
    let set = this.watchers.get(id);
    if (!set) this.watchers.set(id, (set = new Set()));
    set.add(f);
    return () => { set.delete(f); if (!set.size && this.watchers.get(id) === set) this.watchers.delete(id); };
  }
}

/** A frozen board, for previewing an old version. */
export class StaticStore implements ObjectStore {
  order: Signal<string[]>;
  version = new Signal(0);
  private items: Map<string, BoardObject>;
  constructor(objects: BoardObject[]) {
    this.items = new Map(objects.map((o) => [o.id, o]));
    this.order = new Signal([...objects].sort(paintOrder).map((o) => o.id));
  }
  get(id: string) { return this.items.get(id); }
  all() { return [...this.items.values()]; }
  watch() { return () => {}; }
}

const nothing = () => {};
export function useObject(store: ObjectStore, id: string | undefined): BoardObject | undefined {
  const subscribe = useCallback((f: () => void) => (id ? store.watch(id, f) : nothing), [store, id]);
  return useSyncExternalStore(subscribe, () => (id ? store.get(id) : undefined));
}
