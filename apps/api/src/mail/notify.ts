import { buildPagePath } from '@jotbury/shared';
import type { Prisma } from '@prisma/client';
import { appAuthPrisma } from '../db.ts';
import { logError } from '../log.ts';
import { withIdentity } from '../middleware/auth.ts';
import { getPublicBaseUrl, isMailConfigured, sendMail } from './mailer.ts';
import {
  renderApiTokenCreated,
  renderApiTokenRevoked,
  renderConnectionCreated,
  renderConnectionRevoked,
  renderConnectionRotated,
  renderInviteRevoked,
  renderMemberLeft,
  renderPasswordChanged,
  renderRemovedFromWorkspace,
  renderRepeatedFailedSignins,
  renderSuggestionWaiting,
  renderWebhookDisabled,
  type RenderedEmail,
} from './templates.ts';

const MAX_ADMIN_RECIPIENTS = 10;
const MAIL_JOB_DEADLINE_MS = 25_000;

const pendingMailJobs = new Set<Promise<void>>();

function extractSafeCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{2,32}$/i.test(code)) {
      return code;
    }
  }
  return 'UNKNOWN';
}

export async function withMailJobDeadline<T>(
  fn: () => Promise<T>,
  deadlineMs = MAIL_JOB_DEADLINE_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('mail job deadline exceeded') as Error & { code?: string };
      err.code = 'ETIMEDOUT';
      reject(err);
    }, deadlineMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([fn(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runDetached(fn: () => Promise<void>): Promise<void> {
  const job = withMailJobDeadline(fn)
    .catch((err) => {
      logError({
        msg: 'mail job failed',
        code: extractSafeCode(err),
      });
    })
    .finally(() => {
      pendingMailJobs.delete(job);
    });
  pendingMailJobs.add(job);

  if (process.env.NODE_ENV === 'test' && process.env.MAIL_DETACH !== 'true') {
    await job;
  }
}

export async function flushMailJobs(): Promise<void> {
  while (pendingMailJobs.size > 0) {
    await Promise.allSettled([...pendingMailJobs]);
  }
}

function getBaseLink(): string | null {
  if (!isMailConfigured()) return null;
  const base = getPublicBaseUrl();
  if (!base) return null;
  return `${base}/`;
}

async function safeSend(
  template: string,
  params: {
    to: string;
    rendered: RenderedEmail;
    workspaceId?: string | null;
    userId?: string | null;
  },
): Promise<void> {
  try {
    await sendMail({
      to: params.to,
      subject: params.rendered.subject,
      text: params.rendered.text,
      html: params.rendered.html,
      template,
      workspaceId: params.workspaceId ?? null,
      userId: params.userId ?? null,
    });
  } catch (err) {
    logError({
      msg: 'security mail notify failed',
      template,
      code: extractSafeCode(err),
    });
  }
}

export async function notifyPasswordChanged(userId: string): Promise<void> {
  return runDetached(async () => {
    try {
      const link = getBaseLink();
      if (!link) return;

      const user = await appAuthPrisma.user.findUnique({
        where: { id: userId },
        select: { email: true },
      });
      if (!user?.email) return;

      const rendered = renderPasswordChanged({
        occurredAt: new Date(),
        link,
      });

      await safeSend('password_changed', {
        to: user.email,
        rendered,
        userId,
      });
    } catch (err) {
      logError({
        msg: 'security mail notify failed',
        template: 'password_changed',
        code: extractSafeCode(err),
      });
    }
  });
}

export async function notifyRemovedFromWorkspace(input: {
  workspaceId: string;
  workspaceName: string;
  removedUserId: string;
  removedByUserId: string;
}): Promise<void> {
  if (input.removedUserId === input.removedByUserId) return;
  return runDetached(async () => {
    try {
      if (!isMailConfigured()) return;

      const user = await appAuthPrisma.user.findUnique({
        where: { id: input.removedUserId },
        select: { email: true },
      });
      if (!user?.email) return;

      const rendered = renderRemovedFromWorkspace({
        workspaceName: input.workspaceName,
        occurredAt: new Date(),
      });

      await safeSend('removed_from_workspace', {
        to: user.email,
        rendered,
        workspaceId: input.workspaceId,
        // The send-limit reservation proves workspace membership of this user. The removed member is
        // no longer one, so charge it to the admin who removed them (still a member).
        userId: input.removedByUserId,
      });
    } catch (err) {
      logError({
        msg: 'security mail notify failed',
        template: 'removed_from_workspace',
        code: extractSafeCode(err),
      });
    }
  });
}

type WorkspaceAdminSecurityTemplate =
  | 'api_token_created'
  | 'api_token_revoked'
  | 'connection_created'
  | 'connection_revoked'
  | 'connection_rotated';

async function notifyWorkspaceAdmins(
  template: WorkspaceAdminSecurityTemplate,
  input: { workspaceId: string; actorUserId: string },
  render: (workspaceName: string, actorName: string, link: string) => RenderedEmail,
): Promise<void> {
  return runDetached(async () => {
    try {
      const link = getBaseLink();
      if (!link) return;

      const { workspaceName, actorName, admins } = await withIdentity(input.actorUserId, async (tx) => {
        const [ws, actor, members] = await Promise.all([
          tx.workspace.findUnique({
            where: { id: input.workspaceId },
            select: { name: true },
          }),
          tx.user.findUnique({
            where: { id: input.actorUserId },
            select: { name: true },
          }),
          tx.workspaceMember.findMany({
            where: {
              workspaceId: input.workspaceId,
              role: { in: ['owner', 'admin'] },
            },
            include: { user: { select: { id: true, email: true } } },
            orderBy: { createdAt: 'asc' },
            take: MAX_ADMIN_RECIPIENTS,
          }),
        ]);
        return {
          workspaceName: ws?.name ?? 'your workspace',
          actorName: actor?.name ?? 'An administrator',
          admins: members,
        };
      });

      if (admins.length === 0) return;

      const rendered = render(workspaceName, actorName, link);
      await Promise.allSettled(
        admins
          .filter((member) => Boolean(member.user?.email))
          .map((member) =>
            safeSend(template, {
              to: member.user!.email,
              rendered,
              workspaceId: input.workspaceId,
              userId: member.user!.id,
            }),
          ),
      );
    } catch (err) {
      logError({
        msg: 'security mail notify failed',
        template,
        code: extractSafeCode(err),
      });
    }
  });
}

export async function notifyApiTokenCreated(input: {
  workspaceId: string;
  createdByUserId: string;
  tokenName: string;
}): Promise<void> {
  await notifyWorkspaceAdmins(
    'api_token_created',
    { workspaceId: input.workspaceId, actorUserId: input.createdByUserId },
    (workspaceName, _actorName, link) =>
      renderApiTokenCreated({
        tokenName: input.tokenName,
        workspaceName,
        occurredAt: new Date(),
        link,
      }),
  );
}

export async function notifyApiTokenRevoked(input: {
  workspaceId: string;
  revokedByUserId: string;
  tokenName: string;
}): Promise<void> {
  await notifyWorkspaceAdmins(
    'api_token_revoked',
    { workspaceId: input.workspaceId, actorUserId: input.revokedByUserId },
    (workspaceName, actorName, link) =>
      renderApiTokenRevoked({
        tokenName: input.tokenName,
        workspaceName,
        revokedByName: actorName,
        occurredAt: new Date(),
        link,
      }),
  );
}

export async function notifyConnectionCreated(input: {
  workspaceId: string;
  createdByUserId: string;
  connectionName: string;
}): Promise<void> {
  await notifyWorkspaceAdmins(
    'connection_created',
    { workspaceId: input.workspaceId, actorUserId: input.createdByUserId },
    (workspaceName, _actorName, link) =>
      renderConnectionCreated({
        connectionName: input.connectionName,
        workspaceName,
        occurredAt: new Date(),
        link,
      }),
  );
}

export async function notifyConnectionRevoked(input: {
  workspaceId: string;
  revokedByUserId: string;
  connectionName: string;
}): Promise<void> {
  await notifyWorkspaceAdmins(
    'connection_revoked',
    { workspaceId: input.workspaceId, actorUserId: input.revokedByUserId },
    (workspaceName, actorName, link) =>
      renderConnectionRevoked({
        connectionName: input.connectionName,
        workspaceName,
        revokedByName: actorName,
        occurredAt: new Date(),
        link,
      }),
  );
}

export async function notifyConnectionRotated(input: {
  workspaceId: string;
  rotatedByUserId: string;
  connectionName: string;
}): Promise<void> {
  await notifyWorkspaceAdmins(
    'connection_rotated',
    { workspaceId: input.workspaceId, actorUserId: input.rotatedByUserId },
    (workspaceName, actorName, link) =>
      renderConnectionRotated({
        connectionName: input.connectionName,
        workspaceName,
        rotatedByName: actorName,
        occurredAt: new Date(),
        link,
      }),
  );
}

export async function notifyRepeatedFailedSignins(input: {
  userId: string | null;
  email: string;
}): Promise<void> {
  return runDetached(async () => {
    // Yield first: nothing (config checks, rendering, DB, SMTP) may run inside the caller's
    // synchronous stack, or login latency would reveal whether the email has an account.
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      if (input.userId === null) return;
      if (!isMailConfigured()) return;
      const baseUrl = getPublicBaseUrl();
      if (!baseUrl) return;

      const rendered = renderRepeatedFailedSignins({
        occurredAt: new Date(),
        link: `${baseUrl}/forgot-password`,
      });

      await safeSend('repeated_failed_signins', {
        to: input.email,
        rendered,
        userId: input.userId,
        workspaceId: null,
      });
    } catch (err) {
      logError({
        msg: 'security mail notify failed',
        template: 'repeated_failed_signins',
        code: extractSafeCode(err),
      });
    }
  });
}

export async function notifyInviteRevoked(input: {
  workspaceId: string;
  workspaceName: string;
  inviterName: string;
  email: string;
  revokedByUserId: string;
}): Promise<void> {
  return runDetached(async () => {
    try {
      if (!isMailConfigured()) return;

      const rendered = renderInviteRevoked({
        workspaceName: input.workspaceName,
        inviterName: input.inviterName,
        occurredAt: new Date(),
      });

      await safeSend('invite_revoked', {
        to: input.email,
        rendered,
        workspaceId: input.workspaceId,
        userId: input.revokedByUserId,
      });
    } catch (err) {
      logError({
        msg: 'security mail notify failed',
        template: 'invite_revoked',
        code: extractSafeCode(err),
      });
    }
  });
}

export type NotificationKind =
  | 'invite_accepted'
  | 'welcome'
  | 'role_changed'
  | 'teamspace_added'
  | 'comment_mention'
  | 'comment_reply'
  | 'doc_mention'
  | 'share_notice'
  | 'member_left'
  | 'access_removed'
  | 'suggestion_waiting'
  | 'webhook_disabled';

export interface NotifyKindRenderContext {
  baseUrl: string;
  preferencesLink: string;
  recipientName: string;
  actorName: string;
  workspaceName: string;
}

export interface NotifyKindInput {
  kind: NotificationKind;
  recipientUserId: string;
  actorUserId: string;
  workspaceId: string;
  canDeliver?: (tx: Prisma.TransactionClient) => Promise<boolean>;
  render: (ctx: NotifyKindRenderContext) => RenderedEmail;
}

export async function notifyKind(input: NotifyKindInput): Promise<void> {
  if (input.kind !== 'welcome' && input.recipientUserId === input.actorUserId) return;
  return runDetached(async () => {
    try {
      if (!isMailConfigured()) return;
      const baseUrl = getPublicBaseUrl();
      if (!baseUrl) return;

      const { allowed, isMember, canDeliver, workspaceName } = await withIdentity(
        input.actorUserId,
        async (tx) => {
          const [allowedRows, membership, ws, accessOk] = await Promise.all([
            tx.$queryRawUnsafe<{ allowed: boolean }[]>(
              `SELECT public.notification_allowed($1, $2) AS allowed`,
              input.recipientUserId,
              input.kind,
            ),
            tx.workspaceMember.findFirst({
              where: {
                workspaceId: input.workspaceId,
                userId: input.recipientUserId,
              },
              select: { userId: true },
            }),
            tx.workspace.findUnique({
              where: { id: input.workspaceId },
              select: { name: true },
            }),
            input.canDeliver ? input.canDeliver(tx) : Promise.resolve(true),
          ]);
          return {
            allowed: allowedRows[0]?.allowed !== false,
            isMember: Boolean(membership),
            canDeliver: accessOk,
            workspaceName: ws?.name ?? 'your workspace',
          };
        },
      );
      if (!allowed || !isMember || !canDeliver) return;

      const recipient = await appAuthPrisma.user.findUnique({
        where: { id: input.recipientUserId },
        select: { email: true, name: true },
      });
      if (!recipient?.email) return;

      const actor =
        input.actorUserId === input.recipientUserId
          ? recipient
          : await appAuthPrisma.user.findUnique({
              where: { id: input.actorUserId },
              select: { name: true },
            });

      const rendered = input.render({
        baseUrl,
        preferencesLink: `${baseUrl}/settings/notifications`,
        recipientName: recipient.name ?? 'there',
        actorName: actor?.name ?? 'Someone',
        workspaceName,
      });

      await safeSend(input.kind, {
        to: recipient.email,
        rendered,
        workspaceId: input.workspaceId,
        userId: input.actorUserId,
      });
    } catch (err) {
      logError({
        msg: 'notification mail failed',
        template: input.kind,
        code: extractSafeCode(err),
      });
    }
  });
}

export async function notifyMemberLeft(input: {
  workspaceId: string;
  workspaceName: string;
  leaverUserId: string;
  leaverName: string;
  admins: Array<{ userId: string; email: string }>;
}): Promise<void> {
  return runDetached(async () => {
    try {
      if (!isMailConfigured()) return;
      const baseUrl = getPublicBaseUrl();
      if (!baseUrl) return;

      const recipients = input.admins.filter(
        (a) => a.userId !== input.leaverUserId && Boolean(a.email),
      );
      if (recipients.length === 0) return;

      const rendered = renderMemberLeft({
        memberName: input.leaverName,
        workspaceName: input.workspaceName,
        link: `${baseUrl}/`,
        preferencesLink: `${baseUrl}/settings/notifications`,
      });

      await Promise.allSettled(
        recipients.map(async (admin) => {
          const allowedRows = await withIdentity(admin.userId, (tx) =>
            tx.$queryRawUnsafe<{ allowed: boolean }[]>(
              `SELECT public.notification_allowed($1, 'member_left') AS allowed`,
              admin.userId,
            ),
          );
          if (allowedRows[0]?.allowed === false) return;

          await safeSend('member_left', {
            to: admin.email,
            rendered,
            workspaceId: input.workspaceId,
            // Charge each admin (still a member), never the leaver.
            userId: admin.userId,
          });
        }),
      );
    } catch (err) {
      logError({
        msg: 'notification mail failed',
        template: 'member_left',
        code: extractSafeCode(err),
      });
    }
  });
}

export async function notifySuggestionWaiting(input: {
  workspaceId: string;
  actorUserId: string;
  pageId: string;
  pageTitle: string;
  connectionName: string;
}): Promise<void> {
  return runDetached(async () => {
    try {
      if (!isMailConfigured()) return;
      const baseUrl = getPublicBaseUrl();
      if (!baseUrl) return;

      const admins = await withIdentity(input.actorUserId, async (tx) => {
        const members = await tx.workspaceMember.findMany({
          where: {
            workspaceId: input.workspaceId,
            role: { in: ['owner', 'admin'] },
          },
          include: { user: { select: { id: true, email: true } } },
          orderBy: { createdAt: 'asc' },
          take: MAX_ADMIN_RECIPIENTS,
        });
        const checks = await Promise.all(
          members.map(async (member) => {
            if (!member.user?.email) return null;
            const allowedRows = await tx.$queryRawUnsafe<{ allowed: boolean }[]>(
              `SELECT public.notification_allowed($1, 'suggestion_waiting') AS allowed`,
              member.user.id,
            );
            return allowedRows[0]?.allowed === false
              ? null
              : { userId: member.user.id, email: member.user.email };
          }),
        );
        return checks.filter((c): c is { userId: string; email: string } => c !== null);
      });

      // Each recipient is checked under their own identity: an admin who cannot read the page
      // (private or teamspace page) must not learn its title or URL from the mail.
      const readable: typeof admins = [];
      for (const admin of admins) {
        const ok = await withIdentity(admin.userId, async (tx) => {
          const rows = await tx.$queryRawUnsafe<{ ok: boolean }[]>(
            `SELECT public.can_read_page_by_id($1::text) AS ok`,
            input.pageId,
          );
          return rows[0]?.ok === true;
        });
        if (ok) readable.push(admin);
      }
      if (readable.length === 0) return;

      const rendered = renderSuggestionWaiting({
        pageTitle: input.pageTitle,
        connectionName: input.connectionName,
        link: `${baseUrl}${buildPagePath(input.pageId)}`,
        preferencesLink: `${baseUrl}/settings/notifications`,
      });

      await Promise.allSettled(
        readable.map((admin) =>
          safeSend('suggestion_waiting', {
            to: admin.email,
            rendered,
            workspaceId: input.workspaceId,
            userId: admin.userId,
          }),
        ),
      );
    } catch (err) {
      logError({
        msg: 'notification mail failed',
        template: 'suggestion_waiting',
        code: extractSafeCode(err),
      });
    }
  });
}

function extractWebhookTargetHost(targetUrl: string): string {
  try {
    return new URL(targetUrl).host || 'webhook target';
  } catch {
    return 'webhook target';
  }
}

export async function notifyWebhookDisabled(input: {
  workspaceId: string;
  actorUserId: string | null;
  targetUrl: string;
  occurredAt?: Date;
}): Promise<void> {
  return runDetached(async () => {
    try {
      if (!isMailConfigured()) return;
      const baseUrl = getPublicBaseUrl();
      if (!baseUrl) return;
      if (!input.actorUserId) return;

      const targetHost = extractWebhookTargetHost(input.targetUrl);

      const { workspaceName, admins } = await withIdentity(input.actorUserId, async (tx) => {
        const [ws, members] = await Promise.all([
          tx.workspace.findUnique({
            where: { id: input.workspaceId },
            select: { name: true },
          }),
          tx.workspaceMember.findMany({
            where: {
              workspaceId: input.workspaceId,
              role: { in: ['owner', 'admin'] },
            },
            include: { user: { select: { id: true, email: true } } },
            orderBy: { createdAt: 'asc' },
            take: MAX_ADMIN_RECIPIENTS,
          }),
        ]);
        const checks = await Promise.all(
          members.map(async (member) => {
            if (!member.user?.email) return null;
            const allowedRows = await tx.$queryRawUnsafe<{ allowed: boolean }[]>(
              `SELECT public.notification_allowed($1, 'webhook_disabled') AS allowed`,
              member.user.id,
            );
            return allowedRows[0]?.allowed === false
              ? null
              : { userId: member.user.id, email: member.user.email };
          }),
        );
        return {
          workspaceName: ws?.name ?? 'your workspace',
          admins: checks.filter((c): c is { userId: string; email: string } => c !== null),
        };
      });

      if (admins.length === 0) return;

      const rendered = renderWebhookDisabled({
        targetHost,
        workspaceName,
        occurredAt: input.occurredAt ?? new Date(),
        link: `${baseUrl}/`,
        preferencesLink: `${baseUrl}/settings/notifications`,
      });

      await Promise.allSettled(
        admins.map((admin) =>
          safeSend('webhook_disabled', {
            to: admin.email,
            rendered,
            workspaceId: input.workspaceId,
            userId: admin.userId,
          }),
        ),
      );
    } catch (err) {
      logError({
        msg: 'notification mail failed',
        template: 'webhook_disabled',
        code: extractSafeCode(err),
      });
    }
  });
}
