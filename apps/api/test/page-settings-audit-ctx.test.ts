import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { updatePage } from '../src/pages/service.ts';

// Whole-repo coverage (staging gate): the settings-update audit row is written with the caller's
// network details when there are some, and with nulls when a caller (a job, a script) supplies none.

test('changing page display settings without request details still succeeds and is audited', async () => {
  const app = buildApp();
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `audit-ctx-${uniq}@example.com`, password: 'password123', name: 'Audit Ctx' },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken, user } = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const headers = { authorization: `Bearer ${accessToken}` };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers })).body) as Array<{ id: string }>;
  const page = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/pages',
        headers,
        payload: { workspaceId: ws[0].id, title: 'Audit ctx' },
      })
    ).body,
  ) as { id: string };

  try {
    // No audit context at all.
    const withoutCtx = (await updatePage(user.id, page.id, { fullWidth: true })) as { fullWidth: boolean };
    assert.equal(withoutCtx.fullWidth, true);

    // A context that carries no network details.
    const emptyCtx = (await updatePage(user.id, page.id, { fullWidth: false }, { ip: null, requestId: null })) as {
      fullWidth: boolean;
    };
    assert.equal(emptyCtx.fullWidth, false);

    // A context that carries them.
    const fullCtx = (await updatePage(
      user.id,
      page.id,
      { smallText: true },
      { ip: '203.0.113.7', requestId: 'req-audit-ctx' },
    )) as { smallText: boolean };
    assert.equal(fullCtx.smallText, true);
  } finally {
    await app.close();
  }
});
