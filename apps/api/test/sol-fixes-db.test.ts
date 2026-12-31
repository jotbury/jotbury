// Jotbury — Stream F1 database security fixes regression suite.
// Every test is designed to fail if its corresponding DB/API guard is removed.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { AUDIT_ACTIONS } from '../src/audit.ts';
import { sendMail } from '../src/mail/mailer.ts';
import { hashRecipient } from '../src/mail/outbox.ts';
import { startFakeSmtp } from './fake-smtp.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  personalWorkspaceId: string;
}

const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgresql://notion_test_user@127.0.0.1:5432/notion_test';
const AUTH_URL =
  process.env.AUTH_DATABASE_URL ?? 'postgresql://notion_auth_user@127.0.0.1:5432/notion_test';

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

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `solf1-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `SolF1 ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    personalWorkspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  app: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

let app: App;
let superC: pg.Client;
let appC: pg.Client;
let authC: pg.Client;

before(async () => {
  app = buildApp();
  await app.ready();
  superC = new pg.Client(SUPER_CFG);
  appC = new pg.Client(pgConfig(APP_URL));
  authC = new pg.Client(pgConfig(AUTH_URL));
  await superC.connect();
  await appC.connect();
  await authC.connect();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appC?.end();
  await authC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

// ---------------------------------------------------------------------------
// 1. page_share_select RLS and getShare()
// ---------------------------------------------------------------------------
test('1. page_share_select and getShare(): viewers/commenters cannot read share rows or tokens', async () => {
  const owner = await registerActor(app, 's1-owner');
  const editor = await registerActor(app, 's1-editor');
  const commenter = await registerActor(app, 's1-commenter');
  const viewer = await registerActor(app, 's1-viewer');
  const outsider = await registerActor(app, 's1-outsider');
  const wsId = owner.personalWorkspaceId;

  await inviteAndAccept(app, owner, wsId, editor, 'editor');
  await inviteAndAccept(app, owner, wsId, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsId, viewer, 'viewer');

  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: wsId, title: 'Shared Edit Page' },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const pageId = (JSON.parse(pageRes.body) as { id: string }).id;

  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token: editToken } = JSON.parse(shareRes.body) as { token: string };
  assert.ok(editToken);

  // Viewer and commenter get 403 from GET /pages/:id/share and 0 rows via RLS.
  for (const actor of [viewer, commenter]) {
    const httpRes = await app.inject({
      method: 'GET',
      url: `/pages/${pageId}/share`,
      headers: auth(actor.token),
    });
    // Intentional behaviour change (qa-roles): non-managers get 403, not 200 { shared: false }.
    assert.equal(httpRes.statusCode, 403, httpRes.body);
    const body = JSON.parse(httpRes.body) as { shared?: boolean; token?: string };
    assert.equal(body.token, undefined, 'viewer/commenter must never receive edit token');

    const dbRows = await withIdentity(actor.userId, (tx) =>
      tx.pageShare.findMany({ where: { pageId } }),
    );
    assert.equal(dbRows.length, 0, 'RLS page_share_select must hide share rows from viewer/commenter');
  }

  // Editor and owner CAN read the share row and token.
  for (const actor of [editor, owner]) {
    const httpRes = await app.inject({
      method: 'GET',
      url: `/pages/${pageId}/share`,
      headers: auth(actor.token),
    });
    assert.equal(httpRes.statusCode, 200, httpRes.body);
    const body = JSON.parse(httpRes.body) as { shared: boolean; token?: string };
    assert.equal(body.shared, true);
    assert.equal(body.token, editToken);

    const dbRows = await withIdentity(actor.userId, (tx) =>
      tx.pageShare.findMany({ where: { pageId } }),
    );
    assert.equal(dbRows.length, 1);
  }

  // Outsider gets 404 from HTTP and 0 rows from RLS.
  const outHttp = await app.inject({
    method: 'GET',
    url: `/pages/${pageId}/share`,
    headers: auth(outsider.token),
  });
  assert.equal(outHttp.statusCode, 404);
  const outDb = await withIdentity(outsider.userId, (tx) =>
    tx.pageShare.findMany({ where: { pageId } }),
  );
  assert.equal(outDb.length, 0);
});

