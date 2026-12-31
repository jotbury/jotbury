// The answer to the silent renewal of a sign-in got lost on the way: the browser asks again with the same token. Until
// 2026-12-22 that ended every session of the person, as if the token had been stolen (audit WH-06). Now the same renewal
// is accepted once more within REPEAT_RENEWAL_MS, as long as nobody has used what it gave the first time. Everything else
// that WH-06 finds is still found: a spent token later, a third time, or after its successor was used.
//
// The server is a real one and only its answer is cut (cutAnswer), so the renewal itself has happened.

import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { setRaceHookForTests, type RacePoint } from '../src/auth/race-hook.ts';
import { logout, REPEAT_RENEWAL_MS, resetPassword } from '../src/auth/service.ts';
import { generateRefreshToken, hashPasswordResetToken, hashRefreshToken, verifyAccessToken } from '../src/auth/tokens.ts';
import { closeAllCollabRooms } from '../src/collab/index.ts';
import { appAuthPrisma, closeDatabasePools } from '../src/db.ts';
import { addMember, auth, createPage, registerActor, SUPER_CFG, uniq, type Actor, type App } from './guests-helpers.ts';
import { connectEditor, until } from './helpers/live-editor.ts';
import { startServer } from './helpers/own-server.ts';

interface Pair {
  accessToken: string;
  refreshToken: string;
}

let app: App;
let url: string;
let db: pg.Client;
let operator: Actor;

before(async () => {
  db = new pg.Client(SUPER_CFG);
  await db.connect();
  app = buildApp();
  url = await app.listen({ port: 0, host: '127.0.0.1' });
  operator = await registerActor(app, 'operator');
  process.env.JOTBURY_INSTANCE_ADMINS = operator.email;
});

afterEach(() => setRaceHookForTests(null));

after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await db?.end();
  await closeDatabasePools();
});

async function signIn(who: Actor, server = url): Promise<Pair> {
  const res = await fetch(`${server}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: who.email, password: 'password123' }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as Pair;
}

/** A person signed in on a laptop, whose renewals are tested, and on a phone, which must not notice anything. */
async function person(label: string) {
  const who = await registerActor(app, label);
  return { who, laptop: await signIn(who), phone: await signIn(who) };
}

const ask = (refreshToken: string, server = url) =>
  fetch(`${server}/api/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  });

async function renewed(refreshToken: string, server = url): Promise<Pair> {
  const res = await ask(refreshToken, server);
  const body = await res.text();
  assert.equal(res.status, 200, body);
  return JSON.parse(body) as Pair;
}

async function refused(refreshToken: string, server = url): Promise<void> {
  const res = await ask(refreshToken, server);
  assert.equal(res.status, 401, 'refused');
  assert.equal(await res.text(), JSON.stringify({ error: 'invalid refresh token' }));
}

const works = async (accessToken: string) =>
  (await app.inject({ method: 'GET', url: '/auth/me', headers: auth(accessToken) })).statusCode === 200;

/** The whole request reaches the server; of its answer nothing reaches the browser, whose connection breaks instead. */
async function cutAnswer(refreshToken: string, server = url): Promise<void> {
  let answered = false;
  const wire = net.createServer((browser) => {
    const upstream = net.connect(Number(new URL(server).port), '127.0.0.1');
    browser.on('error', () => undefined).pipe(upstream.on('error', () => undefined));
    upstream.once('data', () => {
      answered = true;
      browser.destroy();
      upstream.destroy();
    });
  });
  await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
  await assert.rejects(ask(refreshToken, `http://127.0.0.1:${(wire.address() as net.AddressInfo).port}`), TypeError);
  assert.ok(answered, 'the server had answered');
  await new Promise((done) => wire.close(done));
}

const row = async (refreshToken: string) =>
  (await db.query('SELECT * FROM refresh_tokens WHERE token_hash = $1', [hashRefreshToken(refreshToken)])).rows[0];
/** Queries of this database that wait for a lock. */
const waiting = async () =>
  (
    await db.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)
  ).rows[0].n as number;
