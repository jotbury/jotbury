import test from 'node:test';
import assert from 'node:assert/strict';
import type { Prisma } from '@prisma/client';
import { buildApp } from '../src/app.ts';
import { resolveInheritedPageScope } from '../src/databases/page-access.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

// Whole-repo coverage (staging gate), two guards no suite reached:
//  - a workspace admin who did not create a page still cannot move it to "private" (only the creator can)
//  - a page that claims the teamspace visibility but has lost its teamspace hands its children no teamspace id

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `msp-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `MSP ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken } = JSON.parse(reg.body) as { accessToken: string };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(accessToken) })).body) as Array<{
    id: string;
  }>;
  return { email, token: accessToken, workspaceId: ws[0].id };
}

test('a workspace admin who did not create a page cannot move it to private', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'owner');
    const admin = await register(app, 'admin');
    const inv = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/invites`,
      headers: auth(owner.token),
      payload: { email: admin.email, name: 'Admin', role: 'admin' },
    });
    assert.equal(inv.statusCode, 200, inv.body);
    const token = await mailedInviteToken(inv);
    const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(admin.token), payload: { token } });
    assert.equal(acc.statusCode, 200, acc.body);

    const page = JSON.parse(
      (
        await app.inject({
          method: 'POST',
          url: '/pages',
          headers: auth(owner.token),
          payload: { workspaceId: owner.workspaceId, title: 'Owner page' },
        })
      ).body,
    ) as { id: string };

    const denied = await app.inject({
      method: 'PATCH',
      url: `/pages/${page.id}/move-space`,
      headers: auth(admin.token),
      payload: { visibility: 'private' },
    });
    assert.equal(denied.statusCode, 403, denied.body);

    const still = JSON.parse(
      (await app.inject({ method: 'GET', url: `/pages/${page.id}`, headers: auth(owner.token) })).body,
    ) as { visibility: string };
    assert.equal(still.visibility, 'workspace', 'the refused move changed nothing');
  } finally {
    await app.close();
  }
});

test('a teamspace page that lost its teamspace gives its children no teamspace id', async () => {
  const tx = {
    page: {
      findFirst: async () => ({ id: 'page-1', visibility: 'teamspace', teamspaceId: null }),
    },
  } as unknown as Prisma.TransactionClient;
  const scope = await resolveInheritedPageScope(tx, 'workspace-1', 'page-1', { requireWrite: false });
  assert.deepEqual(scope, { visibility: 'teamspace', teamspaceId: null });
});
