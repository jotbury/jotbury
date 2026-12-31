// Every filter operator a text-like property (text, url, email, phone) allows, each against rows whose cell is set,
// different, an empty string (text and phone), or missing. Covers the is_empty / is_not_empty / ne branches of the row filter compiler
// (databases/service.ts compileFilterLeaf), which no other test called, so their coverage depended on how the
// per-file coverage of the run happened to be merged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';

type App = ReturnType<typeof buildApp>;

let app: App;
let token: string;
let workspaceId: string;

function auth() {
  return { authorization: `Bearer ${token}` };
}

before(async () => {
  app = buildApp();
  await app.ready();
  const email = `tfo-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'TFO' } });
  assert.equal(reg.statusCode, 200, reg.body);
  token = (JSON.parse(reg.body) as { accessToken: string }).accessToken;
  const ws = await app.inject({ method: 'GET', url: '/workspaces', headers: auth() });
  workspaceId = (JSON.parse(ws.body) as Array<{ id: string }>)[0].id;
});

after(async () => {
  await app?.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

async function post(url: string, payload: Record<string, unknown>): Promise<{ id: string }> {
  const res = await app.inject({ method: 'POST', url, headers: auth(), payload });
  assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
  return JSON.parse(res.body) as { id: string };
}

async function filtered(dbId: string, filter: unknown): Promise<string[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/databases/${dbId}/rows?filter=${encodeURIComponent(JSON.stringify(filter))}`,
    headers: auth(),
  });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as { items: Array<{ title: string }> }).items.map((r) => r.title).sort();
}

for (const type of ['text', 'url', 'email', 'phone'] as const) {
  test(`${type} filter: eq, ne, contains, is_empty, is_not_empty`, async () => {
    const db = await post(`/workspaces/${workspaceId}/databases`, { name: `Filter ${type}` });
    const prop = await post(`/databases/${db.id}/properties`, { name: 'Cell', type });
    const a = type === 'email' ? 'ann@example.com' : type === 'url' ? 'https://a.example' : type === 'phone' ? '+1 555 0100' : 'alpha';
    const b = type === 'email' ? 'bob@example.com' : type === 'url' ? 'https://b.example' : type === 'phone' ? '+1 555 0199' : 'beta';
    await post(`/databases/${db.id}/rows`, { title: 'A', values: { [prop.id]: a } });
    await post(`/databases/${db.id}/rows`, { title: 'B', values: { [prop.id]: b } });
    // url and email refuse an empty string (1.. characters); text and phone store it.
    const blank = type === 'text' || type === 'phone' ? ['Blank'] : [];
    if (blank.length) await post(`/databases/${db.id}/rows`, { title: 'Blank', values: { [prop.id]: '' } });
    await post(`/databases/${db.id}/rows`, { title: 'Unset' });

    assert.deepEqual(await filtered(db.id, { propertyId: prop.id, op: 'eq', value: a }), ['A']);
    // ne keeps rows with another value, an empty string, or no cell at all.
    assert.deepEqual(await filtered(db.id, { propertyId: prop.id, op: 'ne', value: a }), ['B', ...blank, 'Unset']);
    assert.deepEqual(await filtered(db.id, { propertyId: prop.id, op: 'contains', value: b.slice(0, 11) }), ['B']);
    // An empty string counts as empty, the same as a missing cell.
    assert.deepEqual(await filtered(db.id, { propertyId: prop.id, op: 'is_empty' }), [...blank, 'Unset']);
    assert.deepEqual(await filtered(db.id, { propertyId: prop.id, op: 'is_not_empty' }), ['A', 'B']);

    // A non-string value for a comparing operator is refused, never coerced.
    const bad = await app.inject({
      method: 'GET',
      url: `/databases/${db.id}/rows?filter=${encodeURIComponent(JSON.stringify({ propertyId: prop.id, op: 'eq', value: 5 }))}`,
      headers: auth(),
    });
    assert.equal(bad.statusCode, 400, bad.body);
    assert.match(bad.body, new RegExp(`${type} filter value must be a string`));
  });
}
