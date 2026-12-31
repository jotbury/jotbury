import test from 'node:test';
import assert from 'node:assert';
import { buildApp } from '../src/app.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function setup(
  name: string,
): Promise<{ app: App; token: string; workspaceId: string; email: string; userId: string }> {
  const app = buildApp();
  const email = `sh${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name },
  });
  assert.equal(reg.statusCode, 200);
  const body = JSON.parse(reg.body);
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body);
  return { app, token: body.accessToken, workspaceId: ws[0].id, email, userId: body.user.id };
}

test('owner invites a teammate; invitee accepts and gains access', async () => {
  const a = await setup('Owner A');
  const b = await setup('Invitee B');

  const inv = await a.app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(a.token),
    payload: { workspaceId: a.workspaceId, email: b.email, role: 'editor' },
  });
  assert.equal(inv.statusCode, 200);
  const invite = JSON.parse(inv.body);
  invite.token = await mailedInviteToken(inv);
  assert.ok(invite.token);

  const acc = await b.app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(b.token),
    payload: { token: invite.token },
  });
  assert.equal(acc.statusCode, 200);

  const ws = JSON.parse((await b.app.inject({ method: 'GET', url: '/workspaces', headers: auth(b.token) })).body);
  assert.ok(ws.some((w: { id: string }) => w.id === a.workspaceId), 'B now sees the shared workspace');

  const mem = JSON.parse(
    (await a.app.inject({ method: 'GET', url: `/workspaces/${a.workspaceId}/members`, headers: auth(a.token) })).body,
  );
  assert.equal(mem.length, 2, 'both members listed');
  await a.app.close();
  await b.app.close();
});

test('an invite can only be accepted by the invited email', async () => {
  const a = await setup('Owner A');
  const wrong = await setup('Wrong B');
  const right = await setup('Right C');

  const inv = JSON.parse(
    (
      await a.app.inject({
        method: 'POST',
        url: '/invites',
        headers: auth(a.token),
        payload: { workspaceId: a.workspaceId, email: right.email, role: 'editor' },
      })
    ).body,
  );
  inv.token = await mailedInviteToken(inv);

  const bad = await wrong.app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(wrong.token),
    payload: { token: inv.token },
  });
  assert.equal(bad.statusCode, 404, 'wrong email cannot accept');

  const good = await right.app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(right.token),
    payload: { token: inv.token },
  });
  assert.equal(good.statusCode, 200, 'invited email can accept');
  await a.app.close();
  await wrong.app.close();
  await right.app.close();
});

test('role management with authorization guards', async () => {
  const a = await setup('Owner A');
  const b = await setup('Member B');
  const inv = JSON.parse(
    (
      await a.app.inject({
        method: 'POST',
        url: '/invites',
        headers: auth(a.token),
        payload: { workspaceId: a.workspaceId, email: b.email, role: 'editor' },
      })
    ).body,
  );
  inv.token = await mailedInviteToken(inv);
  await b.app.inject({ method: 'POST', url: '/invites/accept', headers: auth(b.token), payload: { token: inv.token } });

  // A (owner) promotes B to admin.
  const promote = await a.app.inject({
    method: 'PUT',
    url: `/workspaces/${a.workspaceId}/members/${b.userId}/role`,
    headers: auth(a.token),
    payload: { role: 'admin' },
  });
  assert.equal(promote.statusCode, 200);

  // B (admin) cannot grant owner (only owners can).
  const grantOwner = await b.app.inject({
    method: 'PUT',
    url: `/workspaces/${a.workspaceId}/members/${b.userId}/role`,
    headers: auth(b.token),
    payload: { role: 'owner' },
  });
  assert.equal(grantOwner.statusCode, 403, 'admin cannot self-grant owner');

  // A removes B.
  const rem = await a.app.inject({
    method: 'DELETE',
    url: `/workspaces/${a.workspaceId}/members/${b.userId}`,
    headers: auth(a.token),
  });
  assert.equal(rem.statusCode, 200);
  await a.app.close();
  await b.app.close();
});

test('a non-manager cannot create invites', async () => {
  const a = await setup('Owner A');
  const b = await setup('Editor B');
  const inv = JSON.parse(
    (
      await a.app.inject({
        method: 'POST',
        url: '/invites',
        headers: auth(a.token),
        payload: { workspaceId: a.workspaceId, email: b.email, role: 'viewer' },
      })
    ).body,
  );
  inv.token = await mailedInviteToken(inv);
  await b.app.inject({ method: 'POST', url: '/invites/accept', headers: auth(b.token), payload: { token: inv.token } });

  const res = await b.app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(b.token),
    payload: { workspaceId: a.workspaceId, email: 'stranger@example.com', role: 'editor' },
  });
  assert.equal(res.statusCode, 403, 'viewer cannot invite');
  await a.app.close();
  await b.app.close();
});

test('the last owner cannot be removed', async () => {
  const a = await setup('Solo Owner');
  const res = await a.app.inject({
    method: 'DELETE',
    url: `/workspaces/${a.workspaceId}/members/${a.userId}`,
    headers: auth(a.token),
  });
  assert.equal(res.statusCode, 403, 'cannot remove the last owner');
  await a.app.close();
});
