// The other lists that are kept in a manual order: sidebar pages, favourites, properties, views, v1 pages and blocks.
// They share the keys (packages/shared/src/position.ts) and the rule that only the database compares two of them.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { positionAfter, positionsBetween, positionsFor } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { SUPER_CFG, addMember, registerActor, type Actor, type App } from './guests-helpers.ts';
import {
  ListModel, call, databaseFixture, legacyAppended, legacyEqual, legacyRenumbered, listAll, ok, randomFrom, seedRows, storedOrder, type Json,
} from './row-order-helpers.ts';

let app: App;
let su: pg.Client;
before(async () => {
  app = buildApp();
  await app.ready();
  su = new pg.Client(SUPER_CFG);
  await su.connect();
});
after(async () => {
  await app.close();
  await su.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

/** Positions that sort differently by character code and by language: 'a' < 'B' < 'c', but 'B' (66) < 'a' (97). */
const MIXED = ['a', 'B', 'c', 'D', 'e', 'F', 'g', '_h', 'I', 'z'];

test('every key made here sorts the same under every collation this Postgres has', async () => {
  const { rows: collations } = await su.query<{ name: string }>(
    `SELECT quote_ident(n.nspname) || '.' || quote_ident(c.collname) AS name FROM pg_collation c JOIN pg_namespace n ON n.oid = c.collnamespace
      WHERE c.collencoding IN (-1, pg_char_to_encoding(getdatabaseencoding())) AND c.collprovider <> 'd'`,
  );
  assert.ok(collations.length > 5, `${collations.length} collations`);
  const chain = [positionAfter(null)];
  for (let i = 0; i < 20; i++) chain.push(positionAfter(chain[i]));
  const fits = [chain[0], ...positionsBetween(chain[0], chain[1]).slice(0, 1), chain[1]];
  const pairs: Array<[string, string]> = [];
  for (const list of [positionsFor(200), chain, fits]) for (let i = 1; i < list.length; i++) pairs.push([list[i - 1], list[i]]);
  // Appending to a list that ends with an older key, and splitting the gap after one.
  for (const last of ['V', 'VVVVV', 'a0', 'z', '_', 'Z9', 'a0123456789012', '500000000000000000', ...legacyRenumbered(62)]) {
    pairs.push([last, positionAfter(last)], [positionAfter(last), positionAfter(positionAfter(last))]);
  }
  const [lower, upper] = [pairs.map((p) => p[0]), pairs.map((p) => p[1])];
  const wrong: string[] = [];
  for (const { name } of collations) {
    const { rows } = await su.query(`SELECT a, b FROM unnest($1::text[], $2::text[]) AS u(a, b) WHERE NOT (a COLLATE ${name} < b COLLATE ${name})`, [lower, upper]);
    if (rows.length > 0) wrong.push(`${name}: ${JSON.stringify(rows[0])}`);
  }
  assert.deepEqual(wrong, []);
});

async function seedPages(actor: Actor, parentId: string | null, positions: readonly string[], opts: { visibility?: string } = {}): Promise<string[]> {
  const ids: string[] = positions.map(() => randomUUID());
  await su.query(
    `INSERT INTO pages (id, workspace_id, parent_id, title, position, visibility, created_by, updated_by, created_at, updated_at)
     SELECT s.id, $1, $2, 'page ' || s.n, s.position, $5, $6, $6, now() + s.n * interval '1 second', now()
       FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS s(id, position, n)`,
    [actor.workspaceId, parentId, ids, positions, opts.visibility ?? 'workspace', actor.userId],
  );
  return ids;
}
async function storedPages(actor: Actor, parentId: string | null): Promise<string[]> {
  const { rows } = await su.query<{ id: string }>(
    `SELECT id FROM pages WHERE workspace_id = $1 AND parent_id IS NOT DISTINCT FROM $2 AND database_id IS NULL AND deleted_at IS NULL ORDER BY position, created_at, id`,
    [actor.workspaceId, parentId],
  );
  return rows.map((r) => r.id);
}

async function apiToken(owner: Actor): Promise<string> {
  const res = await call(app, owner.token, 'POST', `/workspaces/${owner.workspaceId}/tokens`, { name: 'order', scopes: ['pages:read', 'blocks:read'] });
  assert.equal(res.status, 201, res.text);
  return res.body.token;
}

for (const [kind, positions] of [['mixed case', MIXED], ['equal', legacyEqual(90)], ['long', legacyAppended(90)]] as const) {
  test(`sidebar pages (${kind} positions) land where they are dropped, and private pages of others stay where they are`, async () => {
    const owner = await registerActor(app, 'owner');
    const editor = await registerActor(app, 'editor');
    await addMember(app, owner, editor, 'editor');
    await seedPages(owner, null, positions);
    await seedPages(owner, null, positions.filter((_, i) => i % 5 === 0), { visibility: 'private' });
    const list = async (who: Actor) => ((await ok(app, who.token, 'GET', `/pages?workspaceId=${owner.workspaceId}&all=1`)) as Json[]).map((p) => p.id as string);
    assert.deepEqual(await list(owner), await storedPages(owner, null), 'precondition: the sidebar shows the stored order');
    // One page is locked: an editor may not move it, but it does not stop the others from moving around it.
    const model = new ListModel(await list(editor));
    const locked = model.ids[7];
    await ok(app, owner.token, 'PATCH', `/pages/${locked}`, { locked: true });
    const inSection = async () => {
      const { rows } = await su.query<{ id: string }>(`SELECT id FROM pages WHERE id = ANY($1::text[]) AND visibility = 'workspace'`, [model.ids]);
      return new Set(rows.map((r) => r.id));
    };
    const section = await inSection();
    const random = randomFrom(7);
    for (let step = 0; step < 40; step++) {
      const [moved, anchor] = [model.ids[random(model.ids.length)], model.ids[random(model.ids.length)]];
      if (moved === anchor || moved === locked || !section.has(moved) || !section.has(anchor)) continue;
      const all = await storedPages(owner, null);
      const side = random(2) ? 'after' : 'before';
      await ok(app, editor.token, 'PATCH', `/pages/${moved}`, { parentId: null, [side === 'after' ? 'beforeId' : 'afterId']: anchor });
      model.move(moved, side, anchor);
      assert.deepEqual(await list(editor), model.ids, `step ${step}`);
      assert.deepEqual((await storedPages(owner, null)).filter((id) => id !== moved), all.filter((id) => id !== moved), `step ${step}: the rest`);
    }
    const source = model.ids.slice(4).find((id) => id !== locked && section.has(id))!;
    const copy = await ok(app, editor.token, 'POST', `/pages/${source}/duplicate`);
    model.insertAfter(source, copy.page.id);
    assert.deepEqual(await list(editor), model.ids, 'a duplicate lands directly under its source');
    const created = await ok(app, editor.token, 'POST', '/pages', { workspaceId: owner.workspaceId, title: 'last' });
    assert.equal((await list(editor)).at(-1), created.id, 'a new page is the last one');
  });
}

test('sidebar: anchors must be other pages of the same section, in the right order', async () => {
  const owner = await registerActor(app, 'owner');
  const [a, b, c] = await seedPages(owner, null, positionsFor(3));
  const [mine] = await seedPages(owner, null, ['V'], { visibility: 'private' });
  for (const [payload, error] of [
    [{ beforeId: a }, 'invalid beforeId anchor'],
    [{ beforeId: mine }, 'invalid beforeId anchor'],
    [{ afterId: mine }, 'invalid afterId anchor'],
    [{ beforeId: c, afterId: b }, 'invalid reorder anchors'],
    [{ beforeId: b, afterId: mine }, 'invalid reorder anchors'],
    [{ parentId: null, position: '-' }, 'invalid position'],
  ] as const) {
    const res = await call(app, owner.token, 'PATCH', `/pages/${a}`, payload);
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body.error, error);
  }
  await ok(app, owner.token, 'PATCH', `/pages/${a}`, { beforeId: b, afterId: c });
  assert.deepEqual((await storedPages(owner, null)).filter((id) => [a, b, c].includes(id)), [b, a, c]);
  await ok(app, owner.token, 'PATCH', `/pages/${b}`, { parentId: null, position: 'zz' });
  assert.equal((await storedPages(owner, null)).at(-1), b, 'an API caller may still choose a position');
});

test('two people dropping pages in the same place at the same time: both land there', async () => {
  const owner = await registerActor(app, 'owner');
  const editor = await registerActor(app, 'editor');
  await addMember(app, owner, editor, 'editor');
  const [parent] = await seedPages(owner, null, positionsFor(1));
  await seedPages(owner, parent, positionsFor(12));
  for (let round = 0; round < 15; round++) {
    const order = await storedPages(owner, parent);
    const [anchor, one, two] = [order[2], order[7], order[10]];
    await Promise.all([
      ok(app, owner.token, 'PATCH', `/pages/${one}`, { beforeId: anchor }),
      ok(app, editor.token, 'PATCH', `/pages/${two}`, { beforeId: anchor }),
    ]);
    const now = await storedPages(owner, parent);
    assert.deepEqual(new Set(now.slice(3, 5)), new Set([one, two]));
    const { rows } = await su.query('SELECT count(DISTINCT position)::int AS n FROM pages WHERE parent_id = $1', [parent]);
    assert.equal(rows[0].n, 12);
  }
});

test('a database row cannot be placed among sidebar pages', async () => {
  const f = await databaseFixture(app, su, positionsFor(3));
  const res = await call(app, f.actor.token, 'PATCH', `/pages/${f.ids[0]}`, { beforeId: f.hostPageId });
  assert.equal(res.status, 422, res.text);
  await ok(app, f.actor.token, 'PATCH', `/pages/${f.ids[0]}`, { parentId: null });
  assert.deepEqual(await storedOrder(su, f.databaseId), f.ids, 'naming the parent it has does not move it');
  await ok(app, f.actor.token, 'PATCH', `/pages/${f.ids[0]}`, { parentId: null, position: 'z' });
  assert.equal((await storedOrder(su, f.databaseId)).at(-1), f.ids[0]);
});

test('duplicating a page keeps the order of its sub-pages and database rows, also of equal positions', async () => {
  const owner = await registerActor(app, 'owner');
  const [parent] = await seedPages(owner, null, positionsFor(1));
  await seedPages(owner, parent, legacyRenumbered(80));
  const db = await ok(app, owner.token, 'POST', `/workspaces/${owner.workspaceId}/databases`, { name: 'Inside', parentId: parent });
  await seedRows(su, db.id, legacyRenumbered(90));
  const titles = async (page: string) => {
    const pages = (await su.query('SELECT title FROM pages WHERE parent_id = $1 ORDER BY position, created_at, id', [page])).rows;
    const rows = (await su.query('SELECT r.title FROM pages r JOIN databases d ON d.id = r.database_id JOIN pages h ON h.id = d.page_id WHERE h.parent_id = $1 ORDER BY r.position, r.id', [page])).rows;
    return [pages.map((r) => r.title), rows.map((r) => r.title)];
  };
  const source = await titles(parent);
  assert.deepEqual(source.map((list) => list.length), [81, 90]);
  const copy = await ok(app, owner.token, 'POST', `/pages/${parent}/duplicate`);
  assert.deepEqual(await titles(copy.page.id), source);
});

test('a version restored as a copy goes to the end of the sidebar, not past the rows of a database', async () => {
  const f = await databaseFixture(app, su, legacyAppended(70));
  const page = await ok(app, f.actor.token, 'POST', '/pages', { workspaceId: f.actor.workspaceId, title: 'History' });
  const block = await ok(app, f.actor.token, 'POST', '/blocks', { pageId: page.id, type: 'doc', content: JSON.stringify({ type: 'doc', content: [] }) });
  await ok(app, f.actor.token, 'PATCH', `/blocks/${block.id}`, { content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] }) });
  const versions = await ok(app, f.actor.token, 'GET', `/pages/${page.id}/versions`);
  const copy = await ok(app, f.actor.token, 'POST', `/pages/${page.id}/versions/${versions.items[0].id}/restore-as-copy`);
  assert.equal((await storedPages(f.actor, null)).at(-1), copy.id);
  const { rows } = await su.query('SELECT position FROM pages WHERE id = $1', [copy.id]);
  assert.ok(rows[0].position.length < 70, `not made from the 70-character position of the last row: ${rows[0].position}`);
});

