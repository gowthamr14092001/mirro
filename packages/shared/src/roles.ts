export const ROLES = ['viewer', 'commenter', 'editor', 'owner'] as const;
export type Role = (typeof ROLES)[number];

export const roleRank = (role: Role): number => ROLES.indexOf(role);
export const atLeast = (role: Role | null | undefined, needed: Role): boolean =>
  !!role && roleRank(role) >= roleRank(needed);
