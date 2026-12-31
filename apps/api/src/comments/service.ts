import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { DELETED_USER_NAME, buildPagePath } from '@jotbury/shared';
import { guestsEnabled } from '../guests/config.ts';
import { withIdentity } from '../middleware/auth.ts';
import {
  ForbiddenError,
  NotFoundError,
  can,
  getMemberRole,
  requirePageAction,
  requireRole,
  type Role,
} from '../permissions.ts';
import { audit, AUDIT_ACTIONS } from '../audit.ts';
import { canWritePageById } from '../databases/page-access.ts';
import { notifyKind } from '../mail/notify.ts';
import { renderCommentMention, renderCommentReply } from '../mail/templates.ts';

export const MAX_COMMENT_BODY = 4000;
export const MAX_ANCHOR_QUOTE = 300;
export const MAX_MENTIONS = 10;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export class InvalidCommentError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface AuditContext {
  ip?: string | null;
  requestId?: string | null;
}

export interface UserSummary {
  id: string;
  name: string;
}

export interface CommentView {
  id: string;
  workspaceId: string;
  pageId: string;
  blockId: string | null;
  anchorQuote: string | null;
  parentId: string | null;
  author: UserSummary;
  body: string;
  mentions: UserSummary[];
  resolvedAt: string | null;
  resolvedBy: UserSummary | null;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  deleted: boolean;
}

export interface CommentThread extends CommentView {
  replies: CommentView[];
}

export interface NotificationView {
  id: string;
  workspaceId: string;
  kind: 'mention' | 'reply' | 'doc_mention';
  commentId: string | null;
  pageId: string;
  pageTitle: string;
  actor: UserSummary;
  createdAt: string;
  readAt: string | null;
}

type RawCommentRow = {
  id: string;
  workspaceId: string;
  pageId: string;
  blockId: string | null;
  anchorQuote: string | null;
  parentId: string | null;
  authorId: string;
  body: string;
  mentions: string[];
  resolvedAt: Date | null;
  resolvedBy: string | null;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
};

function validateBody(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new InvalidCommentError('comment body cannot be empty');
  }
  if (trimmed.length > MAX_COMMENT_BODY) {
    throw new InvalidCommentError(`comment body exceeds ${MAX_COMMENT_BODY} characters`);
  }
  return trimmed;
}

function validateAnchorQuote(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new InvalidCommentError('anchor quote cannot contain control characters');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new InvalidCommentError('anchor quote cannot be empty');
  }
  if (trimmed.length > MAX_ANCHOR_QUOTE) {
    throw new InvalidCommentError(`anchor quote exceeds ${MAX_ANCHOR_QUOTE} characters`);
  }
  return trimmed;
}

async function hydrateComments(
  tx: Prisma.TransactionClient,
  rows: RawCommentRow[],
): Promise<CommentView[]> {
  if (rows.length === 0) return [];
  const userIds = new Set<string>();
  for (const r of rows) {
    userIds.add(r.authorId);
    if (r.resolvedBy) userIds.add(r.resolvedBy);
    if (r.deletedAt === null) {
      for (const m of r.mentions) userIds.add(m);
    }
  }
  const users = await tx.user.findMany({
    where: { id: { in: [...userIds] } },
    select: { id: true, name: true },
  });
  const userMap = new Map<string, UserSummary>(users.map((u) => [u.id, { id: u.id, name: u.name }]));
  // Guests (behind JOTBURY_GUESTS) are outside the users policy: resolve their names as comment authors through the
  // page-scoped definer lookup, so members see the guest's name instead of the deleted-user fallback.
  const hidden = guestsEnabled() ? rows.filter((r) => !userMap.has(r.authorId)) : [];
  if (hidden.length > 0) {
    const named = await tx.$queryRawUnsafe<{ comment_id: string; name: string }[]>(
      `SELECT comment_id, name FROM public.comment_author_names($1::text[])`,
      hidden.map((r) => r.id),
    );
    const byComment = new Map(named.map((n) => [n.comment_id, n.name]));
    for (const r of hidden) {
      const name = byComment.get(r.id);
      if (name !== undefined) userMap.set(r.authorId, { id: r.authorId, name });
    }
  }
  const resolveUser = (id: string): UserSummary => userMap.get(id) ?? { id, name: DELETED_USER_NAME };

  return rows.map((r) => {
    const deleted = r.deletedAt !== null;
    return {
      id: r.id,
      workspaceId: r.workspaceId,
      pageId: r.pageId,
      blockId: r.blockId,
      anchorQuote: deleted ? null : r.anchorQuote,
      parentId: r.parentId,
      author: resolveUser(r.authorId),
      body: deleted ? '' : r.body,
      mentions: deleted ? [] : r.mentions.map(resolveUser),
      resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
      resolvedBy: r.resolvedBy ? resolveUser(r.resolvedBy) : null,
      createdAt: r.createdAt.toISOString(),
      editedAt: r.editedAt ? r.editedAt.toISOString() : null,
      deletedAt: r.deletedAt ? r.deletedAt.toISOString() : null,
      deleted,
    };
  });
}

