// Jotbury — instance admin account management: list, disable, enable, permanent delete.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { uploadImage, imagePath } from '../src/images/service.ts';
import { startFakeSmtp } from './fake-smtp.ts';
import { isConnectionCreatorActive } from '../src/connections/service.ts';
import { ensureRls } from './helpers/rls.ts';

type App = ReturnType<typeof buildApp>;

// 1x1 transparent PNG (valid magic bytes + valid sharp decode).
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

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

interface Actor {
  userId: string;
  email: string;
  name: string;
  token: string;
  refreshToken: string;
  workspaceId: string;
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `acctadmin-${label}-${uniq}@example.com`;
  const name = `AcctAdmin ${label}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as {
    accessToken: string;
    refreshToken: string;
    user: { id: string };
  };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const workspaces = JSON.parse(wsRes.body) as { id: string }[];
  return {
    userId: body.user.id,
    email,
    name,
    token: body.accessToken,
    refreshToken: body.refreshToken,
    workspaceId: workspaces[0].id,
  };
}

let app: App;
let superC: pg.Client;
let savedAdmins: string | undefined;
let savedImageDir: string | undefined;
let tempImageDir: string;

before(async () => {
  savedAdmins = process.env.JOTBURY_INSTANCE_ADMINS;
  savedImageDir = process.env.IMAGE_DIR;
  tempImageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-acct-admin-img-'));
  process.env.IMAGE_DIR = tempImageDir;

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  const migrationSql = fs.readFileSync(
    new URL('../prisma/migrations/20261121020000_user_disabled_at/migration.sql', import.meta.url),
    'utf8',
  );
  await superC.query(migrationSql);
  await ensureRls(superC);

  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedAdmins === undefined) delete process.env.JOTBURY_INSTANCE_ADMINS;
  else process.env.JOTBURY_INSTANCE_ADMINS = savedAdmins;
  if (savedImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = savedImageDir;
  fs.rmSync(tempImageDir, { recursive: true, force: true });

  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('non-instance-admin gets 403 on all four routes and API tokens are rejected', async () => {
  const admin = await registerActor(app, 'gate-admin');
  const regular = await registerActor(app, 'gate-reg');
  const target = await registerActor(app, 'gate-target');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;

  const calls = [
    { method: 'GET' as const, url: '/admin/accounts' },
    { method: 'POST' as const, url: `/admin/accounts/${target.userId}/disable` },
    { method: 'POST' as const, url: `/admin/accounts/${target.userId}/enable` },
    { method: 'DELETE' as const, url: `/admin/accounts/${target.userId}`, payload: { confirmEmail: target.email } },
  ];

  for (const c of calls) {
    const res = await app.inject({ ...c, headers: auth(regular.token) });
    assert.equal(res.statusCode, 403, `${c.method} ${c.url} non-admin: ${res.body}`);
  }

  // Create an API token belonging to the instance admin — must still be rejected on /admin/accounts*
  const tokRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${admin.workspaceId}/tokens`,
    headers: auth(admin.token),
    payload: { name: 'admin-pat', scopes: ['pages:read'] },
  });
  assert.equal(tokRes.statusCode, 201, tokRes.body);
  const { token: pat } = JSON.parse(tokRes.body) as { token: string };

  for (const c of calls) {
    const res = await app.inject({ ...c, headers: auth(pat) });
    assert.equal(res.statusCode, 403, `${c.method} ${c.url} API token: ${res.body}`);
  }
});

