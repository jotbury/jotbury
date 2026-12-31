import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import * as teamspaces from '../teamspaces/service.ts';
import {
  InvalidMemberError,
  TEAMSPACE_ROLES,
  TeamspaceNotEmptyError,
} from '../teamspaces/service.ts';
import * as pages from '../pages/service.ts';
import { withoutText } from '../pages/page-view.ts';

const tsRoleEnum = z.enum(TEAMSPACE_ROLES);
const visibilityEnum = z.enum(['workspace', 'teamspace', 'private']);

const createTeamspaceSchema = z.object({
  name: z.string().trim().min(1).max(120),
  icon: z.string().max(16).nullable().optional(),
  defaultRole: tsRoleEnum.optional(),
  isDefault: z.boolean().optional(),
});

const updateTeamspaceSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  icon: z.string().max(16).nullable().optional(),
  defaultRole: tsRoleEnum.optional(),
});

const addMemberSchema = z.object({
  userId: z.string().min(1),
  role: tsRoleEnum.optional(),
});

const updateMemberSchema = z.object({
  role: tsRoleEnum,
});

const moveSpaceSchema = z.object({
  visibility: visibilityEnum,
  teamspaceId: z.string().nullable().optional(),
});

const createWorkspacePageSchema = z.object({
  title: z.string().max(500).optional(),
  parentId: z.string().nullable().optional(),
  icon: z.string().max(16).nullable().optional(),
  position: z.string().nullable().optional(),
  teamspaceId: z.string().nullable().optional(),
  visibility: visibilityEnum.optional(),
});

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

function mapError(reply: FastifyReply, e: unknown, what: string) {
  if (e instanceof NotFoundError) return reply.status(404).send({ error: `${what} not found` });
  if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (e instanceof TeamspaceNotEmptyError) return reply.status(409).send({ error: e.message });
  if (e instanceof InvalidMemberError) return reply.status(400).send({ error: e.message });
  throw e;
}

export async function teamspaceRoutes(app: FastifyInstance): Promise<void> {
  app.get('/workspaces/:id/teamspaces', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await teamspaces.listTeamspaces(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'workspace');
    }
  });

  app.post('/workspaces/:id/teamspaces', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = createTeamspaceSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await teamspaces.createTeamspace(req.userId!, id, parsed.data);
    } catch (e) {
      return mapError(reply, e, 'workspace');
    }
  });

  app.patch('/teamspaces/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = updateTeamspaceSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await teamspaces.updateTeamspace(req.userId!, id, parsed.data);
    } catch (e) {
      return mapError(reply, e, 'teamspace');
    }
  });

  app.delete('/teamspaces/:id', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await teamspaces.deleteTeamspace(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'teamspace');
    }
  });

  app.get('/teamspaces/:id/members', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await teamspaces.listTeamspaceMembers(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'teamspace');
    }
  });

  app.post('/teamspaces/:id/members', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = addMemberSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await teamspaces.upsertTeamspaceMember(
        req.userId!,
        id,
        parsed.data.userId,
        parsed.data.role ?? 'editor',
      );
    } catch (e) {
      return mapError(reply, e, 'teamspace');
    }
  });

  app.patch('/teamspaces/:id/members/:userId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, userId } = req.params as { id: string; userId: string };
    const parsed = updateMemberSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await teamspaces.upsertTeamspaceMember(req.userId!, id, userId, parsed.data.role);
    } catch (e) {
      return mapError(reply, e, 'teamspace');
    }
  });

  app.delete('/teamspaces/:id/members/:userId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, userId } = req.params as { id: string; userId: string };
    try {
      return await teamspaces.removeTeamspaceMember(req.userId!, id, userId);
    } catch (e) {
      return mapError(reply, e, 'member');
    }
  });

  app.patch('/pages/:id/move-space', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = moveSpaceSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return await teamspaces.movePageSpace(req.userId!, id, parsed.data);
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  // Create a page inside a workspace with explicit visibility ('workspace' | 'teamspace' | 'private')
  // and optional teamspaceId (complements POST /pages while routes/pages.ts stays untouched).
  app.post('/workspaces/:id/pages', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = createWorkspacePageSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      return withoutText(await pages.createPage(req.userId!, id, parsed.data));
    } catch (e) {
      return mapError(reply, e, 'workspace');
    }
  });
}
