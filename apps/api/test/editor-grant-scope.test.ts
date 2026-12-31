// Audit run-6 (2026-12-20, owner decision): an editor grant on another member's PRIVATE page allows editing only.
// Managing the page's sharing (grants, share link, guest invites) and moving it to another space stay with the page's
// creator. Pages that are not private are unchanged: any workspace editor+ who can write the page manages its sharing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  type Actor,
  type App,
  SUPER_CFG,
  addMember,
  auth,
  createPage,
  registerActor,
  shareWithGuest,
  sqlAs,
} from './guests-helpers.ts';
import { buildApp } from '../src/app.ts';

process.env.JOTBURY_GUESTS = '1';

async function setup(app: App, grantee: 'editor' | 'admin') {
  const owner = await registerActor(app, 'egs-owner');
  const member = await registerActor(app, 'egs-grantee');
  const other = await registerActor(app, 'egs-other');
  await addMember(app, owner, member, grantee);
  await addMember(app, owner, other, 'editor');
  const pageId = await createPage(app, owner, 'Owner private', { visibility: 'private' });
  const put = await app.inject({
    method: 'PUT',
    url: `/pages/${pageId}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: member.userId, role: 'editor' },
  });
  assert.equal(put.statusCode, 200, put.body);
  return { owner, member, other, pageId };
}

async function denied(app: App, who: Actor, pageId: string, other: Actor) {
  const call = (method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'GET', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: auth(who.token), ...(payload ? { payload: payload as object } : {}) });
  assert.equal((await call('POST', `/pages/${pageId}/share`, { permission: 'view' })).statusCode, 403, 'create share');
  assert.equal((await call('PATCH', `/pages/${pageId}/share`, { permission: 'edit' })).statusCode, 403, 'patch share');
  assert.equal((await call('DELETE', `/pages/${pageId}/share`)).statusCode, 403, 'revoke share');
  assert.equal(
    (await call('PUT', `/pages/${pageId}/access/grants`, { userId: other.userId, role: 'viewer' })).statusCode,
    403,
    'set grant',
  );
  assert.equal((await call('DELETE', `/pages/${pageId}/access/grants/${other.userId}`)).statusCode, 403, 'remove grant');
  assert.equal(
    (await call('POST', `/pages/${pageId}/guests`, { email: 'someone-egs@example.com', role: 'viewer' })).statusCode,
    403,
    'guest invite',
  );
  assert.equal(
    (await call('DELETE', `/pages/${pageId}/guest-invites/00000000-0000-0000-0000-000000000000`)).statusCode,
    403,
    'revoke guest invite',
  );
  assert.equal((await call('PATCH', `/pages/${pageId}/move-space`, { visibility: 'workspace' })).statusCode, 403, 'move-space');
  const access = JSON.parse((await call('GET', `/pages/${pageId}/access`)).body) as { canManage: boolean; grants: unknown[] };
  assert.equal(access.canManage, false);
  assert.deepEqual(access.grants, []);
}

test('editor grantee (workspace editor) on a private page edits but cannot manage sharing or move it', async () => {
  const app = buildApp();
  try {
    const { owner, member, other, pageId } = await setup(app, 'editor');
    await denied(app, member, pageId, other);
    const edit = await app.inject({ method: 'PATCH', url: `/pages/${pageId}`, headers: auth(member.token), payload: { title: 'Edited by grantee' } });
    assert.equal(edit.statusCode, 200, edit.body);
    // The creator still can.
    const share = await app.inject({ method: 'POST', url: `/pages/${pageId}/share`, headers: auth(owner.token), payload: { permission: 'view' } });
    assert.equal(share.statusCode, 200, share.body);
  } finally {
    await app.close();
  }
});

test('editor grantee who is a workspace admin cannot move the private page or manage its sharing', async () => {
  const app = buildApp();
  try {
    const { owner, member, other, pageId } = await setup(app, 'admin');
    await denied(app, member, pageId, other);
    const edit = await app.inject({ method: 'PATCH', url: `/pages/${pageId}`, headers: auth(member.token), payload: { title: 'Edited by admin grantee' } });
    assert.equal(edit.statusCode, 200, edit.body);
    // Not moved: still private to its creator.
    const seen = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: auth(other.token) });
    assert.equal(seen.statusCode, 404, seen.body);
    // The creator can move it.
    const mv = await app.inject({ method: 'PATCH', url: `/pages/${pageId}/move-space`, headers: auth(owner.token), payload: { visibility: 'workspace' } });
    assert.equal(mv.statusCode, 200, mv.body);
  } finally {
    await app.close();
  }
});

test('the creator manages grants and guests of their private page; a non-private page is unchanged for editors', async () => {
  const app = buildApp();
  try {
    const { owner, other, pageId } = await setup(app, 'editor');
    const g = await app.inject({ method: 'PUT', url: `/pages/${pageId}/access/grants`, headers: auth(owner.token), payload: { userId: other.userId, role: 'viewer' } });
    assert.equal(g.statusCode, 200, g.body);
    const inv = await app.inject({ method: 'POST', url: `/pages/${pageId}/guests`, headers: auth(owner.token), payload: { email: 'guest-egs@example.com', role: 'viewer' } });
    assert.equal(inv.statusCode, 200, inv.body);
    const del = await app.inject({ method: 'DELETE', url: `/pages/${pageId}/access/grants/${other.userId}`, headers: auth(owner.token) });
    assert.equal(del.statusCode, 200, del.body);

    // A workspace page: a workspace editor who is not its creator still manages sharing, as before.
    const wsPage = await createPage(app, owner, 'Shared page');
    const share = await app.inject({ method: 'POST', url: `/pages/${wsPage}/share`, headers: auth(other.token), payload: { permission: 'view' } });
    assert.equal(share.statusCode, 200, share.body);
  } finally {
    await app.close();
  }
});

// --- Round 2 (review): roster, RLS policies, races, and the pages trigger -------------------------------------

async function superQuery<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end();
  }
}

/** A superuser transaction that has flipped the page to private and not yet committed (what a creator's move-space holds). */
const holdFlipToPrivate = (pageId: string) => holdChange(pageId, `visibility = 'private'`);

/** A superuser transaction that has changed the page and not yet committed. */
async function holdChange(pageId: string, change: string) {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  await c.query('BEGIN');
  await c.query(`UPDATE pages SET ${change} WHERE id = $1`, [pageId]);
  let open = true;
  return {
    commit: async () => {
      if (!open) return;
      open = false;
      await c.query('COMMIT');
      await c.end();
    },
  };
}

/** Resolves true once some other session of this database is waiting on a lock; false when `done` settles first. */
async function sawLockWait(done: Promise<unknown>): Promise<boolean> {
  let finished = false;
  void done.then(() => (finished = true), () => (finished = true));
  for (let i = 0; i < 100 && !finished; i++) {
    const rows = await superQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
    );
    if (rows[0].n > 0) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

test('GET /workspaces/:id/guests does not list a private page\'s guests to an editor grantee', async () => {
  const app = buildApp();
  try {
    const { owner, member, pageId } = await setup(app, 'editor');
    const guest = await registerActor(app, 'egs-guest');
    const sh = await shareWithGuest(app, owner, pageId, guest, 'viewer');
    assert.equal(sh.statusCode, 200, sh.body);
    const mine = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/guests`, headers: auth(owner.token) });
    assert.ok(mine.body.includes(guest.email), 'the creator still sees the guest');
    const theirs = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/guests`, headers: auth(member.token) });
    assert.ok(!theirs.body.includes(guest.email), theirs.body);
    assert.ok(!theirs.body.includes('Owner private'), theirs.body);
  } finally {
    await app.close();
  }
});

test('RLS: an editor grantee cannot write page_shares or page_permissions of a private page even with direct SQL', async () => {
  const app = buildApp();
  try {
    const { owner, member, other, pageId } = await setup(app, 'editor');
    const sh = await app.inject({ method: 'POST', url: `/pages/${pageId}/share`, headers: auth(owner.token), payload: { permission: 'view' } });
    assert.equal(sh.statusCode, 200, sh.body);
    const ins = (): Promise<unknown> =>
      sqlAs(member.userId, `INSERT INTO page_permissions (id, workspace_id, page_id, user_id, role, created_by) VALUES (gen_random_uuid()::text, $1, $2, $3, 'viewer', $4)`, owner.workspaceId, pageId, other.userId, member.userId);
    await assert.rejects(ins());
    assert.deepEqual(await sqlAs(member.userId, `UPDATE page_permissions SET role = 'viewer' WHERE page_id = $1 AND user_id = $2 RETURNING id`, pageId, member.userId), []);
    assert.deepEqual(await sqlAs(member.userId, `DELETE FROM page_permissions WHERE page_id = $1 AND user_id = $2 RETURNING id`, pageId, member.userId), []);
    assert.deepEqual(await sqlAs(member.userId, `UPDATE page_shares SET permission = 'edit' WHERE page_id = $1 RETURNING id`, pageId), []);
    assert.deepEqual(await sqlAs(member.userId, `DELETE FROM page_shares WHERE page_id = $1 RETURNING id`, pageId), []);
    await assert.rejects(
      sqlAs(member.userId, `INSERT INTO page_shares (id, page_id, token, permission, created_by) VALUES (gen_random_uuid()::text, $1, 'tok-' || gen_random_uuid()::text, 'view', $2)`, pageId, member.userId),
    );
    // The creator still can.
    assert.equal((await sqlAs(owner.userId, `UPDATE page_shares SET permission = 'edit' WHERE page_id = $1 RETURNING id`, pageId)).length, 1);
  } finally {
    await app.close();
  }
});

test('race: a share write waits for the page lock and is refused once the page turned private under it', async () => {
  const app = buildApp();
  try {
    const owner = await registerActor(app, 'egs-race-owner');
    const editor = await registerActor(app, 'egs-race-editor');
    await addMember(app, owner, editor, 'editor');
    const pageId = await createPage(app, owner, 'Workspace page'); // not private: any workspace editor may share it
    const flip = await holdFlipToPrivate(pageId);
    const req = app.inject({ method: 'POST', url: `/pages/${pageId}/share`, headers: auth(editor.token), payload: { permission: 'view' } });
    const waited = await sawLockWait(req);
    await flip.commit();
    assert.ok(waited, 'the share write must wait for the page lock, not run past the creator\'s uncommitted change');
    const res = await req;
    assert.equal(res.statusCode, 403, res.body);
    assert.equal((await superQuery(`SELECT 1 FROM page_shares WHERE page_id = $1`, [pageId])).length, 0);
  } finally {
    await app.close();
  }
});

test('race: a grant write waits for the page lock and is refused once the page turned private under it', async () => {
  const app = buildApp();
  try {
    const owner = await registerActor(app, 'egs-race-owner2');
    const editor = await registerActor(app, 'egs-race-editor2');
    const third = await registerActor(app, 'egs-race-third2');
    await addMember(app, owner, editor, 'editor');
    await addMember(app, owner, third, 'editor');
    const pageId = await createPage(app, owner, 'Workspace page');
    const flip = await holdFlipToPrivate(pageId);
    const req = app.inject({ method: 'PUT', url: `/pages/${pageId}/access/grants`, headers: auth(editor.token), payload: { userId: third.userId, role: 'viewer' } });
    const waited = await sawLockWait(req);
    await flip.commit();
    assert.ok(waited, 'the grant write must wait for the page lock');
    const res = await req;
    assert.equal(res.statusCode, 403, res.body);
    assert.equal((await superQuery(`SELECT 1 FROM page_permissions WHERE page_id = $1`, [pageId])).length, 0);
  } finally {
    await app.close();
  }
});

test('race: move-space rechecks the page after taking its lock', async () => {
  const app = buildApp();
  try {
    const owner = await registerActor(app, 'egs-mv-owner');
    const admin = await registerActor(app, 'egs-mv-admin');
    await addMember(app, owner, admin, 'admin');
    const pageId = await createPage(app, owner, 'Workspace page');
    const flip = await holdFlipToPrivate(pageId);
    const req = app.inject({ method: 'PATCH', url: `/pages/${pageId}/move-space`, headers: auth(admin.token), payload: { visibility: 'workspace' } });
    const waited = await sawLockWait(req);
    await flip.commit();
    assert.ok(waited, 'move-space must wait for the page lock');
    const res = await req;
    // The admin cannot see the page any more (it is private to its creator), so the answer is the usual 404.
    assert.equal(res.statusCode, 404, res.body);
    assert.equal((await superQuery<{ visibility: string }>(`SELECT visibility FROM pages WHERE id = $1`, [pageId]))[0].visibility, 'private');
  } finally {
    await app.close();
  }
});

test('race: an admin who holds a grant still sees the page that turned private, and cannot take it out', async () => {
  const app = buildApp();
  try {
    const owner = await registerActor(app, 'egs-mg-owner');
    const admin = await registerActor(app, 'egs-mg-admin');
    await addMember(app, owner, admin, 'admin');
    const pageId = await createPage(app, owner, 'Workspace page with a grant');
    const put = await app.inject({
      method: 'PUT',
      url: `/pages/${pageId}/access/grants`,
      headers: auth(owner.token),
      payload: { userId: admin.userId, role: 'editor' },
    });
    assert.equal(put.statusCode, 200, put.body);
    const flip = await holdFlipToPrivate(pageId);
    const req = app.inject({ method: 'PATCH', url: `/pages/${pageId}/move-space`, headers: auth(admin.token), payload: { visibility: 'workspace' } });
    const waited = await sawLockWait(req);
    await flip.commit();
    assert.ok(waited, 'move-space must wait for the page lock');
    const res = await req;
    assert.equal(res.statusCode, 403, res.body);
    assert.equal((await superQuery<{ visibility: string }>(`SELECT visibility FROM pages WHERE id = $1`, [pageId]))[0].visibility, 'private');
  } finally {
    await app.close();
  }
});

test('race: a page that is locked while an editor moves it stays where it is', async () => {
  const app = buildApp();
  try {
    const owner = await registerActor(app, 'egs-lk-owner');
    const editor = await registerActor(app, 'egs-lk-editor');
    await addMember(app, owner, editor, 'editor');
    const parentId = await createPage(app, owner, 'New parent');
    const pageId = await createPage(app, owner, 'About to be locked');
    const lock = await holdChange(pageId, 'locked = true');
    const req = app.inject({ method: 'PATCH', url: `/pages/${pageId}`, headers: auth(editor.token), payload: { parentId } });
    const waited = await sawLockWait(req);
    await lock.commit();
    assert.ok(waited, 'the move must wait for the page lock');
    const res = await req;
    // The move is decided again once the lock is there: the same answer as for a page that was locked before.
    assert.deepEqual([res.statusCode, JSON.parse(res.body)], [403, { error: 'forbidden' }]);
    const late = await app.inject({ method: 'PATCH', url: `/pages/${pageId}`, headers: auth(editor.token), payload: { parentId } });
    assert.deepEqual([late.statusCode, late.body], [res.statusCode, res.body]);
    const [page] = await superQuery<{ parent_id: string | null; locked: boolean }>(`SELECT parent_id, locked FROM pages WHERE id = $1`, [pageId]);
    assert.deepEqual(page, { parent_id: null, locked: true });
  } finally {
    await app.close();
  }
});

test('trigger: only the creator changes visibility, teamspace or creator of a private page; system sessions still can', async () => {
  const app = buildApp();
  try {
    const { owner, member, other, pageId } = await setup(app, 'editor');
    // The editor grantee passes the pages policy but not the trigger.
    await assert.rejects(sqlAs(member.userId, `UPDATE pages SET visibility = 'workspace' WHERE id = $1`, pageId));
    await assert.rejects(sqlAs(member.userId, `UPDATE pages SET created_by = $2 WHERE id = $1`, pageId, member.userId));
    await assert.rejects(sqlAs(member.userId, `UPDATE pages SET teamspace_id = NULL, visibility = 'workspace' WHERE id = $1`, pageId));
    // Plain edits are fine.
    assert.equal((await sqlAs(member.userId, `UPDATE pages SET title = 'edited' WHERE id = $1 RETURNING id`, pageId)).length, 1);
    // Moving a workspace page TO private by someone who is not its creator is refused too.
    const wsPage = await createPage(app, owner, 'Workspace page');
    await assert.rejects(sqlAs(other.userId, `UPDATE pages SET visibility = 'private' WHERE id = $1`, wsPage));
    // The creator can, and so can a system session (no app user).
    assert.equal((await sqlAs(owner.userId, `UPDATE pages SET visibility = 'workspace' WHERE id = $1 RETURNING id`, pageId)).length, 1);
    await superQuery(`UPDATE pages SET visibility = 'private' WHERE id = $1`, [pageId]);
    assert.equal((await superQuery<{ visibility: string }>(`SELECT visibility FROM pages WHERE id = $1`, [pageId]))[0].visibility, 'private');
  } finally {
    await app.close();
  }
});