test('instance admin can list accounts without password hashes or tokens', async () => {
  const admin = await registerActor(app, 'list-admin');
  const user = await registerActor(app, 'list-user');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;

  const res = await app.inject({
    method: 'GET',
    url: '/admin/accounts',
    headers: auth(admin.token),
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(!res.body.includes('passwordHash'));
  assert.ok(!res.body.includes('password_hash'));
  assert.ok(!res.body.includes('$argon2'));
  assert.ok(!res.body.includes('tokenHash'));

  const list = JSON.parse(res.body) as Array<{
    id: string;
    name: string;
    email: string;
    disabled: boolean;
    workspaceCount: number;
    soleOwnerOf: string[];
    isInstanceAdmin: boolean;
  }>;
  const foundAdmin = list.find((a) => a.id === admin.userId);
  const foundUser = list.find((a) => a.id === user.userId);
  assert.ok(foundAdmin);
  assert.equal(foundAdmin.isInstanceAdmin, true);
  assert.equal(foundAdmin.disabled, false);
  assert.ok(foundUser);
  assert.equal(foundUser.isInstanceAdmin, false);
  assert.equal(foundUser.disabled, false);
  assert.equal(foundUser.workspaceCount, 1);
  assert.deepEqual(foundUser.soleOwnerOf, []);
});

test('disable blocks login, refresh, existing access token, API token, and forgot-password; enable restores login', async () => {
  const admin = await registerActor(app, 'dis-admin');
  const target = await registerActor(app, 'dis-target');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;

  // Create an API token for target before disabling
  const patRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${target.workspaceId}/tokens`,
    headers: auth(target.token),
    payload: { name: 'target-pat', scopes: ['pages:read'] },
  });
  assert.equal(patRes.statusCode, 201, patRes.body);
  const { token: targetPat } = JSON.parse(patRes.body) as { token: string };

  // Plant an unused password reset token for target to verify disable deletes it
  await superC.query(
    `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
     VALUES (gen_random_uuid()::text, $1, $2, (now() AT TIME ZONE 'UTC') + interval '1 hour', (now() AT TIME ZONE 'UTC'))`,
    [target.userId, `hash-${Date.now()}`],
  );

  // Disable target
  const disRes = await app.inject({
    method: 'POST',
    url: `/admin/accounts/${target.userId}/disable`,
    headers: auth(admin.token),
  });
  assert.equal(disRes.statusCode, 200, disRes.body);
  assert.deepEqual(JSON.parse(disRes.body), { ok: true });

  // Refresh tokens & unused reset tokens were deleted
  const rtRows = await superC.query(`SELECT 1 FROM refresh_tokens WHERE user_id = $1`, [target.userId]);
  assert.equal(rtRows.rows.length, 0);
  const prtRows = await superC.query(
    `SELECT 1 FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL`,
    [target.userId],
  );
  assert.equal(prtRows.rows.length, 0);

  // Login fails with generic invalid credentials
  const loginRes = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: target.email, password: 'password123' },
  });
  assert.equal(loginRes.statusCode, 401);
  assert.deepEqual(JSON.parse(loginRes.body), { error: 'invalid credentials' });

  // Refresh fails
  const refRes = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    payload: { refreshToken: target.refreshToken },
  });
  assert.equal(refRes.statusCode, 401);

  // Already-issued access token fails immediately
  const meRes = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: auth(target.token),
  });
  assert.equal(meRes.statusCode, 401);
  assert.deepEqual(JSON.parse(meRes.body), { error: 'unauthorized' });

  // API token fails immediately on /v1
  const v1Res = await app.inject({
    method: 'GET',
    url: '/v1/pages',
    headers: auth(targetPat),
  });
  assert.equal(v1Res.statusCode, 401);

  // Forgot-password returns 200 and sends NO mail
  const envKeys = ['MAIL_HOST', 'MAIL_PORT', 'MAIL_SECURE', 'MAIL_INSECURE_TEST', 'MAIL_USER', 'MAIL_PASSWORD', 'PUBLIC_BASE_URL'] as const;
  const snap: Record<string, string | undefined> = {};
  for (const k of envKeys) snap[k] = process.env[k];
  const smtp = await startFakeSmtp();
  try {
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.MAIL_USER = 'jotbury-no-reply@example.com';
    process.env.MAIL_PASSWORD = 'smtp-secret-password';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const fpRes = await app.inject({
      method: 'POST',
      url: '/auth/forgot-password',
      payload: { email: target.email },
    });
    assert.equal(fpRes.statusCode, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(smtp.messages.length, 0, 'disabled account must receive no forgot-password mail');
  } finally {
    await smtp.close();
    for (const k of envKeys) {
      if (snap[k] === undefined) delete process.env[k];
      else process.env[k] = snap[k];
    }
  }

  // Enable restores login
  const enRes = await app.inject({
    method: 'POST',
    url: `/admin/accounts/${target.userId}/enable`,
    headers: auth(admin.token),
  });
  assert.equal(enRes.statusCode, 200, enRes.body);
  const reloginRes = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: target.email, password: 'password123' },
  });
  assert.equal(reloginRes.statusCode, 200, reloginRes.body);

  // Audit rows written against admin's personal workspace without email or name
  const auditRows = await superC.query(
    `SELECT workspace_id, action, meta FROM audit_log
      WHERE target_id = $1 AND action IN ('account.disable', 'account.enable')
      ORDER BY created_at ASC`,
    [target.userId],
  );
  assert.equal(auditRows.rows.length, 2);
  for (const row of auditRows.rows) {
    assert.equal(row.workspace_id, null, 'instance-level audit row has no workspace');
    const meta = row.meta as Record<string, unknown>;
    assert.equal(meta.targetUserId, target.userId);
    assert.equal(meta.emailDomain, 'example.com');
    const serialized = JSON.stringify(meta);
    assert.ok(!serialized.includes(target.email), 'audit meta must not contain email');
    assert.ok(!serialized.includes(target.name), 'audit meta must not contain name');
  }
});

test('cannot disable, enable, or delete self or another instance admin', async () => {
  const admin1 = await registerActor(app, 'self-adm1');
  const admin2 = await registerActor(app, 'self-adm2');
  process.env.JOTBURY_INSTANCE_ADMINS = `${admin1.email},${admin2.email}`;

  for (const target of [admin1, admin2]) {
    const d = await app.inject({
      method: 'POST',
      url: `/admin/accounts/${target.userId}/disable`,
      headers: auth(admin1.token),
    });
    assert.equal(d.statusCode, 409, d.body);

    const e = await app.inject({
      method: 'POST',
      url: `/admin/accounts/${target.userId}/enable`,
      headers: auth(admin1.token),
    });
    assert.equal(e.statusCode, 409, e.body);

    const del = await app.inject({
      method: 'DELETE',
      url: `/admin/accounts/${target.userId}`,
      headers: auth(admin1.token),
      payload: { confirmEmail: target.email },
    });
    assert.equal(del.statusCode, 409, del.body);
  }
});

test('delete refused when not disabled or wrong confirmEmail; deletes user, solo workspace, pages, images, and disk file', async () => {
  const admin = await registerActor(app, 'del-admin');
  const target = await registerActor(app, 'del-target');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;

  // Create a page and upload an image in target's solo workspace
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(target.token),
    payload: { workspaceId: target.workspaceId, title: 'Doomed page' },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const page = JSON.parse(pageRes.body) as { id: string };
  const storedImg = await uploadImage(target.userId, page.id, PNG_1X1);
  const imgFile = imagePath({ id: storedImg.id, ext: storedImg.ext });
  assert.ok(fs.existsSync(imgFile), 'uploaded image file must exist on disk before delete');

  // Cannot delete while active
  const activeDel = await app.inject({
    method: 'DELETE',
    url: `/admin/accounts/${target.userId}`,
    headers: auth(admin.token),
    payload: { confirmEmail: target.email },
  });
  assert.equal(activeDel.statusCode, 409, activeDel.body);
  assert.ok(activeDel.body.includes('disable the account first'));

  // Disable target
  const dis = await app.inject({
    method: 'POST',
    url: `/admin/accounts/${target.userId}/disable`,
    headers: auth(admin.token),
  });
  assert.equal(dis.statusCode, 200);

  // Wrong confirmEmail -> 400
  const wrongEmail = await app.inject({
    method: 'DELETE',
    url: `/admin/accounts/${target.userId}`,
    headers: auth(admin.token),
    payload: { confirmEmail: 'wrong@example.com' },
  });
  assert.equal(wrongEmail.statusCode, 400, wrongEmail.body);

  // Correct confirmEmail (case-insensitive) -> 200
  const okDel = await app.inject({
    method: 'DELETE',
    url: `/admin/accounts/${target.userId}`,
    headers: auth(admin.token),
    payload: { confirmEmail: target.email.toUpperCase() },
  });
  assert.equal(okDel.statusCode, 200, okDel.body);
  assert.deepEqual(JSON.parse(okDel.body), { ok: true });

  // User, solo workspace, page, image row, and disk file are all gone
  assert.equal((await superC.query(`SELECT 1 FROM users WHERE id = $1`, [target.userId])).rows.length, 0);
  assert.equal((await superC.query(`SELECT 1 FROM workspaces WHERE id = $1`, [target.workspaceId])).rows.length, 0);
  assert.equal((await superC.query(`SELECT 1 FROM pages WHERE id = $1`, [page.id])).rows.length, 0);
  assert.equal((await superC.query(`SELECT 1 FROM images WHERE id = $1`, [storedImg.id])).rows.length, 0);
  assert.ok(!fs.existsSync(imgFile), 'image file on disk must be unlinked');

  // Audit row for account.delete
  const auditRows = await superC.query(
    `SELECT workspace_id, action, meta FROM audit_log WHERE target_id = $1 AND action = 'account.delete'`,
    [target.userId],
  );
  assert.equal(auditRows.rows.length, 1);
  assert.equal(auditRows.rows[0].workspace_id, null);
  const meta = auditRows.rows[0].meta as Record<string, unknown>;
  assert.equal(meta.targetUserId, target.userId);
  assert.equal(meta.emailDomain, 'example.com');
  assert.ok(!JSON.stringify(meta).includes(target.email));
  assert.ok(!JSON.stringify(meta).includes(target.name));
});

test('delete removes only membership from shared workspace, and sole owner of shared workspace gets 409', async () => {
  const admin = await registerActor(app, 'shared-admin');
  const coworker = await registerActor(app, 'shared-coworker');
  const target = await registerActor(app, 'shared-target');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;

  // Add coworker as editor in target's workspace -> target is now sole owner of a shared workspace
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
     VALUES ($1, $2, 'editor', (now() AT TIME ZONE 'UTC'))`,
    [target.workspaceId, coworker.userId],
  );
  // Add target as editor in coworker's workspace -> shared workspace where target is NOT sole owner
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at)
     VALUES ($1, $2, 'editor', (now() AT TIME ZONE 'UTC'))`,
    [coworker.workspaceId, target.userId],
  );

  // List shows target.workspaceId in soleOwnerOf
  const listRes = await app.inject({
    method: 'GET',
    url: '/admin/accounts',
    headers: auth(admin.token),
  });
  assert.equal(listRes.statusCode, 200);
  const list = JSON.parse(listRes.body) as Array<{ id: string; soleOwnerOf: string[] }>;
  const targetEntry = list.find((a) => a.id === target.userId);
  assert.ok(targetEntry);
  assert.equal(targetEntry.soleOwnerOf.length, 1);

  // Disable target and attempt delete -> 409 sole owner, nothing changed
  await app.inject({
    method: 'POST',
    url: `/admin/accounts/${target.userId}/disable`,
    headers: auth(admin.token),
  });
  const blockedDel = await app.inject({
    method: 'DELETE',
    url: `/admin/accounts/${target.userId}`,
    headers: auth(admin.token),
    payload: { confirmEmail: target.email },
  });
  assert.equal(blockedDel.statusCode, 409, blockedDel.body);
  assert.ok(blockedDel.body.includes(targetEntry.soleOwnerOf[0]));
  assert.equal((await superC.query(`SELECT 1 FROM users WHERE id = $1`, [target.userId])).rows.length, 1);

  // Promote coworker to owner in target's workspace -> now target is no longer sole owner
  await superC.query(
    `UPDATE workspace_members SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2`,
    [target.workspaceId, coworker.userId],
  );

  const okDel = await app.inject({
    method: 'DELETE',
    url: `/admin/accounts/${target.userId}`,
    headers: auth(admin.token),
    payload: { confirmEmail: target.email },
  });
  assert.equal(okDel.statusCode, 200, okDel.body);

  // User gone, both shared workspaces survive, only target's memberships are gone
  assert.equal((await superC.query(`SELECT 1 FROM users WHERE id = $1`, [target.userId])).rows.length, 0);
  assert.equal((await superC.query(`SELECT 1 FROM workspaces WHERE id = $1`, [target.workspaceId])).rows.length, 1);
  assert.equal((await superC.query(`SELECT 1 FROM workspaces WHERE id = $1`, [coworker.workspaceId])).rows.length, 1);
  assert.equal(
    (await superC.query(`SELECT 1 FROM workspace_members WHERE user_id = $1`, [target.userId])).rows.length,
    0,
  );
  assert.equal(
    (await superC.query(`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, [target.workspaceId, coworker.userId])).rows.length,
    1,
  );
});

