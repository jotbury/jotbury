import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { lockCredentials } from '../auth/credential-lock.ts';
import { isInstanceAdmin } from '../auth/instance-admin.ts';
import { clearSigninLockout } from '../auth/service.ts';
import { getClientIp } from '../client-ip.ts';
import { appAuthPrisma } from '../db.ts';
import { closeUserSockets } from '../collab/invalidate.ts';
import { imagePath } from '../images/service.ts';
import { filePath as storedFilePath } from '../files/service.ts';
import { logError } from '../log.ts';
import { requireAuth } from '../middleware/auth.ts';
import { byPerson, oneLimit } from '../rate-limit.ts';

const deleteAccountSchema = z.object({
  confirmEmail: z.string().min(1),
});

interface AdminListRow {
  id: string;
  name: string;
  email: string;
  created_at: Date | string;
  disabled_at: Date | string | null;
  workspace_count: number;
  sole_owner_of: string[] | null;
}

async function requireJwtOnly(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.tokenId) {
    reply.status(403).send({ error: 'api tokens cannot access admin routes' });
  }
}

async function requireInstanceAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!isInstanceAdmin(req.userEmail)) {
    reply.status(403).send({ error: 'forbidden' });
  }
}

function extractPgMessage(err: unknown): { code: string; message: string } {
  const msg = err instanceof Error ? err.message : '';
  const meta = (err as { meta?: { code?: string; message?: string } })?.meta;
  const code = meta?.code ?? (err as { code?: string })?.code ?? '';
  return { code, message: meta?.message ?? msg };
}

function parseSoleOwnerNames(message: string): string[] {
  const marker = 'sole_owner:';
  const idx = message.indexOf(marker);
  if (idx === -1) return [];
  const rest = message.slice(idx + marker.length).split(/\r?\n/)[0].trim();
  try {
    const parsed = JSON.parse(rest) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string');
    }
  } catch {
    // Fall back to comma-separated text if not valid JSON.
  }
  return rest ? [rest] : [];
}

