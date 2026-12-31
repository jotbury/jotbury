import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import * as access from '../sharing/access.ts';
import { NotFoundError } from '../pages/service.ts';
import { ForbiddenError } from '../permissions.ts';
import { GuestRuleError } from '../guests/service.ts';
import { getClientIp } from '../client-ip.ts';

// Jotbury — page access management (backlog 6): per-page grants for workspace
// members and share-link settings (expiry, indexing). Backend only.
//
//   GET    /pages/:id/access               — anyone who can read the page; link
//                                            and grants only for share managers
//   PUT    /pages/:id/access/grants        — upsert a grant (share.manage + page write)
//   DELETE /pages/:id/access/grants/:userId — remove a grant
//   PATCH  /pages/:id/share                — update the existing share row
//
// 404 for pages the caller cannot read, 403 for readers without share.manage,
// 400 for business-rule rejections (non-member grantee, self-grant, downgrade).

const grantRoleEnum = z.enum(['viewer', 'commenter', 'editor']);
const grantSchema = z.object({
  userId: z.string().uuid(),
  role: grantRoleEnum,
});
const sharePatchSchema = z.object({
  permission: z.enum(['view', 'edit']).optional(),
  // Strict ISO-8601 WITH an offset (or null to clear). Naive datetimes fail
  // closed at validation.
  expiresAt: z.union([z.string().datetime({ offset: true }), z.null()]).optional(),
  allowIndexing: z.boolean().optional(),
});

const MAX_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;

function badInput(reply: FastifyReply, message: string, issues?: z.ZodIssue[]) {
  return reply.status(400).send(issues ? { error: 'invalid input', issues } : { error: message });
}
function notFound(reply: FastifyReply, what: string) {
  return reply.status(404).send({ error: `${what} not found` });
}
function mapError(reply: FastifyReply, e: unknown, what: string) {
  if (e instanceof NotFoundError) return notFound(reply, what);
  if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
  if (e instanceof access.BadInputError) return badInput(reply, e.message);
  // An existing guest's grant goes through the guest rules (database page, clean document, role): a 400.
  if (e instanceof GuestRuleError) return badInput(reply, e.message);
  throw e;
}

export async function pageAccessRoutes(app: FastifyInstance): Promise<void> {
  app.get('/pages/:id/access', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await access.getPageAccess(req.userId!, id);
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  app.put('/pages/:id/access/grants', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = grantSchema.safeParse(req.body ?? {});
    if (!p.success) return badInput(reply, 'invalid input', p.error.issues);
    try {
      const r = await access.setPageGrant(req.userId!, id, p.data.userId, p.data.role, {
        ip: getClientIp(req),
        requestId: req.requestId ?? null,
      });
      return { ok: true, ...r };
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  app.delete('/pages/:id/access/grants/:userId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id, userId } = req.params as { id: string; userId: string };
    const u = z.string().uuid().safeParse(userId);
    if (!u.success) return badInput(reply, 'invalid input', u.error.issues);
    try {
      return await access.removePageGrant(req.userId!, id, u.data, {
        ip: getClientIp(req),
        requestId: req.requestId ?? null,
      });
    } catch (e) {
      return mapError(reply, e, 'page');
    }
  });

  app.patch('/pages/:id/share', { preHandler: [requireAuth] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = sharePatchSchema.safeParse(req.body ?? {});
    if (!p.success) return badInput(reply, 'invalid input', p.error.issues);
    let expiresAt: Date | null | undefined;
    if (p.data.expiresAt !== undefined) {
      if (p.data.expiresAt === null) {
        expiresAt = null;
      } else {
        const d = new Date(p.data.expiresAt);
        if (Number.isNaN(d.getTime())) return badInput(reply, 'expiresAt is not a valid ISO-8601 date');
        if (d.getTime() > Date.now() + MAX_EXPIRY_MS) {
          return badInput(reply, 'expiresAt cannot be more than 365 days in the future');
        }
        expiresAt = d;
      }
    }
    try {
      return await access.updateShareSettings(
        req.userId!,
        id,
        {
          ...(p.data.permission !== undefined ? { permission: p.data.permission } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          ...(p.data.allowIndexing !== undefined ? { allowIndexing: p.data.allowIndexing } : {}),
        },
        { ip: getClientIp(req), requestId: req.requestId },
      );
    } catch (e) {
      return mapError(reply, e, 'share');
    }
  });
}
