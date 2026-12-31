import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError, getMemberRole } from '../permissions.ts';
import { audit, AUDIT_ACTIONS, emailDomain, type AuditContext } from '../audit.ts';
import { flushCollabRoom, invalidateCollab, recheckCollabPageAccess, revokeCollabForUserOnPages } from '../collab/invalidate.ts';
import { sendMail, getPublicBaseUrl, MailInputError } from '../mail/mailer.ts';
import { buildInviteLink, invitationMailLink, renderShareNotice } from '../mail/templates.ts';
import { guestCap } from './config.ts';
import { emailsWithAccounts, maskEmail } from '../members/service.ts';
import { PageMovedConflictError } from '../page-locks.ts';
import { logError } from '../log.ts';

// Guests (the guests design, section 10 binding). Every database step runs through a SECURITY DEFINER
// function in rls.sql block 27; this module only orchestrates, shapes the allow-listed DTOs, audits member
// actions with the existing helper and sends mail through page- and grant-scoped checks.

export type GuestRole = 'viewer' | 'commenter' | 'editor';
export const GUEST_ROLES: readonly GuestRole[] = ['viewer', 'commenter', 'editor'];
const ROLE_RANK: Record<string, number> = { viewer: 1, commenter: 2, editor: 3 };

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** A business-rule refusal the API answers with 400 and the given message. */
export class GuestRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuestRuleError';
  }
}

const RULE_MESSAGES: Record<string, string> = {
  guest_clean_doc: 'pages shared with guests cannot contain page links or mentions',
  guest_database_refused: 'database pages cannot be shared with guests',
  guest_cap: 'this workspace has reached its guest limit',
  guest_is_member: 'that person is already a member of this workspace',
  guest_self: 'cannot share a page with yourself',
  guest_invalid_role: 'choose a role: viewer, commenter or editor',
  guest_invalid_email: 'enter a valid email address',
  guest_no_account: 'that account is not available',
};

function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const meta = (e as { meta?: { message?: unknown } })?.meta;
  return `${msg} ${typeof meta?.message === 'string' ? meta.message : ''}`;
}

/** Map a database refusal raised by a block-26 function to the API's error classes; rethrow anything else. */
export function mapGuestDbError(e: unknown): never {
  const text = errorText(e);
  for (const [code, message] of Object.entries(RULE_MESSAGES)) {
    if (text.includes(code)) throw new GuestRuleError(message);
  }
  if (/\bforbidden\b/.test(text) || text.includes('42501')) throw new ForbiddenError();
  if (/page not found|invalid_invite|guests disabled|P0002/.test(text)) throw new NotFoundError();
  throw e;
}

/** The message a clean-document refusal carries, for callers outside this module (blocks, collab, error handler). */
export const GUEST_CLEAN_DOC_MESSAGE = RULE_MESSAGES.guest_clean_doc;

export function isGuestCleanDocError(e: unknown): boolean {
  return errorText(e).includes('guest_clean_doc');
}

// databaseView: an inline database carries member-only databaseId/viewId (section 10, items 3 and 6).
const UNSAFE_NODE_TYPES = new Set(['pageLink', 'mention', 'databaseView']);

/** True when a document (JSON string or parsed) holds a page link, a mention or an inline database view. Unparseable input is unsafe. */
export function docHasGuestUnsafeNodes(doc: unknown): boolean {
  let node: unknown = doc;
  if (typeof doc === 'string') {
    if (doc.length === 0) return false;
    try {
      node = JSON.parse(doc);
    } catch {
      return true;
    }
  }
  const stack: unknown[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (Array.isArray(cur)) {
      stack.push(...cur);
    } else if (cur !== null && typeof cur === 'object') {
      const rec = cur as Record<string, unknown>;
      if (typeof rec.type === 'string' && UNSAFE_NODE_TYPES.has(rec.type)) return true;
      if (rec.content !== undefined) stack.push(rec.content);
    }
  }
  return false;
}

