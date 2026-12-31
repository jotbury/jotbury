// Guests: regression tests for the fourth 2026-11-28 review round (the guests design). Each test failed before
// its fix: a pending guest invite dies with its inviter's share rights, guest comments share the member per-user rate
// limit, the guest-invite address lookup is exact (no LIKE wildcards), and "Shared with me" lists only pages the guest
// can open.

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
  registerActor,
  shareWithGuest,
  uniq,
  writeDoc,
  paragraph,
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
  owner = await registerActor(app, 'fix4-owner');
});

after(async () => {
  await app.close();
  await superC.end();
});

/** A member editor of owner's workspace who created (and so can write) their own page there. */
async function editorWithPage(label: string): Promise<{ editor: Actor; pageId: string }> {
  const editor = await registerActor(app, label);
  await addMember(app, owner, editor, 'editor');
  const pageId = await createPage(app, { ...editor, workspaceId: owner.workspaceId }, `Fix4 ${label}`);
  return { editor, pageId };
}

async function inviteAddress(inviter: Actor, pageId: string, role: string): Promise<{ email: string; token: string }> {
  const email = `gst-fix4-${uniq()}@example.com`;
  const res = await app.inject({ method: 'POST', url: `/pages/${pageId}/guests`, headers: auth(inviter.token), payload: { email, role } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(JSON.parse(res.body).kind, 'invited');
  const { rows } = await superC.query<{ token: string }>(`SELECT token FROM invites WHERE email = $1 AND kind = 'guest'`, [email]);
  assert.equal(rows.length, 1);
  return { email, token: rows[0].token };
}

test('a guest invite from a member who is then removed is deleted with the membership and cannot be claimed', async () => {
  const { editor, pageId } = await editorWithPage('fix4-removed');
  const inv = await inviteAddress(editor, pageId, 'editor');
  const rm = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/members/${editor.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(rm.statusCode, 200, rm.body);
  assert.equal((await superC.query(`SELECT 1 FROM invites WHERE token = $1`, [inv.token])).rowCount, 0, 'the invite went with the inviter');
  const claim = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: inv.token, name: 'Late claim', password: 'password123' },
  });
  assert.notEqual(claim.statusCode, 200, claim.body);
  assert.equal((await superC.query(`SELECT 1 FROM users WHERE email = $1`, [inv.email])).rowCount, 0, 'no account was created');
});

test('a guest invite from a member later demoted to viewer is refused on both acceptance paths', async () => {
  const { editor, pageId } = await editorWithPage('fix4-demoted');
  const fresh = await inviteAddress(editor, pageId, 'editor');
  const signedIn = await inviteAddress(editor, pageId, 'editor');
  // The second address gets an account of its own before accepting (the signed-in path).
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: signedIn.email, password: 'password123', name: 'Signed in' } });
  assert.equal(reg.statusCode, 200, reg.body);
  const accountToken = (JSON.parse(reg.body) as { accessToken: string }).accessToken;

  const demote = await app.inject({
    method: 'PUT',
    url: `/workspaces/${owner.workspaceId}/members/${editor.userId}/role`,
    headers: auth(owner.token),
    payload: { role: 'viewer' },
  });
  assert.equal(demote.statusCode, 200, demote.body);

  const claim = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: fresh.token, name: 'Late claim', password: 'password123' },
  });
  assert.notEqual(claim.statusCode, 200, claim.body);
  assert.equal((await superC.query(`SELECT 1 FROM users WHERE email = $1`, [fresh.email])).rowCount, 0);

  const accept = await app.inject({
    method: 'POST',
    url: '/guest-invites/accept',
    headers: auth(accountToken),
    payload: { token: signedIn.token },
  });
  assert.equal(accept.statusCode, 404, accept.body);
  const grants = await superC.query(`SELECT 1 FROM page_permissions pp JOIN users u ON u.id = pp.user_id WHERE u.email = $1`, [signedIn.email]);
  assert.equal(grants.rowCount, 0, 'no grant was created');
});

