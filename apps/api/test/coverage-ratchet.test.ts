import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma, appWorkerPrisma } from '../src/db.ts';
import {
  AuthError,
  InviteAccountExistsError,
  InviteInvalidError,
  ResetTokenInvalidError,
  acceptInviteAndRegister,
  changePassword,
  checkResetPasswordIpLimit,
  me,
  processForgotPassword,
  resetPassword,
  resetPasswordResetRateLimiters,
} from '../src/auth/service.ts';
import { invalidateCollab, registerRoomInvalidator } from '../src/collab/invalidate.ts';
import { invalidateActiveRoom } from '../src/collab/rooms.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import {
  processPendingDeliveries,
  resetWebhookPruneClock,
  startWebhookWorker,
} from '../src/webhooks/worker.ts';

// Coverage-ratchet closers (staging gate 2026-11-25): error and race paths of auth, search, db and the
// webhook worker that the happy-path suites never reached. Every test makes a dependency fail through a seam
// (a stubbed Prisma method, a stubbed fake transaction) and asserts the observable result; nothing is skipped or retried.

type App = ReturnType<typeof buildApp>;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** Replace one method of a Prisma object (model delegates expose no own methods, so assign directly). Returns a restore function. */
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
  return () => {
    e.mock.restore();
    w.mock.restore();
  };
}

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `rat-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Rat ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; refreshToken: string; user: { id: string } };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Array<{
    id: string;
  }>;
  return {
    email,
    token: body.accessToken,
    refreshToken: body.refreshToken,
    userId: body.user.id,
    workspaceId: ws[0].id,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// auth routes
// ---------------------------------------------------------------------------------------------------------------------

test('logout succeeds whatever Authorization header rides along (valid, garbage or non-Bearer)', async () => {
  const app = buildApp();
  const u = await register(app, 'logout');
  for (const headers of [auth(u.token), auth('not-a-real-jwt'), { authorization: 'Basic abc' }, {}]) {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers,
      payload: { refreshToken: 'x'.repeat(20) },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(JSON.parse(res.body), { ok: true });
  }
  await app.close();
});

test('refresh: an unexpected failure is a 500, an invalid token a 401', async () => {
  const app = buildApp();
  const bad = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: 'y'.repeat(40) } });
  assert.equal(bad.statusCode, 401, bad.body);

  const restoreLog = quietConsole();
  // Refresh runs in one locked transaction (credential-lock.ts); a failure there is unexpected.
  const restore = stub(appAuthPrisma, '$transaction', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: 'y'.repeat(40) } });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    restore();
    restoreLog();
    await app.close();
  }
});

test('GET /auth/me: a user who vanishes after the token check is 404, a database failure is 500', async () => {
  const app = buildApp();
  const u = await register(app, 'me');

  // requireAuth looks the user up first (call 1), the handler a second time (call 2). Let call 1 through, fail call 2.
  const realFind = appAuthPrisma.user.findUnique.bind(appAuthPrisma.user) as (a: unknown) => Promise<unknown>;
  let calls = 0;
  const restoreGone = stub(appAuthPrisma.user, 'findUnique', async (a: unknown) => {
    calls += 1;
    return calls === 1 ? realFind(a) : null;
  });
  try {
    const res = await app.inject({ method: 'GET', url: '/auth/me', headers: auth(u.token) });
    assert.equal(res.statusCode, 404, res.body);
  } finally {
    restoreGone();
  }

  calls = 0;
  const restoreLog = quietConsole();
  const restoreFail = stub(appAuthPrisma.user, 'findUnique', async (a: unknown) => {
    calls += 1;
    if (calls === 1) return realFind(a);
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({ method: 'GET', url: '/auth/me', headers: auth(u.token) });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    restoreFail();
    restoreLog();
    await app.close();
  }
});

test('accept-invite: an unexpected claim failure is a 500, not a 4xx', async () => {
  const app = buildApp();
  const restoreLog = quietConsole();
  const restore = stub(appAuthPrisma, '$queryRawUnsafe', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/accept-invite',
      payload: { token: 'x'.repeat(16), name: 'Nobody', password: 'password123' },
    });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    restore();
    restoreLog();
    await app.close();
  }
});

test('reset-password: a missing token is 400, an unexpected failure is 500', async () => {
  const app = buildApp();
  resetPasswordResetRateLimiters();
  const missing = await app.inject({ method: 'POST', url: '/auth/reset-password', payload: { newPassword: 'password123' } });
  assert.equal(missing.statusCode, 400, missing.body);
  assert.deepEqual(JSON.parse(missing.body), { error: 'invalid or expired link' });

  const invalid = await app.inject({
    method: 'POST',
    url: '/auth/reset-password',
    payload: { token: 'no-such-token', newPassword: 'password123' },
  });
  assert.equal(invalid.statusCode, 400, invalid.body);

  const restoreLog = quietConsole();
  const restore = stub(appAuthPrisma.passwordResetToken, 'findUnique', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/reset-password',
      payload: { token: 'any-token', newPassword: 'password123' },
    });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    restore();
    restoreLog();
    await app.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// auth service
// ---------------------------------------------------------------------------------------------------------------------

test('changePassword and me reject a missing or disabled account', async () => {
  const restore = stub(appAuthPrisma.user, 'findUnique', async () => null);
  try {
    await assert.rejects(changePassword('missing', 'a', 'b'), AuthError);
    await assert.rejects(me('missing'), AuthError);
  } finally {
    restore();
  }
  const restoreDisabled = stub(appAuthPrisma.user, 'findUnique', async () => ({ id: 'u', disabledAt: new Date() }));
  try {
    await assert.rejects(changePassword('u', 'a', 'b'), AuthError);
    await assert.rejects(me('u'), AuthError);
  } finally {
    restoreDisabled();
  }
});

test('acceptInviteAndRegister maps every claim failure to the right error and rethrows the unknown ones', async () => {
  const cases: Array<{ thrown: unknown; expect: unknown }> = [
    { thrown: { meta: { code: '23505' } }, expect: InviteAccountExistsError },
    { thrown: { code: '23505' }, expect: InviteAccountExistsError },
    { thrown: new Error('account_exists'), expect: InviteAccountExistsError },
    { thrown: { meta: { message: 'account_exists' } }, expect: InviteAccountExistsError },
    { thrown: { meta: { code: 'P0002' } }, expect: InviteInvalidError },
    { thrown: new Error('invalid_invite'), expect: InviteInvalidError },
    { thrown: { meta: { message: 'invalid_invite' } }, expect: InviteInvalidError },
  ];
  for (const c of cases) {
    const restore = stub(appAuthPrisma, '$queryRawUnsafe', async () => {
      throw c.thrown;
    });
    try {
      await assert.rejects(acceptInviteAndRegister('tok-12345678', 'Name', 'password123'), c.expect as never);
    } finally {
      restore();
    }
  }

  // Unknown failures (an Error, and a non-Error value with no code) are rethrown untouched.
  const boom = new Error('database unavailable');
  for (const thrown of [boom, 'plain string']) {
    const restore = stub(appAuthPrisma, '$queryRawUnsafe', async () => {
      throw thrown;
    });
    try {
      await assert.rejects(acceptInviteAndRegister('tok-12345678', 'Name', 'password123'), (e) => e === thrown);
    } finally {
      restore();
    }
  }

  // An empty result means the invite is not claimable.
  const restoreEmpty = stub(appAuthPrisma, '$queryRawUnsafe', async () => []);
  try {
    await assert.rejects(acceptInviteAndRegister('tok-12345678', 'Name', 'password123'), InviteInvalidError);
  } finally {
    restoreEmpty();
  }
});

test('accepting a workspace invite still succeeds when the inviter lookup fails', async () => {
  const app = buildApp();
  const owner = await register(app, 'inviter');
  const email = `rat-invitee-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const inv = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/invites`,
    headers: auth(owner.token),
    payload: { email, name: 'Invitee', role: 'viewer' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const { id: inviteId } = JSON.parse(inv.body) as { id: string };
  const { token } = await withIdentity(owner.userId, (tx) =>
    tx.invite.findUniqueOrThrow({ where: { id: inviteId }, select: { token: true } }),
  );

  const restore = stub(appUserPrisma, '$transaction', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/accept-invite',
      payload: { token, name: 'Invitee', password: 'password123' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((JSON.parse(res.body) as { role: string }).role, 'viewer');
  } finally {
    restore();
    await app.close();
  }
});

test('the reset-password IP limiter sheds stale buckets, then the oldest, once 10000 addresses are tracked', () => {
  resetPasswordResetRateLimiters();
  const realNow = Date.now;
  const t0 = realNow.call(Date);
  try {
    for (let i = 0; i < 10_000; i += 1) assert.equal(checkResetPasswordIpLimit(`10.0.${i >> 8}.${i & 255}`), true);
    // Two hours later every old bucket is stale: the next new address prunes them all.
    const nowMock = mock.method(Date, 'now', () => t0 + 2 * 60 * 60 * 1000);
    try {
      assert.equal(checkResetPasswordIpLimit('192.0.2.1'), true);
      // Refill with fresh buckets, then one more address: nothing is stale, so the oldest are evicted.
      for (let i = 0; i < 10_000; i += 1) checkResetPasswordIpLimit(`172.16.${i >> 8}.${i & 255}`);
      assert.equal(checkResetPasswordIpLimit('192.0.2.2'), true);
      // The very first address was evicted, so it starts over (and is allowed) instead of being limited.
      assert.equal(checkResetPasswordIpLimit('172.16.0.0'), true);
    } finally {
      nowMock.mock.restore();
    }
  } finally {
    resetPasswordResetRateLimiters();
  }
});

test('processForgotPassword never rejects: a failure is logged with a safe code or UNKNOWN', async () => {
  const saved = { host: process.env.MAIL_HOST, base: process.env.PUBLIC_BASE_URL };
  process.env.MAIL_HOST = '127.0.0.1';
  process.env.PUBLIC_BASE_URL = 'https://jotbury.example.test';
  const lines: string[] = [];
  const spy = mock.method(console, 'error', (...a: unknown[]) => {
    lines.push(String(a[0]));
  });
  try {
    for (const thrown of [Object.assign(new Error('x'), { code: 'P2024' }), Object.assign(new Error('x'), { code: 'bad code!' }), new Error('x'), null]) {
      resetPasswordResetRateLimiters();
      const restore = stub(appAuthPrisma.user, 'findFirst', async () => {
        throw thrown;
      });
      try {
        await processForgotPassword('someone@example.com', '203.0.113.9');
      } finally {
        restore();
      }
    }
  } finally {
    spy.mock.restore();
    if (saved.host === undefined) delete process.env.MAIL_HOST;
    else process.env.MAIL_HOST = saved.host;
    if (saved.base === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = saved.base;
    resetPasswordResetRateLimiters();
  }
  const codes = lines.map((l) => (JSON.parse(l) as { code?: string }).code);
  assert.deepEqual(codes, ['P2024', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
});

test('resetPassword refuses a token that is spent or lost between the pre-check and the transaction', async () => {
  const valid = { id: 't1', userId: 'u1', usedAt: null, expiresAt: new Date(Date.now() + 60_000), user: { disabledAt: null } };
  const restoreFind = stub(appAuthPrisma.passwordResetToken, 'findUnique', async () => valid);
  const runTx = (tx: unknown) => async (fn: (t: unknown) => Promise<unknown>) => fn(tx);
  try {
    // The row vanished inside the transaction.
    let restoreTx = stub(appAuthPrisma, '$transaction', runTx({ passwordResetToken: { findUnique: async () => null } }));
    try {
      await assert.rejects(resetPassword('raw-token', 'password123'), ResetTokenInvalidError);
    } finally {
      restoreTx();
    }
    // Used, expired and disabled-owner variants of the same race.
    for (const row of [
      { ...valid, usedAt: new Date() },
      { ...valid, expiresAt: new Date(Date.now() - 1000) },
      { ...valid, user: { disabledAt: new Date() } },
    ]) {
      restoreTx = stub(appAuthPrisma, '$transaction', runTx({ passwordResetToken: { findUnique: async () => row } }));
      try {
        await assert.rejects(resetPassword('raw-token', 'password123'), ResetTokenInvalidError);
      } finally {
        restoreTx();
      }
    }
    // Another request claimed it first: the conditional update touches no row.
    restoreTx = stub(
      appAuthPrisma,
      '$transaction',
      runTx({
        $executeRawUnsafe: async () => 0, // the credential lock
        passwordResetToken: { findUnique: async () => valid, updateMany: async () => ({ count: 0 }) },
      }),
    );
    try {
      await assert.rejects(resetPassword('raw-token', 'password123'), ResetTokenInvalidError);
    } finally {
      restoreTx();
    }
  } finally {
    restoreFind();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// search route
// ---------------------------------------------------------------------------------------------------------------------

test('GET /search: an unexpected failure is a 500, an unknown workspace a 404', async () => {
  const app = buildApp();
  const u = await register(app, 'search');
  const nf = await app.inject({
    method: 'GET',
    url: '/search?workspaceId=00000000-0000-4000-8000-000000000000&q=hello',
    headers: auth(u.token),
  });
  assert.equal(nf.statusCode, 404, nf.body);

  const restoreLog = quietConsole();
  const restore = stub(appUserPrisma, '$transaction', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({
      method: 'GET',
      url: `/search?workspaceId=${u.workspaceId}&q=hello`,
      headers: auth(u.token),
    });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    restore();
    restoreLog();
    await app.close();
  }
});

// blocks route

test('GET /blocks/:id/version: an unexpected failure is a 500, an unknown block a 404', async () => {
  const app = buildApp();
  const u = await register(app, 'blockver');
  const nf = await app.inject({
    method: 'GET',
    url: '/blocks/00000000-0000-4000-8000-000000000000/version',
    headers: auth(u.token),
  });
  assert.equal(nf.statusCode, 404, nf.body);

  const restoreLog = quietConsole();
  const restore = stub(appUserPrisma, '$transaction', async () => {
    throw new Error('database unavailable');
  });
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/blocks/00000000-0000-4000-8000-000000000000/version',
      headers: auth(u.token),
    });
    assert.equal(res.statusCode, 500, res.body);
  } finally {
    restore();
    restoreLog();
    await app.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// db.ts
// ---------------------------------------------------------------------------------------------------------------------

test('an array-form $transaction passes straight through to Prisma', async () => {
  const out = await appUserPrisma.$transaction([appUserPrisma.$queryRawUnsafe('SELECT 1 AS one')]);
  assert.deepEqual(out, [[{ one: 1 }]]);
});

test('a failing post-commit invalidation never turns a committed transaction into an error', async () => {
  const app = buildApp();
  const u = await register(app, 'invalidate');
  const restoreLog = mock.method(console, 'error', () => {
    throw new Error('log sink broke');
  });
  registerRoomInvalidator(() => {
    throw new Error('room invalidation broke');
  });
  try {
    const result = await appUserPrisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.user_id', $1, true)`, u.userId);
      await invalidateCollab('00000000-0000-4000-8000-0000000000aa', tx);
      return 'committed';
    });
    assert.equal(result, 'committed');
  } finally {
    registerRoomInvalidator(invalidateActiveRoom);
    restoreLog.mock.restore();
    await app.close();
  }
});

