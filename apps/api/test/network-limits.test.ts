// Who is counted together: a household or office has one IPv4 address, and 2^64 addresses of IPv6 that it can use one after
// the other. What takes a password or a code counts such a network (a /64) as one, and saves through a public link count both.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { resetPasswordResetRateLimiters } from '../src/auth/service.ts';
import { closeDatabasePools } from '../src/db.ts';
import { auth, createPage, paragraph, registerActor, writeDoc } from './guests-helpers.ts';

let app: ReturnType<typeof buildApp>; // with its request limits on, as in production
let link: string;
let block: string;

before(async () => {
  app = buildApp({ rateLimitMax: 300 });
  const ann = await registerActor(app, 'network-ann');
  const page = await createPage(app, ann, 'Shared', { visibility: 'workspace' });
  block = (await writeDoc(app, ann, page, paragraph('Hers'))).id;
  const res = await app.inject({ method: 'POST', url: `/pages/${page}/share`, headers: auth(ann.token), payload: { permission: 'edit' } });
  link = (JSON.parse(res.body) as { token: string }).token;
});

after(async () => {
  await app?.close();
  await closeDatabasePools();
});

const send = (method: 'GET' | 'POST', url: string, from: string, payload: object = {}) =>
  app.inject({ method, url, headers: { 'cf-connecting-ip': from }, ...(method === 'POST' ? { payload } : {}) });
const save = (from: string) =>
  send('POST', `/share/${link}/blocks`, from, { blockId: block, position: 'V', type: 'doc', content: JSON.stringify(paragraph('More')) });

/** `times` requests, all of which must get past the limit. */
async function served(times: number, one: () => ReturnType<typeof save>) {
  for (let i = 1; i <= times; i++) assert.notEqual((await one()).statusCode, 429, `request ${i} of ${times}`);
}
async function refused(res: ReturnType<typeof save>): Promise<number> {
  const { statusCode, headers } = await res;
  assert.equal(statusCode, 429);
  return Number(headers['retry-after']);
}

/** A new network for each use: 2001:db8:x:y without its last 64 bits. */
let networks = 0;
const network = () => `2001:db8:${(++networks).toString(16)}:a`;

const TAKES_A_SECRET = [
  ['POST', '/auth/login'],
  ['POST', '/auth/register'],
  ['POST', '/auth/change-password'],
  ['POST', '/auth/accept-invite'],
  ['GET', '/invites/not-an-invite/preview'],
  ['GET', '/invites/not-an-invite/for-me'],
] as const;

for (const [method, url] of TAKES_A_SECRET) {
  test(`${method} ${url}: thirty addresses of one /64 have one count, the next /64 has its own`, async () => {
    const [mine, other] = [network(), network()];
    let n = 0;
    await served(30, () => send(method, url, `${mine}:${(++n).toString(16)}::1`));
    await refused(send(method, url, `${mine}:ffff:ffff:ffff:ffff`));
    await served(1, () => send(method, url, `${other}::1`));
  });
}

test('one address is one count however it is written; what is no address counts with what comes without one', async () => {
  const tries = (from: string) => () => send('POST', '/auth/login', from);
  const count = async (...spellings: string[]) => {
    await served(29, tries(spellings[0]));
    await served(1, tries(spellings[1]));
    for (const from of spellings) await refused(tries(from)());
  };
  await count('2001:db8:ffff:b::1', '2001:0db8:ffff:000b:0000:0000:0000:0001', '2001:DB8:FFFF:B::1');
  await count('198.51.100.1', '::ffff:198.51.100.1', '::FFFF:198.51.100.1', '::ffff:c633:6401', '0:0:0:0:0:ffff:c633:6401');
  await served(1, tries('198.51.100.2')); // IPv4 as before: each address for itself ...
  await served(1, tries('::ffff:198.51.100.3')); // ... also when it is written as IPv6
  await count('no address', 'No address', '2001:db8:ffff:b::1, no address', '198.51.100.1, 198.51.100.4', '127.0.0.1');
});

test('a new password may be set ten times an hour from one /64, whichever address is used', async () => {
  resetPasswordResetRateLimiters();
  const [mine, other] = [network(), network()];
  let n = 0;
  const reset = (from: string) => send('POST', '/auth/reset-password', from, { token: 'none', newPassword: randomUUID() });
  await served(10, () => reset(`${mine}::${++n}`));
  assert.equal((await reset(`${mine}::b`)).statusCode, 429);
  await served(1, () => reset(`${other}::1`));
  await served(10, () => reset('198.51.100.10'));
  assert.equal((await reset('198.51.100.10')).statusCode, 429);
  await served(1, () => reset('198.51.100.11'));
  resetPasswordResetRateLimiters();
});

test('saves through a public link: 30 a minute for each address, and 120 for all addresses of a /64', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const [mine, other] = [network(), network()];
  const limits = async (res: ReturnType<typeof save>) => {
    const { headers } = await res;
    return [headers['x-ratelimit-limit'], headers['x-ratelimit-remaining']];
  };
  assert.deepEqual(await limits(save(`${mine}::1`)), ['30', '29']);
  await served(29, () => save(`${mine}::1`));
  assert.equal(await refused(save(`${mine}::1`)), 60);
  for (let i = 0; i < 50; i++) await refused(save(`${mine}::1`)); // these take nothing from the others
  t.mock.timers.tick(20_000);
  for (const last of [2, 3, 4]) await served(30, () => save(`${mine}::${last}`));
  assert.equal(await refused(save(`${mine}::2`)), 60, 'its own minute began 20 seconds later');
  assert.equal(await refused(save(`${mine}::5`)), 40, 'the minute of the /64 began with the first save');
  assert.deepEqual(await limits(save(`${mine}::5`)), ['120', '0']);
  await served(30, () => save(`${other}::1`));
  t.mock.timers.tick(40_000);
  await served(28, () => save(`${mine}::5`)); // the two that were refused counted for this address, as before
});

test('saves through a public link from IPv4: 30 a minute for each address, however it is written', async () => {
  for (let i = 20; i < 26; i++) {
    await served(29, () => save(`198.51.100.${i}`));
    await served(1, () => save(`::ffff:198.51.100.${i}`));
    await refused(save(`198.51.100.${i}`));
  }
  await served(29, () => save('no address')); // whatever is written there: one count
  await served(1, () => save('No address'));
  await refused(save('2001:db8::1, no address'));
});

test('reading a public page is counted for each address, as before; renewing a session too, and 120 for all of a /64', async () => {
  for (const [method, url, addresses] of [['GET', `/share/${link}`, 5], ['GET', `/p/${link}`, 5], ['POST', '/auth/refresh', 4]] as const) {
    const mine = network();
    for (let i = 1; i <= addresses; i++) {
      await served(30, () => send(method, url, `${mine}::${i}`));
      await refused(send(method, url, `${mine}::${i}`));
    }
    if (addresses === 4) await refused(send(method, url, `${mine}::5`));
  }
});

test('strangers of one /64 have 300 ordinary requests a minute together, and somebody who is signed in there has their own', async () => {
  const mine = network();
  let n = 0;
  await served(300, () => send('GET', ['/workspaces', '/api/workspaces', '/notifications'][++n % 3], `${mine}::${n.toString(16)}`));
  await refused(send('GET', '/workspaces', `${mine}::1`));
  const token = (await registerActor(app, 'network-bob')).token;
  const signedIn = () => app.inject({ url: '/workspaces', headers: { 'cf-connecting-ip': `${mine}::1`, ...auth(token) } });
  await served(299, signedIn); // the first was the one that registerActor made
  await refused(signedIn());
});