export function isDowngrade(previous: string | null | undefined, next: string): boolean {
  if (!previous) return false;
  return (ROLE_RANK[previous] ?? 0) > (ROLE_RANK[next] ?? 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Guest-side reads (allow-listed DTOs, section 10 item 3).
// ---------------------------------------------------------------------------------------------------------------

export interface GuestPageDto {
  id: string;
  title: string;
  icon: string | null;
  cover: string | null;
  fullWidth: boolean;
  smallText: boolean;
  font: string;
  locked: boolean;
  role: GuestRole;
}

interface GuestPageRow {
  id: string;
  title: string;
  icon: string | null;
  cover: string | null;
  full_width: boolean;
  small_text: boolean;
  font: string;
  locked: boolean;
  role: string;
}

export async function getGuestPage(userId: string, pageId: string): Promise<GuestPageDto> {
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRawUnsafe<GuestPageRow[]>(`SELECT * FROM public.guest_get_page($1)`, pageId),
  );
  const r = rows[0];
  if (!r) throw new NotFoundError();
  return {
    id: r.id,
    title: r.title,
    icon: r.icon,
    cover: r.cover,
    fullWidth: r.full_width,
    smallText: r.small_text,
    font: r.font,
    locked: r.locked,
    role: r.role as GuestRole,
  };
}

export interface GuestBlockDto {
  id: string;
  type: string;
  content: string | null;
  position: string;
  version: number;
}

function toBlockDto(b: { id: string; type: string; content: string | null; position: string; version: number }): GuestBlockDto {
  return { id: b.id, type: b.type, content: b.content, position: b.position, version: b.version };
}

/**
 * The document block of a page the caller holds a guest grant on, through the page-pinned block_select guest branch.
 * Only type 'doc': the clean-document rule checks only that block, so no other block type is ever handed to a guest.
 */
export async function listGuestBlocks(userId: string, pageId: string): Promise<GuestBlockDto[]> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM public.guest_get_page($1)`, pageId);
    if (!page[0]) throw new NotFoundError();
    const blocks = await tx.block.findMany({
      where: { pageId, type: 'doc', deletedAt: null },
      orderBy: { position: 'asc' },
      select: { id: true, type: true, content: true, position: true, version: true },
    });
    return blocks.map(toBlockDto);
  });
}

export interface GuestCommentDto {
  id: string;
  blockId: string | null;
  parentId: string | null;
  body: string;
  author: { name: string };
  mine: boolean;
  resolved: boolean;
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
}

export interface GuestCommentThread extends GuestCommentDto {
  replies: GuestCommentDto[];
}

interface GuestCommentRow {
  id: string;
  block_id: string | null;
  parent_id: string | null;
  body: string;
  author_name: string;
  is_mine: boolean;
  resolved: boolean;
  created_at: Date;
  edited_at: Date | null;
  deleted: boolean;
}

export async function listGuestComments(userId: string, pageId: string): Promise<GuestCommentThread[]> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM public.guest_get_page($1)`, pageId);
    if (!page[0]) throw new NotFoundError();
    const rows = await tx.$queryRawUnsafe<GuestCommentRow[]>(`SELECT * FROM public.guest_list_comments($1)`, pageId);
    const dto = (r: GuestCommentRow): GuestCommentDto => ({
      id: r.id,
      blockId: r.block_id,
      parentId: r.parent_id,
      body: r.body,
      author: { name: r.author_name },
      mine: r.is_mine,
      resolved: r.resolved,
      createdAt: r.created_at.toISOString(),
      editedAt: r.edited_at ? r.edited_at.toISOString() : null,
      deleted: r.deleted,
    });
    const threads: GuestCommentThread[] = [];
    const byId = new Map<string, GuestCommentThread>();
    for (const r of rows.filter((x) => x.parent_id === null)) {
      const t = { ...dto(r), replies: [] };
      threads.push(t);
      byId.set(r.id, t);
    }
    for (const r of rows.filter((x) => x.parent_id !== null)) {
      byId.get(r.parent_id as string)?.replies.push(dto(r));
    }
    return threads;
  });
}