test('favourites land where they are dropped, with positions of every kind', async () => {
  const owner = await registerActor(app, 'owner');
  const pages = await seedPages(owner, null, positionsFor(12));
  for (const id of pages) await ok(app, owner.token, 'POST', `/pages/${id}/favorite`);
  const url = `/workspaces/${owner.workspaceId}/favorites`;
  const list = async () => ((await ok(app, owner.token, 'GET', url)).items as Json[]).map((x) => x.pageId as string);
  assert.deepEqual(await list(), pages, 'a new favourite is the last one');
  await su.query(
    `UPDATE page_favorites f SET position = u.position FROM unnest($1::text[], $2::text[]) AS u(id, position) WHERE f.page_id = u.id`,
    [pages, [...MIXED, 'V', 'V']],
  );
  const model = new ListModel(await list());
  const random = randomFrom(3);
  for (let step = 0; step < 40; step++) {
    const [moved, anchor] = [model.ids[random(12)], model.ids[random(12)]];
    if (moved === anchor) continue;
    const side = random(2) ? 'after' : 'before';
    const answer = await ok(app, owner.token, 'PATCH', `/pages/${moved}/favorite`, { [side === 'after' ? 'beforeId' : 'afterId']: anchor });
    model.move(moved, side, anchor);
    assert.deepEqual(await list(), model.ids, `step ${step}`);
    const { rows } = await su.query('SELECT position FROM page_favorites WHERE page_id = $1', [moved]);
    assert.equal(answer.position, rows[0].position, 'the answer names the stored position');
  }
  // Two tabs at the same time: the result is that of one move after the other, whichever comes first.
  for (let round = 0; round < 15; round++) {
    const now = await list();
    const moves = [[now[11], now[0]], [now[8], now[0]]];
    const results = [moves, [...moves].reverse()].map((order) => {
      const m = new ListModel(now);
      for (const [moved, anchor] of order) m.move(moved, 'after', anchor);
      return m.ids;
    });
    await Promise.all(moves.map(([moved, beforeId]) => ok(app, owner.token, 'PATCH', `/pages/${moved}/favorite`, { beforeId })));
    const after = await list();
    assert.ok(results.some((r) => r.join() === after.join()), `round ${round}`);
  }
  const res = await call(app, owner.token, 'PATCH', `/pages/${model.ids[0]}/favorite`, { beforeId: randomUUID() });
  assert.equal(res.status, 400, res.text);
});