/** Tokens that would still be taken for a renewal. */
const live = async (who: Actor, sessionId?: string) =>
  (
    await db.query(
      `SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL
        AND expires_at > (now() AT TIME ZONE 'UTC') AND ($2::uuid IS NULL OR session_id = $2)`,
      [who.userId, sessionId ?? null],
    )
  ).rows[0].n as number;
const spentAgo = (refreshToken: string, ms: number) =>
  db.query(
    `UPDATE refresh_tokens SET revoked_at = (now() AT TIME ZONE 'UTC') - make_interval(secs => $2) WHERE token_hash = $1`,
    [hashRefreshToken(refreshToken), ms / 1000],
  );

/** What a theft does, and has done since WH-06: nobody of this account is signed in any more, on no device. */
async function everythingEnded(who: Actor, ...pairs: Pair[]): Promise<void> {
  assert.equal(await live(who), 0, 'no token is left');
  for (const { accessToken } of pairs) assert.equal(await works(accessToken), false);
}

test('the answer to a renewal is lost: the same renewal works again, and the person stays signed in everywhere', async () => {
  const { who, laptop, phone } = await person('lost');
  await cutAnswer(laptop.refreshToken);
  assert.ok((await row(laptop.refreshToken)).revoked_at, 'the renewal itself had happened');
  const again = await renewed(laptop.refreshToken);
  assert.ok(await works(again.accessToken));
  assert.ok(await works(phone.accessToken));
  assert.equal(verifyAccessToken(again.accessToken).sid, verifyAccessToken(laptop.accessToken).sid, 'the same session');
  await renewed((await renewed(again.refreshToken)).refreshToken); // and it goes on as if nothing had happened
  assert.equal(await live(who, verifyAccessToken(laptop.accessToken).sid), 1);
  await renewed(phone.refreshToken);
});

test('it works again only for a few seconds: later it is a theft', async () => {
  assert.equal(REPEAT_RENEWAL_MS, 10_000);
  const early = await person('early');
  await cutAnswer(early.laptop.refreshToken);
  await spentAgo(early.laptop.refreshToken, REPEAT_RENEWAL_MS - 2_000);
  await renewed(early.laptop.refreshToken);

  const late = await person('late');
  const first = await renewed(late.laptop.refreshToken);
  await spentAgo(late.laptop.refreshToken, REPEAT_RENEWAL_MS + 1);
  await refused(late.laptop.refreshToken);
  await everythingEnded(late.who, first, late.phone);
});

test('once more means once: the third time is a theft', async () => {
  const { who, laptop, phone } = await person('third');
  const first = await renewed(laptop.refreshToken);
  const second = await renewed(laptop.refreshToken);
  await refused(laptop.refreshToken);
  await everythingEnded(who, first, second, phone);
});

test('as soon as the successor has been used, the old token is a theft, also within the seconds', async () => {
  const { who, laptop, phone } = await person('successor');
  const first = await renewed(laptop.refreshToken);
  const next = await renewed(first.refreshToken);
  await refused(laptop.refreshToken);
  await everythingEnded(who, next, phone);
});

for (const used of ['first', 'second'] as const) {
  test(`the third time, after the ${used} of two answers has been used, is a theft`, async () => {
    const { who, laptop, phone } = await person(`third-${used}`);
    const answers = { first: await renewed(laptop.refreshToken), second: await renewed(laptop.refreshToken) };
    const next = await renewed(answers[used].refreshToken);
    await refused(laptop.refreshToken);
    await everythingEnded(who, next, phone);
  });
}

for (const [used, dead] of [['first', 'second'], ['second', 'first']] as const) {
  test(`two answers to one renewal: the next renewal with the ${used} ends the ${dead}, and whoever still has that one is found`, async () => {
    const { who, laptop, phone } = await person(`two-${used}`);
    const answers = { first: await renewed(laptop.refreshToken), second: await renewed(laptop.refreshToken) };
    assert.notEqual(answers.first.refreshToken, answers.second.refreshToken);
    const { sid } = verifyAccessToken(laptop.accessToken);
    const next = await renewed(answers[used].refreshToken);
    assert.equal(await live(who, sid), 1, 'one token is left of this session, that of the last renewal');
    assert.equal((await row(next.refreshToken)).revoked_at, null);
    assert.ok(await works(phone.accessToken));
    await refused(answers[dead].refreshToken);
    await everythingEnded(who, next, phone);
  });
}

