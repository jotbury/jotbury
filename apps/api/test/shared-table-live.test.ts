// Giving or removing a grant on a table page rechecks the table page and any live rows, not other rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMember, auth, createPage, registerActor } from './guests-helpers.ts';
import { buildApp } from '../src/app.ts';
import { registerLiveStateReader, registerPermissionInvalidators } from '../src/collab/invalidate.ts';

test('m: grant set and remove recheck the table page and live row only', async () => {
  const app = buildApp();
  const rechecked: string[] = [];
  let liveRowId = '';

  registerLiveStateReader((pageId) => (pageId === liveRowId ? 'saved' : 'none'));
  registerPermissionInvalidators({
    onWorkspaceUserChange: () => {},
    onPageAccessChange: async (pageId) => {
      rechecked.push(pageId);
    },
  });

  try {
    const owner = await registerActor(app, 'st-m-owner');
    const member = await registerActor(app, 'st-m-member');
    await addMember(app, owner, member, 'editor');
    const parentId = await createPage(app, owner, 'Private parent', { visibility: 'private' });

    const dbRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/databases`,
      headers: auth(owner.token),
      payload: { name: 'Live table', parentId },
    });
    assert.equal(dbRes.statusCode, 200, dbRes.body);
    const db = JSON.parse(dbRes.body) as { id: string; pageId: string };

    const row1 = await app.inject({
      method: 'POST',
      url: `/databases/${db.id}/rows`,
      headers: auth(owner.token),
      payload: { title: 'Live row' },
    });
    const row2 = await app.inject({
      method: 'POST',
      url: `/databases/${db.id}/rows`,
      headers: auth(owner.token),
      payload: { title: 'Idle row' },
    });
    assert.equal(row1.statusCode, 200, row1.body);
    assert.equal(row2.statusCode, 200, row2.body);
    liveRowId = (JSON.parse(row1.body) as { id: string }).id;
    const expected = [db.pageId, liveRowId].sort();

    rechecked.length = 0;
    const put = await app.inject({
      method: 'PUT',
      url: `/pages/${db.pageId}/access/grants`,
      headers: auth(owner.token),
      payload: { userId: member.userId, role: 'editor' },
    });
    assert.equal(put.statusCode, 200, put.body);
    assert.deepEqual([...rechecked].sort(), expected);

    rechecked.length = 0;
    const del = await app.inject({
      method: 'DELETE',
      url: `/pages/${db.pageId}/access/grants/${member.userId}`,
      headers: auth(owner.token),
    });
    assert.equal(del.statusCode, 200, del.body);
    assert.deepEqual([...rechecked].sort(), expected);

    // An admin from outside the teamspace who removes their own access sees no row afterwards; the row is rechecked all the same.
    const admin = await registerActor(app, 'st-m-admin');
    await addMember(app, owner, admin, 'admin');
    const post = async (url: string, payload: object) =>
      JSON.parse((await app.inject({ method: 'POST', url, headers: auth(owner.token), payload })).body) as { id: string; pageId: string };
    const teamspaceId = (await post(`/workspaces/${owner.workspaceId}/teamspaces`, { name: 'TS' })).id;
    const tsParent = await post(`/workspaces/${owner.workspaceId}/pages`, { title: 'P', visibility: 'teamspace', teamspaceId });
    const tsTable = await post(`/workspaces/${owner.workspaceId}/databases`, { name: 'T', parentId: tsParent.id });
    liveRowId = (await post(`/databases/${tsTable.id}/rows`, { title: 'Live row' })).id;
    const given = await app.inject({
      method: 'PUT', url: `/pages/${tsTable.pageId}/access/grants`, headers: auth(owner.token), payload: { userId: admin.userId, role: 'editor' },
    });
    assert.equal(given.statusCode, 200, given.body);
    rechecked.length = 0;
    const left = await app.inject({
      method: 'DELETE', url: `/pages/${tsTable.pageId}/access/grants/${admin.userId}`, headers: auth(admin.token),
    });
    assert.equal(left.statusCode, 200, left.body);
    assert.deepEqual([...rechecked].sort(), [tsTable.pageId, liveRowId].sort());
  } finally {
    registerLiveStateReader(() => 'none');
    registerPermissionInvalidators({
      onWorkspaceUserChange: () => {},
      onPageAccessChange: async () => {},
    });
    await app.close();
  }
});
