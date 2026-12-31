// Guests: regression tests for the second 2026-11-28 review round (the guests design). Each test failed before
// its fix: pending guest invites can be listed and revoked by share managers, guest comment bodies are trimmed like
// member bodies, and the member-insert trigger serialises with a concurrent guest grant.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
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
  owner = await registerActor(app, 'fix2-owner');
});

after(async () => {
  await app.close();
  await superC.end();
});

interface PendingInvite {
  id: string;
  maskedEmail: string;
  role: string;
  expiresAt: string;
}

function linkDoc(pageId: string) {
  return JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { pageId } }] });
}

async function docBlockId(actor: Actor, pageId: string): Promise<string> {
  const blocks = JSON.parse(
    (await app.inject({ method: 'GET', url: `/pages/${pageId}/blocks`, headers: auth(actor.token) })).body,
  ) as Array<{ id: string; type: string }>;
  return blocks.find((b) => b.type === 'doc')!.id;
}

test('a share manager (editor role) sees a pending guest invite on the page and can revoke it; the token is then dead', async () => {
  const editor = await registerActor(app, 'fix2-editor');
  const viewer = await registerActor(app, 'fix2-viewer');
  await addMember(app, owner, editor, 'editor');
  await addMember(app, owner, viewer, 'viewer');
  const p = await createPage(app, owner, 'Fix2 revoke');
  const other = await createPage(app, owner, 'Fix2 other');
  await writeDoc(app, owner, p, paragraph('r'));
  const blockId = await docBlockId(owner, p);
  const email = `wrong-${uniq()}@ext.test`;

  const inv = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(editor.token), payload: { email, role: 'editor' } });
  assert.equal(inv.statusCode, 200, inv.body);
  assert.equal(JSON.parse(inv.body).kind, 'invited');
  const { rows } = await superC.query<{ token: string }>(`SELECT token FROM invites WHERE lower(email) = $1 AND kind = 'guest'`, [email]);
  const inviteToken = rows[0].token;

  // While it is pending the page is guest-reachable: members cannot add a page link.
  const blocked = await app.inject({ method: 'PATCH', url: `/blocks/${blockId}`, headers: auth(owner.token), payload: { content: linkDoc(other) } });
  assert.equal(blocked.statusCode, 400, blocked.body);

  const access = await app.inject({ method: 'GET', url: `/pages/${p}/access`, headers: auth(editor.token) });
  assert.equal(access.statusCode, 200, access.body);
  const pending = (JSON.parse(access.body) as { pendingGuestInvites: PendingInvite[] }).pendingGuestInvites;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].role, 'editor');
  assert.notEqual(pending[0].maskedEmail, email, 'the address is masked');
  assert.match(pending[0].maskedEmail, /^w\*\*\*@/);
  assert.ok(!access.body.includes(inviteToken), 'the token never leaves the server');

  // Someone who does not manage sharing on the page sees no pending invites and cannot revoke.
  const vAccess = JSON.parse((await app.inject({ method: 'GET', url: `/pages/${p}/access`, headers: auth(viewer.token) })).body);
  assert.equal(vAccess.pendingGuestInvites, undefined);
  const vDel = await app.inject({ method: 'DELETE', url: `/pages/${p}/guest-invites/${pending[0].id}`, headers: auth(viewer.token) });
  assert.equal(vDel.statusCode, 403, vDel.body);
  // The invite id is bound to its page.
  const wrongPage = await app.inject({ method: 'DELETE', url: `/pages/${other}/guest-invites/${pending[0].id}`, headers: auth(editor.token) });
  assert.equal(wrongPage.statusCode, 404, wrongPage.body);

  const del = await app.inject({ method: 'DELETE', url: `/pages/${p}/guest-invites/${pending[0].id}`, headers: auth(editor.token) });
  assert.equal(del.statusCode, 200, del.body);
  assert.deepEqual(JSON.parse(del.body), { ok: true });
  const again = await app.inject({ method: 'DELETE', url: `/pages/${p}/guest-invites/${pending[0].id}`, headers: auth(editor.token) });
  assert.equal(again.statusCode, 404, again.body);
  const audit = await superC.query(`SELECT 1 FROM audit_log WHERE action = 'invite.revoke' AND target_id = $1`, [pending[0].id]);
  assert.equal(audit.rowCount, 1, 'the revoke is audited');

  const accept = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: inviteToken, name: 'Wrong', password: 'password123' },
  });
  assert.notEqual(accept.statusCode, 200, `a revoked invite cannot be redeemed: ${accept.body}`);
  const after1 = JSON.parse((await app.inject({ method: 'GET', url: `/pages/${p}/access`, headers: auth(editor.token) })).body);
  assert.deepEqual(after1.pendingGuestInvites, []);
  const ok = await app.inject({ method: 'PATCH', url: `/blocks/${blockId}`, headers: auth(owner.token), payload: { content: linkDoc(other) } });
  assert.equal(ok.statusCode, 200, `members can add page links again: ${ok.body}`);
});

