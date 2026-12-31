// Jotbury — Wave 4 adversarial security review fixes (Stream F6).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { InvalidDocumentError, sanitizeDocContent } from '../src/blocks/service.ts';
import { hooksRoutes, resetHookRateLimiter } from '../src/routes/hooks.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { MAX_ACTIVE_TOKENS_PER_USER } from '../src/tokens/service.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

const TEST_SECRET_KEY = crypto.randomBytes(32).toString('base64');

let superC: pg.Client;
let app: App;
let savedSecretKey: string | undefined;

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `rw4-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `RW4 ${label}` },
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

async function inviteAndAccept(
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer',
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

async function createPage(
  actor: Actor,
  workspaceId: string,
  opts: { title?: string; visibility?: 'workspace' | 'private' | 'teamspace'; teamspaceId?: string } = {},
): Promise<{ id: string; title: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/pages`,
    headers: auth(actor.jwt),
    payload: {
      title: opts.title ?? 'Test page',
      ...(opts.visibility ? { visibility: opts.visibility } : {}),
      ...(opts.teamspaceId ? { teamspaceId: opts.teamspaceId } : {}),
    },
  });
  assert.equal(res.statusCode, 200, `createPage: ${res.body}`);
  return JSON.parse(res.body) as { id: string; title: string };
}

before(async () => {
  savedSecretKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = TEST_SECRET_KEY;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
});

after(async () => {
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetHookRateLimiter();
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test("1. only a connection's creator can rotate it; another admin is refused and the creator's own quota decides", async () => {
  const creator = await registerActor('conn-creator');
  const rotator = await registerActor('conn-rotator');
  await inviteAndAccept(creator, creator.workspaceId, rotator, 'admin');

  // Creator creates a workspace-scoped connection.
  const createRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${creator.workspaceId}/connections`,
    headers: auth(creator.jwt),
    payload: { name: 'Creator Bot', kind: 'n8n', level: 'read', scope: 'workspace' },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const created = JSON.parse(createRes.body) as { id: string; tokenId: string; token: string };

  // The other admin's own token quota is full: that must have no effect on the creator's rotation.
  for (let i = 0; i < MAX_ACTIVE_TOKENS_PER_USER; i++) {
    const tRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${creator.workspaceId}/tokens`,
      headers: auth(rotator.jwt),
      payload: { name: `Rotator filler ${i}`, scopes: ['workspace:read'] },
    });
    assert.equal(tRes.statusCode, 201, `filler token ${i}: ${tRes.body}`);
  }

  // Rotation hands out a token that authenticates as the creator (audit WH-01): another admin is refused ...
  const refused = await app.inject({
    method: 'POST',
    url: `/connections/${created.id}/rotate`,
    headers: auth(rotator.jwt),
  });
  assert.equal(refused.statusCode, 403, refused.body);
  const unchanged = await superC.query<{ token_id: string }>(`SELECT token_id FROM connections WHERE id = $1`, [created.id]);
  assert.equal(unchanged.rows[0]?.token_id, created.tokenId, 'the refused rotation did not replace the token');

  // ... and the creator rotates it: the new token still belongs to the creator.
  const rotRes = await app.inject({
    method: 'POST',
    url: `/connections/${created.id}/rotate`,
    headers: auth(creator.jwt),
  });
  assert.equal(rotRes.statusCode, 200, rotRes.body);
  const rotated = JSON.parse(rotRes.body) as { token: string; tokenId: string };
  assert.notEqual(rotated.tokenId, created.tokenId);
  const tokenRow = await superC.query<{ created_by: string }>(
    `SELECT created_by FROM api_tokens WHERE id = $1`,
    [rotated.tokenId],
  );
  assert.equal(tokenRow.rows[0]?.created_by, creator.userId);
});

