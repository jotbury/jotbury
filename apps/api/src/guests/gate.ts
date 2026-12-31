import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withIdentity } from '../middleware/auth.ts';
import { ForbiddenError, NotFoundError } from '../permissions.ts';
import { contentToStore } from '../blocks/service.ts';
import { refuseSave, saveStands, wantsKeepOnly } from '../blocks/keep-refused.ts';
import { flushCollabRoom, hasLiveEdits, OthersLiveError, refuseIfOthersLive, replaceLiveDoc, wantsOnlyIfAlone } from '../collab/invalidate.ts';
import { checkPerUserCommentRate } from '../routes/comments.ts';
import {
  GUEST_CLEAN_DOC_MESSAGE,
  GuestRuleError,
  createGuestComment,
  docHasGuestUnsafeNodes,
  getGuestPage,
  listGuestBlocks,
  listGuestComments,
  mapGuestDbError,
} from './service.ts';

// Guests: the per-resource authorization pre-handler (section 10 of the guests design, item 7).
//
// There is no global "this user is a guest" mode. For each request the route's target (page, block, comment,
// image, file, database, view, teamspace or workspace) is resolved to ITS workspace:
//   - the caller is a member of that workspace  -> member mode: the route runs exactly as before;
//   - the caller is a guest of that workspace   -> guest mode: only routes on the allow-list below run, and they
//     answer with allow-listed DTOs; every other route is a 404 (the same body as an unknown target);
//   - neither                                   -> 404.
// Routes with no resolvable target (user-scoped routes) run for anyone who is a member somewhere; a caller who is
// ONLY a guest reaches just USER_SCOPED_GUEST_ROUTES. Callers who are not a guest anywhere skip all of this.
// Deny is the default: a route added later is a 404 for guests until it is deliberately allow-listed here.

type TargetKind = 'page' | 'block' | 'comment' | 'image' | 'file' | 'database' | 'view' | 'teamspace' | 'workspace';

export interface GateTarget {
  kind: TargetKind;
  id: string;
}

export interface GateRow {
  workspace_id: string;
  page_id: string | null;
  is_member: boolean;
  is_guest: boolean;
}

/** Guest-mode handler: answers the request itself with an allow-listed DTO, or 'pass' to let a guest-safe route run. */
type GuestHandler = 'pass' | ((req: FastifyRequest, reply: FastifyReply, target: GateRow) => Promise<unknown>);

const SEGMENT_KIND: Record<string, TargetKind> = {
  pages: 'page',
  rows: 'page',
  blocks: 'block',
  comments: 'comment',
  images: 'image',
  files: 'file',
  databases: 'database',
  views: 'view',
  teamspaces: 'teamspace',
  workspaces: 'workspace',
};

export function normalizeRoute(url: string): string {
  return url.startsWith('/api/') ? url.slice('/api'.length) : url;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null;
}

/** The route's target, from its first `/<collection>/:param` segment, else body.pageId, else a workspaceId. */
export function resolveTarget(route: string, params: unknown, query: unknown, body: unknown): GateTarget | null {
  const segs = route.split('/');
  const p = (params ?? {}) as Record<string, unknown>;
  if (segs.length >= 3 && segs[2].startsWith(':')) {
    const kind = Object.hasOwn(SEGMENT_KIND, segs[1]) ? SEGMENT_KIND[segs[1]] : undefined;
    const id = str(p[segs[2].slice(1)]);
    if (kind && id) return { kind, id };
  }
  const b = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const q = query !== null && typeof query === 'object' ? (query as Record<string, unknown>) : {};
  const pageId = str(b.pageId);
  if (pageId) return { kind: 'page', id: pageId };
  const ws = str(q.workspaceId) ?? str(b.workspaceId);
  if (ws) return { kind: 'workspace', id: ws };
  return null;
}

function notFound(reply: FastifyReply) {
  return reply.status(404).send({ error: 'not found' });
}

/** Run a guest read; a NotFoundError (no current grant) becomes the gate's 404, anything else propagates. */
export async function orNotFound<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof NotFoundError) return notFound(reply);
    throw e;
  }
}

/**
 * Require a CURRENT grant on the target's page before any guest handler runs. A NotFoundError (no current grant)
 * becomes the gate's 404, so a real but ungranted page answers exactly like an unknown id (pen test 2026-11-29
 * L1: an invalid body must not reveal that the target exists). Returns false (and the 404 is already sent) when
 * there is no grant; true when the handler may run.
 */