export async function listPageComments(
  userId: string,
  pageId: string,
): Promise<{ threads: CommentThread[]; role: Role }> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId },
      select: { id: true, workspaceId: true },
    });
    if (!page) throw new NotFoundError();
    const role = await getMemberRole(tx, userId, page.workspaceId);
    if (!role) throw new NotFoundError();

    const rows = await tx.comment.findMany({
      where: { pageId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const hydrated = await hydrateComments(tx, rows);

    const threadMap = new Map<string, CommentThread>();
    const orphanReplies: CommentView[] = [];
    for (const c of hydrated) {
      if (c.parentId === null) {
        threadMap.set(c.id, { ...c, replies: [] });
      } else {
        const parent = threadMap.get(c.parentId);
        if (parent) {
          parent.replies.push(c);
        } else {
          orphanReplies.push(c);
        }
      }
    }
    for (const reply of orphanReplies) {
      if (reply.parentId) {
        threadMap.get(reply.parentId)?.replies.push(reply);
      }
    }

    const threads = [...threadMap.values()].sort((a, b) => {
      if (a.createdAt === b.createdAt) return b.id.localeCompare(a.id);
      return b.createdAt.localeCompare(a.createdAt);
    });
    return { threads, role };
  });
}

export interface CreateCommentInput {
  body: string;
  blockId?: string | null;
  anchorQuote?: string | null;
  parentId?: string | null;
  mentions?: string[];
}

async function canCommentOnPage(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  pageId: string,
): Promise<boolean> {
  const rows = await tx.$queryRawUnsafe<{ allowed: boolean }[]>(
    `SELECT public.can_comment_on_page($1, $2) AS allowed`,
    workspaceId,
    pageId,
  );
  return rows[0]?.allowed === true;
}

async function canUserReadPageInWorkspace(
  tx: Prisma.TransactionClient,
  targetUserId: string,
  pageId: string,
  workspaceId: string,
): Promise<boolean> {
  const rows = await tx.$queryRawUnsafe<{ allowed: boolean }[]>(
    `SELECT public.can_user_read_page_in_workspace($1, $2, $3) AS allowed`,
    targetUserId,
    pageId,
    workspaceId,
  );
  return rows[0]?.allowed === true;
}