test('properties and views: a move names two items, a full list still works, and neither depends on character codes', async () => {
  const f = await databaseFixture(app, su, []);
  const token = f.actor.token;
  for (const letter of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']) {
    await ok(app, token, 'POST', `/databases/${f.databaseId}/properties`, { name: letter, type: 'text' });
    await ok(app, token, 'POST', `/databases/${f.databaseId}/views`, { name: letter, type: 'table', config: { v: 1 } });
  }
  for (const kind of ['properties', 'views'] as const) {
    const table = kind === 'properties' ? 'database_properties' : 'database_views';
    const idName = kind === 'properties' ? 'propertyId' : 'viewId';
    const url = `/databases/${f.databaseId}/${kind}/reorder`;
    const method = kind === 'properties' ? 'PATCH' : 'POST';
    const stored = async () => (await su.query(`SELECT id FROM ${table} WHERE database_id = $1 ORDER BY position, id`, [f.databaseId])).rows.map((r) => r.id as string);
    await su.query(`UPDATE ${table} t SET position = u.position FROM unnest($1::text[], $2::text[]) AS u(id, position) WHERE t.id = u.id`, [await stored(), MIXED]);
    const model = new ListModel(await stored());
    const random = randomFrom(5);
    for (let step = 0; step < 25; step++) {
      const [moved, anchor] = [model.ids[random(10)], model.ids[random(10)]];
      if (moved === anchor) continue;
      const side = random(2) ? 'after' : 'before';
      const answer = await ok(app, token, method, url, { [idName]: moved, [side === 'after' ? 'beforeId' : 'afterId']: anchor });
      model.move(moved, side, anchor);
      assert.deepEqual(answer[kind].map((x: Json) => x.id), model.ids, `${kind}, step ${step}: the answer`);
      assert.deepEqual(await stored(), model.ids, `${kind}, step ${step}`);
    }
    const [first] = model.ids;
    await ok(app, token, method, url, { [idName]: first });
    assert.equal((await stored()).at(-1), first, 'no neighbour: to the end');
    const reversed = [...(await stored())].reverse();
    await ok(app, token, method, url, { orderedIds: reversed });
    assert.deepEqual(await stored(), reversed);
    for (const [payload, status] of [
      [{ [idName]: randomUUID() }, 404],
      [{ [idName]: first, beforeId: first }, 400],
      [{ [idName]: first, afterId: randomUUID() }, 400],
      [{ orderedIds: reversed.slice(1) }, 400],
      [{ orderedIds: [randomUUID(), ...reversed.slice(1)] }, 400],
    ] as const) {
      const res = await call(app, token, method, url, payload);
      assert.equal(res.status, status, `${JSON.stringify(payload)}: ${res.text}`);
    }
    assert.deepEqual(await stored(), reversed, 'a refused request changes nothing');
  }
});