test('two tabs renew at the same moment: both stay signed in, whichever answer is stored last', async () => {
  const { who, laptop, phone } = await person('tabs');
  const answers = await Promise.all([renewed(laptop.refreshToken), renewed(laptop.refreshToken)]);
  for (const { accessToken } of answers) assert.ok(await works(accessToken));
  await renewed(answers[randomBytes(1)[0] % 2].refreshToken);
  assert.equal(await live(who, verifyAccessToken(laptop.accessToken).sid), 1);
  assert.ok(await works(phone.accessToken));
});

const reset = async (who: Actor) => {
  const token = randomBytes(32).toString('base64url');
  await appAuthPrisma.passwordResetToken.create({
    data: { userId: who.userId, tokenHash: hashPasswordResetToken(token), expiresAt: new Date(Date.now() + 60_000) },
  });
  await resetPassword(token, `new-${randomUUID()}`);
};
async function setDisabled(who: Actor, disabled: boolean): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: `/admin/accounts/${who.userId}/${disabled ? 'disable' : 'enable'}`,
    headers: auth(operator.token),
  });
  assert.equal(res.statusCode, 200, res.body);
}
/** What ends the session of the laptop, and who is signed in afterwards. */
const ENDS: Array<[string, (who: Actor, laptop: Pair, phone: Pair) => Promise<Pair[]>]> = [
  ['the person signed out', async (_who, laptop, phone) => {
    await logout(laptop.refreshToken);
    return [phone];
  }],
  ['the password was changed', async (_who, laptop) => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/change-password',
      headers: auth(laptop.accessToken),
      payload: { currentPassword: 'password123', newPassword: 'another-password-1' },
    });
    assert.equal(res.statusCode, 200, res.body);
    return [JSON.parse(res.body) as Pair]; // the session that the change itself opened
  }],
  ['the password was reset', async (who) => {
    await reset(who);
    return [];
  }],
  ['the account was disabled', async (who) => {
    await setDisabled(who, true);
    return [];
  }],
  ['the account was disabled and enabled again', async (who) => {
    await setDisabled(who, true);
    await setDisabled(who, false);
    return [await signIn(who)];
  }],
  ['the person was removed from a workspace', async (who) => {
    const boss = await registerActor(app, 'boss');
    await addMember(app, boss, who, 'editor');
    const res = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${boss.workspaceId}/members/${who.userId}`,
      headers: auth(boss.token),
    });
    assert.equal(res.statusCode, 200, res.body);
    return [await signIn(who)];
  }],
  ['a theft was found', async (_who, laptop) => {
    await renewed(laptop.refreshToken);
    await refused(laptop.refreshToken);
    return [];
  }],
];
for (const [what, end] of ENDS) {
  test(`within the seconds, but ${what}: nothing of this session comes back to life, and no other sign-in ends`, async () => {
    const { who, laptop, phone } = await person('ended');
    await cutAnswer(laptop.refreshToken);
    const signedIn = await end(who, laptop, phone);
    await refused(laptop.refreshToken);
    assert.equal(await live(who, verifyAccessToken(laptop.accessToken).sid), 0);
    assert.equal(await works(laptop.accessToken), false);
    assert.equal(await works(phone.accessToken), signedIn.includes(phone));
    for (const { accessToken, refreshToken } of signedIn) {
      assert.ok(await works(accessToken));
      await renewed(refreshToken);
    }
  });
}

test('a successor that was used is no successor that was ended: a theft, also after the person signed out', async () => {
  const { who, laptop, phone } = await person('used-then-out');
  const next = await renewed(laptop.refreshToken);
  await logout((await renewed(next.refreshToken)).refreshToken);
  assert.ok(await works(phone.accessToken));
  await refused(laptop.refreshToken);
  await everythingEnded(who, laptop, phone);
});

test('somebody who was removed from a workspace signs in again: an old device of theirs does not end that', async () => {
  const { who, laptop, phone } = await person('removed');
  const [again] = await ENDS.find(([what]) => /removed/.test(what))![1](who, laptop, phone);
  await refused(phone.refreshToken);
  assert.ok(await works(again.accessToken));
  await renewed(again.refreshToken);
});

const seconds = (n: number) => new Promise((done) => setTimeout(done, n * 1000));
/** Does `what` while the lock that everything about the sign-ins of this account waits for (credential-lock.ts) is taken for 7 seconds. */
async function whileLocked(who: Actor, what: () => Promise<unknown>): Promise<void> {
  const holder = new pg.Client(SUPER_CFG);
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query(`SELECT pg_advisory_xact_lock(hashtextextended('jotbury:credentials:' || $1, 0))`, [who.userId]);
  await Promise.all([what(), seconds(7).then(() => holder.end())]);
}

test('disabling an account waits for the lock on its sign-ins, however long it takes', async () => {
  const { who, laptop } = await person('locked');
  await whileLocked(who, () => setDisabled(who, true));
  await everythingEnded(who, laptop);
});

test('disabling an account goes through while its renewals have taken every connection to the database', async (t) => {
  const { who, laptop } = await person('flood');
  const users = appAuthPrisma.user as unknown as { findUnique: (args: { where: { id?: string } }) => Promise<unknown> };
  const real = users.findUnique;
  t.after(() => void (users.findUnique = real));
  let flood: Promise<number[]> | undefined;
  // Once the account was looked up, and before it is disabled, more renewals begin than there are connections. They keep
  // them until they give up after 5 seconds.
  users.findUnique = async (args) => {
    const found = await real(args);
    if (args.where.id === who.userId && !flood) {
      flood = Promise.all(Array.from({ length: 60 }, () => ask(laptop.refreshToken).then((res) => res.status)));
      await seconds(1);
    }
    return found;
  };
  await whileLocked(who, () => setDisabled(who, true));
  assert.ok((await flood!).includes(500), 'renewals gave up');
  await everythingEnded(who, laptop);
});

test('signing out with either token ends the session with both answers', async () => {
  for (const which of [0, 1, 2]) {
    const { who, laptop, phone } = await person('out');
    const answers = [laptop, await renewed(laptop.refreshToken), await renewed(laptop.refreshToken)];
    await logout(answers[which].refreshToken);
    assert.equal(await live(who, verifyAccessToken(laptop.accessToken).sid), 0);
    for (const { accessToken } of answers) assert.equal(await works(accessToken), false);
    assert.ok(await works(phone.accessToken), 'the other device stays signed in');
  }
});

/** Starts `what` in the middle of the next renewal, which goes on when it is done or waits for a lock the renewal holds. */
function inTheMiddle(what: () => Promise<unknown>): { finished: () => Promise<void> } {
  let running: Promise<void> | undefined;
  setRaceHookForTests(async (point: RacePoint) => {
    if (point !== 'refresh:claimed' || running) return;
    let done = false;
    running = what().then(() => void (done = true));
    await until('it is done or waits', async () => done || (await waiting()) > 0);
  });
  return {
    finished: async () => {
      assert.ok(running, 'it began in the middle of the renewal');
      await running;
    },
  };
}

for (const [what, end] of ENDS.filter(([w]) => /signed out|reset|disabled$/.test(w))) {
  test(`${what} in the middle of the repeated renewal: its answer is worth nothing`, async () => {
    const { who, laptop, phone } = await person('middle');
    await cutAnswer(laptop.refreshToken);
    const race = inTheMiddle(() => end(who, laptop, phone));
    const answer = await renewed(laptop.refreshToken);
    await race.finished();
    assert.equal(await live(who, verifyAccessToken(laptop.accessToken).sid), 0);
    if (/disabled/.test(what)) await setDisabled(who, false);
    for (const { accessToken } of [laptop, answer]) assert.equal(await works(accessToken), false);
    await refused(answer.refreshToken);
  });
}

test('a sign-in from before there were sessions: both answers belong to the one session that the renewal began', async () => {
  const { who, laptop } = await person('legacy');
  await db.query('UPDATE refresh_tokens SET session_id = NULL WHERE token_hash = $1', [hashRefreshToken(laptop.refreshToken)]);
  const first = verifyAccessToken((await renewed(laptop.refreshToken)).accessToken).sid;
  const again = await renewed(laptop.refreshToken);
  assert.ok(first);
  assert.equal(verifyAccessToken(again.accessToken).sid, first);
  await logout(again.refreshToken);
  assert.equal(await live(who, first), 0);
});

test('a token that the server before this change has spent is a theft at once: nobody noted its successor', async () => {
  const { who, laptop, phone } = await person('old-server');
  const next = generateRefreshToken();
  await db.query(`UPDATE refresh_tokens SET revoked_at = now() AT TIME ZONE 'UTC' WHERE token_hash = $1`, [hashRefreshToken(laptop.refreshToken)]);
  await db.query(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, session_id) SELECT $2, user_id, $3, expires_at, session_id
       FROM refresh_tokens WHERE token_hash = $1`,
    [hashRefreshToken(laptop.refreshToken), randomUUID(), next.hash],
  );
  await refused(laptop.refreshToken);
  await everythingEnded(who, laptop, phone);
});

