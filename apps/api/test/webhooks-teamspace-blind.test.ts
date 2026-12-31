// Jotbury — teamspace-blind webhook edits (pen test tier 2, 2026-12-18, security test of 2026-12-18, item 1).
//
// enqueue_webhook_deliveries delivers a teamspace page's events when the webhook's CREATOR is a member of that teamspace.
// So an admin outside teamspace T who could change the url, the events or switch on an unfiltered webhook that a member
// of T created would receive T's page, comment and row event ids. Rule (updateWebhook): a caller who is not the creator,
// while the creator (still a workspace member) is in at least one teamspace of the workspace the caller is not in, is
// "blind": it may only send exactly { enabled: false }, and may still delete the webhook. Same refusal for one hidden
// teamspace or several, and it names none of them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';
import { SUPER_CFG } from './guests-helpers.ts';
import { ensureRls } from './helpers/rls.ts';

type App = ReturnType<typeof buildApp>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

const ENV_KEYS = ['WEBHOOK_SECRET_KEY', 'WEBHOOK_ALLOW_HTTP', 'WEBHOOK_ALLOW_LOOPBACK_FOR_TEST'] as const;
const saved: Record<string, string | undefined> = {};
let app: App;
let superC: pg.Client;
const createdHooks: string[] = [];

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const parse = (body: string): Json => JSON.parse(body) as Json;

before(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  process.env.WEBHOOK_ALLOW_HTTP = '1';
  process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = '1';
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await ensureRls(superC); // webhook_creator_teamspace_hidden lives in rls.sql
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (createdHooks.length > 0) await superC.query('DELETE FROM webhooks WHERE id = ANY($1::text[])', [createdHooks]);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `whts-${label}-${uniq}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: label } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = parse(reg.body);
  const ws = parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body);
  return { userId: body.user.id, email, jwt: body.accessToken, workspaceId: ws[0].id };
}

/** Invites `invitee` into `inviter`'s workspace with `role`; afterwards the invitee acts in that workspace. */
async function join(inviter: Actor, invitee: Actor, role: 'admin' | 'owner' | 'editor'): Promise<Actor> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId: inviter.workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(invitee.jwt), payload: { token: await mailedInviteToken(inv) } });
  assert.equal(acc.statusCode, 200, acc.body);
  return { ...invitee, workspaceId: inviter.workspaceId };
}

async function call(actor: Actor, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const res = await app.inject({ method, url, headers: auth(actor.jwt), ...(payload === undefined ? {} : { payload: payload as Json }) });
  return { status: res.statusCode, body: res.body ? parse(res.body) : ({} as Json) };
}

async function teamspace(owner: Actor, members: Actor[] = []): Promise<{ id: string; name: string }> {
  const name = `Hidden-${crypto.randomUUID().slice(0, 8)}`;
  const ts = await call(owner, 'POST', `/workspaces/${owner.workspaceId}/teamspaces`, { name });
  assert.equal(ts.status, 200, JSON.stringify(ts.body));
  for (const m of members) {
    const add = await call(owner, 'POST', `/teamspaces/${ts.body.id}/members`, { userId: m.userId, role: 'editor' });
    assert.equal(add.status, 200, JSON.stringify(add.body));
  }
  return { id: ts.body.id as string, name };
}

/** An UNFILTERED webhook (no databaseIds), so only the teamspace rule can make a caller blind. */
async function hook(creator: Actor): Promise<string> {
  const res = await call(creator, 'POST', `/workspaces/${creator.workspaceId}/webhooks`, {
    url: 'http://127.0.0.1:8080/hook',
    events: ['page.create', 'comment.create', 'row.created'],
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  createdHooks.push(res.body.id);
  assert.deepEqual(res.body.databaseIds, [], 'precondition: no database filter');
  return res.body.id as string;
}

async function stored(id: string) {
  const r = await superC.query<{ url: string; events: string[]; enabled: boolean; created_by: string }>(
    'SELECT url, events, enabled, created_by FROM webhooks WHERE id = $1',
    [id],
  );
  return r.rows[0];
}

const REDIRECTS: Json[] = [
  { url: 'http://127.0.0.1:8082/attacker' },
  { events: ['page.create'] },
  { enabled: true },
  { enabled: false, url: 'http://127.0.0.1:8082/attacker' },
  { enabled: false, events: ['page.create'] },
  { databaseIds: [] },
];

/** Every change but exactly { enabled: false } is refused and leaves the row unchanged; returns one refusal body. */
async function assertBlind(caller: Actor, id: string): Promise<Json> {
  // Start disabled so enabled:true is a real change.
  await superC.query('UPDATE webhooks SET enabled = false WHERE id = $1', [id]);
  const before = await stored(id);
  let body: Json = {};
  for (const patch of REDIRECTS) {
    const refused = await call(caller, 'PATCH', `/webhooks/${id}`, patch);
    assert.equal(refused.status, 400, `${JSON.stringify(patch)}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, 'invalid input');
    assert.match(refused.body.issues?.[0]?.message ?? '', /you may disable it/);
    assert.deepEqual(await stored(id), before, `${JSON.stringify(patch)} left the webhook unchanged`);
    body = refused.body;
  }
  // Refused before the url is checked (and resolved): a url the SSRF guard would refuse gets the same answer.
  const early = await call(caller, 'PATCH', `/webhooks/${id}`, { url: 'http://127.0.0.1:9/attacker' });
  assert.deepEqual(early, { status: 400, body }, 'same refusal before url validation');
  // Exactly { enabled: false } is allowed.
  await superC.query('UPDATE webhooks SET enabled = true WHERE id = $1', [id]);
  const off = await call(caller, 'PATCH', `/webhooks/${id}`, { enabled: false });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal((await stored(id)).enabled, false);
  return body;
}

