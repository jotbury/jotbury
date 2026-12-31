// Jotbury — workspace ZIP export includes one CSV file per visible database.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { unzipSync } from 'fflate';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { AUDIT_ACTIONS } from '../src/audit.ts';
import { CSV_EXPORT_PAGE_SIZE } from '../src/databases/csv.ts';
import { ExportLimitError, exportWorkspaceZip, sanitizeFilename } from '../src/export/service.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

let superC: pg.Client;
let app: App;
let tempImageDir: string;
let origImageDir: string | undefined;
const bulkDatabaseIds: string[] = [];

interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

interface Manifest {
  workspaceId: string;
  databaseCount: number;
  pages: Array<{ id: string; title: string; parentId: string | null; databaseId: string | null; path: string }>;
  databases: Array<{ id: string; name: string; pageId: string; path: string; columns: string[] }>;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `wsdb-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `WSDB ${label}` },
  });
  assert.equal(reg.statusCode, 200, `register ${label}: ${reg.body}`);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const wsRes = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  assert.equal(wsRes.statusCode, 200);
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    jwt: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function inviteAndAccept(
  inviter: Actor,
  workspaceId: string,
  invitee: Actor,
  role: 'owner' | 'admin' | 'editor' | 'commenter' | 'viewer',
): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId, email: invitee.email, role },
  });
  assert.equal(inv.statusCode, 200, `invite ${role}: ${inv.body}`);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(invitee.jwt),
    payload: { token },
  });
  assert.equal(acc.statusCode, 200, `accept ${role}: ${acc.body}`);
}

async function createDatabase(
  actor: Actor,
  name: string,
  parentId?: string,
): Promise<{ id: string; pageId: string }> {
  const payload: { name: string; parentId?: string } = { name };
  if (parentId) payload.parentId = parentId;
  const res = await app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/databases`,
    headers: auth(actor.jwt),
    payload,
  });
  assert.equal(res.statusCode, 200, `create db ${name}: ${res.body}`);
  return JSON.parse(res.body) as { id: string; pageId: string };
}

