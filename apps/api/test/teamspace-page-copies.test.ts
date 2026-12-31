// Pages of a teamspace: who may duplicate one, and what becomes of a subpage that moves between teamspaces.

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { app, call, ok, startApp, su, type Json } from './relation-fixture.ts';
import { addMember, registerActor, type Actor } from './guests-helpers.ts';

startApp();

let owner: Actor;
let writer: Actor;
let reader: Actor;
/** Two teamspaces of the workspace. In both `writer` may write and `reader` may only read; in the workspace both may write. */
let sales: string;
let press: string;

before(async () => {
  [owner, writer, reader] = [await registerActor(app, 'ts-owner'), await registerActor(app, 'ts-writer'), await registerActor(app, 'ts-reader')];
  for (const member of [writer, reader]) await addMember(app, owner, member, 'editor');
  [sales, press] = [await teamspace('Sales'), await teamspace('Press')];
});

async function teamspace(name: string): Promise<string> {
  const { id } = await ok(owner.token, 'POST', `/workspaces/${owner.workspaceId}/teamspaces`, { name, defaultRole: 'editor' });
  await ok(owner.token, 'POST', `/teamspaces/${id}/members`, { userId: writer.userId, role: 'editor' });
  await ok(owner.token, 'POST', `/teamspaces/${id}/members`, { userId: reader.userId, role: 'viewer' });
  return id;
}

const newPage = (title: string, more: Json) => ok(writer.token, 'POST', `/workspaces/${owner.workspaceId}/pages`, { title, ...more });
const pagesOf = async (teamspaceId: string) =>
  (await su.query('SELECT title, visibility FROM pages WHERE teamspace_id = $1 ORDER BY title', [teamspaceId])).rows.map((r) => `${r.title} (${r.visibility})`);

test('a page of a teamspace is duplicated by who may write there, and the copy is in the same teamspace; who may only read there makes none', async () => {
  const { id } = await newPage('Prices', { visibility: 'teamspace', teamspaceId: sales });
  await ok(reader.token, 'GET', `/pages/${id}`);
  const refused = await call(reader.token, 'POST', `/pages/${id}/duplicate`);
  assert.deepEqual([refused.status, refused.body], [403, { error: 'forbidden' }]);
  assert.deepEqual(await pagesOf(sales), ['Prices (teamspace)']);

  await ok(writer.token, 'POST', `/pages/${id}/duplicate`);
  assert.deepEqual(await pagesOf(sales), ['Copy of Prices (teamspace)', 'Prices (teamspace)']);
});

test('a subpage that is moved to another teamspace leaves its parent; moved to the one it is in, it stays under it', async () => {
  const parent = await newPage('Plans', { visibility: 'teamspace', teamspaceId: press });
  const child = await newPage('Launch', { parentId: parent.id });
  const move = async (teamspaceId: string) => {
    await ok(writer.token, 'PATCH', `/pages/${child.id}/move-space`, { visibility: 'teamspace', teamspaceId });
    const { teamspaceId: now, parentId } = await ok(writer.token, 'GET', `/pages/${child.id}`);
    return { now, parentId };
  };
  assert.deepEqual(await move(press), { now: press, parentId: parent.id });
  assert.deepEqual(await move(sales), { now: sales, parentId: null });
});
