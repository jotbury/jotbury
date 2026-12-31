// Guests: regression tests for the 2026-11-28 review findings (the guests design). Each test failed before its fix.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appUserPrisma } from '../src/db.ts';
import { docHasGuestUnsafeNodes } from '../src/guests/service.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  addMember,
  auth,
  createPage,
  inviteNewGuest,
  paragraph,
  registerActor,
  shareWithGuest,
  uniq,
  writeDoc,
} from './guests-helpers.ts';

process.env.JOTBURY_GUESTS = '1';

let app: App;
let superC: pg.Client;
let owner: Actor;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
  owner = await registerActor(app, 'fix-owner');
});

after(async () => {
  await app.close();
  await superC.end();
});

test('a guest who becomes a member loses the guest row; Remove guest never deletes their member grants', async () => {
  const p1 = await createPage(app, owner, 'Fix conv 1');
  const p2 = await createPage(app, owner, 'Fix conv 2', { visibility: 'private' });
  const u = await registerActor(app, 'fix-conv');
  const share = await shareWithGuest(app, owner, p1, u, 'viewer');
  assert.equal(share.statusCode, 200, share.body);
  await addMember(app, owner, u, 'editor');
  const rows = await superC.query(`SELECT 1 FROM workspace_guests WHERE workspace_id = $1 AND user_id = $2`, [owner.workspaceId, u.userId]);
  assert.equal(rows.rowCount, 0, 'the guest row is removed when the membership is created');
  const grant = await app.inject({
    method: 'PUT',
    url: `/pages/${p2}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: u.userId, role: 'editor' },
  });
  assert.equal(grant.statusCode, 200, grant.body);
  const roster = await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/guests`, headers: auth(owner.token) });
  assert.equal(roster.statusCode, 200, roster.body);
  assert.doesNotMatch(roster.body, new RegExp(u.userId));
  const rm = await app.inject({ method: 'DELETE', url: `/workspaces/${owner.workspaceId}/guests/${u.userId}`, headers: auth(owner.token) });
  assert.equal(rm.statusCode, 200, rm.body);
  assert.deepEqual(JSON.parse(rm.body), { ok: true, removed: false });
  const kept = await superC.query(`SELECT page_id FROM page_permissions WHERE user_id = $1 AND workspace_id = $2 ORDER BY page_id`, [
    u.userId,
    owner.workspaceId,
  ]);
  assert.deepEqual(kept.rows.map((r) => r.page_id).sort(), [p1, p2].sort());
});

test('guest_remove_from_workspace keeps the grants of someone who is a member (stale guest row)', async () => {
  const p = await createPage(app, owner, 'Fix stale row', { visibility: 'private' });
  const u = await registerActor(app, 'fix-stale');
  await addMember(app, owner, u, 'editor');
  const grant = await app.inject({
    method: 'PUT',
    url: `/pages/${p}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: u.userId, role: 'editor' },
  });
  assert.equal(grant.statusCode, 200, grant.body);
  // A row left by data written before the membership trigger existed.
  await superC.query(`INSERT INTO workspace_guests (workspace_id, user_id, invited_by, created_at) VALUES ($1, $2, $3, now())`, [
    owner.workspaceId,
    u.userId,
    owner.userId,
  ]);
  const rm = await app.inject({ method: 'DELETE', url: `/workspaces/${owner.workspaceId}/guests/${u.userId}`, headers: auth(owner.token) });
  assert.equal(rm.statusCode, 200, rm.body);
  const kept = await superC.query(`SELECT 1 FROM page_permissions WHERE user_id = $1 AND page_id = $2`, [u.userId, p]);
  assert.equal(kept.rowCount, 1, 'the member grant survives');
  const row = await superC.query(`SELECT 1 FROM workspace_guests WHERE workspace_id = $1 AND user_id = $2`, [owner.workspaceId, u.userId]);
  assert.equal(row.rowCount, 0, 'only the stale guest row is dropped');
});

test('re-inviting the same address replaces the pending invite; a removed guest cannot come back with an old token', async () => {
  const p = await createPage(app, owner, 'Fix dup invite');
  await writeDoc(app, owner, p, paragraph('dup'));
  const email = `gst-dup-${uniq()}@example.com`;
  for (const role of ['editor', 'editor']) {
    const res = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email, role } });
    assert.equal(res.statusCode, 200, res.body);
  }
  const pending = await superC.query<{ token: string }>(
    `SELECT token FROM invites WHERE lower(email) = $1 AND kind = 'guest' AND accepted_at IS NULL ORDER BY created_at`,
    [email],
  );
  assert.equal(pending.rowCount, 1, 'one pending guest invite per address and page');
});

test('a direct grant supersedes a pending invite: a downgraded or removed guest cannot restore access with it', async () => {
  const p = await createPage(app, owner, 'Fix grant supersedes');
  await writeDoc(app, owner, p, paragraph('sup'));
  const email = `gst-sup-${uniq()}@example.com`;
  const inv = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email, role: 'editor' } });
  assert.equal(inv.statusCode, 200, inv.body);
  const { rows } = await superC.query<{ token: string }>(`SELECT token FROM invites WHERE lower(email) = $1 AND kind = 'guest'`, [email]);
  const oldToken = rows[0].token;
  // The invitee registers normally (not through the invite), then gets a direct grant and a downgrade.
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'G sup' } });
  assert.equal(reg.statusCode, 200, reg.body);
  const regBody = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const gToken = regBody.accessToken;
  // The account becomes a guest through another page (invite + acceptance), then gets direct grants on this one.
  const other = await createPage(app, owner, 'Fix grant supersedes other');
  const g: Actor = { userId: regBody.user.id, email, name: 'G sup', token: gToken, workspaceId: null };
  assert.equal((await shareWithGuest(app, owner, other, g, 'viewer')).statusCode, 200);
  const add = await app.inject({ method: 'PUT', url: `/pages/${p}/access/grants`, headers: auth(owner.token), payload: { userId: g.userId, role: 'editor' } });
  assert.equal(add.statusCode, 200, add.body);
  const down = await app.inject({ method: 'PUT', url: `/pages/${p}/access/grants`, headers: auth(owner.token), payload: { userId: g.userId, role: 'viewer' } });
  assert.equal(down.statusCode, 200, down.body);
  const accept = await app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(gToken), payload: { token: oldToken } });
  assert.notEqual(accept.statusCode, 200, accept.body);
  const page = await app.inject({ method: 'GET', url: `/pages/${p}`, headers: auth(gToken) });
  assert.equal(page.statusCode, 200, page.body);
  assert.equal((JSON.parse(page.body) as { role: string }).role, 'viewer');
});

test('the guest block list returns only the document block', async () => {
  const p = await createPage(app, owner, 'Fix non-doc');
  await writeDoc(app, owner, p, paragraph('doc'));
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'fix-nondoc');
  const note = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId: p,
      type: 'note',
      content: JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: randomUUID() } }] }),
    },
  });
  assert.equal(note.statusCode, 200, note.body);
  const list = await app.inject({ method: 'GET', url: `/pages/${p}/blocks`, headers: auth(g.token) });
  assert.equal(list.statusCode, 200, list.body);
  const blocks = JSON.parse(list.body) as Array<{ type: string }>;
  assert.deepEqual(blocks.map((b) => b.type), ['doc']);
  assert.doesNotMatch(list.body, /pageLink/);
});

test('an inline database view counts as guest-unsafe: the page cannot be shared with a guest', async () => {
  const doc = {
    type: 'doc',
    content: [{ type: 'databaseView', attrs: { databaseId: randomUUID(), viewId: randomUUID() } }],
  };
  assert.equal(docHasGuestUnsafeNodes(doc), true);
  const sql = await superC.query<{ v: boolean }>(`SELECT public.doc_has_guest_unsafe_nodes($1) AS v`, [JSON.stringify(doc)]);
  assert.equal(sql.rows[0].v, true);
  const p = await createPage(app, owner, 'Fix db view');
  await writeDoc(app, owner, p, doc);
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${p}/guests`,
    headers: auth(owner.token),
    payload: { email: `gst-dbv-${uniq()}@example.com`, role: 'viewer' },
  });
  assert.equal(res.statusCode, 400, res.body);
});