test('the server restarts between the two tries, with a process of its own each time', async () => {
  const { who, laptop, phone } = await person('restart');
  const secret = randomBytes(32).toString('hex');
  const before = await startServer({ JWT_SECRET: secret });
  try {
    await cutAnswer(laptop.refreshToken, before.url);
  } finally {
    before.child.kill('SIGKILL');
    await before.exited;
  }
  const now = await startServer({ JWT_SECRET: secret });
  try {
    const again = await renewed(laptop.refreshToken, now.url);
    const me = await fetch(`${now.url}/api/auth/me`, { headers: auth(again.accessToken) });
    assert.equal(me.status, 200);
    await renewed(phone.refreshToken, now.url);
    await refused(laptop.refreshToken, now.url); // and it counts across the restart as well
    assert.equal(await live(who), 0);
  } finally {
    now.child.kill('SIGTERM');
    await now.exited;
  }
});

test('a server that is told to stop during a renewal still gives the answer, and the next server goes on with it', async () => {
  const { who, laptop } = await person('stop');
  const secret = randomBytes(32).toString('hex');
  const stopping = await startServer({ JWT_SECRET: secret });
  const holder = new pg.Client(SUPER_CFG); // its own connection: inside a transaction pg_stat_activity stands still
  await holder.connect();
  let answer: ReturnType<typeof renewed>;
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [who.userId]); // the renewal has to wait for this
    answer = renewed(laptop.refreshToken, stopping.url);
    await until('the renewal is under way', async () => (await waiting()) > 0);
    stopping.child.kill('SIGTERM');
    await until('the server takes nothing new', () => fetch(stopping.url).then(() => false, () => true));
  } finally {
    await holder.end(); // rolls back and lets the renewal go on
  }
  const { refreshToken } = await answer;
  assert.equal(await stopping.exited, 0);
  const next = await startServer({ JWT_SECRET: secret });
  try {
    await renewed(refreshToken, next.url);
  } finally {
    next.child.kill('SIGTERM');
    await next.exited;
  }
});

