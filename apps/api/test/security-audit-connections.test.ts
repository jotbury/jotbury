// Jotbury — regression tests for the connection findings of the 2026-11-24 security audit (WH-01, WH-02).
//
//  WH-01  a workspace admin must not be able to rotate or edit another member's connection (rotation mints a
//         token that authenticates as the connection's creator); revoking it stays allowed because it only
//         removes access.
//  WH-10  a captured signed hook request cannot be applied again with a different (unsigned) delivery id.
//  WH-02  the connection scope/level guard must decide on the matched route, not on the raw URL: percent-encoded
//         variants of a /v1 path reach the same handler and must be refused exactly like the plain path.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';
import { SUPER_CFG } from './guests-helpers.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

interface CreatedConn {
  id: string;
  token: string;
  signingSecret: string;
}

let app: App;
let savedSecretKey: string | undefined;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `audit-conn-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Audit ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { userId: body.user.id, email, jwt: body.accessToken, workspaceId: ws[0].id };
}

async function inviteAndAccept(inviter: Actor, invitee: Actor, role: 'admin' | 'editor'): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId: inviter.workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(invitee.jwt), payload: { token } });
  assert.equal(acc.statusCode, 200, acc.body);
}

async function createPage(actor: Actor, title: string, visibility?: 'private'): Promise<{ id: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/pages`,
    headers: auth(actor.jwt),
    payload: { title, ...(visibility ? { visibility } : {}) },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { id: string };
}

async function createConn(actor: Actor, payload: Record<string, unknown>): Promise<CreatedConn> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/connections`,
    headers: auth(actor.jwt),
    payload: { kind: 'n8n', ...payload },
  });
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as CreatedConn;
}

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetBadTokenLimiter();
  await app?.close();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test("WH-01: an admin cannot rotate or edit another member's connection, so cannot obtain a token that acts as that member", async () => {
  resetBadTokenLimiter();
  const owner = await registerActor('wh01-owner');
  const admin = await registerActor('wh01-admin');
  await inviteAndAccept(owner, admin, 'admin');
  const privatePage = await createPage(owner, 'Owner private page', 'private');
  const conn = await createConn(owner, { name: 'Owner bot', level: 'edit' });

  // The connection token acts as its creator, so it can read the creator's private page.
  assert.equal((await app.inject({ method: 'GET', url: `/v1/pages/${privatePage.id}`, headers: auth(conn.token) })).statusCode, 200);

  // The admin has no access to that page.
  assert.equal((await app.inject({ method: 'GET', url: `/pages/${privatePage.id}`, headers: auth(admin.jwt) })).statusCode, 404);

  // Rotating hands out a fresh token for the creator: refused for anyone else.
  const rotate = await app.inject({ method: 'POST', url: `/connections/${conn.id}/rotate`, headers: auth(admin.jwt) });
  assert.equal(rotate.statusCode, 403, rotate.body);
  assert.ok(!/"token"/.test(rotate.body), 'no token in the refusal');

  // Editing what the connection may do is refused too.
  const patch = await app.inject({
    method: 'PATCH',
    url: `/connections/${conn.id}`,
    headers: auth(admin.jwt),
    payload: { name: 'Renamed by admin' },
  });
  assert.equal(patch.statusCode, 403, patch.body);

  // The refused calls changed nothing: the owner's token still works.
  assert.equal((await app.inject({ method: 'GET', url: `/v1/pages/${privatePage.id}`, headers: auth(conn.token) })).statusCode, 200);

  // The creator can still rotate their own connection.
  const own = await app.inject({ method: 'POST', url: `/connections/${conn.id}/rotate`, headers: auth(owner.jwt) });
  assert.equal(own.statusCode, 200, own.body);

  // An admin may still switch someone else's connection off: that only removes access.
  const revoke = await app.inject({ method: 'DELETE', url: `/connections/${conn.id}`, headers: auth(admin.jwt) });
  assert.equal(revoke.statusCode, 200, revoke.body);
});

test('WH-02: percent-encoded /v1 paths are held to the same scope and level rules as the plain path', async () => {
  resetBadTokenLimiter();
  const owner = await registerActor('wh02-owner');
  const inScope = await createPage(owner, 'In scope root');
  const outside = await createPage(owner, 'Outside the scope');
  const scoped = await createConn(owner, { name: 'Scoped edit', level: 'edit', scope: 'pages', pageIds: [inScope.id] });
  const reader = await createConn(owner, { name: 'Reader', level: 'read' });

  const outsideVariants = [
    `/v1/pages/${outside.id}/blocks`,
    `/v1/%70ages/${outside.id}/blocks`,
    `/v1/pages/${outside.id}/%62locks`,
    `/%76%31/pages/${outside.id}/blocks`,
    `/v1/%70ages/${outside.id}`,
  ];
  for (const url of outsideVariants) {
    const res = await app.inject({ method: 'GET', url, headers: auth(scoped.token) });
    assert.equal(res.statusCode, 403, `page-scoped token must be refused on ${url}, got ${res.statusCode}: ${res.body}`);
  }

  // Writes through an encoded path are refused and change nothing.
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'pwned' }] }] };
  const write = await app.inject({
    method: 'PUT',
    url: `/v1/%70ages/${outside.id}/content`,
    headers: auth(scoped.token),
    payload: { document: doc },
  });
  assert.equal(write.statusCode, 403, write.body);
  const blocks = await app.inject({ method: 'GET', url: `/pages/${outside.id}/blocks`, headers: auth(owner.jwt) });
  assert.ok(!blocks.body.includes('pwned'), 'the outside page was not written');

  // A read-level connection cannot write through an encoded path either.
  const readerWrite = await app.inject({
    method: 'PUT',
    url: `/v1/%70ages/${inScope.id}/content`,
    headers: auth(reader.token),
    payload: { document: doc },
  });
  assert.equal(readerWrite.statusCode, 403, readerWrite.body);

  // Inside the scope an encoded path still works as the plain one does.
  assert.equal((await app.inject({ method: 'GET', url: `/v1/pages/${inScope.id}/blocks`, headers: auth(scoped.token) })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/v1/%70ages/${inScope.id}/blocks`, headers: auth(scoped.token) })).statusCode, 200);
});