test('guards stand alone: protected admin that is already disabled still cannot be deleted; not-disabled delete changes nothing; old refresh token of a disabled user is refused', async () => {
  const boss = await registerActor(app, 'solo-boss');
  const other = await registerActor(app, 'solo-other');
  const plain = await registerActor(app, 'solo-plain');
  process.env.JOTBURY_INSTANCE_ADMINS = `${boss.email},${other.email}`;

  // 1) a second instance admin who is ALREADY disabled (planted): only the admin guard can refuse delete
  await superC.query(`UPDATE users SET disabled_at = now() WHERE id = $1`, [other.userId]);
  const delAdmin = await app.inject({
    method: 'DELETE',
    url: `/admin/accounts/${other.userId}`,
    headers: auth(boss.token),
    payload: { confirmEmail: other.email },
  });
  assert.equal(delAdmin.statusCode, 409, delAdmin.body);
  assert.match(delAdmin.body, /instance admin/i);
  const stillThere = await superC.query(`SELECT 1 FROM users WHERE id = $1`, [other.userId]);
  assert.equal(stillThere.rows.length, 1);

  // 2) delete of an ENABLED ordinary account changes nothing (route and SQL both refuse)
  const delEnabled = await app.inject({
    method: 'DELETE',
    url: `/admin/accounts/${plain.userId}`,
    headers: auth(boss.token),
    payload: { confirmEmail: plain.email },
  });
  assert.equal(delEnabled.statusCode, 409, delEnabled.body);
  const plainRow = await superC.query(`SELECT 1 FROM users WHERE id = $1`, [plain.userId]);
  assert.equal(plainRow.rows.length, 1, 'enabled account must not be deleted');

  // 3) refresh token minted before the account was disabled (disabled by a plain UPDATE, so the
  //    token row survives): the refresh endpoint itself must refuse it
  const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: plain.email, password: 'password123' } });
  assert.equal(login.statusCode, 200, login.body);
  const oldRefresh = (JSON.parse(login.body) as { refreshToken: string }).refreshToken;
  await superC.query(`UPDATE users SET disabled_at = now() WHERE id = $1`, [plain.userId]);
  const refreshed = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: oldRefresh } });
  assert.equal(refreshed.statusCode, 401, refreshed.body);
});