type DbModule = typeof import('../src/db.ts');
// A distinct query string makes Node evaluate db.ts again, so its module-level environment checks run a second time.
const variant = (tag: string): string => new URL(`../src/db.ts?ratchet=${tag}`, import.meta.url).href;

test('db.ts picks its fallbacks: test defaults when the URLs are unset, no worker when unset outside test', async () => {
  const keys = ['NODE_ENV', 'APP_DATABASE_URL', 'AUTH_DATABASE_URL', 'WORKER_DATABASE_URL'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys.slice(1)) delete process.env[k];
    const asTest = (await import(variant('test-defaults'))) as DbModule;
    assert.equal(asTest.webhookWorkerConfigured, true);
    await Promise.all([asTest.appUserPrisma.$disconnect(), asTest.appAuthPrisma.$disconnect(), asTest.appWorkerPrisma.$disconnect()]);

    process.env.NODE_ENV = 'production';
    // Assigning undefined to process.env stores the string "undefined", so use a syntactically valid URL when the runner set none.
    process.env.APP_DATABASE_URL = saved.APP_DATABASE_URL ?? 'postgresql://notion_test_user@127.0.0.1:5432/notion_test';
    process.env.AUTH_DATABASE_URL = saved.AUTH_DATABASE_URL ?? 'postgresql://notion_auth_user@127.0.0.1:5432/notion_test';
    const asProd = (await import(variant('prod-no-worker'))) as DbModule;
    assert.equal(asProd.webhookWorkerConfigured, false);
    await Promise.all([asProd.appUserPrisma.$disconnect(), asProd.appAuthPrisma.$disconnect(), asProd.appWorkerPrisma.$disconnect()]);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// webhook worker
// ---------------------------------------------------------------------------------------------------------------------

const WORKER_KEY = Buffer.alloc(32, 9).toString('base64');

function withWebhookKey<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = WORKER_KEY;
  return fn().finally(() => {
    if (saved === undefined) delete process.env.WEBHOOK_SECRET_KEY;
    else process.env.WEBHOOK_SECRET_KEY = saved;
  });
}

function claimedRow(over: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-0000000000d1',
    webhook_id: '00000000-0000-4000-8000-0000000000d2',
    workspace_id: '00000000-0000-4000-8000-0000000000d3',
    event: 'page.created',
    payload: { hello: 'world' },
    attempts: 0,
    created_at: new Date(),
    url: 'https://hooks.example.test/in',
    secret_encrypted: 'not-a-valid-ciphertext',
    claim_nonce: 'nonce-1',
    ...over,
  };
}

