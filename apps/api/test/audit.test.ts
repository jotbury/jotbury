import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { audit, AUDIT_ACTIONS, scrubMeta, type ActorKind } from '../src/audit.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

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

let superC: pg.Client;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function uniqEmail(prefix = 'aud'): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
}

async function setupUser(app: App, name: string) {
  const email = uniqEmail();
  const password = 'password123!';
  const reqId = `reg-${randomUUID().slice(0, 12)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    headers: { 'x-request-id': reqId },
    payload: { email, password, name },
  });
  assert.equal(reg.statusCode, 200);
  const body = JSON.parse(reg.body) as {
    user: { id: string; email: string; name: string };
    accessToken: string;
    refreshToken: string;
  };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  const ws = JSON.parse(wsRes.body) as Array<{ id: string; name: string }>;
  return {
    email,
    password,
    userId: body.user.id,
    token: body.accessToken,
    refreshToken: body.refreshToken,
    workspaceId: ws[0].id,
    registerReqId: reqId,
  };
}

interface AuditRow {
  id: string;
  workspace_id: string | null;
  actor_user_id: string | null;
  actor_kind: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip: string | null;
  request_id: string | null;
  meta: Record<string, unknown>;
  created_at: Date;
}

async function rowsByRequestId(requestId: string): Promise<AuditRow[]> {
  const r = await superC.query<AuditRow>(`SELECT * FROM audit_log WHERE request_id = $1`, [requestId]);
  return r.rows;
}

test('every auth event writes exactly one audit row with no email, password, or token', async () => {
  const app = buildApp();
  const u = await setupUser(app, 'Audit Auth');
  const newPassword = 'new-password-456!';

  // 1) auth.register
  const regRows = await rowsByRequestId(u.registerReqId);
  assert.equal(regRows.length, 1);
  assert.equal(regRows[0].action, AUDIT_ACTIONS.AUTH_REGISTER);
  assert.equal(regRows[0].actor_user_id, u.userId);
  assert.ok(regRows[0].ip);

  // 2) auth.login.success
  const loginOkId = `login-ok-${randomUUID().slice(0, 12)}`;
  const loginOk = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { 'x-request-id': loginOkId },
    payload: { email: u.email, password: u.password },
  });
  assert.equal(loginOk.statusCode, 200);
  const loginOkBody = JSON.parse(loginOk.body) as { accessToken: string; refreshToken: string };
  const loginOkRows = await rowsByRequestId(loginOkId);
  assert.equal(loginOkRows.length, 1);
  assert.equal(loginOkRows[0].action, AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS);
  assert.equal(loginOkRows[0].actor_user_id, u.userId);

  // 3) auth.login.failure (wrong password for existing user)
  const loginBadId = `login-bad-${randomUUID().slice(0, 12)}`;
  const loginBad = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { 'x-request-id': loginBadId },
    payload: { email: u.email, password: 'wrong-password-999' },
  });
  assert.equal(loginBad.statusCode, 401);
  const loginBadRows = await rowsByRequestId(loginBadId);
  assert.equal(loginBadRows.length, 1);
  assert.equal(loginBadRows[0].action, AUDIT_ACTIONS.AUTH_LOGIN_FAILURE);
  assert.equal(loginBadRows[0].actor_user_id, null);
  const expectedKnownHash = createHash('sha256').update(u.email.toLowerCase()).digest('hex').slice(0, 12);
  assert.equal(loginBadRows[0].meta.emailHash, expectedKnownHash);

  // 4) auth.login.failure (unknown email: same 401 response, no user enumeration)
  const unknownEmail = uniqEmail('nobody');
  const loginUnkId = `login-unk-${randomUUID().slice(0, 12)}`;
  const loginUnk = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { 'x-request-id': loginUnkId },
    payload: { email: unknownEmail, password: 'wrong-password-999' },
  });
  assert.equal(loginUnk.statusCode, 401);
  assert.equal(loginUnk.body, loginBad.body, 'unknown email must return identical 401 body');
  const loginUnkRows = await rowsByRequestId(loginUnkId);
  assert.equal(loginUnkRows.length, 1);
  assert.equal(loginUnkRows[0].action, AUDIT_ACTIONS.AUTH_LOGIN_FAILURE);
  const expectedUnknownHash = createHash('sha256').update(unknownEmail.toLowerCase()).digest('hex').slice(0, 12);
  assert.equal(loginUnkRows[0].meta.emailHash, expectedUnknownHash);

  // 5) auth.refresh
  const refreshId = `refresh-${randomUUID().slice(0, 12)}`;
  const refRes = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { 'x-request-id': refreshId },
    payload: { refreshToken: loginOkBody.refreshToken },
  });
  assert.equal(refRes.statusCode, 200);
  const refBody = JSON.parse(refRes.body) as { accessToken: string; refreshToken: string };
  const refRows = await rowsByRequestId(refreshId);
  assert.equal(refRows.length, 1);
  assert.equal(refRows[0].action, AUDIT_ACTIONS.AUTH_REFRESH);
  assert.equal(refRows[0].actor_user_id, u.userId);

  // 6) auth.logout
  const logoutId = `logout-${randomUUID().slice(0, 12)}`;
  const outRes = await app.inject({
    method: 'POST',
    url: '/auth/logout',
    headers: { 'x-request-id': logoutId },
    payload: { refreshToken: refBody.refreshToken },
  });
  assert.equal(outRes.statusCode, 200);
  const outRows = await rowsByRequestId(logoutId);
  assert.equal(outRows.length, 1);
  assert.equal(outRows[0].action, AUDIT_ACTIONS.AUTH_LOGOUT);

  // 7) auth.password.change
  const cpId = `pwchg-${randomUUID().slice(0, 12)}`;
  const cpRes = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: { ...auth(u.token), 'x-request-id': cpId },
    payload: { currentPassword: u.password, newPassword },
  });
  assert.equal(cpRes.statusCode, 200);
  const cpRows = await rowsByRequestId(cpId);
  assert.equal(cpRows.length, 1);
  assert.equal(cpRows[0].action, AUDIT_ACTIONS.AUTH_PASSWORD_CHANGE);
  assert.equal(cpRows[0].actor_user_id, u.userId);

  // Verify NO email, password, or token ever appears in any of the audit rows.
  const allRows = [
    ...regRows,
    ...loginOkRows,
    ...loginBadRows,
    ...loginUnkRows,
    ...refRows,
    ...outRows,
    ...cpRows,
  ];
  const secrets = [
    u.email,
    unknownEmail,
    u.password,
    newPassword,
    'wrong-password-999',
    u.token,
    u.refreshToken,
    loginOkBody.accessToken,
    loginOkBody.refreshToken,
    refBody.accessToken,
    refBody.refreshToken,
  ];
  for (const row of allRows) {
    const serialized = JSON.stringify(row);
    for (const secret of secrets) {
      assert.equal(serialized.includes(secret), false, `audit row ${row.action} must not contain secret`);
    }
  }
  await app.close();
});

test('GET /workspaces/:id/audit enforces owner/admin access, ip redaction for admin, 403 for member, 404 for non-member, and tenant isolation', async () => {
  const app = buildApp();
  const ownerA = await setupUser(app, 'Owner A');
  const adminA = await setupUser(app, 'Admin A');
  const editorA = await setupUser(app, 'Editor A');
  const outsiderB = await setupUser(app, 'Outsider B');

  // Invite adminA (admin) and editorA (editor) into workspace A.
  for (const [invitee, role] of [
    [adminA, 'admin'],
    [editorA, 'editor'],
  ] as const) {
    const inv = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: auth(ownerA.token),
      payload: { workspaceId: ownerA.workspaceId, email: invitee.email, role },
    });
    assert.equal(inv.statusCode, 200);
    const token = await mailedInviteToken(inv);
    const acc = await app.inject({
      method: 'POST',
      url: '/invites/accept',
      headers: auth(invitee.token),
      payload: { token },
    });
    assert.equal(acc.statusCode, 200);
  }

  // Record workspace-scoped audit events in workspace A and workspace B.
  await audit({
    workspaceId: ownerA.workspaceId,
    actorUserId: ownerA.userId,
    action: AUDIT_ACTIONS.MEMBER_ADD,
    targetType: 'user',
    targetId: adminA.userId,
    ip: '203.0.113.10',
    requestId: 'ws-a-req-0001',
    meta: { role: 'admin' },
  });
  await audit({
    workspaceId: ownerA.workspaceId,
    actorUserId: editorA.userId,
    action: AUDIT_ACTIONS.PAGE_CREATE,
    targetType: 'page',
    targetId: randomUUID(),
    ip: '203.0.113.11',
    requestId: 'ws-a-req-0002',
  });
  await audit({
    workspaceId: outsiderB.workspaceId,
    actorUserId: outsiderB.userId,
    action: AUDIT_ACTIONS.PAGE_DELETE,
    targetType: 'page',
    targetId: randomUUID(),
    ip: '198.51.100.5',
    requestId: 'ws-b-req-0001',
  });

  // Owner sees workspace A rows WITH ip, and never workspace B's rows.
  const ownerRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${ownerA.workspaceId}/audit?limit=10`,
    headers: auth(ownerA.token),
  });
  assert.equal(ownerRes.statusCode, 200);
  const ownerBody = JSON.parse(ownerRes.body) as { items: Array<Record<string, unknown>>; nextBefore: string | null };
  // The real invite create/accept flows above now audit too (invite.create, invite.accept, member.add);
  // assert on the rows this test seeded, identified by request id.
  const seeded = (items: Array<Record<string, unknown>>) =>
    items.filter((i) => typeof i.requestId === 'string' && i.requestId.startsWith('ws-'));
  assert.equal(seeded(ownerBody.items).length, 2);
  assert.ok(ownerBody.items.some((i) => i.action === 'invite.create'), 'real invite flow is audited');
  assert.ok(ownerBody.items.every((i) => i.workspaceId === ownerA.workspaceId));
  assert.ok(ownerBody.items.some((i) => i.ip === '203.0.113.10'), 'owner must see ip');
  assert.ok(!ownerBody.items.some((i) => i.requestId === 'ws-b-req-0001'), 'workspace B rows must never leak');

  // Admin sees workspace A rows WITHOUT ip.
  const adminRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${ownerA.workspaceId}/audit`,
    headers: auth(adminA.token),
  });
  assert.equal(adminRes.statusCode, 200);
  const adminBody = JSON.parse(adminRes.body) as { items: Array<Record<string, unknown>> };
  assert.equal(seeded(adminBody.items).length, 2);
  for (const item of adminBody.items) {
    assert.equal('ip' in item, false, 'admin must never receive ip');
  }

  // Action prefix + actor filters + pagination.
  const filtered = await app.inject({
    method: 'GET',
    url: `/workspaces/${ownerA.workspaceId}/audit?action=member.&actor=${ownerA.userId}`,
    headers: auth(ownerA.token),
  });
  assert.equal(filtered.statusCode, 200);
  const filteredBody = JSON.parse(filtered.body) as { items: Array<Record<string, unknown>> };
  assert.equal(filteredBody.items.length, 1);
  assert.equal(filteredBody.items[0].action, AUDIT_ACTIONS.MEMBER_ADD);

  const page1 = await app.inject({
    method: 'GET',
    url: `/workspaces/${ownerA.workspaceId}/audit?limit=1`,
    headers: auth(ownerA.token),
  });
  assert.equal(page1.statusCode, 200);
  const p1Body = JSON.parse(page1.body) as { items: Array<{ id: string }>; nextBefore: string | null };
  assert.equal(p1Body.items.length, 1);
  assert.ok(p1Body.nextBefore, 'nextBefore must be returned when more rows exist');

  // Plain member (editor) gets 403.
  const editorRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${ownerA.workspaceId}/audit`,
    headers: auth(editorA.token),
  });
  assert.equal(editorRes.statusCode, 403);
  assert.equal(JSON.parse(editorRes.body).error, 'forbidden');

  // Non-member gets 404.
  const outsiderRes = await app.inject({
    method: 'GET',
    url: `/workspaces/${ownerA.workspaceId}/audit`,
    headers: auth(outsiderB.token),
  });
  assert.equal(outsiderRes.statusCode, 404);

  await app.close();
});