export async function createGuestComment(
  userId: string,
  pageId: string,
  input: { body: string; blockId?: string | null; parentId?: string | null },
): Promise<{ id: string }> {
  try {
    const rows = await withIdentity(userId, (tx) =>
      tx.$queryRawUnsafe<{ id: string }[]>(
        `SELECT public.guest_create_comment($1, $2, $3, $4) AS id`,
        pageId,
        input.body,
        input.blockId ?? null,
        input.parentId ?? null,
      ),
    );
    return { id: rows[0].id };
  } catch (e) {
    if (errorText(e).includes('invalid comment')) throw new GuestRuleError('invalid comment');
    return mapGuestDbError(e);
  }
}

export interface SharedWithMeGroup {
  workspaceName: string;
  pages: Array<{ id: string; title: string; icon: string | null; role: GuestRole }>;
}

export async function listSharedWithMe(userId: string): Promise<{ groups: SharedWithMeGroup[] }> {
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRawUnsafe<
      { page_id: string; title: string; icon: string | null; role: string; workspace_name: string; workspace_group: bigint }[]
    >(`SELECT * FROM public.guest_shared_pages()`),
  );
  const groups: SharedWithMeGroup[] = [];
  // Grouped on the function's per-workspace ordinal, not the name: workspace names are not unique.
  let lastGroup: bigint | null = null;
  for (const r of rows) {
    let g = groups[groups.length - 1];
    if (r.workspace_group !== lastGroup) {
      lastGroup = r.workspace_group;
      g = { workspaceName: r.workspace_name, pages: [] };
      groups.push(g);
    }
    g.pages.push({ id: r.page_id, title: r.title, icon: r.icon, role: r.role as GuestRole });
  }
  return { groups };
}

export async function listMentionCandidates(
  userId: string,
  pageId: string,
): Promise<{ users: Array<{ id: string | null; name: string }> }> {
  // A page the caller cannot read raises 'page not found' (NotFoundError, a 404), the same as a missing page.
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRawUnsafe<{ user_id: string | null; name: string }[]>(`SELECT * FROM public.page_mention_candidates($1)`, pageId),
  ).catch(mapGuestDbError);
  return { users: rows.map((r) => ({ id: r.user_id, name: r.name })) };
}

// ---------------------------------------------------------------------------------------------------------------
// Member-side management.
// ---------------------------------------------------------------------------------------------------------------

export interface InviteGuestResult {
  kind: 'invited';
  role: GuestRole;
  emailSent: boolean;
  /** The invite link is never returned to the caller (WH-04): it goes to the invitee's mailbox only. */
  linkWithheld: true;
}

/** Rebuild the stored Y document from the sanitised projection the first time a page becomes guest-reachable. */
async function rebuildYdocOnFirstGuestAccess(tx: Prisma.TransactionClient, pageId: string, had: boolean): Promise<void> {
  if (!had) await invalidateCollab(pageId, tx);
}

/** Mail is best effort: a send failure is logged (safe code only) and never fails the share itself. */
export async function bestEffortMail(send: () => Promise<{ sent: boolean }>): Promise<{ sent: boolean }> {
  try {
    return await send();
  } catch (err) {
    logError({ msg: 'guest mail failed', code: err instanceof MailInputError ? 'invalid_input' : 'send_failed' });
    return { sent: false };
  }
}

export async function sendGuestShareMail(actorUserId: string, pageId: string, recipientUserId: string, workspaceId: string) {
  const baseUrl = getPublicBaseUrl();
  if (!baseUrl) return { sent: false };
  const meta = await withIdentity(actorUserId, async (tx) => {
    const [rcpt, actor] = await Promise.all([
      tx.$queryRawUnsafe<{ email: string; name: string; page_title: string }[]>(
        `SELECT * FROM public.guest_mail_recipient($1, $2)`,
        pageId,
        recipientUserId,
      ),
      tx.user.findUniqueOrThrow({ where: { id: actorUserId }, select: { name: true } }),
    ]);
    return { rcpt: rcpt[0], actorName: actor.name };
  });
  if (!meta.rcpt) return { sent: false };
  const rendered = renderShareNotice({
    pageTitle: meta.rcpt.page_title,
    sharerName: meta.actorName,
    link: `${baseUrl}/?page=${encodeURIComponent(pageId)}`,
    preferencesLink: `${baseUrl}/settings/notifications`,
  });
  return bestEffortMail(() =>
    sendMail({
      to: meta.rcpt.email,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      template: 'share_notice',
      userId: actorUserId,
      workspaceId,
    }),
  );
}

