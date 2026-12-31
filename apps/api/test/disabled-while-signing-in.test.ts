// An admin disables an account while a session for it is being made: after the password (or the invite) was accepted and
// before the session is stored. Disabling ends the sessions it finds, so one that was stored after it was good again as
// soon as the account was enabled (found 2026-12-23, 30 of 60 rounds). Nothing may be left of it, before or after.

import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { setRaceHookForTests, type RacePoint } from '../src/auth/race-hook.ts';
import { login } from '../src/auth/service.ts';
import { closeDatabasePools } from '../src/db.ts';
import { guestsEnabled } from '../src/guests/config.ts';
import { auth, createPage, registerActor, SUPER_CFG, type Actor, type App } from './guests-helpers.ts';

let app: App;
let db: pg.Client;
let operator: Actor;

before(async () => {
  db = new pg.Client(SUPER_CFG);
  await db.connect();
  app = buildApp();
  operator = await registerActor(app, 'operator');
  process.env.JOTBURY_INSTANCE_ADMINS = operator.email;
});

afterEach(() => setRaceHookForTests(null));

after(async () => {
  await app?.close();
  await db?.end();
  await closeDatabasePools();
});

const post = (url: string, payload?: object, token?: string) =>
  app.inject({ method: 'POST', url, ...(payload ? { payload } : {}), ...(token ? { headers: auth(token) } : {}) });

async function setDisabled(email: string, disabled: boolean): Promise<void> {
  const { rows } = await db.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
  const res = await post(`/admin/accounts/${rows[0].id}/${disabled ? 'disable' : 'enable'}`, undefined, operator.token);
  assert.equal(res.statusCode, 200, res.body);
}

async function sessions(email: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE u.email = $1 AND r.revoked_at IS NULL',
    [email],
  );
  return rows[0].n;
}

/** Disables the account once, when `point` is reached. */
function disableAt(point: RacePoint, email: string): () => boolean {
  let done = false;
  setRaceHookForTests(async (p) => {
    if (p !== point || done) return;
    done = true;
    await setDisabled(email, true);
  });
  return () => done;
}

/** Sends the request that opens a session, disables the account inside it, and wants the refusal and no session, ever. */
async function nothingIsLeft(point: RacePoint, email: string, send: () => ReturnType<typeof post>, refusal: [number, string]) {
  const disabled = disableAt(point, email);
  const res = await send();
  setRaceHookForTests(null);
  assert.ok(disabled(), 'the account was disabled on the way');
  assert.equal(await sessions(email), 0, 'no session while the account is disabled');
  await setDisabled(email, false);
  assert.equal(await sessions(email), 0, 'no session once it is enabled again');
  const { refreshToken, error } = JSON.parse(res.body) as { refreshToken?: string; error?: string };
  if (refreshToken) assert.equal((await post('/auth/refresh', { refreshToken })).statusCode, 401, 'the token handed out is no good');
  assert.deepEqual([res.statusCode, error], refusal);
}

const newEmail = (label: string) => `disabled-${label}-${randomUUID()}@example.com`;

test('disabled during a sign-in', async () => {
  const who = await registerActor(app, 'signin');
  await nothingIsLeft('login:verified', who.email, () => post('/auth/login', { email: who.email, password: 'password123' }), [
    401,
    'invalid credentials',
  ]);
  const again = await post('/auth/login', { email: who.email, password: 'password123' });
  assert.equal(again.statusCode, 200, 'once enabled, the person signs in as before');
});

test('disabled during a change of the password, which then does not happen', async () => {
  const who = await registerActor(app, 'change');
  const next = randomUUID();
  await nothingIsLeft(
    'change:verified',
    who.email,
    () => post('/auth/change-password', { currentPassword: 'password123', newPassword: next }, who.token),
    [400, 'current password is incorrect'],
  );
  assert.equal((await post('/auth/login', { email: who.email, password: next })).statusCode, 401);
  assert.equal((await post('/auth/login', { email: who.email, password: 'password123' })).statusCode, 200);
});

test('disabled during a registration', async () => {
  const email = newEmail('register');
  await nothingIsLeft('register:created', email, () => post('/auth/register', { email, password: 'password123', name: 'New' }), [
    409,
    'registration failed',
  ]);
});

async function acceptWhileDisabled(email: string): Promise<void> {
  const { rows } = await db.query<{ token: string }>('SELECT token FROM invites WHERE email = $1', [email]);
  await nothingIsLeft(
    'invite:claimed',
    email,
    () => post('/auth/accept-invite', { token: rows[0].token, name: 'Invited', password: 'password123' }),
    [404, 'invite not found'],
  );
  assert.equal((await post('/auth/login', { email, password: 'password123' })).statusCode, 200, 'the account itself is there');
}

test('disabled while a new person accepts an invite to a workspace', async () => {
  const email = newEmail('member');
  const res = await post(`/workspaces/${operator.workspaceId}/invites`, { email, role: 'editor' }, operator.token);
  assert.equal(res.statusCode, 200, res.body);
  await acceptWhileDisabled(email);
});

test('disabled while a new guest accepts an invite to a page', { skip: !guestsEnabled() }, async () => {
  const email = newEmail('guest');
  const page = await createPage(app, operator, 'For a guest');
  const res = await post(`/pages/${page}/guests`, { email, role: 'viewer' }, operator.token);
  assert.equal(res.statusCode, 200, res.body);
  await acceptWhileDisabled(email);
});

test('disabled during a sign-in or long before it: the same words after the same time', async () => {
  const who = await registerActor(app, 'floor');
  const refused = async () => {
    const slept: number[] = [];
    const timing = { now: () => 0, sleep: async (ms: number) => void slept.push(ms) };
    const error = await login(who.email, 'password123', { timing }).then(() => null, (e: Error) => `${e.name}: ${e.message}`);
    return { error, slept };
  };
  disableAt('login:verified', who.email);
  const during = await refused();
  assert.equal(during.slept.length, 1);
  assert.deepEqual(during, await refused());
});

const BEHIND: Array<[string, (who: Actor) => ReturnType<typeof post>, number]> = [
  ['a sign-in', (who) => post('/auth/login', { email: who.email, password: 'password123' }), 401],
  [
    'a change of the password',
    (who) => post('/auth/change-password', { currentPassword: 'password123', newPassword: randomUUID() }, who.token),
    400,
  ],
];
for (const [what, send, status] of BEHIND) {
  test(`${what} waits for a disabling that has begun, and is refused after it`, async () => {
    const who = await registerActor(app, 'waits');
    let answered = false;
    await db.query('BEGIN');
    try {
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('jotbury:credentials:' || $1, 0))`, [who.userId]);
      const answer = send(who).then((res) => {
        answered = true;
        return res;
      });
      for (let waiting = 0; !waiting && !answered; ) {
        const { rowCount } = await db.query('SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))');
        waiting = rowCount ?? 0;
      }
      assert.equal(answered, false, 'it waits');
      await db.query('SELECT public.admin_set_account_disabled($1, true, $2, NULL, NULL)', [who.userId, operator.userId]);
      await db.query('COMMIT');
      assert.equal((await answer).statusCode, status);
    } finally {
      await db.query('ROLLBACK');
    }
    assert.equal(await sessions(who.email), 0);
  });
}
