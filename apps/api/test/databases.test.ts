// Stream S11 — Generic databases engine integration tests.
//
// Covers:
//   - Database, property, and row CRUD; title lives on pages.title (never database_row_values)
//   - Page tree isolation (row pages excluded from GET /pages, included in GET /search as kind:'row')
//   - Property rules (title undeletable/unretypable, compatible text-like type changes, select option cleanup)
//   - Person workspace-membership guard & relation same-workspace / target-database guard
//   - Two-way relations (createBack, symmetric add/remove, row delete cleanup, delete-both, self-relation)
//   - Rollup functions (count, count_values, percent_done, percent_checked, sum, min, max, earliest, latest)
//   - Stable cursor pagination with equal sort values
//   - Filter AST validation (depth > 4, > 20 conditions, unknown op, object payload) & SQL injection probe
//   - Role matrix (owner/admin/editor/commenter/viewer + cross-workspace 404)
//   - Raw Postgres RLS isolation on databases, database_properties, database_row_values, idempotency_keys
//   - Hosting page delete cascade
//   - Idempotency-Key replay and cross-user non-collision
//   - N+1 guard (constant query count for batched rollup hydration)
//   - Audit entries never store cell values

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { hydrateRows, type DbPropertyRecord } from '../src/databases/values.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `db-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `DB ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  app: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

interface DbResponse {
  id: string;
  workspaceId: string;
  pageId: string;
  name: string;
  icon: string | null;
  description: string | null;
  properties: Array<{ id: string; name: string; type: string; config: Record<string, unknown>; position: string }>;
}

interface RowResponse {
  id: string;
  databaseId: string;
  workspaceId: string;
  title: string;
  icon: string | null;
  position: string;
  values: Record<string, unknown>;
}

async function createDb(app: App, actor: Actor, workspaceId: string, name: string): Promise<DbResponse> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/databases`,
    headers: auth(actor.token),
    payload: { name },
  });
  assert.equal(res.statusCode, 200, `createDb ${name}: ${res.body}`);
  return JSON.parse(res.body) as DbResponse;
}

async function createProp(
  app: App,
  actor: Actor,
  dbId: string,
  payload: Record<string, unknown>,
): Promise<{ id: string; name: string; type: string; config: Record<string, unknown>; backProperty?: { id: string; name: string } }> {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/properties`,
    headers: auth(actor.token),
    payload,
  });
  assert.equal(res.statusCode, 200, `createProp ${String(payload.name)}: ${res.body}`);
  return JSON.parse(res.body);
}

