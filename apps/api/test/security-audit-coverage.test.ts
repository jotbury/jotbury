// Jotbury — tests for branches the security-audit changes touched or exposed, so every changed line is exercised.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { ForbiddenError } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `audit-cov-${label}-${uniq}@example.com`, password: 'password123', name: `Audit ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; refreshToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { jwt: body.accessToken, refreshToken: body.refreshToken, userId: body.user.id, workspaceId: ws[0].id };
}

test('WH-06: of three refreshes with one token at once the third is refused and ends every session of the account', async () => {
  // Refreshes of one account are serialised by the credential lock. The second one is taken for a repeat of the first,
  // whose answer got lost (renewal-repeated.test.ts); the third is a reuse, and it ends the sessions of the others too.
  const app = buildApp();
  try {
    const user = await register(app, 'claim-race');
    const answers = await Promise.all(
      [1, 2, 3].map(() => app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: user.refreshToken } })),
    );
    assert.deepEqual(answers.map((a) => a.statusCode).sort(), [200, 200, 401]);
    const live = await appAuthPrisma.refreshToken.count({ where: { userId: user.userId, revokedAt: null } });
    assert.equal(live, 0);
  } finally {
    await app.close();
  }
});

test('the connection guard lets an unmatched /v1 path fall through to the not-found answer', async () => {
  const app = buildApp();
  process.env.WEBHOOK_SECRET_KEY ??= crypto.randomBytes(32).toString('base64');
  try {
    const user = await register(app, 'guard-404');
    const conn = await app.inject({
      method: 'POST',
      url: `/workspaces/${user.workspaceId}/connections`,
      headers: auth(user.jwt),
      payload: { name: 'Guard bot', kind: 'n8n', level: 'read' },
    });
    assert.equal(conn.statusCode, 201, conn.body);
    const { token } = JSON.parse(conn.body) as { token: string };
    // No route matches this path, so it ends in the not-found answer (the web app shell where a build is served,
    // otherwise a JSON 404). The guard must not choke on it and must not hand the connection any API data.
    const res = await app.inject({ method: 'GET', url: '/v1/no-such-route/%70ages', headers: auth(token) });
    assert.ok([200, 404].includes(res.statusCode), `unexpected status ${res.statusCode}: ${res.body}`);
    assert.ok(!res.body.includes('"items"'), 'no API data was returned');
  } finally {
    await app.close();
  }
});

test('restoring a version that holds only a title (no document) keeps the current document and restores the title', async () => {
  const app = buildApp();
  try {
    const user = await register(app, 'restore-title');
    const page = JSON.parse(
      (
        await app.inject({
          method: 'POST',
          url: '/pages',
          headers: auth(user.jwt),
          payload: { workspaceId: user.workspaceId, title: 'First title' },
        })
      ).body,
    ) as { id: string };
    for (const title of ['Second title', 'Third title']) {
      const renamed = await app.inject({ method: 'PATCH', url: `/pages/${page.id}`, headers: auth(user.jwt), payload: { title } });
      assert.equal(renamed.statusCode, 200, renamed.body);
    }

    const versions = JSON.parse((await app.inject({ method: 'GET', url: `/pages/${page.id}/versions`, headers: auth(user.jwt) })).body) as {
      items: Array<{ id: string; reason: string; titleSnapshot: string; sizeBytes: number }>;
    };
    const second = versions.items.find((v) => v.titleSnapshot === 'Second title');
    assert.ok(second, 'a version with the second title exists');
    assert.equal(second.sizeBytes, 0, 'it holds a title only, no document');
    const restored = await app.inject({
      method: 'POST',
      url: `/pages/${page.id}/versions/${second.id}/restore`,
      headers: auth(user.jwt),
    });
    assert.equal(restored.statusCode, 200, restored.body);
    const now = JSON.parse((await app.inject({ method: 'GET', url: `/pages/${page.id}`, headers: auth(user.jwt) })).body) as { title: string };
    assert.equal(now.title, 'Second title');
  } finally {
    await app.close();
  }
});