test('live editing goes on through a repeated renewal and ends with the session', async () => {
  const { who, laptop } = await person('live');
  const page = await createPage(app, who, 'Live');
  const editor = await connectEditor(url, laptop.accessToken, page);
  await cutAnswer(laptop.refreshToken);
  const again = await renewed(laptop.refreshToken);
  const other = await connectEditor(url, again.accessToken, page);
  editor.type('still here');
  await until('the other window has it', () => other.text().includes('still here'));
  await app.inject({ method: 'POST', url: '/api/auth/logout', payload: { refreshToken: again.refreshToken } });
  assert.deepEqual(await Promise.all([editor.closeCode, other.closeCode]), [4003, 4003]);
});

test('the database holds no token that could be used, only hashes', async () => {
  const { who, laptop } = await person('hashes');
  const answers = [laptop, await renewed(laptop.refreshToken), await renewed(laptop.refreshToken)];
  const { rows } = await db.query('SELECT t::text AS line FROM refresh_tokens t WHERE user_id = $1', [who.userId]);
  assert.ok(rows.length >= 4);
  for (const { refreshToken } of answers) assert.ok(!rows.some((r) => (r.line as string).includes(refreshToken)));
  assert.ok((await row(answers[2].refreshToken)).token_hash.length === 64, uniq());
});