async function createRow(
  app: App,
  actor: Actor,
  dbId: string,
  payload: Record<string, unknown>,
): Promise<RowResponse> {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/rows`,
    headers: auth(actor.token),
    payload,
  });
  assert.equal(res.statusCode, 200, `createRow: ${res.body}`);
  return JSON.parse(res.body) as RowResponse;
}

let app: App;
let owner: Actor;
let admin: Actor;
let editor: Actor;
let commenter: Actor;
let viewer: Actor;
let outsider: Actor;
let wsA: string;
let wsB: string;

before(async () => {
  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner');
  admin = await registerActor(app, 'admin');
  editor = await registerActor(app, 'editor');
  commenter = await registerActor(app, 'commenter');
  viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  wsA = owner.workspaceId;
  wsB = outsider.workspaceId;

  await inviteAndAccept(app, owner, wsA, admin, 'admin');
  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');
});

after(async () => {
  await app?.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('CRUD database, properties, rows; title is pages.title; page tree excludes rows; search marks kind row', async () => {
  const db = await createDb(app, editor, wsA, 'Inventory');
  assert.equal(db.properties.length, 1);
  assert.equal(db.properties[0].type, 'title');
  assert.equal(db.properties[0].name, 'Name');
  const titlePropId = db.properties[0].id;

  // List databases in workspace.
  const listRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/databases`,
    headers: auth(viewer.token),
  });
  assert.equal(listRes.statusCode, 200);
  const dbs = JSON.parse(listRes.body) as Array<{ id: string }>;
  assert.ok(dbs.some((d) => d.id === db.id));

  // Update database name syncs to hosting page title.
  const patchDb = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}`,
    headers: auth(editor.token),
    payload: { name: 'Catalog', description: 'Generic items' },
  });
  assert.equal(patchDb.statusCode, 200);
  const hostPageRes = await app.inject({
    method: 'GET',
    url: `/pages/${db.pageId}`,
    headers: auth(viewer.token),
  });
  assert.equal(hostPageRes.statusCode, 200);
  assert.equal((JSON.parse(hostPageRes.body) as { title: string }).title, 'Catalog');

  // Cannot create a second title property, cannot delete title, cannot retype title.
  const dupTitle = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/properties`,
    headers: auth(editor.token),
    payload: { name: 'Second Title', type: 'title' },
  });
  assert.equal(dupTitle.statusCode, 400);

  const delTitle = await app.inject({
    method: 'DELETE',
    url: `/databases/${db.id}/properties/${titlePropId}`,
    headers: auth(editor.token),
  });
  assert.equal(delTitle.statusCode, 400);

  const retypeTitle = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${titlePropId}`,
    headers: auth(editor.token),
    payload: { type: 'text' },
  });
  assert.equal(retypeTitle.statusCode, 400);

  // Compatible text-like type change works; incompatible type change fails 400.
  const notesProp = await createProp(app, editor, db.id, { name: 'Notes', type: 'text' });
  const toUrl = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${notesProp.id}`,
    headers: auth(editor.token),
    payload: { type: 'url' },
  });
  assert.equal(toUrl.statusCode, 200);
  const toNum = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${notesProp.id}`,
    headers: auth(editor.token),
    payload: { type: 'number' },
  });
  assert.equal(toNum.statusCode, 400);

  // Create a row setting title via values[titlePropId].
  const row = await createRow(app, editor, db.id, {
    values: { [titlePropId]: 'Cobalt Widget' },
  });
  assert.equal(row.title, 'Cobalt Widget');
  assert.equal(row.values[titlePropId], 'Cobalt Widget');

  // Prove title is NOT stored in database_row_values (single source of truth on pages.title).
  const rawTitleValues = await withIdentity(owner.userId, (tx) =>
    tx.databaseRowValue.findMany({ where: { pageId: row.id, propertyId: titlePropId } }),
  );
  assert.equal(rawTitleValues.length, 0);

  // Normal page tree excludes database row pages, while hosting page stays in the tree.
  const pagesAll = await app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${wsA}&all=1`,
    headers: auth(viewer.token),
  });
  assert.equal(pagesAll.statusCode, 200);
  const treePages = JSON.parse(pagesAll.body) as Array<{ id: string }>;
  assert.ok(treePages.some((p) => p.id === db.pageId), 'hosting page must appear in page tree');
  assert.equal(treePages.some((p) => p.id === row.id), false, 'row page must be excluded from page tree');

  // Workspace search includes row pages marked kind:'row'.
  const searchRes = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${wsA}&q=Cobalt`,
    headers: auth(viewer.token),
  });
  assert.equal(searchRes.statusCode, 200);
  const searchItems = (JSON.parse(searchRes.body) as { items: Array<{ id: string; kind: string; databaseId: string | null }> }).items;
  const hit = searchItems.find((i) => i.id === row.id);
  assert.ok(hit, 'row page should appear in workspace search');
  assert.equal(hit.kind, 'row');
  assert.equal(hit.databaseId, db.id);

  // Reorder properties & rows.
  const prop2 = await createProp(app, editor, db.id, { name: 'Score', type: 'number', config: { format: 'number' } });
  const reorderProps = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/reorder`,
    headers: auth(editor.token),
    payload: { orderedIds: [prop2.id, titlePropId, notesProp.id] },
  });
  assert.equal(reorderProps.statusCode, 200);
  const reordered = (JSON.parse(reorderProps.body) as { properties: Array<{ id: string }> }).properties;
  assert.equal(reordered[0].id, prop2.id);

  // Delete row.
  const delRow = await app.inject({
    method: 'DELETE',
    url: `/rows/${row.id}`,
    headers: auth(editor.token),
  });
  assert.equal(delRow.statusCode, 200);
  const getDeleted = await app.inject({
    method: 'GET',
    url: `/rows/${row.id}`,
    headers: auth(editor.token),
  });
  assert.equal(getDeleted.statusCode, 404);
});

test('select and multi_select option removal clears values in one transaction', async () => {
  const db = await createDb(app, editor, wsA, 'Tags DB');
  const optA = crypto.randomUUID();
  const optB = crypto.randomUUID();
  const sel = await createProp(app, editor, db.id, {
    name: 'Category',
    type: 'select',
    config: {
      options: [
        { id: optA, name: 'Alpha', color: 'blue' },
        { id: optB, name: 'Beta', color: 'green' },
      ],
    },
  });
  const msel = await createProp(app, editor, db.id, {
    name: 'Labels',
    type: 'multi_select',
    config: {
      options: [
        { id: optA, name: 'Alpha', color: 'blue' },
        { id: optB, name: 'Beta', color: 'green' },
      ],
    },
  });

  const row = await createRow(app, editor, db.id, {
    title: 'Tagged Row',
    values: { [sel.id]: optA, [msel.id]: [optA, optB] },
  });
  assert.equal(row.values[sel.id], optA);
  assert.deepEqual(row.values[msel.id], [optA, optB]);

  // Remove optA from both properties.
  const p1 = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${sel.id}`,
    headers: auth(editor.token),
    payload: { config: { options: [{ id: optB, name: 'Beta', color: 'green' }] } },
  });
  assert.equal(p1.statusCode, 200);

  const p2 = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${msel.id}`,
    headers: auth(editor.token),
    payload: { config: { options: [{ id: optB, name: 'Beta', color: 'green' }] } },
  });
  assert.equal(p2.statusCode, 200);

  const refreshed = await app.inject({
    method: 'GET',
    url: `/rows/${row.id}`,
    headers: auth(viewer.token),
  });
  assert.equal(refreshed.statusCode, 200);
  const body = JSON.parse(refreshed.body) as RowResponse;
  assert.equal(body.values[sel.id], null, 'removed select option must be cleared');
  assert.deepEqual(body.values[msel.id], [optB], 'removed multi_select option must be stripped');
});

