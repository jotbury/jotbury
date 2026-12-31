import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth, withIdentity } from '../middleware/auth.ts';
import * as workspaces from '../workspaces/service.ts';
import { NotFoundError } from '../pages/service.ts';
import { ForbiddenError } from '../permissions.ts';
import { BadRequestError } from '../pages/tools.ts';
import { getClientIp } from '../client-ip.ts';

// Workspace-scope routes. Every handler runs its queries through withIdentity, so
// RLS filters rows to the caller's workspaces. A valid token for one user cannot
// surface another user's workspaces.
export async function workspaceRoutes(app: FastifyInstance): Promise<void> {
  app.get('/workspaces', { preHandler: [requireAuth] }, async (req) => {
    const rows = await withIdentity(req.userId!, (tx) =>
      tx.$queryRawUnsafe<{ id: string; name: string; slug: string; icon: string | null; role: string; member_count: number }[]>(
        `SELECT w.id, w.name, w.slug, w.icon, m.role::text AS role,
                (SELECT count(*)::int FROM workspace_members m2
                  WHERE m2.workspace_id = w.id) AS member_count
           FROM workspaces w
           JOIN workspace_members m
             ON m.workspace_id = w.id AND m.user_id = $1
          ORDER BY w.created_at`,
        req.userId!,
      ),
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      icon: r.icon,
      role: r.role,
      memberCount: r.member_count,
    }));
  });

  // Stream S3: rename the workspace and/or set its emoji icon (owner/admin).
  const updateWorkspaceSchema = z.object({
    name: z.string().min(1).max(100).optional(),
    icon: z.string().max(32).nullable().optional(),
  });

  app.patch('/workspaces/:id', { preHandler: [requireAuth] }, async (req, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const p = updateWorkspaceSchema.safeParse(req.body);
    if (!p.success) {
      return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
    }
    try {
      return await workspaces.updateWorkspace(req.userId!, id, p.data, {
        ip: getClientIp(req),
        requestId: req.requestId ?? null,
      });
    } catch (e) {
      if (e instanceof NotFoundError) return reply.status(404).send({ error: 'workspace not found' });
      if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
      if (e instanceof BadRequestError) return reply.status(400).send({ error: e.message });
      throw e;
    }
  });
}