test('v1 pages and blocks come in the order of the database, page by page, also with long older positions', async () => {
  const owner = await registerActor(app, 'owner');
  const token = await apiToken(owner);
  for (const positions of [MIXED, legacyAppended(500), legacyEqual(30)]) {
    const [parent] = await seedPages(owner, null, positionsFor(1));
    await seedPages(owner, parent, positions);
    const expected = (await su.query('SELECT id FROM pages WHERE parent_id = $1 ORDER BY position, id', [parent])).rows.map((r) => r.id);
    const all: string[] = [];
    let cursor: string | null = null;
    do {
      const res: Json = await ok(app, token, 'GET', `/v1/pages?parentId=${parent}&limit=7${cursor ? `&cursor=${cursor}` : ''}`);
      all.push(...res.items.map((p: Json) => p.id));
      cursor = res.nextCursor;
    } while (cursor);
    assert.deepEqual(all, expected);

    const blocks = positions.slice(0, 200).map((position, i) => [randomUUID(), position, `block ${i}`]);
    await su.query(
      `INSERT INTO blocks (id, page_id, workspace_id, type, content, position, created_by, updated_by, updated_at)
       SELECT u.id, $1, $2, 'paragraph', u.content, u.position, $3, $3, now() FROM unnest($4::text[], $5::text[], $6::text[]) AS u(id, position, content)`,
      [parent, owner.workspaceId, owner.userId, blocks.map((b) => b[0]), blocks.map((b) => b[1]), blocks.map((b) => b[2])],
    );
    const inOrder = (await su.query('SELECT id FROM blocks WHERE page_id = $1 ORDER BY position, id', [parent])).rows.map((r) => r.id);
    const url = `/v1/pages/${parent}/blocks`;
    assert.deepEqual((await listAll(app, token, url, 9)).map((b) => b.id), inOrder);
  }
});

