// A program that has nothing to say sends no body at all. In a database that is a new empty row, and a view that stays as it is.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, ok, startApp } from './relation-fixture.ts';

startApp();

test('a row that is added without a body is an empty one', async () => {
  const { w, dbA } = await fixture();
  const list = async () => (await ok(w.token, 'GET', `/databases/${dbA.id}/rows`)).items as Array<{ id: string; title: string; values: object }>;
  const before = (await list()).map((r) => r.id);
  const made = await ok(w.token, 'POST', `/databases/${dbA.id}/rows`);
  const added = (await list()).filter((r) => !before.includes(r.id));
  assert.deepEqual(added.map(({ id, title }) => ({ id, title })), [{ id: made.id, title: '' }]);
});

test('a view that is changed without a body stays as it is', async () => {
  const { w, dbA } = await fixture();
  const views = async () => (await ok(w.token, 'GET', `/databases/${dbA.id}/views`)) as unknown as Array<{ id: string; name: string }>;
  const [view] = await views();
  const answer = await ok(w.token, 'PATCH', `/views/${view.id}`);
  assert.deepEqual([answer.id, answer.name], [view.id, view.name]);
  assert.deepEqual((await views()).map(({ id, name }) => ({ id, name })), [{ id: view.id, name: view.name }]);
});