async function createProperty(
  actor: Actor,
  databaseId: string,
  body: { name: string; type: string; config?: Record<string, unknown> },
): Promise<{ id: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${databaseId}/properties`,
    headers: auth(actor.jwt),
    payload: body,
  });
  assert.equal(res.statusCode, 200, `create prop ${body.name}: ${res.body}`);
  return JSON.parse(res.body) as { id: string };
}

async function createRow(
  actor: Actor,
  databaseId: string,
  title: string,
  values?: Record<string, unknown>,
): Promise<{ id: string }> {
  const payload: { title: string; values?: Record<string, unknown> } = { title };
  if (values) payload.values = values;
  const res = await app.inject({
    method: 'POST',
    url: `/databases/${databaseId}/rows`,
    headers: auth(actor.jwt),
    payload,
  });
  assert.equal(res.statusCode, 200, `create row ${title}: ${res.body}`);
  return JSON.parse(res.body) as { id: string };
}

/** Adds `n` clones of row `rowId` (same database, workspace and visibility) with unique titles. */
async function cloneRows(rowId: string, n: number): Promise<void> {
  await superC.query('BEGIN');
  await superC.query("SET LOCAL session_replication_role = 'replica'");
  await superC.query(
    `INSERT INTO pages
     SELECT clone.*
       FROM pages p, generate_series(1, $2::int) n,
            LATERAL jsonb_populate_record(NULL::pages, to_jsonb(p) || jsonb_build_object('id', gen_random_uuid()::text, 'title', 'bulk-' || n)) clone
      WHERE p.id = $1`,
    [rowId, n],
  );
  await superC.query('COMMIT');
}

async function exportZip(actor: Actor, workspaceId = actor.workspaceId): Promise<Record<string, Uint8Array>> {
  const res = await app.inject({
    method: 'GET',
    url: `/workspaces/${workspaceId}/export.zip`,
    headers: auth(actor.jwt),
  });
  assert.equal(res.statusCode, 200, res.body);
  return unzipSync(new Uint8Array(res.rawPayload));
}

function parseManifest(files: Record<string, Uint8Array>): Manifest {
  return JSON.parse(Buffer.from(files['index.json']).toString('utf8')) as Manifest;
}

before(async () => {
  origImageDir = process.env.IMAGE_DIR;
  tempImageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-wsdb-images-'));
  process.env.IMAGE_DIR = tempImageDir;

  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
});

after(async () => {
  for (const dbId of bulkDatabaseIds) {
    await superC.query('BEGIN');
    await superC.query("SET LOCAL session_replication_role = 'replica'");
    await superC.query(`DELETE FROM pages WHERE database_id = $1 AND title LIKE 'bulk-%'`, [dbId]);
    await superC.query('COMMIT');
  }
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
  if (origImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = origImageDir;
  if (tempImageDir) fs.rmSync(tempImageDir, { recursive: true, force: true });
});

test('workspace export includes database CSV matching GET /databases/:id/export.csv, manifest, info, and audit count', async () => {
  const owner = await registerActor('basic');
  const db = await createDatabase(owner, 'Projects');

  const optActive = randomUUID();
  const optDone = randomUUID();
  const notesProp = await createProperty(owner, db.id, { name: 'Notes', type: 'text' });
  const countProp = await createProperty(owner, db.id, { name: 'Score', type: 'number' });
  const statusProp = await createProperty(owner, db.id, {
    name: 'Stage',
    type: 'select',
    config: {
      options: [
        { id: optActive, name: 'Active', color: 'green' },
        { id: optDone, name: 'Done', color: 'blue' },
      ],
    },
  });

  const row1 = await createRow(owner, db.id, 'Alpha');
  const patch1 = await app.inject({
    method: 'PATCH',
    url: `/rows/${row1.id}`,
    headers: auth(owner.jwt),
    payload: { values: { [notesProp.id]: 'First note', [countProp.id]: 42, [statusProp.id]: optActive } },
  });
  assert.equal(patch1.statusCode, 200, patch1.body);

  await createRow(owner, db.id, 'Beta', {
    [notesProp.id]: 'Second note',
    [countProp.id]: 7,
    [statusProp.id]: optDone,
  });

  const singleRes = await app.inject({
    method: 'GET',
    url: `/databases/${db.id}/export.csv`,
    headers: auth(owner.jwt),
  });
  assert.equal(singleRes.statusCode, 200, singleRes.body);

  const files = await exportZip(owner);
  const entryPath = 'databases/Projects.csv';
  assert.ok(files[entryPath], `${entryPath} present`);
  assert.equal(Buffer.from(files[entryPath]).compare(singleRes.rawPayload), 0, 'CSV bytes match single export');

  const csvText = Buffer.from(files[entryPath]).toString('utf8');
  assert.ok(csvText.includes('Active'), 'select shows option name Active');
  assert.ok(csvText.includes('Done'), 'select shows option name Done');
  assert.ok(!csvText.includes(optActive), 'select does not expose raw option id');

  const manifest = parseManifest(files);
  assert.equal(manifest.databaseCount, 1);
  assert.equal(manifest.databases.length, 1);
  assert.equal(manifest.databases[0].id, db.id);
  assert.equal(manifest.databases[0].path, entryPath);
  assert.ok(manifest.databases[0].columns.includes('Stage'));

  const rowPageEntry = manifest.pages.find((p) => p.id === row1.id);
  assert.ok(rowPageEntry, 'row page listed in index.json');
  assert.equal(rowPageEntry.databaseId, db.id);

  const exportInfo = Buffer.from(files['EXPORT-INFO.md']).toString('utf8');
  assert.ok(exportInfo.includes('Databases exported:** 1'));

  const auditRows = await superC.query<{ meta: Record<string, unknown> }>(
    `SELECT meta FROM audit_log WHERE workspace_id = $1 AND action = $2`,
    [owner.workspaceId, AUDIT_ACTIONS.WORKSPACE_EXPORT],
  );
  assert.equal(auditRows.rows.length, 1);
  assert.equal(auditRows.rows[0].meta.databaseCount, 1);
});

test('workspace export deduplicates case-insensitive database names and sanitises slashes', async () => {
  const owner = await registerActor('names');
  await createDatabase(owner, 'Tasks');
  await createDatabase(owner, 'tasks');
  await createDatabase(owner, 'Q1/Q2 Plan');

  const files = await exportZip(owner);
  const manifest = parseManifest(files);
  assert.equal(manifest.databaseCount, 3);
  const paths = manifest.databases.map((d) => d.path);
  // Ignoring case: on a Mac or Windows disk Tasks.csv and tasks.csv are the same file.
  assert.equal(new Set(paths.map((p) => p.toLowerCase())).size, 3, 'all three database paths are distinct');
  for (const p of paths) {
    assert.ok(files[p], `${p} exists in archive`);
  }
  assert.ok(paths.includes('databases/Q1 Q2 Plan.csv'), 'a slash in a name makes no folder');
});

test('workspace export writes header-only CSV for an empty database', async () => {
  const owner = await registerActor('empty');
  const db = await createDatabase(owner, 'Empty List');
  await createProperty(owner, db.id, { name: 'Summary', type: 'text' });

  const files = await exportZip(owner);
  assert.ok(files['databases/Empty List.csv'], 'CSV entry present');
  const text = Buffer.from(files['databases/Empty List.csv']).toString('utf8');
  assert.equal(text, 'Name,Summary\r\n');
});

test('workspace export excludes private databases from other admins and excludes trashed databases', async () => {
  const owner = await registerActor('iso-owner');
  const admin = await registerActor('iso-admin');
  await inviteAndAccept(owner, owner.workspaceId, admin, 'admin');

  const privPageRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/pages`,
    headers: auth(owner.jwt),
    payload: { title: 'Private Holder', visibility: 'private' },
  });
  assert.equal(privPageRes.statusCode, 200, privPageRes.body);
  const privPage = JSON.parse(privPageRes.body) as { id: string };

  const privDb = await createDatabase(owner, 'Secret Ledger', privPage.id);
  const trashedDb = await createDatabase(owner, 'Trashed Tracker');
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/pages/${trashedDb.pageId}`,
    headers: auth(owner.jwt),
  });
  assert.equal(delRes.statusCode, 200, delRes.body);

  const visibleDb = await createDatabase(owner, 'Visible Board');

  // The owner's own export has it: the admin's lacks it because of who asks.
  assert.ok((await exportZip(owner))['databases/Secret Ledger.csv'], 'the owner gets the private database');

  const adminFiles = await exportZip(admin, owner.workspaceId);
  const adminManifestText = Buffer.from(adminFiles['index.json']).toString('utf8');
  const adminManifest = JSON.parse(adminManifestText) as Manifest;

  assert.equal(adminManifest.databaseCount, 1);
  assert.equal(adminManifest.databases[0].id, visibleDb.id);
  assert.ok(adminFiles['databases/Visible Board.csv']);
  assert.equal(adminFiles['databases/Secret Ledger.csv'], undefined);
  assert.equal(adminFiles['databases/Trashed Tracker.csv'], undefined);
  assert.equal(adminManifestText.includes('Secret Ledger'), false);
  assert.equal(adminManifestText.includes(privDb.id), false);
  assert.equal(adminManifestText.includes('Trashed Tracker'), false);
});

test('a row in the trash is in neither the workspace export nor the CSV of its database', async () => {
  const owner = await registerActor('row-trash');
  const db = await createDatabase(owner, 'Cleaned');
  for (const how of ['rows', 'pages']) {
    const row = await createRow(owner, db.id, `gone-${how}`);
    const del = await app.inject({ method: 'DELETE', url: `/${how}/${row.id}`, headers: auth(owner.jwt) });
    assert.equal(del.statusCode, 200, del.body);
  }
  await createRow(owner, db.id, 'kept');

  const single = await app.inject({ method: 'GET', url: `/databases/${db.id}/export.csv`, headers: auth(owner.jwt) });
  assert.equal(single.body, 'Name\r\nkept\r\n');
  const files = await exportZip(owner);
  assert.equal(Buffer.from(files['databases/Cleaned.csv']).toString('utf8'), 'Name\r\nkept\r\n');
});

test('workspace export streams more than CSV_EXPORT_PAGE_SIZE rows with every row once', async () => {
  const owner = await registerActor('bulk');
  const db = await createDatabase(owner, 'Large Table');
  bulkDatabaseIds.push(db.id);
  const seed = await createRow(owner, db.id, 'seed-0');
  const clones = 509;
  const totalExpected = clones + 1;
  assert.ok(totalExpected > CSV_EXPORT_PAGE_SIZE, 'precondition: exceeds one CSV export batch');
  await cloneRows(seed.id, clones);

  const files = await exportZip(owner);
  const csvText = Buffer.from(files['databases/Large Table.csv']).toString('utf8');
  const lines = csvText.split('\r\n').filter((l) => l.length > 0);
  assert.equal(lines[0], 'Name');
  const titles = lines.slice(1);
  assert.equal(titles.length, totalExpected);
  const unique = new Set(titles);
  assert.equal(unique.size, totalExpected);
  assert.ok(unique.has('seed-0'));
  assert.ok(unique.has(`bulk-${clones}`));
});

test('exportWorkspaceZip fails with ExportLimitError when database CSV exceeds maxBytes', async () => {
  const owner = await registerActor('cap');
  const db = await createDatabase(owner, 'Big CSV');
  const bodyProp = await createProperty(owner, db.id, { name: 'Body', type: 'text' });
  const filler = 'x'.repeat(4000);
  for (let i = 0; i < 4; i++) {
    await createRow(owner, db.id, `Row ${i}`, { [bodyProp.id]: filler });
  }

  const baseline = await exportZip(owner);
  let csvBytes = 0;
  let otherBytes = 0;
  for (const [entry, bytes] of Object.entries(baseline)) {
    if (entry.startsWith('databases/')) csvBytes += bytes.byteLength;
    else otherBytes += bytes.byteLength;
  }
  assert.ok(csvBytes > 1000, 'precondition: CSV is large enough for mid-stream cap');

  const maxBytes = otherBytes + Math.floor(csvBytes / 2);
  const { stream } = await exportWorkspaceZip(owner.userId, owner.workspaceId, undefined, { maxBytes });

  await assert.rejects(
    async () => {
      for await (const _chunk of stream) {
        // drain
      }
    },
    (err: unknown) => err instanceof ExportLimitError,
  );
});

test('a download stopped in the middle of a CSV ends the export, and no finished export is logged', async () => {
  const owner = await registerActor('stop');
  const db = await createDatabase(owner, 'Long CSV');
  const bodyProp = await createProperty(owner, db.id, { name: 'Body', type: 'text' });
  // Text that does not compress, in two batches: the first alone fills the stream's buffer, so the export waits inside the CSV.
  for (let i = 0; i < 12; i++) await createRow(owner, db.id, `Row ${i}`, { [bodyProp.id]: randomBytes(3000).toString('base64') });
  const seed = await createRow(owner, db.id, 'seed-stop');
  bulkDatabaseIds.push(db.id);
  await cloneRows(seed.id, CSV_EXPORT_PAGE_SIZE);

  const { stream } = await exportWorkspaceZip(owner.userId, owner.workspaceId);
  let seen = '';
  for await (const chunk of stream) {
    seen += Buffer.from(chunk as Uint8Array).toString('latin1');
    if (seen.includes('databases/Long CSV.csv')) break; // leaving the loop destroys the stream, as a closed connection does
  }
  assert.ok(stream.destroyed);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const { rows } = await superC.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM audit_log WHERE workspace_id = $1 AND action = $2',
    [owner.workspaceId, AUDIT_ACTIONS.WORKSPACE_EXPORT],
  );
  assert.equal(rows[0].n, 0);
});

test('a workspace with more files than a zip can count is refused before the download starts', async () => {
  const owner = await registerActor('entries');
  await createDatabase(owner, 'One');
  // Three summary files, the welcome page, the database's page and its CSV.
  const { stream } = await exportWorkspaceZip(owner.userId, owner.workspaceId, undefined, { maxEntries: 6 });
  stream.resume();
  await assert.rejects(
    exportWorkspaceZip(owner.userId, owner.workspaceId, undefined, { maxEntries: 5 }),
    (err: unknown) => err instanceof ExportLimitError,
  );
});

test('a long name is never cut through the middle of an emoji', () => {
  assert.equal(sanitizeFilename(`${'a'.repeat(79)}\u{1f950}`), 'a'.repeat(79));
  assert.equal(sanitizeFilename(`${'a'.repeat(78)}\u{1f950}`), `${'a'.repeat(78)}\u{1f950}`);
});

test('top-level page titled "databases" does not collide with the databases folder', async () => {
  const owner = await registerActor('collide');
  const pageRes = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(owner.jwt),
    payload: { workspaceId: owner.workspaceId, title: 'databases' },
  });
  assert.equal(pageRes.statusCode, 200, pageRes.body);
  const page = JSON.parse(pageRes.body) as { id: string };

  await createDatabase(owner, 'Metrics');

  const files = await exportZip(owner);
  const manifest = parseManifest(files);
  const pageEntry = manifest.pages.find((p) => p.id === page.id);
  assert.ok(pageEntry, 'page exists in manifest');
  assert.equal(pageEntry.path, 'databases (2).md');
  assert.ok(files['databases (2).md'], 'renamed page file exists');
  assert.ok(files['databases/Metrics.csv'], 'database CSV exists in databases/ folder');
});