// ---------------------------------------------------------------------------
// 2. workspace_members direct write revoke + SECURITY DEFINER + concurrency
// ---------------------------------------------------------------------------
test('2. workspace_members: direct INSERT/UPDATE/DELETE revoked; definer functions enforce rules and serialize concurrent last-owner races', async () => {
  const owner1 = await registerActor(app, 's2-owner1');
  const owner2 = await registerActor(app, 's2-owner2');
  const admin = await registerActor(app, 's2-admin');
  const editor = await registerActor(app, 's2-editor');
  const wsId = owner1.personalWorkspaceId;

  await inviteAndAccept(app, owner1, wsId, owner2, 'owner');
  await inviteAndAccept(app, owner1, wsId, admin, 'admin');
  await inviteAndAccept(app, owner1, wsId, editor, 'editor');

  // Direct INSERT, UPDATE, DELETE on workspace_members must fail with permission denied even for owner.
  await assert.rejects(
    () =>
      withIdentity(owner1.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer'::"Role")`,
          wsId,
          crypto.randomUUID(),
        ),
      ),
    /permission denied|42501/i,
    'direct INSERT on workspace_members must be revoked',
  );
  await assert.rejects(
    () =>
      withIdentity(owner1.userId, (tx) =>
        tx.$executeRawUnsafe(
          `UPDATE workspace_members SET role = 'viewer'::"Role" WHERE workspace_id = $1 AND user_id = $2`,
          wsId,
          editor.userId,
        ),
      ),
    /permission denied|42501/i,
    'direct UPDATE on workspace_members must be revoked',
  );
  await assert.rejects(
    () =>
      withIdentity(owner1.userId, (tx) =>
        tx.$executeRawUnsafe(
          `DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
          wsId,
          editor.userId,
        ),
      ),
    /permission denied|42501/i,
    'direct DELETE on workspace_members must be revoked',
  );

  // Definer function enforces: admin cannot grant owner or touch owner; editor cannot change roles.
  await assert.rejects(
    () =>
      withIdentity(admin.userId, (tx) =>
        tx.$queryRawUnsafe(
          `SELECT * FROM public.update_workspace_member_role($1, $2, 'owner')`,
          wsId,
          editor.userId,
        ),
      ),
    /42501|only owner/i,
  );
  await assert.rejects(
    () =>
      withIdentity(admin.userId, (tx) =>
        tx.$queryRawUnsafe(
          `SELECT * FROM public.update_workspace_member_role($1, $2, 'editor')`,
          wsId,
          owner2.userId,
        ),
      ),
    /42501|cannot modify owner/i,
  );
  await assert.rejects(
    () =>
      withIdentity(admin.userId, (tx) =>
        tx.$queryRawUnsafe(
          `SELECT public.remove_workspace_member($1, $2)`,
          wsId,
          owner2.userId,
        ),
      ),
    /42501|cannot remove owner/i,
  );
  await assert.rejects(
    () =>
      withIdentity(editor.userId, (tx) =>
        tx.$queryRawUnsafe(
          `SELECT * FROM public.update_workspace_member_role($1, $2, 'viewer')`,
          wsId,
          admin.userId,
        ),
      ),
    /42501|forbidden/i,
  );

  // Concurrent last-owner race: two owners simultaneously try to leave -> exactly one succeeds, one fails (403).
  const [leave1, leave2] = await Promise.all([
    app.inject({ method: 'POST', url: `/workspaces/${wsId}/leave`, headers: auth(owner1.token) }),
    app.inject({ method: 'POST', url: `/workspaces/${wsId}/leave`, headers: auth(owner2.token) }),
  ]);
  const statuses = [leave1.statusCode, leave2.statusCode].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 403], `concurrent owner leaves must yield [200, 403], got ${statuses}`);

  const remainingOwners = await superC.query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt FROM workspace_members WHERE workspace_id = $1 AND role = 'owner'`,
    [wsId],
  );
  assert.equal(Number(remainingOwners.rows[0].cnt), 1, 'workspace must always retain at least one owner');
});

// ---------------------------------------------------------------------------
// 3. Anonymous share upsert & delete increment blocks.version
// ---------------------------------------------------------------------------
test('3. share_upsert_block and share_delete_block increment blocks.version', async () => {
  const owner = await registerActor(app, 's3-owner');
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.personalWorkspaceId, title: 'Share Version Page' },
  });
  assert.equal(pageRes.statusCode, 200);
  const pageId = (JSON.parse(pageRes.body) as { id: string }).id;

  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200);
  const { token } = JSON.parse(shareRes.body) as { token: string };

  const blockId = crypto.randomUUID();
  const ins = await app.inject({
    method: 'POST',
    url: `/share/${token}/blocks`,
    payload: { blockId, position: 'V', type: 'doc', content: '{"type":"doc","content":[]}' },
  });
  assert.equal(ins.statusCode, 200);
  assert.equal((JSON.parse(ins.body) as { version: number }).version, 1);
  // Pen test 2026-11-29 L4: a share create returns a server-chosen id, not the requested one.
  const createdId = (JSON.parse(ins.body) as { id: string }).id;
  assert.notEqual(createdId, blockId, 'a share-created block must not take the requested id');

  const upd = await app.inject({
    method: 'POST',
    url: `/share/${token}/blocks`,
    payload: { blockId: createdId, position: 'V', type: 'doc', content: '{"type":"doc","content":[{"type":"paragraph"}]}' },
  });
  assert.equal(upd.statusCode, 200);
  assert.equal((JSON.parse(upd.body) as { version: number }).version, 2);

  const del = await app.inject({
    method: 'DELETE',
    url: `/share/${token}/blocks/${createdId}`,
  });
  assert.equal(del.statusCode, 200);

  const row = await superC.query<{ version: number; deleted_at: Date | null }>(
    `SELECT version, deleted_at FROM blocks WHERE id = $1`,
    [createdId],
  );
  assert.equal(row.rows.length, 1);
  assert.ok(row.rows[0].deleted_at !== null, 'block must be soft-deleted');
  assert.equal(row.rows[0].version, 3, 'share_delete_block must increment version');
});

