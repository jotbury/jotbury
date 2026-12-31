// Gap 9 (2026-12-18): an invite to an address that already has an account shows up in that account's in-app
// notifications, with Accept and Decline. The owner: "if an new invite is received, a notification should appear on the
// existing user's logged-in page showing the invite with the option to accept or reject."
//
// Security properties under test:
//  - accept/decline by notification id are bound server-side to the signed-in account's email (case-insensitive);
//    another account's notification id, an invite id, or an unknown id all get the same 404 body;
//  - another account never sees the invite in its notifications;
//  - the anonymous preview stays non-enumerating (same keys for an existing account and a new address);
//  - a declined invite is dead for accept, register, preview, resend and GET /invites/:token/for-me;
//  - GET /invites/:token/for-me answers only match / no-match, never the invite email;
//  - the invite EMAIL to an existing account carries ?signin=1; the inviter's reply link stays plain;
//  - decline writes an invite.decline audit row; Members lists the invite as declined.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { decodeQuotedPrintable, startFakeSmtp, type FakeSmtpServer } from './fake-smtp.ts';
import { SUPER_CFG, auth, createPage, paragraph, registerActor, uniq, writeDoc, type Actor } from './guests-helpers.ts';

type App = ReturnType<typeof buildApp>;

const ENV_KEYS = [
  'MAIL_HOST',
  'MAIL_PORT',
  'MAIL_SECURE',
  'MAIL_INSECURE_TEST',
  'MAIL_USER',
  'MAIL_PASSWORD',
  'PUBLIC_BASE_URL',
  'JOTBURY_INSTANCE_ADMINS',
  'JOTBURY_GUESTS',
] as const;

let app: App;
let superC: pg.Client;
let smtp: FakeSmtpServer;
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env.JOTBURY_INSTANCE_ADMINS;
  delete process.env.JOTBURY_GUESTS;
  smtp = await startFakeSmtp();
  process.env.MAIL_HOST = smtp.host;
  process.env.MAIL_PORT = String(smtp.port);
  process.env.MAIL_SECURE = 'false';
  process.env.MAIL_INSECURE_TEST = 'true';
  process.env.MAIL_USER = 'jotbury-no-reply@example.com';
  process.env.MAIL_PASSWORD = 'smtp-secret-invite-notifications-test';
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.test';
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await app?.close();
  await smtp?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

interface InviteNotif {
  id: string;
  kind: 'workspace' | 'guest';
  workspaceName: string;
  role: string;
  pageTitle: string | null;
  inviter: { name: string };
  createdAt: string;
}

async function inviteNotifications(actor: Actor): Promise<InviteNotif[]> {
  const res = await app.inject({ method: 'GET', url: '/notifications', headers: auth(actor.token) });
  assert.equal(res.statusCode, 200, res.body);
  const body = JSON.parse(res.body) as { items: unknown[]; unreadCount: number; invites: InviteNotif[] };
  assert.ok(Array.isArray(body.invites), `invites array in ${res.body}`);
  return body.invites;
}

async function inviteWorkspace(owner: Actor, email: string, role = 'editor') {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email, role },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { id: string; token?: string; link?: string | null; invitePath?: string | null };
}

async function tokenOf(inviteId: string): Promise<string> {
  const { rows } = await superC.query<{ token: string }>(`SELECT token FROM invites WHERE id = $1`, [inviteId]);
  return rows[0].token;
}

