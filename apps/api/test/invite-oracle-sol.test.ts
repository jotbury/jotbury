// review of gap 9 (2026-12-18). The owner's gap 9 requirement: "Nothing must reveal whether an email has an
// account to anyone who is not that user."
//
//  1. An ordinary (non-instance-admin) inviter gets byte-identical replies for an address with an account and one
//     without, on every response it receives: create (both routes), resend, list, and the instance-admin-address check.
//     The link is always withheld from an ordinary inviter; an instance admin keeps it (gap N-3).
//  2. Invite notifications cannot be used to flood an account: one live invite per (workspace, address, kind) is
//     reused instead of duplicated, and an account holds at most 20 live invite notifications (beyond that the invite
//     and its email still go out, with the same reply, but no notification row is written).
//  3. A guest-only account (a member nowhere) can list its invite notifications and accept or decline them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { startFakeSmtp, type FakeSmtpServer } from './fake-smtp.ts';
import {
  SUPER_CFG,
  acceptPendingGuestInvite,
  auth,
  createPage,
  paragraph,
  registerActor,
  uniq,
  writeDoc,
  type Actor,
} from './guests-helpers.ts';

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
  process.env.MAIL_PASSWORD = 'smtp-secret-invite-oracle-test';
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

/** A reply with the per-invite values (ids, timestamps, the address the inviter typed) blanked out. */
function normalize(body: string, email: string): unknown {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (['id', 'workspaceId', 'createdAt', 'expiresAt', 'createdBy'].includes(k)) out[k] = '<x>';
        else if (k === 'email') out[k] = val === email ? '<email>' : val;
        else out[k] = strip(val);
      }
      return out;
    }
    return v;
  };
  return strip(JSON.parse(body));
}

function post(url: string, actor: Actor, payload?: unknown) {
  return app.inject({ method: 'POST', url, headers: auth(actor.token), ...(payload ? { payload } : {}) });
}

