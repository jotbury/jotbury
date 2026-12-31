import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import type { Role } from '../src/permissions.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

// Duplicates copy image files, so the image store is a per-run temp dir.
const IMAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-rowactions-images-'));
process.env.IMAGE_DIR = IMAGE_DIR;

type App = ReturnType<typeof buildApp>;

interface Actor {
  userId: string;
  email: string;
  token: string;
  workspaceId: string;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `dbra-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `DBRA ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  app: App,
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: Role,
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.token),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.token),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

interface DbResponse {
  id: string;
  workspaceId: string;
  pageId: string;
  properties: Array<{ id: string; name: string; type: string }>;
}

interface RowResponse {
  id: string;
  databaseId: string;
  workspaceId: string;
  title: string;
  icon: string | null;
  position: string;
  createdBy: string | null;
  values: Record<string, unknown>;
}

async function createDb(app: App, actor: Actor, workspaceId: string, name: string): Promise<DbResponse> {
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/databases`,
    headers: auth(actor.token),
    payload: { name },
  });
  assert.equal(res.statusCode, 200, `createDb ${name}: ${res.body}`);
  return JSON.parse(res.body) as DbResponse;
}

async function createProp(
  app: App,
  actor: Actor,
  dbId: string,
  payload: Record<string, unknown>,
): Promise<{ id: string; name: string; type: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/properties`,
    headers: auth(actor.token),
    payload,
  });
  assert.equal(res.statusCode, 200, `createProp ${String(payload.name)}: ${res.body}`);
  return JSON.parse(res.body) as { id: string; name: string; type: string };
}