async function notifRows(inviteId: string): Promise<number> {
  const { rows } = await superC.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM notifications WHERE invite_id = $1`,
    [inviteId],
  );
  return rows[0].n;
}

function post(url: string, actor: Actor | null) {
  return app.inject({ method: 'POST', url, headers: actor ? auth(actor.token) : {} });
}

test('an invite to an existing account creates one notification (not duplicated by resend); others never see it', async () => {
  const owner = await registerActor(app, 'n-owner');
  const invitee = await registerActor(app, 'n-invitee');
  const other = await registerActor(app, 'n-other');
  const newcomer = `n-new-${uniq()}@example.com`;

  const inv = await inviteWorkspace(owner, invitee.email.toUpperCase(), 'commenter');
  const fresh = await inviteWorkspace(owner, newcomer);
  assert.equal(await notifRows(inv.id), 1);
  assert.equal(await notifRows(fresh.id), 0, 'a new address has no account, so no notification');

  const list = await inviteNotifications(invitee);
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, 'workspace');
  assert.equal(list[0].role, 'commenter');
  assert.equal(list[0].inviter.name, owner.name);
  assert.equal(list[0].pageTitle, null);
  assert.ok(list[0].workspaceName.length > 0);
  assert.ok(!JSON.stringify(list).includes(await tokenOf(inv.id)), 'the token never reaches the client');

  const resend = await post(`/workspaces/${owner.workspaceId}/invites/${inv.id}/resend`, owner);
  assert.equal(resend.statusCode, 200, resend.body);
  assert.equal(await notifRows(inv.id), 1, 'resend keeps one live notification per invite');
  assert.equal((await inviteNotifications(invitee)).length, 1);

  assert.equal((await inviteNotifications(other)).length, 0, 'another account never sees the invite');
  assert.equal((await inviteNotifications(owner)).length, 0, 'the inviter does not get the invitee notification');
});

test('accept from the notification joins with the invited role and removes the notification', async () => {
  const owner = await registerActor(app, 'a-owner');
  const invitee = await registerActor(app, 'a-invitee');
  const inv = await inviteWorkspace(owner, invitee.email, 'viewer');
  const [n] = await inviteNotifications(invitee);

  const res = await post(`/notifications/${n.id}/accept`, invitee);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { kind: 'workspace', workspaceId: owner.workspaceId });
  const { rows } = await superC.query<{ role: string }>(
    `SELECT role::text AS role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
    [owner.workspaceId, invitee.userId],
  );
  assert.equal(rows[0]?.role, 'viewer');
  assert.equal(await notifRows(inv.id), 0, 'the notification is resolved on accept');
  assert.equal((await inviteNotifications(invitee)).length, 0);
  assert.equal((await post(`/notifications/${n.id}/accept`, invitee)).statusCode, 404, 'single use');
});

test('accepting through the email link (token) also resolves the notification', async () => {
  const owner = await registerActor(app, 'l-owner');
  const invitee = await registerActor(app, 'l-invitee');
  const inv = await inviteWorkspace(owner, invitee.email);
  const res = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token: await tokenOf(inv.id) },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await notifRows(inv.id), 0);
});

