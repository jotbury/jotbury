// Jotbury — Stream QA2 adversarial databases & views tests.
//
// Probes:
//   - Property type validation on write (invalid select, NaN/Infinity, date end < start,
//     non-member person, cross-workspace relation, rollup/computed writes refused, javascript: URL)
//   - Filter & sort JSON abuse (unknown property id, SQL metacharacters in operators, depth bomb,
//     10k-element arrays, limit 1e9, negative/malformed cursors) -> always 400, never 500
//   - Concurrent row create & reorder races
//   - Cross-database row move / property tampering
//   - Deleting a property referenced by a saved view or rollup/relation
//   - Viewer & commenter writes refused everywhere (403); outsider 404

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { validateCellValue } from '@jotbury/shared';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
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
  const email = `qa2db-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `QA2DB ${label}` },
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

interface DbResp {
  id: string;
  pageId: string;
  properties: Array<{ id: string; name: string; type: string }>;
}

async function createDb(app: App, actor: Actor, workspaceId: string, name: string): Promise<DbResp> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/databases`,
    headers: auth(actor.token),
    payload: { name },
  });
  assert.equal(res.statusCode, 200, `createDb: ${res.body}`);
  return JSON.parse(res.body) as DbResp;
}

async function createProp(app: App, actor: Actor, dbId: string, payload: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/properties`,
    headers: auth(actor.token),
    payload,
  });
  assert.equal(res.statusCode, 200, `createProp ${String(payload.name)}: ${res.body}`);
  return JSON.parse(res.body) as { id: string; name: string; type: string };
}

async function createRow(app: App, actor: Actor, dbId: string, payload: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/rows`,
    headers: auth(actor.token),
    payload,
  });
  assert.equal(res.statusCode, 200, `createRow: ${res.body}`);
  return JSON.parse(res.body) as { id: string; position: string; title: string; values: Record<string, unknown> };
}

let app: App;
let owner: Actor;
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
  editor = await registerActor(app, 'editor');
  commenter = await registerActor(app, 'commenter');
  viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  wsA = owner.workspaceId;
  wsB = outsider.workspaceId;

  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');
});