test('race: a member inserted concurrently into the user\'s solo workspace is never swept away by the delete (workspace rows are locked first)', async () => {
  const boss = await registerActor(app, 'race-boss');
  const target = await registerActor(app, 'race-target');
  const joiner = await registerActor(app, 'race-joiner');
  process.env.JOTBURY_INSTANCE_ADMINS = boss.email;

  const disable = await app.inject({ method: 'POST', url: `/admin/accounts/${target.userId}/disable`, headers: auth(boss.token) });
  assert.equal(disable.statusCode, 200, disable.body);

  // A second connection holds an uncommitted membership insert into target's solo workspace.
  const c2 = new pg.Client(SUPER_CFG);
  await c2.connect();
  try {
    await c2.query('BEGIN');
    await c2.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'editor', (now() AT TIME ZONE 'UTC'))`,
      [target.workspaceId, joiner.userId],
    );
    let settled = false;
    const deletion = app
      .inject({
        method: 'DELETE',
        url: `/admin/accounts/${target.userId}`,
        headers: auth(boss.token),
        payload: { confirmEmail: target.email },
      })
      .then((r) => {
        settled = true;
        return r;
      });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(settled, false, 'delete must wait for the concurrent membership change, not race past it');
    await c2.query('COMMIT');
    const res = await deletion;
    // The workspace gained a member and the target is its only owner: the delete must now refuse.
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.body, /transfer ownership first/);
  } finally {
    await c2.end().catch(() => {});
  }
  const ws = await superC.query(`SELECT 1 FROM workspaces WHERE id = $1`, [target.workspaceId]);
  assert.equal(ws.rows.length, 1, 'a workspace that gained a member must survive');
  const mem = await superC.query(`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, [target.workspaceId, joiner.userId]);
  assert.equal(mem.rows.length, 1, 'the newly joined member keeps access');
});