test('decline marks the invite declined, kills the token everywhere, audits it, and Members shows it declined', async () => {
  const owner = await registerActor(app, 'd-owner');
  const invitee = await registerActor(app, 'd-invitee');
  const inv = await inviteWorkspace(owner, invitee.email, 'editor');
  const token = await tokenOf(inv.id);
  const [n] = await inviteNotifications(invitee);

  const res = await post(`/notifications/${n.id}/decline`, invitee);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true });

  const { rows } = await superC.query<{ declined_at: Date | null; accepted_at: Date | null }>(
    `SELECT declined_at, accepted_at FROM invites WHERE id = $1`,
    [inv.id],
  );
  assert.ok(rows[0].declined_at, 'declined_at is set');
  assert.equal(rows[0].accepted_at, null);
  assert.equal(await notifRows(inv.id), 0, 'the notification is resolved on decline');

  const audit = await superC.query<{ actor_user_id: string; workspace_id: string; meta: Record<string, unknown> }>(
    `SELECT actor_user_id, workspace_id, meta FROM audit_log WHERE action = 'invite.decline' AND target_id = $1`,
    [inv.id],
  );
  assert.equal(audit.rowCount, 1, 'one invite.decline audit row');
  assert.equal(audit.rows[0].actor_user_id, invitee.userId);
  assert.equal(audit.rows[0].workspace_id, owner.workspaceId);
  assert.equal(audit.rows[0].meta.role, 'editor');
  assert.equal(audit.rows[0].meta.emailDomain, 'example.com');

  // Dead for every path.
  assert.equal((await post(`/notifications/${n.id}/decline`, invitee)).statusCode, 404);
  assert.equal((await post(`/notifications/${n.id}/accept`, invitee)).statusCode, 404);
  const accept = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(invitee.token), payload: { token } });
  assert.equal(accept.statusCode, 404, accept.body);
  const preview = await app.inject({ method: 'GET', url: `/invites/${token}/preview` });
  assert.equal(preview.statusCode, 404, preview.body);
  const forMe = await app.inject({ method: 'GET', url: `/invites/${token}/for-me`, headers: auth(invitee.token) });
  assert.equal(forMe.statusCode, 404, forMe.body);
  const register = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token, name: 'Someone', password: 'password123' },
  });
  assert.equal(register.statusCode, 404, register.body);
  const resend = await post(`/workspaces/${owner.workspaceId}/invites/${inv.id}/resend`, owner);
  assert.equal(resend.statusCode, 404, resend.body);
  const member = await superC.query(`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, [
    owner.workspaceId,
    invitee.userId,
  ]);
  assert.equal(member.rowCount, 0, 'declining never joins');

  // The inviter sees it as declined (not dropped), and with no usable link.
  const list = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/invites`, headers: auth(owner.token) })).body,
  ) as Array<{ id: string; status: string; link: string | null; invitePath: string | null }>;
  const row = list.find((r) => r.id === inv.id);
  assert.ok(row, 'the declined invite is still listed');
  assert.equal(row.status, 'declined');
  assert.equal(row.link, null);
  assert.equal(row.invitePath, null);
  const pending = await inviteWorkspace(owner, `d-pending-${uniq()}@example.com`);
  const list2 = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/invites`, headers: auth(owner.token) })).body,
  ) as Array<{ id: string; status: string }>;
  assert.equal(list2.find((r) => r.id === pending.id)?.status, 'pending');

  // Revoking a declined invite still works (the inviter can clear it).
  const revoke = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/invites/${inv.id}`,
    headers: auth(owner.token),
  });
  assert.equal(revoke.statusCode, 200, revoke.body);
});

test('cross-account: B can neither accept nor decline A\'s invite by notification id, invite id or token', async () => {
  const owner = await registerActor(app, 'x-owner');
  const alice = await registerActor(app, 'x-alice');
  const bob = await registerActor(app, 'x-bob');
  const inv = await inviteWorkspace(owner, alice.email);
  const token = await tokenOf(inv.id);
  const [n] = await inviteNotifications(alice);

  const unknown = await post(`/notifications/00000000-0000-4000-8000-000000000000/accept`, bob);
  assert.equal(unknown.statusCode, 404);
  for (const id of [n.id, inv.id, 'not-a-uuid']) {
    for (const action of ['accept', 'decline']) {
      const res = await post(`/notifications/${encodeURIComponent(id)}/${action}`, bob);
      assert.equal(res.statusCode, 404, `${action} ${id}: ${res.body}`);
      assert.equal(res.body, unknown.body, 'indistinguishable from a non-existent id');
    }
  }
  // Alice's own invite id is not a notification id either.
  assert.equal((await post(`/notifications/${inv.id}/accept`, alice)).statusCode, 404);
  // Token paths bind the account email too.
  const viaToken = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(bob.token), payload: { token } });
  assert.equal(viaToken.statusCode, 404, viaToken.body);
  const forMeBob = await app.inject({ method: 'GET', url: `/invites/${token}/for-me`, headers: auth(bob.token) });
  assert.equal(forMeBob.statusCode, 200, forMeBob.body);
  assert.deepEqual(JSON.parse(forMeBob.body), { match: false });
  assert.ok(!forMeBob.body.includes(alice.email), 'for-me never echoes the invite email');

  // Signed out: 401 on every new route.
  assert.equal((await post(`/notifications/${n.id}/accept`, null)).statusCode, 401);
  assert.equal((await post(`/notifications/${n.id}/decline`, null)).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: `/invites/${token}/for-me` })).statusCode, 401);

  // Nothing happened to Alice's invite.
  const { rows } = await superC.query<{ accepted_at: Date | null; declined_at: Date | null }>(
    `SELECT accepted_at, declined_at FROM invites WHERE id = $1`,
    [inv.id],
  );
  assert.equal(rows[0].accepted_at, null);
  assert.equal(rows[0].declined_at, null);
  assert.equal((await inviteNotifications(alice)).length, 1);
  assert.equal((await inviteNotifications(bob)).length, 0);
});