async function sendGuestInviteMail(
  actorUserId: string,
  invite: { email: string; token: string; workspaceId: string; pageId: string },
): Promise<{ sent: boolean }> {
  const link = buildInviteLink(getPublicBaseUrl(), invite.token);
  if (!link) return { sent: false };
  const meta = await withIdentity(actorUserId, async (tx) => {
    const [page, actor] = await Promise.all([
      tx.page.findFirstOrThrow({ where: { id: invite.pageId }, select: { title: true } }),
      tx.user.findUniqueOrThrow({ where: { id: actorUserId }, select: { name: true } }),
    ]);
    return { title: page.title, actorName: actor.name };
  });
  // Gap 9: the mailed link of an address that already has an account opens on "Sign in to join" (?signin=1). Only
  // the mailbox gets it; the caller's answer is the same either way.
  const hasAccount = (await emailsWithAccounts([invite.email])).has(invite.email);
  const rendered = renderShareNotice({
    pageTitle: meta.title,
    sharerName: meta.actorName,
    link: invitationMailLink(link, hasAccount),
  });
  return bestEffortMail(() =>
    sendMail({
      to: invite.email,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      template: 'invite',
      userId: actorUserId,
      workspaceId: invite.workspaceId,
    }),
  );
}

/**
 * POST /pages/:id/guests. Every address, with or without an account, gets a guest invite bound to this page and role,
 * mailed to the address only, and the caller always sees the same {kind:'invited'} answer. Nothing is granted until the
 * invitee accepts (an existing account signs in and accepts; the database binds the account email to the invite), so
 * an editor can neither learn which addresses have accounts on the instance nor attach an account without its consent
 * (pen test guests-run-1, 2026-11-28).
 */
export async function inviteGuest(
  actorUserId: string,
  pageId: string,
  email: string,
  role: GuestRole,
  auditCtx: AuditContext,
): Promise<InviteGuestResult> {
  const cleanEmail = email.trim().toLowerCase();
  const token = randomBytes(24).toString('base64url');
  let workspaceId = '';
  // A first invite rebuilds the stored Y state from the doc block: write the live edits there first. A failed write
  // refuses only a first invite; on a page that is already guest-reachable nothing is rebuilt (review 2026-11-28).
  let flushError: unknown = null;
  await flushCollabRoom(pageId).catch((e: unknown) => (flushError = e));
  try {
    await withIdentity(actorUserId, async (tx) => {
      const space = await spaceOfPage(tx, pageId);
      const rows = await tx.$queryRawUnsafe<{ invite_id: string; workspace_id: string; had_guest_access: boolean }[]>(
        `SELECT * FROM public.guest_create_invite($1, $2, $3, $4, $5::timestamp, $6::integer)`,
        pageId,
        cleanEmail,
        role,
        token,
        new Date(Date.now() + INVITE_TTL_MS).toISOString(),
        guestCap(),
      );
      const row = rows[0];
      // Made private while this waited for the cap lock: it was not meant for a private page.
      if ((await spaceOfPage(tx, pageId)) !== space) throw new PageMovedConflictError();
      if (flushError && !row.had_guest_access) throw flushError;
      workspaceId = row.workspace_id;
      // Gap 9: an address that already has an account also gets the invite as an in-app notification.
      await tx.$queryRawUnsafe(`SELECT public.invite_notify_recipient($1)::text AS ok`, row.invite_id);
      await audit(
        {
          workspaceId: row.workspace_id,
          actorUserId,
          action: AUDIT_ACTIONS.INVITE_CREATE,
          targetType: 'invite',
          targetId: row.invite_id,
          ip: auditCtx.ip,
          requestId: auditCtx.requestId,
          meta: { kind: 'guest', event: 'guest.invited', pageId, role, emailDomain: emailDomain(cleanEmail) },
        },
        tx,
        { strict: true },
      );
      await rebuildYdocOnFirstGuestAccess(tx, pageId, row.had_guest_access);
    });
  } catch (e) {
    return mapGuestDbError(e);
  }
  const mail = await sendGuestInviteMail(actorUserId, { email: cleanEmail, token, workspaceId, pageId });
  return { kind: 'invited', role, emailSent: mail.sent, linkWithheld: true };
}