export async function createComment(
  userId: string,
  pageId: string,
  input: CreateCommentInput,
  ctx?: AuditContext,
): Promise<CommentView> {
  const body = validateBody(input.body);
  const anchorQuote = validateAnchorQuote(input.anchorQuote);
  const uniqueMentions = [...new Set(input.mentions ?? [])];
  if (uniqueMentions.length > MAX_MENTIONS) {
    throw new InvalidCommentError(`at most ${MAX_MENTIONS} mentions allowed`);
  }

  const { view, workspaceId, pageTitle, pendingMails } = await withIdentity(userId, async (tx) => {
    const page = await requirePageAction(tx, userId, pageId, 'comment.write');
    if (!(await canCommentOnPage(tx, page.workspaceId, pageId))) {
      throw new ForbiddenError();
    }

    let parent: { id: string; parentId: string | null; authorId: string } | null = null;
    if (input.parentId) {
      parent = await tx.comment.findFirst({
        where: { id: input.parentId, pageId },
        select: { id: true, parentId: true, authorId: true },
      });
      if (!parent) throw new NotFoundError();
      if (parent.parentId !== null) {
        throw new InvalidCommentError('replies cannot be nested more than one level');
      }
    }

    if (anchorQuote !== null) {
      if (input.parentId) {
        throw new InvalidCommentError('replies cannot have an anchor');
      }
      if (!input.blockId) {
        throw new InvalidCommentError('anchorQuote requires blockId');
      }
      const block = await tx.block.findFirst({
        where: { id: input.blockId, pageId, deletedAt: null },
        select: { id: true },
      });
      if (!block) {
        throw new InvalidCommentError('block does not belong to page');
      }
    }

    if (uniqueMentions.length > 0) {
      const members = await tx.workspaceMember.findMany({
        where: { workspaceId: page.workspaceId, userId: { in: uniqueMentions } },
        select: { userId: true },
      });
      const memberSet = new Set(members.map((m) => m.userId));
      for (const uid of uniqueMentions) {
        if (!memberSet.has(uid)) {
          throw new InvalidCommentError('mentions must be workspace members');
        }
      }
    }

    const created = await tx.comment.create({
      data: {
        workspaceId: page.workspaceId,
        pageId,
        blockId: input.blockId ?? null,
        anchorQuote,
        parentId: input.parentId ?? null,
        authorId: userId,
        body,
        mentions: uniqueMentions,
      },
    });

    // Insert notifications inside the same transaction using raw INSERT (no RETURNING)
    // because notification_select RLS only allows recipients to read their own rows.
    // Only notify recipients who can actually read the page (prevents private/teamspace leaks).
    const notified = new Set<string>();
    const pendingMails: Array<{ kind: 'comment_mention' | 'comment_reply'; recipientUserId: string }> = [];
    for (const recipientId of uniqueMentions) {
      if (recipientId === userId || notified.has(recipientId)) continue;
      if (!(await canUserReadPageInWorkspace(tx, recipientId, pageId, page.workspaceId))) continue;
      notified.add(recipientId);
      pendingMails.push({ kind: 'comment_mention', recipientUserId: recipientId });
      await tx.$executeRawUnsafe(
        `INSERT INTO notifications
           (id, workspace_id, user_id, kind, comment_id, page_id, actor_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, (now() AT TIME ZONE 'UTC'))`,
        randomUUID(),
        page.workspaceId,
        recipientId,
        'mention',
        created.id,
        pageId,
        userId,
      );
    }

    if (parent && parent.authorId !== userId && !notified.has(parent.authorId)) {
      if (await canUserReadPageInWorkspace(tx, parent.authorId, pageId, page.workspaceId)) {
        notified.add(parent.authorId);
        pendingMails.push({ kind: 'comment_reply', recipientUserId: parent.authorId });
        await tx.$executeRawUnsafe(
          `INSERT INTO notifications
             (id, workspace_id, user_id, kind, comment_id, page_id, actor_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, (now() AT TIME ZONE 'UTC'))`,
          randomUUID(),
          page.workspaceId,
          parent.authorId,
          'reply',
          created.id,
          pageId,
          userId,
        );
      }
    }

    await audit(
      {
        workspaceId: page.workspaceId,
        actorUserId: userId,
        action: AUDIT_ACTIONS.COMMENT_CREATE,
        targetType: 'comment',
        targetId: created.id,
        ip: ctx?.ip ?? null,
        requestId: ctx?.requestId ?? null,
        meta: {
          pageId,
          isReply: Boolean(input.parentId),
          mentionCount: uniqueMentions.length,
        },
      },
      tx,
      { strict: true },
    );

    let pageTitle = 'Untitled page';
    if (pendingMails.length > 0) {
      const pageRow = await tx.page.findUnique({
        where: { id: pageId },
        select: { title: true },
      });
      if (pageRow?.title) pageTitle = pageRow.title;
    }

    const [view] = await hydrateComments(tx, [created]);
    return { view, workspaceId: page.workspaceId, pageTitle, pendingMails };
  });

  const pageLinkPath = buildPagePath(pageId);
  for (const item of pendingMails) {
    if (item.kind === 'comment_mention') {
      await notifyKind({
        kind: 'comment_mention',
        recipientUserId: item.recipientUserId,
        actorUserId: userId,
        workspaceId,
        render: ({ baseUrl, preferencesLink, actorName }) =>
          renderCommentMention({
            authorName: actorName,
            pageTitle,
            link: `${baseUrl}${pageLinkPath}`,
            preferencesLink,
          }),
      });
    } else {
      await notifyKind({
        kind: 'comment_reply',
        recipientUserId: item.recipientUserId,
        actorUserId: userId,
        workspaceId,
        render: ({ baseUrl, preferencesLink, actorName }) =>
          renderCommentReply({
            authorName: actorName,
            pageTitle,
            link: `${baseUrl}${pageLinkPath}`,
            preferencesLink,
          }),
      });
    }
  }

  return view;
}

export async function updateComment(
  userId: string,
  commentId: string,
  rawBody: string,
): Promise<CommentView> {
  const body = validateBody(rawBody);
  return withIdentity(userId, async (tx) => {
    const existing = await tx.comment.findFirst({
      where: { id: commentId },
    });
    if (!existing || existing.deletedAt !== null) throw new NotFoundError();
    await requireRole(tx, userId, existing.workspaceId, 'comment.write');
    if (existing.authorId !== userId) throw new ForbiddenError();
    if (!(await canCommentOnPage(tx, existing.workspaceId, existing.pageId))) {
      throw new ForbiddenError();
    }

    const updated = await tx.comment.update({
      where: { id: commentId },
      data: { body, editedAt: new Date() },
    });
    const [view] = await hydrateComments(tx, [updated]);
    return view;
  });
}