test('GET /invites/:token/for-me answers match for the invited account (case-insensitive) and 404 for a bad token', async () => {
  const owner = await registerActor(app, 'f-owner');
  const invitee = await registerActor(app, 'f-invitee');
  const inv = await inviteWorkspace(owner, invitee.email.toUpperCase());
  const token = await tokenOf(inv.id);
  const res = await app.inject({ method: 'GET', url: `/invites/${token}/for-me`, headers: auth(invitee.token) });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { match: true });
  for (const bad of ['short', 'x'.repeat(100), `${token}nope`]) {
    const r = await app.inject({ method: 'GET', url: `/invites/${bad}/for-me`, headers: auth(invitee.token) });
    assert.equal(r.statusCode, 404, `${bad}: ${r.body}`);
  }
});

test('the anonymous preview is identical in shape for an existing account and a new address', async () => {
  const owner = await registerActor(app, 'p-owner');
  const invitee = await registerActor(app, 'p-invitee');
  const known = await inviteWorkspace(owner, invitee.email);
  const fresh = await inviteWorkspace(owner, `p-new-${uniq()}@example.com`);
  const a = await app.inject({ method: 'GET', url: `/invites/${await tokenOf(known.id)}/preview` });
  const b = await app.inject({ method: 'GET', url: `/invites/${await tokenOf(fresh.id)}/preview` });
  assert.equal(a.statusCode, 200);
  assert.equal(b.statusCode, 200);
  const ka = Object.keys(JSON.parse(a.body)).sort();
  const kb = Object.keys(JSON.parse(b.body)).sort();
  assert.deepEqual(ka, kb);
  assert.deepEqual(ka, ['expiresAt', 'kind', 'maskedEmail', 'name', 'role', 'workspaceName']);
  const strip = (s: string) => {
    const o = JSON.parse(s) as Record<string, unknown>;
    delete o.maskedEmail;
    delete o.expiresAt;
    return o;
  };
  assert.deepEqual(strip(a.body), strip(b.body));
});

test('the invite email to an existing account carries ?signin=1; a new address does not, and the inviter gets no link', async () => {
  const owner = await registerActor(app, 'm-owner');
  const invitee = await registerActor(app, 'm-invitee');
  const newcomer = `m-new-${uniq()}@example.com`;
  const start = smtp.messages.length;
  const known = await inviteWorkspace(owner, invitee.email);
  await inviteWorkspace(owner, newcomer);
  const token = await tokenOf(known.id);

  const mailTo = (addr: string) => smtp.messages.slice(start).find((m) => m.rcptTo.includes(addr.toLowerCase()));
  const knownMail = mailTo(invitee.email);
  const freshMail = mailTo(newcomer);
  assert.ok(knownMail && freshMail, 'both invites were mailed');
  const knownBody = decodeQuotedPrintable(knownMail.body);
  assert.ok(knownBody.includes(`/invite/${token}?signin=1`), 'existing account: the mailed link carries the hint');
  assert.ok(!decodeQuotedPrintable(freshMail.body).includes('signin=1'), 'new address: no hint');
  // An ordinary inviter gets no link at all, for any address (review of gap 9).
  assert.equal(known.link, null, 'the inviter gets no link');
  assert.equal(known.invitePath, null);

  // The resend mail carries it too.
  const before2 = smtp.messages.length;
  await post(`/workspaces/${owner.workspaceId}/invites/${known.id}/resend`, owner);
  const resent = smtp.messages.slice(before2).find((m) => m.rcptTo.includes(invitee.email.toLowerCase()));
  assert.ok(resent && decodeQuotedPrintable(resent.body).includes('?signin=1'));
});