/**
 * Create or change one guest grant (share managers). Downgrades hard-close the guest's sockets after commit; upgrades
 * re-check the page's live sockets so a new editor can type at once. `flushError` (page-access path): the pre-share
 * flush failed, which refuses only a first grant (nothing is rebuilt on a page that is already guest-reachable).
 */
export async function grantGuest(
  actorUserId: string,
  pageId: string,
  targetUserId: string,
  role: GuestRole,
  auditCtx: AuditContext,
  tx?: Prisma.TransactionClient,
  flushError: unknown = null,
): Promise<{ created: boolean; workspaceId: string; previousRole: string | null }> {
  let result: { created: boolean; workspaceId: string; previousRole: string | null };
  const run = async (t: Prisma.TransactionClient) => {
    const rows = await t.$queryRawUnsafe<
      { workspace_id: string; created_guest: boolean; previous_role: string | null; had_guest_access: boolean }[]
    >(`SELECT * FROM public.guest_grant_page($1, $2, $3, $4::integer)`, pageId, targetUserId, role, guestCap());
    const row = rows[0];
    if (flushError && !row.had_guest_access) throw flushError;
    const event = row.previous_role === null ? (row.created_guest ? 'guest.added' : 'guest.grant_added') : 'guest.grant_changed';
    await audit(
      {
        workspaceId: row.workspace_id,
        actorUserId,
        action: AUDIT_ACTIONS.PAGE_GRANT_SET,
        targetType: 'page',
        targetId: pageId,
        ip: auditCtx.ip,
        requestId: auditCtx.requestId,
        meta: { guest: true, event, granteeId: targetUserId, role, previousRole: row.previous_role },
      },
      t,
      { strict: true },
    );
    await rebuildYdocOnFirstGuestAccess(t, pageId, row.had_guest_access);
    result = { created: row.previous_role === null, workspaceId: row.workspace_id, previousRole: row.previous_role };
  };
  // A first grant rebuilds the stored Y state from the doc block: write the live edits there first. The page-access
  // path (tx given) flushes before opening its transaction.
  if (!tx) await flushCollabRoom(pageId).catch((e: unknown) => (flushError = e));
  try {
    if (tx) await run(tx);
    else await withIdentity(actorUserId, run);
  } catch (e) {
    return mapGuestDbError(e);
  }
  const r = result!;
  if (!tx) await applyGuestRoleChange(targetUserId, pageId, r.previousRole, role);
  return r;
}

/**
 * After a guest's grant changed and committed: a downgrade hard-closes their sockets on the page; an upgrade
 * re-checks the page's live sockets, so the change takes effect now instead of at the next periodic recheck.
 */
async function applyGuestRoleChange(userId: string, pageId: string, previousRole: string | null, role: string): Promise<void> {
  if (isDowngrade(previousRole, role)) revokeCollabForUserOnPages(userId, [pageId], 'access_changed');
  else if (previousRole !== null && previousRole !== role) await recheckCollabPageAccess(pageId);
}