test('2. sanitizeDocContent rejects invalid JSON, non-object roots, and non-doc roots with 400', async () => {
  // Direct unit checks.
  assert.throws(() => sanitizeDocContent('doc', '{not valid json'), InvalidDocumentError);
  assert.throws(() => sanitizeDocContent('doc', '123'), InvalidDocumentError);
  assert.throws(() => sanitizeDocContent('doc', 'null'), InvalidDocumentError);
  assert.throws(() => sanitizeDocContent('doc', '"hello"'), InvalidDocumentError);
  assert.throws(() => sanitizeDocContent('doc', '[]'), InvalidDocumentError);
  assert.throws(() => sanitizeDocContent('doc', '{"type":"paragraph"}'), InvalidDocumentError);

  // Non-doc plain text and valid doc JSON remain intact.
  assert.equal(sanitizeDocContent('text', 'plain text'), 'plain text');
  const validDoc = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] });
  assert.equal(sanitizeDocContent('doc', validDoc), validDoc);

  // Authenticated block create, type-promotion PATCH, and editable public share reject malformed docs with 400.
  const owner = await registerActor('doc-san');
  const page = await createPage(owner, owner.workspaceId, { title: 'Sanitize target' });

  const badCreate = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: { pageId: page.id, type: 'doc', content: '{not json' },
  });
  assert.equal(badCreate.statusCode, 400, badCreate.body);

  const nonDocRootCreate = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: { pageId: page.id, type: 'doc', content: JSON.stringify({ type: 'paragraph' }) },
  });
  assert.equal(nonDocRootCreate.statusCode, 400, nonDocRootCreate.body);

  // Non-doc block with plain text still succeeds.
  const textCreate = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: { pageId: page.id, type: 'text', content: 'plain text' },
  });
  assert.equal(textCreate.statusCode, 200, textCreate.body);
  const textBlock = JSON.parse(textCreate.body) as { id: string };

  // Promoting a plain-text block to type 'doc' without new content must fail with 400.
  const promoteRes = await app.inject({
    method: 'PATCH',
    url: `/blocks/${textBlock.id}`,
    headers: auth(owner.jwt),
    payload: { type: 'doc' },
  });
  assert.equal(promoteRes.statusCode, 400, promoteRes.body);

  // Editable public share path also returns 400 on malformed doc.
  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/share`,
    headers: auth(owner.jwt),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token: shareToken } = JSON.parse(shareRes.body) as { token: string };

  const badShareBlock = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: {
      blockId: crypto.randomUUID(),
      position: 'V',
      type: 'doc',
      content: '{"type":"heading"}',
    },
  });
  assert.equal(badShareBlock.statusCode, 400, badShareBlock.body);
});

test('3. hooks rate limiter keys on getClientIp behind cloudflared and ignores spoofed headers', async () => {
  resetHookRateLimiter();
  const subApp = buildApp({ rateLimitMax: 100_000 });
  await subApp.register(
    async (instance) => {
      await hooksRoutes(instance, { rateLimitMax: 2 });
    },
    { prefix: '/tight-cf' },
  );

  try {
    const body = JSON.stringify({ action: 'create', title: 'Hook test' });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signWebhookPayload('unused', ts, body);
    const baseHeaders = {
      'content-type': 'application/json',
      'x-jotbury-signature': sig,
      'x-jotbury-timestamp': ts,
    };

    // Behind cloudflared (127.0.0.1), sender A uses up its 2/min bucket across distinct connections.
    for (let i = 0; i < 2; i++) {
      const r = await subApp.inject({
        method: 'POST',
        url: `/tight-cf/hooks/${crypto.randomUUID()}`,
        remoteAddress: '127.0.0.1',
        headers: { ...baseHeaders, 'x-jotbury-delivery': `d-a-${i}`, 'cf-connecting-ip': '203.0.113.10' },
        payload: body,
      });
      assert.notEqual(r.statusCode, 429);
    }

    const thirdA = await subApp.inject({
      method: 'POST',
      url: `/tight-cf/hooks/${crypto.randomUUID()}`,
      remoteAddress: '127.0.0.1',
      headers: { ...baseHeaders, 'x-jotbury-delivery': 'd-a-2', 'cf-connecting-ip': '203.0.113.10' },
      payload: body,
    });
    assert.equal(thirdA.statusCode, 429);

    // Sender B behind cloudflared (127.0.0.1) has its own bucket and is NOT blocked by sender A.
    const firstB = await subApp.inject({
      method: 'POST',
      url: `/tight-cf/hooks/${crypto.randomUUID()}`,
      remoteAddress: '127.0.0.1',
      headers: { ...baseHeaders, 'x-jotbury-delivery': 'd-b-0', 'cf-connecting-ip': '203.0.113.20' },
      payload: body,
    });
    assert.notEqual(firstB.statusCode, 429);

    // Non-loopback peer cannot spoof CF-Connecting-IP to evade its own IP bucket.
    for (let i = 0; i < 2; i++) {
      const r = await subApp.inject({
        method: 'POST',
        url: `/tight-cf/hooks/${crypto.randomUUID()}`,
        remoteAddress: '198.51.100.5',
        headers: { ...baseHeaders, 'x-jotbury-delivery': `d-s-${i}`, 'cf-connecting-ip': `203.0.113.${50 + i}` },
        payload: body,
      });
      assert.notEqual(r.statusCode, 429);
    }
    const spoofedThird = await subApp.inject({
      method: 'POST',
      url: `/tight-cf/hooks/${crypto.randomUUID()}`,
      remoteAddress: '198.51.100.5',
      headers: { ...baseHeaders, 'x-jotbury-delivery': 'd-s-2', 'cf-connecting-ip': '203.0.113.99' },
      payload: body,
    });
    assert.equal(spoofedThird.statusCode, 429);
  } finally {
    await subApp.close();
  }
});

test('4. complete_webhook_delivery rejects stale worker claim_nonce after lease expiry and reclaim', async () => {
  const owner = await registerActor('wh-nonce');
  const whRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/webhooks`,
    headers: auth(owner.jwt),
    payload: { url: 'https://93.184.216.34/nonce-hook', events: ['page.create'] },
  });
  assert.equal(whRes.statusCode, 201, whRes.body);
  const wh = JSON.parse(whRes.body) as { id: string };

  await createPage(owner, owner.workspaceId, { title: 'Nonce delivery trigger' });

  // Worker 1 claims the delivery and receives nonce1.
  const claim1 = await superC.query<{ id: string; claim_nonce: string }>(
    `SELECT id, claim_nonce FROM public.claim_webhook_deliveries(10, ARRAY[$2]::text[]) WHERE webhook_id = $1`,
    [wh.id, owner.workspaceId],
  );
  assert.equal(claim1.rows.length, 1);
  const deliveryId = claim1.rows[0].id;
  const nonce1 = claim1.rows[0].claim_nonce;
  assert.ok(nonce1 && nonce1.length > 0);

  // Typed Prisma access to processingUntil and claimNonce succeeds.
  const prismaRow = await withIdentity(owner.userId, (tx) =>
    tx.webhookDelivery.findFirst({
      where: { id: deliveryId },
      select: { id: true, processingUntil: true, claimNonce: true },
    }),
  );
  assert.equal(prismaRow?.id, deliveryId);
  assert.ok(prismaRow?.processingUntil instanceof Date);
  assert.equal(prismaRow?.claimNonce, nonce1);

  // Expire Worker 1's lease and let Worker 2 reclaim.
  await superC.query(
    `UPDATE webhook_deliveries SET processing_until = now() - interval '5 seconds' WHERE id = $1`,
    [deliveryId],
  );
  const claim2 = await superC.query<{ id: string; claim_nonce: string }>(
    `SELECT id, claim_nonce FROM public.claim_webhook_deliveries(10, ARRAY[$2]::text[]) WHERE webhook_id = $1`,
    [wh.id, owner.workspaceId],
  );
  assert.equal(claim2.rows.length, 1);
  const nonce2 = claim2.rows[0].claim_nonce;
  assert.notEqual(nonce2, nonce1);

  // Stale Worker 1 attempts to complete with nonce1 (and with NULL) -> must be ignored.
  const staleRes = await superC.query<{ ok: boolean }>(
    `SELECT public.complete_webhook_delivery($1, 'failed', 1, now(), 500, 'stale error', 10, $2) AS ok`,
    [deliveryId, nonce1],
  );
  assert.equal(staleRes.rows[0]?.ok, false);

  const nullNonceRes = await superC.query<{ ok: boolean }>(
    `SELECT public.complete_webhook_delivery($1, 'failed', 1, now(), 500, 'null nonce', 10, NULL) AS ok`,
    [deliveryId],
  );
  assert.equal(nullNonceRes.rows[0]?.ok, false);

  // Delivery is still processing under Worker 2, and webhook failure_count is untouched.
  const midRow = await superC.query<{ status: string; last_error: string | null; claim_nonce: string | null }>(
    `SELECT status, last_error, claim_nonce FROM webhook_deliveries WHERE id = $1`,
    [deliveryId],
  );
  assert.equal(midRow.rows[0]?.status, 'processing');
  assert.equal(midRow.rows[0]?.last_error, null);
  assert.equal(midRow.rows[0]?.claim_nonce, nonce2);

  const whMid = await superC.query<{ failure_count: number }>(`SELECT failure_count FROM webhooks WHERE id = $1`, [wh.id]);
  assert.equal(whMid.rows[0]?.failure_count, 0);

  // Worker 2 completes with nonce2 -> succeeds and clears lease + nonce.
  await superC.query(
    `SELECT public.complete_webhook_delivery($1, 'delivered', 1, now(), 200, NULL, 10, $2)`,
    [deliveryId, nonce2],
  );
  const finalRow = await superC.query<{ status: string; processing_until: Date | null; claim_nonce: string | null }>(
    `SELECT status, processing_until, claim_nonce FROM webhook_deliveries WHERE id = $1`,
    [deliveryId],
  );
  assert.equal(finalRow.rows[0]?.status, 'delivered');
  assert.equal(finalRow.rows[0]?.processing_until, null);
  assert.equal(finalRow.rows[0]?.claim_nonce, null);
});