test('revoked and expired invites drop out of the notifications', async () => {
  const owner = await registerActor(app, 'r-owner');
  const invitee = await registerActor(app, 'r-invitee');
  // Two workspaces: a second invite to the same workspace reuses the live one (review of gap 9).
  const owner2 = await registerActor(app, 'r-owner2');
  const revoked = await inviteWorkspace(owner, invitee.email);
  const expired = await inviteWorkspace(owner2, invitee.email, 'viewer');
  assert.equal((await inviteNotifications(invitee)).length, 2);

  const del = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/invites/${revoked.id}`,
    headers: auth(owner.token),
  });
  assert.equal(del.statusCode, 200, del.body);
  assert.equal(await notifRows(revoked.id), 0, 'revoke removes the notification');

  await superC.query(`UPDATE invites SET expires_at = now() - interval '1 minute' WHERE id = $1`, [expired.id]);
  assert.equal((await inviteNotifications(invitee)).length, 0, 'an expired invite is no longer shown');
  const [{ id: expiredNotifId }] = (
    await superC.query<{ id: string }>(`SELECT id FROM notifications WHERE invite_id = $1`, [expired.id])
  ).rows;
  assert.equal((await post(`/notifications/${expiredNotifId}/accept`, invitee)).statusCode, 404);
  assert.equal((await post(`/notifications/${expiredNotifId}/decline`, invitee)).statusCode, 404);
});

test('a disabled account gets no notification and the legacy route also notifies', async () => {
  const owner = await registerActor(app, 'g-owner');
  const invitee = await registerActor(app, 'g-invitee');
  const legacy = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, email: invitee.email, role: 'viewer' },
  });
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.equal((await inviteNotifications(invitee)).length, 1);

  const disabled = await registerActor(app, 'g-disabled');
  await superC.query(`UPDATE users SET disabled_at = now() WHERE id = $1`, [disabled.userId]);
  const inv = await inviteWorkspace(owner, disabled.email);
  assert.equal(await notifRows(inv.id), 0);
});

test('the notification table itself stays page-bound for ordinary reads (invite rows are never listed as items)', async () => {
  const owner = await registerActor(app, 'i-owner');
  const invitee = await registerActor(app, 'i-invitee');
  await inviteWorkspace(owner, invitee.email);
  const res = await app.inject({ method: 'GET', url: '/notifications', headers: auth(invitee.token) });
  const body = JSON.parse(res.body) as { items: unknown[]; unreadCount: number; invites: unknown[] };
  assert.equal(body.items.length, 0);
  assert.equal(body.unreadCount, 0);
  assert.equal(body.invites.length, 1);
  // Mark-all-read does not touch invite rows (they resolve only by accept, decline, revoke or expiry).
  const read = await app.inject({ method: 'POST', url: '/notifications/read', headers: auth(invitee.token), payload: { all: true } });
  assert.equal(read.statusCode, 200);
  assert.equal(JSON.parse(read.body).updated, 0);
});

test('guests on: a guest page invite to an existing account is a notification; accept opens the page, decline kills it', async () => {
  process.env.JOTBURY_GUESTS = '1';
  try {
    const owner = await registerActor(app, 'gp-owner');
    const guest = await registerActor(app, 'gp-guest');
    const pageA = await createPage(app, owner, 'Guest page A', { visibility: 'workspace' });
    const pageB = await createPage(app, owner, 'Guest page B', { visibility: 'workspace' });
    await writeDoc(app, owner, pageA, paragraph('a'));
    await writeDoc(app, owner, pageB, paragraph('b'));
    for (const pageId of [pageA, pageB]) {
      const r = await app.inject({
        method: 'POST',
        url: `/pages/${pageId}/guests`,
        headers: auth(owner.token),
        payload: { email: guest.email, role: 'commenter' },
      });
      assert.equal(r.statusCode, 200, r.body);
    }
    const list = await inviteNotifications(guest);
    assert.equal(list.length, 2);
    const a = list.find((n) => n.pageTitle === 'Guest page A');
    const b = list.find((n) => n.pageTitle === 'Guest page B');
    assert.ok(a && b);
    assert.equal(a.kind, 'guest');
    assert.equal(a.role, 'commenter');

    // Another account cannot use them.
    const other = await registerActor(app, 'gp-other');
    assert.equal((await post(`/notifications/${a.id}/accept`, other)).statusCode, 404);
    assert.equal((await post(`/notifications/${a.id}/decline`, other)).statusCode, 404);

    const acc = await post(`/notifications/${a.id}/accept`, guest);
    assert.equal(acc.statusCode, 200, acc.body);
    assert.deepEqual(JSON.parse(acc.body), { kind: 'guest', pageId: pageA });

    const dec = await post(`/notifications/${b.id}/decline`, guest);
    assert.equal(dec.statusCode, 200, dec.body);
    const { rows } = await superC.query<{ token: string; declined_at: Date | null }>(
      `SELECT token, declined_at FROM invites WHERE page_id = $1 AND kind = 'guest'`,
      [pageB],
    );
    assert.ok(rows[0].declined_at);
    const accept = await app.inject({
      method: 'POST',
      url: '/guest-invites/accept',
      headers: auth(guest.token),
      payload: { token: rows[0].token },
    });
    assert.equal(accept.statusCode, 404, 'a declined guest invite cannot be accepted');
    const audit = await superC.query(`SELECT 1 FROM audit_log WHERE action = 'invite.decline' AND actor_user_id = $1`, [
      guest.userId,
    ]);
    assert.equal(audit.rowCount, 1);
    assert.equal((await inviteNotifications(guest)).length, 0);
    // The page's pending guest invites no longer list the declined one (and it stops counting against the cap).
    const access = await app.inject({ method: 'GET', url: `/pages/${pageB}/access`, headers: auth(owner.token) });
    assert.equal(access.statusCode, 200, access.body);
    assert.deepEqual((JSON.parse(access.body) as { pendingGuestInvites: unknown[] }).pendingGuestInvites, []);

    // A re-invite after a decline works again (a fresh invite).
    const again = await app.inject({
      method: 'POST',
      url: `/pages/${pageB}/guests`,
      headers: auth(owner.token),
      payload: { email: guest.email, role: 'viewer' },
    });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal((await inviteNotifications(guest)).length, 1);

    // Guests off: the guest notification is hidden and cannot be used.
    delete process.env.JOTBURY_GUESTS;
    assert.equal((await inviteNotifications(guest)).length, 0);
    const [{ id: hidden }] = (
      await superC.query<{ id: string }>(
        `SELECT n.id FROM notifications n JOIN invites i ON i.id = n.invite_id WHERE i.page_id = $1`,
        [pageB],
      )
    ).rows;
    assert.equal((await post(`/notifications/${hidden}/accept`, guest)).statusCode, 404);
    assert.equal((await post(`/notifications/${hidden}/decline`, guest)).statusCode, 404);
  } finally {
    delete process.env.JOTBURY_GUESTS;
  }
});

test('the new routes are rate limited like the invite preview', async () => {
  const limited = buildApp({ rateLimitMax: 10_000 });
  await limited.ready();
  try {
    const user = await registerActor(limited as App, 'rl-user');
    let saw429 = false;
    for (let i = 0; i < 40 && !saw429; i++) {
      const r = await limited.inject({ method: 'GET', url: '/invites/abcdefgh123/for-me', headers: auth(user.token) });
      if (r.statusCode === 429) saw429 = true;
    }
    assert.ok(saw429, 'for-me is capped');
    for (const action of ['accept', 'decline']) {
      let hit = false;
      for (let i = 0; i < 40 && !hit; i++) {
        const r = await limited.inject({
          method: 'POST',
          url: `/notifications/00000000-0000-4000-8000-000000000000/${action}`,
          headers: auth(user.token),
        });
        if (r.statusCode === 429) hit = true;
      }
      assert.ok(hit, `${action} is capped`);
    }
  } finally {
    await limited.close();
  }
});

// Review 2: accept and decline of ONE invite raced against each other. Exactly one wins; the other answers 404 (or 409),
// and the invite and membership agree with the winner.
type RaceOutcome = 'accepted' | 'declined';

async function inviteState(inviteId: string, workspaceId: string | null, userId: string, pageId?: string) {
  const inv = await superC.query<{ accepted_at: Date | null; declined_at: Date | null }>(
    `SELECT accepted_at, declined_at FROM invites WHERE id = $1`,
    [inviteId],
  );
  const member = pageId
    ? await superC.query(`SELECT 1 FROM page_permissions WHERE page_id = $1 AND user_id = $2`, [pageId, userId])
    : await superC.query(`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, [workspaceId, userId]);
  return { accepted: inv.rows[0].accepted_at !== null, declined: inv.rows[0].declined_at !== null, member: member.rowCount === 1 };
}

