import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { buildApp } from '../src/app.ts';
import { appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { ForbiddenError } from '../src/permissions.ts';
import { computeRollupValue, type DbPropertyRecord } from '../src/databases/values.ts';
import { PreviewTooLargeError, safeFetchHtml, setTestAllowedPreviewOrigin } from '../src/linkpreview/ssrf.ts';

// Deterministic closers, part 2 (2026-11-26): data-dependent paths whose coverage used to vary between runs
// because no fixed test reached them. Each is driven through a real row or a stubbed failure, so it is hit on every run.

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function uniq() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

async function register(app: App, label: string) {
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `det2-${label}-${uniq()}@example.com`, password: 'password123', name: `Det2 ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return { token: body.accessToken, userId: body.user.id, workspaceId: ws[0].id };
}

async function createPage(app: App, u: { token: string; workspaceId: string }, title: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(u.token),
    payload: { workspaceId: u.workspaceId, title },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { id: string };
}

// ---------------------------------------------------------------------------------------------------------------------
// pages/tools.ts duplicatePage: a doc block whose content is not JSON is copied verbatim
// ---------------------------------------------------------------------------------------------------------------------

test('duplicate: a doc block whose content is not valid JSON is copied verbatim', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'dup-nonjson');
    const page = await createPage(app, owner, 'Legacy plain text');
    const legacy = 'this legacy doc is plain text, {not json';
    await withIdentity(owner.userId, async (tx) => {
      await tx.block.create({
        data: { pageId: page.id, workspaceId: owner.workspaceId, type: 'doc', content: legacy, position: 'A0' },
      });
    });

    const dup = await app.inject({ method: 'POST', url: `/pages/${page.id}/duplicate`, headers: auth(owner.token) });
    assert.equal(dup.statusCode, 200, dup.body);
    const copyId = (JSON.parse(dup.body) as { page: { id: string } }).page.id;
    assert.notEqual(copyId, page.id);

    const copied = await withIdentity(owner.userId, (tx) =>
      tx.block.findMany({ where: { pageId: copyId, type: 'doc' }, select: { content: true } }),
    );
    assert.equal(copied.length, 1);
    assert.equal(copied[0].content, legacy, 'non-JSON content is copied unchanged');
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// routes/v1.ts PUT /v1/pages/:id/content: an unexpected failure is rethrown and surfaces as 500
// ---------------------------------------------------------------------------------------------------------------------

test('v1 PUT content: an unexpected failure is rethrown as 500', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'v1-put');
    const page = await createPage(app, owner, 'v1 target');
    const mint = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: auth(owner.token),
      payload: { name: 'det2', scopes: ['blocks:write', 'pages:read'] },
    });
    assert.equal(mint.statusCode, 201, mint.body);
    const { token } = JSON.parse(mint.body) as { token: string };

    const log = mock.method(console, 'error', () => {});
    const original = appUserPrisma.$transaction.bind(appUserPrisma);
    const holder = appUserPrisma as unknown as Record<string, unknown>;
    // Call 1 is the token authentication (must succeed so the handler runs); call 2 is `pages.getPage`, the first
    // read inside the handler's try block: failing it with a plain Error reaches the final `throw e`.
    let calls = 0;
    holder.$transaction = async (...args: unknown[]) => {
      calls += 1;
      if (calls === 1) return (original as (...a: unknown[]) => Promise<unknown>)(...args);
      throw new Error('database unavailable');
    };
    try {
      const boom = await app.inject({
        method: 'PUT',
        url: `/v1/pages/${page.id}/content`,
        headers: auth(token),
        payload: { document: { type: 'doc', content: [] } },
      });
      assert.equal(boom.statusCode, 500, boom.body);
      assert.equal(calls, 2, 'authentication passed, then the handler read failed');
    } finally {
      holder.$transaction = original;
      log.mock.restore();
    }
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// routes/v1.ts PATCH /v1/databases/:id/properties/:propId: a ForbiddenError answers 403, anything unexpected is rethrown
// ---------------------------------------------------------------------------------------------------------------------

test('v1 PATCH property: a ForbiddenError from the service is 403 forbidden, an unexpected failure is rethrown as 500', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'v1-prop');
    const mint = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/tokens`,
      headers: auth(owner.token),
      payload: { name: 'det2-prop', scopes: ['databases:read', 'databases:write'] },
    });
    assert.equal(mint.statusCode, 201, mint.body);
    const { token } = JSON.parse(mint.body) as { token: string };
    const created = await app.inject({ method: 'POST', url: '/v1/databases', headers: auth(token), payload: { name: 'Det2 props' } });
    assert.equal(created.statusCode, 201, created.body);
    const dbId = (JSON.parse(created.body) as { database: { id: string } }).database.id;
    const added = await app.inject({
      method: 'POST',
      url: `/v1/databases/${dbId}/properties`,
      headers: auth(token),
      payload: { name: 'P', type: 'text' },
    });
    assert.equal(added.statusCode, 201, added.body);
    const propId = (JSON.parse(added.body) as { property: { id: string } }).property.id;

    const log = mock.method(console, 'error', () => {});
    const original = appUserPrisma.$transaction.bind(appUserPrisma);
    const holder = appUserPrisma as unknown as Record<string, unknown>;
    // Call 1 is the token authentication and call 2 is `dbs.getDatabase` (both must succeed so the handler reaches
    // `dbs.updateProperty`); call 3 is updateProperty's own transaction, which fails with the error under test.
    const failThird = (err: Error) => {
      let calls = 0;
      holder.$transaction = async (...args: unknown[]) => {
        calls += 1;
        if (calls <= 2) return (original as (...a: unknown[]) => Promise<unknown>)(...args);
        throw err;
      };
      return () => calls;
    };
    const patch = () =>
      app.inject({ method: 'PATCH', url: `/v1/databases/${dbId}/properties/${propId}`, headers: auth(token), payload: { name: 'Q' } });
    try {
      const forbiddenCalls = failThird(new ForbiddenError());
      const forbidden = await patch();
      assert.equal(forbidden.statusCode, 403, forbidden.body);
      assert.equal((JSON.parse(forbidden.body) as { error: { code: string } }).error.code, 'forbidden');
      assert.equal(forbiddenCalls(), 3, 'authentication and the database read passed, then the update failed');

      const boomCalls = failThird(new Error('database unavailable'));
      const boom = await patch();
      assert.equal(boom.statusCode, 500, boom.body);
      assert.equal(boomCalls(), 3);
    } finally {
      holder.$transaction = original;
      log.mock.restore();
    }
    const after = await app.inject({ method: 'GET', url: `/v1/databases/${dbId}`, headers: auth(token) });
    const names = (JSON.parse(after.body) as { database: { properties: Array<{ name: string }> } }).database.properties.map((p) => p.name);
    assert.ok(names.includes('P') && !names.includes('Q'), 'neither failed rename was stored');
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// databases/values.ts computeRollupValue(percent_done): the two early returns
// ---------------------------------------------------------------------------------------------------------------------

