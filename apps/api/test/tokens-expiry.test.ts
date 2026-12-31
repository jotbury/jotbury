// Jotbury — API token expiry: every token expires (default 90 days, max 365); only the instance admin
// may create a token with no end date.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';

type App = ReturnType<typeof buildApp>;
let app: App;
let savedAdmins: string | undefined;
const DAY = 24 * 60 * 60 * 1000;

before(async () => {
  app = buildApp();
  await app.ready();
  savedAdmins = process.env.JOTBURY_INSTANCE_ADMINS;
});
after(async () => {
  if (savedAdmins === undefined) delete process.env.JOTBURY_INSTANCE_ADMINS;
  else process.env.JOTBURY_INSTANCE_ADMINS = savedAdmins;
  await app.close();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

async function actor(label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `tokexp-${label}-${uniq}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: label } });
  assert.equal(reg.statusCode, 200, reg.body);
  const jwt = (JSON.parse(reg.body) as { accessToken: string }).accessToken;
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: { authorization: `Bearer ${jwt}` } })).body) as { id: string }[];
  return { email, jwt, workspaceId: ws[0].id };
}

function create(a: { jwt: string; workspaceId: string }, extra: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: `/workspaces/${a.workspaceId}/tokens`,
    headers: { authorization: `Bearer ${a.jwt}` },
    payload: { name: 'exp', scopes: ['pages:read'], ...extra },
  });
}

test('every ordinary token expires: default about 90 days, 365 allowed, 366 rejected, never-expires refused', async () => {
  const boss = await actor('boss');
  const plain = await actor('plain');
  process.env.JOTBURY_INSTANCE_ADMINS = boss.email;

  const def = await create(plain, {});
  assert.equal(def.statusCode, 201, def.body);
  const defExp = new Date((JSON.parse(def.body) as { expiresAt: string }).expiresAt).getTime();
  assert.ok(Math.abs(defExp - (Date.now() + 90 * DAY)) < 2 * DAY, 'default expiry is about 90 days');

  const max = await create(plain, { expiresInDays: 365 });
  assert.equal(max.statusCode, 201, max.body);
  const maxExp = new Date((JSON.parse(max.body) as { expiresAt: string }).expiresAt).getTime();
  assert.ok(maxExp - Date.now() <= 366 * DAY, 'never beyond one year');

  const over = await create(plain, { expiresInDays: 366 });
  assert.equal(over.statusCode, 400, over.body);

  const never = await create(plain, { neverExpires: true });
  assert.equal(never.statusCode, 403, never.body);
  const neverBig = await create(plain, { neverExpires: true, expiresInDays: 365 });
  assert.equal(neverBig.statusCode, 403, neverBig.body);
});

test('instance admin can create a token with no end date and it authenticates', async () => {
  const boss = await actor('boss2');
  process.env.JOTBURY_INSTANCE_ADMINS = boss.email;
  const res = await create(boss, { neverExpires: true, scopes: ['workspace:read'] });
  assert.equal(res.statusCode, 201, res.body);
  const body = JSON.parse(res.body) as { token: string; expiresAt: string | null };
  assert.equal(body.expiresAt, null);
  const me = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${body.token}` } });
  assert.equal(me.statusCode, 200, me.body);

  // the admin's own ordinary tokens still expire when no flag is sent
  const normal = await create(boss, {});
  assert.notEqual((JSON.parse(normal.body) as { expiresAt: string | null }).expiresAt, null);
});