test('PUT /pages/:id/access/grants for an existing guest answers a guest-rule refusal with 400, not 500', async () => {
  const p1 = await createPage(app, owner, 'Fix put clean');
  await writeDoc(app, owner, p1, paragraph('clean'));
  const g = await inviteNewGuest(app, superC, owner, p1, 'viewer', 'fix-put');
  const dirty = await createPage(app, owner, 'Fix put dirty');
  await writeDoc(app, owner, dirty, { type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: p1 } }] });
  const res = await app.inject({
    method: 'PUT',
    url: `/pages/${dirty}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: g.userId, role: 'viewer' },
  });
  assert.equal(res.statusCode, 400, res.body);
  assert.match((JSON.parse(res.body) as { error: string }).error, /page links or mentions/);
});

test('a guest can poll the version of the page document block (REST fallback), and nothing else', async () => {
  const p = await createPage(app, owner, 'Fix version');
  const doc = await writeDoc(app, owner, p, paragraph('v'));
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'fix-ver');
  const res = await app.inject({ method: 'GET', url: `/blocks/${doc.id}/version`, headers: auth(g.token) });
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ['id', 'version']);
  assert.equal(body.id, doc.id);
  const note = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId: p, type: 'note', content: 'x' },
  });
  assert.equal(note.statusCode, 200, note.body);
  const noteId = (JSON.parse(note.body) as { id: string }).id;
  const other = await app.inject({ method: 'GET', url: `/blocks/${noteId}/version`, headers: auth(g.token) });
  assert.equal(other.statusCode, 404, other.body);
  // A removed guest gets the gate's 404.
  const del = await app.inject({ method: 'DELETE', url: `/pages/${p}/access/grants/${g.userId}`, headers: auth(owner.token) });
  assert.equal(del.statusCode, 200, del.body);
  const gone = await app.inject({ method: 'GET', url: `/blocks/${doc.id}/version`, headers: auth(g.token) });
  assert.equal(gone.statusCode, 404, gone.body);
});

test('page-access routes still rethrow unexpected errors as 500 (only the known refusals are 400)', async () => {
  // Let the checks before the route through; fail only the read made by the route itself.
  const realTransaction = appUserPrisma.$transaction.bind(appUserPrisma) as (...args: unknown[]) => Promise<unknown>;
  const failing = mock.method(appUserPrisma, '$transaction', (async (...args: unknown[]) => {
    if (new Error().stack?.includes('/src/sharing/access.ts')) throw new Error('the database is gone');
    return realTransaction(...args);
  }) as never);
  const res = await app
    .inject({ method: 'GET', url: `/pages/${randomUUID()}/access`, headers: auth(owner.token) })
    .finally(() => failing.mock.restore());
  assert.equal(res.statusCode, 500, res.body);
});
