// Jotbury — Wave 3 adversarial security review fixes (Stream F5).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { getHookRateBucketCount, resetHookRateLimiter } from '../src/routes/hooks.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { auditConnectionAction } from '../src/connections/service.ts';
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
  const email = `rw3-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `RW3 ${label}` },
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

test('1. concurrent connection rotations leave exactly one valid token and zero stray tokens', async () => {
  const owner = await registerActor('rot-owner');
  const createRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.jwt),
    payload: { name: 'Concurrent rotate bot', kind: 'n8n', level: 'edit' },
  });
  assert.equal(createRes.statusCode, 201, createRes.body);
  const created = JSON.parse(createRes.body) as { id: string; token: string };

  const rotations = await Promise.all(
    Array.from({ length: 5 }, () =>
      app.inject({
        method: 'POST',
        url: `/connections/${created.id}/rotate`,
        headers: auth(owner.jwt),
      }),
    ),
  );

  const rotatedTokens: string[] = [];
  for (const r of rotations) {
    assert.equal(r.statusCode, 200, r.body);
    rotatedTokens.push((JSON.parse(r.body) as { token: string }).token);
  }

  // Only one active (non-revoked) API token may remain in the workspace for this connection.
  const activeTokens = await superC.query<{ id: string }>(
    `SELECT id FROM api_tokens WHERE workspace_id = $1 AND revoked_at IS NULL`,
    [owner.workspaceId],
  );
  assert.equal(activeTokens.rows.length, 1);

  const connRow = await superC.query<{ token_id: string }>(
    `SELECT token_id FROM connections WHERE id = $1`,
    [created.id],
  );
  assert.equal(connRow.rows[0]?.token_id, activeTokens.rows[0].id);

  // Initial token must be rejected, and exactly one of the 5 rotated tokens must succeed.
  const initialMe = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(created.token) });
  assert.equal(initialMe.statusCode, 401);

  const results = await Promise.all(
    rotatedTokens.map((t) => app.inject({ method: 'GET', url: '/v1/me', headers: auth(t) })),
  );
  const okCount = results.filter((r) => r.statusCode === 200).length;
  const failCount = results.filter((r) => r.statusCode === 401).length;
  assert.equal(okCount, 1);
  assert.equal(failCount, 4);
});

test('2. teamspace webhook deliveries require current teamspace membership for creator', async () => {
  const owner = await registerActor('wh-ts-owner');
  const adminMember = await registerActor('wh-ts-admin');
  await inviteAndAccept(owner, owner.workspaceId, adminMember, 'admin');

  // adminMember creates a teamspace and removes owner from it (so owner is workspace owner, NOT teamspace member).
  const tsRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/teamspaces`,
    headers: auth(adminMember.jwt),
    payload: { name: 'Secret Teamspace' },
  });
  assert.equal(tsRes.statusCode, 200, tsRes.body);
  const ts = JSON.parse(tsRes.body) as { id: string };

  const tsPage = await createPage(adminMember, owner.workspaceId, {
    title: 'Teamspace Secret Page',
    visibility: 'teamspace',
    teamspaceId: ts.id,
  });

  // Both owner (non-member of teamspace) and adminMember (member of teamspace) create webhooks.
  const whOwnerRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/webhooks`,
    headers: auth(owner.jwt),
    payload: { url: 'https://93.184.216.34/owner-hook', events: ['page.update'] },
  });
  assert.equal(whOwnerRes.statusCode, 201, whOwnerRes.body);
  const whOwner = JSON.parse(whOwnerRes.body) as { id: string };

  const whMemberRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/webhooks`,
    headers: auth(adminMember.jwt),
    payload: { url: 'https://93.184.216.34/member-hook', events: ['page.update'] },
  });
  assert.equal(whMemberRes.statusCode, 201, whMemberRes.body);
  const whMember = JSON.parse(whMemberRes.body) as { id: string };

  // Update the teamspace page.
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${tsPage.id}`,
    headers: auth(adminMember.jwt),
    payload: { title: 'Updated Teamspace Page' },
  });
  assert.equal(patchRes.statusCode, 200, patchRes.body);

  const ownerDeliveries = await superC.query<{ id: string }>(
    `SELECT id FROM webhook_deliveries WHERE webhook_id = $1`,
    [whOwner.id],
  );
  assert.equal(ownerDeliveries.rows.length, 0, 'non-member workspace owner webhook must not receive teamspace event');

  const memberDeliveries = await superC.query<{ id: string }>(
    `SELECT id FROM webhook_deliveries WHERE webhook_id = $1`,
    [whMember.id],
  );
  assert.equal(memberDeliveries.rows.length, 1, 'teamspace member webhook should receive teamspace event');
});

test('3. concurrent duplicate page requests with same Idempotency-Key create exactly one copy', async () => {
  const owner = await registerActor('dup-idem');
  const page = await createPage(owner, owner.workspaceId, { title: 'Original Page' });

  const idemKey = `dup-${crypto.randomUUID()}`;
  const responses = await Promise.all(
    Array.from({ length: 5 }, () =>
      app.inject({
        method: 'POST',
        url: `/pages/${page.id}/duplicate`,
        headers: { ...auth(owner.jwt), 'idempotency-key': idemKey },
      }),
    ),
  );

  const createdIds = new Set<string>();
  for (const res of responses) {
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body) as { page: { id: string } };
    createdIds.add(body.page.id);
  }
  assert.equal(createdIds.size, 1, 'all concurrent duplicates must return the same copied page');

  const copies = await superC.query<{ id: string }>(
    `SELECT id FROM pages WHERE workspace_id = $1 AND title LIKE 'Copy of%' AND deleted_at IS NULL`,
    [owner.workspaceId],
  );
  assert.equal(copies.rows.length, 1);
});

test('4. auditConnectionAction rethrows failures when a transaction is supplied', async () => {
  const owner = await registerActor('audit-strict');
  const connRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.jwt),
    payload: { name: 'Audit strict bot', kind: 'custom', level: 'edit' },
  });
  assert.equal(connRes.statusCode, 201, connRes.body);
  const conn = JSON.parse(connRes.body) as { id: string };

  await assert.rejects(
    withIdentity(owner.userId, async (tx) => {
      await tx.page.create({
        data: {
          workspaceId: owner.workspaceId,
          title: 'Should roll back',
          position: 'V',
          createdBy: owner.userId,
          updatedBy: owner.userId,
        },
      });
      await auditConnectionAction(
        {
          ownerUserId: owner.userId,
          connectionId: conn.id,
          workspaceId: owner.workspaceId,
          action: 'not.a.valid.audit.action',
        },
        tx,
      );
    }),
  );

  const rolledBack = await superC.query<{ id: string }>(
    `SELECT id FROM pages WHERE workspace_id = $1 AND title = 'Should roll back'`,
    [owner.workspaceId],
  );
  assert.equal(rolledBack.rows.length, 0);

  // Without tx, auditConnectionAction logs and does not throw.
  await auditConnectionAction({
    ownerUserId: owner.userId,
    connectionId: conn.id,
    workspaceId: owner.workspaceId,
    action: 'not.a.valid.audit.action',
  });
});

test('5. webhook deliveries claim with lease and reclaim expired processing rows', async () => {
  const owner = await registerActor('wh-lease');
  const whRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/webhooks`,
    headers: auth(owner.jwt),
    payload: { url: 'https://93.184.216.34/lease-hook', events: ['page.create'] },
  });
  assert.equal(whRes.statusCode, 201, whRes.body);
  const wh = JSON.parse(whRes.body) as { id: string };

  await createPage(owner, owner.workspaceId, { title: 'Trigger delivery' });

  // First claim sets processing + future processing_until.
  // (The claim is limited to this test's workspace: deliveries other tests leave pending or
  // abandoned in `processing` must not take the batch.)
  const firstClaim = await superC.query<{ id: string }>(
    `SELECT id FROM public.claim_webhook_deliveries(10, ARRAY[$2]::text[]) WHERE webhook_id = $1`,
    [wh.id, owner.workspaceId],
  );
  assert.equal(firstClaim.rows.length, 1);
  const deliveryId = firstClaim.rows[0].id;

  const afterClaim = await superC.query<{ status: string; processing_until: Date | null }>(
    `SELECT status, processing_until FROM webhook_deliveries WHERE id = $1`,
    [deliveryId],
  );
  assert.equal(afterClaim.rows[0]?.status, 'processing');
  assert.ok(afterClaim.rows[0]?.processing_until && afterClaim.rows[0].processing_until.getTime() > Date.now());

  // Active lease is not reclaimed.
  const secondClaim = await superC.query<{ id: string }>(
    `SELECT id FROM public.claim_webhook_deliveries(10, ARRAY[$2]::text[]) WHERE webhook_id = $1`,
    [wh.id, owner.workspaceId],
  );
  assert.equal(secondClaim.rows.length, 0);

  // Expire the lease to simulate a crashed worker, then verify reclaim.
  await superC.query(
    `UPDATE webhook_deliveries SET processing_until = now() - interval '5 seconds' WHERE id = $1`,
    [deliveryId],
  );
  const reclaimed = await superC.query<{ id: string; claim_nonce: string }>(
    `SELECT id, claim_nonce FROM public.claim_webhook_deliveries(10, ARRAY[$2]::text[]) WHERE webhook_id = $1`,
    [wh.id, owner.workspaceId],
  );
  assert.equal(reclaimed.rows.length, 1);
  assert.equal(reclaimed.rows[0].id, deliveryId);

  // Completion clears processing_until.
  await superC.query(
    `SELECT public.complete_webhook_delivery($1, 'delivered', 1, now(), 200, NULL, 10, $2)`,
    [deliveryId, reclaimed.rows[0].claim_nonce],
  );
  const completed = await superC.query<{ status: string; processing_until: Date | null }>(
    `SELECT status, processing_until FROM webhook_deliveries WHERE id = $1`,
    [deliveryId],
  );
  assert.equal(completed.rows[0]?.status, 'delivered');
  assert.equal(completed.rows[0]?.processing_until, null);
});