test('delete succeeds for a user who created a connection in a surviving shared workspace, and removes that connection', async () => {
  const boss = await registerActor(app, 'conn-boss');
  const owner = await registerActor(app, 'conn-owner');
  const creator = await registerActor(app, 'conn-creator');
  process.env.JOTBURY_INSTANCE_ADMINS = boss.email;
  // creator is an admin of owner's workspace (not the sole owner), and made a connection there
  await superC.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'admin', (now() AT TIME ZONE 'UTC'))`,
    [owner.workspaceId, creator.userId],
  );
  const savedKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32, 7).toString('base64');
  try {
    const mk = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/connections`,
      headers: auth(creator.token),
      payload: { name: 'Creator hook', kind: 'custom', level: 'read' },
    });
    assert.equal(mk.statusCode, 201, mk.body);
    assert.equal(await isConnectionCreatorActive(creator.userId, owner.workspaceId), 'ok');

    // 'disabled' creator: even with role intact the hook creator must not be treated as active
    await superC.query(`UPDATE users SET disabled_at = now() WHERE id = $1`, [creator.userId]);
    assert.notEqual(await isConnectionCreatorActive(creator.userId, owner.workspaceId), 'ok', 'disabled creator must not be active');

    const del = await app.inject({
      method: 'DELETE',
      url: `/admin/accounts/${creator.userId}`,
      headers: auth(boss.token),
      payload: { confirmEmail: creator.email },
    });
    assert.equal(del.statusCode, 200, del.body);
    const left = await superC.query(`SELECT 1 FROM connections WHERE created_by = $1`, [creator.userId]);
    assert.equal(left.rows.length, 0, 'connections of a deleted user are removed');
    const ws = await superC.query(`SELECT 1 FROM workspaces WHERE id = $1`, [owner.workspaceId]);
    assert.equal(ws.rows.length, 1, 'shared workspace survives');
  } finally {
    if (savedKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
    else process.env.WEBHOOK_SECRET_KEY = savedKey;
  }
});

