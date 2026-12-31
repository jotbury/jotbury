import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { ForbiddenError, NotFoundError } from '../src/permissions.ts';
import { movePageSpace } from '../src/teamspaces/service.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

// Staging gate on 3efeec7: the four refusals of moving a page INTO a teamspace were never
// exercised. Each one must leave the page where it was.

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `mst-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `MST ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { email, token: body.accessToken, userId: body.user.id, workspaceId: ws[0].id };
}

test('moving a page into a teamspace is refused unless the target exists and the mover may write there', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'owner');
    const editor = await register(app, 'editor');
    const inv = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/invites`,
      headers: auth(owner.token),
      payload: { email: editor.email, name: 'Editor', role: 'editor' },
    });
    assert.equal(inv.statusCode, 200, inv.body);
    const token = await mailedInviteToken(inv);
    const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(editor.token), payload: { token } });
    assert.equal(acc.statusCode, 200, acc.body);

    const ts = JSON.parse(
      (
        await app.inject({
          method: 'POST',
          url: `/workspaces/${owner.workspaceId}/teamspaces`,
          headers: auth(owner.token),
          payload: { name: 'Guarded', defaultRole: 'editor' },
        })
      ).body,
    ) as { id: string };

    // The editor owns this page, so only the teamspace side of the move can refuse it.
    const page = JSON.parse(
      (
        await app.inject({
          method: 'POST',
          url: '/pages',
          headers: auth(editor.token),
          payload: { workspaceId: owner.workspaceId, title: 'Editor page' },
        })
      ).body,
    ) as { id: string };

    const stillInPlace = async () => {
      const res = await app.inject({ method: 'GET', url: `/pages/${page.id}`, headers: auth(editor.token) });
      assert.equal(res.statusCode, 200, res.body);
      const p = JSON.parse(res.body) as { visibility: string; teamspaceId: string | null };
      assert.equal(p.visibility, 'workspace');
      assert.equal(p.teamspaceId, null);
    };

    // No teamspace named.
    await assert.rejects(() => movePageSpace(editor.userId, page.id, { visibility: 'teamspace' }), NotFoundError);
    // A teamspace that does not exist in this workspace.
    await assert.rejects(
      () => movePageSpace(editor.userId, page.id, { visibility: 'teamspace', teamspaceId: '00000000-0000-4000-8000-000000000000' }),
      NotFoundError,
    );
    // A real teamspace the mover is not a member of.
    await assert.rejects(
      () => movePageSpace(editor.userId, page.id, { visibility: 'teamspace', teamspaceId: ts.id }),
      ForbiddenError,
    );
    await stillInPlace();

    // Member, but only a viewer there: still refused.
    const added = await app.inject({
      method: 'POST',
      url: `/teamspaces/${ts.id}/members`,
      headers: auth(owner.token),
      payload: { userId: editor.userId, role: 'viewer' },
    });
    assert.equal(added.statusCode, 200, added.body);
    await assert.rejects(
      () => movePageSpace(editor.userId, page.id, { visibility: 'teamspace', teamspaceId: ts.id }),
      ForbiddenError,
    );
    await stillInPlace();
  } finally {
    await app.close();
  }
});
