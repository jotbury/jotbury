// The manual order of rows and view tabs, driven the way the web app up to 2026-12-22 drives it: a drag sends the whole
// list the tab has loaded. Tabs that are still open after a deploy keep doing this, so it must keep working.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG, type App } from './guests-helpers.ts';
import {
  ListModel, call, databaseFixture, dropResult, legacyAppended, legacyRenumbered, listAll, ok, storedOrder, type Json,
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

test('bug 1: a duplicate lands directly under its source in a database with more than 62 rows', async () => {
  for (const [name, positions] of [['appended', legacyAppended(70)], ['renumbered', legacyRenumbered(200)]] as const) {
    const f = await databaseFixture(app, su, positions);
    const model = new ListModel(f.ids);
    for (const at of [15, 16, 20, 40, 60, 3]) {
      const source = model.ids[at];
      const copy = await ok(app, f.actor.token, 'POST', `/rows/${source}/duplicate`);
      model.insertAfter(source, copy.id);
      assert.deepEqual(await storedOrder(su, f.databaseId), model.ids, `${name}: after duplicating row ${at + 1}`);
    }
  }
});

test('bug 2: a drag among the first 100 loaded rows leaves the 50 unloaded rows where they were', async () => {
  const f = await databaseFixture(app, su, legacyAppended(150));
  const model = new ListModel(f.ids);
  const loaded = (await ok(app, f.actor.token, 'GET', `/views/${f.viewId}/rows?limit=100`)).items.map((r: Json) => r.id) as string[];
  const orderedIds = dropResult(loaded, 4, 9);
  await ok(app, f.actor.token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { orderedIds });
  model.arrange(orderedIds);
  assert.deepEqual(await storedOrder(su, f.databaseId), model.ids);
});

test('bug 3: a drag with more than 500 loaded rows is saved', async () => {
  const f = await databaseFixture(app, su, legacyAppended(601));
  const model = new ListModel(f.ids);
  const orderedIds = dropResult(f.ids.slice(0, 600), 4, 550);
  const res = await call(app, f.actor.token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { orderedIds });
  assert.equal(res.status, 200, res.text.slice(0, 200));
  model.arrange(orderedIds);
  assert.deepEqual(await storedOrder(su, f.databaseId), model.ids);
});

test('bug 4: view tabs stay in the order they were dropped in, whatever language rules the database sorts by', async () => {
  const f = await databaseFixture(app, su, []);
  const views = [{ id: f.viewId }] as Json[];
  for (let i = 2; i <= 9; i++) {
    views.push(await ok(app, f.actor.token, 'POST', `/databases/${f.databaseId}/views`, { name: `Tab ${i}`, type: 'table', config: { v: 1 } }));
  }
  const orderedIds = dropResult(views.map((v) => v.id), 0, 5);
  const answer = await ok(app, f.actor.token, 'POST', `/databases/${f.databaseId}/views/reorder`, { orderedIds });
  assert.deepEqual(answer.views.map((v: Json) => v.id), orderedIds, 'the answer');
  assert.deepEqual((await ok(app, f.actor.token, 'GET', `/databases/${f.databaseId}/views`)).map((v: Json) => v.id), orderedIds, 'a reload');
});

test('bug 7: "Load more" reaches the last row of a database that grew to 2,000 rows', async () => {
  const f = await databaseFixture(app, su, legacyAppended(2000));
  assert.deepEqual((await listAll(app, f.actor.token, `/views/${f.viewId}/rows`)).map((r) => r.id), f.ids);
});

test('a drag among rows with equal positions: they get room first, and only the dragged row moves', async () => {
  const f = await databaseFixture(app, su, legacyRenumbered(150));
  const orderedIds = dropResult(f.ids.slice(0, 100), 4, 70);
  await ok(app, f.actor.token, 'POST', `/databases/${f.databaseId}/rows/reorder`, { orderedIds });
  assert.deepEqual(await storedOrder(su, f.databaseId), [...orderedIds, ...f.ids.slice(100)]);
});
