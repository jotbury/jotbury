import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import { guestsEnabled } from '../guests/config.ts';
import {
  GUEST_ROLES,
  GuestRuleError,
  acceptGuestInvite,
  inviteGuest,
  listGuests,
  listMentionCandidates,
  listSharedWithMe,
  removeGuest,
  revokeGuestInvite,
} from '../guests/service.ts';
import { getClientIp } from '../client-ip.ts';

// Guests (the guests design). Every route here is a 404 unless JOTBURY_GUESTS=1.
//
//   GET    /me/shared-pages                    — pages shared with me as a guest, grouped by workspace name
//   POST   /pages/:id/guests                   — share managers: { email, role } (role required, never defaulted)
//   GET    /workspaces/:id/guests              — roster (owner/admin: all; share managers: their pages' guests)
//   DELETE /workspaces/:id/guests/:userId      — owner/admin: remove a guest and every grant at once
//   DELETE /pages/:id/guest-invites/:inviteId  — share managers of the page: withdraw a pending guest invite
//   POST   /guest-invites/accept               — the signed-in invitee accepts a guest invite
//   GET    /pages/:id/mention-candidates       — users who can currently read the page (page-scoped)

const inviteGuestSchema = z.object({
  email: z.string().email().max(320),
  role: z.enum(GUEST_ROLES as unknown as [string, ...string[]]),
});
const acceptSchema = z.object({ token: z.string().min(8).max(200) });

function notFound(reply: FastifyReply) {
  return reply.status(404).send({ error: 'not found' });
}

export function mapGuestRouteError(reply: FastifyReply, e: unknown) {
  if (e instanceof NotFoundError) return notFound(reply);
  if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (e instanceof GuestRuleError) return reply.status(400).send({ error: e.message });
  throw e;
}

export async function guestRoutes(app: FastifyInstance): Promise<void> {
  app.get('/me/shared-pages', { preHandler: [requireAuth] }, async (req, reply) => {
    if (!guestsEnabled()) return notFound(reply);
    return listSharedWithMe(req.userId!);
  });

  app.post('/pages/:id/guests', { preHandler: [requireAuth] }, async (req, reply) => {
    if (!guestsEnabled()) return notFound(reply);
    const { id } = req.params as { id: string };
    const p = inviteGuestSchema.safeParse(req.body);
    if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
    try {
      return await inviteGuest(req.userId!, id, p.data.email, p.data.role as (typeof GUEST_ROLES)[number], {
        ip: getClientIp(req),
        requestId: req.requestId,
      });
    } catch (e) {
      return mapGuestRouteError(reply, e);
    }
  });

  app.get('/workspaces/:id/guests', { preHandler: [requireAuth] }, async (req, reply) => {
    if (!guestsEnabled()) return notFound(reply);
    const { id } = req.params as { id: string };
    try {
      return await listGuests(req.userId!, id);
    } catch (e) {
      return mapGuestRouteError(reply, e);
    }
  });

  app.delete('/workspaces/:id/guests/:userId', { preHandler: [requireAuth] }, async (req, reply) => {
    if (!guestsEnabled()) return notFound(reply);
    const { id, userId } = req.params as { id: string; userId: string };
    try {
      return await removeGuest(req.userId!, id, userId, { ip: getClientIp(req), requestId: req.requestId });
    } catch (e) {
      return mapGuestRouteError(reply, e);
    }
  });

  app.delete('/pages/:id/guest-invites/:inviteId', { preHandler: [requireAuth] }, async (req, reply) => {
    if (!guestsEnabled()) return notFound(reply);
    const { id, inviteId } = req.params as { id: string; inviteId: string };
    try {
      return await revokeGuestInvite(req.userId!, id, inviteId, { ip: getClientIp(req), requestId: req.requestId });
    } catch (e) {
      return mapGuestRouteError(reply, e);
    }
  });

  app.post('/guest-invites/accept', { preHandler: [requireAuth] }, async (req, reply) => {
    if (!guestsEnabled()) return notFound(reply);
    const p = acceptSchema.safeParse(req.body);
    if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
    try {
      return await acceptGuestInvite(req.userId!, p.data.token);
    } catch (e) {
      return mapGuestRouteError(reply, e);
    }
  });

  app.get('/pages/:id/mention-candidates', { preHandler: [requireAuth] }, async (req, reply) => {
    if (!guestsEnabled()) return notFound(reply);
    const { id } = req.params as { id: string };
    try {
      return await listMentionCandidates(req.userId!, id);
    } catch (e) {
      return mapGuestRouteError(reply, e);
    }
  });
}
