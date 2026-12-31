// Who may move a page, and where to (2026-12-22). One set of rules, used twice: PATCH /pages/:id/move-space enforces
// it, and page objects (canMoveSpace, canMoveTree) and GET /pages/:id/move-targets report it, so the web app offers
// "Move to" exactly when a move would be accepted. test/move-rights.test.ts makes every move for real and compares.
import { Prisma } from '@prisma/client';
import { guestsLosingAccess } from '../guests/service.ts';
import { withIdentity } from '../middleware/auth.ts';
import { NotFoundError, can, getMemberRole, type Role } from '../permissions.ts';

/** The person asking, and what they hold in one workspace. */
export interface MoveCaller {
  userId: string;
  role: Role | null;
  /** Teamspace id to the caller's role in it; teamspaces they are not in are absent. */
  teamspaceRoles: ReadonlyMap<string, string>;
  /** Pages shared with the caller with an editor grant. */
  editorGrants: ReadonlySet<string>;
}

export interface MovablePage {
  id: string;
  visibility: string;
  teamspaceId: string | null;
  createdBy: string | null;
  locked: boolean;
  databaseId: string | null;
}

export interface MoveRights {
  /** PATCH /pages/:id/move-space accepts this page (at least for "workspace"). */
  canMoveSpace: boolean;
  /** The page can be moved inside its own space, and can take a page of that space as a sub-page. */
  canMoveTree: boolean;
}

export interface MoveTargets {
  workspace: boolean;
  private: boolean;
  teamspaceIds: string[];
  /** Only when the caller may make the page private: who would lose it, or a page that moves along. Guests by name, open invites by masked address. */
  losesAccess?: { guests: string[]; invites: string[] };
}

const MAX_MOVE_TREE = 10000;
/** How many pages isHeldInSpace reads inside one page before it uses the list version instead. */
const MAX_LOOK_INSIDE = 1000;

export async function loadMoveCaller(tx: Prisma.TransactionClient, userId: string, workspaceId: string): Promise<MoveCaller> {
  const role = await getMemberRole(tx, userId, workspaceId);
  if (!can(role, 'content.write')) return { userId, role, teamspaceRoles: new Map(), editorGrants: new Set() };
  const teams = await tx.teamspaceMember.findMany({
    where: { userId, teamspace: { workspaceId } },
    select: { teamspaceId: true, role: true },
  });
  const grants = await tx.pagePermission.findMany({
    where: { userId, workspaceId, role: 'editor' },
    select: { pageId: true },
  });
  return {
    userId,
    role,
    teamspaceRoles: new Map(teams.map((t) => [t.teamspaceId, t.role])),
    editorGrants: new Set(grants.map((g) => g.pageId)),
  };
}

const isAdmin = (caller: MoveCaller) => can(caller.role, 'members.manage');

/** A page may be put into a teamspace by its owners and editors, and by a workspace owner or admin who is in it. */
export function mayAddToTeamspace(caller: MoveCaller, teamspaceId: string | null): boolean {
  const role = teamspaceId === null ? undefined : caller.teamspaceRoles.get(teamspaceId);
  return role !== undefined && (isAdmin(caller) || role === 'owner' || role === 'editor');
}

/**
 * The database's own write rule (can_write_page_by_id in rls.sql) for a page the caller can see. It is repeated here
 * because calling that function for each page of the sidebar list made the list several times slower (316 ms on top of
 * 69 ms for 5,000 pages); a test compares the two for every page and person.
 */
export function mayWritePage(caller: MoveCaller, page: MovablePage): boolean {
  if (!can(caller.role, 'content.write') || (page.locked && !isAdmin(caller))) return false;
  if (caller.editorGrants.has(page.id)) return true;
  if (page.visibility === 'private') return page.createdBy === caller.userId;
  if (page.visibility === 'teamspace') return mayAddToTeamspace(caller, page.teamspaceId);
  return page.visibility === 'workspace';
}

/**
 * Taking a page out of its space: its creator, or for a page that is not private a workspace owner or admin or an owner
 * of its teamspace; and always only someone who can write the page.
 */
export function mayLeaveSpace(caller: MoveCaller, page: MovablePage): boolean {
  if (!mayWritePage(caller, page)) return false;
  if (page.createdBy === caller.userId) return true;
  return page.visibility !== 'private' && (isAdmin(caller) || caller.teamspaceRoles.get(page.teamspaceId ?? '') === 'owner');
}

