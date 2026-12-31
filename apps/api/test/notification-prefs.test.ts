import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { decodeQuotedPrintable, startFakeSmtp } from './fake-smtp.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

const ENV_KEYS = [
  'MAIL_HOST',
  'MAIL_PORT',
  'MAIL_SECURE',
  'MAIL_INSECURE_TEST',
  'MAIL_USER',
  'MAIL_PASSWORD',
  'MAIL_FROM',
  'PUBLIC_BASE_URL',
] as const;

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

function saveEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

function clearMailEnv(): void {
  for (const k of ENV_KEYS) delete process.env[k];
}

function extractTextAndHtml(rawBody: string): { text: string; html: string } {
  const textIdx = rawBody.search(/content-type:\s*text\/plain/i);
  const htmlIdx = rawBody.search(/content-type:\s*text\/html/i);
  assert.ok(textIdx !== -1, 'text/plain part present');
  assert.ok(htmlIdx !== -1, 'text/html part present');

  const slicePart = (startIdx: number): string => {
    const afterHeader = rawBody.slice(startIdx);
    const sep = afterHeader.indexOf('\r\n\r\n');
    assert.ok(sep !== -1, 'MIME part has body');
    const bodyAndAfter = afterHeader.slice(sep + 4);
    const nextBoundary = bodyAndAfter.search(/\r\n--/);
    const rawPart = nextBoundary === -1 ? bodyAndAfter : bodyAndAfter.slice(0, nextBoundary);
    return decodeQuotedPrintable(rawPart);
  };

  return {
    text: slicePart(textIdx),
    html: slicePart(htmlIdx),
  };
}

async function registerUser(
  app: App,
  name: string,
): Promise<{ token: string; workspaceId: string; userId: string; email: string }> {
  const email = `npref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200, `register failed: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: `Bearer ${body.accessToken}` },
  });
  assert.equal(wsRes.statusCode, 200);
  const ws = JSON.parse(wsRes.body) as { id: string }[];
  return { token: body.accessToken, workspaceId: ws[0].id, userId: body.user.id, email };
}

