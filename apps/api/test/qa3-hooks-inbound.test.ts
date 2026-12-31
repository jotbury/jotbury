// Jotbury — Stream QA3 adversarial integration tests for Inbound Signed Hooks (POST /hooks/:connectionId).
//
// Probes:
//   - Signature of different lengths, uppercase hex case, missing & duplicated headers
//   - Timestamp window boundary: 5m01s old, 5m01s future-dated, and within window
//   - Replayed delivery id on same connection (409) vs different connection (scoped isolation)
//   - Exact 256 KB body accepted (200) and 256 KB + 1 byte refused (413)
//   - Content-Type tricks (text/plain, application/json; charset=utf-16 with UTF-16LE bytes)
//   - Duplicate JSON keys (scope enforcement on parsed key, __proto__ rejected)
//   - Giant nesting (> MAX_DOC_DEPTH = 64 -> 400, never 500)
//   - Raw-body vs parsed-body mismatch (whitespace / key order must not alter verified bytes)
//   - Rate limit (429 + Retry-After, isolated per connection)
//   - Disabled, revoked, and unknown connections (uniform 401)
//   - 503 when WEBHOOK_SECRET_KEY is missing or malformed

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { HOOK_MAX_BODY_BYTES } from '../src/connections/service.ts';

type App = ReturnType<typeof buildApp>;

const TEST_SECRET_KEY = crypto.randomBytes(32).toString('base64');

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

function makeDoc(text: string) {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

function signedHeaders(
  secret: string,
  rawBody: string,
  opts: { timestamp?: string; deliveryId?: string; signature?: string; contentType?: string } = {},
): Record<string, string> {
  const ts = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
  const deliveryId = opts.deliveryId ?? `qa3hk-${crypto.randomUUID()}`;
  const sig = opts.signature ?? signWebhookPayload(secret, ts, rawBody);
  return {
    'content-type': opts.contentType ?? 'application/json',
    'x-jotbury-signature': sig,
    'x-jotbury-timestamp': ts,
    'x-jotbury-delivery': deliveryId,
  };
}

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `qa3hk-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `QA3HK ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    jwt: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function createPage(actor: Actor, workspaceId: string, title: string): Promise<{ id: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(actor.jwt),
    payload: { title },
  });
  assert.equal(res.statusCode, 200, `createPage: ${res.body}`);
  return JSON.parse(res.body) as { id: string };
}