test('5. getDatabase returns required page-level canWrite matching can_write_page_by_id', async () => {
  const owner = await registerActor('db-canwrite-owner');
  const member = await registerActor('db-canwrite-member');
  await inviteAndAccept(owner, owner.workspaceId, member, 'editor');

  // Create a teamspace where the workspace editor is only a teamspace viewer.
  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/teamspaces`,
    headers: auth(owner.jwt),
    payload: { name: 'ReadOnly TS', defaultRole: 'viewer' },
  });
  assert.equal(tsRes.statusCode, 200, tsRes.body);
  const ts = JSON.parse(tsRes.body) as { id: string };

  const addTsMember = await app.inject({
    method: 'POST',
    url: `/teamspaces/${ts.id}/members`,
    headers: auth(owner.jwt),
    payload: { userId: member.userId, role: 'viewer' },
  });
  assert.equal(addTsMember.statusCode, 200, addTsMember.body);

  const tsParent = await createPage(owner, owner.workspaceId, {
    title: 'TS Parent',
    visibility: 'teamspace',
    teamspaceId: ts.id,
  });

  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.jwt),
    payload: { name: 'TS DB', parentId: tsParent.id },
  });
  assert.equal(dbRes.statusCode, 200, dbRes.body);
  const db = JSON.parse(dbRes.body) as { id: string };

  // Owner sees canWrite: true; workspace editor who is teamspace viewer sees canWrite: false.
  const ownerGet = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}`,
    headers: auth(owner.jwt),
  });
  assert.equal(ownerGet.statusCode, 200, ownerGet.body);
  assert.equal((JSON.parse(ownerGet.body) as { canWrite: boolean }).canWrite, true);

  const memberGetViewer = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}`,
    headers: auth(member.jwt),
  });
  assert.equal(memberGetViewer.statusCode, 200, memberGetViewer.body);
  assert.equal((JSON.parse(memberGetViewer.body) as { canWrite: boolean }).canWrite, false);

  // Promote member to teamspace editor -> canWrite becomes true.
  const promoteTs = await app.inject({
    method: 'POST',
    url: `/teamspaces/${ts.id}/members`,
    headers: auth(owner.jwt),
    payload: { userId: member.userId, role: 'editor' },
  });
  assert.equal(promoteTs.statusCode, 200, promoteTs.body);

  const memberGetEditor = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}`,
    headers: auth(member.jwt),
  });
  assert.equal(memberGetEditor.statusCode, 200, memberGetEditor.body);
  assert.equal((JSON.parse(memberGetEditor.body) as { canWrite: boolean }).canWrite, true);
});