test('person validation rejects non-workspace members; relation rejects cross-workspace and wrong-database targets', async () => {
  const dbA1 = await createDb(app, editor, wsA, 'DB A1');
  const dbA2 = await createDb(app, editor, wsA, 'DB A2');
  const dbB = await createDb(app, outsider, wsB, 'DB B');

  const personProp = await createProp(app, editor, dbA1.id, { name: 'Assignee', type: 'person' });
  const relProp = await createProp(app, editor, dbA1.id, {
    name: 'Linked',
    type: 'relation',
    config: { targetDatabaseId: dbA2.id, limit: 'many' },
  });

  // Creating a relation targeting a database in another workspace is rejected.
  const crossWsProp = await app.inject({
    method: 'POST',
    url: `/databases/${dbA1.id}/properties`,
    headers: auth(editor.token),
    payload: { name: 'BadRel', type: 'relation', config: { targetDatabaseId: dbB.id } },
  });
  assert.ok(crossWsProp.statusCode === 400 || crossWsProp.statusCode === 404);

  const rowA2 = await createRow(app, editor, dbA2.id, { title: 'Target Row' });
  const rowB = await createRow(app, outsider, dbB.id, { title: 'Foreign Row' });
  const rowA1Other = await createRow(app, editor, dbA1.id, { title: 'Same DB Row' });

  // Valid workspace member in person succeeds.
  const okRow = await createRow(app, editor, dbA1.id, {
    title: 'Valid Row',
    values: { [personProp.id]: [viewer.userId], [relProp.id]: [rowA2.id] },
  });
  assert.deepEqual(okRow.values[personProp.id], [viewer.userId]);
  assert.deepEqual(okRow.values[relProp.id], [rowA2.id]);

  // Outsider (not a member of wsA) in person MUST be rejected 400.
  const badPerson = await app.inject({
    method: 'PATCH',
    url: `/rows/${okRow.id}`,
    headers: auth(editor.token),
    payload: { values: { [personProp.id]: [outsider.userId] } },
  });
  assert.equal(badPerson.statusCode, 400);

  // Relation target from another workspace MUST be rejected 400.
  const badRelWs = await app.inject({
    method: 'PATCH',
    url: `/rows/${okRow.id}`,
    headers: auth(editor.token),
    payload: { values: { [relProp.id]: [rowB.id] } },
  });
  assert.equal(badRelWs.statusCode, 400);

  // Relation target from wrong database in the same workspace MUST be rejected 400.
  const badRelDb = await app.inject({
    method: 'PATCH',
    url: `/rows/${okRow.id}`,
    headers: auth(editor.token),
    payload: { values: { [relProp.id]: [rowA1Other.id] } },
  });
  assert.equal(badRelDb.statusCode, 400);

  // Relation target that is a normal page (not a database row) MUST be rejected 400.
  const badRelHost = await app.inject({
    method: 'PATCH',
    url: `/rows/${okRow.id}`,
    headers: auth(editor.token),
    payload: { values: { [relProp.id]: [dbA2.pageId] } },
  });
  assert.equal(badRelHost.statusCode, 400);
});

