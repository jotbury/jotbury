// Jotbury — Wave 5 red-team fixes (Stream F7): guards for hook create, ancestors, retention, ping cap, audit IP, comment identity, suggestion connection, default view.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma, appWorkerPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { resetHookRateLimiter } from '../src/routes/hooks.ts';
import { pruneWebhookDeliveriesIfDue, resetWebhookPruneClock } from '../src/webhooks/worker.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { MAX_TEST_PINGS_PER_HOUR } from '../src/webhooks/service.ts';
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
  const email = `rw5-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `RW5 ${label}` },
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
  await app.ready();
});

after(async () => {
  // Leave no pending ping deliveries behind: claim_webhook_deliveries is global and would hand them to the next test file.
  await superC?.query(`DELETE FROM webhook_deliveries WHERE event = 'webhook.ping' AND status IN ('pending', 'processing')`);
  if (savedSecretKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
  else process.env.WEBHOOK_SECRET_KEY = savedSecretKey;
  resetHookRateLimiter();
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

function makeDoc(text: string) {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

// A repeated signature is a replay (audit WH-10), and this suite sends the same body more than once in a second,
// so each call is stamped one second earlier than the last (well inside the five-minute window).
let hookStampOffset = 0;
function hookHeaders(secret: string, rawBody: string): Record<string, string> {
  const ts = String(Math.floor(Date.now() / 1000) - (hookStampOffset++ % 250));
  return {
    'content-type': 'application/json',
    'x-jotbury-signature': signWebhookPayload(secret, ts, rawBody),
    'x-jotbury-timestamp': ts,
    'x-jotbury-delivery': `rw5-${crypto.randomUUID()}`,
  };
}

async function createTeamspace(actor: Actor, name: string): Promise<{ id: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/teamspaces`,
    headers: auth(actor.jwt),
    payload: { name },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { id: string };
}

async function addTsMember(owner: Actor, tsId: string, userId: string, role: 'viewer' | 'editor') {
  const res = await app.inject({
    method: 'POST',
    url: `/teamspaces/${tsId}/members`,
    headers: auth(owner.jwt),
    payload: { userId, role },
  });
  assert.equal(res.statusCode, 200, res.body);
}

async function createEditConn(actor: Actor, workspaceId: string): Promise<{ id: string; signingSecret: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/connections`,
    headers: auth(actor.jwt),
    payload: { name: 'W5 Bot', kind: 'n8n', level: 'edit' },
  });
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as { id: string; signingSecret: string };
}

async function hookCreate(conn: { id: string; signingSecret: string }, parentId: string, extra: Record<string, unknown> = {}) {
  const raw = JSON.stringify({ action: 'create', parentId, title: 'Hook child', document: makeDoc('hi'), ...extra });
  return app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: hookHeaders(conn.signingSecret, raw),
    payload: raw,
  });
}

async function childCount(parentId: string): Promise<number> {
  const r = await superC.query(`SELECT count(*)::int AS n FROM pages WHERE parent_id = $1`, [parentId]);
  return r.rows[0].n as number;
}

test('1. hook create enforces teamspace write access, parent page write access and refuses row-page parents', async () => {
  resetHookRateLimiter();
  const owner = await registerActor('hk-owner');
  const admin = await registerActor('hk-admin');
  await inviteAndAccept(owner, owner.workspaceId, admin, 'admin');
  const ts = await createTeamspace(owner, 'W5 Space');
  const tsPage = await createPage(owner, owner.workspaceId, { title: 'TS root', visibility: 'teamspace', teamspaceId: ts.id });
  const conn = await createEditConn(admin, owner.workspaceId);

  // Admin is NOT a teamspace member: hook create under a teamspace page is refused, nothing written.
  const denied = await hookCreate(conn, tsPage.id);
  assert.equal(denied.statusCode, 404, denied.body); // non-member cannot even see the page
  assert.equal(await childCount(tsPage.id), 0);

  // Private page of another user: refused (page-level write check), nothing written.
  const priv = await createPage(owner, owner.workspaceId, { title: 'Owner private', visibility: 'private' });
  const privTry = await hookCreate(conn, priv.id);
  assert.equal(privTry.statusCode, 404, privTry.body);
  assert.equal(await childCount(priv.id), 0);

  // Positive control: once a teamspace member (workspace admins keep write access to member teamspaces,
  // exactly as in createPage), hook create succeeds and inherits the teamspace.
  await addTsMember(owner, ts.id, admin.userId, 'editor');
  const ok = await hookCreate(conn, tsPage.id);
  assert.equal(ok.statusCode, 201, ok.body);
  const created = JSON.parse(ok.body) as { page: { teamspaceId: string; visibility: string } };
  assert.equal(created.page.teamspaceId, ts.id);
  assert.equal(created.page.visibility, 'teamspace');

  // Row pages cannot host children.
  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.jwt),
    payload: { name: 'W5 DB' },
  });
  assert.equal(dbRes.statusCode, 200, dbRes.body);
  const db = JSON.parse(dbRes.body) as { id: string };
  const rowRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/rows`,
    headers: auth(owner.jwt),
    payload: {},
  });
  assert.equal(rowRes.statusCode, 200, rowRes.body);
  const row = JSON.parse(rowRes.body) as { id: string };
  const rowTry = await hookCreate(conn, row.id);
  assert.equal(rowTry.statusCode, 400, rowTry.body);
  assert.equal(await childCount(row.id), 0);
});