async function createRow(
  app: App,
  actor: Actor,
  dbId: string,
  payload: Record<string, unknown>,
): Promise<RowResponse> {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${dbId}/rows`,
    headers: auth(actor.token),
    payload,
  });
  assert.equal(res.statusCode, 200, `createRow: ${res.body}`);
  return JSON.parse(res.body) as RowResponse;
}

let app: App;
let owner: Actor;
let editor: Actor;
let viewer: Actor;
let outsider: Actor;
let wsA: string;

before(async () => {
  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner');
  editor = await registerActor(app, 'editor');
  viewer = await registerActor(app, 'viewer');
  outsider = await registerActor(app, 'outsider');

  wsA = owner.workspaceId;

  await inviteAndAccept(app, owner, wsA, editor, 'editor');
  await inviteAndAccept(app, owner, wsA, viewer, 'viewer');
});

after(async () => {
  await app?.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('POST /rows/:pageId/duplicate copies values, relation, body, icon, cover, skips computed, sits directly below source', async () => {
  const targetDb = await createDb(app, owner, wsA, 'Targets');
  const targetRow = await createRow(app, owner, targetDb.id, { title: 'Linked Target' });

  const db = await createDb(app, owner, wsA, 'Tasks');
  const notesProp = await createProp(app, owner, db.id, { name: 'Notes', type: 'text' });
  const scoreProp = await createProp(app, owner, db.id, { name: 'Score', type: 'number', config: { format: 'number' } });
  const relProp = await createProp(app, owner, db.id, {
    name: 'Related',
    type: 'relation',
    config: { targetDatabaseId: targetDb.id, limit: 'many' },
  });
  const autoProp = await createProp(app, owner, db.id, { name: 'Seq', type: 'autonumber' });
  const formulaProp = await createProp(app, owner, db.id, {
    name: 'DoubleScore',
    type: 'formula',
    config: { expression: 'prop("Score") * 2', resultType: 'number' },
  });

  const row1 = await createRow(app, owner, db.id, {
    title: 'First Task',
    icon: '🚀',
    values: {
      [notesProp.id]: 'Keep me',
      [scoreProp.id]: 21,
      [relProp.id]: [targetRow.id],
    },
  });
  const row2 = await createRow(app, owner, db.id, { title: 'Second Task' });

  // Set cover and body doc block on row1.
  const coverRes = await app.inject({
    method: 'PATCH',
    url: `/pages/${row1.id}`,
    headers: auth(owner.token),
    payload: { cover: 'gradient-3', coverPosition: 30 },
  });
  assert.equal(coverRes.statusCode, 200);

  const docContent = JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body paragraph' }] }],
  });
  const blockRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId: row1.id, type: 'doc', content: docContent },
  });
  assert.equal(blockRes.statusCode, 200);

  // Duplicate row1 as editor.
  const dupRes = await app.inject({
    method: 'POST',
    url: `/rows/${row1.id}/duplicate`,
    headers: auth(editor.token),
  });
  assert.equal(dupRes.statusCode, 200, dupRes.body);
  const dup = JSON.parse(dupRes.body) as RowResponse;

  assert.notEqual(dup.id, row1.id);
  assert.equal(dup.databaseId, db.id);
  assert.equal(dup.title, 'First Task (copy)');
  assert.equal(dup.icon, '🚀');
  assert.equal(dup.createdBy, editor.userId);
  assert.equal(dup.values[notesProp.id], 'Keep me');
  assert.equal(dup.values[scoreProp.id], 21);
  assert.deepEqual(dup.values[relProp.id], [targetRow.id]);
  // Computed autonumber gets a fresh value (not row1's), formula is recomputed.
  assert.notEqual(dup.values[autoProp.id], row1.values[autoProp.id]);
  assert.equal(dup.values[formulaProp.id], 42);

  // Verify cover and body blocks were copied.
  const dupPageRes = await app.inject({
    method: 'GET',
    url: `/pages/${dup.id}`,
    headers: auth(editor.token),
  });
  assert.equal(dupPageRes.statusCode, 200);
  const dupPage = JSON.parse(dupPageRes.body) as { cover: string | null; coverPosition: number };
  assert.equal(dupPage.cover, 'gradient-3');
  assert.equal(dupPage.coverPosition, 30);

  const dupBlocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${dup.id}/blocks`,
    headers: auth(editor.token),
  });
  assert.equal(dupBlocksRes.statusCode, 200);
  const dupBlocks = JSON.parse(dupBlocksRes.body) as Array<{ id: string; type: string; content: string | null }>;
  assert.equal(dupBlocks.length, 1);
  assert.equal(dupBlocks[0].type, 'doc');
  assert.ok(dupBlocks[0].content?.includes('Body paragraph'));

  // Verify duplicate sits directly below row1 and before row2.
  const listRes = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows`,
    headers: auth(editor.token),
  });
  assert.equal(listRes.statusCode, 200);
  const listedIds = (JSON.parse(listRes.body) as { items: RowResponse[] }).items.map((r) => r.id);
  assert.deepEqual(listedIds, [row1.id, dup.id, row2.id]);

  // Verify title max length trimming when duplicating a 500-char title.
  const longRow = await createRow(app, owner, db.id, { title: 'a'.repeat(500) });
  const longDupRes = await app.inject({
    method: 'POST',
    url: `/rows/${longRow.id}/duplicate`,
    headers: auth(editor.token),
  });
  assert.equal(longDupRes.statusCode, 200);
  const longDup = JSON.parse(longDupRes.body) as RowResponse;
  assert.equal(longDup.title.length, 500);
  assert.ok(longDup.title.endsWith(' (copy)'));
});

test('POST /rows/:pageId/duplicate denies read-only user (403) and returns 404 for unknown or non-row page', async () => {
  const db = await createDb(app, owner, wsA, 'Perm DB');
  const row = await createRow(app, owner, db.id, { title: 'Row' });

  // Viewer cannot duplicate (403).
  const viewerRes = await app.inject({
    method: 'POST',
    url: `/rows/${row.id}/duplicate`,
    headers: auth(viewer.token),
  });
  assert.equal(viewerRes.statusCode, 403);

  // Outsider gets 404.
  const outsiderRes = await app.inject({
    method: 'POST',
    url: `/rows/${row.id}/duplicate`,
    headers: auth(outsider.token),
  });
  assert.equal(outsiderRes.statusCode, 404);

  // Unknown id gets 404.
  const missingRes = await app.inject({
    method: 'POST',
    url: `/rows/${crypto.randomUUID()}/duplicate`,
    headers: auth(owner.token),
  });
  assert.equal(missingRes.statusCode, 404);

  // Non-row page (hosting page) gets 404 on duplicate and PATCH.
  const nonRowRes = await app.inject({
    method: 'POST',
    url: `/rows/${db.pageId}/duplicate`,
    headers: auth(owner.token),
  });
  assert.equal(nonRowRes.statusCode, 404);

  const nonRowPatchRes = await app.inject({
    method: 'PATCH',
    url: `/rows/${db.pageId}`,
    headers: auth(owner.token),
    payload: { title: 'Nope' },
  });
  assert.equal(nonRowPatchRes.statusCode, 404);
});

test('PATCH /databases/:id/rows/bulk updates 3 rows and enforces database membership, title/computed, limits, and permissions', async () => {
  const db = await createDb(app, owner, wsA, 'Bulk DB');
  const otherDb = await createDb(app, owner, wsA, 'Other DB');

  const titleProp = db.properties.find((p) => p.type === 'title')!;
  const textProp = await createProp(app, owner, db.id, { name: 'StatusNote', type: 'text' });
  const doneProp = await createProp(app, owner, db.id, { name: 'Done', type: 'checkbox' });
  const autoProp = await createProp(app, owner, db.id, { name: 'Seq', type: 'autonumber' });

  const r1 = await createRow(app, owner, db.id, { title: 'R1' });
  const r2 = await createRow(app, owner, db.id, { title: 'R2' });
  const r3 = await createRow(app, owner, db.id, { title: 'R3' });
  const otherRow = await createRow(app, owner, otherDb.id, { title: 'Foreign' });

  // Bulk update 3 rows succeeds.
  const okRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(editor.token),
    payload: {
      pageIds: [r1.id, r2.id, r3.id],
      values: { [textProp.id]: 'Batch updated', [doneProp.id]: true },
    },
  });
  assert.equal(okRes.statusCode, 200, okRes.body);
  const okBody = JSON.parse(okRes.body) as { updated: number; failed: unknown[] };
  assert.equal(okBody.updated, 3);
  assert.deepEqual(okBody.failed, []);

  for (const id of [r1.id, r2.id, r3.id]) {
    const getRes = await app.inject({ method: 'GET', url: `/rows/${id}`, headers: auth(editor.token) });
    assert.equal(getRes.statusCode, 200);
    const row = JSON.parse(getRes.body) as RowResponse;
    assert.equal(row.values[textProp.id], 'Batch updated');
    assert.equal(row.values[doneProp.id], true);
  }

  // Rejects a row from another database (400) without touching valid rows.
  const crossDbRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(editor.token),
    payload: {
      pageIds: [r1.id, otherRow.id],
      values: { [textProp.id]: 'Should not apply' },
    },
  });
  assert.equal(crossDbRes.statusCode, 400);

  const r1Check = await app.inject({ method: 'GET', url: `/rows/${r1.id}`, headers: auth(editor.token) });
  assert.equal((JSON.parse(r1Check.body) as RowResponse).values[textProp.id], 'Batch updated');

  // Rejects title property (400).
  const titleRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(editor.token),
    payload: {
      pageIds: [r1.id],
      values: { [titleProp.id]: 'Nope' },
    },
  });
  assert.equal(titleRes.statusCode, 400);

  // Rejects computed property (400).
  const computedRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(editor.token),
    payload: {
      pageIds: [r1.id],
      values: { [autoProp.id]: 999 },
    },
  });
  assert.equal(computedRes.statusCode, 400);

  // Rejects 101 ids (400).
  const tooManyIds = Array.from({ length: 101 }, () => crypto.randomUUID());
  const tooManyRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(editor.token),
    payload: {
      pageIds: tooManyIds,
      values: { [textProp.id]: 'x' },
    },
  });
  assert.equal(tooManyRes.statusCode, 400);

  // Rejects duplicate pageIds (400).
  const dupIdsRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(editor.token),
    payload: {
      pageIds: [r1.id, r1.id],
      values: { [textProp.id]: 'x' },
    },
  });
  assert.equal(dupIdsRes.statusCode, 400);

  // Read-only user gets 403.
  const viewerRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(viewer.token),
    payload: {
      pageIds: [r1.id],
      values: { [textProp.id]: 'x' },
    },
  });
  assert.equal(viewerRes.statusCode, 403);

  // Unknown property id gets 400.
  const unknownPropRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(editor.token),
    payload: {
      pageIds: [r1.id],
      values: { [crypto.randomUUID()]: 'x' },
    },
  });
  assert.equal(unknownPropRes.statusCode, 400);

  // Missing database gets 404.
  const missingDbRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${crypto.randomUUID()}/rows/bulk`,
    headers: auth(editor.token),
    payload: {
      pageIds: [r1.id],
      values: { [textProp.id]: 'x' },
    },
  });
  assert.equal(missingDbRes.statusCode, 404);

  // Empty values object succeeds (no-op update).
  const emptyValuesRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(editor.token),
    payload: {
      pageIds: [r1.id],
      values: {},
    },
  });
  assert.equal(emptyValuesRes.statusCode, 200, emptyValuesRes.body);
  assert.deepEqual(JSON.parse(emptyValuesRes.body), { updated: 1, failed: [] });

  // Missing request body hits schema validation (400).
  const noBodyRes = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/rows/bulk`,
    headers: auth(editor.token),
  });
  assert.equal(noBodyRes.statusCode, 400);
});

test('POST /rows/:pageId/duplicate handles images (own kept, foreign dropped), nested/non-JSON blocks, rebalance, empty/non-array relation, and deleted property', async () => {
  const targetDb = await createDb(app, owner, wsA, 'Dup Target DB');
  const db = await createDb(app, owner, wsA, 'Dup Edge DB');
  const relProp = await createProp(app, owner, db.id, {
    name: 'EmptyRel',
    type: 'relation',
    config: { targetDatabaseId: targetDb.id, limit: 'many' },
  });
  const badRelProp = await createProp(app, owner, db.id, {
    name: 'CorruptRel',
    type: 'relation',
    config: { targetDatabaseId: targetDb.id, limit: 'many' },
  });
  const tempProp = await createProp(app, owner, db.id, { name: 'Temp', type: 'text' });

  // Create an outsider page + foreign image, and an own image in wsA.
  const outsiderPageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(outsider.token),
    payload: { workspaceId: outsider.workspaceId, title: 'Outsider Page' },
  });
  assert.equal(outsiderPageRes.statusCode, 200);
  const outsiderPage = JSON.parse(outsiderPageRes.body) as { id: string };

  const rowA = await createRow(app, owner, db.id, {
    title: 'Row A',
    values: { [relProp.id]: [], [badRelProp.id]: [], [tempProp.id]: 'gone soon' },
  });
  const rowB = await createRow(app, owner, db.id, { title: 'Row B' });

  // Delete tempProp before duplicating rowA.
  const delPropRes = await app.inject({
    method: 'DELETE',
    url: `/databases/${db.id}/properties/${tempProp.id}`,
    headers: auth(owner.token),
  });
  assert.equal(delPropRes.statusCode, 200);

  const ownImageId = crypto.randomUUID();
  const foreignImageId = crypto.randomUUID();

  await withIdentity(outsider.userId, async (tx) => {
    await tx.image.create({
      data: {
        id: foreignImageId,
        workspaceId: outsider.workspaceId,
        pageId: outsiderPage.id,
        mime: 'image/png',
        ext: 'png',
        sizeBytes: 64,
        sha256: 'b'.repeat(64),
        createdBy: outsider.userId,
      },
    });
  });

  fs.writeFileSync(path.join(IMAGE_DIR, `${ownImageId}.png`), 'png-bytes');
  await withIdentity(owner.userId, async (tx) => {
    await tx.image.create({
      data: {
        id: ownImageId,
        workspaceId: wsA,
        pageId: rowA.id,
        mime: 'image/png',
        ext: 'png',
        sizeBytes: 64,
        sha256: 'a'.repeat(64),
        createdBy: owner.userId,
      },
    });
    // Force a non-array relation value in storage to cover the defensive fallback.
    await tx.databaseRowValue.update({
      where: { pageId_propertyId: { pageId: rowA.id, propertyId: badRelProp.id } },
      data: { value: { unexpected: true } },
    });
  });

  // Add a doc block with own + foreign image, a parent/child block pair, a non-doc block, and non-JSON/array doc blocks.
  const imgDoc = JSON.stringify({
    type: 'doc',
    content: [
      { type: 'image', attrs: { imageId: ownImageId, alt: 'own' } },
      { type: 'image', attrs: { imageId: foreignImageId, alt: 'foreign' } },
    ],
  });
  const imgBlockRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId: rowA.id, type: 'doc', content: imgDoc },
  });
  assert.equal(imgBlockRes.statusCode, 200, imgBlockRes.body);

  const parentBlockRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId: rowA.id, type: 'paragraph', content: 'Parent text' },
  });
  assert.equal(parentBlockRes.statusCode, 200);
  const parentBlock = JSON.parse(parentBlockRes.body) as { id: string };

  const childBlockRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId: rowA.id, type: 'paragraph', parentId: parentBlock.id, content: 'Child text' },
  });
  assert.equal(childBlockRes.statusCode, 200);

  await withIdentity(owner.userId, async (tx) => {
    await tx.block.create({
      data: {
        pageId: rowA.id,
        workspaceId: wsA,
        type: 'doc',
        position: 'z0',
        content: 'not valid json {',
        createdBy: owner.userId,
        updatedBy: owner.userId,
      },
    });
    await tx.block.create({
      data: {
        pageId: rowA.id,
        workspaceId: wsA,
        type: 'doc',
        position: 'z1',
        content: JSON.stringify([{ type: 'image', attrs: { imageId: ownImageId } }]),
        createdBy: owner.userId,
        updatedBy: owner.userId,
      },
    });
  });

  // Force rowA and rowB to share the same position so duplicating the earlier one renumbers the rows.
  const [firstId, secondId] = [rowA.id, rowB.id].sort();
  await withIdentity(owner.userId, async (tx) => {
    await tx.page.updateMany({
      where: { id: { in: [firstId, secondId] } },
      data: { position: 'a0' },
    });
  });

  const targetDupId = firstId === rowA.id ? rowA.id : rowB.id;
  const dupFirstRes = await app.inject({
    method: 'POST',
    url: `/rows/${targetDupId}/duplicate`,
    headers: auth(editor.token),
  });
  assert.equal(dupFirstRes.statusCode, 200, dupFirstRes.body);

  // Also duplicate rowA specifically if rowB sorted first, to verify blocks & images on rowA's duplicate.
  const dupRowARes =
    targetDupId === rowA.id
      ? dupFirstRes
      : await app.inject({
          method: 'POST',
          url: `/rows/${rowA.id}/duplicate`,
          headers: auth(editor.token),
        });
  assert.equal(dupRowARes.statusCode, 200, dupRowARes.body);
  const dupRowA = JSON.parse(dupRowARes.body) as RowResponse;
  assert.deepEqual(dupRowA.values[relProp.id], []);
  assert.deepEqual(dupRowA.values[badRelProp.id], []);

  const dupBlocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${dupRowA.id}/blocks`,
    headers: auth(editor.token),
  });
  assert.equal(dupBlocksRes.statusCode, 200);
  const dupBlocks = JSON.parse(dupBlocksRes.body) as Array<{
    id: string;
    parentId: string | null;
    type: string;
    content: string | null;
  }>;
  assert.equal(dupBlocks.length, 5);

  const dupImgBlock = dupBlocks.find((b) => b.type === 'doc' && b.content?.includes('"type":"doc"'));
  // The own image is copied to one the duplicate owns (row and file); the foreign image is dropped.
  assert.equal(dupImgBlock?.content?.includes(ownImageId), false, 'the copy does not reference the source image');
  const copiedImageId = (JSON.parse(dupImgBlock!.content!) as { content: Array<{ attrs?: { imageId?: string } }> }).content[0].attrs
    ?.imageId;
  assert.ok(copiedImageId, 'the own image survives as a copy');
  const copiedRow = await withIdentity(owner.userId, (tx) => tx.image.findUnique({ where: { id: copiedImageId } }));
  assert.equal(copiedRow?.pageId, dupRowA.id);
  assert.ok(fs.existsSync(path.join(IMAGE_DIR, `${copiedImageId}.png`)));
  assert.equal(dupImgBlock?.content?.includes(foreignImageId), false);

  const dupChild = dupBlocks.find((b) => b.content === 'Child text');
  const dupParent = dupBlocks.find((b) => b.content === 'Parent text');
  assert.ok(dupChild && dupParent);
  assert.equal(dupChild.parentId, dupParent.id);
  assert.notEqual(dupParent.id, parentBlock.id);

  const dupRawDoc = dupBlocks.find((b) => b.content === 'not valid json {');
  assert.ok(dupRawDoc);
});