test('two-way relation consistency (add, remove, row delete, self-relation, delete-both)', async () => {
  const dbLeft = await createDb(app, editor, wsA, 'Left Table');
  const dbRight = await createDb(app, editor, wsA, 'Right Table');

  const rel = await createProp(app, editor, dbLeft.id, {
    name: 'Right Items',
    type: 'relation',
    config: { targetDatabaseId: dbRight.id, limit: 'many' },
    createBack: true,
    backName: 'Left Items',
  });
  assert.ok(rel.backProperty?.id, 'createBack must create paired back property');
  const backId = rel.backProperty!.id;

  const leftRow = await createRow(app, editor, dbLeft.id, { title: 'L1' });
  const rightRow1 = await createRow(app, editor, dbRight.id, { title: 'R1' });
  const rightRow2 = await createRow(app, editor, dbRight.id, { title: 'R2' });

  // Link L1 -> [R1, R2]; both R1 and R2 should have L1 in back property.
  const linkRes = await app.inject({
    method: 'PATCH',
    url: `/rows/${leftRow.id}`,
    headers: auth(editor.token),
    payload: { values: { [rel.id]: [rightRow1.id, rightRow2.id] } },
  });
  assert.equal(linkRes.statusCode, 200);

  const r1AfterLink = JSON.parse(
    (await app.inject({ method: 'GET', url: `/rows/${rightRow1.id}`, headers: auth(viewer.token) })).body,
  ) as RowResponse;
  assert.deepEqual(r1AfterLink.values[backId], [leftRow.id]);

  // Remove R1 from L1 -> R1's back property becomes [], R2 keeps [L1].
  const unlinkRes = await app.inject({
    method: 'PATCH',
    url: `/rows/${leftRow.id}`,
    headers: auth(editor.token),
    payload: { values: { [rel.id]: [rightRow2.id] } },
  });
  assert.equal(unlinkRes.statusCode, 200);

  const r1AfterUnlink = JSON.parse(
    (await app.inject({ method: 'GET', url: `/rows/${rightRow1.id}`, headers: auth(viewer.token) })).body,
  ) as RowResponse;
  assert.deepEqual(r1AfterUnlink.values[backId], []);

  const r2StillLinked = JSON.parse(
    (await app.inject({ method: 'GET', url: `/rows/${rightRow2.id}`, headers: auth(viewer.token) })).body,
  ) as RowResponse;
  assert.deepEqual(r2StillLinked.values[backId], [leftRow.id]);

  // Deleting L1 removes L1 from R2's back property.
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/rows/${leftRow.id}`, headers: auth(editor.token) })).statusCode,
    200,
  );
  const r2AfterDelete = JSON.parse(
    (await app.inject({ method: 'GET', url: `/rows/${rightRow2.id}`, headers: auth(viewer.token) })).body,
  ) as RowResponse;
  assert.deepEqual(r2AfterDelete.values[backId], []);

  // Self-relation on dbLeft.
  const selfRel = await createProp(app, editor, dbLeft.id, {
    name: 'Parent Item',
    type: 'relation',
    config: { targetDatabaseId: dbLeft.id, limit: 'one' },
    createBack: true,
    backName: 'Child Items',
  });
  const selfBackId = selfRel.backProperty!.id;
  const parentItem = await createRow(app, editor, dbLeft.id, { title: 'Parent' });
  const childItem = await createRow(app, editor, dbLeft.id, {
    title: 'Child',
    values: { [selfRel.id]: [parentItem.id] },
  });
  assert.deepEqual(childItem.values[selfRel.id], [parentItem.id]);

  const parentRefreshed = JSON.parse(
    (await app.inject({ method: 'GET', url: `/rows/${parentItem.id}`, headers: auth(viewer.token) })).body,
  ) as RowResponse;
  assert.deepEqual(parentRefreshed.values[selfBackId], [childItem.id]);

  // Deleting one side of a two-way relation deletes the back property too.
  const delRel = await app.inject({
    method: 'DELETE',
    url: `/databases/${dbLeft.id}/properties/${rel.id}`,
    headers: auth(editor.token),
  });
  assert.equal(delRel.statusCode, 200);

  const rightDbAfter = JSON.parse(
    (await app.inject({ method: 'GET', url: `/databases/${dbRight.id}`, headers: auth(viewer.token) })).body,
  ) as DbResponse;
  assert.equal(rightDbAfter.properties.some((p) => p.id === backId), false, 'back property must be deleted too');
});

test('rollup functions (count, count_values, percent_done, percent_checked, sum, min, max, earliest, latest) + N+1 batch guard', async () => {
  const parentDb = await createDb(app, editor, wsA, 'Groups');
  const childDb = await createDb(app, editor, wsA, 'Items');

  const stNotStarted = crypto.randomUUID();
  const stInProgress = crypto.randomUUID();
  const stDone = crypto.randomUUID();

  const statusProp = await createProp(app, editor, childDb.id, {
    name: 'Status',
    type: 'status',
    config: {
      options: [
        { id: stNotStarted, name: 'Todo', color: 'gray', group: 'not_started' },
        { id: stInProgress, name: 'Doing', color: 'blue', group: 'in_progress' },
        { id: stDone, name: 'Done', color: 'green', group: 'done' },
      ],
    },
  });
  const checkProp = await createProp(app, editor, childDb.id, { name: 'Verified', type: 'checkbox' });
  const pointsProp = await createProp(app, editor, childDb.id, { name: 'Points', type: 'number' });
  const dueProp = await createProp(app, editor, childDb.id, { name: 'Due', type: 'date' });

  const relProp = await createProp(app, editor, parentDb.id, {
    name: 'Items',
    type: 'relation',
    config: { targetDatabaseId: childDb.id, limit: 'many' },
  });

  const rCount = await createProp(app, editor, parentDb.id, {
    name: 'R Count',
    type: 'rollup',
    config: { relationPropertyId: relProp.id, targetPropertyId: null, fn: 'count' },
  });
  const rCountVals = await createProp(app, editor, parentDb.id, {
    name: 'R CountVals',
    type: 'rollup',
    config: { relationPropertyId: relProp.id, targetPropertyId: pointsProp.id, fn: 'count_values' },
  });
  const rPctDone = await createProp(app, editor, parentDb.id, {
    name: 'R PctDone',
    type: 'rollup',
    config: { relationPropertyId: relProp.id, targetPropertyId: statusProp.id, fn: 'percent_done' },
  });
  const rPctChecked = await createProp(app, editor, parentDb.id, {
    name: 'R PctChecked',
    type: 'rollup',
    config: { relationPropertyId: relProp.id, targetPropertyId: checkProp.id, fn: 'percent_checked' },
  });
  const rSum = await createProp(app, editor, parentDb.id, {
    name: 'R Sum',
    type: 'rollup',
    config: { relationPropertyId: relProp.id, targetPropertyId: pointsProp.id, fn: 'sum' },
  });
  const rMin = await createProp(app, editor, parentDb.id, {
    name: 'R Min',
    type: 'rollup',
    config: { relationPropertyId: relProp.id, targetPropertyId: pointsProp.id, fn: 'min' },
  });
  const rMax = await createProp(app, editor, parentDb.id, {
    name: 'R Max',
    type: 'rollup',
    config: { relationPropertyId: relProp.id, targetPropertyId: pointsProp.id, fn: 'max' },
  });
  const rEarliest = await createProp(app, editor, parentDb.id, {
    name: 'R Earliest',
    type: 'rollup',
    config: { relationPropertyId: relProp.id, targetPropertyId: dueProp.id, fn: 'earliest' },
  });
  const rLatest = await createProp(app, editor, parentDb.id, {
    name: 'R Latest',
    type: 'rollup',
    config: { relationPropertyId: relProp.id, targetPropertyId: dueProp.id, fn: 'latest' },
  });

  const c1 = await createRow(app, editor, childDb.id, {
    title: 'C1',
    values: {
      [statusProp.id]: stDone,
      [checkProp.id]: true,
      [pointsProp.id]: 10,
      [dueProp.id]: { start: '2026-11-01', end: '2026-11-05' },
    },
  });
  const c2 = await createRow(app, editor, childDb.id, {
    title: 'C2',
    values: {
      [statusProp.id]: stInProgress,
      [checkProp.id]: false,
      [pointsProp.id]: 30,
      [dueProp.id]: { start: '2026-11-10' },
    },
  });
  const c3 = await createRow(app, editor, childDb.id, {
    title: 'C3',
    values: {
      [statusProp.id]: stNotStarted,
      [checkProp.id]: true,
      [dueProp.id]: { start: '2026-10-15', end: '2026-12-01' },
    },
  });
  const c4 = await createRow(app, editor, childDb.id, {
    title: 'C4',
    values: {
      [statusProp.id]: stDone,
      [checkProp.id]: false,
      [pointsProp.id]: 20,
    },
  });

  const emptyGroup = await createRow(app, editor, parentDb.id, { title: 'Empty Group' });
  const fullGroup = await createRow(app, editor, parentDb.id, {
    title: 'Full Group',
    values: { [relProp.id]: [c1.id, c2.id, c3.id, c4.id] },
  });

  // Empty set: percent_done = 0, count = 0, sum = 0, min/max/earliest/latest = null.
  assert.equal(emptyGroup.values[rCount.id], 0);
  assert.equal(emptyGroup.values[rCountVals.id], 0);
  assert.equal(emptyGroup.values[rPctDone.id], 0);
  assert.equal(emptyGroup.values[rPctChecked.id], 0);
  assert.equal(emptyGroup.values[rSum.id], 0);
  assert.equal(emptyGroup.values[rMin.id], null);
  assert.equal(emptyGroup.values[rMax.id], null);
  assert.equal(emptyGroup.values[rEarliest.id], null);
  assert.equal(emptyGroup.values[rLatest.id], null);

  // Full group: 2 of 4 done (0.5), 2 of 4 checked (0.5), 3 non-empty points (sum 60, min 10, max 30).
  assert.equal(fullGroup.values[rCount.id], 4);
  assert.equal(fullGroup.values[rCountVals.id], 3);
  assert.equal(fullGroup.values[rPctDone.id], 0.5);
  assert.equal(fullGroup.values[rPctChecked.id], 0.5);
  assert.equal(fullGroup.values[rSum.id], 60);
  assert.equal(fullGroup.values[rMin.id], 10);
  assert.equal(fullGroup.values[rMax.id], 30);
  assert.equal(fullGroup.values[rEarliest.id], '2026-10-15');
  assert.equal(fullGroup.values[rLatest.id], '2026-12-01');

  // N+1 guard: create 10 more parent rows linked to child rows and count DB queries inside hydrateRows.
  for (let i = 0; i < 10; i++) {
    await createRow(app, editor, parentDb.id, {
      title: `Batch Group ${i}`,
      values: { [relProp.id]: [c1.id, c2.id] },
    });
  }

  let queryCount = 0;
  await withIdentity(owner.userId, async (tx) => {
    const props = (
      await tx.databaseProperty.findMany({ where: { databaseId: parentDb.id } })
    ).map((p) => ({ ...p, type: p.type as DbPropertyRecord['type'] }));
    const pages = await tx.page.findMany({ where: { databaseId: parentDb.id } });
    assert.ok(pages.length >= 12);

    const countedTx = new Proxy(tx, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver);
        if (val && typeof val === 'object' && 'findMany' in val) {
          return new Proxy(val, {
            get(mTarget, mProp, mReceiver) {
              const fn = Reflect.get(mTarget, mProp, mReceiver);
              if (typeof fn === 'function') {
                return (...args: unknown[]) => {
                  queryCount++;
                  return fn.apply(mTarget, args);
                };
              }
              return fn;
            },
          });
        }
        return val;
      },
    }) as Prisma.TransactionClient;

    const hydrated = await hydrateRows(countedTx, props, pages);
    assert.equal(hydrated.length, pages.length);
  });

  // 1 query for row values + 1 target pages + 1 target props + 1 target values = 4 total (constant, never N+1).
  assert.ok(queryCount <= 4, `expected <= 4 batched queries for 12+ rows, got ${queryCount}`);
});

test('stable cursor pagination with equal sort values, filter AST validation, and SQL injection probe', async () => {
  const db = await createDb(app, editor, wsA, 'Query DB');
  const numProp = await createProp(app, editor, db.id, { name: 'Rank', type: 'number' });
  const textProp = await createProp(app, editor, db.id, { name: 'Summary', type: 'text' });

  // Create 5 rows all with the SAME sort value (Rank = 10) to test tie-breaker stability.
  const createdIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await createRow(app, editor, db.id, {
      title: `Row ${i}`,
      values: { [numProp.id]: 10, [textProp.id]: `Item alpha ${i}` },
    });
    createdIds.push(r.id);
  }
  const extraRow = await createRow(app, editor, db.id, {
    title: 'Row High',
    values: { [numProp.id]: 99, [textProp.id]: 'Needle value' },
  });

  // Paginate with limit=2 and sort by Rank ASC.
  const sortParam = encodeURIComponent(JSON.stringify([{ propertyId: numProp.id, direction: 'asc' }]));
  const collected: string[] = [];
  let cursor: string | null = null;
  for (let pageNum = 0; pageNum < 10; pageNum++) {
    const url: string = `/databases/${db.id}/rows?limit=2&sort=${sortParam}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res: Awaited<ReturnType<typeof app.inject>> = await app.inject({ method: 'GET', url, headers: auth(viewer.token) });
    assert.equal(res.statusCode, 200, `page ${pageNum}: ${res.body}`);
    const body = JSON.parse(res.body) as { items: RowResponse[]; nextCursor: string | null };
    for (const item of body.items) collected.push(item.id);
    cursor = body.nextCursor;
    if (!cursor) break;
  }

  assert.equal(collected.length, 6, 'all 6 rows returned across pages');
  assert.equal(new Set(collected).size, 6, 'no duplicate rows across pages');
  assert.equal(collected[5], extraRow.id, 'highest rank sorts last');

  // Filter: valid AND filter.
  const validFilter = {
    and: [
      { propertyId: numProp.id, op: 'gt', value: 50 },
      { propertyId: textProp.id, op: 'contains', value: 'Needle' },
    ],
  };
  const fRes = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows?filter=${encodeURIComponent(JSON.stringify(validFilter))}`,
    headers: auth(viewer.token),
  });
  assert.equal(fRes.statusCode, 200);
  const fItems = (JSON.parse(fRes.body) as { items: RowResponse[] }).items;
  assert.equal(fItems.length, 1);
  assert.equal(fItems[0].id, extraRow.id);

  // SQL injection probe in a text filter value returns 200 with 0 matches and leaves tables intact.
  const sqliFilter = {
    propertyId: textProp.id,
    op: 'contains',
    value: "'; DROP TABLE pages; --",
  };
  const sqliRes = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows?filter=${encodeURIComponent(JSON.stringify(sqliFilter))}`,
    headers: auth(viewer.token),
  });
  assert.equal(sqliRes.statusCode, 200);
  assert.equal((JSON.parse(sqliRes.body) as { items: RowResponse[] }).items.length, 0);

  // Invalid filter ASTs rejected 400: unknown op, depth > 4, > 20 conditions, non-parameterisable object.
  const badFilters = [
    { propertyId: textProp.id, op: 'bogus_op', value: 'x' },
    { and: [{ or: [{ and: [{ or: [{ propertyId: textProp.id, op: 'eq', value: 'x' }] }] }] }] },
    { and: Array.from({ length: 21 }, () => ({ propertyId: textProp.id, op: 'eq', value: 'x' })) },
    { propertyId: textProp.id, op: 'eq', value: { rawSql: '1=1' } },
  ];
  for (const bf of badFilters) {
    const res = await app.inject({
      method: 'GET',
      url: `/databases/${db.id}/rows?filter=${encodeURIComponent(JSON.stringify(bf))}`,
      headers: auth(viewer.token),
    });
    assert.equal(res.statusCode, 400, `expected 400 for bad filter: ${JSON.stringify(bf)}`);
  }
});