async function assertNotBlind(caller: Actor, id: string): Promise<void> {
  const res = await call(caller, 'PATCH', `/webhooks/${id}`, { url: 'http://127.0.0.1:8083/mine', events: ['page.create'], enabled: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = await stored(id);
  assert.equal(row.url, 'http://127.0.0.1:8083/mine');
  assert.equal(row.enabled, true);
}

test('an admin outside the creator\'s teamspace may only disable or delete an unfiltered webhook; the refusal names no teamspace', async () => {
  const owner = await registerActor('owner');
  const admin = await join(owner, await registerActor('admin'), 'admin');
  const t = await teamspace(owner);
  const id = await hook(owner);

  const body = await assertBlind(admin, id);
  const text = JSON.stringify(body);
  assert.ok(!text.includes(t.id) && !text.includes(t.name), `refusal names no teamspace: ${text}`);

  // Delete stays allowed.
  const del = await call(admin, 'DELETE', `/webhooks/${id}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(await stored(id), undefined);
});

test('the creator may change its own webhook whatever teamspaces others are in', async () => {
  const owner = await registerActor('owner2');
  const admin = await join(owner, await registerActor('creator2'), 'admin');
  await teamspace(admin); // the creator's own teamspace
  await teamspace(owner); // a teamspace the creator is NOT in (the creator is the caller: not blind)
  const id = await hook(admin);
  await assertNotBlind(admin, id);
});

test('a caller in every one of the creator\'s teamspaces is not blind; in some but not all it is, with the same refusal as for one', async () => {
  const owner = await registerActor('owner3');
  const admin = await join(owner, await registerActor('admin3'), 'admin');
  const one = await teamspace(owner);
  const two = await teamspace(owner);
  const id = await hook(owner);

  const both = await assertBlind(admin, id); // in neither of two
  assert.equal((await call(owner, 'POST', `/teamspaces/${one.id}/members`, { userId: admin.userId, role: 'editor' })).status, 200);
  const some = await assertBlind(admin, id); // in one of two
  assert.deepEqual(some, both, 'the same refusal whether one or several teamspaces are hidden');
  assert.ok(!JSON.stringify(some).includes(two.id), 'names no teamspace');

  assert.equal((await call(owner, 'POST', `/teamspaces/${two.id}/members`, { userId: admin.userId, role: 'viewer' })).status, 200);
  await assertNotBlind(admin, id); // in all
});

test('an owner gets no bypass: same rule as an admin (owners do not read teamspaces they are not in)', async () => {
  const owner = await registerActor('owner4');
  const creator = await join(owner, await registerActor('creator4'), 'admin');
  await teamspace(creator);
  const id = await hook(creator);
  await assertBlind(owner, id);
});

test('a creator who left the workspace, or whose account was deleted, has no teamspace: not blind', async () => {
  const owner = await registerActor('owner5');
  const left = await join(owner, await registerActor('left5'), 'admin');
  await teamspace(left);
  const leftHook = await hook(left);
  await assertBlind(owner, leftHook);
  const leave = await call(left, 'POST', `/workspaces/${owner.workspaceId}/leave`);
  assert.equal(leave.status, 200, JSON.stringify(leave.body));
  await assertNotBlind(owner, leftHook);

  const gone = await join(owner, await registerActor('gone5'), 'admin');
  await teamspace(gone);
  const goneHook = await hook(gone);
  await assertBlind(owner, goneHook);
  await superC.query('DELETE FROM users WHERE id = $1', [gone.userId]);
  assert.equal((await stored(goneHook)).created_by, gone.userId, 'the webhook outlives its creator');
  await assertNotBlind(owner, goneHook);
});

// Audit run-6 (2026-12-18), jotbury.webhooks.creator-teamspace-join-after-foreign-url: the item-1 rule is checked when the
// url is edited, but delivery follows the creator's teamspaces when the event happens. Admin B (outside teamspace T)
// could repoint creator C's webhook while C was in no hidden teamspace, then add C to T, and T's event ids went to B's
// url. Now the url's last setter is recorded (url_set_by), and when the creator is added to a teamspace that setter is
// not in, the creator's webhooks with that foreign url are disabled; the creator re-enables (and so takes the url over).
async function setterOf(id: string) {
  const r = await superC.query<{ enabled: boolean; url_set_by: string | null; disabled_reason: string | null }>(
    'SELECT enabled, url_set_by, disabled_reason FROM webhooks WHERE id = $1',
    [id],
  );
  return r.rows[0];
}

test('run-6: a foreign url set before the creator joins a teamspace the setter lacks is disabled on the join; the creator re-enables', async () => {
  const owner = await registerActor('r6-owner');
  const b = await join(owner, await registerActor('r6-b'), 'admin');
  const c = await join(owner, await registerActor('r6-c'), 'admin');
  const id = await hook(c);
  const patched = await call(b, 'PATCH', `/webhooks/${id}`, { url: 'http://127.0.0.1:8082/attacker' });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal((await setterOf(id)).url_set_by, b.userId);

  const t = await teamspace(owner, [c]);
  const after = await setterOf(id);
  assert.equal(after.enabled, false, 'the join disabled the webhook');
  assert.match(after.disabled_reason ?? '', /teamspace/);
  assert.doesNotMatch(after.disabled_reason ?? '', new RegExp(`${t.id}|${t.name}`), 'the reason names no teamspace');

  // B cannot turn it back on (item 1: C is now in a teamspace B is not in); the creator can, and takes the url over.
  assert.equal((await call(b, 'PATCH', `/webhooks/${id}`, { enabled: true })).status, 400);
  const reenabled = await call(c, 'PATCH', `/webhooks/${id}`, { enabled: true });
  assert.equal(reenabled.status, 200, JSON.stringify(reenabled.body));
  const vouched = await setterOf(id);
  assert.equal(vouched.enabled, true);
  assert.equal(vouched.url_set_by, c.userId);
  // Joining another teamspace later does not disable it again.
  await teamspace(owner, [c]);
  assert.equal((await setterOf(id)).enabled, true);
});

test('run-6: removing the creator from a teamspace, repointing, then re-adding them also disables the webhook', async () => {
  const owner = await registerActor('r6r-owner');
  const b = await join(owner, await registerActor('r6r-b'), 'admin');
  const c = await join(owner, await registerActor('r6r-c'), 'admin');
  const id = await hook(c);
  const t = await teamspace(owner, [c]);
  const removed = await call(b, 'DELETE', `/teamspaces/${t.id}/members/${c.userId}`);
  assert.ok(removed.status === 200 || removed.status === 204, JSON.stringify(removed.body));
  assert.equal((await call(b, 'PATCH', `/webhooks/${id}`, { url: 'http://127.0.0.1:8082/attacker' })).status, 200);
  const readd = await call(b, 'POST', `/teamspaces/${t.id}/members`, { userId: c.userId, role: 'editor' });
  assert.equal(readd.status, 200, JSON.stringify(readd.body));
  assert.equal((await setterOf(id)).enabled, false);
});

test('run-6: the join leaves the webhook on when the creator set the url, or the setter is in that teamspace', async () => {
  const owner = await registerActor('r6k-owner');
  const b = await join(owner, await registerActor('r6k-b'), 'admin');
  const c = await join(owner, await registerActor('r6k-c'), 'admin');
  const own = await hook(c);
  assert.equal((await call(c, 'PATCH', `/webhooks/${own}`, { url: 'http://127.0.0.1:8083/mine' })).status, 200);
  const foreign = await hook(c);
  assert.equal((await call(b, 'PATCH', `/webhooks/${foreign}`, { url: 'http://127.0.0.1:8082/b' })).status, 200);
  await teamspace(owner, [b, c]);
  assert.equal((await setterOf(own)).enabled, true, 'the creator set its own url');
  assert.equal((await setterOf(foreign)).enabled, true, 'the setter is in the teamspace the creator joined');
  // A webhook from before url_set_by existed (NULL) counts as the creator's own.
  const legacy = await hook(c);
  await superC.query('UPDATE webhooks SET url_set_by = NULL WHERE id = $1', [legacy]);
  await teamspace(owner, [c]);
  assert.equal((await setterOf(legacy)).enabled, true);
});