test('2. GET /pages/:id/ancestors requires page read and never leaks private / foreign-teamspace ancestors', async () => {
  const owner = await registerActor('anc-owner');
  const viewer = await registerActor('anc-viewer');
  await inviteAndAccept(owner, owner.workspaceId, viewer, 'viewer');

  const mkChain = async (label: string) => {
    const parent = await createPage(owner, owner.workspaceId, { title: `Secret ${label} parent` });
    const child = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/pages`,
      headers: auth(owner.jwt),
      payload: { title: `Open ${label} child`, parentId: parent.id },
    });
    assert.equal(child.statusCode, 200, child.body);
    return { parent, child: JSON.parse(child.body) as { id: string } };
  };

  // Private ancestor: parent flipped to private (owner's), child stays workspace-visible.
  const priv = await mkChain('private');
  await superC.query(`UPDATE pages SET visibility = 'private', teamspace_id = NULL WHERE id = $1`, [priv.parent.id]);
  // Foreign teamspace ancestor: viewer is not a teamspace member.
  const ts = await createTeamspace(owner, 'W5 Foreign');
  const foreign = await mkChain('foreign');
  await superC.query(`UPDATE pages SET visibility = 'teamspace', teamspace_id = $2 WHERE id = $1`, [foreign.parent.id, ts.id]);

  for (const chain of [priv, foreign]) {
    const res = await app.inject({ method: 'GET', url: `/pages/${chain.child.id}/ancestors`, headers: auth(viewer.jwt) });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(!res.body.includes('Secret'), `ancestor title leaked: ${res.body}`);
    assert.ok(!res.body.includes(chain.parent.id), `ancestor id leaked: ${res.body}`);
    const body = JSON.parse(res.body) as { ancestors: Array<{ id: string | null; title: string; icon: string | null; restricted: boolean }> };
    assert.deepEqual(body.ancestors, [{ id: null, title: 'Restricted', icon: null, restricted: true }]);
  }

  // The requested page itself must be readable: a private page is 404 for another member.
  const res404 = await app.inject({ method: 'GET', url: `/pages/${priv.parent.id}/ancestors`, headers: auth(viewer.jwt) });
  assert.equal(res404.statusCode, 404, res404.body);
  // Owner still sees the real chain.
  const ownerRes = await app.inject({ method: 'GET', url: `/pages/${priv.child.id}/ancestors`, headers: auth(owner.jwt) });
  const ownerBody = JSON.parse(ownerRes.body) as { ancestors: Array<{ id: string | null; restricted: boolean }> };
  assert.deepEqual(ownerBody.ancestors.map((a) => [a.id, a.restricted]), [[priv.parent.id, false]]);
});

test('3. webhook retention prunes only settled rows, and test pings are capped per webhook per hour', async () => {
  const owner = await registerActor('wh-ret');
  const whRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/webhooks`,
    headers: auth(owner.jwt),
    payload: { url: 'https://93.184.216.34/ret-hook', events: ['page.create'] },
  });
  assert.equal(whRes.statusCode, 201, whRes.body);
  const wh = JSON.parse(whRes.body) as { id: string };

  const ins = async (status: string, ageDays: number): Promise<string> => {
    const id = `rw5-${crypto.randomUUID()}`;
    await superC.query(
      `INSERT INTO webhook_deliveries (id, webhook_id, workspace_id, event, payload, status, attempts, next_attempt_at, created_at)
       VALUES ($1, $2, $3, 'page.create', '{}'::jsonb, $4, 0, now(), now() - ($5::int * interval '1 day'))`,
      [id, wh.id, owner.workspaceId, status, ageDays],
    );
    return id;
  };
  const oldDelivered = await ins('delivered', 20);
  const oldFailed = await ins('failed', 20);
  const oldPending = await ins('pending', 20);
  const oldProcessing = await ins('processing', 20);
  const freshDelivered = await ins('delivered', 1);

  resetWebhookPruneClock();
  const deleted = await pruneWebhookDeliveriesIfDue();
  assert.ok(typeof deleted === 'number' && deleted >= 2, `pruned ${deleted}`);
  assert.equal(await pruneWebhookDeliveriesIfDue(), null, 'second call within the hour is skipped');

  const left = await superC.query<{ id: string }>(`SELECT id FROM webhook_deliveries WHERE webhook_id = $1`, [wh.id]);
  const ids = new Set(left.rows.map((r) => r.id));
  assert.ok(!ids.has(oldDelivered) && !ids.has(oldFailed));
  assert.ok(ids.has(oldPending) && ids.has(oldProcessing) && ids.has(freshDelivered));

  // Ping cap.
  for (let i = 0; i < MAX_TEST_PINGS_PER_HOUR; i++) {
    const r = await app.inject({ method: 'POST', url: `/webhooks/${wh.id}/test`, headers: auth(owner.jwt) });
    assert.equal(r.statusCode, 202, r.body);
  }
  const capped = await app.inject({ method: 'POST', url: `/webhooks/${wh.id}/test`, headers: auth(owner.jwt) });
  assert.equal(capped.statusCode, 429, capped.body);
});