test('role matrix (viewer/commenter 403 on write, editor ok, admin/owner delete db, outsider 404)', async () => {
  const db = await createDb(app, owner, wsA, 'Role Matrix DB');
  const prop = await createProp(app, editor, db.id, { name: 'Flag', type: 'checkbox' });
  const row = await createRow(app, editor, db.id, { title: 'Matrix Row', values: { [prop.id]: false } });

  // Viewer and commenter: READ 200, WRITE 403.
  for (const actor of [viewer, commenter]) {
    assert.equal(
      (await app.inject({ method: 'GET', url: `/databases/${db.id}`, headers: auth(actor.token) })).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `/databases/${db.id}/rows`, headers: auth(actor.token) })).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `/rows/${row.id}`, headers: auth(actor.token) })).statusCode,
      200,
    );

    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/workspaces/${wsA}/databases`,
          headers: auth(actor.token),
          payload: { name: 'Blocked' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/databases/${db.id}/properties`,
          headers: auth(actor.token),
          payload: { name: 'BlockedProp', type: 'text' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/databases/${db.id}/rows`,
          headers: auth(actor.token),
          payload: { title: 'BlockedRow' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/rows/${row.id}`,
          headers: auth(actor.token),
          payload: { values: { [prop.id]: true } },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'DELETE', url: `/rows/${row.id}`, headers: auth(actor.token) })).statusCode,
      403,
    );
  }

  // Editor can write cells, but CANNOT delete the database (owner/admin only).
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/rows/${row.id}`,
        headers: auth(editor.token),
        payload: { values: { [prop.id]: true } },
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/databases/${db.id}`, headers: auth(editor.token) })).statusCode,
    403,
  );

  // Outsider gets 404 everywhere (never leaks existence).
  assert.equal(
    (await app.inject({ method: 'GET', url: `/workspaces/${wsA}/databases`, headers: auth(outsider.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${db.id}`, headers: auth(outsider.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${db.id}/rows`, headers: auth(outsider.token) })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/rows/${row.id}`, headers: auth(outsider.token) })).statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/rows/${row.id}`,
        headers: auth(outsider.token),
        payload: { title: 'Hijack' },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/databases/${db.id}`, headers: auth(outsider.token) })).statusCode,
    404,
  );

  // Admin can delete the database.
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/databases/${db.id}`, headers: auth(admin.token) })).statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: 'GET', url: `/databases/${db.id}`, headers: auth(owner.token) })).statusCode,
    404,
  );
});

