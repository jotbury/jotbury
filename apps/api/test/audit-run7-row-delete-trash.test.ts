// Jotbury — audit run-7, medium `jotbury.databases.row-hard-delete-bypasses-permanent-delete-gate`.
//
// `DELETE /rows/:pageId` called the hard delete (`tx.page.delete`): a workspace editor permanently removed a row page
// with its content, other people's comments and its version history, with no trash and without the members.manage
// right that `DELETE /pages/:id/permanent` requires. The route now trashes the row, as `/v1` always did; only the
// permanent-delete path removes it for good.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { SUPER_CFG } from './guests-helpers.ts';
import { ensureRls } from './helpers/rls.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;
interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

let app: App;
let superC: pg.Client;
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC);
  app = buildApp();
  await app.ready();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `run7-row-${label}-${uniq}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: `Run7 ${label}` } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{ id: string }>;
  return { userId: body.user.id, email, jwt: body.accessToken, workspaceId: ws[0].id };
}

async function call(actor: Actor, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) {
  const res = await app.inject({ method, url, headers: auth(actor.jwt), ...(payload === undefined ? {} : { payload: payload as object }) });
  return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as Record<string, unknown>) : {} };
}

async function setup(label: string) {
  const owner = await registerActor(`${label}-owner`);
  const editor = await registerActor(`${label}-editor`);
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, email: editor.email, role: 'editor' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const acc = await call(editor, 'POST', '/invites/accept', { token: await mailedInviteToken(inv) });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  const db = await call(owner, 'POST', `/workspaces/${owner.workspaceId}/databases`, { name: 'Run7 DB' });
  assert.equal(db.status, 200, JSON.stringify(db.body));
  const dbId = db.body.id as string;
  const row = await call(owner, 'POST', `/databases/${dbId}/rows`, { title: 'Owner row' });
  assert.equal(row.status, 200, JSON.stringify(row.body));
  const rowId = row.body.id as string;
  // The owner's comment and a saved version on the row page: the things a hard delete destroyed.
  const comment = await call(owner, 'POST', `/pages/${rowId}/comments`, { body: 'Owner note on the row' });
  assert.equal(comment.status, 200, JSON.stringify(comment.body));
  await superC.query(
    `INSERT INTO page_versions (id, workspace_id, page_id, author_user_id, author_kind, reason, title, content_hash, created_at)
     VALUES ($1, $2, $3, $4, 'user', 'edit', 'Owner row', $1, now())`,
    [crypto.randomUUID(), owner.workspaceId, rowId, owner.userId],
  );
  return { owner, editor, dbId, rowId };
}

async function counts(rowId: string) {
  const r = await superC.query<{ page: number; deleted: boolean | null; comments: number; versions: number }>(
    `SELECT (SELECT count(*)::int FROM pages WHERE id = $1) AS page,
            (SELECT deleted_at IS NOT NULL FROM pages WHERE id = $1) AS deleted,
            (SELECT count(*)::int FROM comments WHERE page_id = $1) AS comments,
            (SELECT count(*)::int FROM page_versions WHERE page_id = $1) AS versions`,
    [rowId],
  );
  return r.rows[0];
}

test('run-7: an editor deleting a row sends it to trash; comments and versions survive; restore brings it back', async () => {
  const { owner, editor, dbId, rowId } = await setup('trash');

  const del = await call(editor, 'DELETE', `/rows/${rowId}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));

  assert.deepEqual(await counts(rowId), { page: 1, deleted: true, comments: 1, versions: 1 });
  const rowsAfter = await call(owner, 'GET', `/databases/${dbId}/rows`);
  assert.equal(rowsAfter.status, 200);
  assert.ok(!JSON.stringify(rowsAfter.body).includes(rowId), 'a trashed row is not listed in its database');

  const trash = await call(owner, 'GET', `/workspaces/${owner.workspaceId}/trash`);
  assert.equal(trash.status, 200);
  assert.ok(JSON.stringify(trash.body).includes(rowId), 'the deleted row is in the trash');

  const restore = await call(owner, 'POST', `/pages/${rowId}/restore-from-trash`);
  assert.equal(restore.status, 200, JSON.stringify(restore.body));
  assert.deepEqual(await counts(rowId), { page: 1, deleted: false, comments: 1, versions: 1 });
  const rowsRestored = await call(owner, 'GET', `/databases/${dbId}/rows`);
  assert.ok(JSON.stringify(rowsRestored.body).includes(rowId), 'the restored row is back in its database');
});

test('run-7: an editor still cannot remove a trashed row for good (members.manage gate)', async () => {
  const { owner, editor, rowId } = await setup('gate');
  assert.equal((await call(editor, 'DELETE', `/rows/${rowId}`)).status, 200);

  const permanent = await call(editor, 'DELETE', `/pages/${rowId}/permanent`);
  assert.equal(permanent.status, 403, JSON.stringify(permanent.body));
  assert.deepEqual(await counts(rowId), { page: 1, deleted: true, comments: 1, versions: 1 });

  // A second DELETE of the already-trashed row is a 404, not a hard delete.
  assert.equal((await call(editor, 'DELETE', `/rows/${rowId}`)).status, 404);
  assert.equal((await counts(rowId)).page, 1);

  // The owner (members.manage) can still empty it from the trash.
  assert.equal((await call(owner, 'DELETE', `/pages/${rowId}/permanent`)).status, 200);
  assert.equal((await counts(rowId)).page, 0);
});
