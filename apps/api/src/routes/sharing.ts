import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import * as sharing from '../workspaces/service.ts';
import { NotFoundError } from '../pages/service.ts';
import { ForbiddenError } from '../workspaces/service.ts';
import { invitePathFor, inviteLinkWithheld, sendInviteMail } from '../members/service.ts';
import { getClientIp } from '../client-ip.ts';

const ROLES = sharing.ROLES;
const roleEnum = z.enum(ROLES);

const inviteSchema = z.object({
  workspaceId: z.string().min(1),
  email: z.string().email(),
  role: roleEnum,
});
const acceptSchema = z.object({ token: z.string().min(8) });

function mapError(reply: FastifyReply, e: unknown, what: string) {
  if (e instanceof NotFoundError) return reply.status(404).send({ error: `${what} not found` });
  if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  throw e;
}

export async function sharingRoutes(app: FastifyInstance): Promise<void> {
  app.post('/invites', { preHandler: [requireAuth] }, async (req, reply) => {
    const p = inviteSchema.safeParse(req.body);
    if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
    try {
      const invite = await sharing.createInvite(
        req.userId!,
        p.data.workspaceId,
        p.data.email,
        p.data.role,
        undefined,
        { ip: getClientIp(req), requestId: req.requestId },
      );
      // The same mail path as the workspace invite route (and so the same per-workspace send cap).
      const mail = await sendInviteMail(req.userId!, invite);
      if (await inviteLinkWithheld(req.userId!)) {
        // The link goes to the invitee's mailbox only (audit WH-04).
        const { token: _token, ...rest } = invite;
        return { ...rest, ...mail, link: null, linkWithheld: true };
      }
      return { ...invite, ...mail, invitePath: invitePathFor(invite.token), linkWithheld: false };
    } catch (e) {
      return mapError(reply, e, 'workspace');
    }
  });

  app.post('/invites/accept', { preHandler: [requireAuth] }, async (req, reply) => {
    const p = acceptSchema.safeParse(req.body);
    if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
    try {
      return await sharing.acceptInvite(req.userId!, p.data.token, {
        ip: getClientIp(req),
        requestId: req.requestId ?? null,
      });
    } catch (e) {
      return mapError(reply, e, 'invite');
    }
  });

  app.get('/workspaces/:id/members', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await sharing.listMembers(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'workspace');
    }
  });

  app.put('/workspaces/:id/members/:memberUserId/role', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, memberUserId } = req.params as { id: string; memberUserId: string };
    const p = z.object({ role: roleEnum }).safeParse(req.body);
    if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
    try {
      return await sharing.updateMemberRole(req.userId!, id, memberUserId, p.data.role, {
        ip: getClientIp(req),
        requestId: req.requestId ?? null,
      });
    } catch (e) {
      return mapError(reply, e, 'member');
    }
  });

  app.delete('/workspaces/:id/members/:memberUserId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, memberUserId } = req.params as { id: string; memberUserId: string };
    try {
      return await sharing.removeMember(req.userId!, id, memberUserId, {
        ip: getClientIp(req),
        requestId: req.requestId ?? null,
      });
    } catch (e) {
      return mapError(reply, e, 'member');
    }
  });
}
