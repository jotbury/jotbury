import type { Prisma } from '@prisma/client';

export const ROLES = ['owner', 'admin', 'editor', 'commenter', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const ACTIONS = [
  'content.write',
  'comment.write',
  'share.manage',
  'ai.use',
  'members.manage',
  'owner.grant',
  'workspace.delete',
] as const;
export type Action = (typeof ACTIONS)[number];

// Thrown when a resource is absent OR the caller has no access to it. RLS makes
// foreign rows invisible, so "not found" and "not yours" collapse to one safe
// 404 — this deliberately never leaks that a resource exists elsewhere.
export class NotFoundError extends Error {
  constructor() {
    super('not found');
  }
}

// Thrown when a workspace member lacks the role capability for an action (403).
export class ForbiddenError extends Error {
  constructor() {
    super('forbidden');
  }
}

const ALLOWED_ROLES: Record<Action, ReadonlySet<Role>> = {
  'content.write': new Set<Role>(['owner', 'admin', 'editor']),
  'comment.write': new Set<Role>(['owner', 'admin', 'editor', 'commenter']),
  'share.manage': new Set<Role>(['owner', 'admin', 'editor']),
  'ai.use': new Set<Role>(['owner', 'admin', 'editor']),
  'members.manage': new Set<Role>(['owner', 'admin']),
  'owner.grant': new Set<Role>(['owner']),
  'workspace.delete': new Set<Role>(['owner']),
};

export function can(role: Role | null, action: Action): boolean {
  if (!role) return false;
  return ALLOWED_ROLES[action].has(role);
}

export async function getMemberRole(
  tx: Prisma.TransactionClient,
  userId: string,
  workspaceId: string,
): Promise<Role | null> {
  const m = await tx.workspaceMember.findFirst({
    where: { workspaceId, userId },
    select: { role: true },
  });
  return (m?.role as Role | undefined) ?? null;
}

// Non-members get 404 (never reveal existence); members lacking the capability get 403.
export async function requireRole(
  tx: Prisma.TransactionClient,
  userId: string,
  workspaceId: string,
  action: Action,
): Promise<Role> {
  const role = await getMemberRole(tx, userId, workspaceId);
  if (!role) throw new NotFoundError();
  if (!can(role, action)) throw new ForbiddenError();
  return role;
}

// Resolve a page under RLS (404 if invisible) and enforce the workspace role capability.
export async function requirePageAction(
  tx: Prisma.TransactionClient,
  userId: string,
  pageId: string,
  action: Action,
): Promise<{ id: string; workspaceId: string; role: Role }> {
  const page = await tx.page.findFirst({
    where: { id: pageId },
    select: { id: true, workspaceId: true },
  });
  if (!page) throw new NotFoundError();
  const role = await requireRole(tx, userId, page.workspaceId, action);
  return { id: page.id, workspaceId: page.workspaceId, role };
}