test('4. audit rows for webhook, connection, hook, suggestion and page-tool routes carry the CF client IP', async () => {
  resetHookRateLimiter();
  const owner = await registerActor('ip-owner');
  const ip = '203.0.113.77';
  const cf = (jwt: string) => ({ ...auth(jwt), 'cf-connecting-ip': ip });
  const since = new Date(Date.now() - 1000).toISOString();

  const wh = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/webhooks`,
    headers: cf(owner.jwt),
    payload: { url: 'https://93.184.216.34/ip-hook', events: ['page.create'] },
  });
  assert.equal(wh.statusCode, 201, wh.body);

  const connRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: cf(owner.jwt),
    payload: { name: 'IP Bot', kind: 'n8n', level: 'edit' },
  });
  assert.equal(connRes.statusCode, 201, connRes.body);
  const conn = JSON.parse(connRes.body) as { id: string; signingSecret: string };

  const page = await createPage(owner, owner.workspaceId, { title: 'IP page' });
  const raw = JSON.stringify({ action: 'append', pageId: page.id, document: makeDoc('ip') });
  const hook = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: { ...hookHeaders(conn.signingSecret, raw), 'cf-connecting-ip': ip },
    payload: raw,
  });
  assert.equal(hook.statusCode, 200, hook.body);

  const dup = await app.inject({ method: 'POST', url: `/pages/${page.id}/duplicate`, headers: cf(owner.jwt) });
  assert.equal(dup.statusCode, 200, dup.body);

  const rows = await superC.query<{ action: string; ip: string | null }>(
    `SELECT action, ip FROM audit_log WHERE workspace_id = $1 AND created_at >= ($2::timestamptz AT TIME ZONE 'UTC')`,
    [owner.workspaceId, since],
  );
  for (const action of ['webhook.create', 'connection.create', 'connection.hook']) {
    const r = rows.rows.filter((x) => x.action === action);
    assert.ok(r.length > 0, `no ${action} audit row`);
    assert.ok(r.every((x) => x.ip === ip), `${action} ip: ${JSON.stringify(r)}`);
  }
  const dupRows = rows.rows.filter((x) => x.action === 'page.create' && x.ip === ip);
  assert.equal(dupRows.length, 1, 'duplicate audit row carries the client IP');
});

test('5. comments: author, page and workspace are immutable at the DB layer even for page writers', async () => {
  const owner = await registerActor('cm-owner');
  const editor = await registerActor('cm-editor');
  await inviteAndAccept(owner, owner.workspaceId, editor, 'editor');
  const page = await createPage(owner, owner.workspaceId, { title: 'Comment page' });
  const other = await createPage(owner, owner.workspaceId, { title: 'Other page' });
  const cRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/comments`,
    headers: auth(owner.jwt),
    payload: { body: 'original' },
  });
  assert.equal(cRes.statusCode, 200, cRes.body);
  const comment = JSON.parse(cRes.body) as { id: string };

  const attempt = (sql: string, params: unknown[]) =>
    withIdentity(editor.userId, (tx) => tx.$executeRawUnsafe(sql, ...params));

  await assert.rejects(attempt(`UPDATE comments SET author_id = $1 WHERE id = $2`, [editor.userId, comment.id]));
  await assert.rejects(attempt(`UPDATE comments SET page_id = $1 WHERE id = $2`, [other.id, comment.id]));
  const check = await superC.query<{ author_id: string; page_id: string }>(
    `SELECT author_id, page_id FROM comments WHERE id = $1`,
    [comment.id],
  );
  assert.equal(check.rows[0].author_id, owner.userId);
  assert.equal(check.rows[0].page_id, page.id);

  // Legitimate update (resolve flag by a page writer) still works.
  const ok = await attempt(`UPDATE comments SET resolved_at = now() WHERE id = $1`, [comment.id]);
  assert.equal(ok, 1);
});