// ---------------------------------------------------------------------------
// 4. Composite (page_id, workspace_id) check in RLS + composite FK on blocks & images
// ---------------------------------------------------------------------------
test('4. blocks and images reject mismatched (page_id, workspace_id) at both RLS and FK layers', async () => {
  const userA = await registerActor(app, 's4-userA');
  const userB = await registerActor(app, 's4-userB');
  const wsA = userA.personalWorkspaceId;
  const wsB = userB.personalWorkspaceId;

  // Make userA an editor in wsB as well, so userA has write permission in BOTH workspaces.
  await inviteAndAccept(app, userB, wsB, userA, 'editor');

  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(userA.token),
    payload: { workspaceId: wsA, title: 'Page in wsA' },
  });
  assert.equal(pageRes.statusCode, 200);
  const pageInA = (JSON.parse(pageRes.body) as { id: string }).id;

  // App role (RLS + FK): inserting block with pageInA + wsB must fail.
  await assert.rejects(
    () =>
      withIdentity(userA.userId, (tx) =>
        tx.block.create({
          data: {
            pageId: pageInA,
            workspaceId: wsB,
            position: 'V',
            type: 'text',
            content: 'cross-ws spoof',
            createdBy: userA.userId,
          },
        }),
      ),
    /row-level security|foreign key|42501|23503/i,
    'mismatched block (page_id, workspace_id) must be rejected',
  );

  // App role (RLS + FK): inserting image with pageInA + wsB must fail.
  await assert.rejects(
    () =>
      withIdentity(userA.userId, (tx) =>
        tx.image.create({
          data: {
            id: crypto.randomUUID(),
            pageId: pageInA,
            workspaceId: wsB,
            mime: 'image/png',
            ext: 'png',
            sizeBytes: 16,
            sha256: '0'.repeat(64),
            createdBy: userA.userId,
          },
        }),
      ),
    /row-level security|foreign key|42501|23503/i,
    'mismatched image (page_id, workspace_id) must be rejected',
  );

  // Superuser (bypasses RLS): composite FK must STILL reject mismatched (page_id, workspace_id).
  await assert.rejects(
    () =>
      superC.query(
        `INSERT INTO blocks (id, page_id, workspace_id, position, type, content)
         VALUES ($1, $2, $3, 'V', 'text', 'fk test')`,
        [crypto.randomUUID(), pageInA, wsB],
      ),
    (err: unknown) => (err as { code?: string })?.code === '23503',
    'composite FK on blocks(page_id, workspace_id) must reject mismatch',
  );

  await assert.rejects(
    () =>
      superC.query(
        `INSERT INTO images (id, page_id, workspace_id, mime, ext, size_bytes, sha256, created_by)
         VALUES ($1, $2, $3, 'image/png', 'png', 16, $4, $5)`,
        [crypto.randomUUID(), pageInA, wsB, '0'.repeat(64), userA.userId],
      ),
    (err: unknown) => (err as { code?: string })?.code === '23503',
    'composite FK on images(page_id, workspace_id) must reject mismatch',
  );
});