function assertOneWinner(label: string, accept: { statusCode: number; body: string }, decline: { statusCode: number; body: string }): RaceOutcome {
  const codes = [accept.statusCode, decline.statusCode];
  assert.equal(codes.filter((c) => c === 200).length, 1, `${label}: exactly one 200, got ${codes} ${accept.body} ${decline.body}`);
  const loser = accept.statusCode === 200 ? decline.statusCode : accept.statusCode;
  assert.ok(loser === 404 || loser === 409, `${label}: the loser gets 404 or 409, got ${loser}`);
  return accept.statusCode === 200 ? 'accepted' : 'declined';
}

function assertConsistent(label: string, won: RaceOutcome, s: { accepted: boolean; declined: boolean; member: boolean }) {
  assert.deepEqual(s, { accepted: won === 'accepted', declined: won === 'declined', member: won === 'accepted' }, label);
}

test('review 2: accept and decline of one workspace invite, raced, leave exactly one outcome', async () => {
  const owner = await registerActor(app, 'race-owner');
  for (let i = 0; i < 8; i++) {
    const invitee = await registerActor(app, `race-${i}`);
    const inv = await inviteWorkspace(owner, invitee.email);
    const [n] = await inviteNotifications(invitee);
    // Even rounds race the notification's accept, odd rounds the email link (/invites/accept by token).
    const acceptCall =
      i % 2 === 0
        ? post(`/notifications/${n.id}/accept`, invitee)
        : app.inject({ method: 'POST', url: '/invites/accept', headers: auth(invitee.token), payload: { token: await tokenOf(inv.id) } });
    const [acc, dec] = await Promise.all([acceptCall, post(`/notifications/${n.id}/decline`, invitee)]);
    // Both orders happen in practice (about half each, 2026-12-18); no assertion on which, so the test cannot flake.
    const won = assertOneWinner(`round ${i}`, acc, dec);
    assertConsistent(`round ${i}`, won, await inviteState(inv.id, owner.workspaceId, invitee.userId));
    assert.equal(await notifRows(inv.id), 0, 'the notification is resolved either way');
  }
});