test('WH-10: replaying a captured signed hook request with a new delivery id is refused', async () => {
  resetHookRateLimiter();
  const owner = await registerActor('wh10-owner');
  const page = await createPage(owner, 'Hook target');
  const conn = await createConn(owner, { name: 'Hook bot', level: 'edit' });

  const body = JSON.stringify({
    action: 'append',
    pageId: page.id,
    document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'replay-marker' }] }] },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = signWebhookPayload(conn.signingSecret, ts, body);
  const send = (deliveryId: string) =>
    app.inject({
      method: 'POST',
      url: `/hooks/${conn.id}`,
      headers: {
        'content-type': 'application/json',
        'x-jotbury-signature': signature,
        'x-jotbury-timestamp': ts,
        'x-jotbury-delivery': deliveryId,
      },
      payload: body,
    });

  const first = await send(`audit-${crypto.randomUUID()}`);
  assert.equal(first.statusCode, 200, first.body);
  const replay = await send(`audit-${crypto.randomUUID()}`);
  assert.equal(replay.statusCode, 409, `the same signed request must not apply twice: ${replay.body}`);
  const same = await send('audit-reuse-id');
  assert.equal(same.statusCode, 409, 'and a repeated signature is a replay whatever id it carries');

  const blocks = await app.inject({ method: 'GET', url: `/pages/${page.id}/blocks`, headers: auth(owner.jwt) });
  assert.equal(blocks.body.split('replay-marker').length - 1, 1, 'the content was appended exactly once');
});