async function createConn(
  actor: Actor,
  workspaceId: string,
  payload: Record<string, unknown>,
): Promise<CreatedConn> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/connections`,
    headers: auth(actor.jwt),
    payload,
  });
  assert.equal(res.statusCode, 201, `createConn: ${res.body}`);
  return JSON.parse(res.body) as CreatedConn;
}

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = TEST_SECRET_KEY;
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetHookRateLimiter();
  await app?.close();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('signature length mismatch, uppercase hex case, missing headers, and duplicated headers all return 401', async () => {
  resetHookRateLimiter();
  const owner = await registerActor('sig-edge');
  const page = await createPage(owner, owner.workspaceId, 'Sig Edge Page');
  const conn = await createConn(owner, owner.workspaceId, {
    name: 'Sig Edge Bot',
    kind: 'n8n',
    level: 'edit',
  });

  const body = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('sig edge') });
  const ts = String(Math.floor(Date.now() / 1000));
  const validSig = signWebhookPayload(conn.signingSecret, ts, body);
  const validHex = validSig.slice('sha256='.length);

  // 1. Different signature lengths and uppercase hex -> all 401 (never 500).
  const badSigs = [
    '',
    'sha256=',
    `sha256=${validHex.slice(0, 62)}`, // 2 chars too short
    `sha256=${validHex}00`, // 2 chars too long
    validHex, // missing sha256= prefix
    `sha256=${validHex.toUpperCase()}`, // uppercase hex rejected
    `SHA256=${validHex}`, // uppercase prefix rejected
  ];
  for (const sig of badSigs) {
    const res = await app.inject({
      method: 'POST',
      url: `/hooks/${conn.id}`,
      headers: signedHeaders(conn.signingSecret, body, { timestamp: ts, signature: sig }),
      payload: body,
    });
    assert.equal(res.statusCode, 401, `bad signature "${sig}" must return 401, got ${res.statusCode}`);
  }

  // 2. Missing each required header -> 401.
  const base = signedHeaders(conn.signingSecret, body, { timestamp: ts });
  for (const missing of ['x-jotbury-signature', 'x-jotbury-timestamp', 'x-jotbury-delivery'] as const) {
    const headers = { ...base };
    delete headers[missing];
    const res = await app.inject({
      method: 'POST',
      url: `/hooks/${conn.id}`,
      headers,
      payload: body,
    });
    assert.equal(res.statusCode, 401, `missing ${missing} must return 401, got ${res.statusCode}`);
  }

  // 3. Duplicated headers (comma-joined or array) -> 401.
  for (const dupKey of ['x-jotbury-signature', 'x-jotbury-timestamp', 'x-jotbury-delivery'] as const) {
    const headers: Record<string, string | string[]> = {
      ...signedHeaders(conn.signingSecret, body, { timestamp: ts }),
    };
    const origVal = headers[dupKey] as string;
    headers[dupKey] = [origVal, origVal];
    const res = await app.inject({
      method: 'POST',
      url: `/hooks/${conn.id}`,
      headers,
      payload: body,
    });
    assert.equal(res.statusCode, 401, `duplicated ${dupKey} must return 401, got ${res.statusCode}`);
  }
});

test('timestamp window rejects 5m10s old and 5m10s future-dated, and accepts within 5m', async () => {
  resetHookRateLimiter();
  const owner = await registerActor('ts-win');
  const page = await createPage(owner, owner.workspaceId, 'TS Window Page');
  const conn = await createConn(owner, owner.workspaceId, {
    name: 'TS Bot',
    kind: 'n8n',
    level: 'edit',
  });

  const body = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('ts test') });
  // Read the clock per request. The server rejects only when |now - ts| > 300, in whole seconds, so a "+301s" header
  // built just before a second boundary is accepted (gap 300). Cases sit 10s from the edge so a tick cannot flip them.
  const nowSec = () => Math.floor(Date.now() / 1000);

  // 5m10s old (-310s) -> 401.
  const oldRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, body, { timestamp: String(nowSec() - 310) }),
    payload: body,
  });
  assert.equal(oldRes.statusCode, 401, `5m10s old timestamp must 401, got ${oldRes.statusCode}`);

  // 5m10s future (+310s) -> 401.
  const futureRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, body, { timestamp: String(nowSec() + 310) }),
    payload: body,
  });
  assert.equal(futureRes.statusCode, 401, `5m10s future timestamp must 401, got ${futureRes.statusCode}`);

  // 4m50s old (-290s, inside 5m window) -> 200.
  const okRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, body, { timestamp: String(nowSec() - 290) }),
    payload: body,
  });
  assert.equal(okRes.statusCode, 200, `timestamp inside 5m window must succeed, got ${okRes.statusCode}: ${okRes.body}`);
});

test('replayed delivery ID is blocked (409) on same connection, isolated per connection, and cross-connection signature rejected (401)', async () => {
  resetHookRateLimiter();
  const owner = await registerActor('replay-iso');
  const page = await createPage(owner, owner.workspaceId, 'Replay Page');
  const connA = await createConn(owner, owner.workspaceId, { name: 'Conn A', kind: 'n8n', level: 'edit' });
  const connB = await createConn(owner, owner.workspaceId, { name: 'Conn B', kind: 'n8n', level: 'edit' });

  const body = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('replay check') });
  const sharedDeliveryId = `shared-deliv-${crypto.randomUUID()}`;
  const headersA = signedHeaders(connA.signingSecret, body, { deliveryId: sharedDeliveryId });

  // First delivery on connA -> 200.
  assert.equal(
    (await app.inject({ method: 'POST', url: `/hooks/${connA.id}`, headers: headersA, payload: body })).statusCode,
    200,
  );

  // Exact replay on connA -> 409.
  assert.equal(
    (await app.inject({ method: 'POST', url: `/hooks/${connA.id}`, headers: headersA, payload: body })).statusCode,
    409,
  );

  // Replaying connA's signed request against connB -> 401 (different secret).
  assert.equal(
    (await app.inject({ method: 'POST', url: `/hooks/${connB.id}`, headers: headersA, payload: body })).statusCode,
    401,
  );

  // Using the same deliveryId on connB signed with connB's own secret -> 200 (replay table scoped per connection).
  const headersB = signedHeaders(connB.signingSecret, body, { deliveryId: sharedDeliveryId });
  assert.equal(
    (await app.inject({ method: 'POST', url: `/hooks/${connB.id}`, headers: headersB, payload: body })).statusCode,
    200,
  );
});

test('body size boundary: exactly 256 KB accepted (200) and 256 KB + 1 byte rejected (413)', async () => {
  resetHookRateLimiter();
  assert.equal(HOOK_MAX_BODY_BYTES, 256 * 1024);

  const owner = await registerActor('size-cap');
  const page = await createPage(owner, owner.workspaceId, 'Size Cap Page');
  const conn = await createConn(owner, owner.workspaceId, { name: 'Size Bot', kind: 'n8n', level: 'edit' });

  const template = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('') });
  const overhead = Buffer.byteLength(template, 'utf8');
  const padExact = 'a'.repeat(HOOK_MAX_BODY_BYTES - overhead);
  const exactBody = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc(padExact) });
  assert.equal(Buffer.byteLength(exactBody, 'utf8'), HOOK_MAX_BODY_BYTES);

  const exactRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, exactBody),
    payload: exactBody,
  });
  assert.equal(exactRes.statusCode, 200, `exact 256 KB body must succeed, got ${exactRes.statusCode}: ${exactRes.body}`);

  const overBody = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc(`${padExact}b`) });
  assert.equal(Buffer.byteLength(overBody, 'utf8'), HOOK_MAX_BODY_BYTES + 1);

  const overRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, overBody),
    payload: overBody,
  });
  assert.equal(overRes.statusCode, 413, `256 KB + 1 byte body must return 413, got ${overRes.statusCode}`);
});

test('content-type tricks, duplicate JSON keys, prototype pollution, and giant nesting are handled safely', async () => {
  resetHookRateLimiter();
  const owner = await registerActor('parser-tricks');
  const pageIn = await createPage(owner, owner.workspaceId, 'In Scope');
  const pageOut = await createPage(owner, owner.workspaceId, 'Out Scope');
  const conn = await createConn(owner, owner.workspaceId, {
    name: 'Scoped Parser Bot',
    kind: 'n8n',
    level: 'edit',
    scope: 'pages',
    pageIds: [pageIn.id],
  });

  const validJson = JSON.stringify({ action: 'append', pageId: pageIn.id, document: makeDoc('ok') });

  // 1. text/plain rejected (415 or 400).
  const textPlainRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, validJson, { contentType: 'text/plain' }),
    payload: validJson,
  });
  assert.ok(
    textPlainRes.statusCode === 415 || textPlainRes.statusCode === 400,
    `text/plain must be rejected 415/400, got ${textPlainRes.statusCode}`,
  );

  // 2. application/json; charset=utf-16 with UTF-16LE encoded bytes rejected (400/415).
  const utf16Buf = Buffer.from(validJson, 'utf16le');
  const utf16Res = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, utf16Buf.toString('utf8'), {
      contentType: 'application/json; charset=utf-16',
    }),
    payload: utf16Buf,
  });
  assert.ok(
    utf16Res.statusCode === 400 || utf16Res.statusCode === 415,
    `charset=utf-16 UTF-16LE body must be rejected 400/415, got ${utf16Res.statusCode}`,
  );

  // 3. Duplicate JSON keys: in-scope pageId followed by out-of-scope pageId must enforce out-of-scope (403).
  const dupKeyBody = `{"action":"append","pageId":"${pageIn.id}","pageId":"${pageOut.id}","document":${JSON.stringify(makeDoc('dup key'))}}`;
  const dupKeyRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, dupKeyBody),
    payload: dupKeyBody,
  });
  assert.equal(dupKeyRes.statusCode, 403, `duplicate pageId key targeting out-of-scope page must 403, got ${dupKeyRes.statusCode}`);

  // 4. Prototype pollution (__proto__) rejected by Fastify's safe JSON parser (400).
  const protoBody = `{"__proto__":{"isAdmin":true},"action":"append","pageId":"${pageIn.id}","document":${JSON.stringify(makeDoc('proto'))}}`;
  const protoRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, protoBody),
    payload: protoBody,
  });
  assert.equal(protoRes.statusCode, 400, `__proto__ JSON payload must 400, got ${protoRes.statusCode}`);

  // 5. Giant nesting (> MAX_DOC_DEPTH = 64) returns 400 (never 500 stack overflow).
  let nested: Record<string, unknown> = { type: 'paragraph', content: [{ type: 'text', text: 'deep' }] };
  for (let i = 0; i < 80; i++) {
    nested = { type: 'blockquote', content: [nested] };
  }
  const deepBody = JSON.stringify({ action: 'append', pageId: pageIn.id, document: { type: 'doc', content: [nested] } });
  const deepRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, deepBody),
    payload: deepBody,
  });
  assert.equal(deepRes.statusCode, 400, `giant nesting must return 400, got ${deepRes.statusCode}: ${deepRes.body}`);
});

test('raw-body vs parsed-body: whitespace and key order are verified over exact raw bytes', async () => {
  resetHookRateLimiter();
  const owner = await registerActor('raw-body');
  const page = await createPage(owner, owner.workspaceId, 'Raw Body Page');
  const conn = await createConn(owner, owner.workspaceId, { name: 'Raw Body Bot', kind: 'n8n', level: 'edit' });

  // Pretty-printed JSON with extra whitespace, newlines, and reversed key order.
  const prettyRaw = `{\n  "document" :  {\n    "content": [ { "content": [ { "text": "Whitespace Preserved", "type": "text" } ], "type": "paragraph" } ],\n    "type": "doc"\n  },\n  "pageId" : "${page.id}",\n  "action" : "append"\n}`;
  const canonicalReSerialized = JSON.stringify(JSON.parse(prettyRaw));
  assert.notEqual(prettyRaw, canonicalReSerialized);

  // Signing the exact prettyRaw bytes succeeds (200).
  const okRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, prettyRaw),
    payload: prettyRaw,
  });
  assert.equal(okRes.statusCode, 200, `pretty raw-body signature must succeed, got ${okRes.statusCode}: ${okRes.body}`);

  // Signing the re-serialized canonical JSON while sending prettyRaw MUST fail (401).
  const mismatchRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: signedHeaders(conn.signingSecret, canonicalReSerialized),
    payload: prettyRaw,
  });
  assert.equal(mismatchRes.statusCode, 401, 'signature over re-serialized body must not match pretty raw bytes');
});

test('rate limit returns 429 with Retry-After, disabled/revoked/unknown return 401, and missing WEBHOOK_SECRET_KEY returns 503', async () => {
  resetHookRateLimiter();
  const owner = await registerActor('rl-state');
  const page = await createPage(owner, owner.workspaceId, 'RL State Page');
  const conn1 = await createConn(owner, owner.workspaceId, { name: 'RL Conn 1', kind: 'n8n', level: 'edit' });
  const conn2 = await createConn(owner, owner.workspaceId, { name: 'RL Conn 2', kind: 'n8n', level: 'edit' });

  const body = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('rl ping') });
  // Each call carries its own timestamp: a repeated signature is a replay (audit WH-10), which is not what this test probes.
  // One clock read for the whole test: re-reading Date.now() per call let two offsets collide across a second boundary
  // (now-1 then now-2 one second later = the same timestamp), which the server rightly rejects as a replay (409).
  const t0 = Math.floor(Date.now() / 1000);

  // 1. Rate limit on limited app (max 2/min per connection+IP).
  const limitedApp = buildApp({ rateLimitMax: 2 });
  await limitedApp.ready();
  try {
    resetHookRateLimiter();
    assert.equal(
      (await limitedApp.inject({ method: 'POST', url: `/hooks/${conn1.id}`, headers: signedHeaders(conn1.signingSecret, body, { timestamp: String(t0 - 1) }), payload: body })).statusCode,
      200,
    );
    assert.equal(
      (await limitedApp.inject({ method: 'POST', url: `/hooks/${conn1.id}`, headers: signedHeaders(conn1.signingSecret, body, { timestamp: String(t0 - 2) }), payload: body })).statusCode,
      200,
    );
    const limited = await limitedApp.inject({
      method: 'POST',
      url: `/hooks/${conn1.id}`,
      headers: signedHeaders(conn1.signingSecret, body, { timestamp: String(t0 - 3) }),
      payload: body,
    });
    assert.equal(limited.statusCode, 429, `3rd hook must 429, got ${limited.statusCode}: ${limited.body}`);
    assert.ok(limited.headers['retry-after'], '429 response must include Retry-After header');

    // Separate connection has its own rate-limit bucket (note global IP limiter on limitedApp also shares rateLimitMax=2,
    // so verify conn2 on a fresh remoteAddress).
    const otherConnRes = await limitedApp.inject({
      method: 'POST',
      url: `/hooks/${conn2.id}`,
      remoteAddress: '198.51.100.77',
      headers: signedHeaders(conn2.signingSecret, body, { timestamp: String(t0 - 4) }),
      payload: body,
    });
    assert.equal(otherConnRes.statusCode, 200, `separate connection must not be blocked: ${otherConnRes.body}`);
  } finally {
    await limitedApp.close();
    resetHookRateLimiter();
  }

  // 2. Disabled connection -> 401.
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: `/connections/${conn1.id}`,
        headers: auth(owner.jwt),
        payload: { enabled: false },
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: `/hooks/${conn1.id}`, headers: signedHeaders(conn1.signingSecret, body, { timestamp: String(t0 - 5) }), payload: body })).statusCode,
    401,
  );

  // 3. Revoked connection -> 401.
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/connections/${conn1.id}`, headers: auth(owner.jwt) })).statusCode,
    200,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: `/hooks/${conn1.id}`, headers: signedHeaders(conn1.signingSecret, body, { timestamp: String(t0 - 6) }), payload: body })).statusCode,
    401,
  );

  // 4. Unknown connection -> uniform 401 (no existence oracle).
  assert.equal(
    (await app.inject({ method: 'POST', url: `/hooks/${crypto.randomUUID()}`, headers: signedHeaders(conn1.signingSecret, body, { timestamp: String(t0 - 7) }), payload: body })).statusCode,
    401,
  );

  // 5. Missing or malformed WEBHOOK_SECRET_KEY -> 503.
  const prevKey = process.env.WEBHOOK_SECRET_KEY;
  try {
    delete process.env.WEBHOOK_SECRET_KEY;
    const missingKeyRes = await app.inject({
      method: 'POST',
      url: `/hooks/${conn2.id}`,
      headers: signedHeaders(conn2.signingSecret, body, { timestamp: String(t0 - 8) }),
      payload: body,
    });
    assert.equal(missingKeyRes.statusCode, 503, missingKeyRes.body);

    process.env.WEBHOOK_SECRET_KEY = Buffer.from('too-short').toString('base64');
    const shortKeyRes = await app.inject({
      method: 'POST',
      url: `/hooks/${conn2.id}`,
      headers: signedHeaders(conn2.signingSecret, body, { timestamp: String(t0 - 9) }),
      payload: body,
    });
    assert.equal(shortKeyRes.statusCode, 503, shortKeyRes.body);
  } finally {
    process.env.WEBHOOK_SECRET_KEY = prevKey;
  }
});
