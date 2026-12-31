// Jotbury — account lockout after repeated failed sign-ins (10 failures in 15 minutes lock the account for 15 minutes).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import {
  AuthError,
  clearSigninLockout,
  login,
  resetFailedSigninTracker,
  resetPassword,
  LOCKOUT_DURATION_MS,
  loginRejectFloorMs,
} from '../src/auth/service.ts';
import { hashPasswordResetToken } from '../src/auth/tokens.ts';

type App = ReturnType<typeof buildApp>;

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = { user: u.username, database: u.pathname.replace(/^\//, ''), host: u.hostname };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}
const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

const MIN = 60_000;
const PASSWORD = 'password123';

let app: App;
let superC: pg.Client;
let savedAdmins: string | undefined;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerUser(label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `lockout-${label}-${uniq}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: PASSWORD, name: label } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  return { email, userId: body.user.id, token: body.accessToken };
}

async function httpLogin(email: string, password: string) {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
  return { status: res.statusCode, body: res.body };
}

/** Wrong passwords, without waiting out the delay after each: that has tests of its own at the end of this file. */
async function failTimes(email: string, n: number, at?: Date) {
  const timing = { now: () => performance.now(), sleep: async () => {} };
  for (let i = 0; i < n; i++) {
    await assert.rejects(login(email, 'wrong-password-x', { timing, ...(at && { now: at }) }), AuthError);
  }
}

async function lockRow(userId: string) {
  const r = await superC.query('SELECT failures, locked_until FROM signin_lockouts WHERE user_id = $1', [userId]);
  return r.rows[0] as { failures: number; locked_until: Date | null } | undefined;
}

async function auditCount(action: string, userId: string): Promise<number> {
  const r = await superC.query('SELECT count(*)::int AS n FROM audit_log WHERE action = $1 AND target_id = $2', [action, userId]);
  return r.rows[0].n as number;
}

before(async () => {
  savedAdmins = process.env.JOTBURY_INSTANCE_ADMINS;
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (savedAdmins === undefined) delete process.env.JOTBURY_INSTANCE_ADMINS;
  else process.env.JOTBURY_INSTANCE_ADMINS = savedAdmins;
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('10 failures lock the account; the correct password is then refused with the same response as a wrong one', async () => {
  resetFailedSigninTracker();
  const u = await registerUser('threshold');
  for (let i = 0; i < 9; i++) await httpLogin(u.email, 'nope-nope-1');
  assert.equal((await lockRow(u.userId))?.locked_until, null, 'not locked after 9 failures');
  assert.equal(await auditCount('auth.lockout.applied', u.userId), 0);
  await httpLogin(u.email, 'nope-nope-1'); // the 10th
  const row = await lockRow(u.userId);
  assert.ok(row?.locked_until, 'locked after the 10th failure');
  assert.equal(await auditCount('auth.lockout.applied', u.userId), 1);

  const wrong = await httpLogin(u.email, 'nope-nope-1');
  const correctWhileLocked = await httpLogin(u.email, PASSWORD);
  const unknown = await httpLogin(`nobody-${Date.now()}@example.com`, PASSWORD);
  assert.equal(correctWhileLocked.status, 401);
  assert.deepEqual(correctWhileLocked, wrong, 'locked + correct password looks exactly like a wrong password');
  assert.deepEqual(unknown, wrong, 'unknown email looks exactly like a wrong password');
  assert.equal(await auditCount('auth.lockout.applied', u.userId), 1, 'failures while locked do not re-apply or extend the lock');
});

test('a success below the threshold clears the count', async () => {
  const u = await registerUser('success-clears');
  await failTimes(u.email, 9);
  assert.equal((await httpLogin(u.email, PASSWORD)).status, 200);
  assert.equal(await lockRow(u.userId), undefined);
  await failTimes(u.email, 9);
  assert.equal((await httpLogin(u.email, PASSWORD)).status, 200, 'counter started over, so 9 more failures still do not lock');
});

test('the lock expires on its own (injected clock) and then sign-in works', async () => {
  const u = await registerUser('expiry');
  const t0 = new Date('2030-01-01T00:00:00Z');
  await failTimes(u.email, 10, t0);
  await assert.rejects(login(u.email, PASSWORD, { now: new Date(t0.getTime() + 14 * MIN) }), AuthError);
  const ok = await login(u.email, PASSWORD, { now: new Date(t0.getTime() + 16 * MIN) });
  assert.equal(ok.user.id, u.userId);
  assert.equal(await lockRow(u.userId), undefined, 'success removes the row');
});

test('failures older than the 15 minute window do not add up', async () => {
  const u = await registerUser('window');
  const t0 = new Date('2030-02-01T00:00:00Z');
  await failTimes(u.email, 9, t0);
  await failTimes(u.email, 1, new Date(t0.getTime() + 16 * MIN));
  assert.equal((await lockRow(u.userId))?.locked_until, null);
  assert.equal((await lockRow(u.userId))?.failures, 1);
});

test('an expired lock restarts the count at one failure', async () => {
  const u = await registerUser('after-expiry');
  const t0 = new Date('2030-03-01T00:00:00Z');
  await failTimes(u.email, 10, t0);
  await failTimes(u.email, 1, new Date(t0.getTime() + 20 * MIN));
  const row = await lockRow(u.userId);
  assert.equal(row?.failures, 1);
  assert.equal(await auditCount('auth.lockout.applied', u.userId), 1);
});

test('unknown emails create no rows (the table is bounded by the number of accounts)', async () => {
  const before = (await superC.query('SELECT count(*)::int AS n FROM signin_lockouts')).rows[0].n as number;
  for (let i = 0; i < 12; i++) await httpLogin(`ghost-${i}-${Date.now()}@example.com`, 'whatever-1');
  const after = (await superC.query('SELECT count(*)::int AS n FROM signin_lockouts')).rows[0].n as number;
  assert.equal(after, before);
});

test('failures against a disabled account create no row', async () => {
  const u = await registerUser('disabled');
  await appAuthPrisma.user.update({ where: { id: u.userId }, data: { disabledAt: new Date() } });
  await failTimes(u.email, 3);
  assert.equal(await lockRow(u.userId), undefined);
});

test('a successful password reset clears failures and the lock and audits it', async () => {
  const u = await registerUser('reset');
  await failTimes(u.email, 10);
  assert.ok((await lockRow(u.userId))?.locked_until);
  const raw = `reset-token-${Date.now()}-${Math.random()}`;
  await appAuthPrisma.passwordResetToken.create({
    data: { userId: u.userId, tokenHash: hashPasswordResetToken(raw), expiresAt: new Date(Date.now() + 10 * MIN) },
  });
  await resetPassword(raw, 'brand-new-pass-1', { ip: '203.0.113.9', requestId: 'req-1' });
  assert.equal(await lockRow(u.userId), undefined);
  assert.equal(await auditCount('auth.lockout.cleared', u.userId), 1);
  assert.equal((await httpLogin(u.email, 'brand-new-pass-1')).status, 200);
});

test('a reset with failures below the threshold clears the count without an audit row; with no row it is a no-op', async () => {
  const u = await registerUser('reset-partial');
  await failTimes(u.email, 3);
  const mk = async (raw: string) =>
    appAuthPrisma.passwordResetToken.create({
      data: { userId: u.userId, tokenHash: hashPasswordResetToken(raw), expiresAt: new Date(Date.now() + 10 * MIN) },
    });
  const raw1 = `tok-partial-1-${Date.now()}`;
  await mk(raw1);
  await resetPassword(raw1, 'brand-new-pass-2');
  assert.equal(await lockRow(u.userId), undefined);
  assert.equal(await auditCount('auth.lockout.cleared', u.userId), 0);
  const raw2 = `tok-partial-2-${Date.now()}`;
  await mk(raw2);
  await resetPassword(raw2, 'brand-new-pass-3');
  assert.equal(await auditCount('auth.lockout.cleared', u.userId), 0);
});

test('instance admin can clear a lock; non-admins get 403, unknown accounts 404; the clear is audited', async () => {
  const admin = await registerUser('adm');
  const regular = await registerUser('regular');
  const target = await registerUser('victim');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;
  await failTimes(target.email, 10);
  assert.equal((await httpLogin(target.email, PASSWORD)).status, 401);

  const url = `/admin/accounts/${target.userId}/clear-lockout`;
  const denied = await app.inject({ method: 'POST', url, headers: auth(regular.token) });
  assert.equal(denied.statusCode, 403);
  assert.ok((await lockRow(target.userId))?.locked_until, 'still locked after a refused attempt');

  const missing = await app.inject({ method: 'POST', url: '/admin/accounts/no-such-id/clear-lockout', headers: auth(admin.token) });
  assert.equal(missing.statusCode, 404);

  const ok = await app.inject({ method: 'POST', url, headers: auth(admin.token) });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true });
  assert.equal(await lockRow(target.userId), undefined);
  assert.equal((await httpLogin(target.email, PASSWORD)).status, 200);
  const rows = await superC.query(
    `SELECT actor_user_id, meta FROM audit_log WHERE action = 'auth.lockout.cleared' AND target_id = $1`,
    [target.userId],
  );
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].actor_user_id, admin.userId);
  assert.equal(rows.rows[0].meta.wasLocked, true);

  // Clearing an account with no row is accepted and audited as not locked.
  const again = await app.inject({ method: 'POST', url, headers: auth(admin.token) });
  assert.equal(again.statusCode, 200);
  assert.equal(await auditCount('auth.lockout.cleared', target.userId), 2);
});

test('clearSigninLockout works without request context', async () => {
  const u = await registerUser('noctx');
  await failTimes(u.email, 10);
  assert.equal(await clearSigninLockout(u.userId, u.userId), true);
  assert.equal(await clearSigninLockout(u.userId, u.userId), false);
});

// ---- review fixes -------------------------------------------------------------------------------------------

function instrumentAuthDb() {
  const log: string[] = [];
  const restores: Array<() => void> = [];
  const wrap = (target: object, key: string, label: string) => {
    const t = target as Record<string, (...a: unknown[]) => unknown>;
    const orig = t[key];
    t[key] = function (this: unknown, ...args: unknown[]) {
      const a0 = args[0];
      const text = Array.isArray(a0) ? a0.join('?') : typeof a0 === 'string' ? a0 : '';
      log.push(`${label}:${text.replace(/\s+/g, ' ').trim()}`);
      return orig.apply(this, args);
    };
    restores.push(() => {
      t[key] = orig;
    });
  };
  wrap(appAuthPrisma, '$queryRaw', 'queryRaw');
  wrap(appAuthPrisma, '$queryRawUnsafe', 'queryRawUnsafe');
  wrap(appAuthPrisma, '$executeRaw', 'executeRaw');
  wrap(appAuthPrisma, '$executeRawUnsafe', 'executeRawUnsafe');
  wrap(appAuthPrisma, '$transaction', 'transaction');
  wrap(appAuthPrisma.user, 'findUnique', 'user.findUnique');
  wrap(appAuthPrisma.user, 'findFirst', 'user.findFirst');
  return { log, restore: () => restores.forEach((r) => r()) };
}

test('every rejected login path runs the same sequence of database operations (no timing oracle)', async () => {
  const wrongUser = await registerUser('seq-wrong');
  const disabledUser = await registerUser('seq-disabled');
  await appAuthPrisma.user.update({ where: { id: disabledUser.userId }, data: { disabledAt: new Date() } });
  const lockedUser = await registerUser('seq-locked');
  await failTimes(lockedUser.email, 10);
  const thresholdUser = await registerUser('seq-threshold');
  await failTimes(thresholdUser.email, 9);

  const sequence = async (email: string, password: string) => {
    const spy = instrumentAuthDb();
    try {
      await assert.rejects(login(email, password), AuthError);
    } finally {
      spy.restore();
    }
    return spy.log;
  };
  const wrong = await sequence(wrongUser.email, 'nope-nope-1');
  assert.ok(wrong.length >= 2, 'the spy saw the queries');
  assert.deepEqual(await sequence(`ghost-seq-${Date.now()}@example.com`, 'nope-nope-1'), wrong, 'unknown email');
  assert.deepEqual(await sequence(disabledUser.email, 'nope-nope-1'), wrong, 'disabled account');
  assert.deepEqual(await sequence(disabledUser.email, PASSWORD), wrong, 'disabled account, right password');
  assert.deepEqual(await sequence(lockedUser.email, PASSWORD), wrong, 'locked, right password');
  assert.deepEqual(await sequence(lockedUser.email, 'nope-nope-1'), wrong, 'locked, wrong password');
  assert.deepEqual(await sequence(thresholdUser.email, 'nope-nope-1'), wrong, 'the attempt that applies the lock');
  assert.ok((await lockRow(thresholdUser.userId))?.locked_until, 'that attempt did lock the account');
});

for (const n of [10, 20]) {
  test(`${n} concurrent failures: exactly one lock, one audit row, the original expiry`, async () => {
    const u = await registerUser(`race-${n}`);
    const t0 = new Date('2031-01-01T00:00:00Z');
    await Promise.all(
      Array.from({ length: n }, () => assert.rejects(login(u.email, 'wrong-password-x', { now: t0 }), AuthError)),
    );
    const row = await lockRow(u.userId);
    const ms = await superC.query(`SELECT (extract(epoch from locked_until) * 1000)::float8 AS ms FROM signin_lockouts WHERE user_id = $1`, [u.userId]);
    assert.equal(ms.rows[0].ms, t0.getTime() + LOCKOUT_DURATION_MS, 'expiry is t0 + 15 min, never extended');
    assert.equal(await auditCount('auth.lockout.applied', u.userId), 1);
    assert.equal(row?.failures, 0, 'failures after the lock are not counted');
  });
}

/** Of this account only: other test files lock accounts at the same time. */
async function withAuditFault(action: string, userId: string, fn: () => Promise<void>) {
  await superC.query(`CREATE OR REPLACE FUNCTION public.test_audit_fault() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'forced audit fault'; END $$`);
  await superC.query(`CREATE TRIGGER test_audit_fault BEFORE INSERT ON audit_log FOR EACH ROW
    WHEN (NEW.action = '${action}' AND NEW.target_id = '${userId}') EXECUTE FUNCTION public.test_audit_fault()`);
  try {
    await fn();
  } finally {
    await superC.query('DROP FUNCTION public.test_audit_fault() CASCADE');
  }
}

test('an audit failure rolls the lock back and propagates (strict atomicity)', async () => {
  const u = await registerUser('strict-apply');
  await failTimes(u.email, 9);
  await withAuditFault('auth.lockout.applied', u.userId, async () => {
    await assert.rejects(
      login(u.email, 'wrong-password-x'),
      (e: unknown) => !(e instanceof AuthError),
      'the failure is not swallowed into a plain 401',
    );
  });
  const row = await lockRow(u.userId);
  assert.equal(row?.locked_until, null, 'no lock without its audit row');
  assert.equal(row?.failures, 9);
});

test('an audit failure on clear keeps the lock and fails the request', async () => {
  const admin = await registerUser('strict-adm');
  const target = await registerUser('strict-clear');
  process.env.JOTBURY_INSTANCE_ADMINS = admin.email;
  await failTimes(target.email, 10);
  await withAuditFault('auth.lockout.cleared', target.userId, async () => {
    const res = await app.inject({ method: 'POST', url: `/admin/accounts/${target.userId}/clear-lockout`, headers: auth(admin.token) });
    assert.equal(res.statusCode, 500);
  });
  assert.ok((await lockRow(target.userId))?.locked_until, 'still locked');

  const raw = `strict-reset-${Date.now()}`;
  await appAuthPrisma.passwordResetToken.create({
    data: { userId: target.userId, tokenHash: hashPasswordResetToken(raw), expiresAt: new Date(Date.now() + 10 * MIN) },
  });
  await withAuditFault('auth.lockout.cleared', target.userId, async () => {
    await assert.rejects(resetPassword(raw, 'brand-new-pass-9'));
  });
  assert.ok((await lockRow(target.userId))?.locked_until, 'reset rolled back with its audit row');
  assert.equal((await httpLogin(target.email, 'brand-new-pass-9')).status, 401, 'password unchanged too');
});

test('the migration itself enables RLS and leaves no public or app-role access', async () => {
  const rel = await superC.query(`SELECT relrowsecurity FROM pg_class WHERE relname = 'signin_lockouts'`);
  assert.equal(rel.rows[0].relrowsecurity, true);
  const fs = await import('node:fs');
  const sql = fs.readFileSync(new URL('../prisma/migrations/20261127090000_signin_lockout/migration.sql', import.meta.url), 'utf8');
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON "signin_lockouts" FROM PUBLIC/);
  assert.match(sql, /notion_test_user/);
  assert.match(sql, /notion_worker_user/);
  for (const role of ['notion_test_user', 'notion_worker_user']) {
    const r = await superC.query(`SELECT has_table_privilege($1, 'signin_lockouts', 'SELECT,INSERT,UPDATE,DELETE') AS p`, [role]);
    assert.equal(r.rows[0].p, false, `${role} has no access`);
  }
});

test('loginRejectFloorMs: default 400, env override, clamped to 100..2000', () => {
  const saved = process.env.LOGIN_REJECT_FLOOR_MS;
  try {
    delete process.env.LOGIN_REJECT_FLOOR_MS;
    assert.equal(loginRejectFloorMs(), 400);
    process.env.LOGIN_REJECT_FLOOR_MS = '250';
    assert.equal(loginRejectFloorMs(), 250);
    process.env.LOGIN_REJECT_FLOOR_MS = '5';
    assert.equal(loginRejectFloorMs(), 100);
    process.env.LOGIN_REJECT_FLOOR_MS = '99999';
    assert.equal(loginRejectFloorMs(), 2000);
    process.env.LOGIN_REJECT_FLOOR_MS = 'abc';
    assert.equal(loginRejectFloorMs(), 400);
  } finally {
    if (saved === undefined) delete process.env.LOGIN_REJECT_FLOOR_MS;
    else process.env.LOGIN_REJECT_FLOOR_MS = saved;
  }
});

test('every rejected login is padded to the floor measured from the start; a success is not', async () => {
  const saved = process.env.LOGIN_REJECT_FLOOR_MS;
  process.env.LOGIN_REJECT_FLOOR_MS = '400';
  try {
    const wrong = await registerUser('pad-wrong');
    const disabled = await registerUser('pad-disabled');
    await appAuthPrisma.user.update({ where: { id: disabled.userId }, data: { disabledAt: new Date() } });
    const locked = await registerUser('pad-locked');
    await failTimes(locked.email, 10);
    const good = await registerUser('pad-good');
    const rejected: Array<[string, string, string]> = [
      ['wrong password', wrong.email, 'nope-nope-1'],
      ['unknown email', `ghost-pad-${Date.now()}@example.com`, 'nope-nope-1'],
      ['disabled', disabled.email, PASSWORD],
      ['locked', locked.email, PASSWORD],
    ];
    for (const elapsed of [0, 120, 399, 400, 900]) {
      for (const [label, email, password] of rejected) {
        const waits: number[] = [];
        let t = 1_000_000;
        let first = true;
        // The first clock read is the start; every later read is "start + elapsed".
        const timing = {
          now: () => {
            if (first) {
              first = false;
              return t;
            }
            return t + elapsed;
          },
          sleep: async (ms: number) => {
            waits.push(ms);
          },
        };
        await assert.rejects(login(email, password, { timing }), AuthError, label);
        assert.deepEqual(waits, elapsed >= 400 ? [] : [400 - elapsed], `${label} elapsed=${elapsed}`);
      }
    }
    const waits: number[] = [];
    await login(good.email, PASSWORD, { timing: { now: () => 0, sleep: async (ms) => void waits.push(ms) } });
    assert.deepEqual(waits, [], 'a successful login is not padded');
  } finally {
    if (saved === undefined) delete process.env.LOGIN_REJECT_FLOOR_MS;
    else process.env.LOGIN_REJECT_FLOOR_MS = saved;
  }
});

test('the real login route waits out the floor on a rejection (default clock and sleep)', async () => {
  const saved = process.env.LOGIN_REJECT_FLOOR_MS;
  process.env.LOGIN_REJECT_FLOOR_MS = '1000'; // far more than a sign-in takes by itself, also on a busy machine
  try {
    const t = Date.now();
    const res = await httpLogin(`ghost-real-${t}@example.com`, 'nope-nope-1');
    assert.equal(res.status, 401);
    assert.ok(Date.now() - t >= 995, 'lower bound only, never an upper bound');
  } finally {
    if (saved === undefined) delete process.env.LOGIN_REJECT_FLOOR_MS;
    else process.env.LOGIN_REJECT_FLOOR_MS = saved;
  }
});