async function requireCurrentGrant(reply: FastifyReply, userId: string, pageId: string): Promise<boolean> {
  try {
    await getGuestPage(userId, pageId);
    return true;
  } catch (e) {
    if (e instanceof NotFoundError) {
      notFound(reply);
      return false;
    }
    throw e;
  }
}

const guestBlockUpdateSchema = z
  .object({
    content: z.string().nullable(),
    baseVersion: z.number().int().min(1).optional(),
    force: z.boolean().optional(),
    type: z.literal('doc').optional(),
  })
  .strict();
const guestBlockCreateSchema = z
  .object({ pageId: z.string().min(1), type: z.literal('doc'), content: z.string().nullable().optional() })
  .strict();
const guestCommentSchema = z.object({
  // Trimmed like the member path (comments/service.ts validateBody, JS trim): whitespace-only is refused.
  body: z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1).max(4000)),
  blockId: z.string().min(1).nullable().optional(),
  parentId: z.string().min(1).nullable().optional(),
});

/** Sanitise and clean-check a guest document; null means "send the reply already written". */
function prepareGuestDoc(reply: FastifyReply, content: string | null | undefined): string | null {
  let sanitized: string;
  try {
    sanitized = contentToStore('doc', content ?? '') as string;
  } catch {
    // contentToStore refuses with InvalidDocumentError (bad JSON, wrong root, too deep or too large).
    reply.status(400).send({ error: 'document too deeply nested or too large' });
    return null;
  }
  if (docHasGuestUnsafeNodes(sanitized)) {
    reply.status(400).send({ error: GUEST_CLEAN_DOC_MESSAGE });
    return null;
  }
  return sanitized;
}