async function notifRowsFor(userId: string): Promise<number> {
  const { rows } = await superC.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND kind = 'invite'`,
    [userId],
  );
  return rows[0].n;
}

test('Sol F1: an ordinary inviter gets identical replies for an address with an account and one without', async () => {
  const owner = await registerActor(app, 'o-owner');
  const existing = await registerActor(app, 'o-existing');
  const fresh = `o-new-${uniq()}@example.com`;

  // Create (workspace route).
  const a = await post(`/workspaces/${owner.workspaceId}/invites`, owner, { email: existing.email, role: 'editor' });
  const b = await post(`/workspaces/${owner.workspaceId}/invites`, owner, { email: fresh, role: 'editor' });
  assert.equal(a.statusCode, 200, a.body);
  assert.equal(b.statusCode, b.statusCode);
  assert.deepEqual(normalize(a.body, existing.email), normalize(b.body, fresh));
  const ja = JSON.parse(a.body) as { id: string; link: unknown; invitePath: unknown; linkWithheld: boolean };
  const jb = JSON.parse(b.body) as { id: string };
  assert.equal(ja.linkWithheld, true, 'the link is withheld for every address');
  assert.equal(ja.link, null);
  assert.equal(ja.invitePath, null);
  assert.ok(!('token' in ja));

  // Create (legacy route), on another workspace so no reuse muddles it.
  const owner2 = await registerActor(app, 'o-owner2');
  const la = await post('/invites', owner2, { workspaceId: owner2.workspaceId, email: existing.email, role: 'viewer' });
  const lb = await post('/invites', owner2, { workspaceId: owner2.workspaceId, email: fresh, role: 'viewer' });
  assert.equal(la.statusCode, 200, la.body);
  assert.equal(lb.statusCode, 200, lb.body);
  assert.deepEqual(normalize(la.body, existing.email), normalize(lb.body, fresh));

  // Resend.
  const ra = await post(`/workspaces/${owner.workspaceId}/invites/${ja.id}/resend`, owner);
  const rb = await post(`/workspaces/${owner.workspaceId}/invites/${jb.id}/resend`, owner);
  assert.equal(ra.statusCode, 200, ra.body);
  assert.equal(ra.body, rb.body);

  // List.
  const list = JSON.parse(
    (await app.inject({ method: 'GET', url: `/workspaces/${owner.workspaceId}/invites`, headers: auth(owner.token) })).body,
  ) as Array<{ email: string }>;
  const rowA = list.find((r) => r.email === existing.email.toLowerCase());
  const rowB = list.find((r) => r.email === fresh);
  assert.ok(rowA && rowB);
  assert.deepEqual(
    normalize(JSON.stringify(rowA), existing.email.toLowerCase()),
    normalize(JSON.stringify(rowB), fresh),
  );
});

test('Sol F1: an instance-admin address answers the same to an ordinary inviter with or without an account', async () => {
  const owner = await registerActor(app, 'ia-owner');
  const adminWithAccount = await registerActor(app, 'ia-admin');
  const adminNoAccount = `ia-none-${uniq()}@example.com`;
  process.env.JOTBURY_INSTANCE_ADMINS = `${adminWithAccount.email},${adminNoAccount}`;
  try {
    const a = await post(`/workspaces/${owner.workspaceId}/invites`, owner, { email: adminWithAccount.email, role: 'editor' });
    const b = await post(`/workspaces/${owner.workspaceId}/invites`, owner, { email: adminNoAccount, role: 'editor' });
    assert.equal(a.statusCode, b.statusCode, `${a.body} vs ${b.body}`);
    assert.equal(a.body, b.body);
  } finally {
    delete process.env.JOTBURY_INSTANCE_ADMINS;
  }
});

test('Sol F2a: re-inviting the same address to the same workspace reuses the live invite', async () => {
  const owner = await registerActor(app, 'r-owner');
  const invitee = await registerActor(app, 'r-invitee');
  const first = JSON.parse((await post(`/workspaces/${owner.workspaceId}/invites`, owner, { email: invitee.email, role: 'viewer' })).body) as { id: string };
  const second = await post(`/workspaces/${owner.workspaceId}/invites`, owner, { email: invitee.email.toUpperCase(), role: 'commenter', name: 'Named Later' });
  assert.equal(second.statusCode, 200, second.body);
  const legacy = await post('/invites', owner, { workspaceId: owner.workspaceId, email: invitee.email, role: 'commenter' });
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.equal((JSON.parse(second.body) as { id: string }).id, first.id, 'the same invite is reused');
  assert.equal((JSON.parse(legacy.body) as { id: string }).id, first.id);
  const { rows } = await superC.query<{ n: number; role: string; name: string }>(
    `SELECT count(*)::int AS n, max(role::text) AS role, max(name) AS name FROM invites
      WHERE workspace_id = $1 AND lower(email) = lower($2) AND accepted_at IS NULL`,
    [owner.workspaceId, invitee.email],
  );
  assert.equal(rows[0].n, 1, 'one live invite per (workspace, address, kind)');
  assert.equal(rows[0].role, 'commenter', 'the reused invite takes the new role');
  assert.equal(rows[0].name, 'Named Later', 'a new name replaces the old one; a later invite without one keeps it');
  assert.equal(await notifRowsFor(invitee.userId), 1, 'and one notification');

  // A declined invite is dead, so a new invite is a fresh row (the decliner can be asked again, once per workspace).
  const n = JSON.parse((await app.inject({ method: 'GET', url: '/notifications', headers: auth(invitee.token) })).body) as {
    invites: Array<{ id: string }>;
  };
  assert.equal((await post(`/notifications/${n.invites[0].id}/decline`, invitee)).statusCode, 200);
  const third = JSON.parse((await post(`/workspaces/${owner.workspaceId}/invites`, owner, { email: invitee.email, role: 'viewer' })).body) as { id: string };
  assert.notEqual(third.id, first.id);
});

test('Sol F2b: an account holds at most 20 live invite notifications; beyond that the reply is unchanged', async () => {
  const victim = await registerActor(app, 'cap-victim');
  const replies: unknown[] = [];
  for (let i = 0; i < 21; i += 1) {
    const owner = await registerActor(app, `cap-o${i}`);
    const res = await post(`/workspaces/${owner.workspaceId}/invites`, owner, { email: victim.email, role: 'editor' });
    assert.equal(res.statusCode, 200, res.body);
    replies.push(normalize(res.body, victim.email));
  }
  assert.equal(await notifRowsFor(victim.userId), 20, 'the 21st invite writes no notification');
  assert.deepEqual(replies[20], replies[19], 'the inviter cannot tell whether a notification was written');
  const { rows } = await superC.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM invites WHERE lower(email) = lower($1) AND accepted_at IS NULL`,
    [victim.email],
  );
  assert.equal(rows[0].n, 21, 'the invite itself is still created');

  // Resolving one frees a slot for the next invite.
  const n = JSON.parse((await app.inject({ method: 'GET', url: '/notifications', headers: auth(victim.token) })).body) as {
    invites: Array<{ id: string }>;
  };
  assert.equal(n.invites.length, 20);
  assert.equal((await post(`/notifications/${n.invites[0].id}/decline`, victim)).statusCode, 200);
  const extra = await registerActor(app, 'cap-extra');
  assert.equal((await post(`/workspaces/${extra.workspaceId}/invites`, extra, { email: victim.email, role: 'editor' })).statusCode, 200);
  assert.equal(await notifRowsFor(victim.userId), 20);
});

