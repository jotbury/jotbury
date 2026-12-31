// Jotbury — Stream S7 members, invites, and account-creation acceptance tests.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { ForbiddenError, ROLES, type Role } from '../src/permissions.ts';
import { createInvite } from '../src/workspaces/service.ts';
import { SUPER_CFG } from './guests-helpers.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  refreshToken: string;
  personalWorkspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `mem-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Mem ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as {
    accessToken: string;
    refreshToken: string;
    user: { id: string };
  };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const workspaces = JSON.parse(wsRes.body) as { id: string; slug: string; role: string }[];
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    refreshToken: body.refreshToken,
    personalWorkspaceId: workspaces[0].id,
  };
}

/** The link of an invite for a new address is emailed, never returned: read its token the way the mailbox holds it. */
async function inviteToken(callerUserId: string, inviteId: string): Promise<string> {
  const row = await withIdentity(callerUserId, (tx) =>
    tx.invite.findUniqueOrThrow({ where: { id: inviteId }, select: { token: true } }),
  );
  return row.token;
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
    url: `/workspaces/${workspaceId}/invites`,
    headers: auth(inviter.token),
    payload: { email: invitee.email, name: 'Invited User', role },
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
let wsA: string;
let wsB: string;
let actors: Record<Role, Actor>;
let outsider: Actor;

before(async () => {
  app = buildApp();
  const owner = await registerActor(app, 'owner');
  const admin = await registerActor(app, 'admin');
  const editor = await registerActor(app, 'editor');
  const commenter = await registerActor(app, 'commenter');
  const viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  wsA = owner.personalWorkspaceId;
  wsB = outsider.personalWorkspaceId;
  actors = { owner, admin, editor, commenter, viewer };

  await inviteAndAccept(app, owner, wsA, admin, 'admin');
  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, commenter, 'commenter');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('role matrix: members list, role PATCH, invites list/create/resend/revoke', async () => {
  // GET /workspaces/:id/members -> all 5 roles 200, outsider 404
  for (const role of ROLES) {
    const res = await app.inject({
      method: 'GET',
      url: `/workspaces/${wsA}/members`,
      headers: auth(actors[role].token),
    });
    assert.equal(res.statusCode, 200, `GET members as ${role}: ${res.body}`);
  }
  const outMem = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/members`,
    headers: auth(outsider.token),
  });
  assert.equal(outMem.statusCode, 404);

  // GET /workspaces/:id/invites -> owner/admin 200, editor/commenter/viewer 403, outsider 404
  for (const role of ROLES) {
    const res = await app.inject({
      method: 'GET',
      url: `/workspaces/${wsA}/invites`,
      headers: auth(actors[role].token),
    });
    const expected = role === 'owner' || role === 'admin' ? 200 : 403;
    assert.equal(res.statusCode, expected, `GET invites as ${role}: ${res.body}`);
  }
  const outInv = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/invites`,
    headers: auth(outsider.token),
  });
  assert.equal(outInv.statusCode, 404);

  // POST /workspaces/:id/invites -> owner/admin 200, editor/commenter/viewer 403, outsider 404
  for (const role of ['editor', 'commenter', 'viewer'] as const) {
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${wsA}/invites`,
      headers: auth(actors[role].token),
      payload: { email: `denied-${role}@example.com`, role: 'viewer' },
    });
    assert.equal(res.statusCode, 403, `POST invites as ${role}`);
  }
  const outCreateInv = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/invites`,
    headers: auth(outsider.token),
    payload: { email: 'outsider-inv@example.com', role: 'viewer' },
  });
  assert.equal(outCreateInv.statusCode, 404);

  // Create invite as admin, resend and revoke
  const created = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/invites`,
    headers: auth(actors.admin.token),
    payload: { email: 'pending-matrix@example.com', name: 'Pending Person', role: 'editor' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const invObj = JSON.parse(created.body) as { id: string; token: string };
  invObj.token = await inviteToken(actors.owner.userId, invObj.id);

  // Editor cannot resend or revoke
  const edResend = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/invites/${invObj.id}/resend`,
    headers: auth(actors.editor.token),
  });
  assert.equal(edResend.statusCode, 403);
  const edRevoke = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${wsA}/invites/${invObj.id}`,
    headers: auth(actors.editor.token),
  });
  assert.equal(edRevoke.statusCode, 403);

  // Cross-workspace owner cannot revoke or resend wsA invite
  const crossRevoke = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${wsB}/invites/${invObj.id}`,
    headers: auth(outsider.token),
  });
  assert.equal(crossRevoke.statusCode, 404);

  // Admin can resend and revoke
  const resend = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/invites/${invObj.id}/resend`,
    headers: auth(actors.admin.token),
  });
  assert.equal(resend.statusCode, 200, resend.body);

  const revoke = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${wsA}/invites/${invObj.id}`,
    headers: auth(actors.admin.token),
  });
  assert.equal(revoke.statusCode, 200, revoke.body);

  // PATCH /workspaces/:id/members/:userId -> editor/commenter/viewer 403, outsider 404
  for (const role of ['editor', 'commenter', 'viewer'] as const) {
    const res = await app.inject({
      method: 'PATCH',
      url: `/workspaces/${wsA}/members/${actors.viewer.userId}`,
      headers: auth(actors[role].token),
      payload: { role: 'commenter' },
    });
    assert.equal(res.statusCode, 403, `PATCH member as ${role}`);
  }
  const outPatch = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${wsA}/members/${actors.viewer.userId}`,
    headers: auth(outsider.token),
    payload: { role: 'commenter' },
  });
  assert.equal(outPatch.statusCode, 404);
});