/** Moving inside the space (or taking a sub-page): anyone who can write the page. Database rows are not in the tree. */
export function mayMoveInTree(caller: MoveCaller, page: MovablePage): boolean {
  if (page.databaseId !== null || !mayWritePage(caller, page)) return false;
  return page.visibility !== 'teamspace' || mayAddToTeamspace(caller, page.teamspaceId);
}

/** What holds a page `p` in its space, and with it every page above it: see pagesHeldInSpace. */
const holds = (caller: MoveCaller) => Prisma.sql`(
  (p.locked AND NOT ${isAdmin(caller)}::boolean)
  OR (p.id = ANY(${[...caller.editorGrants]}::text[]) AND p.visibility = 'private' AND p.created_by IS DISTINCT FROM ${caller.userId})
)`;

/**
 * Pages that cannot change space because of a page inside them (sub-pages, database rows and trash included): a locked
 * one, unless the caller is an owner or admin, or someone else's private page the caller holds an editor grant on (only
 * its creator may change its space: trg_page_private_scope_guard). Walks up from those few pages, in one query. Each
 * step looks its page up by id (LIMIT 1 keeps the planner from joining the whole table, whose row level security check
 * runs per page: that took 3 s for 25,000 pages).
 */
export async function pagesHeldInSpace(tx: Prisma.TransactionClient, caller: MoveCaller, workspaceId: string): Promise<Set<string>> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE held(id) AS (
      SELECT p.id FROM pages p WHERE p.workspace_id = ${workspaceId} AND ${holds(caller)}
      UNION
      SELECT up.id
        FROM held h
        CROSS JOIN LATERAL (SELECT parent_id, database_id FROM pages WHERE id = h.id AND workspace_id = ${workspaceId} LIMIT 1) p
        LEFT JOIN LATERAL (SELECT page_id FROM databases WHERE id = p.database_id AND workspace_id = ${workspaceId} LIMIT 1) d ON true
        CROSS JOIN LATERAL (VALUES (p.parent_id), (d.page_id)) up(id)
       WHERE up.id IS NOT NULL
    )
    SELECT id FROM held
  `;
  return new Set(rows.map((r) => r.id));
}

/**
 * The page and everything that moves with it (sub-pages and the rows of databases on any of them), at most `limit`, each
 * with whether it holds the pages above it in their space. One lookup by parent and one by database per page (OFFSET 0
 * keeps them apart, for the reason given above).
 */
async function lookInside(tx: Prisma.TransactionClient, caller: MoveCaller, page: { id: string; workspaceId: string }, limit: number) {
  return tx.$queryRaw<{ id: string; held: boolean }[]>`
    WITH RECURSIVE tree(id, held) AS (
      SELECT p.id, ${holds(caller)} FROM pages p WHERE p.id = ${page.id} AND p.workspace_id = ${page.workspaceId}
      UNION
      SELECT child.id, child.held
        FROM tree t
        CROSS JOIN LATERAL (
          (SELECT p.id, ${holds(caller)} AS held FROM pages p WHERE p.parent_id = t.id AND p.workspace_id = ${page.workspaceId} OFFSET 0)
          UNION ALL
          (SELECT p.id, ${holds(caller)} FROM databases d JOIN pages p ON p.database_id = d.id AND p.workspace_id = ${page.workspaceId}
            WHERE d.page_id = t.id AND d.workspace_id = ${page.workspaceId} OFFSET 0)
        ) child
    )
    SELECT id, held FROM tree LIMIT ${limit}
  `;
}

/**
 * pagesHeldInSpace for one page the caller can see: the same answer, but found by looking inside the page, so it does
 * not get slower with every locked page elsewhere (1 s to open any page with 12,500 of them). Looking inside a page
 * with a great many pages is the slower way (1 s for 25,000), so from MAX_LOOK_INSIDE on the list version answers.
 */
export async function isHeldInSpace(tx: Prisma.TransactionClient, caller: MoveCaller, page: { id: string; workspaceId: string }): Promise<boolean> {
  const inside = await lookInside(tx, caller, page, MAX_LOOK_INSIDE + 1);
  if (inside.some((p) => p.held)) return true;
  return inside.length > MAX_LOOK_INSIDE && (await pagesHeldInSpace(tx, caller, page.workspaceId)).has(page.id);
}

/** What moves with the page to another space, or why it cannot: 'held' (see pagesHeldInSpace) or 'too large'. */
export async function movedPageIds(
  tx: Prisma.TransactionClient,
  caller: MoveCaller,
  page: { id: string; workspaceId: string },
): Promise<string[] | 'held' | 'too large'> {
  const inside = await lookInside(tx, caller, page, MAX_MOVE_TREE + 1);
  if (inside.length > MAX_MOVE_TREE) return 'too large';
  return inside.some((p) => p.held) ? 'held' : inside.map((p) => p.id);
}

/** A private page is visible to its creator only, so only the creator may make one, and of nothing but their own pages. */
export async function mayMakePrivate(
  tx: Prisma.TransactionClient,
  caller: MoveCaller,
  page: { createdBy: string | null },
  ids: string[],
): Promise<boolean> {
  if (page.createdBy !== caller.userId) return false;
  const other = await tx.page.findFirst({
    where: { id: { in: ids }, OR: [{ createdBy: null }, { createdBy: { not: caller.userId } }] },
    select: { id: true },
  });
  return other === null;
}

/** Of the pages that move along, those that a move to private makes private: all but the ones that are private already. */
export async function pagesMadePrivate(tx: Prisma.TransactionClient, ids: string[]): Promise<Array<{ id: string; deletedAt: Date | null }>> {
  return tx.$queryRaw`SELECT id, deleted_at AS "deletedAt" FROM pages WHERE id = ANY(${ids}::text[]) AND visibility <> 'private'`;
}

/** Adds canMoveSpace and canMoveTree to pages of one workspace, with a fixed number of queries whatever their number. */
export async function withMoveRights<P extends MovablePage>(
  tx: Prisma.TransactionClient,
  userId: string,
  workspaceId: string,
  pages: P[],
): Promise<Array<P & MoveRights>> {
  const caller = await loadMoveCaller(tx, userId, workspaceId);
  const leaves = pages.map((p) => mayLeaveSpace(caller, p));
  let held = new Set<string>();
  if (leaves.includes(true)) {
    if (pages.length > 1) held = await pagesHeldInSpace(tx, caller, workspaceId);
    else if (await isHeldInSpace(tx, caller, { id: pages[0].id, workspaceId })) held.add(pages[0].id);
  }
  return pages.map((p, i) => ({ ...p, canMoveSpace: leaves[i] && !held.has(p.id), canMoveTree: mayMoveInTree(caller, p) }));
}

/** The pages of GET /pages and GET /pages/:id (the web app's own routes) with their move flags. */
export async function addMoveRights<P extends MovablePage>(userId: string, workspaceId: string, pages: P[]): Promise<Array<P & MoveRights>> {
  return withIdentity(userId, (tx) => withMoveRights(tx, userId, workspaceId, pages));
}

/** GET /pages/:id/move-targets: the spaces PATCH /pages/:id/move-space would accept from this caller for this page. */
export async function listMoveTargets(userId: string, pageId: string): Promise<MoveTargets> {
  return withIdentity(userId, async (tx) => {
    const page = await tx.page.findFirst({
      where: { id: pageId, deletedAt: null },
      select: { id: true, workspaceId: true, visibility: true, teamspaceId: true, createdBy: true, locked: true, databaseId: true },
    });
    if (!page) throw new NotFoundError();
    const none: MoveTargets = { workspace: false, private: false, teamspaceIds: [] };
    const caller = await loadMoveCaller(tx, userId, page.workspaceId);
    if (!mayLeaveSpace(caller, page)) return none;
    const ids = await movedPageIds(tx, caller, page);
    if (typeof ids === 'string') return none;
    const mayBePrivate = await mayMakePrivate(tx, caller, page, ids);
    const losing = mayBePrivate ? (await pagesMadePrivate(tx, ids)).map((p) => p.id) : [];
    return {
      workspace: true,
      private: mayBePrivate,
      teamspaceIds: [...caller.teamspaceRoles.keys()].filter((id) => mayAddToTeamspace(caller, id)),
      ...(mayBePrivate ? { losesAccess: await guestsLosingAccess(tx, page.workspaceId, losing) } : {}),
    };
  });
}