test('audit_log is strictly append-only: app role cannot UPDATE or DELETE, auth role cannot SELECT', async () => {
  const app = buildApp();
  const owner = await setupUser(app, 'Append Owner');

  const appendReqId = `append-only-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  await audit({
    workspaceId: owner.workspaceId,
    actorUserId: owner.userId,
    action: AUDIT_ACTIONS.PAGE_CREATE,
    requestId: appendReqId,
  });
  const rows = await rowsByRequestId(appendReqId);
  assert.equal(rows.length, 1);
  const rowId = rows[0].id;

  // App role UPDATE must fail with permission denied.
  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        tx.$executeRawUnsafe(`UPDATE audit_log SET action = 'tampered' WHERE id = $1`, rowId),
      ),
    /permission denied/i,
  );

  // App role DELETE must fail with permission denied.
  await assert.rejects(
    () =>
      withIdentity(owner.userId, (tx) =>
        tx.$executeRawUnsafe(`DELETE FROM audit_log WHERE id = $1`, rowId),
      ),
    /permission denied/i,
  );

  // Auth role SELECT must fail with permission denied (INSERT-only).
  await assert.rejects(
    () => appAuthPrisma.$queryRawUnsafe(`SELECT id FROM audit_log LIMIT 1`),
    /permission denied/i,
  );

  await app.close();
});

test('audit() swallows failures by default, propagates with tx + strict, and scrubs meta', async () => {
  const errLines: string[] = [];
  const origErr = console.error;
  console.error = (...a: unknown[]) => void errLines.push(a.map(String).join(' '));
  try {
    // Bad actorKind enum: must NOT throw when strict is not set.
    await audit({
      action: 'test.bad.enum',
      actorKind: 'not-a-valid-kind' as ActorKind,
    });
    assert.equal(errLines.length, 1);
    const parsed = JSON.parse(errLines[0]) as { msg: string; action: string };
    assert.equal(parsed.msg, 'audit write failed');
    assert.equal(parsed.action, 'test.bad.enum');

    // Oversized meta + forbidden keys + secret values: must scrub cleanly and succeed.
    const bigMeta: Record<string, unknown> = {
      password: 'should-be-dropped',
      accessToken: 'should-be-dropped',
      clientSecret: 'should-be-dropped',
      authorization: 'Bearer dropped',
      note: 'user alice@example.com sent Bearer secret123 ' + 'x'.repeat(250),
    };
    for (let i = 0; i < 30; i++) {
      bigMeta[`k${i}`] = `val-${i}`;
    }
    const scrubbed = scrubMeta(bigMeta);
    assert.equal('password' in scrubbed, false);
    assert.equal('accessToken' in scrubbed, false);
    assert.equal('clientSecret' in scrubbed, false);
    assert.equal('authorization' in scrubbed, false);
    assert.ok(Object.keys(scrubbed).length <= 20, 'meta capped at 20 keys');
    assert.equal(String(scrubbed.note).includes('alice@example.com'), false);
    assert.equal(String(scrubbed.note).includes('secret123'), false);
    assert.ok(String(scrubbed.note).length <= 200, 'meta string values capped at 200 chars');

    // Strict mode with tx: error must propagate.
    const fakeTx = {
      $queryRawUnsafe: async () => {
        throw new Error('simulated db error');
      },
      $executeRawUnsafe: async () => {
        throw new Error('simulated db error');
      },
    } as unknown as Parameters<typeof audit>[1];
    await assert.rejects(
      () => audit({ workspaceId: 'ws-1', actorUserId: 'u-1', action: AUDIT_ACTIONS.PAGE_CREATE }, fakeTx, { strict: true }),
      /simulated db error/,
    );
    // Actions outside the allowlist are rejected even in strict mode.
    await assert.rejects(
      () => audit({ workspaceId: 'ws-1', actorUserId: 'u-1', action: 'test.strict' }, fakeTx, { strict: true }),
      /invalid action/,
    );
  } finally {
    console.error = origErr;
  }
});

test('POST /client-errors logs one scrubbed warn line, strips url query, enforces body limit and rate limit', async () => {
  const app = buildApp({ rateLimitMax: 100 });
  const warnLines: string[] = [];
  const origWarn = console.warn;
  const origLevel = process.env.LOG_LEVEL;
  console.warn = (...a: unknown[]) => void warnLines.push(a.map(String).join(' '));
  try {
    delete process.env.LOG_LEVEL;
    const stackLines = Array.from({ length: 12 }, (_, i) => `at fn${i} (app.ts:${i}:1) Bearer tok${i}`).join('\n');
    const res = await app.inject({
      method: 'POST',
      url: '/client-errors',
      headers: { 'x-request-id': 'client-err-req-1' },
      payload: {
        message: 'Crash with token=supersecret123 and alice@example.com',
        stack: stackLines,
        url: 'https://jotbury.example.com/pages/abc?token=leak#frag',
        ref: 'ABCD1234',
      },
    });
    assert.equal(res.statusCode, 204);
    assert.equal(warnLines.length, 1);
    const line = JSON.parse(warnLines[0]) as {
      level: string;
      msg: string;
      requestId: string;
      message: string;
      stack: string[];
      url: string;
      ref: string;
    };
    assert.equal(line.level, 'warn');
    assert.equal(line.msg, 'client error');
    assert.equal(line.requestId, 'client-err-req-1');
    assert.equal(line.ref, 'ABCD1234');
    assert.equal(line.message.includes('supersecret123'), false, 'token in message must be scrubbed');
    assert.equal(line.message.includes('alice@example.com'), false, 'email in message must be scrubbed');
    assert.equal(line.url, '/pages/abc', 'url query and hash must be stripped');
    assert.equal(line.stack.length, 8, 'stack capped at 8 frames');
    assert.equal(line.stack.some((s) => s.includes('tok0')), false, 'stack frames must be scrubbed');

    // Oversize body (> 8 KB) -> 413.
    const huge = await app.inject({
      method: 'POST',
      url: '/client-errors',
      payload: { message: 'x', stack: 'a'.repeat(9000) },
    });
    assert.ok(huge.statusCode === 413 || huge.statusCode === 400, `expected 413/400, got ${huge.statusCode}`);

    // Zod max length violation -> 400.
    const tooLongMsg = await app.inject({
      method: 'POST',
      url: '/client-errors',
      payload: { message: 'm'.repeat(301) },
    });
    assert.equal(tooLongMsg.statusCode, 400);

    // Per-route rate limit: 10/min per IP (we already sent 1 valid + 1 invalid 400 = 2 requests to this route;
    // keep sending until 429 triggers within 11 total requests).
    let got429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await app.inject({
        method: 'POST',
        url: '/client-errors',
        payload: { message: `err ${i}` },
      });
      if (r.statusCode === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'POST /client-errors must enforce 10/min per-IP rate limit');
  } finally {
    console.warn = origWarn;
    if (origLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = origLevel;
  }
  await app.close();
});

test('SQL is_valid_audit_action allowlist matches AUDIT_ACTIONS exactly', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../prisma/rls.sql', import.meta.url), 'utf8');
  const m = sql.match(/FUNCTION public\.is_valid_audit_action[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/);
  assert.ok(m, 'is_valid_audit_action definition found in rls.sql');
  const sqlActions = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
  const tsActions = Object.values(AUDIT_ACTIONS).sort();
  assert.deepEqual(sqlActions, tsActions);
});