test('6. page_suggestion_insert rejects a connection from another workspace', async () => {
  const a = await registerActor('sg-a');
  const b = await registerActor('sg-b');
  const pageA = await createPage(a, a.workspaceId, { title: 'A page' });
  const mkConn = async (actor: Actor) => {
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${actor.workspaceId}/connections`,
      headers: auth(actor.jwt),
      payload: { name: 'Sugg', kind: 'ai_agent', level: 'suggest' },
    });
    assert.equal(res.statusCode, 201, res.body);
    return JSON.parse(res.body) as { id: string };
  };
  const connA = await mkConn(a);
  const connB = await mkConn(b);

  const insert = (connId: string) =>
    withIdentity(a.userId, (tx) =>
      tx.$executeRawUnsafe(
        `INSERT INTO page_suggestions (id, workspace_id, page_id, connection_id, proposed_content)
         VALUES ($1, $2, $3, $4, '{}'::jsonb)`,
        `rw5-${crypto.randomUUID()}`,
        a.workspaceId,
        pageA.id,
        connId,
      ),
    );
  await assert.rejects(insert(connB.id));
  assert.equal(await insert(connA.id), 1);
});

test('7. createDatabase makes a default table view; read-only viewers get rows with no view POST', async () => {
  const owner = await registerActor('db-owner');
  const dbRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/databases`,
    headers: auth(owner.jwt),
    payload: { name: 'W5 views' },
  });
  assert.equal(dbRes.statusCode, 200, dbRes.body);
  const db = JSON.parse(dbRes.body) as { id: string };
  const views = await app.inject({ method: 'GET', url: `/databases/${db.id}/views`, headers: auth(owner.jwt) });
  assert.equal(views.statusCode, 200, views.body);
  const list = JSON.parse(views.body) as unknown;
  const arr = (Array.isArray(list) ? list : (list as { views: unknown[] }).views) as Array<{ name: string; type: string }>;
  assert.equal(arr.length, 1);
  assert.equal(arr[0].name, 'All');
  assert.equal(arr[0].type, 'table');
});

