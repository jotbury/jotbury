import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { buildPagePath } from '@jotbury/shared';
import { notifyKind } from '../mail/notify.ts';
import { renderDocMention } from '../mail/templates.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_WALK_DEPTH = 64;
const MAX_WALK_NODES = 50_000;
const MAX_MENTIONS_PER_SAVE = 20;
const MAX_MENTIONS_PER_ACTOR_PAGE_HOUR = 50;

/** Whether a mention's `id` attribute can be a person's. */
export function isUserMentionId(id: unknown): id is string {
  return typeof id === 'string' && UUID_RE.test(id);
}

/** Extract the set of mentioned user UUIDs from a serialized Tiptap doc JSON string. */
export function extractUserMentionIds(content: string | null | undefined): Set<string> {
  const ids = new Set<string>();
  if (typeof content !== 'string' || content.length === 0) return ids;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return ids;
  }

  let visited = 0;
  function walk(node: unknown, depth: number) {
    if (depth > MAX_WALK_DEPTH || ++visited > MAX_WALK_NODES) return;
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    const rec = node as Record<string, unknown>;
    if (rec.type === 'mention' && rec.attrs && typeof rec.attrs === 'object' && !Array.isArray(rec.attrs)) {
      const attrs = rec.attrs as Record<string, unknown>;
      if (attrs.kind === 'user' && isUserMentionId(attrs.id)) {
        ids.add(attrs.id.toLowerCase());
      }
    }
    if (Array.isArray(rec.content)) {
      for (const child of rec.content) {
        walk(child, depth + 1);
      }
    }
  }

  walk(parsed, 0);
  return ids;
}

export interface PendingDocMentionMail {
  recipientUserId: string;
}

export interface DocMentionPlan {
  workspaceId: string;
  pageId: string;
  actorUserId: string;
  pageTitle: string;
  pendingMails: PendingDocMentionMail[];
}

/**
 * Diff stored vs new user mentions on a doc-block save, verify workspace membership +
 * page read access for each newly mentioned user, and insert in-app notification rows
 * inside the caller's transaction.
 */
export async function collectDocMentionNotifications(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    pageId: string;
    blockId: string;
    actorUserId: string;
    prevContent: string | null | undefined;
    nextContent: string | null | undefined;
  },
): Promise<DocMentionPlan> {
  const prevSet = extractUserMentionIds(input.prevContent);
  const mentioned = [...extractUserMentionIds(input.nextContent)].filter((id) => !prevSet.has(id));
  return notifyMentionedUsers(tx, { ...input, mentioned });
}

/**
 * The rules every new mention goes through, whichever way the page was saved: nobody is told about themselves, only
 * members who can read the page are told, not twice within ten minutes by the same person, and at most so many per save
 * and per hour. `mentioned` holds the ids (lower case) new in this save; the transaction acts as `actorUserId`.
 */
export async function notifyMentionedUsers(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; pageId: string; actorUserId: string; mentioned: string[] },
): Promise<DocMentionPlan> {
  const empty: DocMentionPlan = {
    workspaceId: input.workspaceId,
    pageId: input.pageId,
    actorUserId: input.actorUserId,
    pageTitle: 'Untitled page',
    pendingMails: [],
  };

  const actorLower = input.actorUserId.toLowerCase();
  const added = input.mentioned.filter((id) => id !== actorLower);
  if (added.length === 0) return empty;

  const hourlyRows = await tx.$queryRawUnsafe<{ cnt: number }[]>(
    `SELECT public.doc_mention_actor_page_count($1, $2, 60) AS cnt`,
    input.workspaceId,
    input.pageId,
  );
  const hourlyCount = Number(hourlyRows[0]?.cnt ?? 0);
  const saveBudget = Math.min(MAX_MENTIONS_PER_SAVE, MAX_MENTIONS_PER_ACTOR_PAGE_HOUR - hourlyCount);
  if (saveBudget <= 0) return empty;

  const [members, recentRows] = await Promise.all([
    tx.workspaceMember.findMany({
      where: {
        workspaceId: input.workspaceId,
        userId: { in: added },
      },
      select: { userId: true },
    }),
    tx.$queryRawUnsafe<{ user_id: string }[]>(
      `SELECT user_id FROM public.doc_mention_recent_recipients($1, $2, $3::text[], 10)`,
      input.workspaceId,
      input.pageId,
      added,
    ),
  ]);
  const memberSet = new Set(members.map((m) => m.userId));
  const recentSet = new Set(recentRows.map((r) => r.user_id));

  const pendingMails: PendingDocMentionMail[] = [];
  let createdCount = 0;
  for (const recipientId of added) {
    if (createdCount >= saveBudget) break;
    if (!memberSet.has(recipientId)) continue;
    if (recentSet.has(recipientId)) continue;
    const accessRows = await tx.$queryRawUnsafe<{ allowed: boolean }[]>(
      `SELECT public.can_user_read_page_in_workspace($1, $2, $3) AS allowed`,
      recipientId,
      input.pageId,
      input.workspaceId,
    );
    if (accessRows[0]?.allowed !== true) continue;

    await tx.$executeRawUnsafe(
      `INSERT INTO notifications
         (id, workspace_id, user_id, kind, comment_id, page_id, actor_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, (now() AT TIME ZONE 'UTC'))`,
      randomUUID(),
      input.workspaceId,
      recipientId,
      'doc_mention',
      null,
      input.pageId,
      input.actorUserId,
    );
    createdCount++;
    pendingMails.push({ recipientUserId: recipientId });
  }

  if (pendingMails.length === 0) return empty;

  const pageRow = await tx.page.findUnique({
    where: { id: input.pageId },
    select: { title: true },
  });

  return {
    workspaceId: input.workspaceId,
    pageId: input.pageId,
    actorUserId: input.actorUserId,
    pageTitle: pageRow?.title?.trim() || 'Untitled page',
    pendingMails,
  };
}

/** Dispatch email notifications for newly added doc mentions after the save transaction commits. */
export async function sendDocMentionEmails(plan: DocMentionPlan): Promise<void> {
  const pageLinkPath = buildPagePath(plan.pageId);
  for (const item of plan.pendingMails) {
    await notifyKind({
      kind: 'doc_mention',
      recipientUserId: item.recipientUserId,
      actorUserId: plan.actorUserId,
      workspaceId: plan.workspaceId,
      canDeliver: async (tx) => {
        const rows = await tx.$queryRawUnsafe<{ allowed: boolean }[]>(
          `SELECT public.can_user_read_page_in_workspace($1, $2, $3) AS allowed`,
          item.recipientUserId,
          plan.pageId,
          plan.workspaceId,
        );
        return rows[0]?.allowed === true;
      },
      render: ({ baseUrl, preferencesLink, actorName }) =>
        renderDocMention({
          authorName: actorName,
          pageTitle: plan.pageTitle,
          link: `${baseUrl}${pageLinkPath}`,
          preferencesLink,
        }),
    });
  }
}