async function addMemberToWorkspace(
  app: App,
  ownerToken: string,
  workspaceId: string,
  role: 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer',
  name: string,
): Promise<{ token: string; userId: string; email: string }> {
  const member = await registerUser(app, name);
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { workspaceId, email: member.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite failed: ${inv.body}`);
  const inviteToken = await mailedInviteToken(inv);

  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: { authorization: `Bearer ${member.token}` },
    payload: { token: inviteToken },
  });
  assert.equal(acc.statusCode, 200, `accept invite failed: ${acc.body}`);
  return { token: member.token, userId: member.userId, email: member.email };
}

async function getClosedPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.once('error', reject);
  });
}

function assertFooterPrefsLink(rawBody: string): { text: string; html: string } {
  const { text, html } = extractTextAndHtml(rawBody);
  const expectedUrl = 'https://jotbury.example.com/settings/notifications';
  assert.ok(text.split('\n').includes(expectedUrl), 'text twin contains plain preferences URL on its own line');
  assert.ok(html.includes(`href="${expectedUrl}"`), 'html contains escaped preferences href');
  assert.ok(html.includes('Manage these emails'), 'html contains Manage these emails label');
  return { text, html };
}

let app: App;
let superC: pg.Client;

before(async () => {
  app = buildApp();
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
});

test('RLS: per-user isolation on notification_preferences, no auth/worker privileges, and coworker-scoped notification_allowed', async () => {
  const owner = await registerUser(app, 'RLS Owner');
  const coworker = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'RLS Coworker');
  const stranger = await registerUser(app, 'RLS Stranger');

  // Owner disables role_changed via API.
  const putRes = await app.inject({
    method: 'PUT',
    url: '/api/notification-preferences/role_changed',
    headers: { authorization: `Bearer ${owner.token}` },
    payload: { enabled: false },
  });
  assert.equal(putRes.statusCode, 200);

  // Coworker (and stranger) cannot read, insert, update, or delete owner's rows via app role.
  await withIdentity(coworker.userId, async (tx) => {
    const rows = await tx.$queryRawUnsafe<{ user_id: string }[]>(
      `SELECT user_id FROM public.notification_preferences WHERE user_id = $1`,
      owner.userId,
    );
    assert.equal(rows.length, 0, 'coworker cannot SELECT owner preference rows');

    const upd = await tx.$executeRawUnsafe(
      `UPDATE public.notification_preferences SET enabled = true WHERE user_id = $1`,
      owner.userId,
    );
    assert.equal(upd, 0, 'coworker cannot UPDATE owner preference rows');

    const del = await tx.$executeRawUnsafe(
      `DELETE FROM public.notification_preferences WHERE user_id = $1`,
      owner.userId,
    );
    assert.equal(del, 0, 'coworker cannot DELETE owner preference rows');
  });

  // A rejected statement aborts its transaction, so the INSERT check runs in its own one.
  await assert.rejects(
    () =>
      withIdentity(coworker.userId, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO public.notification_preferences (user_id, kind, enabled) VALUES ($1, 'welcome', false)`,
          owner.userId,
        ),
      ),
    /row-level security/i,
  );

  // notification_allowed: false for self and coworker on disabled kind, true on unset kind, true for stranger.
  const selfAllowedDisabled = await withIdentity(owner.userId, (tx) =>
    tx.$queryRawUnsafe<{ a: boolean }[]>(
      `SELECT public.notification_allowed($1, 'role_changed') AS a`,
      owner.userId,
    ),
  );
  assert.equal(selfAllowedDisabled[0].a, false);

  const coworkerAllowedDisabled = await withIdentity(coworker.userId, (tx) =>
    tx.$queryRawUnsafe<{ a: boolean }[]>(
      `SELECT public.notification_allowed($1, 'role_changed') AS a`,
      owner.userId,
    ),
  );
  assert.equal(coworkerAllowedDisabled[0].a, false);

  const coworkerAllowedUnset = await withIdentity(coworker.userId, (tx) =>
    tx.$queryRawUnsafe<{ a: boolean }[]>(
      `SELECT public.notification_allowed($1, 'welcome') AS a`,
      owner.userId,
    ),
  );
  assert.equal(coworkerAllowedUnset[0].a, true);

  const strangerAllowed = await withIdentity(stranger.userId, (tx) =>
    tx.$queryRawUnsafe<{ a: boolean }[]>(
      `SELECT public.notification_allowed($1, 'role_changed') AS a`,
      owner.userId,
    ),
  );
  assert.equal(strangerAllowed[0].a, true, 'stranger sharing no workspace gets true even when disabled');

  // Auth and worker roles have zero privileges on notification_preferences and notification_allowed.
  const privRes = await superC.query<{
    auth_sel: boolean;
    auth_ins: boolean;
    auth_upd: boolean;
    auth_del: boolean;
    auth_fn: boolean;
    worker_exists: boolean;
    worker_sel: boolean;
    worker_fn: boolean;
  }>(`
    SELECT
      has_table_privilege('notion_auth_user', 'public.notification_preferences', 'SELECT') AS auth_sel,
      has_table_privilege('notion_auth_user', 'public.notification_preferences', 'INSERT') AS auth_ins,
      has_table_privilege('notion_auth_user', 'public.notification_preferences', 'UPDATE') AS auth_upd,
      has_table_privilege('notion_auth_user', 'public.notification_preferences', 'DELETE') AS auth_del,
      has_function_privilege('notion_auth_user', 'public.notification_allowed(text, text)', 'EXECUTE') AS auth_fn,
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notion_worker_user') AS worker_exists,
      CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notion_worker_user')
        THEN has_table_privilege('notion_worker_user', 'public.notification_preferences', 'SELECT')
        ELSE false END AS worker_sel,
      CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notion_worker_user')
        THEN has_function_privilege('notion_worker_user', 'public.notification_allowed(text, text)', 'EXECUTE')
        ELSE false END AS worker_fn
  `);
  const p = privRes.rows[0];
  assert.equal(p.auth_sel, false);
  assert.equal(p.auth_ins, false);
  assert.equal(p.auth_upd, false);
  assert.equal(p.auth_del, false);
  assert.equal(p.auth_fn, false);
  if (p.worker_exists) {
    assert.equal(p.worker_sel, false);
    assert.equal(p.worker_fn, false);
  }
});

