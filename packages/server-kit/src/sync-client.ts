import type { BoardObject, CreateObject, EditMeta, EditPlan, PatchObject } from '@mirro/shared';
import { config } from './config.ts';

/** How the API and the worker write to a board: always through a sync server's live document. */
export class SyncError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** One board always goes to one instance first, so a REST read sees the REST write before it. */
function instancesFor(boardId: string): string[] {
  let h = 0;
  for (const c of boardId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const i = h % config.syncUrls.length;
  return [...config.syncUrls.slice(i), ...config.syncUrls.slice(0, i)];
}

async function call<T>(boardId: string, path: string, body?: unknown): Promise<T> {
  let failure: unknown;
  for (const base of instancesFor(boardId)) {
    let res: Response;
    try {
      res = await fetch(`${base}/internal/boards/${boardId}/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'x-internal-secret': config.internalSecret, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      failure = error;
      // Only a refused connection proves the write did not happen, so only then try elsewhere.
      if ((error as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED') continue;
      break;
    }
    if (res.ok && res.headers.get('content-type') === 'application/octet-stream') return Buffer.from(await res.arrayBuffer()) as T;
    const data = await res.json().catch(() => ({})) as T & { error?: string };
    if (!res.ok) throw new SyncError(res.status, data.error ?? 'Sync server error');
    return data;
  }
  throw new SyncError(503, `Sync server unavailable: ${failure instanceof Error ? failure.message : 'unknown'}`);
}

export const syncClient = {
  objects: async (boardId: string) => (await call<{ objects: BoardObject[] }>(boardId, 'objects')).objects,
  /** The whole document, as a Yjs update. */
  state: (boardId: string) => call<Buffer>(boardId, 'state'),
  create: (boardId: string, items: (CreateObject & { createdBy: string })[]) =>
    call<{ ids: string[] }>(boardId, 'create', { items }),
  patch: (boardId: string, id: string, patch: PatchObject) =>
    call<{ object: BoardObject }>(boardId, 'patch', { id, patch }),
  remove: (boardId: string, ids: string[]) => call<{ ids: string[] }>(boardId, 'delete', { ids }),
  edit: (boardId: string, meta: EditMeta, plan: EditPlan) => call<{ ok: true }>(boardId, 'edit', { meta, plan }),
  restore: (boardId: string, meta: EditMeta, objects: BoardObject[]) =>
    call<{ ok: true }>(boardId, 'restore', { meta, objects }),
};