test('owner protections: admin cannot touch owner, last owner cannot demote/remove/leave', async () => {
  // Admin cannot grant owner
  const grantOwner = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${wsA}/members/${actors.editor.userId}`,
    headers: auth(actors.admin.token),
    payload: { role: 'owner' },
  });
  assert.equal(grantOwner.statusCode, 403);

  // Admin cannot demote owner
  const demoteOwner = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${wsA}/members/${actors.owner.userId}`,
    headers: auth(actors.admin.token),
    payload: { role: 'admin' },
  });
  assert.equal(demoteOwner.statusCode, 403);

  // Admin cannot remove owner
  const removeOwner = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${wsA}/members/${actors.owner.userId}`,
    headers: auth(actors.admin.token),
  });
  assert.equal(removeOwner.statusCode, 403);

  // Last owner cannot demote self
  const selfDemote = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${wsA}/members/${actors.owner.userId}`,
    headers: auth(actors.owner.token),
    payload: { role: 'admin' },
  });
  assert.equal(selfDemote.statusCode, 403);

  // Last owner cannot remove self
  const selfRemove = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${wsA}/members/${actors.owner.userId}`,
    headers: auth(actors.owner.token),
  });
  assert.equal(selfRemove.statusCode, 403);

  // Last owner cannot leave
  const selfLeave = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/leave`,
    headers: auth(actors.owner.token),
  });
  assert.equal(selfLeave.statusCode, 403);
});