test('the worker does nothing when no signing key is configured', async () => {
  const saved = process.env.WEBHOOK_SECRET_KEY;
  delete process.env.WEBHOOK_SECRET_KEY;
  try {
    assert.deepEqual(await processPendingDeliveries(), { claimed: 0, delivered: 0, retried: 0, failed: 0, autoDisabled: 0 });
  } finally {
    if (saved !== undefined) process.env.WEBHOOK_SECRET_KEY = saved;
  }
});

test('a delivery whose signing key cannot be decrypted retries, then fails for good once attempts run out', () =>
  withWebhookKey(async () => {
    const restoreLog = quietConsole();
    const completed: Array<{ status: unknown; attempts: unknown }> = [];
    const restore = stub(appWorkerPrisma, '$queryRawUnsafe', async (sql: string, ...args: unknown[]) => {
      if (sql.includes('claim_webhook_deliveries')) return [claimedRow({ attempts: 0 }), claimedRow({ attempts: 5, id: 'second' })];
      completed.push({ status: args[1], attempts: args[2] });
      return [{ complete_webhook_delivery: false }];
    });
    try {
      const summary = await processPendingDeliveries();
      assert.deepEqual(summary, { claimed: 2, delivered: 0, retried: 1, failed: 1, autoDisabled: 0 });
      assert.deepEqual(completed, [
        { status: 'pending', attempts: 1 },
        { status: 'failed', attempts: 6 },
      ]);
    } finally {
      restore();
      restoreLog();
    }
  }));