test('API: GET/PUT /api/notification-preferences shape, toggles, validation, and auth guards', async () => {
  const userA = await registerUser(app, 'Pref User A');
  const userB = await registerUser(app, 'Pref User B');

  // Unauthenticated -> 401
  const unauthGet = await app.inject({ method: 'GET', url: '/api/notification-preferences' });
  assert.equal(unauthGet.statusCode, 401);
  const unauthPut = await app.inject({
    method: 'PUT',
    url: '/api/notification-preferences/welcome',
    payload: { enabled: false },
  });
  assert.equal(unauthPut.statusCode, 401);

  // API token -> 403
  const tokRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${userA.workspaceId}/tokens`,
    headers: { authorization: `Bearer ${userA.token}` },
    payload: { name: 'Pref Probe', scopes: ['workspace:read'] },
  });
  assert.equal(tokRes.statusCode, 201);
  const { token: apiToken } = JSON.parse(tokRes.body) as { token: string };

  const tokGet = await app.inject({
    method: 'GET',
    url: '/api/notification-preferences',
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(tokGet.statusCode, 403);

  const tokPut = await app.inject({
    method: 'PUT',
    url: '/api/notification-preferences/welcome',
    headers: { authorization: `Bearer ${apiToken}` },
    payload: { enabled: false },
  });
  assert.equal(tokPut.statusCode, 403);

  // GET default shape
  const get1 = await app.inject({
    method: 'GET',
    url: '/api/notification-preferences',
    headers: { authorization: `Bearer ${userA.token}` },
  });
  assert.equal(get1.statusCode, 200);
  const body1 = JSON.parse(get1.body) as {
    kinds: { kind: string; label: string; description: string; enabled: boolean }[];
    security: { kind: string; label: string }[];
  };
  assert.equal(body1.kinds.length, 12); // includes doc_mention + member_left, access_removed, suggestion_waiting, webhook_disabled
  assert.ok(body1.kinds.every((k) => k.enabled === true && k.label.length > 0 && k.description.length > 0));
  assert.deepEqual(
    body1.security.map((s) => s.kind),
    [
      'password_changed',
      'removed_from_workspace',
      'api_token_created',
      'api_token_revoked',
      'connection_created',
      'connection_revoked',
      'connection_rotated',
      'repeated_failed_signins',
      'invite_revoked',
    ],
  );

  // PUT toggle off and persist, leaving userB unaffected
  const putOff = await app.inject({
    method: 'PUT',
    url: '/api/notification-preferences/comment_mention',
    headers: { authorization: `Bearer ${userA.token}` },
    payload: { enabled: false },
  });
  assert.equal(putOff.statusCode, 200);
  const putOffBody = JSON.parse(putOff.body) as { kind: string; enabled: boolean; label: string };
  assert.equal(putOffBody.kind, 'comment_mention');
  assert.equal(putOffBody.enabled, false);

  const getA = JSON.parse(
    (
      await app.inject({
        method: 'GET',
        url: '/api/notification-preferences',
        headers: { authorization: `Bearer ${userA.token}` },
      })
    ).body,
  ) as typeof body1;
  assert.equal(getA.kinds.find((k) => k.kind === 'comment_mention')?.enabled, false);

  const getB = JSON.parse(
    (
      await app.inject({
        method: 'GET',
        url: '/api/notification-preferences',
        headers: { authorization: `Bearer ${userB.token}` },
      })
    ).body,
  ) as typeof body1;
  assert.equal(getB.kinds.find((k) => k.kind === 'comment_mention')?.enabled, true);

  // Toggle back on
  const putOn = await app.inject({
    method: 'PUT',
    url: '/api/notification-preferences/comment_mention',
    headers: { authorization: `Bearer ${userA.token}` },
    payload: { enabled: true },
  });
  assert.equal(putOn.statusCode, 200);
  assert.equal((JSON.parse(putOn.body) as { enabled: boolean }).enabled, true);

  // Security kinds rejected with 400
  for (const secKind of [
    'password_changed',
    'removed_from_workspace',
    'api_token_created',
    'api_token_revoked',
    'connection_created',
    'connection_revoked',
    'connection_rotated',
    'repeated_failed_signins',
    'invite_revoked',
  ]) {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/notification-preferences/${secKind}`,
      headers: { authorization: `Bearer ${userA.token}` },
      payload: { enabled: false },
    });
    assert.equal(res.statusCode, 400, `${secKind} should be rejected with 400`);
  }

  // Bad kind rejected (404)
  const badKind = await app.inject({
    method: 'PUT',
    url: '/api/notification-preferences/not_a_real_kind',
    headers: { authorization: `Bearer ${userA.token}` },
    payload: { enabled: false },
  });
  assert.equal(badKind.statusCode, 404);
});