test('revoking a pending guest invite is refused for an accepted invite, an unknown page and with the flag off', async () => {
  const p = await createPage(app, owner, 'Fix2 accepted');
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'fix2-acc');
  const { rows } = await superC.query<{ id: string }>(`SELECT id FROM invites WHERE token = $1`, [g.inviteToken]);
  const accepted = await app.inject({ method: 'DELETE', url: `/pages/${p}/guest-invites/${rows[0].id}`, headers: auth(owner.token) });
  assert.equal(accepted.statusCode, 404, accepted.body);
  const unknown = await app.inject({ method: 'DELETE', url: `/pages/nope-${uniq()}/guest-invites/${rows[0].id}`, headers: auth(owner.token) });
  assert.equal(unknown.statusCode, 404, unknown.body);
  delete process.env.JOTBURY_GUESTS;
  try {
    const off = await app.inject({ method: 'DELETE', url: `/pages/${p}/guest-invites/${rows[0].id}`, headers: auth(owner.token) });
    assert.equal(off.statusCode, 404);
    const access = JSON.parse((await app.inject({ method: 'GET', url: `/pages/${p}/access`, headers: auth(owner.token) })).body);
    assert.equal('pendingGuestInvites' in access, false, 'flag off: the access view is exactly as on main');
  } finally {
    process.env.JOTBURY_GUESTS = '1';
  }
});

test('a guest comment body is trimmed like a member body: whitespace-only is a 400, surrounding newlines are dropped', async () => {
  const p = await createPage(app, owner, 'Fix2 comment');
  await writeDoc(app, owner, p, paragraph('c'));
  const g = await inviteNewGuest(app, superC, owner, p, 'commenter', 'fix2-com');
  const blank = await app.inject({ method: 'POST', url: `/pages/${p}/comments`, headers: auth(g.token), payload: { body: '\n\n\t' } });
  assert.equal(blank.statusCode, 400, blank.body);
  const padded = await app.inject({ method: 'POST', url: `/pages/${p}/comments`, headers: auth(g.token), payload: { body: '\n\thello\n' } });
  assert.equal(padded.statusCode, 200, padded.body);
  const stored = await superC.query<{ body: string }>(`SELECT body FROM comments WHERE id = $1`, [JSON.parse(padded.body).id]);
  assert.equal(stored.rows[0].body, 'hello');
});

test('a guest invite acceptance racing a membership insert never leaves the person both member and guest', async () => {
  const p = await createPage(app, owner, 'Fix2 member race');
  await writeDoc(app, owner, p, paragraph('m'));
  const u = await registerActor(app, 'fix2-race');
  // Every address gets an invite (no direct grant); the race is between accepting it and becoming a member.
  const inv = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: u.email, role: 'viewer' } });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = (await superC.query<{ token: string }>(`SELECT token FROM invites WHERE email = $1 AND page_id = $2`, [u.email, p])).rows[0].token;
  const memberTx = new pg.Client(SUPER_CFG);
  await memberTx.connect();
  try {
    await memberTx.query('BEGIN');
    // The membership row exists but is not committed yet (an invite being accepted).
    await memberTx.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'editor')`, [owner.workspaceId, u.userId]);
    const share = app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(u.token), payload: { token } });
    await new Promise((r) => setTimeout(r, 500));
    await memberTx.query('COMMIT');
    const res = await share;
    assert.equal(res.statusCode, 200, `the acceptance sees the committed member and grants nothing as a guest: ${res.body}`);
  } finally {
    await memberTx.end();
  }
  const guestRows = await superC.query(`SELECT 1 FROM workspace_guests WHERE workspace_id = $1 AND user_id = $2`, [owner.workspaceId, u.userId]);
  assert.equal(guestRows.rowCount, 0, 'no guest row next to the membership');
  const reach = await superC.query<{ ok: boolean }>(`SELECT public.page_has_guest_access($1) AS ok`, [p]);
  assert.equal(reach.rows[0].ok, false);
});