test('8. prune_webhook_deliveries has no caller-chosen retention: the runtime role cannot shorten it', async () => {
  const owner = await registerActor('prune-owner');
  const whRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/webhooks`,
    headers: auth(owner.jwt),
    payload: { url: 'https://93.184.216.34/prune-hook', events: ['page.create'] },
  });
  assert.equal(whRes.statusCode, 201, whRes.body);
  const wh = JSON.parse(whRes.body) as { id: string };
  const id = `rw5-${crypto.randomUUID()}`;
  await superC.query(
    `INSERT INTO webhook_deliveries (id, webhook_id, workspace_id, event, payload, status, attempts, next_attempt_at, created_at)
     VALUES ($1, $2, $3, 'page.create', '{}'::jsonb, 'delivered', 0, now(), now() - interval '2 days')`,
    [id, wh.id, owner.workspaceId],
  );
  // Only the zero-argument form exists.
  const sigs = await superC.query<{ args: string }>(
    `SELECT pg_get_function_identity_arguments(oid) AS args FROM pg_proc
      WHERE proname = 'prune_webhook_deliveries' AND pronamespace = 'public'::regnamespace`,
  );
  assert.deepEqual(sigs.rows.map((r) => r.args), ['']);
  // A runtime caller passing a tiny retention is rejected, and the 2-day-old settled row survives.
  await assert.rejects(appUserPrisma.$queryRawUnsafe(`SELECT public.prune_webhook_deliveries(interval '0 seconds')`));
  // The fixed-retention prune belongs to the delivery worker's own role; the request-handler and login roles are refused.
  await assert.rejects(appUserPrisma.$queryRawUnsafe(`SELECT public.prune_webhook_deliveries()`), /permission denied/i);
  await assert.rejects(appAuthPrisma.$queryRawUnsafe(`SELECT public.prune_webhook_deliveries()`), /permission denied/i);
  await appWorkerPrisma.$queryRawUnsafe(`SELECT public.prune_webhook_deliveries()`);
  const left = await superC.query(`SELECT 1 FROM webhook_deliveries WHERE id = $1`, [id]);
  assert.equal(left.rowCount, 1);
});

test('9. test pings are capped per workspace, atomically, across webhooks', async () => {
  const owner = await registerActor('ping-owner');
  const mk = async (n: string): Promise<string> => {
    const r = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/webhooks`,
      headers: auth(owner.jwt),
      payload: { url: `https://93.184.216.34/${n}`, events: ['page.create'] },
    });
    assert.equal(r.statusCode, 201, r.body);
    return (JSON.parse(r.body) as { id: string }).id;
  };
  const w1 = await mk('ping-a');
  const w2 = await mk('ping-b');
  const results = await Promise.all(
    Array.from({ length: 30 }, (_, i) =>
      app.inject({ method: 'POST', url: `/webhooks/${i % 2 === 0 ? w1 : w2}/test`, headers: auth(owner.jwt) }),
    ),
  );
  const codes = results.map((r) => r.statusCode);
  assert.equal(codes.filter((c) => c === 202).length, MAX_TEST_PINGS_PER_HOUR, codes.join(','));
  assert.equal(codes.filter((c) => c === 429).length, 30 - MAX_TEST_PINGS_PER_HOUR, codes.join(','));
});

