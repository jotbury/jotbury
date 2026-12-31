// A move that had to wait is decided again on what is true when its turn comes (2026-12-22). A role taken away, or a
// page locked, while the move waited for the page's lock used to end in "ok" with nothing moved, or in a 500.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Prisma } from '@prisma/client';
import { type Actor, type App, SUPER_CFG, addMember, auth, registerActor } from './guests-helpers.ts';
import { buildApp } from '../src/app.ts';
import { refusedWrite } from '../src/databases/page-access.ts';
import { appUserPrisma } from '../src/db.ts';
import { ForbiddenError } from '../src/permissions.ts';

let app: App;
let db: pg.Client;
let W: string;
let T: string;
const who = {} as Record<'owner' | 'author' | 'other', Actor>;

const FORBIDDEN = { status: 403, body: { error: 'forbidden' } };
const NOT_FOUND = { status: 404, body: { error: 'page not found' } };

async function call(a: Actor, method: 'POST' | 'PATCH', url: string, payload: object) {
  const res = await app.inject({ method, url, headers: auth(a.token), payload });
  return { status: res.statusCode, body: JSON.parse(res.body) as Record<string, any> };
}

async function newPage(title: string, space: 'workspace' | 'T', parentId: string | null = null): Promise<string> {
  const where = space === 'T' ? { visibility: 'teamspace', teamspaceId: T } : { visibility: 'workspace' };
  const r = await call(who.author, 'POST', `/workspaces/${W}/pages`, { title, parentId, ...where });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
}

const place = async (id: string) =>
  (await db.query('SELECT visibility, teamspace_id, parent_id, position, title FROM pages WHERE id = $1', [id])).rows[0];

