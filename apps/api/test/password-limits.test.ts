// The request limits of the routes that take a password or an invite code.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { loginRejectFloorMs } from '../src/auth/service.ts';
import { closeDatabasePools } from '../src/db.ts';
import { SUPER_CFG } from './guests-helpers.ts';

type Server = ReturnType<typeof buildApp>;

let app: Server;
let limited: Server; // the same server with its request limits on, as in production
let superC: pg.Client;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  limited = buildApp({ rateLimitMax: 300 });
});

after(async () => {
  await app?.close();
  await limited?.close();
  await superC?.end();
  await closeDatabasePools();
});

const send = (server: Server, method: 'GET' | 'POST', url: string, address: string, payload: object = {}) =>
  server.inject({ method, url, headers: { 'cf-connecting-ip': address }, ...(method === 'POST' ? { payload } : {}) });

const signIn = (server: Server, who: { email: string; password: string }, address: string, prefix = '') =>
  send(server, 'POST', `${prefix}/auth/login`, address, who);

/** A new account, its sign-in, and the same sign-in with a wrong password. */
async function account() {
  const right = { email: `limit-${randomUUID()}@jotbury.local`, password: randomUUID() };
  const res = await app.inject({ method: 'POST', url: '/auth/register', payload: { ...right, name: 'Limit' } });
  assert.equal(res.statusCode, 200, res.body);
  return { id: (JSON.parse(res.body) as { user: { id: string } }).user.id, right, wrong: { ...right, password: randomUUID() } };
}

const TAKES_A_SECRET = [
  ['POST', '/auth/login'],
  ['POST', '/auth/register'],
  ['POST', '/auth/change-password'],
  ['POST', '/auth/accept-invite'],
  ['GET', '/invites/not-an-invite/preview'],
  ['GET', '/invites/not-an-invite/for-me'],
] as const;

for (const [n, [method, url]] of TAKES_A_SECRET.entries()) {
  test(`${method} ${url}: of 31 tries in a minute, some at each of its two addresses, the last is refused`, async () => {
    const address = `198.51.100.${n + 1}`;
    for (let i = 1; i <= 30; i++) {
      const res = await send(limited, method, i % 3 ? url : `/api${url}`, address);
      assert.ok([400, 401, 404].includes(res.statusCode), `${i}: ${res.statusCode} ${res.body}`);
    }
    for (const at of [url, `/api${url}`]) {
      const res = await send(limited, method, at, address);
      assert.equal(res.statusCode, 429, at);
      assert.ok(Number(res.headers['retry-after']) > 0);
    }
    assert.notEqual((await send(limited, method, url, `203.0.113.${n + 1}`)).statusCode, 429, 'another address has its own count');
  });
}

test('a refused sign-in says and takes the same for an account, a locked account and an address that nobody has', async () => {
  const [known, locked] = [await account(), await account()];
  for (let i = 0; i < 10; i++) await signIn(app, locked.wrong, '192.0.2.1');
  // The three at the same time, each from its own address: every refused try takes its time.
  const three = [known.wrong, locked.right, { email: `nobody-${randomUUID()}@jotbury.local`, password: randomUUID() }];
  const said = await Promise.all(three.map(async (who, n) => {
    const answers = [];
    for (let i = 1; i <= 31; i++) {
      const began = performance.now();
      const res = await signIn(limited, who, `198.51.100.${n + 21}`);
      if (i <= 30) assert.ok(performance.now() - began >= loginRejectFloorMs() - 1, `${i}: refused too early`);
      answers.push([res.statusCode, res.body.replace(/\d+ seconds|1 minute/, 'n seconds'), res.headers['x-ratelimit-limit'], res.headers['x-ratelimit-remaining'], 'retry-after' in res.headers]);
    }
    return answers;
  }));
  assert.deepEqual(said[0], [
    ...Array.from({ length: 30 }, (_, i) => [401, '{"error":"invalid credentials"}', '30', String(29 - i), false]),
    [429, '{"error":"Rate limit exceeded, retry in n seconds"}', '30', '0', true],
  ]);
  assert.deepEqual(said[1], said[0]);
  assert.deepEqual(said[2], said[0]);
});

test('the lock of an account counts as before: ten wrong passwords, and a try that the limit refused is none', async () => {
  for (const [n, server] of [app, limited].entries()) {
    const [nine, ten] = [await account(), await account()];
    for (let i = 0; i < 9; i++) await signIn(server, nine.wrong, `192.0.2.${n + 10}`);
    assert.equal((await signIn(server, nine.right, `192.0.2.${n + 10}`)).statusCode, 200);
    for (let i = 0; i < 10; i++) await signIn(server, ten.wrong, `192.0.2.${n + 10}`, '/api');
    assert.equal((await signIn(server, ten.right, `192.0.2.${n + 10}`)).statusCode, 401);
  }
  const other = await account();
  for (let i = 0; i < 31; i++) await send(limited, 'POST', '/auth/login', '192.0.2.20'); // uses the address up, names no account
  for (let i = 0; i < 20; i++) assert.equal((await signIn(limited, other.wrong, '192.0.2.20')).statusCode, 429);
  assert.deepEqual((await superC.query('SELECT 1 FROM signin_lockouts WHERE user_id = $1', [other.id])).rows, []);
  assert.equal((await signIn(limited, other.right, '192.0.2.21')).statusCode, 200);
});
