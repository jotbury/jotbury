// Shared table access: a grant on a table's page covers its rows, and the sidebar marks a table whose parent is hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import {
  type Actor,
  type App,
  SUPER_CFG,
  addMember,
  auth,
  createPage,
  registerActor,
} from './guests-helpers.ts';
import { buildApp } from '../src/app.ts';
import { withIdentity } from '../src/middleware/auth.ts';

process.env.JOTBURY_GUESTS = '1';

type DbRes = { id: string; pageId: string };
type RowListRes = { items: Array<{ id: string; title: string }> };
type PageListItem = { id: string; parentId: string | null; parentHidden?: boolean; shared?: boolean; title: string };

async function superQuery<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end();
  }
}

async function setGrant(app: App, owner: Actor, pageId: string, userId: string, role: 'viewer' | 'commenter' | 'editor') {
  return app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId, role },
  });
}

async function removeGrant(app: App, owner: Actor, pageId: string, userId: string) {
  return app.inject({
    method: 'DELETE',
    url: `/pages/${pageId}/access/grants/${userId}`,
    headers: auth(owner.token),
  });
}

async function createTable(app: App, actor: Actor, name: string, parentId?: string | null): Promise<DbRes> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/databases`,
    headers: auth(actor.token),
    payload: { name, ...(parentId !== undefined ? { parentId } : {}) },
  });
  assert.equal(res.statusCode, 200, `createTable: ${res.body}`);
  const body = JSON.parse(res.body) as DbRes;
  return { id: body.id, pageId: body.pageId };
}

async function addRow(app: App, actor: Actor, databaseId: string, title: string) {
  return app.inject({
    method: 'POST',
    url: `/databases/${databaseId}/rows`,
    headers: auth(actor.token),
    payload: { title },
  });
}

async function listRows(app: App, actor: Actor, databaseId: string) {
  return app.inject({
    method: 'GET',
    url: `/databases/${databaseId}/rows`,
    headers: auth(actor.token),
  });
}

async function listAllPages(app: App, actor: Actor, workspaceId = actor.workspaceId): Promise<PageListItem[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/pages?workspaceId=${workspaceId}&all=1`,
    headers: auth(actor.token),
  });
  assert.equal(res.statusCode, 200, `listAllPages: ${res.body}`);
  return JSON.parse(res.body) as PageListItem[];
}

function sortedIds(items: Array<{ id: string }>): string[] {
  return items.map((i) => i.id).sort();
}