test('unknown account ids get 404 and a missing confirmEmail gets 400, with nothing changed', async () => {
  const admin = await registerActor(app, 'guard404-admin');
  const bystander = await registerActor(app, 'guard404-bystander');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;
  const ghostId = `ghost-${Date.now().toString(36)}`;

  for (const action of ['disable', 'enable'] as const) {
    const res = await app.inject({
      method: 'POST',
      url: `/admin/accounts/${ghostId}/${action}`,
      headers: auth(admin.token),
    });
    assert.equal(res.statusCode, 404, `${action}: ${res.body}`);
    assert.deepEqual(JSON.parse(res.body), { error: 'account not found' });
  }

  const ghostDel = await app.inject({
    method: 'DELETE',
    url: `/admin/accounts/${ghostId}`,
    headers: auth(admin.token),
    payload: { confirmEmail: 'ghost@example.com' },
  });
  assert.equal(ghostDel.statusCode, 404, ghostDel.body);
  assert.deepEqual(JSON.parse(ghostDel.body), { error: 'account not found' });

  // A delete with no body, or an empty confirmEmail, is refused before any lookup — even for a real, disabled account.
  await superC.query(`UPDATE users SET disabled_at = (now() AT TIME ZONE 'UTC') WHERE id = $1`, [bystander.userId]);
  for (const payload of [undefined, {}, { confirmEmail: '' }]) {
    const res = await app.inject({
      method: 'DELETE',
      url: `/admin/accounts/${bystander.userId}`,
      headers: auth(admin.token),
      ...(payload === undefined ? {} : { payload }),
    });
    assert.equal(res.statusCode, 400, `${JSON.stringify(payload)}: ${res.body}`);
    assert.equal((JSON.parse(res.body) as { error: string }).error, 'confirmEmail is required');
  }
  assert.equal((await superC.query(`SELECT 1 FROM users WHERE id = $1`, [bystander.userId])).rows.length, 1);

  // No audit row was written for any refused call.
  const audits = await superC.query(
    `SELECT 1 FROM audit_log WHERE target_id = ANY($1::text[]) AND action LIKE 'account.%'`,
    [[ghostId, bystander.userId]],
  );
  assert.equal(audits.rows.length, 0);
});