test('POST /rows/:pageId/duplicate handles null doc nodes, orphaned child blocks, and invalid source position', async () => {
  const db = await createDb(app, owner, wsA, 'Dup Fallback DB');
  const row = await createRow(app, owner, db.id, { title: 'Weird Row' });

  const parentRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId: row.id, type: 'paragraph', content: 'Deleted parent' },
  });
  assert.equal(parentRes.statusCode, 200);
  const parent = JSON.parse(parentRes.body) as { id: string };

  const childRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: { pageId: row.id, type: 'paragraph', parentId: parent.id, content: 'Orphan child' },
  });
  assert.equal(childRes.statusCode, 200);

  const delParentRes = await app.inject({
    method: 'DELETE',
    url: `/blocks/${parent.id}`,
    headers: auth(owner.token),
  });
  assert.equal(delParentRes.statusCode, 200);

  await withIdentity(owner.userId, async (tx) => {
    await tx.block.create({
      data: {
        pageId: row.id,
        workspaceId: wsA,
        type: 'doc',
        position: 'z2',
        content: JSON.stringify([null, 'primitive']),
        createdBy: owner.userId,
        updatedBy: owner.userId,
      },
    });
    // A position with characters the app never makes: the duplicate still lands next to its source.
    await tx.page.update({
      where: { id: row.id },
      data: { position: '!' },
    });
  });

  const dupRes = await app.inject({
    method: 'POST',
    url: `/rows/${row.id}/duplicate`,
    headers: auth(editor.token),
  });
  assert.equal(dupRes.statusCode, 200, dupRes.body);
  const dup = JSON.parse(dupRes.body) as RowResponse;

  const dupBlocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${dup.id}/blocks`,
    headers: auth(editor.token),
  });
  assert.equal(dupBlocksRes.statusCode, 200);
  const dupBlocks = JSON.parse(dupBlocksRes.body) as Array<{ parentId: string | null; content: string | null }>;
  const orphan = dupBlocks.find((b) => b.content === 'Orphan child');
  assert.ok(orphan);
  assert.equal(orphan.parentId, null);
});