after(async () => {
  await app?.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('property type validation on write rejects every invalid value across all types', async () => {
  const db = await createDb(app, editor, wsA, 'Type Validation DB');
  const targetDb = await createDb(app, editor, wsA, 'Target DB');
  const foreignDb = await createDb(app, outsider, wsB, 'Foreign DB');

  const optValid = crypto.randomUUID();
  const sel = await createProp(app, editor, db.id, {
    name: 'Sel',
    type: 'select',
    config: { options: [{ id: optValid, name: 'A', color: 'blue' }] },
  });
  const msel = await createProp(app, editor, db.id, {
    name: 'MSel',
    type: 'multi_select',
    config: { options: [{ id: optValid, name: 'A', color: 'blue' }] },
  });
  const num = await createProp(app, editor, db.id, { name: 'Num', type: 'number' });
  const dt = await createProp(app, editor, db.id, { name: 'Due', type: 'date' });
  const person = await createProp(app, editor, db.id, { name: 'Who', type: 'person' });
  const urlProp = await createProp(app, editor, db.id, { name: 'Link', type: 'url' });
  const rel = await createProp(app, editor, db.id, {
    name: 'Rel',
    type: 'relation',
    config: { targetDatabaseId: targetDb.id, limit: 'many' },
  });
  const rollup = await createProp(app, editor, db.id, {
    name: 'Roll',
    type: 'rollup',
    config: { relationPropertyId: rel.id, targetPropertyId: null, fn: 'count' },
  });
  const createdTime = await createProp(app, editor, db.id, { name: 'Created', type: 'created_time' });

  const foreignRow = await createRow(app, outsider, foreignDb.id, { title: 'Foreign Row' });
  const baseRow = await createRow(app, editor, db.id, { title: 'Base Row' });

  // Pure validator rejects NaN / Infinity / -Infinity directly.
  assert.equal(validateCellValue({ type: 'number', config: {} }, Number.NaN).ok, false);
  assert.equal(validateCellValue({ type: 'number', config: {} }, Number.POSITIVE_INFINITY).ok, false);
  assert.equal(validateCellValue({ type: 'number', config: {} }, Number.NEGATIVE_INFINITY).ok, false);

  const badWrites: Array<{ label: string; values: Record<string, unknown> }> = [
    { label: 'select option not in list', values: { [sel.id]: crypto.randomUUID() } },
    { label: 'multi_select option not in list', values: { [msel.id]: [optValid, crypto.randomUUID()] } },
    { label: 'number as NaN string', values: { [num.id]: 'NaN' } },
    { label: 'number as Infinity string', values: { [num.id]: 'Infinity' } },
    { label: 'date end before start', values: { [dt.id]: { start: '2026-11-20', end: '2026-11-19' } } },
    { label: 'date invalid calendar day', values: { [dt.id]: { start: '2026-02-30' } } },
    { label: 'date unexpected extra key', values: { [dt.id]: { start: '2026-11-20', tz: 'UTC' } } },
    { label: 'person not in workspace', values: { [person.id]: [outsider.userId] } },
    { label: 'relation target in another workspace', values: { [rel.id]: [foreignRow.id] } },
    { label: 'rollup write refused', values: { [rollup.id]: 42 } },
    { label: 'created_time write refused', values: { [createdTime.id]: '2026-11-20T00:00:00Z' } },
    { label: 'javascript: URL refused', values: { [urlProp.id]: 'javascript:alert(1)' } },
  ];

  for (const c of badWrites) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/rows/${baseRow.id}`,
      headers: auth(editor.token),
      payload: { values: c.values },
    });
    assert.equal(res.statusCode, 400, `expected 400 for "${c.label}", got ${res.statusCode}: ${res.body}`);
  }

  // Raw JSON literal 1e309 parses to Infinity in JS -> must be 400, never 500.
  const infRes = await app.inject({
    method: 'PATCH',
    url: `/rows/${baseRow.id}`,
    headers: { ...auth(editor.token), 'content-type': 'application/json' },
    payload: `{"values":{"${num.id}":1e309}}`,
  });
  assert.equal(infRes.statusCode, 400, `1e309 (Infinity) must return 400, got ${infRes.statusCode}: ${infRes.body}`);
});

test('filter and sort JSON abuse always answers 400 and never 500', async () => {
  const db = await createDb(app, editor, wsA, 'Abuse Filter DB');
  const textProp = await createProp(app, editor, db.id, { name: 'Notes', type: 'text' });
  const optId = crypto.randomUUID();
  const selProp = await createProp(app, editor, db.id, {
    name: 'Tag',
    type: 'select',
    config: { options: [{ id: optId, name: 'One', color: 'gray' }] },
  });

  // Build depth bomb (depth 12)
  let depthBomb: Record<string, unknown> = { propertyId: textProp.id, op: 'eq', value: 'x' };
  for (let i = 0; i < 12; i++) {
    depthBomb = { and: [depthBomb] };
  }

  // 10k-element array in filter value
  const tenK = Array.from({ length: 10_000 }, (_, i) => `v${i}`);

  const badQueries: Array<{ label: string; qs: string }> = [
    {
      label: 'unknown propertyId in filter',
      qs: `filter=${encodeURIComponent(JSON.stringify({ propertyId: crypto.randomUUID(), op: 'eq', value: 'a' }))}`,
    },
    {
      label: 'unknown propertyId in sort',
      qs: `sort=${encodeURIComponent(JSON.stringify([{ propertyId: crypto.randomUUID(), direction: 'asc' }]))}`,
    },
    {
      label: 'SQL metacharacters in filter operator',
      qs: `filter=${encodeURIComponent(JSON.stringify({ propertyId: textProp.id, op: "eq'; DROP TABLE pages;--", value: 'x' }))}`,
    },
    {
      label: 'SQL metacharacters in sort direction',
      qs: `sort=${encodeURIComponent(JSON.stringify([{ propertyId: textProp.id, direction: 'asc; DROP TABLE pages;--' }]))}`,
    },
    {
      label: 'SQL metacharacters in propertyId',
      qs: `filter=${encodeURIComponent(JSON.stringify({ propertyId: "1' OR '1'='1", op: 'eq', value: 'x' }))}`,
    },
    {
      label: 'depth bomb filter',
      qs: `filter=${encodeURIComponent(JSON.stringify(depthBomb))}`,
    },
    {
      label: '10k-element array in filter value',
      qs: `filter=${encodeURIComponent(JSON.stringify({ propertyId: selProp.id, op: 'in', value: tenK }))}`,
    },
    {
      label: 'limit 1e9',
      qs: 'limit=1000000000',
    },
    {
      label: 'limit 0',
      qs: 'limit=0',
    },
    {
      label: 'negative limit',
      qs: 'limit=-5',
    },
    {
      label: 'negative cursor',
      qs: 'cursor=-1',
    },
    {
      label: 'malformed base64 cursor',
      qs: 'cursor=!!!not-base64!!!',
    },
    {
      label: 'cursor with mismatched sort array length',
      qs: `cursor=${encodeURIComponent(Buffer.from(JSON.stringify({ pos: 'V', id: crypto.randomUUID(), s: ['extra'] })).toString('base64url'))}`,
    },
    {
      label: 'cursor with non-UUID id',
      qs: `cursor=${encodeURIComponent(Buffer.from(JSON.stringify({ pos: 'V', id: "'; DROP TABLE pages;--", s: [] })).toString('base64url'))}`,
    },
    {
      label: 'invalid JSON in filter',
      qs: 'filter=%7Bnot-json',
    },
    {
      label: 'invalid JSON in sort',
      qs: 'sort=%5Bnot-json',
    },
  ];

  for (const q of badQueries) {
    const res = await app.inject({
      method: 'GET',
      url: `/databases/${db.id}/rows?${q.qs}`,
      headers: auth(viewer.token),
    });
    assert.equal(res.statusCode, 400, `expected 400 for "${q.label}", got ${res.statusCode}: ${res.body}`);
  }
});

test('concurrent row creates and reorders never 500 and keep all rows intact', async () => {
  const db = await createDb(app, editor, wsA, 'Race DB');

  // 8 concurrent row creates
  const created = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      app.inject({
        method: 'POST',
        url: `/databases/${db.id}/rows`,
        headers: auth(editor.token),
        payload: { title: `Concurrent ${i}` },
      }),
    ),
  );
  const rowIds: string[] = [];
  for (const r of created) {
    assert.equal(r.statusCode, 200, `concurrent create failed: ${r.body}`);
    rowIds.push((JSON.parse(r.body) as { id: string }).id);
  }
  assert.equal(new Set(rowIds).size, 8);

  // Concurrent reorders against the same database must not 500 or drop rows.
  const reorders = await Promise.all([
    app.inject({
      method: 'POST',
      url: `/databases/${db.id}/rows/reorder`,
      headers: auth(editor.token),
      payload: { pageId: rowIds[7], beforeId: null, afterId: rowIds[0] },
    }),
    app.inject({
      method: 'POST',
      url: `/databases/${db.id}/rows/reorder`,
      headers: auth(editor.token),
      payload: { pageId: rowIds[6], beforeId: rowIds[1], afterId: rowIds[2] },
    }),
    app.inject({
      method: 'POST',
      url: `/databases/${db.id}/rows/reorder`,
      headers: auth(editor.token),
      payload: { pageId: rowIds[5], beforeId: rowIds[3], afterId: null },
    }),
  ]);
  for (const r of reorders) {
    assert.equal(r.statusCode, 200, `concurrent reorder failed: ${r.body}`);
  }

  // Pagination still returns all 8 rows without duplicates or gaps.
  const collected: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10; i++) {
    const url: string = `/databases/${db.id}/rows?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res: Awaited<ReturnType<typeof app.inject>> = await app.inject({ method: 'GET', url, headers: auth(viewer.token) });
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body) as { items: Array<{ id: string }>; nextCursor: string | null };
    for (const item of body.items) collected.push(item.id);
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual([...new Set(collected)].sort(), [...rowIds].sort());
});

test('cross-database row move and cross-database property write are refused', async () => {
  const db1 = await createDb(app, editor, wsA, 'Move Source DB');
  const db2 = await createDb(app, editor, wsA, 'Move Target DB');
  const db2Text = await createProp(app, editor, db2.id, { name: 'OtherNotes', type: 'text' });

  const row1 = await createRow(app, editor, db1.id, { title: 'Row in DB1' });
  const row2 = await createRow(app, editor, db2.id, { title: 'Row in DB2' });

  // Attempt to reorder row1 inside db2 (positional & orderedIds) -> refused.
  const crossPos = await app.inject({
    method: 'POST',
    url: `/databases/${db2.id}/rows/reorder`,
    headers: auth(editor.token),
    payload: { pageId: row1.id, beforeId: row2.id },
  });
  assert.equal(crossPos.statusCode, 404);

  const crossOrdered = await app.inject({
    method: 'POST',
    url: `/databases/${db2.id}/rows/reorder`,
    headers: auth(editor.token),
    payload: { orderedIds: [row2.id, row1.id] },
  });
  assert.equal(crossOrdered.statusCode, 400);

  const crossAnchor = await app.inject({
    method: 'POST',
    url: `/databases/${db2.id}/rows/reorder`,
    headers: auth(editor.token),
    payload: { pageId: row2.id, beforeId: row1.id },
  });
  assert.equal(crossAnchor.statusCode, 400);

  // Attempt to write a property belonging to db2 onto row1 -> 400.
  const crossProp = await app.inject({
    method: 'PATCH',
    url: `/rows/${row1.id}`,
    headers: auth(editor.token),
    payload: { values: { [db2Text.id]: 'injected' } },
  });
  assert.equal(crossProp.statusCode, 400);
});

test('BUG: deleting a property referenced by a saved view must keep the view queryable without failing 400/500', async () => {
  const db = await createDb(app, editor, wsA, 'View Ref Delete DB');
  const prop = await createProp(app, editor, db.id, { name: 'Score', type: 'number' });
  await createRow(app, editor, db.id, { title: 'Item 1', values: { [prop.id]: 10 } });

  const viewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(editor.token),
    payload: {
      name: 'Filtered by Score',
      type: 'table',
      config: {
        v: 1,
        filter: { propertyId: prop.id, op: 'gte', value: 5 },
        sorts: [{ propertyId: prop.id, direction: 'desc' }],
      },
    },
  });
  assert.equal(viewRes.statusCode, 200, viewRes.body);
  const view = JSON.parse(viewRes.body) as { id: string };

  // Delete the referenced property.
  const delProp = await app.inject({
    method: 'DELETE',
    url: `/databases/${db.id}/properties/${prop.id}`,
    headers: auth(editor.token),
  });
  assert.equal(delProp.statusCode, 200, delProp.body);

  // Subsequent view query must degrade cleanly (200) rather than breaking with 400/500.
  const rowsRes = await app.inject({
    method: 'GET',
    url: `/views/${view.id}/rows`,
    headers: auth(viewer.token),
  });
  assert.equal(
    rowsRes.statusCode,
    200,
    `view referencing deleted property must remain queryable (got ${rowsRes.statusCode}: ${rowsRes.body})`,
  );
});

