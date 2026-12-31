import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth, withIdentity } from '../middleware/auth.ts';

export const NOTIFICATION_KINDS = [
  {
    kind: 'invite_accepted',
    label: 'Someone accepted your invite',
    description: 'When someone you invited joins a workspace.',
  },
  {
    kind: 'welcome',
    label: 'Welcome to a workspace',
    description: 'When you join a new workspace.',
  },
  {
    kind: 'role_changed',
    label: 'Your role changed',
    description: 'When an admin changes your workspace role.',
  },
  {
    kind: 'teamspace_added',
    label: 'Added to a teamspace',
    description: 'When you are added to a teamspace.',
  },
  {
    kind: 'comment_mention',
    label: 'Mentioned in a comment',
    description: 'When someone @mentions you in a comment.',
  },
  {
    kind: 'comment_reply',
    label: 'Reply to your comment',
    description: 'When someone replies to your comment thread.',
  },
  {
    kind: 'doc_mention',
    label: 'Mentioned in a page',
    description: 'When someone @mentions you in a page.',
  },
  {
    kind: 'share_notice',
    label: 'A page was shared with you',
    description: 'When someone grants you access to a page.',
  },
  {
    kind: 'member_left',
    label: 'A member left the workspace',
    description: 'When a member leaves a workspace you manage.',
  },
  {
    kind: 'access_removed',
    label: 'Page access removed',
    description: 'When your access to a page is removed.',
  },
  {
    kind: 'suggestion_waiting',
    label: 'Suggestion waiting for review',
    description: 'When a connection submits a suggestion on a page.',
  },
  {
    kind: 'webhook_disabled',
    label: 'Webhook disabled',
    description: 'When a webhook is automatically disabled after repeated failures.',
  },
] as const;

export const SECURITY_NOTIFICATION_KINDS = [
  { kind: 'password_changed', label: 'Password changed' },
  { kind: 'removed_from_workspace', label: 'Removed from a workspace' },
  { kind: 'api_token_created', label: 'API token created' },
  { kind: 'api_token_revoked', label: 'API token revoked' },
  { kind: 'connection_created', label: 'Connection created' },
  { kind: 'connection_revoked', label: 'Connection revoked' },
  { kind: 'connection_rotated', label: 'Connection credentials rotated' },
  { kind: 'repeated_failed_signins', label: 'Repeated failed sign-ins' },
  { kind: 'invite_revoked', label: 'Invitation withdrawn' },
] as const;

const KIND_MAP = new Map<string, (typeof NOTIFICATION_KINDS)[number]>(
  NOTIFICATION_KINDS.map((entry) => [entry.kind, entry]),
);

const SECURITY_KIND_SET = new Set<string>(
  SECURITY_NOTIFICATION_KINDS.map((entry) => entry.kind),
);

const updatePreferenceSchema = z.object({
  enabled: z.boolean(),
});

async function requireJwtOnly(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.tokenId) {
    reply.status(403).send({ error: 'api tokens cannot access notification preferences' });
  }
}

export async function notificationPreferencesRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/notification-preferences',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req) => {
      const userId = req.userId!;
      const rows = await withIdentity(userId, (tx) =>
        tx.$queryRawUnsafe<{ kind: string; enabled: boolean }[]>(
          `SELECT kind, enabled
             FROM public.notification_preferences
            WHERE user_id = $1`,
          userId,
        ),
      );
      const stored = new Map(rows.map((r) => [r.kind, r.enabled]));
      return {
        kinds: NOTIFICATION_KINDS.map((entry) => ({
          kind: entry.kind,
          label: entry.label,
          description: entry.description,
          enabled: stored.get(entry.kind) ?? true,
        })),
        security: SECURITY_NOTIFICATION_KINDS.map((entry) => ({
          kind: entry.kind,
          label: entry.label,
        })),
      };
    },
  );

  app.put(
    '/notification-preferences/:kind',
    { preHandler: [requireAuth, requireJwtOnly] },
    async (req, reply) => {
      const { kind } = req.params as { kind: string };
      if (SECURITY_KIND_SET.has(kind)) {
        return reply.status(400).send({ error: 'security notifications cannot be turned off' });
      }
      const meta = KIND_MAP.get(kind);
      if (!meta) {
        return reply.status(404).send({ error: 'unknown notification kind' });
      }

      const parsed = updatePreferenceSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
      }

      const userId = req.userId!;
      const { enabled } = parsed.data;
      await withIdentity(userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO public.notification_preferences (user_id, kind, enabled, updated_at)
           VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC'))
           ON CONFLICT (user_id, kind) DO UPDATE
             SET enabled = EXCLUDED.enabled,
                 updated_at = (now() AT TIME ZONE 'UTC')`,
          userId,
          kind,
          enabled,
        ),
      );

      return {
        kind: meta.kind,
        label: meta.label,
        description: meta.description,
        enabled,
      };
    },
  );
}
