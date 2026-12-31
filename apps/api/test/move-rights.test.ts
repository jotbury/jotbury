// "Move to" is offered exactly when the server would accept a move (2026-12-22). Every row of the rules is confirmed
// by really making each move over the API and checking in the database that the page landed, then comparing that with
// what the server offers: canMoveSpace / canMoveTree on page objects and GET /pages/:id/move-targets.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Prisma } from '@prisma/client';
import { type Actor, type App, SUPER_CFG, addMember, auth, registerActor, shareWithGuest } from './guests-helpers.ts';
import { buildApp } from '../src/app.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { canWritePageById } from '../src/databases/page-access.ts';
import { isHeldInSpace, loadMoveCaller, mayWritePage, pagesHeldInSpace, withMoveRights } from '../src/pages/move-rights.ts';

process.env.JOTBURY_GUESTS = '1';

type Dest = 'workspace' | 'private' | 'T' | 'T2' | 'under';
const DESTS: Dest[] = ['workspace', 'private', 'T', 'T2', 'under'];

let app: App;
let db: pg.Client;
let W: string;
let T: string;
let T2: string;
/** owner, admin (in no teamspace), adminV (admin, viewer in T and T2), author (editor, editor in T and T2: creates the
 *  pages), editor (editor in T), tsOwner (workspace editor, owner of T, editor in T2), tsCommenter / tsViewer
 *  (workspace editors), commenter, viewer, guest (of one page), outsider. */
const who = {} as Record<
  | 'owner' | 'admin' | 'adminV' | 'author' | 'editor' | 'tsOwner' | 'tsCommenter' | 'tsViewer' | 'commenter' | 'viewer'
  | 'guest' | 'outsider',
  Actor
>;

