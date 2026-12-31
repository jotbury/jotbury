import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError, ROLES } from '../permissions.ts';
import * as workspaces from '../workspaces/service.ts';
import * as members from '../members/service.ts';
import * as inviteNotifications from '../members/invite-notifications.ts';
import { getClientIp } from '../client-ip.ts';
import { byNetwork, byPerson, oneLimit } from '../rate-limit.ts';
import { mapGuestRouteError } from './guests.ts';

const roleEnum = z.enum(ROLES);

const updateRoleSchema = z.object({
  role: roleEnum,
});

const createWorkspaceInviteSchema = z.object({
  email: z.string().email(),
  name: z.string().trim().max(200).optional(),
  role: roleEnum.optional(),
  kind: z.enum(['workspace', 'account']).optional(),
});

function validTokenShape(token: string): boolean {
  return token.length >= 8 && token.length <= 200;
}

function mapError(reply: FastifyReply, e: unknown, what: string) {
  if (e instanceof NotFoundError) return reply.status(404).send({ error: `${what} not found` });
  if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  throw e;
}

export async function memberRoutes(app: FastifyInstance): Promise<void> {
  // PATCH /workspaces/:id/members/:userId — role change (owner/admin per permissions.ts).
  app.patch('/workspaces/:id/members/:userId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, userId } = req.params as { id: string; userId: string };
    const parsed = updateRoleSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
    try {
      return await workspaces.updateMemberRole(req.userId!, id, userId, parsed.data.role, {
        ip: getClientIp(req),
        requestId: req.requestId,
      });
    } catch (e) {
      return mapError(reply, e, 'member');
    }
  });

  // POST /workspaces/:id/leave — leave a workspace (refused for sole owner).
  app.post('/workspaces/:id/leave', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await workspaces.leaveWorkspace(req.userId!, id, {
        ip: getClientIp(req),
        requestId: req.requestId,
      });
    } catch (e) {
      return mapError(reply, e, 'workspace');
    }
  });

  // GET /workspaces/:id/invites — list pending invites (admin/owner only).
  app.get('/workspaces/:id/invites', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await members.listPendingInvites(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'workspace');
    }
  });

  // POST /workspaces/:id/invites — create an invite with optional invitee name and send mail.
  app.post('/workspaces/:id/invites', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = createWorkspaceInviteSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
    const kind = parsed.data.kind ?? 'workspace';
    if (kind === 'workspace' && !parsed.data.role) {
      return reply.status(400).send({ error: 'invalid input', issues: [] });
    }
    try {
      const invite = await workspaces.createInvite(
        req.userId!,
        id,
        parsed.data.email,
        parsed.data.role ?? 'editor',
        parsed.data.name,
        { ip: getClientIp(req), requestId: req.requestId ?? null },
        kind,
      );
      const mail = await members.sendInviteMail(req.userId!, invite);
      if (await members.inviteLinkWithheld(req.userId!)) {
        // The link goes to the invitee's mailbox only (audit WH-04).
        const { token: _token, ...rest } = invite;
        return { ...rest, ...mail, link: null, invitePath: null, linkWithheld: true };
      }
      return {
        ...invite,
        ...mail,
        invitePath: members.invitePathFor(invite.token),
        linkWithheld: false,
      };
    } catch (e) {
      if (e instanceof workspaces.AccountAlreadyExistsError) {
        return reply.status(409).send({ error: e.message });
      }
      return mapError(reply, e, 'workspace');
    }
  });

  // DELETE /workspaces/:id/invites/:inviteId — revoke a pending invite.
  app.delete('/workspaces/:id/invites/:inviteId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, inviteId } = req.params as { id: string; inviteId: string };
    try {
      return await members.revokeInvite(req.userId!, id, inviteId);
    } catch (e) {
      return mapError(reply, e, 'invite');
    }
  });

  // POST /workspaces/:id/invites/:inviteId/resend — resend a pending invite email.
  app.post('/workspaces/:id/invites/:inviteId/resend', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, inviteId } = req.params as { id: string; inviteId: string };
    try {
      return await members.resendInvite(req.userId!, id, inviteId);
    } catch (e) {
      return mapError(reply, e, 'invite');
    }
  });

  // GET /invites/:token/for-me — signed in: is this live invite for MY account? { match } only, never the email.
  app.get('/invites/:token/for-me', { ...oneLimit(app, 'GET /invites/:token/for-me', [30, byNetwork]), preHandler: [requireAuth] }, async (req, reply) => {
    const { token } = req.params as { token: string };
    if (!validTokenShape(token)) return reply.status(404).send({ error: 'invite not found' });
    try {
      return await inviteNotifications.inviteForMe(req.userId!, token);
    } catch (e) {
      return mapError(reply, e, 'invite');
    }
  });

  // POST /notifications/:id/accept and /decline — the caller's own invite notification (gap 9). Any other id, the
  // caller's or another account's, gets the same 404.
  app.post('/notifications/:id/accept', { ...oneLimit(app, 'POST /notifications/:id/accept', [30, byPerson]), preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await inviteNotifications.acceptInviteNotification(req.userId!, id, {
        ip: getClientIp(req),
        requestId: req.requestId,
      });
    } catch (e) {
      return mapGuestRouteError(reply, e);
    }
  });

  app.post('/notifications/:id/decline', { ...oneLimit(app, 'POST /notifications/:id/decline', [30, byPerson]), preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await inviteNotifications.declineInviteNotification(req.userId!, id, {
        ip: getClientIp(req),
        requestId: req.requestId,
      });
    } catch (e) {
      return mapGuestRouteError(reply, e);
    }
  });

  // GET /invites/:token/preview — anonymous, rate limited, anti-enumeration 404.
  app.get('/invites/:token/preview', oneLimit(app, 'GET /invites/:token/preview', [30, byNetwork]), async (req, reply) => {
    const { token } = req.params as { token: string };
    if (!token || token.length < 8 || token.length > 200) {
      return reply.status(404).send({ error: 'invite not found' });
    }
    try {
      return await members.previewInvite(token);
    } catch (e) {
      if (e instanceof NotFoundError) {
        return reply.status(404).send({ error: 'invite not found' });
      }
      throw e;
    }
  });
}
