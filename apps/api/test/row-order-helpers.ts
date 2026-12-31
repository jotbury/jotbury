// Shared fixtures for the row-order test files. Not a test file itself.
//
// Rows are seeded with SQL (thousands of creates through the API would take minutes); every move, insert, duplicate and
// read under test goes through the real API. `ListModel` is the reference: a plain array of ids.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { auth, registerActor, type Actor, type App } from './guests-helpers.ts';

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export async function call(app: App, token: string, method: Method, url: string, payload?: unknown) {
  const res = await app.inject({ method, url, headers: auth(token), ...(payload === undefined ? {} : { payload: payload as Json }) });
  const isJson = (res.headers['content-type'] ?? '').toString().includes('json');
  return { status: res.statusCode, text: res.body, body: (isJson ? JSON.parse(res.body) : null) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export async function ok(app: App, token: string, method: Method, url: string, payload?: unknown): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await call(app, token, method, url, payload);
  assert.equal(r.status, 200, `${method} ${url.slice(0, 120)}: ${r.status} ${r.text.slice(0, 300)}`);
  return r.body;
}

/** The positions the app gave rows until 2026-12-22: every new row got the last one plus one more "V". */
export const legacyAppended = (n: number): string[] => Array.from({ length: n }, (_, i) => 'V'.repeat(i + 1));

/** What one drag or duplicate left behind until 2026-12-22 in a database of any size: 62 different positions at most. */
export function legacyRenumbered(n: number): string[] {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
  if (n === 1) return ['1'];
  return Array.from({ length: n }, (_, i) => alphabet[1 + Math.round((i * 61) / (n - 1))]);
}

/** All equal: there is no room anywhere, so whatever is put between two of them renumbers the list, under any collation. */
export const legacyEqual = (n: number): string[] => Array.from({ length: n }, () => 'V');

export interface Fixture {
  actor: Actor;
  databaseId: string;
  hostPageId: string;
  viewId: string;
  ids: string[];
}

/** Insert rows straight into the database, titled "row 1", "row 2", ... in the given order of positions. */
export async function seedRows(
  su: pg.Client,
  databaseId: string,
  positions: readonly string[],
  opts: { visibility?: string; createdBy?: string } = {},
): Promise<string[]> {
  const ids = positions.map(() => randomUUID());
  await su.query(
    `INSERT INTO pages (id, workspace_id, database_id, title, position, visibility, created_by, updated_by, updated_at)
     SELECT s.id, d.workspace_id, d.id, 'row ' || s.n, s.position, COALESCE($4, h.visibility), COALESCE($5, h.created_by), h.created_by, now()
       FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS s(id, position, n)
       JOIN databases d ON d.id = $1 JOIN pages h ON h.id = d.page_id`,
    [databaseId, ids, positions, opts.visibility ?? null, opts.createdBy ?? null],
  );
  return ids;
}

export async function databaseFixture(app: App, su: pg.Client, positions: readonly string[], actor?: Actor): Promise<Fixture> {
  const who = actor ?? (await registerActor(app, 'order'));
  const db = await ok(app, who.token, 'POST', `/workspaces/${who.workspaceId}/databases`, { name: 'Order' });
  const views = await ok(app, who.token, 'GET', `/databases/${db.id}/views`);
  await seedRows(su, db.id, positions);
  return { actor: who, databaseId: db.id, hostPageId: db.pageId, viewId: views[0].id, ids: await storedOrder(su, db.id) };
}

/** The order the server sorts the live rows in, whoever may read them. */
export async function storedOrder(su: pg.Client, databaseId: string): Promise<string[]> {
  const { rows } = await su.query<{ id: string }>(
    `SELECT id FROM pages WHERE database_id = $1 AND deleted_at IS NULL AND NOT is_archived ORDER BY position, id`,
    [databaseId],
  );
  return rows.map((r) => r.id);
}

/** Every page of a row list, as "Load more" fetches them: no row may be missing or repeated. */
export async function listAll(app: App, token: string, url: string, limit = 200): Promise<Json[]> {
  const items: Json[] = [];
  let cursor: string | null = null;
  do {
    const res: Json = await ok(app, token, 'GET', `${url}?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    items.push(...res.items);
    cursor = res.nextCursor;
  } while (cursor);
  return items;
}

/** A small deterministic random generator, so a failing run can be repeated from its seed. */
export function randomFrom(seed: number): (max: number) => number {
  let a = seed >>> 0;
  return (max) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % max;
  };
}

export class ListModel {
  ids: string[];
  constructor(ids: readonly string[]) {
    this.ids = [...ids];
  }
  insertAfter(anchor: string, id: string): void {
    this.ids.splice(this.ids.indexOf(anchor) + 1, 0, id);
  }
  append(id: string): void {
    this.ids.push(id);
  }
  /** Move a row directly after or directly before another one. */
  move(id: string, side: 'after' | 'before', anchor: string): void {
    this.ids.splice(this.ids.indexOf(id), 1);
    this.ids.splice(this.ids.indexOf(anchor) + (side === 'after' ? 1 : 0), 0, id);
  }
  /** What a list of some of the rows means: those rows, in that order, in the places they took up between them. */
  arrange(orderedIds: readonly string[]): void {
    const listed = new Set(orderedIds);
    let next = 0;
    this.ids = this.ids.map((id) => (listed.has(id) ? orderedIds[next++] : id));
  }
}

/** The list a browser tab ends up with when the row at `from` is dropped on the row at `to` (TableView's rule). */
export function dropResult(loaded: readonly string[], from: number, to: number): string[] {
  const next = [...loaded];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}