test('Sol F3: a guest-only account can list, accept and decline its invite notifications', async () => {
  process.env.JOTBURY_GUESTS = '1';
  try {
    const owner = await registerActor(app, 'go-owner');
    const guest = await registerActor(app, 'go-guest');
    const pages: string[] = [];
    for (const title of ['Guest page one', 'Guest page two', 'Guest page three']) {
      const id = await createPage(app, owner, title);
      await writeDoc(app, owner, id, paragraph(title));
      pages.push(id);
    }
    // Make `guest` guest-only: a member nowhere (drop its own workspace membership), a guest on page one.
    await superC.query(`DELETE FROM workspace_members WHERE user_id = $1`, [guest.userId]);
    assert.equal((await post(`/pages/${pages[0]}/guests`, owner, { email: guest.email, role: 'viewer' })).statusCode, 200);
    const first = await acceptPendingGuestInvite(app, guest, pages[0]);
    assert.equal(first.statusCode, 200, first.body);
    for (const pageId of pages.slice(1)) {
      const res = await post(`/pages/${pageId}/guests`, owner, { email: guest.email, role: 'viewer' });
      assert.equal(res.statusCode, 200, res.body);
    }
    const listRes = await app.inject({ method: 'GET', url: '/notifications', headers: auth(guest.token) });
    assert.equal(listRes.statusCode, 200, listRes.body);
    const invites = (JSON.parse(listRes.body) as { invites: Array<{ id: string; pageTitle: string | null }> }).invites;
    assert.equal(invites.length, 2);
    const acc = await post(`/notifications/${invites[0].id}/accept`, guest);
    assert.equal(acc.statusCode, 200, acc.body);
    const dec = await post(`/notifications/${invites[1].id}/decline`, guest);
    assert.equal(dec.statusCode, 200, dec.body);
    const after = JSON.parse((await app.inject({ method: 'GET', url: '/notifications', headers: auth(guest.token) })).body) as {
      invites: unknown[];
    };
    assert.equal(after.invites.length, 0);
    // Another account's id is still a plain 404 for a guest-only caller.
    assert.equal((await post(`/notifications/${invites[1].id}/accept`, guest)).statusCode, 404);
  } finally {
    delete process.env.JOTBURY_GUESTS;
  }
});
