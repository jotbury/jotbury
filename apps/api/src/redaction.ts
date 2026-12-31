import type { Prisma } from '@prisma/client';

/**
 * Pen-test finding L-1 (2026-12-18, option (a)): a workspace owner or admin must never learn the id of a page, row,
 * database or comment they cannot read, from webhook delivery history or from the audit log (list and CSV). Both views
 * name content by id, so both go through this one rule.
 *
 * Every id an entry carries is redacted ON ITS OWN: an id the caller can read stays, one it cannot is removed. Ids of
 * things that exist only for one piece of content (a block, grant, share link, version, property or view of a database)
 * are "dependent": they go when any content id of the entry is hidden, because they would still name that content.
 * `META_KEYS` classifies EVERY meta key any audit emitter writes; a test scans the source and fails when an emitter
 * writes a key that is not listed here, so a new id-bearing key cannot slip through unclassified.
 */

export type MetaKeyClass =
  /** string id of a page */
  | 'page'
  /** array of page ids */
  | 'pages'
  /** string id of a database */
  | 'database'
  /** names part of the entry's own content (block, grant, share, version, suggestion, property, reason); goes with it */
  | 'dependent'
  /** carries no id of readable-or-not content (counts, flags, roles, user or teamspace ids, field names, ...) */
  | 'plain';

export const META_KEYS: Readonly<Record<string, MetaKeyClass>> = {
  pageId: 'page',
  parentId: 'page',
  duplicatedFrom: 'page',
  sourcePageId: 'page',
  pageIds: 'pages',
  databaseId: 'database',
  blockId: 'dependent',
  grantId: 'dependent',
  shareId: 'dependent',
  versionId: 'dependent',
  suggestionId: 'dependent',
  propertyIds: 'dependent',
  backPropertyId: 'dependent',
  deletedBackId: 'dependent',
  reason: 'dependent',
  /** Of a refused live edit, in an entry without a workspace of its own. No reader of the app gets such an entry (the row
   *  rule of audit_log wants a workspace). Should one ever, it goes with the page. */
  workspaceId: 'dependent',
  accessEnded: 'plain',
  action: 'plain',
  ambiguousSender: 'plain',
  asCopy: 'plain',
  changed: 'plain',
  connectionId: 'plain',
  count: 'plain',
  databaseCount: 'plain',
  databaseFilter: 'plain',
  defaultRole: 'plain',
  deletedCount: 'plain',
  domain: 'plain',
  emailDomain: 'plain',
  emailHash: 'plain',
  enabled: 'plain',
  event: 'plain',
  events: 'plain',
  fields: 'plain',
  fileCount: 'plain',
  fromPermission: 'plain',
  fromRole: 'plain',
  fromVisibility: 'plain',
  granteeId: 'plain',
  granteeIds: 'plain',
  guest: 'plain',
  guestCount: 'plain',
  imageCount: 'plain',
  inputLength: 'plain',
  inviteCount: 'plain',
  inviteIds: 'plain',
  isReply: 'plain',
  kind: 'plain',
  language: 'plain',
  level: 'plain',
  locked: 'plain',
  memberUserId: 'plain',
  mentionCount: 'plain',
  mime: 'plain',
  missingAssetCount: 'plain',
  movedCount: 'plain',
  name: 'plain',
  neverExpires: 'plain',
  newOptions: 'plain',
  newProperties: 'plain',
  op: 'plain',
  pageCount: 'plain',
  pages: 'plain',
  permission: 'plain',
  previousRole: 'plain',
  readsUntrustedContent: 'plain',
  reasonCount: 'plain',
  restoredCount: 'plain',
  role: 'plain',
  rotatedSecret: 'plain',
  rotatedToken: 'plain',
  rowCount: 'plain',
  rows: 'plain',
  scope: 'plain',
  scopes: 'plain',
  self: 'plain',
  sent: 'plain',
  sizeBytes: 'plain',
  softDelete: 'plain',
  sourceCount: 'plain',
  teamspaceId: 'plain',
  template: 'plain',
  templateId: 'plain',
  tone: 'plain',
  tool: 'plain',
  toPermission: 'plain',
  toRole: 'plain',
  toVisibility: 'plain',
  totalBytes: 'plain',
  trashedCount: 'plain',
  type: 'plain',
  typeChanged: 'plain',
  visibility: 'plain',
};

/** Target types whose id belongs to a database (resolved through meta.databaseId) or a page (meta.pageId). */
const DATABASE_TIED_TARGETS: ReadonlySet<string> = new Set(['database_property', 'database_view']);
const PAGE_TIED_TARGETS: ReadonlySet<string> = new Set(['file', 'image']);

export interface Entry {
  targetType: string | null;
  targetId: string | null;
  meta?: unknown;
  /** A webhook payload's databaseId (row events). */
  databaseId?: unknown;
}

export interface Guards {
  pages: string[];
  databases: string[];
  comments: string[];
}

export interface ReadableContent {
  pages: ReadonlySet<string>;
  databases: ReadonlySet<string>;
  comments: ReadonlySet<string>;
}

const asId = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