// ---------------------------------------------------------------------------
// 5. audit_log: revoke direct INSERT, definer record_audit_log, bounded login failures, 90d retention
// ---------------------------------------------------------------------------
test('5. audit_log: direct INSERT revoked; record_audit_log derives actor & checks membership; failed logins bounded; prune_audit_log privileged-only', async () => {
  const ownerA = await registerActor(app, 's5-ownerA');
  const ownerB = await registerActor(app, 's5-ownerB');

  // Direct INSERT into audit_log as app role must fail with permission denied.
  await assert.rejects(
    () =>
      withIdentity(ownerA.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO audit_log (id, workspace_id, actor_user_id, actor_kind, action, meta, created_at)
           VALUES ($1, $2, $3, 'user', 'forged.event', '{}'::jsonb, (now() AT TIME ZONE 'UTC'))`,
          crypto.randomUUID(),
          ownerA.personalWorkspaceId,
          ownerB.userId,
        ),
      ),
    /permission denied|42501/i,
    'direct INSERT on audit_log must be revoked for app role',
  );

  // record_audit_log rejects non-member workspace_id.
  await assert.rejects(
    () =>
      withIdentity(ownerA.userId, (tx) =>
        tx.$executeRawUnsafe(
          `SELECT public.record_audit_log($1, 'user', 'spoof.ws', NULL, NULL, NULL, NULL, '{}'::jsonb)`,
          ownerB.personalWorkspaceId,
        ),
      ),
    /42501|not a workspace member/i,
    'record_audit_log must reject foreign workspace',
  );

  // record_audit_log derives actor_user_id from app.user_id.
  const reqId = `solf1-rec-${crypto.randomUUID().slice(0, 12)}`;
  await withIdentity(ownerA.userId, (tx) =>
    tx.$executeRawUnsafe(
      `SELECT public.record_audit_log($1, 'user', 'page.create', 'page', 'p1', '127.0.0.1', $2, '{}'::jsonb)`,
      ownerA.personalWorkspaceId,
      reqId,
    ),
  );
  const recRow = await superC.query<{ actor_user_id: string; workspace_id: string }>(
    `SELECT actor_user_id, workspace_id FROM audit_log WHERE request_id = $1`,
    [reqId],
  );
  assert.equal(recRow.rows.length, 1);
  assert.equal(recRow.rows[0].actor_user_id, ownerA.userId);
  assert.equal(recRow.rows[0].workspace_id, ownerA.personalWorkspaceId);

  // Failed-login anonymous audit rows: 5 failures for the same email within 1 hour -> 1 aggregated row.
  const targetEmail = `brute-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}@example.com`;
  const emailHash = crypto.createHash('sha256').update(targetEmail.toLowerCase()).digest('hex').slice(0, 12);
  for (let i = 0; i < 5; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: targetEmail, password: `wrong-pass-${i}` },
    });
    assert.equal(res.statusCode, 401);
  }
  const failRows = await superC.query<{ id: string; meta: { emailHash?: string; count?: number } }>(
    `SELECT id, meta FROM audit_log
      WHERE workspace_id IS NULL
        AND action = $1
        AND meta->>'emailHash' = $2`,
    [AUDIT_ACTIONS.AUTH_LOGIN_FAILURE, emailHash],
  );
  assert.equal(failRows.rows.length, 1, 'repeated failed logins in same hour must aggregate to 1 row');
  assert.equal(failRows.rows[0].meta.count, 5, 'aggregated row must track count = 5');

  // prune_audit_log: app role and auth role cannot execute it.
  await assert.rejects(
    () => appC.query(`SELECT public.prune_audit_log()`),
    /permission denied|42501/i,
    'app role must not execute prune_audit_log',
  );
  await assert.rejects(
    () => authC.query(`SELECT public.prune_audit_log()`),
    /permission denied|42501/i,
    'auth role must not execute prune_audit_log',
  );

  // Superuser can execute prune_audit_log: deletes >90d rows, keeps fresh rows.
  const oldId = crypto.randomUUID();
  const freshId = crypto.randomUUID();
  await superC.query(
    `INSERT INTO audit_log (id, workspace_id, actor_user_id, actor_kind, action, meta, created_at)
     VALUES ($1, NULL, NULL, 'system', 'test.old', '{}'::jsonb, (now() AT TIME ZONE 'UTC') - interval '91 days'),
            ($2, NULL, NULL, 'system', 'test.fresh', '{}'::jsonb, (now() AT TIME ZONE 'UTC'))`,
    [oldId, freshId],
  );
  const pruned = await superC.query<{ deleted: number }>(`SELECT public.prune_audit_log() AS deleted`);
  assert.ok(pruned.rows[0].deleted >= 1, 'prune_audit_log must delete rows older than 90 days');
  const check = await superC.query<{ id: string }>(
    `SELECT id FROM audit_log WHERE id IN ($1, $2)`,
    [oldId, freshId],
  );
  assert.deepEqual(
    check.rows.map((r) => r.id),
    [freshId],
    'old row must be pruned and fresh row retained',
  );
});

// ---------------------------------------------------------------------------
// 6. email_outbox: legacy functions revoked, atomic reserve/finalize, parallel cap
// ---------------------------------------------------------------------------
test('6. email_outbox: legacy functions revoked, foreign workspace blocked, parallel sends obey rate limit', async () => {
  const ownerA = await registerActor(app, 's6-ownerA');
  const ownerB = await registerActor(app, 's6-ownerB');

  // Legacy forgeable/oracle functions must be revoked from app role.
  await assert.rejects(
    () =>
      appC.query(
        `SELECT public.mail_outbox_record($1, 'invite', 'example.com', 'deadbeef00000000', 'sent', NULL)`,
        [ownerB.personalWorkspaceId],
      ),
    /permission denied|42501/i,
    'mail_outbox_record must be revoked from app role',
  );
  await assert.rejects(
    () =>
      appC.query(
        `SELECT * FROM public.mail_outbox_count('deadbeef00000000', $1, interval '1 hour', interval '24 hours')`,
        [ownerB.personalWorkspaceId],
      ),
    /permission denied|42501/i,
    'mail_outbox_count must be revoked from app role',
  );

  // App role cannot reserve for a workspace it is not a member of.
  await assert.rejects(
    () =>
      withIdentity(ownerA.userId, (tx) =>
        tx.$queryRawUnsafe(
          `SELECT * FROM public.mail_outbox_reserve($1, 'invite', 'example.com', '0123456789abcdef', 5, 200)`,
          ownerB.personalWorkspaceId,
        ),
      ),
    /42501|not a workspace member/i,
    'mail_outbox_reserve must reject foreign workspace',
  );

  // Parallel calls test: fire 10 concurrent sendMail calls for the same recipient -> at most 5 sent.
  const smtp = await startFakeSmtp();
  const prevHost = process.env.MAIL_HOST;
  const prevPort = process.env.MAIL_PORT;
  const prevSecure = process.env.MAIL_SECURE;
  const prevInsecure = process.env.MAIL_INSECURE_TEST;
  const prevBase = process.env.PUBLIC_BASE_URL;
  try {
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const target = `parallel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}@example.com`;
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        sendMail({
          userId: ownerA.userId,
          workspaceId: ownerA.personalWorkspaceId,
          to: target,
          subject: `Parallel ${i}`,
          text: 'hello',
          html: '<p>hello</p>',
          template: 'invite',
        }),
      ),
    );
    const sentCount = results.filter((r) => r.sent).length;
    const limitedCount = results.filter((r) => !r.sent && r.reason === 'rate_limited').length;
    assert.equal(sentCount, 5, `expected exactly 5 sent out of 10 parallel calls, got ${sentCount}`);
    assert.equal(limitedCount, 5, `expected exactly 5 rate_limited out of 10 parallel calls, got ${limitedCount}`);
    assert.equal(smtp.messages.length, 5, 'fake SMTP must receive exactly 5 messages');

    const outboxRows = await superC.query<{ status: string; workspace_id: string | null }>(
      `SELECT status, workspace_id FROM email_outbox WHERE to_hash = $1`,
      [hashRecipient(target)],
    );
    assert.equal(outboxRows.rows.filter((r) => r.status === 'sent').length, 5);
    assert.ok(outboxRows.rows.every((r) => r.workspace_id === ownerA.personalWorkspaceId));
  } finally {
    await smtp.close();
    if (prevHost === undefined) delete process.env.MAIL_HOST; else process.env.MAIL_HOST = prevHost;
    if (prevPort === undefined) delete process.env.MAIL_PORT; else process.env.MAIL_PORT = prevPort;
    if (prevSecure === undefined) delete process.env.MAIL_SECURE; else process.env.MAIL_SECURE = prevSecure;
    if (prevInsecure === undefined) delete process.env.MAIL_INSECURE_TEST; else process.env.MAIL_INSECURE_TEST = prevInsecure;
    if (prevBase === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = prevBase;
  }
});

// ---------------------------------------------------------------------------
// 7. my_admin_workspace_ids() REVOKE EXECUTE FROM PUBLIC
// ---------------------------------------------------------------------------
test('7. my_admin_workspace_ids() is revoked from PUBLIC and auth role, granted to app role only', async () => {
  const res = await superC.query<{ pub: boolean; auth: boolean; app: boolean }>(
    `SELECT
       has_function_privilege('public', 'public.my_admin_workspace_ids()', 'EXECUTE') AS pub,
       has_function_privilege('notion_auth_user', 'public.my_admin_workspace_ids()', 'EXECUTE') AS auth,
       has_function_privilege('notion_test_user', 'public.my_admin_workspace_ids()', 'EXECUTE') AS app`,
  );
  assert.equal(res.rows[0].pub, false, 'PUBLIC must not have EXECUTE on my_admin_workspace_ids()');
  assert.equal(res.rows[0].auth, false, 'auth role must not have EXECUTE on my_admin_workspace_ids()');
  assert.equal(res.rows[0].app, true, 'app role must have EXECUTE on my_admin_workspace_ids()');
});

// ---------------------------------------------------------------------------
// 8. UTC timestamp(3) writes/comparisons under non-UTC session timezone
// ---------------------------------------------------------------------------
test('8. timestamp(3) writes and comparisons use UTC even under a non-UTC session timezone', async () => {
  const owner = await registerActor(app, 's8-owner');
  const invitee = await registerActor(app, 's8-invitee');

  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(owner.token),
    payload: { workspaceId: owner.personalWorkspaceId, email: invitee.email, role: 'editor' },
  });
  assert.equal(inv.statusCode, 200);
  const { id: inviteId } = JSON.parse(inv.body) as { id: string };
  const token = await mailedInviteToken(inv);

  // Accept the invite in a session with TIME ZONE = 'America/New_York' (UTC-5 / UTC-4).
  await appC.query('BEGIN');
  try {
    await appC.query(`SET LOCAL TIME ZONE 'America/New_York'`);
    await appC.query(`SELECT set_config('app.user_id', $1, true)`, [invitee.userId]);
    await appC.query(`SELECT public.accept_workspace_invite($1, $2)`, [invitee.userId, token]);
    await appC.query('COMMIT');
  } catch (e) {
    await appC.query('ROLLBACK');
    throw e;
  }

  // accepted_at (timestamp(3) without time zone) must match UTC within 60 seconds, not local NY time.
  const diffRes = await superC.query<{ diff_sec: number }>(
    `SELECT abs(extract(epoch FROM (accepted_at - (now() AT TIME ZONE 'UTC'))))::double precision AS diff_sec
       FROM invites WHERE id = $1`,
    [inviteId],
  );
  assert.ok(
    diffRes.rows[0].diff_sec < 60,
    `accepted_at must be written in UTC, diff was ${diffRes.rows[0].diff_sec}s`,
  );
});

// ---------------------------------------------------------------------------
// 9. leaveWorkspace writes audit row BEFORE membership delete
// ---------------------------------------------------------------------------
test('9. leaveWorkspace writes member.remove audit row before deleting membership', async () => {
  const owner = await registerActor(app, 's9-owner');
  const member = await registerActor(app, 's9-member');
  const wsId = owner.personalWorkspaceId;

  await inviteAndAccept(app, owner, wsId, member, 'editor');

  const leave = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsId}/leave`,
    headers: auth(member.token),
  });
  assert.equal(leave.statusCode, 200, leave.body);

  // Membership is deleted.
  const mem = await superC.query(
    `SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
    [wsId, member.userId],
  );
  assert.equal(mem.rows.length, 0);

  // Audit row was recorded with actor_user_id = member.userId and meta.self = true.
  const aud = await superC.query<{ actor_user_id: string; meta: { self?: boolean; role?: string } }>(
    `SELECT actor_user_id, meta FROM audit_log
      WHERE workspace_id = $1
        AND actor_user_id = $2
        AND action = $3`,
    [wsId, member.userId, AUDIT_ACTIONS.MEMBER_REMOVE],
  );
  assert.equal(aud.rows.length, 1, 'leaveWorkspace must write member.remove audit row before delete');
  assert.equal(aud.rows[0].meta.self, true);
  assert.equal(aud.rows[0].meta.role, 'editor');
});
