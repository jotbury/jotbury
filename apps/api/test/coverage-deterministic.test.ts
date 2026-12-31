import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { appUserPrisma, appWorkerPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { encryptWebhookSecret } from '../src/webhooks/crypto.ts';
import { processPendingDeliveries } from '../src/webhooks/worker.ts';

// Deterministic closers (2026-11-26): three paths whose coverage used to depend on test timing, which made
// the staging gate's coverage ratchet and changed-code check flap between runs. Each is driven through a seam
// (a real role, a wrapped transaction, a stubbed worker query) so it is hit on every run. No sleeps, no timing.

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** Replace one method of an object. Returns a restore function. */
function stub(target: object, key: string, fn: (...args: never[]) => unknown): () => void {
  const t = target as Record<string, unknown>;
  const original = t[key];
  t[key] = fn;
  return () => {
    t[key] = original;
  };
}

function quietConsole() {
  const e = mock.method(console, 'error', () => {});
  const w = mock.method(console, 'warn', () => {});
  const l = mock.method(console, 'log', () => {});
  return () => {
    e.mock.restore();
    w.mock.restore();
    l.mock.restore();
  };
}

function uniq() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

async function register(app: App, label: string) {
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `det-${label}-${uniq()}@example.com`, password: 'password123', name: `Det ${label}` },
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
  return JSON.parse(res.body) as { id: string; icon: string | null };
}

// ---------------------------------------------------------------------------------------------------------------------
// routes/history.ts: POST /pages/:pageId/versions/:versionId/restore
// ---------------------------------------------------------------------------------------------------------------------

test('restore: unknown version is 404, a workspace viewer is 403, an unexpected failure is rethrown as 500', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'restore-owner');
    const page = await createPage(app, owner, 'Restore target');
    const missing = '00000000-0000-4000-8000-0000000000aa';

    // NotFoundError -> 404 (owner, real page, version that does not exist)
    const nf = await app.inject({
      method: 'POST',
      url: `/pages/${page.id}/versions/${missing}/restore`,
      headers: auth(owner.token),
    });
    assert.equal(nf.statusCode, 404, nf.body);

    // ForbiddenError -> 403 (invited viewer cannot write the page)
    const inv = await app.inject({
      method: 'POST',
      url: `/workspaces/${owner.workspaceId}/invites`,
      headers: auth(owner.token),
      payload: { email: `det-viewer-${uniq()}@example.com`, name: 'Viewer', role: 'viewer' },
    });
    assert.equal(inv.statusCode, 200, inv.body);
    const { id: inviteId } = JSON.parse(inv.body) as { id: string };
    const { token: inviteToken } = await withIdentity(owner.userId, (tx) =>
      tx.invite.findUniqueOrThrow({ where: { id: inviteId }, select: { token: true } }),
    );
    const acc = await app.inject({
      method: 'POST',
      url: '/auth/accept-invite',
      payload: { token: inviteToken, name: 'Viewer', password: 'password123' },
    });
    assert.equal(acc.statusCode, 200, acc.body);
    const viewerToken = (JSON.parse(acc.body) as { accessToken: string }).accessToken;
    const forbidden = await app.inject({
      method: 'POST',
      url: `/pages/${page.id}/versions/${missing}/restore`,
      headers: auth(viewerToken),
    });
    assert.equal(forbidden.statusCode, 403, forbidden.body);

    // Anything else is rethrown -> 500
    const restoreLog = quietConsole();
    const restore = stub(appUserPrisma, '$transaction', async () => {
      throw new Error('database unavailable');
    });
    try {
      const boom = await app.inject({
        method: 'POST',
        url: `/pages/${page.id}/versions/${missing}/restore`,
        headers: auth(owner.token),
      });
      assert.equal(boom.statusCode, 500, boom.body);
    } finally {
      restore();
      restoreLog();
    }
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The last line of an error branch, `throw e`, of routes that only ever met the errors they know. The coverage of the whole suite counted it
// as reached in some runs and not in others, although the requests were the same (2026-12-26: ai.ts and history.ts).
// ---------------------------------------------------------------------------------------------------------------------