/** True when targetUserId is a guest (and not a member) of workspaceId. */
export async function isGuestOf(tx: Prisma.TransactionClient, workspaceId: string, targetUserId: string): Promise<boolean> {
  const rows = await tx.$queryRawUnsafe<{ ok: boolean }[]>(
    `SELECT public.is_workspace_guest($1, $2) AND NOT public.is_workspace_member($1, $2) AS ok`,
    workspaceId,
    targetUserId,
  );
  return rows[0]?.ok === true;
}

export async function lockGuest(tx: Prisma.TransactionClient, workspaceId: string, targetUserId: string): Promise<void> {
  await tx.$queryRawUnsafe(`SELECT public.guest_lock($1, $2)::text AS locked`, workspaceId, targetUserId);
}

/** The first lock of all guest changes of a workspace (rls.sql 27.2). Take it before any page lock. */
export async function lockGuestCap(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
  await tx.$queryRawUnsafe(`SELECT public.guest_cap_lock($1)::text AS locked`, workspaceId);
}

/** 'workspace', 'teamspace' or 'private'; undefined when the caller cannot see the page. */
export async function spaceOfPage(tx: Prisma.TransactionClient, pageId: string): Promise<string | undefined> {
  return (await tx.page.findFirst({ where: { id: pageId }, select: { visibility: true } }))?.visibility;
}

/** One page and one person: a guest (userId, name), or an open invite (inviteId, email). */
interface GuestOnPage {
  page_id: string;
  user_id: string | null;
  name: string | null;
  invite_id: string | null;
  email: string | null;
}

/** Everybody once, however many of the pages they are on: guests by account, open invites by address. */
function peopleOf(rows: GuestOnPage[]): { guests: string[]; invites: string[] } {
  const guests = new Map(rows.filter((r) => r.user_id !== null).map((r) => [r.user_id, r.name as string]));
  const invites = new Set(rows.filter((r) => r.email !== null).map((r) => r.email as string));
  return { guests: [...guests.values()].sort(), invites: [...invites].sort() };
}

/** Who loses access when these pages of the caller are made private: the names of guests, the masked addresses of open invites. */
export async function guestsLosingAccess(tx: Prisma.TransactionClient, workspaceId: string, pageIds: string[]) {
  const people = peopleOf(await tx.$queryRaw<GuestOnPage[]>`SELECT * FROM public.guests_on_my_pages(${workspaceId}, ${pageIds}::text[])`);
  return { guests: people.guests, invites: people.invites.map(maskEmail) };
}

/** The audit log keeps at most this many ids of a list (audit.ts). */
const IDS_PER_AUDIT_ROW = 20;

/**
 * Takes the guests and the open guest invites off pages that this transaction has just made private. Returns how many
 * people that were, and `closeSessions`, to be called after the commit: it ends their live sessions on these pages.
 */
export async function removeGuestsFromPrivatePages(
  tx: Prisma.TransactionClient,
  actorUserId: string,
  workspaceId: string,
  pageIds: string[],
  auditCtx?: AuditContext,
): Promise<{ guestsRemoved: number; invitesRemoved: number; closeSessions: () => void }> {
  // Any other move has no pages here, and must not take the cap lock after its page locks.
  const rows = pageIds.length === 0 ? [] : await tx.$queryRaw<GuestOnPage[]>`SELECT * FROM public.remove_guests_from_private_pages(${workspaceId}, ${pageIds}::text[])`;
  const byPage = new Map<string, GuestOnPage[]>();
  for (const r of rows) byPage.set(r.page_id, [...(byPage.get(r.page_id) ?? []), r]);
  for (const [pageId, here] of byPage) {
    for (let from = 0; from < here.length; from += IDS_PER_AUDIT_ROW) {
      const some = here.slice(from, from + IDS_PER_AUDIT_ROW);
      await audit(
        {
          workspaceId,
          actorUserId,
          action: AUDIT_ACTIONS.PAGE_GRANT_REMOVE,
          targetType: 'page',
          targetId: pageId,
          ...auditCtx,
          meta: {
            guest: true,
            event: 'guest.removed_by_private',
            guestCount: here.filter((r) => r.user_id).length,
            inviteCount: here.filter((r) => r.invite_id).length,
            granteeIds: some.flatMap((r) => r.user_id ?? []),
            inviteIds: some.flatMap((r) => r.invite_id ?? []),
          },
        },
        tx,
        { strict: true },
      );
    }
  }
  const people = peopleOf(rows);
  return {
    guestsRemoved: people.guests.length,
    invitesRemoved: people.invites.length,
    closeSessions: () => {
      for (const r of rows) if (r.user_id) revokeCollabForUserOnPages(r.user_id, [r.page_id], 'access_removed');
    },
  };
}

