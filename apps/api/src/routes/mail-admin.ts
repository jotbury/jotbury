import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AUDIT_ACTIONS, audit, emailDomain } from '../audit.ts';
import { getClientIp } from '../client-ip.ts';
import { explainMailFailure } from '../mail/diagnose.ts';
import {
  MailInputError,
  getMailStatus,
  sendMail,
  validateRecipientEmail,
} from '../mail/mailer.ts';
import { TEMPLATES, renderTest, type TemplateId } from '../mail/templates.ts';
import { requireAuth, withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, can, type Role } from '../permissions.ts';

const testMailBodySchema = z.object({
  to: z.string().optional(),
});

const previewQuerySchema = z.object({
  format: z.enum(['html', 'text']).optional().default('html'),
});

const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";

// Defense-in-depth: admin routes are strictly JWT-only (API tokens are refused).
async function requireJwtOnly(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.tokenId) {
    reply.status(403).send({ error: 'api tokens cannot access mail admin routes' });
  }
}

interface AdminContext {
  workspaceId: string;
  workspaceName: string;
  userName: string | null;
  userEmail: string | null;
}

async function requireAdminContext(userId: string): Promise<AdminContext> {
  return withIdentity(userId, async (tx) => {
    const rows = await tx.$queryRawUnsafe<
      { workspace_id: string; workspace_name: string; role: string }[]
    >(
      `SELECT w.id AS workspace_id, w.name AS workspace_name, m.role::text AS role
         FROM workspaces w
         JOIN workspace_members m
           ON m.workspace_id = w.id AND m.user_id = $1
        ORDER BY w.created_at ASC`,
      userId,
    );
    const adminRow = rows.find((r) => can(r.role as Role, 'members.manage'));
    if (!adminRow) {
      throw new ForbiddenError();
    }
    const userRows = await tx.$queryRawUnsafe<{ name: string | null; email: string | null }[]>(
      `SELECT name, email FROM users WHERE id = $1 LIMIT 1`,
      userId,
    );
    return {
      workspaceId: adminRow.workspace_id,
      workspaceName: adminRow.workspace_name,
      userName: userRows[0]?.name ?? null,
      userEmail: userRows[0]?.email ?? null,
    };
  });
}

function handleError(reply: FastifyReply, err: unknown) {
  if (err instanceof ForbiddenError) {
    return reply.status(403).send({ error: 'forbidden' });
  }
  throw err;
}

export async function mailAdminRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/admin/mail/status',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      try {
        await requireAdminContext(req.userId!);
        return getMailStatus();
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post(
    '/admin/mail/test',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      let ctx: AdminContext;
      try {
        ctx = await requireAdminContext(req.userId!);
      } catch (err) {
        return handleError(reply, err);
      }

      const parsed = testMailBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
      }

      if (!ctx.userEmail) {
        return reply.status(400).send({ error: 'test mail can only be sent to your own address' });
      }

      let ownEmail: string;
      let to: string;
      try {
        ownEmail = validateRecipientEmail(ctx.userEmail);
        to = parsed.data.to !== undefined ? validateRecipientEmail(parsed.data.to) : ownEmail;
      } catch (err) {
        if (err instanceof MailInputError) {
          return reply.status(400).send({ error: err.message });
        }
        throw err;
      }

      if (to.toLowerCase() !== ownEmail.toLowerCase()) {
        return reply.status(400).send({ error: 'test mail can only be sent to your own address' });
      }

      const rendered = renderTest({
        workspaceName: ctx.workspaceName,
        sentByName: ctx.userName ?? undefined,
      });

      const result = await sendMail({
        to,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        template: 'test',
        workspaceId: ctx.workspaceId,
        userId: req.userId!,
      });

      await audit({
        workspaceId: ctx.workspaceId,
        actorUserId: req.userId!,
        actorKind: 'user',
        action: AUDIT_ACTIONS.MAIL_TEST,
        targetType: 'mail',
        targetId: null,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: {
          template: 'test',
          domain: emailDomain(to),
          sent: result.sent,
          ...(result.reason ? { reason: result.reason } : {}),
        },
      });

      if (result.sent) {
        return { sent: true };
      }
      const reason = result.reason ?? 'send_failed';
      const explanation = explainMailFailure(
        result.code && result.code !== 'UNKNOWN' ? result.code : reason,
      );
      return { sent: false, reason, explanation };
    },
  );

  app.get(
    '/admin/mail/templates',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      try {
        await requireAdminContext(req.userId!);
        return Object.entries(TEMPLATES).map(([id, entry]) => ({
          id,
          title: entry.title,
        }));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.get(
    '/admin/mail/templates/:id/preview',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      try {
        await requireAdminContext(req.userId!);
      } catch (err) {
        return handleError(reply, err);
      }

      const { id } = req.params as { id: string };
      if (!Object.hasOwn(TEMPLATES, id)) {
        return reply.status(404).send({ error: 'template not found' });
      }

      const parsedQuery = previewQuerySchema.safeParse(req.query);
      if (!parsedQuery.success) {
        return reply.status(400).send({ error: 'invalid format' });
      }

      const entry = TEMPLATES[id as TemplateId];
      const rendered = entry.render(entry.fixture as never);

      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Cache-Control', 'no-store');

      if (parsedQuery.data.format === 'text') {
        return reply.header('Content-Type', 'text/plain; charset=utf-8').send(rendered.text);
      }

      return reply
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Content-Security-Policy', PREVIEW_CSP)
        .send(rendered.html);
    },
  );
}