test('member removal revokes refresh tokens immediately and non-sole-owner can leave', async () => {
  const temp = await registerActor(app, 'temp-remove');
  await inviteAndAccept(app, actors.owner, wsA, temp, 'editor');

  // Verify temp can refresh before removal
  const refBefore = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    payload: { refreshToken: temp.refreshToken },
  });
  assert.equal(refBefore.statusCode, 200, refBefore.body);
  const { refreshToken: liveRefresh } = JSON.parse(refBefore.body) as { refreshToken: string };

  // Remove temp from wsA
  const del = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${wsA}/members/${temp.userId}`,
    headers: auth(actors.owner.token),
  });
  assert.equal(del.statusCode, 200, del.body);

  // Refresh with liveRefresh must immediately fail 401
  const refAfter = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    payload: { refreshToken: liveRefresh },
  });
  assert.equal(refAfter.statusCode, 401, 'refresh token must be revoked on member removal');

  // Removal revokes every refresh token of the user, which ends every session (pen test L3, decided by the owner
  // 2026-11-30: "Keep it"): the removed user's access token is refused at once, in every workspace, not only wsA.
  const wsMem = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/members`,
    headers: auth(temp.token),
  });
  assert.equal(wsMem.statusCode, 401);
  const elsewhere = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(temp.token) });
  assert.equal(elsewhere.statusCode, 401, 'the removed user is signed out everywhere');

  // Non-sole-owner can leave a workspace
  const leaver = await registerActor(app, 'leaver');
  await inviteAndAccept(app, actors.owner, wsA, leaver, 'viewer');
  const leaveRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/leave`,
    headers: auth(leaver.token),
  });
  assert.equal(leaveRes.statusCode, 200, leaveRes.body);
  const afterLeave = await app.inject({
    method: 'GET',
    url: `/workspaces/${wsA}/members`,
    headers: auth(leaver.token),
  });
  assert.equal(afterLeave.statusCode, 404);
});

test('invite preview masks email and gives identical 404 body for unknown, expired, revoked, and used tokens', async () => {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `alice-${uniq}@domain.example.com`;
  const invRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/invites`,
    headers: auth(actors.owner.token),
    payload: { email, name: 'Alice Invited', role: 'editor' },
  });
  assert.equal(invRes.statusCode, 200, invRes.body);
  const inv = JSON.parse(invRes.body) as { id: string; token: string };
  inv.token = await inviteToken(actors.owner.userId, inv.id);

  // Preview returns workspace name, role, masked email only
  const prev = await app.inject({
    method: 'GET',
    url: `/invites/${encodeURIComponent(inv.token)}/preview`,
  });
  assert.equal(prev.statusCode, 200, prev.body);
  const prevBody = JSON.parse(prev.body) as Record<string, unknown>;
  assert.equal(prevBody.role, 'editor');
  assert.equal(prevBody.name, 'Alice Invited');
  assert.ok(typeof prevBody.workspaceName === 'string' && prevBody.workspaceName.length > 0);
  assert.equal(prevBody.maskedEmail, 'a***@d***.com');
  assert.equal('email' in prevBody, false, 'raw email must not be exposed in preview');
  assert.equal('token' in prevBody, false, 'token must not be echoed in preview');

  // Unknown token 404
  const unknownPrev = await app.inject({
    method: 'GET',
    url: '/invites/unknown-token-that-does-not-exist-12345/preview',
  });
  assert.equal(unknownPrev.statusCode, 404);
  // Too short to be a token at all: the same answer.
  const noToken = await app.inject({ method: 'GET', url: '/invites/short/preview' });
  assert.equal(noToken.statusCode, 404);
  assert.equal(noToken.body, unknownPrev.body);

  // Revoke invite -> preview returns exact same 404 body
  const rev = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${wsA}/invites/${inv.id}`,
    headers: auth(actors.owner.token),
  });
  assert.equal(rev.statusCode, 200);
  const revokedPrev = await app.inject({
    method: 'GET',
    url: `/invites/${encodeURIComponent(inv.token)}/preview`,
  });
  assert.equal(revokedPrev.statusCode, 404);
  assert.equal(revokedPrev.body, unknownPrev.body, 'revoked preview 404 must match unknown');

  // Revoked token cannot be accepted
  const revokedAccept = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: inv.token, name: 'Alice', password: 'password123' },
  });
  assert.equal(revokedAccept.statusCode, 404);

  // Expired invite -> preview & accept return exact same 404 body as unknown
  const expInvRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/invites`,
    headers: auth(actors.owner.token),
    payload: { email: `expired-${uniq}@example.com`, role: 'viewer' },
  });
  assert.equal(expInvRes.statusCode, 200);
  const expInv = JSON.parse(expInvRes.body) as { id: string; token: string };
  expInv.token = await inviteToken(actors.owner.userId, expInv.id);
  await withIdentity(actors.owner.userId, (tx) =>
    tx.invite.update({ where: { id: expInv.id }, data: { expiresAt: new Date(Date.now() - 60_000) } }),
  );

  const expiredPrev = await app.inject({
    method: 'GET',
    url: `/invites/${encodeURIComponent(expInv.token)}/preview`,
  });
  assert.equal(expiredPrev.statusCode, 404);
  assert.equal(expiredPrev.body, unknownPrev.body, 'expired preview 404 must match unknown');

  const unknownAccept = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: 'unknown-token-that-does-not-exist-12345', name: 'X', password: 'password123' },
  });
  const expiredAccept = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: expInv.token, name: 'X', password: 'password123' },
  });
  assert.equal(expiredAccept.statusCode, 404);
  assert.equal(expiredAccept.body, unknownAccept.body, 'expired accept 404 must match unknown');
  assert.equal(revokedAccept.body, unknownAccept.body, 'revoked accept 404 must match unknown');
});