test('raw Postgres RLS prevents cross-workspace reads and viewer/outsider writes on all database tables', async () => {
  const db = await createDb(app, owner, wsA, 'RLS Target DB');
  const prop = await createProp(app, owner, db.id, { name: 'SecretText', type: 'text' });
  const row = await createRow(app, owner, db.id, {
    title: 'Sensitive Row',
    values: { [prop.id]: 'top-secret-cell' },
  });

  // Outsider sees zero rows across all 4 tables via raw withIdentity.
  await withIdentity(outsider.userId, async (tx) => {
    const dbs = await tx.database.findMany({ where: { id: db.id } });
    const props = await tx.databaseProperty.findMany({ where: { databaseId: db.id } });
    const vals = await tx.databaseRowValue.findMany({ where: { pageId: row.id } });
    const pages = await tx.page.findMany({ where: { id: row.id } });
    assert.equal(dbs.length, 0);
    assert.equal(props.length, 0);
    assert.equal(vals.length, 0);
    assert.equal(pages.length, 0);
  });

  // Viewer cannot write directly to database_row_values even bypassing API middleware.
  await assert.rejects(
    withIdentity(viewer.userId, async (tx) => {
      await tx.databaseRowValue.create({
        data: {
          pageId: row.id,
          propertyId: prop.id,
          workspaceId: wsA,
          value: 'viewer-write',
        },
      });
    }),
  );

  // Permanently deleting the hosting page cascades to databases, properties, row pages, and row values.
  const delHost = await app.inject({
    method: 'DELETE',
    url: `/pages/${db.pageId}`,
    headers: auth(owner.token),
  });
  assert.equal(delHost.statusCode, 200);
  // DELETE /pages/:id is now a soft delete (trash); only permanent delete cascades.
  const permHost = await app.inject({
    method: 'DELETE',
    url: `/pages/${db.pageId}/permanent`,
    headers: auth(owner.token),
  });
  assert.equal(permHost.statusCode, 200, permHost.body);

  await withIdentity(owner.userId, async (tx) => {
    assert.equal(await tx.database.findFirst({ where: { id: db.id } }), null);
    assert.equal((await tx.databaseProperty.findMany({ where: { databaseId: db.id } })).length, 0);
    assert.equal(await tx.page.findFirst({ where: { id: row.id } }), null);
    assert.equal((await tx.databaseRowValue.findMany({ where: { pageId: row.id } })).length, 0);
  });
});