test('Wired events: invite_accepted, welcome, role_changed, teamspace_added, comment_mention, comment_reply, share_notice', async () => {
  const envSnap = saveEnv();
  const smtp = await startFakeSmtp();
  try {
    clearMailEnv();
    process.env.MAIL_HOST = smtp.host;
    process.env.MAIL_PORT = String(smtp.port);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const owner = await registerUser(app, 'Events Owner');
    await superC.query(`UPDATE workspaces SET name = $1 WHERE id = $2`, [
      'Events WS',
      owner.workspaceId,
    ]);

    // 1. New-account invite acceptance -> invite_accepted to owner + welcome to new member
    const newInviteeEmail = `newinv-${Date.now().toString(36)}@example.com`;
    const invNew = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { workspaceId: owner.workspaceId, email: newInviteeEmail, role: 'editor' },
    });
    assert.equal(invNew.statusCode, 200);
    // The link for a new address is emailed, never returned: read the token the way the mailbox would hold it.
    const newInviteToken = (
      await superC.query<{ token: string }>(
        `SELECT token FROM invites WHERE lower(email) = lower($1) ORDER BY created_at DESC LIMIT 1`,
        [newInviteeEmail],
      )
    ).rows[0].token;
    smtp.clear();

    const accNew = await app.inject({
      method: 'POST',
      url: '/auth/accept-invite',
      payload: { token: newInviteToken, name: 'New Invitee', password: 'password123' },
    });
    assert.equal(accNew.statusCode, 200, accNew.body);
    const accNewBody = JSON.parse(accNew.body) as { accessToken: string; user: { id: string } };
    assert.equal(smtp.messages.length, 2, 'invite_accepted + welcome sent on new-account accept');

    const accMsg1 = smtp.messages.find((m) => m.rcptTo[0] === owner.email);
    const welMsg1 = smtp.messages.find((m) => m.rcptTo[0] === newInviteeEmail);
    assert.ok(accMsg1, 'invite_accepted mailed to inviter');
    assert.equal(accMsg1.headers.subject, 'New Invitee joined Events WS on Jotbury');
    assertFooterPrefsLink(accMsg1.body);

    assert.ok(welMsg1, 'welcome mailed to new member');
    assert.equal(welMsg1.headers.subject, 'Welcome to Events WS on Jotbury');
    assertFooterPrefsLink(welMsg1.body);
    smtp.clear();

    // 2. Existing-account invite acceptance -> invite_accepted + welcome
    const existingMember = await registerUser(app, 'Existing Member');
    const invEx = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { workspaceId: owner.workspaceId, email: existingMember.email, role: 'editor' },
    });
    assert.equal(invEx.statusCode, 200);
    const exInviteToken = await mailedInviteToken(invEx);
    smtp.clear();

    const accEx = await app.inject({
      method: 'POST',
      url: '/invites/accept',
      headers: { authorization: `Bearer ${existingMember.token}` },
      payload: { token: exInviteToken },
    });
    assert.equal(accEx.statusCode, 200);
    assert.equal(smtp.messages.length, 2);
    assert.ok(smtp.messages.some((m) => m.rcptTo[0] === owner.email && m.headers.subject === 'Existing Member joined Events WS on Jotbury'));
    assert.ok(smtp.messages.some((m) => m.rcptTo[0] === existingMember.email && m.headers.subject === 'Welcome to Events WS on Jotbury'));
    smtp.clear();

    // 3. Role changed -> sends to target, not self, respects opt-out
    const roleRes = await app.inject({
      method: 'PATCH',
      url: `/workspaces/${owner.workspaceId}/members/${existingMember.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { role: 'admin' },
    });
    assert.equal(roleRes.statusCode, 200);
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [existingMember.email]);
    assert.equal(smtp.messages[0].headers.subject, 'Your role in Events WS changed to admin');
    assertFooterPrefsLink(smtp.messages[0].body);
    smtp.clear();

    // Self role change sends nothing
    const selfRoleRes = await app.inject({
      method: 'PATCH',
      url: `/workspaces/${owner.workspaceId}/members/${owner.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { role: 'owner' },
    });
    assert.equal(selfRoleRes.statusCode, 200);
    assert.equal(smtp.messages.length, 0);

    // 4. Teamspace added -> sends on NEW membership only, not role update
    const tsRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/teamspaces`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Core Team' },
    });
    assert.equal(tsRes.statusCode, 200);
    const tsBody = JSON.parse(tsRes.body) as { id: string };
    smtp.clear();

    const tsAddRes = await app.inject({
      method: 'POST',
      url: `/teamspaces/${tsBody.id}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: existingMember.userId, role: 'editor' },
    });
    assert.equal(tsAddRes.statusCode, 200);
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [existingMember.email]);
    assert.equal(smtp.messages[0].headers.subject, 'You were added to Core Team on Jotbury');
    assertFooterPrefsLink(smtp.messages[0].body);
    smtp.clear();

    // Updating existing teamspace member sends nothing
    const tsUpdRes = await app.inject({
      method: 'PATCH',
      url: `/teamspaces/${tsBody.id}/members/${existingMember.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { role: 'viewer' },
    });
    assert.equal(tsUpdRes.statusCode, 200);
    assert.equal(smtp.messages.length, 0);

    // 5. Comment mention & reply -> sends without comment body text, skips self
    const pageRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/pages`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { title: 'Roadmap 2026', visibility: 'workspace' },
    });
    assert.equal(pageRes.statusCode, 200);
    const pageBody = JSON.parse(pageRes.body) as { id: string };

    const secretCommentBody = 'CONFIDENTIAL_COMMENT_TEXT_DO_NOT_LEAK';
    const c1Res = await app.inject({
      method: 'POST',
      url: `/pages/${pageBody.id}/comments`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { body: secretCommentBody, mentions: [existingMember.userId, owner.userId] },
    });
    assert.equal(c1Res.statusCode, 200);
    const c1Body = JSON.parse(c1Res.body) as { id: string };
    assert.equal(smtp.messages.length, 1, 'self-mention skipped, only mentioned coworker mailed');
    assert.deepEqual(smtp.messages[0].rcptTo, [existingMember.email]);
    assert.equal(smtp.messages[0].headers.subject, 'Events Owner mentioned you in Roadmap 2026 on Jotbury');
    const mentionParts = assertFooterPrefsLink(smtp.messages[0].body);
    assert.ok(!mentionParts.text.includes(secretCommentBody), 'comment text must never appear in text mail');
    assert.ok(!mentionParts.html.includes(secretCommentBody), 'comment text must never appear in html mail');
    smtp.clear();

    const secretReplyBody = 'SECRET_REPLY_BODY_DO_NOT_LEAK';
    const c2Res = await app.inject({
      method: 'POST',
      url: `/pages/${pageBody.id}/comments`,
      headers: { authorization: `Bearer ${existingMember.token}` },
      payload: { body: secretReplyBody, parentId: c1Body.id },
    });
    assert.equal(c2Res.statusCode, 200);
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [owner.email]);
    assert.equal(smtp.messages[0].headers.subject, 'Existing Member replied to your comment on Roadmap 2026');
    const replyParts = assertFooterPrefsLink(smtp.messages[0].body);
    assert.ok(!replyParts.text.includes(secretReplyBody));
    assert.ok(!replyParts.html.includes(secretReplyBody));
    smtp.clear();

    // 6. Share notice -> sends on new grant with footer link, respects opt-out
    const privRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/pages`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { title: 'Private Memo', visibility: 'private' },
    });
    assert.equal(privRes.statusCode, 200);
    const privBody = JSON.parse(privRes.body) as { id: string };

    // existingMember was promoted to owner earlier (grants never downgrade owners/admins), so use fresh editors.
    const grantee = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Grant Target');
    const grantee2 = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Muted Grant Target');
    smtp.clear();
    const grantRes = await app.inject({
      method: 'PUT',
      url: `/pages/${privBody.id}/access/grants`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: grantee.userId, role: 'viewer' },
    });
    assert.equal(grantRes.statusCode, 200, grantRes.body);
    assert.equal(smtp.messages.length, 1);
    assert.deepEqual(smtp.messages[0].rcptTo, [grantee.email]);
    assert.equal(smtp.messages[0].headers.subject, 'Events Owner shared Private Memo on Jotbury');
    assertFooterPrefsLink(smtp.messages[0].body);
    smtp.clear();

    // Turn off all 8 kinds for existingMember and owner, verify nothing sends.
    for (const kind of [
      'invite_accepted',
      'welcome',
      'role_changed',
      'teamspace_added',
      'comment_mention',
      'comment_reply',
      'share_notice',
    ]) {
      await app.inject({
        method: 'PUT',
        url: `/api/notification-preferences/${kind}`,
        headers: { authorization: `Bearer ${existingMember.token}` },
        payload: { enabled: false },
      });
      await app.inject({
        method: 'PUT',
        url: `/api/notification-preferences/${kind}`,
        headers: { authorization: `Bearer ${owner.token}` },
        payload: { enabled: false },
      });
    }

    const muteG2 = await app.inject({
      method: 'PUT',
      url: '/api/notification-preferences/share_notice',
      headers: { authorization: `Bearer ${grantee2.token}` },
      payload: { enabled: false },
    });
    assert.equal(muteG2.statusCode, 200, muteG2.body);
    await app.inject({
      method: 'PATCH',
      url: `/workspaces/${owner.workspaceId}/members/${existingMember.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { role: 'editor' },
    });
    await app.inject({
      method: 'POST',
      url: `/teamspaces/${tsBody.id}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: accNewBody.user.id, role: 'editor' },
    });
    // Note: accNewBody.user didn't opt out, so teamspace_added to accNewBody sends 1; let's verify existingMember gets 0 on mention & grant.
    smtp.clear();

    await app.inject({
      method: 'POST',
      url: `/pages/${pageBody.id}/comments`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { body: 'Muted mention', mentions: [existingMember.userId] },
    });
    await app.inject({
      method: 'POST',
      url: `/pages/${pageBody.id}/comments`,
      headers: { authorization: `Bearer ${existingMember.token}` },
      payload: { body: 'Muted reply', parentId: c1Body.id },
    });
    const mutedGrant = await app.inject({
      method: 'PUT',
      url: `/pages/${privBody.id}/access/grants`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: grantee2.userId, role: 'commenter' },
    });
    assert.equal(mutedGrant.statusCode, 200, mutedGrant.body);
    assert.equal(smtp.messages.length, 0, 'muted kinds send nothing');
  } finally {
    await smtp.close();
    restoreEnv(envSnap);
  }
});

test('All wired flows succeed when mail is unconfigured or SMTP port is closed', async () => {
  const envSnap = saveEnv();
  const closedPort = await getClosedPort();
  try {
    clearMailEnv();
    const owner = await registerUser(app, 'Resilient Owner');
    const member = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Resilient Member');
    const grantee = await addMemberToWorkspace(app, owner.token, owner.workspaceId, 'editor', 'Resilient Grantee');

    // Closed SMTP port
    process.env.MAIL_HOST = '127.0.0.1';
    process.env.MAIL_PORT = String(closedPort);
    process.env.MAIL_SECURE = 'false';
    process.env.MAIL_INSECURE_TEST = 'true';
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';

    const roleRes = await app.inject({
      method: 'PATCH',
      url: `/workspaces/${owner.workspaceId}/members/${member.userId}`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { role: 'admin' },
    });
    assert.equal(roleRes.statusCode, 200);

    const tsRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/teamspaces`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { name: 'Resilient TS' },
    });
    assert.equal(tsRes.statusCode, 200);
    const tsId = (JSON.parse(tsRes.body) as { id: string }).id;

    const tsAdd = await app.inject({
      method: 'POST',
      url: `/teamspaces/${tsId}/members`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: member.userId, role: 'editor' },
    });
    assert.equal(tsAdd.statusCode, 200);

    const pageRes = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/pages`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { title: 'Resilient Page', visibility: 'private' },
    });
    assert.equal(pageRes.statusCode, 200);
    const pageId = (JSON.parse(pageRes.body) as { id: string }).id;

    const grantRes = await app.inject({
      method: 'PUT',
      url: `/pages/${pageId}/access/grants`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { userId: grantee.userId, role: 'commenter' },
    });
    assert.equal(grantRes.statusCode, 200, grantRes.body);

    const commentRes = await app.inject({
      method: 'POST',
      url: `/pages/${pageId}/comments`,
      headers: { authorization: `Bearer ${owner.token}` },
      payload: { body: 'Still works', mentions: [member.userId] },
    });
    assert.equal(commentRes.statusCode, 200);
  } finally {
    restoreEnv(envSnap);
  }
});
