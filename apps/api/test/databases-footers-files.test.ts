import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { MAX_ROWS_LIMIT } from '@jotbury/shared';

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

function buildMultipart(
  filename: string,
  content: Buffer,
  contentType = 'application/pdf',
): { body: Buffer; headers: Record<string, string> } {
  const boundary = '----JotburyDbFilesBoundary98765';
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    ),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return {
    body,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

const PDF_SAMPLE = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');

async function registerActor(app: App, label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `dbff-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `DBFF ${label}` },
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

async function uploadFileToPage(
  app: App,
  actor: Actor,
  pageId: string,
  filename: string,
): Promise<{ id: string; originalName: string }> {
  const mp = buildMultipart(filename, PDF_SAMPLE, 'application/pdf');
  const res = await app.inject({
    method: 'POST',
    url: `/pages/${pageId}/files`,
    headers: { ...auth(actor.token), ...mp.headers },
    payload: mp.body,
  });
  assert.equal(res.statusCode, 200, `uploadFile ${filename}: ${res.body}`);
  return JSON.parse(res.body) as { id: string; originalName: string };
}

let app: App;
let owner: Actor;
let outsider: Actor;
let tempDir: string;
let savedFileDir: string | undefined;

before(async () => {
  savedFileDir = process.env.FILE_DIR;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-db-files-'));
  process.env.FILE_DIR = tempDir;

  app = buildApp();
  await app.ready();

  owner = await registerActor(app, 'owner');
  outsider = await registerActor(app, 'outsider');
});

after(async () => {
  if (savedFileDir === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = savedFileDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
  await app?.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('files property type: create, set, reject foreign/invalid, clear, hydrate, duplicate, CSV, filter/sort, footer', async () => {
  const db = await createDb(app, owner, owner.workspaceId, 'Docs');
  const titleProp = db.properties.find((p) => p.type === 'title')!;
  const filesProp = await createProp(app, owner, db.id, { name: 'Attachments', type: 'files' });
  const textProp = await createProp(app, owner, db.id, { name: 'Summary', type: 'text' });

  // Cannot convert files to text or text to files
  const badConvert1 = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${filesProp.id}`,
    headers: auth(owner.token),
    payload: { type: 'text' },
  });
  assert.equal(badConvert1.statusCode, 400);

  const badConvert2 = await app.inject({
    method: 'PATCH',
    url: `/databases/${db.id}/properties/${textProp.id}`,
    headers: auth(owner.token),
    payload: { type: 'files' },
  });
  assert.equal(badConvert2.statusCode, 400);

  // Upload own file on a page in owner's workspace, and a foreign file in outsider's workspace
  const ownPageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: 'File Host' },
  });
  assert.equal(ownPageRes.statusCode, 200);
  const ownPage = JSON.parse(ownPageRes.body) as { id: string };
  const ownFile1 = await uploadFileToPage(app, owner, ownPage.id, 'spec.pdf');
  const ownFile2 = await uploadFileToPage(app, owner, ownPage.id, 'notes.pdf');

  const foreignPageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(outsider.token),
    payload: { workspaceId: outsider.workspaceId, title: 'Foreign Host' },
  });
  assert.equal(foreignPageRes.statusCode, 200);
  const foreignPage = JSON.parse(foreignPageRes.body) as { id: string };
  const foreignFile = await uploadFileToPage(app, outsider, foreignPage.id, 'secret.pdf');

  // Set value with own files
  const row1 = await createRow(app, owner, db.id, {
    title: 'Alpha',
    values: {
      [filesProp.id]: [
        { fileId: ownFile1.id, name: 'Spec v1.pdf' },
        { fileId: ownFile2.id, name: 'Notes.pdf' },
      ],
    },
  });
  assert.deepEqual(row1.values[filesProp.id], [
    { fileId: ownFile1.id, name: 'Spec v1.pdf' },
    { fileId: ownFile2.id, name: 'Notes.pdf' },
  ]);

  // Empty row hydrates files as []
  const row2 = await createRow(app, owner, db.id, { title: 'Beta' });
  assert.deepEqual(row2.values[filesProp.id], []);

  // Hydrate via GET /rows/:pageId
  const getRes = await app.inject({
    method: 'GET',
    url: `/rows/${row1.id}`,
    headers: auth(owner.token),
  });
  assert.equal(getRes.statusCode, 200);
  assert.deepEqual((JSON.parse(getRes.body) as RowResponse).values[filesProp.id], [
    { fileId: ownFile1.id, name: 'Spec v1.pdf' },
    { fileId: ownFile2.id, name: 'Notes.pdf' },
  ]);

  // Reject foreign-workspace file id
  const foreignRes = await app.inject({
    method: 'PATCH',
    url: `/rows/${row2.id}`,
    headers: auth(owner.token),
    payload: { values: { [filesProp.id]: [{ fileId: foreignFile.id, name: 'stolen.pdf' }] } },
  });
  assert.equal(foreignRes.statusCode, 400);

  // Reject > 10 items
  const tooMany = Array.from({ length: 11 }, (_, i) => ({
    fileId: ownFile1.id,
    name: `file-${i}.pdf`,
  }));
  const tooManyRes = await app.inject({
    method: 'PATCH',
    url: `/rows/${row2.id}`,
    headers: auth(owner.token),
    payload: { values: { [filesProp.id]: tooMany } },
  });
  assert.equal(tooManyRes.statusCode, 400);

  // Reject bad name (empty / whitespace / > 200 chars)
  for (const badName of ['', '   ', 'a'.repeat(201)]) {
    const badNameRes = await app.inject({
      method: 'PATCH',
      url: `/rows/${row2.id}`,
      headers: auth(owner.token),
      payload: { values: { [filesProp.id]: [{ fileId: ownFile1.id, name: badName }] } },
    });
    assert.equal(badNameRes.statusCode, 400);
  }

  // Duplicate row copies files value
  const dupRes = await app.inject({
    method: 'POST',
    url: `/rows/${row1.id}/duplicate`,
    headers: auth(owner.token),
  });
  assert.equal(dupRes.statusCode, 200, dupRes.body);
  const dupRow = JSON.parse(dupRes.body) as RowResponse;
  assert.deepEqual(dupRow.values[filesProp.id], [
    { fileId: ownFile1.id, name: 'Spec v1.pdf' },
    { fileId: ownFile2.id, name: 'Notes.pdf' },
  ]);

  // CSV export joins file names with ", "
  const csvRes = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/export.csv`,
    headers: auth(owner.token),
  });
  assert.equal(csvRes.statusCode, 200);
  assert.match(csvRes.body, /"Spec v1\.pdf, Notes\.pdf"/);

  // Filter is_not_empty / is_empty on files
  const filterNotEmpty = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows?filter=${encodeURIComponent(
      JSON.stringify({ propertyId: filesProp.id, op: 'is_not_empty' }),
    )}`,
    headers: auth(owner.token),
  });
  assert.equal(filterNotEmpty.statusCode, 200);
  assert.equal((JSON.parse(filterNotEmpty.body) as { items: RowResponse[] }).items.length, 2);

  const filterEmpty = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows?filter=${encodeURIComponent(
      JSON.stringify({ propertyId: filesProp.id, op: 'is_empty' }),
    )}`,
    headers: auth(owner.token),
  });
  assert.equal(filterEmpty.statusCode, 200);
  assert.equal((JSON.parse(filterEmpty.body) as { items: RowResponse[] }).items.length, 1);

  // Sorting on files is rejected
  const sortRes = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows?sort=${encodeURIComponent(
      JSON.stringify([{ propertyId: filesProp.id, direction: 'asc' }]),
    )}`,
    headers: auth(owner.token),
  });
  assert.equal(sortRes.statusCode, 400);

  // Footer count_values over files property (2 filled out of 3 rows)
  const footerRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
    payload: {
      footers: {
        [filesProp.id]: 'count_values',
        [titleProp.id]: 'count',
      },
    },
  });
  assert.equal(footerRes.statusCode, 200, footerRes.body);
  const footerBody = JSON.parse(footerRes.body) as { values: Record<string, unknown>; rowCount: number };
  assert.equal(footerBody.rowCount, 3);
  assert.equal(footerBody.values[filesProp.id], 2);
  assert.equal(footerBody.values[titleProp.id], 3);

  // Clear value on row1
  const clearRes = await app.inject({
    method: 'PATCH',
    url: `/rows/${row1.id}`,
    headers: auth(owner.token),
    payload: { values: { [filesProp.id]: null } },
  });
  assert.equal(clearRes.statusCode, 200);
  assert.deepEqual((JSON.parse(clearRes.body) as RowResponse).values[filesProp.id], []);
});