test('a guest invite from a member who still has share rights is accepted (the inviter check is not a blanket refusal)', async () => {
  const { editor, pageId } = await editorWithPage('fix4-kept');
  const inv = await inviteAddress(editor, pageId, 'commenter');
  const claim = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: inv.token, name: 'On time', password: 'password123' },
  });
  assert.equal(claim.statusCode, 200, claim.body);
});

test('guest comments share the member per-user comment limit: the 31st in a minute is 429 with retry-after', async () => {
  const p = await createPage(app, owner, 'Fix4 comment rate');
  const g = await registerActor(app, 'fix4-rate');
  assert.equal((await shareWithGuest(app, owner, p, g, 'commenter')).statusCode, 200);
  for (let i = 0; i < 30; i++) {
    const ok = await app.inject({ method: 'POST', url: `/pages/${p}/comments`, headers: auth(g.token), payload: { body: `c${i}` } });
    assert.equal(ok.statusCode, 200, `comment ${i}: ${ok.body}`);
  }
  const limited = await app.inject({ method: 'POST', url: `/pages/${p}/comments`, headers: auth(g.token), payload: { body: 'one too many' } });
  assert.equal(limited.statusCode, 429, limited.body);
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  const stored = await superC.query(`SELECT count(*)::int AS n FROM comments WHERE page_id = $1 AND author_id = $2`, [p, g.userId]);
  assert.equal(stored.rows[0].n, 30);
});

test('a guest invite address with an underscore never matches a different account (the lookup is exact, not LIKE)', async () => {
  const alice = await registerActor(app, 'fix4-alice');
  const [local, domain] = alice.email.split('@');
  const lookalike = `${local.replace('-', '_')}@${domain}`;
  assert.notEqual(lookalike, alice.email);
  const p = await createPage(app, owner, 'Fix4 ilike');
  const res = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: lookalike, role: 'editor' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(JSON.parse(res.body).kind, 'invited', 'a new address gets an invite');
  assert.equal((await superC.query(`SELECT 1 FROM page_permissions WHERE page_id = $1 AND user_id = $2`, [p, alice.userId])).rowCount, 0);
  assert.equal((await superC.query(`SELECT 1 FROM invites WHERE email = $1 AND page_id = $2`, [lookalike, p])).rowCount, 1);
  // The real address (any case) gets the same invite, bound to the real address; nothing is granted before acceptance.
  const real = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: alice.email.toUpperCase(), role: 'viewer' } });
  assert.equal(real.statusCode, 200, real.body);
  assert.equal(JSON.parse(real.body).kind, 'invited');
  assert.equal((await superC.query(`SELECT 1 FROM page_permissions WHERE page_id = $1 AND user_id = $2`, [p, alice.userId])).rowCount, 0);
  assert.equal((await superC.query(`SELECT 1 FROM invites WHERE email = $1 AND page_id = $2`, [alice.email.toLowerCase(), p])).rowCount, 1);
});

test('"Shared with me" leaves out a page whose document is not guest-clean (the guest could not open it)', async () => {
  const clean = await createPage(app, owner, 'Fix4 clean');
  const dirty = await createPage(app, owner, 'Fix4 dirty');
  await writeDoc(app, owner, clean, paragraph('fine'));
  const b = await writeDoc(app, owner, dirty, paragraph('soon linked'));
  const g = await registerActor(app, 'fix4-shared');
  assert.equal((await shareWithGuest(app, owner, clean, g, 'viewer')).statusCode, 200);
  assert.equal((await shareWithGuest(app, owner, dirty, g, 'viewer')).statusCode, 200);
  // A page link added while the guards were inert (the flag off): written directly, as such a write would land.
  await superC.query(`UPDATE blocks SET content = $2 WHERE id = $1`, [
    b.id,
    JSON.stringify({ type: 'doc', content: [{ type: 'pageLink', attrs: { pageId: clean } }] }),
  ]);
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${dirty}`, headers: auth(g.token) })).statusCode, 404);
  const list = await app.inject({ method: 'GET', url: '/me/shared-pages', headers: auth(g.token) });
  assert.equal(list.statusCode, 200, list.body);
  const ids = (JSON.parse(list.body) as { groups: Array<{ pages: Array<{ id: string }> }> }).groups.flatMap((x) => x.pages.map((pg) => pg.id));
  assert.deepEqual(ids, [clean]);
});