async function setupPrivateTable(app: App, label: string) {
  const owner = await registerActor(app, `${label}-owner`);
  const member = await registerActor(app, `${label}-member`);
  await addMember(app, owner, member, 'editor');
  const parentId = await createPage(app, owner, 'Private parent', { visibility: 'private' });
  const db = await createTable(app, owner, 'Shared table', parentId);
  const propRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/properties`,
    headers: auth(owner.token),
    payload: { name: 'Note', type: 'text' },
  });
  assert.equal(propRes.statusCode, 200, propRes.body);
  const propId = (JSON.parse(propRes.body) as { id: string }).id;
  const viewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(owner.token),
    payload: { name: 'Second view', type: 'table' },
  });
  assert.equal(viewRes.statusCode, 200, viewRes.body);
  const rowIds: string[] = [];
  for (const title of ['Row Alpha', 'Row Beta', 'Row Gamma']) {
    const r = await addRow(app, owner, db.id, title);
    assert.equal(r.statusCode, 200, r.body);
    rowIds.push((JSON.parse(r.body) as { id: string }).id);
  }
  return { owner, member, parentId, db, propId, rowIds };
}

test('a: only the table is shared — sidebar marks parentHidden and rows/properties/views match owner', async () => {
  const app = buildApp();
  try {
    const { owner, member, parentId, db, rowIds } = await setupPrivateTable(app, 'st-a');
    const g = await setGrant(app, owner, db.pageId, member.userId, 'viewer');
    assert.equal(g.statusCode, 200, g.body);

    const pages = await listAllPages(app, member, owner.workspaceId);
    const tableEntry = pages.find((p) => p.id === db.pageId);
    assert.ok(tableEntry, 'table should appear in member sidebar list');
    assert.equal(tableEntry.parentHidden, true);
    assert.equal(pages.some((p) => p.id === parentId), false, 'private parent must stay hidden');

    const ownerRows = JSON.parse((await listRows(app, owner, db.id)).body) as RowListRes;
    const memberRowsRes = await listRows(app, member, db.id);
    assert.equal(memberRowsRes.statusCode, 200, memberRowsRes.body);
    const memberRows = JSON.parse(memberRowsRes.body) as RowListRes;
    assert.deepEqual(sortedIds(memberRows.items), sortedIds(ownerRows.items));
    assert.deepEqual(sortedIds(memberRows.items), [...rowIds].sort());

    const ownerDb = JSON.parse(
      (await app.inject({ method: 'GET', url: `/databases/${db.id}`, headers: auth(owner.token) })).body,
    ) as { properties: Array<{ id: string }> };
    const memberDbRes = await app.inject({ method: 'GET', url: `/databases/${db.id}`, headers: auth(member.token) });
    assert.equal(memberDbRes.statusCode, 200, memberDbRes.body);
    const memberDb = JSON.parse(memberDbRes.body) as { properties: Array<{ id: string }> };
    assert.deepEqual(sortedIds(memberDb.properties), sortedIds(ownerDb.properties));

    const ownerViews = JSON.parse(
      (await app.inject({ method: 'GET', url: `/databases/${db.id}/views`, headers: auth(owner.token) })).body,
    ) as Array<{ id: string }>;
    const memberViewsRes = await app.inject({ method: 'GET', url: `/databases/${db.id}/views`, headers: auth(member.token) });
    assert.equal(memberViewsRes.statusCode, 200, memberViewsRes.body);
    const memberViews = JSON.parse(memberViewsRes.body) as Array<{ id: string }>;
    assert.deepEqual(sortedIds(memberViews), sortedIds(ownerViews));
  } finally {
    await app.close();
  }
});

test('b: only the parent is shared — table, rows and views stay hidden', async () => {
  const app = buildApp();
  try {
    const { owner, member, parentId, db } = await setupPrivateTable(app, 'st-b');
    const g = await setGrant(app, owner, parentId, member.userId, 'editor');
    assert.equal(g.statusCode, 200, g.body);

    const pages = await listAllPages(app, member, owner.workspaceId);
    assert.ok(pages.some((p) => p.id === parentId), 'parent should appear');
    assert.equal(pages.some((p) => p.id === db.pageId), false, 'table must not appear');

    assert.equal((await app.inject({ method: 'GET', url: `/pages/${db.pageId}`, headers: auth(member.token) })).statusCode, 404);
    assert.equal((await listRows(app, member, db.id)).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: `/databases/${db.id}/views`, headers: auth(member.token) })).statusCode, 404);
  } finally {
    await app.close();
  }
});

test('c: both parent and table are shared — table appears with rows and parentHidden absent', async () => {
  const app = buildApp();
  try {
    const { owner, member, parentId, db, rowIds } = await setupPrivateTable(app, 'st-c');
    assert.equal((await setGrant(app, owner, parentId, member.userId, 'viewer')).statusCode, 200);
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'viewer')).statusCode, 200);

    const pages = await listAllPages(app, member, owner.workspaceId);
    assert.ok(pages.some((p) => p.id === parentId));
    const tableEntry = pages.find((p) => p.id === db.pageId);
    assert.ok(tableEntry);
    assert.equal('parentHidden' in tableEntry, false);

    const rowsRes = await listRows(app, member, db.id);
    assert.equal(rowsRes.statusCode, 200, rowsRes.body);
    assert.deepEqual(sortedIds((JSON.parse(rowsRes.body) as RowListRes).items), [...rowIds].sort());
  } finally {
    await app.close();
  }
});

test('d: grant levels control reading, adding rows, editing title/cells, commenting, and workspace viewer cap', async () => {
  const app = buildApp();
  try {
    const { owner, member, db, propId, rowIds } = await setupPrivateTable(app, 'st-d');
    const wsViewer = await registerActor(app, 'st-d-wsviewer');
    await addMember(app, owner, wsViewer, 'viewer');

    // Viewer grant: reads, cannot add row or edit title or cell.
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'viewer')).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: `/rows/${rowIds[0]}`, headers: auth(member.token) })).statusCode, 200);
    assert.equal((await addRow(app, member, db.id, 'Blocked')).statusCode, 403);
    assert.equal(
      (await app.inject({ method: 'PATCH', url: `/pages/${rowIds[0]}`, headers: auth(member.token), payload: { title: 'Nope' } })).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'PATCH', url: `/rows/${rowIds[0]}`, headers: auth(member.token), payload: { values: { [propId]: 'no' } } })).statusCode,
      403,
    );

    // Commenter grant: can comment on a row, cannot edit.
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'commenter')).statusCode, 200);
    const commentRes = await app.inject({
      method: 'POST',
      url: `/pages/${rowIds[0]}/comments`,
      headers: auth(member.token),
      payload: { body: 'Looks good' },
    });
    assert.equal(commentRes.statusCode, 200, commentRes.body);
    assert.equal(
      (await app.inject({ method: 'PATCH', url: `/pages/${rowIds[0]}`, headers: auth(member.token), payload: { title: 'Nope' } })).statusCode,
      403,
    );

    // Editor grant (workspace editor): can add row, edit title and cell.
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);
    assert.equal((await addRow(app, member, db.id, 'Added by editor')).statusCode, 200);
    assert.equal(
      (await app.inject({ method: 'PATCH', url: `/pages/${rowIds[0]}`, headers: auth(member.token), payload: { title: 'Edited title' } })).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'PATCH', url: `/rows/${rowIds[0]}`, headers: auth(member.token), payload: { values: { [propId]: 'yes' } } })).statusCode,
      200,
    );

    // Workspace viewer with editor grant: only reads.
    assert.equal((await setGrant(app, owner, db.pageId, wsViewer.userId, 'editor')).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: `/rows/${rowIds[0]}`, headers: auth(wsViewer.token) })).statusCode, 200);
    assert.equal((await addRow(app, wsViewer, db.id, 'Viewer blocked')).statusCode, 403);
    assert.equal(
      (await app.inject({ method: 'PATCH', url: `/pages/${rowIds[0]}`, headers: auth(wsViewer.token), payload: { title: 'No' } })).statusCode,
      403,
    );
  } finally {
    await app.close();
  }
});

test('s: a level given on one row wins over the level of the table, lower or higher', async () => {
  const app = buildApp();
  try {
    const { owner, member, db, rowIds } = await setupPrivateTable(app, 'st-s');
    const edit = async (id: string) =>
      (await app.inject({ method: 'PATCH', url: `/pages/${id}`, headers: auth(member.token), payload: { title: 'Edited' } })).statusCode;
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);
    assert.equal((await setGrant(app, owner, rowIds[0], member.userId, 'viewer')).statusCode, 200);
    assert.deepEqual([await edit(rowIds[0]), await edit(rowIds[1])], [403, 200], 'only the row with a level of its own is read-only');
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'viewer')).statusCode, 200);
    assert.equal((await setGrant(app, owner, rowIds[0], member.userId, 'editor')).statusCode, 200);
    assert.deepEqual([await edit(rowIds[0]), await edit(rowIds[1])], [200, 403], 'and the other way round');
  } finally {
    await app.close();
  }
});

test('e: a row added by the grantee is seen and editable by the owner and visible to a second grantee', async () => {
  const app = buildApp();
  try {
    const { owner, member, db } = await setupPrivateTable(app, 'st-e');
    const second = await registerActor(app, 'st-e-second');
    await addMember(app, owner, second, 'editor');
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);
    assert.equal((await setGrant(app, owner, db.pageId, second.userId, 'viewer')).statusCode, 200);

    const added = await addRow(app, member, db.id, 'From grantee');
    assert.equal(added.statusCode, 200, added.body);
    const newRowId = (JSON.parse(added.body) as { id: string }).id;

    assert.equal((await app.inject({ method: 'GET', url: `/rows/${newRowId}`, headers: auth(owner.token) })).statusCode, 200);
    assert.equal(
      (await app.inject({ method: 'PATCH', url: `/pages/${newRowId}`, headers: auth(owner.token), payload: { title: 'Owner edit' } })).statusCode,
      200,
    );
    assert.equal((await app.inject({ method: 'GET', url: `/rows/${newRowId}`, headers: auth(second.token) })).statusCode, 200);
  } finally {
    await app.close();
  }
});

test('f: unsharing revokes table, all rows including grantee-added row, PATCH, and search', async () => {
  const app = buildApp();
  try {
    const { owner, member, db, rowIds } = await setupPrivateTable(app, 'st-f');
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);
    const added = await addRow(app, member, db.id, 'UniqueGranteeRow');
    assert.equal(added.statusCode, 200, added.body);
    const newRowId = (JSON.parse(added.body) as { id: string }).id;

    assert.equal((await removeGrant(app, owner, db.pageId, member.userId)).statusCode, 200);

    for (const id of [db.pageId, ...rowIds, newRowId]) {
      assert.equal((await app.inject({ method: 'GET', url: `/pages/${id}`, headers: auth(member.token) })).statusCode, 404, `GET ${id}`);
      assert.equal(
        (await app.inject({ method: 'PATCH', url: `/pages/${id}`, headers: auth(member.token), payload: { title: 'x' } })).statusCode,
        404,
        `PATCH ${id}`,
      );
    }
    const searchRes = await app.inject({
      method: 'GET',
      url: `/pages?workspaceId=${owner.workspaceId}&search=UniqueGranteeRow`,
      headers: auth(member.token),
    });
    assert.equal(searchRes.statusCode, 200, searchRes.body);
    assert.equal((JSON.parse(searchRes.body) as PageListItem[]).length, 0);
  } finally {
    await app.close();
  }
});

test('g: sibling private page/table, parent, and private row sub-page stay hidden; ungranted member gets 404', async () => {
  const app = buildApp();
  try {
    const { owner, member, parentId, db, rowIds } = await setupPrivateTable(app, 'st-g');
    const third = await registerActor(app, 'st-g-third');
    await addMember(app, owner, third, 'editor');

    const siblingPageId = await createPage(app, owner, 'Sibling private', { visibility: 'private', parentId });
    const siblingDb = await createTable(app, owner, 'Sibling table', parentId);
    const sibRowRes = await addRow(app, owner, siblingDb.id, 'Sibling row');
    assert.equal(sibRowRes.statusCode, 200, sibRowRes.body);
    const sibRowId = (JSON.parse(sibRowRes.body) as { id: string }).id;
    const subPageRes = await app.inject({
      method: 'POST',
      url: '/pages',
      headers: auth(owner.token),
      payload: { workspaceId: owner.workspaceId, parentId: rowIds[0], title: 'Private sub-page' },
    });
    assert.equal(subPageRes.statusCode, 200, subPageRes.body);
    const subPageId = (JSON.parse(subPageRes.body) as { id: string }).id;

    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);

    for (const id of [siblingPageId, siblingDb.pageId, sibRowId, parentId, subPageId]) {
      assert.equal((await app.inject({ method: 'GET', url: `/pages/${id}`, headers: auth(member.token) })).statusCode, 404, `member GET ${id}`);
    }
    assert.equal((await app.inject({ method: 'GET', url: `/pages/${db.pageId}`, headers: auth(third.token) })).statusCode, 404);
    assert.equal((await listRows(app, third, db.id)).statusCode, 404);
  } finally {
    await app.close();
  }
});

test('h: a row made private by member B stays hidden from owner and C, and blocks making the table private', async () => {
  const app = buildApp();
  try {
    const owner = await registerActor(app, 'st-h-owner');
    const b = await registerActor(app, 'st-h-b');
    const c = await registerActor(app, 'st-h-c');
    await addMember(app, owner, b, 'editor');
    await addMember(app, owner, c, 'editor');

    const db = await createTable(app, owner, 'Workspace table');
    const rowRes = await addRow(app, b, db.id, 'B private row');
    assert.equal(rowRes.statusCode, 200, rowRes.body);
    const rowId = (JSON.parse(rowRes.body) as { id: string }).id;

    const mvRow = await app.inject({
      method: 'PATCH',
      url: `/pages/${rowId}/move-space`,
      headers: auth(b.token),
      payload: { visibility: 'private' },
    });
    assert.equal(mvRow.statusCode, 200, mvRow.body);

    assert.equal((await setGrant(app, owner, db.pageId, c.userId, 'editor')).statusCode, 200);
    assert.equal((await setGrant(app, owner, db.pageId, b.userId, 'editor')).statusCode, 200);

    assert.equal((await app.inject({ method: 'GET', url: `/rows/${rowId}`, headers: auth(owner.token) })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: `/rows/${rowId}`, headers: auth(c.token) })).statusCode, 404);

    const mvTable = await app.inject({
      method: 'PATCH',
      url: `/pages/${db.pageId}/move-space`,
      headers: auth(owner.token),
      payload: { visibility: 'private' },
    });
    assert.equal(mvTable.statusCode, 403, mvTable.body);
  } finally {
    await app.close();
  }
});

test('i: moving a private table with a grantee-added row to workspace moves every row with it', async () => {
  const app = buildApp();
  try {
    const { owner, member, db } = await setupPrivateTable(app, 'st-i');
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);
    const added = await addRow(app, member, db.id, 'Grantee row');
    assert.equal(added.statusCode, 200, added.body);

    const mv = await app.inject({
      method: 'PATCH',
      url: `/pages/${db.pageId}/move-space`,
      headers: auth(owner.token),
      payload: { visibility: 'workspace' },
    });
    assert.equal(mv.statusCode, 200, mv.body);

    const rows = await superQuery<{ visibility: string }>(`SELECT visibility FROM pages WHERE database_id = $1`, [db.id]);
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => r.visibility === 'workspace'));
  } finally {
    await app.close();
  }
});

test('j: a grantee cannot share or move a row they added', async () => {
  const app = buildApp();
  try {
    const { owner, member, db } = await setupPrivateTable(app, 'st-j');
    const other = await registerActor(app, 'st-j-other');
    await addMember(app, owner, other, 'editor');
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);

    const added = await addRow(app, member, db.id, 'Grantee row');
    assert.equal(added.statusCode, 200, added.body);
    const rowId = (JSON.parse(added.body) as { id: string }).id;

    const grantRes = await app.inject({
      method: 'PUT',
      url: `/pages/${rowId}/access/grants`,
      headers: auth(member.token),
      payload: { userId: other.userId, role: 'viewer' },
    });
    assert.equal(grantRes.statusCode, 403, grantRes.body);

    const moveRes = await app.inject({
      method: 'PATCH',
      url: `/pages/${rowId}/move-space`,
      headers: auth(member.token),
      payload: { visibility: 'workspace' },
    });
    assert.equal(moveRes.statusCode, 403, moveRes.body);
  } finally {
    await app.close();
  }
});

test('k: a table in a teamspace the grantee is not a member of can be read (viewer) and added to (editor)', async () => {
  const app = buildApp();
  try {
    const owner = await registerActor(app, 'st-k-owner');
    const member = await registerActor(app, 'st-k-member');
    await addMember(app, owner, member, 'editor');

    const tsRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/teamspaces`,
      headers: auth(owner.token),
      payload: { name: 'Secret TS' },
    });
    assert.equal(tsRes.statusCode, 200, tsRes.body);
    const teamspaceId = (JSON.parse(tsRes.body) as { id: string }).id;

    const tsParentRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/pages`,
      headers: auth(owner.token),
      payload: { title: 'TS Parent', visibility: 'teamspace', teamspaceId },
    });
    assert.equal(tsParentRes.statusCode, 200, tsParentRes.body);
    const tsParentId = (JSON.parse(tsParentRes.body) as { id: string }).id;

    const db = await createTable(app, owner, 'TS Table', tsParentId);
    const r = await addRow(app, owner, db.id, 'TS Row');
    assert.equal(r.statusCode, 200, r.body);

    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'viewer')).statusCode, 200);
    assert.equal((await listRows(app, member, db.id)).statusCode, 200);

    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);
    assert.equal((await addRow(app, member, db.id, 'Added in TS')).statusCode, 200);
  } finally {
    await app.close();
  }
});

test('l: a guest invite on a table page is still refused with 400', async () => {
  const app = buildApp();
  try {
    const { owner, db } = await setupPrivateTable(app, 'st-l');
    const res = await app.inject({
      method: 'POST',
      url: `/pages/${db.pageId}/guests`,
      headers: auth(owner.token),
      payload: { email: 'guest-st-l@example.com', role: 'viewer' },
    });
    assert.equal(res.statusCode, 400, res.body);
  } finally {
    await app.close();
  }
});

test('n: the owner sidebar list does not mark a sub-page of a database row as parentHidden', async () => {
  const app = buildApp();
  try {
    const { owner, rowIds } = await setupPrivateTable(app, 'st-n');
    const subRes = await app.inject({
      method: 'POST',
      url: '/pages',
      headers: auth(owner.token),
      payload: { workspaceId: owner.workspaceId, parentId: rowIds[0], title: 'Row sub-page' },
    });
    assert.equal(subRes.statusCode, 200, subRes.body);
    const subId = (JSON.parse(subRes.body) as { id: string }).id;

    const pages = await listAllPages(app, owner);
    const subEntry = pages.find((p) => p.id === subId);
    assert.ok(subEntry, 'sub-page should be listed');
    assert.equal('parentHidden' in subEntry, false);
  } finally {
    await app.close();
  }
});

test('o: shared is derived from grants on private pages and never changes visibility in the database', async () => {
  const app = buildApp();
  try {
    const { owner, member, db } = await setupPrivateTable(app, 'st-o');
    const second = await registerActor(app, 'st-o-second');
    await addMember(app, owner, second, 'editor');
    const plainPrivate = await createPage(app, owner, 'Plain private', { visibility: 'private' });
    const wsPage = await createPage(app, owner, 'Workspace page', { visibility: 'workspace' });

    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'viewer')).statusCode, 200);
    assert.equal((await setGrant(app, owner, db.pageId, second.userId, 'viewer')).statusCode, 200);
    assert.equal((await setGrant(app, owner, wsPage, member.userId, 'viewer')).statusCode, 200);

    const checkVisibility = async () => {
      const [row] = await superQuery<{ visibility: string }>(`SELECT visibility FROM pages WHERE id = $1`, [db.pageId]);
      assert.equal(row?.visibility, 'private');
    };
    await checkVisibility();

    const ownerPages = await listAllPages(app, owner);
    const memberPages = await listAllPages(app, member, owner.workspaceId);
    assert.equal(ownerPages.find((p) => p.id === db.pageId)?.shared, true);
    assert.equal(memberPages.find((p) => p.id === db.pageId)?.shared, true);
    assert.equal('shared' in (ownerPages.find((p) => p.id === plainPrivate) ?? {}), false);
    assert.equal('shared' in (ownerPages.find((p) => p.id === wsPage) ?? {}), false);
    assert.equal('shared' in (memberPages.find((p) => p.id === wsPage) ?? {}), false);

    // Removing one of two grants leaves shared: true.
    assert.equal((await removeGrant(app, owner, db.pageId, second.userId)).statusCode, 200);
    await checkVisibility();
    const afterOne = await listAllPages(app, owner);
    assert.equal(afterOne.find((p) => p.id === db.pageId)?.shared, true);

    // Removing the last grant removes shared.
    assert.equal((await removeGrant(app, owner, db.pageId, member.userId)).statusCode, 200);
    await checkVisibility();
    const afterLast = await listAllPages(app, owner);
    assert.equal('shared' in (afterLast.find((p) => p.id === db.pageId) ?? {}), false);
  } finally {
    await app.close();
  }
});

test('p: access on a row of a shared private table has sharedThroughTable: true', async () => {
  const app = buildApp();
  try {
    const { owner, member, db, rowIds } = await setupPrivateTable(app, 'st-p');
    const privateDb = await createTable(app, owner, 'Unshared private table', await createPage(app, owner, 'Unshared parent', { visibility: 'private' }));
    const privateRowRes = await addRow(app, owner, privateDb.id, 'Unshared row');
    assert.equal(privateRowRes.statusCode, 200, privateRowRes.body);
    const privateRowId = (JSON.parse(privateRowRes.body) as { id: string }).id;
    const plainPageId = await createPage(app, owner, 'Ordinary page', { visibility: 'private' });

    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'viewer')).statusCode, 200);

    const sharedRowAccess = JSON.parse(
      (await app.inject({ method: 'GET', url: `/pages/${rowIds[0]}/access`, headers: auth(owner.token) })).body,
    ) as { sharedThroughTable?: boolean };
    const unsharedRowAccess = JSON.parse(
      (await app.inject({ method: 'GET', url: `/pages/${privateRowId}/access`, headers: auth(owner.token) })).body,
    ) as { sharedThroughTable?: boolean };
    const plainAccess = JSON.parse(
      (await app.inject({ method: 'GET', url: `/pages/${plainPageId}/access`, headers: auth(owner.token) })).body,
    ) as { sharedThroughTable?: boolean };

    assert.equal(sharedRowAccess.sharedThroughTable, true);
    assert.equal('sharedThroughTable' in unsharedRowAccess, false);
    assert.equal('sharedThroughTable' in plainAccess, false);
  } finally {
    await app.close();
  }
});

test('q: a workspace admin with an editor grant can trash a row but cannot permanently delete it; the owner can', async () => {
  const app = buildApp();
  try {
    const { owner, db, rowIds } = await setupPrivateTable(app, 'st-q');
    const admin = await registerActor(app, 'st-q-admin');
    await addMember(app, owner, admin, 'admin');
    assert.equal((await setGrant(app, owner, db.pageId, admin.userId, 'editor')).statusCode, 200);

    const trashRes = await app.inject({
      method: 'DELETE',
      url: `/pages/${rowIds[0]}`,
      headers: auth(admin.token),
    });
    assert.equal(trashRes.statusCode, 200, trashRes.body);

    const permAdmin = await app.inject({
      method: 'DELETE',
      url: `/pages/${rowIds[0]}/permanent`,
      headers: auth(admin.token),
    });
    assert.equal(permAdmin.statusCode, 403, permAdmin.body);
    const stillThere = await superQuery<{ id: string }>(`SELECT id FROM pages WHERE id = $1`, [rowIds[0]]);
    assert.equal(stillThere.length, 1);

    const permOwner = await app.inject({
      method: 'DELETE',
      url: `/pages/${rowIds[0]}/permanent`,
      headers: auth(owner.token),
    });
    assert.equal(permOwner.statusCode, 200, permOwner.body);
    const gone = await superQuery<{ id: string }>(`SELECT id FROM pages WHERE id = $1`, [rowIds[0]]);
    assert.equal(gone.length, 0);
  } finally {
    await app.close();
  }
});

test('r: can_write_database_rows is true for the owner of a private table on a row added by a grantee', async () => {
  const app = buildApp();
  try {
    const { owner, member, db } = await setupPrivateTable(app, 'st-r');
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);

    const added = await addRow(app, member, db.id, 'Grantee row');
    assert.equal(added.statusCode, 200, added.body);
    const rowId = (JSON.parse(added.body) as { id: string }).id;

    const result = await withIdentity(owner.userId, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ ok: boolean }>>`
        SELECT public.can_write_database_rows(${rowId}::text) AS ok
      `;
      return rows[0]?.ok;
    });
    assert.equal(result, true);
  } finally {
    await app.close();
  }
});

test('t: deleting a page for good leaves the table of somebody else inside it, with its image', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-shared-table-'));
  const before = process.env.IMAGE_DIR;
  process.env.IMAGE_DIR = dir;
  const app = buildApp();
  try {
    const { owner, db } = await setupPrivateTable(app, 'st-t');
    const admin = await registerActor(app, 'st-t-admin');
    await addMember(app, owner, admin, 'admin');
    const box = await createPage(app, { ...admin, workspaceId: owner.workspaceId }, 'Box', { visibility: 'private' });
    const upload = async (actor: Actor, pageId: string) => {
      const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#123456' } }).png().toBuffer();
      const res = await app.inject({
        method: 'POST',
        url: `/pages/${pageId}/images`,
        headers: { ...auth(actor.token), 'content-type': 'multipart/form-data; boundary=xx' },
        payload: Buffer.concat([
          Buffer.from('--xx\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n'),
          png,
          Buffer.from('\r\n--xx--\r\n'),
        ]),
      });
      assert.equal(res.statusCode, 200, res.body);
      return (JSON.parse(res.body) as { id: string }).id;
    };
    const [tableImage, boxImage] = [await upload(owner, db.pageId), await upload(admin, box)];
    const onDisk = (id: string) => fs.readdirSync(dir, { recursive: true }).some((f) => String(f).includes(id));
    assert.deepEqual([onDisk(tableImage), onDisk(boxImage)], [true, true], 'precondition: both images are stored');

    assert.equal((await setGrant(app, owner, db.pageId, admin.userId, 'editor')).statusCode, 200);
    const asAdmin = (method: 'PATCH' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, headers: auth(admin.token), payload });
    assert.equal((await asAdmin('PATCH', `/pages/${db.pageId}`, { parentId: box })).statusCode, 200);
    assert.equal((await asAdmin('DELETE', `/pages/${box}`)).statusCode, 200);
    const gone = await asAdmin('DELETE', `/pages/${box}/permanent`);
    assert.equal(gone.statusCode, 200, gone.body);
    assert.deepEqual((JSON.parse(gone.body) as { deletedIds: string[] }).deletedIds, [box], 'only what was deleted is named');
    assert.deepEqual([onDisk(tableImage), onDisk(boxImage)], [true, false]);
    const restored = await app.inject({ method: 'POST', url: `/pages/${db.pageId}/restore-from-trash`, headers: auth(owner.token) });
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal((await listRows(app, owner, db.id)).statusCode, 200);
  } finally {
    if (before === undefined) delete process.env.IMAGE_DIR;
    else process.env.IMAGE_DIR = before;
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('u: edit access to a teamspace table from outside does not let anybody share its rows', async () => {
  const app = buildApp();
  try {
    const owner = await registerActor(app, 'st-u-owner');
    const outsider = await registerActor(app, 'st-u-outsider');
    const third = await registerActor(app, 'st-u-third');
    await addMember(app, owner, outsider, 'editor');
    await addMember(app, owner, third, 'editor');
    const post = async (actor: Actor, url: string, payload: object) => app.inject({ method: 'POST', url, headers: auth(actor.token), payload });
    const teamspaceId = (JSON.parse((await post(owner, `/workspaces/${owner.workspaceId}/teamspaces`, { name: 'TS' })).body) as { id: string }).id;
    const parent = JSON.parse((await post(owner, `/workspaces/${owner.workspaceId}/pages`, { title: 'P', visibility: 'teamspace', teamspaceId })).body) as { id: string };
    const db = await createTable(app, owner, 'TS table', parent.id);
    const row = (JSON.parse((await addRow(app, owner, db.id, 'Row')).body) as { id: string }).id;
    assert.equal((await setGrant(app, owner, db.pageId, outsider.userId, 'editor')).statusCode, 200);
    const own = (JSON.parse((await addRow(app, outsider, db.id, 'Added')).body) as { id: string }).id;

    for (const id of [row, own]) {
      assert.equal((await setGrant(app, outsider, id, third.userId, 'editor')).statusCode, 403);
      assert.equal((await post(outsider, `/pages/${id}/share`, { permission: 'edit' })).statusCode, 403);
      assert.equal((await app.inject({ method: 'PATCH', url: `/pages/${id}`, headers: auth(outsider.token), payload: { title: 'Edited' } })).statusCode, 200, 'editing goes on');
    }
    const left = await superQuery(`SELECT 1 FROM page_permissions WHERE page_id = ANY($1::text[]) UNION ALL SELECT 1 FROM page_shares WHERE page_id = ANY($1::text[])`, [[row, own]]);
    assert.equal(left.length, 0);
    assert.equal((await setGrant(app, owner, row, third.userId, 'viewer')).statusCode, 200, 'the teamspace itself may share a row');
    // Access given on the row itself is for editing only, too.
    assert.equal((await setGrant(app, owner, row, outsider.userId, 'editor')).statusCode, 200);
    assert.equal((await setGrant(app, outsider, row, third.userId, 'editor')).statusCode, 403);
  } finally {
    await app.close();
  }
});

test('v: the owner can limit somebody on a row that person added', async () => {
  const app = buildApp();
  try {
    const { owner, member, db } = await setupPrivateTable(app, 'st-v');
    assert.equal((await setGrant(app, owner, db.pageId, member.userId, 'editor')).statusCode, 200);
    const row = (JSON.parse((await addRow(app, member, db.id, 'Added')).body) as { id: string }).id;
    const edit = async () =>
      (await app.inject({ method: 'PATCH', url: `/pages/${row}`, headers: auth(member.token), payload: { title: 'Edited' } })).statusCode;
    assert.equal(await edit(), 200);
    const limited = await setGrant(app, owner, row, member.userId, 'viewer');
    assert.equal(limited.statusCode, 200, limited.body);
    assert.equal(await edit(), 403);

    // "Can edit" on a private row itself is for editing only, as on any private page of somebody else.
    assert.equal((await setGrant(app, owner, row, member.userId, 'editor')).statusCode, 200);
    assert.equal(await edit(), 200);
    const link = await app.inject({ method: 'POST', url: `/pages/${row}/share`, headers: auth(member.token), payload: { permission: 'edit' } });
    assert.equal(link.statusCode, 403, link.body);

    // A plain page keeps the rule that its own maker is not put below their access.
    const page = await createPage(app, { ...member, workspaceId: owner.workspaceId }, 'Page of the member', { visibility: 'workspace' });
    assert.equal((await setGrant(app, owner, page, member.userId, 'viewer')).statusCode, 400);
  } finally {
    await app.close();
  }
});

test('w: "can edit" on a teamspace page or table is for editing only, except for owners and admins of the workspace', async () => {
  const app = buildApp();
  try {
    const owner = await registerActor(app, 'st-w-owner');
    const outsider = await registerActor(app, 'st-w-outsider');
    const inside = await registerActor(app, 'st-w-inside');
    const admin = await registerActor(app, 'st-w-admin');
    const third = await registerActor(app, 'st-w-third');
    for (const a of [outsider, inside, third]) await addMember(app, owner, a, 'editor');
    await addMember(app, owner, admin, 'admin');
    const post = async (actor: Actor, url: string, payload: object) => app.inject({ method: 'POST', url, headers: auth(actor.token), payload });
    const teamspaceId = (JSON.parse((await post(owner, `/workspaces/${owner.workspaceId}/teamspaces`, { name: 'TS' })).body) as { id: string }).id;
    const joined = await post(owner, `/teamspaces/${teamspaceId}/members`, { userId: inside.userId, role: 'editor' });
    assert.equal(joined.statusCode, 200, joined.body);
    const page = (JSON.parse((await post(owner, `/workspaces/${owner.workspaceId}/pages`, { title: 'P', visibility: 'teamspace', teamspaceId })).body) as { id: string }).id;
    const db = await createTable(app, owner, 'TS table', page);
    const row = (JSON.parse((await addRow(app, owner, db.id, 'Row')).body) as { id: string }).id;
    for (const id of [page, db.pageId]) {
      for (const who of [outsider, admin]) assert.equal((await setGrant(app, owner, id, who.userId, 'editor')).statusCode, 200);
    }
    // The sidebar of somebody from outside who has the table alone: at the top level, and not under "Shared", which is for private pages.
    assert.equal((await setGrant(app, owner, db.pageId, third.userId, 'viewer')).statusCode, 200);
    const listed = (await listAllPages(app, { ...third, workspaceId: owner.workspaceId })).find((p) => p.id === db.pageId);
    assert.deepEqual([listed?.parentHidden, listed?.shared], [true, undefined]);
    assert.equal((await removeGrant(app, owner, db.pageId, third.userId)).statusCode, 200);
    const mayManage = async (actor: Actor, id: string) =>
      (JSON.parse((await app.inject({ method: 'GET', url: `/pages/${id}/access`, headers: auth(actor.token) })).body) as { canManage: boolean }).canManage;

    for (const id of [page, db.pageId]) {
      // from outside: edits, but no grant, no link, no guest, and no change to the access of others
      assert.equal(await mayManage(outsider, id), false);
      assert.equal((await setGrant(app, outsider, id, third.userId, 'viewer')).statusCode, 403);
      assert.equal((await post(outsider, `/pages/${id}/share`, { permission: 'view' })).statusCode, 403);
      assert.equal((await removeGrant(app, outsider, id, admin.userId)).statusCode, 403);
      if (id === page) assert.equal((await post(outsider, `/pages/${id}/guests`, { email: 'st-w-guest@example.test', role: 'viewer' })).statusCode, 403);
      assert.equal((await app.inject({ method: 'PATCH', url: `/pages/${id}`, headers: auth(outsider.token), payload: { title: 'Edited' } })).statusCode, 200);
      // the teamspace itself, and an admin of the workspace: as before
      for (const who of [inside, admin]) {
        assert.equal(await mayManage(who, id), true);
        assert.equal((await setGrant(app, who, id, third.userId, 'viewer')).statusCode, 200);
        assert.equal((await removeGrant(app, who, id, third.userId)).statusCode, 200);
      }
    }
    // An admin from outside needs "can edit" on the row itself to share it.
    assert.equal((await setGrant(app, admin, row, third.userId, 'viewer')).statusCode, 403);
    assert.equal((await setGrant(app, owner, row, admin.userId, 'editor')).statusCode, 200);
    assert.equal((await setGrant(app, admin, row, third.userId, 'viewer')).statusCode, 200);
    // Somebody with "can view" who is made an admin later still only views, and does not share.
    const promoted = await registerActor(app, 'st-w-promoted');
    await addMember(app, owner, promoted, 'editor');
    assert.equal((await setGrant(app, owner, page, promoted.userId, 'viewer')).statusCode, 200);
    const role = await app.inject({
      method: 'PATCH', url: `/workspaces/${owner.workspaceId}/members/${promoted.userId}`, headers: auth(owner.token), payload: { role: 'admin' },
    });
    assert.equal(role.statusCode, 200, role.body);
    assert.equal(await mayManage(promoted, page), false);
    assert.equal((await setGrant(app, promoted, page, third.userId, 'viewer')).statusCode, 403);
    // On a private page being an admin does not help.
    const secret = await createPage(app, owner, 'Private', { visibility: 'private' });
    assert.equal((await setGrant(app, owner, secret, admin.userId, 'editor')).statusCode, 200);
    assert.equal((await setGrant(app, admin, secret, third.userId, 'viewer')).statusCode, 403);
    // A page for the whole workspace: every editor, as before.
    const open = await createPage(app, owner, 'Open', { visibility: 'workspace' });
    assert.equal((await setGrant(app, outsider, open, third.userId, 'viewer')).statusCode, 200);
  } finally {
    await app.close();
  }
});