test('6. concurrent suggestion accepts allow only one 200 and return 409 for contenders', async () => {
  const owner = await registerActor('sugg-race');
  const page = await createPage(owner, owner.workspaceId, { title: 'Suggestion target' });
  const connRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.jwt),
    payload: { name: 'Suggester', kind: 'ai_agent', level: 'suggest' },
  });
  assert.equal(connRes.statusCode, 201, connRes.body);
  const conn = JSON.parse(connRes.body) as { token: string };

  const suggRes = await app.inject({
    method: 'POST',
    url: `/v1/pages/${page.id}/suggestions`,
    headers: auth(conn.token),
    payload: {
      document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Proposed' }] }] },
      summary: 'One change',
    },
  });
  assert.equal(suggRes.statusCode, 201, suggRes.body);
  const suggestionId = (JSON.parse(suggRes.body) as { suggestion: { id: string } }).suggestion.id;

  const accepts = await Promise.all(
    Array.from({ length: 5 }, () =>
      app.inject({
        method: 'POST',
        url: `/suggestions/${suggestionId}/accept`,
        headers: auth(owner.jwt),
      }),
    ),
  );

  const ok = accepts.filter((r) => r.statusCode === 200);
  const conflicts = accepts.filter((r) => r.statusCode === 409);
  assert.equal(ok.length, 1);
  assert.equal(conflicts.length, 4);

  const audits = await superC.query<{ id: string }>(
    `SELECT id FROM audit_log WHERE workspace_id = $1 AND action = 'suggestion.accept' AND target_id = $2`,
    [owner.workspaceId, page.id],
  );
  assert.equal(audits.rows.length, 1);
});