function metaObject(meta: unknown): Record<string, unknown> {
  return meta !== null && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
}

/** Every content id an entry carries (target, classified meta keys, payload databaseId), for one batched lookup. */
export function guardsOf(entry: Entry): Guards {
  const meta = metaObject(entry.meta);
  const g: Guards = { pages: [], databases: [], comments: [] };
  const push = (list: string[], v: unknown): void => {
    const id = asId(v);
    if (id) list.push(id);
  };
  if (entry.targetType === 'page' || entry.targetType === 'row') push(g.pages, entry.targetId);
  else if (entry.targetType === 'database') push(g.databases, entry.targetId);
  else if (entry.targetType === 'comment') push(g.comments, entry.targetId);
  for (const [key, value] of Object.entries(meta)) {
    const cls = META_KEYS[key];
    if (cls === 'page') push(g.pages, value);
    else if (cls === 'database') push(g.databases, value);
    else if (cls === 'pages' && Array.isArray(value)) for (const v of value) push(g.pages, v);
  }
  push(g.databases, entry.databaseId);
  return g;
}

/** Which of the guarded ids the caller can read: one query per kind, however many entries there are. */
export async function readableContent(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  guards: Guards[],
): Promise<ReadableContent> {
  const pageIds = [...new Set(guards.flatMap((g) => g.pages))];
  const databaseIds = [...new Set(guards.flatMap((g) => g.databases))];
  const commentIds = [...new Set(guards.flatMap((g) => g.comments))];
  const [pages, databases, comments] = await Promise.all([
    pageIds.length === 0 ? [] : tx.page.findMany({ where: { id: { in: pageIds }, workspaceId }, select: { id: true } }),
    databaseIds.length === 0
      ? []
      : tx.database.findMany({ where: { id: { in: databaseIds }, workspaceId, page: { deletedAt: null } }, select: { id: true } }),
    commentIds.length === 0 ? [] : tx.comment.findMany({ where: { id: { in: commentIds }, workspaceId }, select: { id: true } }),
  ]);
  return {
    pages: new Set(pages.map((p) => p.id)),
    databases: new Set(databases.map((d) => d.id)),
    comments: new Set(comments.map((c) => c.id)),
  };
}

export interface Redacted {
  /** The target id, or null when the caller cannot read what it names. */
  targetId: string | null;
  /** The meta with each unreadable id (and everything dependent on hidden content) removed; null when the entry had none. */
  meta: Record<string, unknown> | null;
  /** The payload databaseId, or null when unreadable (undefined when the entry had none). */
  databaseId: unknown;
  /** True when any id of the entry was hidden (a webhook payload's auditId goes with it). */
  anyHidden: boolean;
}

/** Redact each id of one entry independently. Unresolvable ids (gone, or tied to a database/page not named) are hidden. */
export function redactEntry(entry: Entry, readable: ReadableContent): Redacted {
  const meta = entry.meta === null || entry.meta === undefined ? null : metaObject(entry.meta);
  const m = meta ?? {};

  let targetHidden = false;
  if (entry.targetId) {
    if (entry.targetType === 'page' || entry.targetType === 'row') targetHidden = !readable.pages.has(entry.targetId);
    else if (entry.targetType === 'database') targetHidden = !readable.databases.has(entry.targetId);
    else if (entry.targetType === 'comment') targetHidden = !readable.comments.has(entry.targetId);
    else if (entry.targetType !== null && DATABASE_TIED_TARGETS.has(entry.targetType)) {
      const db = asId(m.databaseId);
      targetHidden = db === null || !readable.databases.has(db);
    } else if (entry.targetType !== null && PAGE_TIED_TARGETS.has(entry.targetType)) {
      const page = asId(m.pageId);
      targetHidden = page === null || !readable.pages.has(page);
    }
  }

  let anyHidden = targetHidden;
  const kept: Record<string, unknown> = {};
  const dependent: string[] = [];
  for (const [key, value] of Object.entries(m)) {
    const cls = META_KEYS[key];
    if (cls === 'page' || cls === 'database') {
      const id = asId(value);
      const ok = id !== null && (cls === 'page' ? readable.pages.has(id) : readable.databases.has(id));
      if (ok) kept[key] = value;
      else anyHidden = true;
    } else if (cls === 'pages') {
      const ids = Array.isArray(value) ? value : [];
      const visible = ids.filter((v) => typeof v === 'string' && readable.pages.has(v));
      if (visible.length !== ids.length || !Array.isArray(value)) anyHidden = true;
      kept[key] = visible;
    } else if (cls === 'dependent') {
      dependent.push(key);
    } else {
      kept[key] = value;
    }
  }
  const dbId = asId(entry.databaseId);
  const payloadDbHidden = dbId !== null && !readable.databases.has(dbId);
  if (payloadDbHidden) anyHidden = true;
  if (!anyHidden) for (const key of dependent) kept[key] = m[key];

  return {
    targetId: targetHidden ? null : (entry.targetId ?? null),
    meta: meta === null ? null : kept,
    databaseId: payloadDbHidden ? null : entry.databaseId,
    anyHidden,
  };
}