test('POST /auth/accept-invite creates user + membership, blocks replay, handles concurrent race and existing accounts', async () => {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `newbie-${uniq}@example.com`;
  const invRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/invites`,
    headers: auth(actors.owner.token),
    payload: { email, name: 'Newbie', role: 'editor' },
  });
  assert.equal(invRes.statusCode, 200);
  const inv = JSON.parse(invRes.body) as { id: string; token: string };
  inv.token = await inviteToken(actors.owner.userId, inv.id);

  // Two concurrent accepts on the same token: exactly ONE 200, ONE 4xx
  const [r1, r2] = await Promise.all([
    app.inject({
      method: 'POST',
      url: '/auth/accept-invite',
      payload: { token: inv.token, name: 'Newbie One', password: 'strongpassword1' },
    }),
    app.inject({
      method: 'POST',
      url: '/auth/accept-invite',
      payload: { token: inv.token, name: 'Newbie Two', password: 'strongpassword2' },
    }),
  ]);
  const statuses = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 404], `concurrent accepts must yield one 200 and one 404, got ${statuses}`);

  const winner = r1.statusCode === 200 ? r1 : r2;
  const winBody = JSON.parse(winner.body) as {
    user: { id: string; email: string; name: string; mustChangePassword: boolean };
    accessToken: string;
    refreshToken: string;
    workspaceId: string;
    role: string;
  };
  assert.equal(winBody.user.email, email);
  assert.equal(winBody.user.mustChangePassword, false, 'invitees choose their own password');
  assert.equal(winBody.workspaceId, wsA);
  assert.equal(winBody.role, 'editor');

  // Returned tokens work immediately
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(winBody.accessToken),
  });
  assert.equal(wsRes.statusCode, 200, wsRes.body);
  const wsList = JSON.parse(wsRes.body) as { id: string; role: string }[];
  assert.ok(wsList.some((w) => w.id === wsA && w.role === 'editor'));

  // Replay fails with 404
  const replay = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: inv.token, name: 'Replay', password: 'strongpassword3' },
  });
  assert.equal(replay.statusCode, 404);

  // Existing account email returns 409 ACCOUNT_EXISTS without consuming the invite
  const existingUser = await registerActor(app, 'already-exists');
  const invExisting = await app.inject({
    method: 'POST',
    url: `/workspaces/${wsA}/invites`,
    headers: auth(actors.owner.token),
    payload: { email: existingUser.email, role: 'commenter' },
  });
  assert.equal(invExisting.statusCode, 200);
  const existingToken = await mailedInviteToken(invExisting);

  const conflict = await app.inject({
    method: 'POST',
    url: '/auth/accept-invite',
    payload: { token: existingToken, name: 'Duplicate', password: 'password123' },
  });
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal((JSON.parse(conflict.body) as { code?: string }).code, 'ACCOUNT_EXISTS');

  // Invite was not consumed: existing user can sign in and accept via /invites/accept
  const normalAccept = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(existingUser.token),
    payload: { token: existingToken },
  });
  assert.equal(normalAccept.statusCode, 200, normalAccept.body);
});

/** A workspace of its own with two members, and what the database holds of it. */
async function twoMembers(label: string) {
  const owner = await registerActor(app, `${label}-owner`);
  const member = await registerActor(app, `${label}-member`);
  const ws = owner.personalWorkspaceId;
  await inviteAndAccept(app, owner, ws, member, 'editor');
  const db = new pg.Client(SUPER_CFG);
  await db.connect();
  const role = async () => (await db.query<{ role: string }>('SELECT role::text FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [ws, member.userId])).rows[0]?.role;
  const count = async (table: 'audit_log' | 'invites') => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE workspace_id = $1`, [ws])).rows[0].n;
  const change = (method: 'PATCH' | 'DELETE') =>
    app.inject({ method, url: `/workspaces/${ws}/members/${member.userId}`, headers: auth(owner.token), ...(method === 'PATCH' && { payload: { role: 'viewer' } }) });
  return { owner, member, ws, db, role, count, change };
}