export async function adminAccountRoutes(app: FastifyInstance): Promise<void> {
  const preHandler = [requireAuth, requireJwtOnly, requireInstanceAdmin];
  const limit = (route: string) => oneLimit(app, route, [30, byPerson]);

  app.get('/admin/accounts', { ...limit('GET /admin/accounts'), preHandler }, async () => {
    const rows = await appAuthPrisma.$queryRawUnsafe<AdminListRow[]>(
      `SELECT id, name, email, created_at, disabled_at, workspace_count, sole_owner_of
         FROM public.admin_list_accounts()`,
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      disabled: row.disabled_at !== null,
      workspaceCount: Number(row.workspace_count),
      soleOwnerOf: row.sole_owner_of ?? [],
      isInstanceAdmin: isInstanceAdmin(row.email),
    }));
  });

  async function setDisabledHandler(
    req: FastifyRequest,
    reply: FastifyReply,
    disabled: boolean,
  ) {
    const { id } = req.params as { id: string };
    if (id === req.userId!) {
      return reply.status(409).send({ error: 'cannot modify your own account' });
    }
    const target = await appAuthPrisma.user.findUnique({
      where: { id },
      select: { id: true, email: true },
    });
    if (!target) {
      return reply.status(404).send({ error: 'account not found' });
    }
    if (isInstanceAdmin(target.email)) {
      return reply.status(409).send({ error: 'cannot modify an instance admin account' });
    }

    try {
      // executeRaw: the function returns void, which Prisma cannot deserialize through queryRaw. It deletes the account's
      // sessions, so it waits for a renewal under way (credential-lock.ts): that one would keep the row it deletes for
      // 5 seconds and then fail, or add a session that is good again once the account is enabled.
      await appAuthPrisma.$transaction(async (tx) => {
        await lockCredentials(tx, id);
        await tx.$executeRawUnsafe(
          `SELECT public.admin_set_account_disabled($1, $2, $3, $4, $5)`,
          id,
          disabled,
          req.userId!,
          getClientIp(req),
          req.requestId,
        );
      }, { maxWait: 15_000, timeout: 30_000 }); // however many renewals are in front of it: this one must not fail
    } catch (err) {
      const { code, message } = extractPgMessage(err);
      if (code === 'P0002' || message.includes('account_not_found')) {
        return reply.status(404).send({ error: 'account not found' });
      }
      throw err;
    }

    // Pen test 2026-11-29 L2: a disabled account loses collab write access immediately.
    if (disabled) closeUserSockets(id, 'account disabled');
    return { ok: true };
  }

  app.post('/admin/accounts/:id/disable', { ...limit('POST /admin/accounts/:id/disable'), preHandler }, (req, reply) =>
    setDisabledHandler(req, reply, true),
  );

  app.post('/admin/accounts/:id/enable', { ...limit('POST /admin/accounts/:id/enable'), preHandler }, (req, reply) =>
    setDisabledHandler(req, reply, false),
  );

  // Clears failed sign-in counts and any active lockout for one account. API only (no UI); audited.
  app.post('/admin/accounts/:id/clear-lockout', { ...limit('POST /admin/accounts/:id/clear-lockout'), preHandler }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const target = await appAuthPrisma.user.findUnique({ where: { id }, select: { id: true } });
    if (!target) {
      return reply.status(404).send({ error: 'account not found' });
    }
    await clearSigninLockout(id, req.userId!, { ip: getClientIp(req), requestId: req.requestId });
    return { ok: true };
  });

  app.delete('/admin/accounts/:id', { ...limit('DELETE /admin/accounts/:id'), preHandler }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = deleteAccountSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'confirmEmail is required', issues: parsed.error.issues });
    }
    if (id === req.userId!) {
      return reply.status(409).send({ error: 'cannot delete your own account' });
    }

    const target = await appAuthPrisma.user.findUnique({
      where: { id },
      select: { id: true, email: true, disabledAt: true },
    });
    if (!target) {
      return reply.status(404).send({ error: 'account not found' });
    }
    if (isInstanceAdmin(target.email)) {
      return reply.status(409).send({ error: 'cannot delete an instance admin account' });
    }
    if (parsed.data.confirmEmail.trim().toLowerCase() !== target.email.toLowerCase()) {
      return reply.status(400).send({ error: 'confirmation email does not match' });
    }
    if (target.disabledAt === null) {
      return reply.status(409).send({ error: 'disable the account first' });
    }

    let deletedAssets: { image_id: string; image_ext: string; asset_kind?: string }[];
    try {
      deletedAssets = await appAuthPrisma.$queryRawUnsafe<{ image_id: string; image_ext: string; asset_kind?: string }[]>(
        `SELECT image_id, image_ext, asset_kind FROM public.admin_delete_account($1, $2, $3, $4)`,
        id,
        req.userId!,
        getClientIp(req) ?? null,
        req.requestId ?? null,
      );
    } catch (err) {
      const { code, message } = extractPgMessage(err);
      if (code === 'P0002' || message.includes('account_not_found')) {
        return reply.status(404).send({ error: 'account not found' });
      }
      if (message.includes('account_not_disabled')) {
        return reply.status(409).send({ error: 'disable the account first' });
      }
      if (message.includes('sole_owner:')) {
        const names = parseSoleOwnerNames(message);
        return reply.status(409).send({
          error: names.length > 0
            ? `transfer ownership first: ${names.join(', ')}`
            : 'transfer ownership first',
        });
      }
      throw err;
    }

    // Unlink image and file assets from deleted workspaces after commit; failures are logged and never fail the request.
    for (const asset of deletedAssets) {
      try {
        const target =
          asset.asset_kind === 'file'
            ? storedFilePath({ id: asset.image_id, ext: asset.image_ext })
            : imagePath({ id: asset.image_id, ext: asset.image_ext });
        await fs.promises.unlink(target);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') {
          logError({ msg: 'failed to unlink deleted workspace asset', code: code ?? 'UNKNOWN' });
        }
      }
    }

    // Pen test 2026-11-29 L2: a deleted account's collab sockets are closed immediately.
    closeUserSockets(id, 'account deleted');
    return { ok: true };
  });
}
