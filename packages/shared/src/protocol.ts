import type { Rect } from './model.ts';

/**
 * Binary websocket frames: varint type, then the payload.
 * SYNC carries the standard y-protocols handshake and updates.
 */
export const MSG = {
  SYNC: 0,
  /** client -> server, first frame: JSON { token } */
  AUTH: 1,
  /** server -> client: JSON { connId, role, user } */
  WELCOME: 2,
  /** both ways: JSON. Up: own cursor state. Down: { [connId]: PresenceState | null } */
  PRESENCE: 3,
  /** server -> client: varint, how many of this connection's updates are now in Postgres */
  ACK: 4,
  /** server -> client: string userId, then an update made by the server on that user's behalf */
  SERVER_EDIT: 5,
  /** server -> client: JSON BoardEvent */
  EVENT: 6,
} as const;

export const CLOSE = { UNAUTHORIZED: 4401, FORBIDDEN: 4403, ACCESS_CHANGED: 4409, MOVE: 4410 } as const;

export interface PresenceUpdate { cursor: { x: number; y: number } | null; selection: string[]; view?: Rect | null }
export interface PresenceState extends PresenceUpdate { userId: string; name: string; color: string }

export interface AiProgress {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  stage: string;
  progress: number;
  error: string | null;
  engine: string | null;
  userId: string;
}

export type BoardEvent =
  | { type: 'comments' }
  | { type: 'versions' }
  | { type: 'board' }
  | { type: 'access' }
  | { type: 'notification'; userId: string }
  | { type: 'ai'; job: AiProgress };

const USER_COLORS = ['#E5484D', '#0B7A75', '#6E56CF', '#C2410C', '#0369A1', '#A21C6B', '#4D7C0F', '#9A6700'];
export const userColor = (userId: string): string => {
  let h = 0;
  for (const c of userId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return USER_COLORS[h % USER_COLORS.length]!;
};