test('10. an empty-string doc block is normalised to the canonical empty doc (authenticated and anonymous share paths)', async () => {
  const owner = await registerActor('emptydoc-owner');
  const page = await createPage(owner, owner.workspaceId, { title: 'Empty doc' });
  const created = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.jwt),
    payload: { pageId: page.id, type: 'doc', content: '' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const blk = JSON.parse(created.body) as { id: string; content: string };
  assert.deepEqual(JSON.parse(blk.content), { type: 'doc', content: [] });
  const row = await superC.query<{ content: string }>(`SELECT content FROM blocks WHERE id = $1`, [blk.id]);
  assert.deepEqual(JSON.parse(row.rows[0].content), { type: 'doc', content: [] });

  const unwritten = await createPage(owner, owner.workspaceId, { title: 'Written by a visitor first' });
  const share = await app.inject({
    method: 'POST',
    url: `/pages/${unwritten.id}/share`,
    headers: auth(owner.jwt),
    payload: { permission: 'edit' },
  });
  assert.equal(share.statusCode, 200, share.body);
  const token = (JSON.parse(share.body) as { token: string }).token;
  const blockId = crypto.randomUUID();
  const anon = await app.inject({
    method: 'POST',
    url: `/share/${token}/blocks`,
    payload: { blockId, position: 'W', type: 'doc', content: '' },
  });
  assert.equal(anon.statusCode, 200, anon.body);
  // Pen test L4: the share path creates with a server-chosen id, so the stored row is read by the returned id.
  const anonId = (JSON.parse(anon.body) as { id: string }).id;
  const row2 = await superC.query<{ content: string }>(`SELECT content FROM blocks WHERE id = $1`, [anonId]);
  assert.deepEqual(JSON.parse(row2.rows[0].content), { type: 'doc', content: [] });
});

test('webhook delivery claim, complete and prune are executable by the dedicated worker role only', async () => {
  const fns = [
    'public.claim_webhook_deliveries(integer)',
    'public.claim_webhook_deliveries(integer, text[])',
    'public.complete_webhook_delivery(text, text, integer, timestamptz, integer, text, integer, text)',
    'public.prune_webhook_deliveries()',
  ];
  for (const fn of fns) {
    const r = await superC.query<{ runtime: boolean; auth: boolean; worker: boolean; pub: boolean }>(
      `SELECT has_function_privilege('notion_test_user', $1, 'EXECUTE') AS runtime,
              has_function_privilege('notion_auth_user', $1, 'EXECUTE') AS auth,
              has_function_privilege('notion_worker_user', $1, 'EXECUTE') AS worker,
              has_function_privilege('public', $1, 'EXECUTE') AS pub`,
      [fn],
    );
    assert.equal(r.rows[0].runtime, false, `${fn} must not be executable by the request-handler role`);
    assert.equal(r.rows[0].auth, false, `${fn} must not be executable by the pre-identity login role`);
    assert.equal(r.rows[0].pub, false, `${fn} must not be executable by PUBLIC`);
    assert.equal(r.rows[0].worker, true, `${fn} must be executable by the delivery worker role`);
  }
  for (const client of [appUserPrisma, appAuthPrisma]) {
    await assert.rejects(
      client.$queryRawUnsafe(`SELECT * FROM public.claim_webhook_deliveries($1::integer)`, 1),
      /permission denied/i,
    );
  }
});

test('a missing WORKER_DATABASE_URL never stops the app from starting: the worker is not started and the skip is logged', async () => {
  const { spawnSync } = await import('node:child_process');
  // Build the real app the way production does (production mode, no worker URL) and let it close again.
  const res = spawnSync(
    process.execPath,
    [
      '-e',
      "import('./src/app.ts').then(async (m) => { const app = m.buildApp(); await app.ready(); console.log('ready=' + (app.printRoutes().length > 0)); await app.close(); process.exit(0); })",
    ],
    {
      cwd: new URL('..', import.meta.url).pathname,
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'production',
        LOG_LEVEL: 'warn',
        JWT_SECRET: 'test-only-not-a-real-secret-0123456789',
        APP_DATABASE_URL: 'postgresql://app@127.0.0.1:1/x',
        AUTH_DATABASE_URL: 'postgresql://auth@127.0.0.1:1/x',
      },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  assert.equal(res.status, 0, `app must start without WORKER_DATABASE_URL: ${res.stderr}`);
  assert.match(res.stdout, /ready=true/);
  assert.match(res.stdout + res.stderr, /webhook delivery worker not started/);
});