/** Map a refused guest write: no current edit grant -> 403, page gone -> 404, anything else propagates. */
export function guestWriteError(reply: FastifyReply, e: unknown): FastifyReply {
  try {
    return mapGuestDbError(e);
  } catch (mapped) {
    if (mapped instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
    if (mapped instanceof NotFoundError) return notFound(reply);
    throw mapped;
  }
}

/** Test seam: runs after the handler authorised the write and before the database write (null in production). */
let beforeGuestWriteHook: (() => Promise<void>) | null = null;
export function setBeforeGuestWriteHookForTest(fn: (() => Promise<void>) | null): void {
  beforeGuestWriteHook = fn;
}

const refuseGuestSave = (req: FastifyRequest, reply: FastifyReply, pageId: string, content: string | null | undefined, currentVersion: number) =>
  refuseSave(req, reply, 409, { error: 'conflict', currentVersion }, { pageId, content });

const refusedForOthers = (req: FastifyRequest, reply: FastifyReply, pageId: string, content: string | null | undefined, e: OthersLiveError) =>
  refuseSave(req, reply, e.statusCode, { error: e.message }, { pageId, content });

async function guestDocWrite(
  req: FastifyRequest,
  reply: FastifyReply,
  pageId: string,
  content: string,
  expectedVersion: number,
  anyVersion = false,
) {
  const onlyIfAlone = wantsOnlyIfAlone(req.headers);
  if (beforeGuestWriteHook) await beforeGuestWriteHook();
  // Strict request write (review finding 2): the database re-authorises the caller in the SAME transaction that
  // projects the document, with the caller as the only acceptable actor.
  let res: { block_id: string | null; version: number; conflict: boolean };
  try {
    res = await withIdentity(req.userId!, async (tx) => {
      // Without a version check the document is replaced unseen, so the history entry that holds it must not be reused.
      if (anyVersion) await tx.$executeRawUnsafe(`SELECT set_config('app.history_own_entry', '1', true)`);
      const write = async (version: number) =>
        (
          await tx.$queryRawUnsafe<{ block_id: string | null; version: number; conflict: boolean }[]>(
            `SELECT * FROM public.guest_write_doc($1, $2, $3::integer)`,
            pageId,
            content,
            version,
          )
        )[0];
      let row = await write(expectedVersion);
      // The first call took the document lock, so the version it names stays the current one until this commits.
      if (row.conflict && anyVersion) row = await write(row.version);
      // Any live room reloads from the new document; its edits that are not saved yet are saved first.
      if (!row.conflict) await replaceLiveDoc(pageId, tx, { guest: true, onlyIfAlone });
      else if (onlyIfAlone) refuseIfOthersLive(pageId, req.userId!);
      return row;
    });
  } catch (e) {
    if (e instanceof OthersLiveError) return refusedForOthers(req, reply, pageId, content, e);
    return guestWriteError(reply, e);
  }
  if (res.conflict) return refuseGuestSave(req, reply, pageId, content, res.version);
  await saveStands(req, pageId);
  const blocks = await listGuestBlocks(req.userId!, pageId);
  return blocks.find((b) => b.id === res.block_id);
}

async function requireGuestEditor(req: FastifyRequest, pageId: string): Promise<'ok' | 'forbidden' | 'missing'> {
  const page = await getGuestPage(req.userId!, pageId).catch(missingAsNull);
  if (!page) return 'missing';
  return page.role === 'editor' && !page.locked ? 'ok' : 'forbidden';
}

/** Promise.catch handler: a NotFoundError becomes null, anything else is rethrown. */
export function missingAsNull(e: unknown): null {
  if (e instanceof NotFoundError) return null;
  throw e;
}

export const GUEST_ROUTES: Readonly<Record<string, GuestHandler>> = {
  'GET /pages/:id': (req, reply, t) => orNotFound(reply, () => getGuestPage(req.userId!, t.page_id!)),
  'GET /pages/:pageId/blocks': (req, reply, t) =>
    orNotFound(reply, async () => {
      // As for members (blocks/service.ts listBlocks): whoever may edit the page reads it with its live edits.
      if (hasLiveEdits(t.page_id!) && (await requireGuestEditor(req, t.page_id!)) === 'ok') {
        await flushCollabRoom(t.page_id!).catch(() => undefined);
      }
      return listGuestBlocks(req.userId!, t.page_id!);
    }),
  // The editor's REST-fallback poll: {id, version} of the granted page's document block only (no author ids).
  'GET /blocks/:id/version': (req, reply, t) =>
    orNotFound(reply, async () => {
      const blocks = await listGuestBlocks(req.userId!, t.page_id!);
      const block = blocks.find((b) => b.id === (req.params as { id: string }).id);
      if (!block) throw new NotFoundError();
      return { id: block.id, version: block.version };
    }),
  // Section 10, item 8: only the page itself; never parent ids or the restricted-ancestor helper.
  'GET /pages/:id/ancestors': (req, reply, t) =>
    orNotFound(reply, async () => {
      const page = await getGuestPage(req.userId!, t.page_id!);
      return { pageId: page.id, current: { id: page.id, title: page.title, icon: page.icon }, ancestors: [] };
    }),
  // Guests keep no recents: the visit is acknowledged for a readable page and nothing is stored.
  'POST /pages/:id/visit': (req, reply, t) =>
    orNotFound(reply, async () => {
      await getGuestPage(req.userId!, t.page_id!);
      return { ok: true };
    }),
  'GET /pages/:pageId/comments': (req, reply, t) => orNotFound(reply, () => listGuestComments(req.userId!, t.page_id!)),
  'POST /pages/:pageId/comments': async (req, reply, t) => {
    // The member route's per-user limit (30 a minute) applies to guests too: this handler answers before it runs.
    const rate = checkPerUserCommentRate(req.userId!);
    if (!rate.allowed) {
      reply.header('retry-after', String(rate.retryAfterSec));
      return reply.status(429).send({ error: 'rate limit exceeded' });
    }
    const p = guestCommentSchema.safeParse(req.body);
    if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
    return orNotFound(reply, async () => {
      try {
        return await createGuestComment(req.userId!, t.page_id!, p.data);
      } catch (e) {
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        if (e instanceof GuestRuleError) return reply.status(400).send({ error: e.message });
        throw e;
      }
    });
  },
  // Content writes: an 'editor' guest edits only the page's doc block, through the constrained projector.
  'POST /blocks': async (req, reply, t) => {
    const p = guestBlockCreateSchema.safeParse(req.body);
    if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
    const access = await requireGuestEditor(req, t.page_id!);
    if (access === 'missing') return notFound(reply);
    if (access === 'forbidden') return reply.status(403).send({ error: 'forbidden' });
    if (wantsKeepOnly(req.headers)) {
      const shown = (await listGuestBlocks(req.userId!, t.page_id!)).find((b) => b.type === 'doc');
      return refuseGuestSave(req, reply, t.page_id!, p.data.content, shown?.version ?? 0);
    }
    const doc = prepareGuestDoc(reply, p.data.content);
    if (doc === null) return reply;
    return guestDocWrite(req, reply, t.page_id!, doc, 0);
  },
  'PATCH /blocks/:id': async (req, reply, t) => {
    const blocks = await listGuestBlocks(req.userId!, t.page_id!).catch(missingAsNull);
    const block = blocks?.find((b) => b.id === (req.params as { id: string }).id && b.type === 'doc');
    if (!block) return notFound(reply);
    // Pen test 2026-11-29 L1: the block must be the granted page's doc block FIRST; an invalid body on any other
    // block (or a missing block) is a 404, indistinguishable from an unknown id. The granted page's doc block
    // still answers an invalid body with 400.
    const p = guestBlockUpdateSchema.safeParse(req.body);
    if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
    const access = await requireGuestEditor(req, t.page_id!);
    if (access === 'forbidden') return reply.status(403).send({ error: 'forbidden' });
    if (wantsOnlyIfAlone(req.headers)) {
      try {
        refuseIfOthersLive(t.page_id!, req.userId!);
      } catch (e) {
        return refusedForOthers(req, reply, t.page_id!, p.data.content, e as OthersLiveError);
      }
    }
    if (wantsKeepOnly(req.headers) || (p.data.baseVersion !== undefined && !p.data.force && p.data.baseVersion !== block.version)) {
      return refuseGuestSave(req, reply, t.page_id!, p.data.content, block.version);
    }
    const doc = prepareGuestDoc(reply, p.data.content);
    if (doc === null) return reply;
    return guestDocWrite(req, reply, t.page_id!, doc, block.version, p.data.force || p.data.baseVersion === undefined);
  },
  // Guest-safe as they stand: the ticket check and the image and file rows are page-pinned for guests in the
  // database (image_select / file_select guest branch: the asset's own page AND workspace). The gate still requires
  // a current grant on the target's page before passing, so their own "not found" bodies never reveal existence.
  'POST /collab/ticket': 'pass',
  'GET /images/:id': 'pass',
  'GET /files/:id': 'pass',
  'GET /files/:id/meta': 'pass',
  'POST /files/:id/stream-url': 'pass',
  'GET /pages/:id/mention-candidates': 'pass',
};

/** Routes with no target that a caller who is ONLY a guest (a member nowhere) may use. */
export const USER_SCOPED_GUEST_ROUTES: ReadonlySet<string> = new Set([
  'GET /auth/me',
  'POST /auth/change-password',
  'GET /workspaces',
  'GET /me/shared-pages',
  'POST /guest-invites/accept',
  'POST /invites/accept',
  // Gap 9: the invite page asks whether a link is for the signed-in account (match / no match only).
  'GET /invites/:token/for-me',
  // Gap 9 (review): the caller's own invite notifications, to list, accept and decline. Every read is bound
  // to the caller's id and account email by the definer functions; page notifications stay RLS-bound.
  'GET /notifications',
  'POST /notifications/:id/accept',
  'POST /notifications/:id/decline',
  'GET /notification-preferences',
  'PUT /notification-preferences/:kind',
]);

async function gateProfile(userId: string): Promise<{ is_guest: boolean; is_member: boolean }> {
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRawUnsafe<{ is_guest: boolean; is_member: boolean }[]>(`SELECT * FROM public.guest_gate_profile()`),
  );
  return rows[0];
}