test('deleting a relation property referenced by a rollup does not cause 500 on row hydration', async () => {
  const parentDb = await createDb(app, editor, wsA, 'Rollup Parent');
  const childDb = await createDb(app, editor, wsA, 'Rollup Child');
  const rel = await createProp(app, editor, parentDb.id, {
    name: 'Children',
    type: 'relation',
    config: { targetDatabaseId: childDb.id, limit: 'many' },
  });
  await createProp(app, editor, parentDb.id, {
    name: 'Child Count',
    type: 'rollup',
    config: { relationPropertyId: rel.id, targetPropertyId: null, fn: 'count' },
  });
  await createRow(app, editor, parentDb.id, { title: 'P1' });

  const delRel = await app.inject({
    method: 'DELETE',
    url: `/databases/${parentDb.id}/properties/${rel.id}`,
    headers: auth(editor.token),
  });
  assert.equal(delRel.statusCode, 200, delRel.body);

  const listRowsRes = await app.inject({
    method: 'GET',
    url: `/databases/${parentDb.id}/rows`,
    headers: auth(viewer.token),
  });
  assert.equal(listRowsRes.statusCode, 200, `row hydration must not 500 after relation delete: ${listRowsRes.body}`);
});

test('viewer and commenter writes are refused (403) across all database, property, row, and view endpoints; outsider gets 404', async () => {
  const db = await createDb(app, editor, wsA, 'RBAC DB');
  const prop = await createProp(app, editor, db.id, { name: 'Notes', type: 'text' });
  const row = await createRow(app, editor, db.id, { title: 'Row 1' });
  const viewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(editor.token),
    payload: { name: 'Default Table', type: 'table', config: { v: 1 } },
  });
  assert.equal(viewRes.statusCode, 200, viewRes.body);
  const view = JSON.parse(viewRes.body) as { id: string };

  const writeRequests: Array<{ method: 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: Record<string, unknown> }> = [
    { method: 'POST', url: `/workspaces/${wsA}/databases`, payload: { name: 'Denied' } },
    { method: 'PATCH', url: `/databases/${db.id}`, payload: { name: 'Renamed' } },
    { method: 'DELETE', url: `/databases/${db.id}` },
    { method: 'POST', url: `/databases/${db.id}/properties`, payload: { name: 'NewP', type: 'text' } },
    { method: 'PATCH', url: `/databases/${db.id}/properties/${prop.id}`, payload: { name: 'RenamedP' } },
    { method: 'PATCH', url: `/databases/${db.id}/properties/reorder`, payload: { orderedIds: [db.properties[0].id, prop.id] } },
    { method: 'DELETE', url: `/databases/${db.id}/properties/${prop.id}` },
    { method: 'POST', url: `/databases/${db.id}/rows`, payload: { title: 'NewRow' } },
    { method: 'POST', url: `/databases/${db.id}/rows/reorder`, payload: { orderedIds: [row.id] } },
    { method: 'PATCH', url: `/rows/${row.id}`, payload: { title: 'Edited' } },
    { method: 'DELETE', url: `/rows/${row.id}` },
    { method: 'POST', url: `/databases/${db.id}/views`, payload: { name: 'V2', type: 'table', config: { v: 1 } } },
    { method: 'POST', url: `/databases/${db.id}/views/reorder`, payload: { orderedIds: [view.id] } },
    { method: 'PATCH', url: `/views/${view.id}`, payload: { name: 'RenamedV' } },
    { method: 'DELETE', url: `/views/${view.id}` },
  ];

  for (const req of writeRequests) {
    for (const actor of [viewer, commenter]) {
      const res = await app.inject({
        method: req.method,
        url: req.url,
        headers: auth(actor.token),
        ...(req.payload ? { payload: req.payload } : {}),
      });
      assert.equal(res.statusCode, 403, `${req.method} ${req.url} as viewer/commenter must 403, got ${res.statusCode}`);
    }
    const outRes = await app.inject({
      method: req.method,
      url: req.url,
      headers: auth(outsider.token),
      ...(req.payload ? { payload: req.payload } : {}),
    });
    assert.equal(outRes.statusCode, 404, `${req.method} ${req.url} as outsider must 404, got ${outRes.statusCode}`);
  }
});
