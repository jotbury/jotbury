// Integration tests for migrate/import.ts (local test DB, fake data only).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { createDatabase, createProperty, getDatabase } from '../src/databases/service.ts';
import { getPage } from '../src/pages/service.ts';
import { listBlocks } from '../src/blocks/service.ts';
import { formatCountsSummary, hasImportFailures } from '../src/migrate/import.ts';
import { importNotionBundle } from './helpers/whole-bundle.ts';

type App = ReturnType<typeof buildApp>;

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'ascii');

let app: App;
let tmpRoot: string;
let savedImageDir: string | undefined;
let savedFileDir: string | undefined;
let ownerId: string;
let ownerEmail: string;
let workspaceId: string;

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-import-cov-'));
  savedImageDir = process.env.IMAGE_DIR;
  savedFileDir = process.env.FILE_DIR;
  process.env.IMAGE_DIR = path.join(tmpRoot, 'jotbury-images');
  process.env.FILE_DIR = path.join(tmpRoot, 'jotbury-files');

  app = buildApp();
  await app.ready();

  const uniq = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  ownerEmail = `imp-cov-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: ownerEmail, password: 'password123', name: 'Imp Cov Owner' },
  });
  assert.equal(reg.statusCode, 200);
  const regBody = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  ownerId = regBody.user.id;

  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: { authorization: `Bearer ${regBody.accessToken}` },
  });
  workspaceId = (JSON.parse(wsRes.body) as Array<{ id: string }>)[0].id;
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
  if (savedImageDir === undefined) delete process.env.IMAGE_DIR;
  else process.env.IMAGE_DIR = savedImageDir;
  if (savedFileDir === undefined) delete process.env.FILE_DIR;
  else process.env.FILE_DIR = savedFileDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('formatCountsSummary and hasImportFailures cover empty and failing states', () => {
  const okReport = {
    dryRun: true,
    databases: [],
    databasesListed: 0,
    pages: { notionCount: 1, jotburyCount: 1, created: 1, updated: 0, skipped: 0 },
    rows: { notionCount: 0, jotburyCount: 0, created: 0, updated: 0, skipped: 0 },
    files: { total: 0, uploaded: 0, failed: 0 },
    warningsByKind: {},
    failures: [],
  };
  assert.equal(hasImportFailures(okReport), false);
  assert.ok(formatCountsSummary(okReport).includes('mode=dry-run'));
  assert.ok(!formatCountsSummary(okReport).includes('db_counts='));

  assert.equal(
    hasImportFailures({
      ...okReport,
      pages: { notionCount: 2, jotburyCount: 1, created: 1, updated: 0, skipped: 0 },
    }),
    true,
  );
  assert.equal(
    hasImportFailures({
      ...okReport,
      databasesListed: 1,
      databases: [{ notionId: 'd1', jotburyId: 'w1', notionRows: 2, jotburyRows: 1, match: false }],
    }),
    true,
  );
});

test('import covers property variants, rollups, formula fallbacks, dates, file cache/failures, and db updates', async () => {
  const bDir = path.join(tmpRoot, 'rich-bundle');
  fs.mkdirSync(path.join(bDir, 'databases'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'rows'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'files'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'synced'), { recursive: true });

  const dbMainId = crypto.randomUUID();
  const dbTargetId = crypto.randomUUID();
  const row1Id = crypto.randomUUID();
  const row2Id = crypto.randomUUID();
  const pageCycleA = crypto.randomUUID();
  const pageCycleB = crypto.randomUUID();
  const pageInDb = crypto.randomUUID();

  const pdfLocal = `${crypto.randomUUID()}.pdf`;
  const emptyPdfLocal = `${crypto.randomUUID()}.pdf`;
  const noPictureLocal = `${crypto.randomUUID()}.png`;
  fs.writeFileSync(path.join(bDir, 'files', pdfLocal), TINY_PDF);
  fs.writeFileSync(path.join(bDir, 'files', emptyPdfLocal), '');
  fs.writeFileSync(path.join(bDir, 'files', noPictureLocal), 'no picture');

  // Invalid filename in synced/ to trigger blocks failure
  fs.writeFileSync(path.join(bDir, 'synced', 'bad name.json'), '[]');

  const pdfUrl = 'https://example.com/doc.pdf';
  const emptyPdfUrl = 'https://example.com/missing.pdf';
  const noPictureUrl = 'https://example.com/dir.png';

  const writeManifestAndObjects = (opts: {
    dbEdited: string;
    dbName: string;
    rowEdited: string;
    selectColor: string;
    statusGroupName: string;
  }) => {
    fs.writeFileSync(
      path.join(bDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        exportedAt: '2026-12-01T00:00:00.000Z',
        databaseIds: [dbMainId, dbTargetId, 'bad/db-id'],
        pageIds: [pageCycleA, pageCycleB, pageInDb, 'bad/pg-id'],
        rowIds: [row1Id, row2Id, 'bad/row-id'],
        lastEdited: {},
        files: {
          [pdfUrl]: { localName: pdfLocal, originalName: 'doc.pdf', mime: 'application/pdf', sizeBytes: TINY_PDF.length },
          [emptyPdfUrl]: { localName: emptyPdfLocal, originalName: 'missing.pdf', mime: 'application/pdf', sizeBytes: 10 },
          [noPictureUrl]: { localName: noPictureLocal, originalName: 'dir.png', mime: 'image/png', sizeBytes: 10 },
        },
      }),
    );

    fs.writeFileSync(
      path.join(bDir, 'databases', `${dbTargetId}.json`),
      JSON.stringify({
        database: {
          object: 'database',
          id: dbTargetId,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: opts.dbEdited,
          title: [{ type: 'text', plain_text: 'Target DB' }],
          parent: { type: 'workspace', workspace: true },
          properties: {
            Name: { id: 'title', name: 'Name', type: 'title', title: {} },
            Amount: { id: 'p_amt', name: 'Amount', type: 'number', number: { format: 'dollar' } },
          },
        },
        rowIds: [],
      }),
    );

    fs.writeFileSync(
      path.join(bDir, 'databases', `${dbMainId}.json`),
      JSON.stringify({
        database: {
          object: 'database',
          id: dbMainId,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: opts.dbEdited,
          title: [{ type: 'text', plain_text: opts.dbName }],
          icon: { type: 'file', file: { url: pdfUrl } }, // non-emoji icon -> null
          parent: { type: 'workspace', workspace: true },
          properties: {
            Title: { id: 'title', name: 'Title', type: 'title', title: {} },
            Pct: { id: 'p_pct', name: 'Pct', type: 'number', number: { format: 'percent' } },
            Cost: { id: 'p_cost', name: 'Cost', type: 'number', number: { format: 'euro' } },
            Prio: {
              id: 'p_prio',
              name: 'Prio',
              type: 'select',
              select: { options: [{ id: 's1', name: 'High', color: opts.selectColor }] },
            },
            State: {
              id: 'p_state',
              name: 'State',
              type: 'status',
              status: {
                options: [{ id: 'st1', name: 'Active', color: 'weird_color' }],
                groups: [{ id: 'g1', name: opts.statusGroupName, option_ids: ['st1'] }],
              },
            },
            Tags: {
              id: 'p_tags',
              name: 'Tags',
              type: 'multi_select',
              multi_select: { options: [{ id: 'm1', name: 'T1', color: 'blue' }] },
            },
            Due: { id: 'p_due', name: 'Due', type: 'date', date: {} },
            MetAt: { id: 'p_met', name: 'MetAt', type: 'date', date: {} },
            OpenUntil: { id: 'p_until', name: 'OpenUntil', type: 'date', date: {} },
            NeverSet: { id: 'p_never', name: 'NeverSet', type: 'date', date: {} },
            EditedBy: { id: 'p_eby', name: 'EditedBy', type: 'last_edited_by', last_edited_by: {} },
            EditedAt: { id: 'p_eat', name: 'EditedAt', type: 'last_edited_time', last_edited_time: {} },
            UnsupportedProp: { id: 'p_unk', name: 'UnsupportedProp', type: 'verification' as never },
            Rel: {
              id: 'p_rel',
              name: 'Rel',
              type: 'relation',
              relation: { database_id: dbTargetId, type: 'single_property' },
            },
            RelMissing: {
              id: 'p_rel_miss',
              name: 'RelMissing',
              type: 'relation',
              relation: { database_id: 'non-existent-db', type: 'single_property' },
            },
            RollSum: {
              id: 'p_rsum',
              name: 'RollSum',
              type: 'rollup',
              rollup: { relation_property_id: 'p_rel', rollup_property_id: 'p_amt', function: 'sum' },
            },
            RollCntVal: {
              id: 'p_rcntv',
              name: 'RollCntVal',
              type: 'rollup',
              rollup: { relation_property_id: 'p_rel', rollup_property_id: 'p_amt', function: 'count_values' },
            },
            RollPctChk: {
              id: 'p_rpchk',
              name: 'RollPctChk',
              type: 'rollup',
              rollup: { relation_property_id: 'p_rel', rollup_property_id: 'p_amt', function: 'percent_checked' },
            },
            RollMin: {
              id: 'p_rmin',
              name: 'RollMin',
              type: 'rollup',
              rollup: { relation_property_id: 'p_rel', rollup_property_id: 'p_amt', function: 'min' },
            },
            RollMax: {
              id: 'p_rmax',
              name: 'RollMax',
              type: 'rollup',
              rollup: { relation_property_id: 'p_rel', rollup_property_id: 'p_amt', function: 'max' },
            },
            RollEarliest: {
              id: 'p_rear',
              name: 'RollEarliest',
              type: 'rollup',
              rollup: { relation_property_id: 'p_rel', rollup_property_id: 'p_amt', function: 'earliest_date' },
            },
            RollLatest: {
              id: 'p_rlat',
              name: 'RollLatest',
              type: 'rollup',
              rollup: { relation_property_id: 'p_rel', rollup_property_id: 'p_amt', function: 'latest_date' },
            },
            RollBad: {
              id: 'p_rbad',
              name: 'RollBad',
              type: 'rollup',
              rollup: { relation_property_id: 'p_rel', function: 'show_original' },
            },
            FNum: { id: 'p_fnum', name: 'FNum', type: 'formula', formula: { expression: 'style("x", "bold")' } },
            FBool: { id: 'p_fbool', name: 'FBool', type: 'formula', formula: { expression: 'style("x", "bold")' } },
            FDate: { id: 'p_fdate', name: 'FDate', type: 'formula', formula: { expression: 'style("x", "bold")' } },
            FStr: { id: 'p_fstr', name: 'FStr', type: 'formula', formula: { expression: 'style("x", "bold")' } },
          },
        },
        rowIds: [row1Id, row2Id],
      }),
    );

    fs.writeFileSync(
      path.join(bDir, 'rows', `${row1Id}.json`),
      JSON.stringify({
        page: {
          object: 'page',
          id: row1Id,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: opts.rowEdited,
          parent: { type: 'database_id', database_id: dbMainId },
          properties: {
            Title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Row One' }] },
            Prio: { id: 'p_prio', type: 'select', select: null },
            State: { id: 'p_state', type: 'status', status: null },
            Due: { id: 'p_due', type: 'date', date: { start: '2026-12-10 extra', end: '2026-12-01' } },
            MetAt: { id: 'p_met', type: 'date', date: { start: '2026-12-10T14:30:00.000-05:00', end: null } },
            OpenUntil: { id: 'p_until', type: 'date', date: { start: '2026-12-10', end: '2026-12-11T09:00:00.000-05:00' } },
            NeverSet: { id: 'p_never', type: 'date', date: null },
            EditedAt: { id: 'p_eat', type: 'last_edited_time', last_edited_time: '2026-12-01T10:00:00.000Z' },
            FNum: { id: 'p_fnum', type: 'formula', formula: { type: 'number', number: 42 } },
            FBool: { id: 'p_fbool', type: 'formula', formula: { type: 'boolean', boolean: true } },
            FDate: { id: 'p_fdate', type: 'formula', formula: { type: 'date', date: { start: '2026-12-05' } } },
            FStr: { id: 'p_fstr', type: 'formula', formula: { type: 'string', string: null } },
          },
        },
        blocks: [
          { object: 'block', id: 'f1', type: 'pdf', pdf: { type: 'file', file: { url: pdfUrl } } },
          { object: 'block', id: 'f2', type: 'pdf', pdf: { type: 'file', file: { url: emptyPdfUrl } } },
          { object: 'block', id: 'i3', type: 'image', image: { type: 'file', file: { url: noPictureUrl } } },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(bDir, 'rows', `${row2Id}.json`),
      JSON.stringify({
        page: {
          object: 'page',
          id: row2Id,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: opts.rowEdited,
          parent: { type: 'database_id', database_id: dbMainId },
          properties: {
            // No title property -> extractPageTitle returns ''
            Due: { id: 'p_due', type: 'date', date: { start: 'not-a-date' } },
          },
        },
        blocks: [],
      }),
    );

    // Cycle pages + page parented to database
    fs.writeFileSync(
      path.join(bDir, 'pages', `${pageCycleA}.json`),
      JSON.stringify({
        page: {
          object: 'page',
          id: pageCycleA,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          parent: { type: 'page_id', page_id: pageCycleB },
          properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Cycle A' }] } },
        },
        blocks: [],
      }),
    );
    fs.writeFileSync(
      path.join(bDir, 'pages', `${pageCycleB}.json`),
      JSON.stringify({
        page: {
          object: 'page',
          id: pageCycleB,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          parent: { type: 'page_id', page_id: pageCycleA },
          properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Cycle B' }] } },
        },
        blocks: [],
      }),
    );
    fs.writeFileSync(
      path.join(bDir, 'pages', `${pageInDb}.json`),
      JSON.stringify({
        page: {
          object: 'page',
          id: pageInDb,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          parent: { type: 'database_id', database_id: dbMainId },
          properties: { title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Hosted Child' }] } },
        },
        blocks: [],
      }),
    );
  };

  // Run 1: initial import (pdf fails on emptyPdfUrl & noPictureUrl so row1 lastEditedTime is not checkpointed)
  writeManifestAndObjects({
    dbEdited: '2026-12-01T00:00:00.000Z',
    dbName: 'Main DB',
    rowEdited: '2026-12-01T00:00:00.000Z',
    selectColor: 'red',
    statusGroupName: 'To-do',
  });
  const r1 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.ok((r1.warningsByKind['unsupported_property'] ?? 0) >= 1);
  assert.ok((r1.warningsByKind['relation_target_missing'] ?? 0) >= 1);
  assert.ok((r1.warningsByKind['rollup_unsupported'] ?? 0) >= 1);
  assert.ok((r1.warningsByKind['date_time_stripped'] ?? 0) >= 1);
  assert.ok((r1.warningsByKind['invalid_date_dropped'] ?? 0) >= 1);
  assert.equal(r1.failures.filter((f) => f.id === '[invalid]' && f.kind === 'database').length, 1);
  assert.equal(r1.failures.filter((f) => f.id === '[invalid]' && f.kind === 'page').length, 1);
  assert.equal(r1.failures.filter((f) => f.id === '[invalid]' && f.kind === 'row').length, 1);
  assert.equal(r1.failures.filter((f) => f.id === '[invalid]' && f.kind === 'blocks').length, 1);

  // Real ones for the two files that were none; also update DB name, select color, status group
  fs.writeFileSync(path.join(bDir, 'files', emptyPdfLocal), TINY_PDF);
  fs.writeFileSync(path.join(bDir, 'files', noPictureLocal), TINY_PNG);

  writeManifestAndObjects({
    dbEdited: '2026-12-02T00:00:00.000Z',
    dbName: 'Main DB Renamed',
    rowEdited: '2026-12-01T00:00:00.000Z',
    selectColor: 'green',
    statusGroupName: 'In progress',
  });

  // Run 2: exercises db update, select color change, status group change, cached pdf reuse (getFileRow), and row1 body update
  const r2 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  const idMap2 = JSON.parse(fs.readFileSync(path.join(bDir, 'idmap.json'), 'utf8')) as {
    entries: Record<string, { jotburyId: string }>;
  };
  const updatedDb = await getDatabase(ownerId, idMap2.entries[dbMainId].jotburyId);
  assert.equal(updatedDb.name, 'Main DB Renamed');
  // A column asks for a time only when one of its dates has one: otherwise every new date would get 09:00.
  const withTime = updatedDb.properties.filter((p) => p.type === 'date' && (p.config as { includeTime?: boolean }).includeTime).map((p) => p.name);
  assert.deepEqual(withTime.filter((name) => ['Due', 'MetAt', 'OpenUntil', 'NeverSet'].includes(name)).sort(), ['MetAt', 'OpenUntil']);
  assert.ok(r2.files.uploaded >= 3);
});

test('import handles pre-existing Jotbury properties by name, options that only a row has, and bad idmap provenance', async () => {
  const bDir = path.join(tmpRoot, 'existing-and-tamper');
  fs.mkdirSync(path.join(bDir, 'databases'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'rows'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'pages'), { recursive: true });

  // Pre-create a Jotbury database with 'Notes' and 'Created (Notion)' properties
  const jotburyDb = (await createDatabase(ownerId, workspaceId, { name: 'Preexisting DB' })) as {
    id: string;
    pageId: string;
    createdAt: Date;
  };
  await createProperty(ownerId, jotburyDb.id, { name: 'Notes', type: 'text', config: {} });
  await createProperty(ownerId, jotburyDb.id, {
    name: 'Created (Notion)',
    type: 'date',
    config: { includeTime: true },
  });

  const dbId = crypto.randomUUID();
  const badDbId = crypto.randomUUID();
  const rowStatusId = crypto.randomUUID();
  const rowMultiId = crypto.randomUUID();
  const badRowId = crypto.randomUUID();

  fs.writeFileSync(
    path.join(bDir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [dbId, badDbId],
      pageIds: [],
      rowIds: [rowStatusId, rowMultiId, badRowId],
      lastEdited: {},
      files: {},
    }),
  );

  fs.writeFileSync(
    path.join(bDir, 'databases', `${dbId}.json`),
    JSON.stringify({
      database: {
        object: 'database',
        id: dbId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T00:00:00.000Z',
        title: [{ type: 'text', plain_text: 'Preexisting DB' }],
        parent: { type: 'workspace', workspace: true },
        properties: {
          Title: { id: 'title', name: 'Title', type: 'title', title: {} },
          Notes: { id: 'p_notes', name: 'Notes', type: 'rich_text', rich_text: {} },
          CreatedAt: { id: 'p_cat', name: 'CreatedAt', type: 'created_time', created_time: {} },
          State: {
            id: 'p_st',
            name: 'State',
            type: 'status',
            status: { options: [{ id: 's1', name: 'Open', color: 'gray' }], groups: [] },
          },
          Tags: {
            id: 'p_tg',
            name: 'Tags',
            type: 'multi_select',
            multi_select: { options: [{ id: 'm1', name: 'One', color: 'blue' }] },
          },
          Rel: {
            id: 'p_rel',
            name: 'Rel',
            type: 'relation',
            relation: { database_id: dbId, type: 'single_property' },
          },
          Roll: {
            id: 'p_roll',
            name: 'Roll',
            type: 'rollup',
            rollup: { relation_property_id: 'p_rel', function: 'count' },
          },
          Form: { id: 'p_form', name: 'Form', type: 'formula', formula: { expression: '1 + 1' } },
        },
      },
      rowIds: [rowStatusId, rowMultiId, badRowId],
    }),
  );

  fs.writeFileSync(
    path.join(bDir, 'databases', `${badDbId}.json`),
    JSON.stringify({
      database: {
        object: 'database',
        id: badDbId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T00:00:00.000Z',
        title: [{ type: 'text', plain_text: 'Bad DB' }],
        parent: { type: 'workspace', workspace: true },
        properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } },
      },
      rowIds: [],
    }),
  );

  fs.writeFileSync(
    path.join(bDir, 'rows', `${rowStatusId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: rowStatusId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T00:00:00.000Z',
        parent: { type: 'database_id', database_id: dbId },
        properties: {
          Title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Bad Status' }] },
          State: { id: 'p_st', type: 'status', status: { name: 'GhostStatus' } },
        },
      },
      blocks: [],
    }),
  );

  fs.writeFileSync(
    path.join(bDir, 'rows', `${rowMultiId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: rowMultiId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T00:00:00.000Z',
        parent: { type: 'database_id', database_id: dbId },
        properties: {
          Title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Bad Multi' }] },
          Tags: { id: 'p_tg', type: 'multi_select', multi_select: [{ name: 'GhostTag' }] },
        },
      },
      blocks: [],
    }),
  );

  fs.writeFileSync(
    path.join(bDir, 'rows', `${badRowId}.json`),
    JSON.stringify({
      page: {
        object: 'page',
        id: badRowId,
        created_time: '2026-12-01T00:00:00.000Z',
        last_edited_time: '2026-12-01T00:00:00.000Z',
        parent: { type: 'database_id', database_id: dbId },
        properties: { Title: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: 'Bad Row' }] } },
      },
      blocks: [],
    }),
  );

  // Seed idmap with:
  // - valid dbId pointing to jotburyDb
  // - bad provenance for badDbId, badRowId, title, Notes, Created (Notion), Rel, Roll, Form
  fs.writeFileSync(
    path.join(bDir, 'idmap.json'),
    JSON.stringify({
      version: 1,
      workspaceId,
      importId: crypto.randomUUID(),
      entries: {
        [dbId]: {
          jotburyId: jotburyDb.id,
          kind: 'database',
          hostingPageId: jotburyDb.pageId,
          notionId: dbId,
          createdAt: jotburyDb.createdAt.toISOString(),
          lastEditedTime: '2026-12-01T00:00:00.000Z',
        },
        [badDbId]: { jotburyId: jotburyDb.id, kind: 'page', notionId: badDbId },
        [badRowId]: { jotburyId: jotburyDb.pageId, kind: 'page', notionId: badRowId },
        [`${dbId}:title`]: { jotburyId: 'bogus', kind: 'page', databaseId: dbId, notionId: 'title' },
        [`${dbId}:p_rel`]: { jotburyId: 'bogus', kind: 'page', databaseId: dbId, notionId: 'p_rel' },
        [`${dbId}:p_roll`]: { jotburyId: 'bogus', kind: 'page', databaseId: dbId, notionId: 'p_roll' },
        [`${dbId}:p_form`]: { jotburyId: 'bogus', kind: 'page', databaseId: dbId, notionId: 'p_form' },
      },
    }),
  );

  const report = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.ok(report.failures.some((f) => f.id === badDbId && f.kind === 'database'));
  assert.ok(report.failures.some((f) => f.id === badRowId && f.kind === 'row'));
  assert.ok(!report.failures.some((f) => f.id === rowStatusId || f.id === rowMultiId));
  assert.equal(report.warningsByKind.option_not_in_table, 2);
  assert.ok(report.failures.some((f) => f.id === `${dbId}:title` && f.kind === 'property'));
  assert.ok(report.failures.some((f) => f.id === `${dbId}:p_rel` && f.kind === 'relation'));
  assert.ok(report.failures.some((f) => f.id === `${dbId}:p_roll` && f.kind === 'rollup'));
  assert.ok(report.failures.some((f) => f.id === `${dbId}:p_form` && f.kind === 'formula'));
});

test('import places subpage under parent row and inline database at the root, maps pageLink/databaseView, handles row cycles, and verifies row parents', async () => {
  const bDir = path.join(tmpRoot, 'row-children-bundle');
  fs.mkdirSync(path.join(bDir, 'databases'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'pages'), { recursive: true });
  fs.mkdirSync(path.join(bDir, 'rows'), { recursive: true });

  const dbMainId = crypto.randomUUID();
  const row1Id = crypto.randomUUID();
  const rowSubId = crypto.randomUUID();
  const inlineDbId = crypto.randomUUID();
  const inlineRowId = crypto.randomUUID();
  const inlineRowSubId = crypto.randomUUID();

  // Cyclic database-row pair: dbCycA -> rowCycA -> dbCycB -> rowCycB -> dbCycA
  const dbCycAId = crypto.randomUUID();
  const rowCycAId = crypto.randomUUID();
  const dbCycBId = crypto.randomUUID();
  const rowCycBId = crypto.randomUUID();

  fs.writeFileSync(
    path.join(bDir, 'manifest.json'),
    JSON.stringify({
      version: 1,
      exportedAt: '2026-12-01T00:00:00.000Z',
      databaseIds: [dbMainId, inlineDbId, dbCycAId, dbCycBId],
      pageIds: [rowSubId, inlineRowSubId],
      rowIds: [row1Id, inlineRowId, rowCycAId, rowCycBId],
      lastEdited: {},
      files: {},
    }),
  );

  const writeDb = (id: string, name: string, parent: Record<string, unknown>, rowIds: string[]) => {
    fs.writeFileSync(
      path.join(bDir, 'databases', `${id}.json`),
      JSON.stringify({
        database: {
          object: 'database',
          id,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          title: [{ type: 'text', plain_text: name }],
          parent,
          properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } },
        },
        rowIds,
      }),
    );
  };

  const writePageOrRow = (dir: 'pages' | 'rows', id: string, title: string, parent: Record<string, unknown>, blocks: unknown[]) => {
    fs.writeFileSync(
      path.join(bDir, dir, `${id}.json`),
      JSON.stringify({
        page: {
          object: 'page',
          id,
          created_time: '2026-12-01T00:00:00.000Z',
          last_edited_time: '2026-12-01T00:00:00.000Z',
          parent,
          properties: { Name: { id: 'title', type: 'title', title: [{ type: 'text', plain_text: title }] } },
        },
        blocks,
      }),
    );
  };

  writeDb(dbMainId, 'Main Row Parent DB', { type: 'workspace', workspace: true }, [row1Id]);
  writeDb(inlineDbId, 'Inline DB In Row', { type: 'page_id', page_id: row1Id }, [inlineRowId]);
  writePageOrRow('rows', row1Id, 'Parent Row', { type: 'database_id', database_id: dbMainId }, [
    { object: 'block', id: rowSubId, type: 'child_page', child_page: { title: 'Row Subpage' } },
    { object: 'block', id: inlineDbId, type: 'child_database', child_database: { title: 'Inline DB In Row' } },
  ]);
  writePageOrRow('pages', rowSubId, 'Row Subpage', { type: 'page_id', page_id: row1Id }, []);
  writePageOrRow('rows', inlineRowId, 'Inline Row', { type: 'database_id', database_id: inlineDbId }, [
    { object: 'block', id: inlineRowSubId, type: 'child_page', child_page: { title: 'Deep Subpage' } },
  ]);
  writePageOrRow('pages', inlineRowSubId, 'Deep Subpage', { type: 'page_id', page_id: inlineRowId }, []);

  writeDb(dbCycAId, 'Cycle DB A', { type: 'page_id', page_id: rowCycBId }, [rowCycAId]);
  writePageOrRow('rows', rowCycAId, 'Cycle Row A', { type: 'database_id', database_id: dbCycAId }, []);
  writeDb(dbCycBId, 'Cycle DB B', { type: 'page_id', page_id: rowCycAId }, [rowCycBId]);
  writePageOrRow('rows', rowCycBId, 'Cycle Row B', { type: 'database_id', database_id: dbCycBId }, []);

  // 1. Dry-run succeeds and writes no idmap.json
  const dryReport = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId, dryRun: true });
  assert.equal(dryReport.failures.length, 0);
  assert.equal(dryReport.pages.created, 2);
  assert.equal(dryReport.rows.created, 4);
  assert.equal(fs.existsSync(path.join(bDir, 'idmap.json')), false);

  // 2. Real import
  const r1 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.equal(r1.failures.length, 0);
  assert.equal(r1.pages.created, 2);
  assert.equal(r1.rows.created, 4);

  const idMap = JSON.parse(fs.readFileSync(path.join(bDir, 'idmap.json'), 'utf8')) as {
    entries: Record<string, { jotburyId: string; hostingPageId?: string }>;
  };
  const row1JotburyId = idMap.entries[row1Id].jotburyId;
  const rowSubJotburyId = idMap.entries[rowSubId].jotburyId;
  const inlineDbJotburyId = idMap.entries[inlineDbId].jotburyId;
  const inlineDbHostJotburyId = idMap.entries[inlineDbId].hostingPageId!;
  const inlineRowJotburyId = idMap.entries[inlineRowId].jotburyId;
  const inlineRowSubJotburyId = idMap.entries[inlineRowSubId].jotburyId;

  const rowSubPage = await getPage(ownerId, rowSubJotburyId);
  assert.equal(rowSubPage.parentId, row1JotburyId);

  const inlineDbHostPage = await getPage(ownerId, inlineDbHostJotburyId);
  // Jotbury forbids a database under a row page, so it stays at the root and the row body links to it.
  assert.equal(inlineDbHostPage.parentId, null);

  const inlineRowSubPage = await getPage(ownerId, inlineRowSubJotburyId);
  assert.equal(inlineRowSubPage.parentId, inlineRowJotburyId);

  const row1Blocks = await listBlocks(ownerId, row1JotburyId);
  const row1Doc = row1Blocks.find((b) => b.type === 'doc');
  assert.ok(row1Doc?.content?.includes(`"type":"pageLink"`));
  assert.ok(row1Doc?.content?.includes(`"pageId":"${rowSubJotburyId}"`));
  assert.ok(row1Doc?.content?.includes(`"type":"databaseView"`));
  assert.ok(row1Doc?.content?.includes(`"databaseId":"${inlineDbJotburyId}"`));

  const inlineRowBlocks = await listBlocks(ownerId, inlineRowJotburyId);
  const inlineRowDoc = inlineRowBlocks.find((b) => b.type === 'doc');
  assert.ok(inlineRowDoc?.content?.includes(`"pageId":"${inlineRowSubJotburyId}"`));

  // 3. Idempotent rerun creates nothing new
  const r2 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.equal(r2.failures.length, 0);
  assert.equal(r2.pages.created, 0);
  assert.equal(r2.pages.skipped, 2);
  assert.equal(r2.rows.created, 0);
  assert.equal(r2.rows.skipped, 4);

  // 4. Tampered row parent entry in idmap fails verifyRowEntry without crashing
  const tamperedSubId = crypto.randomUUID();
  const rawManifest = JSON.parse(fs.readFileSync(path.join(bDir, 'manifest.json'), 'utf8')) as { pageIds: string[] };
  rawManifest.pageIds.push(tamperedSubId);
  fs.writeFileSync(path.join(bDir, 'manifest.json'), JSON.stringify(rawManifest));
  writePageOrRow('pages', tamperedSubId, 'Tampered Parent Sub', { type: 'page_id', page_id: row1Id }, []);

  const rawIdMap = JSON.parse(fs.readFileSync(path.join(bDir, 'idmap.json'), 'utf8')) as {
    entries: Record<string, Record<string, unknown>>;
  };
  rawIdMap.entries[row1Id].createdAt = '1999-01-01T00:00:00.000Z';
  fs.writeFileSync(path.join(bDir, 'idmap.json'), JSON.stringify(rawIdMap));

  const r3 = await importNotionBundle({ bundleDir: bDir, workspaceId, asUserId: ownerId });
  assert.ok(r3.failures.some((f) => f.id === row1Id && f.kind === 'row'));
  const tamperedSubPage = await getPage(ownerId, JSON.parse(fs.readFileSync(path.join(bDir, 'idmap.json'), 'utf8')).entries[tamperedSubId].jotburyId);
  assert.equal(tamperedSubPage.parentId, null);
});