async function gateTarget(userId: string, target: GateTarget): Promise<GateRow | null> {
  const rows = await withIdentity(userId, (tx) =>
    tx.$queryRawUnsafe<GateRow[]>(`SELECT * FROM public.guest_gate_target($1, $2)`, target.kind, target.id),
  );
  return rows[0] ?? null;
}

/**
 * Run the gate for an authenticated JWT request. Leaves the reply untouched when the route may run as usual;
 * otherwise sends the guest DTO response or the 404 itself (so Fastify skips the route handler).
 */
export async function runGuestGate(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const userId = req.userId!;
  const profile = await gateProfile(userId);
  if (!profile.is_guest) return;

  const route = normalizeRoute(req.routeOptions.url!);
  const key = `${req.method} ${route}`;
  const target = resolveTarget(route, req.params, req.query, req.body);

  if (target) {
    const row = await gateTarget(userId, target);
    if (row?.is_member) return;
    const handler = Object.hasOwn(GUEST_ROUTES, key) ? GUEST_ROUTES[key] : undefined;
    if (!row || !row.is_guest || !handler || !row.page_id) {
      notFound(reply);
      return;
    }
    // Require a current grant on the target's page before ANY guest handler runs (pen test 2026-11-29 L1): an
    // invalid body on a real but ungranted page must get the same 404 as an unknown id, not a 400 that reveals
    // existence. Pass-through routes then answer with their own "not found" bodies (section 10, item 7).
    if (!(await requireCurrentGrant(reply, userId, row.page_id!))) return;
    if (handler === 'pass') return;
    const result = await handler(req, reply, row);
    if (!reply.sent) reply.send(result);
    return;
  }

  if (profile.is_member) return;
  if (USER_SCOPED_GUEST_ROUTES.has(key)) return;
  notFound(reply);
}