export async function setCommentResolved(
  userId: string,
  commentId: string,
  resolved: boolean,
): Promise<CommentView> {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.comment.findFirst({
      where: { id: commentId },
    });
    if (!existing) throw new NotFoundError();
    if (existing.parentId !== null) {
      throw new InvalidCommentError('only top-level threads can be resolved');
    }
    const role = await getMemberRole(tx, userId, existing.workspaceId);
    if (!role) throw new NotFoundError();
    const canWritePage = can(role, 'content.write') && (await canWritePageById(tx, existing.pageId));
    const isAuthorWithCommentAccess =
      existing.authorId === userId && (await canCommentOnPage(tx, existing.workspaceId, existing.pageId));
    if (!canWritePage && !isAuthorWithCommentAccess) throw new ForbiddenError();

    const updated = await tx.comment.update({
      where: { id: commentId },
      data: {
        resolvedAt: resolved ? new Date() : null,
        resolvedBy: resolved ? userId : null,
      },
    });
    const [view] = await hydrateComments(tx, [updated]);
    return view;
  });
}

export async function deleteComment(
  userId: string,
  commentId: string,
  ctx?: AuditContext,
): Promise<{ ok: true; id: string }> {
  return withIdentity(userId, async (tx) => {
    const existing = await tx.comment.findFirst({
      where: { id: commentId },
      select: { id: true, workspaceId: true, pageId: true, authorId: true, deletedAt: true },
    });
    if (!existing) throw new NotFoundError();
    const role = await getMemberRole(tx, userId, existing.workspaceId);
    if (!role) throw new NotFoundError();
    const isAdminWithPageWrite = can(role, 'members.manage') && (await canWritePageById(tx, existing.pageId));
    const isAuthorWithCommentAccess =
      existing.authorId === userId && (await canCommentOnPage(tx, existing.workspaceId, existing.pageId));
    if (!isAdminWithPageWrite && !isAuthorWithCommentAccess) throw new ForbiddenError();

    if (existing.deletedAt === null) {
      await tx.comment.update({
        where: { id: commentId },
        data: { deletedAt: new Date(), body: '', mentions: [] },
      });
      await audit(
        {
          workspaceId: existing.workspaceId,
          actorUserId: userId,
          action: AUDIT_ACTIONS.COMMENT_DELETE,
          targetType: 'comment',
          targetId: existing.id,
          ip: ctx?.ip ?? null,
          requestId: ctx?.requestId ?? null,
          meta: { pageId: existing.pageId },
        },
        tx,
        { strict: true },
      );
    }
    return { ok: true, id: existing.id };
  });
}

export async function listNotifications(
  userId: string,
  opts: { unreadOnly?: boolean; limit?: number } = {},
): Promise<{ items: NotificationView[]; unreadCount: number }> {
  const limit = Math.min(100, Math.max(1, Math.trunc(opts.limit ?? 30)));
  return withIdentity(userId, async (tx) => {
    // Page-bound notifications only: invite notifications (gap 9, page_id NULL) are listed separately
    // (members/invite-notifications.ts), and the select policy never returns them here anyway.
    const [found, unreadCount] = await Promise.all([
      tx.notification.findMany({
        where: { userId, ...(opts.unreadOnly ? { readAt: null } : {}) },
        orderBy: { createdAt: 'desc' },
        take: limit,
      }),
      tx.notification.count({
        where: { userId, readAt: null },
      }),
    ]);
    const rows = found as Array<(typeof found)[number] & { pageId: string }>;

    const actorIds = [...new Set(rows.map((r) => r.actorId))];
    const pageIds = [...new Set(rows.map((r) => r.pageId))];
    const [actors, pages] = await Promise.all([
      actorIds.length > 0
        ? tx.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
        : Promise.resolve([]),
      pageIds.length > 0
        ? tx.page.findMany({ where: { id: { in: pageIds } }, select: { id: true, title: true } })
        : Promise.resolve([]),
    ]);
    const actorMap = new Map(actors.map((a) => [a.id, { id: a.id, name: a.name }]));
    const pageMap = new Map(pages.map((p) => [p.id, p.title || 'Untitled']));

    const items: NotificationView[] = rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      kind: r.kind === 'reply' ? 'reply' : r.kind === 'doc_mention' ? 'doc_mention' : 'mention',
      commentId: r.commentId,
      pageId: r.pageId,
      pageTitle: pageMap.get(r.pageId) ?? 'Untitled',
      actor: actorMap.get(r.actorId) ?? { id: r.actorId, name: DELETED_USER_NAME },
      createdAt: r.createdAt.toISOString(),
      readAt: r.readAt ? r.readAt.toISOString() : null,
    }));

    return { items, unreadCount };
  });
}

export async function markNotificationsRead(
  userId: string,
  input: { ids?: string[]; all?: boolean },
): Promise<{ ok: true; updated: number }> {
  return withIdentity(userId, async (tx) => {
    const res = await tx.notification.updateMany({
      where: {
        userId,
        readAt: null,
        ...(input.all ? {} : { id: { in: input.ids ?? [] } }),
      },
      data: { readAt: new Date() },
    });
    return { ok: true, updated: res.count };
  });
}