test('delete still succeeds when unlinking an asset fails: a missing file is skipped silently, any other error is logged by code only', async (t) => {
  const admin = await registerActor(app, 'unlink-admin');
  const target = await registerActor(app, 'unlink-target');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;

  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(target.token),
    payload: { workspaceId: target.workspaceId, title: 'Unlink failures' },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const page = JSON.parse(pageRes.body) as { id: string };

  // Image 1: its file is already gone from disk (ENOENT) — must be skipped without a log line.
  const gone = await uploadImage(target.userId, page.id, PNG_1X1);
  const goneFile = imagePath({ id: gone.id, ext: gone.ext });
  fs.unlinkSync(goneFile);
  // Image 2: its path is now a non-empty directory, so unlink fails with a non-ENOENT code (EPERM on macOS, EISDIR on
  // Linux) — must be logged, never fail the request, and never remove the directory.
  const stuck = await uploadImage(target.userId, page.id, PNG_1X1);
  const stuckPath = imagePath({ id: stuck.id, ext: stuck.ext });
  fs.unlinkSync(stuckPath);
  fs.mkdirSync(stuckPath);
  fs.writeFileSync(path.join(stuckPath, 'keep'), 'x');
  // Image 3: a normal file — still unlinked even though earlier assets failed.
  const normal = await uploadImage(target.userId, page.id, PNG_1X1);
  const normalFile = imagePath({ id: normal.id, ext: normal.ext });
  assert.ok(fs.existsSync(normalFile));

  let expectedCode = '';
  try {
    fs.unlinkSync(stuckPath);
  } catch (err) {
    expectedCode = (err as NodeJS.ErrnoException).code ?? '';
  }
  assert.ok(expectedCode !== '' && expectedCode !== 'ENOENT', `probe code: ${expectedCode}`);

  const dis = await app.inject({
    method: 'POST',
    url: `/admin/accounts/${target.userId}/disable`,
    headers: auth(admin.token),
  });
  assert.equal(dis.statusCode, 200, dis.body);

  const errLines: string[] = [];
  const errMock = t.mock.method(console, 'error', (...args: unknown[]) => {
    errLines.push(args.map(String).join(' '));
  });
  let del;
  try {
    del = await app.inject({
      method: 'DELETE',
      url: `/admin/accounts/${target.userId}`,
      headers: auth(admin.token),
      payload: { confirmEmail: target.email },
    });
  } finally {
    errMock.mock.restore();
  }
  assert.equal(del.statusCode, 200, del.body);
  assert.deepEqual(JSON.parse(del.body), { ok: true });

  // The account and its image rows are gone; the normal file was unlinked; the directory was left alone.
  assert.equal((await superC.query(`SELECT 1 FROM users WHERE id = $1`, [target.userId])).rows.length, 0);
  assert.equal(
    (await superC.query(`SELECT 1 FROM images WHERE id = ANY($1::text[])`, [[gone.id, stuck.id, normal.id]])).rows.length,
    0,
  );
  assert.ok(!fs.existsSync(normalFile), 'the normal asset is still unlinked after earlier failures');
  assert.ok(fs.statSync(stuckPath).isDirectory(), 'a path that cannot be unlinked is left in place');

  // Exactly one error line: the non-ENOENT failure, with its code and no path, id or email.
  const unlinkLines = errLines.filter((l) => l.includes('failed to unlink deleted workspace asset'));
  assert.equal(unlinkLines.length, 1, `error lines: ${JSON.stringify(errLines)}`);
  const logged = JSON.parse(unlinkLines[0]) as Record<string, unknown>;
  assert.equal(logged.level, 'error');
  assert.equal(logged.code, expectedCode);
  for (const secret of [stuck.id, gone.id, stuckPath, tempImageDir, target.email]) {
    assert.ok(!unlinkLines[0].includes(secret), `log line must not carry ${secret}`);
  }
  assert.equal(errLines.length, 1, `no other error output: ${JSON.stringify(errLines)}`);
});