test('one delivery that blows up is logged (Error or not) and the rest of the batch still runs', () =>
  withWebhookKey(async () => {
    const lines: string[] = [];
    const spy = mock.method(console, 'error', (...a: unknown[]) => {
      lines.push(String(a[0]));
    });
    const badAsError = claimedRow({ id: 'bad-1', payload: { n: 10n } }); // JSON.stringify throws a TypeError
    const badAsString = claimedRow({ id: 'bad-2' });
    Object.defineProperty(badAsString, 'payload', {
      get() {
        throw 'not an error object';
      },
    });
    const restore = stub(appWorkerPrisma, '$queryRawUnsafe', async () => [badAsError, badAsString]);
    try {
      const summary = await processPendingDeliveries();
      assert.deepEqual(summary, { claimed: 2, delivered: 0, retried: 0, failed: 0, autoDisabled: 0 });
    } finally {
      restore();
      spy.mock.restore();
    }
    const errors = lines.map((l) => (JSON.parse(l) as { error: string }).error);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /BigInt/);
    assert.equal(errors[1], 'unknown error');
  }));

test('the polling loop survives a failed claim and a failed prune, and never overlaps itself', () =>
  withWebhookKey(async () => {
    const lines: string[] = [];
    const spy = mock.method(console, 'error', (...a: unknown[]) => {
      lines.push(String(a[0]));
    });
    let inFlight = 0;
    let maxInFlight = 0;
    let mode: 'claim-fails' | 'prune-fails' | 'prune-empty' = 'claim-fails';
    const restore = stub(appWorkerPrisma, '$queryRawUnsafe', async (sql: string) => {
      if (sql.includes('claim_webhook_deliveries')) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 40)); // slower than the interval: later ticks must bounce off `running`
          if (mode === 'claim-fails') throw new Error('claim exploded');
          return [];
        } finally {
          inFlight -= 1;
        }
      }
      if (mode === 'prune-fails') throw 'prune exploded';
      return [];
    });
    const waitFor = async (pred: () => boolean) => {
      for (let i = 0; i < 200 && !pred(); i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.ok(pred(), 'condition not reached in time');
    };
    try {
      resetWebhookPruneClock();
      let handle = startWebhookWorker(5);
      await waitFor(() => lines.some((l) => l.includes('webhook worker tick failed')));
      handle.stop();
      assert.equal(maxInFlight, 1, 'overlapping ticks must not start a second claim while one is running');

      mode = 'prune-fails';
      resetWebhookPruneClock();
      handle = startWebhookWorker(5);
      await waitFor(() => lines.some((l) => l.includes('webhook delivery prune failed')));
      handle.stop();

      mode = 'prune-empty';
      resetWebhookPruneClock();
      const before = lines.length;
      handle = startWebhookWorker(5);
      await new Promise((r) => setTimeout(r, 150));
      handle.stop();
      assert.equal(lines.length, before, 'an empty prune result logs nothing');
      // A tick that was mid-claim when the loop stopped must finish against the stub, not against the real worker client.
      await waitFor(() => inFlight === 0);
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      restore();
      spy.mock.restore();
    }
    const tick = lines.find((l) => l.includes('webhook worker tick failed'))!;
    assert.equal((JSON.parse(tick) as { error: string }).error, 'claim exploded');
    const prune = lines.find((l) => l.includes('webhook delivery prune failed'))!;
    assert.equal((JSON.parse(prune) as { error: string }).error, 'unknown error');
  }));