test('7. database_row_values RLS rejects property_id belonging to a different database', async () => {
  const owner = await registerActor('rv-rls');

  const dbARes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.jwt),
    payload: { name: 'DB A' },
  });
  assert.equal(dbARes.statusCode, 200, dbARes.body);
  const dbA = JSON.parse(dbARes.body) as { id: string };

  const dbBRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.jwt),
    payload: { name: 'DB B' },
  });
  assert.equal(dbBRes.statusCode, 200, dbBRes.body);
  const dbB = JSON.parse(dbBRes.body) as { id: string };

  const propARes = await app.inject({
    method: 'POST',
    url: `/databases/${dbA.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'Notes A', type: 'text', config: {} },
  });
  assert.equal(propARes.statusCode, 200, propARes.body);
  const propA = JSON.parse(propARes.body) as { id: string };

  const propBRes = await app.inject({
    method: 'POST',
    url: `/databases/${dbB.id}/properties`,
    headers: auth(owner.jwt),
    payload: { name: 'Notes B', type: 'text', config: {} },
  });
  assert.equal(propBRes.statusCode, 200, propBRes.body);
  const propB = JSON.parse(propBRes.body) as { id: string };

  const rowARes = await app.inject({
    method: 'POST',
    url: `/databases/${dbA.id}/rows`,
    headers: auth(owner.jwt),
    payload: { title: 'Row A' },
  });
  assert.equal(rowARes.statusCode, 200, rowARes.body);
  const rowA = JSON.parse(rowARes.body) as { id: string };

  // Cross-database (rowA + propB) must fail RLS.
  await assert.rejects(
    withIdentity(owner.userId, (tx) =>
      tx.$executeRawUnsafe(
        `INSERT INTO public.database_row_values (page_id, property_id, workspace_id, value)
         VALUES ($1, $2, $3, $4::jsonb)`,
        rowA.id,
        propB.id,
        owner.workspaceId,
        JSON.stringify('cross-db'),
      ),
    ),
  );

  // Same-database (rowA + propA) succeeds.
  await withIdentity(owner.userId, (tx) =>
    tx.$executeRawUnsafe(
      `INSERT INTO public.database_row_values (page_id, property_id, workspace_id, value)
       VALUES ($1, $2, $3, $4::jsonb)`,
      rowA.id,
      propA.id,
      owner.workspaceId,
      JSON.stringify('same-db'),
    ),
  );
});

test('8. hooks rate limiter enforces IP-level bucket and hard cap of 10,000 keys', async () => {
  resetHookRateLimiter();
  const cappedApp = buildApp({ rateLimitMax: 100_000 });
  const limitedHooks = (await import('../src/routes/hooks.ts')).hooksRoutes;
  const subApp = buildApp();
  await subApp.register(
    async (instance) => {
      await limitedHooks(instance, { rateLimitMax: 3 });
    },
    { prefix: '/tight' },
  );

  try {
    // Same IP hitting 3 different connection IDs exhausts the IP bucket on the 4th.
    const body = JSON.stringify({ action: 'create', title: 'Spam' });
    const headers = signWebhookPayload('unused', String(Math.floor(Date.now() / 1000)), body);
    const reqHeaders = {
      'content-type': 'application/json',
      'x-jotbury-signature': headers,
      'x-jotbury-timestamp': String(Math.floor(Date.now() / 1000)),
      'x-jotbury-delivery': `d-${crypto.randomUUID()}`,
    };
    for (let i = 0; i < 3; i++) {
      const r = await subApp.inject({
        method: 'POST',
        url: `/tight/hooks/${crypto.randomUUID()}`,
        remoteAddress: '192.0.2.50',
        headers: reqHeaders,
        payload: body,
      });
      assert.notEqual(r.statusCode, 429);
    }
    const fourth = await subApp.inject({
      method: 'POST',
      url: `/tight/hooks/${crypto.randomUUID()}`,
      remoteAddress: '192.0.2.50',
      headers: reqHeaders,
      payload: body,
    });
    assert.equal(fourth.statusCode, 429);

    // Flood distinct connectionIds & IPs beyond 10,000 and verify hard cap holds.
    resetHookRateLimiter();
    for (let i = 0; i < 5_050; i++) {
      const a = (i >> 8) & 255;
      const b = i & 255;
      await cappedApp.inject({
        method: 'POST',
        url: `/hooks/${crypto.randomUUID()}`,
        remoteAddress: `198.51.${a}.${b}`,
        payload: {},
      });
    }
    assert.ok(getHookRateBucketCount() <= 10_000, `bucket count ${getHookRateBucketCount()} exceeded 10,000`);
  } finally {
    await subApp.close();
    await cappedApp.close();
  }
});