/** The author's rights as they were before a test took them away. */
async function restoreAuthor() {
  await db.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor')
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'editor'`,
    [W, who.author.userId],
  );
  await db.query(
    `INSERT INTO teamspace_members (teamspace_id, user_id, role) VALUES ($1, $2, 'editor')
     ON CONFLICT (teamspace_id, user_id) DO UPDATE SET role = 'editor'`,
    [T, who.author.userId],
  );
}

/** Start `move` while another transaction holds `pages`; when it waits, `change` something in that transaction and commit. */
async function whileWaiting<R>(pages: string[], move: () => Promise<R>, change: () => Promise<unknown>): Promise<R> {
  await db.query('BEGIN');
  await db.query('SELECT 1 FROM pages WHERE id = ANY($1) FOR UPDATE', [pages]);
  const pid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
  const result = move();
  const look = new pg.Client(SUPER_CFG);
  await look.connect();
  try {
    for (let i = 0; ; i += 1) {
      assert.ok(i < 400, 'the move never waited');
      const { rowCount } = await look.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
      if (rowCount) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    await change();
  } finally {
    await look.end();
    await db.query('COMMIT');
  }
  return result;
}

/** Run `change` (committed on its own) right before the move's own write `method`, after everything was checked. */
async function rightBefore<R>(method: 'update' | 'updateMany', change: () => Promise<unknown>, move: () => Promise<R>): Promise<R> {
  const real = appUserPrisma.$transaction;
  let writes = 0;
  appUserPrisma.$transaction = ((fn: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: object) =>
    (real as (f: unknown, o?: object) => Promise<unknown>).call(
      appUserPrisma,
      (tx: Prisma.TransactionClient) => {
        const write = async (args: never) => {
          if (++writes === 1) await change();
          return (tx.page[method] as (a: never) => Promise<unknown>)(args);
        };
        const page = new Proxy(tx.page, { get: (t, key) => (key === method ? write : Reflect.get(t, key)) });
        return fn(new Proxy(tx, { get: (t, key) => (key === 'page' ? page : Reflect.get(t, key)) }));
      },
      options,
    )) as typeof real;
  try {
    const r = await move();
    assert.ok(writes > 0, `the move never came to page.${method}`);
    return r;
  } finally {
    appUserPrisma.$transaction = real;
  }
}

const lock = (id: string) => db.query('UPDATE pages SET locked = true WHERE id = $1', [id]);
const trash = (id: string) => db.query('UPDATE pages SET deleted_at = now() WHERE id = $1', [id]);
const teamRole = (role: string) => db.query('UPDATE teamspace_members SET role = $3 WHERE teamspace_id = $1 AND user_id = $2', [T, who.author.userId, role]);
const workspaceRole = (role: string, of: Actor = who.author) => db.query('UPDATE workspace_members SET role = $3::"Role" WHERE workspace_id = $1 AND user_id = $2', [W, of.userId, role]);
const removeMember = () => db.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [W, who.author.userId]);

before(async () => {
  app = buildApp();
  db = new pg.Client(SUPER_CFG);
  await db.connect();
  who.owner = await registerActor(app, 'race-owner');
  W = who.owner.workspaceId!;
  for (const name of ['author', 'other'] as const) {
    who[name] = await registerActor(app, `race-${name}`);
    await addMember(app, who.owner, who[name], 'editor');
  }
  T = (await call(who.owner, 'POST', `/workspaces/${W}/teamspaces`, { name: 'T' })).body.id;
  assert.equal((await call(who.owner, 'POST', `/teamspaces/${T}/members`, { userId: who.author.userId, role: 'editor' })).status, 200);
});

after(async () => {
  await db.end();
  await app.close();
});

test('to another space: what changed while the move waited decides, and a refused move changes nothing', async () => {
  const cases: Array<[string, 'workspace' | 'T', object, (root: string, child: string) => Promise<unknown>, object]> = [
    ['the page is locked', 'workspace', { visibility: 'private' }, (root) => lock(root), FORBIDDEN],
    ['a page inside is locked', 'workspace', { visibility: 'private' }, (_, child) => lock(child), FORBIDDEN],
    ["a page inside is now someone else's", 'workspace', { visibility: 'private' }, (_, child) => db.query('UPDATE pages SET created_by = $2 WHERE id = $1', [child, who.other.userId]), FORBIDDEN],
    ['viewer of the teamspace it leaves', 'T', { visibility: 'workspace' }, () => teamRole('viewer'), FORBIDDEN],
    ['viewer of the teamspace it goes to', 'workspace', { visibility: 'teamspace', teamspaceId: 'T' }, () => teamRole('viewer'), FORBIDDEN],
    ['viewer of the workspace', 'workspace', { visibility: 'private' }, () => workspaceRole('viewer'), FORBIDDEN],
    ['no member any more', 'workspace', { visibility: 'private' }, removeMember, NOT_FOUND],
  ];
  for (const [name, space, target, change, expected] of cases) {
    const root = await newPage('root', space);
    const child = await newPage('child', space, root);
    const was = [await place(root), await place(child)];
    const to = 'teamspaceId' in target ? { ...target, teamspaceId: T } : target;
    const r = await whileWaiting([root, child], () => call(who.author, 'PATCH', `/pages/${root}/move-space`, to), () => change(root, child));
    assert.deepEqual(r, expected, name);
    assert.deepEqual([await place(root), await place(child)], was, name);
    await restoreAuthor();
  }
});

test('to another space: a sub-page added while the move waited comes along', async () => {
  const root = await newPage('root', 'workspace');
  const added = randomUUID();
  const r = await whileWaiting([root], () => call(who.author, 'PATCH', `/pages/${root}/move-space`, { visibility: 'private' }), () =>
    db.query(
      `INSERT INTO pages (id, workspace_id, parent_id, title, position, visibility, created_by, updated_at)
       VALUES ($1, $2, $3, 'added', 'V', 'workspace', $4, now())`,
      [added, W, root, who.author.userId],
    ));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.movedIds.sort(), [root, added].sort());
  assert.equal((await place(added)).visibility, 'private');
});

test('a page the move learns of only after waiting is locked too: held by another save, the answer is a 409 at once', async () => {
  const busy = { status: 409, body: { error: 'another save is changing a linked page; reload and try again' } };
  // Its id comes before all others, so waiting for it now could be a deadlock (page-locks.ts).
  const first = async (parentId: string, position: string) => {
    const id = `0-${randomUUID()}`;
    await db.query(
      `INSERT INTO pages (id, workspace_id, parent_id, title, position, visibility, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, 'first', $4, 'workspace', $5, '2000-01-01', now())`,
      [id, W, parentId, position, who.author.userId],
    );
    return id;
  };
  const saver = new pg.Client(SUPER_CFG);
  await saver.connect();
  const pid = (await saver.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
  /** The move's answer; should it wait for the saver instead, that is the failure, not a test that never ends. */
  const atOnce = async <R>(move: Promise<R>): Promise<R> => {
    let done = false;
    const settled = move.finally(() => { done = true; });
    while (!done) {
      const { rowCount } = await db.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
      if (rowCount) {
        await saver.query('ROLLBACK');
        await settled;
        assert.fail('the move waited for the other save');
      }
    }
    return settled;
  };
  const heldBySaver = async (id: string) => {
    await saver.query('ROLLBACK');
    await saver.query('BEGIN');
    await saver.query('SELECT 1 FROM pages WHERE id = $1 FOR UPDATE', [id]);
  };
  try {
    // To another space: a page with a sub-page arrives below the one that moves.
    const [root, arrives] = [await newPage('root', 'workspace'), await newPage('arrives', 'workspace')];
    await heldBySaver(await first(arrives, 'V'));
    const toSpace = () => call(who.author, 'PATCH', `/pages/${root}/move-space`, { visibility: 'private' });
    assert.deepEqual(await atOnce(whileWaiting([root], toSpace, () => db.query('UPDATE pages SET parent_id = $2 WHERE id = $1', [arrives, root]))), busy);
    assert.equal((await place(root)).visibility, 'workspace');

    // In the tree: there was room between the two siblings, now both have to be renumbered.
    const [parent, page] = [await newPage('parent', 'workspace'), await newPage('page', 'workspace')];
    const a = await newPage('a', 'workspace', parent);
    await db.query("UPDATE pages SET position = 'V' WHERE id = $1", [a]);
    await heldBySaver(await first(parent, 'X'));
    const inTree = () => call(who.author, 'PATCH', `/pages/${page}`, { parentId: parent, afterId: a });
    assert.deepEqual(await atOnce(whileWaiting([page], inTree, () => db.query("UPDATE pages SET position = 'X' WHERE id = $1", [a]))), busy);
    assert.equal((await place(page)).parent_id, null);
  } finally {
    await saver.end();
  }
});

test('in the page tree: what changed while the move waited decides, and a refused move changes nothing', async () => {
  const cases: Array<[string, (page: string, parent: string) => Promise<unknown>, object]> = [
    ['the page is locked', (page) => lock(page), FORBIDDEN],
    ['the new parent is locked', (_, parent) => lock(parent), FORBIDDEN],
    ['the new parent is in the trash', (_, parent) => trash(parent), NOT_FOUND],
    ['the page is in the trash', (page) => trash(page), NOT_FOUND],
    ['viewer of the teamspace', () => teamRole('viewer'), FORBIDDEN],
    ['viewer of the workspace', () => workspaceRole('viewer'), FORBIDDEN],
    ['no member any more', removeMember, NOT_FOUND],
  ];
  for (const [name, change, expected] of cases) {
    const [page, parent] = [await newPage('page', 'T'), await newPage('parent', 'T')];
    const was = await place(page);
    const r = await whileWaiting([page], () => call(who.author, 'PATCH', `/pages/${page}`, { parentId: parent, title: 'new' }), () => change(page, parent));
    assert.deepEqual(r, expected, name);
    assert.deepEqual(await place(page), was, name);
    await restoreAuthor();
  }
  // Only admins may reorder the sub-pages of a locked page: here one who is no admin any more when the turn comes.
  const parent = await newPage('parent', 'workspace');
  const [last, next] = [await newPage('last', 'workspace', parent), await newPage('next', 'workspace', parent)];
  await lock(parent);
  await workspaceRole('admin', who.other);
  const reorder = () => call(who.other, 'PATCH', `/pages/${next}`, { afterId: last });
  const was = await place(next);
  assert.deepEqual(await whileWaiting([next], reorder, () => workspaceRole('editor', who.other)), FORBIDDEN);
  assert.deepEqual(await place(next), was);
  // A new position alone is a move as well (refused by the database, see refusedWrite).
  const page = await newPage('page', 'workspace');
  assert.deepEqual(await whileWaiting([page], () => call(who.author, 'PATCH', `/pages/${page}`, { position: 'a' }), () => lock(page)), FORBIDDEN);
  // And nothing changed: the move goes through.
  const [a, b] = [await newPage('a', 'workspace'), await newPage('b', 'workspace')];
  assert.equal((await whileWaiting([a], () => call(who.author, 'PATCH', `/pages/${a}`, { parentId: b }), async () => {})).status, 200);
  assert.equal((await place(a)).parent_id, b);
});

test('a change in the last moment, after the second check, is a clean refusal too', async () => {
  const refusals = async (name: string, space: 'workspace' | 'T', payload: object, method: 'update' | 'updateMany', change: (id: string) => Promise<unknown>, expected: object, parentId: string | null = null) => {
    const id = await newPage('page', space, parentId);
    const was = await place(id);
    const url = method === 'updateMany' || parentId ? `/pages/${id}/move-space` : `/pages/${id}`;
    assert.deepEqual(await rightBefore(method, () => change(id), () => call(who.author, 'PATCH', url, payload)), expected, name);
    assert.deepEqual(await place(id), was, name);
    await restoreAuthor();
  };
  const conflict = { status: 409, body: { error: 'the page changed while it was being moved; reload and try again' } };
  await refusals('space, no row to update', 'T', { visibility: 'workspace' }, 'updateMany', () => teamRole('viewer'), conflict);
  await refusals('space, page gone from sight', 'T', { visibility: 'workspace' }, 'updateMany', () => removeMember(), conflict);
  // An editor grant on the page itself still lets it go, but not the page inside it: they stay together.
  const shared = await newPage('shared', 'T');
  const inside = await newPage('inside', 'T', shared);
  const were = [await place(shared), await place(inside)];
  await db.query(
    "INSERT INTO page_permissions (id, workspace_id, page_id, user_id, role) VALUES (gen_random_uuid()::text, $1, $2, $3, 'editor')",
    [W, shared, who.author.userId],
  );
  const leave = () => call(who.author, 'PATCH', `/pages/${shared}/move-space`, { visibility: 'workspace' });
  assert.deepEqual(await rightBefore('updateMany', () => teamRole('viewer'), leave), conflict);
  assert.deepEqual([await place(shared), await place(inside)], were);
  await restoreAuthor();
  await refusals('space, not allowed there', 'workspace', { visibility: 'teamspace', teamspaceId: T }, 'updateMany', () => teamRole('viewer'), FORBIDDEN);
  await refusals('space, out of its parent', 'workspace', { visibility: 'private' }, 'update', () => workspaceRole('viewer'), FORBIDDEN, await newPage('parent', 'workspace'));
  await refusals('tree, no row to update', 'workspace', { parentId: await newPage('parent', 'workspace') }, 'update', () => workspaceRole('viewer'), FORBIDDEN);
  await refusals('no move, no row to update', 'workspace', { title: 'new' }, 'update', () => workspaceRole('viewer'), FORBIDDEN);

  // Between two pages with the same position there is no room: the siblings are renumbered first, which is undone as well.
  const parent = await newPage('parent', 'workspace');
  const [a, b, page] = [await newPage('a', 'workspace', parent), await newPage('b', 'workspace', parent), await newPage('page', 'workspace')];
  await db.query("UPDATE pages SET position = 'V' WHERE id = ANY($1)", [[a, b]]);
  const move = () => call(who.author, 'PATCH', `/pages/${page}`, { parentId: parent, beforeId: a });
  assert.deepEqual(await rightBefore('update', () => workspaceRole('viewer'), move), FORBIDDEN);
  assert.deepEqual([(await place(page)).parent_id, (await place(a)).position, (await place(b)).position], [null, 'V', 'V']);
  await restoreAuthor();
  assert.equal((await move()).status, 200);
});

test('only refusals of the database become a 403', () => {
  const other = new Error('connection closed');
  assert.throws(() => refusedWrite(other), (e) => e === other);
  assert.throws(() => refusedWrite(new Error('ConnectorError(PostgresError { code: "42501", message: "page is locked" })')), ForbiddenError);
  assert.throws(() => refusedWrite(Object.assign(new Error('Raw query failed.'), { code: 'P2010', meta: { code: '42501' } })), ForbiddenError);
  assert.throws(() => refusedWrite(Object.assign(new Error('Record to update not found.'), { code: 'P2025' })), ForbiddenError);
  assert.throws(() => refusedWrite(new Error('PostgresError { code: "23514", message: "page_loop" }')), ForbiddenError);
  assert.throws(() => refusedWrite('text'), (e) => e === 'text');
});
