import type { FastifyRequest } from 'fastify';
import { atLeast } from '@mirro/shared';
import type { BoardEvent, Role } from '@mirro/shared';
import { boardRole, isUuid, row, verifyToken } from '@mirro/server-kit';
import type { Bus } from '@mirro/server-kit';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export interface User { id: string; name: string; email: string }

export async function requireUser(req: FastifyRequest): Promise<User> {
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const id = token && (await verifyToken(token));
  const user = id && (await row('select id, name, email from users where id = $1', [id]));
  if (!user) throw new HttpError(401, 'Sign in to continue');
  return user as User;
}

const ACTION: Record<Role, string> = { viewer: 'view', commenter: 'comment on', editor: 'edit', owner: 'manage' };

/** Every board route starts here. No access reads as 404, so board ids cannot be probed. */
export async function requireBoard(req: FastifyRequest, needed: Role): Promise<{ user: User; boardId: string; role: Role }> {
  const user = await requireUser(req);
  const boardId = (req.params as { boardId: string }).boardId;
  const role = await boardRole(user.id, boardId);
  if (!role) throw new HttpError(404, 'Board not found');
  if (!atLeast(role, needed)) throw new HttpError(403, `Your role (${role}) cannot ${ACTION[needed]} this board`);
  return { user, boardId, role };
}

export async function requireWorkspace(req: FastifyRequest, needed: Role): Promise<{ user: User; workspaceId: string; role: Role }> {
  const user = await requireUser(req);
  const workspaceId = (req.params as { workspaceId: string }).workspaceId;
  const found = isUuid(workspaceId)
    && (await row('select role from workspace_members where workspace_id = $1 and user_id = $2', [workspaceId, user.id]));
  if (!found) throw new HttpError(404, 'Workspace not found');
  if (!atLeast(found.role, needed)) throw new HttpError(403, `Your role (${found.role}) cannot do this in the workspace`);
  return { user, workspaceId, role: found.role };
}

/** Tells everyone on the board that something outside the document changed. Losing one is harmless. */
export const announce = (bus: Bus, boardId: string, event: BoardEvent): void =>
  void bus.publish(`board:${boardId}`, { event }).catch(() => {});