test('POST /databases/:id/footers validates auth, properties, view filter, and truncation', async () => {
  const db = await createDb(app, owner, owner.workspaceId, 'Metrics');
  const numProp = await createProp(app, owner, db.id, { name: 'Amount', type: 'number' });
  const dateProp = await createProp(app, owner, db.id, { name: 'Due', type: 'date' });
  const textProp = await createProp(app, owner, db.id, { name: 'Tag', type: 'text' });

  // Unauthenticated -> 401
  const unauthRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    payload: { footers: { [numProp.id]: 'sum' } },
  });
  assert.equal(unauthRes.statusCode, 401);

  // Outsider -> 404
  const outsiderRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(outsider.token),
    payload: { footers: { [numProp.id]: 'sum' } },
  });
  assert.equal(outsiderRes.statusCode, 404);

  // Unknown property -> 400
  const unknownPropRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
    payload: { footers: { [crypto.randomUUID()]: 'count' } },
  });
  assert.equal(unknownPropRes.statusCode, 400);

  // > 50 entries -> 400
  const tooManyFooters: Record<string, string> = {};
  for (let i = 0; i < 51; i++) {
    tooManyFooters[crypto.randomUUID()] = 'count';
  }
  const tooManyRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
    payload: { footers: tooManyFooters },
  });
  assert.equal(tooManyRes.statusCode, 400);

  // Create rows
  await createRow(app, owner, db.id, {
    title: 'R1',
    values: { [numProp.id]: 10, [dateProp.id]: { start: '2026-01-10' }, [textProp.id]: 'keep' },
  });
  await createRow(app, owner, db.id, {
    title: 'R2',
    values: { [numProp.id]: 30, [dateProp.id]: { start: '2026-02-20' }, [textProp.id]: 'drop' },
  });
  const archivedRow = await createRow(app, owner, db.id, {
    title: 'Archived',
    values: { [numProp.id]: 999 },
  });
  await withIdentity(owner.userId, async (tx) => {
    await tx.page.update({ where: { id: archivedRow.id }, data: { isArchived: true } });
  });

  // Create filtered view (Tag = 'keep')
  const viewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(owner.token),
    payload: {
      name: 'Keep Only',
      type: 'table',
      config: {
        v: 1,
        filter: { propertyId: textProp.id, op: 'eq', value: 'keep' },
      },
    },
  });
  assert.equal(viewRes.statusCode, 200, viewRes.body);
  const view = JSON.parse(viewRes.body) as { id: string };

  // All non-archived rows
  const allRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
    payload: {
      footers: {
        [numProp.id]: 'sum',
        [dateProp.id]: 'latest',
        [textProp.id]: 'sum',
      },
    },
  });
  assert.equal(allRes.statusCode, 200);
  const allBody = JSON.parse(allRes.body) as {
    values: Record<string, number | string | null>;
    rowCount: number;
    truncated?: boolean;
  };
  assert.equal(allBody.rowCount, 2);
  assert.equal(allBody.truncated, undefined);
  assert.equal(allBody.values[numProp.id], 40);
  assert.equal(allBody.values[dateProp.id], '2026-02-20T00:00:00.000Z');
  assert.equal(allBody.values[textProp.id], null);

  // Narrowed by viewId
  const viewFooterRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
    payload: {
      viewId: view.id,
      footers: { [numProp.id]: 'sum', [dateProp.id]: 'earliest' },
    },
  });
  assert.equal(viewFooterRes.statusCode, 200);
  const viewFooterBody = JSON.parse(viewFooterRes.body) as {
    values: Record<string, number | string | null>;
    rowCount: number;
  };
  assert.equal(viewFooterBody.rowCount, 1);
  assert.equal(viewFooterBody.values[numProp.id], 10);
  assert.equal(viewFooterBody.values[dateProp.id], '2026-01-10T00:00:00.000Z');

  // Truncation when > MAX_ROWS_LIMIT (200)
  await withIdentity(owner.userId, async (tx) => {
    const bulkPages = Array.from({ length: MAX_ROWS_LIMIT }, (_, i) => ({
      workspaceId: owner.workspaceId,
      databaseId: db.id,
      title: `Bulk ${i}`,
      position: `z${String(i).padStart(4, '0')}`,
      createdBy: owner.userId,
      updatedBy: owner.userId,
    }));
    await tx.page.createMany({ data: bulkPages });
  });

  const truncRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
    payload: { footers: { [numProp.id]: 'count' } },
  });
  assert.equal(truncRes.statusCode, 200);
  const truncBody = JSON.parse(truncRes.body) as {
    values: Record<string, number | string | null>;
    rowCount: number;
    truncated?: boolean;
  };
  assert.equal(truncBody.rowCount, MAX_ROWS_LIMIT);
  assert.equal(truncBody.truncated, true);
  assert.equal(truncBody.values[numProp.id], MAX_ROWS_LIMIT);
});