async function call(a: Actor, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const res = await app.inject({ method, url, headers: auth(a.token), ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: JSON.parse(res.body) as any };
}

async function ok(a: Actor, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const r = await call(a, method, url, payload);
  assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)}`);
  return r.body;
}

const setTeamRole = (teamspaceId: string, a: Actor, role: string) =>
  ok(who.owner, 'POST', `/teamspaces/${teamspaceId}/members`, { userId: a.userId, role });

const grant = (by: Actor, pageId: string, to: Actor, role: string) =>
  ok(by, 'PUT', `/pages/${pageId}/access/grants`, { userId: to.userId, role });

async function newPage(a: Actor, title: string, space: 'workspace' | 'private' | 'T' | 'T2', parentId: string | null = null): Promise<string> {
  const teamspaceId = space === 'T' ? T : space === 'T2' ? T2 : null;
  const visibility = teamspaceId ? 'teamspace' : space;
  return (await ok(a, 'POST', `/workspaces/${W}/pages`, { title, visibility, teamspaceId, parentId })).id as string;
}

async function where(id: string): Promise<{ visibility: string; teamspace_id: string | null; parent_id: string | null }> {
  return (await db.query('SELECT visibility, teamspace_id, parent_id FROM pages WHERE id = $1', [id])).rows[0];
}

/** Really move `id` to `dest`. Accepted means 200 AND the page is there afterwards; a 200 that moved nothing fails here. */
async function move(a: Actor, id: string, dest: Dest, parentId: string): Promise<{ accepted: boolean; status: number }> {
  const r =
    dest === 'under'
      ? await call(a, 'PATCH', `/pages/${id}`, { parentId })
      : await call(
          a,
          'PATCH',
          `/pages/${id}/move-space`,
          dest === 'workspace' || dest === 'private' ? { visibility: dest } : { visibility: 'teamspace', teamspaceId: dest === 'T' ? T : T2 },
        );
  if (r.status !== 200) {
    assert.ok([403, 404, 422].includes(r.status), `a refused move answers with a clear status, got ${r.status} for ${dest}`);
    return { accepted: false, status: r.status };
  }
  const at = await where(id);
  if (dest === 'under') assert.equal(at.parent_id, parentId, 'moved under the page');
  else if (dest === 'workspace' || dest === 'private') assert.equal(at.visibility, dest, `moved to ${dest}`);
  else assert.equal(at.teamspace_id, dest === 'T' ? T : T2, `moved to ${dest}`);
  return { accepted: true, status: 200 };
}

/** What the server offers `a` for `id` (and for `parentId` as a destination), or null when the page is not visible. */
async function offered(a: Actor, id: string, parentId: string): Promise<string | null> {
  const list = await call(a, 'GET', `/pages?workspaceId=${W}&all=1`);
  const one = await call(a, 'GET', `/pages/${id}`);
  const targets = await call(a, 'GET', `/pages/${id}/move-targets`);
  const page = list.status === 200 ? list.body.find((p: { id: string }) => p.id === id) : undefined;
  if (!page) {
    assert.equal(targets.status, 404, JSON.stringify(targets.body));
    return null;
  }
  const flags = (p: any) => ({ canMoveSpace: p.canMoveSpace, canMoveTree: p.canMoveTree });
  assert.equal(typeof page.canMoveSpace, 'boolean');
  assert.equal(typeof page.canMoveTree, 'boolean');
  assert.deepEqual(flags(one.body), flags(page), 'the page alone and the page in the list say the same');
  assert.equal(targets.status, 200, JSON.stringify(targets.body));
  // Who would lose a page that becomes private is told only to somebody who may make it private.
  const { losesAccess, ...spaces } = targets.body;
  assert.deepEqual(losesAccess, spaces.private ? { guests: [], invites: [] } : undefined);
  assert.deepEqual(Object.keys(spaces).sort(), ['private', 'teamspaceIds', 'workspace']);
  assert.equal(page.canMoveSpace, targets.body.workspace, 'canMoveSpace is the workspace destination');
  if (!page.canMoveSpace) assert.deepEqual(targets.body, { workspace: false, private: false, teamspaceIds: [] });
  const parent = list.body.find((p: { id: string }) => p.id === parentId);
  const out: Dest[] = [];
  if (targets.body.workspace) out.push('workspace');
  if (targets.body.private) out.push('private');
  if (targets.body.teamspaceIds.includes(T)) out.push('T');
  if (targets.body.teamspaceIds.includes(T2)) out.push('T2');
  if (page.canMoveTree && parent?.canMoveTree) out.push('under');
  return out.join(' ');
}

/** Offer and reality for one page kind and one person: `make` builds a fresh page and a possible parent per move. */
async function check(label: string, a: Actor, make: () => Promise<{ id: string; parentId: string }>, expected: string | null) {
  const first = await make();
  assert.equal(await offered(a, first.id, first.parentId), expected, `${label}: offered`);
  const accepted: Dest[] = [];
  for (const dest of DESTS) {
    const p = await make();
    const r = await move(a, p.id, dest, p.parentId);
    if (r.accepted) accepted.push(dest);
    else if (expected === null) assert.equal(r.status, 404, `${label}: a page they cannot see answers 404`);
  }
  assert.equal(accepted.join(' '), expected ?? '', `${label}: really accepted`);
}

before(async () => {
  app = buildApp();
  db = new pg.Client(SUPER_CFG);
  await db.connect();
  who.owner = await registerActor(app, 'mr-owner');
  W = who.owner.workspaceId!;
  const roles = {
    admin: 'admin', adminV: 'admin', author: 'editor', editor: 'editor', tsOwner: 'editor', tsCommenter: 'editor',
    tsViewer: 'editor', commenter: 'commenter', viewer: 'viewer',
  } as const;
  for (const [name, role] of Object.entries(roles)) {
    const a = await registerActor(app, `mr-${name}`);
    await addMember(app, who.owner, a, role);
    who[name as keyof typeof roles] = a;
  }
  who.guest = await registerActor(app, 'mr-guest');
  who.outsider = await registerActor(app, 'mr-outsider');
  T = (await ok(who.owner, 'POST', `/workspaces/${W}/teamspaces`, { name: 'T' })).id;
  T2 = (await ok(who.owner, 'POST', `/workspaces/${W}/teamspaces`, { name: 'T2' })).id;
  for (const [a, role] of [
    [who.adminV, 'viewer'], [who.author, 'editor'], [who.editor, 'editor'], [who.tsOwner, 'owner'],
    [who.tsCommenter, 'commenter'], [who.tsViewer, 'viewer'],
  ] as const) await setTeamRole(T, a, role);
  for (const [a, role] of [[who.adminV, 'viewer'], [who.author, 'editor'], [who.tsOwner, 'editor']] as const) {
    await setTeamRole(T2, a, role);
  }
  const shared = await shareWithGuest(app, who.author, await newPage(who.author, 'guest page', 'workspace'), who.guest, 'editor');
  assert.equal(shared.statusCode, 200, shared.body);
});

after(async () => {
  await db.end();
  await app.close();
});

const RULES: Array<['workspace' | 'T' | 'private', Partial<Record<keyof typeof who, string | null>>]> = [
  [
    'workspace',
    {
      owner: 'workspace T T2 under',
      admin: 'workspace under',
      adminV: 'workspace T T2 under',
      author: 'workspace private T T2 under',
      editor: 'under',
      tsOwner: 'under',
      tsViewer: 'under',
      commenter: '',
      viewer: '',
      guest: null,
      outsider: null,
    },
  ],
  [
    'T',
    {
      owner: 'workspace T T2 under',
      admin: null,
      adminV: 'workspace T T2 under',
      author: 'workspace private T T2 under',
      editor: 'under',
      tsOwner: 'workspace T T2 under',
      tsCommenter: '',
      tsViewer: '',
      commenter: null,
      viewer: null,
      guest: null,
      outsider: null,
    },
  ],
  ['private', { owner: null, admin: null, author: 'workspace private T T2 under', editor: null, guest: null, outsider: null }],
];

for (const [space, people] of RULES) {
  for (const [name, expected] of Object.entries(people)) {
    test(`${space === 'T' ? 'teamspace' : space} page created by another member (or by the author): ${name} may move it to [${expected ?? 'cannot see it'}]`, async () => {
      const make = async () => ({
        id: await newPage(who.author, 'S', space),
        parentId: await newPage(who.author, 'P', space),
      });
      await check(`${space}/${name}`, who[name as keyof typeof who], make, expected as string | null);
    });
  }
}

test('someone else\'s private page shared with a member: only an editor grant moves it, and only under a private page they may write', async () => {
  for (const [role, expected] of [['viewer', ''], ['commenter', ''], ['editor', 'under']] as const) {
    const make = async () => {
      const id = await newPage(who.author, 'S', 'private');
      await grant(who.author, id, who.editor, role);
      return { id, parentId: await newPage(who.editor, 'my own', 'private') };
    };
    await check(`private, ${role} grant, own parent`, who.editor, make, expected);
  }
  // Under a private page they may only read: refused.
  const make = async () => {
    const id = await newPage(who.author, 'S', 'private');
    const parentId = await newPage(who.author, 'P', 'private');
    await grant(who.author, id, who.editor, 'editor');
    await grant(who.author, parentId, who.editor, 'viewer');
    return { id, parentId };
  };
  await check('private, editor grant, read-only parent', who.editor, make, '');
  // A grant does not lift the workspace role: a commenter with an editor grant still cannot write.
  const forCommenter = async () => {
    const id = await newPage(who.author, 'S', 'private');
    const parentId = await newPage(who.author, 'P', 'private');
    for (const p of [id, parentId]) await grant(who.author, p, who.commenter, 'editor');
    return { id, parentId };
  };
  await check('private, commenter with an editor grant', who.commenter, forCommenter, '');
});

test('a teamspace page shared with an admin who is not in the teamspace: other spaces yes, inside that teamspace no', async () => {
  const make = async () => {
    const id = await newPage(who.author, 'S', 'T');
    const parentId = await newPage(who.author, 'P', 'T');
    for (const p of [id, parentId]) await grant(who.author, p, who.admin, 'editor');
    return { id, parentId };
  };
  await check('teamspace, admin outside it with an editor grant', who.admin, make, 'workspace');
});

test('a creator who is now only a viewer of the teamspace: every move is refused, none is reported as done', async () => {
  const make = async () => {
    await setTeamRole(T, who.author, 'editor');
    const top = await newPage(who.author, 'Top', 'T');
    const pair = { id: await newPage(who.author, 'S', 'T', top), parentId: await newPage(who.author, 'P', 'T') };
    await setTeamRole(T, who.author, 'viewer');
    return pair;
  };
  try {
    await check('teamspace viewer who created the page', who.author, make, '');
    // The same for a page at the top of the teamspace: this answered 200 "ok" and moved nothing.
    await setTeamRole(T, who.author, 'editor');
    const id = await newPage(who.author, 'S', 'T');
    await setTeamRole(T, who.author, 'viewer');
    assert.equal((await call(who.author, 'PATCH', `/pages/${id}/move-space`, { visibility: 'workspace' })).status, 403);
    assert.equal((await where(id)).visibility, 'teamspace');
  } finally {
    await setTeamRole(T, who.author, 'editor');
  }
});

test('locks: a locked page moves nowhere, a locked page inside it stops space moves, a locked page takes no sub-pages; admins are exempt', async () => {
  const lock = (id: string) => ok(who.owner, 'PATCH', `/pages/${id}`, { locked: true });
  const lockedPage = async () => {
    const id = await newPage(who.author, 'S', 'workspace');
    await lock(id);
    return { id, parentId: await newPage(who.author, 'P', 'workspace') };
  };
  await check('locked, creator', who.author, lockedPage, '');
  await check('locked, admin', who.admin, lockedPage, 'workspace under');
  const lockedDeepInside = async () => {
    const id = await newPage(who.author, 'S', 'workspace');
    await lock(await newPage(who.author, 'grandchild', 'workspace', await newPage(who.author, 'child', 'workspace', id)));
    return { id, parentId: await newPage(who.author, 'P', 'workspace') };
  };
  await check('locked page two levels down, creator', who.author, lockedDeepInside, 'under');
  await check('locked page two levels down, admin', who.admin, lockedDeepInside, 'workspace under');
  const lockedParent = async () => {
    const parentId = await newPage(who.author, 'P', 'workspace');
    await lock(parentId);
    return { id: await newPage(who.author, 'S', 'workspace'), parentId };
  };
  await check('locked parent, creator', who.author, lockedParent, 'workspace private T T2');
  await check('locked parent, admin', who.admin, lockedParent, 'workspace under');
});

test('private takes only a page whose sub-pages, trashed ones included, are all by its creator', async () => {
  const othersChild = async () => {
    const id = await newPage(who.author, 'S', 'workspace');
    await newPage(who.editor, 'child', 'workspace', id);
    return { id, parentId: await newPage(who.author, 'P', 'workspace') };
  };
  await check("someone else's sub-page", who.author, othersChild, 'workspace T T2 under');
  const trashedChild = async () => {
    const id = await newPage(who.author, 'S', 'workspace');
    await ok(who.editor, 'DELETE', `/pages/${await newPage(who.editor, 'child', 'workspace', id)}`);
    return { id, parentId: await newPage(who.author, 'P', 'workspace') };
  };
  await check("someone else's sub-page in the trash", who.author, trashedChild, 'workspace T T2 under');
  // A sub-page whose author's account was deleted (created_by is null): this used to end in a 500.
  const orphanChild = async () => {
    const id = await newPage(who.author, 'S', 'workspace');
    await db.query('UPDATE pages SET created_by = NULL WHERE id = $1', [await newPage(who.author, 'child', 'workspace', id)]);
    return { id, parentId: await newPage(who.author, 'P', 'workspace') };
  };
  await check("a deleted account's sub-page", who.author, orphanChild, 'workspace T T2 under');
});

test("someone else's private page inside: with an editor grant on it no space move goes through (was a 500); with a viewer grant it stays behind", async () => {
  const withChild = (role: string) => async () => {
    const id = await newPage(who.author, 'S', 'private');
    await grant(who.author, id, who.editor, 'editor');
    const child = await newPage(who.editor, 'child', 'private', id);
    await grant(who.editor, child, who.author, role);
    return { id, parentId: await newPage(who.author, 'P', 'private') };
  };
  await check('editor grant on the private sub-page', who.author, withChild('editor'), 'under');
  await check('viewer grant on the private sub-page', who.author, withChild('viewer'), 'workspace T T2 under');
});

test('databases: the hosting page follows the same rules with its rows as sub-pages; a row moves between spaces only', async () => {
  const host = async (by: Actor, rowBy: Actor) => {
    const d = await ok(by, 'POST', `/workspaces/${W}/databases`, { name: 'DB' });
    const row = await ok(rowBy, 'POST', `/databases/${d.id}/rows`, { title: 'row' });
    return { id: d.pageId as string, row: row.id as string, parentId: await newPage(who.author, 'P', 'workspace') };
  };
  await check('host, all rows mine', who.author, () => host(who.author, who.author), 'workspace private T T2 under');
  await check("host with someone else's row", who.author, () => host(who.author, who.editor), 'workspace T T2 under');
  await check('host, other editor', who.editor, () => host(who.author, who.author), 'under');
  const lockedRow = async () => {
    const h = await host(who.author, who.author);
    await db.query('UPDATE pages SET locked = true WHERE id = $1', [h.row]);
    return h;
  };
  await check('host with a locked row, creator', who.author, lockedRow, 'under');

  // Rows are not in the page list, so the page alone and the destinations are compared.
  for (const [a, expected] of [[who.author, true], [who.editor, false]] as const) {
    const { row, parentId } = await host(who.author, who.author);
    const page = await ok(a, 'GET', `/pages/${row}`);
    assert.equal(page.canMoveSpace, expected);
    assert.equal(page.canMoveTree, false, 'a row never moves in the page tree');
    assert.equal((await move(a, row, 'under', parentId)).accepted, false);
    assert.equal((await move(a, row, 'T', parentId)).accepted, expected);
  }
});

test('a page with more than 10,000 pages under it: no space is offered (every space move fails), moving it under a page still works', async () => {
  const id = await newPage(who.author, 'Huge', 'workspace');
  const parentId = await newPage(who.author, 'P', 'workspace');
  await db.query(
    `INSERT INTO pages (id, workspace_id, parent_id, title, position, visibility, created_by, updated_at)
     SELECT gen_random_uuid()::text, $1, $2, 'n', lpad(g::text, 8, '0'), 'workspace', $3, now() FROM generate_series(1, 10001) g`,
    [W, id, who.author.userId],
  );
  try {
    assert.deepEqual(await ok(who.author, 'GET', `/pages/${id}/move-targets`), { workspace: false, private: false, teamspaceIds: [] });
    assert.equal((await call(who.author, 'PATCH', `/pages/${id}/move-space`, { visibility: 'workspace' })).status, 500);
    assert.equal((await ok(who.author, 'GET', `/pages/${id}`)).canMoveTree, true);
    assert.equal((await move(who.author, id, 'under', parentId)).accepted, true);
  } finally {
    await db.query('DELETE FROM pages WHERE parent_id = $1', [id]);
  }
});

test('the write rule used for the offer is the database\'s own (can_write_page_by_id) for every page a person can see', async () => {
  // One of each kind that the write rule tells apart, on top of everything the tests above left in the workspace.
  const legacy = await newPage(who.author, 'teamspace page without a teamspace', 'workspace');
  await db.query("UPDATE pages SET visibility = 'teamspace', teamspace_id = NULL WHERE id = $1", [legacy]);
  await db.query(`INSERT INTO page_permissions (id, workspace_id, page_id, user_id, role, created_by)
                  VALUES (gen_random_uuid()::text, $1, $2, $3, 'viewer', $4)`, [W, legacy, who.editor.userId, who.author.userId]);
  let compared = 0;
  for (const a of Object.values(who)) {
    await withIdentity(a.userId, async (tx) => {
      const caller = await loadMoveCaller(tx, a.userId, W);
      const pages = await tx.page.findMany({ where: { workspaceId: W } });
      for (const p of pages) {
        assert.equal(mayWritePage(caller, p), await canWritePageById(tx, p.id), `${a.name} on "${p.title}" (${p.visibility})`);
        compared++;
      }
    }, { timeout: 60_000 });
  }
  assert.ok(compared > 500, `compared ${compared} page/person pairs`);
});

test('the flags cost the same number of queries for one page as for fifty', async () => {
  for (let i = 0; i < 50; i++) await newPage(who.author, `many ${i}`, 'workspace');
  const count = async (a: Actor, take: number) =>
    withIdentity(a.userId, async (tx) => {
      const rows = await tx.page.findMany({ where: { workspaceId: W, title: { startsWith: 'many ' } }, take });
      assert.equal(rows.length, take);
      let queries = 0;
      const spy = (target: object): any =>
        new Proxy(target, {
          get: (t, key) => {
            const v = Reflect.get(t, key) as unknown;
            if (typeof v === 'function') return (...args: unknown[]) => (queries++, (v as (...x: unknown[]) => unknown).apply(t, args));
            return typeof v === 'object' && v !== null ? spy(v) : v;
          },
        });
      const out = await withMoveRights(spy(tx) as Prisma.TransactionClient, a.userId, W, rows);
      assert.equal(out.length, take);
      return queries;
    });
  const one = await count(who.author, 1);
  assert.equal(await count(who.author, 50), one);
  assert.ok(one <= 4, `${one} queries for the flags`);
  assert.ok((await count(who.viewer, 50)) <= one, 'nothing more for someone who cannot write');
});

test('what holds a page in its space: looking inside one page and walking the whole list give the same answer', async () => {
  const insert = (parentId: string, n: number) =>
    db.query(
      `INSERT INTO pages (id, workspace_id, parent_id, title, position, visibility, created_by, updated_at)
       SELECT gen_random_uuid()::text, $1, $2, 'inside', lpad(g::text, 8, '0'), 'workspace', $3, now() FROM generate_series(1, $4::int) g`,
      [W, parentId, who.author.userId, n],
    );
  const lock = (id: string) => db.query('UPDATE pages SET locked = true WHERE id = $1', [id]);
  // A locked page under a row of a database under a row of a database, one in the trash, one below a page that others
  // cannot see, a private page of somebody else that the author may edit, and a loop as an older version could store it.
  let below = await newPage(who.author, 'top', 'workspace');
  for (let i = 0; i < 2; i++) {
    const d = await ok(who.author, 'POST', `/workspaces/${W}/databases`, { name: 'DB', parentId: below });
    below = await newPage(who.author, 'under the row', 'workspace', (await ok(who.author, 'POST', `/databases/${d.id}/rows`, { title: 'row' })).id);
  }
  await lock(below);
  const trashed = await newPage(who.author, 'in the trash', 'workspace', await newPage(who.author, 'top', 'workspace'));
  await lock(trashed);
  await ok(who.owner, 'DELETE', `/pages/${trashed}`);
  const top = await newPage(who.author, 'top', 'workspace');
  const middle = await newPage(who.author, 'hidden', 'workspace', top);
  await lock(await newPage(who.author, 'below the hidden one', 'workspace', middle));
  await db.query("UPDATE pages SET visibility = 'private' WHERE id = $1", [middle]);
  const shared = await newPage(who.author, 'shared', 'private');
  await grant(who.author, shared, who.editor, 'editor');
  await grant(who.editor, await newPage(who.editor, "the editor's", 'private', shared), who.author, 'editor');
  const loop = [await newPage(who.author, 'loop', 'workspace'), await newPage(who.author, 'loop', 'workspace')];
  await lock(await newPage(who.author, 'locked in the loop', 'workspace', loop[0]));
  await db.query('BEGIN');
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query('UPDATE pages SET parent_id = CASE id WHEN $1 THEN $2 ELSE $1 END WHERE id IN ($1, $2)', loop);
  await db.query('COMMIT');
  // Page by page the first 1,000 inside are looked at; from then on the list answers.
  const [full, more, moreLocked] = [await newPage(who.author, 'full', 'workspace'), await newPage(who.author, 'more', 'workspace'), await newPage(who.author, 'more, locked', 'workspace')];
  await insert(full, 999);
  await insert(more, 1000);
  await insert(moreLocked, 1000);
  // One level further down, so it comes after the first 1,001.
  await lock(await newPage(who.author, 'locked at the end', 'workspace', (await db.query('SELECT id FROM pages WHERE parent_id = $1 LIMIT 1', [moreLocked])).rows[0].id));

  const seen = new Map<string, number>();
  for (const name of ['author', 'editor', 'admin', 'tsOwner'] as const) {
    await withIdentity(who[name].userId, async (tx) => {
      const caller = await loadMoveCaller(tx, who[name].userId, W);
      const held = await pagesHeldInSpace(tx, caller, W);
      // The pages above, and some of what the other tests left.
      const pages = await tx.page.findMany({ where: { workspaceId: W, title: { not: 'inside' } }, orderBy: { createdAt: 'desc' }, take: 150 });
      for (const p of pages) {
        const one = await isHeldInSpace(tx, caller, p);
        assert.equal(one, held.has(p.id), `${name} on "${p.title}"`);
        seen.set(`${name} ${one}`, (seen.get(`${name} ${one}`) ?? 0) + 1);
      }
      const asked = [];
      for (const id of [below, top, loop[1], full, more, moreLocked]) asked.push(await isHeldInSpace(tx, caller, { id, workspaceId: W }));
      const expected = { author: [true, true, true, false, false, true], admin: [false, false, false, false, false, false] };
      assert.deepEqual(asked, name === 'admin' ? expected.admin : name === 'author' ? expected.author : [true, false, true, false, false, true], name);
    }, { timeout: 60_000 });
  }
  for (const k of ['author true', 'author false', 'editor true', 'editor false', 'admin false']) assert.ok(seen.get(k), `${k} was compared`);
  await db.query("DELETE FROM pages WHERE workspace_id = $1 AND title = 'inside'", [W]);
});

test('opening one page does not walk up from every locked page of the workspace', async () => {
  const id = await newPage(who.author, 'alone', 'workspace');
  const walks = async (take: string[]) =>
    withIdentity(who.author.userId, async (tx) => {
      const pages = await tx.page.findMany({ where: { id: { in: take } } });
      const texts: string[] = [];
      const queryRaw = (q: TemplateStringsArray, ...values: unknown[]) => (texts.push(q.join('?')), tx.$queryRaw(q, ...values));
      const spied = new Proxy(tx, { get: (t, key) => (key === '$queryRaw' ? queryRaw : Reflect.get(t, key)) });
      await withMoveRights(spied, who.author.userId, W, pages);
      return texts.filter((t) => t.includes('RECURSIVE held(id)')).length;
    });
  assert.equal(await walks([id]), 0);
  assert.equal(await walks([id, await newPage(who.author, 'another', 'workspace')]), 1, 'the list does, once');
});

test('nothing new is revealed: unknown and invisible pages answer the same 404, and the public API is unchanged', async () => {
  const hidden = await newPage(who.author, 'secret', 'private');
  const a = await call(who.editor, 'GET', `/pages/${hidden}/move-targets`);
  const b = await call(who.editor, 'GET', '/pages/00000000-0000-4000-8000-000000000000/move-targets');
  assert.deepEqual([a.status, a.body], [404, { error: 'page not found' }]);
  assert.deepEqual([b.status, b.body], [a.status, a.body]);
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${hidden}/move-targets` })).statusCode, 401);
  // A teamspace the caller is not in is never named.
  const mine = await newPage(who.editor, 'mine', 'workspace');
  assert.deepEqual((await ok(who.editor, 'GET', `/pages/${mine}/move-targets`)).teamspaceIds, [T]);

  const created = await call(who.owner, 'POST', `/workspaces/${W}/tokens`, { name: 'k', scopes: ['pages:read'], expiresInDays: 1 });
  assert.equal(created.status, 201);
  const token = created.body.token as string;
  const v1 = await app.inject({ method: 'GET', url: `/v1/pages/${mine}`, headers: auth(token) });
  assert.equal(v1.statusCode, 200, v1.body);
  assert.doesNotMatch(v1.body, /canMove/);
});
