const early = new Map<string, Promise<Uint8Array | null>>();
/** The board's document over plain HTTP. Asked for as soon as the page runs, so it is usually here before the websocket. */
export function boardState(id: string): Promise<Uint8Array | null> {
  let state = early.get(id);
  if (!state) {
    state = fetch(`/api/boards/${id}/state`, { headers: { authorization: `Bearer ${getToken()}` } })
      .then(async (r) => (r.ok ? new Uint8Array(await r.arrayBuffer()) : null)).catch(() => null);
    early.set(id, state);
  }
  return state;
}

let lastInput = Date.now();
for (const e of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'visibilitychange']) addEventListener(e, () => { lastInput = Date.now(); }, { capture: true, passive: true });
/** How long nobody has touched this tab. */
export const idleMs = (): number => Date.now() - lastInput;

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** A token opened from a link belongs to this tab only, so several people can be signed in side by side. */
const KEY = 'mirro:token';
export const getToken = (): string | null => sessionStorage.getItem(KEY) ?? localStorage.getItem(KEY);
export const setToken = (token: string, tabOnly = false): void => (tabOnly ? sessionStorage : localStorage).setItem(KEY, token);
export const signOut = (): void => { sessionStorage.removeItem(KEY); localStorage.removeItem(KEY); location.assign('/login'); };

export function tokenUser(): string | null {
  try {
    const part = getToken()!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part)).sub;
  } catch { return null; }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getToken();
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'You are offline. Check your connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'Something went wrong. Try again.');
  return data as T;
}

export const message = (error: unknown): string => (error instanceof Error ? error.message : 'Something went wrong. Try again.');

export function ago(date: string | number): string {
  const s = (Date.now() - new Date(date).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(date).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