for (const method of ['PATCH', 'DELETE'] as const) {
  test(`${method} of a member who is taken out in the same moment: 404, and no entry in the audit log`, async () => {
    const { member, ws, db, role, count, change } = await twoMembers('race');
    try {
      const before = await count('audit_log');
      await db.query('BEGIN');
      await db.query('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2', [ws, member.userId]);
      const answer = change(method).then((res) => res); // sees the member still, and waits for the other one's change
      const waiting = async () => (await db.query('SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))')).rows.length > 0;
      for (const end = Date.now() + 10_000; !(await waiting()); ) assert.ok(Date.now() < end, 'the request waits');
      await db.query('COMMIT');
      const res = await answer;
      assert.equal(res.statusCode, 404, res.body);
      assert.deepEqual(JSON.parse(res.body), { error: 'member not found' });
      assert.equal(await role(), undefined);
      assert.equal(await count('audit_log'), before);
    } finally {
      await db.end();
    }
  });

  test(`${method} of a member when the database fails: 500 that says nothing of it, and nothing has changed`, async () => {
    const { member, db, role, count, change } = await twoMembers('fails');
    try {
      const before = await count('audit_log');
      await db.query(`CREATE FUNCTION test_member_fails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'made to fail'; END $$`);
      await db.query(`CREATE TRIGGER test_member_fails BEFORE UPDATE OR DELETE ON workspace_members FOR EACH ROW WHEN (OLD.user_id = '${member.userId}') EXECUTE FUNCTION test_member_fails()`);
      const res = await change(method);
      assert.equal(res.statusCode, 500, res.body);
      assert.equal((JSON.parse(res.body) as { error: string }).error, 'internal error');
      assert.doesNotMatch(res.body, /made to fail/);
      assert.equal(await role(), 'editor');
      assert.equal(await count('audit_log'), before);
    } finally {
      await db.query('DROP FUNCTION IF EXISTS test_member_fails() CASCADE');
      await db.end();
    }
  });
}

test('an invite without a role, or of a kind that there is not, is refused and not stored', async () => {
  const { owner, ws, db, count } = await twoMembers('no-role');
  try {
    const before = await count('invites');
    for (const payload of [{ email: 'nobody@example.com' }, { email: 'nobody@example.com', kind: 'workspace' }, { email: 'nobody@example.com', role: 'editor', kind: 'guest' }]) {
      const res = await app.inject({ method: 'POST', url: `/workspaces/${ws}/invites`, headers: auth(owner.token), payload });
      assert.equal(res.statusCode, 400, res.body);
      assert.equal((JSON.parse(res.body) as { error: string }).error, 'invalid input');
    }
    // The route lets no other kind through; whoever calls the service directly is refused there.
    await assert.rejects(createInvite(owner.userId, ws, 'nobody@example.com', 'editor', null, undefined, 'guest' as never), ForbiddenError);
    assert.equal(await count('invites'), before);
  } finally {
    await db.end();
  }
});