test('a failure nobody expects is a 500 that tells nothing, and the same request works again after it', async () => {
  const app = buildApp();
  try {
    const owner = await register(app, 'unexpected');
    const page = await createPage(app, owner, 'Unexpected');
    const ws = owner.workspaceId;
    const missing = '00000000-0000-4000-8000-0000000000aa';
    const generate = { workspaceId: ws, action: 'summarize', text: 'some words' };
    const requests = [
      ['GET', `/pages/${page.id}/versions`, undefined, 200],
      ['GET', `/pages/${page.id}/versions/${missing}`, undefined, 404],
      ['GET', `/workspaces/${ws}/tokens`, undefined, 200],
      ['PATCH', `/workspaces/${ws}`, { name: 'Renamed' }, 200],
      ['GET', `/workspaces/${ws}/export.zip`, undefined, 200],
      ['POST', '/ai/generate', generate, null],
      ['POST', '/ai/transform', { workspaceId: ws, action: 'shorten', text: 'some words' }, null],
    ] as const;
    const send = ([method, url, payload]: (typeof requests)[number]) => app.inject({ method, url, headers: auth(owner.token), payload });

    const restoreLog = quietConsole();
    const restore = stub(appUserPrisma, '$transaction', async () => {
      throw new Error('database unavailable');
    });
    try {
      for (const request of requests) {
        const res = await send(request);
        assert.equal(res.statusCode, 500, `${request[0]} ${request[1]}: ${res.body}`);
        assert.ok(!res.body.includes('database unavailable'), res.body);
      }
    } finally {
      restore();
      restoreLog();
    }
    // The AI is left out here: whether a model answers is not this test's business.
    for (const request of requests) {
      if (request[3] === null) continue;
      const res = await send(request);
      assert.equal(res.statusCode, request[3], `${request[0]} ${request[1]}: ${res.body.slice(0, 200)}`);
    }
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// pages/service.ts: auto-icon re-read, `?? updated` fallback
// ---------------------------------------------------------------------------------------------------------------------

/** Wrap appUserPrisma.$transaction so that, once the auto-icon updateMany has run, the next page.findFirst returns null. */
function stubAutoIconReread(): () => void {
  const original = appUserPrisma.$transaction.bind(appUserPrisma) as unknown as (
    fn: (tx: unknown) => Promise<unknown>,
  ) => Promise<unknown>;
  return stub(appUserPrisma, '$transaction', (fn: (tx: unknown) => Promise<unknown>) =>
    original((tx) => {
      const t = tx as { page: object };
      let afterIconWrite = false;
      const page = new Proxy(t.page, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (key === 'updateMany') {
            return (...args: unknown[]) => {
              afterIconWrite = true;
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          if (key === 'findFirst') {
            return (...args: unknown[]) =>
              afterIconWrite ? Promise.resolve(null) : (value as (...a: unknown[]) => unknown).apply(target, args);
          }
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
      const wrapped = new Proxy(t, { get: (target, key) => (key === 'page' ? page : Reflect.get(target, key)) });
      return fn(wrapped);
    }),
  );
}

test('auto-icon: a title edit re-reads the page (icon assigned), and falls back to the updated row when the re-read finds nothing', async () => {
  const app = buildApp();
  try {
    const u = await register(app, 'autoicon');

    // Non-null side: the re-read returns the page with the freshly assigned emoji.
    const p1 = await createPage(app, u, '');
    assert.equal(p1.icon, null);
    const ok = await app.inject({
      method: 'PATCH',
      url: `/pages/${p1.id}`,
      headers: auth(u.token),
      payload: { title: 'Roadmap' },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.ok((JSON.parse(ok.body) as { icon: string | null }).icon, 'icon was assigned by the re-read');

    // Null side: findFirst returns null after the icon write, so `?? updated` supplies the row (still without an icon).
    const p2 = await createPage(app, u, '');
    const restore = stubAutoIconReread();
    try {
      const res = await app.inject({
        method: 'PATCH',
        url: `/pages/${p2.id}`,
        headers: auth(u.token),
        payload: { title: 'Fallback' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = JSON.parse(res.body) as { title: string; icon: string | null };
      assert.equal(body.title, 'Fallback');
      assert.equal(body.icon, null, 'fallback row is the pre-icon update result');
    } finally {
      restore();
    }
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// webhooks/worker.ts: permanent failure with and without auto-disable
// ---------------------------------------------------------------------------------------------------------------------

// A key built at runtime (32 bytes, base64) so no key-shaped literal sits in the source.
const WORKER_KEY = Buffer.alloc(32, 7).toString('base64');

/**
 * Drive one claimed delivery with attempts exhausted to a permanent failure. The target is a loopback literal, which the
 * SSRF guard refuses outside the test allowance, so the send fails the same way on every run with no network. The
 * `complete_webhook_delivery` answer is stubbed to say whether the webhook was auto-disabled.
 */
async function permanentFailure(disabled: boolean) {
  const saved = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = WORKER_KEY;
  const restoreLog = quietConsole();
  const completed: Array<{ status: unknown; attempts: unknown }> = [];
  let restore: (() => void) | null = null;
  try {
    const secretEncrypted = encryptWebhookSecret('whsec-deterministic-test');
    restore = stub(appWorkerPrisma, '$queryRawUnsafe', async (sql: string, ...args: unknown[]) => {
      if (sql.includes('claim_webhook_deliveries')) {
        return [
          {
            id: '00000000-0000-4000-8000-0000000000e1',
            webhook_id: '00000000-0000-4000-8000-0000000000e2',
            workspace_id: '00000000-0000-4000-8000-0000000000e3',
            event: 'page.created',
            payload: { hello: 'world' },
            attempts: 99,
            created_at: new Date(),
            url: 'http://127.0.0.1:8080/hook',
            secret_encrypted: secretEncrypted,
            claim_nonce: 'nonce-det',
          },
        ];
      }
      completed.push({ status: args[1], attempts: args[2] });
      return [{ complete_webhook_delivery: disabled }];
    });
    const summary = await processPendingDeliveries();
    return { summary, completed };
  } finally {
    restore?.();
    restoreLog();
    if (saved === undefined) delete process.env.WEBHOOK_SECRET_KEY;
    else process.env.WEBHOOK_SECRET_KEY = saved;
  }
}

test('worker: a permanent delivery failure that does not auto-disable the webhook only counts as failed', async () => {
  const { summary, completed } = await permanentFailure(false);
  assert.deepEqual(summary, { claimed: 1, delivered: 0, retried: 0, failed: 1, autoDisabled: 0 });
  assert.deepEqual(completed, [{ status: 'failed', attempts: 100 }]);
});

test('worker: a permanent delivery failure that auto-disables the webhook counts autoDisabled and notifies', async () => {
  const { summary, completed } = await permanentFailure(true);
  assert.deepEqual(summary, { claimed: 1, delivered: 0, retried: 0, failed: 1, autoDisabled: 1 });
  assert.deepEqual(completed, [{ status: 'failed', attempts: 100 }]);
});