export interface GuestRosterEntry {
  userId: string;
  name: string;
  email: string;
  pages: Array<{ id: string; title: string; role: GuestRole }>;
}

/** GET /workspaces/:id/guests: owner/admin see every guest; other share managers only their pages' guests. */
export async function listGuests(actorUserId: string, workspaceId: string): Promise<{ guests: GuestRosterEntry[] }> {
  return withIdentity(actorUserId, async (tx) => {
    const role = await getMemberRole(tx, actorUserId, workspaceId);
    if (!role) throw new NotFoundError();
    let rows: { user_id: string; name: string; email: string; page_id: string; page_title: string; role: string }[];
    try {
      rows = await tx.$queryRawUnsafe(`SELECT * FROM public.list_workspace_guests($1)`, workspaceId);
    } catch (e) {
      return mapGuestDbError(e);
    }
    const guests: GuestRosterEntry[] = [];
    for (const r of rows) {
      let g = guests[guests.length - 1];
      if (!g || g.userId !== r.user_id) {
        g = { userId: r.user_id, name: r.name, email: r.email, pages: [] };
        guests.push(g);
      }
      g.pages.push({ id: r.page_id, title: r.page_title, role: r.role as GuestRole });
    }
    return { guests };
  });
}

/** Guests granted on one page with their display data, for that page's share managers. */
export async function guestGranteesForPage(
  tx: Prisma.TransactionClient,
  pageId: string,
): Promise<Map<string, { name: string; email: string }>> {
  const rows = await tx.$queryRawUnsafe<{ user_id: string; name: string; email: string }[]>(
    `SELECT user_id, name, email FROM public.guest_grantees_for_page($1)`,
    pageId,
  );
  return new Map(rows.map((r) => [r.user_id, { name: r.name, email: r.email }]));
}

/** Pending guest invites on one page, for that page's share managers (address unmasked; callers mask it). */
export async function guestPendingInvitesForPage(
  tx: Prisma.TransactionClient,
  pageId: string,
): Promise<Array<{ id: string; email: string; role: GuestRole; expiresAt: Date }>> {
  const rows = await tx.$queryRawUnsafe<{ invite_id: string; email: string; role: string; expires_at: Date }[]>(
    `SELECT invite_id, email, role, expires_at FROM public.guest_pending_invites_for_page($1)`,
    pageId,
  );
  return rows.map((r) => ({ id: r.invite_id, email: r.email, role: r.role as GuestRole, expiresAt: r.expires_at }));
}

/** DELETE /pages/:id/guest-invites/:inviteId (share managers of the page): withdraw one pending guest invite. */
export async function revokeGuestInvite(
  actorUserId: string,
  pageId: string,
  inviteId: string,
  auditCtx: AuditContext,
): Promise<{ ok: true }> {
  try {
    await withIdentity(actorUserId, async (tx) => {
      const rows = await tx.$queryRawUnsafe<{ workspace_id: string; email: string; role: string }[]>(
        `SELECT workspace_id, email, role FROM public.guest_revoke_invite($1, $2)`,
        pageId,
        inviteId,
      );
      const row = rows[0];
      await audit(
        {
          workspaceId: row.workspace_id,
          actorUserId,
          action: AUDIT_ACTIONS.INVITE_REVOKE,
          targetType: 'invite',
          targetId: inviteId,
          ip: auditCtx.ip,
          requestId: auditCtx.requestId,
          meta: { kind: 'guest', event: 'guest.invite_revoked', pageId, role: row.role, emailDomain: emailDomain(row.email) },
        },
        tx,
        { strict: true },
      );
    });
  } catch (e) {
    return mapGuestDbError(e);
  }
  return { ok: true };
}

