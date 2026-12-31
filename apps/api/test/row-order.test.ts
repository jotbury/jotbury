// The manual order of rows against a simple model (an array of ids): hundreds of random moves, inserts and duplicates
// through the real API, on databases of 5 to 2,000 rows whose positions are of every kind production may hold.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { positionsFor } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG, addMember, registerActor, type App } from './guests-helpers.ts';
import {
  ListModel, call, databaseFixture, dropResult, legacyAppended, legacyEqual, legacyRenumbered, listAll, ok, randomFrom, storedOrder, type Json,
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

const SEED = Number(process.env.ROW_ORDER_SEED ?? 20261222);
/** Equal, odd and mixed positions: what hand-written imports, API callers and older versions may have left behind. */
const oddPositions = (n: number) => {
  const pool = ['V', 'V', 'a0', 'B', '!', 'z', '_', '0', '000000000000', '500000000000', '500000000001', 'V500000000000', '500000000000000000', 'V0123456789012', 'é', 'x'.repeat(300)];
  return Array.from({ length: n }, (_, i) => pool[(i * 7) % pool.length]);
};

for (const [size, kind, positions, steps] of [
  [5, 'odd', oddPositions(5), 120],
  [63, 'appended by older versions', legacyAppended(63), 120],
  [101, 'renumbered by older versions', legacyRenumbered(101), 120],
  [600, 'appended by older versions', legacyAppended(600), 80],
  [2000, 'renumbered by older versions', legacyRenumbered(2000), 40],
  [2000, 'made now', positionsFor(2000), 40],
] as const) {
  test(`random moves, inserts and duplicates keep ${size} rows (${kind}) in the order of the model`, async () => {
    const f = await databaseFixture(app, su, positions);
    const model = new ListModel(f.ids);
    const random = randomFrom(SEED + size);
    const token = f.actor.token;
    const reorder = (payload: Json) => ok(app, token, 'POST', `/databases/${f.databaseId}/rows/reorder`, payload);
    const pick = () => model.ids[random(model.ids.length)];
    for (let step = 0; step < steps; step++) {
      const kindOfStep = random(10);
      let did: string;
      if (kindOfStep < 5) {
        // A drag of any row next to any other one, loaded or not.
        const moved = pick();
        const anchor = pick();
        if (anchor === moved) continue;
        const side = random(2) ? 'after' : 'before';
        const answer = await reorder({ pageId: moved, [side === 'after' ? 'beforeId' : 'afterId']: anchor });
        model.move(moved, side, anchor);
        did = `moved ${moved} ${side} ${anchor} to ${answer.position}`;
      } else if (kindOfStep === 5) {
        const moved = pick();
        await reorder({ pageId: moved });
        model.move(moved, 'after', model.ids.at(-1) === moved ? model.ids.at(-2)! : model.ids.at(-1)!);
        did = `moved ${moved} to the end`;
      } else if (kindOfStep === 6) {
        // A browser tab opened before the change: it sends the rows it has loaded.
        const loaded = model.ids.slice(0, 1 + random(Math.min(model.ids.length, 250)));
        const orderedIds = dropResult(loaded, random(loaded.length), random(loaded.length));
        await reorder({ orderedIds });
        model.arrange(orderedIds);
        did = `an old tab arranged ${loaded.length} rows`;
      } else if (kindOfStep === 7) {
        const row = await ok(app, token, 'POST', `/databases/${f.databaseId}/rows`, { title: `new ${step}` });
        model.append(row.id);
        did = `added ${row.id}`;
      } else {
        const source = pick();
        const copy = await ok(app, token, 'POST', `/rows/${source}/duplicate`);
        model.insertAfter(source, copy.id);
        did = `duplicated ${source}`;
      }
      assert.deepEqual(await storedOrder(su, f.databaseId), model.ids, `step ${step}: ${did} (seed ${SEED})`);
    }
    assert.deepEqual((await listAll(app, token, `/views/${f.viewId}/rows`)).map((r) => r.id), model.ids, 'what "Load more" returns');
    const { rows } = await su.query<{ longest: number; ties: number }>(
      `SELECT max(length(position)) AS longest, (count(*) - count(DISTINCT position))::int AS ties FROM pages WHERE database_id = $1`,
      [f.databaseId],
    );
    assert.ok(rows[0].longest <= 64 || kind === 'odd', `longest position: ${rows[0].longest}`);
    if (kind !== 'odd') assert.equal(rows[0].ties, 0, 'every row has a position of its own');
  });
}

test('one step repeated in one place, 150 times, never runs out of room', async () => {
  const f = await databaseFixture(app, su, positionsFor(3));
  const model = new ListModel(f.ids);
  for (let i = 0; i < 150; i++) {
    const copy = await ok(app, f.actor.token, 'POST', `/rows/${f.ids[0]}/duplicate`);
    model.insertAfter(f.ids[0], copy.id);
  }
  assert.deepEqual(await storedOrder(su, f.databaseId), model.ids);
});

test('a drag in a filtered view puts the row next to its neighbour there and moves nothing else', async () => {
  const f = await databaseFixture(app, su, legacyRenumbered(120));
  const token = f.actor.token;
  const flag = await ok(app, token, 'POST', `/databases/${f.databaseId}/properties`, { name: 'Flag', type: 'checkbox' });
  const shown = f.ids.filter((_, i) => i % 7 === 3);
  await su.query(
    `INSERT INTO database_row_values (page_id, property_id, workspace_id, value, updated_at)
     SELECT id, $2, workspace_id, 'true'::jsonb, now() FROM pages WHERE id = ANY($1::text[])`,
    [shown, flag.id],
  );
  const config = { v: 1, filter: { and: [{ propertyId: flag.id, op: 'eq', value: true }] } };
  const view = await ok(app, token, 'POST', `/databases/${f.databaseId}/views`, { name: 'Flagged', type: 'table', config });
  const visible = async () => (await listAll(app, token, `/views/${view.id}/rows`, 5)).map((r) => r.id);
  assert.deepEqual(await visible(), shown);

  const model = new ListModel(f.ids);
  await ok(app, token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { pageId: shown[1], beforeId: shown[4] });
  model.move(shown[1], 'after', shown[4]);
  assert.deepEqual(await storedOrder(su, f.databaseId), model.ids);
  assert.deepEqual(await visible(), dropResult(shown, 1, 4));

  const orderedIds = dropResult(await visible(), 9, 2);
  await ok(app, token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { orderedIds });
  model.arrange(orderedIds);
  assert.deepEqual(await storedOrder(su, f.databaseId), model.ids, 'an old tab: the rows the filter hides stay in their places');
  assert.deepEqual(await visible(), orderedIds);
});

test('"Load more" loses no row when the rows are renumbered between two pages', async () => {
  const f = await databaseFixture(app, su, legacyAppended(300));
  const url = `/views/${f.viewId}/rows?limit=100`;
  const first = await ok(app, f.actor.token, 'GET', url);
  await ok(app, f.actor.token, 'POST', `/rows/${f.ids[80]}/duplicate`); // renumbers: the 81st position is 81 characters long
  assert.equal((await su.query('SELECT position FROM pages WHERE id = $1', [f.ids[0]])).rows[0].position.length, positionsFor(1)[0].length, 'precondition: renumbered');
  const second = await ok(app, f.actor.token, 'GET', `${url}&cursor=${encodeURIComponent(first.nextCursor)}`);
  assert.deepEqual(second.items.map((r: Json) => r.id), f.ids.slice(100, 200));

  // The same with a cursor of the version before, which held the whole position, and when the last row has gone.
  const old = (id: string) => Buffer.from(JSON.stringify({ pos: 'V'.repeat(100), id, s: [] })).toString('base64url');
  const fromOld = await ok(app, f.actor.token, 'GET', `${url}&cursor=${old(f.ids[99])}`);
  assert.deepEqual(fromOld.items.map((r: Json) => r.id), f.ids.slice(100, 200));
  await su.query('DELETE FROM pages WHERE id = $1', [f.ids[199]]);
  const gone = await ok(app, f.actor.token, 'GET', `${url}&cursor=${encodeURIComponent(second.nextCursor)}`);
  assert.deepEqual(gone.items.map((r: Json) => r.id), f.ids.slice(200, 300), 'a short position is enough without its row');
});

test('a cursor that no server made answers 400', async () => {
  const f = await databaseFixture(app, su, ['V']);
  // Half an emoji is replaced, as in every request (request-input.ts): a place in the list, and no 500.
  for (const [pos, status] of [['\0', 400], [7, 400], ['\ud800', 200]]) {
    const cursor = Buffer.from(JSON.stringify({ pos, id: f.ids[0], s: [] })).toString('base64url');
    const res = await call(app, f.actor.token, 'GET', `/databases/${f.databaseId}/rows?cursor=${cursor}`);
    assert.equal(res.status, status, res.text);
  }
});

test('people moving, adding and duplicating rows at the same time lose and repeat nothing', async () => {
  for (const positions of [legacyRenumbered(90), positionsFor(90)]) {
    const f = await databaseFixture(app, su, positions);
    const second = await registerActor(app, 'second');
    await addMember(app, f.actor, second, 'editor');
    const random = randomFrom(SEED);
    const expected = new Set(f.ids);
    const statuses: Record<string, number> = {};
    for (let round = 0; round < 12; round++) {
      const pick = () => f.ids[random(f.ids.length)];
      const reorder = (token: string, payload: Json) => call(app, token, 'POST', `/databases/${f.databaseId}/rows/reorder`, payload);
      const loaded = f.ids.slice(0, 40);
      const [a, b, c, d] = [pick(), pick(), pick(), pick()];
      const answers = await Promise.all([
        ...(a === b ? [] : [reorder(f.actor.token, { pageId: a, beforeId: b })]),
        ...(c === d ? [] : [reorder(second.token, { pageId: c, afterId: d })]),
        reorder(second.token, { orderedIds: dropResult(loaded, random(40), random(40)) }),
        call(app, f.actor.token, 'POST', `/rows/${pick()}/duplicate`),
        call(app, second.token, 'POST', `/databases/${f.databaseId}/rows`, { title: 'new' }),
      ]);
      for (const r of answers) {
        statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        assert.ok(r.status === 200 || r.status === 409, `${r.status} ${r.text}`);
        if (r.status === 200 && r.body.id) expected.add(r.body.id);
      }
    }
    const now = await storedOrder(su, f.databaseId);
    assert.equal(now.length, expected.size);
    assert.deepEqual(new Set(now), expected);
    const { rows } = await su.query('SELECT count(DISTINCT position)::int AS n FROM pages WHERE database_id = $1', [f.databaseId]);
    assert.equal(rows[0].n, now.length, 'every row has a position of its own');
    // Everybody is done: the next move lands exactly where it was dropped.
    const model = new ListModel(now);
    await ok(app, second.token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { pageId: now[50], beforeId: now[3] });
    model.move(now[50], 'after', now[3]);
    assert.deepEqual(await storedOrder(su, f.databaseId), model.ids);
    console.log(`concurrent answers: ${JSON.stringify(statuses)}`);
  }
});

test('two people dropping different rows on the same row both land directly under it', async () => {
  const f = await databaseFixture(app, su, positionsFor(30));
  const second = await registerActor(app, 'second');
  await addMember(app, f.actor, second, 'editor');
  for (let round = 0; round < 15; round++) {
    const order = await storedOrder(su, f.databaseId);
    const [anchor, one, two] = [order[4], order[20], order[25]];
    const url = `/databases/${f.databaseId}/rows/reorder`;
    await Promise.all([
      ok(app, f.actor.token, 'POST', url, { pageId: one, beforeId: anchor }),
      ok(app, second.token, 'POST', url, { pageId: two, beforeId: anchor }),
    ]);
    const now = await storedOrder(su, f.databaseId);
    assert.deepEqual(new Set(now.slice(5, 7)), new Set([one, two]));
    const { rows } = await su.query('SELECT count(DISTINCT position)::int AS n FROM pages WHERE database_id = $1', [f.databaseId]);
    assert.equal(rows[0].n, 30, 'the second one saw where the first one landed');
    assert.deepEqual(now.filter((id) => id !== one && id !== two), order.filter((id) => id !== one && id !== two));
  }
});

test('a moved row must be a row of the database, next to another row of it', async () => {
  const f = await databaseFixture(app, su, positionsFor(3));
  const other = await databaseFixture(app, su, positionsFor(1), f.actor);
  const [a, b] = f.ids;
  const reorder = (payload: Json) => call(app, f.actor.token, 'POST', `/databases/${f.databaseId}/rows/reorder`, payload);
  assert.equal((await reorder({ pageId: other.ids[0], beforeId: a })).status, 404);
  for (const payload of [{ beforeId: other.ids[0] }, { afterId: other.ids[0] }, { beforeId: a }, { afterId: a }]) {
    const res = await reorder({ pageId: a, ...payload });
    assert.equal(res.status, 400, `${JSON.stringify(payload)}: ${res.text}`);
  }
  assert.equal((await reorder({ orderedIds: [a, b, other.ids[0]] })).status, 400);
  assert.equal((await reorder({ orderedIds: [a, b, a] })).status, 400);
  assert.deepEqual(await storedOrder(su, f.databaseId), f.ids);
});

/**
 * W's private database, shared with R, who may add and move rows in it. The hidden rows W keeps in a teamspace without R:
 * they are not shared the way the table is, so R reads every row but those.
 */
async function sharedFixture(positions: readonly string[], hidden: (i: number) => boolean) {
  const f = await databaseFixture(app, su, positions);
  await su.query(`UPDATE pages SET visibility = 'private' WHERE id = $1 OR database_id = $2`, [f.hostPageId, f.databaseId]);
  const r = await registerActor(app, 'grantee');
  await addMember(app, f.actor, r, 'editor');
  const seen = f.ids.filter((_, i) => !hidden(i));
  await su.query(
    `INSERT INTO page_permissions (id, page_id, user_id, role, created_by, workspace_id)
     SELECT gen_random_uuid(), p.id, $2, 'editor', $3, p.workspace_id FROM pages p WHERE p.id = ANY($1::text[])`,
    [[f.hostPageId, ...seen], r.userId, f.actor.userId],
  );
  const hiddenIds = f.ids.filter((id) => !seen.includes(id));
  const closed = await ok(app, f.actor.token, 'POST', `/workspaces/${f.actor.workspaceId}/teamspaces`, { name: 'Without R' });
  await su.query(`UPDATE pages SET visibility = 'teamspace', teamspace_id = $2 WHERE id = ANY($1::text[])`, [hiddenIds, closed.id]);
  return { ...f, r, seen, hidden: hiddenIds };
}

test('rows a person cannot read are neither moved, nor renumbered into a trace, nor named', async () => {
  for (const [kind, positions] of [['tied', legacyRenumbered(150)], ['long', legacyAppended(150)], ['new', positionsFor(150)]] as const) {
    // Hidden rows at the start, at the end, alone and in groups.
    const f = await sharedFixture(positions, (i) => i < 2 || i > 146 || i % 9 === 0 || (i > 60 && i < 75));
    const token = f.r.token;
    const visible = async () => (await listAll(app, token, `/databases/${f.databaseId}/rows`)).map((r) => r.id);
    assert.deepEqual(await visible(), f.seen, 'precondition: the person reads exactly the other rows');
    const editedBefore = (await su.query('SELECT id, row_version, updated_at, updated_by FROM pages WHERE id = ANY($1::text[]) ORDER BY id', [f.hidden])).rows;
    const model = new ListModel(f.seen);
    const random = randomFrom(SEED);
    for (let step = 0; step < 40; step++) {
      const all = await storedOrder(su, f.databaseId);
      const [moved, anchor] = [model.ids[random(model.ids.length)], model.ids[random(model.ids.length)]];
      const touched = new Set<string>();
      if (moved === anchor) continue;
      if (step % 4 === 3) {
        const loaded = model.ids.slice(0, 30);
        const orderedIds = dropResult(loaded, random(30), random(30));
        await ok(app, token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { orderedIds });
        model.arrange(orderedIds);
        for (const id of loaded) touched.add(id);
      } else {
        const side = step % 2 ? 'after' : 'before';
        const answer = await ok(app, token, 'POST', `/databases/${f.databaseId}/rows/reorder`, {
          pageId: moved,
          [side === 'after' ? 'beforeId' : 'afterId']: anchor,
        });
        assert.deepEqual(Object.keys(answer).sort(), ['ok', 'position']);
        model.move(moved, side, anchor);
        touched.add(moved);
      }
      assert.deepEqual(await visible(), model.ids, `${kind}, step ${step}: what the person sees`);
      const now = await storedOrder(su, f.databaseId);
      assert.deepEqual(now.filter((id) => !touched.has(id)), all.filter((id) => !touched.has(id)), `${kind}, step ${step}: every other row kept its place`);
    }
    const editedAfter = (await su.query('SELECT id, row_version, updated_at, updated_by FROM pages WHERE id = ANY($1::text[]) ORDER BY id', [f.hidden])).rows;
    assert.deepEqual(editedAfter, editedBefore, 'no hidden row is marked as edited');
  }
});

test('the positions a renumbering gives the rows a person sees do not depend on hidden rows', async () => {
  const keys = async (hidden: (i: number) => boolean, count: number) => {
    const f = await sharedFixture(legacyEqual(count), hidden);
    assert.equal(f.seen.length, 80);
    await ok(app, f.r.token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { pageId: f.seen[70], beforeId: f.seen[5] });
    return (await listAll(app, f.r.token, `/databases/${f.databaseId}/rows`)).map((r) => r.position);
  };
  assert.deepEqual(await keys((i) => i >= 20 && i < 60, 120), await keys(() => false, 80));
});

test('a hidden row as neighbour answers exactly like one that does not exist; a row one may only read answers 403', async () => {
  const f = await sharedFixture(positionsFor(6), (i) => i === 2);
  const url = `/databases/${f.databaseId}/rows/reorder`;
  const missing = '00000000-0000-4000-8000-000000000000';
  for (const payload of [(id: string) => ({ pageId: f.seen[0], beforeId: id }), (id: string) => ({ pageId: f.seen[0], afterId: id }), (id: string) => ({ pageId: id }), (id: string) => ({ orderedIds: [f.seen[0], id] })]) {
    const [hidden, unknown] = [await call(app, f.r.token, 'POST', url, payload(f.hidden[0])), await call(app, f.r.token, 'POST', url, payload(missing))];
    assert.ok(hidden.status === 400 || hidden.status === 404, hidden.text);
    assert.deepEqual([hidden.status, hidden.text], [unknown.status, unknown.text]);
  }
  await su.query(`UPDATE page_permissions SET role = 'viewer' WHERE user_id = $1 AND page_id = $2`, [f.r.userId, f.seen[1]]);
  assert.equal((await call(app, f.r.token, 'POST', url, { pageId: f.seen[1], beforeId: f.seen[3] })).status, 403);
  assert.equal((await call(app, f.r.token, 'POST', url, { orderedIds: [f.seen[1], f.seen[0]] })).status, 403);
  assert.deepEqual(await storedOrder(su, f.databaseId), f.ids, 'nothing moved');
});

test('the ids of a hidden row in the cursor tell nothing', async () => {
  const f = await sharedFixture(positionsFor(6), (i) => i === 2);
  const rowsAfter = async (id: string) => {
    const cursor = Buffer.from(JSON.stringify({ pos: 'V', cut: true, id, s: [] })).toString('base64url');
    return (await ok(app, f.r.token, 'GET', `/databases/${f.databaseId}/rows?cursor=${cursor}`)).items.map((r: Json) => r.id);
  };
  assert.deepEqual(await rowsAfter(f.hidden[0]), await rowsAfter('00000000-0000-4000-8000-000000000000'));
  assert.deepEqual(await rowsAfter(f.seen[1]), f.seen.slice(2), 'a row the person reads does work');
});

test('trashed rows keep their place: a restored one returns to it after the rows were renumbered', async () => {
  const f = await databaseFixture(app, su, legacyEqual(100));
  const token = f.actor.token;
  await ok(app, token, 'DELETE', `/rows/${f.ids[40]}`);
  const copy = await ok(app, token, 'POST', `/rows/${f.ids[10]}/duplicate`);
  await ok(app, token, 'POST', `/pages/${f.ids[40]}/restore-from-trash`);
  const model = new ListModel(f.ids);
  model.insertAfter(f.ids[10], copy.id);
  assert.deepEqual(await storedOrder(su, f.databaseId), model.ids);
});

test('a drag marks the row it moved as edited, and no other', async () => {
  const f = await databaseFixture(app, su, legacyEqual(80));
  const versions = async () => new Map((await su.query('SELECT id, row_version FROM pages WHERE database_id = $1', [f.databaseId])).rows.map((r) => [r.id, r.row_version]));
  const was = await versions();
  await ok(app, f.actor.token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { pageId: f.ids[3], beforeId: f.ids[60] });
  const now = await versions();
  assert.deepEqual([...now].filter(([id, v]) => was.get(id) !== v).map(([id]) => id), [f.ids[3]]);
});

test('a busy row does not deadlock with a renumbering: it is waited for, or the late one is answered 409', async () => {
  const f = await sharedFixture(legacyEqual(70), (i) => i === 30);
  const holder = new pg.Client(SUPER_CFG);
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM pages WHERE id = $1 FOR NO KEY UPDATE', [f.hidden[0]]);
    const res = await call(app, f.r.token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { pageId: f.seen[3], beforeId: f.seen[50] });
    assert.equal(res.status, 409, res.text);
    assert.deepEqual(await storedOrder(su, f.databaseId), f.ids, 'nothing moved');
  } finally {
    await holder.query('ROLLBACK');
    await holder.end();
  }
  await ok(app, f.r.token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { pageId: f.seen[3], beforeId: f.seen[50] });
});