// WH-10 v2 (2026-12-18): a signature that also covers the delivery id. Computed here from the documented wire format,
// independent of the server's helper: sha256=HMAC-SHA256(secret, `${timestamp}.${deliveryId}.${body}`).
function signV2(secret: string, ts: string, deliveryId: string, body: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(`${ts}.${deliveryId}.${body}`, 'utf8').digest('hex')}`;
}

// The replay keys a connection has recorded (read as the table owner: the app role has no access to the table).
async function recordedReplayKeys(connectionId: string): Promise<string[]> {
  // SUPER_CFG carries the URL's password (the staging box's superuser has one) and falls back to the local socket.
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  try {
    const r = await c.query<{ delivery_id: string }>(
      'SELECT delivery_id FROM connection_hook_deliveries WHERE connection_id = $1 ORDER BY delivery_id',
      [connectionId],
    );
    return r.rows.map((x) => x.delivery_id);
  } finally {
    await c.end();
  }
}

async function hookSetup(label: string) {
  resetHookRateLimiter();
  const owner = await registerActor(label);
  const page = await createPage(owner, 'Hook target v2');
  const conn = await createConn(owner, { name: 'Hook bot v2', level: 'edit' });
  const body = JSON.stringify({
    action: 'append',
    pageId: page.id,
    document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'v2-marker' }] }] },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const send = (signature: string, deliveryId: string) =>
    app.inject({
      method: 'POST',
      url: `/hooks/${conn.id}`,
      headers: {
        'content-type': 'application/json',
        'x-jotbury-signature': signature,
        'x-jotbury-timestamp': ts,
        'x-jotbury-delivery': deliveryId,
      },
      payload: body,
    });
  const markers = async () => {
    const blocks = await app.inject({ method: 'GET', url: `/pages/${page.id}/blocks`, headers: auth(owner.jwt) });
    return blocks.body.split('v2-marker').length - 1;
  };
  return { conn, body, ts, send, markers };
}

test('WH-10 v2: two different events with the same body in the same second are both applied', async () => {
  const { conn, body, ts, send, markers } = await hookSetup('wh10v2-twins');
  const idA = `evt-a-${crypto.randomUUID()}`;
  const idB = `evt-b-${crypto.randomUUID()}`;
  const a = await send(signV2(conn.signingSecret, ts, idA, body), idA);
  assert.equal(a.statusCode, 200, a.body);
  const b = await send(signV2(conn.signingSecret, ts, idB, body), idB);
  assert.equal(b.statusCode, 200, `a v2-signed event with its own delivery id is not a replay: ${b.body}`);
  assert.equal(await markers(), 2, 'both events were applied');
  assert.deepEqual(await recordedReplayKeys(conn.id), [`v2:${idA}`, `v2:${idB}`].sort(), 'v2 records only the authenticated delivery id');
});

test('WH-10 v2: resending the same signed delivery id is a replay', async () => {
  const { conn, body, ts, send, markers } = await hookSetup('wh10v2-resend');
  const id = `evt-${crypto.randomUUID()}`;
  const sig = signV2(conn.signingSecret, ts, id, body);
  assert.equal((await send(sig, id)).statusCode, 200);
  const again = await send(sig, id);
  assert.equal(again.statusCode, 409, again.body);
  assert.equal(await markers(), 1);
});

test('WH-10 v2: changing the delivery id after signing breaks the signature', async () => {
  const { conn, body, ts, send, markers } = await hookSetup('wh10v2-swap');
  const id = `evt-${crypto.randomUUID()}`;
  const sig = signV2(conn.signingSecret, ts, id, body);
  assert.equal((await send(sig, id)).statusCode, 200);
  const swapped = await send(sig, `evt-${crypto.randomUUID()}`);
  assert.equal(swapped.statusCode, 401, `a v2 signature binds its delivery id: ${swapped.body}`);
  const wrongKey = await send(signV2('not-the-secret', ts, id, body), `evt-${crypto.randomUUID()}`);
  assert.equal(wrongKey.statusCode, 401);
  assert.equal(await markers(), 1);
});

test('WH-10 v1 unchanged: same body in the same second with a new delivery id is still refused', async () => {
  const { conn, body, ts, send, markers } = await hookSetup('wh10v1-kept');
  const sig = signWebhookPayload(conn.signingSecret, ts, body);
  assert.equal((await send(sig, `evt-${crypto.randomUUID()}`)).statusCode, 200);
  const second = await send(sig, `evt-${crypto.randomUUID()}`);
  assert.equal(second.statusCode, 409, second.body);
  assert.equal(await markers(), 1);
  const keys = await recordedReplayKeys(conn.id);
  assert.equal(keys.filter((k) => k.startsWith('sig:')).length, 1, 'v1 still records the signature as a replay key');
});

test('WH-10 v1 replay burns no delivery id: the signature is checked first, and v1 and v2 ids live apart', async () => {
  const { conn, body, ts, send, markers } = await hookSetup('wh10v1-burn');
  const sig = signWebhookPayload(conn.signingSecret, ts, body);
  const first = `evt-${crypto.randomUUID()}`;
  assert.equal((await send(sig, first)).statusCode, 200);
  // The attacker replays the captured v1 request with a delivery id a v2 sender will use next.
  const future = `evt-future-${crypto.randomUUID()}`;
  const replay = await send(sig, future);
  assert.equal(replay.statusCode, 409, replay.body);
  assert.ok(!(await recordedReplayKeys(conn.id)).some((k) => k.endsWith(future)), 'the refused replay recorded no delivery id');
  // The honest v2 delivery with that id still goes through.
  const honest = await send(signV2(conn.signingSecret, ts, future, body), future);
  assert.equal(honest.statusCode, 200, `the id was not burned: ${honest.body}`);
  // An id an accepted v1 request carried (one an attacker could have sent first) does not block a v2 sender either.
  const sameId = await send(signV2(conn.signingSecret, ts, first, body), first);
  assert.equal(sameId.statusCode, 200, `v1 and v2 ids are namespaced apart: ${sameId.body}`);
  assert.equal(await markers(), 3);
});