function rollupProp(type: string, config: unknown): DbPropertyRecord {
  return {
    id: 'prop-1',
    databaseId: 'db-1',
    workspaceId: 'ws-1',
    name: 'p',
    type,
    config,
    position: 'A0',
    createdAt: new Date(0),
  } as unknown as DbPropertyRecord;
}

test('percent_done rollup: a non-status target property and a status with no done option both give 0', () => {
  const when = new Date(0);
  const pages = new Map([
    ['r1', { id: 'r1', title: 'one', createdAt: when, updatedAt: when, createdBy: null, updatedBy: null }],
  ]);
  const values = new Map<string, unknown>([['r1:prop-1', 'opt-a']]);

  assert.equal(computeRollupValue('percent_done', ['r1'], rollupProp('number', {}), pages, values, new Map()), 0);
  assert.equal(
    computeRollupValue(
      'percent_done',
      ['r1'],
      rollupProp('status', { options: [{ id: 'opt-a', name: 'Todo', color: 'gray', group: 'not_started' }] }),
      pages,
      values,
      new Map(),
    ),
    0,
  );
  // Sanity: with a done option the same value is counted.
  assert.equal(
    computeRollupValue(
      'percent_done',
      ['r1'],
      rollupProp('status', { options: [{ id: 'opt-a', name: 'Done', color: 'green', group: 'done' }] }),
      pages,
      values,
      new Map(),
    ),
    1,
  );
});

// ---------------------------------------------------------------------------------------------------------------------
// routes/database-views.ts: an empty `limit` query value is rejected as invalid input
// ---------------------------------------------------------------------------------------------------------------------

test('view rows: an empty limit query value is a 400 invalid_input', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'view-limit');
    const res = await app.inject({
      method: 'GET',
      url: '/views/00000000-0000-4000-8000-0000000000bb/rows?limit=',
      headers: auth(owner.token),
    });
    assert.equal(res.statusCode, 400, res.body);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// linkpreview/ssrf.ts resolveSafeAddress: an IPv6 literal on the test-allowed origin is pinned as family 6
// ---------------------------------------------------------------------------------------------------------------------

test('link preview fetch: an IPv6 literal on the allowed test origin is used as is (no DNS, no socket)', async () => {
  let pinned: { address: string; family: number } | null = null;
  const request = mock.method(https, 'request', ((
    options: { lookup: (h: string, o: object, cb: (e: null, a: string, f: number) => void) => void },
    cb: (res: EventEmitter) => void,
  ) => {
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    req.destroy = () => {};
    // As a real request: the answer comes only after the address is known.
    req.end = () => options.lookup('ignored', {}, (_e, address, family) => {
      pinned = { address, family };
      const res = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string> };
      res.statusCode = 200;
      res.headers = { 'content-type': 'text/html; charset=utf-8' };
      cb(res);
      res.emit('data', Buffer.from('<html>ok</html>'));
      res.emit('end');
    });
    return req;
  }) as unknown as typeof https.request);
  setTestAllowedPreviewOrigin('https://[::1]:8443');
  try {
    const out = await safeFetchHtml('https://[::1]:8443/page');
    assert.equal(out.html, '<html>ok</html>');
    assert.deepEqual(pinned, { address: '::1', family: 6 });
  } finally {
    setTestAllowedPreviewOrigin(null);
    request.mock.restore();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// linkpreview/ssrf.ts fetchOnce: a response that ends after the fetch already failed is ignored
// ---------------------------------------------------------------------------------------------------------------------

test('link preview fetch: an end event after the body-size failure is ignored (no real socket, no DNS)', async () => {
  const request = mock.method(https, 'request', ((_options: unknown, cb: (res: EventEmitter) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
        destroy: () => void;
        resume: () => void;
      };
      res.statusCode = 200;
      res.headers = { 'content-type': 'text/html' };
      res.destroy = () => {};
      res.resume = () => {};
      cb(res);
      // Oversize chunk fails the fetch; the late `end` and `error` must then be ignored, not settle twice.
      res.emit('data', Buffer.from('0123456789'));
      res.emit('end');
      res.emit('error', new Error('late'));
    };
    return req;
  }) as unknown as typeof https.request);
  try {
    // A literal public IP: validated without any name resolution.
    await assert.rejects(safeFetchHtml('https://93.184.216.34/page', { maxBytes: 4 }), PreviewTooLargeError);
    assert.equal(request.mock.callCount(), 1);
  } finally {
    request.mock.restore();
  }
});