test('review 2: accept and decline of one guest page invite, raced, leave exactly one outcome', async () => {
  process.env.JOTBURY_GUESTS = '1';
  try {
    const owner = await registerActor(app, 'grace-owner');
    for (let i = 0; i < 6; i++) {
      const guest = await registerActor(app, `grace-${i}`);
      const pageId = await createPage(app, owner, `Race page ${i}`, { visibility: 'workspace' });
      await writeDoc(app, owner, pageId, paragraph('r'));
      const r = await app.inject({
        method: 'POST',
        url: `/pages/${pageId}/guests`,
        headers: auth(owner.token),
        payload: { email: guest.email, role: 'viewer' },
      });
      assert.equal(r.statusCode, 200, r.body);
      const [n] = await inviteNotifications(guest);
      const { rows } = await superC.query<{ id: string; token: string }>(`SELECT id, token FROM invites WHERE page_id = $1 AND kind = 'guest'`, [pageId]);
      const acceptCall =
        i % 2 === 0
          ? post(`/notifications/${n.id}/accept`, guest)
          : app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(guest.token), payload: { token: rows[0].token } });
      const [acc, dec] = await Promise.all([acceptCall, post(`/notifications/${n.id}/decline`, guest)]);
      const won = assertOneWinner(`guest round ${i}`, acc, dec);
      assertConsistent(`guest round ${i}`, won, await inviteState(rows[0].id, owner.workspaceId, guest.userId, pageId));
      assert.equal(await notifRows(rows[0].id), 0);
    }
  } finally {
    delete process.env.JOTBURY_GUESTS;
  }
});