test('Idempotency-Key replays response for same user and does not collide across users; audit omits cell values', async () => {
  const key = `idem-${crypto.randomUUID()}`;

  // 1) POST /workspaces/:id/databases replay for owner.
  const dbRes1 = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/databases`,
    headers: { ...auth(owner.token), 'idempotency-key': key },
    payload: { name: 'Idem DB' },
  });
  assert.equal(dbRes1.statusCode, 200);
  const db1 = JSON.parse(dbRes1.body) as DbResponse;

  const dbRes2 = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/databases`,
    headers: { ...auth(owner.token), 'idempotency-key': key },
    payload: { name: 'Idem DB' },
  });
  assert.equal(dbRes2.statusCode, 200);
  const db2 = JSON.parse(dbRes2.body) as DbResponse;
  assert.equal(db2.id, db1.id, 'same user + same Idempotency-Key must return original database');

  // 2) Different user with the SAME key on the same route does NOT collide.
  const dbRes3 = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/databases`,
    headers: { ...auth(editor.token), 'idempotency-key': key },
    payload: { name: 'Editor Idem DB' },
  });
  assert.equal(dbRes3.statusCode, 200);
  const db3 = JSON.parse(dbRes3.body) as DbResponse;
  assert.notEqual(db3.id, db1.id, 'different user with same key must not collide');

  // 3) POST /databases/:id/rows replay + audit check (never stores cell values).
  const secretCellVal = 'NEVER_IN_AUDIT_987654';
  const textProp = await createProp(app, owner, db1.id, { name: 'Confidential', type: 'text' });
  const rowKey = `row-${crypto.randomUUID()}`;

  const r1 = await app.inject({
    method: 'POST',
    url: `/databases/${db1.id}/rows`,
    headers: { ...auth(owner.token), 'idempotency-key': rowKey },
    payload: { title: 'Idem Row', values: { [textProp.id]: secretCellVal } },
  });
  assert.equal(r1.statusCode, 200);
  const r2 = await app.inject({
    method: 'POST',
    url: `/databases/${db1.id}/rows`,
    headers: { ...auth(owner.token), 'idempotency-key': rowKey },
    payload: { title: 'Idem Row', values: { [textProp.id]: secretCellVal } },
  });
  assert.equal(r2.statusCode, 200);
  assert.equal((JSON.parse(r2.body) as RowResponse).id, (JSON.parse(r1.body) as RowResponse).id);

  // Key > 64 chars rejected 400.
  const badKey = await app.inject({
    method: 'POST',
    url: `/databases/${db1.id}/rows`,
    headers: { ...auth(owner.token), 'idempotency-key': 'k'.repeat(65) },
    payload: { title: 'Too Long Key' },
  });
  assert.equal(badKey.statusCode, 400);

  // Verify audit log recorded row.create with propertyIds and NEVER the cell value.
  const auditRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/audit?limit=50`,
    headers: auth(owner.token),
  });
  assert.equal(auditRes.statusCode, 200);
  assert.equal(auditRes.body.includes(secretCellVal), false, 'audit log must never contain cell values');
  const auditBody = JSON.parse(auditRes.body) as { items: Array<{ action: string; targetId: string | null }> };
  assert.ok(auditBody.items.some((e) => e.action === 'database.create' && e.targetId === db1.id));
  assert.ok(auditBody.items.some((e) => e.action === 'row.create' && e.targetId === (JSON.parse(r1.body) as RowResponse).id));
});