test('v1: renumbering the sidebar between two pages of a list loses none; a malformed cursor answers 400', async () => {
  const owner = await registerActor(app, 'owner');
  const token = await apiToken(owner);
  const [parent] = await seedPages(owner, null, positionsFor(1));
  const pages = await seedPages(owner, parent, legacyAppended(80));
  const url = `/v1/pages?parentId=${parent}&limit=30`;
  const first = await ok(app, token, 'GET', url);
  await ok(app, owner.token, 'PATCH', `/pages/${pages[75]}`, { beforeId: pages[70] }); // renumbers
  const second = await ok(app, token, 'GET', `${url}&cursor=${first.nextCursor}`);
  assert.deepEqual(second.items.map((p: Json) => p.id), pages.slice(30, 60));
  await su.query('DELETE FROM pages WHERE id = $1', [pages[59]]);
  const third = await ok(app, token, 'GET', `${url}&cursor=${second.nextCursor}`);
  assert.deepEqual(third.items.map((p: Json) => p.id).slice(0, 10), pages.slice(60, 70), 'the last page read was deleted meanwhile');
  for (const raw of ['null', '{"p":1,"i":"x"}', '{"p":"a","i":2}', '{"p":"\\u0000","i":"x"}', '{"p":"a","i":"\\u0000"}', 'not json']) {
    const res = await call(app, token, 'GET', `${url}&cursor=${Buffer.from(raw).toString('base64url')}`);
    assert.equal(res.status, 400, `${raw}: ${res.text}`);
  }
});