test('POST /databases/:id/footers handles missing body, missing/invalid view, and built-in properties only', async () => {
  const db = await createDb(app, owner, owner.workspaceId, 'Builtins DB');
  const ctProp = await createProp(app, owner, db.id, { name: 'Created', type: 'created_time' });
  const letProp = await createProp(app, owner, db.id, { name: 'Edited', type: 'last_edited_time' });
  const cbProp = await createProp(app, owner, db.id, { name: 'Creator', type: 'created_by' });
  const lebProp = await createProp(app, owner, db.id, { name: 'Editor', type: 'last_edited_by' });
  await createRow(app, owner, db.id, { title: 'Row 1' });

  // Missing request body hits req.body ?? {} fallback (400)
  const noBodyRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
  });
  assert.equal(noBodyRes.statusCode, 400);

  // Unknown viewId -> 404
  const missingViewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
    payload: { viewId: crypto.randomUUID(), footers: { [ctProp.id]: 'count' } },
  });
  assert.equal(missingViewRes.statusCode, 404);

  // Stored view with invalid config -> 400
  const viewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/views`,
    headers: auth(owner.token),
    payload: { name: 'Corrupt View', type: 'table', config: { v: 1 } },
  });
  assert.equal(viewRes.statusCode, 200);
  const view = JSON.parse(viewRes.body) as { id: string };
  await withIdentity(owner.userId, async (tx) => {
    await tx.databaseView.update({ where: { id: view.id }, data: { config: { v: 999 } } });
  });
  const badViewRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
    payload: { viewId: view.id, footers: { [ctProp.id]: 'count' } },
  });
  assert.equal(badViewRes.statusCode, 400);

  // Built-in properties only (storedPropIds.length === 0)
  const builtinRes = await app.inject({
    method: 'POST',
    url: `/databases/${db.id}/footers`,
    headers: auth(owner.token),
    payload: {
      footers: {
        [ctProp.id]: 'earliest',
        [letProp.id]: 'latest',
        [cbProp.id]: 'count_values',
        [lebProp.id]: 'count_values',
      },
    },
  });
  assert.equal(builtinRes.statusCode, 200, builtinRes.body);
  const builtinBody = JSON.parse(builtinRes.body) as { values: Record<string, unknown>; rowCount: number };
  assert.equal(builtinBody.rowCount, 1);
  assert.equal(typeof builtinBody.values[ctProp.id], 'string');
  assert.equal(typeof builtinBody.values[letProp.id], 'string');
  assert.equal(builtinBody.values[cbProp.id], 1);
  assert.equal(builtinBody.values[lebProp.id], 1);
});

test('files property in formulas, malformed CSV file items, and is_not_empty filter', async () => {
  const db = await createDb(app, owner, owner.workspaceId, 'Files Formula DB');
  const filesProp = await createProp(app, owner, db.id, { name: 'Attachments', type: 'files' });
  const formulaProp = await createProp(app, owner, db.id, {
    name: 'FileList',
    type: 'formula',
    config: { expression: 'join(prop("Attachments"), ", ")', resultType: 'string' },
  });

  const hostRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.token),
    payload: { workspaceId: owner.workspaceId, title: 'File Host 2' },
  });
  assert.equal(hostRes.statusCode, 200);
  const host = JSON.parse(hostRes.body) as { id: string };
  const file1 = await uploadFileToPage(app, owner, host.id, 'alpha.pdf');

  const rowWithFile = await createRow(app, owner, db.id, {
    title: 'Has File',
    values: { [filesProp.id]: [{ fileId: file1.id, name: 'Alpha.pdf' }] },
  });
  assert.equal(rowWithFile.values[formulaProp.id], 'Alpha.pdf');

  // Row with no files value (raw is undefined -> [] in formula)
  const emptyRow = await createRow(app, owner, db.id, { title: 'No File' });
  assert.equal(emptyRow.values[formulaProp.id], '');

  // Filter is_not_empty on files (has_any is rejected for files)
  const hasAnyRes = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/rows?filter=${encodeURIComponent(
      JSON.stringify({ propertyId: filesProp.id, op: 'is_not_empty' }),
    )}`,
    headers: auth(owner.token),
  });
  assert.equal(hasAnyRes.statusCode, 200, hasAnyRes.body);
  assert.equal((JSON.parse(hasAnyRes.body) as { items: RowResponse[] }).items.length, 1);

  // Malformed item in stored files JSONB exercises csv.ts non-object/missing-name branch
  await withIdentity(owner.userId, async (tx) => {
    await tx.databaseRowValue.update({
      where: { pageId_propertyId: { pageId: rowWithFile.id, propertyId: filesProp.id } },
      data: { value: [null, { fileId: file1.id }, { fileId: file1.id, name: 'Alpha.pdf' }] },
    });
  });

  const csvRes = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/export.csv`,
    headers: auth(owner.token),
  });
  assert.equal(csvRes.statusCode, 200);
  assert.match(csvRes.body, /Alpha\.pdf/);
});

test('PATCH /rows/:id applies a title written through the title property value', async () => {
  const actor = await registerActor(app, 'titleval');
  const db = await createDb(app, actor, actor.workspaceId, 'Title via values');
  const titleProp = db.properties.find((p) => p.type === 'title');
  assert.ok(titleProp, 'database has a title property');
  const row = await createRow(app, actor, db.id, { title: 'Before' });

  const res = await app.inject({
    method: 'PATCH',
    url: `/rows/${row.id}`,
    headers: auth(actor.token),
    payload: { values: { [titleProp.id]: 'After via value' } },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((JSON.parse(res.body) as RowResponse).title, 'After via value');
});