/** DELETE /workspaces/:id/guests/:userId (owner/admin): every grant, the guest row and pending guest invites. */
export async function removeGuest(
  actorUserId: string,
  workspaceId: string,
  targetUserId: string,
  auditCtx: AuditContext,
): Promise<{ ok: true; removed: boolean }> {
  let pageIds: string[] = [];
  try {
    await withIdentity(actorUserId, async (tx) => {
      const role = await getMemberRole(tx, actorUserId, workspaceId);
      if (!role) throw new NotFoundError();
      const rows = await tx.$queryRawUnsafe<{ page_id: string }[]>(
        `SELECT page_id FROM public.guest_remove_from_workspace($1, $2) AS page_id`,
        workspaceId,
        targetUserId,
      );
      pageIds = rows.map((r) => r.page_id);
      if (pageIds.length > 0) {
        await audit(
          {
            workspaceId,
            actorUserId,
            action: AUDIT_ACTIONS.PAGE_GRANT_REMOVE,
            targetType: 'user',
            targetId: targetUserId,
            ip: auditCtx.ip,
            requestId: auditCtx.requestId,
            meta: { guest: true, event: 'guest.removed', granteeId: targetUserId, pages: pageIds.length },
          },
          tx,
          { strict: true },
        );
      }
    });
  } catch (e) {
    if (e instanceof NotFoundError) throw e;
    return mapGuestDbError(e);
  }
  revokeCollabForUserOnPages(targetUserId, pageIds, 'access_removed');
  return { ok: true, removed: pageIds.length > 0 };
}

/** POST /guest-invites/accept: the signed-in invitee accepts a guest invite (section 10, item 9). */
export async function acceptGuestInvite(userId: string, token: string): Promise<{ pageId: string }> {
  let change: { previousRole: string | null; role: string } | null = null;
  try {
    const result = await withIdentity(userId, async (tx) => {
      const rows = await tx.$queryRawUnsafe<
        {
          workspace_id: string;
          page_id: string;
          invited_by: string;
          role: string;
          already_member: boolean;
          previous_role: string | null;
        }[]
      >(`SELECT * FROM public.guest_accept_invite($1, $2::integer)`, token, guestCap());
      const row = rows[0];
      if (!row.already_member) {
        await tx.$queryRawUnsafe(
          `SELECT public.record_guest_audit($1, 'invite.accept', $2::jsonb)::text AS ok`,
          row.page_id,
          JSON.stringify({ event: 'guest.added', role: row.role }),
        );
      }
      if (!row.already_member) change = { previousRole: row.previous_role, role: row.role };
      return { pageId: row.page_id };
    });
    // An invite that lowers an existing grant hard-closes the guest's sockets on that page after commit (finding 3);
    // one that raises it re-checks them, so the new role is live at once.
    const c = change as { previousRole: string | null; role: string } | null;
    if (c) await applyGuestRoleChange(userId, result.pageId, c.previousRole, c.role);
    return result;
  } catch (e) {
    return mapGuestDbError(e);
  }
}

/**
 * Audit a new-account guest acceptance as the new guest (no webhooks; the database re-verifies the grant). A new
 * guest account holds exactly the one grant the invite created.
 */
export async function auditGuestAccountAccept(userId: string, role: string): Promise<void> {
  await withIdentity(userId, async (tx) => {
    const pages = await tx.$queryRawUnsafe<{ page_id: string }[]>(`SELECT page_id FROM public.guest_shared_pages()`);
    for (const p of pages) {
      await tx.$queryRawUnsafe(
        `SELECT public.record_guest_audit($1, 'invite.accept', $2::jsonb)::text AS ok`,
        p.page_id,
        JSON.stringify({ event: 'guest.added', role, newAccount: true }),
      );
    }
  });
}