test('renumber_pages answers only people who may reorder that list', async () => {
  const f = await databaseFixture(app, su, legacyRenumbered(70));
  const viewer = await registerActor(app, 'viewer');
  await addMember(app, f.actor, viewer, 'viewer');
  const editor = await registerActor(app, 'editor');
  await addMember(app, f.actor, editor, 'editor');
  const outsider = await registerActor(app, 'outsider');
  const [hiddenParent] = await seedPages(f.actor, null, ['V'], { visibility: 'private' });
  await seedPages(f.actor, hiddenParent, ['V', 'V']);
  const ws = f.actor.workspaceId;
  const renumber = (who: Actor, workspace: string | null, parent: string | null, database: string | null) =>
    withIdentity(who.userId, (tx) => tx.$queryRaw`SELECT public.renumber_pages(${workspace}, ${parent}, ${database}, NULL) AS top`);
  for (const [who, args] of [
    [viewer, [ws, null, f.databaseId]], [viewer, [ws, null, null]], [outsider, [ws, null, f.databaseId]], [outsider, [ws, null, null]],
    [outsider, [outsider.workspaceId, null, f.databaseId]], [outsider, [outsider.workspaceId, hiddenParent, null]], [editor, [ws, hiddenParent, null]],
    [editor, [ws, null, randomUUID()]],
  ] as Array<[Actor, [string, string | null, string | null]]>) {
    await assert.rejects(renumber(who, ...args), /not allowed to reorder this list/, `${who.name}: ${args}`);
  }
  assert.deepEqual(await storedOrder(su, f.databaseId), f.ids);
  await renumber(editor, ws, null, f.databaseId);
  assert.deepEqual(await storedOrder(su, f.databaseId), f.ids, 'the order is the same');
  const { rows } = await su.query('SELECT position FROM pages WHERE database_id = $1 ORDER BY position', [f.databaseId]);
  assert.deepEqual(rows.map((r) => r.position), positionsFor(70), 'the keys are those of positionsFor');
});

test('the app role cannot use the renumbering allowance to move a locked page', async () => {
  const owner = await registerActor(app, 'owner');
  const editor = await registerActor(app, 'editor');
  await addMember(app, owner, editor, 'editor');
  const [page] = await seedPages(owner, null, ['V']);
  await ok(app, owner.token, 'PATCH', `/pages/${page}`, { locked: true });
  await assert.rejects(
    withIdentity(editor.userId, async (tx) => {
      await tx.$executeRaw`SELECT set_config('jotbury.renumbering', '1', true)`;
      await tx.$executeRaw`UPDATE pages SET position = 'z' WHERE id = ${page}`;
    }),
    /page is locked/,
  );
});

test('a row added while a renumbering waits for its locks is renumbered with the others', async () => {
  const f = await databaseFixture(app, su, legacyEqual(4));
  const holder = new pg.Client(SUPER_CFG);
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM pages WHERE id = $1 FOR NO KEY UPDATE', [f.ids[2]]);
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const renumbering = withIdentity(f.actor.userId, (tx) => tx.$queryRaw`SELECT public.renumber_pages(${f.actor.workspaceId}, NULL, ${f.databaseId}, NULL)::text AS top`);
    for (;;) {
      const { rows } = await su.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
      if (rows.length > 0) break;
    }
    const [added] = await seedRows(su, f.databaseId, ['VV']);
    await holder.query('COMMIT');
    await renumbering;
    assert.deepEqual(await storedOrder(su, f.databaseId), [...f.ids, added]);
    const { rows } = await su.query('SELECT position FROM pages WHERE id = $1', [added]);
    assert.equal(rows[0].position, positionsFor(5)[4]);
  } finally {
    await holder.end();
  }
});