test('PUT /v1/pages/:id/content answers 403 for a refused page write, and 400 for a document that is not valid', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'v1-put-owner');
    const admin = await register(app, 'v1-put-admin');
    const inv = await app.inject({
      method: 'POST',
      url: '/invites',
      headers: auth(owner.jwt),
      payload: { workspaceId: owner.workspaceId, email: await accountEmail(app, admin.jwt), role: 'admin' },
    });
    assert.equal(inv.statusCode, 200, inv.body);
    const inviteToken = await mailedInviteToken(inv);
    const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(admin.jwt), payload: { token: inviteToken } });
    assert.equal(acc.statusCode, 200, acc.body);

    const minted = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: auth(admin.jwt),
      payload: { name: 'admin write', scopes: ['pages:write', 'blocks:write'] },
    });
    assert.equal(minted.statusCode, 201, minted.body);
    const adminToken = (JSON.parse(minted.body) as { token: string }).token;
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] };

    // An invalid document is a 400 for a writer.
    const open = JSON.parse(
      (
        await app.inject({ method: 'POST', url: '/pages', headers: auth(owner.jwt), payload: { workspaceId: owner.workspaceId, title: 'Open page' } })
      ).body,
    ) as { id: string };
    const bad = await app.inject({
      method: 'PUT',
      url: `/v1/pages/${open.id}/content`,
      headers: auth(adminToken),
      payload: { document: { type: 'paragraph', content: [] } },
    });
    assert.equal(bad.statusCode, 400, bad.body);

    // The page-level write check refuses (a state ordinary data cannot produce for an admin's token): 403.
    const realTransaction = appUserPrisma.$transaction.bind(appUserPrisma) as (...args: unknown[]) => Promise<unknown>;
    const spy = mock.method(appUserPrisma, '$transaction', (async (...args: unknown[]) => {
      if (new Error().stack?.includes('/src/blocks/service.ts')) throw new ForbiddenError();
      return realTransaction(...args);
    }) as never);
    try {
      const denied = await app.inject({
        method: 'PUT',
        url: `/v1/pages/${open.id}/content`,
        headers: auth(adminToken),
        payload: { document: doc },
      });
      assert.equal(denied.statusCode, 403, denied.body);
    } finally {
      spy.mock.restore();
    }
  } finally {
    await app.close();
  }
});

async function accountEmail(app: App, jwt: string): Promise<string> {
  const me = JSON.parse((await app.inject({ method: 'GET', url: '/auth/me', headers: auth(jwt) })).body) as { user: { email: string } };
  return me.user.email;
}

function deepDoc(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { type: 'paragraph', content: [{ type: 'text', text: 'x' }] };
  for (let i = 0; i < depth; i++) node = { type: 'blockquote', content: [node] };
  return { type: 'doc', content: [node] };
}

test('a document nested deeper than the limit is a 400 on both write routes', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'deep-doc');
    const page = JSON.parse(
      (
        await app.inject({ method: 'POST', url: '/pages', headers: auth(owner.jwt), payload: { workspaceId: owner.workspaceId, title: 'Deep' } })
      ).body,
    ) as { id: string };
    const tooDeep = deepDoc(200);

    // The page's own block route.
    const viaBlocks = await app.inject({
      method: 'POST',
      url: '/blocks',
      headers: auth(owner.jwt),
      payload: { pageId: page.id, type: 'doc', content: JSON.stringify(tooDeep) },
    });
    assert.equal(viaBlocks.statusCode, 400, viaBlocks.body);

    // The public API route, with a token that may write.
    const minted = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: auth(owner.jwt),
      payload: { name: 'deep doc', scopes: ['pages:write', 'blocks:write'] },
    });
    assert.equal(minted.statusCode, 201, minted.body);
    const viaV1 = await app.inject({
      method: 'PUT',
      url: `/v1/pages/${page.id}/content`,
      headers: auth((JSON.parse(minted.body) as { token: string }).token),
      payload: { document: tooDeep },
    });
    assert.equal(viaV1.statusCode, 400, viaV1.body);
  } finally {
    await app.close();
  }
});
